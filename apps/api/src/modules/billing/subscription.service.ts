import { HttpException, Inject, Injectable } from '@nestjs/common';
import { PRISMA } from '../../prisma/prisma.module.ts';
import type { ExtendedPrismaClient } from '../../prisma/prisma.service.ts';
import { EntitlementsService } from './entitlements.service.ts';
import { BillingNotifyService } from './billing-notify.service.ts';
import type { Prisma } from '../../generated/prisma/client.ts';
import { ERROR_CODES, SubStatus } from '@saas/shared';
import { assertTransition } from './subscription.state-machine.ts';
import { requireTenantId } from '../../prisma/tenant.extension.ts';

const TRIAL_DAYS = 14;
const GRACE_DAYS = 3;
const PERIOD_DAYS = 30;

/** 带 plan 的订阅行（getOrCreate / transition 全部 include plan，裸 Subscription 没有 plan 属性） */
export type SubscriptionWithPlan = Prisma.SubscriptionGetPayload<{ include: { plan: true } }>;

/**
 * $transaction 交互式回调里的 tx 类型（含租户扩展的动态客户端）。
 * 裸 Prisma.TransactionClient 与它结构不兼容（TS2345），必须从 ExtendedPrismaClient
 * 的 $transaction 最后一个重载（交互式）反推：Parameters 两层取到回调首参。
 */
export type BillingTx = Parameters<Parameters<ExtendedPrismaClient['$transaction']>[0]>[0];

function bizError(status: number, code: string, message: string): never {
  throw new HttpException({ code, message }, status);
}

const CANCEL_MODE_LABEL = { period_end: '期末取消', immediate: '立即取消' } as const;

/** 每个目标状态要写的字段增量（幂等键/账单/来源之外的状态字段） */
function targetPatch(
  to: SubStatus,
  now: Date,
  extra: { reason?: string; planId?: string; cancelMode?: 'period_end' | 'immediate' },
): Prisma.SubscriptionUpdateInput {
  const base: Prisma.SubscriptionUpdateInput = { canceledReason: extra.reason ?? null };
  switch (to) {
    case 'trialing':
      return {
        ...base,
        plan: { connect: { id: extra.planId! } },
        trialStartedAt: now,
        trialEndsAt: new Date(now.getTime() + TRIAL_DAYS * 86_400_000),
      };
    case 'active':
      return {
        ...base,
        plan: extra.planId ? { connect: { id: extra.planId } } : undefined,
        currentPeriodStart: now,
        currentPeriodEnd: new Date(now.getTime() + PERIOD_DAYS * 86_400_000),
        graceDeadline: null,
        canceledAt: null,
        cancelMode: null,
      };
    case 'past_due':
      return { ...base, graceDeadline: new Date(now.getTime() + GRACE_DAYS * 86_400_000) };
    case 'canceled':
      // cancelMode 必须结构化落库：权益保留语义（期末取消保留至期末）靠它判定，
      // 只拼进 reason 文本的话 resolve() 读不到，权益会立即降 Free
      return { ...base, canceledAt: now, cancelMode: extra.cancelMode ?? null };
    case 'expired':
      return { ...base, currentPeriodEnd: null, graceDeadline: null };
    default:
      return base;
  }
}

interface TransitionOpts {
  source: 'user' | 'system' | 'job' | 'gateway_callback';
  idemKey?: string;
  invoiceId?: string;
  reason?: string;
  planId?: string;
  actorId?: string;
  /** 取消模式（仅 to=canceled 有意义）：期末取消权益保留至期末，立即取消即刻降 Free */
  cancelMode?: 'period_end' | 'immediate';
}

/**
 * 订阅服务：transition 是唯一迁移入口（18 后端篇 §1）。
 * 事务内：校验迁移边 → 更新 subscriptions + 写 subscription_events；
 * 提交后：权益缓存失效 + 快照 + 站内通知。非法迁移抛 409 且事务回滚。
 */
@Injectable()
export class SubscriptionService {
  constructor(
    @Inject(PRISMA) private readonly prisma: ExtendedPrismaClient,
    private readonly entitlements: EntitlementsService,
    private readonly notify: BillingNotifyService,
  ) {}

  /** 懒建：租户首个计费操作时补 none 行（planId 用 Free） */
  async getOrCreate(tenantId: string): Promise<SubscriptionWithPlan> {
    const existing = await this.prisma.subscription.findUnique({
      where: { tenantId },
      include: { plan: true },
    });
    if (existing) return existing;
    const free = await this.prisma.plan.findUniqueOrThrow({ where: { code: 'free' } });
    const row = this.prisma.subscription.create({
      data: { tenantId, planId: free.id, status: 'none' },
      include: { plan: true },
    });
    return row;
  }

  /** 事务外入口：开事务 → transitionInTx；提交后副作用（缓存失效/通知/快照） */
  async transition(
    tenantId: string,
    to: SubStatus,
    opts: TransitionOpts,
  ): Promise<SubscriptionWithPlan> {
    const updated = await this.prisma.$transaction((tx) =>
      this.transitionInTx(tx, tenantId, to, opts),
    );
    this.afterTransition(tenantId, updated);
    return updated;
  }

  /**
   * 事务内版本：BillingService.subscribe 已在事务里，必须复用同一事务
   * （嵌套 $transaction 会开独立连接，锁等待造成死锁）。非法迁移先抛，
   * 事件表无新行靠事务回滚保证；回跳类迁移异步上报资损告警（步骤 8 消费）。
   */
  async transitionInTx(
    tx: BillingTx,
    tenantId: string,
    to: SubStatus,
    opts: TransitionOpts,
  ): Promise<SubscriptionWithPlan> {
    const sub = await tx.subscription.findUnique({ where: { tenantId }, include: { plan: true } });
    if (!sub) bizError(404, ERROR_CODES.NOT_FOUND, '订阅不存在');
    try {
      assertTransition(sub.status, to);
    } catch (err) {
      // 回跳是资损监控规则之三：告警走响应外异步，不阻塞 409 返回
      void this.notify
        .notifyAdmins({
          tenantId,
          category: 'alert',
          type: 'billing.loss_alert',
          title: '资损告警：状态回跳',
          body: `检测到非法迁移 ${sub.status} → ${to}，请立即核查。`,
          linkUrl: '/app/billing',
        })
        .catch(() => undefined);
      throw err;
    }
    const patch = targetPatch(to, new Date(), {
      reason: opts.reason,
      planId: opts.planId,
      cancelMode: opts.cancelMode,
    });
    const row = await tx.subscription.update({
      where: { id: sub.id },
      // status 不在 targetPatch 里（它只管字段增量）：目标状态在这里统一落库，
      // 漏写则行状态停在旧值——事件表记了迁移但权益解析仍按旧状态回 Free
      data: { ...patch, status: to, updatedBy: opts.actorId ?? null },
      include: { plan: true },
    });
    await tx.subscriptionEvent.create({
      data: {
        tenantId,
        subscriptionId: sub.id,
        fromStatus: sub.status,
        toStatus: to,
        triggerSource: opts.source,
        idemKey: opts.idemKey ?? null,
        invoiceId: opts.invoiceId ?? null,
        detail: { reason: opts.reason ?? null, actorId: opts.actorId ?? null },
      },
    });
    return row;
  }

  /** AC-18：订阅生效写 usage_monthly.limit_snapshot（当月已用口径不变）；状态通知。
   * 公开给 BillingService（subscribe/refund 自开事务直调 transitionInTx）在事务提交后
   * 补同一份副作用——漏调则权益缓存 60s 内读到旧值（实测：重订阅后页面延迟回 Pro）。 */
  afterTransition(tenantId: string, sub: SubscriptionWithPlan, notify = true): void {
    this.entitlements.invalidate(tenantId);
    void this.writeSnapshotAndNotify(tenantId, sub, notify).catch(() => undefined);
  }

  private async writeSnapshotAndNotify(
    tenantId: string,
    sub: SubscriptionWithPlan,
    notify = true,
  ): Promise<void> {
    if (sub.status === 'active' || sub.status === 'trialing') {
      const period = new Date().toISOString().slice(0, 7);
      // ⚠️ 复合唯一键名以 15 号建的 usage_monthly 实际 @@unique([tenantId, metric, period]) 命名为准
      await this.prisma.usageMonthly.upsert({
        where: { tenantId_metric_period: { tenantId, metric: 'ai_calls', period } },
        update: { limitSnapshot: sub.plan.aiQuotaMonthly },
        create: {
          tenantId,
          metric: 'ai_calls',
          period,
          used: 0,
          limitSnapshot: sub.plan.aiQuotaMonthly,
        },
      });
    }
    const titles: Partial<Record<SubStatus, string>> = {
      trialing: 'Pro 试用已开始',
      active: '订阅已生效',
      past_due: '续费失败，已进入宽限期',
      canceled: '订阅已取消',
      expired: '订阅已过期',
    };
    const title = titles[sub.status];
    if (title && notify) {
      await this.notify.notifyAdmins({
        tenantId,
        category: 'subscription',
        type: `subscription.${sub.status}`,
        title,
        body: `当前套餐：${sub.plan.name}`,
        linkUrl: '/app/billing',
      });
    }
  }

  /** AC-02：发起试用（请求态入口，tenantId 取自 tenantContext） */
  async startTrial(actorId: string): Promise<SubscriptionWithPlan> {
    const tenantId = requireTenantId();
    const sub = await this.getOrCreate(tenantId);
    if (sub.trialStartedAt !== null) {
      bizError(409, ERROR_CODES.TRIAL_USED, '试用机会已使用，可直接订阅 Pro');
    }
    const pro = await this.prisma.plan.findUniqueOrThrow({ where: { code: 'pro' } });
    return this.transition(tenantId, 'trialing', { source: 'user', planId: pro.id, actorId });
  }

  /** AC-09/10：取消（期末 / 立即）。controller 已 @Roles('owner')，此处 role 兜底 */
  async cancel(
    mode: 'period_end' | 'immediate',
    reason?: string,
    actorRole?: string,
  ): Promise<SubscriptionWithPlan> {
    if (mode === 'immediate' && actorRole !== 'owner') {
      bizError(403, ERROR_CODES.ROLE_DENIED, '无权执行该操作');
    }
    return this.transition(requireTenantId(), 'canceled', {
      source: 'user',
      cancelMode: mode,
      reason: `${CANCEL_MODE_LABEL[mode]}${reason ? `：${reason}` : ''}`,
    });
  }

  /** 订阅页只读视图（AC-01） */
  async getView() {
    const tenantId = requireTenantId();
    const sub = await this.getOrCreate(tenantId);
    const ent = await this.entitlements.get(tenantId);
    return {
      status: sub.status,
      planCode: sub.plan.code,
      cancelMode: sub.cancelMode,
      trialEndsAt: sub.trialEndsAt?.toISOString() ?? null,
      currentPeriodEnd: sub.currentPeriodEnd?.toISOString() ?? null,
      graceDeadline: sub.graceDeadline?.toISOString() ?? null,
      trialUsed: sub.trialStartedAt !== null,
      entitlements: {
        planCode: ent.planCode,
        seatLimit: ent.seatLimit,
        aiQuotaMonthly: ent.aiQuotaMonthly,
        storageLimitBytes: ent.storageLimitBytes,
      },
    };
  }
}
