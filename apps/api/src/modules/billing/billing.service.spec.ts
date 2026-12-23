import { describe, expect, it } from 'vitest';
import { resolveIdemConflict } from './billing.service.ts';

const base = { requestHash: 'h1', status: 'processing', updatedAt: new Date(0) };

describe('幂等占位冲突决策', () => {
  it('同键同体 + completed → replay（回放首者快照）', () => {
    expect(resolveIdemConflict({ ...base, status: 'completed' }, 'h1', 1000)).toBe('replay');
  });
  it('同键不同体 → conflict（请求体漂移，人工介入）', () => {
    expect(resolveIdemConflict(base, 'h2', 1000)).toBe('conflict');
  });
  it('同键同体处理中且未超 5 分钟 → conflict（并发在途）', () => {
    expect(resolveIdemConflict(base, 'h1', 4 * 60_000)).toBe('conflict');
  });
  it('同键同体挂起超 5 分钟 / failed → reset（重占位重试）', () => {
    expect(resolveIdemConflict(base, 'h1', 6 * 60_000)).toBe('reset');
    expect(resolveIdemConflict({ ...base, status: 'failed' }, 'h1', 1000)).toBe('reset');
  });
});
