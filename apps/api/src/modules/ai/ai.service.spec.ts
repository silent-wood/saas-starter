import { Test } from '@nestjs/testing';
import type { Mock } from 'vitest';
import { PRISMA } from '../../prisma/prisma.module.ts';
import { STORAGE, type StorageAdapter } from '../../common/storage/storage.service.ts';
import { AiLlmService } from './ai-llm.service.ts';
import { QuotaService } from './quota.service.ts';
import { QueueService } from '../../common/queue/queue.service.ts';
import { AiService } from './ai.service.ts';
import { SseHubService } from '../events/sse-hub.service.ts';

/** SseHubService 测试桩：bindDocument 的摄入终态推送路径不进本 spec 断言范围 */
const hubStub = { publishToUser: vi.fn(), publishToTenant: vi.fn() };

/**
 * listDocuments（16 方案 v1.2 §5.1）单测：keyword/fileType 关系过滤 /
 * page-pageSize 分页换算 / 排序两种形态 / 出参 join 字段映射与孤文档兜底。
 * AiService 其余依赖（llm/quota/queue）本 spec 不触达，桩上方法不会被调用。
 */
const storageStub = {
  mode: 'local',
  presignPut: vi.fn(),
  presignGet: vi.fn(),
  headObject: vi.fn(),
  deleteObject: vi.fn(),
  readFile: vi.fn(),
} satisfies Partial<StorageAdapter> & Pick<StorageAdapter, 'mode'>;

describe('AiService.listDocuments', () => {
  let service: AiService;
  let aiDocument: { findMany: Mock; count: Mock };
  let file: { findMany: Mock };

  /** toDocument 需要的最小行 shape */
  const docRow = (id: string, fileId: string) => ({
    id,
    fileId,
    status: 'ready',
    chunkCount: 3,
    errorMessage: null,
    createdAt: new Date('2026-12-21T00:00:00Z'),
  });

  beforeEach(async () => {
    aiDocument = { findMany: vi.fn(), count: vi.fn() };
    file = { findMany: vi.fn() };

    const moduleRef = await Test.createTestingModule({
      providers: [
        AiService,
        { provide: PRISMA, useValue: { aiDocument, file } },
        { provide: STORAGE, useValue: storageStub },
        { provide: AiLlmService, useValue: {} },
        { provide: QuotaService, useValue: {} },
        { provide: QueueService, useValue: {} },
        { provide: SseHubService, useValue: hubStub },
      ],
    }).compile();

    service = moduleRef.get(AiService);
  });

  it('默认无过滤：where 为空对象，page/pageSize 换算 skip/take，orderBy 走契约默认 createdAt desc', async () => {
    aiDocument.count.mockResolvedValue(42);
    aiDocument.findMany.mockResolvedValue([]);
    file.findMany.mockResolvedValue([]);

    const result = await service.listDocuments({
      page: 1,
      pageSize: 20,
      sortBy: 'createdAt',
      sortOrder: 'desc',
    });

    const args = aiDocument.findMany.mock.calls[0][0];
    // 无过滤时 where 必须显式为空对象（租户扩展对无 where 的 findMany
    // 会当 create 注入 data），且不含 file 关系过滤
    expect(args.where).toEqual({});
    expect(args.skip).toBe(0);
    expect(args.take).toBe(20);
    expect(args.orderBy).toEqual({ createdAt: 'desc' });
    expect(result).toEqual({ documents: [], total: 42 });
  });

  it('keyword + fileType 组合过滤：originalName contains（insensitive）与 mimeType in 并存', async () => {
    aiDocument.count.mockResolvedValue(0);
    aiDocument.findMany.mockResolvedValue([]);
    file.findMany.mockResolvedValue([]);

    await service.listDocuments({
      keyword: '白皮书',
      fileType: 'pdf',
      page: 2,
      pageSize: 20,
      sortBy: 'createdAt',
      sortOrder: 'desc',
    });

    const args = aiDocument.findMany.mock.calls[0][0];
    expect(args.where).toEqual({
      file: {
        is: {
          originalName: { contains: '白皮书', mode: 'insensitive' },
          mimeType: { in: ['application/pdf'] },
        },
      },
    });
    expect(aiDocument.count.mock.calls[0][0]).toEqual({ where: args.where });
    expect(args.skip).toBe(20);
    expect(args.take).toBe(20);
  });

  it('sortBy=sizeBytes 走 file 关系排序；sortOrder 透传', async () => {
    aiDocument.count.mockResolvedValue(0);
    aiDocument.findMany.mockResolvedValue([]);
    file.findMany.mockResolvedValue([]);

    await service.listDocuments({ page: 1, pageSize: 20, sortBy: 'sizeBytes', sortOrder: 'asc' });

    expect(aiDocument.findMany.mock.calls[0][0].orderBy).toEqual({ file: { sizeBytes: 'asc' } });
  });

  it('出参 join：fileName/sizeBytes/mimeType/uploaderName 取自 files+users 映射，孤文档兜底', async () => {
    aiDocument.count.mockResolvedValue(2);
    aiDocument.findMany.mockResolvedValue([docRow('d1', 'f1'), docRow('d2', 'f2')]);
    // f2 已不在 files 表（onDelete: Cascade 下的罕见兜底，16 §4.3）
    file.findMany.mockResolvedValue([
      {
        id: 'f1',
        originalName: '白皮书 v2.pdf',
        sizeBytes: 2048,
        mimeType: 'application/pdf',
        uploader: { nickname: '李顺' },
      },
    ]);

    const result = await service.listDocuments({
      page: 1,
      pageSize: 20,
      sortBy: 'createdAt',
      sortOrder: 'desc',
    });

    expect(result.total).toBe(2);
    expect(result.documents[0]).toMatchObject({
      id: 'd1',
      fileName: '白皮书 v2.pdf',
      sizeBytes: 2048,
      mimeType: 'application/pdf',
      uploaderName: '李顺',
    });
    expect(result.documents[1]).toMatchObject({
      id: 'd2',
      fileName: '已删除文件',
      sizeBytes: null,
      mimeType: null,
      uploaderName: null,
    });
  });

  it('page=3/pageSize=100：skip=200 take=100（上限/边界由 zod 契约层拦，service 不重复校验）', async () => {
    aiDocument.count.mockResolvedValue(0);
    aiDocument.findMany.mockResolvedValue([]);
    file.findMany.mockResolvedValue([]);

    await service.listDocuments({ page: 3, pageSize: 100, sortBy: 'createdAt', sortOrder: 'desc' });

    expect(aiDocument.findMany.mock.calls[0][0]).toMatchObject({ skip: 200, take: 100 });
  });
});

describe('AiService.removeConversation（14 §9 v1.1）', () => {
  let service: AiService;
  let aiConversation: { findFirst: Mock; delete: Mock };

  beforeEach(async () => {
    aiConversation = { findFirst: vi.fn(), delete: vi.fn() };

    const moduleRef = await Test.createTestingModule({
      providers: [
        AiService,
        { provide: PRISMA, useValue: { aiConversation } },
        { provide: STORAGE, useValue: storageStub },
        { provide: AiLlmService, useValue: {} },
        { provide: QuotaService, useValue: {} },
        { provide: QueueService, useValue: {} },
        { provide: SseHubService, useValue: hubStub },
      ],
    }).compile();

    service = moduleRef.get(AiService);
  });

  it('归属命中：findFirst 按 id+userId 校验，delete 按 id 执行（消息由 DB 级联清，不显式 deleteMany）', async () => {
    aiConversation.findFirst.mockResolvedValue({ id: 'conv-1', userId: 'u1' });

    await service.removeConversation('u1', 'conv-1');

    expect(aiConversation.findFirst).toHaveBeenCalledWith({
      where: { id: 'conv-1', userId: 'u1' },
    });
    expect(aiConversation.delete).toHaveBeenCalledWith({ where: { id: 'conv-1' } });
  });

  it('他人的会话与不存在同一 404（不泄露存在性），且不产生任何删除副作用', async () => {
    aiConversation.findFirst.mockResolvedValue(null);

    // 404 语义：HTTP 状态与 code 均与 listMessages/removeDocument 同源
    const err = await service.removeConversation('u1', 'conv-other').catch((e) => e);
    expect(err.getStatus()).toBe(404);
    expect(err.response).toMatchObject({ code: 'NOT_FOUND', message: '会话不存在' });
    expect(aiConversation.delete).not.toHaveBeenCalled();
  });
});
