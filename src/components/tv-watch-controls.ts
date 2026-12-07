'use client';

/**
 * 播放页的电视 / 遥控逻辑（与页面 JSX 解耦，方便单测按键映射）：
 * - 遥控器按键（捕获阶段，先于 player-shell 自带快捷键）：
 *   ←/→ 快退快进 10 秒；↑/↓ 呼出遥控菜单；OK / 空格 / MediaPlayPause 播放暂停；
 *   焦点落在按钮、输入框、剧集格子上时不抢方向键（交给空间导航）；
 * - 每 2 秒向 TvRemoteHost 广播一次播放状态（手机遥控页显示进度用）；
 * - 执行手机发来的 RemoteCommand（libretv:remote-command）。
 */
import { useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { isEditableElement } from '@/lib/spatial-nav';
import { REMOTE_STATE_INTERVAL_MS, type RemoteCommand, type RemotePlayerState } from '@/lib/remote-protocol';
import { resolveTvWatchKey } from '@/lib/tv-watch-keys';
import { publishPlayerState, REMOTE_COMMAND_EVENT } from './tv-remote-host';
import type { PlayerSkipApi } from './player-shell';

const INTERACTIVE_SELECTOR = 'button, a[href], input, select, textarea, summary, video, [role="button"], [role="tab"], [role="radio"], [role="switch"]';

export function useTvWatchControls({
  enabled,
  playerApiRef,
  title,
  index,
  count,
  needAuth,
  onPrev,
  onNext,
  onEpisode,
  onExit,
}: {
  enabled: boolean;
  playerApiRef: RefObject<PlayerSkipApi | null>;
  title: string;
  index: number;
  count: number;
  needAuth: boolean;
  onPrev: () => void;
  onNext: () => void;
  onEpisode: (index: number) => void;
  onExit: () => void;
}): { menuOpen: boolean; setMenuOpen: (open: boolean) => void } {
  const [menuOpen, setMenuOpen] = useState(false);
  // 回调放进 ref，监听器只绑定一次
  const handlers = useRef({ onPrev, onNext, onEpisode, onExit });
  handlers.current = { onPrev, onNext, onEpisode, onExit };

  const snapshot = usePlayerSnapshot(playerApiRef);

  useEffect(() => {
    if (!enabled) return;
    const publish = () => {
      publishPlayerState(snapshot(`${window.location.pathname}${window.location.search}`, title, index, count, needAuth));
    };
    publish();
    const timer = setInterval(publish, REMOTE_STATE_INTERVAL_MS);
    return () => clearInterval(timer);
  }, [enabled, snapshot, title, index, count, needAuth]);

  useEffect(() => {
    if (!enabled) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey) return;
      const target = e.target instanceof HTMLElement ? e.target : document.body;
      const action = resolveTvWatchKey(e.key, {
        hasDialog: Boolean(document.querySelector('[role="dialog"][aria-modal="true"]')),
        targetInteractive: Boolean(target.closest(INTERACTIVE_SELECTOR)),
        targetEditable: isEditableElement(target),
      });
      if (action.type === 'ignore') return;
      e.preventDefault();
      e.stopPropagation();
      if (action.type === 'seek') {
        const api = playerApiRef.current;
        if (api) api.seek(api.getCurrentTime() + action.delta);
      } else if (action.type === 'toggle') {
        const api = playerApiRef.current;
        if (!api) return;
        if (api.isPaused()) void api.play();
        else api.pause();
      } else {
        setMenuOpen(true);
      }
    };
    document.addEventListener('keydown', onKey, true);
    return () => document.removeEventListener('keydown', onKey, true);
  }, [enabled, playerApiRef]);

  useEffect(() => {
    if (!enabled) return;
    const onCommand = (ev: Event) => {
      const cmd = (ev as CustomEvent<RemoteCommand>).detail;
      if (!cmd || typeof cmd !== 'object' || typeof cmd.name !== 'string') return;
      const api = playerApiRef.current;
      switch (cmd.name) {
        case 'toggle':
          if (!api) return;
          if (api.isPaused()) void api.play();
          else api.pause();
          break;
        case 'play':
          void api?.play();
          break;
        case 'pause':
          api?.pause();
          break;
        case 'seek':
          if (api) api.seek(api.getCurrentTime() + cmd.delta);
          break;
        case 'seekTo':
          api?.seek(cmd.seconds);
          break;
        case 'prev':
          handlers.current.onPrev();
          break;
        case 'next':
          handlers.current.onNext();
          break;
        case 'episode':
          handlers.current.onEpisode(cmd.index);
          break;
        case 'exit':
          handlers.current.onExit();
          break;
        default:
          break;
      }
    };
    window.addEventListener(REMOTE_COMMAND_EVENT, onCommand);
    return () => window.removeEventListener(REMOTE_COMMAND_EVENT, onCommand);
  }, [enabled, playerApiRef]);

  return useMemo(() => ({ menuOpen, setMenuOpen }), [menuOpen]);
}

function usePlayerSnapshot(playerApiRef: RefObject<PlayerSkipApi | null>) {
  return useRef((route: string, title: string, index: number, count: number, needAuth: boolean): RemotePlayerState => {
    const api = playerApiRef.current;
    let time = 0;
    let duration = 0;
    let playing = false;
    if (api) {
      try {
        time = api.getCurrentTime() || 0;
        duration = api.getDuration() || 0;
        playing = !api.isPaused();
      } catch {
        // 播放器正在切换源 / 卸载时读取会抛错，按 0 处理
      }
    }
    return { route, title, index, count, playing, time, duration, needAuth, updatedAt: Date.now() };
  }).current;
}
