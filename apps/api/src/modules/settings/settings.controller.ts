import { Get, Req, Controller, Body, Put } from '@nestjs/common';
import { SettingsService } from './settings.service.ts';
import type { AuthenticatedRequest } from '../../common/types/authenticated-request.ts';
import { type NotificationPreference, notificationPreferenceSchema } from '@saas/shared';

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
}
