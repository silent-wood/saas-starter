/**
 * 通知偏好 e2e（11 方案 §5.2）：真实 HTTP + 真实租户扩展。
 *
 * 钉五条行为：GET 只读懒语义（AC-01）、PUT 全量 upsert + alert 归一（AC-02/03）、
 * zod strict 校验 422（AC-05）、个人级跨租户一致 + 用户间隔离（AC-06）、401（AC-04）。
 *
 * 数据自建自清：afterAll 删 tenant（级联 membership）→ user（级联偏好行）。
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

const TAG = 'e2e-settings';
const URL = '/api/v1/settings/notification-preferences';

describe('通知偏好 (e2e)', () => {
  let app: INestApplication<App>;
  let userA: { token: string; tenantId: string; tenant2Id: string; userId: string };
  let userB: { token: string; tenantId: string; userId: string };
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
    async function seed(emailTag: string) {
      const user = await prisma.user.create({
        data: {
          email: `${TAG}-${emailTag}@e2e.local`,
          nickname: `${TAG}-${emailTag}`,
          passwordHash: await bcrypt.hash('x', 4),
          emailVerifiedAt: new Date(),
        },
      });
      userIds.push(user.id);
      const token = jwt.sign({ sub: user.id, type: 'access' });
      return { token, userId: user.id };
    }
    async function seedTenant(name: string, ownerId: string) {
      const tenant = await prisma.tenant.create({ data: { name, ownerId } });
      tenantIds.push(tenant.id);
      await prisma.membership.create({
        data: { tenantId: tenant.id, userId: ownerId, role: 'owner' },
      });
      return tenant.id;
    }

    const a = await seed('a');
    const b = await seed('b');
    // 用户 A 两个租户（owner），验证偏好跨租户一致（AC-06 租户维度）
    const tenantA1 = await seedTenant(`${TAG}-a1`, a.userId);
    const tenantA2 = await seedTenant(`${TAG}-a2`, a.userId);
    const tenantB = await seedTenant(`${TAG}-b`, b.userId);
    userA = { ...a, tenantId: tenantA1, tenant2Id: tenantA2 };
    userB = { ...b, tenantId: tenantB };
  });

  afterAll(async () => {
    await prisma.tenant.deleteMany({ where: { id: { in: tenantIds } } });
    await prisma.user.deleteMany({ where: { id: { in: userIds } } });
    await app.close();
  });

  const auth = (token: string, tenantId: string) =>
    request(app.getHttpServer())
      .get(URL)
      .set('Authorization', `Bearer ${token}`)
      .set('X-Tenant-Id', tenantId);
  const put = (token: string, tenantId: string, body: object) =>
    request(app.getHttpServer())
      .put(URL)
      .set('Authorization', `Bearer ${token}`)
      .set('X-Tenant-Id', tenantId)
      .send(body);

  const ALL_OFF_ALERT_ON = {
    emailSubscription: false,
    emailMember: false,
    emailSystem: false,
    emailAlert: false,
  };

  it('GET 首次返回全开默认值（AC-01）', async () => {
    const res = await auth(userA.token, userA.tenantId).expect(200);
    expect(res.body.data).toEqual({
      emailSubscription: true,
      emailMember: true,
      emailSystem: true,
      emailAlert: true,
    });
  });

  it('PUT 全关（alert 提交 false）→ 响应归一 true，GET 读回一致（AC-02/03）', async () => {
    const res = await put(userA.token, userA.tenantId, ALL_OFF_ALERT_ON).expect(200);
    expect(res.body.data).toEqual({
      emailSubscription: false,
      emailMember: false,
      emailSystem: false,
      emailAlert: true,
    });

    const read = await auth(userA.token, userA.tenantId).expect(200);
    expect(read.body.data).toEqual(res.body.data);
  });

  it('入参非 boolean / 多余字段 → 422 VALIDATION_FAILED（AC-05，zod strict）', async () => {
    await put(userA.token, userA.tenantId, { ...ALL_OFF_ALERT_ON, emailSubscription: 'yes' })
      .expect(422)
      .expect(({ body }) => expect(body.error.code).toBe('VALIDATION_FAILED'));
    await put(userA.token, userA.tenantId, { ...ALL_OFF_ALERT_ON, extra: 1 })
      .expect(422)
      .expect(({ body }) => expect(body.error.code).toBe('VALIDATION_FAILED'));
  });

  it('个人级隔离：用户 B 默认值不受 A 影响；A 换租户头读回同一份偏好（AC-06）', async () => {
    const b = await auth(userB.token, userB.tenantId).expect(200);
    expect(b.body.data).toEqual({
      emailSubscription: true,
      emailMember: true,
      emailSystem: true,
      emailAlert: true,
    });

    const aCrossTenant = await auth(userA.token, userA.tenant2Id).expect(200);
    expect(aCrossTenant.body.data).toEqual({
      emailSubscription: false,
      emailMember: false,
      emailSystem: false,
      emailAlert: true,
    });
  });

  it('未带 Authorization → 401（AC-04）', async () => {
    await request(app.getHttpServer()).get(URL).expect(401);
    await request(app.getHttpServer()).put(URL).send(ALL_OFF_ALERT_ON).expect(401);
  });
});
