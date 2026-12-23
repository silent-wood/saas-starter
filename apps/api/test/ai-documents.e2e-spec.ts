/**
 * 知识库文档列表（GET /ai/documents 分页/搜索/筛选/排序）e2e（16 方案 v1.2 §5.2）。
 *
 * 真实 HTTP + 真实租户扩展 + 真实 zod 契约校验。数据不走「上传 + 绑定」
 * 全链路（该链路归 files.e2e / 摄入管线），这里直接种子 files +
 * ai_documents 行，聚焦列表接口本身：页码分页、keyword/fileType 过滤、
 * 时间/大小排序、出参 join 字段、校验、隔离。
 *
 * 数据清理策略同 files.e2e-spec：自建自清，afterAll 反向删
 * （ai_documents → files → membership → tenant → user）。
 */
import { Test, TestingModule } from '@nestjs/testing';
import { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import request from 'supertest';
import bcrypt from 'bcrypt';
import type { App } from 'supertest/types.js';
import { AppModule } from './../src/app.module.js';
import { setupApp } from './../src/setup-app.js';
import { extendedClient as prisma } from './../src/prisma/prisma.service.js';

const TAG = 'e2e-ai-docs';

describe('知识库文档列表搜索筛选排序分页 (e2e)', () => {
  let app: INestApplication<App>;
  let adminToken: string;
  let adminTenantId: string;
  let memberToken: string;
  let memberTenantId: string;
  const userIds: string[] = [];
  const tenantIds: string[] = [];
  const fileIds: string[] = [];

  async function seedActor(role: 'owner' | 'admin' | 'member', tag: string) {
    const user = await prisma.user.create({
      data: {
        email: `${tag}@e2e.local`,
        nickname: tag,
        passwordHash: await bcrypt.hash('x', 4),
        emailVerifiedAt: new Date(),
      },
    });
    const tenant = await prisma.tenant.create({ data: { name: tag, ownerId: user.id } });
    await prisma.membership.create({ data: { tenantId: tenant.id, userId: user.id, role } });
    userIds.push(user.id);
    tenantIds.push(tenant.id);
    const token = app.get(JwtService).sign({ sub: user.id, type: 'access' });
    return { token, tenantId: tenant.id };
  }

  /** 种子一篇知识库文档（files 行 + ai_documents 行），createdAt/sizeBytes 随 seq 递增 */
  async function seedDoc(
    tenantId: string,
    userId: string,
    name: string,
    seq: number,
    mimeType: string,
  ): Promise<void> {
    const file = await prisma.file.create({
      data: {
        tenantId,
        purpose: 'knowledge',
        status: 'ready',
        uploadedBy: userId,
        objectKey: `t/${tenantId}/e2e-${seq}`,
        originalName: name,
        mimeType,
        sizeBytes: 1024 + seq,
        createdAt: new Date(Date.UTC(2026, 11, 1, 0, seq)),
      },
    });
    fileIds.push(file.id);
    await prisma.aiDocument.create({
      data: {
        tenantId,
        fileId: file.id,
        uploadedBy: userId,
        status: 'ready',
        chunkCount: 5,
        errorMessage: null,
        createdAt: new Date(Date.UTC(2026, 11, 1, 0, seq)),
      },
    });
  }

  const server = () => app.getHttpServer();

  function list(query: Record<string, unknown>, auth: { token: string; tenantId: string }) {
    // supertest .query() 只吃对象（无 key/value 双参签名），逐个传会被静默丢弃
    return request(server())
      .get('/api/v1/ai/documents')
      .set('Authorization', `Bearer ${auth.token}`)
      .set('X-Tenant-Id', auth.tenantId)
      .query(query)
      .expect(200);
  }

  beforeAll(async () => {
    const moduleRef: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    app = setupApp(moduleRef.createNestApplication());
    await app.init();

    const admin = await seedActor('admin', `${TAG}-admin`);
    adminToken = admin.token;
    adminTenantId = admin.tenantId;
    const member = await seedActor('member', `${TAG}-member`);
    memberToken = member.token;
    memberTenantId = member.tenantId;

    // 租户 A：27 篇（seq 1..27，createdAt/sizeBytes 递增 → desc 时 seq 大的在前）
    // 三种类型混排供 fileType 筛选用：md ×20（seq 1..20）、pdf ×5（seq 21..25）、txt ×2（seq 26..27）
    for (let i = 1; i <= 20; i++)
      await seedDoc(adminTenantId, userIds[0], `操作手册-${i}.md`, i, 'text/markdown');
    for (let i = 21; i <= 24; i++)
      await seedDoc(adminTenantId, userIds[0], `白皮书 v${i}.pdf`, i, 'application/pdf');
    await seedDoc(adminTenantId, userIds[0], 'WhitePaper-Alpha-5.pdf', 25, 'application/pdf');
    for (let i = 26; i <= 27; i++)
      await seedDoc(adminTenantId, userIds[0], `会议纪要-${i}.txt`, i, 'text/plain');

    // 租户 B：1 篇（隔离断言用）
    await seedDoc(memberTenantId, userIds[1], `他租户机密-${TAG}.md`, 1, 'text/markdown');
  });

  afterAll(async () => {
    await prisma.aiDocument.deleteMany({ where: { tenantId: { in: tenantIds } } });
    await prisma.file.deleteMany({ where: { id: { in: fileIds } } });
    await prisma.membership.deleteMany({ where: { tenantId: { in: tenantIds } } });
    await prisma.tenant.deleteMany({ where: { id: { in: tenantIds } } });
    await prisma.user.deleteMany({ where: { id: { in: userIds } } });
    await app.close();
  });

  type Doc = {
    id: string;
    fileName: string;
    sizeBytes: number | null;
    mimeType: string | null;
    uploaderName: string | null;
    createdAt: string;
  };

  it('默认无参：page/pageSize 走契约默认（1/20），total 全量，createdAt desc 排序', async () => {
    const auth = { token: adminToken, tenantId: adminTenantId };
    const res = await list({}, auth);
    expect(res.body.data.total).toBe(27);
    expect(res.body.data.documents).toHaveLength(20);
    const times = res.body.data.documents.map((d: Doc) => new Date(d.createdAt).getTime());
    // seq 越大 createdAt 越晚 → desc 时排最前；首条应为 seq=27 的 txt 文档
    expect(res.body.data.documents[0]).toMatchObject({ fileName: '会议纪要-27.txt' });
    expect([...times].sort((a, b) => b - a)).toEqual(times);
  });

  it('翻页：page=2 拿剩余 7 条，两页并集无重复无遗漏', async () => {
    const auth = { token: adminToken, tenantId: adminTenantId };
    const page1 = await list({}, auth);
    const page2 = await list({ page: 2 }, auth);
    expect(page2.body.data.documents).toHaveLength(7);
    expect(page2.body.data.total).toBe(27);
    const ids = [
      ...page1.body.data.documents.map((d: Doc) => d.id),
      ...page2.body.data.documents.map((d: Doc) => d.id),
    ];
    expect(new Set(ids).size).toBe(27);
  });

  it('keyword 过滤：中文命中、大小写不敏感、空串视同不传', async () => {
    const auth = { token: adminToken, tenantId: adminTenantId };
    const cn = await list({ keyword: '白皮书' }, auth);
    expect(cn.body.data.total).toBe(4);
    expect(cn.body.data.documents.every((d: Doc) => d.fileName.includes('白皮书'))).toBe(true);

    // 'ALPHA' 命中 'WhitePaper-Alpha-5.pdf'（大小写不敏感，AC-03）
    const en = await list({ keyword: 'ALPHA' }, auth);
    expect(en.body.data.total).toBe(1);
    expect(en.body.data.documents[0]).toMatchObject({ fileName: 'WhitePaper-Alpha-5.pdf' });

    // 空串 = 不过滤（契约语义，AC-03）
    const empty = await list({ keyword: '' }, auth);
    expect(empty.body.data.total).toBe(27);
  });

  it('fileType 筛选：pdf=5 / md=20 / txt=2，类型间互不误命中', async () => {
    const auth = { token: adminToken, tenantId: adminTenantId };
    const pdf = await list({ fileType: 'pdf' }, auth);
    expect(pdf.body.data.total).toBe(5);
    expect(pdf.body.data.documents.every((d: Doc) => d.mimeType === 'application/pdf')).toBe(true);

    const md = await list({ fileType: 'md' }, auth);
    expect(md.body.data.total).toBe(20);

    const txt = await list({ fileType: 'txt' }, auth);
    expect(txt.body.data.total).toBe(2);
    expect(txt.body.data.documents.every((d: Doc) => d.mimeType === 'text/plain')).toBe(true);

    // 组合：fileType + keyword 可叠加（AC-04）
    const both = await list({ fileType: 'pdf', keyword: '白皮书' }, auth);
    expect(both.body.data.total).toBe(4);
  });

  it('排序：sizeBytes asc/desc 两向单调；createdAt desc 为默认', async () => {
    const auth = { token: adminToken, tenantId: adminTenantId };
    const asc = await list({ sortBy: 'sizeBytes', sortOrder: 'asc' }, auth);
    const ascSizes = asc.body.data.documents.map((d: Doc) => d.sizeBytes);
    expect([...ascSizes].sort((a, b) => a - b)).toEqual(ascSizes);
    expect(ascSizes[0]).toBe(1025); // seq=1 最小

    const desc = await list({ sortBy: 'sizeBytes', sortOrder: 'desc' }, auth);
    const descSizes = desc.body.data.documents.map((d: Doc) => d.sizeBytes);
    expect([...descSizes].sort((a, b) => b - a)).toEqual(descSizes);
    expect(descSizes[0]).toBe(1051); // seq=27 最大
  });

  it('出参 join 字段：sizeBytes/mimeType/uploaderName 与种子一致（AC-02）', async () => {
    const auth = { token: adminToken, tenantId: adminTenantId };
    const res = await list({ sortBy: 'sizeBytes', sortOrder: 'desc' }, auth);
    expect(res.body.data.documents[0]).toMatchObject({
      fileName: '会议纪要-27.txt',
      sizeBytes: 1051,
      mimeType: 'text/plain',
      uploaderName: `${TAG}-admin`,
    });
  });

  it('校验失败：page<1 / pageSize>100 / fileType·sortBy 非法枚举 → 422 VALIDATION_FAILED（AC-08）', async () => {
    const auth = { token: adminToken, tenantId: adminTenantId };
    for (const query of [
      { page: 0 },
      { pageSize: 101 },
      { fileType: 'docx' },
      { sortBy: 'size' },
      { sortOrder: 'up' },
    ]) {
      const res = await request(server())
        .get('/api/v1/ai/documents')
        .set('Authorization', `Bearer ${auth.token}`)
        .set('X-Tenant-Id', auth.tenantId)
        .query(query)
        .expect(422);
      expect(res.body.error?.code ?? res.body.code).toBe('VALIDATION_FAILED');
    }
  });

  it('page 越界：200 + 空列表 + 正确 total，不报错（AC-09）', async () => {
    const auth = { token: adminToken, tenantId: adminTenantId };
    const res = await list({ page: 99 }, auth);
    expect(res.body.data.documents).toEqual([]);
    expect(res.body.data.total).toBe(27);
  });

  it('租户隔离：他租户搜不到；缺 X-Tenant-Id → 403 TENANT_MISMATCH（AC-10）', async () => {
    // 租户 B 只有自己那 1 篇：keyword/fileType 搜租户 A 的数据搜不到（隔离），
    // 搜自己的文档名能命中
    const bA = await list({ keyword: '白皮书' }, { token: memberToken, tenantId: memberTenantId });
    expect(bA.body.data.total).toBe(0);
    const bB = await list({ keyword: '机密' }, { token: memberToken, tenantId: memberTenantId });
    expect(bB.body.data.total).toBe(1);
    expect(bB.body.data.documents[0]).toMatchObject({ fileName: `他租户机密-${TAG}.md` });

    const res = await request(server())
      .get('/api/v1/ai/documents')
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(403);
    expect(res.body.error?.code ?? res.body.code).toBe('TENANT_MISMATCH');
  });
});
