'use client';

/**
 * 电视端登录面板：投影仪上不用遥控器敲密码，
 * 手机扫码（或电脑打开 /remote 输入配对码）→ 在遥控页登录 → 点「授权电视登录」。
 * 房间码与连接状态来自 TvRemoteHost（仅电视模式下才有）。
 */
import { QrCode } from './qr-code';
import { remotePageUrl, useTvRemoteStore } from './tv-remote-host';

export function TvLoginPanel({ onUsePassword }: { onUsePassword: () => void }) {
  const status = useTvRemoteStore((s) => s.status);
  const code = useTvRemoteStore((s) => s.code);
  const peerOnline = useTvRemoteStore((s) => s.peerOnline);

  const remoteUrl = code ? remotePageUrl(code, window.location.origin) : '';

  return (
    <>
      <h2 className="text-lg font-semibold text-content mb-1">访问验证</h2>
      <p className="text-sm text-muted mb-4">用手机帮投影仪登录，不用遥控器敲密码</p>

      <div className="flex items-start gap-4">
        <div className="flex-1 min-w-0">
          {code ? (
            <>
              <p className="text-xs text-muted mb-1">配对码（2 小时内有效）</p>
              <p className="font-mono text-4xl tracking-[0.18em] text-content leading-none mb-3" data-testid="tv-room-code">
                {code}
              </p>
            </>
          ) : (
            <p className="text-sm text-muted mb-3">
              {status === 'error' ? '生成配对码失败，正在重试…' : '正在生成配对码…'}
            </p>
          )}
          <ol className="text-sm text-muted space-y-1.5 list-decimal list-inside">
            <li>手机扫码，或在电脑打开 {window.location.host}/remote 输入配对码</li>
            <li>在遥控页登录本站（用的是你手机上的账号）</li>
            <li>点「授权电视登录」，投影仪自动进入</li>
          </ol>
          {peerOnline ? (
            <p className="mt-3 text-sm text-success">手机已连接，等你在手机上点「授权电视登录」</p>
          ) : (
            status === 'online' && <p className="mt-3 text-xs text-muted">等待手机连接…</p>
          )}
        </div>
        {remoteUrl && (
          <div className="flex-shrink-0 text-center">
            <QrCode text={remoteUrl} size={132} label="遥控页二维码" />
            <p className="text-xs text-muted mt-1">手机扫码打开遥控页</p>
          </div>
        )}
      </div>

      {/* 面板里只有这一个按钮：默认把焦点放在它上面，遥控器按 OK 就能切到密码输入 */}
      <button type="button" className="btn-ghost w-full mt-5" onClick={onUsePassword} autoFocus>
        用遥控器输入密码
      </button>
    </>
  );
}
