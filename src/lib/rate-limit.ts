/**
 * 按键计数的简易限流（内存，单副本）。与 auth.ts 的登录限流同一思路，抽成通用版给遥控房间用。
 */
interface RateLimitGlobal {
  __libretvRateLimits?: Map<string, { count: number; resetAt: number }>;
}
// 挂在 globalThis 上：开发模式下各路由各有一份模块实例，模块级 Map 不共享
const globalStore = globalThis as typeof globalThis & RateLimitGlobal;
const buckets: Map<string, { count: number; resetAt: number }> = (globalStore.__libretvRateLimits ??= new Map());

/**
 * 记一次尝试。窗口内未超过 max 次返回 true；超过返回 false（不再计数）。
 */
export function hitRateLimit(key: string, max: number, windowMs: number, now = Date.now()): boolean {
  const entry = buckets.get(key);
  if (!entry || now > entry.resetAt) {
    buckets.set(key, { count: 1, resetAt: now + windowMs });
    return true;
  }
  if (entry.count >= max) return false;
  entry.count += 1;
  return true;
}

/** 周期清理过期的桶，避免 Map 无限增长（模块加载时启动一次） */
export function sweepRateLimits(now = Date.now()): number {
  let removed = 0;
  for (const [key, entry] of buckets) {
    if (now > entry.resetAt) {
      buckets.delete(key);
      removed += 1;
    }
  }
  return removed;
}

export function resetRateLimits(): void {
  buckets.clear();
}

if (typeof setInterval === 'function') {
  const timer = setInterval(() => sweepRateLimits(), 10 * 60_000);
  // 不阻止进程退出
  if (typeof timer.unref === 'function') timer.unref();
}
