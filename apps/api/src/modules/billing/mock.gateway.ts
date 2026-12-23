import { HttpException, Inject, Injectable } from '@nestjs/common';
import { ERROR_CODES } from '@saas/shared';
import { createHash, randomBytes } from 'node:crypto';
import { PRISMA } from '../../prisma/prisma.module.ts';
import type { ExtendedPrismaClient } from '../../prisma/prisma.service.ts';

export interface ChargeRequest {
  tenantId: string;
  amountCents: number;
  refIdemKey: string;
}

export interface GatewayResult {
  txnNo: string;
  status: 'success' | 'failed';
}

export const PAYMENT_GATEWAY = 'PAYMENT_GATEWAY';

/** 策略接口：替换真实渠道时新增实现 + DI 切换，业务层零改动 */
export interface PaymentGateway {
  charge(req: ChargeRequest): Promise<GatewayResult>;
  refund(req: ChargeRequest & { origTxnNo: string }): Promise<GatewayResult>;
  listSuccessTxns(since: Date): Promise<
    {
      txnNo: string;
      tenantId: string;
      amountCents: number;
      refIdemKey: string | null;
    }[]
  >;
}

/**
 * MockPaymentGateway：与真实网关同构的接口契约，流水落 gateway_transactions。
 * 失败注入两通道：MOCK_GATEWAY_FAIL_RATE 背景噪音；failNext 确定性失败（测试主用）。
 */
@Injectable()
export class MockPaymentGateway implements PaymentGateway {
  /** 下一笔 charge 确定性失败；消费即复位 */
  private failNext = false;
  private failRate: number;

  constructor(@Inject(PRISMA) private readonly prisma: ExtendedPrismaClient) {
    this.failRate = Number(process.env.MOCK_GATEWAY_FAIL_RATE ?? 0);
  }

  /** dev 端点调用：标记下一笔失败 */
  markFailNext(): void {
    this.failNext = true;
  }

  private async writeTxn(
    req: ChargeRequest,
    type: 'charge' | 'refund',
    status: 'success' | 'failed',
  ): Promise<GatewayResult> {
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
    return { txnNo, status };
  }

  async charge(req: ChargeRequest): Promise<GatewayResult> {
    const fail = this.failNext || Math.random() < this.failRate;
    this.failNext = false;
    return this.writeTxn(req, 'charge', fail ? 'failed' : 'success');
  }

  async refund(req: ChargeRequest & { origTxnNo: string }): Promise<GatewayResult> {
    // Mock 退款恒成功；真实渠道的退款失败属网关域，演示不展开
    return this.writeTxn(req, 'refund', 'success');
  }

  async listSuccessTxns(since: Date) {
    return this.prisma.gatewayTransaction.findMany({
      where: { status: 'success', createdAt: { gte: since } },
      select: { txnNo: true, tenantId: true, amountCents: true, refIdemKey: true },
    });
  }
}
