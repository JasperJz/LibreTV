import { NextResponse } from 'next/server';
import { guardRequest } from '@/lib/api-guard';
import { filterAdultResults } from '@/lib/cms-parser';
import { leafTypeIds, normalizeLeafQuery, toLibraryItem } from '@/lib/cms-library';
import { createDeadline, errorMessage, fetchVodPage, loadSourceCategories, peekSourceCategories, sourcesCacheKey } from '@/lib/cms-upstream';
import { getCache, setCache } from '@/lib/fetch-utils';
import { RECENT_HOURS } from '@/lib/home-rows';
import { groupHasNext, hasMoreLibraryBatches, libraryBatchPages, planBatch } from '@/lib/upstream-batches';
import type { LibraryItem, LibraryResponse, SourceConfig } from '@/lib/types';

export const runtime = 'nodejs';

interface Body {
  sources?: SourceConfig[];
  filterAdult?: boolean;
  /** 叶子分类名（片库目录里的 name，如「动作片」） */
  leaf?: string;
  /** true：最近更新（采集站 `h=<小时>`），忽略 leaf */
  recent?: boolean;
  /** 第几批（1 起）：每批对轮到的源各取 2 页，源多时按批轮换，保证所有源都有机会出现 */
  page?: number;
  /** 只查某一个源（片库里切换单源浏览） */
  sourceKey?: string;
}

const PAGE_CACHE_TTL = 60 * 1000;
const DEADLINE_MS = 8000;
/** 单源最深取到第几页（与搜索上限一致） */
const MAX_PAGE = 400;
/** 每批每源取几页（20 条/页 → 每源 40 条） */
const LIBRARY_PAGES_PER_BATCH = 2;
/** 每批最多请求的源数（6 源 × 40 条 ≈ 240 条/批；其余源在后续批轮换） */
const LIBRARY_SOURCES_PER_BATCH = 6;
/** 单批最多返回条数，控制响应体积 */
const LIBRARY_ITEMS_PER_BATCH = 300;
/** 单源最多轮数：MAX_PAGE / 每批页数 */
const MAX_DEPTH = Math.floor(MAX_PAGE / LIBRARY_PAGES_PER_BATCH);

/**
 * 片库分批：每批（page = 批次序号）对轮到的 ≤6 个源用该源的叶子分类 type_id 拉取 2 页 `?ac=videolist&t=<id>&pg=N`；
 * 源多时按「下标 % 组数」分组轮换，后续批先换组再加深。指定 sourceKey 时只查该源。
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
  const allSources = body.sources.slice(0, 50);
  const selected = body.sourceKey ? allSources.filter((s) => s.key === body.sourceKey).slice(0, 1) : allSources;
  // 分类树都已缓存时（页面先调过 /api/library/categories），只在没有该分类的源里轮换——
  // 否则一批 6 个源可能只有两三个真能出内容，凑不够一批
  let pool = selected;
  const treeFailures: LibraryResponse['failures'] = [];
  if (leaf) {
    // 先确保各源分类树都在缓存里（已缓存的瞬间返回；冷启动时并发补齐，受同一死线约束），
    // 否则副本刚起来 / 缓存被清时，「只从有该分类的源里取」会静默失效，每批条数掉回去
    const deadline = createDeadline(DEADLINE_MS);
    await Promise.all(
      selected.map(async (source) => {
        try {
          await loadSourceCategories(source, deadline.signal);
        } catch (err) {
          // 分类树拿不到的源（死站 / 被拦）：这一批直接跳过，只把错误报给前端，不再 wasted 一次列表请求
          if (!deadline.signal.aborted) treeFailures.push({ sourceKey: source.key, error: errorMessage(err) });
        }
      })
    );
    deadline.clear();
    pool = filterSourcesWithLeaf(selected, leaf);
  }
  const plan = planBatch(pool, page - 1, LIBRARY_SOURCES_PER_BATCH);
  const sources = plan.subset;
  const pagesToFetch = libraryBatchPages(plan.depth, LIBRARY_PAGES_PER_BATCH);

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
          (recent ? [0] : typeIds).flatMap((typeId) =>
            pagesToFetch.map((pg) =>
              fetchVodPage(source, recent ? { h: RECENT_HOURS, pg } : { t: typeId, pg }, deadline.signal)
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
  items = filterAdultResults(items, filterAdult).slice(0, LIBRARY_ITEMS_PER_BATCH);

  const failed = outcomes.filter((o) => o.error !== undefined).length;
  // 哪些组已经取到底：跨请求记在内存缓存里（同一分类 + 同一组源），后续批据此决定还换不换组
  const groupsKey = `library-groups:${scope}\n${sourcesCacheKey(selected)}`;
  const exhausted = new Set(getCache<number[]>(groupsKey) ?? []);
  const thisGroupHasNext = groupHasNext(outcomes.map((o) => o.error === undefined && o.hasMore));
  if (!thisGroupHasNext) exhausted.add(plan.groupIndex);
  if (plan.groupCount > 1) setCache(groupsKey, [...exhausted], PAGE_CACHE_TTL);
  const payload: LibraryResponse = {
    items,
    page,
    hasMore: hasMoreLibraryBatches(
      page - 1,
      plan.groupCount,
      MAX_DEPTH,
      thisGroupHasNext,
      failed,
      items.length,
      plan.groupCount - exhausted.size
    ),
    failures: [
      ...treeFailures,
      ...outcomes.filter((o) => o.error !== undefined).map((o) => ({ sourceKey: o.source.key, error: o.error as string })),
    ],
  };
  setCache(cacheKey, payload, PAGE_CACHE_TTL);
  return NextResponse.json(payload);
}

/** 每个源的缓存分类树都有、且至少一个源有该分类 → 只留有该分类的源；否则原样返回 */
function filterSourcesWithLeaf(sources: SourceConfig[], leaf: string): SourceConfig[] {
  const withLeaf = sources.filter((source) => {
    const categories = peekSourceCategories(source);
    return categories !== undefined && leafTypeIds(categories, leaf).length > 0;
  });
  const allCached = sources.every((source) => peekSourceCategories(source) !== undefined);
  return allCached && withLeaf.length > 0 ? withLeaf : sources;
}
