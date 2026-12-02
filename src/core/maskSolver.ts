import {
  ENCODED_GRAY_CAP,
  TARGET_RATIO,
  whiteOnGrayContrast,
  pixelMeetsTarget,
} from './contrast';
import { clampRectToImage } from './geometry';
import type {
  BoxRects,
  LimitingPoint,
  MaskResult,
  RectStat,
} from '../types';

export interface SolveInput {
  key: string;
  width: number;
  height: number;
  gray: Uint8Array;
  boxes: BoxRects;
  createdAt?: number;
}

const MAX_POINTS = 6;

/**
 * 扫描两框内的每一个背景像素，求共用黑色遮罩的最低整数百分比不透明度。
 *
 * 严格按题意“两框内白字对每个背景像素的相对亮度对比度都达到 4.5”：
 *  - 先逐像素扫描（统计直方图、每框最亮像素与控制点）；
 *  - 最亮像素是约束控制点（对比度随背景灰度单调下降）；
 *  - 对 p=0..100 用完整 WCAG 公式逐档判定，取第一个满足的整数；
 *  - 再用编码空间等价阈值对所选 p 与 p-1 做全像素违例复核。
 */
export function solveSharedMask(input: SolveInput): MaskResult {
  const { width, height, gray, boxes, key } = input;
  const histogram = new Array<number>(256).fill(0);
  const rectStats: RectStat[] = [];

  let gMax = -1;
  let controllingPoints: LimitingPoint[] = [];
  let scannedPixels = 0;
  const ids: Array<keyof BoxRects> = ['wide', 'narrow'];

  for (const id of ids) {
    const rect = clampRectToImage(boxes[id], width, height);
    let rectMax = -1;
    let rectPoints: LimitingPoint[] = [];
    let pixels = 0;

    for (let y = rect.y; y < rect.y + rect.h; y += 1) {
      const rowOffset = y * width;
      for (let x = rect.x; x < rect.x + rect.w; x += 1) {
        const g = gray[rowOffset + x];
        pixels += 1;
        scannedPixels += 1;
        histogram[g] += 1;

        if (g > rectMax) {
          rectMax = g;
          rectPoints = [{ x, y, g }];
        } else if (g === rectMax && rectPoints.length < MAX_POINTS) {
          rectPoints.push({ x, y, g });
        }

        if (g > gMax) {
          gMax = g;
          controllingPoints = [{ x, y, g }];
        } else if (g === gMax && controllingPoints.length < MAX_POINTS) {
          controllingPoints.push({ x, y, g });
        }
      }
    }

    rectStats.push({ id, rect, maxGray: Math.max(0, rectMax), maxPoints: rectPoints, pixels });
  }

  if (gMax < 0) {
    // 两框都没有有效像素（理论上 UI 已保证 ≥1px）：无需遮罩。
    gMax = 0;
  }

  // 逐整数档判定：最小满足的 p。
  let opacity = 100;
  for (let p = 0; p <= 100; p += 1) {
    if (pixelMeetsTarget(gMax, p)) {
      opacity = p;
      break;
    }
  }

  const minContrast = whiteOnGrayContrast(gMax * (1 - opacity / 100));
  const previousContrast =
    opacity > 0 ? whiteOnGrayContrast(gMax * (1 - (opacity - 1) / 100)) : null;

  const violationsAtChosen = countViolations(gray, boxes, width, height, opacity);
  const violationsAtPrevious =
    opacity > 0 ? countViolations(gray, boxes, width, height, opacity - 1) : 0;

  return {
    key,
    opacity,
    targetRatio: TARGET_RATIO,
    minContrast,
    previousContrast,
    gMax,
    controllingPoints,
    scannedPixels,
    violationsAtChosen,
    violationsAtPrevious,
    rectStats,
    histogram,
    createdAt: input.createdAt ?? Date.now(),
    model:
      'WCAG 2.1 relative luminance (sRGB EOTF); black source-over alpha=p/100 blended in 8-bit encoded gray space; min integer p with C(white, masked bg) >= 4.5 for every box pixel',
  };
}

/**
 * 全像素违例计数。与对比度公式等价的编码空间判定：
 * 混合后编码灰度 g*(1-p/100) 必须 <= 阈值编码灰度（ENCODED_GRAY_CAP*255）。
 */
function countViolations(
  gray: Uint8Array,
  boxes: BoxRects,
  width: number,
  height: number,
  opacityPercent: number,
): number {
  const factor = 1 - opacityPercent / 100;
  const capGray = ENCODED_GRAY_CAP * 255;
  let violations = 0;
  for (const id of ['wide', 'narrow'] as const) {
    const rect = clampRectToImage(boxes[id], width, height);
    for (let y = rect.y; y < rect.y + rect.h; y += 1) {
      const rowOffset = y * width;
      for (let x = rect.x; x < rect.x + rect.w; x += 1) {
        const post = gray[rowOffset + x] * factor;
        if (post > capGray + 1e-9) violations += 1;
      }
    }
  }
  return violations;
}
