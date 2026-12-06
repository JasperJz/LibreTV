'use client';

import { Suspense, useEffect, useMemo, useRef, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { Header } from '@/components/header';
import { SiteFooter } from '@/components/site-footer';
import { DetailModal } from '@/components/detail-modal';
import { AggregatedCard, aggregateResults } from '@/components/video-card';
import { useQuerySources } from '@/components/use-query-sources';
import { EmptyState, ErrorState } from '@/components/states';
import { Dropdown, type DropdownOption } from '@/components/dropdown';
import { indexItemsForSearch } from '@/components/home-rails';
import { api } from '@/lib/client-api';
import { sortAreas } from '@/lib/cms-library';
import type { CatalogGroupKey, LibraryItem, SearchResultItem } from '@/lib/types';
import { cn } from '@/lib/utils';

/**
 * 片库：按「分组 → 叶子分类」浏览自己选中的采集站，支持地区 / 年份 / 标签筛选与无限滚动。
 * 分类目录由服务端跨源按分类名合并；地区/年份筛选在客户端对已加载条目做（采集站不支持这些维度），
 * 筛选项的计数来自已加载的条目，越往下翻越准。
 * 状态全部放在 URL（?cat=&src=&area=&year=&tag=），可后退 / 分享。
 */

const FACET_LIMIT = 12;
/** 用户滚动之前最多自动加载的页数（含首屏之后的两页） */
const MAX_AUTO_PAGES = 3;

export default function LibraryPage() {
  return (
    <Suspense>
      <LibraryContent />
    </Suspense>
  );
}

function LibraryContent() {
  const searchParams = useSearchParams();
  const router = useRouter();
  const { querySources, querySourceSignature, yellowFilter, sourceName, hasAnySource } = useQuerySources();
  const cat = searchParams.get('cat') || '';
  const src = searchParams.get('src') || '';
  const area = searchParams.get('area') || '';
  const year = searchParams.get('year') || '';
  const tag = searchParams.get('tag') || '';
  const recent = !cat;
  const [detailItem, setDetailItem] = useState<SearchResultItem | null>(null);
  const [expandedAreas, setExpandedAreas] = useState(false);
  const [expandedYears, setExpandedYears] = useState(false);
  const [expandedTags, setExpandedTags] = useState(false);
  const loadMoreRef = useRef<HTMLDivElement>(null);

  /** 写回 URL：值为空的参数直接去掉，保持链接干净 */
  const patchParams = (patch: Record<string, string | null>) => {
    const next = new URLSearchParams(searchParams.toString());
    for (const [key, value] of Object.entries(patch)) {
      if (value) next.set(key, value);
      else next.delete(key);
    }
    const qs = next.toString();
    router.replace(qs ? `/library?${qs}` : '/library', { scroll: false });
  };

  const catalogQuery = useQuery({
    queryKey: ['library-categories', querySourceSignature, yellowFilter],
    queryFn: ({ signal }) => api.libraryCategories(querySources, yellowFilter, signal),
    enabled: querySources.length > 0,
    staleTime: 10 * 60 * 1000,
  });
  const catalog = useMemo(() => catalogQuery.data?.catalog ?? [], [catalogQuery.data]);
  const failedSources = catalogQuery.data?.sources.filter((s) => !s.ok) ?? [];
  const activeGroup = useMemo(() => catalog.find((g) => g.leaves.some((l) => l.name === cat)), [catalog, cat]);
  const [pickedGroup, setPickedGroup] = useState<CatalogGroupKey | null>(null);
  // 选了叶子分类 → 该分类所在分组；否则显示用户点开的分组（默认「最近更新」）
  const activeTab: CatalogGroupKey | 'recent' = cat
    ? (activeGroup?.key ?? pickedGroup ?? catalog[0]?.key ?? 'movie')
    : (pickedGroup ?? 'recent');

  const libraryQuery = useInfiniteQuery({
    queryKey: ['library', recent ? 'recent' : cat, src, querySourceSignature, yellowFilter],
    initialPageParam: 1,
    queryFn: ({ pageParam, signal }) =>
      api.library({
        sources: querySources,
        filterAdult: yellowFilter,
        leaf: recent ? undefined : cat,
        recent,
        page: pageParam,
        sourceKey: src || undefined,
      }, signal),
    getNextPageParam: (last) => (last.hasMore ? last.page + 1 : undefined),
    // 按分类取时先等分类目录回来：服务端拿到全部源的分类树后，只在「有这个分类」的源里分批，一批才能凑满
    enabled: querySources.length > 0 && (recent || catalogQuery.isSuccess || catalogQuery.isError),
    staleTime: 60 * 1000,
  });
  const { hasNextPage, isFetchingNextPage, isFetchNextPageError, fetchNextPage } = libraryQuery;

  const items = useMemo<LibraryItem[]>(() => libraryQuery.data?.pages.flatMap((p) => p.items) ?? [], [libraryQuery.data]);
  // 新一页到达后写进本机片名索引（供模糊搜索的相近片名）
  const pageCount = libraryQuery.data?.pages.length ?? 0;
  useEffect(() => {
    const last = libraryQuery.data?.pages[pageCount - 1];
    if (last && pageCount > 0) indexItemsForSearch(last.items);
  }, [libraryQuery.data, pageCount]);

  const filtered = useMemo(
    () =>
      items.filter(
        (item) =>
          (!area || item.areas.includes(area)) &&
          (!year || String(item.yearNum) === year) &&
          (!tag || item.classTags.includes(tag))
      ),
    [items, area, year, tag]
  );
  const groups = useMemo(() => aggregateResults(filtered), [filtered]);

  /** 分面计数：每个维度的计数只受其他两个维度影响（标准 faceting），筛选后仍能看到相邻选项 */
  const facets = useMemo(() => {
    const areaCount = new Map<string, number>();
    const yearCount = new Map<number, number>();
    const tagCount = new Map<string, number>();
    for (const item of items) {
      const okArea = !area || item.areas.includes(area);
      const okYear = !year || String(item.yearNum) === year;
      const okTag = !tag || item.classTags.includes(tag);
      if (okYear && okTag) for (const a of item.areas) areaCount.set(a, (areaCount.get(a) ?? 0) + 1);
      if (okArea && okTag && item.yearNum) yearCount.set(item.yearNum, (yearCount.get(item.yearNum) ?? 0) + 1);
      if (okArea && okYear) for (const t of item.classTags) tagCount.set(t, (tagCount.get(t) ?? 0) + 1);
    }
    return {
      areas: sortAreas(areaCount.keys(), (a) => areaCount.get(a) ?? 0),
      years: [...yearCount.keys()].sort((a, b) => b - a),
      tags: [...tagCount.keys()].sort((a, b) => (tagCount.get(b) ?? 0) - (tagCount.get(a) ?? 0)),
      count: (dim: 'area' | 'year' | 'tag', key: string | number) =>
        dim === 'area' ? (areaCount.get(String(key)) ?? 0) : dim === 'year' ? (yearCount.get(Number(key)) ?? 0) : (tagCount.get(String(key)) ?? 0),
    };
  }, [items, area, year, tag]);

  // 无限滚动：哨兵进入视口前 600px 就取下一页；加载中 / 出错时不重复触发。
  // 用户还没滚动时最多自动补 3 页：筛选后只剩两三张卡片、页面滚不动的话，
  // 哨兵会一直留在视口里，没有这个上限就会一页接一页把整个站拉下来（实测拉到了 720 条）。
  // 超过上限后改为底部「加载更多」按钮，用户滚动过一次就恢复自动加载。
  const [scrolled, setScrolled] = useState(false);
  const autoPagesRef = useRef(0);
  const scopeKey = `${recent ? 'recent' : cat}|${src}|${querySourceSignature}|${yellowFilter ? 1 : 0}`;
  useEffect(() => {
    autoPagesRef.current = 0;
  }, [scopeKey]);
  useEffect(() => {
    const onScroll = () => setScrolled(true);
    window.addEventListener('scroll', onScroll, { passive: true, once: true });
    return () => window.removeEventListener('scroll', onScroll);
  }, []);
  useEffect(() => {
    const target = loadMoreRef.current;
    if (!target || !hasNextPage || isFetchingNextPage || isFetchNextPageError || typeof IntersectionObserver === 'undefined') return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (!entries.some((entry) => entry.isIntersecting)) return;
        if (!scrolled) {
          if (autoPagesRef.current >= MAX_AUTO_PAGES) return;
          autoPagesRef.current += 1;
        }
        void fetchNextPage({ cancelRefetch: false });
      },
      { rootMargin: '600px 0px' }
    );
    observer.observe(target);
    return () => observer.disconnect();
  }, [hasNextPage, isFetchingNextPage, isFetchNextPageError, fetchNextPage, items.length, scrolled]);

  const sourceOptions = useMemo<DropdownOption[]>(
    () => [
      { value: '', label: '全部选中的源', hint: `${querySources.length} 个源合并浏览` },
      ...querySources.map((s) => ({ value: s.key, label: s.name, hint: s.key.startsWith('env_') ? '默认源' : '自定义源' })),
    ],
    [querySources]
  );

  const tabs: { key: CatalogGroupKey | 'recent'; label: string }[] = [
    { key: 'recent', label: '最近更新' },
    ...catalog.map((g) => ({ key: g.key, label: g.name })),
  ];
  const shownLeaves = activeTab === 'recent' ? [] : (catalog.find((g) => g.key === activeTab)?.leaves ?? []);

  return (
    <div className="min-h-screen flex flex-col">
      <Header />
      <main className="flex-1 max-w-6xl w-full mx-auto px-4 py-6">
        <div className="flex flex-wrap items-center gap-3 mb-4">
          <h1 className="text-xl font-bold text-content">片库</h1>
          {querySources.length > 0 && (
            <Dropdown
              value={src}
              onChange={(v) => patchParams({ src: v, area: null, year: null, tag: null })}
              options={sourceOptions}
              ariaLabel="选择数据源"
              className="ml-auto"
            />
          )}
        </div>

        {querySources.length === 0 ? (
          <EmptyState
            icon="link"
            title="还没有可浏览的点播源"
            description="在设置里勾选点播源，或添加订阅后再来片库浏览"
          />
        ) : (
          <>
            <nav className="flex gap-1.5 overflow-x-auto scrollbar-thin pb-1 mb-3" aria-label="分类分组">
              {tabs.map((tab) => (
                <button
                  key={tab.key}
                  type="button"
                  aria-pressed={activeTab === tab.key}
                  onClick={() => {
                    setPickedGroup(tab.key === 'recent' ? null : tab.key);
                    if (tab.key === 'recent') {
                      patchParams({ cat: null, area: null, year: null, tag: null });
                      return;
                    }
                    // 采集站只能按叶子分类取片：点分组直接落到该组第一个分类，再由分类 chip 切换
                    const leaves = catalog.find((g) => g.key === tab.key)?.leaves ?? [];
                    if (leaves.length > 0 && leaves.every((leaf) => leaf.name !== cat)) {
                      patchParams({ cat: leaves[0].name, area: null, year: null, tag: null });
                    }
                  }}
                  className={cn(
                    'px-3 py-1.5 rounded-md text-sm whitespace-nowrap transition-colors',
                    activeTab === tab.key ? 'bg-accent text-on-accent' : 'bg-chip text-muted hover:text-content hover:bg-hover'
                  )}
                >
                  {tab.label}
                </button>
              ))}
              {catalogQuery.isPending && querySources.length > 0 && (
                <span className="px-3 py-1.5 text-sm text-faint">目录加载中…</span>
              )}
            </nav>

            {catalogQuery.isError && (
              <ErrorState message="分类目录加载失败" onRetry={() => void catalogQuery.refetch()} className="mb-3" />
            )}
            {failedSources.length > 0 && (
              <p className="mb-3 text-xs text-faint">
                以下源未返回分类，只在「最近更新」里出现：{failedSources.map((s) => sourceName(s.sourceKey)).join('、')}
              </p>
            )}

            {activeTab !== 'recent' && shownLeaves.length > 0 && (
              <div className="flex flex-wrap gap-1.5 mb-4" role="group" aria-label={`${tabs.find((t) => t.key === activeTab)?.label}分类`}>
                {shownLeaves.map((leaf) => (
                  <button
                    key={leaf.name}
                    type="button"
                    aria-pressed={cat === leaf.name}
                    onClick={() => patchParams({ cat: leaf.name, area: null, year: null, tag: null })}
                    className={cn(
                      'px-2.5 py-1 rounded-full text-xs transition-colors',
                      cat === leaf.name ? 'bg-accent text-on-accent' : 'bg-chip text-muted hover:text-content hover:bg-hover'
                    )}
                  >
                    {leaf.name}
                  </button>
                ))}
              </div>
            )}

            {(facets.areas.length > 0 || facets.years.length > 0 || facets.tags.length > 0) && (
              <div className="space-y-2 mb-4 p-3 rounded-lg bg-surface-raised border border-line">
                <FacetRow
                  label="地区"
                  active={area}
                  options={facets.areas}
                  count={(v) => facets.count('area', v)}
                  expanded={expandedAreas}
                  onToggle={() => setExpandedAreas((v) => !v)}
                  onPick={(v) => patchParams({ area: v === area ? null : v })}
                />
                <FacetRow
                  label="年份"
                  active={year}
                  options={facets.years.map(String)}
                  count={(v) => facets.count('year', v)}
                  expanded={expandedYears}
                  onToggle={() => setExpandedYears((v) => !v)}
                  onPick={(v) => patchParams({ year: v === year ? null : v })}
                />
                <FacetRow
                  label="标签"
                  active={tag}
                  options={facets.tags}
                  count={(v) => facets.count('tag', v)}
                  expanded={expandedTags}
                  onToggle={() => setExpandedTags((v) => !v)}
                  onPick={(v) => patchParams({ tag: v === tag ? null : v })}
                />
                {(area || year || tag) && (
                  <button
                    type="button"
                    className="text-xs text-accent hover:underline"
                    onClick={() => patchParams({ area: null, year: null, tag: null })}
                  >
                    清除筛选
                  </button>
                )}
              </div>
            )}

            {libraryQuery.isError ? (
              <ErrorState message="片库加载失败" onRetry={() => void libraryQuery.refetch()} className="!py-16" />
            ) : libraryQuery.isPending ? (
              <GridSkeleton />
            ) : groups.length === 0 ? (
              <EmptyState
                icon="search"
                title={items.length > 0 ? '当前筛选下没有内容' : '这个分类暂时没有内容'}
                description={items.length > 0 ? '换个地区 / 年份试试，或清除筛选' : '换一个分类，或在设置里勾选更多点播源'}
                className="!py-16"
              />
            ) : (
              <>
                <p className="mb-3 text-xs text-faint">
                  已加载 {items.length} 条{filtered.length !== items.length ? `，筛选后 ${filtered.length} 条` : ''}
                  {src ? '' : '（来自多个源，同一部剧已合并）'}
                </p>
                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3 items-start">
                  {groups.map((group) => (
                    <AggregatedCard
                      key={group.key}
                      group={group}
                      sources={querySources}
                      onOpen={(item) => setDetailItem(item)}
                    />
                  ))}
                </div>
                <div ref={loadMoreRef} className="py-6 text-center text-sm text-muted">
                  {isFetchNextPageError ? (
                    <button className="btn-ghost btn-sm" onClick={() => void fetchNextPage()}>
                      加载失败，点击重试
                    </button>
                  ) : hasNextPage && !isFetchingNextPage && !scrolled ? (
                    <button className="btn-ghost btn-sm" onClick={() => void fetchNextPage()}>
                      加载更多
                    </button>
                  ) : isFetchingNextPage ? (
                    '加载中…'
                  ) : hasNextPage ? (
                    <span className="text-faint">向下滚动加载更多</span>
                  ) : (
                    '已经到底了'
                  )}
                </div>
              </>
            )}
          </>
        )}
        {!hasAnySource && querySources.length === 0 && null}
      </main>
      <DetailModal item={detailItem} onClose={() => setDetailItem(null)} />
      <SiteFooter />
    </div>
  );
}

function FacetRow({
  label,
  active,
  options,
  count,
  expanded,
  onToggle,
  onPick,
}: {
  label: string;
  active: string;
  options: string[];
  count: (value: string) => number;
  expanded: boolean;
  onToggle: () => void;
  onPick: (value: string) => void;
}) {
  if (options.length === 0) return null;
  const shown = expanded || active ? options : options.slice(0, FACET_LIMIT);
  return (
    <div className="flex items-start gap-2 text-xs">
      <span className="shrink-0 w-8 pt-1 text-faint">{label}</span>
      <div className="flex flex-wrap gap-1">
        {shown.map((value) => (
          <button
            key={value}
            type="button"
            aria-pressed={active === value}
            onClick={() => onPick(value)}
            className={cn(
              'px-2 py-0.5 rounded-full transition-colors',
              active === value ? 'bg-accent text-on-accent' : 'bg-chip text-muted hover:text-content hover:bg-hover'
            )}
          >
            {value}
            {count(value) > 0 && <span className="ml-1 text-[10px] opacity-70">{count(value)}</span>}
          </button>
        ))}
        {!expanded && !active && options.length > FACET_LIMIT && (
          <button type="button" className="px-2 py-0.5 text-accent hover:underline" onClick={onToggle}>
            更多（{options.length - FACET_LIMIT}）
          </button>
        )}
      </div>
    </div>
  );
}

function GridSkeleton() {
  return (
    <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3" aria-busy="true" aria-label="加载中">
      {Array.from({ length: 6 }, (_, i) => (
        <div key={i} className="card flex h-28 overflow-hidden">
          <div className="w-[105px] sm:w-[120px] bg-chip animate-pulse" />
          <div className="flex-1 p-2.5 space-y-2">
            <div className="h-4 w-3/4 rounded bg-chip animate-pulse" />
            <div className="h-3 w-1/2 rounded bg-chip animate-pulse" />
            <div className="h-3 w-2/3 rounded bg-chip animate-pulse" />
          </div>
        </div>
      ))}
    </div>
  );
}
