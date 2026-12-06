'use client';

import { useMemo } from 'react';
import { useAppStore, resolveSource, isInDisabledSubscription } from '@/lib/store';
import type { SourceConfig } from '@/lib/types';
import { validateSourceUrl } from '@/lib/utils';

/**
 * 本次请求「配置层面」实际参与的源（首页搜索 / 片库 / 推荐行共用）：
 * 去重复、校验 URL、排除整体停用的订阅。
 * 刻意不按 sourceHealth 过滤——健康度会被流式搜索实时改写，
 * 放进 queryKey 会导致搜索中途 refetch；需要时在 queryFn 里取快照。
 */
export function useQuerySources(): {
  querySources: SourceConfig[];
  /** 源地址 / 订阅启停 / 勾选集合的签名，用作 queryKey 的一部分 */
  querySourceSignature: string;
  yellowFilter: boolean;
  /** 源 key → 友好名称（提示文案用） */
  sourceName: (key: string) => string;
  /** 是否配置过任何源（含未勾选 / 已停用订阅的） */
  hasAnySource: boolean;
} {
  const customAPIs = useAppStore((s) => s.customAPIs);
  const envSources = useAppStore((s) => s.envSources);
  const selectedKeys = useAppStore((s) => s.selectedKeys);
  const yellowFilter = useAppStore((s) => s.yellowFilter);
  const subscriptions = useAppStore((s) => s.subscriptions);

  const querySources = useMemo(() => {
    const seen = new Set<string>();
    return selectedKeys
      .map((key) => resolveSource({ customAPIs, envSources }, key))
      .filter((s): s is NonNullable<typeof s> => {
        if (!s || !validateSourceUrl(s.url) || seen.has(s.key)) return false;
        seen.add(s.key);
        return true;
      })
      // 所属订阅被整体停用的源同样跳过（无损：各源勾选状态保留，重新启用即恢复）
      .filter((s) => !isInDisabledSubscription({ subscriptions }, s.key));
  }, [customAPIs, envSources, selectedKeys, subscriptions]);

  const querySourceSignature = useMemo(
    () => querySources.map((s) => `${s.key}:${s.url}`).join('|'),
    [querySources]
  );

  const sourceName = useMemo(
    () => (key: string) => customAPIs.find((a) => a.key === key)?.name ?? envSources.find((a) => a.key === key)?.name ?? key,
    [customAPIs, envSources]
  );

  return {
    querySources,
    querySourceSignature,
    yellowFilter,
    sourceName,
    hasAnySource: customAPIs.length > 0 || envSources.length > 0,
  };
}
