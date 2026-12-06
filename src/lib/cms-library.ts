import type {
  CatalogGroup,
  CatalogGroupKey,
  CatalogLeaf,
  CmsCategory,
  LibraryItem,
  SearchResultItem,
} from './types';
import { isAdultContent } from './cms-parser';

/**
 * 片库的纯逻辑：采集站分类树解析、跨源目录合并、条目筛选字段归一化。
 *
 * 每个采集站（MacCMS10）的 class 树 type_id 各不相同（量子的「动作片」是 6，暴风的是 21），
 * 但分类名高度一致，所以跨源按「分类名」对齐：目录里每个叶子分类记录它在各源的 type_id，
 * 查询时按源下发。分组（电影/剧集/综艺/动漫/其他）按根节点名归类，保证跨源顺序稳定。
 */

export function parseCmsCategories(data: unknown): CmsCategory[] {
  const raw = Array.isArray(data) ? data : (data as { class?: unknown } | null)?.class;
  if (!Array.isArray(raw)) return [];
  const out: CmsCategory[] = [];
  const seen = new Set<number>();
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const typeId = Number(rec.type_id);
    const parentId = Number(rec.type_pid);
    const name = String(rec.type_name ?? '').trim();
    if (!Number.isFinite(typeId) || typeId <= 0 || !name || seen.has(typeId)) continue;
    seen.add(typeId);
    out.push({ typeId, parentId: Number.isFinite(parentId) && parentId > 0 ? parentId : 0, name });
  }
  return out;
}

export interface CatalogSource {
  sourceKey: string;
  categories: CmsCategory[];
}

const GROUP_ORDER: CatalogGroupKey[] = ['movie', 'tv', 'variety', 'anime', 'other'];

export const CATALOG_GROUP_NAMES: Record<CatalogGroupKey, string> = {
  movie: '电影',
  tv: '剧集',
  variety: '综艺',
  anime: '动漫',
  other: '其他',
};

/** 根节点名 → 分组（各源叫法略有差异，按关键词归并） */
function groupOfRoot(rootName: string): CatalogGroupKey {
  if (/电影/u.test(rootName)) return 'movie';
  if (/剧/u.test(rootName)) return 'tv';
  if (/综艺/u.test(rootName)) return 'variety';
  if (/动漫|动画|番剧/u.test(rootName)) return 'anime';
  return 'other';
}

/** 叶子分类别名：不同源写法不同但含义相同 */
const LEAF_ALIASES: Record<string, string> = {
  记录片: '纪录片',
  理论片: '伦理片',
};

export function canonicalLeafName(name: string): string {
  const trimmed = name.trim();
  return LEAF_ALIASES[trimmed] ?? trimmed;
}

/** 请求里的分类名归一化：trim + 别名 + 长度上限；空串返回 undefined */
export function normalizeLeafQuery(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const name = canonicalLeafName(value.slice(0, 30));
  return name || undefined;
}

/** 叶子分类的展示顺序：常见分类在前，其余按拥有该分类的源数量、再按名字 */
const LEAF_ORDER = [
  '动作片', '喜剧片', '爱情片', '科幻片', '恐怖片', '剧情片', '战争片', '悬疑片', '惊悚片', '纪录片', '动画片', '预告片',
  '国产剧', '香港剧', '台湾剧', '韩国剧', '日本剧', '欧美剧', '海外剧', '泰国剧',
  '大陆综艺', '港台综艺', '日韩综艺', '欧美综艺',
  '国产动漫', '日韩动漫', '欧美动漫', '港台动漫', '海外动漫',
  '电影解说', '短剧', '体育', '足球', '篮球',
];

function findRoot(cat: CmsCategory, byId: Map<number, CmsCategory>): CmsCategory {
  let current = cat;
  for (let hop = 0; hop < 10; hop += 1) {
    const parent = current.parentId > 0 ? byId.get(current.parentId) : undefined;
    if (!parent || parent.typeId === current.typeId) return current;
    current = parent;
  }
  return current;
}

/**
 * 把各源的分类树合并成片库目录。
 * 有子节点的分类只当分组、不作为叶子（采集站 `t=<父id>` 只返回直接挂在该 id 下的条目，不含子类）。
 * 开启成人过滤时，叶子名命中成人关键词的分类不进目录。
 */
export function buildCatalog(sources: CatalogSource[], filterAdult: boolean): CatalogGroup[] {
  const leaves = new Map<CatalogGroupKey, Map<string, CatalogLeaf>>();
  const ownerCount = new Map<string, number>();
  for (const { sourceKey, categories } of sources) {
    if (!categories.length) continue;
    const byId = new Map<number, CmsCategory>();
    for (const cat of categories) byId.set(cat.typeId, cat);
    const parentIds = new Set<number>();
    for (const cat of categories) if (cat.parentId > 0) parentIds.add(cat.parentId);
    const processed = new Set<string>();
    for (const cat of categories) {
      if (parentIds.has(cat.typeId)) continue;
      const leafName = canonicalLeafName(cat.name);
      if (!leafName || (filterAdult && isAdultContent(leafName))) continue;
      const groupKey = groupOfRoot(findRoot(cat, byId).name);
      const dedupeKey = `${groupKey}\u0000${leafName}`;
      if (processed.has(dedupeKey)) continue;
      processed.add(dedupeKey);
      let group = leaves.get(groupKey);
      if (!group) {
        group = new Map<string, CatalogLeaf>();
        leaves.set(groupKey, group);
      }
      const leaf = group.get(leafName) ?? { name: leafName, typeIds: [] };
      leaf.typeIds.push({ sourceKey, typeId: cat.typeId });
      group.set(leafName, leaf);
      ownerCount.set(`${groupKey}\u0000${leafName}`, (ownerCount.get(`${groupKey}\u0000${leafName}`) ?? 0) + 1);
    }
  }

  return GROUP_ORDER.map((key) => {
    const group = leaves.get(key);
    if (!group) return null;
    const sorted = [...group.values()].sort((a, b) => {
      const ia = LEAF_ORDER.indexOf(a.name);
      const ib = LEAF_ORDER.indexOf(b.name);
      if (ia !== ib) return (ia === -1 ? 999 : ia) - (ib === -1 ? 999 : ib);
      const owners = (ownerCount.get(`${key}\u0000${b.name}`) ?? 0) - (ownerCount.get(`${key}\u0000${a.name}`) ?? 0);
      if (owners !== 0) return owners;
      return a.name.localeCompare(b.name, 'zh-Hans-CN');
    });
    return { key, name: CATALOG_GROUP_NAMES[key], leaves: sorted } satisfies CatalogGroup;
  }).filter((g): g is CatalogGroup => g !== null);
}

/** 从目录里找叶子分类；返回它在各源的 type_id 映射 */
export function findLeaf(catalog: CatalogGroup[], leafName: string): CatalogLeaf | undefined {
  for (const group of catalog) {
    const leaf = group.leaves.find((l) => l.name === leafName);
    if (leaf) return leaf;
  }
  return undefined;
}

/** 单源分类树里，名为 leafName 的叶子分类的 type_id（有子节点的分类不算叶子） */
export function leafTypeIds(categories: CmsCategory[], leafName: string): number[] {
  const canonical = canonicalLeafName(leafName);
  if (!canonical) return [];
  const parentIds = new Set<number>();
  for (const cat of categories) if (cat.parentId > 0) parentIds.add(cat.parentId);
  return categories
    .filter((cat) => !parentIds.has(cat.typeId) && canonicalLeafName(cat.name) === canonical)
    .map((cat) => cat.typeId);
}

// ---------------------------------------------------------------------------
// 条目字段归一化（地区 / 年份 / 标签）
// ---------------------------------------------------------------------------

/** 地区别名：各源写法不一（大陆 / 内地 / 中国大陆），归并后再做筛选项 */
const AREA_ALIASES: Record<string, string> = {
  大陆: '中国大陆',
  内地: '中国大陆',
  中国: '中国大陆',
  国内: '中国大陆',
  香港: '中国香港',
  台湾: '中国台湾',
  欧美: '欧美',
  美国: '美国',
  韩国: '韩国',
  日本: '日本',
  泰国: '泰国',
  英国: '英国',
  法国: '法国',
  印度: '印度',
  俄罗斯: '俄罗斯',
  加拿大: '加拿大',
  西班牙: '西班牙',
  德国: '德国',
  意大利: '意大利',
  澳大利亚: '澳大利亚',
  新加坡: '新加坡',
  马来西亚: '马来西亚',
  越南: '越南',
  菲律宾: '菲律宾',
  印尼: '印度尼西亚',
  土耳其: '土耳其',
  其它: '其他',
  其它地区: '其他',
};

export function normalizeAreas(area: string | undefined): string[] {
  if (!area) return [];
  const out: string[] = [];
  for (const part of area.split(/[/,，、|;；]+/u)) {
    // 去掉引号、内部空白等脏字符（源站偶有「法国 "」「中国 香港」这类写法）
    const raw = part
      .replace(/[\s"'“”‘’『』「」《》[\]()（）]/gu, '')
      .trim();
    if (!raw || raw === '其它' || raw === '其他') continue;
    const mapped = AREA_ALIASES[raw] ?? raw;
    if (!out.includes(mapped)) out.push(mapped);
  }
  return out;
}

export function parseYear(year: string | undefined): number | null {
  if (!year) return null;
  const m = year.match(/\d{4}/u);
  if (!m) return null;
  const n = Number(m[0]);
  return n >= 1900 && n <= 2100 ? n : null;
}

/** 搜索结果 → 片库条目（补上筛选用字段） */
export function toLibraryItem(item: SearchResultItem): LibraryItem {
  return {
    ...item,
    classTags: item.classTags ?? [],
    areas: normalizeAreas(item.area),
    yearNum: parseYear(item.year),
  };
}

/** 地区/年份筛选项的展示顺序：常见的在前，其余按出现次数 */
export const COMMON_AREAS = [
  '中国大陆', '中国香港', '中国台湾', '美国', '韩国', '日本', '英国', '法国', '泰国', '印度', '欧美',
];

export function sortAreas(areas: Iterable<string>, countOf: (area: string) => number): string[] {
  return [...new Set(areas)].sort((a, b) => {
    const ia = COMMON_AREAS.indexOf(a);
    const ib = COMMON_AREAS.indexOf(b);
    if (ia !== ib) return (ia === -1 ? 999 : ia) - (ib === -1 ? 999 : ib);
    const diff = countOf(b) - countOf(a);
    return diff !== 0 ? diff : a.localeCompare(b, 'zh-Hans-CN');
  });
}
