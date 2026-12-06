import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearTaste, loadTaste, recentTasteTitles, recordTaste, topTasteTags } from './taste';

function installStorage() {
  const map = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => void map.set(k, v),
    removeItem: (k: string) => void map.delete(k),
  });
  return map;
}

describe('taste profile', () => {
  beforeEach(() => installStorage());
  afterEach(() => vi.unstubAllGlobals());

  it('空档案', () => {
    expect(loadTaste()).toEqual({ tags: {}, recent: [] });
    expect(topTasteTags()).toEqual([]);
    expect(recentTasteTitles()).toEqual([]);
  });

  it('坏掉的存储当作空档案', () => {
    localStorage.setItem('libretv-taste', '{not json');
    expect(loadTaste()).toEqual({ tags: {}, recent: [] });
    localStorage.setItem('libretv-taste', JSON.stringify({ tags: 'x', recent: 'y' }));
    expect(loadTaste()).toEqual({ tags: {}, recent: [] });
  });

  it('记录类型与片名，片名去重并最新在前', () => {
    recordTaste({ title: '流浪地球', typeName: '科幻片' });
    recordTaste({ title: '流浪地球2', typeName: '科幻片' });
    recordTaste({ title: '流浪地球', typeName: '科幻片' });
    const profile = loadTaste();
    expect(profile.tags['科幻片'].count).toBe(3);
    expect(recentTasteTitles(profile)).toEqual(['流浪地球', '流浪地球2']);
  });

  it('权重按次数排序，忽略没有欣赏偏好的分类', () => {
    recordTaste({ title: 'a', typeName: '国产剧' });
    recordTaste({ title: 'b', typeName: '国产剧' });
    recordTaste({ title: 'c', typeName: '预告片' });
    recordTaste({ title: 'd', typeName: '电影解说' });
    expect(topTasteTags(loadTaste()).map((t) => t.tag)).toEqual(['国产剧']);
  });

  it('过期类型权重衰减', () => {
    const now = Date.now();
    const profile = {
      tags: {
        // 两次，但 60 天前
        老剧: { count: 2, at: now - 60 * 24 * 3600 * 1000 },
        // 一次，刚刚
        新剧: { count: 1, at: now },
      },
      recent: [],
    };
    const tags = topTasteTags(profile);
    expect(tags[0].tag).toBe('新剧');
    expect(tags[1].tag).toBe('老剧');
  });

  it('没有片名不记录；清空', () => {
    recordTaste({ title: '  ', typeName: '科幻片' });
    expect(loadTaste()).toEqual({ tags: {}, recent: [] });
    recordTaste({ title: 'x', typeName: '科幻片' });
    clearTaste();
    expect(loadTaste()).toEqual({ tags: {}, recent: [] });
  });

  it('存储不可用时静默', () => {
    vi.stubGlobal('localStorage', {
      getItem: () => {
        throw new Error('denied');
      },
      setItem: () => {
        throw new Error('denied');
      },
      removeItem: () => {
        throw new Error('denied');
      },
    });
    expect(loadTaste()).toEqual({ tags: {}, recent: [] });
    expect(() => recordTaste({ title: 'x' })).not.toThrow();
    expect(() => clearTaste()).not.toThrow();
  });
});
