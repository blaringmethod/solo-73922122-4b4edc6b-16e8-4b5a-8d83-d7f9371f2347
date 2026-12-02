/**
 * 浏览器端到端自测（Playwright + 真实构建产物）。
 *
 * 覆盖题目要求的两个关键场景：
 *  A. 亮斑样图：载入 4096×2304 真灰度 PNG → Worker 求解 → 页面显示的最低整数
 *     不透明度与 Node 侧用同一套核心代码独立计算的 oracle 完全一致 → 确认校样 →
 *     读回已确认画布像素，核验遮罩渲染后对比度仍 ≥ 4.5。
 *  B. 计算中换图：把会话计算机替换为“闸门”，让第二张图的计算挂起；随后切回
 *     亮斑图（命中缓存）；再放行第二张图的迟到结果，断言它被标记为 stale、
 *     直接丢弃（不进缓存、不替换候选），已确认校样始终是亮斑图的 p=54。
 *  C. 数值框改框：把横版框改成左上角小区域（控制点变为窄版框 g=235 → p=50），
 *     断言页面结果与 Node oracle 一致。
 *  D. 文件选择器载入第二张样图（走 File.arrayBuffer 路径）→ p=51 → 确认。
 *  E. 真实鼠标拖拽移动窄版框，断言几何精确、重算与 oracle 一致。
 *  F. 连续换图内存回收：计算中换图时旧灰度延迟释放（worker 在途计数=1、
 *     releasePending=true）；算完后旧照片在会话/Worker/主线程资产表全部回收，
 *     缓存清空、release 已发；多轮换图后只保留当前一张。
 *  G. 恢复已确认校样后无需重新选文件：直接改框、重算、再确认，链路完整。
 *
 * 用法：先 `npm run build`，再 `npm run selfcheck:browser`
 * （脚本会在 4173 端口不可用时自动拉起 `npm run preview`；也可用 PROOF_URL 指定）。
 */
import { chromium, type Page } from 'playwright';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { decodeGrayPng } from '../src/core/png';
import { solveSharedMask } from '../src/core/maskSolver';
import { defaultBoxes } from '../src/core/geometry';
import { whiteOnGrayContrast } from '../src/core/contrast';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const shotsDir = join(root, 'docs', 'selfcheck', 'shots');
mkdirSync(shotsDir, { recursive: true });

const BASE_URL = process.env.PROOF_URL ?? 'http://127.0.0.1:4173';

interface CheckResult {
  name: string;
  ok: boolean;
  detail: string;
}
const checks: CheckResult[] = [];
function check(name: string, ok: boolean, detail: unknown): void {
  const detailStr = typeof detail === 'string' ? detail : JSON.stringify(detail);
  checks.push({ name, ok, detail: detailStr });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}  ::  ${detailStr}`);
  if (!ok) process.exitCode = 1;
}

async function isUp(url: string): Promise<boolean> {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(1500) });
    return res.ok || res.status === 404;
  } catch {
    return false;
  }
}

async function waitForUp(url: string, timeoutMs = 40000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await isUp(url)) return;
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`预览服务器在 ${timeoutMs}ms 内未就绪：${url}`);
}

/** Node 侧 oracle：直接用项目核心代码解码样图并求解（与 Worker 同口径）。 */
async function decodeSample(file: string) {
  const buf = readFileSync(join(root, 'public', 'samples', file));
  return decodeGrayPng(new Uint8Array(buf));
}

async function oracleFor(file: string) {
  const img = await decodeSample(file);
  const boxes = defaultBoxes(img.width, img.height);
  const result = solveSharedMask({
    key: `oracle-${file}`,
    width: img.width,
    height: img.height,
    gray: img.gray,
    boxes,
  });
  return { image: img, opacity: result.opacity, minContrast: result.minContrast, gMax: result.gMax, boxes };
}

async function textOf(page: Page, selector: string): Promise<string> {
  return (await page.textContent(selector))?.trim() ?? '';
}

async function main(): Promise<void> {
  let server: ChildProcess | null = null;
  if (!(await isUp(BASE_URL))) {
    console.log('4173 端口无服务，自动启动 npm run preview …');
    server = spawn('npm', ['run', 'preview'], {
      cwd: root,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: process.env,
    });
    server.stdout?.on('data', (d) => process.stdout.write(`[preview] ${d}`));
    server.stderr?.on('data', (d) => process.stderr.write(`[preview] ${d}`));
    await waitForUp(BASE_URL);
  }

  // 受限容器内通过 apt 下载解包的 Chromium 依赖库（若存在则注入）；
  // 常规环境已用 `npx playwright install-deps chromium` 装好系统库，这些目录不存在即跳过。
  const extraLibDirs = [
    '/tmp/chromelibs/root/usr/lib/x86_64-linux-gnu',
    '/tmp/chromelibs/root/lib/x86_64-linux-gnu',
  ].filter((p) => existsSync(p));
  const ldLibraryPath = [...extraLibDirs, process.env.LD_LIBRARY_PATH]
    .filter(Boolean)
    .join(':');

  const browser = await chromium.launch({
    headless: true,
    env: { ...process.env, LD_LIBRARY_PATH: ldLibraryPath },
  });
  const context = await browser.newContext({ viewport: { width: 1600, height: 1000 }, deviceScaleFactor: 1 });
  const page = await context.newPage();

  const pageErrors: string[] = [];
  const consoleErrors: string[] = [];
  page.on('pageerror', (e) => pageErrors.push(e.message));
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });

  try {
    await page.goto(BASE_URL, { waitUntil: 'networkidle', timeout: 60000 });
    check('页面标题与挂载', (await page.title()).includes('校样'), await page.title());

    // 保存真实 Worker 计算机及其调试观察器：后续场景 B/F 会替换 session.computer，
    // 场景 F 的装饰器仍需把计算/释放转发给这个真实客户端。
    await page.evaluate(`(() => {
      window.__realComputer = window.__proof.computer;
      window.__realComputerDebug = window.__proof.computerDebug;
    })()`);

    // ---------- 场景 A：亮斑样图全流程 ----------
    const oracleA = await oracleFor('bright-spots.png');
    console.log('Oracle A（bright-spots）:', {
      opacity: oracleA.opacity,
      minContrast: oracleA.minContrast.toFixed(4),
      gMax: oracleA.gMax,
    });

    await page.click('[data-testid="load-sample-bright"]');
    await page.waitForFunction(
      () => document.querySelector('[data-testid="status"]')?.getAttribute('data-state') === 'ready',
      null,
      { timeout: 90000 },
    );
    const candA = await textOf(page, '[data-testid="candidate-opacity"]');
    check('A 页面候选 p === Node oracle（54）', candA === `${oracleA.opacity}%`, {
      page: candA,
      oracle: `${oracleA.opacity}%`,
    });
    const minC = await page.getAttribute('#result-stats', 'data-min-contrast');
    check('A 候选最低对比度 ≥ 4.5', Number(minC) >= 4.5, minC);
    await page.screenshot({ path: join(shotsDir, '01-bright-candidate.png'), fullPage: true });

    await page.click('[data-testid="confirm-button"]');
    await page.waitForFunction(
      (p) => document.querySelector('[data-testid="confirmed-opacity"]')?.textContent?.trim() === p,
      `${oracleA.opacity}%`,
      { timeout: 10000 },
    );
    const confirmedA = await textOf(page, '[data-testid="confirmed-opacity"]');
    check('A 确认后左栏校样徽章为 54%', confirmedA === '54%', confirmedA);
    await page.screenshot({ path: join(shotsDir, '02-bright-confirmed.png'), fullPage: true });

    // 读回实际渲染像素，核验遮罩合成（8 位量化）后对比度仍 ≥ 4.5：
    //  - 离屏画布只画 照片+黑遮罩，在原始分辨率采样控制点（验证 Canvas 合成口径）；
    //  - 已确认校样画布按视图映射采样（校样态框不铺填充，采样点应为灰像素）。
    const readback = await page.evaluate(() => {
      const w = window as unknown as Record<string, any>;
      const proof = w.__proof;
      const cf = proof.session.state.confirmed;
      const pv = proof.views.proof as { scale: number; ox: number; oy: number; dpr: number } | null;
      const pt = cf.result.controllingPoints[0] as { x: number; y: number; g: number };

      const off = document.createElement('canvas');
      off.width = cf.photo.width;
      off.height = cf.photo.height;
      const octx = off.getContext('2d')!;
      octx.drawImage(cf.photo.source, 0, 0);
      octx.fillStyle = `rgba(0,0,0,${cf.result.opacity / 100})`;
      octx.fillRect(0, 0, cf.photo.width, cf.photo.height);
      const od = octx.getImageData(Math.round(pt.x + 0.5), Math.round(pt.y + 0.5), 1, 1).data;

      const canvas = document.querySelector('[data-testid="proof-canvas"]') as HTMLCanvasElement;
      const ctx = canvas.getContext('2d')!;
      const xCss = pv!.ox + (pt.x + 0.5) * pv!.scale;
      const yCss = pv!.oy + (pt.y + 0.5) * pv!.scale;
      const pd = ctx.getImageData(Math.round(xCss * pv!.dpr), Math.round(yCss * pv!.dpr), 1, 1).data;
      return {
        point: pt,
        offscreen: { r: od[0], g: od[1], b: od[2], a: od[3] },
        proofCanvas: {
          r: pd[0], g: pd[1], b: pd[2], a: pd[3],
          css: { x: xCss, y: yCss }, dpr: pv!.dpr,
        },
      };
    });
    const offContrast = whiteOnGrayContrast(readback.offscreen.r);
    const proofContrast = whiteOnGrayContrast(readback.proofCanvas.r);
    check(
      'A 离屏遮罩合成读回为灰像素且对比度 ≥ 4.5（8 位量化后）',
      readback.offscreen.r === readback.offscreen.g &&
        readback.offscreen.g === readback.offscreen.b &&
        readback.offscreen.a === 255 &&
        offContrast >= 4.5,
      { offscreen: readback.offscreen, contrast: offContrast.toFixed(4) },
    );
    check(
      'A 已确认校样画布控制点为灰像素且对比度 ≥ 4.5（标注不铺色）',
      Math.abs(readback.proofCanvas.r - readback.proofCanvas.g) <= 2 &&
        Math.abs(readback.proofCanvas.g - readback.proofCanvas.b) <= 2 &&
        proofContrast >= 4.5,
      { proofCanvas: readback.proofCanvas, contrast: proofContrast.toFixed(4) },
    );

    // ---------- 场景 B：计算中换图 + 迟到结果隔离 ----------
    await page.evaluate(() => {
      const w = window as unknown as Record<string, any>;
      w.__gates = [];
      const s = w.__proof.session;
      s.computer = (req: unknown) =>
        new Promise((resolve) => {
          w.__gates.push({ req, resolve });
        });
    });

    await page.click('[data-testid="load-sample-second"]');
    await page.waitForFunction(() => (window as any).__gates.length === 1, null, { timeout: 30000 });
    const statusDuringB = await page.getAttribute('[data-testid="status"]', 'data-state');
    const confirmedDuringSwitch = await textOf(page, '[data-testid="confirmed-opacity"]');
    check('B 计算挂起时状态为 computing', statusDuringB === 'computing', statusDuringB);
    check('换图计算期间旧校样 A（54%）仍在左栏可见', confirmedDuringSwitch === '54%', confirmedDuringSwitch);

    // 切回亮斑图：A 因在途计算尚未退休，但新载入是新世代 → 发起新的挂起计算（闸门 #2）。
    // 左栏已确认校样始终保留；旧照片 A（第一世代）的迟到结果将被直接丢弃。
    await page.click('[data-testid="load-sample-bright"]');
    await page.waitForFunction(() => (window as any).__gates.length === 2, null, { timeout: 30000 });
    const statusBack = await page.getAttribute('[data-testid="status"]', 'data-state');
    check('切回 A 后新世代任务挂起、状态仍为 computing（计算中可换图）', statusBack === 'computing', statusBack);

    // 放行两个闸门：B（第二张，已退休）与 A 第一世代的结果都属迟到，直接丢弃；
    // A 第二世代（当前草稿）的结果成为候选。
    const gateMeta = await page.evaluate(() => {
      const w = window as unknown as Record<string, any>;
      const meta = w.__gates.map((g: any) => ({
        key: g.req.key,
        photoId: g.req.photo.id,
        p: w.__proof.core
          .solveSharedMask({
            key: g.req.key,
            width: g.req.photo.width,
            height: g.req.photo.height,
            gray: g.req.photo.gray,
            boxes: g.req.boxes,
          })
          .opacity,
      }));
      for (const gate of w.__gates) {
        gate.resolve(
          w.__proof.core.solveSharedMask({
            key: gate.req.key,
            width: gate.req.photo.width,
            height: gate.req.photo.height,
            gray: gate.req.photo.gray,
            boxes: gate.req.boxes,
          }),
        );
      }
      return meta;
    });
    await page.waitForFunction(
      () => document.querySelector('[data-testid="status"]')?.getAttribute('data-state') === 'ready',
      null,
      { timeout: 15000 },
    );
    const candAfterBack = await textOf(page, '[data-testid="candidate-opacity"]');
    check('两个迟到结果结算后当前候选为亮斑 A 的 54%', candAfterBack === '54%', { candAfterBack, gateMeta });

    // B 的迟到结果（闸门 #0）必须已被直接丢弃
    const photoIdB = gateMeta[0].photoId;
    const staleInfo = { keyB: gateMeta[0].key, photoIdB, pB: gateMeta[0].p };
    check('B 迟到结果自身 p=51（与 Node oracle 一致）', staleInfo.pB === (await oracleFor('second-photo.png')).opacity, staleInfo);

    await page.waitForFunction(
      () => document.querySelector('[data-testid="event-log"]')?.textContent?.includes('迟到'),
      null,
      { timeout: 10000 },
    );
    await new Promise((r) => setTimeout(r, 300));
    const stateAfterStale = await page.evaluate((photoIdB: string) => {
      const s = (window as any).__proof.session;
      const assets = (window as any).__proof.photoAssets as Map<string, any>;
      const retiredAsset = assets.get(photoIdB);
      return {
        candidateKey: s.state.candidate?.key,
        candidatePhotoId: s.state.candidate ? String(s.state.candidate.key).split('|')[0] : null,
        candidateP: s.state.candidate?.opacity,
        confirmedKey: s.state.confirmed?.key,
        confirmedPhotoId: s.state.confirmed ? String(s.state.confirmed.key).split('|')[0] : null,
        confirmedP: s.state.confirmed?.result.opacity,
        cacheHasB: s.hasCacheForPhoto(photoIdB),
        retained: s.retainedPhotoIds() as string[],
        // B 的主线程资产应已被退休回调释放：资产表移除或灰度/画布已清空
        assetDisposed: !retiredAsset || (retiredAsset.gray.length === 0 && retiredAsset.source.width === 0),
        staleLogged: s.state.events.some((e: any) => e.kind === 'compute-stale'),
        staleDropped: s.state.events.some((e: any) => e.kind === 'compute-stale' && String(e.message).includes('直接丢弃')),
      };
    }, staleInfo.photoIdB);
    check(
      '迟到 B 未应用：候选与已确认校样都不是 B，且两者 p 均为 54%',
      stateAfterStale.candidatePhotoId !== staleInfo.photoIdB &&
        stateAfterStale.confirmedPhotoId !== staleInfo.photoIdB &&
        stateAfterStale.confirmedP === 54 &&
        stateAfterStale.candidateP === 54,
      stateAfterStale,
    );
    check(
      '已退休照片 B 的迟到结果直接丢弃：不进缓存、主线程资产已释放、有丢弃日志',
      stateAfterStale.cacheHasB === false &&
        stateAfterStale.assetDisposed === true &&
        stateAfterStale.staleDropped === true &&
        stateAfterStale.staleLogged === true &&
        stateAfterStale.retained.length === 2 &&
        stateAfterStale.retained.includes(staleInfo.photoIdB) === false,
      stateAfterStale,
    );
    await page.screenshot({ path: join(shotsDir, '03-race-stale-result.png'), fullPage: true });

    await page.click('[data-testid="confirm-button"]');
    await new Promise((r) => setTimeout(r, 300));
    const confirmedAfterRace = await textOf(page, '[data-testid="confirmed-opacity"]');
    check('竞态后再次确认仍为 A/54%', confirmedAfterRace === '54%', confirmedAfterRace);

    // ---------- 场景 C：刷新页面后用数值输入改框 ----------
    await page.reload({ waitUntil: 'networkidle' });
    await page.click('[data-testid="load-sample-bright"]');
    await page.waitForFunction(
      () => document.querySelector('[data-testid="status"]')?.getAttribute('data-state') === 'ready',
      null,
      { timeout: 90000 },
    );
    const wideX = page.locator('[data-box="wide"] input[data-field="x"]');
    const wideY = page.locator('[data-box="wide"] input[data-field="y"]');
    const wideW = page.locator('[data-box="wide"] input[data-field="w"]');
    const wideH = page.locator('[data-box="wide"] input[data-field="h"]');
    await wideX.fill('60');
    await wideY.fill('60');
    await wideW.fill('220');
    await wideH.fill('220');
    for (const loc of [wideX, wideY, wideW, wideH]) await loc.dispatchEvent('change');
    // 移开焦点，避免后续点击「确认」时数字框失焦补发 change，把旧字段提交到换图后的草稿
    await wideH.press('Tab');
    await new Promise((r) => setTimeout(r, 250));

    await page.waitForFunction(
      () =>
        document.querySelector('[data-testid="status"]')?.getAttribute('data-state') === 'ready' &&
        document.querySelector('[data-testid="candidate-opacity"]')?.textContent?.trim() === '50%',
      null,
      { timeout: 30000 },
    );
    const editedBoxes = await page.evaluate(() => (window as any).__proof.session.state.draft.boxes);
    const oracleEdited = solveSharedMask({
      key: 'oracle-edited',
      width: oracleA.image.width,
      height: oracleA.image.height,
      gray: oracleA.image.gray,
      boxes: editedBoxes,
    });
    const candEdited = await textOf(page, '[data-testid="candidate-opacity"]');
    check('C 数值改框后页面 p 与 Node oracle 一致（窄版 g=235 控制 → 50）', candEdited === `${oracleEdited.opacity}%` && oracleEdited.opacity === 50, {
      page: candEdited,
      oracle: oracleEdited.opacity,
      editedWide: editedBoxes.wide,
      gMax: oracleEdited.gMax,
    });
    await page.screenshot({ path: join(shotsDir, '04-box-edit-p50.png'), fullPage: true });

    // ---------- 场景 D：文件选择器载入第二张 ----------
    await page.setInputFiles('#file-input', join(root, 'public', 'samples', 'second-photo.png'));
    await page.waitForFunction(
      () =>
        document.querySelector('[data-testid="status"]')?.getAttribute('data-state') === 'ready' &&
        document.querySelector('[data-testid="candidate-opacity"]')?.textContent?.trim() === '51%',
      null,
      { timeout: 90000 },
    );
    const candFile = await textOf(page, '[data-testid="candidate-opacity"]');
    check('D 文件选择器载入 second-photo → p=51', candFile === '51%', candFile);
    await page.click('[data-testid="confirm-button"]');
    try {
      await page.waitForFunction(
        () => document.querySelector('[data-testid="confirmed-opacity"]')?.textContent?.trim() === '51%',
        null,
        { timeout: 10000 },
      );
    } catch (err) {
      const diag = await page.evaluate(() => {
        const w = window as unknown as Record<string, any>;
        const s = w.__proof.session;
        const btn = document.querySelector('[data-testid="confirm-button"]') as HTMLButtonElement;
        const r = btn.getBoundingClientRect();
        const top = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
        return {
          status: s.state.status,
          candidateKey: s.state.candidate?.key ?? null,
          currentKey: s.currentKey(),
          candidateP: s.state.candidate?.opacity ?? null,
          confirmedP: s.state.confirmed?.result?.opacity ?? null,
          badge: document.querySelector('[data-testid="confirmed-opacity"]')?.textContent?.trim(),
          badgeHidden: document.querySelector('#proof-badge')?.hasAttribute('hidden'),
          btnDisabled: btn.disabled,
          btnRect: { x: r.x, y: r.y, w: r.width, h: r.height },
          hit: top ? { tag: top.tagName, testid: top.getAttribute('data-testid'), cls: String(top.className) } : null,
          scrollY: window.scrollY,
          innerH: window.innerHeight,
        };
      });
      console.log('D 确认诊断：', JSON.stringify(diag, null, 2));
      console.log('pageerrors:', pageErrors);
      await page.screenshot({ path: join(shotsDir, 'debug-d-confirm.png'), fullPage: true });
      throw err;
    }
    await page.screenshot({ path: join(shotsDir, '05-file-second-confirmed.png'), fullPage: true });

    // ---------- 场景 E：真实鼠标拖拽移动窄版框（指针映射 / 提交 / 重算） ----------
    // D 步点击确认后页面可能已滚动到下方，先把编辑画布滚回视口，
    // 再用与 src/ui/canvasView.ts fitView 完全相同的 contain 映射计算落点。
    await page.locator('[data-testid="editor-canvas"]').scrollIntoViewIfNeeded();
    await new Promise((r) => setTimeout(r, 200));
    const dragGeom = await page.evaluate(() => {
      const w = window as unknown as Record<string, any>;
      const s = w.__proof.session;
      const canvas = document.querySelector('[data-testid="editor-canvas"]') as HTMLCanvasElement;
      const b = canvas.getBoundingClientRect();
      const W = s.state.draft.photo.width;
      const H = s.state.draft.photo.height;
      const scale = Math.min(b.width / W, b.height / H);
      const imgCssW = W * scale;
      const imgCssH = H * scale;
      const ox = (b.width - imgCssW) / 2;
      const oy = (b.height - imgCssH) / 2;
      const r0 = { ...s.state.draft.boxes.narrow } as { x: number; y: number; w: number; h: number };
      const cxImg = r0.x + r0.w / 2;
      const cyImg = r0.y + r0.h / 2;
      const dxImg = 120;
      const dyImg = 60;
      const sx = b.left + ox + cxImg * scale;
      const sy = b.top + oy + cyImg * scale;
      const ex = b.left + ox + (cxImg + dxImg) * scale;
      const ey = b.top + oy + (cyImg + dyImg) * scale;
      const hit = document.elementFromPoint(sx, sy);
      return {
        sx, sy, ex, ey, r0, scale,
        inViewport: sx >= 0 && sy >= 0 && sx <= window.innerWidth && sy <= window.innerHeight,
        hitTag: hit ? hit.tagName : null,
        hitTestid: hit ? hit.getAttribute('data-testid') : null,
      };
    });
    check(
      'E 拖拽起点在视口内且命中编辑画布',
      dragGeom.inViewport && dragGeom.hitTag === 'CANVAS' && dragGeom.hitTestid === 'editor-canvas',
      { inViewport: dragGeom.inViewport, hitTag: dragGeom.hitTag, hitTestid: dragGeom.hitTestid, sx: dragGeom.sx, sy: dragGeom.sy },
    );
    await page.mouse.move(dragGeom.sx, dragGeom.sy);
    await page.mouse.down();
    await page.mouse.move((dragGeom.sx + dragGeom.ex) / 2, (dragGeom.sy + dragGeom.ey) / 2, { steps: 6 });
    await page.mouse.move(dragGeom.ex, dragGeom.ey, { steps: 10 });
    await page.mouse.up();
    await page.waitForFunction(
      () => document.querySelector('[data-testid="status"]')?.getAttribute('data-state') === 'ready',
      null,
      { timeout: 30000 },
    );
    await new Promise((r) => setTimeout(r, 250));
    const dragAfter = await page.evaluate(() => {
      const w = window as unknown as Record<string, any>;
      const s = w.__proof.session;
      return {
        boxes: s.state.draft.boxes,
        candidateP: s.state.candidate?.opacity ?? null,
        selected: w.__proof.ui.selectedId as string | null,
      };
    });
    const oracleB = await oracleFor('second-photo.png');
    const oracleE = solveSharedMask({
      key: 'oracle-drag',
      width: oracleB.image.width,
      height: oracleB.image.height,
      gray: oracleB.image.gray,
      boxes: dragAfter.boxes,
    });
    const n = dragAfter.boxes.narrow as { x: number; y: number; w: number; h: number };
    check(
      'E 鼠标拖拽使窄版框移动约 (+120,+60)、尺寸不变且选中态切换',
      n.x === dragGeom.r0.x + 120 &&
        n.y === dragGeom.r0.y + 60 &&
        n.w === dragGeom.r0.w &&
        n.h === dragGeom.r0.h &&
        dragAfter.selected === 'narrow',
      { r0: dragGeom.r0, n, selected: dragAfter.selected },
    );
    check(
      'E 拖拽提交后重算 p 与 Node oracle 一致（横版 g=238 仍控制 → 51）',
      dragAfter.candidateP === oracleE.opacity && oracleE.opacity === 51,
      { pageP: dragAfter.candidateP, oracleP: oracleE.opacity, gMax: oracleE.gMax },
    );
    await page.screenshot({ path: join(shotsDir, '06-drag-narrow.png'), fullPage: true });

    // ---------- 场景 F：连续换图的内存回收（计算中可换图 + 延迟释放 + 资产回收） ----------
    // 包装器是“装饰器”：把每次计算转发给真实 Worker（真实灰度 attach/release 生命周期
    // 全部照常发生），同时把结果挂成可由测试控制放行的闸门，并镜像在途/释放计数。
    // 用字符串形式的 evaluate：Playwright 不改写字符串内容，
    // 可彻底避开 tsx/esbuild keepNames 注入的 __name（页面上下文没有该辅助函数）。
    const mem = (await page.evaluate(`(() => {
      const w = window;
      // 场景 C 中途发生过 page.reload，预存的全局引用已失效；F 开始时重新取当前真实客户端。
      // 此时 session.computer 仍是页面初始化时的真实 Worker 计算机（场景 B 的替换随刷新消失）。
      const real = w.__proof.computer;
      w.__realComputer = real;
      w.__realComputerDebug = w.__proof.computerDebug;
      w.__gates = [];
      w.__releaseCalls = [];
      w.__wrapState = new Map();
      const wrapStateOf = (imageId) => {
        let s = w.__wrapState.get(imageId);
        if (!s) { s = { inFlight: 0, releasePending: false }; w.__wrapState.set(imageId, s); }
        return s;
      };
      w.__gatedComputer = Object.assign(
        (req) => {
          const s = wrapStateOf(req.photo.id);
          s.inFlight += 1;
          const realPromise = real(req);
          return new Promise((resolve, reject) => {
            w.__gates.push({
              req,
              resolve: (v) => { s.inFlight = Math.max(0, s.inFlight - 1); resolve(v); },
              reject: (e) => { s.inFlight = Math.max(0, s.inFlight - 1); reject(e); },
              realPromise,
            });
          });
        },
        {
          releasePhoto: (imageId) => {
            w.__releaseCalls.push(imageId);
            const s = w.__wrapState.get(imageId);
            if (s && s.inFlight > 0) s.releasePending = true;
            else w.__wrapState.delete(imageId);
            real.releasePhoto?.(imageId);
          },
          __debug: {
            retainedImageIds: () => Array.from(w.__wrapState.keys()),
            stateOf: (imageId) => {
              const s = w.__wrapState.get(imageId);
              return s ? { inFlight: s.inFlight, releasePending: s.releasePending } : null;
            },
            real: w.__realComputerDebug,
          },
        },
      );
      w.__proof.session.computer = w.__gatedComputer;
      const heapBefore =
        typeof performance !== 'undefined' && performance.memory
          ? performance.memory.usedJSHeapSize
          : null;
      // 场景 F 开始前真实 Worker 已保留的照片（来自 A~E，当时会话用的是别的计算机实现，
      // 无法回收）。F 的泄漏判定只关注 F 期间新增的照片是否被正确释放。
      const baselineRealRetained = w.__realComputerDebug.retainedImageIds().slice();
      return { heapBefore, baselineRealRetained };
    })()`)) as { heapBefore: number | null; baselineRealRetained: string[] };

    // F-1：载入第二张 → 计算挂起时立刻再载入亮斑图（计算中换图）
    await page.click('[data-testid="load-sample-second"]');
    await page.waitForFunction(() => (window as any).__gates.length === 1, null, { timeout: 30000 });
    const secondId: string = await page.evaluate(() => (window as any).__gates[0].req.photo.id);
    const deferredDuringCompute = await page.evaluate((id: string) => {
      const w = window as any;
      const s = w.__proof.session;
      // 包装器（当前 session.computer）自己的调试观察器
      const dbg = w.__gatedComputer.__debug;
      return {
        sessionInFlight: s.inFlightPhotoIds(),
        wrapState: dbg.stateOf(id),
        // 会话层在在途期间不得提前请求释放
        releaseNotCalled: w.__releaseCalls.includes(id) === false,
        assetsHasSecond: w.__proof.photoAssets.has(id),
      };
    }, secondId);
    check(
      'F 计算中换图：在途照片保留（会话在途计数=1），且未提前请求释放灰度',
      deferredDuringCompute.sessionInFlight.includes(secondId) &&
        deferredDuringCompute.wrapState?.inFlight === 1 &&
        deferredDuringCompute.releaseNotCalled === true &&
        deferredDuringCompute.assetsHasSecond === true,
      deferredDuringCompute,
    );

    await page.click('[data-testid="load-sample-bright"]');
    await page.waitForFunction(() => (window as any).__gates.length === 2, null, { timeout: 30000 });
    const brightId: string = await page.evaluate(() => (window as any).__gates[1].req.photo.id);

    // F-2：放行两张图的结果。第二张（已退休）的迟到结果被丢弃；亮斑成为候选。
    await page.evaluate(() => {
      const w = window as any;
      for (const gate of w.__gates) {
        const res = w.__proof.core.solveSharedMask({
          key: gate.req.key,
          width: gate.req.photo.width,
          height: gate.req.photo.height,
          gray: gate.req.photo.gray,
          boxes: gate.req.boxes,
        });
        gate.resolve(res);
      }
    });
    await new Promise((r) => setTimeout(r, 300));
    const afterSettle = await page.evaluate((ids: { secondId: string; brightId: string; baseline: string[] }) => {
      const w = window as any;
      const s = w.__proof.session;
      const dbg = w.__gatedComputer.__debug;
      const assets = w.__proof.photoAssets;
      const secondAsset = assets.get(ids.secondId);
      const realRetained = dbg.real.retainedImageIds() as string[];
      // 只看 F 期间新增的真实 Worker 保留项（排除 F 前历史遗留）
      const fRealRetained = realRetained.filter((id) => !ids.baseline.includes(id));
      return {
        retained: s.retainedPhotoIds(),
        cacheHasSecond: s.hasCacheForPhoto(ids.secondId),
        cacheHasBright: s.hasCacheForPhoto(ids.brightId),
        fRealRetained,
        releasedCalls: w.__releaseCalls.slice(),
        secondAssetDisposed: !secondAsset || (secondAsset.gray.length === 0 && secondAsset.source.width === 0),
        candidateP: s.state.candidate?.opacity,
        wrapStillHasSecond: dbg.retainedImageIds().includes(ids.secondId),
      };
    }, { secondId, brightId, baseline: mem.baselineRealRetained });
    check(
      'F 算完后旧照片全面回收：会话/包装器/真实 Worker 均不再保留、缓存清空、release 已转发、主线程资产已释放',
      afterSettle.retained.includes(secondId) === false &&
        afterSettle.retained.includes(brightId) === true &&
        afterSettle.cacheHasSecond === false &&
        afterSettle.cacheHasBright === true &&
        afterSettle.fRealRetained.includes(secondId) === false &&
        afterSettle.fRealRetained.includes(brightId) === true &&
        afterSettle.wrapStillHasSecond === false &&
        afterSettle.releasedCalls.includes(secondId) === true &&
        afterSettle.secondAssetDisposed === true &&
        afterSettle.candidateP === 54,
      afterSettle,
    );
    const retainedSizeAfterF2 = afterSettle.retained.length;

    // F-3：再连续换两轮，验证不会有任何照片累积
    await page.click('[data-testid="load-sample-second"]');
    await page.waitForFunction(() => (window as any).__gates.length === 3, null, { timeout: 30000 });
    await page.click('[data-testid="load-sample-bright"]');
    await page.waitForFunction(() => (window as any).__gates.length === 4, null, { timeout: 30000 });
    await page.evaluate(() => {
      const w = window as any;
      for (const gate of w.__gates.slice(2)) {
        const res = w.__proof.core.solveSharedMask({
          key: gate.req.key,
          width: gate.req.photo.width,
          height: gate.req.photo.height,
          gray: gate.req.photo.gray,
          boxes: gate.req.boxes,
        });
        gate.resolve(res);
      }
    });
    await new Promise((r) => setTimeout(r, 300));
    const afterRounds = await page.evaluate((arg: { heapBefore: number | null; baseline: string[] }) => {
      const w = window as any;
      const s = w.__proof.session;
      const dbg = w.__gatedComputer.__debug;
      const assets = w.__proof.photoAssets;
      const perf = performance as any;
      const heapAfter = perf.memory ? perf.memory.usedJSHeapSize : null;
      const fRealRetained = (dbg.real.retainedImageIds() as string[]).filter(
        (id) => !arg.baseline.includes(id),
      );
      // 每个被放行闸门的照片若已不在草稿/校样中，都应已被释放
      const retiredGateIds = (w.__gates as any[])
        .map((g) => g.req.photo.id)
        .filter((id: string) => !s.retainedPhotoIds().includes(id));
      const allRetiredReleased = retiredGateIds.every(
        (id: string) =>
          w.__releaseCalls.includes(id) &&
          !dbg.retainedImageIds().includes(id) &&
          !fRealRetained.includes(id),
      );
      return {
        retained: s.retainedPhotoIds(),
        fRealRetained,
        assetCount: assets.size,
        allRetiredReleased,
        heapBefore: arg.heapBefore,
        heapAfter,
      };
    }, { heapBefore: mem.heapBefore, baseline: mem.baselineRealRetained });
    check(
      'F 多轮换图后无累积：保留集不增长（仅草稿+已确认校样），且每个退出照片都已彻底释放',
      afterRounds.retained.length <= retainedSizeAfterF2 &&
        afterRounds.retained.length <= 2 &&
        afterRounds.fRealRetained.length <= 2 &&
        afterRounds.assetCount <= 2 &&
        afterRounds.allRetiredReleased === true,
      afterRounds,
    );
    await page.screenshot({ path: join(shotsDir, '07-memory-release.png'), fullPage: true });

    // ---------- 场景 G：恢复已确认校样后直接改框、重算、确认（无需重新选文件） ----------
    // 先确认当前亮斑草稿为校样
    await page.waitForFunction(
      () => document.querySelector('[data-testid="status"]')?.getAttribute('data-state') === 'ready',
      null,
      { timeout: 15000 },
    );
    await page.click('[data-testid="confirm-button"]');
    await page.waitForFunction(
      () => document.querySelector('[data-testid="confirmed-opacity"]')?.textContent?.trim() === '54%',
      null,
      { timeout: 10000 },
    );
    // 换入第二张并完成一次确认，让亮斑成为“上一份校样”；再点恢复
    await page.click('[data-testid="load-sample-second"]');
    await page.waitForFunction(() => (window as any).__gates.length === 5, null, { timeout: 30000 });
    await page.evaluate(() => {
      const w = window as any;
      const gate = w.__gates[4];
      gate.resolve(
        w.__proof.core.solveSharedMask({
          key: gate.req.key,
          width: gate.req.photo.width,
          height: gate.req.photo.height,
          gray: gate.req.photo.gray,
          boxes: gate.req.boxes,
        }),
      );
    });
    await page.waitForFunction(
      () => document.querySelector('[data-testid="candidate-opacity"]')?.textContent?.trim() === '51%',
      null,
      { timeout: 15000 },
    );
    await page.click('[data-testid="confirm-button"]');
    await page.waitForFunction(
      () => document.querySelector('[data-testid="confirmed-opacity"]')?.textContent?.trim() === '51%',
      null,
      { timeout: 10000 },
    );
    // 点“恢复已确认校样”：草稿回到第二张的已确认状态（同一资产，缓存命中）
    await page.click('[data-testid="revert-button"]');
    await new Promise((r) => setTimeout(r, 200));
    const afterRevert = await page.evaluate(() => {
      const s = (window as any).__proof.session;
      return {
        draftId: s.state.draft.photo?.id,
        confirmedId: s.state.confirmed?.photo.id,
        status: s.state.status,
        candidateP: s.state.candidate?.opacity,
      };
    });
    check(
      'G 恢复后草稿与已确认校样是同一张照片，且结果缓存命中直接就绪（无需重新选文件）',
      afterRevert.draftId === afterRevert.confirmedId &&
        afterRevert.status === 'ready' &&
        afterRevert.candidateP === 51,
      afterRevert,
    );
    // 直接改框 → 重算 → 再确认
    const narrowW = page.locator('[data-box="narrow"] input[data-field="w"]');
    await narrowW.fill('900');
    await narrowW.dispatchEvent('change');
    await narrowW.press('Tab');
    await page.waitForFunction(() => (window as any).__gates.length === 6, null, { timeout: 15000 });
    const oracleG = await page.evaluate(() => {
      const w = window as any;
      const s = w.__proof.session;
      const gate = w.__gates[5];
      const res = w.__proof.core.solveSharedMask({
        key: gate.req.key,
        width: gate.req.photo.width,
        height: gate.req.photo.height,
        gray: gate.req.photo.gray,
        boxes: gate.req.boxes,
      });
      gate.resolve(res);
      return { opacity: res.opacity, boxes: s.state.draft.boxes };
    });
    await page.waitForFunction(
      () => document.querySelector('[data-testid="status"]')?.getAttribute('data-state') === 'ready',
      null,
      { timeout: 15000 },
    );
    const gCand = await textOf(page, '[data-testid="candidate-opacity"]');
    check('G 恢复后改框重算成功（未重新选文件），页面 p 与求解器一致', gCand === `${oracleG.opacity}%`, {
      page: gCand,
      oracle: oracleG.opacity,
      narrow: oracleG.boxes.narrow,
    });
    await page.click('[data-testid="confirm-button"]');
    await page.waitForFunction(
      (p) => document.querySelector('[data-testid="confirmed-opacity"]')?.textContent?.trim() === p,
      `${oracleG.opacity}%`,
      { timeout: 10000 },
    );
    const gConfirmed = await textOf(page, '[data-testid="confirmed-opacity"]');
    check('G 恢复 → 改框 → 重算 → 确认链路完整，校样更新为新 p', gConfirmed === `${oracleG.opacity}%`, gConfirmed);
    await page.screenshot({ path: join(shotsDir, '08-revert-recompute.png'), fullPage: true });

    check('浏览器无 pageerror', pageErrors.length === 0, pageErrors);
    // Worker / 第三方可能有无害 warning；只把真正的 console error 列出供人工判断
    check('浏览器 console 无 error 级别日志', consoleErrors.length === 0, consoleErrors);

    const report = {
      generatedAt: new Date().toISOString(),
      baseUrl: BASE_URL,
      total: checks.length,
      passed: checks.filter((c) => c.ok).length,
      failed: checks.filter((c) => !c.ok).length,
      checks,
      pageErrors,
      consoleErrors,
      screenshots: [
        'docs/selfcheck/shots/01-bright-candidate.png',
        'docs/selfcheck/shots/02-bright-confirmed.png',
        'docs/selfcheck/shots/03-race-stale-result.png',
        'docs/selfcheck/shots/04-box-edit-p50.png',
        'docs/selfcheck/shots/05-file-second-confirmed.png',
        'docs/selfcheck/shots/06-drag-narrow.png',
        'docs/selfcheck/shots/07-memory-release.png',
        'docs/selfcheck/shots/08-revert-recompute.png',
      ],
    };
    writeFileSync(join(root, 'docs', 'selfcheck', 'browser-selfcheck.json'), JSON.stringify(report, null, 2));
    console.log(`\n自测结果：${report.passed}/${report.total} 通过；报告 docs/selfcheck/browser-selfcheck.json`);
  } finally {
    await context.close().catch(() => undefined);
    await browser.close().catch(() => undefined);
    if (server) {
      try {
        server.kill('SIGTERM');
      } catch {
        // 受限环境可能禁止 kill；脚本退出后由进程组/托管环境清理
      }
    }
  }
}

main().catch((err) => {
  console.error('浏览器自测脚本异常：', err);
  process.exit(2);
});
