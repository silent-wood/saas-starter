/**
 * 订阅与支付 e2e（18 实施步骤 11）：资金主链路 AC-01~AC-17 抽样覆盖。
 *
 * 时钟推进一律走 POST /dev/billing/tick {at}（方案 §5：扫描条件与 at 比较，
 * 绝不真等 14 天/3 天）。环境：无 REDIS_URL（BullMQ 降级）+ dev 端点注册
 * （NODE_ENV=test 非 production）。MOCK_GATEWAY_FAIL_RATE 默认 0，确定性失败
 * 用 fail-next 注入。
 *
 * 主租户时间线（迁移边）：none→trialing→active→past_due→active→past_due→expired
 * →active→canceled(period_end)→expired→active→canceled(immediate)→active→expired
 * →active→expired（退款），覆盖全部合法边。
 * supertest 语义注意：request(server) 返回的是逐 verb 方法对象（无 .set），
 * 必须先 .get/.post 再链 .set/.send——helper 按 verb 封装。
 *
 * 数据自建自清：afterAll 反向删除（参照 files.e2e-spec 清理顺序）。
 */
import { Test, TestingModule } from '@nestjs/testing';
import { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import request from 'supertest';
import bcrypt from 'bcrypt';
import type { App } from 'supertest/types.js';
import { AppModule } from '../src/app.module.js';
import { setupApp } from '../src/setup-app.js';
import { extendedClient as prisma } from '../src/prisma/prisma.service.js';

const TAG = 'e2e-billing';
const DAY = 86_400_000;

describe('订阅与支付 (e2e)', () => {
  let app: INestApplication<App>;
  let token: string;
  let tenantId: string;
  let thirdToken: string;
  let thirdTenantId: string;
  let otherToken: string;
  let otherTenantId: string;
  const userIds: string[] = [];
  const tenantIds: string[] = [];
  const diffIds: string[] = []; // reconcile_diffs 无租户列也无关系，按 id 精确清理

  const server = () => app.getHttpServer();

  /** 主租户（owner）：verb 在前、鉴权在后——supertest 的 set 必须挂在 verb 后的 Test 上 */
  const get = (url: string) =>
    request(server()).get(url).set('X-Tenant-Id', tenantId).set('Authorization', `Bearer ${token}`);
  const post = (url: string) =>
    request(server())
      .post(url)
      .set('X-Tenant-Id', tenantId)
      .set('Authorization', `Bearer ${token}`);
  /** 邻租户（AC-08/AC-17 用） */
  const otherGet = (url: string) =>
    request(server())
      .get(url)
      .set('X-Tenant-Id', otherTenantId)
      .set('Authorization', `Bearer ${otherToken}`);
  const otherPost = (url: string) =>
    request(server())
      .post(url)
      .set('X-Tenant-Id', otherTenantId)
      .set('Authorization', `Bearer ${otherToken}`);

  beforeAll(async () => {
    const moduleRef: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    app = moduleRef.createNestApplication();
    setupApp(app);
    await app.init();

    const seed = async (email: string, team: string) => {
      const user = await prisma.user.create({
        data: {
          email,
          nickname: TAG,
          passwordHash: await bcrypt.hash('x', 4),
          emailVerifiedAt: new Date(),
        },
      });
      const tenant = await prisma.tenant.create({ data: { name: team, ownerId: user.id } });
      await prisma.membership.create({
        data: { tenantId: tenant.id, userId: user.id, role: 'owner', status: 'active' },
      });
      userIds.push(user.id);
      tenantIds.push(tenant.id);
      const t = app.get(JwtService).sign({ sub: user.id, type: 'access' });
      return { token: t, tenantId: tenant.id };
    };
    const main = await seed(`${TAG}-main@e2e.local`, `${TAG}-主租户`);
    token = main.token;
    tenantId = main.tenantId;
    const otherAcct = await seed(`${TAG}-other@e2e.local`, `${TAG}-邻租户`);
    otherToken = otherAcct.token;
    otherTenantId = otherAcct.tenantId;
    // 第三租户：AC-12 需要试用未用过且已 active 的状态（主租户 trialUsed 已置位）
    const third = await seed(`${TAG}-third@e2e.local`, `${TAG}-第三租户`);
    thirdToken = third.token;
    thirdTenantId = third.tenantId;
  });

  afterAll(async () => {
    // 子表先行，按外键依赖逆序；幂等键按租户前缀清理（含 refund/retry 键）
    await prisma.paymentIdempotency.deleteMany({ where: { tenantId: { in: tenantIds } } });
    await prisma.gatewayTransaction.deleteMany({ where: { tenantId: { in: tenantIds } } });
    await prisma.invoice.deleteMany({ where: { tenantId: { in: tenantIds } } });
    await prisma.subscriptionEvent.deleteMany({ where: { tenantId: { in: tenantIds } } });
    await prisma.subscription.deleteMany({ where: { tenantId: { in: tenantIds } } });
    await prisma.usageMonthly.deleteMany({ where: { tenantId: { in: tenantIds } } });
    await prisma.notification.deleteMany({ where: { tenantId: { in: tenantIds } } });
    await prisma.reconcileDiff.deleteMany({ where: { id: { in: diffIds } } });
    await prisma.membership.deleteMany({ where: { tenantId: { in: tenantIds } } });
    await prisma.tenant.deleteMany({ where: { id: { in: tenantIds } } });
    await prisma.user.deleteMany({ where: { id: { in: userIds } } });
    // simulate 写的 sim-tenant 流水（无租户行，无外键，直接清）
    await prisma.gatewayTransaction.deleteMany({ where: { tenantId: 'sim-tenant' } });
    await app.close();
  });

  it('AC-01 新租户订阅视图：none + Free 权益（3 席 / 20 次）', async () => {
    const res = await get('/api/v1/billing/subscription').expect(200);
    expect(res.body.data.status).toBe('none');
    expect(res.body.data.entitlements).toMatchObject({
      planCode: 'free',
      seatLimit: 3,
      aiQuotaMonthly: 20,
    });
  });

  it('AC-02 发起试用 → trialing 权益即时 Pro；重复发起 409 TRIAL_USED', async () => {
    const res = await post('/api/v1/billing/trial').expect(201);
    expect(res.body.data.status).toBe('trialing');
    expect(res.body.data.trialEndsAt).toBeDefined();
    const view = await get('/api/v1/billing/subscription').expect(200);
    expect(view.body.data.entitlements.planCode).toBe('pro');
    await post('/api/v1/billing/trial').expect(409);
  });

  it('AC-03 试用期内携幂等键支付 → active + invoice(paid) + 网关 charge', async () => {
    const res = await post('/api/v1/billing/subscribe')
      .send({ planCode: 'pro', idempotencyKey: `${TAG}-pay-0001` })
      .expect(201);
    expect(res.body.data.outcome).toBe('paid');
    const inv = await prisma.invoice.findFirst({ where: { tenantId } });
    expect(inv?.status).toBe('paid');
    expect(inv?.gatewayTxnNo).toBeTruthy();
    const sub = await prisma.subscription.findUniqueOrThrow({ where: { tenantId } });
    expect(sub.status).toBe('active');
  });

  it('AC-04 同幂等键并发 3 次 → 仅 1 张发票，全部回放首者快照（TC-FUND-001）', async () => {
    const [r1, r2, r3] = await Promise.all([
      post('/api/v1/billing/subscribe').send({
        planCode: 'pro',
        idempotencyKey: `${TAG}-pay-0001`,
      }),
      post('/api/v1/billing/subscribe').send({
        planCode: 'pro',
        idempotencyKey: `${TAG}-pay-0001`,
      }),
      post('/api/v1/billing/subscribe').send({
        planCode: 'pro',
        idempotencyKey: `${TAG}-pay-0001`,
      }),
    ]);
    for (const r of [r1, r2, r3]) expect(r.status).toBe(201);
    for (const r of [r2, r3]) expect(r.body.data.invoiceNo).toBe(r1.body.data.invoiceNo);
    expect(await prisma.invoice.count({ where: { tenantId } })).toBe(1);
  });

  it('AC-05 fail-next 支付失败 → past_due，宽限内权益保留', async () => {
    await post('/api/v1/dev/gateway/fail-next').expect(201);
    const res = await post('/api/v1/billing/subscribe')
      .send({ planCode: 'pro', idempotencyKey: `${TAG}-pay-fail1` })
      .expect(201);
    expect(res.body.data.outcome).toBe('failed');
    const sub = await prisma.subscription.findUniqueOrThrow({ where: { tenantId } });
    expect(sub.status).toBe('past_due');
    expect(sub.graceDeadline).toBeTruthy();
    const view = await get('/api/v1/billing/subscription').expect(200);
    expect(view.body.data.entitlements.planCode).toBe('pro');
  });

  it('AC-06 tick 推进一天触发 billing-retry → active；同月 retry 键只扣一次', async () => {
    await post('/api/v1/dev/billing/tick')
      .send({ at: new Date(Date.now() + DAY).toISOString() })
      .expect(201);
    const sub = await prisma.subscription.findUniqueOrThrow({ where: { tenantId } });
    expect(sub.status).toBe('active');
    const retryInvoices = await prisma.invoice.count({
      where: { tenantId, idemKey: { contains: 'retry-' } },
    });
    expect(retryInvoices).toBe(1);
  });

  it('AC-07 再次失败进宽限，宽限期满 tick → expired，权益回 Free，数据保留', async () => {
    await post('/api/v1/dev/gateway/fail-next').expect(201);
    await post('/api/v1/billing/subscribe')
      .send({ planCode: 'pro', idempotencyKey: `${TAG}-pay-fail2` })
      .expect(201);
    // tick 跳到宽限期（3 天）之后：graceDeadline <= at → expired，不再重试
    await post('/api/v1/dev/billing/tick')
      .send({ at: new Date(Date.now() + 4 * DAY).toISOString() })
      .expect(201);
    const sub = await prisma.subscription.findUniqueOrThrow({ where: { tenantId } });
    expect(sub.status).toBe('expired');
    const view = await get('/api/v1/billing/subscription').expect(200);
    expect(view.body.data.entitlements.planCode).toBe('free');
    expect(await prisma.invoice.count({ where: { tenantId } })).toBeGreaterThanOrEqual(2);
  });

  it('AC-08 试用到期未支付 tick → expired（独立租户全试用链路）', async () => {
    await otherPost('/api/v1/billing/trial').expect(201);
    await otherPost('/api/v1/dev/billing/tick')
      .send({ at: new Date(Date.now() + 15 * DAY).toISOString() })
      .expect(201);
    const sub = await prisma.subscription.findUniqueOrThrow({
      where: { tenantId: otherTenantId },
    });
    expect(sub.status).toBe('expired');
  });

  it('AC-09 期末取消：权益保留至期末，到期 tick 转 expired', async () => {
    await post('/api/v1/billing/subscribe')
      .send({ planCode: 'pro', idempotencyKey: `${TAG}-pay-re1` })
      .expect(201); // expired → active（重新订阅合法边）
    const before = await prisma.subscription.findUniqueOrThrow({ where: { tenantId } });
    expect(before.currentPeriodEnd).toBeTruthy();
    await post('/api/v1/billing/cancel').send({ mode: 'period_end', reason: 'e2e' }).expect(201);
    const view = await get('/api/v1/billing/subscription').expect(200);
    expect(view.body.data.status).toBe('canceled');
    expect(view.body.data.cancelMode).toBe('period_end');
    expect(view.body.data.entitlements.planCode).toBe('pro'); // 权益保留至期末
    await post('/api/v1/dev/billing/tick')
      .send({ at: new Date(before.currentPeriodEnd!.getTime() + DAY).toISOString() })
      .expect(201);
    const sub = await prisma.subscription.findUniqueOrThrow({ where: { tenantId } });
    expect(sub.status).toBe('expired');
  });

  it('AC-10 立即取消：canceled(immediate) 即时降 Free', async () => {
    await post('/api/v1/billing/subscribe')
      .send({ planCode: 'pro', idempotencyKey: `${TAG}-pay-re2` })
      .expect(201);
    await post('/api/v1/billing/cancel').send({ mode: 'immediate' }).expect(201);
    const view = await get('/api/v1/billing/subscription').expect(200);
    expect(view.body.data.status).toBe('canceled');
    expect(view.body.data.entitlements.planCode).toBe('free');
  });

  it('AC-11 退款：expired 即时降级 + invoice refunded + 网关 refund + 通知送达', async () => {
    await post('/api/v1/billing/subscribe')
      .send({ planCode: 'pro', idempotencyKey: `${TAG}-pay-re3` })
      .expect(201); // canceled → active
    const inv = await prisma.invoice.findFirstOrThrow({
      where: { tenantId, status: 'paid' },
      orderBy: { createdAt: 'desc' },
    });
    await post('/api/v1/billing/refund').send({ invoiceId: inv.id, confirm: true }).expect(201);
    expect((await prisma.invoice.findUniqueOrThrow({ where: { id: inv.id } })).status).toBe(
      'refunded',
    );
    const sub = await prisma.subscription.findUniqueOrThrow({ where: { tenantId } });
    expect(sub.status).toBe('expired');
    const refundTxn = await prisma.gatewayTransaction.findFirst({
      where: { tenantId, type: 'refund', status: 'success' },
    });
    expect(refundTxn).toBeTruthy();
    const notified = await prisma.notification.findFirst({
      where: { tenantId, type: 'subscription.refunded' },
    });
    expect(notified).toBeTruthy();
  });

  it('AC-12 迁移表外流转 → 409 SUBSCRIPTION_STATE_INVALID，事件无新行（独立租户）', async () => {
    const thirdPost = (url: string) =>
      request(server())
        .post(url)
        .set('X-Tenant-Id', thirdTenantId)
        .set('Authorization', `Bearer ${thirdToken}`);
    await thirdPost('/api/v1/billing/subscribe')
      .send({ planCode: 'pro', idempotencyKey: `${TAG}-pay-t3` })
      .expect(201); // none → active
    const before = await prisma.subscriptionEvent.count({ where: { tenantId: thirdTenantId } });
    const res = await thirdPost('/api/v1/billing/trial').expect(409);
    expect(res.body.error.code).toBe('SUBSCRIPTION_STATE_INVALID'); // active→trialing 不在迁移表
    expect(await prisma.subscriptionEvent.count({ where: { tenantId: thirdTenantId } })).toBe(
      before,
    );
  });

  it('AC-13 手动对账：伪造 system_only 差异 → reconcile_diffs(pending)', async () => {
    await post('/api/v1/billing/subscribe')
      .send({ planCode: 'pro', idempotencyKey: `${TAG}-pay-re4` })
      .expect(201); // expired → active
    const inv = await prisma.invoice.findFirstOrThrow({
      where: { tenantId, status: 'paid' },
      orderBy: { createdAt: 'desc' },
    });
    await prisma.invoice.update({
      where: { id: inv.id },
      data: { gatewayTxnNo: 'MOCK-GHOST-000' }, // 渠道侧无此流水 → system_only
    });
    const res = await post('/api/v1/dev/reconcile/run').expect(201);
    expect(res.body.data.created).toBeGreaterThanOrEqual(1);
    const diff = await prisma.reconcileDiff.findFirst({
      where: { invoiceId: inv.id, diffType: 'system_only' },
    });
    expect(diff?.status).toBe('pending');
    if (diff) diffIds.push(diff.id);
  });

  it('AC-14 alerts/simulate → 资损告警站内必达（绕偏好）', async () => {
    await post('/api/v1/dev/alerts/simulate').send({ tenantId }).expect(201);
    const alert = await prisma.notification.findFirst({
      where: { tenantId, type: 'billing.loss_alert', category: 'alert' },
    });
    expect(alert).toBeTruthy(); // 重复入账（双条 SIM-）命中规则①并落站内信
  });

  it('AC-16 free 无需支付 422；AC-17 租户 B token 读 A → 403', async () => {
    await post('/api/v1/billing/subscribe')
      .send({ planCode: 'free', idempotencyKey: `${TAG}-pay-free` })
      .expect(422);
    // 邻租户 token 带主租户头：TenantGuard membership 校验不过 → 403
    const forged = await request(server())
      .get('/api/v1/billing/invoices')
      .set('X-Tenant-Id', tenantId)
      .set('Authorization', `Bearer ${otherToken}`);
    expect(forged.status).toBe(403);
    // 正常读自己租户不受影响
    await otherGet('/api/v1/billing/invoices').expect(200);
  });
});
