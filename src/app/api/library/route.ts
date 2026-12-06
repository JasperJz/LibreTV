import { NextResponse } from 'next/server';
import { guardRequest } from '@/lib/api-guard';
import { filterAdultResults } from '@/lib/cms-parser';
import { leafTypeIds, normalizeLeafQuery, toLibraryItem } from '@/lib/cms-library';
import { createDeadline, errorMessage, fetchVodPage, loadSourceCategories, sourcesCacheKey } from '@/lib/cms-upstream';
import { getCache, setCache } from '@/lib/fetch-utils';
import type { LibraryItem, LibraryResponse, SourceConfig } from '@/lib/types';

export const runtime = 'nodejs';

interface Body {
  sources?: SourceConfig[];
  filterAdult?: boolean;
  /** 叶子分类名（片库目录里的 name，如「动作片」） */
  leaf?: string;
  /** true：最近更新（采集站 `h=<小时>`），忽略 leaf */
  recent?: boolean;
  page?: number;
  /** 只查某一个源（片库里切换单源浏览） */
  sourceKey?: string;
}

const PAGE_CACHE_TTL = 60 * 1000;
const DEADLINE_MS = 8000;
const MAX_PAGE = 400;
const RECENT_HOURS = 24;

/**
 * 片库分页：对每个选中源（或指定源）用该源的叶子分类 type_id 拉取 `?ac=videolist&t=<id>&pg=N`。
 * 地区/年份/标签筛选在客户端对已加载条目做（采集站不支持这些维度）。
 */
export async function POST(req: Request) {
  const guarded = guardRequest(req);
  if (guarded) return guarded;

  let body: Body;
  try {
    body = (await req.json()) as Body;
  } catch {
    return NextResponse.json({ error: '请求格式错误' }, { status: 400 });
  }
  if (!Array.isArray(body.sources) || body.sources.length === 0) {
    return NextResponse.json({ error: '请至少选择一个点播源' }, { status: 400 });
  }
  const leaf = normalizeLeafQuery(body.leaf);
  const recent = body.recent === true;
  if (!recent && !leaf) {
    return NextResponse.json({ error: '请指定分类' }, { status: 400 });
  }
  const page = Math.min(MAX_PAGE, Math.max(1, Math.floor(Number(body.page) || 1)));
  const filterAdult = body.filterAdult !== false;
  let sources = body.sources.slice(0, 50);
  if (body.sourceKey) sources = sources.filter((s) => s.key === body.sourceKey).slice(0, 1);

  const scope = recent ? `recent:${RECENT_HOURS}` : `leaf:${leaf}`;
  const cacheKey = `library:${scope}\n${page}\n${filterAdult ? 1 : 0}\n${sourcesCacheKey(sources)}`;
  const cached = getCache<LibraryResponse>(cacheKey);
  if (cached) return NextResponse.json(cached);

  const deadline = createDeadline(DEADLINE_MS);
  const outcomes = await Promise.all(
    sources.map(async (source) => {
      try {
        const typeIds = recent ? [] : leafTypeIds(await loadSourceCategories(source, deadline.signal), leaf as string);
        if (!recent && typeIds.length === 0) return { source, items: [], hasMore: false, error: undefined as string | undefined };
        const pages = await Promise.all(
          (recent ? [0] : typeIds).map((typeId) =>
            fetchVodPage(
              source,
              recent ? { h: RECENT_HOURS, pg: page } : { t: typeId, pg: page },
              deadline.signal
            )
          )
        );
        return {
          source,
          items: pages.flatMap((p) => p.items),
          hasMore: pages.some((p) => p.page < p.pageCount),
          error: undefined as string | undefined,
        };
      } catch (err) {
        return { source, items: [], hasMore: false, error: errorMessage(err) };
      }
    })
  );
  deadline.clear();

  const seen = new Set<string>();
  let items: LibraryItem[] = outcomes
    .flatMap((o) => o.items)
    .filter((item) => {
      const key = `${item.sourceKey}_${item.vodId}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .map(toLibraryItem);
  items = filterAdultResults(items, filterAdult);

  const payload: LibraryResponse = {
    items,
    page,
    hasMore: outcomes.some((o) => o.error === undefined && o.hasMore),
    failures: outcomes
      .filter((o) => o.error !== undefined)
      .map((o) => ({ sourceKey: o.source.key, error: o.error as string })),
  };
  setCache(cacheKey, payload, PAGE_CACHE_TTL);
  return NextResponse.json(payload);
}
