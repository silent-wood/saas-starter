import { createReadStream } from 'node:fs';
import { Readable } from 'node:stream';

/**
 * 按路径顺序把多个分片拼成一条只读流（10 号方案 §5.3 流式合并）。
 *
 * 用 async generator 而非手写 _read()：Readable.from 自动处理背压与错误
 * 传播，任一分片读失败 → 整条流 error → putStream 失败 → complete 抛错
 * （临时区保留，前端可重试），不会静默产出残缺对象。
 */
export function sequentialPartStream(paths: string[]): Readable {
  async function* concat(): AsyncGenerator<Buffer> {
    for (const p of paths) {
      yield* createReadStream(p);
    }
  }
  return Readable.from(concat());
}
