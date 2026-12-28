/**
 * 订阅域通知出口：站内信收件人 = 本租户 owner + admin（活跃）。
 * 状态迁移与资损告警共用；告警走 category 'alert'（邮件偏好恒开，11 方案归一）。
 * notify 内部落库 + 邮件分支均不影响调用方主流程（fire-and-forget 语义由调用方控制）。
 */

import { Inject, Injectable } from '@nestjs/common';
import { PRISMA } from '../../prisma/prisma.module.ts';
import type { ExtendedPrismaClient } from '../../prisma/prisma.service.ts';
import { NotificationsService } from '../notifications/notifications.service.ts';
import { MailService } from '../../common/mail/mail.service.ts';

@Injectable()
export class BillingNotifyService {
  constructor(
    @Inject(PRISMA) private readonly prisma: ExtendedPrismaClient,
    private readonly notifications: NotificationsService,
    private readonly mail: MailService,
  ) {}

  async notifyAdmins(input: {
    tenantId: string;
    category: 'subscription' | 'alert';
    type: string;
    title: string;
    body: string;
    linkUrl?: string;
  }): Promise<void> {
    const members = await this.prisma.membership.findMany({
      where: { tenantId: input.tenantId, role: { in: ['owner', 'admin'] }, status: 'active' },
      select: { userId: true },
    });

    await Promise.all(
      members.map((m) =>
        this.notifications.notify({
          userId: m.userId,
          tenantId: input.tenantId,
          category: input.category,
          type: input.type,
          title: input.title,
          body: input.body,
          linkUrl: input.linkUrl ?? null,
        }),
      ),
    );
  }

  /**
   * 资损告警专用出口（AC-14）：站内必达 + 邮件必发，**不读通知偏好开关**
   * （方案 §3.3：告警不能被用户关掉；不复用 notify() 的 isEmailOpen 过滤）。
   * 邮件失败只静默——告警的可靠性由站内信落库兜底，不阻塞调用方。
   */
  async notifyAdminsAlert(input: {
    tenantId: string;
    type: string;
    title: string;
    body: string;
    linkUrl?: string;
  }): Promise<void> {
    const members = await this.prisma.membership.findMany({
      where: { tenantId: input.tenantId, role: { in: ['owner', 'admin'] }, status: 'active' },
      select: { userId: true },
    });
    const users = await this.prisma.user.findMany({
      where: { id: { in: members.map((m) => m.userId) } },
      select: { id: true, email: true },
    });
    // allSettled 而非 all：站内信落库不能因某个成员的邮件失败被放弃——
    // Promise.all 首个 reject 会让外层 .catch 提前返回，其余站内信尚未落库
    await Promise.allSettled([
      ...users.map((u) =>
        this.prisma.notification.create({
          data: {
            userId: u.id,
            tenantId: input.tenantId,
            type: input.type,
            category: 'alert',
            title: input.title,
            body: input.body,
            linkUrl: input.linkUrl ?? null,
          },
        }),
      ),
      ...users.map((u) =>
        this.mail.sendNotificationEmail(u.email, input.title, input.body).catch(() => undefined),
      ),
    ]);
  }
}
