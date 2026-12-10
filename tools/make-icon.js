"use strict";

/**
 * 生成应用图标（build/icon.ico）。
 *
 * electron-builder 需要至少 256x256 的 ICO。直接手写 ICO 容器格式比较绕，
 * 这里用「PNG 塞进 ICO」的方式——ICO 允许条目直接存 PNG 数据，
 * 现代 Windows 与 Electron 都支持这种格式。
 *
 * 图标是纯 Node 手绘的：深色圆角底 + 三条代表弹幕的横条。
 * 不依赖任何图形库，纯手写像素。
 *
 * 用法：node tools/make-icon.js
 */

const fs = require("fs");
const path = require("path");
const zlib = require("zlib");

const OUT_DIR = path.join(__dirname, "..", "build");
const OUT_FILE = path.join(OUT_DIR, "icon.ico");

/** 图标边长（像素）。 */
const SIZE = 256;

/** 主题色：弹幕聚合后台的深蓝紫渐变。 */
const COLORS = {
  bgTop: [30, 41, 59], // slate-800
  bgBottom: [59, 7, 100], // violet-900
  bar: [56, 189, 248], // sky-400
  barAlt: [168, 85, 247], // purple-500
};

/** 生成 RGBA 像素缓冲。 */
function buildPixels() {
  const pixels = Buffer.alloc(SIZE * SIZE * 4);
  const radius = 48; // 圆角半径

  for (let y = 0; y < SIZE; y += 1) {
    for (let x = 0; x < SIZE; x += 1) {
      const i = (y * SIZE + x) * 4;

      // 圆角矩形遮罩
      const inCorner =
        (x < radius && y < radius && Math.hypot(radius - x, radius - y) > radius) ||
        (x >= SIZE - radius &&
          y < radius &&
          Math.hypot(x - (SIZE - radius - 1), radius - y) > radius) ||
        (x < radius &&
          y >= SIZE - radius &&
          Math.hypot(radius - x, y - (SIZE - radius - 1)) > radius) ||
        (x >= SIZE - radius &&
          y >= SIZE - radius &&
          Math.hypot(x - (SIZE - radius - 1), y - (SIZE - radius - 1)) > radius);

      if (inCorner) {
        pixels[i + 3] = 0;
        continue;
      }

      // 垂直渐变底色
      const t = y / (SIZE - 1);
      pixels[i] = Math.round(COLORS.bgTop[0] * (1 - t) + COLORS.bgBottom[0] * t);
      pixels[i + 1] = Math.round(COLORS.bgTop[1] * (1 - t) + COLORS.bgBottom[1] * t);
      pixels[i + 2] = Math.round(COLORS.bgTop[2] * (1 - t) + COLORS.bgBottom[2] * t);
      pixels[i + 3] = 255;

      // 三条弹幕横条（不同宽度与颜色，像聊天消息）
      const bars = [
        { x0: 56, x1: 200, y0: 84, y1: 112, color: COLORS.bar },
        { x0: 84, x1: 200, y0: 124, y1: 152, color: COLORS.barAlt },
        { x0: 68, x1: 200, y0: 164, y1: 192, color: COLORS.bar },
      ];
      for (const bar of bars) {
        if (x >= bar.x0 && x < bar.x1 && y >= bar.y0 && y < bar.y1) {
          pixels[i] = bar.color[0];
          pixels[i + 1] = bar.color[1];
          pixels[i + 2] = bar.color[2];
        }
      }
    }
  }
  return pixels;
}

/** 生成 PNG（IHDR + IDAT + IEND）。 */
function encodePng(pixels, size) {
  const raw = Buffer.alloc(size * (size * 4 + 1));
  for (let y = 0; y < size; y += 1) {
    raw[y * (size * 4 + 1)] = 0; // 过滤器类型 0
    pixels.copy(raw, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4);
  }

  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const typeBuf = Buffer.from(type, "ascii");
    const body = Buffer.concat([typeBuf, data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body) >>> 0, 0);
    return Buffer.concat([len, body, crc]);
  };

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // 位深
  ihdr[9] = 6; // 颜色类型 RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", zlib.deflateSync(raw, { level: 9 })),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

/** CRC32（PNG 用）。 */
const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return c ^ 0xffffffff;
}

/** 把若干 PNG 打包成 ICO。 */
function encodeIco(images) {
  const count = images.length;
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0); // 保留
  header.writeUInt16LE(1, 2); // 类型：图标
  header.writeUInt16LE(count, 4);

  const entries = Buffer.alloc(16 * count);
  let offset = 6 + 16 * count;

  images.forEach((img, index) => {
    const base = index * 16;
    entries[base] = img.size >= 256 ? 0 : img.size; // 宽（256 记作 0）
    entries[base + 1] = img.size >= 256 ? 0 : img.size; // 高
    entries[base + 2] = 0; // 调色板数
    entries[base + 3] = 0; // 保留
    entries.writeUInt16LE(1, base + 4); // 色彩平面
    entries.writeUInt16LE(32, base + 6); // 位深
    entries.writeUInt32LE(img.data.length, base + 8);
    entries.writeUInt32LE(offset, base + 12);
    offset += img.data.length;
  });

  return Buffer.concat([header, entries, ...images.map((img) => img.data)]);
}

function main() {
  const pixels = buildPixels();
  const sizes = [16, 32, 48, 64, 128, 256];

  // 大图缩放到小图（用最近邻，够用且无需图形库）
  const scale = (src, srcSize, dstSize) => {
    const dst = Buffer.alloc(dstSize * dstSize * 4);
    const ratio = srcSize / dstSize;
    for (let y = 0; y < dstSize; y += 1) {
      for (let x = 0; x < dstSize; x += 1) {
        const sx = Math.min(srcSize - 1, Math.floor(x * ratio));
        const sy = Math.min(srcSize - 1, Math.floor(y * ratio));
        src.copy(dst, (y * dstSize + x) * 4, (sy * srcSize + sx) * 4, (sy * srcSize + sx) * 4 + 4);
      }
    }
    return dst;
  };

  const images = sizes.map((size) => ({
    size,
    data: encodePng(size === SIZE ? pixels : scale(pixels, SIZE, size), size),
  }));

  fs.mkdirSync(OUT_DIR, { recursive: true });
  fs.writeFileSync(OUT_FILE, encodeIco(images));
  console.log(`已生成图标：${OUT_FILE}（${sizes.join(", ")}）`);

  // 顺带导出一个 PNG，方便在文档 / README 里用
  const pngFile = path.join(OUT_DIR, "icon.png");
  fs.writeFileSync(pngFile, images[images.length - 1].data);
  console.log(`已生成图标：${pngFile}`);
}

main();
