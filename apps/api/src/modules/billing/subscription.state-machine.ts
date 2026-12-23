import { HttpException } from '@nestjs/common';
import { SubStatus } from '../../generated/prisma/enums.ts';
import { ERROR_CODES } from '@saas/shared';

/**
 * 订阅状态机迁移表：单向无回跳
 * 易漏边： canceled -> expired(到期取消保留只期末，到期由 job 转 expired)
 */
export const SUBSCRIPTION_TRANSITIONS: Record<SubStatus, readonly SubStatus[]> = {
  none: ['trialing', 'active', 'past_due'], // 未使用也可以支付；支付失败进宽限期
  trialing: ['active', 'expired'], // 试用转化 / 试用到期
  active: ['past_due', 'canceled', 'expired'], // 续费失败 / 取消 / 期末取消到期
  past_due: ['active', 'expired'], // 宽限期补缴 / 期满
  canceled: ['active', 'expired'], // period_end 取消保留至期末， 到期转 expired
  expired: ['active', 'past_due'], // 终态， 一切回跳非法
};

/** 非法迁移抛 409；事件表五新行由调用方事物回滚保证 */
export function assertTransition(from: SubStatus, to: SubStatus): void {
  if (!SUBSCRIPTION_TRANSITIONS[from].includes(to)) {
    throw new HttpException(
      {
        code: ERROR_CODES.SUBSCRIPTION_STATE_INVALID,
        message: '订阅状态已变更，请刷新后重试',
      },
      409,
    );
  }
}
