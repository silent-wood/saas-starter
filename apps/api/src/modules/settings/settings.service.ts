import { Inject, Injectable } from '@nestjs/common';
import { PRISMA } from '../../prisma/prisma.module.ts';
import type { ExtendedPrismaClient } from '../../prisma/prisma.service.ts';
import type { NotificationPreference } from '@saas/shared';

/** 默认设置：GET 无行时的返回值，不落行 */
const DEFAULTS: NotificationPreference = {
  emailSubscription: true,
  emailMember: true,
  emailSystem: true,
  emailAlert: true,
};

@Injectable()
export class SettingsService {
  constructor(@Inject(PRISMA) private readonly prisma: ExtendedPrismaClient) {}

  /**
   * 读偏好：只读懒语义——无行返回默认值，不创建行
   * 「从未设置」与「显式全开」在库中可区分
   */
  async getNotificationPreferences(userId: string): Promise<NotificationPreference> {
    const row = await this.prisma.notificationPreference.findUnique({
      where: { userId },
    });
    if (!row) return DEFAULTS;
    return {
      emailSubscription: row.emailSubscription,
      emailMember: row.emailMember,
      emailSystem: row.emailSystem,
      emailAlert: row.emailAlert,
    };
  }

  /**
   * 写偏好：全量 upsert；emailAlert 静默归一为 true——安全类告警邮件不可关闭
   * 归一放 service 层，未来发送侧读偏好时无需任何特判
   */
  async updateNotificationPreferences(
    userId: string,
    input: NotificationPreference,
  ): Promise<NotificationPreference> {
    // 归一：提交 false 也落 true， 不报错
    const data = { ...input, emailAlert: true };
    const row = await this.prisma.notificationPreference.upsert({
      where: { userId },
      create: { userId, ...data },
      update: {
        emailSubscription: data.emailSubscription,
        emailAlert: data.emailAlert,
        emailSystem: data.emailSystem,
        emailMember: data.emailMember,
      },
    });
    return {
      emailSubscription: row.emailSubscription,
      emailMember: row.emailMember,
      emailSystem: row.emailSystem,
      emailAlert: row.emailAlert,
    };
  }
}
