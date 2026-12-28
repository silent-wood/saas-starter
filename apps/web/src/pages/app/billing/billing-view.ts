import type { InvoiceView, SubStatus } from '@saas/shared';

/** 订阅状态 -> 徽标。canceled 的三种取消方式靠 Banner 区分，不在徽标里展开 */
export const STATUS_META: Record<SubStatus, { label: string; color: string }> = {
  none: { label: '未订阅', color: 'default' },
  trialing: { label: '试用中', color: 'processing' },
  active: { label: '生效中', color: 'success' },
  past_due: { label: '宽限期', color: 'warning' },
  canceled: { label: '已取消', color: 'error' },
  expired: { label: '已过期', color: 'default' },
};

/** 账单状态 -> 徽标（processing = 已下单待回调确认，20 号） */
export const INVOICE_STATUS_META: Record<InvoiceView['status'], { label: string; color: string }> =
  {
    processing: { label: '待支付', color: 'processing' },
    paid: { label: '已支付', color: 'success' },
    refunded: { label: '已退款', color: 'purple' },
    void: { label: '已作废', color: 'default' },
    failed: { label: '支付失败', color: 'error' },
  };

/** 分 → ¥ 字符串。金额一律以分存储，展示层才除 100；toFixed 防浮点尾数 */
export function formatCents(cents: number): string {
  return `¥${(cents / 100).toFixed(2)}`;
}

/** 字节 → 人类可读（1024 进制逐级换算；存储口径见 billingUsageSchema 注释） */
export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let v = bytes;
  let i = -1;
  do {
    v /= 1024;
    i += 1;
  } while (v >= 1024 && i < units.length - 1);
  return `${v >= 100 ? Math.round(v) : v.toFixed(1)} ${units[i]}`;
}

/** 截止时间 → 剩余天数（向上取整；已到期/当天为 0，不出现负数误导） */
export function daysLeft(iso: string, now = Date.now()): number {
  const diff = new Date(iso).getTime() - now;
  if (diff <= 0) return 0;
  return Math.ceil(diff / 86_400_000);
}

/** 用量百分比：limit<=0 恒 0，超用封顶 100（进度条语义） */
export function usagePercent(used: number, limit: number): number {
  if (limit <= 0) return 0;
  return Math.min(100, Math.round((used / limit) * 100));
}
