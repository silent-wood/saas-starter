import { Module } from '@nestjs/common';
import { NotificationsController } from './notifications.controller.ts';
import { NotificationsService } from './notifications.service.ts';
import { QueueModule } from '../../common/queue/queue.module.ts';
import { MailModule } from '../../common/mail/mail.module.ts';
import { NotificationMailProcessor } from './notification-mail.processor.ts';
import { EventsModule } from '../events/events.module.ts';

@Module({
  imports: [QueueModule, MailModule, EventsModule], // 显式依赖，不做 @Global
  controllers: [NotificationsController],
  providers: [NotificationsService, NotificationMailProcessor],
  exports: [NotificationsService],
})
export class NotificationsModule {}
