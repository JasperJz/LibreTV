import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/fetch-utils', () => ({ fetchWithSafeRedirects: vi.fn() }));

import { SESSION_COOKIE, signSession } from '@/lib/auth';
import { fetchWithSafeRedirects } from '@/lib/fetch-utils';
import {
  CAST_LINK_TTL_MS,
  castChildPath,
  castRootPath,
  castSecret,
  createCastGrant,
  parseCastRequest,
  verifyCastRequest,
  type CastRequestParams,
} from './cast-link';
import { handleCastLink, handleCastStream, inferMediaType } from './cast-handlers';
import { isPlaylistText } from './m3u8';

const mockedFetch = vi.mocked(fetchWithSafeRedirects);

const ORIGIN = 'https://cdn.example.com';
const MEDIA_URL = `${ORIGIN}/movie/index.m3u8`;

function authHeaders(): Record<string, string> {
  return { 'content-type': 'application/json', cookie: `${SESSION_COOKIE}=${signSession().token}` };
}

function linkRequest(body: unknown, headers: Record<string, string> = authHeaders()): Request {
  return new Request('https://site.test/api/cast/link', { method: 'POST', headers, body: JSON.stringify(body) });
}

/** 把站内路径拆成 handler 需要的路径段与查询串 */
function splitPath(path: string): { segments: string[]; params: URLSearchParams } {
  const url = new URL(path, 'https://site.test');
  return { segments: url.pathname.replace(/^\/api\/cast\//, '').split('/'), params: url.searchParams };
}

function parsePath(path: string): CastRequestParams | null {
  const { segments, params } = splitPath(path);
  return parseCastRequest(segments, params);
}

async function run(path: string, init: { range?: string } = {}): Promise<Response> {
  const headers = new Headers();
  if (init.range) headers.set('range', init.range);
  return handleCastStream(new Request(`https://site.test${path}`, { headers }), splitPath(path).segments);
}

function upstreamHeaders(init: RequestInit | undefined): Record<string, string> {
  return (init?.headers ?? {}) as Record<string, string>;
}

function masterPlaylist(): string {
  return (
    '\uFEFF#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=2000000,RESOLUTION=1920x1080\n1080/index.m3u8\n' +
    '#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=1280x720\n720/index.m3u8\n'
  );
}

/** 正片 + adjump 中插广告段 + 正片（与 m3u8.test.ts 的实测结构同型） */
function mediaPlaylist(): string {
  const lines = ['#EXTM3U', '#EXT-X-TARGETDURATION:3', '#EXT-X-KEY:METHOD=AES-128,URI="key.key",IV=0x0'];
  for (let i = 0; i < 312; i++) lines.push('#EXTINF:1,', `${String(i).padStart(7, '0')}.ts`);
  lines.push('#EXT-X-DISCONTINUITY');
  for (let i = 0; i < 3; i++) lines.push('#EXTINF:3,', `/video/adjump/time/1787320001790000000${i}.ts`);
  lines.push('#EXT-X-DISCONTINUITY', '#EXTINF:1,', '0000312.ts', '#EXT-X-ENDLIST');
  return lines.join('\n');
}

beforeEach(() => {
  process.env.PASSWORD = 'dev-password';
  delete process.env.PROXY_SECRET;
  mockedFetch.mockReset();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('cast-link 签名', () => {
  it('根地址与子地址都能被还原并校验通过', () => {
    const { grant, path } = createCastGrant(MEDIA_URL, { adFilter: true, ttlMs: 60_000 });
    const parsed = parsePath(path);
    expect(parsed).toMatchObject({ gid: grant.gid, kind: 'r', url: MEDIA_URL, flags: 1 });
    expect(verifyCastRequest(parsed!, 'wrong-secret')).toBe('bad');
    expect(verifyCastRequest(parsed!, castSecret())).toBe('ok');

    const child = castChildPath(grant, `${ORIGIN}/movie/1080/key.key`, castSecret());
    const c = parsePath(child);
    expect(c).toMatchObject({ kind: 'c', url: `${ORIGIN}/movie/1080/key.key`, expiresAt: grant.expiresAt });
    expect(verifyCastRequest(c!, castSecret())).toBe('ok');
  });

  it('有效期默认 12 小时，上限 24 小时，过期后判定 expired', () => {
    const now = Date.UTC(2026, 11, 7, 0, 0, 0);
    const d = createCastGrant(MEDIA_URL, { now });
    expect(d.grant.expiresAt - now).toBe(CAST_LINK_TTL_MS);
    const long = createCastGrant(MEDIA_URL, { now, ttlMs: 72 * 3600_000 });
    expect(long.grant.expiresAt - now).toBe(24 * 3600_000);
    const parsed = parsePath(long.path)!;
    expect(verifyCastRequest(parsed, castSecret(), now + 1)).toBe('ok');
    expect(verifyCastRequest(parsed, castSecret(), long.grant.expiresAt)).toBe('expired');
  });

  it('改动地址、过期时间、标志位或类型都会使签名失效', () => {
    const parsed = parsePath(createCastGrant(MEDIA_URL).path)!;
    expect(verifyCastRequest({ ...parsed, url: `${ORIGIN}/other.m3u8` }, castSecret())).toBe('bad');
    expect(verifyCastRequest({ ...parsed, expiresAt: parsed.expiresAt + 1 }, castSecret())).toBe('bad');
    expect(verifyCastRequest({ ...parsed, flags: parsed.flags | 1 }, castSecret())).toBe('bad');
    expect(verifyCastRequest({ ...parsed, kind: 'c' }, castSecret())).toBe('bad');
    expect(verifyCastRequest({ ...parsed, flags: 99 }, castSecret())).toBe('bad');
  });

  it('格式不合法的路径一律拒绝解析', () => {
    const gid = 'a'.repeat(32);
    const good = 'u=1&e=2&f=0&s=x';
    expect(parseCastRequest(['not-a-gid', 'index.m3u8'], new URLSearchParams(good))).toBeNull();
    expect(parseCastRequest([gid, 'x'], new URLSearchParams(good))).toBeNull();
    expect(parseCastRequest([gid, 'c', 'extra'], new URLSearchParams(good))).toBeNull();
    expect(parseCastRequest([gid, 'c'], new URLSearchParams('e=2&f=0&s=x'))).toBeNull();
    expect(parseCastRequest([gid, 'c'], new URLSearchParams('u=1&e=abc&f=0&s=x'))).toBeNull();
    expect(parseCastRequest([gid, 'c'], new URLSearchParams('u=1&e=2&f=0'))).toBeNull();
  });

  it('castRootPath 能用同一 grant 重新签出根地址', () => {
    const { grant } = createCastGrant(MEDIA_URL);
    expect(castRootPath(grant, MEDIA_URL, castSecret()).startsWith(`/api/cast/${grant.gid}/index.m3u8?`)).toBe(true);
  });
});

describe('handleCastLink', () => {
  it('未登录拒绝签发', async () => {
    const res = await handleCastLink(linkRequest({ url: MEDIA_URL }, { 'content-type': 'application/json' }));
    expect(res.status).toBe(401);
  });

  it('只接受公网 http(s) 地址与合法请求体', async () => {
    expect((await handleCastLink(linkRequest({ url: 'ftp://cdn.example.com/a.m3u8' }))).status).toBe(400);
    expect((await handleCastLink(linkRequest({ url: 'http://127.0.0.1:8080/x' }))).status).toBe(400);
    expect((await handleCastLink(linkRequest({ nope: 1 }))).status).toBe(400);
    const broken = await handleCastLink(
      new Request('https://site.test/api/cast/link', { method: 'POST', headers: authHeaders(), body: '{' })
    );
    expect(broken.status).toBe(400);
  });

  it('签发出站内路径、过期时间与标志位', async () => {
    const before = Date.now();
    const res = await handleCastLink(linkRequest({ url: MEDIA_URL, adFilter: true, ttlHours: 3 }));
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const json = (await res.json()) as { path: string; expiresAt: number; adFilter: boolean };
    expect(json.path.startsWith('/api/cast/')).toBe(true);
    expect(json.path).toContain('/index.m3u8?');
    expect(json.adFilter).toBe(true);
    expect(json.expiresAt - before).toBeGreaterThanOrEqual(3 * 3600_000 - 1000);
    expect(json.expiresAt - before).toBeLessThanOrEqual(3 * 3600_000 + 1000);
    expect(verifyCastRequest(parsePath(json.path)!, castSecret())).toBe('ok');
  });
});

describe('handleCastStream', () => {
  it('根播放列表：按内容识别、以重定向后的地址为基准改写子清单', async () => {
    const { path } = createCastGrant(MEDIA_URL);
    mockedFetch.mockResolvedValueOnce({
      // 上游不给 mpegurl 类型，还带了 BOM：必须按内容判断
      res: new Response(masterPlaylist(), { headers: { 'content-type': 'application/octet-stream' } }),
      finalUrl: `${ORIGIN}/movie/list_v2.m3u8?sign=1`,
    });
    const res = await run(path);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('application/vnd.apple.mpegurl');
    expect(res.headers.get('x-cast-kind')).toBe('master');
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('access-control-allow-origin')).toBe('*');
    const text = await res.text();
    expect(text).toContain('#EXTM3U');
    const children = [...text.matchAll(/\/api\/cast\/[0-9a-f]{32}\/c\?[^\s]+/g)].map((m) => m[0]);
    expect(children).toHaveLength(2);
    const first = parsePath(children[0]);
    expect(first).toMatchObject({ kind: 'c', url: `${ORIGIN}/movie/1080/index.m3u8` });
    expect(verifyCastRequest(first!, castSecret())).toBe('ok');
    expect(upstreamHeaders(mockedFetch.mock.calls[0][1])['User-Agent']).toContain('Mozilla');
  });

  it('上游类型头是大小写混杂的 x-mpegURL 时同样按内容识别', async () => {
    const { path } = createCastGrant(MEDIA_URL);
    mockedFetch.mockResolvedValueOnce({
      res: new Response('#EXTM3U\n#EXTINF:10,\na.ts\n', { headers: { 'content-type': 'application/x-mpegURL' } }),
      finalUrl: MEDIA_URL,
    });
    const res = await run(path);
    expect(res.headers.get('x-cast-kind')).toBe('media');
    expect(await res.text()).toContain('/api/cast/');
  });

  it('分片上游只给 octet-stream：按扩展名补成 video/mp2t', async () => {
    const { grant } = createCastGrant(MEDIA_URL);
    const seg = castChildPath(grant, `${ORIGIN}/movie/1080/0000000.ts?sign=1`, castSecret());
    mockedFetch.mockResolvedValueOnce({
      res: new Response(new Uint8Array([0x47]), { headers: { 'content-type': 'application/octet-stream' } }),
      finalUrl: `${ORIGIN}/movie/1080/0000000.ts?sign=1`,
    });
    const res = await run(seg);
    expect(res.headers.get('content-type')).toBe('video/mp2t');
  });

  it('子播放列表：开了广告过滤就去掉 adjump 段，密钥与分片全部签名', async () => {
    const { grant } = createCastGrant(MEDIA_URL, { adFilter: true });
    const child = castChildPath(grant, `${ORIGIN}/movie/1080/index.m3u8`, castSecret());
    mockedFetch.mockResolvedValueOnce({
      res: new Response(mediaPlaylist(), { headers: { 'content-type': 'application/vnd.apple.mpegurl' } }),
      finalUrl: `${ORIGIN}/movie/1080/index.m3u8`,
    });
    const res = await run(child);
    expect(res.status).toBe(200);
    expect(res.headers.get('x-cast-kind')).toBe('media');
    const text = await res.text();
    expect(text).not.toContain('adjump');
    expect(text).toContain('#EXT-X-KEY:METHOD=AES-128,URI="/api/cast/');
    const urls = [...text.matchAll(/\/api\/cast\/[0-9a-f]{32}\/c\?[^\s"]+/g)].map((m) => m[0]);
    // 1 个密钥 + 313 个正片分片（3 个广告分片被过滤）
    expect(urls).toHaveLength(314);
    expect(urls.every((u) => u.includes(`/${grant.gid}/c?`))).toBe(true);
    for (const u of urls) {
      const p = parsePath(u);
      expect(p?.kind).toBe('c');
      expect(verifyCastRequest(p!, castSecret())).toBe('ok');
    }
    expect(parsePath(urls[0])?.url).toBe(`${ORIGIN}/movie/1080/key.key`);
    expect(parsePath(urls[1])?.url).toBe(`${ORIGIN}/movie/1080/0000000.ts`);
    expect(parsePath(urls[313])?.url).toBe(`${ORIGIN}/movie/1080/0000312.ts`);
    expect(text).toContain('#EXT-X-ENDLIST');
  });

  it('子播放列表：没开广告过滤时只改地址，内容原样', async () => {
    const { grant } = createCastGrant(MEDIA_URL, { adFilter: false });
    const child = castChildPath(grant, `${ORIGIN}/movie/1080/index.m3u8`, castSecret());
    mockedFetch.mockResolvedValueOnce({
      res: new Response(mediaPlaylist(), { headers: { 'content-type': 'text/plain' } }),
      finalUrl: `${ORIGIN}/movie/1080/index.m3u8`,
    });
    const text = await (await run(child)).text();
    expect(text).toContain('#EXT-X-ENDLIST');
    const urls = [...text.matchAll(/\/api\/cast\/[0-9a-f]{32}\/c\?[^\s"]+/g)].map((m) => m[0]);
    // 1 个密钥 + 312 + 3 个广告分片 + 1 个结尾分片：一个不少
    expect(urls).toHaveLength(317);
    const decoded = urls.map((u) => parsePath(u)?.url ?? '');
    expect(decoded.filter((u) => u.includes('/adjump/'))).toHaveLength(3);
    expect(decoded[decoded.length - 1]).toBe(`${ORIGIN}/movie/1080/0000312.ts`);
  });

  it('分片：字节原样透传、Range 转发、响应头保留', async () => {
    const { grant } = createCastGrant(MEDIA_URL);
    const seg = castChildPath(grant, `${ORIGIN}/movie/1080/0000000.ts`, castSecret());
    const bytes = new Uint8Array([0x47, 0x00, 0xff, 0x10, 0x00, 0x01, 0xfe, 0x7f, 0x47, 0x99]);
    mockedFetch.mockResolvedValueOnce({
      res: new Response(bytes, {
        status: 206,
        headers: {
          'content-type': 'video/mp2t',
          'content-range': 'bytes 0-9/1880',
          'accept-ranges': 'bytes',
          etag: '"abc"',
        },
      }),
      finalUrl: `${ORIGIN}/movie/1080/0000000.ts`,
    });
    const res = await run(seg, { range: 'bytes=0-9' });
    expect(res.status).toBe(206);
    expect(res.headers.get('content-type')).toBe('video/mp2t');
    expect(res.headers.get('content-range')).toBe('bytes 0-9/1880');
    expect(res.headers.get('accept-ranges')).toBe('bytes');
    expect(res.headers.get('etag')).toBe('"abc"');
    expect(res.headers.get('cache-control')).toBe('public, max-age=3600');
    expect(res.headers.get('x-cast-kind')).toBeNull();
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(bytes);
    const init = mockedFetch.mock.calls[0][1] as RequestInit;
    expect(upstreamHeaders(init).Range).toBe('bytes=0-9');
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it('密钥这类非 m3u8 的 text/* 资源不会被当成播放列表改写', async () => {
    const { grant } = createCastGrant(MEDIA_URL);
    const key = castChildPath(grant, `${ORIGIN}/movie/1080/key.key`, castSecret());
    const raw = new Uint8Array(16).fill(0xa1);
    mockedFetch.mockResolvedValueOnce({
      res: new Response(raw, { headers: { 'content-type': 'text/plain' } }),
      finalUrl: `${ORIGIN}/movie/1080/key.key`,
    });
    const res = await run(key);
    expect(res.headers.get('x-cast-kind')).toBeNull();
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(raw);
  });

  it('签名被改 → 403；过期 → 410；路径不合法 → 400；签给私网地址 → 400', async () => {
    const { path } = createCastGrant(MEDIA_URL);
    expect((await run(path.replace('&s=', '&s=0'))).status).toBe(403);
    const expired = createCastGrant(MEDIA_URL, { ttlMs: 60_000, now: Date.now() - 120_000 });
    expect((await run(expired.path)).status).toBe(410);
    expect((await handleCastStream(new Request('https://site.test/x'), ['bad', 'index.m3u8'])).status).toBe(400);
    const priv = castChildPath(createCastGrant(MEDIA_URL).grant, 'http://192.168.1.2/x.key', castSecret());
    expect((await run(priv)).status).toBe(400);
    expect(mockedFetch).not.toHaveBeenCalled();
  });

  it('上游 SSRF 拒绝 → 403；上游失败重试一次后 → 502', async () => {
    const { path } = createCastGrant(MEDIA_URL);
    mockedFetch.mockRejectedValueOnce(new Error('目标地址被拒绝'));
    expect((await run(path)).status).toBe(403);
    expect(mockedFetch).toHaveBeenCalledTimes(1);
    mockedFetch.mockRejectedValueOnce(new Error('boom'));
    expect((await run(path)).status).toBe(502);
    expect(mockedFetch).toHaveBeenCalledTimes(3);
  });
});

describe('inferMediaType', () => {
  it('按扩展名补媒体类型，查询串不影响判断', () => {
    expect(inferMediaType('https://x/y/a.ts?sign=1')).toBe('video/mp2t');
    expect(inferMediaType('https://x/y/a.M4S')).toBe('video/iso.segment');
    expect(inferMediaType('https://x/y/key.key')).toBe('application/octet-stream');
    expect(inferMediaType('https://x/y/noext')).toBe('application/octet-stream');
  });
});

describe('isPlaylistText', () => {
  it('识别 BOM / 前导空白，拒绝普通二进制与文本', () => {
    expect(isPlaylistText(new TextEncoder().encode('#EXTM3U\n'))).toBe(true);
    expect(isPlaylistText(new Uint8Array([0xef, 0xbb, 0xbf, 0x23, 0x45, 0x58, 0x54, 0x4d, 0x33, 0x55]))).toBe(true);
    expect(isPlaylistText(new TextEncoder().encode('\n #EXTM3U'))).toBe(true);
    expect(isPlaylistText(new TextEncoder().encode('<html>'))).toBe(false);
    expect(isPlaylistText(new Uint8Array([0x47, 0x40, 0x00, 0x10]))).toBe(false);
    expect(isPlaylistText(new Uint8Array(0))).toBe(false);
    expect(isPlaylistText(new TextEncoder().encode('#EXTM3'))).toBe(false);
  });
});
