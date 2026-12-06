import fs from 'node:fs';
import puppeteer from 'puppeteer-core';
import { findBrowser } from '../src/config.js';

fs.mkdirSync('build', { recursive: true });

const browser = await puppeteer.launch({
  executablePath: findBrowser(),
  headless: 'new',
  args: ['--no-sandbox', '--hide-scrollbars'],
  defaultViewport: { width: 600, height: 600, deviceScaleFactor: 1 },
});
const page = await browser.newPage();
await page.setContent('<html><body style="margin:0;background:transparent"></body></html>', { waitUntil: 'load' });

/** 在 canvas 上直接绘制全新品牌图标（ArticleForge）
 * 设计：墨曜石圆角底板 + 暖象牙折纸建筑感「A」字尖塔（左右双面折光）+ 中心朱红锻印菱标
 * 几何极简、无廉价渐变与辉光，16px 到 512px 均有极高辨识度
 */
async function draw(size) {
  return page.evaluate(async (size) => {
    const c = document.createElement('canvas');
    c.width = size;
    c.height = size;
    const ctx = c.getContext('2d');
    const S = size;
    const u = S / 100;
    const small = S <= 32;

    const INK = '#181715';
    const BORDER = 'rgba(246, 243, 235, 0.14)';
    const IVORY = '#f6f3eb';
    const PAPER_SHADE = '#d9d3c5';
    const SEAL = '#d03428';

    // 底板
    ctx.fillStyle = INK;
    ctx.beginPath();
    ctx.roundRect(0, 0, S, S, 23 * u);
    ctx.fill();

    // 细内框（大尺寸更显精致）
    if (!small) {
      ctx.strokeStyle = BORDER;
      ctx.lineWidth = Math.max(1, 2 * u);
      ctx.beginPath();
      ctx.roundRect(4 * u, 4 * u, 92 * u, 92 * u, 19 * u);
      ctx.stroke();
    }

    // 左翼：暖象牙主笔
    ctx.fillStyle = IVORY;
    ctx.beginPath();
    ctx.moveTo(50 * u, 17 * u);
    ctx.lineTo(22 * u, 81 * u);
    ctx.lineTo(37 * u, 81 * u);
    ctx.lineTo(50 * u, 48 * u);
    ctx.closePath();
    ctx.fill();

    // 右翼：折纸微阴影面，形成立体折叠书页 / 锻造棱镜感
    ctx.fillStyle = PAPER_SHADE;
    ctx.beginPath();
    ctx.moveTo(50 * u, 17 * u);
    ctx.lineTo(78 * u, 81 * u);
    ctx.lineTo(63 * u, 81 * u);
    ctx.lineTo(50 * u, 48 * u);
    ctx.closePath();
    ctx.fill();

    // 中心朱红锻印菱标
    ctx.fillStyle = SEAL;
    ctx.beginPath();
    const dy = small ? 55 : 57;
    const dw = small ? 10 : 8.5;
    const dh = small ? 11.5 : 10;
    ctx.moveTo(50 * u, dy * u);
    ctx.lineTo((50 + dw) * u, (dy + dh) * u);
    ctx.lineTo(50 * u, (dy + dh * 2) * u);
    ctx.lineTo((50 - dw) * u, (dy + dh) * u);
    ctx.closePath();
    ctx.fill();

    const data = ctx.getImageData(0, 0, size, size).data;
    return { pixels: Array.from(data), png: c.toDataURL('image/png') };
  }, size);
}

const large = await draw(512);
fs.writeFileSync('build/icon.png', Buffer.from(large.png.split(',')[1], 'base64'));

const sizes = [16, 24, 32, 48, 64, 128, 256];
const images = [];
for (const size of sizes) {
  const r = size === 512 ? large : await draw(size);
  images.push({ size, pixels: r.pixels });
}
await browser.close();

/** 生成标准 BMP(DIB) ICO：NSIS / rcedit / Windows 全部认；PNG 压缩条目会被 NSIS 拒绝 */
function bmpEntry({ size, pixels }) {
  const bgra = Buffer.alloc(size * size * 4);
  for (let y = 0; y < size; y++) {
    const srcRow = (size - 1 - y) * size * 4; // 自下而上
    for (let x = 0; x < size; x++) {
      const i = srcRow + x * 4;
      const o = (y * size + x) * 4;
      bgra[o] = pixels[i + 2];
      bgra[o + 1] = pixels[i + 1];
      bgra[o + 2] = pixels[i];
      bgra[o + 3] = pixels[i + 3];
    }
  }
  const maskRow = Math.ceil(size / 8 / 4) * 4;
  const mask = Buffer.alloc(maskRow * size, 0);

  const header = Buffer.alloc(40);
  header.writeUInt32LE(40, 0);
  header.writeInt32LE(size, 4);
  header.writeInt32LE(size * 2, 8);
  header.writeUInt16LE(1, 12);
  header.writeUInt16LE(32, 14);
  header.writeUInt32LE(0, 16);
  header.writeUInt32LE(size * size * 4, 20);
  return Buffer.concat([header, bgra, mask]);
}

const entries = images.map((im) => ({ size: im.size, data: bmpEntry(im) }));
const header = Buffer.alloc(6 + entries.length * 16);
header.writeUInt16LE(0, 0);
header.writeUInt16LE(1, 2);
header.writeUInt16LE(entries.length, 4);

let offset = header.length;
const chunks = [header];
entries.forEach((e, i) => {
  const p = 6 + i * 16;
  header.writeUInt8(e.size === 256 ? 0 : e.size, p);
  header.writeUInt8(e.size === 256 ? 0 : e.size, p + 1);
  header.writeUInt8(0, p + 2);
  header.writeUInt8(0, p + 3);
  header.writeUInt16LE(1, p + 4);
  header.writeUInt16LE(32, p + 6);
  header.writeUInt32LE(e.data.length, p + 8);
  header.writeUInt32LE(offset, p + 12);
  offset += e.data.length;
  chunks.push(e.data);
});

fs.writeFileSync('build/icon.ico', Buffer.concat(chunks));
console.log('icon.png', fs.statSync('build/icon.png').size, '| icon.ico', fs.statSync('build/icon.ico').size);
