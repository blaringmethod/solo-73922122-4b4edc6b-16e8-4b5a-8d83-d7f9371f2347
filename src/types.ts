/** 校样页共享类型定义。 */

/** 图像像素坐标系下的整数矩形（左上角 + 宽高，单位：照片像素）。 */
export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** 两处标题区的标识：横版 / 窄版。 */
export type BoxId = 'wide' | 'narrow';

export type BoxRects = Record<BoxId, Rect>;

export const BOX_META: Record<
  BoxId,
  { label: string; short: string; color: string; halo: string; hint: string }
> = {
  wide: {
    label: '横版标题区',
    short: '横版',
    color: '#f59e0b',
    halo: 'rgba(0,0,0,0.65)',
    hint: '横版展讯封面的白标题压在这一宽幅区域',
  },
  narrow: {
    label: '窄版标题区',
    short: '窄版',
    color: '#22d3ee',
    halo: 'rgba(0,0,0,0.65)',
    hint: '窄版（竖幅）封面的白标题压在这一竖向区域',
  },
};

/** 已解码的 8 位灰度照片。gray 长度 = width*height，行优先。 */
export interface PhotoAsset {
  id: string;
  name: string;
  width: number;
  height: number;
  /** 8 位灰度采样值（0=黑，255=白）。 */
  gray: Uint8Array;
  /** 由灰度重建的不透明 RGBA 画布源，供两个校样画布 drawImage。 */
  source: CanvasImageSource;
  byteSize: number;
}

export interface LimitingPoint {
  x: number;
  y: number;
  g: number;
}

export interface RectStat {
  id: BoxId;
  rect: Rect;
  /** 该框内最亮灰度（对比度的控制像素）。 */
  maxGray: number;
  /** 达到 maxGray 的若干代表点（最多 6 个）。 */
  maxPoints: LimitingPoint[];
  /** 框内扫描像素数。 */
  pixels: number;
}

/** 一次遮罩求解的完整结果（内容寻址，可按 key 缓存）。 */
export interface MaskResult {
  key: string;
  /** 最低整数百分比不透明度（0..100）。 */
  opacity: number;
  targetRatio: number;
  /** 在所选 p 下、由全局最亮像素决定的最低白字对比度。 */
  minContrast: number;
  /** p-1 时的最低对比度（p=0 时为 null），用于证明最小性。 */
  previousContrast: number | null;
  /** 两框内全局最亮灰度。 */
  gMax: number;
  /** 全局最亮像素代表点。 */
  controllingPoints: LimitingPoint[];
  /** 实际扫描的像素总数（两框分别计数，重叠会重复）。 */
  scannedPixels: number;
  /** 所选 p 下违反 4.5 的像素数（应为 0）。 */
  violationsAtChosen: number;
  /** p-1 下违反 4.5 的像素数（应 > 0；p=0 时为 0）。 */
  violationsAtPrevious: number;
  rectStats: RectStat[];
  /** 两框像素灰度直方图（256 桶）。 */
  histogram: number[];
  createdAt: number;
  model: string;
}

export interface ComputeRequest {
  key: string;
  photo: PhotoAsset;
  boxes: BoxRects;
}

export interface MaskComputer {
  (req: ComputeRequest): Promise<MaskResult>;
  /**
   * 释放计算端为该照片保留的灰度副本。
   * 若该照片仍有在途计算，则推迟到最后一个计算结束后再释放，
   * 保证“计算中仍能换图”、在途任务不会因灰度被删而失败。
   */
  releasePhoto?(imageId: string): void;
}

export type JobStatus = 'idle' | 'computing' | 'ready' | 'error';

export type EventKind =
  | 'load'
  | 'edit'
  | 'compute-start'
  | 'compute-done'
  | 'compute-stale'
  | 'confirm'
  | 'revert'
  | 'error'
  | 'info';

export interface SessionEvent {
  id: number;
  at: number;
  kind: EventKind;
  message: string;
  key?: string;
}

export interface ConfirmedProof {
  key: string;
  photo: PhotoAsset;
  boxes: BoxRects;
  result: MaskResult;
  confirmedAt: number;
}

export interface DraftState {
  photo: PhotoAsset | null;
  boxes: BoxRects;
}

export interface SessionState {
  draft: DraftState;
  confirmed: ConfirmedProof | null;
  status: JobStatus;
  /** 当前正在计算 / 已就绪结果对应的草稿 key。 */
  activeKey: string | null;
  candidate: MaskResult | null;
  error: string | null;
  jobSeq: number;
  events: SessionEvent[];
}
