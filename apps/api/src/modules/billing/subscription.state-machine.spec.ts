import { SUB_STATUSES, type SubStatus } from '@saas/shared';
import { describe, expect, it } from 'vitest';
import { assertTransition, SUBSCRIPTION_TRANSITIONS } from './subscription.state-machine.ts';

describe('订阅状态机迁移表', () => {
  it('36 组合矩阵：合法边放行、非法边抛 SUBSCRIPTION_STATE_INVALID', () => {
    for (const from of SUB_STATUSES) {
      for (const to of SUB_STATUSES) {
        if (SUBSCRIPTION_TRANSITIONS[from].includes(to)) {
          expect(() => assertTransition(from, to)).not.toThrow();
        } else {
          expect(() => assertTransition(from as SubStatus, to as SubStatus)).toThrowError();
        }
      }
    }
  });

  it('expired 只能重新订阅（active/past_due）；canceled→expired 边存在（期末取消到期）', () => {
    // expired 非死终态：过期后重新订阅必须可达，否则用户永远无法再次付费
    expect(SUBSCRIPTION_TRANSITIONS.expired).toEqual(['active', 'past_due']);
    expect(SUBSCRIPTION_TRANSITIONS.canceled).toContain('expired');
  });

  it('无任何状态能回到 none（状态机单向性的最低保障）', () => {
    const backToNone = SUB_STATUSES.filter((s) => SUBSCRIPTION_TRANSITIONS[s].includes('none'));
    expect(backToNone).toHaveLength(0);
  });
});
