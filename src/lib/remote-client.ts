/**
 * 遥控配对的客户端连接（电视端与遥控端共用）：
 * 下行 SSE /api/remote/events，上行 POST /api/remote/signal。EventSource 自带断线重连。
 */
import { REMOTE_PROTOCOL_VERSION, randomId, type RemoteMessage, type RemoteRole, RemoteServerEvent } from './remote-protocol';

export type RemoteConnStatus = 'idle' | 'connecting' | 'open' | 'error' | 'closed';

export function roleOfToken(token: string): RemoteRole {
  try {
    const payload = token.split('.')[0];
    const json = JSON.parse(atob(payload.replace(/-/g, '+').replace(/_/g, '/'))) as { role?: unknown };
    return json.role === 'tv' ? 'tv' : 'rc';
  } catch {
    return 'rc';
  }
}

export interface RemoteApi {
  /** 电视端建房间 */
  createRoom(signal?: AbortSignal): Promise<{ code: string; token: string; expiresAt: number }>;
  /** 遥控端按房间码加入 */
  join(code: string): Promise<{ token: string }>;
}

export const remoteApi: RemoteApi = {
  async createRoom(signal) {
    const res = await fetch('/api/remote/room', { method: 'POST', signal, cache: 'no-store' });
    const data = (await res.json().catch(() => ({}))) as { success?: boolean; error?: string; code?: string; token?: string; expiresAt?: number };
    if (!res.ok || !data.success || !data.code || !data.token) {
      throw new Error(data.error || `建房失败（${res.status}）`);
    }
    return { code: data.code, token: data.token, expiresAt: data.expiresAt ?? 0 };
  },
  async join(code) {
    const res = await fetch('/api/remote/join', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code }),
      cache: 'no-store',
    });
    const data = (await res.json().catch(() => ({}))) as { success?: boolean; error?: string; token?: string };
    if (!res.ok || !data.success || !data.token) {
      throw new Error(data.error || `加入失败（${res.status}）`);
    }
    return { token: data.token };
  },
};

export class RemoteConnection {
  readonly token: string;
  readonly role: RemoteRole;
  onEvent: ((event: RemoteServerEvent) => void) | null = null;
  onStatus: ((status: RemoteConnStatus, detail?: string) => void) | null = null;

  private source: EventSource | null = null;
  private closedByUs = false;

  constructor(token: string) {
    this.token = token;
    this.role = roleOfToken(token);
  }

  start(): void {
    this.close();
    this.closedByUs = false;
    this.onStatus?.('connecting');
    const source = new EventSource(`/api/remote/events?token=${encodeURIComponent(this.token)}`);
    this.source = source;
    source.onopen = () => this.onStatus?.('open');
    source.onerror = () => {
      // 浏览器在 403/404 这类不可恢复的错误上会直接 CLOSED；其余会自动重连
      if (source.readyState === EventSource.CLOSED) {
        this.onStatus?.('closed');
      } else {
        this.onStatus?.('error');
      }
    };
    source.onmessage = (ev: MessageEvent<string>) => {
      let event: RemoteServerEvent;
      try {
        event = JSON.parse(ev.data) as RemoteServerEvent;
      } catch {
        return;
      }
      this.onEvent?.(event);
    };
  }

  /** 发一条消息给对方；返回送达的连接数（对方不在线为 0） */
  async send(message: RemoteMessage): Promise<{ delivered: number; error?: string }> {
    const body = {
      token: this.token,
      envelope: {
        v: REMOTE_PROTOCOL_VERSION,
        id: randomId(),
        from: this.role,
        to: this.role === 'tv' ? 'rc' : 'tv',
        message,
      },
    };
    try {
      const res = await fetch('/api/remote/signal', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        cache: 'no-store',
      });
      const data = (await res.json().catch(() => ({}))) as { success?: boolean; delivered?: number; error?: string };
      if (!res.ok || !data.success) return { delivered: 0, error: data.error || `发送失败（${res.status}）` };
      return { delivered: data.delivered ?? 0 };
    } catch (err) {
      return { delivered: 0, error: err instanceof Error ? err.message : '网络错误' };
    }
  }

  close(): void {
    this.closedByUs = true;
    this.source?.close();
    this.source = null;
  }

  get isClosedByUs(): boolean {
    return this.closedByUs;
  }
}
