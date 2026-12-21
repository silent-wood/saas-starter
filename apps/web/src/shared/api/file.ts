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
  type MultipartPartsResult,
} from '@saas/shared';
import { api, raw, request, type ApiEnvelope, type ApiError } from './client';
import axios from 'axios';
import { findResumable, registerSession, removeSession } from './multipart-sessions';

const API_BASE = import.meta.env.VITE_API_BASE_URL ?? '';

/** 浏览器对 .md 常给空 type，按扩展名推断；兜底 octet-stream 与原逻辑一致 */
function knowledgeAwareMime(file: File, purpose: string): string {
  if (file.type) return file.type;
  if (purpose === 'knowledge') {
    const ext = /\.[a-z0-9]+$/i.exec(file.name)?.[0]?.toLowerCase();
    if (ext === '.txt') return 'text/plain';
    if (ext === '.md' || ext === '.markdown') return 'text/markdown';
    if (ext === '.pdf') return 'application/pdf';
  }
  return 'application/octet-stream';
}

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
  /**
   * 会话探测（10 号方案 v1.2 断点续传）：只读查询已收分片。
   * 会话不存在 / 非 pending 分片行 → 404 MULTIPART_NOT_FOUND（与 uploadChunk 同口径）；
   * 出参片参数（chunkSize/totalParts/sizeBytes）以服务端为准，前端恢复时不信任本地缓存
   */
  getMultipartParts: (fileId: string) =>
    api.get<MultipartPartsResult>(`/files/multipart/${fileId}/parts`),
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
  const mimeType = knowledgeAwareMime(file, purpose);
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
 * 分片上传主流程（10 号方案 B：前端分片 → 后端接收 → 后端合并直传 COS；
 * v1.2 起内置断点续传，恢复对调用方透明——签名不变，ResourceAttachments /
 * CreateModal 零改动）。仅 attachment（契约 purpose 为字面量）；sizeBytes 需
 * > MULTIPART_THRESHOLD，分流判断由调用方做。
 *
 * 三段式：
 *
 *   ① 会话解析  findResumable 指纹查账（name+size+lastModified+resourceId）：
 *               命中 → GET /parts 探测；200 即恢复模式，片参数一律取服务端
 *               出参（缺失片 = 全集 − uploadedParts）；探测失败（404 会话已
 *               清理 / 网络错）→ 清登记降级；不命中 → 全新 init 并登记会话
 *   ② 上传核心  进度账本对已收片预填实际片大小（进度条从已传比例起步）→
 *               并发池从缺失片队列领号，单片失败重试 MULTIPART_RETRY 次，
 *               取消直接上抛；切片参数以服务端裁定为准
 *   ③ 收尾      complete 成功 → 清登记；用户取消 → best-effort abort +
 *               清登记（abort 独立请求不带 signal，防止被同一取消令牌掐断）；
 *               失败 → 不 abort、不清登记——已收分片与会话保留，页内重试或
 *               下次选择同一文件时自动续传。残留 pending 由清理任务超期兜底
 */
export async function uploadFileMultipart(
  file: File,
  purpose: 'attachment' | 'knowledge',
  opts: {
    resourceId?: string;
    onProgress?: (percent: number) => void;
    signal?: AbortSignal;
  },
): Promise<FileMeta> {
  const mimeType = knowledgeAwareMime(file, purpose);

  // ① 会话解析：指纹命中即探测；探测失败一律降级全新 init——init 幂等无副作用，
  //    降级安全；会话是否真实存活以后端为准（指纹只是本地线索）
  let session:
    { fileId: string; chunkSize: number; totalParts: number; uploaded: number[] } | undefined;
  const resumeFileId = findResumable(file, opts.resourceId ?? '');
  if (resumeFileId) {
    try {
      const parts = await fileApi.getMultipartParts(resumeFileId);
      session = {
        fileId: resumeFileId,
        chunkSize: parts.chunkSize,
        totalParts: parts.totalParts,
        uploaded: parts.uploadedParts,
      };
    } catch {
      removeSession(resumeFileId); // 会话已被清理（404）或探测网络错 → 降级全新 init
    }
  }
  if (session === undefined) {
    const init = await fileApi.initMultipart({
      purpose,
      originalName: file.name,
      mimeType,
      sizeBytes: file.size,
      resourceId: opts.resourceId,
    });
    registerSession({
      fileId: init.fileId,
      resourceId: opts.resourceId ?? '',
      name: file.name,
      size: file.size,
      lastModified: file.lastModified,
    });
    session = {
      fileId: init.fileId,
      chunkSize: init.chunkSize,
      totalParts: init.totalParts,
      uploaded: [],
    };
  }
  const { fileId, chunkSize, totalParts, uploaded } = session;

  // ② 进度账本：partLoaded[i] = 第 i+1 片已传字节数。axios 的 onUploadProgress
  // 只报 loaded 字节，各片分账记录、report() 统一换算；片完成时以实际片大小
  // 封顶，杜绝「进度虚高/超写」。
  // 恢复模式：已收片按实际片大小预填（末片 = size - (totalParts-1)*chunkSize，
  // 其余 = chunkSize）——指纹匹配保证 file.size 与服务端 sizeBytes 一致
  const partLoaded = new Array<number>(totalParts).fill(0);
  for (const n of uploaded) {
    partLoaded[n - 1] = n === totalParts ? file.size - (totalParts - 1) * chunkSize : chunkSize;
  }

  const report = () => {
    const loaded = partLoaded.reduce((sum, n) => sum + n, 0);
    opts.onProgress?.(file.size ? Math.min(100, Math.round((loaded / file.size) * 100)) : 100);
  };
  report(); // 起步进度：恢复模式下进度条直接从已传比例开始

  // 缺失片队列：全集 [1..totalParts] 减去服务端实存 uploadedParts——恢复模式下
  // 天然不连续；单游标弹出保证不重不漏（JS 单线程）。缺失片为 0 时跳过上传
  // 直接 complete（只余服务端合并）
  const missing = Array.from({ length: totalParts }, (_, i) => i + 1).filter(
    (n) => !uploaded.includes(n),
  );
  let cursor = 0;
  const takeNext = () => (cursor < missing.length ? missing[cursor++] : null);

  /** 传单片：按片号切 Blob → 带重试的 PUT */
  const uploadOne = async (partNumber: number) => {
    // 切片：第 i 片区间 [(i-1)*c, min(i*c, size))，末片允许不足 chunkSize；
    // Blob.slice 是惰性视图，切片零拷贝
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

  // 并发池：worker 数 = min(并发上限, 缺失片数)——恢复模式缺片少时不空转。
  // 所有 worker 同时起跑、靠 takeNext 领号分工；任一 worker 抛错即整体失败
  const workers = Array.from({ length: Math.min(MULTIPART_CONCURRENCY, missing.length) }, () =>
    (async () => {
      for (;;) {
        const part = takeNext();
        if (part === null) return;
        await uploadOne(part);
      }
    })(),
  );

  // ③ 收尾：全部缺失片到达 → complete 让后端核对收齐并合并。v1.2 语义反转——
  // 只有「用户取消」才丢弃会话，失败保留（这是断点续传的根基）：
  //   成功 → 清登记；取消 → best-effort abort（fire-and-forget，服务端 404 静默
  //   吞掉）+ 清登记；失败 → 已收分片与会话保留，FILE_NOT_UPLOAD 照常上抛
  try {
    await Promise.all(workers);
    const meta = await fileApi.completeMultipart(fileId, totalParts);
    removeSession(fileId);
    return meta;
  } catch (err) {
    if (axios.isCancel(err)) {
      void fileApi.abortMultipart(fileId).catch(() => undefined);
      removeSession(fileId);
    }
    throw err;
  }
}
