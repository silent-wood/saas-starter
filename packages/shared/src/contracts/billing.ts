import * as z from 'zod';

// ─────────────────────────────────────────────────────────────
// 套餐常量（18 方案）：seed 的唯一来源 + Entitlements 的 Free 兜底。
// 改套餐参数只改这里，seed 与权益解析天然同步
// ─────────────────────────────────────────────────────────────

/** 套餐编码全集。pro 是唯一付费套餐；free 是过期 / 未订阅的兜底档 */
export const PLAN_CODES = ['free', 'pro'] as const;
export type PlanCode = (typeof PLAN_CODES)[number];

/** 套餐定义（seed 写入 plans 表的形状；金额一律以分存储，禁止浮点） */
export interface PlanDefinition {
  /** 套餐编码，plans.code 唯一键 */
  code: PlanCode;
  /** 展示名（订阅页套餐卡片标题） */
  name: string;
  /** 月费，单位：分（Free 为 0；Pro 2900 = ¥29 模拟价） */
  priceCents: number;
  /** 席位上限（活跃成员 + 待接受邀请之和不得超过此值，AC-15） */
  seatLimit: number;
  /** AI 问答额度，次/月（自然月，次月清零不结转） */
  aiQuotaMonthly: number;
  /** 存储配额，MB（权益解析时换算为 bytes 下发） */
  storageLimitMb: number;
  /** 试用天数（Pro 14 天；Free 恒 0，仅 Pro 套餐可发起试用） */
  trialDays: number;
}

/** 套餐字典：数值即 18 方案的验收口径，seed 与权益解析都从这里读 */
export const PLANS: Record<PlanCode, PlanDefinition> = {
  free: {
    code: 'free',
    name: 'Free',
    priceCents: 0,
    seatLimit: 3,
    aiQuotaMonthly: 20,
    storageLimitMb: 100,
    trialDays: 0,
  },
  pro: {
    code: 'pro',
    name: 'Pro',
    priceCents: 2900,
    seatLimit: 20,
    aiQuotaMonthly: 500,
    storageLimitMb: 5120,
    trialDays: 14,
  },
};

// ─────────────────────────────────────────────────────────────
// 订阅状态与视图
// ─────────────────────────────────────────────────────────────

/**
 * 订阅状态机全集（单向流转禁止回跳，迁移边见 api 侧 subscription.state-machine.ts）：
 * none 未订阅 → trialing 试用中 → active 生效 → past_due 续费失败宽限期
 * → canceled 已取消（期末 / 立即 / 退款）→ expired 终态回 Free 权益
 */
export const SUB_STATUSES = [
  'none', // 未订阅（未试用也未付费）
  'trialing', // Pro 试用中（14 天权益同 Pro，每租户限一次）
  'active', // 订阅生效（模拟支付成功，权益即时生效）
  'past_due', // 续费失败，3 天宽限期内权益保留
  'canceled', // 已取消（period_end 期末生效 / immediate 立即 / refund 退款）
  'expired', // 终态：试用到期未转化 / 期末取消到期 / 宽限期满 / 退款降级，回 Free
] as const;
export type SubStatus = (typeof SUB_STATUSES)[number];

/** GET /billing/subscription 出参：状态 + 权益解析结果（AC-01/AC-15） */
export const subscriptionViewSchema = z.object({
  /** 订阅状态机当前值 */
  status: z.enum(SUB_STATUSES),
  /** 订阅关联的套餐（canceled/expired/none 下可能仍是 pro，实际权益以 entitlements 为准） */
  planCode: z.enum(PLAN_CODES),
  /** 取消方式（仅 canceled 有值）：period_end 期末 / immediate 立即 / refund 退款 */
  cancelMode: z.enum(['period_end', 'immediate', 'refund']).nullable(),
  /** 试用期截止时间（仅 trialing 有值），ISO 字符串 */
  trialEndsAt: z.string().nullable(),
  /** 当前计费周期截止（仅 active / canceled(period_end) 有值） */
  currentPeriodEnd: z.string().nullable(),
  /** 宽限期截止（仅 past_due 有值，3 天；期满由定时任务转 expired） */
  graceDeadline: z.string().nullable(),
  /** 试用机会是否已用（每租户限一次，已用后 trial 接口 409 TRIAL_USED） */
  trialUsed: z.boolean(),
  /** 实际生效的权益（按状态机语义解析，可能与 planCode 不同——过期/取消后回 Free） */
  entitlements: z.object({
    /** 实际生效套餐 */
    planCode: z.enum(PLAN_CODES),
    /** 实际生效席位上限 */
    seatLimit: z.number().int(),
    /** 实际生效 AI 问答额度，次/月 */
    aiQuotaMonthly: z.number().int(),
    /** 实际生效存储配额，字节（前端直接做 MB/GiB 换算） */
    storageLimitBytes: z.number().int(),
  }),
});
export type SubscriptionView = z.infer<typeof subscriptionViewSchema>;

/** GET /billing/usage 出参：全维度用量看板（订阅页复用，D-7）；口径与 15 号 QuotaService 一致 */
export const billingUsageSchema = z.object({
  /** 席位用量：used = 活跃成员数 + 待接受邀请数 */
  seats: z.object({ used: z.number().int(), limit: z.number().int() }),
  /** 存储用量（字节）：used = files 表 size_bytes 总和（含软删除未到期，15 §2 口径） */
  storageBytes: z.object({ used: z.number().int(), limit: z.number().int() }),
  /** AI 问答用量：used = 当月 usage_monthly(ai_calls).used */
  aiCalls: z.object({ used: z.number().int(), limit: z.number().int() }),
});
export type BillingUsage = z.infer<typeof billingUsageSchema>;

// ─────────────────────────────────────────────────────────────
// 请求 schema（zod 校验，前后端共用；控制器用 @Body({ schema }) 内联消费）
// ─────────────────────────────────────────────────────────────

/** POST /billing/subscribe 入参 */
export const subscribeSchema = z.object({
  /** 目标套餐（当前仅 pro；free 无需支付，后端直接 422） */
  planCode: z.enum(PLAN_CODES),
  /**
   * 幂等键（客户端生成，v1.1）：一次支付意图一个值，网络重试复用同一值。
   * 服务端加租户前缀落库，跨租户天然隔离。月粒度键（旧方案）无法区分
   * 「同笔支付重试」与「取消后重订的新意图」，重订会被错误回放首者快照
   * （2026-12-23 浏览器实测发现），改为客户端 nonce 是支付系统的标准做法。
   */
  idempotencyKey: z.string().regex(/^[A-Za-z0-9-]{8,64}$/),
});
export type SubscribeInput = z.infer<typeof subscribeSchema>;

/** POST /billing/cancel 入参（仅 owner，D-3） */
export const cancelSchema = z.object({
  /** period_end = 期末取消（权益保留至期末）；immediate = 立即降级 Free */
  mode: z.enum(['period_end', 'immediate']),
  /** 取消原因（可选，写入订阅事件 detail 与 canceled_reason，最长 200 字） */
  reason: z.string().max(200).optional(),
});
export type CancelInput = z.infer<typeof cancelSchema>;

/** POST /billing/refund 入参（仅 owner；模拟全额退款） */
export const refundSchema = z.object({
  /** 要退的账单 id（仅 status=paid 可退，否则 409 REFUND_NOT_ALLOWED） */
  invoiceId: z.string().min(1),
  /** 二次确认双保险：前端 Modal 输入「确认」后置 true，缺 false 直接 422 */
  confirm: z.literal(true),
});
export type RefundInput = z.infer<typeof refundSchema>;

/** GET /billing/invoices 查询参数（z.coerce 兼容 query string 的字符串数字） */
export const invoiceListQuerySchema = z.object({
  /** 页码，从 1 起 */
  page: z.coerce.number().int().min(1).default(1),
  /** 每页条数，1-50，默认 10 */
  pageSize: z.coerce.number().int().min(1).max(50).default(10),
});
export type InvoiceListQuery = z.infer<typeof invoiceListQuerySchema>;

/** POST /billing/reconcile-diffs/:id/explain 入参：对账差异人工解释 */
export const explainSchema = z.object({
  /** 解释说明（pending → explained 时必填，写差异表 note 列） */
  note: z.string().min(1).max(500),
});
export type ExplainInput = z.infer<typeof explainSchema>;

// ─────────────────────────────────────────────────────────────
// 账单与对账差异视图
// ─────────────────────────────────────────────────────────────

/** 账单行（AC-13 账单历史 + 模拟发票页的数据形状） */
export const invoiceSchema = z.object({
  /** 账单 id */
  id: z.string(),
  /** 展示用账单号（INV-yyyymmdd-xxxxxx，全局唯一） */
  invoiceNo: z.string(),
  /** 本账单对应的套餐编码 */
  planCode: z.string(),
  /** 计费周期起（ISO 字符串） */
  periodStart: z.string(),
  /** 计费周期止（ISO 字符串） */
  periodEnd: z.string(),
  /** 实付金额，单位：分（30 天周期按月价全额计） */
  amountCents: z.number().int(),
  /** 账单状态：paid 已支付 / refunded 已退款 / void 作废 / failed 支付失败 */
  status: z.enum(['paid', 'refunded', 'void', 'failed', 'processing']),
  /** 幂等键（与订阅/支付请求一一对应，三层防重的第二层；账单历史展示列） */
  idemKey: z.string(),
  /** 创建时间（ISO 字符串） */
  createdAt: z.string(),
});
export type InvoiceView = z.infer<typeof invoiceSchema>;

/** GET /billing/invoices 出参：分页账单列表 */
export const invoiceListResultSchema = z.object({
  /** 当前页账单行 */
  items: z.array(invoiceSchema),
  /** 总条数 */
  total: z.number().int(),
  /** 当前页码 */
  page: z.number().int(),
  /** 每页条数 */
  pageSize: z.number().int(),
});
export type InvoiceListResult = z.infer<typeof invoiceListResultSchema>;

/** 对账差异行（日终任务产出；资损监控规则之四的落点） */
export const reconcileDiffSchema = z.object({
  /** 差异记录 id */
  id: z.string(),
  /** 对账日（YYYY-MM-DD，@db.Date） */
  reconcileDate: z.string(),
  /** 差异类型：channel_only 渠道有系统无 / system_only 系统有渠道无 / amount_mismatch 金额不符 / status_mismatch 状态不符 */
  diffType: z.enum(['channel_only', 'system_only', 'amount_mismatch', 'status_mismatch']),
  /** 渠道流水号（channel_only 类必有，其余可空） */
  gatewayTxnNo: z.string().nullable(),
  /** 关联账单 id（system_only / 金额不符时可空——极端情况账单本身缺失） */
  invoiceId: z.string().nullable(),
  /** 处理状态：pending 待处理（超 24h 触发资损告警）/ explained 已解释 */
  status: z.enum(['pending', 'explained']),
  /** 解释说明（explained 时由 explainSchema.note 写入） */
  note: z.string().nullable(),
  /** 创建时间（ISO 字符串） */
  createdAt: z.string(),
});
export type ReconcileDiffView = z.infer<typeof reconcileDiffSchema>;

/** GET /billing/reconcile-diffs 出参：分页对账差异列表 */
export const reconcileDiffListResultSchema = z.object({
  /** 当前页差异行 */
  items: z.array(reconcileDiffSchema),
  /** 总条数 */
  total: z.number().int(),
  /** 当前页码 */
  page: z.number().int(),
  /** 每页条数 */
  pageSize: z.number().int(),
});
export type ReconcileDiffListResult = z.infer<typeof reconcileDiffListResultSchema>;

/** POST /billing/subscribe  出参：failed 不抛错 */
export const subscribeResultSchema = z.object({
  outcome: z.enum(['paid', 'failed', 'processing']),
  /** paid 时返沪i：账单id */
  invoiceId: z.string().optional(),
  /** paid 时返回：账单好 INV-yyyymmdd-xxxx */
  invoiceNo: z.string().optional(),
  /** 本次渠道流水号（成功失败都有） */
  txnNo: z.string().optional(),
  /** processing时 返回：支付连接（沙箱收银台） */
  payUrl: z.string().optional(),
});
export type SubscribeResult = z.infer<typeof subscribeResultSchema>;

/** POST /billing/refund 出参：即时降级 Free，账单标记 refunded */
export const refundResultSchema = z.object({
  outcome: z.literal('refunded'),
  /** 退款渠道流水号 */
  refundTxnNo: z.string(),
});
export type RefundResult = z.infer<typeof refundResultSchema>;

/** GET /billing/orders:txnNo 出参：订单支付状态（前端 2S轮询） */
export const orderStatusSchema = z.enum(['processing', 'paid', 'failed', 'void']);
export type OrderStatus = z.infer<typeof orderStatusSchema>;
export const orderStatusResultSchema = z.object({
  status: orderStatusSchema,
  payUrl: z.string().optional(),
});
export type OrderStatusResult = z.infer<typeof orderStatusResultSchema>;
