import type { ComputeRequest, MaskComputer, MaskResult } from '../types';

type WorkerOutMessage =
  | { type: 'attached'; imageId: string }
  | { type: 'result'; id: number; result: MaskResult }
  | { type: 'error'; id: number; message: string };

/**
 * 基于 Web Worker 的 MaskComputer 实现。
 * 每张照片的灰度只 attach 一次（结构化克隆一份到 Worker），之后的框编辑
 * 只传很小的矩形参数。请求按自增 id 关联响应；会话层负责世代守卫。
 */
export function createWorkerComputer(): MaskComputer {
  const worker = new Worker(new URL('./mask.worker.ts', import.meta.url), {
    type: 'module',
  });

  let nextId = 0;
  const pending = new Map<number, {
    resolve: (result: MaskResult) => void;
    reject: (err: Error) => void;
  }>();
  const attached = new Set<string>();

  worker.addEventListener('message', (ev: MessageEvent<WorkerOutMessage>) => {
    const msg = ev.data;
    if (!msg) return;
    if (msg.type === 'result') {
      const p = pending.get(msg.id);
      if (p) {
        pending.delete(msg.id);
        p.resolve(msg.result);
      }
    } else if (msg.type === 'error') {
      const p = pending.get(msg.id);
      if (p) {
        pending.delete(msg.id);
        p.reject(new Error(msg.message));
      }
    }
  });

  worker.addEventListener('error', (ev: ErrorEvent) => {
    const err = new Error(ev.message || '遮罩计算 Worker 发生错误。');
    for (const [id, p] of pending) {
      p.reject(err);
      pending.delete(id);
    }
  });

  return (req: ComputeRequest): Promise<MaskResult> =>
    new Promise<MaskResult>((resolve, reject) => {
      const id = (nextId += 1);
      pending.set(id, { resolve, reject });
      if (!attached.has(req.photo.id)) {
        attached.add(req.photo.id);
        worker.postMessage({
          type: 'attach',
          imageId: req.photo.id,
          width: req.photo.width,
          height: req.photo.height,
          gray: req.photo.gray,
        });
      }
      worker.postMessage({
        type: 'compute',
        id,
        key: req.key,
        imageId: req.photo.id,
        boxes: req.boxes,
      });
    });
}
