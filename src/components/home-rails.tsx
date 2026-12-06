'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { normalizeTitle } from '@/lib/cms-parser';
import { findLeaf } from '@/lib/cms-library';
import { homeRowDef } from '@/lib/home-rows';
import { api, ApiError } from '@/lib/client-api';
import { useAppStore } from '@/lib/store';
import { loadTaste, recentTasteTitles, topTasteTags, type TasteProfile } from '@/lib/taste';
import { indexTitles } from '@/lib/title-index';
import type { HomeRowKey, RecommendRow, SearchResultItem } from '@/lib/types';
import { useQuerySources } from '@/components/use-query-sources';
import { useInView } from '@/components/use-in-view';
import { SmartImage } from '@/components/smart-image';
import { Icon } from '@/components/icon';

/**
 * 首页「来自我的源」推荐行：每行一个分类（或最近更新 / 猜你喜欢），
 * 按行懒加载（滚到视口附近才请求），一行一个请求、服务端缓存 5 分钟。
 * 点卡片直接打开详情，不经过搜索。
 */

const ROW_STALE_MS = 5 * 60 * 1000;

interface RailProps {
  rowKey: HomeRowKey | 'custom';
  leaf?: string;
  title: string;
  sources: Parameters<typeof api.recommend>[1];
  signature: string;
  filterAdult: boolean;
  /** 首屏内的行直接加载，其余滚到附近再加载 */
  lazy: boolean;
  /** 这些片名（归一化后）不再出现（猜你喜欢排除最近看过的） */
  exclude?: Set<string>;
  onOpen: (item: SearchResultItem) => void;
}

export function SourceRails({ onOpen }: { onOpen: (item: SearchResultItem) => void }) {
  const { querySources, querySourceSignature, yellowFilter } = useQuerySources();
  const homeRows = useAppStore((s) => s.homeRows);
  const forYouEnabled = useAppStore((s) => s.forYouEnabled);
  // 口味存在 localStorage：放到 effect 里读，避免与服务端渲染不一致
  const [taste, setTaste] = useState<TasteProfile | null>(null);
  useEffect(() => setTaste(loadTaste()), []);

  const topTags = useMemo(() => (taste ? topTasteTags(taste, 3).map((t) => t.tag) : []), [taste]);
  const excluded = useMemo(
    () => new Set((taste ? recentTasteTitles(taste, 30) : []).map((t) => normalizeTitle(t))),
    [taste]
  );

  // 「猜你喜欢」需要目录来确认口味分类在当前源里存在
  const needCatalog = forYouEnabled && topTags.length > 0 && querySources.length > 0;
  const catalogQuery = useQuery({
    queryKey: ['library-categories', querySourceSignature, yellowFilter],
    queryFn: ({ signal }) => api.libraryCategories(querySources, yellowFilter, signal),
    enabled: needCatalog,
    staleTime: 10 * 60 * 1000,
  });
  const customLeaf = needCatalog ? topTags.find((tag) => findLeaf(catalogQuery.data?.catalog ?? [], tag)) : undefined;

  if (querySources.length === 0) return null;
  const rows = homeRows.filter((r) => r.enabled);

  return (
    <section aria-label="来自我的源" className="space-y-6">
      {customLeaf && (
        <Rail
          rowKey="custom"
          leaf={customLeaf}
          title="猜你喜欢"
          sources={querySources}
          signature={querySourceSignature}
          filterAdult={yellowFilter}
          lazy={false}
          exclude={excluded}
          onOpen={onOpen}
        />
      )}
      {rows.map((row, index) => (
        <Rail
          key={row.key}
          rowKey={row.key}
          title={homeRowDef(row.key)?.title ?? row.key}
          sources={querySources}
          signature={querySourceSignature}
          filterAdult={yellowFilter}
          lazy={index + (customLeaf ? 1 : 0) >= 2}
          onOpen={onOpen}
        />
      ))}
    </section>
  );
}

/** 一屏窗口露出的卡片数；「换一批」按窗口翻页 */
const RAIL_WINDOW = 30;

function Rail({ rowKey, leaf, title, sources, signature, filterAdult, lazy, exclude, onOpen }: RailProps) {
  // 懒加载行：进入视口后才请求（停 300ms，快速滚过不触发）；首屏行直接请求
  const { ref, inView } = useInView<HTMLDivElement>(true, lazy ? 300 : 0);
  const active = inView || !lazy;
  const query = useInfiniteQuery({
    queryKey: ['recommend-row', rowKey, leaf ?? '', signature, filterAdult],
    queryFn: async ({ signal, pageParam }): Promise<RecommendRow> => {
      const res = await api.recommend([{ key: rowKey, leaf }], sources, filterAdult, signal, pageParam);
      const row = res.rows[0];
      if (!row) throw new ApiError('推荐数据格式错误', 502);
      if (!row.ok) throw new ApiError(row.error ?? '没有可用内容', 502);
      indexItemsForSearch(row.items);
      return row;
    },
    initialPageParam: 0,
    getNextPageParam: (last) => (last.hasMore ? last.batch + 1 : undefined),
    enabled: active && sources.length > 0,
    staleTime: ROW_STALE_MS,
    retry: false,
  });

  // 跨批累计：按片名去重（首批靠前的源优先），排除最近看过的
  const all = useMemo(() => {
    const seen = new Set<string>();
    const out: SearchResultItem[] = [];
    for (const page of query.data?.pages ?? []) {
      for (const item of page.items) {
        const key = normalizeTitle(item.name || '');
        if (!key || seen.has(key) || exclude?.has(key)) continue;
        seen.add(key);
        out.push(item);
      }
    }
    return out;
  }, [query.data, exclude]);

  const [windowIndex, setWindowIndex] = useState(0);
  const windowCount = Math.max(1, Math.ceil(all.length / RAIL_WINDOW));
  const current = Math.min(windowIndex, windowCount - 1);
  const visible = all.slice(current * RAIL_WINDOW, current * RAIL_WINDOW + RAIL_WINDOW);
  const remainingAfter = all.length - (current + 1) * RAIL_WINDOW;

  // 快翻到头（或首批为空）时预取下一批：更多源 / 更深页
  useEffect(() => {
    if (!active || !query.hasNextPage || query.isFetchingNextPage) return;
    if (remainingAfter < RAIL_WINDOW / 2) void query.fetchNextPage();
  }, [active, query.hasNextPage, query.isFetchingNextPage, remainingAfter, query]);

  // 换窗口后回到行首
  const scrollerRef = useRef<HTMLUListElement>(null);
  useEffect(() => {
    scrollerRef.current?.scrollTo({ left: 0 });
  }, [current]);

  if (!active) {
    return (
      <div ref={ref} aria-busy="true">
        <RailSkeleton title={title} />
      </div>
    );
  }
  if (query.isError && all.length === 0) {
    return (
      <div>
        <RailHeading title={title} />
        <div className="flex items-center gap-2 text-xs text-muted">
          <span>加载失败</span>
          <button className="btn-ghost btn-sm" onClick={() => void query.refetch()}>
            重试
          </button>
        </div>
      </div>
    );
  }
  if (query.isPending) {
    return (
      <div>
        <RailHeading title={title} />
        <RailSkeleton title="" hideTitle />
      </div>
    );
  }
  // 该分类在当前源里没有内容（或全被成人过滤掉）：整行不占位
  if (visible.length === 0) return null;

  const canShuffle = windowCount > 1 || Boolean(query.hasNextPage);
  const shuffle = () => {
    // 已经是最后一个窗口：先拉下一批，数据到了窗口自然前进
    if (current + 1 >= windowCount && !query.hasNextPage) setWindowIndex(0);
    else setWindowIndex(current + 1);
  };

  return (
    <div>
      <RailHeading
        title={title}
        extra={
          canShuffle ? (
            <button
              className="btn-ghost btn-sm"
              onClick={shuffle}
              disabled={query.isFetchingNextPage}
              aria-label={`${title}：换一批`}
            >
              {query.isFetchingNextPage ? '加载中…' : '换一批'}
            </button>
          ) : null
        }
      />
      <ul ref={scrollerRef} className="flex gap-3 overflow-x-auto scrollbar-thin pb-1 snap-x" aria-label={title}>
        {visible.map((item) => (
          <li key={`${item.sourceKey}_${item.vodId}`} className="shrink-0 snap-start w-[108px] sm:w-[128px]">
            <RailCard item={item} onClick={() => onOpen(item)} />
          </li>
        ))}
      </ul>
    </div>
  );
}

function RailHeading({ title, extra }: { title: string; extra?: React.ReactNode }) {
  return (
    <div className="flex items-center justify-between gap-3 mb-2.5">
      <h2 className="text-base font-semibold text-content">{title}</h2>
      {extra}
    </div>
  );
}

function RailSkeleton({ title, hideTitle }: { title: string; hideTitle?: boolean }) {
  return (
    <div>
      {!hideTitle && <RailHeading title={title || '推荐'} />}
      <div className="flex gap-3 overflow-hidden" aria-hidden="true">
        {Array.from({ length: 8 }, (_, i) => (
          <div key={i} className="shrink-0 w-[108px] sm:w-[128px]">
            <div className="aspect-[2/3] rounded-lg bg-chip animate-pulse" />
            <div className="h-3 mt-2 rounded bg-chip animate-pulse" />
          </div>
        ))}
      </div>
    </div>
  );
}

/** 竖版海报卡（与豆瓣卡同尺寸），用于横向推荐行 */
export function RailCard({ item, onClick }: { item: SearchResultItem; onClick: () => void }) {
  const imageProxyMode = useAppStore((s) => s.imageProxyMode);
  const customImageProxy = useAppStore((s) => s.customImageProxy);
  const [imgFailed, setImgFailed] = useState(false);

  return (
    <div
      className="card cursor-pointer hover:scale-[1.03] hover:shadow-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40"
      role="button"
      tabIndex={0}
      aria-label={`${item.name}${item.remarks ? `，${item.remarks}` : ''}`}
      onClick={onClick}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          onClick();
        }
      }}
    >
      <div className="relative aspect-[2/3] bg-chip">
        {item.pic && !imgFailed ? (
          <SmartImage
            url={item.pic}
            mode={imageProxyMode}
            customProxy={customImageProxy}
            alt={item.name}
            className="w-full h-full object-cover"
            onExhausted={() => setImgFailed(true)}
          />
        ) : (
          <div className="w-full h-full flex items-center justify-center">
            <Icon name="home" className="w-7 h-7 text-faint" />
          </div>
        )}
        {item.remarks && (
          <span className="absolute bottom-1 left-1 right-1 tag bg-black/70 text-white/90 truncate">{item.remarks}</span>
        )}
      </div>
      <div className="p-2">
        <div className="text-xs font-medium text-content truncate" title={item.name}>
          {item.name}
        </div>
        <div className="text-[11px] text-muted truncate mt-0.5">
          {[item.typeName, item.year].filter(Boolean).join(' · ')}
        </div>
      </div>
    </div>
  );
}

/** 供片库 / 搜索复用：把一批条目写进本机片名索引（失败静默） */
export function indexItemsForSearch(items: SearchResultItem[]): void {
  if (!useAppStore.getState().titleIndexEnabled) return;
  void indexTitles(items).catch(() => {});
}

