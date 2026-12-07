import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { getSecret } from '@/lib/auth';

/**
 * 投屏直链（「投屏 / 电视自己播」用）：
 *
 * 电视端 DLNA 播放器、手机浏览器自带的投屏引擎、TVBox 之类的播放器，拉流时
 * 既不会带本站 cookie，也不会按我们的要求补 Referer/UA。因此把一条片源变成
 * 「签名 + 限时」的直链：地址本身就是凭证，有效期内任何设备都能取到
 * 主播放列表 / 子播放列表 / 密钥 / 分片，过期即 403。
 *
 * 结构（查询串形式，路径形式会被网关做 URL 归一化，见 proxy-handlers.ts）：
 *   根地址： /api/cast/<gid>/index.m3u8?u=<enc>&e=<exp>&f=<flags>&s=<sig>
 *   子资源： /api/cast/<gid>/c?u=<enc>&e=<exp>&f=<flags>&s=<sig>
 * sig = HMAC-SHA256(secret, "cast|gid|exp|flags|kind|url") 截 16 字节。
 *
 * - 只有已登录的 /api/cast/link 能签出「根」地址；「子」地址只由服务端在改写
 *   播放列表时产生，所以拿到直链的人只能访问这条片源清单里出现过的资源，
 *   不能把本站当成任意网址的开放代理；
 * - 签名不依赖内存状态：容器缩到 0 再冷启动、或换副本，已签发的直链照常可用；
 * - 不依赖 cookie：与 guardRequest 的会话体系完全独立。
 */

export const CAST_BASE = '/api/cast';
/** 默认有效期 12 小时：够看完一部剧，泄漏的影响面也有限 */
export const CAST_LINK_TTL_MS = 12 * 60 * 60 * 1000;
/** 调用方可续期，但单条直链最长 24 小时 */
export const CAST_LINK_MAX_TTL_MS = 24 * 60 * 60 * 1000;
export const CAST_FLAG_ADFILTER = 1 << 0;
export const CAST_FLAG_MAX = CAST_FLAG_ADFILTER;

export type CastKind = 'r' | 'c';

export interface CastGrant {
  /** 随机 16 字节：同一条片源多次签发也互不相同，且让 HMAC 输出不可预测 */
  gid: string;
  expiresAt: number;
  flags: number;
}

export interface CastRequestParams {
  gid: string;
  expiresAt: number;
  flags: number;
  kind: CastKind;
  /** 解码后的上游绝对地址 */
  url: string;
  sig: string;
}

function b64url(buf: Buffer): string {
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function mac(secret: string, p: Omit<CastRequestParams, 'sig'>): string {
  return createHmac('sha256', secret)
    .update(`cast|${p.gid}|${p.expiresAt}|${p.flags}|${p.kind}|${p.url}`, 'utf8')
    .digest('hex')
    .slice(0, 32);
}

export function castSecret(): string {
  return getSecret();
}

function constantTimeEq(a: string, b: string): boolean {
  const ba = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  if (ba.length !== bb.length) {
    // 长度不同也要走一次比较，避免按长度提前返回造成时序差异
    timingSafeEqual(ba, ba);
    return false;
  }
  return timingSafeEqual(ba, bb);
}

/** 签发一条根直链。返回站内绝对路径（不含域名，域名由调用方按请求头补） */
export function createCastGrant(
  url: string,
  opts: { adFilter?: boolean; ttlMs?: number; now?: number; secret?: string } = {}
): { grant: CastGrant; path: string } {
  const now = opts.now ?? Date.now();
  const ttl = Math.min(Math.max(opts.ttlMs ?? CAST_LINK_TTL_MS, 60_000), CAST_LINK_MAX_TTL_MS);
  const grant: CastGrant = {
    gid: randomBytes(16).toString('hex'),
    expiresAt: now + ttl,
    flags: (opts.adFilter ? CAST_FLAG_ADFILTER : 0) & CAST_FLAG_MAX,
  };
  return { grant, path: castRootPath(grant, url, opts.secret ?? castSecret()) };
}

export function castRootPath(grant: CastGrant, url: string, secret: string): string {
  const base = { gid: grant.gid, expiresAt: grant.expiresAt, flags: grant.flags };
  const qs = new URLSearchParams({
    u: b64url(Buffer.from(url, 'utf8')),
    e: String(grant.expiresAt),
    f: String(grant.flags),
    s: mac(secret, { ...base, kind: 'r', url }),
  });
  return `${CAST_BASE}/${grant.gid}/index.m3u8?${qs.toString()}`;
}

/** 播放列表里出现的一个子资源（子清单 / 密钥 / 初始化段 / 分片）对应的本站地址（站内绝对路径） */
export function castChildPath(grant: CastGrant, absoluteUrl: string, secret: string): string {
  const qs = new URLSearchParams({
    u: b64url(Buffer.from(absoluteUrl, 'utf8')),
    e: String(grant.expiresAt),
    f: String(grant.flags),
    s: mac(secret, { gid: grant.gid, expiresAt: grant.expiresAt, flags: grant.flags, kind: 'c', url: absoluteUrl }),
  });
  return `${CAST_BASE}/${grant.gid}/c?${qs.toString()}`;
}

/** 从请求路径 + 查询串还原参数；格式不合法返回 null（由调用方回 400） */
export function parseCastRequest(pathSegments: string[], searchParams: URLSearchParams): CastRequestParams | null {
  if (pathSegments.length !== 2) return null;
  const [gid, kindPart] = pathSegments;
  if (!/^[0-9a-f]{32}$/.test(gid)) return null;
  const kind: CastKind | null = kindPart === 'index.m3u8' ? 'r' : kindPart === 'c' ? 'c' : null;
  if (!kind) return null;
  const enc = searchParams.get('u');
  const e = Number(searchParams.get('e'));
  const f = Number(searchParams.get('f'));
  const sig = searchParams.get('s');
  if (!enc || !Number.isInteger(e) || !Number.isInteger(f) || !sig) return null;
  let url: string;
  try {
    url = Buffer.from(enc, 'base64url').toString('utf8');
  } catch {
    return null;
  }
  if (!url) return null;
  return { gid, expiresAt: e, flags: f, kind, url, sig };
}

/** 校验签名与有效期。now 可注入便于测试 */
export function verifyCastRequest(p: CastRequestParams, secret: string, now = Date.now()): 'ok' | 'expired' | 'bad' {
  if (!Number.isFinite(p.expiresAt) || p.flags < 0 || p.flags > CAST_FLAG_MAX) return 'bad';
  if (!constantTimeEq(p.sig, mac(secret, p))) return 'bad';
  if (p.expiresAt <= now) return 'expired';
  return 'ok';
}

/** 签名校验通过后，把参数还原成 grant，供改写播放列表时签子资源 */
export function grantOf(p: CastRequestParams): CastGrant {
  return { gid: p.gid, expiresAt: p.expiresAt, flags: p.flags };
}
