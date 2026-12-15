/** 通知类型常量，格式 `域.事件` */
export const NOTIFICATION_TYPES = {
  MEMBER_ROLE_CHANGE: 'member.role_change',
  MEMBER_DISABLE: 'member.disable',
  MEMBER_ENABLE: 'member.enable',
  MEMBER_TRANSFER_OWNER: 'member.transfer_owner',
  MEMBER_REMOVE: 'member.remove',
  MEMBER_INVITE_ACCEPTED: 'member.invite_accepted',
} as const;
export type NotificationType = (typeof NOTIFICATION_TYPES)[keyof typeof NOTIFICATION_TYPES];
