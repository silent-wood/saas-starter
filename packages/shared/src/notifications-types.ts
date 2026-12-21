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
} as const;
export type NotificationType = (typeof NOTIFICATION_TYPES)[keyof typeof NOTIFICATION_TYPES];
