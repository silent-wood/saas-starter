/**
 * 通知类型常量，格式 `域.事件`。与审计动作（audit-actions.ts）是同源事件的
 * 两个出口，但词表各自独立维护——审计记「谁对什么做了什么」，通知记「谁需要知道」，
 * 未来会出现「有通知无审计」或反之的事件，不要用同一张表强行对齐。
 * M4 的 AI 域只进审计（ai.document_delete），本表暂无 ai.* 类型。
 */
export const NOTIFICATION_TYPES = {
  MEMBER_ROLE_CHANGE: 'member.role_change',
  MEMBER_DISABLE: 'member.disable',
  MEMBER_ENABLE: 'member.enable',
  MEMBER_TRANSFER_OWNER: 'member.transfer_owner',
  MEMBER_REMOVE: 'member.remove',
  MEMBER_INVITE_ACCEPTED: 'member.invite_accepted',

  // ── 订阅域（18 方案）：category 'subscription'，收件人 = 租户 owner + admin ──
  SUBSCRIPTION_TRIAL_STARTED: 'subscription.trial_started', // Pro 试用开始（AC-02）
  SUBSCRIPTION_ACTIVATED: 'subscription.activated', // 订阅生效 / 续费成功（AC-04）
  SUBSCRIPTION_PAST_DUE: 'subscription.past_due', // 续费失败进入宽限期（AC-05）
  SUBSCRIPTION_CANCELED: 'subscription.canceled', // 取消成功（期末 / 立即，AC-09/10）
  SUBSCRIPTION_REFUNDED: 'subscription.refunded', // 全额退款，权益即时降级 Free（AC-12）

  // ── 资损告警（18 方案资金三件套）：category 'alert'，邮件偏好恒开 ──
  BILLING_LOSS_ALERT: 'billing.loss_alert', // 重复入账 / 负金额 / 状态回跳 / 对账差异四类异常（AC-14）
} as const;
export type NotificationType = (typeof NOTIFICATION_TYPES)[keyof typeof NOTIFICATION_TYPES];
