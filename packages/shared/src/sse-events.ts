import * as z from 'zod';

/**
 * SSE 事件类型全集（19 方案 §2.2）。heartbeat 仅保活，前端不注册回调即忽略。
 * 命名空间导入 zod 是仓库纪律：默认导入会让消费方类型静默退化 any。
 */
export const SSE_EVENT_TYPES = [
  'notification',
  'resources.changed',
  'ai.document.ready',
  'billing.order.updated',
  'heartbeat',
] as const;
export type SseEventType = (typeof SSE_EVENT_TYPES)[number];

/**
 * notification 载荷：站内信出参的只读投影。
 * 与 contracts/notification.ts 的 notificationItemSchema 相比少 readAt——
 * 推送时刻必然未读，已读状态由前端 invalidateQueries 重取列表获得，不进事件。
 */
export const sseNotificationPayloadSchema = z.object({
  id: z.string(),
  type: z.string(),
  category: z.string(),
  title: z.string(),
  body: z.string(),
  linkUrl: z.string().nullable(),
  createdAt: z.string(),
});
export type SseNotificationPayload = z.infer<typeof sseNotificationPayloadSchema>;

/** resources.changed 载荷：载荷最小化约束（19 §4.2）——只带「谁变了」，不带内容 */
export const sseResourceChangedPayloadSchema = z.object({
  entity: z.literal('resource'),
  action: z.enum(['create', 'update', 'delete', 'restore', 'purge']),
  /** 触发变更的实体 id，提示条场景不需要内容 */
  resourceId: z.string(),
});
export type SseResourceChangedPayload = z.infer<typeof sseResourceChangedPayloadSchema>;

/** ai.document.ready 载荷：终态二值，前端凭它停掉该文档的轮询 */
export const sseAiDocumentReadyPayloadSchema = z.object({
  documentId: z.string(),
  status: z.enum(['ready', 'failed']),
});
export type SseAiDocumentReadyPayload = z.infer<typeof sseAiDocumentReadyPayloadSchema>;

/**
 * billing.order.updated 载荷（20 号支付弹窗）：网关回调确认后的订单终态推送。
 * 前端收到后 invalidate 订单查询（信任但验证：不直接按 payload 改 UI，重查单确认），
 * 10s 兜底轮询保留——推送丢帧（断线间隙）时靠它收口。
 */
export const sseBillingOrderPayloadSchema = z.object({
  txnNo: z.string(),
  status: z.enum(['paid', 'void']),
});
export type SseBillingOrderPayload = z.infer<typeof sseBillingOrderPayloadSchema>;
