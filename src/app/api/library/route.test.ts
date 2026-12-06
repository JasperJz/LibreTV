import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { POST } from './route';
import { POST as categoriesPOST } from './categories/route';
import { SESSION_COOKIE, signSession } from '@/lib/auth';
import type { LibraryCategoriesResponse, LibraryResponse, SourceConfig } from '@/lib/types';

/**
 * 片库接口单测：分类目录跨源合并（按分类名对齐、type_id 各不相同）、
 * 最近更新按 h=72 取、叶子分类按各源 type_id 每批取 2 页、源多时按批轮换、翻页 hasMore、失败源降级。
 * 上游一律 mock fetch，无真实网络。
 */

const CLASSES_LZI = [
  { type_id: 1, type_pid: 0, type_name: '电影片' },
  { type_id: 6, type_pid: 1, type_name: '动作片' },
  { type_id: 34, type_pid: 1, type_name: '伦理片' },
  { type_id: 2, type_pid: 0, type_name: '连续剧' },
  { type_id: 13, type_pid: 2, type_name: '国产剧' },
];
const CLASSES_BFZY = [
  { type_id: 20, type_pid: 0, type_name: '电影片' },
  { type_id: 21, type_pid: 20, type_name: '动作片' },
  { type_id: 30, type_pid: 0, type_name: '连续剧' },
  { type_id: 31, type_pid: 30, type_name: '国产剧' },
];

function vod(id: number, name: string, extra: Record<string, unknown> = {}) {
  return { vod_id: id, vod_name: name, type_name: '动作片', vod_year: '2024', vod_area: '大陆', ...extra };
}

function page(list: unknown[], pagecount = 1, total = list.length): string {
  return JSON.stringify({ code: 1, page: 1, pagecount, total, limit: 20, list });
}

type Handler = (url: URL) => Response | undefined;

function mockUpstream(handler: Handler): ReturnType<typeof vi.fn> {
  const fn = vi.fn(async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    const res = handler(url);
    if (res) return res;
    return new Response('not found', { status: 404 });
  });
  vi.stubGlobal('fetch', fn);
  return fn;
}

function makeRequest(body: unknown, path: 'library' | 'library/categories' = 'library'): Request {
  const { token } = signSession();
  return new Request(`https://local.test/api/${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', cookie: `${SESSION_COOKIE}=${token}` },
    body: JSON.stringify(body),
  });
}

/** 每个测试用不同的主机名，避免路由内存缓存（分类树 / 目录 / 页）跨测试串数据 */
function srcs(tag: string): SourceConfig[] {
  return [
    { key: 'lzi', name: '量子', url: `https://${tag}-a.example.com/api.php` },
    { key: 'bfzy', name: '暴风', url: `https://${tag}-b.example.com/api.php` },
  ];
}

beforeAll(() => {
  process.env.PASSWORD = 'test-password-123';
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('POST /api/library/categories', () => {
  it('跨源按分类名合并目录，父节点只当分组，成人分类按设置过滤', async () => {
    const fetchMock = mockUpstream((url) => {
      if (url.searchParams.get('ac') !== 'list') return undefined;
      const classes = url.hostname.startsWith('cat1-a') ? CLASSES_LZI : CLASSES_BFZY;
      return new Response(JSON.stringify({ code: 1, class: classes }), { status: 200 });
    });

    const res = await categoriesPOST(makeRequest({ sources: srcs('cat1'), filterAdult: true }, 'library/categories'));
    expect(res.status).toBe(200);
    const data = (await res.json()) as LibraryCategoriesResponse;
    expect(data.sources).toEqual([
      { sourceKey: 'lzi', ok: true },
      { sourceKey: 'bfzy', ok: true },
    ]);
    expect(data.catalog.map((g) => g.name)).toEqual(['电影', '剧集']);
    const action = data.catalog[0].leaves.find((l) => l.name === '动作片');
    expect(action?.typeIds).toEqual([
      { sourceKey: 'lzi', typeId: 6 },
      { sourceKey: 'bfzy', typeId: 21 },
    ]);
    expect(data.catalog[0].leaves.some((l) => l.name === '伦理片')).toBe(false);
    expect(data.catalog[0].leaves.some((l) => l.name === '电影片')).toBe(false);
    // 每源只取一次 ac=list
    expect(fetchMock).toHaveBeenCalledTimes(2);
    for (const call of fetchMock.mock.calls) expect(String(call[0])).toContain('ac=list');
  });

  it('失败源进 sources 列表，其余源照常；空分类树不算成功', async () => {
    mockUpstream((url) => {
      if (url.hostname.startsWith('cat2-b')) return new Response('boom', { status: 500 });
      if (url.hostname.startsWith('cat2-c')) return new Response(JSON.stringify({ code: 1, class: [] }), { status: 200 });
      return new Response(JSON.stringify({ code: 1, class: CLASSES_LZI }), { status: 200 });
    });
    const res = await categoriesPOST(
      makeRequest(
        {
          sources: [...srcs('cat2'), { key: 'c', name: '空', url: 'https://cat2-c.example.com/api.php' }],
        },
        'library/categories'
      )
    );
    const data = (await res.json()) as LibraryCategoriesResponse;
    expect(data.sources.find((s) => s.sourceKey === 'bfzy')).toMatchObject({ ok: false, error: 'HTTP 500' });
    expect(data.sources.find((s) => s.sourceKey === 'c')).toMatchObject({ ok: false });
    expect(data.sources.find((s) => s.sourceKey === 'lzi')).toEqual({ sourceKey: 'lzi', ok: true });
    expect(data.catalog[0].leaves[0].name).toBe('动作片');
  });

  it('未登录 401；没有源 400；内网地址被 SSRF 拒绝', async () => {
    const noSession = new Request('https://local.test/api/library/categories', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sources: srcs('noleaf') }),
    });
    expect((await categoriesPOST(noSession)).status).toBe(401);

    expect((await categoriesPOST(makeRequest({ sources: [] }, 'library/categories'))).status).toBe(400);
    // 内网地址：发请求前被 SSRF 拒绝，只记为该源失败，不影响响应
    const fetchSpy = mockUpstream(() => new Response('{}'));
    const bad = await categoriesPOST(
      makeRequest({ sources: [{ key: 'x', name: 'x', url: 'http://127.0.0.1/api.php' }] }, 'library/categories')
    );
    expect(bad.status).toBe(200);
    expect(((await bad.json()) as LibraryCategoriesResponse).sources[0].ok).toBe(false);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe('POST /api/library', () => {
  it('叶子分类：各源用自己的 type_id 请求，结果合并去重并补齐筛选字段', async () => {
    const fetchMock = mockUpstream((url) => {
      if (url.searchParams.get('ac') === 'list') {
        const classes = url.hostname.startsWith('leaf-a') ? CLASSES_LZI : CLASSES_BFZY;
        return new Response(JSON.stringify({ code: 1, class: classes }));
      }
      if (url.hostname.startsWith('leaf-a')) {
        expect(url.searchParams.get('t')).toBe('6');
        // a 源共 3 页：第 1 页 2 条、第 2 页 1 条
        if (url.searchParams.get('pg') === '2') return new Response(page([vod(3, '第二页片')], 3, 60));
        return new Response(page([vod(1, '乾坤圈', { vod_area: '中国大陆 / 中国香港', vod_class: '动作,奇幻' }), vod(2, '福利速递', { type_name: '福利视频' })], 3, 60));
      }
      expect(url.searchParams.get('t')).toBe('21');
      // b 源只有 1 页：第 2 页为空
      if (url.searchParams.get('pg') === '2') return new Response(page([], 1, 2));
      return new Response(page([vod(1, '哪吒', { vod_area: '大陆' }), vod(9, '乾坤圈')], 1, 2));
    });

    const res = await POST(makeRequest({ sources: srcs('leaf'), filterAdult: true, leaf: '动作片', page: 1 }));
    expect(res.status).toBe(200);
    const data = (await res.json()) as LibraryResponse;
    // 每批每源 2 页；a 源第 2 页 < pagecount 3 → 还有下一批
    expect(data).toMatchObject({ page: 1, hasMore: true, failures: [] });
    expect(data.items.map((i) => `${i.sourceKey}:${i.vodId}`).sort()).toEqual(['bfzy:1', 'bfzy:9', 'lzi:1', 'lzi:3']);
    const li = data.items.find((i) => i.sourceKey === 'lzi')!;
    expect(li.areas).toEqual(['中国大陆', '中国香港']);
    expect(li.yearNum).toBe(2024);
    expect(li.classTags).toEqual(['动作', '奇幻']);
    expect(data.items.some((i) => i.name === '福利速递')).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(6); // 2 × ac=list + 2 源 × 2 页 videolist
  });

  it('最近更新：按 h=72 取，不请求分类树；每批 2 页，第 2 批取第 3–4 页，源站只有 2 页 → hasMore 为 false', async () => {
    const fetchMock = mockUpstream((url) => new Response(page([vod(5 + Number(url.searchParams.get('pg')), '新片')], 2, 40)));
    const res = await POST(makeRequest({ sources: [srcs('recent')[0]], recent: true, page: 2 }));
    const data = (await res.json()) as LibraryResponse;
    expect(data.hasMore).toBe(false);
    expect(data.items).toHaveLength(2);
    const urls = fetchMock.mock.calls.map((c) => new URL(String(c[0])));
    expect(urls.map((u) => u.searchParams.get('pg')).sort()).toEqual(['3', '4']);
    expect(urls[0].searchParams.get('h')).toBe('72');
    expect(urls[0].searchParams.get('t')).toBeNull();
  });

  it('源多时按批轮换：10 个源每批 6 个 → 跨步分成 2 组，第 1 批与第 2 批各一半，第 3 批回到第一组的第 3–4 页', async () => {
    const sources = Array.from({ length: 10 }, (_, i) => ({ key: `s${i}`, name: `源${i}`, url: `https://rot-s${i}.example.com/api.php` }));
    const requested: string[] = [];
    mockUpstream((url) => {
      if (url.searchParams.get('ac') === 'list') return new Response(JSON.stringify({ code: 1, class: CLASSES_LZI }));
      const idx = Number(url.hostname.match(/s(\d+)\./)?.[1] ?? -1);
      const pg = Number(url.searchParams.get('pg'));
      requested.push(`${idx}:${pg}`);
      return new Response(page([vod(idx * 10 + pg, `片${idx}-${pg}`)], 5));
    });
    const first = (await (await POST(makeRequest({ sources, leaf: '动作片', page: 1 }))).json()) as LibraryResponse;
    expect(requested.filter((r) => r.endsWith(':1') || r.endsWith(':2')).sort()).toEqual(['0:1', '0:2', '2:1', '2:2', '4:1', '4:2', '6:1', '6:2', '8:1', '8:2']);
    expect(first.items.map((i) => i.sourceKey)).toEqual(['s0', 's0', 's2', 's2', 's4', 's4', 's6', 's6', 's8', 's8']);
    expect(first.hasMore).toBe(true);

    requested.length = 0;
    const second = (await (await POST(makeRequest({ sources, leaf: '动作片', page: 2 }))).json()) as LibraryResponse;
    expect(requested.sort()).toEqual(['1:1', '1:2', '3:1', '3:2', '5:1', '5:2', '7:1', '7:2', '9:1', '9:2']);
    expect(second.items.every((i) => ['s1', 's3', 's5', 's7', 's9'].includes(i.sourceKey))).toBe(true);

    requested.length = 0;
    const third = (await (await POST(makeRequest({ sources, leaf: '动作片', page: 3 }))).json()) as LibraryResponse;
    expect(requested.sort()).toEqual(['0:3', '0:4', '2:3', '2:4', '4:3', '4:4', '6:3', '6:4', '8:3', '8:4']);
    // 第一组第 4 页 < pagecount 5 → 还有
    expect(third.hasMore).toBe(true);
  });

  it('某源没有该分类就跳过；某源失败进 failures 且不影响其他源', async () => {
    mockUpstream((url) => {
      if (url.searchParams.get('ac') === 'list') {
        // a 源没有「韩国剧」；b 源分类树挂了
        const classes = url.hostname.startsWith('miss-a') ? CLASSES_LZI : [];
        return url.hostname.startsWith('miss-b')
          ? new Response('boom', { status: 500 })
          : new Response(JSON.stringify({ code: 1, class: classes }));
      }
      return new Response(page([vod(7, '韩剧')]));
    });
    const res = await POST(makeRequest({ sources: srcs('miss'), leaf: '韩国剧' }));
    const data = (await res.json()) as LibraryResponse;
    expect(data.items).toEqual([]);
    expect(data.hasMore).toBe(false);
    expect(data.failures).toEqual([{ sourceKey: 'bfzy', error: 'HTTP 500' }]);
  });

  it('sourceKey 只取指定源；既无 leaf 也无 recent 返回 400', async () => {
    const fetchMock = mockUpstream((url) => new Response(page([vod(Number(url.searchParams.get('pg')), 'x')])));
    const res = await POST(makeRequest({ sources: srcs('one'), recent: true, sourceKey: 'bfzy' }));
    expect((await res.json()).items).toHaveLength(2); // 每批 2 页
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(String(fetchMock.mock.calls[0][0])).toContain('one-b.example.com');
    expect(fetchMock.mock.calls.map((c) => new URL(String(c[0])).searchParams.get('pg')).sort()).toEqual(['1', '2']);

    expect((await POST(makeRequest({ sources: srcs('noleaf2') }))).status).toBe(400);
    expect((await POST(makeRequest({ sources: [], leaf: '动作片' }))).status).toBe(400);
  });

  it('未登录 401', async () => {
    const req = new Request('https://local.test/api/library', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sources: srcs('anon'), leaf: '动作片' }),
    });
    expect((await POST(req)).status).toBe(401);
  });

  it('分类树还没缓存时（副本刚起 / 缓存被清），先补齐各源分类树，再只从有该分类的源里取', async () => {
    // c 源的分类树里没有「动作片」→ 不应请求它的列表
    const onlyVariety = [{ type_id: 3, type_pid: 0, type_name: '综艺片' }, { type_id: 25, type_pid: 3, type_name: '大陆综艺' }];
    const fetchMock = mockUpstream((url) => {
      if (url.searchParams.get('ac') === 'list') {
        return new Response(JSON.stringify({ code: 1, class: url.hostname.startsWith('cold-c') ? onlyVariety : CLASSES_LZI }));
      }
      return new Response(page([vod(1, `片-${url.hostname.split('.')[0]}`)], 1));
    });
    const sources = [...srcs('cold'), { key: 'other', name: '别的', url: 'https://cold-c.example.com/api.php' }];
    const res = await POST(makeRequest({ sources, filterAdult: true, leaf: '动作片', page: 1 }));
    expect(res.status).toBe(200);
    const data = (await res.json()) as LibraryResponse;
    expect(data.items.map((i) => i.sourceKey)).toEqual(['lzi', 'bfzy']); // 源站只有 1 页，第 2 页重复条目被去重
    const lists = fetchMock.mock.calls.map((c) => new URL(String(c[0]))).filter((u) => u.searchParams.get('ac') === 'videolist');
    expect(lists.every((u) => !u.hostname.startsWith('cold-c'))).toBe(true);
    expect(fetchMock.mock.calls.filter((c) => String(c[0]).includes('ac=list'))).toHaveLength(3);
  });
});
