import { NextResponse } from 'next/server';
import { guardRequest } from '@/lib/api-guard';
import { filterAdultResults, normalizeTitle } from '@/lib/cms-parser';
import { leafTypeIds } from '@/lib/cms-library';
import { normalizeRecommendRows } from '@/lib/home-rows';
import { createDeadline, errorMessage, fetchVodPage, loadSourceCategories, sourcesCacheKey } from '@/lib/cms-upstream';
import { getCache, setCache } from '@/lib/fetch-utils';
import type { RecommendResponse, RecommendRow, SearchResultItem, SourceConfig } from '@/lib/types';
import type { RecommendRowRequest } from '@/lib/home-rows';

export const runtime = 'nodejs';

interface Body {
  sources?: SourceConfig[];
  filterAdult?: boolean;
  rows?: RecommendRowRequest[];
}

/** 推荐内容不需要实时，缓存 5 分钟；一页一请求，首页按行懒加载 */
const ROW_CACHE_TTL = 5 * 60 * 1000;
const DEADLINE_MS = 8000;
/** 每行最多展示的条数（横向滚动一屏 ~6 张，24 张够滑） */
const ROW_ITEMS = 24;
/** 首页推荐只取用户选中的前几个源：每行每源一次请求，源太多会打爆采集站 */
const MAX_RECOMMEND_SOURCES = 8;


interface SourceFetch {
  items: SearchResultItem[];
  error?: string;
}

/**
 * 首页「自家源」推荐行：每行对每个选中源取该行分类（按分类名在各源分类树里找 type_id）的第一页，
 * 或最近 N 小时更新；行内按片名跨源去重（保留用户选中顺序里靠前的源），最多 ROW_ITEMS 条。
 * 任一源失败不影响其他源；整行没有任何可用结果才算失败。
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

  const cacheKey = `recommend:${rows.map((r) => `${r.key}:${r.leaf ?? ''}`).join(',')}\n${filterAdult ? 1 : 0}\n${sourcesCacheKey(sources)}`;
  const cached = getCache<RecommendResponse>(cacheKey);
  if (cached) return NextResponse.json(cached);

  const deadline = createDeadline(DEADLINE_MS);
  const payload: RecommendResponse = {
    rows: await Promise.all(
      rows.map(async (row): Promise<RecommendRow> => {
        const perSource: SourceFetch[] = await Promise.all(
          sources.map(async (source): Promise<SourceFetch> => {
            try {
              let typeIds: number[] = [];
              if (!row.hours) {
                const categories = await loadSourceCategories(source, deadline.signal);
                typeIds = row.leaves.flatMap((leaf) => leafTypeIds(categories, leaf));
                if (typeIds.length === 0) return { items: [] };
              }
              const pages = await Promise.all(
                (row.hours ? [0] : typeIds).map((id) =>
                  fetchVodPage(source, row.hours ? { h: row.hours, pg: 1 } : { t: id, pg: 1 }, deadline.signal)
                )
              );
              return { items: pages.flatMap((p) => p.items) };
            } catch (err) {
              return { items: [], error: errorMessage(err) };
            }
          })
        );
        const seen = new Set<string>();
        const items = filterAdultResults(perSource.flatMap((s) => s.items), filterAdult).filter((item) => {
          const key = normalizeTitle(item.name || '');
          if (!key || seen.has(key)) return false;
          seen.add(key);
          return true;
        }).slice(0, ROW_ITEMS);
        const failures = perSource.filter((s) => s.error !== undefined);
        const ok = items.length > 0 || failures.length < sources.length;
        return {
          key: row.key,
          ...(row.leaf ? { leaf: row.leaf } : {}),
          title: row.title,
          items,
          ok,
          ...(ok ? {} : { error: failures[0]?.error ?? '没有可用内容' }),
        };
      })
    ),
  };
  deadline.clear();

  setCache(cacheKey, payload, ROW_CACHE_TTL);
  return NextResponse.json(payload);
}
