import { NextResponse } from 'next/server';
import { guardRequest } from '@/lib/api-guard';
import { isValidProxyUrl } from '@/lib/ssrf';
import { fetchWithSafeRedirects, getCache, setCache } from '@/lib/fetch-utils';
import { rewriteM3u8, stripAdGroups, isProxiedUri, isPlaylistText } from '@/lib/m3u8';
import {
  CAST_FLAG_ADFILTER,
  CAST_LINK_MAX_TTL_MS,
  castChildPath,
  castSecret,
  createCastGrant,
  grantOf,
  parseCastRequest,
  verifyCastRequest,
} from '@/lib/cast-link';
import { PROXY_USER_AGENT, isM3u8TargetUrl } from '@/lib/proxy-handlers';
import { CAST_BLOCK_INFO, isRegionDeniedText } from '@/lib/cast-contract';
import type {
  CastLinkBlocked,
  CastLinkOk,
  CastProbeVerdict,
  CastTriedItem,
  CastVia,
} from '@/lib/cast-contract';
import { probeCastTargetCached, readBodyHead } from '@/lib/cast-probe';
import { cmsApiUrl, fetchCmsJson, fetchPlayLines } from '@/lib/cms-upstream';
import type { CmsPlayLines } from '@/lib/cms-upstream';
import { isAdultContent, normalizeTitle, parseSearchList } from '@/lib/cms-parser';
import type { PlayLine } from '@/lib/cms-parser';
import type { SourceConfig } from '@/lib/types';

/**
 * 投屏直链的两端：
 * - POST /api/cast/link（需登录）：先预检「本站服务器能不能取到这条线路」，能取到才把片源地址
 *   签成限时直链；取不到就说明原因，并在带了影片信息时自动找同一集的其它线路 / 其它来源；
 * - GET  /api/cast/<gid>/index.m3u8|c（不需要 cookie）：按签名放行并拉上游，
 *   播放列表改写成同样签名的子资源地址，分片 / 密钥原样流式透传。
 *
 * 与 /api/proxy 的差别：这里没有会话，凭证在 URL 里；其余（SSRF 校验、逐跳重定向
 * 检查、Range 透传、广告分片过滤）与代理链路保持一致，保证电视端看到的
 * 播放列表和站内 hls.js 播放的是同一份内容。
 */

const TIMEOUT_MS = 8000;
const MAX_RETRIES = 1;
/**
 * 播放列表（.m3u8）一次给足的时间。列表是播放的第一步，CDN 边缘还没缓存的长列表第一次完整取会超过 8 秒
 * （2026-12-07 实测：金鹰 18 万字节的列表 8 秒 × 2 次都超时、返回 502，紧接着再取只要 1.8 秒）。
 * 所以列表单独放宽、不重试；分片和密钥仍是短超时 + 重试。
 */
const PLAYLIST_TIMEOUT_MS = 20_000;
const PEEK_BYTES = 16;

function isSSRFRejection(err: unknown): boolean {
  return err instanceof Error && /被拒绝/.test(err.message);
}

/** 连接层面的瞬时失败（连不上、被断开）：和「等满了还没返回」不同，多半再试一次就好 */
function isTransientConnectFailure(err: unknown): boolean {
  return (
    err instanceof Error &&
    /CONNECT_TIMEOUT|ECONNRESET|ECONNREFUSED|EHOSTUNREACH|ENETUNREACH|EPIPE|UND_ERR_SOCKET|other side closed/i.test(err.message)
  );
}

const NO_STORE = { 'Cache-Control': 'no-store' };

export interface CastLinkBody {
  url?: unknown;
  adFilter?: unknown;
  ttlHours?: unknown;
  probe?: unknown;
  source?: unknown;
  vodId?: unknown;
  index?: unknown;
  title?: unknown;
  year?: unknown;
  sources?: unknown;
  upgrade?: unknown;
}

/** 换线需要知道「这一集是哪部片的第几集、站内还有哪些源」 */
export interface CastLinkContext {
  currentUrl: string;
  source: SourceConfig;
  vodId: string;
  index: number;
  title: string;
  year: string;
  sources: SourceConfig[];
}

function asSource(value: unknown): SourceConfig | null {
  if (!value || typeof value !== 'object') return null;
  const v = value as Record<string, unknown>;
  if (typeof v.key !== 'string' || typeof v.url !== 'string' || !/^https?:\/\//.test(v.url)) return null;
  return {
    key: v.key,
    name: typeof v.name === 'string' && v.name ? v.name : v.key,
    url: v.url,
    detail: typeof v.detail === 'string' ? v.detail : undefined,
    isAdult: v.isAdult === true,
  };
}

function parseContext(body: CastLinkBody, currentUrl: string): CastLinkContext | null {
  const source = asSource(body.source);
  if (!source) return null;
  const vodId = typeof body.vodId === 'string' || typeof body.vodId === 'number' ? String(body.vodId) : '';
  if (!/^[\w-]+$/.test(vodId)) return null;
  const rawIndex = Number(body.index);
  const sources = Array.isArray(body.sources)
    ? body.sources.map(asSource).filter((s): s is SourceConfig => s !== null)
    : [];
  return {
    currentUrl,
    source,
    vodId,
    index: Number.isInteger(rawIndex) && rawIndex >= 0 ? rawIndex : 0,
    title: typeof body.title === 'string' ? body.title.trim() : '',
    year: typeof body.year === 'string' || typeof body.year === 'number' ? String(body.year) : '',
    sources,
  };
}

/** 签发直链：只接受本站代理同样允许的公网 http(s) 地址 */
export async function handleCastLink(req: Request): Promise<Response> {
  const guarded = guardRequest(req);
  if (guarded) return guarded;

  let body: CastLinkBody;
  try {
    body = (await req.json()) as CastLinkBody;
  } catch {
    return NextResponse.json({ error: '请求格式错误' }, { status: 400 });
  }
  const url = typeof body.url === 'string' ? body.url.trim() : '';
  if (!/^https?:\/\//i.test(url)) {
    return NextResponse.json({ error: '只支持 http(s) 片源地址' }, { status: 400 });
  }
  if (!isValidProxyUrl(url)) {
    return NextResponse.json({ error: '无效的 URL' }, { status: 400 });
  }
  const ttlHours = Number(body.ttlHours);
  const ttlMs =
    Number.isFinite(ttlHours) && ttlHours > 0 ? Math.min(Math.round(ttlHours * 3600_000), CAST_LINK_MAX_TTL_MS) : undefined;

  const issue = (target: string, probe: CastProbeVerdict | null, via?: CastVia): NextResponse => {
    const { grant, path } = createCastGrant(target, {
      adFilter: body.adFilter === true,
      ttlMs,
    });
    const payload: CastLinkOk = {
      path,
      url: target,
      expiresAt: grant.expiresAt,
      adFilter: (grant.flags & CAST_FLAG_ADFILTER) !== 0,
      probe,
      ...(via ? { via } : {}),
    };
    return NextResponse.json(payload, { headers: NO_STORE });
  };

  // probe:false 只给测试和排障用：跳过预检直接签发
  if (body.probe === false) return issue(url, null);

  // 预检或换线过程里出了意料之外的错：按「说不清」处理，照常签发（面板会标「未确认」），
  // 不给用户一个 500
  try {
    const verdict = await probeCastTargetCached(url);
    // 能取到：照常签发
    if (verdict.verdict === 'ok') return issue(url, verdict);
    if (verdict.verdict === 'unknown') {
      // 说不清（超时 / 连接失败）：默认照常签发，面板标注「未确认」。
      // 面板可以再带 upgrade=true 请求一次：多花几秒去找一条「确定能取到」的线路——
      // 2026-12-07 实测有 CDN 对 3 秒的预检不回应，对正式请求却回 403，照常签发等于给了条播不了的地址
      if (body.upgrade === true) {
        const ctx = parseContext(body, url);
        if (ctx) {
          const alt = await findCastAlternative(ctx);
          if (alt.url && alt.verdict?.verdict === 'ok' && alt.via) {
            return issue(alt.url, alt.verdict, { ...alt.via, unconfirmed: true });
          }
        }
      }
      return issue(url, verdict);
    }

    // 确定取不到：说明原因；带了影片信息就找替代线路
    const info = CAST_BLOCK_INFO[verdict.verdict];
    const current: CastTriedItem = { sourceName: '', line: '', reason: verdict.verdict, status: verdict.status };
    const ctx = parseContext(body, url);
    if (!ctx) {
      return NextResponse.json(
        { castable: false, reason: verdict.verdict, label: info.label, message: info.message, tried: [current], searched: false } satisfies CastLinkBlocked,
        { headers: NO_STORE }
      );
    }
    const alt = await findCastAlternative(ctx);
    if (alt.url && alt.verdict && alt.via) return issue(alt.url, alt.verdict, alt.via);
    const blocked: CastLinkBlocked = {
      castable: false,
      reason: verdict.verdict,
      label: info.label,
      message: info.message,
      tried: [{ ...current, sourceName: ctx.source.name }, ...alt.tried],
      searched: true,
    };
    return NextResponse.json(blocked, { headers: NO_STORE });
  } catch (err) {
    console.warn('[cast] 预检 / 换线出错，按未确认签发：', err instanceof Error ? err.message : err);
    return issue(url, { verdict: 'unknown', status: null, ms: 0, detail: '预检过程出错' });
  }
}

/* ───────────── 自动换线 ───────────── */

const ALT_BUDGET_MS = 15_000;
const STEP_TIMEOUT_MS = 6000;
const LINES_CACHE_TTL_MS = 60_000;
const MAX_ALT_LINES = 6;
const MAX_ALT_SOURCES = 12;
const MAX_ALT_CANDIDATES = 4;
/** 到别的来源搜同名的死线：慢的源直接跳过，不值得让用户等 */
const SEARCH_TIMEOUT_MS = 4500;
const MAX_ALT_LINES_PER_CANDIDATE = 3;
/** 第 2 步最多并行预检的线路数 */
const MAX_ALT_PROBES = 12;
/** 同时预检的条数：并行太多会把每条都拖到超时（2026-12-07 实测 9 条并行全部超时） */
const PROBE_WAVE = 4;
/** 都没取到时，把「说不清」的线路再探一次的条数 */
const RETRY_UNKNOWN = 2;

export interface SameTitleHit {
  source: SourceConfig;
  vodId: string;
  name: string;
  year: string;
}

export interface CastAlternativeDeps {
  probe?: (url: string) => Promise<CastProbeVerdict>;
  loadLines?: (source: SourceConfig, vodId: string, budgetMs: number) => Promise<CmsPlayLines>;
  search?: (sources: SourceConfig[], title: string, budgetMs: number) => Promise<SameTitleHit[]>;
}

export interface CastAlternative {
  url?: string;
  verdict?: CastProbeVerdict;
  via?: CastVia;
  tried: CastTriedItem[];
}

function normalizeBase(url: string): string {
  return url.replace(/\/+$/, '');
}

/** 这一集是 m3u8 的线路排前面（网页播放页投不了） */
function orderLines(lines: PlayLine[], index: number): PlayLine[] {
  return [...lines].sort(
    (a, b) => Number(isM3u8TargetUrl(b.urls[index] ?? '')) - Number(isM3u8TargetUrl(a.urls[index] ?? ''))
  );
}

async function loadLines(source: SourceConfig, vodId: string, budgetMs: number): Promise<CmsPlayLines> {
  const key = `cast-lines:${normalizeBase(source.url)}|${vodId}`;
  const cached = getCache<CmsPlayLines>(key);
  if (cached) return cached;
  const lines = await fetchPlayLines(
    source,
    vodId,
    AbortSignal.timeout(Math.max(500, Math.min(STEP_TIMEOUT_MS, budgetMs)))
  );
  if (!lines || !Array.isArray(lines.lines)) throw new Error('播放线路格式不对');
  setCache(key, lines, LINES_CACHE_TTL_MS);
  return lines;
}

/** 在给定的源里找同名影片：只取第 1 页、片名完全相同、去掉成人内容 */
async function searchSameTitle(sources: SourceConfig[], title: string, budgetMs: number): Promise<SameTitleHit[]> {
  const target = normalizeTitle(title);
  if (!target || sources.length === 0) return [];
  const results = await Promise.all(
    sources.map(async (source) => {
      try {
        const data = await fetchCmsJson(cmsApiUrl(source, { wd: title, pg: 1 }), AbortSignal.timeout(budgetMs));
        return parseSearchList(data, source)
          .filter((item) => !isAdultContent(item.typeName) && normalizeTitle(item.name) === target)
          .slice(0, 2)
          .map((item) => ({ source, vodId: item.vodId, name: item.name, year: item.year || '' }));
      } catch {
        return [];
      }
    })
  );
  return results.flat();
}

/**
 * 当前线路投不了时找替代：同一部片的其它线路 → 站内其它来源的同名影片，
 * 取第一个本站服务器能取到的。只有预检结果为 ok 才采用；
 * 说不清（unknown）的不采用，只记进 tried。
 *
 * 速度与取舍：查本片线路和到别的来源搜同名同时开始；预检一小批一小批并行
 * （并行太多会把每条都拖到超时）；都没取到时，把「说不清」的按优先顺序再探一次。
 * 整体受 ALT_BUDGET_MS 约束。
 */
export async function findCastAlternative(
  ctx: CastLinkContext,
  deps: CastAlternativeDeps = {}
): Promise<CastAlternative> {
  const deadline = Date.now() + ALT_BUDGET_MS;
  const probe = deps.probe ?? ((u: string) => probeCastTargetCached(u));
  const load = deps.loadLines ?? loadLines;
  const search = deps.search ?? searchSameTitle;
  const tried: CastTriedItem[] = [];
  const exclude = new Set<string>([ctx.currentUrl]);
  const left = () => deadline - Date.now();

  interface Job {
    source: SourceConfig;
    vodName: string;
    line: PlayLine;
    url: string;
    changedSource: boolean;
  }
  type Hit = { job: Job; verdict: Extract<CastProbeVerdict, { verdict: 'ok' }> };

  /** 把线路变成待预检的任务（按优先顺序），已试过或不允许的地址直接跳过 */
  const jobsOf = (source: SourceConfig, vodName: string, lines: PlayLine[], changedSource: boolean, limit: number): Job[] => {
    const jobs: Job[] = [];
    for (const line of orderLines(lines, ctx.index).slice(0, limit)) {
      const url = ctx.index < line.urls.length ? line.urls[ctx.index] : '';
      if (!url || exclude.has(url) || !isValidProxyUrl(url)) continue;
      exclude.add(url);
      jobs.push({ source, vodName, line, url, changedSource });
    }
    return jobs;
  };

  const record = (job: Job, verdict: CastProbeVerdict) => {
    const entry = { sourceName: job.source.name, line: job.line.name, reason: verdict.verdict, status: verdict.status };
    const at = tried.findIndex((t) => t.sourceName === entry.sourceName && t.line === entry.line);
    if (at >= 0) tried[at] = entry;
    else tried.push(entry);
  };

  /** 预检一条线路：取到才算命中 */
  const probeOne = async (job: Job): Promise<Hit | null> => {
    if (left() <= 0) return null;
    const verdict = await probe(job.url);
    record(job, verdict);
    return verdict.verdict === 'ok' ? { job, verdict } : null;
  };

  /** 一批线路并行预检（最多 PROBE_WAVE 条同时），命中按传入的优先顺序取第一条 */
  const runWave = async (jobs: Job[]): Promise<Hit | null> => {
    const settled: Hit[] = [];
    for (let at = 0; at < jobs.length && left() > 0; at += PROBE_WAVE) {
      const results = await Promise.all(jobs.slice(at, at + PROBE_WAVE).map(probeOne));
      settled.push(...results.filter((item): item is Hit => item !== null));
    }
    return settled[0] ?? null;
  };

  /** 都没取到：把「说不清」的按优先顺序再探一次（最多 RETRY_UNKNOWN 条） */
  const retryUnknown = async (jobs: Job[]): Promise<Hit | null> => {
    let retried = 0;
    for (const job of jobs) {
      if (retried >= RETRY_UNKNOWN || left() <= 0) break;
      const entry = tried.find((t) => t.sourceName === job.source.name && t.line === job.line.name);
      if (!entry || entry.reason !== 'unknown') continue;
      retried += 1;
      const hit = await probeOne(job);
      if (hit) return hit;
    }
    return null;
  };

  const pick = ({ job, verdict }: Hit): Omit<CastAlternative, 'tried'> => ({
    url: job.url,
    verdict,
    via: {
      sourceKey: job.source.key,
      sourceName: job.source.name,
      vodName: job.vodName,
      line: job.line.name,
      index: ctx.index,
      count: job.line.urls.length,
      changedSource: job.changedSource,
    },
  });

  // 到别的来源搜同名影片：和查本片线路同时开始，省掉串行等待
  const currentBase = normalizeBase(ctx.source.url);
  const others = ctx.title
    ? ctx.sources.filter((s) => !s.isAdult && normalizeBase(s.url) !== currentBase).slice(0, MAX_ALT_SOURCES)
    : [];
  const searchPromise =
    others.length > 0
      ? search(others, ctx.title, Math.min(SEARCH_TIMEOUT_MS, left())).catch(() => [] as SameTitleHit[])
      : Promise.resolve([] as SameTitleHit[]);

  // 1) 同一部片的其它线路
  if (left() > 0) {
    const lines = await load(ctx.source, ctx.vodId, left()).catch(() => ({
      title: ctx.title,
      year: ctx.year,
      lines: [] as PlayLine[],
    }));
    const jobs = jobsOf(ctx.source, lines.title || ctx.title, lines.lines, false, MAX_ALT_LINES);
    const hit = (await runWave(jobs)) ?? (await retryUnknown(jobs));
    if (hit) return { ...pick(hit), tried };
  }

  // 2) 站内其它来源的同名影片（年份相同的优先）：
  //    先探每个候选最好的一条线路，都不行再探各自的备用线路
  if (others.length > 0 && left() > 0) {
    const found = await searchPromise;
    if (ctx.year) {
      found.sort((a, b) => Number(b.year === ctx.year) - Number(a.year === ctx.year));
    }
    const candidates = found.slice(0, MAX_ALT_CANDIDATES);
    const loaded = await Promise.all(
      candidates.map(async (cand) => ({
        cand,
        lines: await load(cand.source, cand.vodId, left()).catch(() => ({
          title: cand.name,
          year: cand.year,
          lines: [] as PlayLine[],
        })),
      }))
    );
    const perCandidate = loaded.map(({ cand, lines }) =>
      jobsOf(cand.source, lines.title || cand.name, lines.lines, true, MAX_ALT_LINES_PER_CANDIDATE)
    );
    const first = perCandidate.map((jobs) => jobs[0]).filter((job): job is Job => Boolean(job)).slice(0, MAX_ALT_PROBES);
    const hit =
      (await runWave(first)) ??
      (await runWave(perCandidate.flat().filter((job) => !first.includes(job)).slice(0, MAX_ALT_PROBES))) ??
      (await retryUnknown(perCandidate.flat()));
    if (hit) return { ...pick(hit), tried };
  }

  return { tried };
}


/* ───────────── 中转 ───────────── */

/** 读出流的开头几字节用于判断是否为播放列表，其余字节原样保留给后续透传 */
async function peekBody(
  body: ReadableStream<Uint8Array>
): Promise<{ head: Uint8Array; rest: ReadableStream<Uint8Array> }> {
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  let done = false;
  while (size < PEEK_BYTES && !done) {
    const result = await reader.read();
    if (result.done) {
      done = true;
      break;
    }
    chunks.push(result.value);
    size += result.value.byteLength;
  }
  const head = concatChunks(chunks);
  const rest = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (done) {
        controller.close();
        return;
      }
      const result = await reader.read();
      if (result.done) {
        done = true;
        controller.close();
        return;
      }
      controller.enqueue(result.value);
    },
    async cancel(reason) {
      done = true;
      await reader.cancel(reason).catch(() => {});
    },
  });
  return { head, rest };
}

function concatChunks(chunks: Uint8Array[]): Uint8Array {
  const total = chunks.reduce((n, c) => n + c.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}

async function readAll(head: Uint8Array, rest: ReadableStream<Uint8Array>): Promise<string> {
  const buf = await new Response(rest).arrayBuffer();
  const out = new Uint8Array(head.byteLength + buf.byteLength);
  out.set(head, 0);
  out.set(new Uint8Array(buf), head.byteLength);
  return new TextDecoder('utf-8').decode(out);
}

/** 子资源地址：同一个 grant、同样的过期时间与标志位，每个地址单独签名 */
function childUrlFactory(grant: ReturnType<typeof grantOf>, secret: string) {
  const cache = new Map<string, string>();
  return (absoluteUrl: string): string => {
    // 播放列表里本来就已指向本站代理的地址不再二次改写
    if (isProxiedUri(absoluteUrl) || absoluteUrl.startsWith('/api/cast/')) return absoluteUrl;
    const hit = cache.get(absoluteUrl);
    if (hit) return hit;
    const made = castChildPath(grant, absoluteUrl, secret);
    cache.set(absoluteUrl, made);
    return made;
  };
}

/**
 * 上游 4xx / 5xx：不再把片源的错误页原样透传给播放器（电视端只会显示「无法播放」，
 * 看不出原因），改成本站的纯文本说明。403 且带地区拒绝文案时说明是片源按地区拒绝。
 */
async function relayUpstreamError(response: Response): Promise<Response> {
  const head = await readBodyHead(response.body, 4096);
  const region = response.status === 403 && isRegionDeniedText(new TextDecoder('utf-8').decode(head));
  const status = response.status >= 500 ? 502 : response.status === 401 ? 403 : response.status;
  const message = region
    ? '片源 CDN 拒绝了本站服务器所在的地区（region has been denied）。这条直链播不了：请回播放页换线路或来源后重新生成。'
    : response.status >= 500
      ? '片源服务器出错，暂时取不到视频。请稍后重试，或回播放页重新生成直链。'
      : `片源返回 ${response.status}，无法播放。请回播放页换线路或来源后重新生成直链。`;
  return new NextResponse(message, {
    status,
    headers: {
      'Content-Type': 'text/plain; charset=utf-8',
      'Cache-Control': 'no-store',
      'Access-Control-Allow-Origin': '*',
      'X-Cast-Upstream-Status': String(response.status),
      ...(region ? { 'X-Cast-Reason': 'region' } : {}),
    },
  });
}

export async function handleCastStream(req: Request, pathSegments: string[]): Promise<Response> {
  const params = parseCastRequest(pathSegments, new URL(req.url).searchParams);
  if (!params) return new NextResponse('无效的直链', { status: 400 });
  const verdict = verifyCastRequest(params, castSecret());
  if (verdict === 'bad') return new NextResponse('直链签名无效', { status: 403 });
  if (verdict === 'expired') return new NextResponse('直链已过期，请在播放页重新生成', { status: 410 });
  if (!isValidProxyUrl(params.url)) return new NextResponse('无效的 URL', { status: 400 });

  const headers: Record<string, string> = { 'User-Agent': PROXY_USER_AGENT, Accept: '*/*' };
  const range = req.headers.get('range');
  if (range) headers.Range = range;

  let response: Response | undefined;
  let finalUrl = params.url;
  let lastError: unknown = null;
  const playlistTarget = isM3u8TargetUrl(params.url);
  const timeoutMs = playlistTarget ? PLAYLIST_TIMEOUT_MS : TIMEOUT_MS;
  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    try {
      const result = await fetchWithSafeRedirects(params.url, {
        headers,
        signal: AbortSignal.timeout(timeoutMs),
      });
      response = result.res;
      finalUrl = result.finalUrl;
      lastError = null;
      break;
    } catch (err) {
      lastError = err;
      if (isSSRFRejection(err)) {
        return new NextResponse(err instanceof Error ? err.message : '不允许访问私有/保留网络地址', {
          status: 403,
        });
      }
      // 播放列表已经等满 timeoutMs 就不再重试；只有连接层面的瞬时失败才再试一次
      // （2026-12-07 实测金鹰的 CDN 偶尔连不上，紧接着再连 1.7 秒就取到）。分片和密钥照旧每次都重试
      if (playlistTarget && attempt === 0 && !isTransientConnectFailure(err)) break;
    }
  }
  if (!response || !response.body) {
    const timedOut = lastError instanceof Error && lastError.name === 'TimeoutError';
    const message = lastError instanceof Error ? lastError.message.replace(/^上游请求失败:\s*/, '') : '未知错误';
    const reason = timedOut
      ? `片源服务器 ${Math.round(timeoutMs / 1000)} 秒内没有返回`
      : isTransientConnectFailure(lastError)
        ? `连不上片源服务器（${message.split(/\s/)[0]}）`
        : message;
    const hint = playlistTarget ? '这条线路太慢或已失效，请回播放页换线路或来源后重新生成。' : '稍等一下再试，或回播放页重新生成。';
    return new NextResponse(`直链上游请求失败：${reason}。${hint}`, {
      status: 502,
      headers: {
        'Content-Type': 'text/plain; charset=utf-8',
        'Cache-Control': 'no-store',
        'Access-Control-Allow-Origin': '*',
      },
    });
  }
  if (response.status >= 400) return relayUpstreamError(response);

  // 上游的类型头五花八门（x-mpegURL 大小写不一、text/plain、octet-stream、甚至没有），
  // 只要有可能是文本就先读开头几字节按内容判断
  const contentType = (response.headers.get('content-type') || '').toLowerCase();
  const maybePlaylist =
    contentType.includes('mpegurl') ||
    contentType.startsWith('text/') ||
    contentType === '' ||
    contentType === 'application/octet-stream' ||
    isM3u8TargetUrl(params.url);

  if (maybePlaylist) {
    const { head, rest } = await peekBody(response.body);
    if (isPlaylistText(head)) {
      const text = await readAll(head, rest);
      const grant = grantOf(params);
      const secret = castSecret();
      const isMediaPlaylist = !text.includes('#EXT-X-STREAM-INF');
      const stripAds = isMediaPlaylist && (params.flags & CAST_FLAG_ADFILTER) !== 0;
      const content = stripAds ? stripAdGroups(text) : text;
      const rewritten = rewriteM3u8(content, finalUrl, 0, '', childUrlFactory(grant, secret));
      return new NextResponse(rewritten, {
        status: response.status,
        headers: {
          'Content-Type': 'application/vnd.apple.mpegurl',
          'Cache-Control': 'no-store',
          'Access-Control-Allow-Origin': '*',
          'X-Cast-Kind': isMediaPlaylist ? 'media' : 'master',
        },
      });
    }
    // 不是播放列表：把已读出的开头接回去原样透传
    response = new Response(streamWithPrefix(head, rest), { status: response.status, headers: response.headers });
  }

  const outHeaders = new Headers();
  for (const name of ['content-type', 'accept-ranges', 'content-range', 'etag', 'last-modified']) {
    const v = response.headers.get(name);
    if (v) outHeaders.set(name, v);
  }
  // 电视端播放器多半靠 Content-Type 认资源：上游给 octet-stream / 不给时按扩展名补
  const upstreamType = (outHeaders.get('content-type') || '').toLowerCase();
  if (!upstreamType || upstreamType === 'application/octet-stream') {
    outHeaders.set('content-type', inferMediaType(params.url));
  }
  outHeaders.set('Cache-Control', 'public, max-age=3600');
  outHeaders.set('Access-Control-Allow-Origin', '*');
  return new NextResponse(response.body, { status: response.status, headers: outHeaders });
}

const MEDIA_TYPES: [RegExp, string][] = [
  [/\.ts$/i, 'video/mp2t'],
  [/\.m4s$|\.cmfv$|\.cmfa$/i, 'video/iso.segment'],
  [/\.mp4$|\.m4v$/i, 'video/mp4'],
  [/\.m4a$/i, 'audio/mp4'],
  [/\.aac$/i, 'audio/aac'],
  [/\.mp3$/i, 'audio/mpeg'],
  [/\.webm$/i, 'video/webm'],
  [/\.mkv$/i, 'video/x-matroska'],
  [/\.flv$/i, 'video/x-flv'],
  [/\.vtt$/i, 'text/vtt'],
];

/** 按扩展名猜媒体类型；猜不出给通用二进制 */
export function inferMediaType(url: string): string {
  const path = url.split(/[?#]/, 1)[0];
  for (const [re, type] of MEDIA_TYPES) if (re.test(path)) return type;
  return 'application/octet-stream';
}

function streamWithPrefix(head: Uint8Array, rest: ReadableStream<Uint8Array>): ReadableStream<Uint8Array> {
  const reader = rest.getReader();
  let sent = false;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (!sent) {
        sent = true;
        if (head.byteLength > 0) controller.enqueue(head);
        return;
      }
      const result = await reader.read();
      if (result.done) {
        controller.close();
        return;
      }
      controller.enqueue(result.value);
    },
    async cancel(reason) {
      await reader.cancel(reason).catch(() => {});
    },
  });
}
