/**
 * 时间驱动逻辑的唯一收敛点（18 后端篇 §5）：试用到期 / 宽限期满 / 期末取消到期
 * 三类扫描 + past_due 的 billing-retry。全部条件与 tick 的 at 比较（e2e 用
 * /dev/billing/tick 传模拟时钟推进，绝不与 new Date() 比较）。
 *
 * 降级语义对齐 08 号：有 REDIS_URL 走 BullMQ repeatable（Worker 在
 * billing-scan.processor.ts），无 Redis 时进程内 setInterval——warn 一次不阻断。
 * reconcile 在降级模式下随 tick 跨日触发一次（方案 §5 表第三行）。
 */
import { Inject, Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { PRISMA } from '../../prisma/prisma.module.ts';
import type { ExtendedPrismaClient } from '../../prisma/prisma.service.ts';
import { QueueService } from '../../common/queue/queue.service.ts';
import { tenantContext } from '../../prisma/tenant.extension.ts';
import { SubscriptionService } from './subscription.service.ts';
import { BillingService } from './billing.service.ts';
import { ReconcileService } from './reconcile.service.ts';
import { LossDetectorService } from './loss-detector.service.ts';

const SCAN_INTERVAL_MS = 10 * 60_000;

@Injectable()
export class BillingScanService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(BillingScanService.name);
  private interval: ReturnType<typeof setInterval> | null = null;
  private lastReconcileDay = new Date().toISOString().slice(0, 10);

  constructor(
    @Inject(PRISMA) private readonly prisma: ExtendedPrismaClient,
    private readonly subscriptions: SubscriptionService,
    private readonly billing: BillingService,
    private readonly reconcile: ReconcileService,
    private readonly lossDetector: LossDetectorService,
    private readonly queue: QueueService,
  ) {}

  /** BullMQ 模式由 processor 驱动；降级模式这里起进程内 interval */
  onModuleInit(): void {
    if (this.queue.enabled) return;
    this.logger.warn(
      '[billing-scan 降级] 未配置 REDIS_URL，到期扫描转进程内 setInterval（每 10 分钟）',
    );
    this.interval = setInterval(() => {
      void this.tick().catch((err) => this.logger.error(`tick 失败: ${err as Error}`));
    }, SCAN_INTERVAL_MS);
  }

  async onModuleDestroy(): Promise<void> {
    if (this.interval) clearInterval(this.interval);
  }

  /**
   * 一次扫描。at 是模拟时钟（e2e/演示推进），所有到期判定与 at 比较。
   * 单租户迁移失败只 warn 不中断——一轮扫描扫完所有到期行，别让一坏拖垮全部。
   */
  async tick(at = new Date()): Promise<{ expired: number; retried: number; notified: number }> {
    // ── 三类到期 → expired（一次 findMany 收敛，避免三轮查询）──
    const dueRows = await this.prisma.subscription.findMany({
      where: {
        OR: [
          { status: 'trialing', trialEndsAt: { lte: at } }, // AC-08 试用到期
          { status: 'past_due', graceDeadline: { lte: at } }, // AC-07 宽限期满
          { status: 'canceled', cancelMode: 'period_end', currentPeriodEnd: { lte: at } }, // AC-09 期末取消到期
        ],
      },
      select: { tenantId: true },
    });
    let expired = 0;
    for (const row of dueRows) {
      await this.subscriptions
        .transition(row.tenantId, 'expired', { source: 'job', reason: '到期自动过期' })
        .then(() => {
          expired += 1;
        })
        .catch((err) => this.logger.warn(`到期迁移失败 tenant=${row.tenantId}: ${err as Error}`));
    }

    // ── 弃单关单（20 AC-08）：processing 超 24h → invoice void + txn failed ──
    await this.billing
      .closeStaleOrders(at)
      .catch((err) => this.logger.warn(`关单失败: ${err as Error}`));

    // ── billing-retry（AC-06）：past_due 且仍在宽限期内，每日重试 ──
    // 次数上限由宽限期时长天然约束（3 天宽限 = 最多 3 次），无需计数器。
    // 幂等键服务端确定性生成 `retry-{tenantId}-{period}`：同月重试 replay 只扣一次；
    // 必须带 tenantId——PaymentIdempotency.idemKey 全局唯一，无租户前缀时多租户
    // 共享同键，第二个租户会 replay 第一个租户的支付快照（跨租户串账，e2e FP-6 抓出）。
    // subscribe 依赖 AsyncLocalStorage 租户上下文，tick 无请求态，用 run 包裹。
    const retryRows = await this.prisma.subscription.findMany({
      where: { status: 'past_due', graceDeadline: { gt: at } },
      select: { tenantId: true },
    });
    const period = at.toISOString().slice(0, 7);
    let retried = 0;
    let notified = 0;
    for (const row of retryRows) {
      const r = await tenantContext
        .run({ tenantId: row.tenantId }, () =>
          this.billing.subscribe('pro', 'system', `retry-${row.tenantId}-${period}`),
        )
        .catch(() => null); // createOrder 异常：明天再试
      if (r?.outcome === 'paid') retried += 1;
      if (r?.outcome === 'processing' && r.payUrl) {
        await this.billing.notifyPayPending(row.tenantId, r.payUrl).catch(() => undefined);
        notified += 1;
      }
    }

    // ── reconcile 跨日顺带（仅降级模式；BullMQ 模式有独立每日 scheduler）──
    if (!this.queue.enabled) {
      const day = at.toISOString().slice(0, 10);
      if (day !== this.lastReconcileDay) {
        this.lastReconcileDay = day;
        await this.reconcile.run(at).catch((err) => this.logger.error(`对账失败: ${err as Error}`));
      }
    }

    await this.lossDetector.scan().catch(() => undefined);
    return { expired, retried, notified };
  }
}
