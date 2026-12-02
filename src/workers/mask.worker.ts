/// <reference lib="webworker" />
import { solveSharedMask } from '../core/maskSolver';
import type { BoxRects, MaskResult } from '../types';

/**
 * 遮罩计算 Worker：持有各照片的灰度平面副本，避免阻塞主线程的拖拽与渲染。
 * 协议：
 *   attach  { imageId, width, height, gray }  登记照片灰度
 *   compute { id, key, imageId, boxes }        求解并回传 MaskResult
 *   release { imageId }                        释放该照片的灰度副本（见下方引用计数规则）
 *   result  { id, result } / error { id, message } / attached { imageId }
 *
 * 释放规则（与主线程 computer.ts 的在途计数配合）：
 * - 每张照片登记一个在途计算数 inFlight；
 * - 收到 release 时若 inFlight > 0，只打 released 标记，待最后一个在途计算
 *   返回后再真正删除灰度；否则立即删除；
 * - 已释放（或从未 attach）的 imageId 再次收到 compute 时回 error，
 *   由会话层的世代守卫判定为迟到/过期结果，绝不重新进入缓存。
 */

type InMessage =
  | { type: 'attach'; imageId: string; width: number; height: number; gray: Uint8Array }
  | { type: 'compute'; id: number; key: string; imageId: string; boxes: BoxRects }
  | { type: 'release'; imageId: string };

interface StoredPhoto {
  width: number;
  height: number;
  gray: Uint8Array;
  /** 在途（已发起、尚未返回结果）的 compute 数量。 */
  inFlight: number;
  /** 是否在仍有在途计算时收到过 release：在途清零后立即释放。 */
  releasePending: boolean;
}

const images = new Map<string, StoredPhoto>();

const scope = self as unknown as {
  onmessage: ((ev: MessageEvent<InMessage>) => void) | null;
  postMessage: (message: unknown) => void;
};

/** 真正删除灰度副本（Uint8Array 断开引用后由 GC 回收）。 */
function deleteImage(imageId: string): boolean {
  return images.delete(imageId);
}

/** 一个 compute 结束（成功或失败）后调用：在途清零且有待释放标记时回收灰度。 */
function settleCompute(stored: StoredPhoto, imageId: string): void {
  stored.inFlight -= 1;
  if (stored.inFlight <= 0) {
    stored.inFlight = 0;
    if (stored.releasePending) {
      deleteImage(imageId);
    }
  }
}

scope.onmessage = (ev: MessageEvent<InMessage>) => {
  const msg = ev.data;
  if (!msg) return;

  if (msg.type === 'attach') {
    // 同一 id 重新 attach（照片被释放后又载入同一资产）时整体替换，
    // 旧的待释放标记与在途计数不应污染新副本。
    images.set(msg.imageId, {
      width: msg.width,
      height: msg.height,
      gray: msg.gray,
      inFlight: 0,
      releasePending: false,
    });
    scope.postMessage({ type: 'attached', imageId: msg.imageId });
    return;
  }

  if (msg.type === 'release') {
    const stored = images.get(msg.imageId);
    if (!stored) return;
    if (stored.inFlight > 0) {
      // 计算中换图：等当前遮罩算完再释放，在途任务仍可正常完成。
      stored.releasePending = true;
    } else {
      deleteImage(msg.imageId);
    }
    return;
  }

  if (msg.type === 'compute') {
    const stored = images.get(msg.imageId);
    if (!stored) {
      scope.postMessage({
        type: 'error',
        id: msg.id,
        message: `Worker 中没有照片 ${msg.imageId} 的灰度数据（attach 缺失或已释放）。`,
      });
      return;
    }
    stored.inFlight += 1;
    try {
      const result: MaskResult = solveSharedMask({
        key: msg.key,
        width: stored.width,
        height: stored.height,
        gray: stored.gray,
        boxes: msg.boxes,
      });
      scope.postMessage({ type: 'result', id: msg.id, result });
    } catch (err) {
      scope.postMessage({
        type: 'error',
        id: msg.id,
        message: err instanceof Error ? err.message : String(err),
      });
    } finally {
      settleCompute(stored, msg.imageId);
    }
  }
};
