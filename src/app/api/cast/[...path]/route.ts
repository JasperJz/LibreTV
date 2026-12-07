import { handleCastStream } from '@/lib/cast-handlers';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * GET/HEAD：按直链签名放行并拉上游（不依赖 cookie）。
 * 路径形如 /api/cast/<gid>/index.m3u8（根播放列表）或 /api/cast/<gid>/c（子资源）。
 */
export async function GET(req: Request, ctx: { params: Promise<{ path: string[] }> }) {
  const { path } = await ctx.params;
  return handleCastStream(req, path);
}

export async function HEAD(req: Request, ctx: { params: Promise<{ path: string[] }> }) {
  const { path } = await ctx.params;
  return handleCastStream(req, path);
}
