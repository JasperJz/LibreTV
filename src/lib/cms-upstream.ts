import { cmsRequestHeaders, parsePlayLines, parseSearchList } from './cms-parser';
import { parseCmsCategories } from './cms-library';
import { fetchUpstream } from './fetch-utils';
import { checkUpstreamAllowed } from './ssrf';
import type { PlayLine } from './cms-parser';
import type { CmsCategory, SearchResultItem, SourceConfig } from './types';

/**
 * 片库 / 首页推荐共用的采集站（MacCMS10）上游访问：
 * - 分类树 `?ac=list` 按源地址缓存 10 分钟（各源 type_id 不同，必须逐源拿树再按分类名对齐）；
 * - 分类页 `?ac=videolist&t=<id>&pg=N`、最近更新 `?ac=videolist&h=<小时>&pg=N`。
 * 所有请求都走 fetchUpstream（SSRF 校验、安全重定向），并受调用方传入的 AbortSignal 约束。
 */

export const UPSTREAM_TIMEOUT_MS = 6000;
const CATEGORY_CACHE_TTL = 10 * 60 * 1000;

/**
 * 上游并发闸：源多（20+）时一次首页 / 片库 / 搜索会同时打出几十个请求，
 * Container App 只有 0.5 CPU / 1 GiB，全部同时发出会把响应与内存一起拖垮。
 * 超出上限的请求排队等槽位；排队期间死线照常计时，所以慢源不会拖慢整体。
 * 上限可用环境变量 LIBRETV_UPSTREAM_CONCURRENCY 覆盖（2–64）。
 */
export const DEFAULT_MAX_UPSTREAM_CONCURRENCY = 12;

export class UpstreamSemaphore {
  private active = 0;
  private queue: Array<() => void> = [];

  constructor(private readonly limit: number) {
    if (!Number.isFinite(limit) || limit < 1) this.limit = 1;
  }

  get limitValue(): number {
    return this.limit;
  }

  get activeCount(): number {
    return this.active;
  }

  get pendingCount(): number {
    return this.queue.length;
  }

  /** 占一个槽位执行 task；signal 已中止或在排队中中止则立即以中止原因拒绝 */
  run<T>(task: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    return this.acquire(signal).then(() => {
      let released = false;
      const release = () => {
        if (released) return;
        released = true;
        const next = this.queue.shift();
        if (next) next(); // 槽位直接移交排队者（active 不变）
        else this.active--;
      };
      // 用 async 包一层：task 同步抛错也算占用后释放，不会漏槽
      return (async () => task())().finally(release);
    });
  }

  /** 拿到槽位即 resolve；快速路径同步计数，避免并发调用同时越过上限 */
  private acquire(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) return Promise.reject(abortReason(signal));
    if (this.active < this.limit) {
      this.active++;
      return Promise.resolve();
    }
    return new Promise<void>((resolve, reject) => {
      const onAbort = () => {
        const idx = this.queue.indexOf(waiter);
        if (idx >= 0) this.queue.splice(idx, 1);
        reject(abortReason(signal));
      };
      const waiter = () => {
        signal?.removeEventListener('abort', onAbort);
        resolve();
      };
      this.queue.push(waiter);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }
}

function abortReason(signal?: AbortSignal): unknown {
  return signal?.reason ?? new DOMException('请求已取消', 'AbortError');
}

function envConcurrency(): number {
  const raw = parseInt(process.env.LIBRETV_UPSTREAM_CONCURRENCY ?? '', 10);
  if (!Number.isFinite(raw)) return DEFAULT_MAX_UPSTREAM_CONCURRENCY;
  return Math.min(64, Math.max(2, raw));
}

let shared: UpstreamSemaphore | undefined;

/** 进程级共享闸（首次使用时按环境变量取上限） */
export function upstreamSemaphore(): UpstreamSemaphore {
  if (!shared) shared = new UpstreamSemaphore(envConcurrency());
  return shared;
}

/** 包一层并发闸 + 死线：供 search / source test 等不走 fetchCmsJson 的上游请求使用 */
export async function withUpstreamSlot<T>(signal: AbortSignal | undefined, task: () => Promise<T>): Promise<T> {
  return upstreamSemaphore().run(task, signal);
}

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
  return withUpstreamSlot(signal, async () => {
    const res = await fetchUpstream(url, {
      timeoutMs: UPSTREAM_TIMEOUT_MS,
      headers: cmsRequestHeaders(),
      signal,
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const text = await res.text();
    try {
      return JSON.parse(text) as unknown;
    } catch {
      // 域名被停放 / 源站改版时返回的是网页，给出能直接看懂的原因而不是 "Unexpected token '<'"
      const head = text.trimStart().slice(0, 200);
      if (head.startsWith('<')) throw new Error('站点返回了网页而不是数据接口（可能已停用或被拦截）');
      if (head === '') throw new Error('站点返回了空内容');
      throw new Error('站点返回的内容不是 JSON');
    }
  });
}

/** 某源的分类树；按源地址缓存，解析为空视为该源没有分类 */
/**
 * 分类树单独放一个缓存，不走 fetch-utils 的通用缓存：
 * 通用缓存超过 500 条会整体清空（搜索 / 片库 / 推荐行的结果条目很多），
 * 分类树一旦被清掉，「只从有该分类的源里取」就会失效，片库每批条数直接掉回去。
 */
const CATEGORY_CACHE_MAX = 200;
const categoryCache = new Map<string, { categories: CmsCategory[]; expiresAt: number }>();

function peekCategoryCache(key: string): CmsCategory[] | undefined {
  const hit = categoryCache.get(key);
  if (!hit) return undefined;
  if (Date.now() > hit.expiresAt) {
    categoryCache.delete(key);
    return undefined;
  }
  return hit.categories;
}

function storeCategoryCache(key: string, categories: CmsCategory[], ttlMs: number): void {
  if (categoryCache.size >= CATEGORY_CACHE_MAX) categoryCache.clear(); // 源再多也远用不满，真满了就重来
  categoryCache.set(key, { categories, expiresAt: Date.now() + ttlMs });
}

/** 只看缓存里的分类树（不发请求）：没有缓存 → undefined。 */
export function peekSourceCategories(source: SourceConfig): CmsCategory[] | undefined {
  return peekCategoryCache(`cms-categories:${source.url}`);
}

export async function loadSourceCategories(source: SourceConfig, signal: AbortSignal): Promise<CmsCategory[]> {
  const cacheKey = `cms-categories:${source.url}`;
  const cached = peekCategoryCache(cacheKey);
  if (cached) return cached;
  await ensureSourceAllowed(source);
  const base = source.url.replace(/\/+$/, '');
  try {
    const data = await fetchCmsJson(`${base}?ac=list`, signal);
    const categories = parseCmsCategories(data);
    if (categories.length > 0) storeCategoryCache(cacheKey, categories, CATEGORY_CACHE_TTL);
    return categories;
  } catch (err) {
    // 死站 / 被拦：短暂记一个空树，让「按缓存剔除没有该分类的源」也能把它算进去；调用方仍收到错误
    if (!signal.aborted) storeCategoryCache(cacheKey, [], CATEGORY_FAIL_TTL);
    throw err;
  }
}

const CATEGORY_FAIL_TTL = 120_000;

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

export interface CmsPlayLines {
  title: string;
  year: string;
  lines: PlayLine[];
}

/**
 * 某部片在一个源上的全部播放线路（投屏「当前线路不可投时换线」要用）。
 * 和 /api/detail 取的是同一个接口，但不抓网页兜底：拿不到就当没有替代线路。
 */
export async function fetchPlayLines(source: SourceConfig, vodId: string, signal: AbortSignal): Promise<CmsPlayLines> {
  await ensureSourceAllowed(source);
  if (!/^[\w-]+$/.test(vodId)) throw new Error('无效的影片 ID');
  const data = (await fetchCmsJson(cmsApiUrl(source, { ids: vodId }), signal)) as CmsListPage;
  const first = Array.isArray(data.list) ? data.list[0] : undefined;
  const vod = first && typeof first === 'object' ? (first as Record<string, unknown>) : undefined;
  if (!vod) throw new Error('未找到播放资源');
  return {
    title: typeof vod.vod_name === 'string' ? vod.vod_name : '',
    year: typeof vod.vod_year === 'string' ? vod.vod_year : '',
    lines: parsePlayLines(
      typeof vod.vod_play_url === 'string' ? vod.vod_play_url : '',
      typeof vod.vod_play_from === 'string' ? vod.vod_play_from : ''
    ),
  };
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
