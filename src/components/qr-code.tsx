'use client';

import { useMemo } from 'react';
import { cn } from '@/lib/utils';
import { qrMatrix, qrPath } from '@/lib/qr';

/**
 * 二维码。纯计算渲染，没有图片请求；深色模块用 currentColor，暗色主题下自动反相
 * （外面留一块浅色底，扫码软件在暗色页面上也能识别）。
 */
export function QrCode({
  text,
  size = 168,
  className,
  label,
}: {
  text: string;
  /** 渲染尺寸（px，正方形） */
  size?: number;
  className?: string;
  /** 无障碍描述；默认朗读编码内容 */
  label?: string;
}) {
  const { matrix, path } = useMemo(() => {
    const m = qrMatrix(text);
    return { matrix: m, path: qrPath(m) };
  }, [text]);
  const margin = 4;
  const total = matrix.size + margin * 2;
  return (
    <svg
      role="img"
      aria-label={label ?? `二维码：${text}`}
      viewBox={`0 0 ${total} ${total}`}
      width={size}
      height={size}
      shapeRendering="crispEdges"
      className={cn('shrink-0 rounded-md bg-white p-1', className)}
    >
      <path transform={`translate(${margin} ${margin})`} d={path} fill="#000" />
    </svg>
  );
}
