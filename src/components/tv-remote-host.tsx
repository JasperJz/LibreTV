'use client';

/**
 * 电视端遥控配对的连接与状态。
 * - 只在电视模式下工作：进入电视模式即建房间、连 SSE，断线自动重建；
 * - 电视登录面板 / 播放菜单 / 设置里都从这里读房间码画二维码；
 * - 转发手机消息：play → 站内跳转，cmd → CustomEvent 给播放页，state → 回复播放状态；
 * - 收到登录票据 → 换会话 cookie → 派发 libretv:auth-granted（AuthProvider 复用登录成功流程）。
 */
import { useCallback, useEffect, useRef } from 'react';
import { create } from 'zustand';
import { useRouter } from 'next/navigation';
import { useAuth } from './auth';
import { isSafeRemotePath, REMOTE_STATE_INTERVAL_MS, type RemotePlayerState } from '@/lib/remote-protocol';
import { RemoteConnection, remoteApi } from '@/lib/remote-client';
import { useTvMode } from './tv-mode';

export type TvRemoteStatus = 'off' | 'connecting' | 'online' | 'error';

interface TvRemoteStore {
  status: TvRemoteStatus;
  /** 6 位房间码；未建好为空 */
  code: string;
  error: string;
  /** 手机 / 电脑遥控端是否在线 */
  peerOnline: boolean;
  set: (patch: Partial<Omit<TvRemoteStore, 'set'>>) => void;
}

export const useTvRemoteStore = create<TvRemoteStore>((set) => ({
  status: 'off',
  code: '',
  error: '',
  peerOnline: false,
  set: (patch) => set(patch),
}));

/** 遥控页地址：手机扫码直接打开；#后面带房间码免输入 */
export function remotePageUrl(code: string, origin: string): string {
  return `${origin}/remote#${code}`;
}

/** 播放页广播的状态在这里缓存一份，手机问的时候能立刻回答 */
let lastState: RemotePlayerState | null = null;

export function publishPlayerState(state: RemotePlayerState): void {
  lastState = state;
}

/** 手机端让电视执行的命令（播放页监听） */
export const REMOTE_COMMAND_EVENT = 'libretv:remote-command';

function reconnectionDelay(attempt: number): number {
  return Math.min(30_000, 1000 * 2 ** Math.min(attempt, 5));
}

export function TvRemoteHost() {
  const active = useTvMode();
  const router = useRouter();
  const { checked, verified } = useAuth();
  const store = useTvRemoteStore;
  const connRef = useRef<RemoteConnection | null>(null);
  const stateTimer = useRef<ReturnType<typeof setInterval> | null>(null);
  // needAuth 跟着 AuthProvider 变，但不想因为它们变化而重建连接 → 用 ref 带入
  const authRef = useRef({ checked, verified });
  authRef.current = { checked, verified };

  const currentState = useCallback((): RemotePlayerState => {
    const base = lastState;
    return {
      route: base?.route ?? `${window.location.pathname}${window.location.search}`,
      title: base?.title ?? '',
      index: base?.index ?? 0,
      count: base?.count ?? 0,
      playing: base?.playing ?? false,
      time: base?.time ?? 0,
      duration: base?.duration ?? 0,
      needAuth: authRef.current.checked && !authRef.current.verified,
      updatedAt: Date.now(),
    };
  }, []);

  useEffect(() => {
    if (!active) return;
    let cancelled = false;
    let attempt = 0;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;

    const sendState = async () => {
      const conn = connRef.current;
      if (!conn || !useTvRemoteStore.getState().peerOnline) return;
      await conn.send({ type: 'state', state: currentState() });
    };

    const connect = async () => {
      store.getState().set({ status: 'connecting', error: '' });
      let token: string;
      let code: string;
      try {
        const room = await remoteApi.createRoom();
        token = room.token;
        code = room.code;
      } catch (err) {
        if (cancelled) return;
        store.getState().set({ status: 'error', error: err instanceof Error ? err.message : '建房失败' });
        retryTimer = setTimeout(connect, reconnectionDelay(attempt += 1));
        return;
      }
      if (cancelled) return;
      attempt = 0;
      store.getState().set({ code, peerOnline: false });
      const conn = new RemoteConnection(token);
      connRef.current = conn;
      conn.onStatus = (status) => {
        if (cancelled) return;
        if (status === 'open') {
          store.getState().set({ status: 'online', error: '' });
          void sendState();
        } else if (status === 'connecting') {
          store.getState().set({ status: 'connecting' });
        } else if (status === 'closed') {
          // 令牌 / 房间已失效（比如服务重启后内存房间没了）：重建房间，换新房间码
          conn.close();
          store.getState().set({ status: 'connecting', peerOnline: false });
          retryTimer = setTimeout(connect, reconnectionDelay(attempt += 1));
        } else {
          store.getState().set({ status: 'error', error: '连接中断，正在重连' });
        }
      };
      conn.onEvent = (event) => {
        if (cancelled) return;
        switch (event.type) {
          case 'presence':
            store.getState().set({ peerOnline: event.peerOnline });
            // 手机刚连上：不等 3 秒的定时器，马上把当前播放状态推过去
            if (event.peerOnline) void sendState();
            break;
          case 'message': {
            const { message } = event.envelope;
            if (message.type === 'play') {
              if (isSafeRemotePath(message.path)) router.push(message.path);
            } else if (message.type === 'cmd') {
              window.dispatchEvent(new CustomEvent(REMOTE_COMMAND_EVENT, { detail: message.cmd }));
            } else if (message.type === 'req') {
              void sendState();
            } else if (message.type === 'auth-result') {
              /* 只有电视端会收到票据；这里是遥控端回执，无需处理 */
            }
            break;
          }
          case 'auth':
            void (async () => {
              try {
                const res = await fetch('/api/auth/ticket', {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({ code, ticket: event.ticket }),
                  cache: 'no-store',
                });
                const ok = res.ok;
                if (ok) {
                  // AuthProvider 监听这个事件，走与密码登录相同的收尾（刷新查询、同步预置）
                  window.dispatchEvent(new CustomEvent('libretv:auth-granted'));
                  // 登录状态要等 AuthProvider 重新取一次 status 才更新：稍后再推一次，手机上的「授权」按钮能马上收起
                  setTimeout(() => void sendState(), 1500);
                }
                await conn.send({ type: 'auth-result', ok });
              } catch {
                await conn.send({ type: 'auth-result', ok: false });
              }
            })();
            break;
          case 'hello':
            store.getState().set({ peerOnline: event.peerOnline });
            if (event.peerOnline) void sendState();
            break;
          case 'error':
            store.getState().set({ error: event.message });
            break;
          default:
            break;
        }
      };
      conn.start();
    };

    void connect();
    stateTimer.current = setInterval(() => {
      void sendState();
    }, REMOTE_STATE_INTERVAL_MS);

    return () => {
      cancelled = true;
      if (retryTimer) clearTimeout(retryTimer);
      if (stateTimer.current) clearInterval(stateTimer.current);
      connRef.current?.close();
      connRef.current = null;
      lastState = null;
      store.getState().set({ status: 'off', code: '', peerOnline: false, error: '' });
    };
  }, [active, currentState, router, store]);

  return null;
}
