import { normalizeLeafQuery } from './cms-library';
import type { HomeRowKey, HomeRowSetting } from './types';

/**
 * 首页「自家源」推荐行的定义与设置归一化。
 * 行 = 一个标题 + 若干叶子分类名（与片库目录里的分类名一致，跨源按名字对齐）；
 * `hours` 存在时表示按采集站的「最近 N 小时更新」接口取，不按分类。
 */

export interface HomeRowDef {
  key: HomeRowKey;
  title: string;
  /** 片库目录里的叶子分类名；任一命中即归入本行 */
  leaves: string[];
  /** 最近 N 小时更新（latest 行专用） */
  hours?: number;
  /** 设置面板里的一句话说明 */
  hint: string;
}

/** 「最近更新」行的时间窗（小时）；不足一行时用各源默认列表顺序补齐 */
export const RECENT_HOURS = 72;

export const HOME_ROW_DEFS: HomeRowDef[] = [
  { key: 'latest', title: '最近更新', leaves: [], hours: RECENT_HOURS, hint: `已选采集站 ${RECENT_HOURS} 小时内新上架的内容` },
  { key: 'action', title: '动作片', leaves: ['动作片'], hint: '源站最新动作片' },
  { key: 'comedy', title: '喜剧片', leaves: ['喜剧片'], hint: '源站最新喜剧片' },
  { key: 'romance', title: '爱情片', leaves: ['爱情片'], hint: '源站最新爱情片' },
  { key: 'scifi', title: '科幻片', leaves: ['科幻片'], hint: '源站最新科幻片' },
  { key: 'drama', title: '剧情片', leaves: ['剧情片'], hint: '源站最新剧情片' },
  { key: 'thriller', title: '悬疑惊悚', leaves: ['惊悚片', '悬疑片'], hint: '部分源有独立分类' },
  { key: 'horror', title: '恐怖片', leaves: ['恐怖片'], hint: '源站最新恐怖片' },
  { key: 'tv-cn', title: '国产剧', leaves: ['国产剧'], hint: '源站最新国产剧' },
  { key: 'tv-us', title: '欧美剧', leaves: ['欧美剧'], hint: '源站最新欧美剧' },
  { key: 'tv-kr', title: '韩国剧', leaves: ['韩国剧'], hint: '源站最新韩国剧' },
  { key: 'tv-jp', title: '日本剧', leaves: ['日本剧'], hint: '源站最新日本剧' },
  { key: 'anime-cn', title: '国产动漫', leaves: ['国产动漫'], hint: '源站最新国产动漫' },
  { key: 'anime-jp', title: '日韩动漫', leaves: ['日韩动漫', '日本动漫'], hint: '源站最新日韩动漫（部分站叫「日本动漫」）' },
  { key: 'variety', title: '大陆综艺', leaves: ['大陆综艺'], hint: '源站最新大陆综艺' },
  { key: 'documentary', title: '纪录片', leaves: ['纪录片'], hint: '源站最新纪录片' },
];

/** 默认开启的行（顺序即展示顺序）；其余行存在但关闭，用户可在设置里打开 */
export const DEFAULT_HOME_ROW_KEYS: HomeRowKey[] = [
  'latest',
  'action',
  'comedy',
  'scifi',
  'tv-cn',
  'tv-us',
  'anime-jp',
  'documentary',
];

/** 加源前的旧默认（v10 快照）；用户没改过行就整体升到新默认 */
export const LEGACY_DEFAULT_HOME_ROW_KEYS: HomeRowKey[] = ['latest', 'action', 'tv-cn', 'anime-jp', 'variety'];

/**
 * 老快照升级：开启的行恰好等于旧默认 → 视为没改过，换成新默认；
 * 否则只补齐缺失的行（新默认行自动开启）。
 */
export function upgradeHomeRows(raw: unknown): HomeRowSetting[] {
  const rows = normalizeHomeRows(raw);
  // 新加的默认行在 normalizeHomeRows 里已经按「默认开启」补上了，比较时要先剔除，否则永远对不上老默认
  const enabled = rows
    .filter((r) => r.enabled)
    .map((r) => r.key)
    .filter((k) => !NEW_DEFAULT_HOME_ROW_KEYS.includes(k));
  const sameAsLegacy =
    enabled.length === LEGACY_DEFAULT_HOME_ROW_KEYS.length &&
    LEGACY_DEFAULT_HOME_ROW_KEYS.every((k) => enabled.includes(k));
  return sameAsLegacy ? normalizeHomeRows(null) : rows;
}

/** 这版新加进默认的行（老用户升级时据此判断「没动过默认」） */
export const NEW_DEFAULT_HOME_ROW_KEYS: HomeRowKey[] = DEFAULT_HOME_ROW_KEYS.filter(
  (k) => !LEGACY_DEFAULT_HOME_ROW_KEYS.includes(k)
);

const DEF_BY_KEY = new Map(HOME_ROW_DEFS.map((def) => [def.key, def]));

export function homeRowDef(key: HomeRowKey): HomeRowDef | undefined {
  return DEF_BY_KEY.get(key);
}

export function isHomeRowKey(value: unknown): value is HomeRowKey {
  return typeof value === 'string' && DEF_BY_KEY.has(value as HomeRowKey);
}

/**
 * 设置里的行列表归一化：每个定义恰好出现一次，保留用户顺序，
 * 缺的补在末尾（默认行开启、其余关闭），未知键丢弃。
 */
export function normalizeHomeRows(raw: unknown): HomeRowSetting[] {
  const rows: HomeRowSetting[] = [];
  const seen = new Set<HomeRowKey>();
  if (Array.isArray(raw)) {
    for (const entry of raw) {
      if (!entry || typeof entry !== 'object') continue;
      const { key, enabled } = entry as { key?: unknown; enabled?: unknown };
      if (!isHomeRowKey(key) || seen.has(key)) continue;
      seen.add(key);
      rows.push({ key, enabled: enabled !== false });
    }
  }
  for (const def of HOME_ROW_DEFS) {
    if (seen.has(def.key)) continue;
    rows.push({ key: def.key, enabled: DEFAULT_HOME_ROW_KEYS.includes(def.key) });
  }
  return rows;
}

export function enabledHomeRows(rows: HomeRowSetting[]): HomeRowSetting[] {
  return rows.filter((r) => r.enabled);
}

// ---------------------------------------------------------------------------
// 推荐接口的行参数归一化（服务端 /api/recommend 与测试共用）
// ---------------------------------------------------------------------------

/** 推荐请求里的一行：内置行按 key，custom（猜你喜欢）按分类名 */
export interface RecommendRowRequest {
  key: HomeRowKey | 'custom';
  /** key 为 custom 时必填：按本机口味选出的叶子分类名 */
  leaf?: string;
}

export interface NormalizedRecommendRow {
  key: RecommendRowRequest['key'];
  leaf?: string;
  title: string;
  leaves: string[];
  hours?: number;
}

/** 一次最多请求的行数（防滥用） */
export const MAX_RECOMMEND_ROWS = 20;

/**
 * 行参数归一化：内置行取定义，custom 行必须有合法分类名；去重、限量。
 * 返回顺序即请求顺序。
 */
export function normalizeRecommendRows(raw: unknown): NormalizedRecommendRow[] {
  if (!Array.isArray(raw)) return [];
  const out: NormalizedRecommendRow[] = [];
  const seen = new Set<string>();
  for (const entry of raw.slice(0, MAX_RECOMMEND_ROWS)) {
    if (!entry || typeof entry !== 'object') continue;
    const { key, leaf } = entry as RecommendRowRequest;
    const leafName = normalizeLeafQuery(leaf);
    if (key === 'custom') {
      if (!leafName) continue;
      const signature = `custom:${leafName}`;
      if (seen.has(signature)) continue;
      seen.add(signature);
      out.push({ key, leaf: leafName, title: leafName, leaves: [leafName] });
    } else if (isHomeRowKey(key)) {
      if (seen.has(key)) continue;
      seen.add(key);
      const def = homeRowDef(key);
      if (def) out.push({ key, title: def.title, leaves: def.leaves, ...(def.hours ? { hours: def.hours } : {}) });
    }
  }
  return out;
}
