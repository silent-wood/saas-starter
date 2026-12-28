import { Inject, Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { Worker } from 'bullmq';
import { AI_INGEST_QUEUE_NAME, QueueService } from '../../common/queue/queue.service.ts';
import { PRISMA } from '../../prisma/prisma.module.ts';
import type { ExtendedPrismaClient } from '../../prisma/prisma.service.ts';
import { STORAGE, StorageAdapter } from '../../common/storage/storage.service.ts';
import { AiLlmService } from './ai-llm.service.ts';
import { ingestDocument } from './ingest.ts';
import { SseHubService } from '../events/sse-hub.service.ts';
/** ai-ingest 队列 Worker（D-05）。enabled=false 时不创建（与通知邮件 Worker 同款降级分支） */
@Injectable()
export class AiIngestProcessor implements OnModuleDestroy {
  private readonly logger: Logger = new Logger(AiIngestProcessor.name);
  private worker: Worker | null = null;

  constructor(
    private readonly queue: QueueService,
    @Inject(PRISMA) private readonly prisma: ExtendedPrismaClient,
    @Inject(STORAGE) private readonly storage: StorageAdapter,
    private readonly llm: AiLlmService,
    private readonly hub: SseHubService,
  ) {
    if (!this.queue.enabled || !this.queue.connection) return;
    this.worker = new Worker(
      AI_INGEST_QUEUE_NAME,
      async (job) => {
        await ingestDocument(this.prisma, this.storage, this.llm, job.data.documentId);
        // 摄入终态推送（19 AC-04）：管线内部吞错落 failed，终态以回填后的行为准。
        // Worker 内无租户上下文，按主键直查属预期（ingest.ts 文件头同款说明）
        const doc = await this.prisma.aiDocument.findUnique({
          where: { id: job.data.documentId },
          select: { id: true, tenantId: true, status: true },
        });
        if (doc && (doc.status === 'ready' || doc.status === 'failed')) {
          this.hub.publishToTenant(doc.tenantId, {
            type: 'ai.document.ready',
            payload: { documentId: doc.id, status: doc.status as 'ready' | 'failed' },
          });
        }
      },
      { connection: this.queue.connection },
    );
    this.worker.on('failed', (job, err) => {
      this.logger.error(`摄入任务失败，job=${job?.id}: ${err.message}`);
    });
  }
  async onModuleDestroy() {
    await this.worker?.close();
  }
}
