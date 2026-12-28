import * as z from 'zod';

// ─────────────────────────────────────────────────────────────
// 用量配额（15 方案）
//
// QUOTA_LIMITS 是「月度上限」的唯一来源：后端 QuotaService 扣减判定与前端用量
// 徽标都从这里取值，两端数字天然一致，不会出现「前端显示 19/20、后端已拒绝」。
// M4 只有 Free 档（演示 20 次/月）；M5 订阅联动后按套餐扩展结构
// （{ free, pro, ... }），并在月初写入 usage_monthly.limit_snapshot 快照。
// ─────────────────────────────────────────────────────────────
export const QUOTA_LIMITS = {
  /** AI 问答次数 / 自然月（UTC）。超额 403 QUOTA_EXCEEDED_AI，文案含升级引导（15 §3） */
  aiQueriesPerMonth: { free: 20 },
} as const;

/** usage_monthly.metric 枚举（15 §5）。storage/席位走实时聚合不落表，M4 仅 ai_calls */
export const USAGE_METRICS = ['ai_calls'] as const;
export type UsageMetric = (typeof USAGE_METRICS)[number];

// ─────────────────────────────────────────────────────────────
// 文档管理（POST / GET / DELETE /ai/documents）
// ─────────────────────────────────────────────────────────────
/** POST /ai/documents 入参：绑定一个已 ready 的 knowledge 文件并启动摄入 */
export const aiDocumentBindSchema = z.object({
  fileId: z.string().min(1),
});
export type AiDocumentBindInput = z.infer<typeof aiDocumentBindSchema>;

export const aiDocumentSchema = z.object({
  id: z.string(),
  /** 关联的 files.id（下载原件用）。删除文档只删文档与切片、不删原文件（D-04） */
  fileId: z.string(),
  /** 展示名 = files.originalName，后端 join 出，前端不维护 id→name 映射 */
  fileName: z.string(),
  /**
   * 摄入状态。processing = 摄入中（前端 2s 轮询直到 ready/failed）；
   * ready = 可检索（chunkCount > 0）；failed = errorMessage 有失败原因。
   */
  status: z.enum(['processing', 'ready', 'failed']),
  /** 切片数，ready 后 > 0；列表展示「已就绪 · N 片」用 */
  chunkCount: z.number().int(),
  /** 摄入失败原因（服务端截断 500 字符），仅 failed 非空；Tooltip 展示 */
  errorMessage: z.string().nullable(),
  createdAt: z.string(),
  /**
   * 以下三项 v1.2 表格化新增，join files / users 得出；
   * 孤文档（原文件已删，D-04 反向场景）三项均为 null，前端显示 —。
   */
  /** 原文件大小（字节），confirm 时 HEAD 核对值；展示格式化 KB/MB */
  sizeBytes: z.number().int().nullable(),
  /** 原文件 MIME 类型（如 application/pdf），前端经 FILE_TYPE_MIME_MAP 映射展示 */
  mimeType: z.string().nullable(),
  /** 上传者昵称（files.uploader → users.nickname） */
  uploaderName: z.string().nullable(),
});
export type AiDocument = z.infer<typeof aiDocumentSchema>;

// ─────────────────────────────────────────────────────────────
// 知识库文件类型（16 v1.2 §4.1）：类型列筛选与展示的唯一映射来源，前后端共用
// ─────────────────────────────────────────────────────────────
export const FILE_TYPES = ['pdf', 'md', 'txt'] as const;
export type AiFileType = (typeof FILE_TYPES)[number];

/**
 * 类型码 → MIME 变体数组。筛选时后端展开为 mimeType in (...)，
 * 同一类型可能的 MIME 变体一并命中；前端 valueEnum 用同一来源生成选项。
 * 新增类型时：这里加映射 + accept 白名单同步（ai.controller bind 校验）。
 */
export const FILE_TYPE_MIME_MAP: Record<AiFileType, string[]> = {
  pdf: ['application/pdf'],
  md: ['text/markdown'],
  txt: ['text/plain'],
};

/**
 * GET /ai/documents 查询参数（16 v1.2 §4.1）。页码分页语义（对齐 resources 先例）：
 * 无限滚动已废弃，ProTable current/pageSize 直传免换算。
 */
export const aiDocumentQuerySchema = z.object({
  /** 按文件名模糊 contains（大小写不敏感）；空串视同不传 */
  keyword: z.string().max(100).optional(),
  /** 页码，从 1 开始；越界（超过总页数）返回空数组而不是报错 */
  page: z.coerce.number().int().min(1).default(1),
  /** 每页条数，默认 20、上限 100（防拖库） */
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
  /** 类型等值过滤；后端经 FILE_TYPE_MIME_MAP 展开为 mimeType in 过滤 */
  fileType: z.enum(FILE_TYPES).optional(),
  /** 排序字段；sizeBytes 位于 files 表，走 Prisma 关系排序 */
  sortBy: z.enum(['createdAt', 'sizeBytes']).default('createdAt'),
  sortOrder: z.enum(['asc', 'desc']).default('desc'),
});
export type AiDocumentQuery = z.infer<typeof aiDocumentQuerySchema>;

export const aiDocumentListResultSchema = z.object({
  documents: z.array(aiDocumentSchema),
  /** 当前 where 条件下的总数：搜索时是过滤后 total，前端据此判 hasNextPage */
  total: z.number().int(),
});
export type AiDocumentListResult = z.infer<typeof aiDocumentListResultSchema>;

// ─────────────────────────────────────────────────────────────
// 用量（15 §6：GET /ai/usage，M5 订阅页复用同一接口）
// ─────────────────────────────────────────────────────────────
export const aiUsageSchema = z.object({
  /** 当月已用次数（UTC 自然月）；当月月行不存在 = 0 */
  used: z.number().int(),
  /** 当月上限，取自 QUOTA_LIMITS（M5 后改读月初快照） */
  limit: z.number().int(),
});
export type AiUsage = z.infer<typeof aiUsageSchema>;

// ─────────────────────────────────────────────────────────────
// 会话与消息
// ─────────────────────────────────────────────────────────────
export const aiCitationSchema = z.object({
  /** 引用来源文档 id（前端据此跳转知识库列表/下载原件） */
  documentId: z.string(),
  /** 命中的切片 id，前端仅作 React key 用 */
  chunkId: z.string(),
  /** 余弦相似度 = 1 − distance（pgvector 返回距离），≥ 0.15 才进引用（D-06） */
  score: z.number(),
  /** 片段原文截断（300 字符），Tooltip 展示；同一份文本也是喂给模型的上下文 */
  excerpt: z.string(),
});
export type AiCitation = z.infer<typeof aiCitationSchema>;

export const aiConversationSchema = z.object({
  id: z.string(),
  /** 首问前 100 字符截断，仅列表展示；没有重命名接口（M4 不做） */
  title: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type AiConversation = z.infer<typeof aiConversationSchema>;

export const aiConversationListResultSchema = z.object({
  conversations: z.array(aiConversationSchema),
});
export type AiConversationListResult = z.infer<typeof aiConversationListResultSchema>;

export const aiMessageSchema = z.object({
  id: z.string(),
  role: z.enum(['user', 'assistant']),
  content: z.string(),
  /**
   * streaming = SSE 进行中；succeeded = 完成（**含 devMode 模板回答**，14 §8-4——
   * 语义是「检索成功 + 回答产出」，额度耗尽流程本地可完整演示）；
   * failed = 失败（配额已回退，D-08）；degraded = 预留档位，M4 不产生。
   */
  status: z.enum(['streaming', 'succeeded', 'failed', 'degraded']),
  /** assistant 消息的引用片段；user 消息恒 null（不是空数组，前端不必区分） */
  citations: z.array(aiCitationSchema).nullable(),
  createdAt: z.string(),
});
export type AiMessage = z.infer<typeof aiMessageSchema>;

export const aiMessageListResultSchema = z.object({
  messages: z.array(aiMessageSchema),
});
export type AiMessageListResult = z.infer<typeof aiMessageListResultSchema>;

// ─────────────────────────────────────────────────────────────
// SSE 事件（D-03：POST /ai/ask 返回事件流，前端 fetch + ReadableStream 消费）。
//
// 时序固定：citation → delta×N → done；error 是失败终帧（此后不会再有任何帧）。
// error 不计用量（D-08：配额在 service 的 catch 里已回退），done 帧携带最新余量
// （15 验收 2），前端直接写 react-query 缓存，不必再发 GET /ai/usage。
// 判别字段是 event，前端按 event 分发；载荷 JSON 序列化后塞进 data 行（见后端
// ai.controller.ts 的 serializeSse），每帧 data 恒单行。
// ─────────────────────────────────────────────────────────────
export type AiStreamEvent =
  | {
      /** 开场帧：命中片段先到（可为空数组 = 检索无命中），附会话与 assistant 消息 id */
      event: 'citation';
      conversationId: string;
      messageId: string;
      citations: AiCitation[];
    }
  | {
      /** 增量文本：追加渲染（打字机效果）；累计 = assistant 消息全文 */
      event: 'delta';
      text: string;
    }
  | {
      /** 终帧：回答完成，messageId 对应 citation 帧的 assistant 消息 */
      event: 'done';
      messageId: string;
      usage: AiUsage;
    }
  | {
      /** 失败终帧：不抛 HTTP 错误（流已打开），code 见 ERROR_CODES（恒 AI_DEGRADED） */
      event: 'error';
      code: string;
      message: string;
    };

/** POST /ai/ask 入参 */
export const aiAskSchema = z.object({
  question: z.string().trim().min(1, '问题不能为空').max(2000),
  /** 省略 = 新建会话（title 取首问截断 100 字符）；传了则必须是本人的会话（否则 404） */
  conversationId: z.string().min(1).optional(),
});
export type AiAskInput = z.infer<typeof aiAskSchema>;
