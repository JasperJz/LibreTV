import { describe, expect, it } from 'vitest';
import {
  analyzeQuery,
  normalizeQueryText,
  rankResults,
  scoreRelevance,
  similarity,
  splitEnglishSeason,
  splitSeasonSuffix,
  stripAnnotations,
  toHalfWidth,
  toSimplified,
} from './fuzzy-search';

const info = (wd: string) => analyzeQuery(wd);

describe('文本归一化', () => {
  it('全角转半角', () => {
    expect(toHalfWidth('Ｉｎｃｅｐｔｉｏｎ')).toBe('Inception');
    expect(toHalfWidth('流浪\u3000地球')).toBe('流浪 地球');
  });

  it('常用繁体字转简体', () => {
    expect(toSimplified('復仇者聯盟')).toBe('复仇者联盟');
    expect(toSimplified('流浪地球')).toBe('流浪地球');
  });

  it('归一化：去空白标点、小写、繁→简、全角→半角', () => {
    expect(normalizeQueryText('ＬＩＵ 流浪 Earth：終局之戰！')).toBe('liu流浪earth终局之战');
    expect(normalizeQueryText('liu lang')).toBe('liulang');
  });

  it('去掉方括号 / 圆括号附注', () => {
    expect(stripAnnotations('流浪地球[电影解说]')).toBe('流浪地球');
    expect(stripAnnotations('Inception (2010)')).toBe('Inception');
    expect(stripAnnotations('流浪地球2')).toBe('流浪地球2');
  });
});

describe('季名拆分', () => {
  it('中文季名', () => {
    expect(splitSeasonSuffix('流浪地球第二季')).toEqual({ base: '流浪地球', season: 2, explicit: true });
    expect(splitSeasonSuffix('庆余年第三季粤语')).toEqual({ base: '庆余年', season: 3, explicit: true });
    expect(splitSeasonSuffix('凡人修仙传第一部')).toEqual({ base: '凡人修仙传', season: 1, explicit: true });
  });

  it('末尾裸数字只在不以数字结尾的基础片名后拆', () => {
    expect(splitSeasonSuffix('流浪地球2')).toEqual({ base: '流浪地球', season: 2, explicit: false });
    expect(splitSeasonSuffix('2012')).toBeUndefined();
    expect(splitSeasonSuffix('疯狂动物城2')).toEqual({ base: '疯狂动物城', season: 2, explicit: false });
  });

  it('英文 Season N / S2', () => {
    expect(splitEnglishSeason('Frieren Season 2')).toEqual({ base: 'frieren', season: 2, explicit: true });
    expect(splitEnglishSeason('The Bear s3')).toEqual({ base: 'thebear', season: 3, explicit: true });
    expect(splitEnglishSeason('Inception')).toBeUndefined();
  });
});

describe('查询分析', () => {
  it('带季名的中文查询会追加去季名的变体', () => {
    const q = info('流浪地球第二季');
    expect(q.season).toBe(2);
    expect(q.explicit).toBe(true);
    expect(q.base).toBe('流浪地球');
    expect(q.variants).toEqual(['流浪地球第二季', '流浪地球']);
    expect(q.latin).toBe(false);
  });

  it('英文查询：去空格变体能命中 vod_en 拼音', () => {
    const q = info('liu lang');
    expect(q.latin).toBe(true);
    expect(q.variants).toEqual(['liu lang', 'liulang']);
    expect(info('Inception').variants).toEqual(['Inception']);
  });

  it('带括号附注的查询会追再去附注的变体，变体最多 3 个', () => {
    const q = info('流浪地球[电影解说] 第二季');
    expect(q.variants.length).toBeLessThanOrEqual(3);
    expect(q.variants[0]).toBe('流浪地球[电影解说] 第二季');
  });

  it('空白查询', () => {
    expect(info('   ').variants).toEqual([]);
    expect(rankResults([{ name: 'x' }], '   ')).toHaveLength(1);
  });
});

describe('相关度打分', () => {
  it('完全一致', () => {
    expect(scoreRelevance('流浪地球', info('流浪地球'))).toEqual({ score: 100, reason: 'exact' });
    expect(scoreRelevance('流浪地球：特别版', info('流浪地球'))).toEqual({ score: 80, reason: 'prefix' });
  });

  it('查询带季名：同季同基础片名最高，同系列其他季次之，无关丢弃', () => {
    const q = info('流浪地球第二季');
    expect(scoreRelevance('流浪地球2', q)).toEqual({ score: 95, reason: 'season' });
    expect(scoreRelevance('流浪地球', q)).toEqual({ score: 70, reason: 'base' });
    expect(scoreRelevance('流浪地球3', q)).toEqual({ score: 55, reason: 'base' });
    expect(scoreRelevance('流浪者', q)).toBeNull();
  });

  it('查询不带季名：系列续集归为同系列，附注片名按前缀', () => {
    expect(scoreRelevance('流浪地球2', info('流浪地球'))).toEqual({ score: 88, reason: 'base' });
    expect(scoreRelevance('流浪地球[电影解说]', info('流浪地球'))).toEqual({ score: 80, reason: 'prefix' });
    expect(scoreRelevance('流浪地球3[预告片]', info('流浪地球'))).toEqual({ score: 88, reason: 'base' });
  });

  it('少字 / 错字的中文查询', () => {
    expect(scoreRelevance('流浪地球', info('流浪球'))).toEqual({ score: 50, reason: 'fuzzy' });
    expect(scoreRelevance('流浪地球', info('流浪地求'))).toEqual({ score: 30, reason: 'similar' });
    expect(scoreRelevance('流浪者', info('流浪球'))).toEqual({ score: 30, reason: 'similar' });
    expect(scoreRelevance('流浪者风云', info('流浪球'))).toBeNull();
  });

  it('英文：片名里直接含英文、vod_en 拼音、拼错也能命中', () => {
    expect(scoreRelevance('盗梦空间 Inception', info('inception'))).toEqual({ score: 75, reason: 'alias' });
    expect(scoreRelevance('流浪地球', info('liulangdiqiu'), 'liulangdiqiuzhidaxiazhanlang')).toEqual({
      score: 60,
      reason: 'pinyin',
    });
    expect(scoreRelevance('盗梦空间', info('insepsion'), 'daomengkongjianInceptiondianyingjieshuo')).toEqual({
      score: 45,
      reason: 'similar',
    });
    expect(scoreRelevance('盗梦空间', info('insepsion'))).toBeNull();
    expect(scoreRelevance('流浪地球', info('insepsion'), 'liulangdiqiu')).toBeNull();
  });

  it('多关键词', () => {
    expect(scoreRelevance('流浪地球2：再度启航', info('流浪地球 启航'))).toEqual({ score: 55, reason: 'tokens' });
  });
});

describe('rankResults', () => {
  const items = [
    { name: '流浪者' },
    { name: '流浪球' },
    { name: '流浪地球3[预告片]' },
    { name: '流浪地球[电影解说]' },
    { name: '流浪地球2' },
    { name: '流浪地球' },
  ];

  it('过滤无关结果并按相关度排序，附上命中原因', () => {
    const ranked = rankResults(items, '流浪地球');
    expect(ranked.map((r) => r.name)).toEqual([
      '流浪地球',
      '流浪地球3[预告片]',
      '流浪地球2',
      '流浪地球[电影解说]',
      '流浪球',
    ]);
    expect(ranked[0].matchReason).toBe('exact');
    expect(ranked[1].matchReason).toBe('base');
    expect(ranked[4].matchReason).toBe('similar');
  });

  it('带季名查询把本季排第一', () => {
    const ranked = rankResults([...items, { name: '流浪地球第二季' }], '流浪地球第二季');
    expect(ranked[0].name).toBe('流浪地球第二季');
    expect(ranked[1].name).toBe('流浪地球2');
    expect(ranked.at(-1)?.name).toBe('流浪球');
  });

  it('同分保持原顺序（稳定排序）', () => {
    const ranked = rankResults([{ name: '流浪地球B' }, { name: '流浪地球A' }], '流浪地球');
    expect(ranked.map((r) => r.name)).toEqual(['流浪地球B', '流浪地球A']);
  });

  it('similarity 基本性质', () => {
    expect(similarity('abc', 'abc')).toBe(1);
    expect(similarity('abc', 'abd')).toBeCloseTo(2 / 3);
    expect(similarity('', 'a')).toBe(0);
  });
});
