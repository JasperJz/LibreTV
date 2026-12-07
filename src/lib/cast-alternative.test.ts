import { describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/fetch-utils', () => ({
  fetchWithSafeRedirects: vi.fn(),
  getCache: vi.fn(),
  setCache: vi.fn(),
}));

import type { CastProbeVerdict } from './cast-contract';
import { findCastAlternative, type CastLinkContext } from './cast-handlers';
import type { CmsPlayLines } from './cms-upstream';
import type { SourceConfig } from './types';

const FFZY: SourceConfig = { key: 'env_0', name: '非凡资源', url: 'http://cj.ffzyapi.com/api.php/provide/vod' };
const LZ: SourceConfig = { key: 'env_1', name: '量子资源', url: 'https://cj.lziapi.com/api.php/provide/vod' };
const DYTT: SourceConfig = { key: 'env_2', name: '电影天堂', url: 'http://caiji.dyttzyapi.com/api.php/provide/vod' };

const ORIGIN = 'https://vip.ffzy-play9.com';
const CURRENT = `${ORIGIN}/20261206/54267_a/index.m3u8`;
const SHARE = `${ORIGIN}/share/54267_b`;
const BACKUP = `${ORIGIN}/20261206/54267_c/index.m3u8`;

const ok: CastProbeVerdict = { verdict: 'ok', playlist: 'media', status: 200, ms: 10 };
const region: CastProbeVerdict = { verdict: 'region', status: 403, ms: 10 };
const unknown: CastProbeVerdict = { verdict: 'unknown', status: null, ms: 2500, detail: 'timeout' };

function ctx(overrides: Partial<CastLinkContext> = {}): CastLinkContext {
  return {
    currentUrl: CURRENT,
    source: FFZY,
    vodId: '100737',
    index: 0,
    title: '暴力之夜2',
    year: '2026',
    sources: [FFZY, LZ, DYTT],
    ...overrides,
  };
}

function linesOf(source: SourceConfig, lines: CmsPlayLines['lines']): CmsPlayLines {
  return { title: '暴力之夜2', year: '2026', lines };
}

describe('findCastAlternative', () => {
  it('同一部片的其它线路：m3u8 线路优先，预检 ok 才采用，并说明换了哪条线路', async () => {
    const probe = vi.fn(async (url: string): Promise<CastProbeVerdict> => (url === BACKUP ? ok : { ...region, status: 403 }));
    const loadLines = vi.fn(async () => linesOf(FFZY, [{ name: 'ffm3u8', urls: [SHARE] }, { name: '备份', urls: [BACKUP] }]));
    const search = vi.fn(async () => []);
    const result = await findCastAlternative(ctx(), { probe, loadLines, search });
    expect(result.url).toBe(BACKUP);
    expect(result.via).toEqual({
      sourceKey: 'env_0',
      sourceName: '非凡资源',
      vodName: '暴力之夜2',
      line: '备份',
      index: 0,
      count: 1,
      changedSource: false,
    });
    // m3u8 线路排在网页线路前面（并行预检，顺序上先）；命中本片线路就不等别的来源
    expect(probe.mock.calls.map((c) => c[0])).toEqual([BACKUP, SHARE]);
    expect(result.tried).toEqual([
      { sourceName: '非凡资源', line: '备份', reason: 'ok', status: 200 },
      { sourceName: '非凡资源', line: 'ffm3u8', reason: 'region', status: 403 },
    ]);
  });

  it('当前地址已经在 tried 里，不会重复探测；网页页和 unknown 都不采用', async () => {
    const probe = vi.fn(async (url: string): Promise<CastProbeVerdict> => {
      if (url === SHARE) return { verdict: 'webpage', status: 200, ms: 5 };
      return unknown;
    });
    const loadLines = vi.fn(async () => linesOf(FFZY, [{ name: 'feifan', urls: [CURRENT] }, { name: 'ffm3u8', urls: [SHARE] }, { name: '备份', urls: [BACKUP] }]));
    const result = await findCastAlternative(ctx(), { probe, loadLines, search: async () => [] });
    expect(result.url).toBeUndefined();
    // 说不清的那条在都没取到后会按优先顺序再探一次
    expect(probe.mock.calls.map((c) => c[0])).toEqual([BACKUP, SHARE, BACKUP]);
    expect(result.tried).toEqual([
      { sourceName: '非凡资源', line: '备份', reason: 'unknown', status: null },
      { sourceName: '非凡资源', line: 'ffm3u8', reason: 'webpage', status: 200 },
    ]);
  });

  it('第一次超时、第二次取到的线路会被采用（说不清的再探一次）', async () => {
    let calls = 0;
    const probe = vi.fn(async (): Promise<CastProbeVerdict> => {
      calls += 1;
      return calls === 1 ? unknown : ok;
    });
    const result = await findCastAlternative(ctx(), {
      probe,
      loadLines: async () => linesOf(FFZY, [{ name: '备份', urls: [BACKUP] }]),
      search: async () => [],
    });
    expect(result.url).toBe(BACKUP);
    expect(probe).toHaveBeenCalledTimes(2);
  });

  it('同一部片都不行 → 到其它来源找同名影片，年份相同的优先，签能取到的那条', async () => {
    const lzUrl = 'https://v.lz.example.com/movie/1/index.m3u8';
    const dyttUrl = 'https://dytt.example.com/movie/1/index.m3u8';
    const probe = vi.fn(async (url: string): Promise<CastProbeVerdict> => (url === lzUrl ? ok : region));
    const loadLines = vi.fn(async (source: SourceConfig): Promise<CmsPlayLines> => {
      if (source.key === 'env_0') return linesOf(FFZY, [{ name: 'feifan', urls: [SHARE] }]);
      if (source.key === 'env_1') return linesOf(LZ, [{ name: 'lzm3u8', urls: [lzUrl] }]);
      return linesOf(DYTT, [{ name: 'dyttm3u8', urls: [dyttUrl] }]);
    });
    // 电影天堂的年份不对，排在后面
    const search = vi.fn(async () => [
      { source: DYTT, vodId: '7', name: '暴力之夜2', year: '2025' },
      { source: LZ, vodId: '9', name: '暴力之夜2', year: '2026' },
    ]);
    const result = await findCastAlternative(ctx(), { probe, loadLines, search });
    expect(result.url).toBe(lzUrl);
    expect(result.via).toMatchObject({ sourceKey: 'env_1', sourceName: '量子资源', changedSource: true, line: 'lzm3u8' });
    // 同名候选只搜除当前源以外的源
    const searched = search.mock.calls[0] as unknown as [SourceConfig[], string];
    expect(searched[0].map((s) => s.key)).toEqual(['env_1', 'env_2']);
    // 顺序：当前片的网页线路 → 量子（年份对）→ 电影天堂；几个候选并行预检，取优先级高的
    expect(probe.mock.calls.map((c) => c[0])).toEqual([SHARE, lzUrl, dyttUrl]);
    expect(result.tried.map((t) => `${t.sourceName}:${t.line}:${t.reason}`)).toEqual([
      '非凡资源:feifan:region',
      '量子资源:lzm3u8:ok',
      '电影天堂:dyttm3u8:region',
    ]);
  });

  it('其它来源都取不到 → 没有地址，tried 里列出每一条的原因', async () => {
    const lzUrl = 'https://v.lz.example.com/movie/1/index.m3u8';
    const probe = vi.fn(async (): Promise<CastProbeVerdict> => region);
    const loadLines = vi.fn(async (source: SourceConfig): Promise<CmsPlayLines> =>
      source.key === 'env_0' ? linesOf(FFZY, [{ name: 'feifan', urls: [SHARE] }]) : linesOf(LZ, [{ name: 'lzm3u8', urls: [lzUrl] }])
    );
    const search = vi.fn(async () => [{ source: LZ, vodId: '9', name: '暴力之夜2', year: '2026' }]);
    const result = await findCastAlternative(ctx(), { probe, loadLines, search });
    expect(result.url).toBeUndefined();
    expect(result.tried).toEqual([
      { sourceName: '非凡资源', line: 'feifan', reason: 'region', status: 403 },
      { sourceName: '量子资源', line: 'lzm3u8', reason: 'region', status: 403 },
    ]);
  });

  it('采集站查不到线路（loadLines 抛错）→ 按没有线路继续，不中断', async () => {
    const probe = vi.fn(async () => ok);
    const loadLines = vi.fn(async () => {
      throw new Error('站点返回了网页而不是数据接口');
    });
    const search = vi.fn(async () => []);
    const result = await findCastAlternative(ctx(), { probe, loadLines, search });
    expect(result).toEqual({ tried: [] });
    expect(probe).not.toHaveBeenCalled();
    expect(search).toHaveBeenCalledTimes(1);
  });

  it('没有片名就不去别的来源搜；当前集超出其它线路的集数时跳过该线路', async () => {
    const probe = vi.fn(async () => ok);
    const search = vi.fn(async () => []);
    // SHARE 这条线路只有 1 集，当前是第 2 集（index 1）→ 不探测
    const result = await findCastAlternative(ctx({ title: '', index: 1 }), {
      probe,
      loadLines: async () => linesOf(FFZY, [{ name: 'ffm3u8', urls: [SHARE] }]),
      search,
    });
    expect(result).toEqual({ tried: [] });
    expect(probe).not.toHaveBeenCalled();
    expect(search).not.toHaveBeenCalled();
  });
});
