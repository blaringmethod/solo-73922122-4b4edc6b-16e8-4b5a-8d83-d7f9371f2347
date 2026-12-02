/// <reference lib="webworker" />
import { solveSharedMask } from '../core/maskSolver';
import type { BoxRects, MaskResult } from '../types';

/**
 * 遮罩计算 Worker：持有各照片的灰度平面副本，避免阻塞主线程的拖拽与渲染。
 * 协议：
 *   attach  { imageId, width, height, gray }  登记照片灰度
 *   compute { id, key, imageId, boxes }        求解并回传 MaskResult
 *   result  { id, result } / error { id, message } / attached { imageId }
 */

type InMessage =
  | { type: 'attach'; imageId: string; width: number; height: number; gray: Uint8Array }
  | { type: 'compute'; id: number; key: string; imageId: string; boxes: BoxRects };

interface StoredPhoto {
  width: number;
  height: number;
  gray: Uint8Array;
}

const images = new Map<string, StoredPhoto>();

const scope = self as unknown as {
  onmessage: ((ev: MessageEvent<InMessage>) => void) | null;
  postMessage: (message: unknown) => void;
};

scope.onmessage = (ev: MessageEvent<InMessage>) => {
  const msg = ev.data;
  if (!msg) return;

  if (msg.type === 'attach') {
    images.set(msg.imageId, { width: msg.width, height: msg.height, gray: msg.gray });
    scope.postMessage({ type: 'attached', imageId: msg.imageId });
    return;
  }

  if (msg.type === 'compute') {
    const photo = images.get(msg.imageId);
    if (!photo) {
      scope.postMessage({
        type: 'error',
        id: msg.id,
        message: `Worker 中没有照片 ${msg.imageId} 的灰度数据（attach 缺失）。`,
      });
      return;
    }
    try {
      const result: MaskResult = solveSharedMask({
        key: msg.key,
        width: photo.width,
        height: photo.height,
        gray: photo.gray,
        boxes: msg.boxes,
      });
      scope.postMessage({ type: 'result', id: msg.id, result });
    } catch (err) {
      scope.postMessage({
        type: 'error',
        id: msg.id,
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }
};
