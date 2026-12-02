import type { BoxRects, Rect } from '../types';

/** 把任意矩形规范化为图像范围内的整数矩形（宽高至少 1）。 */
export function clampRectToImage(rect: Rect, width: number, height: number): Rect {
  const minSize = 1;
  const w = Math.max(minSize, Math.min(Math.round(rect.w), width));
  const h = Math.max(minSize, Math.min(Math.round(rect.h), height));
  const x = Math.max(0, Math.min(Math.round(rect.x), width - w));
  const y = Math.max(0, Math.min(Math.round(rect.y), height - h));
  return { x, y, w, h };
}

/** 为指定尺寸的照片生成两处标题框的默认位置（横版宽幅压底、窄版竖栏居左）。 */
export function defaultBoxes(width: number, height: number): BoxRects {
  const wide: Rect = clampRectToImage(
    {
      x: width * 0.06,
      y: height * 0.72,
      w: width * 0.88,
      h: height * 0.2,
    },
    width,
    height,
  );
  const narrow: Rect = clampRectToImage(
    {
      x: width * 0.08,
      y: height * 0.1,
      w: width * 0.34,
      h: height * 0.62,
    },
    width,
    height,
  );
  return { wide, narrow };
}

/** 矩形面积（像素）。 */
export function rectArea(r: Rect): number {
  return r.w * r.h;
}

/** 点是否在矩形内（图像像素坐标）。 */
export function pointInRect(px: number, py: number, r: Rect): boolean {
  return px >= r.x && px <= r.x + r.w && py >= r.y && py <= r.y + r.h;
}

export type HandleId = 'nw' | 'n' | 'ne' | 'e' | 'se' | 's' | 'sw' | 'w';

export const HANDLE_IDS: HandleId[] = ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w'];

/** 命中检测：返回点（图像坐标）附近的手柄 id；容差为图像像素。 */
export function hitHandle(
  px: number,
  py: number,
  r: Rect,
  tolerancePx: number,
): HandleId | null {
  const t = tolerancePx;
  const handles: Record<HandleId, { x: number; y: number }> = {
    nw: { x: r.x, y: r.y },
    n: { x: r.x + r.w / 2, y: r.y },
    ne: { x: r.x + r.w, y: r.y },
    e: { x: r.x + r.w, y: r.y + r.h / 2 },
    se: { x: r.x + r.w, y: r.y + r.h },
    s: { x: r.x + r.w / 2, y: r.y + r.h },
    sw: { x: r.x, y: r.y + r.h },
    w: { x: r.x, y: r.y + r.h / 2 },
  };
  for (const id of HANDLE_IDS) {
    const h = handles[id];
    if (Math.abs(px - h.x) <= t && Math.abs(py - h.y) <= t) return id;
  }
  return null;
}

/**
 * 根据手柄拖拽位移更新矩形。start 为拖拽开始时的矩形，
 * dx/dy 为图像像素位移，minSize 为最小边长。
 */
export function resizeRect(
  start: Rect,
  handle: HandleId,
  dx: number,
  dy: number,
  width: number,
  height: number,
  minSize = 8,
): Rect {
  const right = start.x + start.w;
  const bottom = start.y + start.h;
  let nx0 = start.x;
  let ny0 = start.y;
  let nx1 = right;
  let ny1 = bottom;

  if (handle.includes('w')) nx0 = start.x + dx;
  if (handle.includes('e')) nx1 = right + dx;
  if (handle.includes('n')) ny0 = start.y + dy;
  if (handle.includes('s')) ny1 = bottom + dy;

  // 限制在图像范围内
  nx0 = Math.max(0, Math.min(nx0, width));
  nx1 = Math.max(0, Math.min(nx1, width));
  ny0 = Math.max(0, Math.min(ny0, height));
  ny1 = Math.max(0, Math.min(ny1, height));

  // 保证最小尺寸：越过对边时按最小尺寸截断
  if (nx1 - nx0 < minSize) {
    if (handle.includes('w')) nx0 = nx1 - minSize;
    else nx1 = nx0 + minSize;
  }
  if (ny1 - ny0 < minSize) {
    if (handle.includes('n')) ny0 = ny1 - minSize;
    else ny1 = ny0 + minSize;
  }

  return clampRectToImage(
    { x: Math.round(nx0), y: Math.round(ny0), w: Math.round(nx1 - nx0), h: Math.round(ny1 - ny0) },
    width,
    height,
  );
}

/** 移动矩形（保持尺寸），限制在图像内。 */
export function moveRect(start: Rect, dx: number, dy: number, width: number, height: number): Rect {
  return clampRectToImage(
    { x: start.x + dx, y: start.y + dy, w: start.w, h: start.h },
    width,
    height,
  );
}

/** 由照片 id 与两个整数框生成内容 key。 */
export function buildKey(photoId: string, boxes: BoxRects): string {
  const r = (b: Rect) => `${b.x},${b.y},${b.w},${b.h}`;
  return `${photoId}|wide[${r(boxes.wide)}]|narrow[${r(boxes.narrow)}]`;
}

/** 数值截断到 [min,max] 并取整。 */
export function clampInt(value: number, min: number, max: number): number {
  if (Number.isNaN(value)) return min;
  return Math.max(min, Math.min(max, Math.round(value)));
}
