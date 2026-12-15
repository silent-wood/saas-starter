import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { NOTIFY_MAIL_QUEUE_NAME, QueueService } from '../../common/queue/queue.service.ts';
import { MailService } from '../../common/mail/mail.service.ts';
import { Worker } from 'bullmq';

@Injectable()
export class NotificationMailProcessor implements OnModuleDestroy {
  private readonly logger: Logger = new Logger(NotificationMailProcessor.name);
  private worker: Worker | null = null;

  constructor(
    private readonly queue: QueueService,
    private readonly mail: MailService,
  ) {
    if (!this.queue.enabled || !this.queue.connection) return;
    // Worker 侧降级分支： enabled=false 时，不创建
    this.worker = new Worker(
      NOTIFY_MAIL_QUEUE_NAME,
      async (job) => {
        await this.mail.sendNotificationEmail(job.data.to, job.data.subject, job.data.body);
      },
      { connection: this.queue.connection },
    );
    this.worker.on('failed', (job, err) => {
      this.logger.error(`通知邮件任务失败 job=${job?.id}: ${err.message}`);
    });
  }

  async onModuleDestroy() {
    await this.worker?.close();
  }
}
