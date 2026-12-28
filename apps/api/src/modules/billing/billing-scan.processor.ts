import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { BILLING_QUEUE_NAME, QueueService } from '../../common/queue/queue.service.ts';
import { Worker } from 'bullmq';
import { BillingScanService } from './billing-scan.service.ts';
import { ReconcileService } from './reconcile.service.ts';

/** 与 notification-mail.processor 同构：queue.enabled=false 不创建 Worker */
@Injectable()
export class BillingScanProcessor implements OnModuleDestroy {
  private readonly logger = new Logger(BillingScanProcessor.name);
  private worker: Worker | null = null;

  constructor(
    private readonly queue: QueueService,
    private readonly scan: BillingScanService,
    private readonly reconcile: ReconcileService,
  ) {
    if (!this.queue.enabled || !this.queue.connection) return;
    this.worker = new Worker(
      BILLING_QUEUE_NAME,
      async (job) => {
        if (job.data.kind === 'reconcile') {
          await this.reconcile.run();
        } else {
          await this.scan.tick();
        }
      },
      { connection: this.queue.connection },
    );
    this.worker.on('failed', (job, err) => {
      this.logger.error(`billing 任务失败 job=${job?.id} kind=${job?.data?.kind}: ${err.message}`);
    });
  }

  async onModuleDestroy(): Promise<void> {
    await this.worker?.close();
  }
}
