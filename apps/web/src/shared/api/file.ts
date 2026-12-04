import {
  ERROR_CODES,
  type AttachmentListResult,
  type DownloadTicket,
  type FileMeta,
  type FilePresignInput,
  type FilePresignResult,
} from '@saas/shared';
import { api, raw, request, type ApiError } from './client';
import axios from 'axios';

const API_BASE = import.meta.env.VITE_API_BASE_URL ?? '';

export const fileApi = {
  presign: (data: FilePresignInput) => api.post<FilePresignResult>('/files/presign', data),
  confirm: (fileId: string) => api.post<FileMeta>(`/files/${fileId}/confirm`),
  /** 只有owner/admin有权限 */
  remove: (fileId: string) => api.delete<void>(`/files/${fileId}`),
  bindAttachment: (resourceId: string, fileId: string) =>
    api.post<AttachmentListResult>(`/resources/${resourceId}/attachments`, { fileId }),
  updateAvatar: (avatarUrl: string | null) => api.patch('/auth/me/avatar', { avatarUrl }),
  /** 下载两步走的第一步：取下载票据（cos=预签名直连 / local=流式端点相对路径） */
  getDownloadUrl: (fileId: string) =>
    request<DownloadTicket>({ method: 'GET', url: `/files/${fileId}/download-url` }),
  /**
   * 下载两步走的第二步：先取票据再取流。
   * - local：经 raw 取流（流式端点 @Res() 直写不套信封，且需要 token 注入与 401 刷新）
   * - cos：裸 fetch 直连预签名地址（授权全在 query 签名里，不带任何头）。
   *   直连是普通跨域请求、自带 Origin，COS 会回 ACAO——与上传直传同构。
   *   不走 302 的原因：Chrome 跟随跨域重定向会剥 Origin 头，COS 按 Origin 回显
   *   ACAO，无 Origin 即无 CORS 头，响应必被浏览器拦截。
   */
  downloadBlob: async (fileId: string) => {
    const ticket = await fileApi.getDownloadUrl(fileId);
    if (ticket.kind === 'local') {
      return raw.get<Blob>(ticket.url, { responseType: 'blob' }).then((r) => r.data);
    }
    const res = await fetch(ticket.url);
    if (!res.ok) throw downloadError(res.status);
    return res.blob();
  },
};

/** 相对路径 → 绝对（本地模式 uploadUrl 是站内相对路径） */
function absolutize(url: string) {
  return url.startsWith('/') ? `${API_BASE}${url}` : url;
}

/** 上传失败的本地错误：shape 与拦截器产出的 ApiError 一致，errorText 可直接消费 */
function uploadError(httpStatus = 0): ApiError {
  return { code: ERROR_CODES.FILE_NOT_UPLOAD, message: '上传失败，请重试', httpStatus };
}

/** 下载失败的本地错误（对齐 uploadError 的 shape，errorText 可直接消费） */
function downloadError(httpStatus = 0): ApiError {
  return { code: ERROR_CODES.FILE_NOT_FOUND, message: '下载失败，请重新上传后再试', httpStatus };
}

// fileApi 定义之后新增导出：
/** 供调用方区分「主动取消」与真实失败：取消静默收尾，失败才提示 */
export const isUploadCanceled = (err: unknown): boolean => axios.isCancel(err);

/**
 * 直传主流程。返回 confirm 后的元数据（url 为站内下载相对路径）。
 * presign 契约：attachment 传了 resourceId 即在 create 事务里完成绑定（AC-04 校验
 * 也在 presign 做掉），confirm 后无需再调 bindAttachment——该接口留给「先传后绑」场景。
 * PUT 失败（签名过期 403 / 网络错）与 confirm 失败同码 FILE_NOT_UPLOAD，调用方只写一条文案。
 */
export async function uploadFile(
  file: File,
  purpose: FilePresignInput['purpose'],
  opts?: {
    resourceId?: string;
    /** PUT 阶段的上传进度（0-100）；presign/confirm 是普通接口调用，不产生进度 */
    onProgress?: (percent: number) => void;
    /** 取消令牌：只中断 PUT；presign 已建的 pending 行由 08 清理任务兜底回收 */
    signal?: AbortSignal;
  },
): Promise<FileMeta> {
  const mimeType = file.type || 'application/octet-stream';
  const presigned = await fileApi.presign({
    purpose,
    originalName: file.name,
    mimeType,
    sizeBytes: file.size,
    resourceId: opts?.resourceId,
  });

  if (presigned.uploadUrl.startsWith('/')) {
    // 本地模式：站内鉴权端点，走统一实例
    await request<void>({
      method: 'PUT',
      url: presigned.uploadUrl,
      data: file,
      signal: opts?.signal,
      headers: { 'Content-Type': mimeType },
      onUploadProgress: (e) => {
        const percent = toPercent(e);
        if (percent !== undefined) opts?.onProgress?.(percent);
      },
    });
    return fileApi.confirm(presigned.fileId);
  }

  // COS 模式：裸 fetch 直传预签名 URL，除 Content-Type 外不带任何头

  try {
    await axios.put(absolutize(presigned.uploadUrl), file, {
      signal: opts?.signal,
      headers: { 'Content-Type': mimeType },
      onUploadProgress: (e) => {
        const percent = toPercent(e);
        if (percent !== undefined) opts?.onProgress?.(percent);
      },
    });
  } catch (err) {
    if (axios.isCancel(err)) throw err; // 取消原样上抛，调用方按 isUploadCanceled 静默
    const status = (err as { response?: { status?: number } }).response?.status ?? 0;
    throw uploadError(status);
  }

  return fileApi.confirm(presigned.fileId);
}

/** axios 的上传进度回调 → 0-100 百分比 */
function toPercent(e: { progress?: number; total?: number; loaded?: number }): number | undefined {
  if (typeof e.progress === 'number') return Math.round(e.progress * 100);
  if (e.total) return Math.round(((e.loaded ?? 0) / e.total) * 100);
  return undefined;
}
