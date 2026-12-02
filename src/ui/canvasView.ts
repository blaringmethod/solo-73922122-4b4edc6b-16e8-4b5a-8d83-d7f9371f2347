import { BOX_META } from '../types';
import type { BoxId, BoxRects, PhotoAsset, Rect } from '../types';
import { hitHandle, type HandleId } from '../core/geometry';

export interface ViewTransform {
  cssW: number;
  cssH: number;
  dpr: number;
  scale: number;
  ox: number;
  oy: number;
  imgCssW: number;
  imgCssH: number;
}

/** contain 适配：整张照片完整放进画布 CSS 区域并居中。 */
export function fitView(cssW: number, cssH: number, imgW: number, imgH: number): ViewTransform {
  const scale = Math.min(cssW / imgW, cssH / imgH);
  const imgCssW = imgW * scale;
  const imgCssH = imgH * scale;
  return {
    cssW,
    cssH,
    dpr: Math.min(window.devicePixelRatio || 1, 2),
    scale,
    ox: (cssW - imgCssW) / 2,
    oy: (cssH - imgCssH) / 2,
    imgCssW,
    imgCssH,
  };
}

export function cssToImage(view: ViewTransform, cssX: number, cssY: number): { x: number; y: number } {
  return { x: (cssX - view.ox) / view.scale, y: (cssY - view.oy) / view.scale };
}

export function imageToCss(view: ViewTransform, ix: number, iy: number): { x: number; y: number } {
  return { x: view.ox + ix * view.scale, y: view.oy + iy * view.scale };
}

function roundedRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
): void {
  const radius = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.arcTo(x + w, y, x + w, y + h, radius);
  ctx.arcTo(x + w, y + h, x, y + h, radius);
  ctx.arcTo(x, y + h, x, y, radius);
  ctx.arcTo(x, y, x + w, y, radius);
  ctx.closePath();
}

export interface DrawOptions {
  photo: PhotoAsset | null;
  boxes: BoxRects | null;
  /** 要绘制的黑色遮罩不透明度（百分比）；null 表示不画遮罩（原图对照）。 */
  maskOpacity: number | null;
  /** 是否绘制标题框与标签。 */
  drawBoxes?: boolean;
  /** 交互态：当前选中框。 */
  selectedId?: BoxId | null;
  /** 交互态：悬停/拖拽中的手柄。 */
  activeHandle?: HandleId | null;
  /** 是否绘制缩放手柄（编辑画布）。 */
  handles?: boolean;
  /** 是否给框内铺半透明彩色填充（编辑画布需要；已确认校样画布只保留描边与标签，保证像素即照片+遮罩）。 */
  boxFill?: boolean;
  /** 画布背景色。 */
  background?: string;
}

/** 统一绘制：背景 → 照片 → 黑色遮罩 → 标题框/标签/手柄。 */
export function drawProofCanvas(canvas: HTMLCanvasElement, opts: DrawOptions): ViewTransform | null {
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  const bounds = canvas.getBoundingClientRect();
  const cssW = Math.max(1, bounds.width);
  const cssH = Math.max(1, bounds.height);
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const backingW = Math.round(cssW * dpr);
  const backingH = Math.round(cssH * dpr);
  if (canvas.width !== backingW || canvas.height !== backingH) {
    canvas.width = backingW;
    canvas.height = backingH;
  }
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, cssW, cssH);
  ctx.fillStyle = opts.background ?? '#0a0d12';
  ctx.fillRect(0, 0, cssW, cssH);

  const { photo } = opts;
  if (!photo) return null;

  const view = fitView(cssW, cssH, photo.width, photo.height);
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(photo.source, view.ox, view.oy, view.imgCssW, view.imgCssH);

  // 照片边缘
  ctx.strokeStyle = 'rgba(255,255,255,0.14)';
  ctx.lineWidth = 1;
  ctx.strokeRect(view.ox + 0.5, view.oy + 0.5, view.imgCssW - 1, view.imgCssH - 1);

  if (opts.maskOpacity !== null) {
    const alpha = Math.max(0, Math.min(100, opts.maskOpacity)) / 100;
    ctx.fillStyle = `rgba(0,0,0,${alpha})`;
    ctx.fillRect(view.ox, view.oy, view.imgCssW, view.imgCssH);
  }

  if (opts.drawBoxes && opts.boxes) {
    // 两遍绘制：先画所有框的填充/描边，再统一画标签与手柄，
    // 避免两框相切/重叠时后画框的描边盖住先画框的标签或手柄。
    const order: BoxId[] = ['wide', 'narrow'];
    for (const id of order) drawBoxShape(ctx, view, id, opts.boxes[id], opts);
    for (const id of order) drawBoxOverlay(ctx, view, id, opts.boxes[id], opts);
  }

  return view;
}

function boxGeometry(view: ViewTransform, rect: Rect): { rx: number; ry: number; rw: number; rh: number } {
  const p0 = imageToCss(view, rect.x, rect.y);
  const p1 = imageToCss(view, rect.x + rect.w, rect.y + rect.h);
  return { rx: p0.x, ry: p0.y, rw: p1.x - p0.x, rh: p1.y - p0.y };
}

/** 第一遍：框内提示填充 + 深色光晕描边 + 彩色主线（选中态虚线）。 */
function drawBoxShape(
  ctx: CanvasRenderingContext2D,
  view: ViewTransform,
  id: BoxId,
  rect: Rect,
  opts: DrawOptions,
): void {
  const meta = BOX_META[id];
  const { rx, ry, rw, rh } = boxGeometry(view, rect);
  const selected = opts.selectedId === id;

  // 半透明填充仅用于编辑态的区域提示；校样态不铺色，避免改变校样像素。
  if (opts.boxFill !== false) {
    ctx.fillStyle = hexWithAlpha(meta.color, selected ? 0.14 : 0.08);
    ctx.fillRect(rx, ry, rw, rh);
  }
  ctx.lineWidth = 4;
  ctx.strokeStyle = 'rgba(0,0,0,0.6)';
  ctx.strokeRect(rx, ry, rw, rh);
  ctx.lineWidth = selected ? 2.5 : 2;
  ctx.strokeStyle = meta.color;
  if (selected) ctx.setLineDash([7, 4]);
  ctx.strokeRect(rx, ry, rw, rh);
  ctx.setLineDash([]);
}

/** 第二遍：标签药丸与（编辑态选中框的）缩放手柄，始终位于最上层。 */
function drawBoxOverlay(
  ctx: CanvasRenderingContext2D,
  view: ViewTransform,
  id: BoxId,
  rect: Rect,
  opts: DrawOptions,
): void {
  const meta = BOX_META[id];
  const { rx, ry, rw, rh } = boxGeometry(view, rect);
  const selected = opts.selectedId === id;

  // 标签药丸
  const label = `${meta.label}  ${rect.w}×${rect.h}`;
  ctx.font = '600 12px "PingFang SC", "Microsoft YaHei", system-ui, sans-serif';
  const textW = ctx.measureText(label).width;
  const pillW = textW + 16;
  const pillH = 22;
  let pillX = rx;
  let pillY = ry - pillH - 6;
  if (pillY < 4) pillY = ry + 6;
  pillX = Math.max(4, Math.min(pillX, view.cssW - pillW - 4));
  roundedRect(ctx, pillX, pillY, pillW, pillH, 6);
  ctx.fillStyle = meta.color;
  ctx.fill();
  ctx.fillStyle = '#101318';
  ctx.textBaseline = 'middle';
  ctx.fillText(label, pillX + 8, pillY + pillH / 2 + 0.5);

  // 缩放手柄（仅编辑画布、选中框）
  if (opts.handles && selected) {
    const handlePts: Array<{ id: HandleId; x: number; y: number }> = [
      { id: 'nw', x: rx, y: ry },
      { id: 'n', x: rx + rw / 2, y: ry },
      { id: 'ne', x: rx + rw, y: ry },
      { id: 'e', x: rx + rw, y: ry + rh / 2 },
      { id: 'se', x: rx + rw, y: ry + rh },
      { id: 's', x: rx + rw / 2, y: ry + rh },
      { id: 'sw', x: rx, y: ry + rh },
      { id: 'w', x: rx, y: ry + rh / 2 },
    ];
    for (const h of handlePts) {
      const size = opts.activeHandle === h.id ? 12 : 9;
      ctx.beginPath();
      ctx.rect(h.x - size / 2, h.y - size / 2, size, size);
      ctx.fillStyle = '#ffffff';
      ctx.fill();
      ctx.lineWidth = 2;
      ctx.strokeStyle = meta.color;
      ctx.stroke();
    }
  }
}

/** 供指针命中使用：返回某 CSS 坐标下的框与手柄信息。 */
export function hitTestEditor(
  view: ViewTransform,
  boxes: BoxRects,
  cssX: number,
  cssY: number,
  selectedId: BoxId | null,
): { boxId: BoxId | null; handle: HandleId | null } {
  const img = cssToImage(view, cssX, cssY);
  const tolImg = 11 / view.scale;
  // 手柄优先：先看选中框，再看两个框的全部手柄
  const order: BoxId[] = ['narrow', 'wide'];
  if (selectedId) {
    const h = hitHandle(img.x, img.y, boxes[selectedId], tolImg);
    if (h) return { boxId: selectedId, handle: h };
  }
  for (const id of order) {
    const h = hitHandle(img.x, img.y, boxes[id], tolImg);
    if (h) return { boxId: id, handle: h };
  }
  for (const id of order) {
    const r = boxes[id];
    if (img.x >= r.x - 2 && img.x <= r.x + r.w + 2 && img.y >= r.y - 2 && img.y <= r.y + r.h + 2) {
      return { boxId: id, handle: null };
    }
  }
  return { boxId: null, handle: null };
}

function hexWithAlpha(hex: string, alpha: number): string {
  const m = /^#([0-9a-f]{6})$/i.exec(hex);
  if (!m) return hex;
  const n = parseInt(m[1], 16);
  const r = (n >> 16) & 255;
  const g = (n >> 8) & 255;
  const b = n & 255;
  return `rgba(${r},${g},${b},${alpha})`;
}
