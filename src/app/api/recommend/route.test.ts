import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { POST } from './route';
import { normalizeRecommendRows } from '@/lib/home-rows';
import { SESSION_COOKIE, signSession } from '@/lib/auth';
import type { RecommendResponse, SourceConfig } from '@/lib/types';

/**
 * 首页推荐行接口单测：内置行按分类取、最近更新按 h=24 取、自定义行（猜你喜欢）按叶子分类取、
 * 跨源按片名去重、失败源降级、入参归一化。上游一律 mock fetch，无真实网络。
 */

const CLASSES = [
  { type_id: 1, type_pid: 0, type_name: '电影片' },
  { type_id: 6, type_pid: 1, type_name: '动作片' },
  { type_id: 2, type_pid: 0, type_name: '连续剧' },
  { type_id: 13, type_pid: 2, type_name: '国产剧' },
];

function vod(id: number, name: string, type = '动作片') {
  return { vod_id: id, vod_name: name, type_name: type, vod_year: '2025', vod_remarks: 'HD' };
}

function page(list: unknown[]): string {
  return JSON.stringify({ code: 1, page: 1, pagecount: 1, total: list.length, limit: 20, list });
}

function mockUpstream(handler: (url: URL) => Response | undefined) {
  const fn = vi.fn(async (input: RequestInfo | URL) => {
    const res = handler(new URL(String(input)));
    return res ?? new Response('not found', { status: 404 });
  });
  vi.stubGlobal('fetch', fn);
  return fn;
}

function makeRequest(body: unknown): Request {
  const { token } = signSession();
  return new Request('https://local.test/api/recommend', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', cookie: `${SESSION_COOKIE}=${token}` },
    body: JSON.stringify(body),
  });
}

/** 每个测试用不同的主机名，避免路由内存缓存（分类树 / 推荐行）跨测试串数据 */
function srcs(tag: string): SourceConfig[] {
  return [
    { key: 'a', name: '源A', url: `https://${tag}-a.example.com/api.php` },
    { key: 'b', name: '源B', url: `https://${tag}-b.example.com/api.php` },
  ];
}

beforeAll(() => {
  process.env.PASSWORD = 'test-password-123';
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('normalizeRecommendRows', () => {
  it('内置行原样、自定义行按叶子分类归一化并去重，空的丢弃', () => {
    const rows = normalizeRecommendRows([
      { key: 'latest' },
      { key: 'custom', leaf: ' 理论片 ' },
      { key: 'custom', leaf: '伦理片' },
      { key: 'custom', leaf: '' },
      { key: 'custom' },
      { key: 'nope', leaf: '动作片' },
    ]);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ key: 'latest', title: '最近更新', hours: 24 });
    expect(rows[1]).toEqual({ key: 'custom', leaf: '伦理片', title: '伦理片', leaves: ['伦理片'] });
  });

  it('未知 / 非对象输入返回空', () => {
    expect(normalizeRecommendRows(undefined)).toEqual([]);
    expect(normalizeRecommendRows('x')).toEqual([]);
    expect(normalizeRecommendRows([null, 1])).toEqual([]);
  });
});

describe('POST /api/recommend', () => {
  it('最近更新按 h=24、分类行按各源 type_id 取；跨源同片名去重；最多 24 条', async () => {
    const fetchMock = mockUpstream((url) => {
      if (url.searchParams.get('ac') === 'list') return new Response(JSON.stringify({ code: 1, class: CLASSES }));
      if (url.searchParams.get('h') === '24') {
        return new Response(page(url.hostname.startsWith('rows-a') ? [vod(1, '新片甲'), vod(2, '新片乙')] : [vod(1, '新片甲'), vod(3, '新片丙')]));
      }
      expect(url.searchParams.get('t')).toBe('6');
      return new Response(
        page(
          Array.from({ length: 30 }, (_, i) => vod(i + 1, `动作片${String(i).padStart(2, '0')}`))
        )
      );
    });

    const res = await POST(makeRequest({ sources: srcs('rows'), filterAdult: true, rows: [{ key: 'latest' }, { key: 'action' }] }));
    expect(res.status).toBe(200);
    const data = (await res.json()) as RecommendResponse;
    expect(data.rows.map((r) => r.key)).toEqual(['latest', 'action']);
    expect(data.rows[0].title).toBe('最近更新');
    expect(data.rows[0].ok).toBe(true);
    expect(data.rows[0].items.map((i) => i.name)).toEqual(['新片甲', '新片乙', '新片丙']);
    expect(data.rows[1].items).toHaveLength(24);
    expect(data.rows[1].items.every((i) => i.sourceKey === 'a')).toBe(true);
    // 分类树每源一次 + 每行每源一次
    expect(fetchMock).toHaveBeenCalledTimes(2 + 2 * 2);
  });

  it('自定义行按叶子分类取；源没有该分类或失败时 ok=false 并带错误信息', async () => {
    mockUpstream((url) => {
      if (url.searchParams.get('ac') === 'list') {
        return new Response(JSON.stringify({ code: 1, class: url.hostname.startsWith('custom-a') ? CLASSES : [] }));
      }
      if (url.searchParams.get('t') !== '13') return undefined;
      return new Response(page([vod(1, '庆余年', '国产剧')]));
    });
    const res = await POST(
      makeRequest({ sources: [srcs('custom')[0], { key: 'c', name: '源C', url: 'https://custom-c.example.com/api.php' }], rows: [{ key: 'custom', leaf: '国产剧' }] })
    );
    const data = (await res.json()) as RecommendResponse;
    expect(data.rows).toHaveLength(1);
    expect(data.rows[0]).toMatchObject({ key: 'custom', leaf: '国产剧', title: '国产剧', ok: true });
    expect(data.rows[0].items.map((i) => i.name)).toEqual(['庆余年']);

    mockUpstream(() => new Response('down', { status: 503 }));
    const res2 = await POST(makeRequest({ sources: [srcs('down')[0]], rows: [{ key: 'custom', leaf: '国产剧' }] }));
    const data2 = (await res2.json()) as RecommendResponse;
    expect(data2.rows[0].ok).toBe(false);
    expect(data2.rows[0].items).toEqual([]);
    expect(data2.rows[0].error).toBe('HTTP 503');
  });

  it('成人内容过滤生效', async () => {
    mockUpstream((url) => {
      if (url.searchParams.get('ac') === 'list') return new Response(JSON.stringify({ code: 1, class: CLASSES }));
      return new Response(page([vod(1, '正常片'), vod(2, '伦理福利', '伦理片')]));
    });
    const res = await POST(makeRequest({ sources: [srcs('adult')[0]], filterAdult: true, rows: [{ key: 'action' }] }));
    const data = (await res.json()) as RecommendResponse;
    expect(data.rows[0].items.map((i) => i.name)).toEqual(['正常片']);
  });

  it('没有源 / 没有行 400；未登录 401', async () => {
    expect((await POST(makeRequest({ sources: [], rows: [{ key: 'latest' }] }))).status).toBe(400);
    expect((await POST(makeRequest({ sources: srcs('bad'), rows: [] }))).status).toBe(400);
    expect((await POST(makeRequest({ sources: srcs('bad') }))).status).toBe(400);
    const anon = new Request('https://local.test/api/recommend', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sources: srcs('anon'), rows: [{ key: 'latest' }] }),
    });
    expect((await POST(anon)).status).toBe(401);
  });
});
