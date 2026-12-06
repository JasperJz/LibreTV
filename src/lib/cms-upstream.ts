import { cmsRequestHeaders, parseSearchList } from './cms-parser';
import { parseCmsCategories } from './cms-library';
import { fetchUpstream, getCache, setCache } from './fetch-utils';
import { checkUpstreamAllowed } from './ssrf';
import type { CmsCategory, SearchResultItem, SourceConfig } from './types';

/**
 * 片库 / 首页推荐共用的采集站（MacCMS10）上游访问：
 * - 分类树 `?ac=list` 按源地址缓存 10 分钟（各源 type_id 不同，必须逐源拿树再按分类名对齐）；
 * - 分类页 `?ac=videolist&t=<id>&pg=N`、最近更新 `?ac=videolist&h=<小时>&pg=N`。
 * 所有请求都走 fetchUpstream（SSRF 校验、安全重定向），并受调用方传入的 AbortSignal 约束。
 */

export const UPSTREAM_TIMEOUT_MS = 6000;
const CATEGORY_CACHE_TTL = 10 * 60 * 1000;

export interface CmsListPage {
  list?: unknown;
  page?: number;
  pagecount?: number;
  total?: number;
}

export function cmsApiUrl(source: SourceConfig, params: Record<string, string | number>): string {
  const base = source.url.replace(/\/+$/, '');
  const query = new URLSearchParams({ ac: 'videolist', ...params }).toString();
  return `${base}?${query}`;
}

/** 源地址可用性：格式 + SSRF；失败时抛错（由调用方转成 failures） */
export async function ensureSourceAllowed(source: SourceConfig): Promise<void> {
  if (!/^https?:\/\//.test(source.url || '')) throw new Error('无效的源地址');
  const verdict = await checkUpstreamAllowed(source.url);
  if (!verdict.ok) throw new Error(verdict.reason);
}

export async function fetchCmsJson(url: string, signal: AbortSignal): Promise<unknown> {
  const res = await fetchUpstream(url, {
    timeoutMs: UPSTREAM_TIMEOUT_MS,
    headers: cmsRequestHeaders(),
    signal,
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

/** 某源的分类树；按源地址缓存，解析为空视为该源没有分类 */
export async function loadSourceCategories(source: SourceConfig, signal: AbortSignal): Promise<CmsCategory[]> {
  const cacheKey = `cms-categories:${source.url}`;
  const cached = getCache<CmsCategory[]>(cacheKey);
  if (cached) return cached;
  await ensureSourceAllowed(source);
  const base = source.url.replace(/\/+$/, '');
  const data = await fetchCmsJson(`${base}?ac=list`, signal);
  const categories = parseCmsCategories(data);
  if (categories.length > 0) setCache(cacheKey, categories, CATEGORY_CACHE_TTL);
  return categories;
}

export interface VodPage {
  items: SearchResultItem[];
  page: number;
  pageCount: number;
}

/** 分类页 / 最近更新页：pageCount 取源站 pagecount（非法时按 1 页）；页码以请求的 pg 为准，源站回显不可靠 */
export async function fetchVodPage(
  source: SourceConfig,
  params: Record<string, string | number>,
  signal: AbortSignal
): Promise<VodPage> {
  const data = (await fetchCmsJson(cmsApiUrl(source, params), signal)) as CmsListPage;
  const items = parseSearchList(data, source);
  const rawPageCount = parseInt(String(data.pagecount ?? '1'), 10);
  const page = Math.max(1, parseInt(String(params.pg ?? data.page ?? 1), 10) || 1);
  return { items, page, pageCount: Number.isFinite(rawPageCount) ? Math.max(1, rawPageCount) : 1 };
}

export function errorMessage(err: unknown): string {
  if (err instanceof Error) {
    const cause = err.cause;
    if (cause instanceof Error && (cause.name === 'TimeoutError' || cause.name === 'AbortError')) return '请求超时';
    if (err.name === 'TimeoutError' || err.name === 'AbortError') return '请求超时';
    return err.message;
  }
  return '请求失败';
}

/** 请求级死线：到点 abort 所有在途上游请求 */
export function createDeadline(ms: number): { signal: AbortSignal; clear: () => void } {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new DOMException('请求超时', 'TimeoutError')), ms);
  return { signal: controller.signal, clear: () => clearTimeout(timer) };
}

/** 稳定的缓存键后缀：成人过滤 + 排序去重后的源地址 */
export function sourcesCacheKey(sources: SourceConfig[]): string {
  return sources
    .map((s) => s.url.replace(/\/+$/, ''))
    .sort()
    .join('|');
}
