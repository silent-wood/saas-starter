import { HttpException, Inject, Injectable } from '@nestjs/common';
import { ERROR_CODES } from '@saas/shared';
import { createHash, randomBytes } from 'node:crypto';
import { PRISMA } from '../../prisma/prisma.module.ts';
import type { ExtendedPrismaClient } from '../../prisma/prisma.service.ts';
import {
  BillEntry,
  ChargeRequest,
  GatewayResult,
  GatewayVerifyError,
  NotifyResult,
  OrderResult,
  PaymentGateway,
} from './payment-gateway.ts';

/** 与真实网关同构（20 方案 §4.3）。auto-confirm：下单即成功，模拟回调即时到达。
 * MOCK_GATEWAY_FORCE_PROCESSING=1 时强制 processing（e2e 演练异步链路主入口）。 */
@Injectable()
export class MockPaymentGateway implements PaymentGateway {
  readonly channel = 'mock';
  /** 下一笔 charge 确定性失败；消费即复位 */
  private failNext = false;
  private failRate: number;
  private forceProcessing: boolean;

  constructor(@Inject(PRISMA) private readonly prisma: ExtendedPrismaClient) {
    this.failRate = Number(process.env.MOCK_GATEWAY_FAIL_RATE ?? 0);
    this.forceProcessing = process.env.MOCK_GATEWAY_FORCE_PROCESSING === '1';
  }

  /** dev 端点调用：标记下一笔失败 */
  markFailNext(): void {
    this.failNext = true;
  }

  /** dev 端点调用：运行时切换强制 processing（20 AC-03/04 e2e 入口） */
  setForceProcessing(on: boolean): void {
    this.forceProcessing = on;
  }

  private async writeTxn(
    req: ChargeRequest,
    type: 'charge' | 'refund',
    status: 'success' | 'failed' | 'processing',
  ): Promise<string> {
    // 资损规则②前置：非正金额直接拒绝，不落流水
    if (req.amountCents <= 0) {
      throw new HttpException(
        { code: ERROR_CODES.VALIDATION_FAILED, message: '金额必须为正数（分）' },
        422,
      );
    }
    const txnNo = `MOCK-${createHash('sha256').update(randomBytes(16)).digest('hex').slice(0, 24).toUpperCase()}`;
    await this.prisma.gatewayTransaction.create({
      data: {
        txnNo,
        tenantId: req.tenantId,
        type,
        amountCents: req.amountCents,
        status,
        refIdemKey: req.refIdemKey,
      },
    });
    return txnNo;
  }

  /** 创建订单 */
  async createOrder(req: ChargeRequest): Promise<OrderResult> {
    const fail = this.failNext || Math.random() < this.failRate;
    this.failNext = false;
    if (fail) {
      const txnNo = await this.writeTxn(req, 'charge', 'failed');
      return { txnNo, status: 'failed' };
    }
    if (this.forceProcessing) {
      const txnNo = await this.writeTxn(req, 'charge', 'processing');
      // payUrl 给模拟收银台链接：与真实渠道同形状（催付 linkUrl/前端二维码源），
      // 同时让 billing-retry 催付分支（r.payUrl 判断）可被 e2e 覆盖
      return { txnNo, status: 'processing', payUrl: `https://mock-gateway.local/pay/${txnNo}` };
    }
    // auto-confirm：流水直接 success（等价「回调即时到达并确认」）
    const txnNo = await this.writeTxn(req, 'charge', 'success');
    return { txnNo, status: 'success' };
  }

  /** 退款 */
  async refund(req: ChargeRequest & { origTxnNo: string }): Promise<GatewayResult> {
    const txnNo = await this.writeTxn(req, 'refund', 'success');
    return { txnNo, status: 'success' };
  }

  async queryBill(date: Date): Promise<BillEntry[]> {
    const day = date.toISOString().slice(0, 10);
    const start = new Date(`${day}T00:00:00Z`);
    const rows = await this.prisma.gatewayTransaction.findMany({
      where: {
        status: 'success',
        createdAt: { gte: start, lt: new Date(start.getTime() + 86_400_000) },
      },
    });
    return rows.map((r) => ({
      txnNo: r.txnNo,
      amountCents: r.amountCents,
      status: 'success',
      type: r.type as 'charge' | 'refund',
      gmtCreate: r.createdAt,
    }));
  }

  handleNotify(): Promise<NotifyResult> {
    // 抛 GatewayVerifyError 而非普通 Error：controller 把它映射为 400 "fail" 应答；
    // 若抛普通 Error 会变成 500，渠道侧会把 5xx 当「通知未送达」持续重发
    throw new GatewayVerifyError('mock 网关无通知协议，dev 演示请用 /dev/billing/notify-simulate');
  }
}
