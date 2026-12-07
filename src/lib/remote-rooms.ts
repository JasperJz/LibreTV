/**
 * 遥控配对的房间管理（服务端内存态）。
 *
 * - 电视端建房间得到「6 位房间码 + 电视令牌」；手机端用房间码加入得到「遥控令牌」。
 * - 令牌 = base64url(JSON{code, role, exp}).HMAC，签名密钥由站点密钥派生（带 remote-room 前缀），
 *   所以令牌校验不依赖内存；房间本身（谁在线、往哪转发）在内存里——副本缩到 0 再拉起后房间消失，
 *   电视端会自动重建房间并显示新房间码（见 tv-remote-host.tsx）。
 * - 房间 2 小时无活动过期，有活动就顺延，最长 12 小时；同 IP 建房 / 加入都限流。
 * - 「授权电视登录」：已登录的遥控端发 auth，服务端生成单次票据（120 秒）推给电视，
 *   电视拿票据换会话 cookie；遥控端拿不到电视的会话，房间码被看到也换不出登录态。
 */
import { createHmac, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import { getSecret } from './auth';
import type { RemoteEnvelope, RemoteRole, RemoteServerEvent } from './remote-protocol';

export const ROOM_TTL_MS = 2 * 60 * 60 * 1000;
export const ROOM_MAX_LIFETIME_MS = 12 * 60 * 60 * 1000;
export const TICKET_TTL_MS = 120_000;
export const MAX_ROOMS = 200;
export const MAX_REMOTES_PER_ROOM = 8;
/** 建房：每 IP 每小时最多 20 次；加入：每 IP 每 10 分钟最多 20 次 */
export const CREATE_ROOM_LIMIT = { max: 20, windowMs: 60 * 60 * 1000 } as const;
export const JOIN_ROOM_LIMIT = { max: 20, windowMs: 10 * 60 * 1000 } as const;

export interface PeerStream {
  /** 推一条事件；连接已断开返回 false */
  send(event: RemoteServerEvent): boolean;
}

interface Peer {
  token: string;
  stream: PeerStream;
}

interface Room {
  code: string;
  createdAt: number;
  expiresAt: number;
  tv: Peer | null;
  remotes: Peer[];
  ticket: { value: string; expiresAt: number } | null;
}

export interface RoomTokenClaims {
  code: string;
  role: RemoteRole;
  /** 硬上限（毫秒时间戳） */
  exp: number;
  /** 每次签发唯一的随机串：同一房间同一毫秒签出的两个令牌也不同，重连判定才不会误伤另一台设备 */
  jti: string;
}

// 房间表挂在 globalThis 上：开发模式下每个路由各自打包一份模块，模块级变量不共享，
// 会出现「刚建的房间在 /api/remote/events 里查不到」；生产环境单进程同样安全。
interface RemoteRoomsGlobal {
  __libretvRemoteRooms?: Map<string, Room>;
}
const globalStore = globalThis as typeof globalThis & RemoteRoomsGlobal;
const rooms: Map<string, Room> = (globalStore.__libretvRemoteRooms ??= new Map<string, Room>());

function b64url(buf: Buffer): string {
  return buf.toString('base64url');
}

function timingSafeEqualString(a: string, b: string): boolean {
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ba.length !== bb.length) return false;
  return timingSafeEqual(ba, bb);
}

function signingKey(): Buffer {
  return createHmac('sha256', getSecret()).update('remote-room').digest();
}

function sign(payload: string): string {
  return createHmac('sha256', signingKey()).update(payload).digest('base64url');
}

export function issueToken(claims: Omit<RoomTokenClaims, 'jti'> & { jti?: string }): string {
  const payload = b64url(
    Buffer.from(JSON.stringify({ ...claims, jti: claims.jti ?? randomBytes(4).toString('hex') }), 'utf8')
  );
  return `${payload}.${sign(payload)}`;
}

/** 校验令牌签名与字段；不看房间是否还在（那是 joinRoom 的事） */
export function verifyToken(token: unknown, now = Date.now()): RoomTokenClaims | null {
  if (typeof token !== 'string' || token.length > 512) return null;
  const dot = token.indexOf('.');
  if (dot <= 0) return null;
  const payload = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  if (!timingSafeEqualString(sig, sign(payload))) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null) return null;
  const p = parsed as Record<string, unknown>;
  if (typeof p.code !== 'string' || !/^\d{6}$/.test(p.code)) return null;
  if (p.role !== 'tv' && p.role !== 'rc') return null;
  if (typeof p.exp !== 'number' || !Number.isFinite(p.exp) || p.exp <= now) return null;
  return { code: p.code, role: p.role, exp: p.exp, jti: typeof p.jti === 'string' ? p.jti : '' };
}

function sweep(now: number): void {
  for (const [code, room] of rooms) {
    if (room.expiresAt <= now) rooms.delete(code);
  }
}

/** 清掉过期房间；满员时淘汰最早创建的 */
function makeRoom(now: number): Room {
  sweep(now);
  if (rooms.size >= MAX_ROOMS) {
    const oldest = [...rooms.values()].sort((a, b) => a.createdAt - b.createdAt)[0];
    if (oldest) rooms.delete(oldest.code);
  }
  let code = '';
  for (let i = 0; i < 20; i += 1) {
    code = String(randomInt(0, 1_000_000)).padStart(6, '0');
    if (!rooms.has(code)) break;
  }
  const room: Room = { code, createdAt: now, expiresAt: now + ROOM_TTL_MS, tv: null, remotes: [], ticket: null };
  rooms.set(code, room);
  return room;
}

export interface CreatedRoom {
  code: string;
  token: string;
  expiresAt: number;
}

/** 电视端建房间（调用方负责限流） */
export function createRoom(now = Date.now()): CreatedRoom {
  const room = makeRoom(now);
  return {
    code: room.code,
    token: issueToken({ code: room.code, role: 'tv', exp: room.createdAt + ROOM_MAX_LIFETIME_MS }),
    expiresAt: room.expiresAt,
  };
}

function touch(room: Room, now: number): void {
  room.expiresAt = Math.min(room.createdAt + ROOM_MAX_LIFETIME_MS, now + ROOM_TTL_MS);
}

function detach(peer: Peer | null): void {
  if (peer) peer.stream = { send: () => false };
}

export type JoinResult =
  | { ok: true; code: string; peerOnline: boolean; expiresIn: number; detach: () => void }
  | { ok: false; status: 400 | 403 | 404 | 429; error: string };

/**
 * 以令牌加入房间（SSE 连接建立时调用）。同一令牌重连会顶掉旧连接。
 * 返回的 detach 在 SSE 断开时调用，用于把这一端标记为离线并通知对方。
 */
export function joinRoom(token: unknown, stream: PeerStream, now = Date.now()): JoinResult {
  const claims = verifyToken(token, now);
  if (!claims) return { ok: false, status: 403, error: '令牌无效或已过期' };
  const room = rooms.get(claims.code);
  if (!room || room.expiresAt <= now) {
    rooms.delete(claims.code);
    return { ok: false, status: 404, error: '房间已过期' };
  }
  touch(room, now);
  const peer: Peer = { token: token as string, stream };
  const peerOnline = claims.role === 'tv' ? room.remotes.length > 0 : room.tv !== null;
  if (claims.role === 'tv') {
    detach(room.tv);
    room.tv = peer;
  } else {
    // 同一令牌重连：先移除旧连接，再检查人数
    room.remotes = room.remotes.filter((p) => p.token !== token);
    if (room.remotes.length >= MAX_REMOTES_PER_ROOM) {
      return { ok: false, status: 429, error: '这个房间的遥控器太多了' };
    }
    room.remotes.push(peer);
  }
  // 刚加入的一方马上会收到 hello，不需要再收一条 presence
  notifyPresence(room, peer);
  return {
    ok: true,
    code: room.code,
    peerOnline,
    expiresIn: room.expiresAt - now,
    detach: () => {
      const current = rooms.get(claims.code);
      if (!current) return;
      if (claims.role === 'tv') {
        if (current.tv === peer) current.tv = null;
      } else {
        current.remotes = current.remotes.filter((p) => p !== peer);
      }
      notifyPresence(current);
    },
  };
}

function notifyPresence(room: Room, except?: Peer): void {
  const tvOnline = room.tv !== null;
  for (const r of room.remotes) {
    if (r !== except) r.stream.send({ type: 'presence', peerOnline: tvOnline });
  }
  if (room.tv && room.tv !== except) {
    room.tv.stream.send({ type: 'presence', peerOnline: room.remotes.length > 0 });
  }
}

/**
 * 把一条消息转给对方。返回送达的连接数（对方不在线返回 0）。
 * 发送者用令牌标识；消息体与方向由调用方用 parseRemoteEnvelope 校验过。
 */
export function deliver(senderToken: unknown, envelope: RemoteEnvelope, now = Date.now()): number {
  const claims = verifyToken(senderToken, now);
  if (!claims) return 0;
  const room = rooms.get(claims.code);
  if (!room || room.expiresAt <= now) return 0;
  // 只能按自己的角色发给对方：遥控端的 to 必须是 tv，反之亦然（防伪造方向）
  if (envelope.from !== claims.role) return 0;
  touch(room, now);
  let sent = 0;
  const event: RemoteServerEvent = { type: 'message', envelope };
  if (envelope.to === 'tv' && room.tv) {
    if (room.tv.stream.send(event)) sent += 1;
  } else if (envelope.to === 'rc') {
    for (const r of room.remotes) {
      if (r.stream.send(event)) sent += 1;
    }
  }
  return sent;
}

/** 遥控端（已登录）请求给电视发登录票据；电视不在线返回 false */
export function requestAuth(rcToken: unknown, now = Date.now()): boolean {
  const claims = verifyToken(rcToken, now);
  if (!claims || claims.role !== 'rc') return false;
  const room = rooms.get(claims.code);
  if (!room || room.expiresAt <= now || !room.tv) return false;
  const value = randomBytes(16).toString('hex');
  room.ticket = { value, expiresAt: now + TICKET_TTL_MS };
  touch(room, now);
  return room.tv.stream.send({ type: 'auth', ticket: value });
}

/** 电视端用票据换会话：单次、120 秒内有效 */
export function consumeTicket(code: unknown, ticket: unknown, now = Date.now()): boolean {
  if (typeof code !== 'string' || typeof ticket !== 'string' || ticket.length !== 32) return false;
  const room = rooms.get(code);
  if (!room || room.expiresAt <= now || !room.ticket) return false;
  const current = room.ticket;
  room.ticket = null;
  if (current.expiresAt <= now) return false;
  return timingSafeEqualString(current.value, ticket);
}

/** 房间码对应的房间是否还在（手机端输入房间码时先查一下，给出明确提示） */
export function roomExists(code: unknown, now = Date.now()): code is string {
  if (typeof code !== 'string' || !/^\d{6}$/.test(code)) return false;
  const room = rooms.get(code);
  return !!room && room.expiresAt > now;
}

/** 给遥控端签令牌：房间必须存在；有效期与房间硬上限一致 */
export function issueRemoteToken(code: string, now = Date.now()): string {
  const room = rooms.get(code);
  const exp = room ? room.createdAt + ROOM_MAX_LIFETIME_MS : now + ROOM_TTL_MS;
  return issueToken({ code, role: 'rc', exp });
}

/** 测试与诊断用：当前房间数 */
export function roomCount(): number {
  return rooms.size;
}

export function resetRooms(): void {
  rooms.clear();
}
