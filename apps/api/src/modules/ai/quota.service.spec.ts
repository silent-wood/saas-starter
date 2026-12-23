/** QuotaService 权益联动单测（18 §2）：扣减上限必须来自订阅权益而非 shared 常量 */
import { describe, expect, it, vi } from 'vitest';
import { QuotaService } from './quota.service.ts';
import type { ExtendedPrismaClient } from '../../prisma/prisma.service.ts';
import type { EntitlementsService } from '../billing/entitlements.service.ts';

function build(usageRow: { used: number } | null, updateCount: number, aiQuotaMonthly: number) {
  const updateMany = vi.fn().mockResolvedValue({ count: updateCount });
  const prisma = {
    usageMonthly: {
      findUnique: vi.fn().mockResolvedValue(usageRow),
      updateMany,
      create: vi.fn().mockResolvedValue({}),
    },
  };
  const entitlements = { get: vi.fn().mockResolvedValue({ aiQuotaMonthly }) };
  const svc = new QuotaService(
    prisma as unknown as ExtendedPrismaClient,
    entitlements as unknown as EntitlementsService,
  );
  return { svc, updateMany, entitlements };
}

describe('QuotaService 权益联动（18 §2）', () => {
  it('getUsage 的 limit 读订阅权益', async () => {
    const { svc } = build({ used: 13 }, 0, 500);
    await expect(svc.getUsage('t1')).resolves.toEqual({ used: 13, limit: 500 });
  });

  it('reserve 的扣减上限来自权益（updateMany where.used.lt = aiQuotaMonthly）', async () => {
    const { svc, updateMany } = build(null, 1, 500);
    await expect(svc.reserve('t1')).resolves.toBe(true);
    expect(updateMany.mock.calls[0]![0]!.where.used.lt).toBe(500);
  });

  it('到达权益上限时 reserve 返回 false（行存在且 used >= limit）', async () => {
    const { svc } = build({ used: 20 }, 0, 20);
    await expect(svc.reserve('t1')).resolves.toBe(false);
  });
});
