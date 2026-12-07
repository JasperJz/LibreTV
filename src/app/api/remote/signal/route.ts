import { NextResponse } from 'next/server';
import { guardRequest } from '@/lib/api-guard';
import { deliver, requestAuth, verifyToken } from '@/lib/remote-rooms';
import { parseRemoteEnvelope, requiresLoggedInSender } from '@/lib/remote-protocol';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * 发一条消息给对方：body = { token, envelope }。
 * token 标识发送者（角色与房间都从令牌里来）；envelope 见 remote-protocol.ts。
 * 「授权电视登录」(type=auth) 额外要求发送者自己已登录。
 */
export async function POST(req: Request) {
  let token: unknown;
  let rawEnvelope: unknown;
  try {
    const body = (await req.json()) as { token?: unknown; envelope?: unknown };
    token = body.token;
    rawEnvelope = body.envelope;
  } catch {
    return NextResponse.json({ success: false, error: '请求格式错误' }, { status: 400 });
  }
  const claims = verifyToken(token);
  if (!claims) return NextResponse.json({ success: false, error: '令牌无效或已过期' }, { status: 403 });

  const envelope = parseRemoteEnvelope(rawEnvelope, claims.role);
  if (!envelope) return NextResponse.json({ success: false, error: '消息格式不对' }, { status: 400 });

  if (requiresLoggedInSender(envelope.message)) {
    const denied = guardRequest(req);
    if (denied) return denied;
    const ok = requestAuth(token);
    return NextResponse.json(
      { success: ok, delivered: ok ? 1 : 0, error: ok ? undefined : '电视端不在线' },
      { status: ok ? 200 : 404, headers: { 'Cache-Control': 'no-store' } }
    );
  }

  const delivered = deliver(token, envelope);
  return NextResponse.json({ success: true, delivered }, { headers: { 'Cache-Control': 'no-store' } });
}
