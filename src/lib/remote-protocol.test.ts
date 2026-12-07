import { describe, expect, it } from 'vitest';
import {
  isRemoteMessage,
  isRemotePlayerState,
  isSafeRemotePath,
  parseRemoteEnvelope,
  randomId,
  REMOTE_PROTOCOL_VERSION,
  requiresLoggedInSender,
  type RemoteMessage,
  type RemotePlayerState,
} from './remote-protocol';

const state: RemotePlayerState = {
  route: '/watch?source=demo&id=1&index=0',
  title: '示例',
  index: 0,
  count: 12,
  playing: true,
  time: 30,
  duration: 2400,
  needAuth: false,
  updatedAt: Date.now(),
};

function envelope(message: RemoteMessage, from: 'rc' | 'tv' = 'rc') {
  return { v: REMOTE_PROTOCOL_VERSION, id: 'abc123', from, to: from === 'rc' ? 'tv' : 'rc', message };
}

describe('isSafeRemotePath：遥控端只能让电视打开站内页面', () => {
  it('接受站内路径', () => {
    expect(isSafeRemotePath('/')).toBe(true);
    expect(isSafeRemotePath('/watch?source=demo&id=1&title=%E7%A4%BA')).toBe(true);
  });

  it('拒绝外站、协议相对地址、反斜杠、控制字符', () => {
    expect(isSafeRemotePath('https://evil.example/')).toBe(false);
    expect(isSafeRemotePath('//evil.example/')).toBe(false);
    expect(isSafeRemotePath('/\\evil.example')).toBe(false);
    expect(isSafeRemotePath('/watch\n')).toBe(false);
    expect(isSafeRemotePath('javascript:alert(1)')).toBe(false);
    expect(isSafeRemotePath('watch')).toBe(false);
    expect(isSafeRemotePath('/' + 'a'.repeat(2048))).toBe(false);
    expect(isSafeRemotePath(undefined)).toBe(false);
  });
});

describe('isRemoteMessage：消息体校验', () => {
  it('合法的播放 / 命令 / 状态消息', () => {
    expect(isRemoteMessage({ type: 'play', path: '/watch?source=demo', title: '片名' })).toBe(true);
    expect(isRemoteMessage({ type: 'cmd', cmd: { name: 'toggle' } })).toBe(true);
    expect(isRemoteMessage({ type: 'cmd', cmd: { name: 'seek', delta: -10 } })).toBe(true);
    expect(isRemoteMessage({ type: 'cmd', cmd: { name: 'seekTo', seconds: 90 } })).toBe(true);
    expect(isRemoteMessage({ type: 'cmd', cmd: { name: 'episode', index: 3 } })).toBe(true);
    expect(isRemoteMessage({ type: 'req', kind: 'state' })).toBe(true);
    expect(isRemoteMessage({ type: 'state', state })).toBe(true);
    expect(isRemoteMessage({ type: 'auth' })).toBe(true);
    expect(isRemoteMessage({ type: 'auth-result', ok: true })).toBe(true);
    expect(isRemoteMessage({ type: 'ping' })).toBe(true);
  });

  it('越界的数值、外站地址、未知类型一律拒绝', () => {
    expect(isRemoteMessage({ type: 'cmd', cmd: { name: 'seek', delta: 601 } })).toBe(false);
    expect(isRemoteMessage({ type: 'cmd', cmd: { name: 'seek', delta: Number.NaN } })).toBe(false);
    expect(isRemoteMessage({ type: 'cmd', cmd: { name: 'seekTo', seconds: -1 } })).toBe(false);
    expect(isRemoteMessage({ type: 'cmd', cmd: { name: 'episode', index: 1.5 } })).toBe(false);
    expect(isRemoteMessage({ type: 'cmd', cmd: { name: 'rm -rf' } })).toBe(false);
    expect(isRemoteMessage({ type: 'play', path: 'https://evil.example/' })).toBe(false);
    expect(isRemoteMessage({ type: 'play', path: '/watch', title: 'x'.repeat(301) })).toBe(false);
    expect(isRemoteMessage({ type: 'req', kind: 'cookie' })).toBe(false);
    expect(isRemoteMessage({ type: 'grant-admin' })).toBe(false);
    expect(isRemoteMessage(null)).toBe(false);
    expect(isRemoteMessage('ping')).toBe(false);
  });

  it('播放状态：字段齐全且类型正确才算', () => {
    expect(isRemotePlayerState(state)).toBe(true);
    expect(isRemotePlayerState({ ...state, route: 'https://evil.example/' })).toBe(false);
    expect(isRemotePlayerState({ ...state, playing: 'yes' })).toBe(false);
    expect(isRemotePlayerState({ ...state, title: 'x'.repeat(301) })).toBe(false);
  });
});

describe('parseRemoteEnvelope：版本、方向、id 都要对', () => {
  it('遥控端 → 电视 的合法信封', () => {
    const env = envelope({ type: 'cmd', cmd: { name: 'toggle' } });
    expect(parseRemoteEnvelope(env, 'rc')).toEqual(env);
  });

  it('from 必须等于令牌角色，to 必须是对方', () => {
    // 遥控端冒充电视端
    expect(parseRemoteEnvelope(envelope({ type: 'ping' }, 'tv'), 'rc')).toBeNull();
    // 发给自己
    expect(parseRemoteEnvelope({ ...envelope({ type: 'ping' }), to: 'rc' }, 'rc')).toBeNull();
  });

  it('版本不对 / id 不合法 / 消息体不合法 都拒绝', () => {
    expect(parseRemoteEnvelope({ ...envelope({ type: 'ping' }), v: 2 }, 'rc')).toBeNull();
    expect(parseRemoteEnvelope({ ...envelope({ type: 'ping' }), id: '' }, 'rc')).toBeNull();
    expect(parseRemoteEnvelope({ ...envelope({ type: 'ping' }), id: 'x'.repeat(65) }, 'rc')).toBeNull();
    expect(parseRemoteEnvelope(envelope({ type: 'nope' } as unknown as RemoteMessage), 'rc')).toBeNull();
    expect(parseRemoteEnvelope(undefined, 'rc')).toBeNull();
  });
});

describe('权限与工具', () => {
  it('只有 auth 消息要求发送者已登录', () => {
    expect(requiresLoggedInSender({ type: 'auth' })).toBe(true);
    expect(requiresLoggedInSender({ type: 'play', path: '/' })).toBe(false);
    expect(requiresLoggedInSender({ type: 'cmd', cmd: { name: 'toggle' } })).toBe(false);
  });

  it('randomId 是 16 位十六进制', () => {
    const id = randomId();
    expect(id).toMatch(/^[0-9a-f]{16}$/);
    expect(randomId()).not.toBe(id);
  });
});
