/**
 * 本机观看口味（localStorage）：「猜你喜欢」推荐行的依据。
 *
 * 只记录打开详情时的叶子分类名（动作片 / 国产剧…，与片库目录同名）和片名，
 * 用指数衰减让近期看过的类型权重更高；不包含任何账号信息，也不上传。
 */

const TASTE_KEY = 'libretv-taste';
const MAX_TAGS = 50;
const MAX_RECENT = 30;
/** 半衰期（天）：30 天前看一次的权重是今天的一半 */
const DECAY_DAYS = 30;

export interface TasteProfile {
  /** 叶子分类名 → { 次数, 最近一次 } */
  tags: Record<string, { count: number; at: number }>;
  /** 最近打开过的片名（推荐行里排除，避免推荐已看过的） */
  recent: { title: string; at: number }[];
}

export function loadTaste(): TasteProfile {
  try {
    const raw = localStorage.getItem(TASTE_KEY);
    if (!raw) return { tags: {}, recent: [] };
    const parsed = JSON.parse(raw) as Partial<TasteProfile>;
    return {
      tags: parsed.tags && typeof parsed.tags === 'object' ? parsed.tags : {},
      recent: Array.isArray(parsed.recent) ? parsed.recent : [],
    };
  } catch {
    return { tags: {}, recent: [] };
  }
}

function saveTaste(profile: TasteProfile): void {
  try {
    localStorage.setItem(TASTE_KEY, JSON.stringify(profile));
  } catch {
    /* 配额满 / 隐私模式：口味只是增强功能，写不进去就忽略 */
  }
}

/** 打开详情 / 播放时调用：累计类型、记录片名 */
export function recordTaste(input: { title: string; typeName?: string; classTags?: string[] }): void {
  const title = input.title?.trim();
  if (!title) return;
  const profile = loadTaste();
  const now = Date.now();
  const tag = input.typeName?.trim();
  if (tag) {
    const prev = profile.tags[tag];
    profile.tags[tag] = { count: (prev?.count ?? 0) + 1, at: now };
    const keys = Object.keys(profile.tags);
    if (keys.length > MAX_TAGS) {
      keys.sort((a, b) => profile.tags[a].at - profile.tags[b].at);
      for (const key of keys.slice(0, keys.length - MAX_TAGS)) delete profile.tags[key];
    }
  }
  profile.recent = [{ title, at: now }, ...profile.recent.filter((r) => r.title !== title)].slice(0, MAX_RECENT);
  saveTaste(profile);
}

/** 类型名不计入口味（如「预告片」「电影解说」这类没有欣赏偏好的分类） */
const IGNORED_TAGS = new Set(['预告片', '电影解说', '伦理片', '理论片', '体育']);

/** 按衰减后的权重排序的类型；没有任何记录时返回空数组 */
export function topTasteTags(profile: TasteProfile = loadTaste(), limit = 3): { tag: string; weight: number }[] {
  const now = Date.now();
  return Object.entries(profile.tags)
    .filter(([tag]) => !IGNORED_TAGS.has(tag))
    .map(([tag, { count, at }]) => ({
      tag,
      weight: count * Math.exp(-Math.max(0, now - at) / (DECAY_DAYS * 24 * 3600 * 1000)),
    }))
    .sort((a, b) => b.weight - a.weight)
    .slice(0, limit);
}

export function recentTasteTitles(profile: TasteProfile = loadTaste(), limit = 10): string[] {
  return profile.recent.slice(0, limit).map((r) => r.title);
}

export function clearTaste(): void {
  try {
    localStorage.removeItem(TASTE_KEY);
  } catch {
    /* ignore */
  }
}
