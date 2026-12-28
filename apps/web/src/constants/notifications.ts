/**
 * 通知展示辅助：标题/正文在写入时已经定稿落库，读侧零拼接
 * 这里指提供列表的类别与筛选展示。
 */
export const NOTIFICATION_CATEGORY_LABEL = {
  subscription: '订阅',
  member: '成员',
  system: '系统',
  alert: '告警',
} as const;

export const NOTIFICATION_CATEGORY_COLOR = {
  subscription: 'blue',
  member: 'geekblue',
  system: 'default',
  alert: 'volcano',
} as const;
