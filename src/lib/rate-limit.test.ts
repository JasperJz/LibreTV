import { beforeEach, describe, expect, it } from 'vitest';
import { hitRateLimit, resetRateLimits, sweepRateLimits } from './rate-limit';

describe('hitRateLimit', () => {
  beforeEach(() => resetRateLimits());

  it('窗口内前 max 次放行，之后拒绝且不再计数；窗口过期后重新开始', () => {
    const t0 = 1_000_000;
    expect(hitRateLimit('ip:1', 3, 60_000, t0)).toBe(true);
    expect(hitRateLimit('ip:1', 3, 60_000, t0 + 1)).toBe(true);
    expect(hitRateLimit('ip:1', 3, 60_000, t0 + 2)).toBe(true);
    expect(hitRateLimit('ip:1', 3, 60_000, t0 + 3)).toBe(false);
    expect(hitRateLimit('ip:1', 3, 60_000, t0 + 4)).toBe(false);
    // 窗口从第一次算起（不是滑动），60 秒后重置
    expect(hitRateLimit('ip:1', 3, 60_000, t0 + 60_001)).toBe(true);
  });

  it('不同 key 互不影响', () => {
    expect(hitRateLimit('a', 1, 60_000)).toBe(true);
    expect(hitRateLimit('b', 1, 60_000)).toBe(true);
    expect(hitRateLimit('a', 1, 60_000)).toBe(false);
  });

  it('sweepRateLimits 清掉过期桶并返回数量', () => {
    const t0 = 5_000_000;
    hitRateLimit('old', 5, 1_000, t0);
    hitRateLimit('fresh', 5, 1_000, t0 + 100);
    expect(sweepRateLimits(t0 + 500)).toBe(0);
    expect(sweepRateLimits(t0 + 1_001)).toBe(1);
    // 已删除的不再重复计数
    expect(sweepRateLimits(t0 + 1_001)).toBe(0);
    expect(hitRateLimit('fresh', 5, 1_000, t0 + 1_001)).toBe(true);
  });
});
