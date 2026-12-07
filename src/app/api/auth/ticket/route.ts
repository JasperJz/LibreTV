import { NextResponse } from 'next/server';
import { SESSION_COOKIE, isPasswordConfigured, signSession } from '@/lib/auth';
import { consumeTicket } from '@/lib/remote-rooms';
import { hitRateLimit } from '@/lib/rate-limit';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * 电视端用遥控端申请的一次性票据换会话 cookie（投影仪上不用再用遥控器敲密码）。
 * 票据由已登录的遥控端触发、服务端生成、只推给房间里的电视端，120 秒内单次有效。
 */
export async function POST(req: Request) {
  if (!isPasswordConfigured()) {
    return NextResponse.json(
      { success: false, error: '服务器未设置 PASSWORD 环境变量，请联系管理员配置' },
      { status: 503 }
    );
  }
  const ip = req.headers.get('x-forwarded-for')?.split(',')[0]?.trim() || req.headers.get('x-real-ip') || 'unknown';
  if (!hitRateLimit(`auth-ticket:${ip}`, 10, 60_000)) {
    return NextResponse.json({ success: false, error: '尝试次数过多，请稍后再试' }, { status: 429 });
  }

  let code: unknown;
  let ticket: unknown;
  try {
    const body = (await req.json()) as { code?: unknown; ticket?: unknown };
    code = body.code;
    ticket = body.ticket;
  } catch {
    return NextResponse.json({ success: false, error: '请求格式错误' }, { status: 400 });
  }

  if (!consumeTicket(code, ticket)) {
    return NextResponse.json({ success: false, error: '票据无效或已过期，请在手机上重新点「授权电视登录」' }, { status: 401 });
  }

  const { token, expiresAt } = signSession();
  const res = NextResponse.json({ success: true, expiresAt });
  // 与 /api/auth 同一套 Cookie 策略：COOKIE_SECURE 显式覆盖，否则按 x-forwarded-proto 推导
  const secure =
    process.env.COOKIE_SECURE === 'true'
      ? true
      : process.env.COOKIE_SECURE === 'false'
        ? false
        : (req.headers.get('x-forwarded-proto')?.split(',')[0]?.trim() ?? 'http') === 'https';
  res.cookies.set(SESSION_COOKIE, token, {
    httpOnly: true,
    sameSite: 'lax',
    secure,
    maxAge: Math.floor((expiresAt - Date.now()) / 1000),
    path: '/',
  });
  return res;
}
