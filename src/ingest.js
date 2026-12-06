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

async function extractPageVectorLines(page, OPS, vpWidth, vpHeight) {
  const hSegs = [];
  const vSegs = [];
  let ol;
  try {
    ol = await page.getOperatorList();
  } catch {
    return { hSegs, vSegs };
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
    }
  }
  return { hSegs, vSegs };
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

  for (let p = 1; p <= doc.numPages; p++) {
    const page = await doc.getPage(p);
    const vp = page.getViewport({ scale: 1 });
    const content = await page.getTextContent();
    const rawItems = [];
    for (const item of content.items) {
      if (!item.str) continue;
      const x = item.transform[4];
      const y = item.transform[5];
      const size = Math.abs(item.height || item.transform[3] || item.transform[0] || 0);
      const w = Math.abs(item.width || 0);
      if (!item.str.trim() && w <= 0) continue;
      rawItems.push({ str: item.str, x, y, w, size, page: p });
    }

    const { hSegs, vSegs } = await extractPageVectorLines(page, OPS, vp.width, vp.height);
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
      lines.push({ type: 'line', text, x: minX, right: maxRight, y: g.y, size, page: p, vpHeight: vp.height, vpWidth: vp.width });
      if (g.y > vp.height * 0.9 || g.y < vp.height * 0.09) {
        const key = text.replace(/\d+/g, '#');
        headerFooterFreq.set(key, (headerFooterFreq.get(key) || 0) + 1);
      }
    }

    pageData.push({ page: p, width: vp.width, height: vp.height, lines, tables });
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
  const CODE_RE = /^(\$|#|PS[ >]|[a-z]:\\|vol\.py|python3?|pip|git |nmap|curl |wget |sudo |apt |GET \/|POST \/|PUT \/|DELETE \/|HTTP\/1\.[01]|Host:\s|User-Agent:\s|Content-Type:\s|Cookie:\s)/i;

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

    // 将本页的非表格行与表格按 y 坐标（从上到下）交错排序
    const pageElems = [
      ...cleanLines.map((l) => ({ kind: 'line', yTop: l.y, data: l })),
      ...pd.tables.map((t) => ({ kind: 'table', yTop: t.yTop, data: t })),
    ].sort((a, b) => b.yTop - a.yTop);

    // 目录页预处理：将折行的目录项与下一行带点线页码的行合并
    let tocPending = '';
    for (const el of pageElems) {
      if (el.kind === 'table') {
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
      } else if (CODE_RE.test(l.text)) {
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
          buf.text += '\n' + l.text;
        } else {
          flush();
          buf = { type: 'code', text: l.text };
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

export async function ingestFile({ buffer, filename, mimetype }) {
  if (!buffer?.length) throw new Error('文件为空');
  if (buffer.length > 40 * 1024 * 1024) throw new Error('文件超过 40MB，请拆分后再上传');

  const kind = detectKind(filename, mimetype);
  const baseName = path.basename(filename, path.extname(filename)).trim() || '导入文档';
  let html = '';
  let title = baseName;
  let text = '';
  let warnings = [];
  const meta = { source: '', author: '' };

  if (kind === 'docx') {
    const result = await mammoth.convertToHtml({ buffer }, { includeDefaultStyleMap: true });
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
    filename,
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
