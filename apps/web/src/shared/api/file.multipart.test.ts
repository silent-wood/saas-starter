/**
 * uploadFileMultipart 行为单测（10 号方案一期 + v1.2 断点续传）。
 *
 * mock fileApi 契约方法与 multipart-sessions 登记模块，只验证前端分片模块
 * 自身的行为：切片数、并发池、单片重试、收尾语义（v1.2：失败保留会话，仅
 * 取消才 abort）、恢复模式（跳过已收片 / 探测失败降级全新 init）、进度聚合。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import axios from 'axios';
import { ERROR_CODES, type FileMeta, type MultipartInitResult } from '@saas/shared';
import { fileApi, isUploadCanceled, uploadFileMultipart } from './file';
import { findResumable, registerSession, removeSession } from './multipart-sessions';

// 会话登记是独立模块，整体 mock——默认视为「无未完成会话」的全新上传
vi.mock('./multipart-sessions', () => ({
  findResumable: vi.fn(() => null),
  registerSession: vi.fn(),
  removeSession: vi.fn(),
}));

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
  vi.clearAllMocks(); // 清模块 mock 的调用记录（restoreAllMocks 不覆盖 vi.mock 工厂）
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
    expect(registerSession).toHaveBeenCalledWith(
      expect.objectContaining({ fileId: 'f_1', resourceId: 'r_1' }),
    );
    expect(removeSession).toHaveBeenCalledWith('f_1'); // complete 成功清登记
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

  it('单片重试后仍失败：保留会话（不 abort、不清登记），抛 FILE_NOT_UPLOAD', async () => {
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
    // v1.2 语义反转：失败保留会话——已收分片留待续传，登记不清
    expect(abort).not.toHaveBeenCalled();
    expect(removeSession).not.toHaveBeenCalled();
    expect(registerSession).toHaveBeenCalledWith(
      expect.objectContaining({ fileId: 'f_1', resourceId: 'r_1' }),
    );
  });

  it('主动取消：抛 cancel（isUploadCanceled 可识别），abort 丢弃会话并清登记', async () => {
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
    expect(removeSession).toHaveBeenCalledWith('f_1'); // 取消 → 会话明确丢弃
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

  it('恢复模式：已收 [1,2] → 只补传第 3 片，进度从已传比例起步，complete 成功清登记', async () => {
    vi.mocked(findResumable).mockReturnValue('f_0');
    vi.spyOn(fileApi, 'getMultipartParts').mockResolvedValue({
      chunkSize: CHUNK,
      totalParts: 3,
      sizeBytes: FILE_SIZE,
      uploadedParts: [1, 2],
    });
    const init = vi.spyOn(fileApi, 'initMultipart').mockResolvedValue(initResult(FILE_SIZE));
    const chunks = vi.spyOn(fileApi, 'uploadChunk').mockResolvedValue({ ok: true as const });
    vi.spyOn(fileApi, 'completeMultipart').mockResolvedValue(meta);

    const percents: number[] = [];
    const result = await uploadFileMultipart(makeFile(FILE_SIZE), 'attachment', {
      resourceId: 'r_1',
      onProgress: (p) => percents.push(p),
    });

    expect(init).not.toHaveBeenCalled(); // 恢复模式跳过 init
    expect(chunks).toHaveBeenCalledTimes(1); // 只补缺失片
    expect(chunks.mock.calls[0][1]).toBe(3);
    expect((chunks.mock.calls[0][2] as Blob).size).toBe(FILE_SIZE - 2 * CHUNK); // 末片余量
    expect(percents[0]).toBe(Math.round(((2 * CHUNK) / FILE_SIZE) * 100)); // 起步 = 已传比例
    expect(percents[0]).toBeGreaterThanOrEqual(66);
    expect(result).toBe(meta);
    expect(removeSession).toHaveBeenCalledWith('f_0'); // complete 成功清登记
  });

  it('探测失败（404/网络错）→ 清登记降级全新 init，全量上传', async () => {
    vi.mocked(findResumable).mockReturnValue('f_0');
    vi.spyOn(fileApi, 'getMultipartParts').mockRejectedValue({ response: { status: 404 } });
    const init = vi.spyOn(fileApi, 'initMultipart').mockResolvedValue(initResult(FILE_SIZE));
    const chunks = vi.spyOn(fileApi, 'uploadChunk').mockResolvedValue({ ok: true as const });
    vi.spyOn(fileApi, 'completeMultipart').mockResolvedValue(meta);
    vi.spyOn(fileApi, 'abortMultipart').mockResolvedValue({ ok: true as const });

    const result = await uploadFileMultipart(makeFile(FILE_SIZE), 'attachment', {
      resourceId: 'r_1',
    });

    expect(removeSession).toHaveBeenCalledWith('f_0'); // 探测失败即清旧登记
    expect(init).toHaveBeenCalledTimes(1); // 降级建全新会话
    expect(chunks.mock.calls.map((c) => c[1])).toEqual([1, 2, 3]); // 全量补传
    expect(result).toBe(meta);
    expect(removeSession).toHaveBeenCalledWith('f_1'); // 新会话成功后清登记
  });
});
