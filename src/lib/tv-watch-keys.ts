/**
 * 播放页遥控器按键 → 动作的纯映射（与 DOM 解耦，便于单测）。
 * - ←/→ 快退快进；↑/↓ 呼出遥控菜单；OK / 空格 / MediaPlayPause / k 播放暂停
 * - 有弹窗打开时不处理（弹窗自己管按键）
 * - 焦点在可编辑元素里时不处理（遥控器在输密码）
 * - 焦点在按钮 / 剧集格子上时，←/→ 与 OK 交给它（空间导航移动焦点、OK 等于点击）
 */

/** 遥控器 ←/→ 一次快退 / 快进的秒数 */
export const TV_SEEK_SECONDS = 10;

export type TvWatchKeyAction =
  | { type: 'seek'; delta: number }
  | { type: 'toggle' }
  | { type: 'menu' }
  | { type: 'ignore' };

export function resolveTvWatchKey(
  key: string,
  opts: { hasDialog: boolean; targetInteractive: boolean; targetEditable: boolean }
): TvWatchKeyAction {
  if (opts.hasDialog) return { type: 'ignore' };
  if (opts.targetEditable) return { type: 'ignore' };
  switch (key) {
    case 'ArrowLeft':
    case 'ArrowRight':
      // 焦点在按钮 / 剧集格子上时，方向键用来移动焦点
      return opts.targetInteractive
        ? { type: 'ignore' }
        : { type: 'seek', delta: key === 'ArrowRight' ? TV_SEEK_SECONDS : -TV_SEEK_SECONDS };
    case 'ArrowUp':
    case 'ArrowDown':
      return { type: 'menu' };
    case 'Enter':
    case ' ':
    case 'MediaPlayPause':
    case 'k':
      return opts.targetInteractive ? { type: 'ignore' } : { type: 'toggle' };
    default:
      return { type: 'ignore' };
  }
}
