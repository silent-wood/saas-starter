import { HttpException, Inject, Injectable } from '@nestjs/common';
import {
  ERROR_CODES,
  type InvoiceListResult,
  type PlanCode,
  type BillingUsage,
} from '@saas/shared';
import { createHash, randomBytes } from 'crypto';
import { PRISMA } from '../../prisma/prisma.module.ts';
import type { ExtendedPrismaClient } from '../../prisma/prisma.service.ts';
import { PAYMENT_GATEWAY, type PaymentGateway } from './mock.gateway.ts';
import { SubscriptionService, type SubscriptionWithPlan } from './subscription.service.ts';
import { BillingNotifyService } from './billing-notify.service.ts';
import { requireTenantId } from '../../prisma/tenant.extension.ts';
import { Prisma } from '../../generated/prisma/client.ts';
import { EntitlementsService } from './entitlements.service.ts';

function bizError(status: number, code: string, message: string): never {
  throw new HttpException({ code, message }, status);
}

/** 请求体摘要：只对业务体计算（幂等键在键本身，不参与 hash），重试必须命中同一快照 */
function requestHash(planCode: PlanCode): string {
  return createHash('sha256').update(JSON.stringify({ planCode })).digest('hex');
}

const HANGING_MS = 5 * 60_000;

/**
 * 幂等占位冲突信号：Postgres 唯一约束冲突（P2002）会 abort 整个事务，事务内
 * 的后续查询全部报 25P03——冲突的决策必须抛到事务外做（AC-04 并发实测结论）。
 */
class IdemPendingError extends Error {
  constructor(public readonly idemKey: string) {
    super(`idem conflict: ${idemKey}`);
  }
}

export interface SubscribeResult {
  outcome: 'paid' | 'failed';
  invoiceId?: string;
  invoiceNo?: string;
  txnNo?: string;
}

/**
 * 幂等占位冲突的处置决策（纯函数，便于单测）。
 * replay = 回放首者快照；conflict = 并发处理中 / 键与请求体不匹配；reset = 挂起或失败残留，重占位重试。
 */
export function resolveIdemConflict(
  existing: { requestHash: string; status: string; updatedAt: Date },
  incomingHash: string,
  now: number,
): 'replay' | 'conflict' | 'reset' {
  if (existing.requestHash !== incomingHash) return 'conflict';
  if (existing.status === 'completed') return 'replay';
  if (existing.status === 'failed') return 'reset';
  return now - existing.updatedAt.getTime() >= HANGING_MS ? 'reset' : 'conflict';
}

@Injectable()
export class BillingService {
  constructor(
    @Inject(PRISMA) private readonly prisma: ExtendedPrismaClient,
    @Inject(PAYMENT_GATEWAY) private readonly gateway: PaymentGateway,
    private readonly subscriptions: SubscriptionService,
    private readonly entitlements: EntitlementsService,
    private readonly notify: BillingNotifyService,
  ) {}
  /**
   * 订阅 / 续费（AC-03/04/05/06）。幂等核心：事务内先 INSERT 占位（P2002 冲突走
   * 决策分支），再 SELECT ... FOR UPDATE 锁订阅行——并发同键请求在此串行化，
   * 后到者直接读首者快照，不存在「双方都查空再各自处理」的窗口。
   * 失败语义：charge 失败时 active → past_due（进宽限期，AC-05）；
   * none / trialing 下状态不变，只抛 PAYMENT_FAILED（AC-08 试用链路由 tick 收口）。
   */

  async subscribe(
    planCode: PlanCode,
    actorId: string,
    idempotencyKey: string,
  ): Promise<SubscribeResult> {
    const tenantId = requireTenantId();
    if (planCode === 'free') bizError(422, ERROR_CODES.VALIDATION_FAILED, 'Free 无需支付');
    const plan = await this.prisma.plan.findUniqueOrThrow({ where: { code: planCode } });
    // 幂等键由客户端生成（18 后端篇 §3 v1.1）：一次支付意图一个 nonce，重试复用。
    // 服务端包租户前缀落库，防跨租户撞键；月粒度键会误回放「已退款后重订」的首者快照
    const idemKey = `${tenantId}:pay:${idempotencyKey}:mock`;
    const hash = requestHash(planCode);

    // 事务外确保订阅行存在（懒建），事务内只做锁 + 迁移 + 账单
    await this.subscriptions.getOrCreate(tenantId);

    // 自开事务直调 transitionInTx，绕过了 transition() 的 afterCommit——
    // 提交后必须补 afterTransition（权益缓存失效/快照/通知），见该方法注释
    let updated: SubscriptionWithPlan | null = null;
    /** reset=true 时走 UPDATE 重占位（占位行已存在，create 必再撞 P2002 死循环） */
    const attempt = (reset = false): Promise<SubscribeResult> =>
      this.prisma
        .$transaction(async (tx) => {
          // ── 幂等占位：P2002 = 同键重放 / 并发。冲突必须抛出事务外决策——
          // 事务内继续查询会因 tx 已 abort 全部失败（并发实测 500）──
          if (reset) {
            await tx.paymentIdempotency.update({
              where: { idemKey },
              data: { status: 'processing', resultSnapshot: {} },
            });
          } else {
            try {
              await tx.paymentIdempotency.create({
                data: {
                  idemKey,
                  tenantId,
                  requestHash: hash,
                  resultSnapshot: {},
                  status: 'processing',
                },
              });
            } catch (err) {
              if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002')
                throw new IdemPendingError(idemKey);
              throw err;
            }
          }

          // ── 锁订阅行：并发同键请求在此串行化 ──
          await tx.$queryRaw`SELECT id FROM "subscriptions" WHERE "tenant_id" = ${tenantId} FOR UPDATE`;

          // ── 调网关（Mock 用独立连接写渠道流水；事务回滚时渠道流水残留属预期
          // ——真实渠道同理，由对账任务兜底，这正是对账存在的意义）──
          const charge = await this.gateway.charge({
            tenantId,
            amountCents: plan.priceCents,
            refIdemKey: idemKey,
          });
          if (charge.status === 'failed') {
            await tx.paymentIdempotency.update({
              where: { idemKey },
              data: {
                status: 'failed',
                resultSnapshot: { outcome: 'failed', txnNo: charge.txnNo },
              },
            });
            const sub = await tx.subscription.findUniqueOrThrow({ where: { tenantId } });
            if (sub.status === 'active') {
              updated = await this.subscriptions.transitionInTx(tx, tenantId, 'past_due', {
                source: 'gateway_callback',
                idemKey,
              });
            }
            return { outcome: 'failed' as const, txnNo: charge.txnNo };
          }
          // ── 状态迁移 + 账单（账单 idemKey UNIQUE 是防重第二层）──
          const now = new Date();
          updated = await this.subscriptions.transitionInTx(tx, tenantId, 'active', {
            source: 'user',
            idemKey,
            planId: plan.id,
            actorId,
          });
          const invoiceNo = `INV-${now.toISOString().slice(0, 10).replaceAll('-', '')}-${randomBytes(3).toString('hex').toUpperCase()}`;
          const invoice = await tx.invoice.create({
            data: {
              tenantId,
              invoiceNo,
              planCode,
              periodStart: updated.currentPeriodStart ?? now,
              periodEnd: updated.currentPeriodEnd ?? now,
              amountCents: plan.priceCents,
              status: 'paid',
              idemKey,
              gatewayTxnNo: charge.txnNo,
              paidAt: now,
            },
          });
          const snapshot: SubscribeResult = {
            outcome: 'paid',
            invoiceId: invoice.id,
            invoiceNo,
            txnNo: charge.txnNo,
          };
          await tx.paymentIdempotency.update({
            where: { idemKey },
            // SubscribeResult 是 interface（无隐式索引签名），写 Prisma Json 列需显式桥接
            data: {
              status: 'completed',
              resultSnapshot: snapshot as unknown as Prisma.InputJsonValue,
            },
          });
          return snapshot;
        })
        .then((result) => {
          // 事务已提交：补权益缓存失效 / usage 快照 / 状态通知（replay 分支无迁移不触发）
          if (updated) this.subscriptions.afterTransition(tenantId, updated);
          return result;
        });

    try {
      return await attempt();
    } catch (err) {
      if (!(err instanceof IdemPendingError)) throw err;
      // 事务已回滚，事务外读占位行决策（AC-04：并发后到者串行读首者快照）
      const existing = await this.prisma.paymentIdempotency.findUniqueOrThrow({
        where: { idemKey },
      });
      const verdict = resolveIdemConflict(existing, hash, Date.now());
      if (verdict === 'replay') return existing.resultSnapshot as unknown as SubscribeResult;
      if (verdict === 'conflict') {
        bizError(409, ERROR_CODES.IDEMPOTENCY_CONFLICT, '相同的支付请求正在处理中，请勿重复提交');
      }
      // reset：挂起超 5 分钟或失败残留，重置占位后重试一次（UPDATE 重占位）
      return attempt(true);
    }
  }

  /**
   * AC-11/12：全额退款（仅 owner，controller 已拦；二次确认由 confirm: z.literal(true) 兜底）。
   * 退款幂等键与账单绑定：同一张账单终身只允许一次退款。
   */
  async refund(
    invoiceId: string,
    actorId: string,
  ): Promise<{ outcome: 'refunded'; refundTxnNo: string }> {
    const tenantId = requireTenantId();
    const invoice = await this.prisma.invoice.findFirst({ where: { id: invoiceId, tenantId } });
    if (!invoice) bizError(404, ERROR_CODES.NOT_FOUND, '账单不存在');
    if (invoice.status !== 'paid') {
      bizError(409, ERROR_CODES.REFUND_NOT_ALLOWED, '仅已支付账单可退款');
    }
    const idemKey = `${tenantId}:refund:${invoice.id}`;
    try {
      await this.prisma.paymentIdempotency.create({
        data: {
          idemKey,
          tenantId,
          requestHash: 'refund',
          resultSnapshot: {},
          status: 'processing',
        },
      });
    } catch (err) {
      bizError(409, ERROR_CODES.IDEMPOTENCY_CONFLICT, '退款请求已提交或者正在处理，请勿重复提交');
    }

    try {
      let updated: SubscriptionWithPlan | null = null;
      const result = await this.prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT id FROM "invoices" WHERE "id" = ${invoice.id} FOR UPDATE`;
        // 渠道退款
        const refundTxn = await this.gateway.refund({
          tenantId,
          amountCents: invoice.amountCents,
          refIdemKey: idemKey,
          origTxnNo: invoice.gatewayTxnNo ?? '',
        });

        await tx.invoice.update({
          where: { id: invoice.id },
          data: { status: 'refunded', refundedAt: new Date() },
        });
        // 即时降级：active/canceled/past_due → expired 均为合法边，数据保留
        updated = await this.subscriptions.transitionInTx(tx, tenantId, 'expired', {
          source: 'user',
          idemKey,
          invoiceId: invoice.id,
          reason: 'refund',
          actorId,
        });
        const snapshot = { outcome: 'refunded' as const, refundTxnNo: refundTxn.txnNo };
        await tx.paymentIdempotency.update({
          where: { idemKey },
          data: { status: 'completed', resultSnapshot: snapshot },
        });
        return snapshot;
      });
      // 事务已提交：补权益缓存失效 / 快照。通知不重发——下面 finally 已有退款专属通知
      if (updated) this.subscriptions.afterTransition(tenantId, updated, false);
      return result;
    } catch (err) {
      // 失败释放占位，允许重试（快照写入成功前的任何异常都走到这里）
      await this.prisma.paymentIdempotency
        .updateMany({ where: { idemKey, status: 'processing' }, data: { status: 'failed' } })
        .catch(() => undefined);
      throw err;
    } finally {
      void this.notify
        .notifyAdmins({
          tenantId,
          category: 'subscription',
          type: 'subscription.refunded',
          title: '订阅已退款',
          body: `账单 ${invoice.invoiceNo} 已全额退款，权益降级为 Free。`,
          linkUrl: '/app/billing',
        })
        .catch(() => undefined);
    }
  }

  /** AC-13：账单历史（invoices 在租户白名单，tenantId 显式带上也无妨） */
  async listInvoices(page: number, pageSize: number): Promise<InvoiceListResult> {
    const tenantId = requireTenantId();
    const [rows, total] = await Promise.all([
      this.prisma.invoice.findMany({
        where: { tenantId },
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * pageSize,
        take: pageSize,
      }),
      this.prisma.invoice.count({ where: { tenantId } }),
    ]);
    return {
      items: rows.map((r) => ({
        id: r.id,
        invoiceNo: r.invoiceNo,
        planCode: r.planCode,
        periodStart: r.periodStart.toISOString(),
        periodEnd: r.periodEnd.toISOString(),
        amountCents: r.amountCents,
        status: r.status,
        idemKey: r.idemKey,
        createdAt: r.createdAt.toISOString(),
      })),
      total,
      page,
      pageSize,
    };
  }

  /** D-7：全维度用量（订阅页看板），口径与 15 号 QuotaService 一致 */
  async getUsage(): Promise<BillingUsage> {
    const tenantId = requireTenantId();
    const ent = await this.entitlements.get(tenantId);
    const period = new Date().toISOString().slice(0, 7);
    const [members, pendingInvites, storage, aiCalls] = await Promise.all([
      this.prisma.membership.count({ where: { tenantId, status: 'active' } }),
      this.prisma.invite.count({ where: { tenantId, status: 'pending' } }),
      this.prisma.file.aggregate({ where: { tenantId }, _sum: { sizeBytes: true } }),
      this.prisma.usageMonthly.findUnique({
        where: { tenantId_metric_period: { tenantId, metric: 'ai_calls', period } },
      }),
    ]);
    return {
      seats: { used: members + pendingInvites, limit: ent.seatLimit },
      storageBytes: { used: storage._sum.sizeBytes ?? 0, limit: ent.storageLimitBytes },
      aiCalls: { used: aiCalls?.used ?? 0, limit: ent.aiQuotaMonthly },
    };
  }
}
