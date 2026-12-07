import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/fetch-utils', () => {
  const store = new Map<string, { value: unknown; expiresAt: number }>();
  return {
    fetchWithSafeRedirects: vi.fn(),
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
  };
});

import { fetchWithSafeRedirects } from '@/lib/fetch-utils';
import {
  CAST_PROBE_BYTES,
  CAST_PROBE_TIMEOUT_MS,
  classifyProbeResponse,
  isPlaylistHead,
  probeCastTarget,
  probeCastTargetCached,
} from './cast-probe';
import { isRegionDeniedText } from './cast-contract';

const mockedFetch = vi.mocked(fetchWithSafeRedirects);

const enc = (text: string) => new TextEncoder().encode(text);

function classify(status: number, body = '', contentType = 'text/plain') {
  return classifyProbeResponse({ status, contentType, head: enc(body) });
}

describe('classifyProbeResponse', () => {
  it('2xx + #EXTM3U：有 STREAM-INF 是主列表，否则是媒体列表', () => {
    expect(classify(200, '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\na/index.m3u8\n', 'application/vnd.apple.mpegurl')).toMatchObject({
      verdict: 'ok',
      playlist: 'master',
      status: 200,
    });
    expect(classify(206, '#EXTM3U\n#EXTINF:1,\n1.ts\n', 'application/octet-stream')).toMatchObject({
      verdict: 'ok',
      playlist: 'media',
      status: 206,
    });
  });

  it('2xx + 二进制分片（不是列表也不是网页）→ ok，playlist 为 null', () => {
    const ts = new Uint8Array(188);
    ts[0] = 0x47;
    expect(classifyProbeResponse({ status: 200, contentType: 'video/mp2t', head: ts })).toEqual({
      verdict: 'ok',
      playlist: null,
      status: 200,
      ms: expect.any(Number),
    });
  });

  it('2xx 但返回的是网页或 JSON → webpage（播放页、share 页、报错接口都投不了）', () => {
    expect(classify(200, '<!doctype html><html><body>x</body></html>', 'text/html').verdict).toBe('webpage');
    expect(classify(200, '<html>', '').verdict).toBe('webpage');
    expect(classify(200, '{"code":404,"msg":"资源不存在"}', 'application/json').verdict).toBe('webpage');
    expect(classify(200, '', 'application/json').verdict).toBe('webpage');
  });

  it('401 / 403 / 451：文案提到地区就是 region，否则是 forbidden', () => {
    expect(classify(403, '<h1>The region has been denied</h1>', 'text/html').verdict).toBe('region');
    expect(classify(403, 'Forbidden', 'text/plain').verdict).toBe('forbidden');
    expect(classify(401, '', 'text/plain').verdict).toBe('forbidden');
    expect(classify(451, 'Unavailable for legal reasons', 'text/plain').verdict).toBe('forbidden');
  });

  it('404 / 410 → gone；5xx → upstream；其它 4xx → forbidden', () => {
    expect(classify(404, 'Not Found').verdict).toBe('gone');
    expect(classify(410).verdict).toBe('gone');
    expect(classify(500).verdict).toBe('upstream');
    expect(classify(503, 'Service Unavailable').verdict).toBe('upstream');
    expect(classify(400).verdict).toBe('forbidden');
  });
});

describe('isPlaylistHead', () => {
  it('跳过 BOM 与空白后以 #EXTM3U 开头才算', () => {
    expect(isPlaylistHead(enc('\uFEFF#EXTM3U'))).toBe(true);
    expect(isPlaylistHead(enc('\n\n #EXTM3U\n'))).toBe(true);
    expect(isPlaylistHead(enc('<html>'))).toBe(false);
    expect(isPlaylistHead(new Uint8Array(0))).toBe(false);
  });
});

describe('isRegionDeniedText', () => {
  it('识别中英文的地区拒绝文案', () => {
    expect(isRegionDeniedText('The region has been denied')).toBe(true);
    expect(isRegionDeniedText('This video is not available in your country')).toBe(true);
    expect(isRegionDeniedText('视频因版权原因在全国范围内屏蔽')).toBe(false);
    expect(isRegionDeniedText('403 Forbidden')).toBe(false);
    expect(isRegionDeniedText('该内容受地区限制，暂时无法播放')).toBe(true);
  });
});

describe('probeCastTarget', () => {
  const url = 'https://cdn.example.com/movie/1/index.m3u8';

  beforeEach(() => {
    mockedFetch.mockReset();
  });

  it('用和中转相同的请求头，只读开头，不带 cookie', async () => {
    mockedFetch.mockResolvedValue({
      res: new Response('#EXTM3U\n#EXTINF:1,\n1.ts\n', { status: 200, headers: { 'content-type': 'application/vnd.apple.mpegurl' } }),
      finalUrl: url,
    });
    const verdict = await probeCastTarget(url);
    expect(verdict).toMatchObject({ verdict: 'ok', playlist: 'media', status: 200 });
    const [calledUrl, init] = mockedFetch.mock.calls[0];
    const headers = (init?.headers ?? {}) as Record<string, string>;
    expect(calledUrl).toBe(url);
    expect(headers['User-Agent']).toEqual(expect.any(String));
    expect(headers.Accept).toBe('*/*');
    expect(headers.Range).toBe(`bytes=0-${CAST_PROBE_BYTES - 1}`);
    expect(headers.cookie ?? headers.Cookie).toBeUndefined();
  });

  it('探测超时 → unknown（说不清，不能当成不可投）', async () => {
    const timeout = new Error('The operation was aborted due to timeout');
    timeout.name = 'TimeoutError';
    mockedFetch.mockRejectedValue(timeout);
    const verdict = await probeCastTarget(url);
    expect(verdict).toMatchObject({ verdict: 'unknown', status: null, detail: 'timeout' });
  });

  it('连接被断开等其它错误 → unknown', async () => {
    mockedFetch.mockRejectedValue(new Error('ECONNRESET'));
    expect((await probeCastTarget(url)).verdict).toBe('unknown');
  });

  it('地址被本站安全策略拒绝（内网地址等）→ forbidden，不发请求', async () => {
    expect((await probeCastTarget('http://127.0.0.1:8080/x')).verdict).toBe('forbidden');
    expect(mockedFetch).not.toHaveBeenCalled();
  });

  it('上游 403 地区页 → region；404 → gone', async () => {
    mockedFetch.mockResolvedValue({
      res: new Response('<h1>The region has been denied</h1>', { status: 403, headers: { 'content-type': 'text/html' } }),
      finalUrl: url,
    });
    expect((await probeCastTarget(url)).verdict).toBe('region');
    mockedFetch.mockResolvedValue({
      res: new Response('Not Found', { status: 404, headers: { 'content-type': 'text/plain' } }),
      finalUrl: url,
    });
    expect((await probeCastTarget(url)).verdict).toBe('gone');
  });

  it('超时预算 3 秒，不超过任务书上限', async () => {
    expect(CAST_PROBE_TIMEOUT_MS).toBe(3000);
    expect(CAST_PROBE_TIMEOUT_MS).toBeLessThanOrEqual(3000);
  });
});

describe('probeCastTargetCached', () => {
  const url = 'https://cdn.example.com/movie/2/index.m3u8';

  beforeEach(() => {
    mockedFetch.mockReset();
  });

  afterEach(() => {
    mockedFetch.mockReset();
  });

  it('能取到 / 确定取不到的结果会缓存，说不清的不缓存', async () => {
    const ok = { res: new Response('#EXTM3U\n#EXTINF:1,\n1.ts\n', { status: 200 }), finalUrl: url };
    mockedFetch.mockResolvedValue(ok);
    await probeCastTargetCached(url);
    await probeCastTargetCached(url);
    expect(mockedFetch).toHaveBeenCalledTimes(1);

    // 换一个没缓存的地址：unknown 两次都重新探测
    mockedFetch.mockRejectedValue(new Error('ECONNRESET'));
    const unknownUrl = 'https://cdn.example.com/movie/3/index.m3u8';
    expect((await probeCastTargetCached(unknownUrl)).verdict).toBe('unknown');
    expect((await probeCastTargetCached(unknownUrl)).verdict).toBe('unknown');
    expect(mockedFetch).toHaveBeenCalledTimes(3);

    // 确定取不到：缓存
    const deniedUrl = 'https://cdn.example.com/movie/4/index.m3u8';
    mockedFetch.mockImplementation(async (target: string) => ({
      res: new Response('The region has been denied', { status: 403 }),
      finalUrl: target,
    }));
    await probeCastTargetCached(deniedUrl);
    await probeCastTargetCached(deniedUrl);
    expect(mockedFetch).toHaveBeenCalledTimes(4);
  });
});
