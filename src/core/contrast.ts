/**
 * 遮罩对比度求解的核心数学口径。
 *
 * 口径说明（与校样页实际渲染一致）：
 * 1. 输入是 8 位灰度 PNG 的像素值 g ∈ [0,255]，视为 sRGB 编码灰度 c0 = g/255。
 * 2. 黑色遮罩的整数百分比不透明度 p（0..100）按标准 source-over 在 8 位编码
 *    值空间与黑色混合（与 CSS `rgba(0,0,0,p/100)` / Canvas `fillStyle` 一致）：
 *        c = c0 * (1 - p/100)
 *    即混合后的灰度字节为 g' = g * (1 - p/100)（浮点，量化交给渲染层）。
 * 3. 相对亮度按 WCAG 2.x 对 sRGB 传递函数线性化：
 *        L(c) = c/12.92            若 c <= 0.04045
 *        L(c) = ((c+0.055)/1.055)^2.4 否则
 *    灰度 R=G=B，故像素相对亮度就是 L(c)；白字 L_white = 1。
 * 4. 对比度 C = (L_white + 0.05) / (L_bg + 0.05)，要求 C >= 4.5。
 * 5. 在 p ∈ {0..100} 中取满足条件的最小整数。
 *
 * 单调性：p 增大 → 背景变暗 → C 单调增大；且对固定 p，最亮像素控制约束。
 * 因此求解等价于：找到最小 p 使两框全部像素满足
 *        L( (g/255)*(1-p/100) ) <= L_MAX = 1.05/4.5 - 0.05。
 */

export const TARGET_RATIO = 4.5;
export const WHITE_LUMINANCE = 1;
export const CONTRAST_EPS = 1e-10;

/** 对比度达到 4.5 时允许的最大背景相对亮度。 */
export const L_MAX = (WHITE_LUMINANCE + 0.05) / TARGET_RATIO - 0.05;

/** sRGB 编码值 → 线性相对亮度（输入为 0..1 的编码分量）。 */
export function srgbEncodedToLinear(c: number): number {
  if (c <= 0.04045) return c / 12.92;
  return Math.pow((c + 0.055) / 1.055, 2.4);
}

/** 8 位灰度字节 g ∈ [0,255] → WCAG 相对亮度。 */
export function grayByteToRelativeLuminance(g: number): number {
  return srgbEncodedToLinear(g / 255);
}

/** WCAG 对比度（白字对给定混合后灰度字节）。 */
export function whiteOnGrayContrast(maskedGrayByte: number): number {
  const lBg = grayByteToRelativeLuminance(maskedGrayByte);
  return (WHITE_LUMINANCE + 0.05) / (lBg + 0.05);
}

/** 相对亮度 → sRGB 编码分量（传递函数反函数）。 */
export function linearToSrgbEncoded(l: number): number {
  if (l <= 0.0031308) return 12.92 * l;
  return 1.055 * Math.pow(l, 1 / 2.4) - 0.055;
}

/** L_MAX 对应的最大编码灰度（0..1），约 0.46532，即灰度字节约 118.66。 */
export const ENCODED_GRAY_CAP = linearToSrgbEncoded(L_MAX);
export const GRAY_BYTE_CAP = ENCODED_GRAY_CAP * 255;

/**
 * 判断某个灰度像素在不透明度 p（百分比整数）下是否满足 4.5:1。
 * 直接使用对比度公式，供逐像素校验与独立参考实现复用。
 */
export function pixelMeetsTarget(gray: number, opacityPercent: number): boolean {
  const masked = gray * (1 - opacityPercent / 100);
  return whiteOnGrayContrast(masked) >= TARGET_RATIO - CONTRAST_EPS;
}

/**
 * 用最直接的 0..100 线性扫描求最小整数不透明度（独立参考实现）。
 * 对给定的“框内最亮灰度”即可使用；测试中也会对整幅像素逐点调用。
 */
export function bruteForceMinOpacityForMaxGray(gMax: number): number {
  for (let p = 0; p <= 100; p += 1) {
    if (pixelMeetsTarget(gMax, p)) return p;
  }
  return 100;
}

/**
 * 反解式求解：由最亮灰度直接计算最小整数 p（与暴力扫描等价，供 Worker 使用）。
 * 条件：gMax * (1 - p/100) / 255 <= ENCODED_GRAY_CAP
 *  → p >= 100 * (1 - GRAY_BYTE_CAP / gMax)。
 * 结果再用对比度公式复核，保证浮点边界安全。
 */
export function solveMinIntegerOpacity(gMax: number): number {
  if (gMax <= GRAY_BYTE_CAP + CONTRAST_EPS) return 0;
  const raw = 100 * (1 - GRAY_BYTE_CAP / gMax);
  let p = Math.ceil(raw - 1e-9);
  p = Math.max(0, Math.min(100, p));
  // 边界复核：若 ceil 因浮点误差少 1，递增到满足；同时确认 p-1 确实不满足。
  while (p < 100 && !pixelMeetsTarget(gMax, p)) p += 1;
  if (p > 0 && pixelMeetsTarget(gMax, p - 1)) {
    // 理论上不会发生；发生说明上面的 ceil 偏保守，回退到真正最小。
    while (p > 0 && pixelMeetsTarget(gMax, p - 1)) p -= 1;
  }
  return p;
}
