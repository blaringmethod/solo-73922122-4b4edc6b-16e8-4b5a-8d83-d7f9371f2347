import { buildKey, defaultBoxes } from './geometry';
import type {
  BoxRects,
  ConfirmedProof,
  EventKind,
  MaskComputer,
  MaskResult,
  PhotoAsset,
  Rect,
  SessionEvent,
  SessionState,
} from '../types';

const MAX_EVENTS = 80;

function cloneBoxes(boxes: BoxRects): BoxRects {
  return {
    wide: { ...boxes.wide },
    narrow: { ...boxes.narrow },
  };
}

function rectSummary(r: Rect): string {
  return `x${r.x},y${r.y},${r.w}×${r.h}`;
}

/**
 * 校样会话：管理“已确认校样”与“编辑草稿”两条线，以及计算任务的世代守卫。
 *
 * 关键不变量：
 * - confirmed（左栏旧校样）只有在当前草稿的结果计算完成且用户确认后才会被替换；
 * - 每次草稿输入变化都会递增 draftRevision；异步结果返回时只有
 *   “revision 仍一致且 key 等于当前草稿 key”才能成为候选；
 * - 迟到结果不会被丢弃：按其自身 key 写入内容缓存，将来草稿恰好回到
 *   同一张照片 + 完全相同的两个框时可直接复用——即“迟到的结果只能用于
 *   它所对应的照片和框”。
 */
export class ProofSession {
  state: SessionState;
  computer: MaskComputer;

  private listeners = new Set<() => void>();
  private cache = new Map<string, MaskResult>();
  private draftRevision = 0;
  private eventSeq = 0;

  constructor(computer: MaskComputer) {
    this.computer = computer;
    this.state = {
      draft: { photo: null, boxes: defaultBoxes(1, 1) },
      confirmed: null,
      status: 'idle',
      activeKey: null,
      candidate: null,
      error: null,
      jobSeq: 0,
      events: [],
    };
    this.log('info', '校样页已就绪：请载入 8 位灰度 PNG，或使用内置亮斑样图。');
  }

  subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  /** 通知所有订阅者重绘（UI 内部状态变化如选中框也可调用）。 */
  emit(): void {
    for (const fn of this.listeners) fn();
  }

  private log(kind: EventKind, message: string, key?: string): void {
    this.eventSeq += 1;
    const event: SessionEvent = { id: this.eventSeq, at: Date.now(), kind, message, key };
    this.state.events = [event, ...this.state.events].slice(0, MAX_EVENTS);
  }

  /** 当前草稿对应的内容 key；无照片时为 null。 */
  currentKey(): string | null {
    const { photo, boxes } = this.state.draft;
    if (!photo) return null;
    return buildKey(photo.id, boxes);
  }

  /** 载入新照片作为草稿（两个框重置为该尺寸的默认位置）。 */
  loadPhoto(photo: PhotoAsset): void {
    this.draftRevision += 1;
    this.state.draft = { photo, boxes: defaultBoxes(photo.width, photo.height) };
    this.state.status = 'idle';
    this.state.activeKey = null;
    this.state.candidate = null;
    this.state.error = null;
    this.log(
      'load',
      `载入照片「${photo.name}」：${photo.width}×${photo.height}，8 位灰度，${(photo.byteSize / 1024).toFixed(0)} KB。两框已放到默认位置。`,
    );
    this.emit();
  }

  /** 更新某个标题框（矩形应为已取整、已夹紧的图像坐标）。 */
  setBox(boxId: keyof BoxRects, rect: Rect): void {
    const photo = this.state.draft.photo;
    if (!photo) return;
    const next = { ...this.state.draft.boxes, [boxId]: { ...rect } };
    const prev = this.state.draft.boxes[boxId];
    if (
      prev.x === next[boxId].x &&
      prev.y === next[boxId].y &&
      prev.w === next[boxId].w &&
      prev.h === next[boxId].h
    ) {
      return;
    }
    this.draftRevision += 1;
    this.state.draft = { photo, boxes: next };
    this.state.status = 'idle';
    this.state.activeKey = null;
    this.state.candidate = null;
    this.state.error = null;
    this.emit();
  }

  /** 记录一条外部交互事件（如一次拖拽结束 / 数值框提交）。 */
  recordEvent(kind: EventKind, message: string): void {
    this.log(kind, message);
    this.emit();
  }

  /** 清空事件日志。 */
  clearEvents(): void {
    this.state.events = [];
    this.emit();
  }

  /** 报告载入等发生在会话状态之外的错误。 */
  reportError(message: string): void {
    this.state.error = message;
    this.log('error', message);
    this.emit();
  }

  /** 重置两个框到默认位置。 */
  resetBoxes(): void {
    const photo = this.state.draft.photo;
    if (!photo) return;
    this.draftRevision += 1;
    this.state.draft = { photo, boxes: defaultBoxes(photo.width, photo.height) };
    this.state.status = 'idle';
    this.state.activeKey = null;
    this.state.candidate = null;
    this.state.error = null;
    this.log('edit', '两个标题框已恢复默认位置。');
    this.emit();
  }

  /** 放弃草稿改动，把草稿恢复为最近一次已确认校样（照片与框都回退）。 */
  revertToConfirmed(): boolean {
    const confirmed = this.state.confirmed;
    if (!confirmed) return false;
    this.draftRevision += 1;
    this.state.draft = { photo: confirmed.photo, boxes: cloneBoxes(confirmed.boxes) };
    this.state.status = 'idle';
    this.state.activeKey = null;
    this.state.candidate = null;
    this.state.error = null;
    this.log('revert', '草稿已恢复为最近一次已确认校样的照片与两个框。');
    this.emit();
    return true;
  }

  /**
   * 为当前草稿发起一次遮罩计算。相同 key 的结果已缓存时立即成为候选，
   * 不再调用计算机（缓存结果本来就严格对应这张照片与这两个框）。
   */
  recompute(): void {
    const key = this.currentKey();
    const photo = this.state.draft.photo;
    if (!key || !photo) return;
    const boxes = cloneBoxes(this.state.draft.boxes);

    const cached = this.cache.get(key);
    if (cached) {
      this.state.status = 'ready';
      this.state.activeKey = key;
      this.state.candidate = cached;
      this.state.error = null;
      this.log(
        'compute-done',
        `命中该照片+框的已算结果：最低不透明度 ${cached.opacity}%（最亮灰度 ${cached.gMax}），可直接确认。`,
        key,
      );
      this.emit();
      return;
    }

    const revision = this.draftRevision;
    const jobSeq = (this.state.jobSeq + 1) as number;
    this.state.jobSeq = jobSeq;
    this.state.status = 'computing';
    this.state.activeKey = key;
    this.state.candidate = null;
    this.state.error = null;
    this.log(
      'compute-start',
      `计算任务 #${jobSeq} 开始：${photo.name}；横版[${rectSummary(boxes.wide)}]、窄版[${rectSummary(boxes.narrow)}]。`,
      key,
    );
    this.emit();

    this.computer({ key, photo, boxes })
      .then((result: MaskResult) => {
        this.cache.set(result.key, result);
        const stillCurrent =
          revision === this.draftRevision && this.currentKey() === result.key;
        if (stillCurrent) {
          this.state.candidate = result;
          this.state.status = 'ready';
          this.state.activeKey = result.key;
          this.log(
            'compute-done',
            `任务 #${jobSeq} 完成：共用黑遮罩最低整数不透明度 p=${result.opacity}%；两框最亮像素 g=${result.gMax}，该档最低对比度 ${result.minContrast.toFixed(3)}（p-1 时 ${
              result.previousContrast === null ? '—' : result.previousContrast.toFixed(3)
            }）；违例像素 ${result.violationsAtChosen}。`,
            result.key,
          );
        } else {
          this.log(
            'compute-stale',
            `任务 #${jobSeq} 的结果迟到（p=${result.opacity}%）：它只对应「${result.key}」所标识的照片与框，与当前草稿不一致，已归档到结果缓存，未应用。`,
            result.key,
          );
        }
        this.emit();
      })
      .catch((err: unknown) => {
        const message = err instanceof Error ? err.message : String(err);
        if (revision === this.draftRevision && this.currentKey() === key) {
          this.state.status = 'error';
          this.state.error = message;
          this.log('error', `计算任务 #${jobSeq} 失败：${message}`, key);
        } else {
          this.log('error', `过期计算任务 #${jobSeq} 失败：${message}`, key);
        }
        this.emit();
      });
  }

  /** 确认当前候选为正式校样。只有候选严格对应当前草稿且计算就绪时才成功。 */
  confirm(): ConfirmedProof | null {
    const candidate = this.state.candidate;
    const key = this.currentKey();
    if (this.state.status !== 'ready' || !candidate || !key || candidate.key !== key) {
      this.log('error', '确认被拒绝：当前草稿的新遮罩尚未计算完成，或候选与当前照片/框不匹配。');
      this.emit();
      return null;
    }
    const photo = this.state.draft.photo;
    if (!photo) return null;
    const proof: ConfirmedProof = {
      key,
      photo,
      boxes: cloneBoxes(this.state.draft.boxes),
      result: candidate,
      confirmedAt: Date.now(),
    };
    this.state.confirmed = proof;
    this.log(
      'confirm',
      `✅ 已确认校样：「${photo.name}」两框共用黑色遮罩 p=${candidate.opacity}%（对比度 ${candidate.minContrast.toFixed(3)} ≥ 4.5）。`,
      key,
    );
    this.emit();
    return proof;
  }
}
