/**
 * 多源分批轮换的纯逻辑（首页推荐行 / 片库共用）。
 *
 * 源多了以后（20+）一次请求不能把所有源都打一遍：
 * - 把源按「下标 % 组数」分成若干组（跨步取样，第一批就混到列表中各处的源，而不是只有最前面的几个）；
 * - 第 batch 批取第 (batch % 组数) 组，深度 floor(batch / 组数)——先把每一组都过一遍（更多源），
 *   再回来取下一页（更深）。
 */

export interface BatchPlan<S> {
  /** 本批要请求的源 */
  subset: S[];
  /** 组序号（0 起） */
  groupIndex: number;
  /** 组数 */
  groupCount: number;
  /** 深度（0 起）：本批是该组的第几轮 */
  depth: number;
}

export function planBatch<S>(sources: S[], batch: number, groupSize: number): BatchPlan<S> {
  const b = Number.isFinite(batch) && batch > 0 ? Math.floor(batch) : 0;
  const size = Number.isFinite(groupSize) && groupSize >= 1 ? Math.floor(groupSize) : 1;
  const groupCount = Math.max(1, Math.ceil(sources.length / size));
  const groupIndex = b % groupCount;
  const depth = Math.floor(b / groupCount);
  const subset = sources.filter((_, i) => i % groupCount === groupIndex);
  return { subset, groupIndex, groupCount, depth };
}

/** 组内任一源没到底也算这一组没到底 */
export function groupHasNext(flags: boolean[]): boolean {
  return flags.some(Boolean);
}

/**
 * 推荐行：每批每源取一页；本批之后还有没有下一批。
 * 「已到底的组」由调用方跨请求记着（unexhaustedGroups = 还没到底的组数）：
 * 还有组没到底 → 继续；本组有失败且有内容 → 下一批再试；全失败 / 全空 / 全到底 → 停。
 */
export function hasMoreRowBatches(
  batch: number,
  groupCount: number,
  maxPages: number,
  thisGroupHasNext: boolean,
  failedSources: number,
  itemsLength: number,
  unexhaustedGroups: number
): boolean {
  if (batch + 1 >= groupCount * maxPages) return false;
  if (unexhaustedGroups > 0) return true;
  return failedSources > 0 && itemsLength > 0;
}

/** 片库：每批每源取 pagesPerBatch 页，深度 d 对应页码 [d*pagesPerBatch+1, (d+1)*pagesPerBatch] */
export function libraryBatchPages(depth: number, pagesPerBatch: number): number[] {
  const start = depth * pagesPerBatch + 1;
  return Array.from({ length: pagesPerBatch }, (_, i) => start + i);
}

/**
 * 片库：本批之后还有没有下一批（规则同推荐行：看没到底的组数，全失败 / 全空就停）。
 * 深度上限：每批 pagesPerBatch 页，最深 maxDepth 轮（与单源的 MAX_PAGE 对齐）。
 */
export function hasMoreLibraryBatches(
  batch: number,
  groupCount: number,
  maxDepth: number,
  thisGroupHasNext: boolean,
  failedSources: number,
  itemsLength: number,
  unexhaustedGroups: number
): boolean {
  if (batch + 1 >= groupCount * maxDepth) return false;
  if (unexhaustedGroups > 0) return true;
  return failedSources > 0 && itemsLength > 0;
}

/**
 * 搜索：每个源最多抓几页。显式设置了环境变量 SEARCH_MAX_PAGES 就按它来；
 * 否则按源数自适应——源多 + 模糊变体会让一次搜索打出几十个上游请求，页数要收着：
 * ≤8 源用配置上限，≤24 源 3 页，更多 2 页。
 */
export function adaptiveSearchPages(sourceCount: number, configuredCap: number, envSet: string | undefined): number {
  const cap = Number.isFinite(configuredCap) && configuredCap >= 1 ? Math.floor(configuredCap) : 5;
  if (envSet && envSet.trim() !== '') return cap;
  if (sourceCount <= 8) return cap;
  if (sourceCount <= 24) return Math.min(cap, 3);
  return Math.min(cap, 2);
}
