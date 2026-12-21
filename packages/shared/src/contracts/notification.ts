import * as z from 'zod';

/**
 * 站内信条目（12 号通知中心）。
 * 注意与审计（audit_logs）的分工：同一批事件的两个出口——审计是租户级、
 * 记操作者、合规语义；站内信是用户级、记接收者、可读语义，不共表。
 * M4 的 AI 域事件只进审计（ai.document_delete），不产生站内信。
 */
export const notificationItemSchema = z.object({
  id: z.string(),
  /** 事件类型码，取值见 NOTIFICATION_TYPES（格式 `域.事件`，与审计动作码同风格但词表独立） */
  type: z.string(),
  title: z.string(),
  /** 分类：顶栏通知中心的 Tab 分组维度；与 preference 的四开关无映射关系 */
  category: z.enum(['subscription', 'member', 'system', 'alert']),
  body: z.string(),
  /** 站内跳转相对路径（前端 router.push 直用），无落地页时 null */
  linkUrl: z.string().nullable(),
  readAt: z.string().nullable(), // null = 未读；日期一律字符串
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
