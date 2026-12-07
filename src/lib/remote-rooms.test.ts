import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  consumeTicket,
  createRoom,
  deliver,
  issueRemoteToken,
  joinRoom,
  MAX_REMOTES_PER_ROOM,
  requestAuth,
  resetRooms,
  roomCount,
  roomExists,
  ROOM_TTL_MS,
  TICKET_TTL_MS,
  verifyToken,
} from './remote-rooms';

type Event = { type: string; [k: string]: unknown };

function fakeStream() {
  const events: Event[] = [];
  return {
    events,
    send: (event: Event) => {
      events.push(event);
      return true;
    },
  };
}

function env() {
  return { v: 1 as const, id: 'm1', from: 'rc' as const, to: 'tv' as const, message: { type: 'cmd' as const, cmd: { name: 'toggle' as const } } };
}

const PASSWORD = process.env.PASSWORD;

describe('remote-rooms：配对房间（内存）', () => {
  beforeEach(() => {
    process.env.PASSWORD = 'dev-password';
    resetRooms();
  });
  afterEach(() => {
    if (PASSWORD === undefined) delete process.env.PASSWORD;
    else process.env.PASSWORD = PASSWORD;
    resetRooms();
  });

  it('建房：6 位数字码 + 电视令牌（12 小时）', () => {
    const now = Date.now();
    const room = createRoom(now);
    expect(room.code).toMatch(/^\d{6}$/);
    const claims = verifyToken(room.token, now);
    expect(claims).toMatchObject({ code: room.code, role: 'tv' });
    expect(roomExists(room.code, now)).toBe(true);
    expect(roomCount()).toBe(1);
  });

  it('遥控端加入后：双方都收到「对方在线」；电视断开后遥控端收到离线', () => {
    const now = Date.now();
    const room = createRoom(now);
    const tv = fakeStream();
    expect(joinRoom(room.token, tv, now).ok).toBe(true);

    const rcToken = issueRemoteToken(room.code, now)!;
    const rc = fakeStream();
    const joined = joinRoom(rcToken, rc, now);
    expect(joined.ok).toBe(true);
    if (!joined.ok) return;
    expect(joined.peerOnline).toBe(true);
    // 刚加入的一方收 hello（由 SSE 路由推），这里不该再收 presence；电视那边要收到「对方在线」
    expect(rc.events).toEqual([]);
    expect(tv.events.at(-1)).toEqual({ type: 'presence', peerOnline: true });
    expect(tv.events.at(-1)).toEqual({ type: 'presence', peerOnline: true });

    joined.detach();
    expect(tv.events.at(-1)).toEqual({ type: 'presence', peerOnline: false });
  });

  it('坏令牌 403；房间过期 404；伪造签名 / 改角色 → 令牌无效', () => {
    const now = Date.now();
    const room = createRoom(now);
    const bad = joinRoom('not-a-token', fakeStream(), now);
    expect(bad).toMatchObject({ ok: false, status: 403 });

    const expired = createRoom(now - ROOM_TTL_MS - 1);
    const late = joinRoom(expired.token, fakeStream(), now);
    expect(late).toMatchObject({ ok: false, status: 404 });

    // 篡改 payload：把遥控令牌的角色改成电视
    const rcToken = issueRemoteToken(room.code, now)!;
    const [payload, sig] = rcToken.split('.');
    const forged = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')), role: 'tv' })).toString('base64url');
    expect(verifyToken(`${forged}.${sig}`, now)).toBeNull();
    expect(joinRoom(`${forged}.${sig}`, fakeStream(), now)).toMatchObject({ ok: false, status: 403 });
  });

  it('消息投递：遥控 → 电视；伪造方向（遥控令牌发 from:tv）送达 0；电视不在线送达 0', () => {
    const now = Date.now();
    const room = createRoom(now);
    const rcToken = issueRemoteToken(room.code, now)!;
    expect(deliver(rcToken, env(), now)).toBe(0);

    const tv = fakeStream();
    joinRoom(room.token, tv, now);
    expect(deliver(rcToken, env(), now)).toBe(1);
    expect(tv.events.at(-1)).toEqual({ type: 'message', envelope: env() });

    const spoofed = { ...env(), from: 'tv' as const, to: 'rc' as const };
    expect(deliver(rcToken, spoofed, now)).toBe(0);
  });

  it('电视 → 所有遥控端都收到', () => {
    const now = Date.now();
    const room = createRoom(now);
    joinRoom(room.token, fakeStream(), now);
    const a = fakeStream();
    const b = fakeStream();
    const ta = issueRemoteToken(room.code, now)!;
    const tb = issueRemoteToken(room.code, now)!;
    joinRoom(ta, a, now);
    joinRoom(tb, b, now);

    const state = {
      v: 1 as const,
      id: 's1',
      from: 'tv' as const,
      to: 'rc' as const,
      message: {
        type: 'state' as const,
        state: { route: '/watch?source=demo', title: '片名', index: 0, count: 1, playing: true, time: 1, duration: 2, needAuth: false, updatedAt: now },
      },
    };
    expect(deliver(room.token, state, now)).toBe(2);
    expect(a.events.at(-1)).toMatchObject({ type: 'message', envelope: { id: 's1' } });
    expect(b.events.at(-1)).toMatchObject({ type: 'message', envelope: { id: 's1' } });
  });

  it('授权电视登录：只有遥控端能申请、电视必须在线；票据只发给电视、120 秒内单次有效', () => {
    const now = Date.now();
    const room = createRoom(now);
    const rcToken = issueRemoteToken(room.code, now)!;

    // 电视不在线：申请不了
    expect(requestAuth(rcToken, now)).toBe(false);
    const tv = fakeStream();
    joinRoom(room.token, tv, now);

    // 电视令牌不能申请
    expect(requestAuth(room.token, now)).toBe(false);
    expect(requestAuth(rcToken, now)).toBe(true);
    const event = tv.events.at(-1)!;
    expect(event.type).toBe('auth');
    const ticket = String(event.ticket);
    expect(ticket).toMatch(/^[0-9a-f]{32}$/);

    // 遥控端自己的流里没有票据
    const rc = fakeStream();
    joinRoom(rcToken, rc, now);
    expect(JSON.stringify(rc.events)).not.toContain(ticket);

    // 错码不行；正确票据 60 秒内可用，且只能用一次
    expect(consumeTicket('000000', ticket, now)).toBe(false);
    expect(consumeTicket(room.code, ticket, now + 60_000)).toBe(true);
    expect(consumeTicket(room.code, ticket, now + 60_001)).toBe(false);

    // 再申请一张：超过 120 秒就失效
    expect(requestAuth(rcToken, now + 70_000)).toBe(true);
    const late = String(tv.events.at(-1)!.ticket);
    expect(consumeTicket(room.code, late, now + 70_000 + TICKET_TTL_MS + 1)).toBe(false);
    expect(consumeTicket(room.code, late, now + 70_000 + TICKET_TTL_MS + 2)).toBe(false);

    // 有人拿错票据来试，真票据也一起作废（宁可让手机重点一次）
    expect(requestAuth(rcToken, now + 80_000)).toBe(true);
    const third = String(tv.events.at(-1)!.ticket);
    expect(consumeTicket(room.code, 'f'.repeat(32), now + 80_001)).toBe(false);
    expect(consumeTicket(room.code, third, now + 80_002)).toBe(false);
  });

  it('电视重连会顶掉旧连接', () => {
    const now = Date.now();
    const room = createRoom(now);
    const first = fakeStream();
    joinRoom(room.token, first, now);
    const rcToken = issueRemoteToken(room.code, now)!;
    expect(deliver(rcToken, env(), now)).toBe(1);

    const firstCount = first.events.length;
    const second = fakeStream();
    joinRoom(room.token, second, now + 1);
    expect(deliver(rcToken, env(), now + 1)).toBe(1);
    expect(second.events.at(-1)).toMatchObject({ type: 'message' });
    // 旧连接不再收到新消息
    expect(first.events).toHaveLength(firstCount);
  });

  it(`一个房间最多 ${MAX_REMOTES_PER_ROOM} 个遥控器，多出来的 429`, () => {
    const now = Date.now();
    const room = createRoom(now);
    for (let i = 0; i < MAX_REMOTES_PER_ROOM; i += 1) {
      expect(joinRoom(issueRemoteToken(room.code, now)!, fakeStream(), now).ok).toBe(true);
    }
    expect(joinRoom(issueRemoteToken(room.code, now)!, fakeStream(), now)).toMatchObject({ ok: false, status: 429 });
  });
});
