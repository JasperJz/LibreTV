import qrcode from 'qrcode-generator';

/**
 * 二维码生成（投屏直链 / 遥控配对码）。
 * 用 qrcode-generator（~57 KB 源码、零依赖、纯计算）在客户端算出模块矩阵，
 * 自己拼成单条 path 的 SVG：体积小、随 currentColor 变色、不产生图片请求。
 */

export interface QrMatrix {
  /** 每边的模块数（含安静区以外的部分） */
  size: number;
  /** 每行一串，'#' 为深色模块 */
  rows: string[];
}

/** 文本按 UTF-8 编码后进入「字节模式」：默认的 stringToBytes 只取低 8 位，中文会编错 */
function toUtf8Binary(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let out = '';
  for (let i = 0; i < bytes.length; i++) out += String.fromCharCode(bytes[i]);
  return out;
}

/** 纠错等级 M：直链地址较长，M 在容量与容错之间最均衡（版本 40 可放 2331 字节） */
export function qrMatrix(text: string): QrMatrix {
  const qr = qrcode(0, 'M');
  qr.addData(toUtf8Binary(text), 'Byte');
  qr.make();
  const size = qr.getModuleCount();
  const rows: string[] = [];
  for (let r = 0; r < size; r++) {
    let row = '';
    for (let c = 0; c < size; c++) row += qr.isDark(r, c) ? '#' : '.';
    rows.push(row);
  }
  return { size, rows };
}

/** 把矩阵拼成一条 SVG path（每个深色模块一个 1×1 方块） */
export function qrPath(matrix: QrMatrix): string {
  let d = '';
  for (let r = 0; r < matrix.size; r++) {
    const row = matrix.rows[r];
    // 同一行里连续的深色模块合并成一段横条，path 更短
    let c = 0;
    while (c < row.length) {
      if (row[c] !== '#') {
        c++;
        continue;
      }
      let end = c;
      while (end < row.length && row[end] === '#') end++;
      d += `M${c} ${r}h${end - c}v1h-${end - c}z`;
      c = end;
    }
  }
  return d;
}

/** 完整的 <svg> 字符串（带 4 模块安静区），用于非 React 场景（如导出、测试） */
export function qrSvgMarkup(text: string, margin = 4): string {
  const m = qrMatrix(text);
  const total = m.size + margin * 2;
  const path = qrPath(m);
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${total} ${total}" shape-rendering="crispEdges">` +
    `<rect width="${total}" height="${total}" fill="#fff"/>` +
    `<path transform="translate(${margin} ${margin})" d="${path}" fill="#000"/></svg>`
  );
}
