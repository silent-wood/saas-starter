import {
  type BillingUsage,
  type CancelInput,
  type InvoiceListResult,
  type OrderStatusResult,
  type RefundResult,
  type SubscribeInput,
  type SubscribeResult,
  type SubscriptionView,
} from '@saas/shared';
import { api } from './client';

/**
 * 计费域接口（18 方案）。幂等键由后端按「租户:套餐:周期」组装（D 决策修订：
 * 不走 Idempotency-Key header），同月内重试天然命中同一键并回放首者快照。
 */
export const billingApi = {
  /** 订阅页试图（全员可读，member 只读） */
  getSubscription: () => api.get<SubscriptionView>('/billing/subscription'),
  /** 全维度用量看板 */
  getUsage: () => api.get<BillingUsage>('/billing/usage'),
  /** 查单轮询（20 AC-12）：subscribe 返回 processing 后 2s 一次 */
  getOrderStatus: (txnNo: string) => api.get<OrderStatusResult>(`/billing/orders/${txnNo}`),
  /** 账单历史 */
  listInvoices: (page: number, pageSize: number) =>
    api.get<InvoiceListResult>('/billing/invoices', { params: { pageSize, page } }),
  /** 发起试用 （admin/owner, 每租户一次，重复 409 TRIAL_USED） */
  startTrial: () => api.post<unknown>('/billing/trial'),
  /** 订阅/续费：支付失败不抛错，按 outcome 分支提示 */
  subscribe: (body: SubscribeInput) => api.post<SubscribeResult>('/billing/subscribe', body),
  /** 取消（仅owner， 后端@Role('owner')整体拦截），period_end: 期末 / immediate 立即 */
  cancel: (body: CancelInput) => api.post<unknown>('/billing/cancel', body),
  /** 退款（仅owner）：confirm 恒 为true,后端 z.literal(true)二次确认兜底 */
  refund: (invoiceId: string) =>
    api.post<RefundResult>('/billing/refund', { invoiceId, confirm: true }),
};
