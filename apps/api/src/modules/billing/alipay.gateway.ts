import { HttpException, Inject, Injectable, Logger } from '@nestjs/common';
import { ERROR_CODES } from '@saas/shared';
import {
  BillEntry,
  ChargeRequest,
  GatewayResult,
  GatewayVerifyError,
  NotifyResult,
  OrderResult,
  PaymentGateway,
} from './payment-gateway.ts';
import { PRISMA } from '../../prisma/prisma.module.ts';
import type { ExtendedPrismaClient } from '../../prisma/prisma.service.ts';
import { AlipaySdk } from 'alipay-sdk';
/** 分 → 元字符串（沙箱金额格式 "0.01"）；BigInt 避免浮点误差 */
function centsToYuan(cents: number): string {
  return `${BigInt(cents) / 100n}.${String(BigInt(cents) % 100n).padStart(2, '0')}`;
}

/** 元字符串 → 分（回调金额比对统一口径） */
function yuanToCents(yuan: string): number {
  return Math.round(Number.parseFloat(yuan) * 100);
}

/**
 * 支付宝沙箱网关（20 方案 §4.3）。公钥模式：ALIPAY_APP_ID / ALIPAY_PRIVATE_KEY /
 * ALIPAY_PUBLIC_KEY / ALIPAY_GATEWAY（沙箱 https://openapi-sandbox.dl.alipaydev.com/gateway.do）。
 * precreate（当面付扫码）最简链路：下单返回二维码，前端渲染图片。
 */
@Injectable()
export class AlipayPaymengGateway implements PaymentGateway {
  readonly channel = 'alipay';
  private readonly logger: Logger = new Logger(AlipayPaymengGateway.name);
  private readonly sdk: AlipaySdk;

  constructor(@Inject(PRISMA) private readonly prisma: ExtendedPrismaClient) {
    const appId = process.env.ALIPAY_APP_ID;
    const privateKey = process.env.ALIPAY_PRIVATE_KEY;
    const alipayPublicKey = process.env.ALIPAY_PUBLIC_KEY;

    if (!appId || !privateKey || !alipayPublicKey) {
      throw new Error('ALIPAY_* 配置确实，无法实例化沙箱网关');
    }
    this.sdk = new AlipaySdk({
      appId,
      privateKey,
      alipayPublicKey,
      gateway: process.env.ALIPAY_GATEWAY,
      // 沙箱密钥工具默认 PKCS8；与平台登记格式一致，二者不匹配会 invalid-signature
      keyType: (process.env.ALIPAY_KEY_TYPE as 'PKCS1' | 'PKCS8') ?? 'PKCS8',
    });
  }

  /**
   * 资金流水落库（与 mock.gateway.writeTxn 同构）：20 号施工遗漏修复——
   * 原实现 precreate 成功后只返回 txnNo 不落 gateway_transactions 行，导致
   * confirmPayment 查无此单（回调被丢弃）、两段式确认段的行锁与幂等锚点全缺。
   * 资损规则②前置：非正金额直接拒绝，不落流水。
   */
  private async writeTxn(req: ChargeRequest, txnNo: string): Promise<void> {
    if (req.amountCents <= 0) {
      throw new HttpException(
        { code: ERROR_CODES.VALIDATION_FAILED, message: '金额必须为正数（分）' },
        422,
      );
    }
    await this.prisma.gatewayTransaction.create({
      data: {
        txnNo,
        tenantId: req.tenantId,
        type: 'charge',
        amountCents: req.amountCents,
        status: 'processing',
        refIdemKey: req.refIdemKey,
      },
    });
  }

  async createOrder(req: ChargeRequest): Promise<OrderResult> {
    const txnNo = `ALI-${Date.now()}-${Math.random().toString(36).slice(2, 8).toUpperCase()}`;
    await this.writeTxn(req, txnNo);
    const result = await this.sdk.exec('alipay.trade.precreate', {
      bizContent: {
        out_trade_no: txnNo,
        total_amount: centsToYuan(req.amountCents),
        subject: 'SaaS Starter Pro 订阅',
        body: `tenant:${req.tenantId}`, // 渠道账单回溯租户的锚点
      },
      notifyUrl: process.env.ALIPAY_NOTIFY_URL, // 内网穿透公网地址
    });
    if (result.code !== '10000' || !result.qrCode) {
      // 下单失败：流水置 failed 留痕（钱未出系统，幂等键随 subscribe 段走 failed/reset 语义）
      await this.prisma.gatewayTransaction
        .update({ where: { txnNo }, data: { status: 'failed' } })
        .catch(() => undefined);
      throw new Error(`precreate 失败: ${result.code} ${result.msg ?? ''}`);
    }
    return { txnNo, status: 'processing', payUrl: result.qrCode };
  }

  async handleNotify(
    _headers: Record<string, string>,
    params: Record<string, string>,
  ): Promise<NotifyResult> {
    // checkNotifySignV2 不再 decode 参数值（官方推荐替代 checkNotifySign，#45）
    const ok = this.sdk.checkNotifySignV2(params);
    if (!ok) throw new GatewayVerifyError('notify 验签失败');
    if (params.app_id !== process.env.ALIPAY_APP_ID) {
      throw new GatewayVerifyError('app_id 不匹配（防跨应用重放）');
    }
    const tradeStatus = params.trade_status;
    if (
      tradeStatus !== 'TRADE_SUCCESS' &&
      tradeStatus !== 'TRADE_FINISHED' &&
      tradeStatus !== 'TRADE_CLOSED'
    ) {
      this.logger.warn(`忽略通知 trade_status=${tradeStatus} out_trade_no=${params.out_trade_no}`);
      return null as unknown as NotifyResult; // controller 判 null 直接应答 success
    }
    return {
      outTradeNo: params.out_trade_no,
      tradeStatus: tradeStatus === 'TRADE_CLOSED' ? 'closed' : 'paid',
      amountCents: yuanToCents(params.total_amount),
    };
  }

  async refund(req: ChargeRequest & { origTxnNo: string }): Promise<GatewayResult> {
    const result = await this.sdk.exec('alipay.trade.refund', {
      bizContent: {
        out_trade_no: req.origTxnNo,
        refund_amount: centsToYuan(req.amountCents),
        out_request_no: `${req.origTxnNo}-r1`, // 同单多次退款需递增，当前仅全额退一次
      },
    });
    if (result.code !== '10000') throw new Error(`refund 失败: ${result.code} ${result.msg ?? ''}`);
    return { txnNo: req.origTxnNo, status: 'success' };
  }

  /** 沙箱日账单：查询下载地址 → curl 下载 zip → 解压 CSV（GBK 编码）解析 */
  async queryBill(date: Date): Promise<BillEntry[]> {
    const day = date.toISOString().slice(0, 10);
    const res = await this.sdk.exec('alipay.data.dataservice.bill.downloadurl.query', {
      bizContent: { bill_type: 'trade', bill_date: day.replaceAll('-', '') },
    });
    if (res.code !== '10000' || !res.downloadUrl) return [];
    // zip + GBK 解析属步骤 9 后的沙箱联调增强，先返回空集保证主链路可用；
    // 真实解析实现见文末「沙箱联调」节
    this.logger.warn(`账单待解析: ${res.downloadUrl}（day=${day}）`);
    return [];
  }
}
