import { describe, expect, it } from 'vitest';
import {
  buildKey,
  clampRectToImage,
  defaultBoxes,
  hitHandle,
  moveRect,
  resizeRect,
} from './geometry';
import type { Rect } from '../types';

describe('geometry 矩形几何', () => {
  it('clampRectToImage 把越界/负值/超大矩形收敛到图像内且最小 1px', () => {
    expect(clampRectToImage({ x: -20, y: -30, w: 9999, h: 9999 }, 100, 80)).toEqual({
      x: 0,
      y: 0,
      w: 100,
      h: 80,
    });
    expect(clampRectToImage({ x: 90, y: 70, w: 10, h: 10 }, 100, 80)).toEqual({
      x: 90,
      y: 70,
      w: 10,
      h: 10,
    });
    expect(clampRectToImage({ x: 5, y: 5, w: 0, h: 0 }, 100, 80)).toEqual({
      x: 5,
      y: 5,
      w: 1,
      h: 1,
    });
  });

  it('defaultBoxes 对 4096×2304 给出与样图设计一致的整数框', () => {
    const b = defaultBoxes(4096, 2304);
    expect(b.wide).toEqual({ x: 246, y: 1659, w: 3604, h: 461 });
    expect(b.narrow).toEqual({ x: 328, y: 230, w: 1393, h: 1428 });
    // 两框都在图像内
    for (const r of [b.wide, b.narrow]) {
      expect(r.x + r.w).toBeLessThanOrEqual(4096);
      expect(r.y + r.h).toBeLessThanOrEqual(2304);
    }
  });

  it('moveRect 保持尺寸并夹紧在图像内', () => {
    const r: Rect = { x: 10, y: 10, w: 20, h: 20 };
    expect(moveRect(r, 5, 7, 100, 100)).toEqual({ x: 15, y: 17, w: 20, h: 20 });
    expect(moveRect(r, -100, -100, 100, 100)).toEqual({ x: 0, y: 0, w: 20, h: 20 });
    expect(moveRect(r, 1000, 1000, 100, 100)).toEqual({ x: 80, y: 80, w: 20, h: 20 });
  });

  it('resizeRect 拖东南角手柄改变宽高且不越界', () => {
    const r: Rect = { x: 10, y: 10, w: 20, h: 20 };
    const next = resizeRect(r, 'se', 10, 5, 100, 100);
    expect(next).toEqual({ x: 10, y: 10, w: 30, h: 25 });
  });

  it('resizeRect 拖西北角手柄时对边固定、起点跟随', () => {
    const r: Rect = { x: 10, y: 10, w: 20, h: 20 }; // 右边 30、下边 30
    const next = resizeRect(r, 'nw', 4, -3, 100, 100);
    expect(next.x).toBe(14);
    expect(next.y).toBe(7);
    expect(next.w).toBe(16); // 30 - 14
    expect(next.h).toBe(23); // 30 - 7
  });

  it('resizeRect 拖过对边时按最小尺寸截断且保持在图内', () => {
    const r: Rect = { x: 0, y: 0, w: 10, h: 10 };
    const next = resizeRect(r, 'se', 500, 500, 100, 100, 8);
    expect(next).toEqual({ x: 0, y: 0, w: 100, h: 100 });

    const r2: Rect = { x: 90, y: 90, w: 10, h: 10 };
    const next2 = resizeRect(r2, 'nw', -500, -500, 100, 100, 8);
    expect(next2.x).toBe(0);
    expect(next2.y).toBe(0);
    expect(next2.w).toBeGreaterThanOrEqual(8);
    expect(next2.h).toBeGreaterThanOrEqual(8);
  });

  it('hitHandle 在手柄容差内命中对应手柄，框内空白返回 null', () => {
    const r: Rect = { x: 100, y: 100, w: 200, h: 100 };
    expect(hitHandle(100, 100, r, 5)).toBe('nw');
    expect(hitHandle(200, 100, r, 5)).toBe('n');
    expect(hitHandle(300, 150, r, 5)).toBe('e');
    expect(hitHandle(200, 200, r, 5)).toBe('s');
    expect(hitHandle(150, 150, r, 5)).toBeNull();
    expect(hitHandle(103, 103, r, 2)).toBeNull();
  });

  it('buildKey 对照片 id 与整数框稳定且区分输入', () => {
    const boxes = defaultBoxes(100, 100);
    const k1 = buildKey('p1', boxes);
    const k2 = buildKey('p1', { wide: { ...boxes.wide }, narrow: { ...boxes.narrow } });
    expect(k1).toBe(k2);
    expect(k1).toContain('p1|wide[');
    const moved = { ...boxes, narrow: { ...boxes.narrow, x: boxes.narrow.x + 1 } };
    expect(buildKey('p1', moved)).not.toBe(k1);
    expect(buildKey('p2', boxes)).not.toBe(k1);
  });
});
