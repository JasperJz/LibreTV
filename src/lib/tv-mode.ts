/**
 * 电视模式（遥控器操作）的状态判定。
 *
 * 判定来源按优先级：
 * 1. 设置里的显式开关（自动 / 常开 / 常关），持久化在 localStorage；
 * 2. URL 参数 ?tv=1 / ?tv=0 —— 投影仪浏览器地址栏输一次即可，会写回设置；
 * 3. 「自动」时看 UA（SmartTV / Android TV / 当贝等），
 *    再用一条软启发式兜底：Android 且不带 Mobile、没有触摸点、屏幕够宽 → 当电视。
 *
 * 这里只放纯逻辑，方便单测；DOM 相关的读写集中在文件末尾的小工具里。
 */

export type TvModeSetting = 'auto' | 'on' | 'off';

export const TV_MODE_STORAGE_KEY = 'libretv-tv-mode';
export const TV_MODE_CLASS = 'tv-mode';

/** 遥控器按键：各电视浏览器上报的键码并不统一，这里只收集有公开出处的那几个 */
export const TV_KEY = {
  /** LG webOS / 三星 Tizen 遥控器返回键 */
  BACK_461: 461,
  /** 三星 Tizen 部分机型返回键 */
  BACK_10009: 10009,
  /** Android TV 遥控器 OK（DPAD_CENTER），部分浏览器不发 Enter 只发它 */
  OK_23: 23,
} as const;

/** 明确报出电视 / 盒子身份的 UA 片段 */
const TV_UA_RE =
  /(\bsmart-?tv\b|hbbtv|netcast|viera|web0s|tizen|android\s?tv|googletv|\bcrkey\b|\baft[tmks]\b|appletv|\btv\s?os\b|\broku\b|dangbei|当贝|\bmitv\b|letv|heytv|vidaa|\bxiaomi[-_ ]?tv\b|emotn|tv\s?bro|openbrowser|skytv|\bnettv\b)/i;

export interface TvDetectEnv {
  userAgent: string;
  width: number;
  height: number;
  /** navigator.maxTouchPoints */
  touchPoints: number;
}

export function parseTvModeSetting(value: unknown): TvModeSetting {
  return value === 'on' || value === 'off' ? value : 'auto';
}

/** 自动模式下的电视判定 */
export function detectTvMode(env: TvDetectEnv): boolean {
  if (TV_UA_RE.test(env.userAgent)) return true;
  // 安卓手机的 UA 一律带 "Mobile"；平板 / 盒子 / 投影不带。再要求无触摸、屏幕够大
  if (!/Android/i.test(env.userAgent)) return false;
  if (/Mobile/i.test(env.userAgent)) return false;
  if (env.touchPoints > 0) return false;
  const short = Math.min(env.width, env.height);
  const long = Math.max(env.width, env.height);
  return short >= 540 && long >= 960;
}

export function resolveTvMode(setting: TvModeSetting, env: TvDetectEnv): boolean {
  if (setting === 'on') return true;
  if (setting === 'off') return false;
  return detectTvMode(env);
}

/** 解析 ?tv=1 / ?tv=on / ?tv=0 / ?tv=off；没有或看不懂返回 null */
export function parseTvParam(params: URLSearchParams): TvModeSetting | null {
  const raw = (params.get('tv') || '').trim().toLowerCase();
  if (!raw) return null;
  if (raw === '1' || raw === 'on' || raw === 'true') return 'on';
  if (raw === '0' || raw === 'off' || raw === 'false') return 'off';
  return null;
}

// —— 运行时状态（客户端）：html 上的 tv-mode 类就是唯一事实，这里做一层可订阅的镜像 ——

let active = false;
const listeners = new Set<() => void>();

export function setTvModeActive(next: boolean): void {
  if (next === active) return;
  active = next;
  listeners.forEach((fn) => fn());
}

export function isTvModeActive(): boolean {
  return active;
}

export function subscribeTvMode(fn: () => void): () => void {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

/** 是否遥控器返回键 */
export function isTvBackKey(e: Pick<KeyboardEvent, 'key' | 'keyCode'>): boolean {
  return (
    e.key === 'GoBack' ||
    e.key === 'BrowserBack' ||
    e.keyCode === TV_KEY.BACK_461 ||
    e.keyCode === TV_KEY.BACK_10009
  );
}

/** 是否遥控器 OK 键（DPAD_CENTER） */
export function isTvOkKey(e: Pick<KeyboardEvent, 'key' | 'keyCode'>): boolean {
  return e.keyCode === TV_KEY.OK_23;
}

export interface TvKeyContext {
  /** 事件目标是否在可编辑文本框里（密码框、搜索框、textarea） */
  inEditable: boolean;
  /** 事件目标是否在 <select> 里：上下键是原生改选项，不接管 */
  inSelect: boolean;
}

/**
 * 电视模式下这个方向键该不该由全局导航接管。
 * 文本框里的左右键是移动光标，留着；上下键继续用来跳焦点（遥控器输入时也方便跳出）。
 */
export function shouldHandleArrow(
  key: string,
  ctx: TvKeyContext
): boolean {
  if (!key.startsWith('Arrow')) return false;
  if (ctx.inSelect) return false;
  if (ctx.inEditable && (key === 'ArrowLeft' || key === 'ArrowRight')) return false;
  return true;
}
