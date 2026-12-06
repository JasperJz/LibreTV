import { db } from './db';
import { normalizeQueryText, rankResults, stripAnnotations } from './fuzzy-search';
import type { SearchResultItem } from './types';

/**
 * 本机片名索引（IndexedDB，只存在用户自己的浏览器里）。
 *
 * 采集站对拼错 / 少字的查询几乎零结果，但用户浏览过的搜索结果、片库、推荐行里已经有大量片名；
 * 把它们（去重、限量）存下来，搜索时在本地用同一个打分器扫一遍，就能把
 * 「insepsion」→「盗梦空间 Inception」、「流浪球」→「流浪地球」这类结果找出来。
 */

export interface TitleIndexEntry {
  /** 主键：`${sourceKey}_${vodId}` */
  id: string;
  /** 归一化片名（去附注、繁→简、去标点），用于精确查找 */
  normal: string;
  title: string;
  enName?: string;
  sourceKey: string;
  sourceName: string;
  vodId: string;
  pic?: string;
  typeName?: string;
  year?: string;
  area?: string;
  remarks?: string;
  sourceUrl?: string;
  classTags?: string[];
  updatedAt?: number;
  /** 写入索引的时间，LRU 裁剪依据 */
  indexedAt: number;
}

/** 索引上限：5000 条片名约 1–2MB，扫描一遍几毫秒到几十毫秒 */
export const TITLE_INDEX_MAX = 5000;

export async function indexTitles(items: SearchResultItem[]): Promise<number> {
  const now = Date.now();
  const entries: TitleIndexEntry[] = [];
  for (const item of items) {
    if (!item.name || !item.vodId) continue;
    entries.push({
      id: `${item.sourceKey}_${item.vodId}`,
      normal: normalizeQueryText(stripAnnotations(item.name)),
      title: item.name,
      enName: item.enName,
      sourceKey: item.sourceKey,
      sourceName: item.sourceName,
      vodId: item.vodId,
      pic: item.pic,
      typeName: item.typeName,
      year: item.year,
      area: item.area,
      remarks: item.remarks,
      sourceUrl: item.sourceUrl,
      classTags: item.classTags,
      updatedAt: item.updatedAt,
      indexedAt: now,
    });
  }
  if (entries.length === 0) return 0;
  await db.titleIndex.bulkPut(entries);
  // 超限时按写入时间淘汰最旧的
  const count = await db.titleIndex.count();
  if (count > TITLE_INDEX_MAX) {
    const oldest = await db.titleIndex.orderBy('indexedAt').limit(count - TITLE_INDEX_MAX).primaryKeys();
    await db.titleIndex.bulkDelete(oldest);
  }
  memoryCache = null;
  return entries.length;
}

let memoryCache: TitleIndexEntry[] | null = null;
const MEMORY_TTL_MS = 60_000;
let memoryCacheAt = 0;

export async function loadTitleIndex(): Promise<TitleIndexEntry[]> {
  if (memoryCache && Date.now() - memoryCacheAt < MEMORY_TTL_MS) return memoryCache;
  memoryCache = await db.titleIndex.toArray();
  memoryCacheAt = Date.now();
  return memoryCache;
}

/** 把索引条目还原成搜索结果条目（字段名对齐 SearchResultItem） */
function toResult(entry: TitleIndexEntry, matchReason: SearchResultItem['matchReason']): SearchResultItem {
  return {
    sourceKey: entry.sourceKey,
    sourceName: entry.sourceName,
    vodId: entry.vodId,
    name: entry.title,
    pic: entry.pic,
    typeName: entry.typeName,
    year: entry.year,
    area: entry.area,
    remarks: entry.remarks,
    sourceUrl: entry.sourceUrl,
    enName: entry.enName,
    classTags: entry.classTags,
    updatedAt: entry.updatedAt,
    matchReason,
  };
}

/** 本机模糊查找：对整个索引打分，只返回命中的（最多 limit 条） */
export async function searchTitleIndex(wd: string, limit = 20): Promise<SearchResultItem[]> {
  const entries = await loadTitleIndex();
  if (entries.length === 0) return [];
  const ranked = rankResults(
    entries.map((entry) => ({ ...entry, name: entry.title })),
    wd
  );
  return ranked.slice(0, limit).map((entry) => toResult(entry, entry.matchReason));
}

export async function clearTitleIndex(): Promise<void> {
  await db.titleIndex.clear();
  memoryCache = null;
}

export async function titleIndexSize(): Promise<number> {
  return db.titleIndex.count();
}
