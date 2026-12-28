export interface ChargeRequest {
  tenantId: string;
  amountCents: number;
  refIdemKey: string;
}

export interface GatewayResult {
  txnNo: string;
  status: 'success' | 'failed';
}

export interface OrderResult {
  txnNo: string;
  status: 'processing' | 'success' | 'failed';
  payUrl?: string;
}

export interface NotifyResult {
  outTradeNo: string;
  tradeStatus: 'paid' | 'closed';
  amountCents: number;
}

export interface BillEntry {
  txnNo: string;
  amountCents: number;
  status: 'success';
  type: 'charge' | 'refund';
  gmtCreate: Date;
}

/** 验签失败信号： controller 映射 400 */
export class GatewayVerifyError extends Error {}

export const PAYMENT_GATEWAY = 'PAYMENT_GATEWAY';

/**
 * 策略接口 v2（20 方案 §4.3）：统一异步化——所有渠道走
 * createOrder → (processing) → 渠道回调 → 业务确认段。
 * mock 的 auto-confirm 用「下单即成功」模拟回调即时到达，业务层代码两渠道零差异。
 */
export interface PaymentGateway {
  /** 渠道标识：'mock' | 'alipay'，幂等键与日志使用 */
  readonly channel: string;
  createOrder(req: ChargeRequest): Promise<OrderResult>;
  /** 验签 + 解析异步通知；验签失败抛 GatewayVerifyError */
  handleNotify(
    headers: Record<string, string>,
    params: Record<string, string>,
  ): Promise<NotifyResult>;
  refund(req: ChargeRequest & { origTxnNo: string }): Promise<GatewayResult>;
  /** 渠道日账单（对账数据源统一入口，reconcile 唯一渠道侧来源） */
  queryBill(date: Date): Promise<BillEntry[]>;
  /** dev 失败注入（仅 mock 支持；接口可选，真实渠道不实现） */
  markFailNext?(): void;
}
