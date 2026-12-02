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

/** 可控计算机：每个请求挂起为一个 gate，由测试决定何时返回（模拟迟到）。 */
function gatedComputer(): { computer: MaskComputer; gates: Gate[]; calls: ComputeRequest[] } {
  const gates: Gate[] = [];
  const calls: ComputeRequest[] = [];
  const computer: MaskComputer = (req) => {
    calls.push(req);
    let resolve!: (r: MaskResult) => void;
    const promise = new Promise<MaskResult>((res) => {
      resolve = res;
    });
    gates.push({ req, resolve, promise });
    return promise;
  };
  return { computer, gates, calls };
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

describe('ProofSession 世代守卫与迟到结果', () => {
  it('计算中换图：先发起的 A 结果迟到，不得应用到 B 草稿；B 结果正常候选并可确认', async () => {
    const fake = gatedComputer();
    const session = new ProofSession(fake.computer);

    const photoA = fakePhoto('photo-A');
    const photoB = fakePhoto('photo-B', 200, 200);

    // 载入 A 并发起任务 #1
    session.loadPhoto(photoA);
    session.recompute();
    const keyA = session.currentKey()!;
    expect(fake.gates).toHaveLength(1);
    expect(session.state.status).toBe('computing');

    // 计算中换图到 B（旧确认校样此时为空，但状态上 confirmed 与 draft 分离）
    session.loadPhoto(photoB);
    session.recompute();
    const keyB = session.currentKey()!;
    expect(keyA).not.toBe(keyB);
    expect(fake.gates).toHaveLength(2);
    expect(session.state.status).toBe('computing');
    expect(session.state.candidate).toBeNull();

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

    // 确认 B → 正式校样为 B/51
    const proof = session.confirm();
    expect(proof).not.toBeNull();
    expect(proof?.key).toBe(keyB);
    expect(proof?.result.opacity).toBe(51);
    expect(session.state.confirmed?.photo.id).toBe('photo-B');
  });

  it('迟到结果按 key 缓存；草稿回到完全相同的照片与框时可复用，且旧确认校样不被换图替换', async () => {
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

    fake.gates[1].resolve(realResultFor(fake.calls[1], 51));
    await tick();
    session.confirm();
    expect(session.state.confirmed?.key).toBe(keyB);

    // A 迟到结果到达，仅归档
    fake.gates[0].resolve(realResultFor(fake.calls[0], 54));
    await tick();
    expect(session.state.confirmed?.key).toBe(keyB); // 旧校样仍是 B

    // 草稿切回 A（同一 PhotoAsset + 默认框 → keyA 与迟到结果一致）
    session.loadPhoto(photoA);
    expect(session.state.confirmed?.key).toBe(keyB); // 旧校样继续可看
    const callsBeforeCacheHit = fake.calls.length;
    session.recompute(); // 应命中 A 的缓存
    expect(fake.calls.length).toBe(callsBeforeCacheHit); // 没有新计算任务
    expect(session.state.status).toBe('ready');
    expect(session.state.candidate?.key).toBe(keyA);
    expect(session.state.candidate?.opacity).toBe(54);

    // 此时确认得到 A/54
    expect(session.confirm()?.result.opacity).toBe(54);
    expect(session.state.confirmed?.key).toBe(keyA);
  });

  it('候选与当前 key 不匹配时禁止确认；改框后旧候选立即失效', async () => {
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

    // 再改一个框 → 候选清空、状态 idle，确认被拒
    const wide = { ...session.state.draft.boxes.wide };
    session.setBox('wide', { ...wide, x: wide.x + 5 });
    expect(session.state.candidate).toBeNull();
    expect(session.state.status).toBe('idle');
    expect(session.confirm()).toBeNull();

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

  it('revertToConfirmed 把草稿（含新换的照片）恢复为已确认校样', async () => {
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

    session.loadPhoto(photoC);
    expect(session.state.draft.photo?.id).toBe('photo-C');
    expect(session.revertToConfirmed()).toBe(true);
    expect(session.state.draft.photo?.id).toBe('photo-A');
    expect(session.state.draft.boxes).toEqual(session.state.confirmed!.boxes);

    session.recompute(); // A 的 key 已有缓存
    expect(session.state.candidate?.opacity).toBe(40);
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
