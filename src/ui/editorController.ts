import type { ProofSession } from '../core/session';
import { moveRect, resizeRect } from '../core/geometry';
import type { BoxId, Rect } from '../types';
import { cssToImage, fitView, hitTestEditor } from './canvasView';
import type { HandleId } from '../core/geometry';

export interface EditorUiState {
  selectedId: BoxId | null;
  activeHandle: HandleId | null;
}

interface DragState {
  pointerId: number;
  boxId: BoxId;
  mode: 'move' | 'resize';
  handle: HandleId | null;
  startCssX: number;
  startCssY: number;
  startRect: Rect;
}

/**
 * 为编辑画布挂载拖拽移动 / 手柄缩放 / 方向键微调。
 * 所有几何更新都走 session.setBox（整数、夹紧），随后由会话订阅统一重绘；
 * 拖拽过程中不发起计算，pointerup / 键盘停顿后由调用方触发 recompute。
 */
export function attachEditorInteraction(
  canvas: HTMLCanvasElement,
  session: ProofSession,
  ui: EditorUiState,
  onCommit: () => void,
): () => void {
  let drag: DragState | null = null;

  function eventCss(e: PointerEvent): { x: number; y: number } {
    const b = canvas.getBoundingClientRect();
    return { x: e.clientX - b.left, y: e.clientY - b.top };
  }

  function onPointerDown(e: PointerEvent): void {
    const photo = session.state.draft.photo;
    if (!photo) return;
    const css = eventCss(e);
    const view = fitView(canvas.getBoundingClientRect().width, canvas.getBoundingClientRect().height, photo.width, photo.height);
    const hit = hitTestEditor(view, session.state.draft.boxes, css.x, css.y, ui.selectedId);
    if (!hit.boxId) {
      canvas.focus();
      return;
    }
    ui.selectedId = hit.boxId;
    canvas.focus();
    const startRect = { ...session.state.draft.boxes[hit.boxId] };
    drag = {
      pointerId: e.pointerId,
      boxId: hit.boxId,
      mode: hit.handle ? 'resize' : 'move',
      handle: hit.handle,
      startCssX: css.x,
      startCssY: css.y,
      startRect,
    };
    ui.activeHandle = hit.handle;
    try {
      canvas.setPointerCapture(e.pointerId);
    } catch {
      // 某些环境下 capture 可能失败，不影响事件处理。
    }
    e.preventDefault();
    // 立即重绘以显示选中态/手柄
    session.emit();
  }

  function onPointerMove(e: PointerEvent): void {
    const photo = session.state.draft.photo;
    if (!photo) return;
    const css = eventCss(e);
    const bounds = canvas.getBoundingClientRect();
    const view = fitView(bounds.width, bounds.height, photo.width, photo.height);

    if (!drag) {
      const hit = hitTestEditor(view, session.state.draft.boxes, css.x, css.y, ui.selectedId);
      canvas.style.cursor = hit.handle ? cursorForHandle(hit.handle) : hit.boxId ? 'move' : 'default';
      return;
    }

    const dxImg = (css.x - drag.startCssX) / view.scale;
    const dyImg = (css.y - drag.startCssY) / view.scale;
    let next: Rect;
    if (drag.mode === 'resize' && drag.handle) {
      next = resizeRect(drag.startRect, drag.handle, dxImg, dyImg, photo.width, photo.height, 8);
    } else {
      next = moveRect(drag.startRect, dxImg, dyImg, photo.width, photo.height);
    }
    session.setBox(drag.boxId, next);
  }

  function endDrag(e: PointerEvent): void {
    if (!drag) return;
    const wasDrag = drag;
    drag = null;
    ui.activeHandle = null;
    try {
      if (canvas.hasPointerCapture(wasDrag.pointerId)) canvas.releasePointerCapture(wasDrag.pointerId);
    } catch {
      // ignore
    }
    e.preventDefault();
    onCommit();
  }

  function onKeyDown(e: KeyboardEvent): void {
    const photo = session.state.draft.photo;
    if (!photo || !ui.selectedId) return;
    const keys = ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'];
    if (!keys.includes(e.key)) return;
    e.preventDefault();
    const step = e.shiftKey ? 10 : 1;
    const cur = session.state.draft.boxes[ui.selectedId];
    const dx = e.key === 'ArrowLeft' ? -step : e.key === 'ArrowRight' ? step : 0;
    const dy = e.key === 'ArrowUp' ? -step : e.key === 'ArrowDown' ? step : 0;
    session.setBox(ui.selectedId, moveRect(cur, dx, dy, photo.width, photo.height));
    onCommit();
  }

  canvas.addEventListener('pointerdown', onPointerDown);
  canvas.addEventListener('pointermove', onPointerMove);
  canvas.addEventListener('pointerup', endDrag);
  canvas.addEventListener('pointercancel', endDrag);
  canvas.addEventListener('keydown', onKeyDown);

  return () => {
    canvas.removeEventListener('pointerdown', onPointerDown);
    canvas.removeEventListener('pointermove', onPointerMove);
    canvas.removeEventListener('pointerup', endDrag);
    canvas.removeEventListener('pointercancel', endDrag);
    canvas.removeEventListener('keydown', onKeyDown);
  };
}

function cursorForHandle(h: HandleId): string {
  switch (h) {
    case 'nw':
    case 'se':
      return 'nwse-resize';
    case 'ne':
    case 'sw':
      return 'nesw-resize';
    case 'n':
    case 's':
      return 'ns-resize';
    case 'e':
    case 'w':
      return 'ew-resize';
  }
}

/** 把 CSS 坐标换算为图像坐标（供外部自检/调试使用）。 */
export function pointerToImage(canvas: HTMLCanvasElement, photo: { width: number; height: number }, clientX: number, clientY: number) {
  const b = canvas.getBoundingClientRect();
  const view = fitView(b.width, b.height, photo.width, photo.height);
  return cssToImage(view, clientX - b.left, clientY - b.top);
}
