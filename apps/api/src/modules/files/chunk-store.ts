import { mkdir, readdir, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';

/**
 * 分片临时区：`.data/chunks/{fileId}/{n}`。
 *
 * 为什么不进 StorageAdapter：分片是「后端接收」阶段的临时形态，无论最终
 * 落 COS 还是本地盘，分片都先落在 api 所在机器的磁盘上——它不是适配器
 * 的抽象差异，放进去反而破坏接口语义。service 与 CleanupService 共用
 * 本模块，路径逻辑只有这一份。
 */
const CHUNKS_BASE_DIR = path.resolve(process.cwd(), '.data', 'chunks');

/** fileId 只可能来自 DB 行（cuid），仍防御性校验字符集——路径穿越在源头拒绝 */
function sessionDir(fileId: string): string {
  if (!/^[A-Za-z0-9_-]+$/.test(fileId)) throw new Error(`非法 fileId: ${fileId} `);
  return path.join(CHUNKS_BASE_DIR, fileId);
}

/** 写入单片。同片号覆盖写 = 幂等 */
export async function writePart(fileId: string, partNumber: number, body: Buffer): Promise<void> {
  // 先建目录（fileId 目录不存在时），再写入文件
  const dir = sessionDir(fileId);
  // mkdir 递归建目录，已存在不会报错
  await mkdir(dir, { recursive: true });
  // 写入文件，覆盖同片号
  await writeFile(path.join(dir, String(partNumber)), body);
}

export interface ChunkSession {
  /** 实存偏片号 （升序） */
  partNumbers: number[];
  /** 与 partNumbers 同序的分片绝对路径（喂给合并流） */
  paths: string[];
  /** 实存累计字节数（complete 收齐校验用） */
  totalBytes: number;
}

/** 列出会话实存分片。目录不存在视为零分片 */
export async function listParts(fileId: string): Promise<ChunkSession> {
  const dir = sessionDir(fileId);
  let names = await readdir(dir).catch(() => [] as unknown as string);
  if (typeof names === 'string') names = [names];
  // 只认纯数字文件名——readdir 里混进任何其他文件都不参与校验与合并
  const partNumbers = names
    .filter((n) => /^\d+$/.test(n))
    .map(Number)
    .sort((a: number, b: number) => a - b);

  const paths: string[] = [];
  let totalBytes = 0;
  for (const n of partNumbers) {
    const p = path.join(dir, String(n));
    totalBytes += (await stat(p)).size;
    paths.push(p);
  }
  return {
    partNumbers,
    paths,
    totalBytes,
  };
}

/** 删除整个会话目录。force: 目录不存在不报错（abort/清理天然幂等） */
export async function removeSession(fileId: string): Promise<void> {
  await rm(sessionDir(fileId), { recursive: true, force: true });
}
