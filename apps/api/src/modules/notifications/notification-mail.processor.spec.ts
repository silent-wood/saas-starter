import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Logger } from '@nestjs/common';
import { NotificationMailProcessor } from './notification-mail.processor.ts';
import type { QueueService } from '../../common/queue/queue.service.ts';
import type { MailService } from '../../common/mail/mail.service.ts';

/**
 * NotificationMailProcessor 单测（12 方案 §7-1）。
 *
 * Worker 在构造函数里创建——mock bullmq 的 Worker 类捕获 (queueName, processor)，
 * 再手动调用捕获到的 processor 函数验证投递行为（不真连 Redis）。
 */
const m = vi.hoisted(() => {
  const captured: {
    name: string;
    processor: (job: { data: Record<string, string> }) => Promise<void>;
  } = {
    name: '',
    processor: async () => {},
  };
  const on = vi.fn();
  return { captured, on };
});

vi.mock('bullmq', () => {
  class Worker {
    constructor(name: string, processor: (job: { data: Record<string, string> }) => Promise<void>) {
      m.captured.name = name;
      m.captured.processor = processor;
    }
    on = m.on;
    close = vi.fn().mockResolvedValue(undefined);
  }
  return { Worker };
});

function buildQueue(enabled: boolean) {
  return { enabled, connection: enabled ? { fake: 'redis' } : null };
}

function buildMail() {
  return { sendNotificationEmail: vi.fn().mockResolvedValue(undefined) };
}

describe('NotificationMailProcessor', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    m.captured.name = '';
  });

  it('队列启用：Worker 监听 notify-mail 队列，任务回调调 sendNotificationEmail', async () => {
    const queue = buildQueue(true) as unknown as QueueService;
    const mail = buildMail() as unknown as MailService;
    new NotificationMailProcessor(queue, mail);

    // 队列名必须与 QueueService 投递侧一致（回归：此前错用 JOB_NAME 导致任务无人消费）
    expect(m.captured.name).toBe('notify-mail');
    // 失败事件有订阅（错误可观测）
    expect(m.on).toHaveBeenCalledWith('failed', expect.any(Function));

    await m.captured.processor({ data: { to: 'a@b.com', subject: 'S', body: 'B' } });
    expect(mail.sendNotificationEmail).toHaveBeenCalledWith('a@b.com', 'S', 'B');
  });

  it('队列降级（enabled=false）：不创建 Worker，销毁安全空转（08 方案纪律）', async () => {
    const queue = buildQueue(false) as unknown as QueueService;
    const mail = buildMail() as unknown as MailService;
    const processor = new NotificationMailProcessor(queue, mail);

    expect(m.captured.name).toBe(''); // Worker 构造函数未被调用
    await expect(processor.onModuleDestroy()).resolves.toBeUndefined();
  });

  it('任务回调抛错时原样上抛（交给 BullMQ 按 JOB_DEFAULTS 重试）', async () => {
    const queue = buildQueue(true) as unknown as QueueService;
    const mail = buildMail() as unknown as MailService;
    (mail.sendNotificationEmail as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
      new Error('resend 5xx'),
    );
    new NotificationMailProcessor(queue, mail);

    await expect(
      m.captured.processor({ data: { to: 'a@b.com', subject: 'S', body: 'B' } }),
    ).rejects.toThrow('resend 5xx');
  });

  it('失败日志走 error（可观测性：错误不静默）', async () => {
    const errorSpy = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => {});
    const queue = buildQueue(true) as unknown as QueueService;
    const mail = buildMail() as unknown as MailService;
    new NotificationMailProcessor(queue, mail);

    const [event, handler] = m.on.mock.calls.find(([e]) => e === 'failed')!;
    expect(event).toBe('failed');
    // Worker.on('failed', (job, err) => ...) 的形状：手动触发验证日志内容
    (handler as (job: { id: string } | undefined, err: Error) => void)(
      { id: 'job_1' },
      new Error('boom'),
    );
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('job_1'));
  });
});
