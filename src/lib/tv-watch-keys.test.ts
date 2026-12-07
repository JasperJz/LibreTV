import { describe, expect, it } from 'vitest';
import { resolveTvWatchKey, TV_SEEK_SECONDS } from './tv-watch-keys';

const plain = { hasDialog: false, targetInteractive: false, targetEditable: false };
const onButton = { ...plain, targetInteractive: true };

describe('resolveTvWatchKey：播放页遥控器按键', () => {
  it('←/→ 快退快进固定秒数', () => {
    expect(resolveTvWatchKey('ArrowRight', plain)).toEqual({ type: 'seek', delta: TV_SEEK_SECONDS });
    expect(resolveTvWatchKey('ArrowLeft', plain)).toEqual({ type: 'seek', delta: -TV_SEEK_SECONDS });
    expect(TV_SEEK_SECONDS).toBe(10);
  });

  it('↑/↓ 呼出遥控菜单（焦点在按钮上时也一样）', () => {
    expect(resolveTvWatchKey('ArrowUp', plain)).toEqual({ type: 'menu' });
    expect(resolveTvWatchKey('ArrowDown', onButton)).toEqual({ type: 'menu' });
  });

  it('OK / 空格 / MediaPlayPause / k 切播放暂停', () => {
    for (const key of ['Enter', ' ', 'MediaPlayPause', 'k']) {
      expect(resolveTvWatchKey(key, plain)).toEqual({ type: 'toggle' });
    }
  });

  it('焦点在按钮 / 剧集格子上：方向键与 OK 留给它（空间导航 + 点击）', () => {
    expect(resolveTvWatchKey('ArrowRight', onButton)).toEqual({ type: 'ignore' });
    expect(resolveTvWatchKey('Enter', onButton)).toEqual({ type: 'ignore' });
    expect(resolveTvWatchKey(' ', onButton)).toEqual({ type: 'ignore' });
  });

  it('有弹窗打开时不处理；焦点在输入框里时不处理（遥控器在输密码）', () => {
    expect(resolveTvWatchKey('ArrowRight', { ...plain, hasDialog: true })).toEqual({ type: 'ignore' });
    expect(resolveTvWatchKey('Enter', { ...plain, hasDialog: true })).toEqual({ type: 'ignore' });
    expect(resolveTvWatchKey('ArrowUp', { ...plain, targetEditable: true })).toEqual({ type: 'ignore' });
    expect(resolveTvWatchKey('MediaPlayPause', { ...plain, targetEditable: true })).toEqual({ type: 'ignore' });
  });

  it('其它键不处理', () => {
    expect(resolveTvWatchKey('Backspace', plain)).toEqual({ type: 'ignore' });
    expect(resolveTvWatchKey('Escape', plain)).toEqual({ type: 'ignore' });
    expect(resolveTvWatchKey('f', plain)).toEqual({ type: 'ignore' });
  });
});
