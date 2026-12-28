import { Controller, Get, Param, Patch, Post, Query, Req } from '@nestjs/common';
import { NotificationsService } from './notifications.service.ts';
import { type AuthenticatedRequest } from '../../common/types/authenticated-request.ts';
import {
  notificationListQuerySchema,
  type NotificationListQuery,
  type NotificationListResult,
} from '@saas/shared';

@Controller('notifications')
export class NotificationsController {
  constructor(private readonly notifications: NotificationsService) {}

  @Get('unread-count')
  unreadCount(@Req() req: AuthenticatedRequest) {
    return this.notifications.unreadCount(req.user.sub);
  }

  @Get()
  list(
    @Req() req: AuthenticatedRequest,
    @Query({ schema: notificationListQuerySchema }) query: NotificationListQuery,
  ): Promise<NotificationListResult> {
    return this.notifications.list(req.user.sub, query);
  }

  @Patch(':id/read')
  markRead(@Req() req: AuthenticatedRequest, @Param('id') id: string) {
    return this.notifications.markRead(req.user.sub, id);
  }

  @Post('read-all')
  markAllRead(@Req() req: AuthenticatedRequest) {
    return this.notifications.markAllRead(req.user.sub);
  }
}
