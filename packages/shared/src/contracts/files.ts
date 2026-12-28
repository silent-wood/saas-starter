import * as z from 'zod';

// 白名单常量
export const FILE_PURPOSES = ['avatar', 'logo', 'attachment', 'knowledge'] as const;
export type FilePurpose = (typeof FILE_PURPOSES)[number];

/** avatar / logo 允许的图片 mime（头像/团队 logo 不参与知识库与附件语义，白名单最窄） */
export const IMAGE_MIMES = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'] as const;

/** attachment 相对图片白名单的**额外** mime（合集见 ATTACHMENT_MIMES） */
export const ATTACHMENT_EXTRA_MIMES = [
  'application/pdf',
  'text/plain',
  'application/zip',
  'text/csv',
];
/** attachment 全量 mime = 图片 + 常见办公格式（avatar/logo 也允许传图片口径同源） */
export const ATTACHMENT_MIMES = [...IMAGE_MIMES, ...ATTACHMENT_EXTRA_MIMES];

/**
 * knowledge（M4 知识库）允许的 mime。**不含 docx/xlsx**：摄入管线只实现了
 * 纯文本与 pdf 的文本抽取（14 方案 D-04），Office 格式需另接解析器，本期不放开。
 * 注意浏览器对 .md 常上报空 mime——前端按扩展名推断后再传（见 web file.ts 的
 * knowledgeAwareMime），契约层只认这三个值。
 */
export const KNOWLEDGE_MIMES = ['text/plain', 'text/markdown', 'application/pdf'] as const;

/** 单文件上限 1MB（cos 桶演示限制，09 §6 拍板；2026-12-09 分片联调结束改回） */
export const MAX_FILE_SIZE = 1024 * 1024;

/** 分片阈值：> 此大小走分片（10 号方案 B：前端分片 → 后端接收 → 后端直传 COS） */
export const MULTIPART_THRESHOLD = 256 * 1024;

/** 前端分片并发路数 */
export const MULTIPART_CONCURRENCY = 3;

// 入参契约
/**
 * POST /file/presign 入参
 * mimeType 先按普通 string 收
 */
export const filePresignSchema = z
  .object({
    /** 上传用途：决定 mime 白名单（superRefine）与存储路径；purpose=attachment 必须归属资源 */
    purpose: z.enum(FILE_PURPOSES, { error: '文件类型不合法' }),
    /** 文件原始名称（下载/列表展示名；知识库文档的 fileName 也来自它） */
    originalName: z.string().trim().min(1).max(255),
    /** 浏览器报告的 mime。注意 .md 常给空串——前端按扩展名推断后传，不能原样透传 */
    mimeType: z.string().max(100),
    /** 字节数；后端 confirm 时 HEAD 核对实传值与声明一致 */
    sizeBytes: z.number().int().min(1).max(MAX_FILE_SIZE, '文件大小不能超过 1MB'),
    /** attachment 必填（service 校验资源归属，契约层只表达「有没有」） */
    resourceId: z.string().min(1).optional(),
  })
  .superRefine((v, ctx) => {
    const allowed =
      v.purpose === 'attachment'
        ? ATTACHMENT_MIMES
        : v.purpose === 'knowledge'
          ? KNOWLEDGE_MIMES
          : IMAGE_MIMES;
    if (!(allowed as readonly string[]).includes(v.mimeType)) {
      ctx.addIssue({
        code: 'custom',
        path: ['mimeType'],
        message: '不支持的文件类型',
      });
    }
    if (v.purpose === 'attachment' && !v.resourceId) {
      ctx.addIssue({
        code: 'custom',
        path: ['resourceId'],
        message: '附件必须归属资源',
      });
    }
  });

export type FilePresignInput = z.infer<typeof filePresignSchema>;

/** POST /resources/:id/attachments 入参： 把已presign的文件绑定到资源 */
export const attachmentBindSchema = z.object({
  fileId: z.string().min(1),
});
export type AttachmentBindInput = z.infer<typeof attachmentBindSchema>;

/**
 * PATCH /auth/me/avatar 入参：null = 清除头像
 */
export const avatarPatchSchema = z.object({
  avatarUrl: z.string().max(500).nullable(),
});
export type AvatarPatchInput = z.infer<typeof avatarPatchSchema>;

// 出参契约
/** presign 结果 */
export const filePresignResultSchema = z.object({
  /** 文件 ID */
  fileId: z.string(),
  /** 形如 t/{tenantId}/{fileId}{ext}；本地模式 uploads/{objectKey} */
  objectKey: z.string(),
  /** COS 模式：预签名 PUT 绝对地址（10 分钟）；本地模式：相对路径 /files/local-upload?key=...（前端拼 baseURL） */
  uploadUrl: z.string(),
});
export type FilePresignResult = z.infer<typeof filePresignResultSchema>;

/**
 * 文件元数据（M4 起为三处复用的「文件行出参」）：
 * confirm 出参 / 附件列表项 / 分片 complete 出参均用它。
 */
export const fileMetaSchema = z.object({
  /** 文件 ID */
  id: z.string(),
  /** 文件 URL */
  url: z.string().nullable(),
  /** 文件原始名称 */
  originalName: z.string(),
  /** 文件类型 */
  mimeType: z.string(),
  /** 文件大小 */
  sizeBytes: z.number().int(),
  /** 创建时间 */
  createdAt: z.string(),
});
export type FileMeta = z.input<typeof fileMetaSchema>;

/** 附件绑定结果：返回资源当前附件列表（仅 ready 且未软删） */
export const attachmentListResultSchema = z.object({
  attachments: z.array(fileMetaSchema),
});
export type AttachmentListResult = z.infer<typeof attachmentListResultSchema>;

/** 下载票据：cos = 预签名直连地址（前端裸 fetch）；local = 本地流式端点相对路径（走鉴权实例） */
export const downloadTicketSchema = z.object({
  kind: z.enum(['cos', 'local']),
  url: z.string().min(1),
});
export type DownloadTicket = z.infer<typeof downloadTicketSchema>;

// 分片上传契约（10 号方案一期：前端模块先行；后端端点属二期）
/**
 * POST /files/multipart/init 入参
 *
 * purpose 取值（S-04）：attachment / knowledge。avatar/logo 不需要分片；
 * knowledge 允许分片是因为 > MULTIPART_THRESHOLD（256KB）的 pdf 必须走分片才能传上。
 * resourceId：attachment 必填（资源归属校验在 service）；knowledge 不归属资源，
 * 契约层 optional + superRefine 双向约束。
 * 有效区间：MULTIPART_THRESHOLD < sizeBytes <= MAX_FILE_SIZE
 */
export const multipartInitSchema = z
  .object({
    /** 上传用途（分片仅 attachment / knowledge 两档） */
    purpose: z.enum(['attachment', 'knowledge']),
    /** 文件原始名称 */
    originalName: z.string().trim().min(1).max(255),
    /** 浏览器报告的 mime（.md 空串由前端推断后传，同 presign 口径） */
    mimeType: z.string().max(100),
    /** 字节数；小于分片阈值走单次直传（uploadFile），本契约直接拒绝 */
    sizeBytes: z
      .number()
      .int()
      .min(MULTIPART_THRESHOLD + 1, '小于分片阈值的文件走单次直传')
      .max(MAX_FILE_SIZE, '文件大小不能超过 1MB'),
    /** attachment 必填；knowledge 不归属资源、不传（S-04） */
    resourceId: z.string().min(1).optional(),
  })
  .superRefine((v, ctx) => {
    if (v.purpose === 'attachment' && !v.resourceId) {
      ctx.addIssue({ code: 'custom', path: ['resourceId'], message: '附件必须归属资源' });
    }
    if (v.purpose === 'knowledge' && !(KNOWLEDGE_MIMES as readonly string[]).includes(v.mimeType)) {
      ctx.addIssue({ code: 'custom', path: ['mimeType'], message: '知识库仅支持 txt/md/pdf' });
    }
  });
export type MultipartInitInput = z.infer<typeof multipartInitSchema>;

/** init 出参：片大小与总片数由服务端裁定（B 方案下不受 COS 每片 ≥1MiB 约束） */
export const multipartInitResultSchema = z.object({
  /** 文件 ID */
  fileId: z.string(),
  /** 片大小 */
  chunkSize: z.number().int().min(1),
  /** 总片数 */
  totalParts: z.number().int().min(1),
});
export type MultipartInitResult = z.infer<typeof multipartInitResultSchema>;

/** PUT /files/multipart/:fileId/chunks/:partNumber 出参（raw body，octet-stream） */
export const chunkAckSchema = z.object({ ok: z.literal(true) });

/** POST /files/multipart/:fileId/complete 入参 */
export const multipartCompleteSchema = z.object({
  totalParts: z.number().int().min(1),
});

/** POST /files/multipart/:fileId/abort 出参（complete 出参复用 fileMetaSchema） */
export const multipartAbortResultSchema = z.object({ ok: z.literal(true) });

/** GET /files/multipart/:fileId/parts 出参：片参数以服务端为准，uploadedParts 取目录实存（升序） */
export const multipartPartsResultSchema = z.object({
  /** 片大小 */
  chunkSize: z.number().int().min(1),
  /** 总片数 */
  totalParts: z.number().int().min(1),
  /** 文件大小 */
  sizeBytes: z.number().int().min(1),
  /** 已上传片数 */
  uploadedParts: z.array(z.number().int().min(1)),
});
export type MultipartPartsResult = z.infer<typeof multipartPartsResultSchema>;
