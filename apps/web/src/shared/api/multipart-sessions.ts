export interface MultipartSession {
  /** 文件ID */
  fileId: string;
  /** 资源ID */
  resourceId: string;
  /** 文件名 */
  name: string;
  /** 文件大小 */
  size: number;
  /** 最后修改时间 */
  lastModified: number;
  /** 保存时间 */
  savedAt: number;
}

/** 本地存储键 */
const KEY = 'saas-multipart-session';

/** 读取本地存储 */
const read = (): MultipartSession[] => {
  try {
    return JSON.parse(localStorage.getItem(KEY) ?? '[]');
  } catch {
    return [] as MultipartSession[];
  }
};

/** 写入本地存储， 登记是 best-effort：隐私模式 / 配额满静默吞掉，不影响上传主流程 */
const write = (sessions: MultipartSession[]) => {
  try {
    localStorage.setItem(KEY, JSON.stringify(sessions));
  } catch {
    // 静默吞掉，不影响上传主流程
  }
};

export function registerSession(s: Omit<MultipartSession, 'savedAt'>): void {
  write([...read().filter((x) => x.fileId !== s.fileId), { ...s, savedAt: Date.now() }]);
}

export function removeSession(fileId: string): void {
  write(read().filter((x) => x.fileId !== fileId));
}

export function findResumable(file: File, resourceId: string): string | null {
  const hit = read().find(
    (x) =>
      x.resourceId === resourceId &&
      x.name === file.name &&
      x.size === file.size &&
      x.lastModified === file.lastModified,
  );
  return hit?.fileId ?? null;
}
