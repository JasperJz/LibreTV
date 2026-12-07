'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api } from '@/lib/client-api';
import { cn } from '@/lib/utils';
import { useAppStore } from '@/lib/store';
import { CAST_BLOCK_INFO } from '@/lib/cast-contract';
import type { CastLinkBlocked, CastLinkOk, CastProbeVerdict } from '@/lib/cast-contract';
import type { SourceConfig } from '@/lib/types';
import { useQuerySources } from './use-query-sources';
import { useToast } from './toast';
import { useFocusTrap } from './use-focus-trap';
import { QrCode } from './qr-code';
import { Icon } from './icon';

/**
 * 投屏面板：把当前这一集变成「直链」，交给投影仪 / 电视端的 DLNA 播放器、
 * 手机浏览器自带的投屏或播放器 App 去播。本站只负责给出地址：
 *  - 直连：片源原始地址，视频流不经过本站（省服务器流量），
 *    但部分源校验 Referer / UA，电视端可能打不开；
 *  - 中转：本站签发的限时地址，由本站补浏览器标识、按需过滤广告分片，
 *    子清单 / 密钥 / 分片全部跟随签名，不依赖 cookie。
 *    签发前服务端会预检「本站能不能取到这条线路」，取不到就说明原因并自动换线。
 */

type Mode = 'relay' | 'direct';

/** 预检 + 自动换线可能要十几秒；超过这个时间换一句更具体的等待文案 */
const SLOW_AFTER_MS = 3000;

function formatTime(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getMonth() + 1}月${d.getDate()}日 ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function isVideoUrl(url: string): boolean {
  return /\.(m3u8|mp4|mkv|flv|ts)([?#]|$)/i.test(url);
}

function reasonLabel(reason: CastProbeVerdict['verdict']): string {
  if (reason === 'ok') return '可用';
  if (reason === 'unknown') return '未确认（超时 / 连接失败）';
  return CAST_BLOCK_INFO[reason].label;
}

export function CastPanel({
  url,
  title,
  episodeLabel,
  source,
  vodId,
  index,
  year,
  onSwitchSource,
  onClose,
}: {
  /** 当前这一集的原始播放地址 */
  url: string;
  title: string;
  episodeLabel: string;
  /** 下面这些用于「当前线路投不了时自动换线」；不带就只预检不换线 */
  source?: SourceConfig | null;
  vodId?: string;
  index?: number;
  year?: string;
  /** 面板里点「换线路 / 来源」时调用（通常是关掉面板、打开切换资源弹窗） */
  onSwitchSource?: () => void;
  onClose: () => void;
}) {
  const adFilter = useAppStore((s) => s.adFilter);
  const { querySources } = useQuerySources();
  const { toast } = useToast();
  const panelRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const [mode, setMode] = useState<Mode>('relay');
  const [relay, setRelay] = useState<CastLinkOk | null>(null);
  const [blocked, setBlocked] = useState<CastLinkBlocked | null>(null);
  const [loading, setLoading] = useState(true);
  const [slow, setSlow] = useState(false);
  const [error, setError] = useState('');
  const [copied, setCopied] = useState(false);
  /** 原线路「说不清」时，在后台找一条确定能取到的线路 */
  const [upgrading, setUpgrading] = useState(false);

  useFocusTrap(true, panelRef);

  // 打开期间锁定背景滚动；Esc 关闭（与其它弹窗一致）
  useEffect(() => {
    const prev = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => {
      document.body.style.overflow = prev;
      window.removeEventListener('keydown', onKey);
    };
  }, [onClose]);

  useEffect(() => {
    if (!loading) {
      setSlow(false);
      return;
    }
    const timer = window.setTimeout(() => setSlow(true), SLOW_AFTER_MS);
    return () => window.clearTimeout(timer);
  }, [loading]);

  const canSwitch = Boolean(source && vodId);
  const sources = useMemo(() => (canSwitch ? querySources : []), [canSwitch, querySources]);

  const sign = useCallback(
    async (signal?: AbortSignal) => {
      setLoading(true);
      setError('');
      try {
        const link = await api.castLink(url, {
          adFilter,
          signal,
          ...(canSwitch
            ? { source: source!, vodId: vodId!, index, title, year: year || undefined, sources }
            : {}),
        });
        if ('path' in link) {
          setRelay(link);
          setBlocked(null);
          if (link.via?.changedSource) {
            toast(`这条线路投不了，已换成「${link.via.sourceName}」的线路`, 'info');
          }
        } else {
          setRelay(null);
          setBlocked(link);
        }
      } catch (err) {
        if (signal?.aborted) return;
        setError(err instanceof Error ? err.message : '生成直链失败');
      } finally {
        if (!signal?.aborted) setLoading(false);
      }
    },
    [url, adFilter, canSwitch, source, vodId, index, title, year, sources, toast]
  );

  useEffect(() => {
    const controller = new AbortController();
    void sign(controller.signal);
    return () => controller.abort();
  }, [sign]);

  // 原线路「说不清」（检查超时）时：先把未确认的直链给用户，再在后台找一条确定能取到的线路。
  // 实测有 CDN 对 3 秒的预检不回应、对正式请求却回 403，所以这一步值得做
  const upgrade = useCallback(
    async (signal: AbortSignal) => {
      setUpgrading(true);
      try {
        const link = await api.castLink(url, {
          adFilter,
          signal,
          upgrade: true,
          ...(canSwitch
            ? { source: source!, vodId: vodId!, index, title, year: year || undefined, sources }
            : {}),
        });
        if (signal.aborted || !('path' in link) || link.probe?.verdict !== 'ok') return;
        setRelay(link);
        if (link.via) {
          toast(
            link.via.changedSource
              ? `原线路没能确认可投，已换成「${link.via.sourceName}」的线路`
              : `原线路没能确认可投，已换成本来源的线路「${link.via.line}」`,
            'info'
          );
        }
      } catch {
        // 后台这一步失败就算了，保留先签出来的那条
      } finally {
        if (!signal.aborted) setUpgrading(false);
      }
    },
    [url, adFilter, canSwitch, source, vodId, index, title, year, sources, toast]
  );

  useEffect(() => {
    if (!relay || relay.probe?.verdict !== 'unknown' || !canSwitch) return;
    const controller = new AbortController();
    void upgrade(controller.signal);
    return () => controller.abort();
  }, [relay, canSwitch, upgrade]);

  const origin = typeof window === 'undefined' ? '' : window.location.origin;
  const current = useMemo(
    () => (mode === 'relay' ? (relay ? `${origin}${relay.path}` : '') : url),
    [mode, relay, origin, url]
  );

  const copy = async () => {
    if (!current) return;
    let ok = false;
    try {
      await navigator.clipboard.writeText(current);
      ok = true;
    } catch {
      // 非安全上下文或权限被拒：退回选中文本框 + execCommand
      const el = inputRef.current;
      if (el) {
        el.select();
        try {
          ok = document.execCommand('copy');
        } catch {
          ok = false;
        }
      }
    }
    setCopied(ok);
    if (ok) toast('已复制播放地址', 'success');
    else toast('复制失败，请长按地址手动复制', 'error');
    window.setTimeout(() => setCopied(false), 2000);
  };

  const directIsVideo = isVideoUrl(url);
  const via = relay?.via;
  const unconfirmed = relay?.probe?.verdict === 'unknown' && !via;
  const otherLines = blocked ? blocked.tried.slice(1) : [];

  return (
    <div
      className="fixed inset-0 z-[65] flex items-end sm:items-center justify-center bg-black/80 sm:py-10 sm:px-4 animate-fade-in"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        ref={panelRef}
        tabIndex={-1}
        className="bg-surface-raised rounded-t-2xl sm:rounded-xl w-full max-w-2xl shadow-2xl p-5 pb-[calc(1.25rem_+_env(safe-area-inset-bottom))] sm:pb-5 max-h-[92vh] sm:max-h-[85vh] flex flex-col overflow-hidden animate-slide-up outline-none"
        role="dialog"
        aria-modal="true"
        aria-label={`投屏：${title}`}
      >
        <div className="sm:hidden mx-auto mb-3 h-1 w-10 shrink-0 rounded-full bg-line" aria-hidden />
        <div className="shrink-0 mb-4 flex items-start justify-between gap-3">
          <div className="min-w-0">
            <h2 className="text-lg font-semibold text-content truncate" title={title}>
              投到投影仪 / 电视
            </h2>
            <p className="text-xs text-faint truncate">
              {title} · {episodeLabel}
            </p>
          </div>
          <button
            type="button"
            className="p-1.5 rounded-md text-muted hover:text-content hover:bg-hover"
            onClick={onClose}
            aria-label="关闭"
          >
            <Icon name="close" className="w-5 h-5" />
          </button>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto overflow-x-hidden scrollbar-thin">
          <div className="grid grid-cols-2 gap-2" role="tablist" aria-label="选择地址类型">
            <button
              type="button"
              role="tab"
              aria-selected={mode === 'relay'}
              onClick={() => setMode('relay')}
              className={cn(
                'text-left rounded-lg border p-3 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/50',
                mode === 'relay' ? 'border-accent bg-accent/10' : 'border-line bg-card hover:bg-hover'
              )}
            >
              <div className={cn('text-sm font-medium', mode === 'relay' ? 'text-accent' : 'text-content')}>
                中转直链
              </div>
              <div className="mt-0.5 text-[11px] text-faint leading-relaxed">
                本站先确认能取到这条线路，再签发直链；投不了会自动换线路。电视、盒子、手机浏览器投屏优先用它。
              </div>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={mode === 'direct'}
              onClick={() => setMode('direct')}
              className={cn(
                'text-left rounded-lg border p-3 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/50',
                mode === 'direct' ? 'border-accent bg-accent/10' : 'border-line bg-card hover:bg-hover'
              )}
            >
              <div className={cn('text-sm font-medium', mode === 'direct' ? 'text-accent' : 'text-content')}>
                原始直链
              </div>
              <div className="mt-0.5 text-[11px] text-faint leading-relaxed">
                片源原地址，视频不经过本站服务器。校验来源、按地区限制的片源在你那边可能也打不开。
              </div>
            </button>
          </div>

          <div className="mt-3 p-3 bg-card rounded-lg" data-testid="cast-result">
            {mode === 'relay' && loading ? (
              <p className="text-sm text-muted py-6 text-center" role="status">
                {slow ? '这条线路可能投不了，正在找同一集的其它线路 / 来源…' : '正在确认这条线路能不能投...'}
              </p>
            ) : mode === 'relay' && error ? (
              <div className="py-4 text-center">
                <p className="text-sm text-danger">{error}</p>
                <button type="button" className="btn-ghost btn-sm mt-2" onClick={() => void sign()}>
                  重试
                </button>
              </div>
            ) : mode === 'relay' && blocked ? (
              <div className="py-2" data-testid="cast-blocked">
                <p className="text-sm font-medium text-danger">{blocked.label}</p>
                <p className="mt-1 text-sm text-muted leading-relaxed">{blocked.message}</p>
                {blocked.searched && blocked.tried.length > 1 && (
                  <ul className="mt-2 space-y-0.5 text-xs text-faint">
                    {otherLines.map((t, i) => (
                      <li key={i}>
                        · {t.sourceName} · {t.line}：{reasonLabel(t.reason)}
                      </li>
                    ))}
                    <li className="pt-1 text-muted">
                      已自动试过 {blocked.tried.length - 1} 条其它线路 / 来源，本站服务器都取不到。
                    </li>
                  </ul>
                )}
                {!blocked.searched && (
                  <p className="mt-2 text-xs text-faint">
                    没带影片信息，没法自动换线。请回播放页点「切换资源」。
                  </p>
                )}
                <div className="mt-3 flex flex-wrap gap-2">
                  {onSwitchSource && (
                    <button type="button" className="btn-primary btn-sm" onClick={onSwitchSource}>
                      换线路 / 来源
                    </button>
                  )}
                  <button type="button" className="btn-ghost btn-sm" onClick={() => void sign()}>
                    重新检查
                  </button>
                </div>
              </div>
            ) : (
              <div className="flex flex-col sm:flex-row gap-4">
                <div className="min-w-0 flex-1">
                  {via && (
                    <p
                      className="mb-2 rounded-md bg-accent/10 text-accent text-xs px-2.5 py-2 leading-relaxed"
                      data-testid="cast-via"
                    >
                      原线路{via.unconfirmed ? '没能确认可投' : '投不了'}，已换成「{via.sourceName}」的线路「{via.line}」
                      {via.vodName && via.vodName !== title ? `（${via.vodName}）` : ''}
                      {via.count > 1 ? `，第 ${via.index + 1}/${via.count} 集` : ''}。
                    </p>
                  )}
                  {mode === 'relay' && unconfirmed && (
                    <p
                      className="mb-2 rounded-md bg-hover text-muted text-xs px-2.5 py-2 leading-relaxed"
                      data-testid="cast-unconfirmed"
                      role="status"
                    >
                      {!canSwitch
                        ? '没能确认本站能否取到这条线路（检查超时或连接失败），直链已照常生成；播不了请换线路或来源。'
                        : upgrading
                          ? '没能确认本站能否取到这条线路（检查超时），直链已照常生成；正在后台找一条确定能取到的线路…'
                          : '没能确认本站能否取到这条线路（检查超时），也没找到确定能取到的替代线路；播不了请换线路或来源。'}
                    </p>
                  )}
                  <label className="block text-[11px] text-faint mb-1" htmlFor="cast-link-input">
                    播放地址{mode === 'relay' ? '（以 .m3u8 结尾，便于播放器识别）' : ''}
                  </label>
                  <input
                    ref={inputRef}
                    id="cast-link-input"
                    readOnly
                    value={current}
                    onFocus={(e) => e.currentTarget.select()}
                    className="input font-mono text-xs w-full"
                    aria-label="播放地址"
                  />
                  <div className="mt-2 flex flex-wrap items-center gap-2">
                    <button type="button" className="btn-primary btn-sm" onClick={() => void copy()}>
                      <Icon name="copy" className="w-3.5 h-3.5 mr-1 inline" />
                      {copied ? '已复制' : '复制地址'}
                    </button>
                    {mode === 'relay' && (
                      <button
                        type="button"
                        className="btn-ghost btn-sm"
                        disabled={loading}
                        onClick={() => void sign()}
                      >
                        重新生成
                      </button>
                    )}
                  </div>
                  <p className="mt-2 text-[11px] text-faint leading-relaxed">
                    {mode === 'relay' ? (
                      <>
                        有效期至 {relay ? formatTime(relay.expiresAt) : ''}
                        ，过期后回到播放页重新生成即可。视频流会经过本站服务器，看完即止。
                        {relay?.adFilter ? '已按设置过滤广告分片。' : '未过滤广告分片（设置里可开）。'}
                      </>
                    ) : (
                      <>
                        {directIsVideo
                          ? '直接把这个地址交给播放器或投屏工具即可。'
                          : '这个地址不是常见的视频后缀，部分播放器可能不认，可改用中转直链。'}
                        {blocked?.reason === 'region' &&
                          '这条片源按地区限制，你的网络和本站服务器不同，直链可能能播，也可能一样被拒。'}
                      </>
                    )}
                  </p>
                </div>
                {current && (
                  <div className="shrink-0 mx-auto sm:mx-0 flex flex-col items-center gap-1">
                    <QrCode text={current} size={156} label="播放地址二维码" />
                    <span className="text-[10px] text-faint">手机扫码打开</span>
                  </div>
                )}
              </div>
            )}
          </div>

          <h3 className="mt-4 text-sm font-medium text-content">怎么投</h3>
          <div className="mt-1.5 space-y-1.5 text-xs text-muted">
            <details className="group rounded-lg border border-line bg-card open:bg-transparent" open>
              <summary className="cursor-pointer select-none px-3 py-2.5 font-medium text-content list-none">
                安卓手机 · 夸克 / QQ / UC 浏览器自带投屏
              </summary>
              <ol className="px-3 pb-3 space-y-1 leading-relaxed">
                <li>1. 用同一个浏览器扫码，或复制上面的地址后在新标签打开；</li>
                <li>2. 点页面里的「TV / 投屏」按钮（多在视频上方或浏览器菜单里）；</li>
                <li>3. 选择「当贝投影」，开始播放后手机可以锁屏或去干别的。</li>
              </ol>
              <p className="px-3 pb-3 text-[11px] text-faint leading-relaxed">
                浏览器能否识别出视频因站而异，这一步我们没法保证；识别不到就用下面的播放器方式。
              </p>
            </details>
            <details className="rounded-lg border border-line bg-card">
              <summary className="cursor-pointer select-none px-3 py-2.5 font-medium text-content list-none">
                投影仪 / 电视浏览器、播放器 App（乐播、nPlayer、VLC、TVBox）
              </summary>
              <p className="px-3 pb-3 leading-relaxed">
                选「打开网络串流」或「播放链接」，粘贴中转直链即可。TVBox 用户可直接在设置里导出本站订阅。
              </p>
            </details>
            <details className="rounded-lg border border-line bg-card">
              <summary className="cursor-pointer select-none px-3 py-2.5 font-medium text-content list-none">
                播不了怎么排查
              </summary>
              <ul className="px-3 pb-3 space-y-1 leading-relaxed">
                <li>· 直链打开是 403：多半是片源 CDN 按地区拒绝（页面写着 region has been denied）。换线路或来源，面板会自动挑本站能取到的那条。</li>
                <li>· 直链打开是 404：地址已失效或被片源隐藏，同样换线路 / 来源。</li>
                <li>· 搜不到设备：手机和投影仪要在同一个 Wi-Fi，路由器别开 AP 隔离，2.4G 和 5G 要能互通。</li>
              </ul>
            </details>
            <details className="rounded-lg border border-line bg-card">
              <summary className="cursor-pointer select-none px-3 py-2.5 font-medium text-content list-none">
                Windows 电脑
              </summary>
              <p className="px-3 pb-3 leading-relaxed">
                Edge 的「… → 更多工具 → 将媒体投射到设备」现在只认 Miracast / Chromecast
                接收端，当贝的 DLNA 设备通常不在列表（本机没有 Windows，未实测）。电脑上稳妥的做法是用上面的播放器
                App，或改用「遥控」让投影仪自己播。
              </p>
            </details>
            <p className="px-1 pt-1 text-[11px] text-faint leading-relaxed">
              「无线投屏 / Miracast」是把整个屏幕镜像过去，不是本功能：手机得一直亮着。这里给的是片源地址，由投影仪自己播。
            </p>
          </div>
        </div>
      </div>
    </div>
  );
}
