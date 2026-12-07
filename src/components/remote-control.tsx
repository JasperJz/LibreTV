'use client';

/**
 * 手机 / 电脑上的遥控页（/remote）：
 * 输入电视上显示的 6 位配对码 → 连接 → 搜片「在电视播放」→ 播放控制 / 选集 / 授权电视登录。
 * 需要本机已登录（搜索接口和加入房间都要登录）；登录状态是手机自己的，不会传给电视，
 * 电视登录只通过「授权电视登录」拿一张 120 秒单次票据。
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { useAuth } from './auth';
import { Icon } from './icon';
import { aggregateResults, type AggregatedGroup } from './video-card';
import { useQuerySources } from './use-query-sources';
import { useToast } from './toast';
import { RemoteConnection, remoteApi, type RemoteConnStatus } from '@/lib/remote-client';
import { isRemotePlayerState, type RemoteCommand, type RemotePlayerState } from '@/lib/remote-protocol';
import { api } from '@/lib/client-api';
import { resolveSource, useAppStore } from '@/lib/store';
import { buildWatchUrl, cn, formatTime } from '@/lib/utils';
import type { SearchResultItem, VideoDetail } from '@/lib/types';

const CODE_KEY = 'libretv-remote-code';

function normalizeCode(input: string): string {
  return input.replace(/\D/g, '').slice(0, 6);
}

export function RemoteControl() {
  const { checked, verified, openLogin } = useAuth();
  const { querySources, yellowFilter, hasAnySource } = useQuerySources();
  const { toast } = useToast();

  const [code, setCode] = useState('');
  const [joining, setJoining] = useState(false);
  const [conn, setConn] = useState<RemoteConnection | null>(null);
  const [status, setStatus] = useState<RemoteConnStatus>('idle');
  const [tvOnline, setTvOnline] = useState(false);
  const [tvState, setTvState] = useState<RemotePlayerState | null>(null);
  const [authBusy, setAuthBusy] = useState(false);

  // 搜索与选集
  const [wd, setWd] = useState('');
  const [searching, setSearching] = useState(false);
  const [groups, setGroups] = useState<AggregatedGroup[]>([]);
  const [expanded, setExpanded] = useState<string | null>(null);
  const [picked, setPicked] = useState<SearchResultItem | null>(null);
  const [detail, setDetail] = useState<VideoDetail | null>(null);
  const [loadingDetail, setLoadingDetail] = useState(false);

  const searchSeq = useRef(0);
  const [dragTime, setDragTime] = useState<number | null>(null);

  const connect = useCallback(
    async (roomCode: string) => {
      setJoining(true);
      try {
        const { token } = await remoteApi.join(roomCode);
        const next = new RemoteConnection(token);
        next.onStatus = (s) => {
          setStatus(s);
          if (s === 'closed') {
            setTvOnline(false);
            toast('连接已断开，请重新输入配对码', 'error');
          }
        };
        next.onEvent = (event) => {
          if (event.type === 'hello') setTvOnline(event.peerOnline);
          else if (event.type === 'presence') setTvOnline(event.peerOnline);
          else if (event.type === 'error') toast(event.message, 'error');
          else if (event.type === 'message') {
            const { message } = event.envelope;
            if (message.type === 'state' && isRemotePlayerState(message.state)) {
              setTvState(message.state);
            } else if (message.type === 'auth-result') {
              setAuthBusy(false);
              toast(message.ok ? '电视已登录' : '电视登录失败，请重试', message.ok ? 'success' : 'error');
            }
          }
        };
        next.start();
        conn?.close();
        setConn(next);
        try {
          sessionStorage.setItem(CODE_KEY, roomCode);
        } catch {
          // 隐私模式下存不了就算了
        }
        setTvState(null);
      } catch (err) {
        toast(err instanceof Error ? err.message : '加入失败', 'error');
      } finally {
        setJoining(false);
      }
    },
    [conn, toast]
  );

  // 刷新后自动用上次的配对码重连；也支持 /remote#123456 直接带码
  useEffect(() => {
    const fromHash = normalizeCode(window.location.hash.slice(1));
    let saved = '';
    try {
      saved = sessionStorage.getItem(CODE_KEY) || '';
    } catch {
      saved = '';
    }
    const initial = fromHash || saved;
    if (initial) {
      setCode(initial);
      if (fromHash) window.history.replaceState(null, '', window.location.pathname);
    }
  }, []);

  useEffect(() => {
    if (checked && verified && code.length === 6 && !conn && !joining) void connect(code);
  }, [checked, verified, code, conn, joining, connect]);

  useEffect(() => () => conn?.close(), [conn]);

  const sendCmd = useCallback(
    (cmd: RemoteCommand) => {
      if (!conn) return;
      void conn.send({ type: 'cmd', cmd }).then((r) => {
        if (r.delivered === 0) toast('电视不在线，请确认投影仪上的页面开着', 'error');
      });
    },
    [conn, toast]
  );

  const runSearch = useCallback(async () => {
    const q = wd.trim();
    if (!q || searching) return;
    setSearching(true);
    const seq = ++searchSeq.current;
    try {
      const res = await api.search(q, querySources, yellowFilter);
      if (seq !== searchSeq.current) return;
      setGroups(aggregateResults(res.list));
      setExpanded(null);
      setPicked(null);
      setDetail(null);
    } catch (err) {
      toast(err instanceof Error ? err.message : '搜索失败', 'error');
    } finally {
      setSearching(false);
    }
  }, [wd, searching, querySources, yellowFilter, toast]);

  const pick = useCallback(
    async (item: SearchResultItem) => {
      setPicked(item);
      setDetail(null);
      setLoadingDetail(true);
      try {
        const source = resolveSource(useAppStore.getState(), item.sourceKey, { url: item.sourceUrl });
        if (!source) throw new Error('点播源不存在');
        const d = await api.detail(item.vodId, source);
        setDetail(d);
      } catch (err) {
        toast(err instanceof Error ? err.message : '详情加载失败', 'error');
      } finally {
        setLoadingDetail(false);
      }
    },
    [toast]
  );

  const playOnTv = useCallback(
    (index: number) => {
      if (!picked || !conn) return;
      const path = buildWatchUrl({
        sourceKey: picked.sourceKey,
        vodId: picked.vodId,
        index,
        title: picked.name,
        sourceUrl: picked.sourceUrl,
      });
      void conn.send({ type: 'play', path, title: picked.name }).then((r) => {
        if (r.delivered === 0) toast('电视不在线，请确认投影仪上的页面开着', 'error');
        else {
          toast(`已让电视播放「${picked.name}」${detail && detail.episodes.length > 1 ? ` 第 ${index + 1} 集` : ''}`, 'success');
          setPicked(null);
          setDetail(null);
        }
      });
    },
    [picked, conn, detail, toast]
  );

  const authorizeTv = useCallback(async () => {
    if (!conn || authBusy) return;
    setAuthBusy(true);
    const r = await conn.send({ type: 'auth' });
    if (!r.delivered) {
      setAuthBusy(false);
      toast(r.error || '电视不在线', 'error');
    }
    // 成功路径等电视回 auth-result 再复位
    setTimeout(() => setAuthBusy(false), 15_000);
  }, [conn, authBusy, toast]);

  const connected = status === 'open' || status === 'connecting';
  const onWatchPage = Boolean(tvState && tvState.route.startsWith('/watch'));
  const duration = tvState?.duration ?? 0;
  const time = dragTime ?? tvState?.time ?? 0;

  return (
    <div className="min-h-screen bg-page text-content">
      <main className="max-w-lg mx-auto px-4 py-5 space-y-5">
        <header className="flex items-center gap-3">
          <Icon name="remote" className="w-7 h-7 text-accent" />
          <div className="min-w-0">
            <h1 className="text-lg font-semibold leading-tight">遥控</h1>
            <p className="text-xs text-muted">把片推到投影仪上播，手机当遥控器</p>
          </div>
          <span
            className={cn(
              'ml-auto shrink-0 px-2 py-0.5 rounded-full text-xs',
              tvOnline ? 'bg-chip text-success' : 'bg-chip text-muted'
            )}
            data-testid="remote-status"
          >
            {status === 'open' ? (tvOnline ? '电视在线' : '已连接 · 等电视上线') : status === 'connecting' ? '连接中…' : status === 'closed' ? '已断开' : '未连接'}
          </span>
        </header>

        {checked && !verified ? (
          <section className="card p-5 text-center space-y-3">
            <p className="text-sm text-muted">遥控页用的是你手机上自己的登录，先在本机登录。</p>
            <button type="button" className="btn btn-primary" onClick={openLogin}>
              登录本站
            </button>
          </section>
        ) : !connected ? (
          <section className="card p-5 space-y-4">
            <div>
              <h2 className="text-base font-semibold">输入电视上的配对码</h2>
              <p className="text-xs text-muted mt-1">
                投影仪 / 电视浏览器打开本站，在登录页、播放菜单「手机遥控」或 设置 → 播放与过滤 → 电视模式 里能看到 6 位配对码
              </p>
            </div>
            <div className="flex gap-2">
              <input
                inputMode="numeric"
                autoComplete="one-time-code"
                pattern="[0-9]*"
                value={code}
                onChange={(e) => setCode(normalizeCode(e.target.value))}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') void connect(code);
                }}
                placeholder="6 位配对码"
                aria-label="配对码"
                className="input flex-1 font-mono text-xl tracking-[0.3em] text-center"
                data-testid="remote-code-input"
              />
              <button
                type="button"
                className="btn btn-primary"
                disabled={code.length !== 6 || joining}
                onClick={() => void connect(code)}
              >
                {joining ? '连接中' : '连接'}
              </button>
            </div>
          </section>
        ) : (
          <>
            {/* 电视当前状态 + 播放控制 */}
            <section className="card p-4 space-y-4" data-testid="remote-now-playing">
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <p className="text-xs text-muted">电视正在播放</p>
                  <p className="text-base font-semibold truncate">{onWatchPage ? tvState?.title || '加载中…' : '当前不在播放页'}</p>
                  {onWatchPage && tvState && tvState.count > 0 && (
                    <p className="text-xs text-muted">
                      第 {tvState.index + 1}/{tvState.count} 集 · {tvState.playing ? '播放中' : '已暂停'}
                    </p>
                  )}
                </div>
                <button
                  type="button"
                  className="btn btn-ghost btn-sm shrink-0"
                  onClick={() => {
                    conn?.close();
                    setConn(null);
                    setStatus('idle');
                    setTvOnline(false);
                    setTvState(null);
                    try {
                      sessionStorage.removeItem(CODE_KEY);
                    } catch {
                      // ignore
                    }
                  }}
                >
                  断开
                </button>
              </div>

              {tvState?.needAuth && (
                <div className="rounded-lg bg-chip p-3 text-sm">
                  <p className="mb-2">电视还没登录。授权后电视自动进入（不会把你的密码发给电视）。</p>
                  <button type="button" className="btn btn-primary" disabled={authBusy} onClick={() => void authorizeTv()} data-testid="remote-authorize">
                    {authBusy ? '等待电视确认…' : '授权电视登录'}
                  </button>
                </div>
              )}

              {onWatchPage && (
                <>
                  <div className="flex items-center justify-center gap-3">
                    <button
                      type="button"
                      className="btn btn-ghost px-4 py-3"
                      disabled={!tvState || tvState.index <= 0}
                      onClick={() => sendCmd({ name: 'prev' })}
                      aria-label="上一集"
                    >
                      <Icon name="arrowLeft" className="w-5 h-5" />
                    </button>
                    <button
                      type="button"
                      className="btn btn-primary rounded-full w-16 h-16"
                      onClick={() => sendCmd({ name: 'toggle' })}
                      aria-label={tvState?.playing ? '暂停' : '播放'}
                      data-testid="remote-toggle"
                    >
                      <Icon name={tvState?.playing ? 'pause' : 'play'} className="w-7 h-7" />
                    </button>
                    <button
                      type="button"
                      className="btn btn-ghost px-4 py-3"
                      disabled={!tvState || tvState.count <= 0 || tvState.index >= tvState.count - 1}
                      onClick={() => sendCmd({ name: 'next' })}
                      aria-label="下一集"
                    >
                      <Icon name="arrowRight" className="w-5 h-5" />
                    </button>
                  </div>
                  <div className="flex items-center gap-2 text-xs text-muted">
                    <button type="button" className="btn btn-ghost btn-sm" onClick={() => sendCmd({ name: 'seek', delta: -10 })}>
                      -10 秒
                    </button>
                    <input
                      type="range"
                      min={0}
                      max={Math.max(1, Math.floor(duration))}
                      step={1}
                      value={Math.min(time, Math.max(0, duration))}
                      aria-label="进度"
                      className="flex-1 accent-[var(--c-accent)]"
                      onPointerDown={() => setDragTime(tvState?.time ?? 0)}
                      onChange={(e) => setDragTime(Number(e.target.value))}
                      onPointerUp={() => {
                        if (dragTime !== null) sendCmd({ name: 'seekTo', seconds: dragTime });
                        setDragTime(null);
                      }}
                    />
                    <button type="button" className="btn btn-ghost btn-sm" onClick={() => sendCmd({ name: 'seek', delta: 10 })}>
                      +10 秒
                    </button>
                  </div>
                  <p className="text-center text-xs text-muted tabular-nums">
                    {formatTime(time)} / {duration ? formatTime(duration) : '--:--'}
                  </p>

                  {tvState && tvState.count > 1 && (
                    <div className="max-h-36 overflow-y-auto">
                      <p className="text-xs text-muted mb-1.5">选集</p>
                      <div className="grid grid-cols-8 gap-1.5">
                        {Array.from({ length: tvState.count }, (_, i) => (
                          <button
                            key={i}
                            type="button"
                            onClick={() => sendCmd({ name: 'episode', index: i })}
                            aria-current={i === tvState.index ? 'true' : undefined}
                            className={cn(
                              'btn btn-sm font-mono',
                              i === tvState.index ? 'btn-primary' : 'btn-ghost'
                            )}
                          >
                            {i + 1}
                          </button>
                        ))}
                      </div>
                    </div>
                  )}
                </>
              )}

              <button type="button" className="btn btn-ghost w-full" onClick={() => sendCmd({ name: 'exit' })}>
                让电视回首页
              </button>
            </section>

            {/* 搜片 */}
            <section className="card p-4 space-y-3">
              {picked ? (
                <div className="space-y-3">
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <p className="text-xs text-muted">在电视播放</p>
                      <p className="text-base font-semibold truncate">{picked.name}</p>
                      <p className="text-xs text-muted">
                        {picked.sourceName}
                        {picked.year ? ` · ${picked.year}` : ''}
                      </p>
                    </div>
                    <button type="button" className="btn btn-ghost btn-sm shrink-0" onClick={() => setPicked(null)}>
                      换一部
                    </button>
                  </div>
                  {loadingDetail ? (
                    <p className="text-sm text-muted">正在读取剧集…</p>
                  ) : detail && detail.episodes.length > 0 ? (
                    <>
                      <p className="text-xs text-muted">
                        共 {detail.episodes.length} 集{detail.videoInfo?.title && detail.videoInfo.title !== picked.name ? ` · ${detail.videoInfo.title}` : ''}
                      </p>
                      <div className="grid grid-cols-6 gap-1.5 max-h-56 overflow-y-auto">
                        {detail.episodes.map((_, i) => (
                          <button key={i} type="button" className="btn btn-ghost btn-sm font-mono" onClick={() => playOnTv(i)}>
                            {i + 1}
                          </button>
                        ))}
                      </div>
                    </>
                  ) : (
                    <button type="button" className="btn btn-primary w-full" onClick={() => playOnTv(0)}>
                      在电视播放
                    </button>
                  )}
                </div>
              ) : (
                <>
                  <form
                    className="flex gap-2"
                    onSubmit={(e) => {
                      e.preventDefault();
                      void runSearch();
                    }}
                  >
                    <input
                      value={wd}
                      onChange={(e) => setWd(e.target.value)}
                      placeholder="搜片名，点结果让电视播放"
                      aria-label="搜索"
                      className="input flex-1"
                    />
                    <button type="submit" className="btn btn-primary" disabled={!wd.trim() || searching || !hasAnySource}>
                      {searching ? '搜索中' : '搜索'}
                    </button>
                  </form>
                  {groups.length === 0 ? (
                    <p className="text-xs text-faint">{searching ? '正在搜索…' : '搜到后点一下，选集后在电视上播放'}</p>
                  ) : (
                    <ul className="divide-y divide-line" data-testid="remote-results">
                      {groups.map((g) => {
                        const key = `${g.name}|${g.year ?? ''}`;
                        const isOpen = expanded === key;
                        return (
                          <li key={key}>
                            <button
                              type="button"
                              className="w-full text-left py-2.5 flex items-center gap-2"
                              onClick={() => {
                                if (g.items.length === 1) void pick(g.items[0]);
                                else setExpanded(isOpen ? null : key);
                              }}
                            >
                              <span className="flex-1 min-w-0 truncate">{g.name}</span>
                              {g.year && <span className="text-xs text-muted shrink-0">{g.year}</span>}
                              {g.items.length > 1 ? (
                                <span className="text-xs text-muted shrink-0">{g.items.length} 个来源</span>
                              ) : (
                                <span className="text-xs text-muted shrink-0 truncate max-w-[40%]">{g.items[0]?.remarks || g.items[0]?.typeName}</span>
                              )}
                            </button>
                            {isOpen && (
                              <ul className="pb-2 pl-3 space-y-1">
                                {g.items.map((it) => (
                                  <li key={`${it.sourceKey}:${it.vodId}`}>
                                    <button
                                      type="button"
                                      className="w-full text-left text-sm py-1.5 flex gap-2 text-muted hover:text-content"
                                      onClick={() => void pick(it)}
                                    >
                                      <span className="shrink-0">{it.sourceName}</span>
                                      <span className="truncate">{it.remarks || it.typeName}</span>
                                    </button>
                                  </li>
                                ))}
                              </ul>
                            )}
                          </li>
                        );
                      })}
                    </ul>
                  )}
                </>
              )}
            </section>
          </>
        )}
      </main>
    </div>
  );
}
