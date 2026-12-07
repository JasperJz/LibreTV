import type { SourceConfig } from './types';

/**
 * 投屏直链「签发接口」的请求 / 响应形状，以及预检原因的文案。
 * 纯数据：服务端（cast-probe / cast-handlers）和浏览器（client-api / CastPanel）共用。
 */

/** 确定取不到的原因 */
export type CastProbeBlock = 'region' | 'forbidden' | 'gone' | 'upstream' | 'webpage';

export type CastProbeVerdict =
  | { verdict: 'ok'; playlist: 'master' | 'media' | null; status: number; ms: number }
  | { verdict: CastProbeBlock; status: number; ms: number; detail?: string }
  | { verdict: 'unknown'; status: number | null; ms: number; detail: string };

export const CAST_PROBE_BLOCKS: readonly CastProbeBlock[] = [
  'region',
  'forbidden',
  'gone',
  'upstream',
  'webpage',
];

export const CAST_BLOCK_INFO: Record<CastProbeBlock, { label: string; message: string }> = {
  region: {
    label: '片源按地区拒绝',
    message:
      '片源 CDN 拒绝了本站服务器所在的地区（返回 region has been denied）。这条线路投不了，请换线路或来源。',
  },
  forbidden: {
    label: '片源拒绝访问',
    message: '片源返回 401 / 403，可能校验来源页，也可能封了服务器的地址。请换线路或来源。',
  },
  gone: {
    label: '片源地址取不到',
    message:
      '片源返回 404：地址已失效，或者片源对服务器所在地区隐藏了内容。请换线路或来源。',
  },
  upstream: {
    label: '片源服务器出错',
    message: '片源返回 5xx，服务器暂时取不到。稍后重试，或换线路 / 来源。',
  },
  webpage: {
    label: '这不是视频地址',
    message: '这个地址打开的是网页（需要来源页），播放器播不了。请换 m3u8 线路。',
  },
};

/** 试过但不行的地址 */
export interface CastTriedItem {
  sourceName: string;
  line: string;
  reason: CastProbeVerdict['verdict'];
  status: number | null;
}

/** 最终签发的地址来自哪里（和用户点的不是同一条时才有） */
export interface CastVia {
  sourceKey: string;
  sourceName: string;
  vodName: string;
  line: string;
  index: number;
  count: number;
  changedSource: boolean;
  /** true = 原线路只是「没能确认可投」（检查超时），不是确定投不了 */
  unconfirmed?: boolean;
}

export interface CastLinkRequest {
  /** 当前这一集的播放地址 */
  url: string;
  adFilter?: boolean;
  ttlHours?: number;
  /** false = 不预检直接签发（默认预检） */
  probe?: boolean;
  /** 下面这些用于「当前线路不可投时自动换线」；不带就只预检不换线 */
  source?: SourceConfig;
  vodId?: string;
  index?: number;
  title?: string;
  year?: string;
  /** 站内可用的其它来源 */
  sources?: SourceConfig[];
  /**
   * true = 原线路「说不清」（检查超时）时，也去找一条确定能取到的替代线路。
   * 面板先拿到未确认的直链，再带这个标记在后台请求一次；只有找到确定能取到的才会换。
   */
  upgrade?: boolean;
}

/** 签发成功：path 是站内路径，调用方补上 origin；probe 为 null 表示没做预检 */
export interface CastLinkOk {
  path: string;
  /** 实际签发的地址（自动换线时和请求的不是同一条） */
  url: string;
  expiresAt: number;
  adFilter: boolean;
  probe: CastProbeVerdict | null;
  via?: CastVia;
}

/** 确定不可投，且没找到能用的替代线路 */
export interface CastLinkBlocked {
  castable: false;
  reason: CastProbeBlock;
  label: string;
  message: string;
  tried: CastTriedItem[];
  /** 是否找过其它线路 / 来源 */
  searched: boolean;
}

export type CastLinkResponse = CastLinkOk | CastLinkBlocked;

/** 片源 CDN 的地区拒绝文案；实测样本：The region has been denied */
const REGION_DENIED_RE =
  /region\s+has\s+been\s+denied|not\s+available\s+in\s+your\s+(?:country|region)|geo[\s-]?block|blocked\s+in\s+your\s+(?:country|region)|unavailable\s+in\s+your\s+(?:country|region)|地区限制|地域限制|您(?:的)?所在地区/i;

export function isRegionDeniedText(text: string): boolean {
  return REGION_DENIED_RE.test(text);
}
