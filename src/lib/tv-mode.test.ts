import { afterEach, describe, expect, it } from 'vitest';
import {
  detectTvMode,
  isTvBackKey,
  isTvModeActive,
  isTvOkKey,
  parseTvModeSetting,
  parseTvParam,
  resolveTvMode,
  setTvModeActive,
  shouldHandleArrow,
  subscribeTvMode,
} from './tv-mode';

const DESKTOP = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const ANDROID_PHONE =
  'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.6778.135 Mobile Safari/537.36';
const ANDROID_TV_BOX =
  'Mozilla/5.0 (Linux; Android 9; SmartTV) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

const env = (userAgent: string, width = 1280, height = 720, touchPoints = 0) => ({ userAgent, width, height, touchPoints });

describe('parseTvModeSetting / parseTvParam', () => {
  it('设置只认 on / off，其余一律 auto', () => {
    expect(parseTvModeSetting('on')).toBe('on');
    expect(parseTvModeSetting('off')).toBe('off');
    expect(parseTvModeSetting('auto')).toBe('auto');
    expect(parseTvModeSetting(undefined)).toBe('auto');
    expect(parseTvModeSetting('yes')).toBe('auto');
  });

  it('?tv=1 / on / true 开，?tv=0 / off / false 关，其它忽略', () => {
    expect(parseTvParam(new URLSearchParams('tv=1'))).toBe('on');
    expect(parseTvParam(new URLSearchParams('tv=ON'))).toBe('on');
    expect(parseTvParam(new URLSearchParams('tv=true'))).toBe('on');
    expect(parseTvParam(new URLSearchParams('tv=0'))).toBe('off');
    expect(parseTvParam(new URLSearchParams('tv=off'))).toBe('off');
    expect(parseTvParam(new URLSearchParams('tv=false'))).toBe('off');
    expect(parseTvParam(new URLSearchParams('tv=maybe'))).toBeNull();
    expect(parseTvParam(new URLSearchParams(''))).toBeNull();
  });
});

describe('detectTvMode（auto）', () => {
  it('电视 / 投影仪浏览器标识直接命中', () => {
    expect(detectTvMode(env(ANDROID_TV_BOX))).toBe(true);
    expect(detectTvMode(env('Mozilla/5.0 (Linux; Android 6.0.1) DangbeiBrowser/1.0'))).toBe(true);
    expect(detectTvMode(env('Mozilla/5.0 (Linux; Android 9) TV Bro/2.0'))).toBe(true);
    expect(detectTvMode(env('Mozilla/5.0 (Linux; Android 9) EmotnBrowser/1.0'))).toBe(true);
  });

  it('安卓手机、Windows 电脑、平板不算电视', () => {
    expect(detectTvMode(env(ANDROID_PHONE, 412, 915, 5))).toBe(false);
    expect(detectTvMode(env(DESKTOP))).toBe(false);
    // 无 Mobile 的安卓平板：有触摸就不是电视
    expect(detectTvMode(env('Mozilla/5.0 (Linux; Android 13; SM-X700) Chrome/120 Safari/537.36', 1280, 800, 10))).toBe(false);
  });

  it('安卓大屏 + 无触摸 + 屏幕够大 → 电视', () => {
    expect(detectTvMode(env('Mozilla/5.0 (Linux; Android 6.0) Chrome/74 Safari/537.36'))).toBe(true);
    // 屏幕太小（比如横屏手机投到小窗）不算
    expect(detectTvMode(env('Mozilla/5.0 (Linux; Android 6.0) Chrome/74 Safari/537.36', 800, 480))).toBe(false);
  });

  it('常开 / 常关优先于自动判断', () => {
    expect(resolveTvMode('on', env(DESKTOP))).toBe(true);
    expect(resolveTvMode('off', env(ANDROID_TV_BOX))).toBe(false);
    expect(resolveTvMode('auto', env(ANDROID_TV_BOX))).toBe(true);
  });
});

describe('遥控器按键判定', () => {
  it('返回键：GoBack / BrowserBack / 461 / 10009', () => {
    expect(isTvBackKey({ key: 'GoBack', keyCode: 0 })).toBe(true);
    expect(isTvBackKey({ key: 'BrowserBack', keyCode: 0 })).toBe(true);
    expect(isTvBackKey({ key: 'Unidentified', keyCode: 461 })).toBe(true);
    expect(isTvBackKey({ key: 'Unidentified', keyCode: 10009 })).toBe(true);
    expect(isTvBackKey({ key: 'Enter', keyCode: 13 })).toBe(false);
  });

  it('OK 键：DPAD_CENTER(23)', () => {
    expect(isTvOkKey({ key: 'Enter', keyCode: 23 })).toBe(true);
    expect(isTvOkKey({ key: 'Enter', keyCode: 13 })).toBe(false);
  });

  it('方向键接管规则：select 不接管；输入框里左右键留给光标；其余接管', () => {
    expect(shouldHandleArrow('ArrowDown', { inEditable: false, inSelect: true })).toBe(false);
    expect(shouldHandleArrow('ArrowLeft', { inEditable: true, inSelect: false })).toBe(false);
    expect(shouldHandleArrow('ArrowRight', { inEditable: true, inSelect: false })).toBe(false);
    expect(shouldHandleArrow('ArrowUp', { inEditable: true, inSelect: false })).toBe(true);
    expect(shouldHandleArrow('ArrowDown', { inEditable: false, inSelect: false })).toBe(true);
    expect(shouldHandleArrow('Enter', { inEditable: false, inSelect: false })).toBe(false);
  });
});

describe('运行时镜像', () => {
  afterEach(() => setTvModeActive(false));

  it('状态变化会通知订阅者，重复设置不通知，退订后不再通知', () => {
    let calls = 0;
    const unsubscribe = subscribeTvMode(() => {
      calls += 1;
    });
    expect(isTvModeActive()).toBe(false);
    setTvModeActive(true);
    expect(isTvModeActive()).toBe(true);
    setTvModeActive(true);
    unsubscribe();
    setTvModeActive(false);
    expect(calls).toBe(1);
  });
});
