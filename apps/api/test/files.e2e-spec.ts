/**
 * 文件上传（单 PUT 主链路 + 分片/断点续传）e2e。
 *
 * 还两笔账（10 号方案 §6.2 / §8.6、09 §6-4）：分片主链路与断点续传此前只有
 * 单测（mock 层），这里用「真实 HTTP + 真实租户扩展 + 本地存储落盘」补端到端。
 *
 * 环境：COS_ 未配置 → StorageModule 选 LocalStorage（.data/uploads），分片
 * 临时区 .data/chunks；complete/abort 会各自清目录，无需手工清理。
 *
 * 数据清理策略同 resources.e2e-spec：自建自清，afterAll 反向删
 * （物理对象 → files（resource 级联兜底）→ resource → refreshToken →
 * auditLog → tenant → user）。漏一步会因外键报 P2003 或残留磁盘文件。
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
import { MULTIPART_THRESHOLD } from '@saas/shared';
import path from 'node:path';
import { rm } from 'node:fs/promises';

/** 700KB：> 256KB 分片阈值、≤ 1MB 上限 → 3 片（256K + 256K + 余量 175712B） */
const FILE_SIZE = 700_000;
const CHUNK = MULTIPART_THRESHOLD; // 262144，init 出参与此一致（服务端裁定）
const TAG = 'e2e-files';

/** 生成确定性内容（i % 256 铺满），供逐字节比对 */
function makeSource(size: number): Buffer {
  const buf = Buffer.allocUnsafe(size);
  for (let i = 0; i < size; i++) buf[i] = i % 256;
  return buf;
}

/** 把响应体收成原始 Buffer（text/plain 会被 supertest 解成 string，必须自解析） */
function bufferParser(
  res: import('http').IncomingMessage,
  cb: (err: unknown, body?: Buffer) => void,
) {
  const chunks: Buffer[] = [];
  res.on('data', (c) => chunks.push(c as Buffer));
  res.on('end', () => cb(null, Buffer.concat(chunks)));
}

describe('文件上传与断点续传 (e2e)', () => {
  let app: INestApplication<App>;
  let adminToken: string;
  let adminTenantId: string;
  let memberToken: string;
  let memberTenantId: string;
  let resourceId: string;
  const userIds: string[] = [];
  const tenantIds: string[] = [];
  const fileIds: string[] = [];
  const source = makeSource(FILE_SIZE);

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

  const server = () => app.getHttpServer();

  async function createResource(token: string, tenantId: string): Promise<string> {
    const res = await request(server())
      .post('/api/v1/resources')
      .set('Authorization', `Bearer ${token}`)
      .set('X-Tenant-Id', tenantId)
      .send({ name: '分片 e2e 资源', category: 'doc' })
      .expect(201);
    return res.body.data.id as string;
  }

  /** init → 返回 { fileId, chunkSize, totalParts } */
  async function initMultipart(token: string, tenantId: string) {
    const res = await request(server())
      .post('/api/v1/files/multipart/init')
      .set('Authorization', `Bearer ${token}`)
      .set('X-Tenant-Id', tenantId)
      .send({
        purpose: 'attachment',
        originalName: `${TAG}.bin`,
        mimeType: 'text/plain',
        sizeBytes: FILE_SIZE,
        resourceId,
      })
      .expect(201);
    expect(res.body.data).toMatchObject({ chunkSize: CHUNK, totalParts: 3 });
    fileIds.push(res.body.data.fileId as string);
    return res.body.data as { fileId: string; chunkSize: number; totalParts: number };
  }

  /** 传单片：raw octet-stream（supertest 直接送 Buffer，走 express.raw 正则路径） */
  function putChunk(
    auth: { token: string; tenantId: string },
    fileId: string,
    part: number,
    body: Buffer,
  ) {
    return request(server())
      .put(`/api/v1/files/multipart/${fileId}/chunks/${part}`)
      .set('Authorization', `Bearer ${auth.token}`)
      .set('X-Tenant-Id', auth.tenantId)
      .set('Content-Type', 'application/octet-stream')
      .send(body);
  }

  /** complete → 下载 → 逐字节核对（本地模式两步走：票据 + 流式端点） */
  async function completeAndVerifyBytes(fileId: string, auth: { token: string; tenantId: string }) {
    const done = await request(server())
      .post(`/api/v1/files/multipart/${fileId}/complete`)
      .set('Authorization', `Bearer ${auth.token}`)
      .set('X-Tenant-Id', auth.tenantId)
      .send({ totalParts: 3 })
      // Nest @Post 默认 201（方案 §3.2 表格写 200 属文档偏差，待修订）
      .expect(201);
    expect(done.body.data).toMatchObject({ id: fileId, sizeBytes: FILE_SIZE });
    expect(done.body.data.url).toBeTruthy(); // ready 后 url 回填

    const ticket = await request(server())
      .get(`/api/v1/files/${fileId}/download-url`)
      .set('Authorization', `Bearer ${auth.token}`)
      .set('X-Tenant-Id', auth.tenantId)
      .expect(200);
    expect(ticket.body.data).toMatchObject({ kind: 'local' });

    const dl = await request(server())
      .get(`/api/v1${ticket.body.data.url as string}`)
      .set('Authorization', `Bearer ${auth.token}`)
      .set('X-Tenant-Id', auth.tenantId)
      .buffer(true)
      // supertest 的 parse 类型标注与运行时不符（实际回调 (res, cb)），按实际签名断言
      .parse(bufferParser as unknown as (str: string) => unknown)
      .expect(200);
    expect(Buffer.isBuffer(dl.body)).toBe(true);
    expect(dl.body.equals(source)).toBe(true); // 字节级一致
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

    resourceId = await createResource(adminToken, adminTenantId);
  });

  afterAll(async () => {
    // 物理对象先清（uploads 落盘文件），行删除交给 resource 级联兜底
    const rows = await prisma.file.findMany({ where: { id: { in: fileIds } } });
    for (const row of rows) {
      await rm(path.resolve(process.cwd(), '.data', 'uploads', row.objectKey), { force: true });
    }
    await prisma.resource.deleteMany({ where: { id: resourceId } }); // files 随级联删除
    await prisma.refreshToken.deleteMany({ where: { userId: { in: userIds } } });
    await prisma.auditLog.deleteMany({ where: { tenantId: { in: tenantIds } } });
    await prisma.tenant.deleteMany({ where: { id: { in: tenantIds } } });
    await prisma.user.deleteMany({ where: { id: { in: userIds } } });
    await app.close();
  });

  it('分片主链路：init → 3 片 raw PUT → complete → 下载字节一致 → 删除', async () => {
    const auth = { token: adminToken, tenantId: adminTenantId };
    const { fileId } = await initMultipart(auth.token, auth.tenantId);

    for (let part = 1; part <= 3; part++) {
      const start = (part - 1) * CHUNK;
      await putChunk(
        auth,
        fileId,
        part,
        source.subarray(start, Math.min(start + CHUNK, FILE_SIZE)),
      ).expect(200);
    }

    await completeAndVerifyBytes(fileId, auth);

    // 删除（owner/admin 语义）：再探测会话 → 404
    await request(server())
      .delete(`/api/v1/files/${fileId}`)
      .set('Authorization', `Bearer ${auth.token}`)
      .set('X-Tenant-Id', auth.tenantId)
      .expect(200);
    await request(server())
      .get(`/api/v1/files/multipart/${fileId}/parts`)
      .set('Authorization', `Bearer ${auth.token}`)
      .set('X-Tenant-Id', auth.tenantId)
      .expect(404);
  });

  it('断点续传：传 2/3 片 → parts 实存核对 → 缺片 complete 400 → 补传 → ready 字节一致', async () => {
    const auth = { token: adminToken, tenantId: adminTenantId };
    const { fileId } = await initMultipart(auth.token, auth.tenantId);

    // 只传前 2 片（模拟中断）
    await putChunk(auth, fileId, 1, source.subarray(0, CHUNK)).expect(200);
    await putChunk(auth, fileId, 2, source.subarray(CHUNK, 2 * CHUNK)).expect(200);

    // 探测会话：uploadedParts 与目录实存一致
    const parts = await request(server())
      .get(`/api/v1/files/multipart/${fileId}/parts`)
      .set('Authorization', `Bearer ${auth.token}`)
      .set('X-Tenant-Id', auth.tenantId)
      .expect(200);
    expect(parts.body.data).toMatchObject({
      chunkSize: CHUNK,
      totalParts: 3,
      sizeBytes: FILE_SIZE,
      uploadedParts: [1, 2],
    });

    // 缺片 complete → 400 MULTIPART_INCOMPLETE，会话保留可重试
    await request(server())
      .post(`/api/v1/files/multipart/${fileId}/complete`)
      .set('Authorization', `Bearer ${auth.token}`)
      .set('X-Tenant-Id', auth.tenantId)
      .send({ totalParts: 3 })
      .expect(400)
      .expect(({ body }) => expect(body.error.code).toBe('MULTIPART_INCOMPLETE'));

    // 补传末片（余量 175712B）→ complete → 下载字节级一致
    await putChunk(auth, fileId, 3, source.subarray(2 * CHUNK, FILE_SIZE)).expect(200);
    await completeAndVerifyBytes(fileId, auth);
  });

  it('越权：B 租户对 A 租户会话的 parts/chunks/abort 一律 404 MULTIPART_NOT_FOUND', async () => {
    const owner = { token: adminToken, tenantId: adminTenantId };
    const stranger = { token: memberToken, tenantId: memberTenantId };
    const { fileId } = await initMultipart(owner.token, owner.tenantId);

    const b = {
      Authorization: `Bearer ${stranger.token}`,
      'X-Tenant-Id': stranger.tenantId,
    };
    await request(server())
      .get(`/api/v1/files/multipart/${fileId}/parts`)
      .set(b)
      .expect(404)
      .expect(({ body }) => expect(body.error.code).toBe('MULTIPART_NOT_FOUND'));
    await putChunk(stranger, fileId, 1, source.subarray(0, CHUNK))
      .expect(404)
      .expect(({ body }) => expect(body.error.code).toBe('MULTIPART_NOT_FOUND'));
    await request(server())
      .post(`/api/v1/files/multipart/${fileId}/abort`)
      .set(b)
      .expect(404)
      .expect(({ body }) => expect(body.error.code).toBe('MULTIPART_NOT_FOUND'));

    // 越权请求不产生副作用：owner 侧会话仍完好
    const parts = await request(server())
      .get(`/api/v1/files/multipart/${fileId}/parts`)
      .set({ Authorization: `Bearer ${owner.token}`, 'X-Tenant-Id': owner.tenantId })
      .expect(200);
    expect(parts.body.data.uploadedParts).toEqual([]);

    // 收尾：放弃该会话（Nest @Post 默认 201）
    await request(server())
      .post(`/api/v1/files/multipart/${fileId}/abort`)
      .set({ Authorization: `Bearer ${owner.token}`, 'X-Tenant-Id': owner.tenantId })
      .expect(201);
  });

  it('非法片号与超大单片：越界 404、超限 422 语义，均不落盘', async () => {
    const auth = { token: adminToken, tenantId: adminTenantId };
    const { fileId } = await initMultipart(auth.token, auth.tenantId);

    // partNumber 越界（> totalParts）→ 404 MULTIPART_NOT_FOUND
    await putChunk(auth, fileId, 4, source.subarray(0, CHUNK))
      .expect(404)
      .expect(({ body }) => expect(body.error.code).toBe('MULTIPART_NOT_FOUND'));

    // 片内容超过 chunkSize（262145B）→ VALIDATION_FAILED，不落盘
    const oversized = Buffer.alloc(CHUNK + 1, 7);
    await putChunk(auth, fileId, 1, oversized).expect((r) => {
      const body = JSON.parse(r.text);
      expect(body.error.code).toBe('VALIDATION_FAILED');
      expect([400, 422]).toContain(r.status);
    });

    // 两笔拒收都未落盘：目录仍无任何片
    const parts = await request(server())
      .get(`/api/v1/files/multipart/${fileId}/parts`)
      .set({ Authorization: `Bearer ${auth.token}`, 'X-Tenant-Id': auth.tenantId })
      .expect(200);
    expect(parts.body.data.uploadedParts).toEqual([]);

    // 收尾：放弃该会话（Nest @Post 默认 201）
    await request(server())
      .post(`/api/v1/files/multipart/${fileId}/abort`)
      .set({ Authorization: `Bearer ${auth.token}`, 'X-Tenant-Id': auth.tenantId })
      .expect(201);
  });

  it('单 PUT 主链路（09 §6-4 还账）：presign → local-upload → confirm → 下载字节一致 → 删除', async () => {
    const auth = { token: adminToken, tenantId: adminTenantId };
    const h = { Authorization: `Bearer ${auth.token}`, 'X-Tenant-Id': auth.tenantId };

    const pre = await request(server())
      .post('/api/v1/files/presign')
      .set(h)
      .send({
        purpose: 'attachment',
        originalName: `${TAG}-single.bin`,
        mimeType: 'text/plain',
        sizeBytes: FILE_SIZE,
        resourceId,
      })
      .expect(201);
    const { fileId, uploadUrl } = pre.body.data as { fileId: string; uploadUrl: string };
    fileIds.push(fileId);
    expect(uploadUrl).toMatch(/^\/files\/local-upload\?key=/); // 本地模式无真签名，走站内端点

    // PUT 本体：站内鉴权端点（setup-app 已挂 express.raw），pending 行登记的 objectKey 才收
    await request(server())
      .put(`/api/v1${uploadUrl}`)
      .set(h)
      .set('Content-Type', 'text/plain')
      .send(source)
      .expect(200);

    // confirm：HEAD 核对实传大小 → 落 ready（Nest @Post 默认 201）
    const done = await request(server()).post(`/api/v1/files/${fileId}/confirm`).set(h).expect(201);
    expect(done.body.data).toMatchObject({ id: fileId, sizeBytes: FILE_SIZE });
    expect(done.body.data.url).toBeTruthy();

    // 两步下载核对字节
    const ticket = await request(server())
      .get(`/api/v1/files/${fileId}/download-url`)
      .set(h)
      .expect(200);
    const dl = await request(server())
      .get(`/api/v1${ticket.body.data.url as string}`)
      .set(h)
      .buffer(true)
      .parse(bufferParser as unknown as (str: string) => unknown)
      .expect(200);
    expect(dl.body.equals(source)).toBe(true);

    // 删除（对象 + 行）
    await request(server()).delete(`/api/v1/files/${fileId}`).set(h).expect(200);
  });
});
