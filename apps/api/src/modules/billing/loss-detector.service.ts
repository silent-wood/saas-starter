/**
 * 资损监控（18 后端篇 §3.3）四规则。规则③（状态回跳）已在
 * SubscriptionService.transitionInTx 内联上报，这里做 ①②④：
 * ① 同幂等键多条成功入账；② 成功流水金额 ≤0；④ 对账差异 pending>24h。
 *
 * 告警出口走 BillingNotifyService.notifyAdminsAlert（独立路径，绕过偏好过滤），
 * 并按「规则+租户」1 小时窗口去重——tick 每 10 分钟一轮，不去重会刷屏。
 */
import { Inject, Injectable, Logger } from '@nestjs/common';
import { PRISMA } from '../../prisma/prisma.module.ts';
import type { ExtendedPrismaClient } from '../../prisma/prisma.service.ts';
import { BillingNotifyService } from './billing-notify.service.ts';

const DEDUP_WINDOW_MS = 60 * 60_000;
const PENDING_STALE_MS = 24 * 60 * 60_000;

@Injectable()
export class LossDetectorService {
  private readonly logger = new Logger(LossDetectorService.name);
  /** key = `${rule}:${tenantId|global}`，value = 上次告警时间 */
  private readonly lastAlertAt = new Map<string, number>();

  constructor(
    @Inject(PRISMA) private readonly prisma: ExtendedPrismaClient,
    private readonly notify: BillingNotifyService,
  ) {}

  async scan(): Promise<void> {
    await this.detectDuplicateCharge();
    await this.detectNonPositiveAmount();
    await this.detectStaleDiffs();
  }

  /** 规则①：同 refIdemKey 多条成功 charge（重复入账） */
  private async detectDuplicateCharge(): Promise<void> {
    const txns = await this.prisma.gatewayTransaction.findMany({
      where: { type: 'charge', status: 'success', refIdemKey: { not: null } },
      select: { tenantId: true, refIdemKey: true, txnNo: true, amountCents: true },
    });
    const byKey = new Map<string, typeof txns>();
    for (const t of txns) {
      const key = t.refIdemKey!;
      const list = byKey.get(key) ?? [];
      list.push(t);
      byKey.set(key, list);
    }
    for (const [idemKey, list] of byKey) {
      if (list.length < 2) continue;
      const tenantId = list[0]!.tenantId;
      await this.raise('duplicate_charge', tenantId, {
        idemKey,
        txnNos: list.map((t) => t.txnNo),
        totalCents: list.reduce((s, t) => s + t.amountCents, 0),
      });
    }
  }

  /** 规则②：成功流水金额 ≤0（正常路径已被 Mock 网关 422 前置拦截，命中即库被直接改过） */
  private async detectNonPositiveAmount(): Promise<void> {
    const bad = await this.prisma.gatewayTransaction.findMany({
      where: { status: 'success', amountCents: { lte: 0 } },
      select: { tenantId: true, txnNo: true, amountCents: true },
    });
    for (const t of bad) {
      await this.raise('non_positive_amount', t.tenantId, {
        txnNo: t.txnNo,
        amountCents: t.amountCents,
      });
    }
  }

  /** 规则④：reconcile_diffs pending 超 24h */
  private async detectStaleDiffs(): Promise<void> {
    const stale = await this.prisma.reconcileDiff.findMany({
      where: { status: 'pending', createdAt: { lt: new Date(Date.now() - PENDING_STALE_MS) } },
      select: { id: true, diffType: true, gatewayTxnNo: true, invoiceId: true },
      take: 20,
    });
    if (stale.length === 0) return;
    await this.raise('stale_reconcile_diff', 'global', {
      count: stale.length,
      ids: stale.map((d) => d.id).slice(0, 10),
    });
  }

  /** 告警：1h 窗口去重 → 站内必达 + 邮件必发（notifyAdminsAlert 独立路径）+ error 日志 */
  private async raise(
    rule: string,
    tenantId: string,
    detail: Record<string, unknown>,
  ): Promise<void> {
    const dedupKey = `${rule}:${tenantId}`;
    const last = this.lastAlertAt.get(dedupKey);
    if (last && Date.now() - last < DEDUP_WINDOW_MS) return;
    this.lastAlertAt.set(dedupKey, Date.now());

    this.logger.error(`[资损告警] ${rule}: ${JSON.stringify(detail)}`);
    await this.notify.notifyAdminsAlert({
      tenantId,
      type: 'billing.loss_alert',
      title: `资损告警：${rule}`,
      body: `规则 ${rule} 命中，详情 ${JSON.stringify(detail).slice(0, 180)}，请立即核查。`,
      linkUrl: '/app/billing',
    });
  }
}
