import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { decodeGrayPng } from './png';
import { solveSharedMask } from './maskSolver';
import { defaultBoxes } from './geometry';

const here = dirname(fileURLToPath(import.meta.url));
const samplesDir = join(here, '..', '..', 'public', 'samples');

async function decodeSample(file: string) {
  const buf = readFileSync(join(samplesDir, file));
  return decodeGrayPng(new Uint8Array(buf));
}

describe('内置样例 PNG（真实 8 位灰度文件）', () => {
  it('bright-spots.png：4096×2304、colorType=0，亮斑坐标灰度正确', async () => {
    const img = await decodeSample('bright-spots.png');
    expect(img.width).toBe(4096);
    expect(img.height).toBe(2304);
    expect(img.bitDepth).toBe(8);
    expect(img.colorType).toBe(0);
    // A1 主亮斑核心（扫描序首个 255 点为核心上沿）
    expect(img.gray[1863 * 4096 + 2048]).toBe(255);
    // A2 / A3 / 框外 A4 / 横版 A5 中心峰值
    expect(img.gray[691 * 4096 + 819]).toBe(235);
    expect(img.gray[1267 * 4096 + 1024]).toBe(205);
    expect(img.gray[277 * 4096 + 3686]).toBe(255);
    expect(img.gray[2010 * 4096 + 3000]).toBe(220);

    const boxes = defaultBoxes(img.width, img.height);
    const r = solveSharedMask({
      key: 'bright',
      width: img.width,
      height: img.height,
      gray: img.gray,
      boxes,
    });
    expect(r.gMax).toBe(255);
    expect(r.opacity).toBe(54);
    expect(r.violationsAtChosen).toBe(0);
    expect(r.minContrast).toBeGreaterThanOrEqual(4.5);
    expect(r.previousContrast!).toBeLessThan(4.5);
    // 框外 A4 的 255 不参与控制：控制点全部落在两框内
    expect(r.controllingPoints.every((p) =>
      (p.x >= boxes.wide.x && p.x < boxes.wide.x + boxes.wide.w && p.y >= boxes.wide.y && p.y < boxes.wide.y + boxes.wide.h) ||
      (p.x >= boxes.narrow.x && p.x < boxes.narrow.x + boxes.narrow.w && p.y >= boxes.narrow.y && p.y < boxes.narrow.y + boxes.narrow.h),
    )).toBe(true);
  });

  it('second-photo.png：4096×4096，框内最亮 g=238 → p=51', async () => {
    const img = await decodeSample('second-photo.png');
    expect(img.width).toBe(4096);
    expect(img.height).toBe(4096);
    expect(img.colorType).toBe(0);
    expect(img.gray[3335 * 4096 + 2048]).toBe(238);
    expect(img.gray[1229 * 4096 + 819]).toBe(225);
    expect(img.gray[520 * 4096 + 3500]).toBe(250); // 框外

    const boxes = defaultBoxes(img.width, img.height);
    const r = solveSharedMask({
      key: 'second',
      width: img.width,
      height: img.height,
      gray: img.gray,
      boxes,
    });
    expect(r.gMax).toBe(238);
    expect(r.opacity).toBe(51);
    expect(r.violationsAtChosen).toBe(0);
    expect(r.minContrast).toBeGreaterThanOrEqual(4.5);
  });

  it('拒绝非 PNG 字节与错误签名', async () => {
    await expect(decodeGrayPng(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]))).rejects.toThrow(/PNG/);
  });
});
