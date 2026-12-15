import { ForbiddenException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { PRISMA } from '../../prisma/prisma.module.ts';
import type { ExtendedPrismaClient } from '../../prisma/prisma.service.ts';
import {
  ERROR_CODES,
  type NotificationPreference,
  type TenantProfile,
  type UpdateTenantInput,
} from '@saas/shared';
import { tenantContext } from '../../prisma/tenant.extension.ts';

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

  /**
   * 租户资料读取（13 租户设置，owner/admin）。
   * tenants 不进租户扩展白名单——显式 requireTenantId 带条件查询，
   * 与 notifications.service 同一 fail-closed 纪律
   */
  async getTenantProfile(): Promise<TenantProfile> {
    const tenantId = this.requireTenantId();
    const tenant = await this.prisma.tenant.findUnique({
      where: { id: tenantId },
      select: { name: true, logoUrl: true, brandColor: true },
    });
    if (!tenant) {
      // 正常链路走不到（中间件已按 membership 校验租户头）；防脏头兜底
      throw new NotFoundException({ code: 'TENANT_NOT_FOUND', message: '租户不存在' });
    }
    return {
      name: tenant.name,
      logoUrl: tenant.logoUrl,
      brandColor: tenant.brandColor,
    };
  }

  /** 租户资料更新：zod partial 已过滤未提交字段，update 只动提交的列 */
  async updateTenantProfile(patch: UpdateTenantInput): Promise<TenantProfile> {
    const tenantId = this.requireTenantId();
    await this.prisma.tenant.update({ where: { id: tenantId }, data: patch });
    return this.getTenantProfile();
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
