import { describe, expect, it } from 'vitest';
import {
  buildCatalog,
  canonicalLeafName,
  findLeaf,
  leafTypeIds,
  normalizeAreas,
  normalizeLeafQuery,
  parseCmsCategories,
  parseYear,
  sortAreas,
  toLibraryItem,
} from './cms-library';

/** 量子 / 非凡一系的分类树（节选） */
const LZI = [
  { type_id: 1, type_pid: 0, type_name: '电影片' },
  { type_id: 6, type_pid: 1, type_name: '动作片' },
  { type_id: 7, type_pid: 1, type_name: '喜剧片' },
  { type_id: 20, type_pid: 1, type_name: '记录片' },
  { type_id: 34, type_pid: 1, type_name: '伦理片' },
  { type_id: 2, type_pid: 0, type_name: '连续剧' },
  { type_id: 13, type_pid: 2, type_name: '国产剧' },
  { type_id: 4, type_pid: 0, type_name: '动漫片' },
  { type_id: 29, type_pid: 4, type_name: '国产动漫' },
  { type_id: 36, type_pid: 0, type_name: '体育' },
  { type_id: 37, type_pid: 36, type_name: '足球' },
];

/** 暴风一系：同一分类名，type_id 完全不同 */
const BFZY = [
  { type_id: 20, type_pid: 0, type_name: '电影片' },
  { type_id: 21, type_pid: 20, type_name: '动作片' },
  { type_id: 28, type_pid: 20, type_name: '纪录片' },
  { type_id: 29, type_pid: 20, type_name: '理论片' },
  { type_id: 30, type_pid: 0, type_name: '连续剧' },
  { type_id: 31, type_pid: 30, type_name: '国产剧' },
  { type_id: 50, type_pid: 20, type_name: '动画片' },
];

describe('parseCmsCategories', () => {
  it('解析 ac=list 的 class 数组，丢弃非法项与重复 id', () => {
    const cats = parseCmsCategories({
      class: [
        { type_id: '6', type_pid: '1', type_name: ' 动作片 ' },
        { type_id: 6, type_pid: 1, type_name: '重复' },
        { type_id: 0, type_pid: 1, type_name: '非法' },
        { type_id: 7, type_name: '没有父级' },
        null,
      ],
    });
    expect(cats).toEqual([
      { typeId: 6, parentId: 1, name: '动作片' },
      { typeId: 7, parentId: 0, name: '没有父级' },
    ]);
  });

  it('非对象输入返回空数组', () => {
    expect(parseCmsCategories(null)).toEqual([]);
    expect(parseCmsCategories('x')).toEqual([]);
    expect(parseCmsCategories({ class: 'x' })).toEqual([]);
  });
});

describe('buildCatalog', () => {
  const catalog = buildCatalog(
    [
      { sourceKey: 'lzi', categories: parseCmsCategories({ class: LZI }) },
      { sourceKey: 'bfzy', categories: parseCmsCategories({ class: BFZY }) },
    ],
    true
  );

  it('按分类名跨源对齐，记录每个源的 type_id；父节点只当分组', () => {
    const action = findLeaf(catalog, '动作片');
    expect(action?.typeIds).toEqual([
      { sourceKey: 'lzi', typeId: 6 },
      { sourceKey: 'bfzy', typeId: 21 },
    ]);
    expect(findLeaf(catalog, '电影片')).toBeUndefined();
    expect(findLeaf(catalog, '足球')).toBeDefined();
  });

  it('分组顺序固定，成人分类按设置过滤', () => {
    expect(catalog.map((g) => g.key)).toEqual(['movie', 'tv', 'anime', 'other']);
    expect(catalog.map((g) => g.name)).toEqual(['电影', '剧集', '动漫', '其他']);
    expect(findLeaf(catalog, '伦理片')).toBeUndefined();
    const unfiltered = buildCatalog([{ sourceKey: 'lzi', categories: parseCmsCategories({ class: LZI }) }], false);
    expect(findLeaf(unfiltered, '伦理片')?.typeIds).toEqual([{ sourceKey: 'lzi', typeId: 34 }]);
  });

  it('别名分类合并成一个叶子（记录片 / 纪录片、理论片 / 伦理片）', () => {
    const doc = findLeaf(catalog, '纪录片');
    expect(doc?.typeIds).toEqual([
      { sourceKey: 'lzi', typeId: 20 },
      { sourceKey: 'bfzy', typeId: 28 },
    ]);
    expect(canonicalLeafName('理论片')).toBe('伦理片');
    expect(canonicalLeafName('动作片')).toBe('动作片');
  });

  it('叶子顺序：常见分类在前', () => {
    const movie = catalog[0];
    expect(movie.leaves.map((l) => l.name).slice(0, 4)).toEqual(['动作片', '喜剧片', '纪录片', '动画片']);
  });

  it('空输入返回空目录', () => {
    expect(buildCatalog([], true)).toEqual([]);
    expect(buildCatalog([{ sourceKey: 'a', categories: [] }], true)).toEqual([]);
  });
});

describe('leafTypeIds', () => {
  it('单源分类树里叶子分类的 id，父节点不算', () => {
    const cats = parseCmsCategories({ class: LZI });
    expect(leafTypeIds(cats, '动作片')).toEqual([6]);
    expect(leafTypeIds(cats, '电影片')).toEqual([]);
    expect(leafTypeIds(cats, '伦理片')).toEqual([34]);
    expect(leafTypeIds(cats, '不存在的分类')).toEqual([]);
  });
});

describe('normalizeLeafQuery', () => {
  it('trim、别名、限制长度；空值返回 undefined', () => {
    expect(normalizeLeafQuery(' 理论片 ')).toBe('伦理片');
    expect(normalizeLeafQuery('')).toBeUndefined();
    expect(normalizeLeafQuery(undefined)).toBeUndefined();
    expect(normalizeLeafQuery(42)).toBeUndefined();
    expect(normalizeLeafQuery('x'.repeat(100))).toHaveLength(30);
  });
});

describe('条目字段归一化', () => {
  it('地区：多分隔符、别名归并、去重', () => {
    expect(normalizeAreas('中国香港 / 中国大陆')).toEqual(['中国香港', '中国大陆']);
    expect(normalizeAreas('大陆,香港、台湾')).toEqual(['中国大陆', '中国香港', '中国台湾']);
    expect(normalizeAreas('美国/美国')).toEqual(['美国']);
    expect(normalizeAreas('')).toEqual([]);
    expect(normalizeAreas(undefined)).toEqual([]);
    // 「其它/其他」当筛选项没有意义，直接丢掉；引号、内部空白这类脏字符要清掉
    expect(normalizeAreas('其它 / 其他')).toEqual([]);
    expect(normalizeAreas('法国 "')).toEqual(['法国']);
    expect(normalizeAreas('中国 香港')).toEqual(['中国香港']);
  });

  it('年份：取 4 位数字，范围外为 null', () => {
    expect(parseYear('2026')).toBe(2026);
    expect(parseYear('2001')).toBe(2001);
    expect(parseYear('2019-2020')).toBe(2019);
    expect(parseYear('未知')).toBeNull();
    expect(parseYear('1899')).toBeNull();
    expect(parseYear(undefined)).toBeNull();
  });

  it('toLibraryItem 补齐筛选字段', () => {
    const item = toLibraryItem({
      sourceKey: 'lzi',
      sourceName: '量子',
      vodId: '1',
      name: '流浪地球',
      area: '中国大陆',
      year: '2019',
      classTags: ['科幻', '灾难'],
    });
    expect(item.areas).toEqual(['中国大陆']);
    expect(item.yearNum).toBe(2019);
    expect(item.classTags).toEqual(['科幻', '灾难']);
    expect(toLibraryItem({ sourceKey: 'a', sourceName: 'a', vodId: '1', name: 'x' }).classTags).toEqual([]);
  });

  it('地区排序：常见地区在前，其余按数量', () => {
    const sorted = sortAreas(['阿根廷', '美国', '中国大陆', '阿根廷', '冰岛'], (a) => (a === '阿根廷' ? 2 : 1));
    expect(sorted.slice(0, 2)).toEqual(['中国大陆', '美国']);
    expect(sorted[2]).toBe('阿根廷');
    expect(sorted.at(-1)).toBe('冰岛');
  });
});
