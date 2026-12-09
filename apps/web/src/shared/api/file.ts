import {
  ERROR_CODES,
  MULTIPART_CONCURRENCY,
  type AttachmentListResult,
  type DownloadTicket,
  type FileMeta,
  type FilePresignInput,
  type FilePresignResult,
  type MultipartInitInput,
  type MultipartInitResult,
} from '@saas/shared';
import { api, raw, request, type ApiEnvelope, type ApiError } from './client';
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
  // ── 分片上传四步（10 号方案二期已实现）──────────────────────
  // 完整时序：init 建会话（后端落 pending 分片行、裁定片参数）
  //   → 前端按 chunkSize 切片、并发池逐片 PUT chunks/{n}
  //   → 全部片到达后 complete（后端核对收齐 + 流式合并 + 落 ready）
  //   → 任一失败/取消走 abort 丢弃会话。
  // 入参/出参契约全部在 @saas/shared（multipartInitSchema 等），前后端同源。
  /** 第 1 步 init：入参文件元信息，出参 {fileId, chunkSize, totalParts}——片参数服务端裁定 */
  initMultipart: (data: MultipartInitInput) =>
    api.post<MultipartInitResult>('/files/multipart/init', data),
  /**
   * 第 2 步单片上传：raw 实例（站内鉴权端点，同 local-upload 的纪律——
   * 需要带 token/租户头，走统一实例才有注入与 401 刷新）。
   * - partNumber 从 1 计数（与后端校验区间 [1, totalParts] 对齐）
   * - body 是 Blob 切片，Content-Type 固定 octet-stream（后端 express.raw 原样收 Buffer）
   * - onProgress 回调报「该片已传字节数」（不是百分比），聚合账本在 uploadFileMultipart
   */
  uploadChunk: (
    fileId: string,
    partNumber: number,
    chunk: Blob,
    opts?: { signal?: AbortSignal; onProgress?: (loadedBytes: number) => void },
  ) =>
    raw
      .put<ApiEnvelope<{ ok: true }>>(`/files/multipart/${fileId}/chunks/${partNumber}`, chunk, {
        headers: { 'Content-Type': 'application/octet-stream' },
        signal: opts?.signal,
        // 单片上传同理不限全局超时（后端断点挂住时不被前端掐断）
        timeout: 0,
        onUploadProgress: (e) => {
          if (opts?.onProgress && typeof e.loaded === 'number') opts.onProgress(e.loaded);
        },
      })
      .then((r) => r.data.data),
  /**
   * 第 3 步 complete：全部片到达后调用。后端核对目录实存（片数 + 总字节），
   * 收齐 → 流式合并 → 落 ready 并返回 FileMeta；未收齐 → 400 MULTIPART_INCOMPLETE
   * （会话保留，补传缺失片后可重试本接口）
   */
  completeMultipart: (fileId: string, totalParts: number) =>
    api.post<FileMeta>(`/files/multipart/${fileId}/complete`, { totalParts }),
  /**
   * 第 4 步 abort：丢弃会话（删临时分片目录 + 删 DB 行）。失败/取消时的收尾，
   * best-effort 调用（fire-and-forget，不 await）；重复 abort 幂等 404
   */
  abortMultipart: (fileId: string) => api.post<{ ok: true }>(`/files/multipart/${fileId}/abort`),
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
 * 单 PUT 直传主流程（≤ MULTIPART_THRESHOLD 的文件走这里；> 阈值由调用方分流到
 * uploadFileMultipart）。三步时序：
 *
 *   1. presign：后端校验（mime 白名单 / 大小 / 资源归属 AC-04）+ 落 pending 行，
 *      发上传地址。attachment 传了 resourceId 即在 create 事务里完成绑定，
 *      confirm 后无需再调 bindAttachment——该接口留给「先传后绑」场景
 *   2. PUT：文件体直传。地址形态按存储模式二选一（见下方两分支注释）：
 *      local 走统一实例带鉴权，cos 走裸 axios 不带任何头
 *   3. confirm：后端 HEAD 核对实传大小与声明一致 → 落 ready，返回元数据
 *      （url 为站内下载相对路径）
 *
 * PUT 失败（签名过期 403 / 网络错）与 confirm 失败同码 FILE_NOT_UPLOAD，
 * 调用方只写一条文案；主动取消上抛 axios cancel，isUploadCanceled 可识别。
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
  const params = {
    purpose,
    originalName: file.name,
    mimeType,
    sizeBytes: file.size,
    resourceId: opts?.resourceId,
  };
  const presigned = await fileApi.presign(params);

  if (presigned.uploadUrl.startsWith('/')) {
    // 分支一（local 模式）：uploadUrl 是站内相对路径（LocalStorage.presignPut 生成），
    // 走统一实例——站内端点需要 token 注入与 401 刷新，裸 axios 没有
    await request<void>({
      method: 'PUT',
      url: presigned.uploadUrl,
      data: file,
      signal: opts?.signal,
      // 上传时长取决于带宽与文件大小，不吃全局 10s 超时（后端断点调试同理）
      timeout: 0,
      headers: { 'Content-Type': mimeType },
      onUploadProgress: (e) => {
        const percent = toPercent(e);
        if (percent !== undefined) opts?.onProgress?.(percent);
      },
    });
    return fileApi.confirm(presigned.fileId);
  }

  // 分支二（COS 模式）：裸 axios 直传预签名 URL。预签名的授权全在 query 签名参数里，
  // 请求不带 token/cookie/自定义头（带了会因请求头与签名时不一致而校验失败）；
  // 这种简单跨域请求浏览器自带 Origin，COS 按其回 ACAO，不会踩 CORS

  try {
    await axios.put(absolutize(presigned.uploadUrl), file, {
      signal: opts?.signal,
      timeout: 0, // 同本地模式：上传不限全局超时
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

/** 提取 HTTP 状态码（网络层失败为 0），与 uploadFile 的错误 shape 对齐 */
function statusOf(err: unknown): number {
  return (err as { response?: { status?: number } }).response?.status ?? 0;
}

/** 单片失败后的额外重试次数（10 号方案：单片重试 1 次）。只重试瞬时错误（网络/超时），取消不重试 */
const MULTIPART_RETRY = 1;

/**
 * 分片上传主流程（10 号方案 B：前端分片 → 后端接收 → 后端合并直传 COS）。
 * 仅 attachment（契约 purpose 为字面量）；sizeBytes 需 > MULTIPART_THRESHOLD，
 * 分流判断由调用方做（ResourceAttachments / CreateModal 按 file.size 分流）。
 *
 * 五个阶段，逐段对齐后端四端点：
 *
 *   ① init      建 multipart 会话：后端落 pending 分片行，出参
 *               {fileId, chunkSize, totalParts}——片大小/片数由服务端裁定，
 *               前端不自定（防恶意片号/超大单片，契约层按同源常量校验）
 *   ② 切片      file.slice 按片号区间切 Blob：第 i 片 [(i-1)*c, min(i*c, size))，
 *               末片允许不足 chunkSize；Blob.slice 是惰性视图，切片零拷贝
 *   ③ 并发上传  MULTIPART_CONCURRENCY(3) 路 worker 从共享队列领片号
 *               （takeNext 单游标，天然不重不漏）；单片失败重试
 *               MULTIPART_RETRY 次，重试仍败整体失败
 *   ④ 进度聚合  partLoaded 账本记各片已传字节，report() 求和换算百分比——
 *               回调 shape 与 uploadFile 完全一致，调用方无感切换
 *   ⑤ complete  全部片到达后调用，后端核对收齐并合并落 ready，返回 FileMeta
 *               （与 uploadFile 出参同型）
 *
 * 失败/取消收尾：best-effort abort（独立请求，不带 signal——abort 本身不能被
 * 同一个取消令牌掐断）丢弃已收分片；取消原样上抛 axios cancel（isUploadCanceled
 * 可识别），失败归一为 FILE_NOT_UPLOAD。残留会话由 abort 或清理任务兜底回收。
 */
export async function uploadFileMultipart(
  file: File,
  purpose: 'attachment',
  opts: {
    resourceId: string;
    onProgress?: (percent: number) => void;
    signal?: AbortSignal;
  },
): Promise<FileMeta> {
  const mimeType = file.type || 'application/octet-stream';
  // ① init：先建会话拿到片参数，后续切片与收齐校验全部以服务端裁定为准
  const { fileId, chunkSize, totalParts } = await fileApi.initMultipart({
    purpose,
    originalName: file.name,
    mimeType,
    sizeBytes: file.size,
    resourceId: opts.resourceId,
  });

  // ④ 进度账本：partLoaded[i] = 第 i+1 片已传字节数。axios 的 onUploadProgress
  // 只报 loaded 字节，各片分账记录、report() 统一换算；片完成时以实际片大小
  // 封顶，杜绝「进度虚高/超写」
  const partLoaded = new Array<number>(totalParts).fill(0);
  const report = () => {
    const loaded = partLoaded.reduce((sum, n) => sum + n, 0);
    opts.onProgress?.(file.size ? Math.min(100, Math.round((loaded / file.size) * 100)) : 100);
  };

  // ③ 共享片号队列：单游标 nextPart，worker 领一个涨一个，领完返回 null。
  // JS 单线程保证 takeNext 不会并发重号——并发池「不重不漏」的关键
  let nextPart = 1;
  const takeNext = () => (nextPart <= totalParts ? nextPart++ : null);

  /** 传单片：按片号切 Blob → 带重试的 PUT */
  const uploadOne = async (partNumber: number) => {
    // ② 切片：第 i 片区间 [(i-1)*c, min(i*c, size))，末片允许不足 chunkSize
    const start = (partNumber - 1) * chunkSize;
    const chunk = file.slice(start, Math.min(start + chunkSize, file.size));
    for (let attempt = 0; attempt <= MULTIPART_RETRY; attempt++) {
      try {
        await fileApi.uploadChunk(fileId, partNumber, chunk, {
          signal: opts.signal,
          onProgress: (loaded) => {
            partLoaded[partNumber - 1] = loaded;
            report();
          },
        });
        partLoaded[partNumber - 1] = chunk.size;
        report();
        return;
      } catch (err) {
        if (axios.isCancel(err)) throw err; // 取消不重试，直接上抛（外层统一收尾）
        // 重试后仍败：把最后一次的 HTTP 状态带进归一错误，整体失败
        if (attempt === MULTIPART_RETRY) throw uploadError(statusOf(err));
        // 否则进入下一轮 attempt（瞬时网络错自愈）
      }
    }
  };

  // 并发池：worker 数 = min(并发上限, 总片数)——单片文件不空转多余 worker。
  // 所有 worker 同时起跑、靠 takeNext 领号分工；任一 worker 抛错即整体失败
  const workers = Array.from({ length: Math.min(MULTIPART_CONCURRENCY, totalParts) }, () =>
    (async () => {
      for (;;) {
        const part = takeNext();
        if (part === null) return;
        await uploadOne(part);
      }
    })(),
  );

  // ⑤ 收尾：全部片到达 → complete 让后端核对收齐并合并；任一 worker 失败或
  // 取消 → Promise.all 拒绝 → best-effort abort 丢弃会话（fire-and-forget，
  // 不影响错误上抛），服务端 404（会话已不存在/已清理）静默吞掉
  try {
    await Promise.all(workers);
    return await fileApi.completeMultipart(fileId, totalParts);
  } catch (err) {
    void fileApi.abortMultipart(fileId).catch(() => undefined);
    throw err;
  }
}
