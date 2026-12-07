'use client';

/**
 * 设置里的「电视模式」行：自动 / 常开 / 常关 + 当前遥控配对码。
 */
import type { TvModeSetting } from '@/lib/tv-mode';
import { useAppStore } from '@/lib/store';
import { cn } from '@/lib/utils';
import { QrCode } from './qr-code';
import { remotePageUrl, useTvRemoteStore } from './tv-remote-host';
import { useTvMode } from './tv-mode';

const OPTIONS: { id: TvModeSetting; label: string; hint: string }[] = [
  { id: 'auto', label: '自动', hint: '按设备和浏览器判断，智能电视 / 投影仪浏览器默认开启' },
  { id: 'on', label: '常开', hint: '强制开启，适合浏览器标识不典型的盒子 / 投影仪' },
  { id: 'off', label: '常关', hint: '关闭遥控器操作，按普通网页使用' },
];

export function TvModeSettingRow() {
  const setting = useAppStore((s) => s.tvMode);
  const updateSettings = useAppStore((s) => s.updateSettings);
  const active = useTvMode();
  const code = useTvRemoteStore((s) => s.code);
  const status = useTvRemoteStore((s) => s.status);

  return (
    <div className="py-0.5 space-y-2" data-testid="tv-mode-setting">
      <div className="text-sm text-content">电视模式（遥控器操作）</div>
      <div className="text-xs text-faint">
        开启后：方向键在按钮和卡片之间移动焦点、焦点框常显、返回键后退；播放时 ←/→ 快退快进、↑/↓
        呼出遥控菜单。临时切换可在网址后加 <code>?tv=1</code> 或 <code>?tv=0</code>。
      </div>
      <div
        role="radiogroup"
        aria-label="电视模式"
        className="flex w-full gap-1 p-0.5 bg-chip rounded-lg"
        onKeyDown={(e) => {
          if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
          e.preventDefault();
          const idx = OPTIONS.findIndex((o) => o.id === setting);
          updateSettings({ tvMode: OPTIONS[(idx + (e.key === 'ArrowRight' ? 1 : -1) + OPTIONS.length) % OPTIONS.length].id });
        }}
      >
        {OPTIONS.map((o) => {
          const checked = o.id === setting;
          return (
            <button
              key={o.id}
              type="button"
              role="radio"
              aria-checked={checked}
              title={o.hint}
              className={cn(
                'flex-1 min-w-0 px-3 py-1.5 rounded-md text-sm whitespace-nowrap transition-colors',
                'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40',
                checked ? 'bg-surface-raised text-content shadow-sm' : 'text-muted hover:text-content'
              )}
              onClick={() => updateSettings({ tvMode: o.id })}
            >
              {o.label}
            </button>
          );
        })}
      </div>
      <div className="text-xs text-faint">
        {active ? '当前：电视模式已开启' : '当前：未开启'}
      </div>
      {active && (
        <div className="flex items-center gap-3 pt-1">
          <div className="min-w-0 flex-1">
            <div className="text-xs text-content">
              遥控配对码{' '}
              {code ? (
                <span className="font-mono text-base tracking-[0.15em]" data-testid="tv-room-code">
                  {code}
                </span>
              ) : (
                <span className="text-faint">{status === 'error' ? '生成失败，正在重试' : '正在生成…'}</span>
              )}
            </div>
            <div className="text-xs text-faint">手机扫码，或在电脑打开 {window.location.host}/remote 输入配对码</div>
          </div>
          {code && <QrCode text={remotePageUrl(code, window.location.origin)} size={84} label="遥控页二维码" />}
        </div>
      )}
    </div>
  );
}
