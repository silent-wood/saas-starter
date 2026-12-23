import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NotFoundException } from '@nestjs/common';
import { ERROR_CODES } from '@saas/shared';
import { tenantContext } from '../../prisma/tenant.extension.ts';
import { NotificationsService } from './notifications.service.ts';
import type { ExtendedPrismaClient } from '../../prisma/prisma.service.ts';
import type { QueueService } from '../../common/queue/queue.service.ts';
import type { MailService } from '../../common/mail/mail.service.ts';
import type { SseHubService } from '../events/sse-hub.service.ts';

/**
 * notifications.service 行为单测（12 方案 §7-1）。
 *
 * 直接实例化 + mock prisma/queue/mail（同 settings/cleanup spec 模式）。
 * 读方法（unreadCount/list/markAllRead）的 tenantId 来自 AsyncLocalStorage，
 * 用例内用 tenantContext.run 建立上下文——与 tenant.extension.spec 同款。
 */
function buildPrisma() {
  return {
    notification: {
      // create 返回行形状须与真实 DB 行一致：notify 的 SSE 推送读 createdAt 转 ISO，
      // 缺了会在 publish 路径 TypeError（2026-12-23 踩坑）
      create: vi.fn().mockResolvedValue({ id: 'n_1', createdAt: new Date('2026-12-23T00:00:00Z') }),
      findMany: vi.fn().mockResolvedValue([]),
      count: vi.fn().mockResolvedValue(0),
      updateMany: vi.fn().mockResolvedValue({ count: 0 }),
    },
    notificationPreference: {
      findUnique: vi.fn().mockResolvedValue(null),
    },
    user: { findUnique: vi.fn().mockResolvedValue(null) },
  };
}

type MockPrisma = ReturnType<typeof buildPrisma>;

function buildQueue() {
  return { enqueueNotificationMail: vi.fn().mockResolvedValue(true) };
}

function buildMail() {
  return { sendNotificationEmail: vi.fn().mockResolvedValue(undefined) };
}

function buildHub() {
  return { publishToUser: vi.fn(), publishToTenant: vi.fn() };
}

const NOTIFY_INPUT = {
  userId: 'u_target',
  tenantId: 't_1',
  category: 'member' as const,
  type: 'member.disable',
  title: '你的账号已被停用',
  body: '管理员已停用你的账号。',
  linkUrl: null,
};

describe('notify（编排：站内必发 + 邮件读偏好）', () => {
  let prisma: MockPrisma;
  let queue: ReturnType<typeof buildQueue>;
  let mail: ReturnType<typeof buildMail>;
  let service: NotificationsService;

  beforeEach(() => {
    vi.clearAllMocks();
    prisma = buildPrisma();
    queue = buildQueue();
    mail = buildMail();
    service = new NotificationsService(
      prisma as unknown as ExtendedPrismaClient,
      queue as unknown as QueueService,
      mail as unknown as MailService,
      buildHub() as unknown as SseHubService,
    );
  });

  it('站内信无条件落库；偏好关（member=false）→ 不查邮箱、不投邮件（AC-站内不可关/邮件可关）', async () => {
    prisma.notificationPreference.findUnique.mockResolvedValueOnce({
      emailSubscription: true,
      emailMember: false,
      emailSystem: true,
      emailAlert: true,
    });

    const id = await service.notify(NOTIFY_INPUT);

    expect(id).toBe('n_1');
    expect(prisma.notification.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        userId: 'u_target',
        tenantId: 't_1',
        type: 'member.disable',
        category: 'member',
        title: '你的账号已被停用',
        linkUrl: null,
      }),
    });
    expect(prisma.user.findUnique).not.toHaveBeenCalled();
    expect(queue.enqueueNotificationMail).not.toHaveBeenCalled();
    expect(mail.sendNotificationEmail).not.toHaveBeenCalled();
  });

  it('偏好无行（从未设置 = 默认全开）→ 走队列投递，主题取通知标题', async () => {
    prisma.user.findUnique.mockResolvedValueOnce({ email: 't@example.com' });

    await service.notify(NOTIFY_INPUT);

    expect(queue.enqueueNotificationMail).toHaveBeenCalledWith({
      to: 't@example.com',
      subject: '你的账号已被停用',
      body: '管理员已停用你的账号。',
    });
    // 队列投递成功 → 不直发
    expect(mail.sendNotificationEmail).not.toHaveBeenCalled();
  });

  it('队列降级（enqueue 返回 false）→ 进程内直发兜底（D-5）', async () => {
    queue.enqueueNotificationMail.mockResolvedValue(false);
    prisma.user.findUnique.mockResolvedValueOnce({ email: 't@example.com' });

    await service.notify(NOTIFY_INPUT);

    expect(mail.sendNotificationEmail).toHaveBeenCalledWith(
      't@example.com',
      '你的账号已被停用',
      '管理员已停用你的账号。',
    );
  });

  it('enqueue 抛错（Redis 抖动）与返回 false 同语义：降级直发，不反噬 notify', async () => {
    queue.enqueueNotificationMail.mockRejectedValueOnce(new Error('redis unreachable'));
    prisma.user.findUnique.mockResolvedValueOnce({ email: 't@example.com' });

    await expect(service.notify(NOTIFY_INPUT)).resolves.toBe('n_1');
    expect(mail.sendNotificationEmail).toHaveBeenCalled();
  });

  it('alert 类别读 emailAlert（11 方案归一后库中恒 true）', async () => {
    prisma.notificationPreference.findUnique.mockResolvedValueOnce({
      emailSubscription: false,
      emailMember: false,
      emailSystem: false,
      emailAlert: true,
    });
    prisma.user.findUnique.mockResolvedValueOnce({ email: 't@example.com' });

    await service.notify({ ...NOTIFY_INPUT, category: 'alert' });

    expect(queue.enqueueNotificationMail).toHaveBeenCalled();
  });
});

describe('读方法（tenantId 取 AsyncLocalStorage）', () => {
  let prisma: MockPrisma;
  let service: NotificationsService;

  beforeEach(() => {
    vi.clearAllMocks();
    prisma = buildPrisma();
    service = new NotificationsService(
      prisma as unknown as ExtendedPrismaClient,
      buildQueue() as unknown as QueueService,
      buildMail() as unknown as MailService,
      buildHub() as unknown as SseHubService,
    );
  });

  it('无租户上下文 → fail-closed 抛 TENANT_MISMATCH（与 members.service 同纪律）', async () => {
    await expect(service.unreadCount('u_1')).rejects.toMatchObject({
      response: { code: ERROR_CODES.TENANT_MISMATCH },
    });
  });

  it('unreadCount：where 为 userId + tenantId + readAt:null 三条件', async () => {
    prisma.notification.count.mockResolvedValueOnce(3);

    await tenantContext.run({ tenantId: 't_1' }, async () => {
      await expect(service.unreadCount('u_1')).resolves.toEqual({ count: 3 });
    });

    expect(prisma.notification.count).toHaveBeenCalledWith({
      where: { userId: 'u_1', tenantId: 't_1', readAt: null },
    });
  });

  it('list：status=unread 时 where 追加 readAt:null，分页参数正确换算', async () => {
    prisma.notification.findMany.mockResolvedValueOnce([
      {
        id: 'n_1',
        type: 'member.disable',
        category: 'member',
        title: 'T',
        body: 'B',
        linkUrl: '/app/members',
        readAt: null,
        createdAt: new Date('2026-12-14T10:00:00Z'),
      },
    ]);

    await tenantContext.run({ tenantId: 't_1' }, async () => {
      const result = await service.list('u_1', { page: 2, pageSize: 20, status: 'unread' });
      expect(result.items[0]).toMatchObject({
        id: 'n_1',
        title: 'T',
        linkUrl: '/app/members',
        readAt: null,
        createdAt: '2026-12-14T10:00:00.000Z', // 日期一律 ISO 字符串
      });
      expect(result.unreadCount).toBe(0);
    });

    expect(prisma.notification.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { userId: 'u_1', tenantId: 't_1', readAt: null },
        skip: 20, // (page-1)*pageSize
        take: 20,
        orderBy: { createdAt: 'desc' },
      }),
    );
  });

  it('list：status=read 时 where 是 readAt:{not:null}（只看已读）', async () => {
    await tenantContext.run({ tenantId: 't_1' }, async () => {
      await service.list('u_1', { page: 1, pageSize: 20, status: 'read' });
    });

    const where = prisma.notification.findMany.mock.calls[0][0].where;
    expect(where).toMatchObject({ userId: 'u_1', tenantId: 't_1', readAt: { not: null } });
  });

  it('list：status=all（默认）时 where 不含 readAt（已读也出现在列表里）', async () => {
    await tenantContext.run({ tenantId: 't_1' }, async () => {
      await service.list('u_1', { page: 1, pageSize: 20, status: 'all' });
    });

    const where = prisma.notification.findMany.mock.calls[0][0].where;
    expect(where).toEqual({ userId: 'u_1', tenantId: 't_1' });
    expect('readAt' in where).toBe(false);
  });

  it('list：category + from/to 时间范围进入 where（闭区间）', async () => {
    await tenantContext.run({ tenantId: 't_1' }, async () => {
      await service.list('u_1', {
        page: 1,
        pageSize: 20,
        status: 'all',
        category: 'member',
        from: '2026-12-01T00:00:00Z',
        to: '2026-12-14T23:59:59Z',
      });
    });

    const where = prisma.notification.findMany.mock.calls[0][0].where;
    expect(where).toMatchObject({
      userId: 'u_1',
      tenantId: 't_1',
      category: 'member',
      createdAt: {
        gte: new Date('2026-12-01T00:00:00Z'),
        lte: new Date('2026-12-14T23:59:59Z'),
      },
    });
  });

  it('markRead：updateMany 的 where 必须含 userId（水平越权防御锚点）', async () => {
    prisma.notification.updateMany.mockResolvedValueOnce({ count: 1 });

    await expect(service.markRead('u_1', 'n_9')).resolves.toBeUndefined();
    expect(prisma.notification.updateMany).toHaveBeenCalledWith({
      where: { id: 'n_9', userId: 'u_1', readAt: null },
      data: { readAt: expect.any(Date) },
    });
  });

  it('markRead：count=0（不存在 / 已读 / 非本人）→ 404 NOTIFICATION_NOT_FOUND', async () => {
    await expect(service.markRead('u_1', 'n_missing')).rejects.toBeInstanceOf(NotFoundException);
  });

  it('markAllRead：where 为 userId + tenantId + readAt:null（只清本租户未读）', async () => {
    await tenantContext.run({ tenantId: 't_1' }, async () => {
      await service.markAllRead('u_1');
    });

    expect(prisma.notification.updateMany).toHaveBeenCalledWith({
      where: { userId: 'u_1', tenantId: 't_1', readAt: null },
      data: { readAt: expect.any(Date) },
    });
  });
});
