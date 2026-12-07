import { NextResponse } from 'next/server';
import { guardRequest } from '@/lib/api-guard';
import { isValidProxyUrl } from '@/lib/ssrf';
import { fetchWithSafeRedirects } from '@/lib/fetch-utils';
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

/**
 * 投屏直链的两端：
 * - POST /api/cast/link（需登录）：把一条片源地址签成限时直链；
 * - GET  /api/cast/<gid>/index.m3u8|c（不需要 cookie）：按签名放行并拉上游，
 *   播放列表改写成同样签名的子资源地址，分片 / 密钥原样流式透传。
 *
 * 与 /api/proxy 的差别：这里没有会话，凭证在 URL 里；其余（SSRF 校验、逐跳重定向
 * 检查、Range 透传、广告分片过滤）与代理链路保持一致，保证电视端看到的
 * 播放列表和站内 hls.js 播放的是同一份内容。
 */

const TIMEOUT_MS = 8000;
const MAX_RETRIES = 1;
const PEEK_BYTES = 16;

function isSSRFRejection(err: unknown): boolean {
  return err instanceof Error && /被拒绝/.test(err.message);
}

export interface CastLinkBody {
  url?: unknown;
  adFilter?: unknown;
  ttlHours?: unknown;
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
    Number.isFinite(ttlHours) && ttlHours > 0 ? Math.round(ttlHours * 3600_000) : undefined;
  const { grant, path } = createCastGrant(url, {
    adFilter: body.adFilter === true,
    ttlMs: ttlMs !== undefined ? Math.min(ttlMs, CAST_LINK_MAX_TTL_MS) : undefined,
  });
  return NextResponse.json(
    { path, expiresAt: grant.expiresAt, adFilter: (grant.flags & CAST_FLAG_ADFILTER) !== 0 },
    { headers: { 'Cache-Control': 'no-store' } }
  );
}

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
  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    try {
      const result = await fetchWithSafeRedirects(params.url, {
        headers,
        signal: AbortSignal.timeout(TIMEOUT_MS),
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
    }
  }
  if (!response || !response.body) {
    return new NextResponse(`直链上游请求失败: ${lastError instanceof Error ? lastError.message : '未知错误'}`, {
      status: 502,
    });
  }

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
