/**
 * 方向键空间导航：按几何位置找「这个方向上最近的下一个可聚焦元素」。
 *
 * 电视 / 投影仪没有鼠标，页面上原本靠鼠标完成的「移到下一张卡片再点」要由上下左右键完成。
 * 打分规则与 W3C 空间导航规范的方向一致：
 *  - 主轴距离（沿按键方向）必须 ≥ 0（允许几像素重叠），取越小越近；
 *  - 正交轴上的错开距离乘 1.5 计入：同一行 / 同一列的元素优先于斜对角的。
 * 纯几何部分不碰 DOM，方便单测；DOM 读写集中在文件后半部分。
 */

export type NavDir = 'up' | 'down' | 'left' | 'right';

export interface Box {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export interface Candidate<T> {
  item: T;
  box: Box;
  /** 文档顺序，用于平局 */
  order: number;
}

/** 主轴允许的最大重叠像素（卡片负边距、阴影区不算「在后面」） */
const OVERLAP_TOLERANCE = 8;
/** 正交轴错开的权重 */
const ORTHOGONAL_WEIGHT = 1.5;
/** 与当前焦点框重叠超过这个比例的元素视为「同一个位置」（卡片与其内部按钮） */
const SAME_SPOT_RATIO = 0.5;

function bandsGap(a1: number, a2: number, b1: number, b2: number): number {
  return Math.max(0, Math.max(a1, b1) - Math.min(a2, b2));
}

function overlapArea(a: Box, b: Box): number {
  const w = Math.min(a.right, b.right) - Math.max(a.left, b.left);
  const h = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
  return w > 0 && h > 0 ? w * h : 0;
}

function area(b: Box): number {
  return Math.max(0, b.right - b.left) * Math.max(0, b.bottom - b.top);
}

/** 给定候选与当前焦点框，返回该方向上最优的一个；没有返回 null */
export function pickNext<T>(candidates: Candidate<T>[], from: Box, dir: NavDir): Candidate<T> | null {
  let best: Candidate<T> | null = null;
  let bestScore = Infinity;
  let bestCenterDist = Infinity;
  for (const c of candidates) {
    const b = c.box;
    // 与焦点几乎重合的（外层卡片 / 内层按钮）不算目标
    const smaller = Math.min(area(from), area(b)) || 1;
    if (overlapArea(from, b) / smaller > SAME_SPOT_RATIO) continue;

    let primary: number;
    let secondary: number;
    // 左右移动时，正交轴是纵向（比上下错开多少）；上下移动时正交轴是横向
    if (dir === 'right') {
      primary = b.left - from.right;
      if (primary < -OVERLAP_TOLERANCE) continue;
      secondary = bandsGap(from.top, from.bottom, b.top, b.bottom);
    } else if (dir === 'left') {
      primary = from.left - b.right;
      if (primary < -OVERLAP_TOLERANCE) continue;
      secondary = bandsGap(from.top, from.bottom, b.top, b.bottom);
    } else if (dir === 'down') {
      primary = b.top - from.bottom;
      if (primary < -OVERLAP_TOLERANCE) continue;
      secondary = bandsGap(from.left, from.right, b.left, b.right);
    } else {
      primary = from.top - b.bottom;
      if (primary < -OVERLAP_TOLERANCE) continue;
      secondary = bandsGap(from.left, from.right, b.left, b.right);
    }
    const score = Math.max(0, primary) + secondary * ORTHOGONAL_WEIGHT;
    // 分数相同（比如正上方横跨两个按钮）时，取中心离焦点中心更近的那个；再相同取文档顺序靠前的
    const centerDist =
      dir === 'left' || dir === 'right'
        ? Math.abs((b.top + b.bottom) / 2 - (from.top + from.bottom) / 2)
        : Math.abs((b.left + b.right) / 2 - (from.left + from.right) / 2);
    const tieScore = Math.abs(score - bestScore) <= 1e-6;
    const tieCenter = Math.abs(centerDist - bestCenterDist) <= 1e-6;
    const wins =
      score < bestScore - 1e-6 ||
      (tieScore && centerDist < bestCenterDist - 1e-6) ||
      (tieScore && tieCenter && (!best || c.order < best.order));
    if (wins) {
      bestScore = score;
      bestCenterDist = centerDist;
      best = c;
    }
  }
  return best;
}

/** 视口内（或离视口最近）的第一个候选，用于「进页面自动聚焦」 */
export function pickFirst<T>(candidates: Candidate<T>[], viewport: Box, prefer?: (item: T) => boolean): Candidate<T> | null {
  const visible = candidates.filter((c) => overlapArea(c.box, viewport) > 0);
  if (prefer) {
    const preferred = visible.find((c) => prefer(c.item));
    if (preferred) return preferred;
  }
  if (visible.length) {
    // 最靠左上角的（阅读起点）
    return visible.reduce((a, b) => (b.box.top + b.box.left < a.box.top + a.box.left ? b : a));
  }
  // 视口里没有可聚焦元素（比如整屏是图）：取离视口最近的
  let best: Candidate<T> | null = null;
  let bestDist = Infinity;
  for (const c of candidates) {
    const dy = c.box.top > viewport.bottom ? c.box.top - viewport.bottom : c.box.bottom < viewport.top ? viewport.top - c.box.bottom : 0;
    const dx = c.box.left > viewport.right ? c.box.left - viewport.right : c.box.right < viewport.left ? viewport.left - c.box.right : 0;
    const d = dy + dx;
    if (d < bestDist) {
      bestDist = d;
      best = c;
    }
  }
  return best;
}

// ———————————— DOM 部分 ————————————

export const FOCUSABLE_SELECTOR = [
  'a[href]',
  'button',
  'input',
  'select',
  'textarea',
  '[tabindex]',
  '[role="button"]',
  'video',
  'summary',
].join(',');

const EDITABLE_TYPES = new Set(['text', 'search', 'url', 'tel', 'email', 'password', 'number']);

/** 元素当前是否真能拿到焦点（禁用、隐藏、sr-only 的都不算） */
export function isFocusableElement(el: Element): el is HTMLElement {
  if (!(el instanceof HTMLElement)) return false;
  const html = el as HTMLInputElement;
  if (html.disabled) return false;
  if (el.tabIndex < 0) return false;
  if (html.type === 'hidden') return false;
  if (el.getAttribute('aria-disabled') === 'true') return false;
  if (el.closest('[inert]')) return false;
  // 图标按钮的 aria-label 元素等：aria-hidden 的子树不可聚焦
  if (el.closest('[aria-hidden="true"]')) return false;
  return true;
}

export function isEditableElement(el: Element | null): el is HTMLElement {
  if (!el) return false;
  const tag = el.tagName;
  if (tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (tag === 'INPUT') {
    const input = el as HTMLInputElement;
    if (input.readOnly || input.disabled) return false;
    return EDITABLE_TYPES.has((input.type || 'text').toLowerCase());
  }
  return (el as HTMLElement).isContentEditable === true;
}

export function toBox(el: Element): Box {
  const r = el.getBoundingClientRect();
  return { left: r.left, top: r.top, right: r.right, bottom: r.bottom };
}

export function hasVisibleBox(box: Box): boolean {
  return box.right - box.left >= 4 && box.bottom - box.top >= 4;
}

/** 收集 root 下所有可聚焦、可见的元素（不含 computed visibility:hidden 的） */
export function collectFocusable(root: ParentNode = document): HTMLElement[] {
  const out: HTMLElement[] = [];
  for (const el of root.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)) {
    if (!isFocusableElement(el)) continue;
    const box = toBox(el);
    if (!hasVisibleBox(box)) continue;
    const style = getComputedStyle(el);
    if (style.visibility === 'hidden' || style.display === 'none') continue;
    out.push(el);
  }
  return out;
}

/** 只在某个容器里找（比如弹窗内），避免焦点跑到遮罩后面 */
export function focusScope(): ParentNode {
  // 最上层弹窗优先：焦点不该跑到遮罩后面的页面上
  const dialogs = document.querySelectorAll<HTMLElement>('[role="dialog"][aria-modal="true"]');
  return dialogs.length ? dialogs[dialogs.length - 1] : document;
}

function focusAndScroll(el: HTMLElement): void {
  el.focus({ preventScroll: true });
  el.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'smooth' });
}

/**
 * 把焦点移到 dir 方向上的下一个可聚焦元素。返回拿到焦点的元素；该方向没有目标返回 null。
 * 当前没有焦点时，聚焦视口内第一个可聚焦元素。
 */
export function moveFocus(dir: NavDir, opts: { root?: ParentNode; active?: Element | null } = {}): HTMLElement | null {
  const root = opts.root ?? focusScope();
  const active = opts.active === undefined ? document.activeElement : opts.active;
  const cands: Candidate<HTMLElement>[] = collectFocusable(root).map((el, i) => ({ item: el, box: toBox(el), order: i }));
  if (!cands.length) return null;

  if (!(active instanceof HTMLElement) || active === document.body || !cands.some((c) => c.item === active)) {
    const viewport: Box = { left: 0, top: 0, right: window.innerWidth, bottom: window.innerHeight };
    const first = pickFirst(cands, viewport, (el) => el.hasAttribute('data-tv-autofocus'));
    if (!first) return null;
    focusAndScroll(first.item);
    return first.item;
  }

  const next = pickNext(cands.filter((c) => c.item !== active), toBox(active), dir);
  if (!next) return null;
  focusAndScroll(next.item);
  return next.item;
}

/** 聚焦指定容器（或全文）里第一个可聚焦元素，优先 data-tv-autofocus */
export function focusInitial(root: ParentNode = focusScope()): HTMLElement | null {
  const cands: Candidate<HTMLElement>[] = collectFocusable(root).map((el, i) => ({ item: el, box: toBox(el), order: i }));
  const viewport: Box = { left: 0, top: 0, right: window.innerWidth, bottom: window.innerHeight };
  const first = pickFirst(cands, viewport, (el) => el.hasAttribute('data-tv-autofocus'));
  if (!first) return null;
  focusAndScroll(first.item);
  return first.item;
}
