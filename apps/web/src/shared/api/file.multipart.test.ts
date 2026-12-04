/**
 * uploadFileMultipart 行为单测（10 号方案一期）。
 *
 * 后端端点属二期未实现——这里 mock fileApi 的四个契约方法，只验证
 * 前端分片模块自身的行为：切片数、并发池、单片重试、abort 语义、进度聚合。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import axios from 'axios';
import { ERROR_CODES, type FileMeta, type MultipartInitResult } from '@saas/shared';
import { fileApi, isUploadCanceled, uploadFileMultipart } from './file';

const CHUNK = 256 * 1024;
const FILE_SIZE = 700_000; // > MULTIPART_THRESHOLD，切片后 3 片（256K + 256K + 余量）

function makeFile(sizeBytes: number) {
  return new File([new Uint8Array(sizeBytes)], 'demo.bin', { type: 'text/plain' });
}

function initResult(fileSize: number, chunkSize = CHUNK): MultipartInitResult {
  return { fileId: 'f_1', chunkSize, totalParts: Math.ceil(fileSize / chunkSize) };
}

const meta: FileMeta = {
  id: 'f_1',
  url: '/api/v1/files/f_1/download',
  originalName: 'demo.bin',
  mimeType: 'text/plain',
  sizeBytes: FILE_SIZE,
  createdAt: '2026-12-04T00:00:00.000Z',
};

afterEach(() => {
  vi.restoreAllMocks();
});

describe('uploadFileMultipart', () => {
  it('正常分片：700KB 按 256KB 切 3 片，partNumber 1-3 全部上送后 complete', async () => {
    vi.spyOn(fileApi, 'initMultipart').mockResolvedValue(initResult(FILE_SIZE));
    const chunks = vi.spyOn(fileApi, 'uploadChunk').mockResolvedValue({ ok: true as const });
    const complete = vi.spyOn(fileApi, 'completeMultipart').mockResolvedValue(meta);
    const abort = vi.spyOn(fileApi, 'abortMultipart').mockResolvedValue({ ok: true as const });

    const result = await uploadFileMultipart(makeFile(FILE_SIZE), 'attachment', {
      resourceId: 'r_1',
    });

    expect(chunks).toHaveBeenCalledTimes(3);
    expect(chunks.mock.calls.map((c) => c[1])).toEqual([1, 2, 3]);
    // 每片是 Blob 且大小符合切片预期（最后一片为余量）
    expect(chunks.mock.calls.map((c) => (c[2] as Blob).size)).toEqual([
      CHUNK,
      CHUNK,
      FILE_SIZE - 2 * CHUNK,
    ]);
    expect(complete).toHaveBeenCalledWith('f_1', 3);
    expect(abort).not.toHaveBeenCalled(); // 成功路径不 abort
    expect(result).toBe(meta);
  });

  it('单片失败重试 1 次后成功：complete 仍被调，不 abort', async () => {
    vi.spyOn(fileApi, 'initMultipart').mockResolvedValue(initResult(FILE_SIZE));
    const chunks = vi
      .spyOn(fileApi, 'uploadChunk')
      .mockImplementation(async (_fileId, partNumber) => {
        if (partNumber === 2 && chunks.mock.calls.filter((c) => c[1] === 2).length === 1) {
          throw { response: { status: 500 } }; // 首传失败
        }
        return { ok: true as const };
      });
    vi.spyOn(fileApi, 'completeMultipart').mockResolvedValue(meta);
    const abort = vi.spyOn(fileApi, 'abortMultipart').mockResolvedValue({ ok: true as const });

    const result = await uploadFileMultipart(makeFile(FILE_SIZE), 'attachment', {
      resourceId: 'r_1',
    });

    expect(chunks.mock.calls.filter((c) => c[1] === 2)).toHaveLength(2); // 失败 + 重试
    expect(result).toBe(meta);
    expect(abort).not.toHaveBeenCalled();
  });

  it('单片重试后仍失败：abort 收尾并抛 FILE_NOT_UPLOAD', async () => {
    vi.spyOn(fileApi, 'initMultipart').mockResolvedValue(initResult(FILE_SIZE));
    const chunks = vi
      .spyOn(fileApi, 'uploadChunk')
      .mockImplementation(async (_fileId, partNumber) => {
        if (partNumber === 2) throw { response: { status: 500 } };
        return { ok: true as const };
      });
    vi.spyOn(fileApi, 'completeMultipart').mockResolvedValue(meta);
    const abort = vi.spyOn(fileApi, 'abortMultipart').mockResolvedValue({ ok: true as const });

    const err = await uploadFileMultipart(makeFile(FILE_SIZE), 'attachment', {
      resourceId: 'r_1',
    }).catch((e) => e);

    expect(chunks.mock.calls.filter((c) => c[1] === 2)).toHaveLength(2); // 恰好重试 1 次，不无限
    expect(err).toMatchObject({ code: ERROR_CODES.FILE_NOT_UPLOAD, httpStatus: 500 });
    expect(abort).toHaveBeenCalledWith('f_1'); // 已收分片 best-effort 丢弃
  });

  it('主动取消：抛 cancel（isUploadCanceled 可识别），仍 abort 收尾', async () => {
    vi.spyOn(fileApi, 'initMultipart').mockResolvedValue(initResult(FILE_SIZE));
    // 模拟 axios 对已 abort 的 signal 的行为：直接抛 CanceledError
    vi.spyOn(fileApi, 'uploadChunk').mockImplementation(async () => {
      throw new axios.Cancel('canceled');
    });
    vi.spyOn(fileApi, 'completeMultipart').mockResolvedValue(meta);
    const abort = vi.spyOn(fileApi, 'abortMultipart').mockResolvedValue({ ok: true as const });

    const controller = new AbortController();
    controller.abort();
    const err = await uploadFileMultipart(makeFile(FILE_SIZE), 'attachment', {
      resourceId: 'r_1',
      signal: controller.signal,
    }).catch((e) => e);

    expect(isUploadCanceled(err)).toBe(true);
    expect(abort).toHaveBeenCalledWith('f_1');
  });

  it('进度聚合：各片 loaded 汇总为单调递增百分比，最终 100', async () => {
    vi.spyOn(fileApi, 'initMultipart').mockResolvedValue(initResult(FILE_SIZE));
    vi.spyOn(fileApi, 'uploadChunk').mockImplementation(
      async (_fileId, partNumber, chunk, opts) => {
        opts?.onProgress?.(chunk.size); // 模拟该片一次报满
        return { ok: true as const };
      },
    );
    vi.spyOn(fileApi, 'completeMultipart').mockResolvedValue(meta);
    vi.spyOn(fileApi, 'abortMultipart').mockResolvedValue({ ok: true as const });

    const percents: number[] = [];
    await uploadFileMultipart(makeFile(FILE_SIZE), 'attachment', {
      resourceId: 'r_1',
      onProgress: (p) => percents.push(p),
    });

    expect(percents.length).toBeGreaterThan(0);
    for (let i = 1; i < percents.length; i++) {
      expect(percents[i]).toBeGreaterThanOrEqual(percents[i - 1]); // 单调不回退
    }
    expect(percents[percents.length - 1]).toBe(100);
  });
});
