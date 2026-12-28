import { Inject, Injectable } from '@nestjs/common';
import { PRISMA } from '../../prisma/prisma.module.ts';
import type { ExtendedPrismaClient } from '../../prisma/prisma.service.ts';
import { PrismaClientKnownRequestError } from '@prisma/client/runtime/client';
import { EntitlementsService } from '../billing/entitlements.service.ts';

/** 当月 period 标识：YYYY-MM。跨月换航即新行，无需定时重置 */
export function currentPeriod(now = new Date()): string {
  return now.toISOString().slice(0, 7);
}

/**
 * 月度配额：usage_monthly 是原子扣减载体，ai_messages 是事实源。
 * 稳态不变式：used == 当月 succeeded 次数——预扣 1、失败回退 1 保证并发下成立。
 * 18 §2 权益联动：月度上限从 shared Free 常量改读订阅权益（EntitlementsService
 * 60s 缓存 + 订阅变更主动失效）；无订阅行的租户解析结果与旧常量数值一致（20）。
 */
@Injectable()
export class QuotaService {
  constructor(
    @Inject(PRISMA) private readonly prisma: ExtendedPrismaClient,
    private readonly entitlements: EntitlementsService,
  ) {}

  /** 月度上限：订阅联动后改读 limitSnapshot */
  private async limit(tenantId: string): Promise<number> {
    return (await this.entitlements.get(tenantId)).aiQuotaMonthly;
  }

  /** 当前用量。月行不存在 = 0（当月未使用） */
  async getUsage(tenantId: string): Promise<{ used: number; limit: number }> {
    // 复合唯一键 tenantId_metric_period 精确命中当月行；没问过 AI 时行不存在，
    // 读到 undefined 按 0 展示——懒建行，不预生成 12 行占位
    const row = await this.prisma.usageMonthly.findUnique({
      where: {
        tenantId_metric_period: {
          tenantId,
          metric: 'ai_calls',
          period: currentPeriod(),
        },
      },
      select: { used: true },
    });
    return { used: row?.used ?? 0, limit: await this.limit(tenantId) };
  }

  /**
   * 预扣 1 次（15 §4）：条件 UPDATE 原子扣减，并发防超卖——
   * `used < limit` 不满足即受影响 0 行 = 超限。月行不存在（当月首问）先补建：
   * 并发首问撞唯一约束（P2002）是正常路径，catch 忽略后兜底再扣一次。
   */
  async reserve(tenantId: string): Promise<boolean> {
    const period = currentPeriod();
    const limit = await this.limit(tenantId);
    // 原子扣减的关键：把「没超限」写进 UPDATE 的 WHERE——check-then-update
    // 两步在并发下会双双通过 check 造成超卖；单条 UPDATE 由行锁保证串行
    const updated = await this.prisma.usageMonthly.updateMany({
      where: {
        tenantId,
        metric: 'ai_calls',
        period,
        used: { lt: limit },
      },
      data: { used: { increment: 1 } },
    });
    // 影响行数 = 1 即扣减成功；= 0 则是「行存在但已到 limit」
    if (updated.count === 1) return true;
    // 走到这里还有第三种情况：行不存在（当月首问）。先补建——
    // 两个并发首问同时 create 必有一个撞 tenantId_metric_period 唯一约束
    try {
      await this.prisma.usageMonthly.create({
        data: { tenantId, metric: 'ai_calls', period, used: 0 },
      });
    } catch (error) {
      // 只吞唯一约束冲突（对手建好了行，正合我意）；其余错误（断连等）原样上抛
      if (!(error instanceof PrismaClientKnownRequestError) || error.code !== 'P2002') {
        throw error;
      }
    }

    // 行已确保存在：再扣一次。仍可能被并发对手抢先扣满 → count=0 = 真超限
    const retry = await this.prisma.usageMonthly.updateMany({
      where: { tenantId, metric: 'ai_calls', period, used: { lt: limit } },
      data: { used: { increment: 1 } },
    });
    return retry.count === 1;
  }

  /** 回退 1 次（流式失败不白扣，D-08）。`used > 0` 条件 decrement 天然幂等 */
  async refund(tenantId: string): Promise<void> {
    // gt: 0 条件保证扣不出负数；ask 的 catch 可能因多次失败路径重复调用，
    // 幂等靠这条 WHERE 而不是调用方小心
    await this.prisma.usageMonthly.updateMany({
      where: { tenantId, metric: 'ai_calls', period: currentPeriod(), used: { gt: 0 } },
      data: { used: { decrement: 1 } },
    });
  }
}
