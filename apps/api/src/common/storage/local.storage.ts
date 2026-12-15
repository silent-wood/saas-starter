import { Injectable, Logger } from '@nestjs/common';
import { StorageAdapter } from './storage.service.ts';
import path from 'node:path';
import { mkdir, readFile, stat, unlink, writeFile } from 'node:fs/promises';
import { createReadStream, createWriteStream } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';

/**
 * 本地磁盘适配器（AC-13）：落 `.data/uploads/`，目录随仓库 gitignore。
 *
 * 写入时按 objectKey 的目录段建子目录（key 含 `/`），读/删前 resolve 后
 * 必须 stillInside 校验——objectKey 虽由服务端生成，但 local-upload 端点
 * 收的是 query 参数，防御性校验路径穿越（../ 逃出 uploads 目录）。
 */
@Injectable()
export class LocalStorage extends StorageAdapter {
  readonly mode = 'local' as const;
  private readonly logger = new Logger(LocalStorage.name);
  private readonly baseDir = path.resolve(process.cwd(), '.data', 'uploads');

  private resolve(objectKey: string): string {
    const resolved = path.resolve(this.baseDir, objectKey);
    if (!resolved.startsWith(this.baseDir + path.sep)) {
      throw new Error('非法 objectKey （路径穿越）');
    }
    return resolved;
  }

  async presignPut(objectKey: string, expiresInSeconds: number): Promise<string> {
    // 本地模式没有真正的签名：返回站内端点，鉴权与归属校验在端点里做（第 5 步 5.4）。
    // 路径不带 /api/v1 前缀——前端 raw 实例的 baseURL 已含该前缀，带了就是双前缀 404
    // （与 getDownloadUrl 本地票据 /files/{id}/download 同一约定）
    return `/files/local-upload?key=${encodeURIComponent(objectKey)}`;
  }
  async presignGet(): Promise<string> {
    throw new Error('本地存储的下载走流式返回，不使用预签名');
  }
  async headObject(objectKey: string): Promise<{ sizeBytes: number } | null> {
    try {
      const s = await stat(this.resolve(objectKey));
      return { sizeBytes: s.size };
    } catch {
      return null;
    }
  }

  async deleteObject(objectKey: string): Promise<void> {
    await unlink(this.resolve(objectKey)).catch(() => {
      // 本地删除失败不影响主流程（测试环境残留可接受）
    });
  }

  async readFile(objectKey: string): Promise<Buffer> {
    return readFile(this.resolve(objectKey));
  }
  /** 本地上传端点专用：写入并返回字节数 */
  async write(objectKey: string, body: Buffer): Promise<number> {
    const resolved = this.resolve(objectKey);
    await mkdir(path.dirname(resolved), { recursive: true });
    await writeFile(resolved, body);
    this.logger.debug(`本地写入 ${objectKey} ${body.length}B`);
    return body.length;
  }

  /** 本地下载端点专用：返回可读流与大小 */
  async stream(
    objectKey: string,
  ): Promise<{ stream: ReturnType<typeof createReadStream>; size: number }> {
    const resolved = this.resolve(objectKey);
    const s = await stat(resolved);
    return { stream: createReadStream(resolved), size: s.size };
  }

  async putStream(objectKey: string, body: Readable, contentLength: number): Promise<void> {
    const resolved = this.resolve(objectKey);
    await mkdir(path.dirname(resolved), { recursive: true });
    await pipeline(body, createWriteStream(resolved));
    const s = await stat(resolved);
    if (s.size !== contentLength) {
      throw new Error(`合并大小不符： 期望 ${contentLength} B, 实际 ${s.size}B`);
    }
    // const resolved = this.resolve(objectKey);
    // await mkdir(path.dirname(resolved), { recursive: true });
    // const writeStream = require('fs').createWriteStream(resolved);
    // return new Promise((resolve, reject) => {
    //   body.pipe(writeStream);
    //   writeStream.on('finish', resolve);
    //   writeStream.on('error', reject);
    // });
  }
}
