import { getCache, setCache, fetchWithSafeRedirects } from './fetch-utils';
import { PROXY_USER_AGENT } from './proxy-handlers';
import { isValidProxyUrl } from './ssrf';
import { isRegionDeniedText } from './cast-contract';
import type { CastProbeBlock, CastProbeVerdict } from './cast-contract';

/**
 * 签发投屏直链之前的预检：用和中转完全相同的请求头去取片源地址的开头几 KB，
 * 判断「本站服务器能不能取到这条线路」。取不到就不签发，并给出能看懂的原因，
 * 免得把片源 CDN 的 403 页面当成播放列表交给电视端的播放器。
 *
 * - 请求头与 handleCastStream 一致（浏览器 UA + Accept + Range），不带任何 cookie；
 * - 预算 2.5 秒，只读开头，读完立即断开；
 * - 超时 / 连接失败这类说不清的原因归为 unknown：照常签发，由调用方标注「未确认」。
 */

/** 预检超时预算：国内 CDN 从海外取 4 KB 实测 1.7–2.2 秒，给到 3 秒（任务书上限） */
export const CAST_PROBE_TIMEOUT_MS = 3000;
export const CAST_PROBE_BYTES = 4096;

function looksLikeHtml(contentType: string, headText: string): boolean {
  if (/text\/html|application\/xhtml/i.test(contentType)) return true;
  return (
    /^\s*(?:<!doctype|<html|<head|<body|<script|<\?xml|<iframe)/i.test(headText) ||
    /<html[\s>]/i.test(headText)
  );
}

export function isPlaylistHead(head: Uint8Array): boolean {
  // 跳过 UTF-8 BOM 与空白
  let i = 0;
  while (i < head.byteLength && (head[i] === 0xef || head[i] === 0xbb || head[i] === 0xbf || head[i] <= 0x20)) {
    i += 1;
  }
  return new TextDecoder('latin1').decode(head.subarray(i, i + 7)) === '#EXTM3U';
}

export interface ProbeResponseFacts {
  status: number;
  contentType: string;
  head: Uint8Array;
}

/** 把一次上游响应归类；纯函数，便于单测 */
export function classifyProbeResponse(facts: ProbeResponseFacts): CastProbeVerdict {
  const { status, head } = facts;
  const contentType = (facts.contentType || '').toLowerCase();
  const headText = new TextDecoder('utf-8').decode(head);
  const blocked = (verdict: CastProbeBlock): CastProbeVerdict => ({ verdict, status, ms: 0 });
  if (status === 401 || status === 403 || status === 451) {
    return blocked(isRegionDeniedText(headText) ? 'region' : 'forbidden');
  }
  if (status === 404 || status === 410) return blocked('gone');
  if (status >= 500) return blocked('upstream');
  if (status >= 400) return blocked('forbidden');
  // 2xx：看内容
  if (isPlaylistHead(head)) {
    return {
      verdict: 'ok',
      playlist: headText.includes('#EXT-X-STREAM-INF') ? 'master' : 'media',
      status,
      ms: 0,
    };
  }
  if (looksLikeHtml(contentType, headText) || contentType.includes('application/json')) {
    return blocked('webpage');
  }
  return { verdict: 'ok', playlist: null, status, ms: 0 };
}

export type ProbeFetcher = typeof fetchWithSafeRedirects;

/** 只读正文开头 limit 字节，读完立即断开（上游不用把剩下的推完） */
export async function readBodyHead(
  body: ReadableStream<Uint8Array> | null,
  limit: number
): Promise<Uint8Array> {
  if (!body) return new Uint8Array();
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (size < limit) {
      const result = await reader.read();
      if (result.done) break;
      chunks.push(result.value);
      size += result.value.byteLength;
    }
  } finally {
    reader.cancel().catch(() => {});
  }
  const out = new Uint8Array(Math.min(size, limit));
  let offset = 0;
  for (const chunk of chunks) {
    if (offset >= out.byteLength) break;
    out.set(chunk.subarray(0, out.byteLength - offset), offset);
    offset += chunk.byteLength;
  }
  return out;
}

function errorDetail(err: unknown): string {
  if (err instanceof Error) {
    if (err.name === 'TimeoutError' || err.name === 'AbortError') return 'timeout';
    const cause = (err as { cause?: unknown }).cause;
    if (cause instanceof Error && cause.message) return `${err.message}: ${cause.message}`;
    return err.message;
  }
  return String(err);
}

export interface ProbeOptions {
  timeoutMs?: number;
  fetcher?: ProbeFetcher;
}

/** 探测一个片源地址：服务器能不能取到、取到的是不是播放列表 / 媒体 */
export async function probeCastTarget(url: string, options: ProbeOptions = {}): Promise<CastProbeVerdict> {
  const timeoutMs = options.timeoutMs ?? CAST_PROBE_TIMEOUT_MS;
  const fetcher = options.fetcher ?? fetchWithSafeRedirects;
  const started = Date.now();
  // 内网地址、被屏蔽的主机：本来就不许签，不用发请求
  if (!isValidProxyUrl(url)) {
    return { verdict: 'forbidden', status: 0, ms: 0, detail: '地址不在允许范围内' };
  }
  try {
    const result = await fetcher(
      url,
      {
        headers: {
          'User-Agent': PROXY_USER_AGENT,
          Accept: '*/*',
          Range: `bytes=0-${CAST_PROBE_BYTES - 1}`,
        },
        signal: AbortSignal.timeout(timeoutMs),
      },
      { headerTimeoutMs: timeoutMs }
    );
    const res = result.res;
    const contentType = res.headers.get('content-type') || '';
    // 响应头到了、正文读到一半被断开（有的 CDN 会重置 HTTP/2 流）：
    // 状态码已经能说明取不到（4xx / 5xx）就按状态码算，2xx 说不清就是 unknown
    let head: Uint8Array;
    try {
      head = await readBodyHead(res.body, CAST_PROBE_BYTES);
    } catch (err) {
      if (res.status >= 400) {
        const verdict = classifyProbeResponse({ status: res.status, contentType, head: new Uint8Array(0) });
        const ms = Date.now() - started;
        return verdict.verdict === 'ok' ? { ...verdict, ms } : { ...verdict, ms, detail: errorDetail(err) };
      }
      return { verdict: 'unknown', status: res.status, ms: Date.now() - started, detail: errorDetail(err) };
    }
    const verdict = classifyProbeResponse({ status: res.status, contentType, head });
    return { ...verdict, ms: Date.now() - started };
  } catch (err) {
    // SSRF 校验没过：这条地址本来就不许签
    if (err instanceof Error && /被拒绝/.test(err.message)) {
      return { verdict: 'forbidden', status: 0, ms: Date.now() - started, detail: err.message };
    }
    return { verdict: 'unknown', status: null, ms: Date.now() - started, detail: errorDetail(err) };
  }
}

const OK_CACHE_TTL_MS = 60_000;
const BLOCK_CACHE_TTL_MS = 120_000;

/** 同一地址短时间内不重复探测：能取到的记 1 分钟，确定取不到的记 2 分钟；说不清的不缓存 */
export async function probeCastTargetCached(
  url: string,
  options: ProbeOptions = {}
): Promise<CastProbeVerdict> {
  const key = `cast-probe:${url}`;
  const cached = getCache<CastProbeVerdict>(key);
  if (cached) return cached;
  const verdict = await probeCastTarget(url, options);
  if (verdict.verdict === 'ok') setCache(key, verdict, OK_CACHE_TTL_MS);
  else if (verdict.verdict !== 'unknown') setCache(key, verdict, BLOCK_CACHE_TTL_MS);
  return verdict;
}
