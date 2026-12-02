import { describe, expect, it } from 'vitest';
import { solveSharedMask } from './maskSolver';
import { defaultBoxes } from './geometry';
import type { BoxRects } from '../types';

function makeGray(width: number, height: number, fill: number): Uint8Array {
  return new Uint8Array(width * height).fill(fill);
}

function rectBoxes(wide: BoxRects['wide'], narrow: BoxRects['narrow']): BoxRects {
  return { wide, narrow };
}

describe('solveSharedMask 两框联合求解', () => {
  it('全黑照片无需遮罩 p=0', () => {
    const gray = makeGray(64, 64, 0);
    const boxes = defaultBoxes(64, 64);
    const r = solveSharedMask({ key: 'k', width: 64, height: 64, gray, boxes });
    expect(r.opacity).toBe(0);
    expect(r.gMax).toBe(0);
    expect(r.violationsAtChosen).toBe(0);
    expect(r.minContrast).toBeCloseTo(21, 6);
  });

  it('两框内均匀纯白：p=54，所选档零违例、上一档有违例且对比度不足', () => {
    const W = 200;
    const H = 120;
    const gray = makeGray(W, H, 255);
    const boxes = rectBoxes(
      { x: 10, y: 80, w: 180, h: 30 },
      { x: 10, y: 10, w: 40, h: 60 },
    );
    const r = solveSharedMask({ key: 'uniform-white', width: W, height: H, gray, boxes });
    expect(r.opacity).toBe(54);
    expect(r.gMax).toBe(255);
    expect(r.minContrast).toBeGreaterThanOrEqual(4.5);
    expect(r.previousContrast).not.toBeNull();
    expect(r.previousContrast!).toBeLessThan(4.5);
    expect(r.violationsAtChosen).toBe(0);
    expect(r.violationsAtPrevious).toBeGreaterThan(0);
    expect(r.scannedPixels).toBe(180 * 30 + 40 * 60);
    expect(r.histogram[255]).toBe(r.scannedPixels);
  });

  it('控制点在横版框还是窄版框，答案都由两框全局最亮像素决定', () => {
    const W = 100;
    const H = 100;
    const boxes = rectBoxes(
      { x: 0, y: 70, w: 100, h: 30 }, // 横版底部宽条
      { x: 0, y: 0, w: 30, h: 60 }, // 窄版左上竖栏
    );

    // 亮斑 g=250 放在横版框
    const g1 = makeGray(W, H, 100);
    g1[85 * W + 50] = 250;
    const r1 = solveSharedMask({ key: 'spot-wide', width: W, height: H, gray: g1, boxes });
    expect(r1.opacity).toBe(53);
    expect(r1.controllingPoints[0]).toMatchObject({ x: 50, y: 85, g: 250 });
    expect(r1.rectStats.find((s) => s.id === 'wide')!.maxGray).toBe(250);
    expect(r1.rectStats.find((s) => s.id === 'narrow')!.maxGray).toBe(100);

    // 同样的亮斑移到窄版框
    const g2 = makeGray(W, H, 100);
    g2[30 * W + 15] = 250;
    const r2 = solveSharedMask({ key: 'spot-narrow', width: W, height: H, gray: g2, boxes });
    expect(r2.opacity).toBe(53);
    expect(r2.rectStats.find((s) => s.id === 'narrow')!.maxGray).toBe(250);
    expect(r2.rectStats.find((s) => s.id === 'wide')!.maxGray).toBe(100);
  });

  it('两框之外的亮斑不影响共用遮罩', () => {
    const W = 100;
    const H = 100;
    const boxes = rectBoxes(
      { x: 0, y: 0, w: 20, h: 20 },
      { x: 30, y: 0, w: 20, h: 20 },
    );
    const gray = makeGray(W, H, 90);
    gray[99 * W + 99] = 255; // 右下角，框外
    const r = solveSharedMask({ key: 'external-spot', width: W, height: H, gray, boxes });
    expect(r.gMax).toBe(90);
    expect(r.opacity).toBe(0);
    expect(r.violationsAtChosen).toBe(0);
  });

  it('结果可被缓存键唯一标识，且包含每框统计', () => {
    const gray = makeGray(32, 32, 150);
    const boxes = defaultBoxes(32, 32);
    const r = solveSharedMask({ key: 'k', width: 32, height: 32, gray, boxes });
    expect(r.rectStats.map((s) => s.id).sort()).toEqual(['narrow', 'wide']);
    expect(r.rectStats.every((s) => s.pixels === s.rect.w * s.rect.h)).toBe(true);
    expect(r.model).toContain('4.5');
  });
});
