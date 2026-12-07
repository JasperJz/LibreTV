'use client';

/**
 * 播放页的遥控菜单（电视模式下按 ↑/↓ 呼出）：
 * 大按钮：上一集 / 播放暂停 / 下一集、±10 秒、选集、投屏、手机遥控（配对码）、退出播放。
 */
import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import { formatTime } from '@/lib/utils';
import { Icon } from './icon';
import { QrCode } from './qr-code';
import { remotePageUrl, useTvRemoteStore } from './tv-remote-host';
import type { PlayerSkipApi } from './player-shell';

export function TvWatchMenu({
  onClose,
  title,
  index,
  count,
  playerApiRef,
  onPrev,
  onNext,
  onEpisode,
  onCast,
  onExit,
}: {
  onClose: () => void;
  title: string;
  index: number;
  count: number;
  playerApiRef: RefObject<PlayerSkipApi | null>;
  onPrev: () => void;
  onNext: () => void;
  onEpisode: (index: number) => void;
  onCast: () => void;
  onExit: () => void;
}) {
  const [tab, setTab] = useState<'main' | 'remote'>('main');
  const [playing, setPlaying] = useState(false);
  const [time, setTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const toggleRef = useRef<HTMLButtonElement>(null);
  const code = useTvRemoteStore((s) => s.code);
  const peerOnline = useTvRemoteStore((s) => s.peerOnline);

  useEffect(() => {
    toggleRef.current?.focus();
  }, []);

  // 菜单开着时同步播放进度（每 500ms）
  useEffect(() => {
    const sync = () => {
      const api = playerApiRef.current;
      if (!api) return;
      try {
        setPlaying(!api.isPaused());
        setTime(api.getCurrentTime() || 0);
        setDuration(api.getDuration() || 0);
      } catch {
        // 播放器切换中忽略
      }
    };
    sync();
    const timer = setInterval(sync, 500);
    return () => clearInterval(timer);
  }, [playerApiRef]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const toggle = useCallback(() => {
    const api = playerApiRef.current;
    if (!api) return;
    if (api.isPaused()) void api.play();
    else api.pause();
  }, [playerApiRef]);

  const nudge = (delta: number) => {
    const api = playerApiRef.current;
    if (api) api.seek(api.getCurrentTime() + delta);
  };

  return (
    <div
      className="fixed inset-0 z-[60] flex items-center justify-center bg-black/75 animate-fade-in"
      role="dialog"
      aria-modal="true"
      aria-label="遥控菜单"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="bg-surface-raised rounded-xl p-5 sm:p-6 w-full max-w-2xl mx-4 shadow-2xl max-h-[92vh] overflow-y-auto">
        <div className="flex items-start justify-between gap-3 mb-4">
          <div className="min-w-0">
            <h2 className="text-lg font-semibold text-content truncate">{title}</h2>
            {count > 0 && <p className="text-xs text-muted">第 {index + 1}/{count} 集</p>}
          </div>
          <button type="button" className="btn-ghost btn-sm" onClick={onClose} aria-label="关闭菜单">
            <Icon name="close" className="w-4 h-4" />
          </button>
        </div>

        {tab === 'main' ? (
          <>
            <div className="flex items-center justify-center gap-4 sm:gap-6 my-4">
              <button type="button" className="btn btn-primary px-5 py-3" onClick={onPrev} disabled={index <= 0}>
                <Icon name="arrowLeft" className="w-5 h-5" />
                上一集
              </button>
              <button
                ref={toggleRef}
                type="button"
                className="btn btn-primary rounded-full w-24 h-24 flex-col"
                onClick={toggle}
                aria-label={playing ? '暂停' : '播放'}
              >
                <Icon name={playing ? 'pause' : 'play'} className="w-8 h-8" />
                <span className="text-xs mt-0.5">{playing ? '暂停' : '播放'}</span>
              </button>
              <button type="button" className="btn btn-primary px-5 py-3" onClick={onNext} disabled={count > 0 && index >= count - 1}>
                下一集
                <Icon name="arrowRight" className="w-5 h-5" />
              </button>
            </div>
            <div className="flex items-center justify-center gap-3 text-sm text-muted">
              <button type="button" className="btn btn-ghost btn-sm" onClick={() => nudge(-10)} aria-label="快退 10 秒">
                -10 秒
              </button>
              <span className="font-mono tabular-nums" data-testid="tv-menu-time">
                {formatTime(time)} / {duration ? formatTime(duration) : '--:--'}
              </span>
              <button type="button" className="btn btn-ghost btn-sm" onClick={() => nudge(10)} aria-label="快进 10 秒">
                +10 秒
              </button>
            </div>

            {count > 1 && (
              <div className="mt-5">
                <p className="text-xs text-muted mb-2">选集</p>
                <div className="grid grid-cols-6 sm:grid-cols-8 gap-2 max-h-40 overflow-y-auto">
                  {Array.from({ length: count }, (_, i) => (
                    <button
                      key={i}
                      type="button"
                      onClick={() => onEpisode(i)}
                      aria-current={i === index ? 'true' : undefined}
                      className={
                        i === index
                          ? 'btn btn-primary btn-sm font-mono'
                          : 'btn btn-ghost btn-sm font-mono'
                      }
                    >
                      {i + 1}
                    </button>
                  ))}
                </div>
              </div>
            )}

            <div className="flex flex-wrap gap-2 justify-center mt-5">
              <button type="button" className="btn btn-ghost" onClick={onCast}>
                <Icon name="cast" className="w-4 h-4" />
                投屏
              </button>
              <button type="button" className="btn btn-ghost" onClick={() => setTab('remote')}>
                <Icon name="remote" className="w-4 h-4" />
                手机遥控
              </button>
              <button type="button" className="btn btn-ghost" onClick={onExit}>
                <Icon name="back" className="w-4 h-4" />
                退出播放
              </button>
            </div>
            <p className="text-center text-xs text-faint mt-4">遥控器：←/→ 快退快进 · OK 播放暂停 · ↑/↓ 呼出本菜单 · 返回键 退出菜单</p>
          </>
        ) : (
          <div className="flex items-start gap-5">
            <div className="flex-1 min-w-0">
              <h3 className="text-base font-semibold text-content mb-1">手机遥控</h3>
              {code ? (
                <>
                  <p className="text-xs text-muted">配对码（2 小时内有效）</p>
                  <p className="font-mono text-4xl tracking-[0.18em] text-content leading-none my-2" data-testid="tv-room-code">
                    {code}
                  </p>
                </>
              ) : (
                <p className="text-sm text-muted my-2">正在生成配对码…</p>
              )}
              <ol className="text-sm text-muted space-y-1.5 list-decimal list-inside">
                <li>手机扫码，或在电脑打开 {window.location.host}/remote 输入配对码</li>
                <li>在遥控页搜片，点「在电视播放」</li>
                <li>播放后手机上可以暂停、快进、选集</li>
              </ol>
              <p className={`mt-3 text-sm ${peerOnline ? 'text-success' : 'text-faint'}`}>
                {peerOnline ? '手机已连接' : '等待手机连接…'}
              </p>
            </div>
            {code && (
              <div className="flex-shrink-0 text-center">
                <QrCode text={remotePageUrl(code, window.location.origin)} size={132} label="遥控页二维码" />
                <p className="text-xs text-muted mt-1">手机扫码打开遥控页</p>
              </div>
            )}
            <button type="button" className="btn btn-ghost self-start" onClick={() => setTab('main')}>
              <Icon name="back" className="w-4 h-4" />
              返回
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
