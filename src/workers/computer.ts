import type { ComputeRequest, MaskComputer, MaskResult } from '../types';

type WorkerOutMessage =
  | { type: 'attached'; imageId: string }
  | { type: 'result'; id: number; result: MaskResult }
  | { type: 'error'; id: number; message: string };

interface ImageState {
  /** 已发起、尚未收到 result/error 的 compute 数量。 */
  inFlight: number;
  /** 在途期间是否已请求释放（在途清零后立即向 Worker 发 release）。 */
  releasePending: boolean;
}

interface PendingJob {
  resolve: (result: MaskResult) => void;
  reject: (err: Error) => void;
  imageId: string;
}

/**
 * 基于 Web Worker 的 MaskComputer 实现。
 * 每张照片的灰度只 attach 一次（结构化克隆一份到 Worker），之后的框编辑
 * 只传很小的矩形参数。请求按自增 id 关联响应；会话层负责世代守卫。
 *
 * 内存回收（修复多张 4096 照片连续载入后的灰度副本泄漏）：
 * - releasePhoto(imageId) 通知 Worker 删除灰度副本；
 * - 该照片仍有在途计算时不立即释放，等最后一个结果返回后再发 release，
 *   因此“计算中换图”不会让在途任务因灰度被删而失败；
 * - 释放后同一 id 再次计算会重新 attach（Worker 侧整体替换旧条目）。
 */
export function createWorkerComputer(): MaskComputer {
  const worker = new Worker(new URL('./mask.worker.ts', import.meta.url), {
    type: 'module',
  });

  let nextId = 0;
  const pending = new Map<number, PendingJob>();
  const images = new Map<string, ImageState>();

  function settleJob(id: number): PendingJob | undefined {
    const job = pending.get(id);
    if (!job) return undefined;
    pending.delete(id);
    const state = images.get(job.imageId);
    if (state) {
      state.inFlight = Math.max(0, state.inFlight - 1);
      if (state.inFlight === 0 && state.releasePending) {
        worker.postMessage({ type: 'release', imageId: job.imageId });
        images.delete(job.imageId);
      }
    }
    return job;
  }

  worker.addEventListener('message', (ev: MessageEvent<WorkerOutMessage>) => {
    const msg = ev.data;
    if (!msg) return;
    if (msg.type === 'result') {
      settleJob(msg.id)?.resolve(msg.result);
    } else if (msg.type === 'error') {
      settleJob(msg.id)?.reject(new Error(msg.message));
    }
  });

  worker.addEventListener('error', (ev: ErrorEvent) => {
    const err = new Error(ev.message || '遮罩计算 Worker 发生错误。');
    for (const [id, job] of pending) {
      job.reject(err);
      pending.delete(id);
      const state = images.get(job.imageId);
      if (state) state.inFlight = Math.max(0, state.inFlight - 1);
    }
    // Worker 整体出错后，待释放标记已无意义：清理本地登记，
    // 后续若仍有请求会重新 attach（若 Worker 已不可用则由其错误处理接管）。
    for (const [imageId, state] of images) {
      if (state.inFlight === 0) images.delete(imageId);
    }
  });

  const computer: MaskComputer = (req: ComputeRequest): Promise<MaskResult> =>
    new Promise<MaskResult>((resolve, reject) => {
      const id = (nextId += 1);
      pending.set(id, { resolve, reject, imageId: req.photo.id });

      let state = images.get(req.photo.id);
      if (!state) {
        // 首次使用（或释放后重新使用）：登记并把灰度克隆一份到 Worker。
        state = { inFlight: 0, releasePending: false };
        images.set(req.photo.id, state);
        worker.postMessage({
          type: 'attach',
          imageId: req.photo.id,
          width: req.photo.width,
          height: req.photo.height,
          gray: req.photo.gray,
        });
      }
      state.inFlight += 1;
      worker.postMessage({
        type: 'compute',
        id,
        key: req.key,
        imageId: req.photo.id,
        boxes: req.boxes,
      });
    });

  computer.releasePhoto = (imageId: string): void => {
    const state = images.get(imageId);
    if (!state) return;
    if (state.inFlight > 0) {
      // 计算中换图：等当前遮罩算完（结果仍会返回给会话层的世代守卫），
      // 再由 settleJob 自动发送 release。
      state.releasePending = true;
      return;
    }
    worker.postMessage({ type: 'release', imageId });
    images.delete(imageId);
  };

  // 供浏览器自测 / 人工调试使用的观察器。用方括号属性赋值（压缩器不会改写键名），
  // 且对象就在工厂闭包内、直接读取同一份 images/state，不受模块重复打包影响。
  const debug: ComputerDebug = {
    retainedImageIds: () => Array.from(images.keys()),
    stateOf: (imageId: string) => {
      const s = images.get(imageId);
      return s ? { ...s } : null;
    },
  };
  (computer as unknown as Record<string, unknown>)['computerDebug'] = debug;

  return computer;
}

/** 计算端调试观察器（保留照片 id、在途/待释放状态）。 */
export interface ComputerDebug {
  retainedImageIds: () => string[];
  stateOf: (imageId: string) => { inFlight: number; releasePending: boolean } | null;
}
