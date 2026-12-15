import * as z from 'zod';

// 白名单敞亮
export const FILE_PURPOSES = ['avatar', 'logo', 'attachment'] as const;
export type FilePurpose = (typeof FILE_PURPOSES)[number];

/** avatar / logo 允许的图片 mime */
export const IMAGE_MIMES = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'] as const;

/** attachment  允许的额外mime */
export const ATTACHMENT_EXTRA_MIMES = [
  'application/pdf',
  'text/plain',
  'application/zip',
  'text/csv',
];
export const ATTACHMENT_MIMES = [...IMAGE_MIMES, ...ATTACHMENT_EXTRA_MIMES];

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
    /** 文件类型 */
    purpose: z.enum(FILE_PURPOSES, { error: '文件类型不合法' }),
    /** 文件原始名称 */
    originalName: z.string().trim().min(1).max(255),
    /** 文件类型 */
    mimeType: z.string().max(100),
    /** 文件大小 */
    sizeBytes: z.number().int().min(1).max(MAX_FILE_SIZE, '文件大小不能超过 1MB'),
    /** attachment 必填（service 校验资源归属，契约层只表达「有没有」） */
    resourceId: z.string().min(1).optional(),
  })
  .superRefine((v, ctx) => {
    const allowed = v.purpose === 'attachment' ? ATTACHMENT_MIMES : IMAGE_MIMES;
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
export type AttachmentBingInput = z.infer<typeof attachmentBindSchema>;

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
 * 问价员数据 confirm 出参 / 附件列表项
 *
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
 * 仅 attachment（必带 resourceId，资源归属校验在 service）；avatar/logo 不需要分片
 * 有效区间：MULTIPART_THRESHOLD < sizeBytes <= MAX_FILE_SIZE
 */
export const multipartInitSchema = z.object({
  /** 文件类型 */
  purpose: z.literal('attachment'),
  /** 文件原始名称 */
  originalName: z.string().trim().min(1).max(255),
  /** 文件类型 */
  mimeType: z.string().max(100),
  /** 文件大小 */
  sizeBytes: z
    .number()
    .int()
    .min(MULTIPART_THRESHOLD + 1, '小于分片阈值的文件走单次直传')
    .max(MAX_FILE_SIZE, '文件大小不能超过 1MB'),
  /** 资源 ID */
  resourceId: z.string().min(1),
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
