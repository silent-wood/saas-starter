import { Module } from '@nestjs/common';
import { QueueModule } from '../../common/queue/queue.module.ts';
import { StorageModule } from '../../common/storage/storage.module.ts';
import { AiController } from './ai.controller.ts';
import { AiService } from './ai.service.ts';
import { QuotaService } from './quota.service.ts';
import { AiLlmService } from './ai-llm.service.ts';
import { AiIngestProcessor } from './ai-ingest.processor.ts';

@Module({
  imports: [QueueModule, StorageModule],
  controllers: [AiController],
  providers: [AiService, QuotaService, AiLlmService, AiIngestProcessor],
  exports: [],
})
export class AiModule {}
