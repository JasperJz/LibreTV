import { NextResponse } from 'next/server';
import { guardRequest } from '@/lib/api-guard';
import { filterAdultResults, normalizeTitle } from '@/lib/cms-parser';
import { leafTypeIds } from '@/lib/cms-library';
import { normalizeRecommendRows } from '@/lib/home-rows';
import { createDeadline, errorMessage, fetchVodPage, loadSourceCategories, peekSourceCategories, sourcesCacheKey } from '@/lib/cms-upstream';
import { getCache, setCache } from '@/lib/fetch-utils';
import { groupHasNext, hasMoreRowBatches, planBatch } from '@/lib/upstream-batches';
import type { RecommendResponse, RecommendRow, SearchResultItem, SourceConfig } from '@/lib/types';
import type { RecommendRowRequest } from '@/lib/home-rows';

export const runtime = 'nodejs';

interface Body {
  sources?: SourceConfig[];
  filterAdult?: boolean;
  rows?: RecommendRowRequest[];
  /** 第几批（0 起）：首批各源第 1 页快速出图，后续批扩展更多源 / 更深页 */
  batch?: number;
}

/** 推荐内容不需要实时，缓存 5 分钟；按行、按批分别缓存 */
const ROW_CACHE_TTL = 5 * 60 * 1000;
const DEADLINE_MS = 8000;
/** 一行最少要凑够的条数（不足时「最近更新」用各源默认列表补齐） */
const ROW_ITEMS = 24;
/** 单批最多返回的条数（8 源 × 20 条去重后约 100+，截到 80 控制体积；首页窗口一次只露 30 张） */
const ROW_ITEMS_PER_BATCH = 80;
/** 每批请求的源数：源再多也只打这么多并发，其余源在后续批轮换出现 */
const ROW_SOURCES_PER_BATCH = 8;
/** 每个源在一行里最多取几页 */
const ROW_MAX_PAGES_PER_SOURCE = 3;
/** 一次请求的源上限（与搜索 / 片库一致） */
const MAX_RECOMMEND_SOURCES = 50;

interface SourceFetch {
  items: SearchResultItem[];
  error?: string;
  hasMore?: boolean;
}

/**
 * 首页「自家源」推荐行：每行每批对本批轮到的源取该行分类（按分类名在各源分类树里找 type_id）的一页，
 * 或最近 N 小时更新；行内按片名跨源去重（保留用户选中顺序里靠前的源），单批最多 ROW_ITEMS_PER_BATCH 条。
 * 「最近更新」不足 ROW_ITEMS 时用各源默认列表顺序补齐。任一源失败不影响其他源；整行没有任何可用结果才算失败。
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
  const rows = normalizeRecommendRows(body.rows);
  if (rows.length === 0) {
    return NextResponse.json({ error: '请指定推荐行' }, { status: 400 });
  }
  const filterAdult = body.filterAdult !== false;
  const sources = body.sources.slice(0, MAX_RECOMMEND_SOURCES);
  const batch = Number.isFinite(body.batch) && (body.batch as number) > 0 ? Math.floor(body.batch as number) : 0;
  const plan = planBatch(sources, batch, ROW_SOURCES_PER_BATCH);
  const page = plan.depth + 1;

  const cacheKey = `recommend:${rows.map((r) => `${r.key}:${r.leaf ?? ''}`).join(',')}\n${filterAdult ? 1 : 0}\n${sourcesCacheKey(sources)}\n${batch}`;
  const cached = getCache<RecommendResponse>(cacheKey);
  if (cached) return NextResponse.json(cached);

  const deadline = createDeadline(DEADLINE_MS);
  const payload: RecommendResponse = {
    rows: await Promise.all(
      rows.map(async (row): Promise<RecommendRow> => {
        const perSource: SourceFetch[] = await Promise.all(
          plan.subset.map(async (source): Promise<SourceFetch> => {
            try {
              let typeIds: number[] = [];
              if (!row.hours) {
                // 缓存里已知没有这个分类的源不再浪费一次请求
                const peeked = peekSourceCategories(source);
                if (peeked && leafTypeIds(peeked, row.leaves[0]).length === 0) {
                  return { items: [] };
                }
                const categories = await loadSourceCategories(source, deadline.signal);
                typeIds = row.leaves.flatMap((leaf) => leafTypeIds(categories, leaf));
                if (typeIds.length === 0) return { items: [] };
              }
              const pages = await Promise.all(
                (row.hours ? [0] : typeIds).map((id) =>
                  fetchVodPage(source, row.hours ? { h: row.hours, pg: page } : { t: id, pg: page }, deadline.signal)
                )
              );
              return {
                items: pages.flatMap((p) => p.items),
                hasMore: pages.some((p) => p.page < p.pageCount),
              };
            } catch (err) {
              return { items: [], error: errorMessage(err) };
            }
          })
        );

        let items = dedupeRow(perSource.flatMap((s) => s.items), filterAdult);
        // 最近更新：时间窗内不够一行 → 用各源默认列表顺序补齐（仍按本批的源与页）
        if (row.hours && items.length < ROW_ITEMS) {
          const topUp: SourceFetch[] = await Promise.all(
            plan.subset.map(async (source): Promise<SourceFetch> => {
              try {
                const p = await fetchVodPage(source, { pg: page }, deadline.signal);
                return { items: p.items, hasMore: p.page < p.pageCount };
              } catch (err) {
                return { items: [], error: errorMessage(err) };
              }
            })
          );
          items = dedupeRow([...perSource.flatMap((s) => s.items), ...topUp.flatMap((s) => s.items)], filterAdult);
          // 补齐后是否还有下一批：以补齐列表为准
          for (let i = 0; i < perSource.length; i++) {
            if (!perSource[i].hasMore && topUp[i].hasMore) perSource[i] = { ...perSource[i], hasMore: true };
          }
        }

        const failures = perSource.filter((s) => s.error !== undefined);
        const ok = items.length > 0 || failures.length < plan.subset.length;
        // 哪些组已经取到底：跨请求记在内存缓存里（同一行 + 同一组源），后续批据此决定还换不换组
        const groupsKey = `recommend-groups:${row.key}:${row.leaf ?? ''}\n${sourcesCacheKey(sources)}`;
        const exhausted = new Set(getCache<number[]>(groupsKey) ?? []);
        const thisGroupHasNext = groupHasNext(perSource.map((s) => Boolean(s.hasMore)));
        if (!thisGroupHasNext) exhausted.add(plan.groupIndex);
        if (plan.groupCount > 1) setCache(groupsKey, [...exhausted], ROW_CACHE_TTL);
        const hasMore = hasMoreRowBatches(
          batch,
          plan.groupCount,
          ROW_MAX_PAGES_PER_SOURCE,
          thisGroupHasNext,
          failures.length,
          items.length,
          plan.groupCount - exhausted.size
        );
        return {
          key: row.key,
          ...(row.leaf ? { leaf: row.leaf } : {}),
          title: row.title,
          items: items.slice(0, ROW_ITEMS_PER_BATCH),
          ok,
          ...(ok ? {} : { error: failures[0]?.error ?? '没有可用内容' }),
          batch,
          hasMore,
        };
      })
    ),
  };
  deadline.clear();

  setCache(cacheKey, payload, ROW_CACHE_TTL);
  return NextResponse.json(payload);
}

function dedupeRow(items: SearchResultItem[], filterAdult: boolean): SearchResultItem[] {
  const seen = new Set<string>();
  return filterAdultResults(items, filterAdult).filter((item) => {
    const key = normalizeTitle(item.name || '');
    if (!key || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}
