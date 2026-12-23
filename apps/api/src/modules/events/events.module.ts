import { Module } from '@nestjs/common';
import { EventsController } from './events.controller.ts';
import { SseHubService } from './sse-hub.service.ts';

@Module({
  controllers: [EventsController],
  providers: [SseHubService],
  exports: [SseHubService],
})
export class EventsModule {}
