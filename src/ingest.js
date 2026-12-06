/**
 * 本地文档摄入：DOCX / Markdown / PDF / TXT → 统一的 Article 模型
 * 之后即可走同一套"预览 / 导出 / AI 整理 / 写入知识库"流程
 */
import { JSDOM } from 'jsdom';
import mammoth from 'mammoth';
import { marked } from 'marked';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { MEDIA, ensureDir } from './config.js';
import { sanitizeDocument } from './sanitize.js';
import { htmlToMarkdown } from './exporters/markdown.js';
import { hashId } from './store.js';

const MIME_EXT = { png: 'png', jpeg: 'jpg', jpg: 'jpg', gif: 'gif', webp: 'webp', svg: 'svg', bmp: 'bmp' };

function decodeDataUri(uri) {
  const m = /^data:image\/([\w+.-]+);base64,(.*)$/i.exec(uri);
  if (!m) return null;
  return { ext: m[1] === 'jpeg' ? 'jpg' : m[1], buffer: Buffer.from(m[2], 'base64') };
}

const CJK_CHAR_RE = /[\u4e00-\u9fff\u3400-\u4dbf\uf900-\ufaff\u3000-\u303f\uff00-\uffef]/;

function escHtml(s) {
  return String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
}

function linkifyEscaped(escapedText) {
  return escapedText.replace(
    /\bhttps?:\/\/[^\s<>"{}|\\^`[\]]+/gi,
    (u) => {
      const m = /([.,;:!?）)》】]+)$/.exec(u);
      const url = m ? u.slice(0, -m[1].length) : u;
      const tail = m ? m[1] : '';
      return `<a href="${url}">${url}</a>${tail}`;
    }
  );
}

/** 清理中文分散对齐产生的字间多余空格，保留中英混排与正常英文词距 */
function cleanCjkSpaces(s) {
  let out = String(s || '').replace(/\s+/g, ' ').trim();
  // 连续单个汉字之间的分散对齐空格（如 "中 间 件"、"东 胜 物 流 软 件"）
  for (let i = 0; i < 3; i++) {
    out = out.replace(/([\u4e00-\u9fff])\s+([\u4e00-\u9fff])/g, '$1$2');
  }
  out = out
    .replace(/([\u4e00-\u9fff])\s+([，。、；：！？）》】])/g, '$1$2')
    .replace(/([（《【])\s+([\u4e00-\u9fff])/g, '$1$2')
    .replace(/([A-Za-z0-9])\s*-\s*([A-Za-z0-9])/g, '$1-$2')
    .replace(/([A-Za-z0-9])\s*\/\s*([\u4e00-\u9fffA-Za-z0-9])/g, '$1/$2')
    .replace(/([\u4e00-\u9fff])\s*\/\s*([\u4e00-\u9fffA-Za-z0-9])/g, '$1/$2');
  return out;
}

/** 将同一行的 PDF 文本切片按 x 坐标拼成自然文本 */
function joinLineItems(items, { inCell = false } = {}) {
  const sorted = [...items].sort((a, b) => a.x - b.x);
  let out = '';
  let prev = null;
  for (const it of sorted) {
    const s = it.str;
    if (!s) continue;
    if (!prev) {
      out = s;
      prev = it;
      continue;
    }
    const gap = it.x - (prev.x + prev.w);
    const fs = Math.max(prev.size || 0, it.size || 0, 9);
    const prevCh = out.trimEnd().slice(-1);
    const nextCh = s.trimStart()[0] || '';
    const bothCjk = CJK_CHAR_RE.test(prevCh) && CJK_CHAR_RE.test(nextCh);
    const needsSpace =
      !out.endsWith(' ') &&
      !s.startsWith(' ') &&
      gap > fs * 0.16 &&
      !(inCell && bothCjk) &&
      !(bothCjk && gap < fs * 1.4) &&
      !/^[-–—/.,;:!?，。、；：！？)）\]】》]$/.test(nextCh) &&
      !/^[-–—/(（\[【《]$/.test(prevCh);
    out += (needsSpace ? ' ' : '') + s;
    prev = it;
  }
  return cleanCjkSpaces(out);
}

/** 拼接跨行续接文本：中文无空格续接，英文/数字间补空格 */
function joinWrappedText(a, b) {
  const left = String(a || '').trimEnd();
  const right = String(b || '').trimStart();
  if (!left) return right;
  if (!right) return left;
  if (left.endsWith('-') && /^[A-Za-z0-9]/.test(right)) return left + right;
  const lc = left.slice(-1);
  const rc = right[0];
  if (CJK_CHAR_RE.test(lc) && CJK_CHAR_RE.test(rc)) return left + right;
  if (/[(\[/（《【，。、；：！？）》】]$/.test(lc) || /^[)\]/.,;:!?，。、；：！？）》】]/.test(rc)) return left + right;
  return `${left} ${right}`;
}

/* ---------- PDF 矢量线提取 & 表格重建 ---------- */

function mulMat(m1, m2) {
  return [
    m1[0] * m2[0] + m1[2] * m2[1],
    m1[1] * m2[0] + m1[3] * m2[1],
    m1[0] * m2[2] + m1[2] * m2[3],
    m1[1] * m2[2] + m1[3] * m2[3],
    m1[0] * m2[4] + m1[2] * m2[5] + m1[4],
    m1[1] * m2[4] + m1[3] * m2[5] + m1[5],
  ];
}

function applyMat(m, x, y) {
  return [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
}

/* ---------- 纯 JS PNG 编码（将 PDF 嵌入图像像素转为标准 PNG） ---------- */

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[n] = c >>> 0;
  }
  return t;
})();

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const body = Buffer.concat([typeBuf, data]);
  let crc = 0xffffffff;
  for (let i = 0; i < body.length; i++) crc = CRC_TABLE[(crc ^ body[i]) & 0xff] ^ (crc >>> 8);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE((crc ^ 0xffffffff) >>> 0, 0);
  return Buffer.concat([len, body, crcBuf]);
}

function rawPixelsToPng(width, height, data, kind) {
  if (!width || !height || !data?.length) return null;
  if (width > 4096 || height > 4096) return null;
  let colorType = 2; // RGB
  let channels = 3;
  let src = data;
  if (kind === 3 || data.length === width * height * 4) {
    colorType = 6; // RGBA
    channels = 4;
  } else if (kind === 2 || data.length === width * height * 3) {
    colorType = 2;
    channels = 3;
  } else if (kind === 1) {
    // 1bpp grayscale -> 8bpp grayscale
    colorType = 0;
    channels = 1;
    const out = Buffer.alloc(width * height);
    const rowBytes = Math.ceil(width / 8);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const b = data[y * rowBytes + (x >> 3)];
        out[y * width + x] = (b >> (7 - (x & 7))) & 1 ? 255 : 0;
      }
    }
    src = out;
  } else if (data.length === width * height) {
    colorType = 0;
    channels = 1;
  } else {
    return null;
  }

  const stride = width * channels;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0; // filter None
    const off = y * stride;
    for (let x = 0; x < stride; x++) raw[y * (stride + 1) + 1 + x] = src[off + x];
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = colorType;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const idat = zlib.deflateSync(raw, { level: 6 });
  return Buffer.concat([sig, pngChunk('IHDR', ihdr), pngChunk('IDAT', idat), pngChunk('IEND', Buffer.alloc(0))]);
}

function resolvePdfObj(page, name) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (v) => {
      if (!settled) {
        settled = true;
        resolve(v || null);
      }
    };
    const timer = setTimeout(() => done(null), 250);
    try {
      const store = String(name || '').startsWith('g_') ? page.commonObjs : page.objs;
      store.get(name, (obj) => {
        clearTimeout(timer);
        done(obj);
      });
    } catch {
      clearTimeout(timer);
      done(null);
    }
  });
}

async function extractPageVectorAndImages(page, OPS, vpWidth, vpHeight, seenImgHashes, imgBudget) {
  const hSegs = [];
  const vSegs = [];
  const imgOps = [];
  let ol;
  try {
    ol = await page.getOperatorList();
  } catch {
    return { hSegs, vSegs, images: [] };
  }

  const stack = [];
  let ctm = [1, 0, 0, 1, 0, 0];
  let pending = [];

  const addSeg = (x1, y1, x2, y2) => {
    const [ax, ay] = applyMat(ctm, x1, y1);
    const [bx, by] = applyMat(ctm, x2, y2);
    const dx = Math.abs(bx - ax);
    const dy = Math.abs(by - ay);
    if (dy <= 1.8 && dx >= 8 && dx < vpWidth * 0.96) {
      hSegs.push({ y: (ay + by) / 2, x1: Math.min(ax, bx), x2: Math.max(ax, bx) });
    } else if (dx <= 1.8 && dy >= 8 && dy < vpHeight * 0.96) {
      vSegs.push({ x: (ax + bx) / 2, y1: Math.min(ay, by), y2: Math.max(ay, by) });
    }
  };

  const emitPath = (ops, args, { stroke = false, fill = false }) => {
    let j = 0;
    let cx = 0;
    let cy = 0;
    let sx = 0;
    let sy = 0;
    for (const op of ops) {
      if (op === OPS.moveTo) {
        cx = sx = args[j++];
        cy = sy = args[j++];
      } else if (op === OPS.lineTo) {
        const nx = args[j++];
        const ny = args[j++];
        if (stroke) addSeg(cx, cy, nx, ny);
        cx = nx;
        cy = ny;
      } else if (op === OPS.curveTo) {
        j += 4;
        cx = args[j++];
        cy = args[j++];
      } else if (op === OPS.curveTo2 || op === OPS.curveTo3) {
        j += 2;
        cx = args[j++];
        cy = args[j++];
      } else if (op === OPS.closePath) {
        if (stroke) addSeg(cx, cy, sx, sy);
        cx = sx;
        cy = sy;
      } else if (op === OPS.rectangle) {
        const rx = args[j++];
        const ry = args[j++];
        const rw = args[j++];
        const rh = args[j++];
        const [x1, y1] = applyMat(ctm, rx, ry);
        const [x2, y2] = applyMat(ctm, rx + rw, ry + rh);
        const minX = Math.min(x1, x2);
        const maxX = Math.max(x1, x2);
        const minY = Math.min(y1, y2);
        const maxY = Math.max(y1, y2);
        const w = maxX - minX;
        const h = maxY - minY;
        if (w > vpWidth * 0.95 && h > vpHeight * 0.95) continue;
        if (fill && !stroke) {
          // Word / WPS 导出的 PDF 常用极细实心矩形绘制表格边框线
          if (h <= 3.5 && w >= 8) hSegs.push({ y: (minY + maxY) / 2, x1: minX, x2: maxX });
          else if (w <= 3.5 && h >= 8) vSegs.push({ x: (minX + maxX) / 2, y1: minY, y2: maxY });
        } else if (stroke && w >= 8 && h >= 8) {
          hSegs.push({ y: minY, x1: minX, x2: maxX });
          hSegs.push({ y: maxY, x1: minX, x2: maxX });
          vSegs.push({ x: minX, y1: minY, y2: maxY });
          vSegs.push({ x: maxX, y1: minY, y2: maxY });
        }
      }
    }
  };

  for (let i = 0; i < ol.fnArray.length; i++) {
    const fn = ol.fnArray[i];
    const arg = ol.argsArray[i];
    if (fn === OPS.save) {
      stack.push(ctm.slice());
    } else if (fn === OPS.restore) {
      if (stack.length) ctm = stack.pop();
    } else if (fn === OPS.transform) {
      ctm = mulMat(ctm, arg);
    } else if (fn === OPS.constructPath) {
      pending.push({ ops: arg[0], args: arg[1] });
    } else if (fn === OPS.rectangle) {
      pending.push({ ops: [OPS.rectangle], args: arg });
    } else if (fn === OPS.moveTo || fn === OPS.lineTo || fn === OPS.closePath) {
      pending.push({ ops: [fn], args: arg || [] });
    } else if (fn === OPS.stroke || fn === OPS.closeStroke) {
      for (const p of pending) emitPath(p.ops, p.args, { stroke: true });
      pending = [];
    } else if (fn === OPS.fill || fn === OPS.eoFill) {
      for (const p of pending) emitPath(p.ops, p.args, { fill: true });
      pending = [];
    } else if (
      fn === OPS.fillStroke ||
      fn === OPS.eoFillStroke ||
      fn === OPS.closeFillStroke ||
      fn === OPS.closeEOFillStroke
    ) {
      for (const p of pending) emitPath(p.ops, p.args, { stroke: true, fill: true });
      pending = [];
    } else if (fn === OPS.endPath) {
      pending = [];
    } else if (fn === OPS.paintImageXObject || fn === OPS.paintInlineImageXObject) {
      const pts = [applyMat(ctm, 0, 0), applyMat(ctm, 1, 0), applyMat(ctm, 0, 1), applyMat(ctm, 1, 1)];
      const xs = pts.map((p) => p[0]);
      const ys = pts.map((p) => p[1]);
      const minX = Math.min(...xs);
      const maxX = Math.max(...xs);
      const minY = Math.min(...ys);
      const maxY = Math.max(...ys);
      const renderW = maxX - minX;
      const renderH = maxY - minY;
      // 忽略极小装饰图标和铺满整页的纯底图/水印
      if (renderW >= 28 && renderH >= 28 && !(renderW > vpWidth * 0.94 && renderH > vpHeight * 0.94)) {
        imgOps.push({
          inline: fn === OPS.paintInlineImageXObject,
          arg: arg[0],
          yTop: maxY,
          yBottom: minY,
        });
      }
    }
  }

  const images = [];
  for (const op of imgOps) {
    if (imgBudget.left <= 0) break;
    const obj = op.inline ? op.arg : await resolvePdfObj(page, op.arg);
    if (!obj || !obj.data || obj.width < 28 || obj.height < 28) continue;
    const png = rawPixelsToPng(obj.width, obj.height, obj.data, obj.kind);
    if (!png || png.length < 150) continue;
    const hash = crypto.createHash('sha1').update(png).digest('hex');
    if (seenImgHashes.has(hash)) continue;
    seenImgHashes.add(hash);
    imgBudget.left--;
    images.push({
      type: 'image',
      yTop: op.yTop,
      yBottom: op.yBottom,
      dataUri: `data:image/png;base64,${png.toString('base64')}`,
    });
  }

  return { hSegs, vSegs, images };
}

function mergeSegments1D(segs, coordKey, aKey, bKey, coordTol = 2.5, gapTol = 4) {
  if (!segs.length) return [];
  const sorted = [...segs].sort((u, v) => u[coordKey] - v[coordKey]);
  const clusters = [];
  for (const s of sorted) {
    const last = clusters[clusters.length - 1];
    if (last && Math.abs(s[coordKey] - last.coord) <= coordTol) {
      last.items.push(s);
      last.sum += s[coordKey];
      last.coord = last.sum / last.items.length;
    } else {
      clusters.push({ coord: s[coordKey], sum: s[coordKey], items: [s] });
    }
  }
  const merged = [];
  for (const cl of clusters) {
    const ivs = cl.items.map((s) => [s[aKey], s[bKey]]).sort((u, v) => u[0] - v[0]);
    let [curA, curB] = ivs[0];
    for (let i = 1; i < ivs.length; i++) {
      if (ivs[i][0] <= curB + gapTol) curB = Math.max(curB, ivs[i][1]);
      else {
        merged.push({ [coordKey]: cl.coord, [aKey]: curA, [bKey]: curB });
        [curA, curB] = ivs[i];
      }
    }
    merged.push({ [coordKey]: cl.coord, [aKey]: curA, [bKey]: curB });
  }
  return merged;
}

/** 根据横竖边框线聚类检测表格并按单元格分配文字 */
function detectPageTables(hSegs, vSegs, textItems) {
  const hLines = mergeSegments1D(hSegs, 'y', 'x1', 'x2', 2.5, 4);
  const vLines = mergeSegments1D(vSegs, 'x', 'y1', 'y2', 2.5, 4);
  if (hLines.length < 2 || vLines.length < 3) return { tables: [], consumed: new Set() };

  const tol = 4;
  const intersects = (h, v) =>
    v.x >= h.x1 - tol && v.x <= h.x2 + tol && h.y >= v.y1 - tol && h.y <= v.y2 + tol;

  const total = hLines.length + vLines.length;
  const adj = Array.from({ length: total }, () => []);
  for (let hi = 0; hi < hLines.length; hi++) {
    for (let vi = 0; vi < vLines.length; vi++) {
      if (intersects(hLines[hi], vLines[vi])) {
        const vn = hLines.length + vi;
        adj[hi].push(vn);
        adj[vn].push(hi);
      }
    }
  }

  const visited = new Uint8Array(total);
  const tables = [];
  const consumed = new Set();

  for (let start = 0; start < total; start++) {
    if (visited[start] || !adj[start].length) continue;
    const queue = [start];
    visited[start] = 1;
    const compH = [];
    const compV = [];
    while (queue.length) {
      const u = queue.pop();
      if (u < hLines.length) compH.push(hLines[u]);
      else compV.push(vLines[u - hLines.length]);
      for (const nxt of adj[u]) {
        if (!visited[nxt]) {
          visited[nxt] = 1;
          queue.push(nxt);
        }
      }
    }
    if (compH.length < 2 || compV.length < 3) continue;

    const clusterVals = (vals, t = 3) => {
      const s = [...vals].sort((a, b) => a - b);
      const out = [];
      for (const v of s) {
        const last = out[out.length - 1];
        if (last && Math.abs(v - last.v) <= t) {
          last.sum += v;
          last.n++;
          last.v = last.sum / last.n;
        } else {
          out.push({ v, sum: v, n: 1 });
        }
      }
      return out.map((o) => o.v);
    };

    const xs = clusterVals(compV.map((v) => v.x), 3);
    const ys = clusterVals(compH.map((h) => h.y), 3).sort((a, b) => b - a); // 从上到下
    if (xs.length < 3 || ys.length < 2) continue;

    const minX = xs[0];
    const maxX = xs[xs.length - 1];
    const maxY = ys[0];
    const minY = ys[ys.length - 1];
    if (maxX - minX < 80 || maxY - minY < 14) continue;

    const nRows = ys.length - 1;
    const nCols = xs.length - 1;

    // 收集落在表格范围内的文本块
    const pad = 3;
    const tableItems = [];
    for (const it of textItems) {
      if (consumed.has(it)) continue;
      const cx = it.x + it.w * 0.5;
      const cy = it.y + it.size * 0.35;
      if (cx >= minX - pad && cx <= maxX + pad && cy >= minY - pad && cy <= maxY + pad) {
        tableItems.push(it);
      }
    }
    if (!tableItems.length) continue;

    const grid = Array.from({ length: nRows }, () => Array.from({ length: nCols }, () => []));
    for (const it of tableItems) {
      const cx = it.x + it.w * 0.5;
      const cy = it.y + it.size * 0.35;
      let r = -1;
      for (let ri = 0; ri < nRows; ri++) {
        if (cy <= ys[ri] + pad && cy >= ys[ri + 1] - pad) {
          r = ri;
          break;
        }
      }
      let c = -1;
      for (let ci = 0; ci < nCols; ci++) {
        if (cx >= xs[ci] - pad && cx <= xs[ci + 1] + pad) {
          c = ci;
          break;
        }
      }
      if (r >= 0 && c >= 0) {
        grid[r][c].push(it);
        consumed.add(it);
      }
    }

    const rows = [];
    for (let r = 0; r < nRows; r++) {
      const row = [];
      let nonEmpty = false;
      for (let c = 0; c < nCols; c++) {
        const cellItems = grid[r][c];
        if (!cellItems.length) {
          row.push('');
          continue;
        }
        // 单元格内部按 y 分行再按 x 排序合并
        const cellLines = [];
        const byY = [...cellItems].sort((a, b) => b.y - a.y || a.x - b.x);
        for (const it of byY) {
          const tolY = Math.max(3, (it.size || 9) * 0.45);
          const found = cellLines.find((cl) => Math.abs(cl.y - it.y) <= tolY);
          if (found) found.items.push(it);
          else cellLines.push({ y: it.y, items: [it] });
        }
        cellLines.sort((a, b) => b.y - a.y);
        let cellText = '';
        for (const cl of cellLines) {
          const t = joinLineItems(cl.items, { inCell: true });
          if (t) cellText = joinWrappedText(cellText, t);
        }
        if (cellText) nonEmpty = true;
        row.push(cellText);
      }
      if (nonEmpty) rows.push(row);
    }

    if (rows.length) {
      tables.push({
        type: 'table',
        yTop: maxY,
        yBottom: minY,
        minX,
        maxX,
        colCount: nCols,
        rows,
      });
    }
  }

  tables.sort((a, b) => b.yTop - a.yTop);
  return { tables, consumed };
}

/** 合并跨页连续表格（去重复表头、拼接被分页截断的同一行） */
function mergeTablesAcrossPages(blocks) {
  const out = [];
  for (const blk of blocks) {
    const prev = out[out.length - 1];
    if (blk.type === 'table' && prev?.type === 'table' && prev.colCount === blk.colCount) {
      let startIdx = 0;
      const head0 = prev.rows[0]?.join('|');
      if (head0 && blk.rows[0]?.join('|') === head0) {
        startIdx = 1;
      } else if (blk.rows.length && prev.rows.length) {
        // 检查首行是否是上一页末行被分页截断的续行（例如第一列序号为空，正文列多出 1-2 个字）
        const lastRow = prev.rows[prev.rows.length - 1];
        const firstNext = blk.rows[0];
        const filledNext = firstNext.filter(Boolean).length;
        if (lastRow[0] && !firstNext[0] && filledNext > 0 && filledNext <= Math.ceil(blk.colCount / 2)) {
          for (let c = 0; c < blk.colCount; c++) {
            if (firstNext[c]) lastRow[c] = joinWrappedText(lastRow[c], firstNext[c]);
          }
          startIdx = 1;
        }
      }
      for (let i = startIdx; i < blk.rows.length; i++) prev.rows.push(blk.rows[i]);
    } else {
      out.push(blk);
    }
  }
  return out;
}

/** PDF 智能版面与表格重建：矢量表格识别、跨页合并、目录整理、段落与标题层级还原 */
async function pdfToBlocks(buffer) {
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const OPS = pdfjs.OPS;
  const doc = await pdfjs.getDocument({
    data: new Uint8Array(buffer),
    useSystemFonts: true,
    isEvalSupported: false,
    disableFontFace: true,
  }).promise;

  const pageData = [];
  const headerFooterFreq = new Map();
  const seenImgHashes = new Set();
  const imgBudget = { left: 60 };
  const MONO_FONT_RE = /monospace|courier|consolas|menlo|monaco|dejavu.*mono|source.*code|jetbrains|fira.*code|inconsolata/i;

  for (let p = 1; p <= doc.numPages; p++) {
    const page = await doc.getPage(p);
    const vp = page.getViewport({ scale: 1 });
    const content = await page.getTextContent();
    const styles = content.styles || {};
    const rawItems = [];
    for (const item of content.items) {
      if (!item.str) continue;
      const x = item.transform[4];
      const y = item.transform[5];
      const size = Math.abs(item.height || item.transform[3] || item.transform[0] || 0);
      const w = Math.abs(item.width || 0);
      if (!item.str.trim() && w <= 0) continue;
      const fontFamily = styles[item.fontName]?.fontFamily || '';
      const isMono = MONO_FONT_RE.test(fontFamily) || MONO_FONT_RE.test(item.fontName || '');
      rawItems.push({ str: item.str, x, y, w, size, isMono, page: p });
    }

    const { hSegs, vSegs, images } = await extractPageVectorAndImages(page, OPS, vp.width, vp.height, seenImgHashes, imgBudget);
    const { tables, consumed } = detectPageTables(hSegs, vSegs, rawItems);

    // 非表格文本按 y 聚类成行
    const lineGroups = [];
    const freeItems = rawItems.filter((it) => !consumed.has(it) && it.str.trim());
    freeItems.sort((a, b) => b.y - a.y || a.x - b.x);
    for (const it of freeItems) {
      const tolY = Math.max(2.5, (it.size || 10) * 0.35);
      const grp = lineGroups.find((g) => Math.abs(g.y - it.y) <= tolY);
      if (grp) {
        grp.items.push(it);
      } else {
        lineGroups.push({ y: it.y, items: [it] });
      }
    }

    const lines = [];
    for (const g of lineGroups) {
      const text = joinLineItems(g.items);
      if (!text) continue;
      const minX = Math.min(...g.items.map((i) => i.x));
      const maxRight = Math.max(...g.items.map((i) => i.x + i.w));
      const size = Math.max(...g.items.map((i) => i.size || 0));
      const monoChars = g.items.filter((i) => i.isMono).reduce((s, i) => s + i.str.trim().length, 0);
      const totalChars = g.items.reduce((s, i) => s + i.str.trim().length, 0);
      const isMono = totalChars > 0 && monoChars / totalChars >= 0.6;
      lines.push({ type: 'line', text, x: minX, right: maxRight, y: g.y, size, isMono, page: p, vpHeight: vp.height, vpWidth: vp.width });
      if (g.y > vp.height * 0.9 || g.y < vp.height * 0.09) {
        const key = text.replace(/\d+/g, '#');
        headerFooterFreq.set(key, (headerFooterFreq.get(key) || 0) + 1);
      }
    }

    pageData.push({ page: p, width: vp.width, height: vp.height, lines, tables, images });
  }
  await doc.destroy?.();

  // 统计全文字号、正文左右边界与标准行距
  const sizeFreq = new Map();
  const leftFreq = new Map();
  const rightVals = [];
  const ySteps = [];
  for (const pd of pageData) {
    const sortedLines = [...pd.lines].sort((a, b) => b.y - a.y);
    for (let i = 0; i < sortedLines.length; i++) {
      const l = sortedLines[i];
      const sk = Math.round(l.size);
      if (sk > 0) sizeFreq.set(sk, (sizeFreq.get(sk) || 0) + l.text.length);
      if (l.text.length >= 16) {
        const lx = Math.round(l.x / 2) * 2;
        leftFreq.set(lx, (leftFreq.get(lx) || 0) + 1);
        rightVals.push(l.right);
      }
      if (i > 0) {
        const prev = sortedLines[i - 1];
        const dy = prev.y - l.y;
        if (Math.round(prev.size) === sk && dy > sk * 0.8 && dy < sk * 3.2) ySteps.push(dy);
      }
    }
  }
  let bodySize = 12;
  let maxWeight = 0;
  for (const [k, w] of sizeFreq) if (w > maxWeight) ((maxWeight = w), (bodySize = k));

  let bodyLeftX = 90;
  let maxLeftCnt = 0;
  for (const [lx, c] of leftFreq) if (c > maxLeftCnt) ((maxLeftCnt = c), (bodyLeftX = lx));

  rightVals.sort((a, b) => a - b);
  const bodyRightX = rightVals.length ? rightVals[Math.floor(rightVals.length * 0.88)] : 500;
  ySteps.sort((a, b) => a - b);
  const medianStep = ySteps.length ? ySteps[Math.floor(ySteps.length * 0.45)] : bodySize * 1.9;

  const isHeaderFooter = (l) => {
    const atEdge = l.y > l.vpHeight * 0.91 || l.y < l.vpHeight * 0.085;
    if (!atEdge) return false;
    if (/^(?:-\s*)?\d{1,4}(?:\s*-)?$/.test(l.text) || /^第\s*\d+\s*页/.test(l.text)) return true;
    const key = l.text.replace(/\d+/g, '#');
    return doc.numPages >= 3 && (headerFooterFreq.get(key) || 0) >= 3;
  };

  const TOC_DETECT_RE = /^(.*?)\s*[.·…]{4,}\s*(\d+)\s*$/;
  const TOC_ENTRY_RE = /^(.*?)\s*[.·…]{2,}\s*(\d+)\s*$/;
  const CODE_RE =
    /^(\$|#|PS[ >]|[a-z]:\\|vol\.py|python3?|pip|git |nmap|curl |wget |sudo |apt |GET \/|POST \/|PUT \/|DELETE \/|HTTP\/1\.[01]|Host:\s|User-Agent:\s|Content-Type:\s|Cookie:\s|#include\b|#define\b|#pragma\b|typedef\s+|struct\s+\w+|using\s+namespace\b|template\s*<|int\s+main\s*\(|(?:void|int|long|short|char|float|double|bool|unsigned|size_t|auto|string|Node|LinkList|SqList)\s*[*&]?\s*\w+\s*[(\[=;,]|(?:public|private|protected|static|class|interface|def|function|const|let|var|export|import|from)\s+\w+|(?:for|while|if|else\s+if|switch)\s*\(|return\b|printf\s*\(|scanf\s*\(|malloc\s*\(|free\s*\(|cout\s*<<|cin\s*>>|std::|System\.out\.|console\.log\s*\(|SELECT\s+.+\s+FROM\b|INSERT\s+INTO\b|UPDATE\s+\w+\s+SET\b|DELETE\s+FROM\b|CREATE\s+TABLE\b)/i;
  const CODE_CONT_RE = /^\s*(?:\{|\}|\};|\}\s*else\s*\{?|else\s*\{?|do\s*\{?|try\s*\{?|break\s*;|continue\s*;|return\s*;|case\s+[^:]+:|default\s*:|\/\/.*|\/\*.*|\*\/)/;

  const isPdfCodeLine = (l, inCode) => {
    const t = l.text.trim();
    if (!t || t.length > 260) return false;
    const cjk = (t.match(/[\u4e00-\u9fa5]/g) || []).length;
    const cjkRatio = cjk / t.length;
    if (l.isMono && cjkRatio < 0.35 && !/[\u4e00-\u9fa5]。\s*$/.test(t)) return true;
    if (CODE_RE.test(t) && cjkRatio < 0.45) return true;
    if (inCode) {
      if (CODE_CONT_RE.test(t)) return true;
      if (cjkRatio < 0.3 && (/[;{}]\s*(?:\/\/.*)?$/.test(t) || /(?:->|::|==|!=|<=|>=|&&|\|\||\+\+|--|<<|>>)/.test(t) || /^\w[\w.\->\[\]]*\s*\([^)]*\)\s*;?$/.test(t))) {
        return true;
      }
    }
    return false;
  };

  const blocks = [];
  let buf = null;
  let prevLine = null;

  const flush = () => {
    if (!buf) return;
    if (buf.type === 'toc-list' || buf.type === 'ul' || buf.type === 'ol') {
      if (buf.items.length) blocks.push(buf);
    } else if (buf.text?.trim()) {
      blocks.push(buf);
    }
    buf = null;
  };

  for (const pd of pageData) {
    const cleanLines = pd.lines.filter((l) => !isHeaderFooter(l));
    // 判断是否为目录页（包含目录标题或 3 行以上点线页码）
    const tocDotCount = cleanLines.filter((l) => TOC_DETECT_RE.test(l.text)).length;
    const isTocPage = tocDotCount >= 3 || (tocDotCount >= 1 && cleanLines.some((l) => l.text === '目录'));

    // 将本页的非表格行、表格与图片按 y 坐标（从上到下）交错排序
    const pageElems = [
      ...cleanLines.map((l) => ({ kind: 'line', yTop: l.y, data: l })),
      ...pd.tables.map((t) => ({ kind: 'table', yTop: t.yTop, data: t })),
      ...(pd.images || []).map((im) => ({ kind: 'image', yTop: im.yTop, data: im })),
    ].sort((a, b) => b.yTop - a.yTop);

    // 目录页预处理：将折行的目录项与下一行带点线页码的行合并
    let tocPending = '';
    for (const el of pageElems) {
      if (el.kind === 'table' || el.kind === 'image') {
        flush();
        prevLine = null;
        tocPending = '';
        blocks.push(el.data);
        continue;
      }

      const l = el.data;
      const sz = Math.round(l.size) || bodySize;

      // 目录页专项处理：剥离密集点线，输出干净的目录列表
      if (isTocPage) {
        if (/^目\s*录$/.test(l.text)) {
          flush();
          blocks.push({ type: 'h2', text: '目录' });
          prevLine = null;
          continue;
        }
        const m = TOC_ENTRY_RE.exec(l.text);
        if (m) {
          const entryTitle = joinWrappedText(tocPending, m[1]).replace(/\s+/g, ' ').trim();
          tocPending = '';
          const entry = entryTitle ? `${entryTitle}（P.${m[2]}）` : l.text;
          if (!buf || buf.type !== 'toc-list') {
            flush();
            buf = { type: 'toc-list', items: [] };
          }
          buf.items.push(entry);
          prevLine = l;
          continue;
        }
        // 目录里折行到两行的长标题前半段
        if (tocDotCount >= 2 && l.text.length <= 65) {
          tocPending = joinWrappedText(tocPending, l.text);
          prevLine = l;
          continue;
        }
      }
      if (tocPending) {
        if (!buf || buf.type !== 'toc-list') {
          flush();
          buf = { type: 'toc-list', items: [] };
        }
        buf.items.push(tocPending);
        tocPending = '';
      }

      // 判定行类型：标题 / 代码 / 列表 / 正文
      let type = 'p';
      if (pd.page === 1 && sz >= bodySize * 1.75 && l.text.length <= 60) {
        type = 'h1';
      } else if (sz >= bodySize * 1.45 && l.text.length <= 45) {
        type = 'h2';
      } else if (sz >= bodySize * 1.18 && l.text.length <= 75) {
        if (/^\d+\.\d+\.\d+\b/.test(l.text)) type = 'h4';
        else if (/^\d+\.\d+\b/.test(l.text)) type = 'h3';
        else if (l.x - bodyLeftX > bodySize * 2.2) type = 'h4';
        else type = 'h3';
      } else if (isPdfCodeLine(l, buf?.type === 'code')) {
        type = 'code';
      }

      // 折行标题续接（如 "3.2 Apache HTTP Server 配置中正则表达式缓冲区下" + "写漏洞"）
      if (
        buf &&
        /^h[1-4]$/.test(buf.type) &&
        /^h[1-4]$/.test(type) &&
        prevLine &&
        prevLine.page === l.page &&
        Math.abs(prevLine.size - l.size) <= 1.5 &&
        prevLine.y - l.y <= sz * 2.6 &&
        !/^(?:\d+\.\d+|[一二三四五六七八九十]+、)/.test(l.text)
      ) {
        buf.text = joinWrappedText(buf.text, l.text);
        prevLine = l;
        continue;
      }

      if (/^h[1-4]$/.test(type)) {
        flush();
        buf = { type, text: l.text };
        prevLine = l;
        continue;
      }

      if (type === 'code') {
        if (buf && buf.type === 'code') {
          buf.baseX = Math.min(buf.baseX, l.x);
          const indentSpaces = Math.min(24, Math.max(0, Math.round((l.x - buf.baseX) / Math.max(4, sz * 0.52))));
          buf.text += '\n' + ' '.repeat(indentSpaces) + l.text;
        } else {
          flush();
          buf = { type: 'code', text: l.text, baseX: l.x };
        }
        prevLine = l;
        continue;
      }

      // 无序列表项
      const bulletMatch = /^[•·●▪◦■◆◇▸►]\s*(.+)$/.exec(l.text);
      if (bulletMatch) {
        if (!buf || buf.type !== 'ul') {
          flush();
          buf = { type: 'ul', items: [] };
        }
        buf.items.push(bulletMatch[1].trim());
        prevLine = l;
        continue;
      }

      // 正文段落合并判定：按首行缩进、行距、上行是否提早结束、换页等准确切段
      const samePage = prevLine && prevLine.page === l.page;
      const dy = samePage ? prevLine.y - l.y : Infinity;
      const isIndented = l.x - bodyLeftX >= bodySize * 1.1;
      const prevEndedShort =
        prevLine &&
        prevLine.right < bodyRightX - bodySize * 3.5 &&
        (/[。！？.!?:：；]$/.test(prevLine.text) || prevLine.right - prevLine.x < (bodyRightX - bodyLeftX) * 0.68);
      const isCoverBreak =
        pd.page === 1 &&
        (!samePage || dy > sz * 1.5 || /^(Email|Tel|http|www\.)/i.test(l.text));

      const canContinuePrev =
        buf &&
        (buf.type === 'p' || buf.type === 'ul') &&
        prevLine &&
        !isCoverBreak &&
        !isIndented &&
        !prevEndedShort &&
        (samePage ? dy <= medianStep * 1.32 : !/[。！？.!?:：；]$/.test(prevLine.text));

      if (canContinuePrev) {
        if (buf.type === 'p') buf.text = joinWrappedText(buf.text, l.text);
        else if (buf.type === 'ul' && buf.items.length) {
          buf.items[buf.items.length - 1] = joinWrappedText(buf.items[buf.items.length - 1], l.text);
        }
      } else {
        flush();
        buf = { type: 'p', text: l.text };
      }
      prevLine = l;
    }
    if (tocPending) {
      if (!buf || buf.type !== 'toc-list') {
        flush();
        buf = { type: 'toc-list', items: [] };
      }
      buf.items.push(tocPending);
    }
  }
  flush();

  return mergeTablesAcrossPages(blocks);
}

async function pdfToHtml(buffer) {
  const blocks = await pdfToBlocks(buffer);
  return blocks
    .map((b) => {
      if (b.type === 'h1') return `<h1>${escHtml(b.text)}</h1>`;
      if (b.type === 'h2') return `<h2>${escHtml(b.text)}</h2>`;
      if (b.type === 'h3') return `<h3>${escHtml(b.text)}</h3>`;
      if (b.type === 'h4') return `<h4>${escHtml(b.text)}</h4>`;
      if (b.type === 'code') return `<pre><code>${escHtml(b.text)}</code></pre>`;
      if (b.type === 'image' && b.dataUri) return `<figure><img src="${b.dataUri}" alt=""></figure>`;
      if (b.type === 'ul' || b.type === 'toc-list') {
        return `<ul>${b.items.map((it) => `<li>${linkifyEscaped(escHtml(it))}</li>`).join('')}</ul>`;
      }
      if (b.type === 'table' && b.rows?.length) {
        const [head, ...body] = b.rows;
        const thead = `<thead><tr>${head.map((c) => `<th>${escHtml(c)}</th>`).join('')}</tr></thead>`;
        const tbody = body.length
          ? `<tbody>${body
              .map((r) => `<tr>${r.map((c) => `<td>${linkifyEscaped(escHtml(c))}</td>`).join('')}</tr>`)
              .join('')}</tbody>`
          : '';
        return `<table>${thead}${tbody}</table>`;
      }
      return `<p>${linkifyEscaped(escHtml(b.text))}</p>`;
    })
    .join('\n');
}

function textToHtml(text) {
  const paras = text.split(/\n{2,}|\r\n{2,}/).map((t) => t.trim()).filter(Boolean);
  return paras.map((t) => `<p>${t.replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c])).replace(/\n/g, '<br>')}</p>`).join('\n');
}

function detectKind(filename, mimetype = '') {
  const ext = path.extname(filename).toLowerCase();
  if (ext === '.docx' || ext === '.doc') return 'docx';
  if (ext === '.md' || ext === '.markdown' || ext === '.mdown') return 'md';
  if (ext === '.pdf') return 'pdf';
  if (ext === '.txt' || ext === '.log') return 'txt';
  if (ext === '.html' || ext === '.htm') return 'html';
  if (/pdf/.test(mimetype)) return 'pdf';
  if (/wordprocessingml/.test(mimetype)) return 'docx';
  if (/markdown/.test(mimetype)) return 'md';
  return 'txt';
}

const DOCX_STYLE_MAP = [
  "p[style-name='Code'] => pre:separator('\\n')",
  "p[style-name='Source Code'] => pre:separator('\\n')",
  "p[style-name='HTML Preformatted'] => pre:separator('\\n')",
  "p[style-name='Preformatted Text'] => pre:separator('\\n')",
  "p[style-name='代码'] => pre:separator('\\n')",
  "p[style-name='代码块'] => pre:separator('\\n')",
  "r[style-name='Code Char'] => code",
  "r[style-name='Verbatim Char'] => code",
];

function resolveLocalAsset(rawSrc, docDir, folderAssets) {
  if (!rawSrc || !folderAssets?.size) return null;
  if (/^(https?:|data:|blob:|\/|#)/i.test(rawSrc)) return null;
  const cleaned = decodeURIComponent(rawSrc.split(/[?#]/)[0]).replace(/\\/g, '/').replace(/^\.\//, '');
  const joined = docDir ? path.posix.normalize(`${docDir}/${cleaned}`) : path.posix.normalize(cleaned);
  if (folderAssets.has(joined)) return folderAssets.get(joined);
  const lower = joined.toLowerCase();
  for (const [k, v] of folderAssets) if (k.toLowerCase() === lower) return v;
  const base = path.posix.basename(cleaned).toLowerCase();
  for (const [k, v] of folderAssets) if (path.posix.basename(k).toLowerCase() === base) return v;
  return null;
}

export async function ingestFile({ buffer, filename, mimetype, folderAssets = null }) {
  if (!buffer?.length) throw new Error('文件为空');
  if (buffer.length > 40 * 1024 * 1024) throw new Error('文件超过 40MB，请拆分后再上传');

  const normFilename = String(filename || '').replace(/\\/g, '/').replace(/^\/+/, '');
  const folder = normFilename.includes('/') ? normFilename.slice(0, normFilename.lastIndexOf('/')) : '';
  const kind = detectKind(normFilename, mimetype);
  const baseName = path.basename(normFilename, path.extname(normFilename)).trim() || '导入文档';
  let html = '';
  let title = baseName;
  let text = '';
  let warnings = [];
  const meta = { source: '', author: '' };

  if (kind === 'docx') {
    const result = await mammoth.convertToHtml(
      { buffer },
      { includeDefaultStyleMap: true, styleMap: DOCX_STYLE_MAP }
    );
    html = result.value;
    warnings = (result.messages || []).filter((m) => m.type === 'warning').slice(0, 5).map((m) => m.message);
    if (!html.trim()) throw new Error('未能从 DOCX 中提取内容（可能是扫描件或纯图片文档）');
  } else if (kind === 'md') {
    let md = buffer.toString('utf8');
    // 去掉 YAML frontmatter（ArticleForge / Obsidian 导出的 md 都带），但复用其中的元信息
    const fmMatch = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(md);
    if (fmMatch) {
      const fm = fmMatch[1];
      title = /^title:\s*["']?(.+?)["']?\s*$/m.exec(fm)?.[1]?.trim() || title;
      meta.source = /^source:\s*["']?(.+?)["']?\s*$/m.exec(fm)?.[1]?.trim() || '';
      meta.author = /^author:\s*["']?(.+?)["']?\s*$/m.exec(fm)?.[1]?.trim() || '';
      md = md.slice(fmMatch[0].length);
    }
    if (!title || title === baseName) {
      title = /^#\s+(.+)$/m.exec(md)?.[1]?.trim() || baseName;
    }
    // 支持文件夹上传时 Markdown / Obsidian 里的本地图片引用（![[pic.png]] 或 ![](images/pic.png)）
    if (folderAssets?.size) {
      md = md.replace(/!\[\[([^\]|]+)(?:\|[^\]]*)?\]\]/g, (m, ref) => {
        const asset = resolveLocalAsset(ref.trim(), folder, folderAssets);
        return asset ? `![](${asset})` : m;
      });
    }
    html = marked.parse(md, { gfm: true, breaks: false });
  } else if (kind === 'pdf') {
    html = await pdfToHtml(buffer);
    if (!html.trim()) throw new Error('该 PDF 没有可提取的文本层（可能是扫描件），请先用 OCR 处理');
  } else if (kind === 'html') {
    const dom = new JSDOM(buffer.toString('utf8'));
    title = dom.window.document.title || baseName;
    html = dom.window.document.body.innerHTML;
  } else {
    text = buffer.toString('utf8');
    html = textToHtml(text);
  }

  const dom = new JSDOM(`<body><div id="af-root">${html}</div></body>`);
  const doc = dom.window.document;
  const container = doc.getElementById('af-root');
  // 替换本地图片相对路径为 data URI，统一由后续流程落地到 /media/<id>/
  if (folderAssets?.size) {
    for (const img of [...container.querySelectorAll('img')]) {
      const src = img.getAttribute('src') || '';
      const resolved = resolveLocalAsset(src, folder, folderAssets);
      if (resolved) img.setAttribute('src', resolved);
    }
  }
  if (!title || title === baseName) {
    const firstH1 = container.querySelector('h1');
    if (firstH1) {
      title = firstH1.textContent.trim() || title;
      firstH1.remove();
    }
  }
  // 文档首段与标题重复时去掉，避免出现「标题成了 H3」的重复层级
  const firstBlock = container.querySelector('h1, h2, h3, p');
  if (firstBlock) {
    const t = (firstBlock.textContent || '').replace(/\s+/g, '').trim();
    const name = title.replace(/\s+/g, '').trim();
    if (t && (t === name || (name.length > 6 && t.includes(name) && t.length < name.length + 12))) firstBlock.remove();
  }

  const normalized = sanitizeDocument(doc, container, { baseUrl: '' });
  const id = hashId(`${filename}|${crypto.createHash('sha1').update(buffer).digest('hex')}`);

  // 内嵌图片（DOCX/MD 里的 base64）落地为文件
  const assets = [];
  if (normalized.embedded?.length) {
    const dir = ensureDir(path.join(MEDIA, id));
    const wrapper = doc.createElement('div');
    wrapper.innerHTML = normalized.html;
    const imgs = [...wrapper.querySelectorAll('img[data-embed]')];
    for (const [i, img] of imgs.entries()) {
      const dataUrl = img.getAttribute('src');
      const decoded = decodeDataUri(dataUrl);
      if (!decoded) continue;
      const name = `embed-${String(i + 1).padStart(2, '0')}.${MIME_EXT[decoded.ext] || 'png'}`;
      fs.writeFileSync(path.join(dir, name), decoded.buffer);
      img.setAttribute('src', `/media/${id}/${name}`);
      img.removeAttribute('data-embed');
      assets.push({ url: `embedded:${i}`, file: name, local: `/media/${id}/${name}`, bytes: decoded.buffer.length });
    }
    normalized.html = wrapper.innerHTML;
  }

  const articleText = normalized.text || '';
  const markdown = htmlToMarkdown(normalized.html, {
    title,
    url: '',
    author: '',
    publishedAt: '',
    tags: ['导入'],
  });

  return {
    id,
    url: meta.source || '',
    finalUrl: meta.source || '',
    source: 'upload',
    sourceKind: kind,
    folder,
    filename: normFilename,
    title: title.slice(0, 120),
    author: meta.author || '',
    account: '',
    publishedAt: '',
    cover: assets[0]?.local || '',
    html: normalized.html,
    markdown,
    text: articleText,
    outline: normalized.outline,
    assets,
    headingCount: normalized.headingCount,
    words: (articleText.match(/[\u4e00-\u9fa5]/g) || []).length + (articleText.match(/[A-Za-z]+/g) || []).length,
    createdAt: new Date().toISOString(),
    tags: ['导入', kind],
    summary: articleText.slice(0, 220).replace(/\n/g, ' '),
    checksum: crypto.createHash('sha1').update(articleText).digest('hex').slice(0, 10),
    warnings,
  };
}
