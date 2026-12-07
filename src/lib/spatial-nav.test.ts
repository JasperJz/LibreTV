import { describe, expect, it } from 'vitest';
import { pickFirst, pickNext, type Box, type Candidate } from './spatial-nav';

function box(left: number, top: number, right: number, bottom: number): Box {
  return { left, top, right, bottom };
}

function cand(id: string, b: Box, order: number): Candidate<string> {
  return { item: id, box: b, order };
}

const VIEWPORT = box(0, 0, 1280, 720);

describe('pickNext：按方向选下一个焦点', () => {
  // 一行三个按钮 + 下面一行两个按钮
  const A = cand('a', box(100, 100, 200, 140), 0);
  const B = cand('b', box(220, 100, 320, 140), 1);
  const C = cand('c', box(340, 100, 440, 140), 2);
  const D = cand('d', box(100, 200, 200, 240), 3);
  const E = cand('e', box(300, 200, 400, 240), 4);
  const all = [A, B, C, D, E];

  it('右：取右边最近的一个；最右边没有更右的就不动', () => {
    expect(pickNext(all, A.box, 'right')?.item).toBe('b');
    expect(pickNext(all, B.box, 'right')?.item).toBe('c');
    expect(pickNext(all, C.box, 'right')).toBeNull();
  });

  it('左：取左边最近的一个', () => {
    expect(pickNext(all, C.box, 'left')?.item).toBe('b');
    expect(pickNext(all, A.box, 'left')).toBeNull();
  });

  it('下：正对的最优；错开的按距离扣分', () => {
    expect(pickNext(all, A.box, 'down')?.item).toBe('d');
    expect(pickNext(all, B.box, 'down')?.item).toBe('e');
  });

  it('正交方向更对齐的候选优先于主轴距离略近但错位大的', () => {
    // 焦点在 (100-200,100-140)。正下方 110px 处是 d（完全对齐）；右下方 20px 处是 x（错位 180px）
    const d = cand('d', box(100, 250, 200, 290), 0);
    const x = cand('x', box(280, 160, 380, 200), 1);
    expect(pickNext([x, d], box(100, 100, 200, 140), 'down')?.item).toBe('d');
  });

  it('与焦点几乎重合的元素（外层卡片 / 内层按钮）不算目标', () => {
    const outer = cand('outer', box(98, 98, 202, 142), 0);
    const next = cand('next', box(220, 100, 320, 140), 1);
    expect(pickNext([outer, next], box(100, 100, 200, 140), 'right')?.item).toBe('next');
  });

  it('最下排再往下没有目标；分数相同取文档顺序靠前的', () => {
    expect(pickNext(all, E.box, 'down')).toBeNull();
    expect(pickNext(all, D.box, 'up')?.item).toBe('a');
    expect(pickNext(all, E.box, 'up')?.item).toBe('c');
    const first = cand('first', box(300, 100, 400, 140), 0);
    const second = cand('second', box(300, 100, 400, 140), 1);
    expect(pickNext([second, first], A.box, 'right')?.item).toBe('first');
  });
});

describe('pickFirst：进页面自动聚焦', () => {
  it('优先视口内、标记了偏好的元素', () => {
    const plain = cand('plain', box(10, 10, 110, 50), 0);
    const preferred = cand('preferred', box(300, 10, 400, 50), 1);
    expect(pickFirst([plain, preferred], VIEWPORT, (id) => id === 'preferred')?.item).toBe('preferred');
  });

  it('没有偏好时取视口内最靠左上角的；视口外的不算', () => {
    const offscreen = cand('off', box(0, 2000, 100, 2040), 0);
    const right = cand('right', box(600, 300, 700, 340), 1);
    const topLeft = cand('tl', box(50, 300, 150, 340), 2);
    expect(pickFirst([offscreen, right, topLeft], VIEWPORT)?.item).toBe('tl');
  });

  it('视口里没有可聚焦元素时取离视口最近的', () => {
    const far = cand('far', box(0, 3000, 100, 3040), 0);
    const near = cand('near', box(0, 800, 100, 840), 1);
    expect(pickFirst([far, near], VIEWPORT)?.item).toBe('near');
    expect(pickFirst([], VIEWPORT)).toBeNull();
  });
});
