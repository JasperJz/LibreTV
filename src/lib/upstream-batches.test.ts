import { describe, expect, it } from 'vitest';
import {
  adaptiveSearchPages,
  groupHasNext,
  hasMoreLibraryBatches,
  hasMoreRowBatches,
  libraryBatchPages,
  planBatch,
} from './upstream-batches';

describe('planBatch', () => {
  it('源不超过一组：全部都在第 0 组，深度随批数增加', () => {
    const sources = ['a', 'b', 'c'];
    expect(planBatch(sources, 0, 6)).toEqual({ subset: ['a', 'b', 'c'], groupIndex: 0, groupCount: 1, depth: 0 });
    expect(planBatch(sources, 3, 6)).toEqual({ subset: ['a', 'b', 'c'], groupIndex: 0, groupCount: 1, depth: 3 });
  });

  it('源多时跨步分组：第 0 批取偶数位、第 1 批取奇数位，第 2 批回到第一组且深度 +1', () => {
    const sources = Array.from({ length: 10 }, (_, i) => i);
    const b0 = planBatch(sources, 0, 6);
    expect(b0.groupCount).toBe(2);
    expect(b0.subset).toEqual([0, 2, 4, 6, 8]);
    expect(b0.depth).toBe(0);
    const b1 = planBatch(sources, 1, 6);
    expect(b1.subset).toEqual([1, 3, 5, 7, 9]);
    expect(b1.depth).toBe(0);
    const b2 = planBatch(sources, 2, 6);
    expect(b2.subset).toEqual([0, 2, 4, 6, 8]);
    expect(b2.depth).toBe(1);
    expect(b2.groupIndex).toBe(0);
  });

  it('非法批数 / 组大小按 0 / 1 处理', () => {
    expect(planBatch(['a', 'b'], -3, 1).subset).toEqual(['a']);
    expect(planBatch(['a', 'b'], Number.NaN, 1).groupIndex).toBe(0);
    expect(planBatch(['a', 'b'], 0, 0).groupCount).toBe(2);
    expect(planBatch([], 5, 6)).toEqual({ subset: [], groupIndex: 0, groupCount: 1, depth: 5 });
  });

  it('groupHasNext：组内任一源没到底就算没到底', () => {
    expect(groupHasNext([false, true])).toBe(true);
    expect(groupHasNext([false, false])).toBe(false);
    expect(groupHasNext([])).toBe(false);
  });
});

describe('hasMoreRowBatches / hasMoreLibraryBatches', () => {
  it('还有没到底的组 → 继续换组', () => {
    expect(hasMoreRowBatches(0, 2, 3, false, 0, 5, 1)).toBe(true);
    expect(hasMoreLibraryBatches(0, 2, 200, false, 0, 100, 1)).toBe(true);
  });

  it('所有组都到底且本批没有失败 → 停', () => {
    expect(hasMoreRowBatches(1, 1, 3, false, 0, 5, 0)).toBe(false);
    expect(hasMoreLibraryBatches(3, 2, 200, false, 0, 100, 0)).toBe(false);
  });

  it('全部失败且没有任何内容 → 停（不让客户端一批批空转）；有内容且有失败 → 再试一批', () => {
    expect(hasMoreRowBatches(0, 1, 3, false, 3, 0, 0)).toBe(false);
    expect(hasMoreRowBatches(0, 1, 3, false, 2, 10, 0)).toBe(true);
    expect(hasMoreLibraryBatches(0, 1, 200, false, 3, 0, 0)).toBe(false);
    expect(hasMoreLibraryBatches(0, 1, 200, false, 2, 10, 0)).toBe(true);
  });

  it('到达批次上限 → 停', () => {
    expect(hasMoreRowBatches(5, 2, 3, true, 0, 5, 2)).toBe(false);
    expect(hasMoreLibraryBatches(399, 2, 200, true, 0, 5, 2)).toBe(false);
  });

  it('libraryBatchPages：深度 d 对应页码 d*2+1 与 d*2+2', () => {
    expect(libraryBatchPages(0, 2)).toEqual([1, 2]);
    expect(libraryBatchPages(2, 2)).toEqual([5, 6]);
  });
});

describe('adaptiveSearchPages', () => {
  it('显式配置优先；否则按源数收紧', () => {
    expect(adaptiveSearchPages(30, 4, '4')).toBe(4);
    expect(adaptiveSearchPages(30, 5, '0')).toBe(5); // 非法值 → 回到 5
    expect(adaptiveSearchPages(6, 5, undefined)).toBe(5);
    expect(adaptiveSearchPages(8, 5, '')).toBe(5);
    expect(adaptiveSearchPages(12, 5, undefined)).toBe(3);
    expect(adaptiveSearchPages(19, 5, undefined)).toBe(3); // 19 个源仍在 3 页
    expect(adaptiveSearchPages(25, 5, undefined)).toBe(2);
    expect(adaptiveSearchPages(30, 2, undefined)).toBe(2); // 不超过配置上限
  });
});
