import * as z from 'zod';

/** 站内信条目。readAt： null 表示未读 */
export const notificationItemSchema = z.object({
  id: z.string(),
  type: z.string(),
  title: z.string(),
  category: z.enum(['subscription', 'member', 'system', 'alert']),
  body: z.string(),
  linkUrl: z.string().nullable(),
  readAt: z.string().nullable(), // 日期一律字符串
  createdAt: z.string(),
});
export const notificationListQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
  /** 读状态筛选：all 不筛；unread 只看未读；read 只看已读（unreadOnly 的超集） */
  status: z.enum(['all', 'unread', 'read']).default('all'),
  category: z.enum(['subscription', 'member', 'system', 'alert']).optional(),
  /**
   * 时间范围（createdAt）。与 audit.ts 同款：`z.iso.datetime({ offset: true })`
   * 同时接受 `…Z` 与 `…+08:00`；前端 dateRange transform 输出整天边界的 ISO
   */
  from: z.iso.datetime({ offset: true }).optional(),
  to: z.iso.datetime({ offset: true }).optional(),
});
export const notificationListResultSchema = z.object({
  items: z.array(notificationItemSchema),
  total: z.number().int().min(0),
  unreadCount: z.number().int().min(0), // 列表随带，省一次请求
});
export type NotificationItem = z.infer<typeof notificationItemSchema>;
export type NotificationListQuery = z.infer<typeof notificationListQuerySchema>;
export type NotificationListResult = z.infer<typeof notificationListResultSchema>;
