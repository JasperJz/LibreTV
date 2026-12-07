import { NextResponse } from 'next/server';
import { joinRoom, verifyToken, type PeerStream } from '@/lib/remote-rooms';
import type { RemoteServerEvent } from '@/lib/remote-protocol';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** SSE 心跳：短于常见反向代理的空闲超时（Azure Container Apps 入口约 4 分钟），保持长连接不被掐 */
const SSE_HEARTBEAT_MS = 20_000;

const HEADERS = {
  'Content-Type': 'text/event-stream; charset=utf-8',
  'Cache-Control': 'no-cache, no-transform',
  Connection: 'keep-alive',
  // nginx 一类代理见到这个头会关掉缓冲，事件才能即时到达
  'X-Accel-Buffering': 'no',
};

/**
 * 遥控配对的长连接（SSE）：电视端与遥控端各持一条。
 * ?token= 建房 / 加入时拿到的令牌。用 SSE 而不是 WebSocket：不需要额外依赖、
 * 经过任何反向代理都能用；下行推事件足够，上行（发消息）走 POST /api/remote/signal。
 */
export async function GET(req: Request) {
  const token = new URL(req.url).searchParams.get('token');
  const encoder = new TextEncoder();
  let controller: ReadableStreamDefaultController<Uint8Array> | null = null;
  let closed = false;
  let heartbeat: ReturnType<typeof setInterval> | null = null;
  let detach: (() => void) | null = null;
  const pending: string[] = [];

  const write = (chunk: string): boolean => {
    if (closed) return false;
    if (!controller) {
      pending.push(chunk);
      return true;
    }
    try {
      controller.enqueue(encoder.encode(chunk));
      return true;
    } catch {
      closed = true;
      return false;
    }
  };

  const peer: PeerStream = {
    send: (event: RemoteServerEvent) => write(`data: ${JSON.stringify(event)}\n\n`),
  };

  const result = joinRoom(token, peer);
  if (!result.ok) {
    return NextResponse.json({ success: false, error: result.error }, { status: result.status });
  }
  const role = verifyToken(token)?.role ?? 'rc';
  peer.send({ type: 'hello', role, code: result.code, peerOnline: result.peerOnline, expiresIn: result.expiresIn });

  const cleanup = () => {
    if (closed) return;
    closed = true;
    if (heartbeat) clearInterval(heartbeat);
    detach?.();
    detach = null;
  };

  const stream = new ReadableStream<Uint8Array>({
    start(c) {
      controller = c;
      for (const chunk of pending.splice(0)) c.enqueue(encoder.encode(chunk));
      heartbeat = setInterval(() => {
        write(': ping\n\n');
      }, SSE_HEARTBEAT_MS);
      heartbeat.unref?.();
      // 客户端断开：清掉这一端的在线状态并通知对方
      req.signal.addEventListener('abort', () => {
        cleanup();
        try {
          c.close();
        } catch {
          /* 已关闭 */
        }
      });
    },
    cancel() {
      cleanup();
    },
  });

  return new Response(stream, { headers: HEADERS });
}
