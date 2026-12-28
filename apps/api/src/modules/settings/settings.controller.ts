import { Get, Patch, Req, Controller, Body, Put } from '@nestjs/common';
import { SettingsService } from './settings.service.ts';
import { Roles } from '../../common/decorators/roles.decorator.ts';
import type { AuthenticatedRequest } from '../../common/types/authenticated-request.ts';
import {
  type NotificationPreference,
  type TenantProfile,
  type UpdateTenantInput,
  notificationPreferenceSchema,
  updateTenantSchema,
} from '@saas/shared';

@Controller('settings')
export class SettingsController {
  constructor(private readonly settings: SettingsService) {}

  @Get('notification-preferences')
  get(@Req() req: AuthenticatedRequest): Promise<NotificationPreference> {
    return this.settings.getNotificationPreferences(req.user.sub);
  }

  @Put('notification-preferences')
  update(
    @Req() req: AuthenticatedRequest,
    @Body({ schema: notificationPreferenceSchema }) body: NotificationPreference,
  ): Promise<NotificationPreference> {
    return this.settings.updateNotificationPreferences(req.user.sub, body);
  }

  /** 租户设置（13 方案）：租户级数据，owner/admin 才可读写（原型与技术方案 §已定） */
  @Get('tenant')
  @Roles('owner', 'admin')
  getTenant(): Promise<TenantProfile> {
    return this.settings.getTenantProfile();
  }

  @Patch('tenant')
  @Roles('owner', 'admin')
  updateTenant(
    @Body({ schema: updateTenantSchema }) body: UpdateTenantInput,
  ): Promise<TenantProfile> {
    return this.settings.updateTenantProfile(body);
  }
}
