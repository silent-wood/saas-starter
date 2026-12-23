/**
 * SubscriptionService.transitionInTx 落库字段单测。
 *
 * 锁定两个曾漏写的历史坑（2026-12-23 浏览器实测发现）：
 *  1. status —— targetPatch 只含字段增量，update 时必须统一补 status: to，
 *     否则事件表记了迁移、行状态停在旧值，权益解析按旧状态回 Free；
 *  2. cancelMode —— canceled 的 mode 必须结构化落库（期末取消权益保留语义
 *     靠它判定），只拼进 reason 文本 = 权益立即降 Free。
 */
import { describe, expect, it, vi } from 'vitest';
import { SubscriptionService } from './subscription.service.ts';
import type { BillingTx } from './subscription.service.ts';
import type { EntitlementsService } from './entitlements.service.ts';
import type { BillingNotifyService } from './billing-notify.service.ts';
import type { ExtendedPrismaClient } from '../../prisma/prisma.service.ts';

function build(fromStatus = 'active') {
  const update = vi.fn().mockResolvedValue({ id: 'sub_1', status: 'x' });
  const tx = {
    subscription: {
      findUnique: vi.fn().mockResolvedValue({
        id: 'sub_1',
        tenantId: 't1',
        status: fromStatus,
        plan: { id: 'p_pro' },
      }),
      update,
    },
    subscriptionEvent: { create: vi.fn().mockResolvedValue({}) },
  };
  const svc = new SubscriptionService(
    {} as unknown as ExtendedPrismaClient,
    {} as unknown as EntitlementsService,
    {} as unknown as BillingNotifyService,
  );
  return { svc, tx: tx as unknown as BillingTx, update };
}

describe('SubscriptionService.transitionInTx 落库字段（18 §1）', () => {
  it('目标状态必须写入 status 列（漏写则行状态停在旧值）', async () => {
    const { svc, tx, update } = build();
    await svc.transitionInTx(tx, 't1', 'canceled', {
      source: 'user',
      reason: '期末取消：测试',
      cancelMode: 'period_end',
    });
    const data = update.mock.calls[0]![0]!.data;
    expect(data.status).toBe('canceled');
  });

  it('canceled 必须结构化落库 cancelMode（权益保留语义靠它判定）', async () => {
    const { svc, tx, update } = build();
    await svc.transitionInTx(tx, 't1', 'canceled', {
      source: 'user',
      reason: '期末取消：测试',
      cancelMode: 'period_end',
    });
    const data = update.mock.calls[0]![0]!.data;
    expect(data.cancelMode).toBe('period_end');
  });

  it('重新订阅转 active 时清空 cancelMode（canceled → active 合法边）', async () => {
    const { svc, tx, update } = build('canceled');
    await svc.transitionInTx(tx, 't1', 'active', { source: 'user', actorId: 'u1' });
    const data = update.mock.calls[0]![0]!.data;
    expect(data.status).toBe('active');
    expect(data.cancelMode).toBeNull();
  });
});
