/**
 * 生成两张内置自测用的 8 位灰度 PNG（PNG color type 0, bit depth 8，非隔行）：
 *   public/samples/bright-spots.png  4096×2304  亮斑版（两框内最亮 g=255 → 预期 p=54）
 *   public/samples/second-photo.png  4096×4096  第二张（两框内最亮 g=238 → 预期 p=51）
 *
 * 亮斑坐标与默认框（见 src/core/geometry.ts defaultBoxes）的对应关系是刻意设计的，
 * 供单元测试、浏览器自测与人工核对使用。运行：node scripts/make-samples.mjs
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

const here = dirname(fileURLToPath(import.meta.url));
const outDir = join(here, '..', 'public', 'samples');
mkdirSync(outDir, { recursive: true });

// ---------- PNG 编码（灰度 8 位，每行 filter=0） ----------
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const typeBytes = Buffer.from(type, 'ascii');
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const crcInput = Buffer.concat([typeBytes, data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([len, typeBytes, data, crc]);
}

function encodeGrayPng(width, height, gray) {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 0; // color type: grayscale
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace
  const stride = width;
  const raw = Buffer.alloc(height * (1 + stride));
  let p = 0;
  for (let y = 0; y < height; y += 1) {
    raw[p++] = 0; // None filter
    raw.set(gray.subarray(y * stride, (y + 1) * stride), p);
    p += stride;
  }
  const idat = zlib.deflateSync(raw, { level: 6 });
  return Buffer.concat([sig, chunk('IHDR', ihdr), chunk('IDAT', idat), chunk('IEND', Buffer.alloc(0))]);
}

// ---------- 确定性随机 ----------
function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const clamp255 = (v) => (v < 0 ? 0 : v > 255 ? 255 : Math.round(v));

/** 光滑矩形色调层（feather 为边缘过渡像素宽度）。 */
function softRect(gray, W, H, cx, cy, rw, rh, target, feather) {
  const x0 = cx - rw / 2;
  const y0 = cy - rh / 2;
  const x1 = cx + rw / 2;
  const y1 = cy + rh / 2;
  const fx = (x) => {
    if (x < x0) return smooth01((x - (x0 - feather)) / feather);
    if (x > x1) return smooth01(((x1 + feather) - x) / feather);
    return 1;
  };
  const fy = (y) => {
    if (y < y0) return smooth01((y - (y0 - feather)) / feather);
    if (y > y1) return smooth01(((y1 + feather) - y) / feather);
    return 1;
  };
  for (let y = Math.max(0, Math.floor(y0 - feather)); y < Math.min(H, Math.ceil(y1 + feather)); y += 1) {
    const ay = fy(y);
    for (let x = Math.max(0, Math.floor(x0 - feather)); x < Math.min(W, Math.ceil(x1 + feather)); x += 1) {
      const a = fx(x) * ay;
      const i = y * W + x;
      gray[i] = clamp255(gray[i] * (1 - a) + target * a);
    }
  }
}

function smooth01(t) {
  t = Math.max(0, Math.min(1, t));
  return t * t * (3 - 2 * t);
}

/** 高斯亮斑：中心 coreR 内为绝对峰值，外圈按高斯衰减，与底图取较亮值。 */
function addSpot(gray, W, H, spot) {
  const { x: cx, y: cy, sigma, peak, core = 0 } = spot;
  const reach = sigma * 3.2;
  const x0 = Math.max(0, Math.floor(cx - reach));
  const x1 = Math.min(W - 1, Math.ceil(cx + reach));
  const y0 = Math.max(0, Math.floor(cy - reach));
  const y1 = Math.min(H - 1, Math.ceil(cy + reach));
  for (let y = y0; y <= y1; y += 1) {
    for (let x = x0; x <= x1; x += 1) {
      const dx = x - cx;
      const dy = y - cy;
      const d = Math.sqrt(dx * dx + dy * dy);
      let v;
      if (d <= core) v = peak;
      else v = peak * Math.exp(-(d * d) / (2 * sigma * sigma));
      const i = y * W + x;
      if (v > gray[i]) gray[i] = clamp255(v);
    }
  }
}

function makePhoto({ W, H, seed, baseTop, baseBottom, vignette, shapes, grainAmp, spots }) {
  const rng = mulberry32(seed);
  const gray = new Uint8Array(W * H);
  for (let y = 0; y < H; y += 1) {
    const ny = (y / H - 0.5) * 2;
    const baseY = baseTop + (baseBottom - baseTop) * (y / H);
    for (let x = 0; x < W; x += 1) {
      const nx = (x / W - 0.5) * 2;
      const vig = 1 - vignette * (nx * nx + ny * ny) * 0.5;
      const grain = (rng() - 0.5) * 2 * grainAmp;
      gray[y * W + x] = clamp255(baseY * vig + grain);
    }
  }
  for (const shape of shapes) softRect(gray, W, H, shape.cx, shape.cy, shape.w, shape.h, shape.target, shape.feather);
  for (const spot of spots) addSpot(gray, W, H, spot);
  return gray;
}

// 默认框（与 src/core/geometry.ts defaultBoxes 保持同一组比例）
function defaultBoxes(W, H) {
  const clamp = (r) => ({
    x: Math.max(0, Math.min(Math.round(r.x), W - 1)),
    y: Math.max(0, Math.min(Math.round(r.y), H - 1)),
    w: Math.max(1, Math.min(Math.round(r.w), W)),
    h: Math.max(1, Math.min(Math.round(r.h), H)),
  });
  return {
    wide: clamp({ x: W * 0.06, y: H * 0.72, w: W * 0.88, h: H * 0.2 }),
    narrow: clamp({ x: W * 0.08, y: H * 0.1, w: W * 0.34, h: H * 0.62 }),
  };
}

function maxInBoxes(gray, W, H, boxes) {
  let max = 0;
  let at = null;
  for (const id of ['wide', 'narrow']) {
    const r = boxes[id];
    for (let y = r.y; y < r.y + r.h; y += 1) {
      for (let x = r.x; x < r.x + r.w; x += 1) {
        const g = gray[y * W + x];
        if (g > max) {
          max = g;
          at = { x, y };
        }
      }
    }
  }
  return { max, at };
}

const photos = [
  {
    file: 'bright-spots.png',
    W: 4096,
    H: 2304,
    seed: 20261202,
    baseTop: 62,
    baseBottom: 126,
    vignette: 0.32,
    grainAmp: 1,
    shapes: [
      { cx: 0.5 * 4096, cy: 0.62 * 2304, w: 0.9 * 4096, h: 0.1 * 2304, target: 40, feather: 130 },
      { cx: 0.78 * 4096, cy: 0.3 * 2304, w: 640, h: 640, target: 150, feather: 190 },
    ],
    spots: [
      { name: 'A1 横版框主亮斑', x: 2048, y: 1889, sigma: 95, peak: 255, core: 26 },
      { name: 'A2 窄版框亮斑', x: 819, y: 691, sigma: 70, peak: 235, core: 18 },
      { name: 'A3 窄版框下亮斑', x: 1024, y: 1267, sigma: 55, peak: 205, core: 14 },
      { name: 'A4 框外右上亮斑（不应控制答案）', x: 3686, y: 277, sigma: 80, peak: 255, core: 22 },
      { name: 'A5 横版框次亮斑', x: 3000, y: 2010, sigma: 60, peak: 220, core: 14 },
    ],
  },
  {
    file: 'second-photo.png',
    W: 4096,
    H: 4096,
    seed: 77013,
    baseTop: 46,
    baseBottom: 104,
    vignette: 0.4,
    grainAmp: 1,
    shapes: [
      { cx: 0.3 * 4096, cy: 0.75 * 4096, w: 1000, h: 1000, target: 132, feather: 230 },
      { cx: 0.72 * 4096, cy: 0.28 * 4096, w: 760, h: 760, target: 34, feather: 200 },
    ],
    spots: [
      { name: 'B1 横版框主亮斑', x: 2048, y: 3359, sigma: 110, peak: 238, core: 24 },
      { name: 'B2 窄版框亮斑', x: 819, y: 1229, sigma: 75, peak: 225, core: 18 },
      { name: 'B3 框外右上亮斑（不应控制答案）', x: 3500, y: 520, sigma: 90, peak: 250, core: 22 },
      { name: 'B4 横版框左侧亮斑', x: 600, y: 3600, sigma: 60, peak: 190, core: 12 },
    ],
  },
];

for (const cfg of photos) {
  console.log(`生成 ${cfg.file} (${cfg.W}×${cfg.H}) ...`);
  const gray = makePhoto(cfg);
  const png = encodeGrayPng(cfg.W, cfg.H, gray);
  const outPath = join(outDir, cfg.file);
  writeFileSync(outPath, png);
  const boxes = defaultBoxes(cfg.W, cfg.H);
  const inside = maxInBoxes(gray, cfg.W, cfg.H, boxes);
  console.log(`  写入 ${outPath} (${(png.length / 1024 / 1024).toFixed(2)} MB)`);
  console.log(`  默认框 wide=${JSON.stringify(boxes.wide)} narrow=${JSON.stringify(boxes.narrow)}`);
  console.log(`  两框内最亮 g=${inside.max} @ (${inside.at.x},${inside.at.y})`);
  for (const s of cfg.spots) console.log(`    斑 ${s.name} @(${s.x},${s.y}) peak=${s.peak}`);
}
