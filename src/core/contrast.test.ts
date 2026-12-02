import { describe, expect, it } from 'vitest';
import {
  bruteForceMinOpacityForMaxGray,
  GRAY_BYTE_CAP,
  L_MAX,
  solveMinIntegerOpacity,
  whiteOnGrayContrast,
  pixelMeetsTarget,
  TARGET_RATIO,
} from './contrast';

describe('WCAG 对比度口径', () => {
  it('阈值常数正确：4.5 对应 L_max≈0.18333，编码灰度上限≈118.66/255', () => {
    expect(TARGET_RATIO).toBe(4.5);
    expect(L_MAX).toBeCloseTo(1.05 / 4.5 - 0.05, 12);
    expect(GRAY_BYTE_CAP).toBeCloseTo(118.65635698, 5);
  });

  it('纯白与纯黑的对比度端点', () => {
    expect(whiteOnGrayContrast(255)).toBeCloseTo(1, 10);
    expect(whiteOnGrayContrast(0)).toBeCloseTo(21, 10);
  });

  it('反解式与 0..100 暴力扫描在所有灰度上一致', () => {
    for (let g = 0; g <= 255; g += 1) {
      expect(solveMinIntegerOpacity(g)).toBe(bruteForceMinOpacityForMaxGray(g));
    }
  });

  it('关键亮斑档位符合预期（gamma 空间 source-over + WCAG 线性化）', () => {
    expect(solveMinIntegerOpacity(255)).toBe(54);
    expect(pixelMeetsTarget(255, 53)).toBe(false);
    expect(pixelMeetsTarget(255, 54)).toBe(true);
    expect(whiteOnGrayContrast(255 * (1 - 53 / 100))).toBeLessThan(4.5);
    expect(whiteOnGrayContrast(255 * (1 - 54 / 100))).toBeGreaterThanOrEqual(4.5);

    expect(solveMinIntegerOpacity(250)).toBe(53);
    expect(solveMinIntegerOpacity(238)).toBe(51);
    expect(solveMinIntegerOpacity(235)).toBe(50);
    expect(solveMinIntegerOpacity(200)).toBe(41);
    expect(solveMinIntegerOpacity(128)).toBe(8);
    expect(solveMinIntegerOpacity(118)).toBe(0);
    expect(solveMinIntegerOpacity(119)).toBe(1);
  });

  it('p=100 时任何像素都达标（纯黑遮罩）', () => {
    for (const g of [0, 128, 255]) expect(pixelMeetsTarget(g, 100)).toBe(true);
  });
});
