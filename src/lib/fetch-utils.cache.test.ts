import { afterEach, describe, expect, it } from 'vitest';
import { getCache, setCache } from './fetch-utils';

/**
 * 通用内存缓存：超限时淘汰最早写入的条目，而不是整体清空。
 * 背景：源多了以后搜索 / 片库 / 推荐行的结果条目很容易超过上限，整体清空会把长 TTL 的条目一起抹掉。
 */
describe('fetch-utils 内存缓存', () => {
  afterEach(() => {
    // 清理本测试写入的条目（上限淘汰本身也会清）
    for (let i = 0; i < 2000; i++) setCache(`cache-test:${i}`, null, 1);
  });

  it('超过上限后淘汰最早的条目，保留后面的', () => {
    const probe = 'cache-test:probe';
    setCache(probe, 'keep', 60_000);
    for (let i = 0; i < 1100; i++) setCache(`cache-test:fill:${i}`, i, 60_000);
    // 最早的 probe 被淘汰，最后写入的还在
    expect(getCache(probe)).toBeUndefined();
    expect(getCache('cache-test:fill:1099')).toBe(1099);
    expect(getCache('cache-test:fill:1000')).toBe(1000);
  });

  it('过期条目优先被清掉，未过期的不受影响', () => {
    const fresh = 'cache-test:fresh';
    setCache('cache-test:stale', 'old', -1);
    for (let i = 0; i < 1100; i++) setCache(`cache-test:fill2:${i}`, i, 60_000);
    setCache(fresh, 'new', 60_000);
    expect(getCache('cache-test:stale')).toBeUndefined();
    expect(getCache(fresh)).toBe('new');
  });
});
