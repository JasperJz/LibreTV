import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/fetch-utils', () => {
  // 与真实实现同语义的进程内 TTL 缓存，测试之间可整体清空
  const store = new Map<string, { value: unknown; expiresAt: number }>();
  return {
    fetchWithSafeRedirects: vi.fn(),
    fetchUpstream: vi.fn(),
    getCache: vi.fn(<T,>(key: string): T | undefined => {
      const hit = store.get(key);
      if (!hit) return undefined;
      if (Date.now() > hit.expiresAt) {
        store.delete(key);
        return undefined;
      }
      return hit.value as T;
    }),
    setCache: vi.fn((key: string, value: unknown, ttlMs: number) => {
      store.set(key, { value, expiresAt: Date.now() + ttlMs });
    }),
    __resetCache: () => store.clear(),
  };
});

// 换线要查采集站：这里不联网，按用例给固定数据
vi.mock('@/lib/cms-upstream', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/cms-upstream')>();
  return { ...actual, fetchPlayLines: vi.fn(), fetchCmsJson: vi.fn() };
});

import { SESSION_COOKIE, signSession } from '@/lib/auth';
import { fetchWithSafeRedirects } from '@/lib/fetch-utils';
import * as fetchUtilsModule from '@/lib/fetch-utils';
import { fetchCmsJson, fetchPlayLines } from '@/lib/cms-upstream';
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
import type { CastLinkBlocked, CastLinkOk } from './cast-contract';
import { handleCastLink, handleCastStream, inferMediaType } from './cast-handlers';
import { isPlaylistText } from './m3u8';
import type { SourceConfig } from './types';

const mockedFetch = vi.mocked(fetchWithSafeRedirects);
const resetUpstreamCache = (fetchUtilsModule as { __resetCache?: () => void }).__resetCache ?? (() => {});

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
  vi.mocked(fetchPlayLines).mockReset();
  // 默认当成「采集站查不到」；需要线路的用例自己覆盖
  vi.mocked(fetchPlayLines).mockRejectedValue(new Error('站点返回了网页而不是数据接口（可能已停用或被拦截）'));
  vi.mocked(fetchCmsJson).mockReset();
  resetUpstreamCache();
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
    const res = await handleCastLink(linkRequest({ url: MEDIA_URL, adFilter: true, ttlHours: 3, probe: false }));
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const json = (await res.json()) as { path: string; expiresAt: number; adFilter: boolean; probe: unknown };
    expect(json.path.startsWith('/api/cast/')).toBe(true);
    expect(json.path).toContain('/index.m3u8?');
    expect(json.adFilter).toBe(true);
    expect(json.expiresAt - before).toBeGreaterThanOrEqual(3 * 3600_000 - 1000);
    expect(json.expiresAt - before).toBeLessThanOrEqual(3 * 3600_000 + 1000);
    expect(json.probe).toBeNull();
    expect(verifyCastRequest(parsePath(json.path)!, castSecret())).toBe('ok');
  });
});

/** 上游响应：按状态码 + 正文 + 类型头造一个 Response（206 时带 Content-Range） */
function upstreamResponse(status: number, body: string, contentType = 'text/plain', extra: Record<string, string> = {}): Response {
  return new Response(body, {
    status,
    headers: { 'content-type': contentType, ...extra },
  });
}

const REGION_PAGE =
  '<html><head><title>403 Forbidden</title></head><body><h1>The region has been denied</h1></body></html>';

const FFZY: SourceConfig = { key: 'env_0', name: '非凡资源', url: 'http://cj.ffzyapi.com/api.php/provide/vod' };
const LZ: SourceConfig = { key: 'env_1', name: '量子资源', url: 'https://cj.lziapi.com/api.php/provide/vod' };

describe('handleCastLink 预检', () => {
  it('服务器能取到（200 + 播放列表）→ 签发，并带上预检结果', async () => {
    mockedFetch.mockResolvedValue({
      res: upstreamResponse(200, '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\na/index.m3u8\n', 'application/vnd.apple.mpegurl'),
      finalUrl: MEDIA_URL,
    });
    const res = await handleCastLink(linkRequest({ url: MEDIA_URL }));
    expect(res.status).toBe(200);
    const json = (await res.json()) as CastLinkOk;
    expect(json.path).toContain('/index.m3u8?');
    expect(json.probe).toMatchObject({ verdict: 'ok', playlist: 'master', status: 200 });
    // 预检用和中转一样的请求头，不带 cookie
    const [calledUrl, init] = mockedFetch.mock.calls[0];
    expect(calledUrl).toBe(MEDIA_URL);
    expect(upstreamHeaders(init)).toMatchObject({ 'User-Agent': expect.any(String), Accept: '*/*', Range: 'bytes=0-4095' });
    expect(upstreamHeaders(init).cookie).toBeUndefined();
    expect(upstreamHeaders(init).Cookie).toBeUndefined();
  });

  it('片源按地区拒绝（403 + region has been denied）、没带影片信息 → 不可投，说明原因，不签发', async () => {
    mockedFetch.mockResolvedValue({
      res: upstreamResponse(403, REGION_PAGE, 'text/html'),
      finalUrl: MEDIA_URL,
    });
    const res = await handleCastLink(linkRequest({ url: MEDIA_URL }));
    expect(res.status).toBe(200);
    const json = (await res.json()) as CastLinkBlocked;
    expect(json).toMatchObject({ castable: false, reason: 'region', searched: false });
    expect(json.message).toContain('地区');
    expect(json.tried).toEqual([{ sourceName: '', line: '', reason: 'region', status: 403 }]);
    expect('path' in json).toBe(false);
  });

  it('预检说不清（超时 / 连接失败）→ 照常签发并标注 unknown', async () => {
    const timeout = new Error('The operation was aborted due to timeout');
    timeout.name = 'TimeoutError';
    mockedFetch.mockRejectedValueOnce(timeout);
    const res = await handleCastLink(linkRequest({ url: MEDIA_URL }));
    const json = (await res.json()) as CastLinkOk;
    expect(json.path).toContain('/index.m3u8?');
    expect(json.probe).toMatchObject({ verdict: 'unknown', status: null, detail: 'timeout' });
  });

  it('说不清 + upgrade：找到确定能取到的线路才换，via 标注 unconfirmed', async () => {
    const slow = `${ORIGIN}/vip/a/index.m3u8`;
    const good = `${ORIGIN}/share/b/index.m3u8`;
    mockedFetch.mockImplementation(async (url: string) => {
      if (url === good) {
        return { res: upstreamResponse(200, '#EXTM3U\n#EXTINF:1,\n1.ts\n', 'application/octet-stream'), finalUrl: url };
      }
      throw new Error('ECONNRESET');
    });
    vi.mocked(fetchPlayLines).mockResolvedValue({
      title: '暴力之夜2',
      year: '2026',
      lines: [
        { name: 'feifan', urls: [slow] },
        { name: '备份', urls: [good] },
      ],
    });
    const res = await handleCastLink(
      linkRequest({ url: slow, upgrade: true, source: FFZY, vodId: '100737', index: 0, title: '暴力之夜2', sources: [FFZY] })
    );
    const json = (await res.json()) as CastLinkOk;
    expect(json.url).toBe(good);
    expect(json.probe).toMatchObject({ verdict: 'ok' });
    expect(json.via).toMatchObject({ sourceName: '非凡资源', line: '备份', changedSource: false, unconfirmed: true });
  });

  it('说不清 + upgrade：替代线路也都说不清 → 仍签原地址，不换成没把握的', async () => {
    const slow = `${ORIGIN}/vip/a/index.m3u8`;
    const other = `${ORIGIN}/share/b/index.m3u8`;
    mockedFetch.mockRejectedValue(new Error('ECONNRESET'));
    vi.mocked(fetchPlayLines).mockResolvedValue({
      title: '暴力之夜2',
      year: '2026',
      lines: [
        { name: 'feifan', urls: [slow] },
        { name: 'ffm3u8', urls: [other] },
      ],
    });
    vi.mocked(fetchCmsJson).mockResolvedValue({ list: [] });
    const res = await handleCastLink(
      linkRequest({ url: slow, upgrade: true, source: FFZY, vodId: '100737', index: 0, title: '暴力之夜2', sources: [FFZY, LZ] })
    );
    const json = (await res.json()) as CastLinkOk;
    expect(json.url).toBe(slow);
    expect(json.probe).toMatchObject({ verdict: 'unknown' });
    expect(json.via).toBeUndefined();
  });

  it('地区拒绝、同一部片还有别的线路 → 签那条服务器能取到的，并说明换了线路', async () => {
    const denied = `${ORIGIN}/vip/a/index.m3u8`;
    const good = `${ORIGIN}/share/b/index.m3u8`;
    const webpage = `${ORIGIN}/play/c.html`;
    mockedFetch.mockImplementation(async (url: string) => {
      if (url === good) return { res: upstreamResponse(200, '#EXTM3U\n#EXTINF:1,\n1.ts\n', 'application/octet-stream'), finalUrl: url };
      if (url === webpage) return { res: upstreamResponse(200, '<!doctype html><html><body>x</body></html>', 'text/html'), finalUrl: url };
      return { res: upstreamResponse(403, REGION_PAGE, 'text/html'), finalUrl: url };
    });
    vi.mocked(fetchPlayLines).mockResolvedValue({
      title: '暴力之夜2',
      year: '2026',
      lines: [
        { name: 'feifan', urls: [denied] },
        { name: 'ffm3u8', urls: [webpage] },
        { name: '备份', urls: [good] },
      ],
    });
    const res = await handleCastLink(
      linkRequest({ url: denied, source: FFZY, vodId: '100737', index: 0, title: '暴力之夜2', year: '2026', sources: [FFZY, LZ] })
    );
    const json = (await res.json()) as CastLinkOk;
    expect(json.url).toBe(good);
    expect(verifyCastRequest(parsePath(json.path)!, castSecret())).toBe('ok');
    expect(parsePath(json.path)?.url).toBe(good);
    expect(json.via).toMatchObject({ sourceName: '非凡资源', changedSource: false, line: '备份', index: 0, count: 1 });
  });

  it('同一部片的线路都不行 → 去别的来源找同名影片，签能取到的那条', async () => {
    const denied = `${ORIGIN}/vip/a/index.m3u8`;
    const lzGood = 'https://v.lz.example.com/movie/1/index.m3u8';
    mockedFetch.mockImplementation(async (url: string) => {
      if (url === lzGood) return { res: upstreamResponse(200, '#EXTM3U\n#EXTINF:1,\n1.ts\n'), finalUrl: url };
      return { res: upstreamResponse(403, REGION_PAGE, 'text/html'), finalUrl: url };
    });
    vi.mocked(fetchPlayLines).mockImplementation(async (source) => {
      if (source.key === 'env_0') return { title: '暴力之夜2', year: '2026', lines: [{ name: 'feifan', urls: [denied] }] };
      return { title: '暴力之夜2', year: '2026', lines: [{ name: 'lzm3u8', urls: [lzGood] }] };
    });
    vi.mocked(fetchCmsJson).mockResolvedValue({
      list: [
        { vod_id: 9, vod_name: '暴力之夜2', vod_year: '2026', type_name: '动作片' },
        { vod_id: 8, vod_name: '暴力之夜', vod_year: '2025', type_name: '动作片' },
      ],
    });
    const res = await handleCastLink(
      linkRequest({ url: denied, source: FFZY, vodId: '100737', index: 0, title: '暴力之夜2', year: '2026', sources: [FFZY, LZ] })
    );
    const json = (await res.json()) as CastLinkOk;
    expect(json.url).toBe(lzGood);
    expect(json.via).toMatchObject({ sourceName: '量子资源', sourceKey: 'env_1', changedSource: true, line: 'lzm3u8' });
  });

  it('所有线路和来源都不行 → 不可投，列出试过的每一条', async () => {
    const denied = `${ORIGIN}/vip/a/index.m3u8`;
    const alt = `${ORIGIN}/share/b/index.m3u8`;
    const lzUrl = 'https://v.lz.example.com/movie/1/index.m3u8';
    mockedFetch.mockImplementation(async (url: string) => {
      if (url === lzUrl) throw new Error('ECONNRESET');
      return { res: upstreamResponse(403, REGION_PAGE, 'text/html'), finalUrl: url };
    });
    vi.mocked(fetchPlayLines).mockImplementation(async (source) =>
      source.key === 'env_0'
        ? { title: '暴力之夜2', year: '2026', lines: [{ name: 'feifan', urls: [denied] }, { name: 'ffm3u8', urls: [alt] }] }
        : { title: '暴力之夜2', year: '2026', lines: [{ name: 'lzm3u8', urls: [lzUrl] }] }
    );
    vi.mocked(fetchCmsJson).mockResolvedValue({ list: [{ vod_id: 9, vod_name: '暴力之夜2', vod_year: '2026' }] });
    const res = await handleCastLink(
      linkRequest({ url: denied, source: FFZY, vodId: '100737', index: 0, title: '暴力之夜2', year: '2026', sources: [FFZY, LZ] })
    );
    const json = (await res.json()) as CastLinkBlocked;
    expect(json).toMatchObject({ castable: false, reason: 'region', searched: true });
    expect(json.tried).toEqual([
      { sourceName: '非凡资源', line: '', reason: 'region', status: 403 },
      { sourceName: '非凡资源', line: 'ffm3u8', reason: 'region', status: 403 },
      { sourceName: '量子资源', line: 'lzm3u8', reason: 'unknown', status: null },
    ]);
  });

  it('上下文齐全但采集站都查不到（不联网）→ 不可投，searched 为真', async () => {
    mockedFetch.mockResolvedValue({ res: upstreamResponse(404, 'Not Found'), finalUrl: MEDIA_URL });
    const res = await handleCastLink(
      linkRequest({ url: MEDIA_URL, source: FFZY, vodId: '100737', index: 0, title: '暴力之夜2', sources: [FFZY, LZ] })
    );
    const json = (await res.json()) as CastLinkBlocked;
    expect(json).toMatchObject({ castable: false, reason: 'gone', searched: true });
    expect(json.tried).toHaveLength(1);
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

  it('上游 SSRF 拒绝 → 403；分片失败重试一次；播放列表只试一次、给足 20 秒后 → 502 纯文本', async () => {
    const timeoutSpy = vi.spyOn(AbortSignal, 'timeout');
    const { path } = createCastGrant(MEDIA_URL);
    mockedFetch.mockRejectedValueOnce(new Error('目标地址被拒绝'));
    expect((await run(path)).status).toBe(403);
    expect(mockedFetch).toHaveBeenCalledTimes(1);

    // 分片：第一次失败、第二次成功 → 200（确实重试了），每次 8 秒
    const segUrl = `${ORIGIN}/movie/seg1.ts`;
    const { path: segPath } = createCastGrant(segUrl);
    mockedFetch.mockRejectedValueOnce(new Error('boom'));
    mockedFetch.mockResolvedValueOnce({ res: upstreamResponse(200, 'x', 'video/mp2t'), finalUrl: segUrl });
    expect((await run(segPath)).status).toBe(200);
    expect(mockedFetch).toHaveBeenCalledTimes(3);
    expect(timeoutSpy).toHaveBeenLastCalledWith(8000);

    // 播放列表：连接层面的瞬时失败（实测金鹰的 CDN 偶尔连不上）再试一次就成功
    mockedFetch.mockRejectedValueOnce(
      new Error('上游请求失败: UND_ERR_CONNECT_TIMEOUT Connect Timeout Error (attempted addresses: 203.0.113.7:443, timeout: 10000ms)')
    );
    mockedFetch.mockResolvedValueOnce({
      res: upstreamResponse(200, '#EXTM3U\n#EXTINF:1,\n1.ts\n', 'application/vnd.apple.mpegurl'),
      finalUrl: MEDIA_URL,
    });
    expect((await run(path)).status).toBe(200);
    expect(mockedFetch).toHaveBeenCalledTimes(5);

    // 播放列表读超时：一次给足 20 秒，不重试；超时后给中文说明而不是英文报错
    const timeout = new Error('The operation was aborted due to timeout');
    timeout.name = 'TimeoutError';
    mockedFetch.mockRejectedValueOnce(timeout);
    const res = await run(path);
    expect(res.status).toBe(502);
    expect(mockedFetch).toHaveBeenCalledTimes(6);
    expect(timeoutSpy).toHaveBeenLastCalledWith(20000);
    expect(await res.text()).toContain('片源服务器 20 秒内没有返回');

    // 播放列表两次都连不上：502，说明连不上片源
    mockedFetch.mockRejectedValue(new Error('上游请求失败: UND_ERR_CONNECT_TIMEOUT Connect Timeout Error'));
    const dead = await run(path);
    expect(dead.status).toBe(502);
    expect(mockedFetch).toHaveBeenCalledTimes(8);
    expect(await dead.text()).toContain('连不上片源服务器（UND_ERR_CONNECT_TIMEOUT）');
    timeoutSpy.mockRestore();
  });
});

describe('handleCastStream 上游出错', () => {
  it('片源 403（地区拒绝页）→ 不透传错误页，返回本站纯文本 403', async () => {
    mockedFetch.mockResolvedValue({ res: upstreamResponse(403, REGION_PAGE, 'text/html'), finalUrl: MEDIA_URL });
    const res = await run(createCastGrant(MEDIA_URL).path);
    expect(res.status).toBe(403);
    expect(res.headers.get('content-type')).toBe('text/plain; charset=utf-8');
    expect(res.headers.get('x-cast-upstream-status')).toBe('403');
    expect(res.headers.get('x-cast-reason')).toBe('region');
    const text = await res.text();
    expect(text).toContain('地区');
    expect(text).not.toContain('<html');
  });

  it('片源 404 → 404 纯文本；5xx → 502；401 → 403', async () => {
    mockedFetch.mockResolvedValue({ res: upstreamResponse(404, 'Not Found'), finalUrl: MEDIA_URL });
    const gone = await run(createCastGrant(MEDIA_URL).path);
    expect(gone.status).toBe(404);
    expect(await gone.text()).toContain('404');

    mockedFetch.mockResolvedValue({ res: upstreamResponse(503, 'Service Unavailable'), finalUrl: MEDIA_URL });
    const bad = await run(createCastGrant(MEDIA_URL).path);
    expect(bad.status).toBe(502);
    expect(bad.headers.get('x-cast-upstream-status')).toBe('503');

    mockedFetch.mockResolvedValue({ res: upstreamResponse(401, 'Unauthorized'), finalUrl: MEDIA_URL });
    expect((await run(createCastGrant(MEDIA_URL).path)).status).toBe(403);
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
