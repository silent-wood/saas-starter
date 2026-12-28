/**
 * dev 演示端点（18 后端篇 §6）：仅非生产注册（app.module 条件挂载）。
 * 全部 @SkipTenant：需登录但无租户上下文，跨租户运维操作属预期；
 * 绝不能标 @Roles（SkipTenant 下 req.userRole 恒 undefined，RBAC 一律 403）。
 */
import { Body, Controller, Inject, Post } from '@nestjs/common';
import * as z from 'zod';
import { SkipTenant } from '../../common/decorators/skip-tenant.decorator.ts';
import { PRISMA } from '../../prisma/prisma.module.ts';
import type { ExtendedPrismaClient } from '../../prisma/prisma.service.ts';
import { BillingScanService } from '../billing/billing-scan.service.ts';
import { ReconcileService } from '../billing/reconcile.service.ts';
import { LossDetectorService } from '../billing/loss-detector.service.ts';
import { PAYMENT_GATEWAY, type PaymentGateway } from '../billing/payment-gateway.ts';
import { BillingService } from '../billing/billing.service.ts';

// 宽松用 z.string()：zod4 的 z.string().datetime() 属过渡 API，演练端点不必强校验格式
const tickSchema = z.object({ at: z.string().optional() });

@Controller('dev')
export class DevController {
  constructor(
    private readonly scan: BillingScanService,
    @Inject(PAYMENT_GATEWAY) private readonly gateway: PaymentGateway,
    private readonly billing: BillingService,
    private readonly reconcile: ReconcileService,
    private readonly lossDetector: LossDetectorService,
    @Inject(PRISMA) private readonly prisma: ExtendedPrismaClient,
  ) {}

  /** 手动推进到期扫描（e2e 时钟入口）：body {at: ISO} 可模拟未来时刻 */
  @Post('billing/tick')
  @SkipTenant()
  tick(@Body({ schema: tickSchema }) body: { at?: string }) {
    return this.scan.tick(body.at ? new Date(body.at) : undefined);
  }

  /** 下一笔模拟支付确定性失败（AC-05/06 演练主入口；仅 mock 网关支持） */
  @Post('gateway/fail-next')
  @SkipTenant()
  failNext() {
    if (typeof this.gateway.markFailNext !== 'function') {
      return { ok: false, reason: '当前 provider 不支持失败注入（仅 mock）' };
    }
    this.gateway.markFailNext();
    return { ok: true };
  }

  /** 运行时切换 mock 强制 processing（20 AC-03/04 e2e 入口；仅 mock 网关支持） */
  @Post('gateway/force-processing')
  @SkipTenant()
  forceProcessing(@Body({ schema: z.object({ on: z.boolean() }) }) body: { on: boolean }) {
    const mock = this.gateway as { setForceProcessing?: (on: boolean) => void };
    if (typeof mock.setForceProcessing !== 'function') {
      return { ok: false, reason: '当前 provider 不支持（仅 mock）' };
    }
    mock.setForceProcessing(body.on);
    return { ok: true };
  }

  /** 手动触发对账（AC-13） */
  @Post('reconcile/run')
  @SkipTenant()
  runReconcile() {
    return this.reconcile.run();
  }

  /** 资损告警演练（AC-14）：写同幂等键双条成功入账 + 负金额行 → 扫描触发告警。
   * body {tenantId?} 可指定告警落哪个租户（e2e 传真实租户断言站内信）；默认 sim-tenant（无 membership，落 0 人仅日志） */
  @Post('alerts/simulate')
  @SkipTenant()
  async simulateAlerts(
    @Body({ schema: z.object({ tenantId: z.string().optional() }) }) body: { tenantId?: string },
  ) {
    const tid = body.tenantId ?? 'sim-tenant';
    const tag = `SIM-${Date.now()}`;
    await this.gateway.createOrder({ tenantId: tid, amountCents: 2900, refIdemKey: tag });
    await this.gateway.createOrder({ tenantId: tid, amountCents: 2900, refIdemKey: tag });
    // 负金额行不能走 gateway.charge——资损规则②前置会 422 拒收；演练须直接写库
    await this.prisma.gatewayTransaction.create({
      data: {
        txnNo: `MOCK-SIM-${tag}`,
        tenantId: tid,
        type: 'charge',
        amountCents: -500,
        status: 'success',
        refIdemKey: `${tag}-neg`,
      },
    });
    await this.lossDetector.scan();
    return { ok: true, tag };
  }

  @Post('billing/notify-simulate')
  @SkipTenant()
  async notifySimulate(
    @Body({
      schema: z.object({
        scenario: z.enum(['valid', 'replay', 'amount-mismatch', 'closed', 'after-close']),
        txnNo: z.string(),
      }),
    })
    body: {
      scenario: 'valid' | 'replay' | 'amount-mismatch' | 'closed' | 'after-close';
      txnNo: string;
    },
  ) {
    const txn = await this.prisma.gatewayTransaction.findUniqueOrThrow({
      where: { txnNo: body.txnNo },
    });
    const amount = body.scenario === 'amount-mismatch' ? txn.amountCents + 100 : txn.amountCents;
    const tradeStatus =
      body.scenario === 'closed' || body.scenario === 'after-close'
        ? ('closed' as const)
        : ('paid' as const);
    const first = await this.billing.confirmPayment({
      outTradeNo: body.txnNo,
      tradeStatus,
      amountCents: amount,
    });
    const second =
      body.scenario === 'replay'
        ? await this.billing.confirmPayment({
            outTradeNo: body.txnNo,
            tradeStatus: 'paid',
            amountCents: txn.amountCents,
          })
        : undefined;
    return { first, second: second ?? null };
  }
}
