import { HttpException, Inject, Injectable } from '@nestjs/common';
import { SubStatus } from '../../generated/prisma/enums.ts';
import { PRISMA } from '../../prisma/prisma.module.ts';
import type { ExtendedPrismaClient } from '../../prisma/prisma.service.ts';
import { ERROR_CODES, PlanCode, PLANS } from '@saas/shared';

export interface Entitlements {
  planCode: PlanCode;
  status: SubStatus;
  seatLimit: number;
  aiQuotaMonthly: number;
  storageLimitBytes: number;
  /** 试用机会是否已用 */
  trialUsed: boolean;
}

const CACHE_TTL_MS = 60_000;

/**
 * 权益解析（18 后端篇 §2）：读 subscriptions→plans，60s 内存缓存，
 * 订阅变更后主动失效。权益保留语义：past_due（宽限内）、canceled(period_end
 * 且期末未到) 仍按套餐给权益；canceled(immediate/refund)、expired、none 回 Free。
 */
@Injectable()
export class EntitlementsService {
  private readonly cache = new Map<string, { at: number; value: Entitlements }>();

  constructor(@Inject(PRISMA) private readonly prisma: ExtendedPrismaClient) {}

  async get(tenantId: string): Promise<Entitlements> {
    const hit = this.cache.get(tenantId);
    if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.value;
    const value = await this.resolve(tenantId);
    this.cache.set(tenantId, { at: Date.now(), value });
    return value;
  }

  /** 订阅变更后调用（transition 的事务提交后） */
  invalidate(tenantId: string): void {
    this.cache.delete(tenantId);
  }

  private freeEntitlements(status: SubStatus, trialUsed: boolean): Entitlements {
    const f = PLANS.free;
    return {
      planCode: f.code,
      status,
      seatLimit: f.seatLimit,
      aiQuotaMonthly: f.aiQuotaMonthly,
      storageLimitBytes: f.storageLimitMb * 1024 * 1024,
      trialUsed,
    };
  }

  private async resolve(tenantId: string): Promise<Entitlements> {
    const sub = await this.prisma.subscription.findUnique({
      where: { tenantId },
      include: { plan: true },
    });

    if (!sub) return this.freeEntitlements('none', false);

    const now = new Date();
    const withinGrace =
      sub.status === 'past_due' && (sub.graceDeadline === null || sub.graceDeadline > now);
    const withinPeriod =
      sub.status === 'canceled' &&
      sub.cancelMode === 'period_end' &&
      sub.currentPeriodEnd !== null &&
      sub.currentPeriodEnd > now;
    const keepPaid = ['active', 'trialing'].includes(sub.status) || withinGrace || withinPeriod;
    const trialUsed = sub.trialStartedAt !== null;

    if (!keepPaid) return this.freeEntitlements(sub.status, trialUsed);
    return {
      planCode: sub.plan.code as PlanCode,
      status: sub.status,
      seatLimit: sub.plan.seatLimit,
      aiQuotaMonthly: sub.plan.aiQuotaMonthly,
      storageLimitBytes: sub.plan.storageLimitMb * 1024 * 1024,
      trialUsed,
    };
  }

  /** AC-15 存储拦截：used = files 字节总和（15 §2 口径），incomingBytes 为本次预上传量 */
  async assertStorageQuota(tenantId: string, incomingBytes = 0): Promise<void> {
    const ent = await this.get(tenantId);
    const agg = await this.prisma.file.aggregate({
      where: { tenantId },
      _sum: { sizeBytes: true },
    });
    if ((agg._sum.sizeBytes ?? 0) + incomingBytes > ent.storageLimitBytes) {
      throw new HttpException(
        {
          code: ERROR_CODES.QUOTA_EXCEEDED_STORAGE,
          message: '存储配额已用尽，请清理文件或升级套餐',
        },
        403,
      );
    }
  }
  /**
   * AC-15 席位拦截：活跃成员 + 待接受邀请 ≥ seatLimit 时拒绝新邀请。
   * excludeEmail 排除「本次将被复用轮换」的同邮箱 pending 邀请——
   * 轮换不新增占用，不排除会因计数虚高把合法的邀请重发拦下来。
   */
  async assertSeatQuota(tenantId: string, opts?: { excludeEmail?: string }): Promise<void> {
    const ent = await this.get(tenantId);
    const [members, pendingInvites] = await Promise.all([
      this.prisma.membership.count({ where: { tenantId, status: 'active' } }),
      this.prisma.invite.count({
        where: { tenantId, status: 'pending' },
        ...(opts?.excludeEmail ? { email: { not: opts.excludeEmail } } : {}),
      }),
    ]);
    if (members + pendingInvites >= ent.seatLimit) {
      throw new HttpException(
        {
          code: ERROR_CODES.QUOTA_EXCEEDED_SEATS,
          message: '席位已达上限，请移除成员或升级套餐',
        },
        403,
      );
    }
  }
}
