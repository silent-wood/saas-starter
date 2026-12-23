/**
 * 实时协作 SSE e2e（19 方案 §5 / AC-01~AC-05、AC-09、AC-10）。
 *
 * 与既有 e2e 的差异：SSE 端点是「永不结束」的响应，supertest 默认等 body 结束
 * 会挂到超时——持流断言走原生 http.request 对已 listen 的端口直连，逐 chunk
 * 喂进帧解析器，断言到目标帧后主动 destroy（实施步骤坑：不 abort 用例必超时）。
 * heartbeat 不等 35s：直接从容器取 SseHubService 调 heartbeatOnce() 触发一帧。
 */
import { Test, TestingModule } from '@nestjs/testing';
import { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import request from 'supertest';
import bcrypt from 'bcrypt';
import type { App } from 'supertest/types.js';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { AppModule } from './../src/app.module.js';
import { setupApp } from './../src/setup-app.js';
import { extendedClient as prisma } from './../src/prisma/prisma.service.js';
import { SseHubService } from './../src/modules/events/sse-hub.service.js';

const TAG = 'e2e-events';

interface SseFrame {
  event: string;
  data: string;
}

interface OpenStream {
  /** 已解析的帧缓冲（轮询断言用，不做事件驱动等待——简单可靠） */
  frames: SseFrame[];
  /** 响应头已到达（200 与 content-type 断言时机） */
  opened: Promise<http.IncomingMessage>;
  /** 等到目标事件帧出现，超时抛错 */
  waitFor: (event: string, timeoutMs?: number) => Promise<SseFrame>;
  /** 主动断开（断言完成后必须调用） */
  abort: () => void;
}

/** 帧缓冲解析器（与 web sse.ts 同思路）：chunk 边界不保证对齐帧边界 */
function makeFrameSink(onFrame: (frame: SseFrame) => void): (chunk: string) => void {
  let buffer = '';
  return (chunk) => {
    buffer += chunk;
    let idx: number;
    while ((idx = buffer.indexOf('\n\n')) >= 0) {
      const raw = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 2);
      let event = 'message';
      const dataLines: string[] = [];
      for (const line of raw.split('\n')) {
        if (line.startsWith('event:')) event = line.slice(6).trim();
        else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
      }
      if (dataLines.length > 0) onFrame({ event, data: dataLines.join('\n') });
    }
  };
}

function openStream(port: number, auth: { token: string; tenantId: string }): OpenStream {
  const frames: SseFrame[] = [];
  const sink = makeFrameSink((f) => frames.push(f));
  let reqRef: http.ClientRequest | null = null;
  const opened = new Promise<http.IncomingMessage>((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path: '/api/v1/events/stream',
        headers: { Authorization: `Bearer ${auth.token}`, 'X-Tenant-Id': auth.tenantId },
      },
      (res) => {
        res.setEncoding('utf8');
        res.on('data', sink);
        resolve(res);
      },
    );
    req.on('error', reject);
    req.end();
    reqRef = req;
  });
  return {
    frames,
    opened,
    waitFor: async (event, timeoutMs = 10_000) => {
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        const hit = frames.find((f) => f.event === event);
        if (hit) return hit;
        if (Date.now() > deadline) throw new Error(`等待 ${event} 帧超时`);
        await new Promise((r) => setTimeout(r, 50));
      }
    },
    abort: () => reqRef?.destroy(),
  };
}

describe('实时协作 SSE (e2e)', () => {
  let app: INestApplication<App>;
  let hub: SseHubService;
  let port: number;
  let ownerToken: string;
  let ownerTenantId: string;
  let otherToken: string;
  let otherTenantId: string;
  const userIds: string[] = [];
  const tenantIds: string[] = [];

  async function seedActor(role: 'owner' | 'member', tag: string) {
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

  beforeAll(async () => {
    const moduleRef: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    app = setupApp(moduleRef.createNestApplication());
    hub = app.get(SseHubService);
    await app.init();
    // SSE 持流需要真实端口直连（supertest 内部 listen 的端口拿不到）
    await app.listen(0);
    // getHttpServer() 的类型声明是 supertest 的 App，实际运行时是 http.Server，桥接取 address
    port = ((app.getHttpServer() as unknown as http.Server).address() as AddressInfo).port;
    const owner = await seedActor('owner', `${TAG}-a`);
    ownerToken = owner.token;
    ownerTenantId = owner.tenantId;
    const other = await seedActor('owner', `${TAG}-b`);
    otherToken = other.token;
    otherTenantId = other.tenantId;
  });

  afterAll(async () => {
    await prisma.resource.deleteMany({ where: { tenantId: { in: tenantIds } } });
    await prisma.refreshToken.deleteMany({ where: { userId: { in: userIds } } });
    await prisma.auditLog.deleteMany({ where: { tenantId: { in: tenantIds } } });
    await prisma.tenant.deleteMany({ where: { id: { in: tenantIds } } });
    await prisma.user.deleteMany({ where: { id: { in: userIds } } });
    await app.close();
  });

  it('AC-01 无凭证 401 / 有凭证无 membership 403', async () => {
    await request(server()).get('/api/v1/events/stream').expect(401);
    // B 用户拿 A 租户的 X-Tenant-Id：无 membership → 403 TENANT_MISMATCH
    await request(server())
      .get('/api/v1/events/stream')
      .set('Authorization', `Bearer ${otherToken}`)
      .set('X-Tenant-Id', ownerTenantId)
      .expect(403)
      .expect(({ body }) => expect(body.error.code).toBe('TENANT_MISMATCH'));
  });

  it('AC-03 + AC-10 同租户写资源收到 resources.changed，跨租户不收到', async () => {
    const streamA = openStream(port, { token: ownerToken, tenantId: ownerTenantId });
    const res = await streamA.opened;
    expect(res.headers['content-type']).toContain('text/event-stream');
    const streamB = openStream(port, { token: otherToken, tenantId: otherTenantId });
    await streamB.opened;

    const created = await request(server())
      .post('/api/v1/resources')
      .set('Authorization', `Bearer ${ownerToken}`)
      .set('X-Tenant-Id', ownerTenantId)
      .send({ name: `${TAG} 资源`, category: 'doc' })
      .expect(201);

    const frame = await streamA.waitFor('resources.changed');
    expect(JSON.parse(frame.data)).toEqual({
      entity: 'resource',
      action: 'create',
      resourceId: created.body.data.id,
    });
    // 隔离（AC-10）：B 租户的流里不出现任何 resources.changed
    await new Promise((r) => setTimeout(r, 500));
    expect(streamB.frames.some((f) => f.event === 'resources.changed')).toBe(false);

    streamA.abort();
    streamB.abort();
  });

  it('AC-05 heartbeat 帧：直调 hub 触发（不等 30s 定时器）', async () => {
    const stream = openStream(port, { token: ownerToken, tenantId: ownerTenantId });
    await stream.opened;
    hub.heartbeatOnce();
    const frame = await stream.waitFor('heartbeat');
    expect(frame.data).toBe('{}');
    stream.abort();
  });

  it('AC-09 断开后 hub 集合无残留', async () => {
    const stream = openStream(port, { token: ownerToken, tenantId: ownerTenantId });
    await stream.opened;
    expect(hub.connectionCount(ownerTenantId)).toBe(1);
    stream.abort();
    // close 事件异步到达：留一小段缓冲再断言
    await new Promise((r) => setTimeout(r, 200));
    expect(hub.connectionCount(ownerTenantId)).toBe(0);
  });
});
