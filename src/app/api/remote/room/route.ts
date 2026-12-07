import { NextResponse } from 'next/server';
import { CREATE_ROOM_LIMIT, createRoom } from '@/lib/remote-rooms';
import { hitRateLimit } from '@/lib/rate-limit';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * 电视端建遥控房间 → { code, token, expiresAt }。
 * 不要求登录：投影仪往往正是在登录这一步需要手机帮忙，所以只按 IP 限流。
 */
export async function POST(req: Request) {
  const ip = req.headers.get('x-forwarded-for')?.split(',')[0]?.trim() || req.headers.get('x-real-ip') || 'unknown';
  if (!hitRateLimit(`remote-room:${ip}`, CREATE_ROOM_LIMIT.max, CREATE_ROOM_LIMIT.windowMs)) {
    return NextResponse.json({ success: false, error: '建房太频繁，请稍后再试' }, { status: 429 });
  }
  const room = createRoom();
  return NextResponse.json(
    { success: true, code: room.code, token: room.token, expiresAt: room.expiresAt },
    { headers: { 'Cache-Control': 'no-store' } }
  );
}
