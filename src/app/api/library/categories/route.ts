import { NextResponse } from 'next/server';
import { guardRequest } from '@/lib/api-guard';
import { buildCatalog } from '@/lib/cms-library';
import { createDeadline, errorMessage, loadSourceCategories, sourcesCacheKey } from '@/lib/cms-upstream';
import { getCache, setCache } from '@/lib/fetch-utils';
import type { CmsCategory, LibraryCategoriesResponse, SourceConfig } from '@/lib/types';

export const runtime = 'nodejs';

interface Body {
  sources?: SourceConfig[];
  filterAdult?: boolean;
}

/** 目录变化很慢，缓存 10 分钟（与单源分类树缓存一致） */
const CATALOG_CACHE_TTL = 10 * 60 * 1000;
const DEADLINE_MS = 8000;

interface SourceResult {
  sourceKey: string;
  ok: boolean;
  error?: string;
  categories?: CmsCategory[];
}

/**
 * 片库目录：逐源取 `?ac=list` 分类树，按分类名跨源合并成「分组 → 叶子分类 → 各源 type_id」。
 * 任一源失败只记录在 sources 里，不影响其他源。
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
  const sources = body.sources.slice(0, 50);
  const filterAdult = body.filterAdult !== false;

  const cacheKey = `library-catalog:${filterAdult ? 1 : 0}\n${sourcesCacheKey(sources)}`;
  const cached = getCache<LibraryCategoriesResponse>(cacheKey);
  if (cached) return NextResponse.json(cached);

  const deadline = createDeadline(DEADLINE_MS);
  const results: SourceResult[] = await Promise.all(
    sources.map(async (source): Promise<SourceResult> => {
      try {
        const categories = await loadSourceCategories(source, deadline.signal);
        if (categories.length === 0) return { sourceKey: source.key, ok: false, error: '源站未返回分类' };
        return { sourceKey: source.key, ok: true, categories };
      } catch (err) {
        return { sourceKey: source.key, ok: false, error: errorMessage(err) };
      }
    })
  );
  deadline.clear();

  const catalog = buildCatalog(
    results.filter((r) => r.ok && r.categories).map((r) => ({ sourceKey: r.sourceKey, categories: r.categories as CmsCategory[] })),
    filterAdult
  );
  const payload: LibraryCategoriesResponse = {
    catalog,
    sources: results.map((r) => ({ sourceKey: r.sourceKey, ok: r.ok, ...(r.error ? { error: r.error } : {}) })),
  };
  setCache(cacheKey, payload, CATALOG_CACHE_TTL);
  return NextResponse.json(payload);
}
