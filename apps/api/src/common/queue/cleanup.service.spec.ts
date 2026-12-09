import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CleanupService, type CleanupResult } from './cleanup.service.ts';
import { PENDING_FILE_TTL_DAYS } from '../../modules/files/files.service.ts';
import { removeSession } from '../../modules/files/chunk-store.ts';
import type { StorageAdapter } from '../storage/storage.service.ts';
import type { ExtendedPrismaClient } from '../../prisma/prisma.service.ts';

// mock 掉 chunk-store：分片分支的清理是文件系统操作，单测只断言「是否被调」
vi.mock('../../modules/files/chunk-store.ts', () => ({
  removeSession: vi.fn().mockResolvedValue(undefined),
}));

/** 固定「当前时刻」，让各 cutoff 的期望值可以精确断言 */
const FIXED_NOW = new Date('2026-11-13T03:00:00+08:00').getTime();
const DAY_MS = 24 * 60 * 60 * 1000;

function buildPrisma() {
  return {
    // file.findMany 不给默认返回值：pending 清理与到期附件两处查询，各用例自行定制
    file: {
      findMany: vi.fn().mockResolvedValue([]),
      deleteMany: vi.fn().mockResolvedValue({ count: 0 }),
    },
    resource: {
      findMany: vi.fn().mockResolvedValue([]),
      deleteMany: vi.fn().mockResolvedValue({ count: 2 }),
    },
    emailToken: { deleteMany: vi.fn().mockResolvedValue({ count: 3 }) },
    refreshToken: { deleteMany: vi.fn().mockResolvedValue({ count: 1 }) },
    // create 与 deleteMany 并列 mock：AC-08 断言清理过程不写审计
    auditLog: { deleteMany: vi.fn().mockResolvedValue({ count: 4 }), create: vi.fn() },
  };
}

type MockPrisma = ReturnType<typeof buildPrisma>;

/** Worker 里的 storage 只用到 deleteObject；失败场景在 service 内部已 .catch 兜底 */
function buildStorage() {
  return { deleteObject: vi.fn().mockResolvedValue(undefined) };
}

function buildService(mock: MockPrisma, storage = buildStorage()) {
  return {
    storage,
    service: new CleanupService(
      mock as unknown as ExtendedPrismaClient,
      storage as unknown as StorageAdapter,
    ),
  };
}

describe('CleanupService', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(FIXED_NOW));
  });

  it('四张表按各自保留期清理，where 不含 tenantId（AC-03~07、09）', async () => {
    const prisma = buildPrisma();
    await buildService(prisma).service.run();

    // resources：deleted_at < now - 30d（AC-03/04）
    expect(prisma.resource.deleteMany).toHaveBeenCalledExactlyOnceWith({
      where: { deletedAt: { lt: new Date(FIXED_NOW - 30 * DAY_MS) } },
    });
    // email_tokens：expires_at < now - 7d，已消费行同样命中（AC-05）
    expect(prisma.emailToken.deleteMany).toHaveBeenCalledExactlyOnceWith({
      where: { expiresAt: { lt: new Date(FIXED_NOW - 7 * DAY_MS) } },
    });
    // refresh_tokens：过期或吊销满 30 天（AC-06）
    expect(prisma.refreshToken.deleteMany).toHaveBeenCalledExactlyOnceWith({
      where: {
        OR: [
          { expiresAt: { lt: new Date(FIXED_NOW - 30 * DAY_MS) } },
          { revokedAt: { lt: new Date(FIXED_NOW - 30 * DAY_MS) } },
        ],
      },
    });
    // audit_logs：created_at < now - 180d（AC-07）
    expect(prisma.auditLog.deleteMany).toHaveBeenCalledExactlyOnceWith({
      where: { createdAt: { lt: new Date(FIXED_NOW - 180 * DAY_MS) } },
    });

    // AC-09：清理刻意跨租户，每个 where 顶层不得出现 tenantId
    for (const model of ['resource', 'emailToken', 'refreshToken', 'auditLog'] as const) {
      const args = prisma[model].deleteMany.mock.calls[0][0] as { where: object };
      expect(args.where).not.toHaveProperty('tenantId');
    }
  });

  it('孤儿 pending 文件：超 TTL 删行且先删对象（AC-12）', async () => {
    const prisma = buildPrisma();
    const { storage, service } = buildService(prisma);
    // chunkSize 为 null 即单 PUT 残留：走 deleteObject 分支
    prisma.file.findMany.mockResolvedValue([{ id: 'f_1', objectKey: 'k_1', chunkSize: null }]);
    prisma.file.deleteMany.mockResolvedValue({ count: 1 });

    const result = await service.run();

    // 对象先删（尽力而为），行后删——与方案既定「先对象后行」顺序一致
    expect(storage.deleteObject).toHaveBeenCalledExactlyOnceWith('k_1');
    expect(prisma.file.deleteMany).toHaveBeenCalledExactlyOnceWith({
      where: { id: { in: ['f_1'] } },
    });
    expect(result.pendingFiles).toBe(1);
    // TTL 口径：pending 行的 createdAt < now - 1d（§10.1 新增①）；select 带 chunkSize 供分支判断
    expect(prisma.file.findMany).toHaveBeenCalledWith({
      where: {
        status: 'pending',
        createdAt: { lt: new Date(FIXED_NOW - PENDING_FILE_TTL_DAYS * DAY_MS) },
      },
      select: { id: true, objectKey: true, chunkSize: true },
    });
  });

  it('分片会话残留：只删临时目录不调 deleteObject，计数进 multipartFiles', async () => {
    const prisma = buildPrisma();
    const { storage, service } = buildService(prisma);
    // chunkSize 非 null 即分片会话：对象从未创建，清的是 .data/chunks 临时目录
    prisma.file.findMany.mockResolvedValue([{ id: 'f_2', objectKey: 'k_4', chunkSize: 262144 }]);
    prisma.file.deleteMany.mockResolvedValue({ count: 1 });

    const result = await service.run();

    expect(removeSession).toHaveBeenCalledExactlyOnceWith('f_2');
    expect(storage.deleteObject).not.toHaveBeenCalled();
    expect(result.pendingFiles).toBe(1);
    expect(result.multipartFiles).toBe(1);
  });

  it('到期资源：附件先删对象，行随资源一并清（AC-11）', async () => {
    const prisma = buildPrisma();
    const { storage, service } = buildService(prisma);
    // 第一次 findMany（pending 扫描）无孤儿；第二次（到期资源附件）返回两条
    prisma.file.findMany.mockResolvedValueOnce([]).mockResolvedValueOnce([
      { id: 'a_1', objectKey: 'k_2' },
      { id: 'a_2', objectKey: 'k_3' },
    ]);
    prisma.resource.findMany.mockResolvedValue([{ id: 'r_1' }]);

    const result = await service.run();

    expect(storage.deleteObject).toHaveBeenCalledTimes(2);
    expect(storage.deleteObject).toHaveBeenCalledWith('k_2');
    expect(storage.deleteObject).toHaveBeenCalledWith('k_3');
    // 附件行按资源清理（updateMany/deleteMany 的 where 由租户扩展合并 tenantId，白名单放行）
    expect(prisma.file.deleteMany).toHaveBeenCalledExactlyOnceWith({
      where: { resourceId: { in: ['r_1'] } },
    });
    expect(result.resourceFiles).toBe(2);
  });

  it('返回各表删除计数汇总（AC-03）', async () => {
    const prisma = buildPrisma();
    const { service } = buildService(prisma);
    const result: CleanupResult = await service.run();
    expect(result).toEqual({
      resources: 2,
      emailTokens: 3,
      refreshTokens: 1,
      auditLogs: 4,
      pendingFiles: 0,
      resourceFiles: 0,
      multipartFiles: 0,
    });
  });

  it('清理过程不写 audit_logs（AC-08）', async () => {
    const prisma = buildPrisma();
    const { service } = buildService(prisma);
    await service.run();
    expect(prisma.auditLog.create).not.toHaveBeenCalled();
  });

  it('单表删除失败时异常上抛（AC-11 的重试语义前提）', async () => {
    const prisma = buildPrisma();
    const { service } = buildService(prisma);
    prisma.resource.deleteMany.mockRejectedValue(new Error('db down'));
    await expect(service.run()).rejects.toThrow('db down');
    // 失败后不再继续清理后续表
    expect(prisma.emailToken.deleteMany).not.toHaveBeenCalled();
  });
});
