import { NextResponse } from 'next/server';
import { guardRequest } from '@/lib/api-guard';
import { JOIN_ROOM_LIMIT, issueRemoteToken, roomExists } from '@/lib/remote-rooms';
import { hitRateLimit } from '@/lib/rate-limit';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * 手机 / 电脑端输入房间码加入 → { token }，随后用 token 连 /api/remote/events。
 * 需要登录：遥控端本身要能调站内接口（搜索、选片、授权电视）。
 */
export async function POST(req: Request) {
  const denied = guardRequest(req);
  if (denied) return denied;

  let code: unknown;
  try {
    const body = (await req.json()) as { code?: unknown };
    code = body.code;
  } catch {
    return NextResponse.json({ success: false, error: '请求格式错误' }, { status: 400 });
  }
  if (typeof code !== 'string') return NextResponse.json({ success: false, error: '请输入房间码' }, { status: 400 });
  const normalized = code.trim();
  if (!/^\d{6}$/.test(normalized)) {
    return NextResponse.json({ success: false, error: '房间码是 6 位数字' }, { status: 400 });
  }
  const ip = req.headers.get('x-forwarded-for')?.split(',')[0]?.trim() || req.headers.get('x-real-ip') || 'unknown';
  if (!hitRateLimit(`remote-join:${ip}`, JOIN_ROOM_LIMIT.max, JOIN_ROOM_LIMIT.windowMs)) {
    return NextResponse.json({ success: false, error: '尝试次数过多，请 10 分钟后再试' }, { status: 429 });
  }
  if (!roomExists(normalized)) {
    return NextResponse.json({ success: false, error: '房间码不对或已过期，请在电视上重新打开配对码' }, { status: 404 });
  }
  return NextResponse.json(
    { success: true, token: issueRemoteToken(normalized) },
    { headers: { 'Cache-Control': 'no-store' } }
  );
}
