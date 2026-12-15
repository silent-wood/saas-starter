/**
 * 消息通知 e2e（12 方案 §5）：真实 HTTP + 真实租户扩展。
 *
 * 钉五条：列表分页 + unreadCount 口径、status 三态筛选、category + from/to 时间范围、
 * markRead 幂等防御（二次 404）、read-all 后未读数归零。
 *
 * 数据自建自清：afterAll 删 tenant（级联 membership/notification）→ user。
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

const TAG = 'e2e-notify';
const BASE = '/api/v1/notifications';

describe('消息通知 (e2e)', () => {
  let app: INestApplication<App>;
  let ctx: { token: string; userId: string; tenantId: string };
  const userIds: string[] = [];
  const tenantIds: string[] = [];

  beforeAll(async () => {
    const moduleRef: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    app = moduleRef.createNestApplication();
    setupApp(app);
    await app.init();

    const jwt = app.get(JwtService);
    const user = await prisma.user.create({
      data: {
        email: `${TAG}@e2e.local`,
        nickname: TAG,
        passwordHash: await bcrypt.hash('x', 4),
        emailVerifiedAt: new Date(),
      },
    });
    userIds.push(user.id);
    const tenant = await prisma.tenant.create({
      data: { name: `${TAG}-tenant`, ownerId: user.id },
    });
    tenantIds.push(tenant.id);
    await prisma.membership.create({
      data: { tenantId: tenant.id, userId: user.id, role: 'owner' },
    });

    ctx = {
      token: jwt.sign({ sub: user.id, type: 'access' }),
      userId: user.id,
      tenantId: tenant.id,
    };

    // 种子（时间戳显式交错，保证 createdAt desc 的页序可推演）：
    // 22 条未读 member（每条差 1s，最新在前）+ 3 条未读 system（前天，供 category/时间范围用例）
    // + 5 条已读 member（2h 前）——共 30 条
    const base = Date.now();
    await prisma.notification.createMany({
      data: [
        ...Array.from({ length: 22 }, (_, i) => ({
          userId: user.id,
          tenantId: tenant.id,
          type: 'member.role_change',
          category: 'member' as const,
          title: `成员通知 ${i}`,
          body: 'b',
          linkUrl: '/app/members',
          createdAt: new Date(base - i * 1000),
        })),
        ...Array.from({ length: 3 }, (_, i) => ({
          userId: user.id,
          tenantId: tenant.id,
          type: 'system.maintenance',
          category: 'system' as const,
          title: `系统通知 ${i}`,
          body: 'b',
          linkUrl: null,
          createdAt: new Date(base - 2 * 24 * 3600 * 1000),
        })),
        ...Array.from({ length: 5 }, (_, i) => ({
          userId: user.id,
          tenantId: tenant.id,
          type: 'member.disable',
          category: 'member' as const,
          title: `已读通知 ${i}`,
          body: 'b',
          linkUrl: '/app/members',
          readAt: new Date(base - 3600 * 1000),
          createdAt: new Date(base - 2 * 3600 * 1000),
        })),
      ],
    });
  });

  afterAll(async () => {
    await prisma.tenant.deleteMany({ where: { id: { in: tenantIds } } });
    await prisma.user.deleteMany({ where: { id: { in: userIds } } });
    await app.close();
  });

  const get = (query: string) =>
    request(app.getHttpServer())
      .get(`${BASE}${query}`)
      .set('Authorization', `Bearer ${ctx.token}`)
      .set('X-Tenant-Id', ctx.tenantId);

  it('默认列表：page1 取 20 条按 createdAt desc，total/unreadCount 口径正确', async () => {
    const res = await get('?page=1&pageSize=20').expect(200);
    expect(res.body.data.total).toBe(30);
    expect(res.body.data.unreadCount).toBe(25);
    expect(res.body.data.items).toHaveLength(20);
    // createdAt desc：第一页应全是未读 member（种子里最后创建的是已读 5 条 + system 3 条，
    // 但 system 的 createdAt 被显式设为昨天 —— 所以最新 20 条 = 22 条未读 member 的前 20 条）
    for (const item of res.body.data.items) {
      expect(item.category).toBe('member');
      expect(item.readAt).toBeNull();
    }
  });

  it('status=unread 只回未读，status=read 只回已读（unreadOnly 的三态超集）', async () => {
    const unread = await get('?status=unread&page=1&pageSize=100').expect(200);
    expect(unread.body.data.total).toBe(25);
    for (const item of unread.body.data.items) expect(item.readAt).toBeNull();

    const read = await get('?status=read&page=1&pageSize=100').expect(200);
    expect(read.body.data.total).toBe(5);
    for (const item of read.body.data.items) expect(item.readAt).not.toBeNull();
  });

  it('category 与 from/to 时间范围可组合筛选（from=今天 → 昨天的 system 不在内）', async () => {
    const byCategory = await get('?category=system&page=1&pageSize=100').expect(200);
    expect(byCategory.body.data.total).toBe(3);

    const todayStart = new Date();
    todayStart.setHours(0, 0, 0, 0);
    const qs = `category=member&from=${todayStart.toISOString()}`;
    const ranged = await get(`?${qs}&page=1&pageSize=100`).expect(200);
    // member 共 27 条，其中 system 3 条是昨天 —— 时间窗内 = 22 未读 + 5 已读
    expect(ranged.body.data.total).toBe(27);

    const tomorrow = new Date(Date.now() + 24 * 3600 * 1000);
    const future = await get(`?from=${tomorrow.toISOString()}`).expect(200);
    expect(future.body.data.total).toBe(0);
  });

  it('markRead：未读 → 200 且库内 readAt 落值；同一条再读 → 404 NOTIFICATION_NOT_FOUND（幂等防御）', async () => {
    const list = await get('?status=unread&page=1&pageSize=1').expect(200);
    const id = list.body.data.items[0].id;

    // markRead 返回 void，读库确认 readAt 落值（响应只断言 200）
    await request(app.getHttpServer())
      .patch(`${BASE}/${id}/read`)
      .set('Authorization', `Bearer ${ctx.token}`)
      .set('X-Tenant-Id', ctx.tenantId)
      .expect(200);
    const row = await prisma.notification.findUnique({ where: { id } });
    expect(row?.readAt).not.toBeNull();

    await request(app.getHttpServer())
      .patch(`${BASE}/${id}/read`)
      .set('Authorization', `Bearer ${ctx.token}`)
      .set('X-Tenant-Id', ctx.tenantId)
      .expect(404)
      .expect(({ body }) => expect(body.error.code).toBe('NOTIFICATION_NOT_FOUND'));
  });

  it('read-all：全部置已读，unread-count 归零（AC：全部已读语义）', async () => {
    await request(app.getHttpServer())
      .post(`${BASE}/read-all`)
      .set('Authorization', `Bearer ${ctx.token}`)
      .set('X-Tenant-Id', ctx.tenantId)
      .expect(201);

    const count = await get('/unread-count').expect(200);
    expect(count.body.data.count).toBe(0);
  });
});
