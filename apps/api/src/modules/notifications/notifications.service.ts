import { ForbiddenException, Inject, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { PRISMA } from '../../prisma/prisma.module.ts';
import type { ExtendedPrismaClient } from '../../prisma/prisma.service.ts';
import { QueueService } from '../../common/queue/queue.service.ts';
import { MailService } from '../../common/mail/mail.service.ts';
import { ERROR_CODES, type NotificationListQuery, type NotificationListResult } from '@saas/shared';
import type { Prisma } from '../../generated/prisma/client.ts';
import { tenantContext } from '../../prisma/tenant.extension.ts';
import { SseHubService } from '../events/sse-hub.service.ts';

@Injectable()
export class NotificationsService {
  private readonly logger: Logger = new Logger(NotificationsService.name);

  constructor(
    @Inject(PRISMA) private readonly prisma: ExtendedPrismaClient,
    private readonly queue: QueueService,
    private readonly mail: MailService,
    private readonly hub: SseHubService,
  ) {}

  /**
   * 通知编排： 站内信同步落库
   * 邮件读个人偏好决定，偏好 关/队列降级 直发失败均不影响本方法成功
   * 返回落库后站内信ID（挂接方不需要 await 邮件结果）
   */
  async notify(input: {
    userId: string;
    tenantId: string;
    category: 'subscription' | 'member' | 'system' | 'alert';
    type: string;
    title: string;
    body: string;
    linkUrl?: string | null;
  }): Promise<string> {
    const row = await this.prisma.notification.create({
      data: {
        userId: input.userId,
        tenantId: input.tenantId,
        type: input.type,
        category: input.category,
        title: input.title,
        body: input.body,
        linkUrl: input.linkUrl ?? null,
      },
    });

    // SSE 推送（19 AC-02）：落库成功后定向推给接收者。载荷与列表出参同形
    // （少 readAt——推送时刻必然未读），createdAt 转 ISO 与 HTTP 出参口径一致
    this.hub.publishToUser(input.tenantId, input.userId, {
      type: 'notification',
      payload: {
        id: row.id,
        type: row.type,
        category: row.category,
        title: row.title,
        body: row.body,
        linkUrl: row.linkUrl,
        createdAt: row.createdAt.toISOString(),
      },
    });

    // 邮件分支：读偏好（个人级，直接 findUnique: 没有行=全开默认） ->收件人邮箱
    const emailOpen = await this.isEmailOpen(input.userId, input.category);
    if (emailOpen) {
      const user = await this.prisma.user.findUnique({
        where: { id: input.userId },
        select: {
          email: true,
        },
      });
      if (user) {
        const queued = await this.queue
          .enqueueNotificationMail({
            to: user.email,
            subject: input.title,
            body: input.body,
          })
          .catch(() => false);
        // 队列降级（无 REDIS_URL）: 进程内直发，fire-and-forget, 失败只log
        if (!queued) {
          void this.mail
            .sendNotificationEmail(user.email, input.title, input.body)
            .catch((err) => this.logger.error(`通知邮件直发失败：${err as Error}`));
        }
      }
    }
    return row.id;
  }

  private async isEmailOpen(userId: string, category: string): Promise<boolean> {
    const pref = await this.prisma.notificationPreference.findUnique({
      where: { userId },
    });
    // 无行 = 从未设置 = 默认全开；emailAlert 库中恒 true（11 方案归一），无需特判
    if (!pref) return true;
    const map: Record<string, boolean> = {
      subscription: pref.emailSubscription,
      member: pref.emailMember,
      system: pref.emailSystem,
      alert: pref.emailAlert,
    };
    return map[category] ?? true;
  }

  /** 未读数（顶栏轮询口径，30s一次） */
  async unreadCount(userId: string): Promise<{ count: number }> {
    const tenantId = this.requireTenantId();
    const count = await this.prisma.notification.count({
      where: {
        userId,
        tenantId,
        readAt: null,
      },
    });
    return { count };
  }

  /** 通知列表（筛选：读状态 / 类别 / 时间范围） */
  async list(userId: string, q: NotificationListQuery): Promise<NotificationListResult> {
    const tenantId = this.requireTenantId();
    // 显式标注 Prisma 输入类型：条件式展开的对象字面量会被 TS 推成宽类型，findMany 会拒收
    const where: Prisma.NotificationWhereInput = {
      userId,
      tenantId,
      ...(q.status === 'unread'
        ? { readAt: null }
        : q.status === 'read'
          ? { readAt: { not: null } }
          : {}),
      ...(q.category ? { category: q.category } : {}),
      ...(q.from || q.to
        ? {
            createdAt: {
              ...(q.from ? { gte: new Date(q.from) } : {}),
              ...(q.to ? { lte: new Date(q.to) } : {}),
            },
          }
        : {}),
    };
    const [rows, total, unreadCount] = await Promise.all([
      this.prisma.notification.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: (q.page - 1) * q.pageSize,
        take: q.pageSize,
      }),
      this.prisma.notification.count({ where }),
      this.prisma.notification.count({ where: { userId, tenantId, readAt: null } }),
    ]);
    return {
      total,
      unreadCount,
      items: rows.map((r) => ({
        id: r.id,
        type: r.type,
        category: r.category as NotificationListResult['items'][number]['category'],
        title: r.title,
        body: r.body,
        linkUrl: r.linkUrl,
        readAt: r.readAt?.toISOString() ?? null,
        createdAt: r.createdAt.toISOString(),
      })),
    };
  }

  /** 单条已读： 只允许操作自己的通知（userId 双条件，杜绝水平越权） */
  async markRead(userId: string, id: string): Promise<void> {
    const result = await this.prisma.notification.updateMany({
      where: { id, userId, readAt: null },
      data: { readAt: new Date() },
    });
    if (result.count === 0)
      throw new NotFoundException({ code: 'NOTIFICATION_NOT_FOUND', message: '通知不存在或已读' });
  }

  /** 全部已读 */
  async markAllRead(userId: string): Promise<void> {
    const tenantId = this.requireTenantId();
    await this.prisma.notification.updateMany({
      where: { userId, tenantId, readAt: null },
      data: { readAt: new Date() },
    });
  }

  private requireTenantId(): string {
    const tenantId = tenantContext.getStore()?.tenantId;
    if (!tenantId) {
      throw new ForbiddenException({
        code: ERROR_CODES.TENANT_MISMATCH,
        message: '无权访问该租户，请重新选择',
      });
    }
    return tenantId;
  }
}
