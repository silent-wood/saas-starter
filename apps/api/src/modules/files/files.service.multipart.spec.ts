/**
 * FilesService.getMultipartParts 单测（10 号方案 v1.2 断点续传）。
 *
 * mock chunk-store 与 prisma：会话目录是文件系统操作、租户隔离由 Prisma 扩展
 * 注入（单元层只见 findFirst 的 where 形状），只验证 service 自身的行为——
 * 会话校验矩阵与出参组装。跨租户 404 走扩展注入后的集成验证（e2e 覆盖）。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ERROR_CODES } from '@saas/shared';
import { FilesService } from './files.service.ts';
import { listParts } from './chunk-store.ts';
import type { StorageAdapter } from '../../common/storage/storage.service.ts';
import type { ExtendedPrismaClient } from '../../prisma/prisma.service.ts';
import type { EntitlementsService } from '../billing/entitlements.service.ts';

// mock 掉 chunk-store：出参的 uploadedParts 以「目录实存」为准，单测注入固定值
vi.mock('./chunk-store.ts', () => ({
  listParts: vi.fn(),
  writePart: vi.fn(),
  removeSession: vi.fn(),
}));

/** pending 分片会话行的最小形状（getMultipartParts 只读这几个字段） */
function buildRow(overrides: Record<string, unknown> = {}) {
  return {
    id: 'f_1',
    status: 'pending',
    chunkSize: 262144,
    totalParts: 3,
    sizeBytes: 700_000,
    deletedAt: null,
    ...overrides,
  };
}

function buildService(row: unknown) {
  const prisma = { file: { findFirst: vi.fn().mockResolvedValue(row) } };
  const service = new FilesService(
    prisma as unknown as ExtendedPrismaClient,
    {} as StorageAdapter, // 构造器注入占位，getMultipartParts 不触存储
    {} as EntitlementsService, // 同上，getMultipartParts 不触权益
  );
  return { prisma, service };
}

describe('FilesService.getMultipartParts（10 号方案 v1.2）', () => {
  afterEach(() => {
    vi.clearAllMocks();
  });

  it('pending 分片会话：uploadedParts 取目录实存，片参数取行数据', async () => {
    const { prisma, service } = buildService(buildRow());
    vi.mocked(listParts).mockResolvedValue({
      partNumbers: [1, 3],
      paths: ['/tmp/f_1/1', '/tmp/f_1/3'],
      totalBytes: 300,
    });

    const result = await service.getMultipartParts('f_1');

    // 会话校验与 uploadChunk 同口径：本租户（扩展注入）+ 未软删
    expect(prisma.file.findFirst).toHaveBeenCalledExactlyOnceWith({
      where: { id: 'f_1', deletedAt: null },
    });
    expect(listParts).toHaveBeenCalledExactlyOnceWith('f_1');
    expect(result).toEqual({
      chunkSize: 262144,
      totalParts: 3,
      sizeBytes: 700_000,
      uploadedParts: [1, 3],
    });
  });

  it('目录零实存（init 后一片未传）：uploadedParts 为空数组', async () => {
    const { service } = buildService(buildRow());
    vi.mocked(listParts).mockResolvedValue({ partNumbers: [], paths: [], totalBytes: 0 });

    const result = await service.getMultipartParts('f_1');

    expect(result.uploadedParts).toEqual([]);
  });

  it.each([
    ['行不存在', null],
    ['已 ready（complete 已落定）', buildRow({ status: 'ready' })],
    ['非分片行（单 PUT 的 pending 行，chunkSize 为 null）', buildRow({ chunkSize: null })],
  ])('%s → 404 MULTIPART_NOT_FOUND，不读目录', async (_name, row) => {
    const { service } = buildService(row);

    const err = await service.getMultipartParts('f_1').catch((e) => e);

    expect(err.getStatus()).toBe(404);
    expect(err.getResponse()).toMatchObject({ code: ERROR_CODES.MULTIPART_NOT_FOUND });
    expect(listParts).not.toHaveBeenCalled(); // 拒收不触文件系统
  });
});
