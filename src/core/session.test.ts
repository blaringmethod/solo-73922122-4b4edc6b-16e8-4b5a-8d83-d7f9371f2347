import { describe, expect, it, vi } from 'vitest';
import { ProofSession } from './session';
import { solveSharedMask } from './maskSolver';
import type { ComputeRequest, MaskComputer, MaskResult, PhotoAsset } from '../types';

function fakePhoto(id: string, width = 120, height = 90): PhotoAsset {
  return {
    id,
    name: `${id}.png`,
    width,
    height,
    gray: new Uint8Array(width * height),
    source: {} as CanvasImageSource,
    byteSize: 1024,
  };
}

interface Gate {
  req: ComputeRequest;
  resolve: (r: MaskResult) => void;
  promise: Promise<MaskResult>;
}

/**
 * 可控计算机：每个请求挂起为一个 gate，由测试决定何时返回（模拟迟到）。
 * 同时记录 releasePhoto 调用，模拟计算端灰度副本的释放。
 */
function gatedComputer(): {
  computer: MaskComputer;
  gates: Gate[];
  calls: ComputeRequest[];
  releases: string[];
} {
  const gates: Gate[] = [];
  const calls: ComputeRequest[] = [];
  const releases: string[] = [];
  const computer: MaskComputer = (req) => {
    calls.push(req);
    let resolve!: (r: MaskResult) => void;
    const promise = new Promise<MaskResult>((res) => {
      resolve = res;
    });
    gates.push({ req, resolve, promise });
    return promise;
  };
  computer.releasePhoto = (imageId: string) => {
    releases.push(imageId);
  };
  return { computer, gates, calls, releases };
}

/** 用真实求解器为请求生成结果（灰度全 128，仅用于让结果 key/字段自洽）。 */
function realResultFor(req: ComputeRequest, opacityOverride?: number): MaskResult {
  const result = solveSharedMask({
    key: req.key,
    width: req.photo.width,
    height: req.photo.height,
    gray: req.photo.gray,
    boxes: req.boxes,
  });
  if (opacityOverride !== undefined) {
    return { ...result, opacity: opacityOverride };
  }
  return result;
}

const tick = () => new Promise((r) => setTimeout(r, 0));

describe('ProofSession 世代守卫、迟到结果与内存回收', () => {
  it('计算中换图：先发起的 A 结果迟到，不得应用到 B 草稿；B 结果正常候选并可确认；A 算完后被退休并清缓存/释放灰度', async () => {
    const fake = gatedComputer();
    const retired: string[] = [];
    const session = new ProofSession(fake.computer, { onRetirePhoto: (id) => retired.push(id) });

    const photoA = fakePhoto('photo-A');
    const photoB = fakePhoto('photo-B', 200, 200);

    // 载入 A 并发起任务 #1
    session.loadPhoto(photoA);
    session.recompute();
    const keyA = session.currentKey()!;
    expect(fake.gates).toHaveLength(1);
    expect(session.state.status).toBe('computing');
    // A 仍在计算，虽然草稿已可换走，但在途期间必须保留
    expect(session.retainedPhotoIds()).toContain('photo-A');
    expect(fake.releases).not.toContain('photo-A');

    // 计算中换图到 B（旧确认校样此时为空，但状态上 confirmed 与 draft 分离）
    session.loadPhoto(photoB);
    session.recompute();
    const keyB = session.currentKey()!;
    expect(keyA).not.toBe(keyB);
    expect(fake.gates).toHaveLength(2);
    expect(session.state.status).toBe('computing');
    expect(session.state.candidate).toBeNull();
    // A 已无引用但仍有在途计算：不能释放灰度（否则 A 的计算无法完成）
    expect(session.inFlightPhotoIds()).toEqual(['photo-A', 'photo-B']);
    expect(fake.releases).toHaveLength(0);

    // B 先算完 → 成为当前候选
    fake.gates[1].resolve(realResultFor(fake.calls[1], 51));
    await tick();
    expect(session.state.status).toBe('ready');
    expect(session.state.candidate?.key).toBe(keyB);
    expect(session.state.candidate?.opacity).toBe(51);

    // A 的结果迟到
    fake.gates[0].resolve(realResultFor(fake.calls[0], 54));
    await tick();
    await tick();

    // 当前候选仍是 B，A 的 54% 没有泄漏
    expect(session.state.candidate?.key).toBe(keyB);
    expect(session.state.candidate?.opacity).toBe(51);
    expect(session.state.status).toBe('ready');

    // 日志记录了迟到隔离，且携带 A 自己的 key
    const stale = session.state.events.find((e) => e.kind === 'compute-stale');
    expect(stale).toBeTruthy();
    expect(stale?.key).toBe(keyA);
    expect(stale?.message).toContain('迟到');

    // A 在途归零：缓存被清空、计算端收到 release、UI 退休回调触发
    expect(session.hasCacheForPhoto('photo-A')).toBe(false);
    expect(fake.releases).toContain('photo-A');
    expect(retired).toContain('photo-A');
    expect(session.retainedPhotoIds()).toEqual(['photo-B']);
    expect(session.inFlightPhotoIds()).toEqual([]);

    // 确认 B → 正式校样为 B/51
    const proof = session.confirm();
    expect(proof).not.toBeNull();
    expect(proof?.key).toBe(keyB);
    expect(proof?.result.opacity).toBe(51);
    expect(session.state.confirmed?.photo.id).toBe('photo-B');
    // 确认后 B 同时被草稿与校样引用，仍然保留
    expect(session.retainedPhotoIds()).toEqual(['photo-B']);
  });

  it('已退休照片的迟到结果直接丢弃：不进缓存、不替换候选；同照片再次载入需重新计算', async () => {
    const fake = gatedComputer();
    const session = new ProofSession(fake.computer);
    const photoA = fakePhoto('photo-A');
    const photoB = fakePhoto('photo-B');

    session.loadPhoto(photoA);
    session.recompute();
    const keyA = session.currentKey()!;

    session.loadPhoto(photoB);
    session.recompute();
    const keyB = session.currentKey()!;

    // B 先算完并确认 → B 成为已确认校样
    fake.gates[1].resolve(realResultFor(fake.calls[1], 51));
    await tick();
    session.confirm();
    expect(session.state.confirmed?.key).toBe(keyB);

    // A 迟到结果到达：A 既不在草稿也不在校样（在途此时才归零），结果必须丢弃
    fake.gates[0].resolve(realResultFor(fake.calls[0], 54));
    await tick();
    expect(session.state.confirmed?.key).toBe(keyB);
    expect(session.hasCacheForPhoto('photo-A')).toBe(false);
    expect(fake.releases).toContain('photo-A');
    expect(session.retainedPhotoIds()).toEqual(['photo-B']);
    const stale = session.state.events.find((e) => e.kind === 'compute-stale');
    expect(stale?.message).toContain('直接丢弃');

    // 再次载入 A（同 PhotoAsset 引用）：没有缓存可用，必须重新发起计算
    session.loadPhoto(photoA);
    expect(session.state.confirmed?.key).toBe(keyB); // 旧校样继续可看
    expect(session.retainedPhotoIds().sort()).toEqual(['photo-A', 'photo-B']);
    const callsBefore = fake.calls.length;
    session.recompute();
    expect(fake.calls.length).toBe(callsBefore + 1);
    expect(session.state.status).toBe('computing');

    // 新计算完成后成为候选
    fake.gates[2].resolve(realResultFor(fake.calls[2], 54));
    await tick();
    expect(session.state.candidate?.key).toBe(keyA);
    expect(session.state.candidate?.opacity).toBe(54);
    expect(session.confirm()?.result.opacity).toBe(54);
  });

  it('同 id 照片重新载入后，旧世代的在途结果晚到也不能复活缓存', async () => {
    const fake = gatedComputer();
    const session = new ProofSession(fake.computer);
    const photoA1 = fakePhoto('photo-A');

    session.loadPhoto(photoA1);
    session.recompute();
    expect(fake.gates).toHaveLength(1);

    // 模拟同 id 资产被重新解码载入（新对象、同 id）
    const photoA2 = fakePhoto('photo-A');
    session.loadPhoto(photoA2);
    session.recompute();
    expect(fake.gates).toHaveLength(2);

    // 旧世代结果晚到
    fake.gates[0].resolve(realResultFor(fake.calls[0], 54));
    await tick();
    expect(session.hasCacheForPhoto('photo-A')).toBe(false);
    expect(session.state.candidate).toBeNull();
    expect(session.state.status).toBe('computing');

    // 新世代结果正常落地
    const keyA2 = session.currentKey()!;
    fake.gates[1].resolve(realResultFor(fake.calls[1], 40));
    await tick();
    expect(session.state.candidate?.key).toBe(keyA2);
    expect(session.state.candidate?.opacity).toBe(40);
  });

  it('候选与当前 key 不匹配时禁止确认；改框后旧候选立即失效，且同照片改框不触发退休', async () => {
    const fake = gatedComputer();
    const session = new ProofSession(fake.computer);
    const photoA = fakePhoto('photo-A');
    session.loadPhoto(photoA);
    session.recompute();
    const keyA = session.currentKey()!;

    // 计算未完成不能确认
    expect(session.confirm()).toBeNull();

    fake.gates[0].resolve(realResultFor(fake.calls[0]));
    await tick();
    expect(session.state.candidate?.key).toBe(keyA);
    expect(session.confirm()?.key).toBe(keyA);

    // 再改一个框 → 候选清空、状态 idle，确认被拒；照片仍被草稿引用，不退休
    const wide = { ...session.state.draft.boxes.wide };
    session.setBox('wide', { ...wide, x: wide.x + 5 });
    expect(session.state.candidate).toBeNull();
    expect(session.state.status).toBe('idle');
    expect(session.confirm()).toBeNull();
    expect(session.retainedPhotoIds()).toEqual(['photo-A']);
    expect(fake.releases).toHaveLength(0);

    // 新计算完成后才能再次确认
    session.recompute();
    expect(fake.gates).toHaveLength(2);
    const keyA2 = session.currentKey()!;
    expect(keyA2).not.toBe(keyA);
    fake.gates[1].resolve(realResultFor(fake.calls[1]));
    await tick();
    expect(session.state.candidate?.key).toBe(keyA2);
    expect(session.confirm()).not.toBeNull();
  });

  it('revertToConfirmed 把草稿（含新换的照片）恢复为已确认校样；恢复后可直接改框、重算、确认，无需重新选文件', async () => {
    const fake = gatedComputer();
    const session = new ProofSession(fake.computer);
    const photoA = fakePhoto('photo-A');
    const photoC = fakePhoto('photo-C');

    session.loadPhoto(photoA);
    session.recompute();
    fake.gates[0].resolve(realResultFor(fake.calls[0], 40));
    await tick();
    session.confirm();
    expect(session.state.confirmed?.photo.id).toBe('photo-A');

    // 载入 C：A 仍被已确认校样引用，不能退休
    session.loadPhoto(photoC);
    expect(session.state.draft.photo?.id).toBe('photo-C');
    expect(session.retainedPhotoIds().sort()).toEqual(['photo-A', 'photo-C']);
    expect(fake.releases).toHaveLength(0);

    // 恢复 → 草稿回到 A；C 立即失去引用且无在途计算，被退休
    expect(session.revertToConfirmed()).toBe(true);
    expect(session.state.draft.photo?.id).toBe('photo-A');
    expect(session.state.draft.boxes).toEqual(session.state.confirmed!.boxes);
    expect(session.retainedPhotoIds()).toEqual(['photo-A']);
    expect(fake.releases).toEqual(['photo-C']);

    // A 的 key 已有缓存：恢复后直接就绪，无需重新选文件/重新计算
    session.recompute();
    expect(session.state.candidate?.opacity).toBe(40);

    // 直接改框、重算、再次确认（走真实新计算）
    const wide = { ...session.state.draft.boxes.wide };
    session.setBox('wide', { ...wide, w: wide.w - 10 });
    session.recompute();
    expect(fake.gates).toHaveLength(2);
    fake.gates[1].resolve(realResultFor(fake.calls[1], 41));
    await tick();
    expect(session.state.status).toBe('ready');
    const proof = session.confirm();
    expect(proof).not.toBeNull();
    expect(proof?.photo.id).toBe('photo-A');
  });

  it('确认新校样后，上一份校样照片立即退休：缓存清空、计算端释放、退休回调触发', async () => {
    const fake = gatedComputer();
    const retired: string[] = [];
    const session = new ProofSession(fake.computer, { onRetirePhoto: (id) => retired.push(id) });
    const photoA = fakePhoto('photo-A');
    const photoB = fakePhoto('photo-B');

    // A：算完并确认
    session.loadPhoto(photoA);
    session.recompute();
    expect(fake.gates).toHaveLength(1);
    fake.gates[0].resolve(realResultFor(fake.calls[0], 40));
    await tick();
    expect(session.confirm()?.photo.id).toBe('photo-A');
    expect(session.hasCacheForPhoto('photo-A')).toBe(true);

    // B：算完并确认 → A 失去最后引用
    session.loadPhoto(photoB);
    session.recompute();
    expect(fake.gates).toHaveLength(2);
    fake.gates[1].resolve(realResultFor(fake.calls[1], 51));
    await tick();
    const proof = session.confirm();
    expect(proof?.photo.id).toBe('photo-B');
    expect(session.hasCacheForPhoto('photo-A')).toBe(false);
    expect(session.hasCacheForPhoto('photo-B')).toBe(true);
    expect(fake.releases).toEqual(['photo-A']);
    expect(retired).toEqual(['photo-A']);
    expect(session.retainedPhotoIds()).toEqual(['photo-B']);
  });

  it('订阅者在状态变化时被通知', () => {
    const fake = gatedComputer();
    const session = new ProofSession(fake.computer);
    const fn = vi.fn();
    const unsub = session.subscribe(fn);
    session.loadPhoto(fakePhoto('p'));
    expect(fn).toHaveBeenCalled();
    unsub();
    const calls = fn.mock.calls.length;
    session.recordEvent('info', 'x');
    expect(fn.mock.calls.length).toBe(calls); // 退订后不再通知
  });
});
