import { describe, expect, it } from 'vitest';
import { daysLeft, formatBytes, formatCents, usagePercent } from './billing-view';

describe('billing-view 纯函数', () => {
  it('formatCents：分转元保留两位', () => {
    expect(formatCents(2900)).toBe('¥29.00');
    expect(formatCents(0)).toBe('¥0.00');
    expect(formatCents(1)).toBe('¥0.01');
  });
  it('formatBytes：1024 进制逐级换算', () => {
    expect(formatBytes(512)).toBe('512 B');
    expect(formatBytes(1024)).toBe('1.0 KB');
    expect(formatBytes(5 * 1024 * 1024)).toBe('5.0 MB');
    expect(formatBytes(2 * 1024 ** 3)).toBe('2.0 GB');
  });
  it('daysLeft：向上取整且不为负', () => {
    const now = new Date('2026-12-22T00:00:00Z').getTime();
    expect(daysLeft('2026-12-23T00:00:01Z', now)).toBe(2);
    expect(daysLeft('2026-12-22T00:00:00Z', now)).toBe(0);
    expect(daysLeft('2026-12-01T00:00:00Z', now)).toBe(0);
  });
  it('usagePercent：超用封顶 100，limit=0 恒 0', () => {
    expect(usagePercent(15, 20)).toBe(75);
    expect(usagePercent(30, 20)).toBe(100);
    expect(usagePercent(1, 0)).toBe(0);
  });
});
