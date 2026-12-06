import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { POST } from './route';
import { normalizeRecommendRows } from '@/lib/home-rows';
import { SESSION_COOKIE, signSession } from '@/lib/auth';
import type { RecommendResponse, SourceConfig } from '@/lib/types';

/**
 * 首页推荐行接口单测：内置行按分类取、最近更新按 h=72 取（不足一行用默认列表补齐）、
 * 自定义行（猜你喜欢）按叶子分类取、跨源按片名去重、分批轮换（更多源 → 更深页）、失败源降级、入参归一化。
 * 上游一律 mock fetch，无真实网络。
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

function page(list: unknown[], pagecount = 1): string {
  return JSON.stringify({ code: 1, page: 1, pagecount, total: list.length, limit: 20, list });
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
function srcs(tag: string, count = 2): SourceConfig[] {
  return Array.from({ length: count }, (_, i) => ({
    key: `s${i}`,
    name: `源${i}`,
    url: `https://${tag}-s${i}.example.com/api.php`,
  }));
}

beforeAll(() => {
  process.env.PASSWORD = 'test-password-123';
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('normalizeRecommendRows', () => {
  it('内置行原样（最近更新 72 小时）、自定义行按叶子分类归一化并去重，空的丢弃', () => {
    const rows = normalizeRecommendRows([
      { key: 'latest' },
      { key: 'documentary' },
      { key: 'custom', leaf: ' 理论片 ' },
      { key: 'custom', leaf: '伦理片' },
      { key: 'custom', leaf: '' },
      { key: 'custom' },
      { key: 'nope', leaf: '动作片' },
    ]);
    expect(rows).toHaveLength(3);
    expect(rows[0]).toMatchObject({ key: 'latest', title: '最近更新', hours: 72 });
    expect(rows[1]).toMatchObject({ key: 'documentary', title: '纪录片', leaves: ['纪录片'] });
    expect(rows[2]).toEqual({ key: 'custom', leaf: '伦理片', title: '伦理片', leaves: ['伦理片'] });
  });

  it('未知 / 非对象输入返回空', () => {
    expect(normalizeRecommendRows(undefined)).toEqual([]);
    expect(normalizeRecommendRows('x')).toEqual([]);
    expect(normalizeRecommendRows([null, 1])).toEqual([]);
  });
});

describe('POST /api/recommend', () => {
  it('最近更新按 h=72 取、不足一行用默认列表补齐；分类行按各源 type_id 取；跨源同片名去重', async () => {
    const fetchMock = mockUpstream((url) => {
      if (url.searchParams.get('ac') === 'list') return new Response(JSON.stringify({ code: 1, class: CLASSES }));
      const host = url.hostname;
      if (url.searchParams.get('h') === '72') {
        return new Response(page(host.startsWith('rows-s0') ? [vod(1, '新片甲'), vod(2, '新片乙')] : [vod(1, '新片甲'), vod(3, '新片丙')]));
      }
      if (url.searchParams.get('h') === null && url.searchParams.get('t') === null) {
        // 最近更新的补齐：各源默认列表第 1 页（给够 24 条以上，补一次就停）
        return new Response(page(Array.from({ length: 25 }, (_, i) => vod(100 + i, `默认列表${host}-${i}`)), 3));
      }
      expect(url.searchParams.get('t')).toBe('6');
      return new Response(page(Array.from({ length: 30 }, (_, i) => vod(i + 1, `动作片${String(i).padStart(2, '0')}`))));
    });

    const res = await POST(makeRequest({ sources: srcs('rows'), filterAdult: true, rows: [{ key: 'latest' }, { key: 'action' }] }));
    expect(res.status).toBe(200);
    const data = (await res.json()) as RecommendResponse;
    expect(data.rows.map((r) => r.key)).toEqual(['latest', 'action']);
    expect(data.rows[0].title).toBe('最近更新');
    expect(data.rows[0].ok).toBe(true);
    expect(data.rows[0].items.slice(0, 3).map((i) => i.name)).toEqual(['新片甲', '新片乙', '新片丙']);
    // 3 条时间窗内的 + 2 源各 25 条默认列表（片名不同源不同，不去重）
    expect(data.rows[0].items).toHaveLength(3 + 50);
    expect(data.rows[0]).toMatchObject({ batch: 0, hasMore: true });
    expect(data.rows[1].items).toHaveLength(30); // 每批最多 80 条，这里源站一页 30 条
    expect(data.rows[1].items.every((i) => i.sourceKey === 's0')).toBe(true);
    // 分类树每源一次 + 最近更新每源一次 + 补齐每源一次 + 动作片每源一次
    expect(fetchMock).toHaveBeenCalledTimes(2 + 2 + 2 + 2);
  });

  it('源多时分批轮换：第 0 批 / 第 1 批各取跨步的一半源，第 2 批回到第一组的第 2 页', async () => {
    const sources = srcs('batch', 10);
    const requested: string[] = [];
    mockUpstream((url) => {
      const host = url.hostname;
      const idx = Number(host.match(/s(\d+)\./)?.[1] ?? -1);
      if (url.searchParams.get('ac') === 'list') return new Response(JSON.stringify({ code: 1, class: CLASSES }));
      const pg = Number(url.searchParams.get('pg'));
      requested.push(`${idx}:${pg}`);
      return new Response(page([vod(idx * 10 + pg, `片${idx}-${pg}`)], 2));
    });

    const res0 = await POST(makeRequest({ sources, filterAdult: true, rows: [{ key: 'action' }], batch: 0 }));
    const rows0 = ((await res0.json()) as RecommendResponse).rows[0];
    expect(rows0.items.map((i) => i.sourceKey).sort()).toEqual(['s0', 's2', 's4', 's6', 's8']);
    expect(requested.sort()).toEqual(['0:1', '2:1', '4:1', '6:1', '8:1']);
    expect(rows0).toMatchObject({ batch: 0, hasMore: true });

    requested.length = 0;
    const res1 = await POST(makeRequest({ sources, filterAdult: true, rows: [{ key: 'action' }], batch: 1 }));
    const rows1 = ((await res1.json()) as RecommendResponse).rows[0];
    expect(rows1.items.map((i) => i.sourceKey).sort()).toEqual(['s1', 's3', 's5', 's7', 's9']);
    expect(requested.sort()).toEqual(['1:1', '3:1', '5:1', '7:1', '9:1']);
    expect(rows1).toMatchObject({ batch: 1, hasMore: true });

    // 第 2 批：第一组的第 2 页；pagecount=2 已到底，但第二组还没取第 2 页 → 仍有下一批
    requested.length = 0;
    const res2 = await POST(makeRequest({ sources, filterAdult: true, rows: [{ key: 'action' }], batch: 2 }));
    const rows2 = ((await res2.json()) as RecommendResponse).rows[0];
    expect(requested.sort()).toEqual(['0:2', '2:2', '4:2', '6:2', '8:2']);
    expect(rows2).toMatchObject({ batch: 2, hasMore: true });

    // 第 3 批：第二组的第 2 页；两组都到底 → 没有下一批
    requested.length = 0;
    const res3 = await POST(makeRequest({ sources, filterAdult: true, rows: [{ key: 'action' }], batch: 3 }));
    const rows3 = ((await res3.json()) as RecommendResponse).rows[0];
    expect(requested.sort()).toEqual(['1:2', '3:2', '5:2', '7:2', '9:2']);
    expect(rows3.hasMore).toBe(false);
  });

  it('自定义行按叶子分类取；源没有该分类或失败时 ok=false 并带错误信息', async () => {
    mockUpstream((url) => {
      if (url.searchParams.get('ac') === 'list') {
        return new Response(JSON.stringify({ code: 1, class: url.hostname.startsWith('custom-s0') ? CLASSES : [] }));
      }
      if (url.searchParams.get('t') !== '13') return undefined;
      return new Response(page([vod(1, '庆余年', '国产剧')]));
    });
    const res = await POST(
      makeRequest({ sources: [srcs('custom')[0], { key: 'c', name: '源C', url: 'https://custom-c.example.com/api.php' }], rows: [{ key: 'custom', leaf: '国产剧' }] })
    );
    const data = (await res.json()) as RecommendResponse;
    expect(data.rows).toHaveLength(1);
    expect(data.rows[0]).toMatchObject({ key: 'custom', leaf: '国产剧', title: '国产剧', ok: true, batch: 0, hasMore: false });
    expect(data.rows[0].items.map((i) => i.name)).toEqual(['庆余年']);

    mockUpstream(() => new Response('down', { status: 503 }));
    const res2 = await POST(makeRequest({ sources: [srcs('down')[0]], rows: [{ key: 'custom', leaf: '国产剧' }] }));
    const data2 = (await res2.json()) as RecommendResponse;
    expect(data2.rows[0].ok).toBe(false);
    expect(data2.rows[0].items).toEqual([]);
    expect(data2.rows[0].error).toBe('HTTP 503');
    // 全失败且没有内容 → 不再往下翻（否则客户端会一批批空转）
    expect(data2.rows[0].hasMore).toBe(false);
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
