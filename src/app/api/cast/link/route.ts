import { handleCastLink } from '@/lib/cast-handlers';

export const runtime = 'nodejs';
/** 签发结果带限时凭证，任何缓存层都不得保存 */
export const dynamic = 'force-dynamic';

/** POST：把一条片源地址签成限时直链（需登录会话） */
export async function POST(req: Request) {
  return handleCastLink(req);
}
