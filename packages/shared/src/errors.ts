/**
 * 业务错误码 —— 与《技术方案设计》§5.12 错误码表逐条对应。
 * 前端 Axios 拦截器按 code 分支处理，后端抛异常时用同一个常量。
 * 纪律：新增错误码先改这里，再改两端使用处。
 */
export const ERROR_CODES = {
  // 通用
  VALIDATION_FAILED: 'VALIDATION_FAILED',
  UNAUTHORIZED: 'UNAUTHORIZED',
  TOKEN_EXPIRED: 'TOKEN_EXPIRED',
  FORBIDDEN: 'FORBIDDEN',
  ROLE_DENIED: 'ROLE_DENIED',
  TENANT_MISMATCH: 'TENANT_MISMATCH',
  NOT_FOUND: 'NOT_FOUND',
  RATE_LIMITED: 'RATE_LIMITED',
  INTERNAL_ERROR: 'INTERNAL_ERROR',

  // 认证族
  EMAIL_NOT_VERIFIED: 'EMAIL_NOT_VERIFIED',
  EMAIL_TAKEN: 'EMAIL_TAKEN',
  TOKEN_INVALID: 'TOKEN_INVALID',

  // 成员族
  MEMBER_STATE_INVALID: 'MEMBER_STATE_INVALID',
  OWNER_TRANSFER_INVALID: 'OWNER_TRANSFER_INVALID',

  // 配额族（15 方案）。三个码对应三类月度/实时配额，M4 只会抛 AI；storage/seats M5 启用
  /** 本月 AI 问答次数用尽（20/20）。文案含升级引导，前端按 code 弹升级对话框 */
  QUOTA_EXCEEDED_AI: 'QUOTA_EXCEEDED_AI',
  QUOTA_EXCEEDED_STORAGE: 'QUOTA_EXCEEDED_STORAGE',
  QUOTA_EXCEEDED_SEATS: 'QUOTA_EXCEEDED_SEATS',

  // 订阅族
  SUBSCRIPTION_STATE_INVALID: 'SUBSCRIPTION_STATE_INVALID',
  TRIAL_USED: 'TRIAL_USED',
  IDEMPOTENCY_CONFLICT: 'IDEMPOTENCY_CONFLICT',
  PAYMENT_FAILED: 'PAYMENT_FAILED',

  // AI 族（M4）。degraded 是「service 内部兜底后仍失败」的对外口径：
  // LLM/嵌入外部调用挂了统一收敛到它，不把供应商 4xx/5xx 细节透给前端
  /** 提问时绑定的文档还在 processing/failed（14 §3：ready 之前不允许进检索） */
  AI_DOCUMENT_NOT_READY: 'AI_DOCUMENT_NOT_READY',
  /** AI 服务暂不可用（SSE 流内的 error 终帧也用它；此时配额已回退，不白扣） */
  AI_DEGRADED: 'AI_DEGRADED',

  // 资源状态冲突：注册邮箱重复、成员状态非法等。
  // 未显式带 code 的ConflictException 落到这里
  CONFLICT: 'CONFLICT',
  // 资源族：资源不存在，或存在但不属于当前租户。
  // 跨租户访问统一返回它而非 TENANT_MISMATCH，避免暴露"这个 id 真实存在"（见 TSD §4.x 错误提示表）
  RESOURCE_NOT_FOUND: 'RESOURCE_NOT_FOUND',

  // 文件
  FILE_NOT_FOUND: 'FILE_NOT_FOUND',
  FILE_NOT_UPLOAD: 'FILE_NOT_UPLOAD',
  STORAGE_NOT_CONFIGURED: 'STORAGE_NOT_CONFIGURED',
  // 分片上传（10 号方案，二期后端使用）：会话不存在 / complete 时分片未收齐
  MULTIPART_NOT_FOUND: 'MULTIPART_NOT_FOUND',
  MULTIPART_INCOMPLETE: 'MULTIPART_INCOMPLETE',
  /** 无可退账单 / 已退款再退 */
  REFUND_NOT_ALLOWED: 'REFUND_NOT_ALLOWED',
  /** 查账单 404 */
  BILLING_ORDER_NOT_FOUND: 'BILLING_ORDER_NOT_FOUND',
} as const;

export type ErrorCode = (typeof ERROR_CODES)[keyof typeof ERROR_CODES];
