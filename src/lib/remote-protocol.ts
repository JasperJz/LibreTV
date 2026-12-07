/**
 * 手机遥控配对的消息格式（电视端 / 手机端 / 服务端共用，纯数据 + 手写校验，不依赖 node 模块）。
 *
 * 角色：tv = 投影仪 / 电视上打开的 LibreTV；rc = 手机 / 电脑上打开的 /remote 遥控页。
 * 所有消息都经服务端中转（电视与手机不必在同一 Wi-Fi）：发 POST /api/remote/signal，
 * 收 SSE /api/remote/events。双方各持一个房间令牌，令牌里带房间码与角色。
 */

export const REMOTE_PROTOCOL_VERSION = 1 as const;

export type RemoteRole = 'tv' | 'rc';
export type RemotePeer = 'tv' | 'rc';

export type RemoteCommand =
  | { name: 'toggle' }
  | { name: 'play' }
  | { name: 'pause' }
  | { name: 'seek'; delta: number }
  | { name: 'seekTo'; seconds: number }
  | { name: 'prev' }
  | { name: 'next' }
  | { name: 'episode'; index: number }
  | { name: 'exit' };

/** 电视端定期广播的播放状态 */
export interface RemotePlayerState {
  /** 当前页面路径（含查询串），遥控端据此判断电视是否在播放页 */
  route: string;
  title: string;
  index: number;
  count: number;
  playing: boolean;
  time: number;
  duration: number;
  /** 电视端还没通过访问验证（遥控端可以帮它登录） */
  needAuth: boolean;
  updatedAt: number;
}

export type RemoteMessage =
  | { type: 'play'; path: string; title?: string }
  | { type: 'cmd'; cmd: RemoteCommand }
  | { type: 'req'; kind: 'state' }
  | { type: 'state'; state: RemotePlayerState }
  /** 遥控端已登录，请求服务端给电视发一张登录票据 */
  | { type: 'auth' }
  /** 电视端回复：票据已用上 / 失败 */
  | { type: 'auth-result'; ok: boolean }
  | { type: 'ping' };

export interface RemoteEnvelope<T = RemoteMessage> {
  v: typeof REMOTE_PROTOCOL_VERSION;
  id: string;
  from: RemoteRole;
  to: RemotePeer;
  message: T;
}

/** 服务端通过 SSE 推给某一端的事件 */
export type RemoteServerEvent =
  | { type: 'hello'; role: RemoteRole; code: string; peerOnline: boolean; expiresIn: number }
  | { type: 'presence'; peerOnline: boolean }
  | { type: 'message'; envelope: RemoteEnvelope }
  | { type: 'auth'; ticket: string }
  | { type: 'error'; message: string };

export const REMOTE_STATE_INTERVAL_MS = 3000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 遥控端只能让电视打开站内页面：以 / 开头、不能是 //host 或含协议的地址 */
export function isSafeRemotePath(path: unknown): path is string {
  if (typeof path !== 'string' || path.length > 2048) return false;
  if (!path.startsWith('/') || path.startsWith('//') || path.startsWith('/\\')) return false;
  if (/[\\\r\n]/.test(path)) return false;
  // 控制字符、javascript: 之类（已由「必须 / 开头」排除）
  return !/[\u0000-\u001f]/.test(path);
}

function isRemoteCommand(value: unknown): value is RemoteCommand {
  if (!isRecord(value) || typeof value.name !== 'string') return false;
  switch (value.name) {
    case 'toggle':
    case 'play':
    case 'pause':
    case 'prev':
    case 'next':
    case 'exit':
      return true;
    case 'seek':
      return typeof value.delta === 'number' && Number.isFinite(value.delta) && Math.abs(value.delta) <= 600;
    case 'seekTo':
      return typeof value.seconds === 'number' && Number.isFinite(value.seconds) && value.seconds >= 0 && value.seconds <= 1e7;
    case 'episode':
      return typeof value.index === 'number' && Number.isInteger(value.index) && value.index >= 0 && value.index < 100000;
    default:
      return false;
  }
}

export function isRemotePlayerState(value: unknown): value is RemotePlayerState {
  if (!isRecord(value)) return false;
  return (
    isSafeRemotePath(value.route) &&
    typeof value.title === 'string' &&
    value.title.length <= 300 &&
    typeof value.index === 'number' &&
    typeof value.count === 'number' &&
    typeof value.playing === 'boolean' &&
    typeof value.time === 'number' &&
    typeof value.duration === 'number' &&
    typeof value.needAuth === 'boolean' &&
    typeof value.updatedAt === 'number'
  );
}

export function isRemoteMessage(value: unknown): value is RemoteMessage {
  if (!isRecord(value) || typeof value.type !== 'string') return false;
  switch (value.type) {
    case 'play':
      return isSafeRemotePath(value.path) && (value.title === undefined || (typeof value.title === 'string' && value.title.length <= 300));
    case 'cmd':
      return isRemoteCommand(value.cmd);
    case 'req':
      return value.kind === 'state';
    case 'state':
      return isRemotePlayerState(value.state);
    case 'auth':
    case 'ping':
      return true;
    case 'auth-result':
      return typeof value.ok === 'boolean';
    default:
      return false;
  }
}

/** 校验客户端发来的信封：版本、方向（必须发给对方）、id、消息体 */
export function parseRemoteEnvelope(value: unknown, from: RemoteRole): RemoteEnvelope | null {
  if (!isRecord(value)) return null;
  if (value.v !== REMOTE_PROTOCOL_VERSION) return null;
  if (value.from !== from) return null;
  if (value.to !== (from === 'tv' ? 'rc' : 'tv')) return null;
  if (typeof value.id !== 'string' || value.id.length < 1 || value.id.length > 64) return null;
  if (!isRemoteMessage(value.message)) return null;
  return { v: REMOTE_PROTOCOL_VERSION, id: value.id, from, to: value.to as RemotePeer, message: value.message };
}

/** 只有遥控端可以发、且需要遥控端自己已登录的消息 */
export function requiresLoggedInSender(message: RemoteMessage): boolean {
  return message.type === 'auth';
}

export function randomId(): string {
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}
