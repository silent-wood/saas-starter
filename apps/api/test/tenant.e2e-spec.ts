/**
 * 租户设置 e2e（13 方案 §5.2）：真实 HTTP + 真实租户扩展。
 *
 * 钉五条：owner GET/PATCH 回读一致（部分提交只动提交列）、brandColor 格式 422、
 * member 403（RBAC）、无租户上下文 403 fail-closed、未登录 401。
 *
 * 数据自建自清：afterAll 删 tenant（级联 membership）→ user。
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

const TAG = 'e2e-tenant-setting';
const URL = '/api/v1/settings/tenant';

describe('租户设置 (e2e)', () => {
  let app: INestApplication<App>;
  let owner: { token: string; userId: string };
  let member: { token: string; userId: string };
  let tenantId: string;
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
      return { token: jwt.sign({ sub: user.id, type: 'access' }), userId: user.id };
    }

    owner = await seed('owner');
    member = await seed('member');
    const tenant = await prisma.tenant.create({
      data: { name: `${TAG}-tenant`, ownerId: owner.userId },
    });
    tenantIds.push(tenant.id);
    tenantId = tenant.id;
    await prisma.membership.create({
      data: { tenantId: tenant.id, userId: owner.userId, role: 'owner' },
    });
    await prisma.membership.create({
      data: { tenantId: tenant.id, userId: member.userId, role: 'member' },
    });
  });

  afterAll(async () => {
    await prisma.tenant.deleteMany({ where: { id: { in: tenantIds } } });
    await prisma.user.deleteMany({ where: { id: { in: userIds } } });
    await app.close();
  });

  const req = (method: 'get' | 'patch', token: string, tenantHeader?: string) =>
    request(app.getHttpServer())
      [method](URL)
      .set('Authorization', `Bearer ${token}`)
      .set('X-Tenant-Id', tenantHeader ?? tenantId);

  it('owner GET 返回当前租户资料（AC-01）', async () => {
    const res = await req('get', owner.token).expect(200);
    expect(res.body.data).toEqual({
      name: `${TAG}-tenant`,
      logoUrl: null,
      brandColor: null,
    });
  });

  it('owner PATCH 部分提交只动提交列，回读一致（AC-02）', async () => {
    const res = await req('patch', owner.token)
      .send({ name: '新星科技', brandColor: '#1F7AE0' })
      .expect(200);
    expect(res.body.data).toMatchObject({ name: '新星科技', brandColor: '#1F7AE0', logoUrl: null });

    const read = await req('get', owner.token).expect(200);
    expect(read.body.data).toEqual(res.body.data);

    // logoUrl 单独提交：name/brandColor 不被清掉（partial 语义）
    const logo = await req('patch', owner.token)
      .send({ logoUrl: '/api/v1/files/f_logo1/download' })
      .expect(200);
    expect(logo.body.data).toMatchObject({
      name: '新星科技',
      brandColor: '#1F7AE0',
      logoUrl: '/api/v1/files/f_logo1/download',
    });
  });

  it('brandColor 非 #RRGGBB → 422 VALIDATION_FAILED（AC-03）', async () => {
    await req('patch', owner.token)
      .send({ brandColor: 'blue' })
      .expect(422)
      .expect(({ body }) => expect(body.error.code).toBe('VALIDATION_FAILED'));
    await req('patch', owner.token).send({ name: '' }).expect(422);
  });

  it('member GET/PATCH → 403（RBAC：租户设置限 owner/admin，TC-SET-002）', async () => {
    await req('get', member.token).expect(403);
    await req('patch', member.token).send({ name: '越权改名' }).expect(403);
  });

  it('不带租户头 → 403 fail-closed；未登录 → 401', async () => {
    await request(app.getHttpServer())
      .get(URL)
      .set('Authorization', `Bearer ${owner.token}`)
      .expect(403);
    await request(app.getHttpServer()).get(URL).expect(401);
  });
});
