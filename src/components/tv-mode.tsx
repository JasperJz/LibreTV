'use client';

import { useEffect, useSyncExternalStore } from 'react';
import { usePathname, useRouter } from 'next/navigation';
import {
  TV_MODE_CLASS,
  isTvBackKey,
  isTvOkKey,
  isTvModeActive,
  parseTvParam,
  resolveTvMode,
  setTvModeActive,
  shouldHandleArrow,
  subscribeTvMode,
} from '@/lib/tv-mode';
import { focusInitial, isEditableElement, moveFocus, type NavDir } from '@/lib/spatial-nav';
import { useAppStore } from '@/lib/store';

/** 判断当前是否处于电视模式，并把结果写到 <html class="tv-mode">；返回 null 不渲染任何东西 */
export function TvModeGate() {
  const setting = useAppStore((s) => s.tvMode);
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const override = parseTvParam(params);
    if (override) useAppStore.getState().updateSettings({ tvMode: override });
    const on = resolveTvMode(override ?? setting, {
      userAgent: navigator.userAgent,
      width: window.innerWidth,
      height: window.innerHeight,
      touchPoints: navigator.maxTouchPoints,
    });
    document.documentElement.classList.toggle(TV_MODE_CLASS, on);
    setTvModeActive(on);
  }, [setting]);
  return null;
}

export function useTvMode(): boolean {
  return useSyncExternalStore(subscribeTvMode, isTvModeActive, () => false);
}

function topDialog(): HTMLElement | null {
  const dialogs = document.querySelectorAll<HTMLElement>('[role="dialog"][aria-modal="true"]');
  return dialogs.length ? dialogs[dialogs.length - 1] : null;
}

/** 模拟按下 Esc：弹窗们都监听 Escape 关闭，返回键就能复用 */
function pressEscape(target: HTMLElement): void {
  target.dispatchEvent(
    new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', keyCode: 27, which: 27, bubbles: true, cancelable: true })
  );
}

/**
 * 遥控器 OK（DPAD_CENTER）：浏览器不会像 Enter 那样替我们触发点击，
 * 这里按元素类型补上——原生控件直接 click；role=button 的卡片走它们自己的 Enter 监听。
 */
function pressOk(target: Element): void {
  if (!(target instanceof HTMLElement)) return;
  const tag = target.tagName;
  if (tag === 'BUTTON' || tag === 'A' || tag === 'INPUT' || tag === 'SUMMARY' || tag === 'SELECT' || tag === 'VIDEO') {
    target.click();
    return;
  }
  const enter = new KeyboardEvent('keydown', {
    key: 'Enter',
    code: 'Enter',
    keyCode: 13,
    which: 13,
    bubbles: true,
    cancelable: true,
  });
  target.dispatchEvent(enter);
  if (!enter.defaultPrevented && target.getAttribute('role') === 'button') target.click();
}

/** 电视模式的全局遥控器处理：方向键移焦点、OK 确认、返回键后退 / 关弹窗、换页后自动聚焦 */
export function TvModeController() {
  const active = useTvMode();
  const pathname = usePathname();
  const router = useRouter();

  // 换页或进入电视模式后，把焦点放到页面起点（播放页自己管焦点，见 data-tv-no-autofocus）
  useEffect(() => {
    if (!active) return;
    const id = window.setTimeout(() => {
      const el = document.activeElement;
      if (topDialog()) return; // 弹窗自己会聚焦
      if (el && el !== document.body && el.isConnected && !document.querySelector('[data-tv-no-autofocus]')) {
        // 焦点还在上一页的元素上（已断开）或在本页某个输入框：不动
        if (isEditableElement(el)) return;
      }
      if (document.querySelector('[data-tv-no-autofocus]')) {
        if (el instanceof HTMLElement && el.isConnected && el !== document.body) el.blur();
        return;
      }
      focusInitial();
    }, 80);
    return () => window.clearTimeout(id);
  }, [active, pathname]);

  useEffect(() => {
    if (!active) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey) return;
      const target = e.target instanceof Element ? e.target : document.body;

      // 返回键：有弹窗先关弹窗；否则后退，没有可退的就回首页
      const backspaceOutsideInput = e.key === 'Backspace' && !isEditableElement(target);
      if (isTvBackKey(e) || backspaceOutsideInput) {
        e.preventDefault();
        e.stopPropagation();
        const dialog = topDialog();
        if (dialog) {
          pressEscape(dialog);
          return;
        }
        if (window.history.length > 1) window.history.back();
        else router.push('/');
        return;
      }

      if (isTvOkKey(e)) {
        if (isEditableElement(target)) return; // 输入框里 OK 交给浏览器（可能弹键盘）
        e.preventDefault();
        e.stopPropagation();
        pressOk(target);
        return;
      }

      if (!shouldHandleArrow(e.key, { inEditable: isEditableElement(target), inSelect: target.tagName === 'SELECT' })) {
        return;
      }
      e.preventDefault();
      const dir = e.key.slice(5).toLowerCase() as NavDir;
      const moved = moveFocus(dir);
      if (!moved && (dir === 'down' || dir === 'up')) {
        // 该方向没有可聚焦元素：整屏滚动，让下面的内容进到视口（懒加载的卡片随后即可聚焦）
        window.scrollBy({ top: (dir === 'down' ? 1 : -1) * window.innerHeight * 0.8, behavior: 'smooth' });
      }
    };
    // 冒泡阶段：组件自己处理过的（preventDefault）不重复处理；播放页在捕获阶段拦截遥控键
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [active, router]);

  // 电视模式下滚轮/方向键换页后，若之前有焦点元素已断开，清掉残留
  return null;
}

