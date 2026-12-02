/**
 * 浏览器端到端自测（Playwright + 真实构建产物）。
 *
 * 覆盖题目要求的两个关键场景：
 *  A. 亮斑样图：载入 4096×2304 真灰度 PNG → Worker 求解 → 页面显示的最低整数
 *     不透明度与 Node 侧用同一套核心代码独立计算的 oracle 完全一致 → 确认校样 →
 *     读回已确认画布像素，核验遮罩渲染后对比度仍 ≥ 4.5。
 *  B. 计算中换图：把会话计算机替换为“闸门”，让第二张图的计算挂起；随后切回
 *     亮斑图（命中缓存）；再放行第二张图的迟到结果，断言它被标记为 stale、
 *     只进入其自身 key 的缓存，已确认校样始终是亮斑图的 p=54。
 *  C. 数值框改框：把横版框改成左上角小区域（控制点变为窄版框 g=235 → p=50），
 *     断言页面结果与 Node oracle 一致。
 *  D. 文件选择器载入第二张样图（走 File.arrayBuffer 路径）→ p=51 → 确认。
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

    const keyA = await page.evaluate(() => (window as any).__proof.session.state.confirmed.key as string);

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

    // 切回亮斑图（样例资源有缓存，且 A 的 key 结果已在会话缓存 → 立即就绪，不产生新闸门）
    await page.click('[data-testid="load-sample-bright"]');
    await page.waitForFunction(
      () => document.querySelector('[data-testid="status"]')?.getAttribute('data-state') === 'ready',
      null,
      { timeout: 15000 },
    );
    const candAfterBack = await textOf(page, '[data-testid="candidate-opacity"]');
    const gateCountAfterBack = await page.evaluate(() => (window as any).__gates.length);
    check('切回 A 后候选恢复 54% 且未发起新的挂起计算', candAfterBack === '54%' && gateCountAfterBack === 1, {
      candAfterBack,
      gateCountAfterBack,
    });

    // 放行 B 的迟到结果（用页面内同一核心真实求解）
    const staleInfo = await page.evaluate(() => {
      const w = window as unknown as Record<string, any>;
      const gate = w.__gates[0];
      const res = w.__proof.core.solveSharedMask({
        key: gate.req.key,
        width: gate.req.photo.width,
        height: gate.req.photo.height,
        gray: gate.req.photo.gray,
        boxes: gate.req.boxes,
      });
      gate.resolve(res);
      return { keyB: gate.req.key, pB: res.opacity, cacheHasB: w.__proof.session.cache.has(gate.req.key) };
    });
    check('B 迟到结果自身 p=51（与 Node oracle 一致）', staleInfo.pB === (await oracleFor('second-photo.png')).opacity, staleInfo);

    await page.waitForFunction(
      () => document.querySelector('[data-testid="event-log"]')?.textContent?.includes('迟到'),
      null,
      { timeout: 10000 },
    );
    await new Promise((r) => setTimeout(r, 300));
    const stateAfterStale = await page.evaluate(() => {
      const s = (window as any).__proof.session;
      return {
        candidateKey: s.state.candidate?.key,
        candidateP: s.state.candidate?.opacity,
        confirmedKey: s.state.confirmed?.key,
        confirmedP: s.state.confirmed?.result.opacity,
        cacheHasB: s.cache.has((window as any).__gates[0].req.key),
        staleLogged: s.state.events.some((e: any) => e.kind === 'compute-stale'),
      };
    });
    check('迟到 B 未应用：候选/确认仍是 A 的 key 与 54%', stateAfterStale.candidateKey === keyA && stateAfterStale.confirmedKey === keyA && stateAfterStale.confirmedP === 54 && stateAfterStale.candidateP === 54, stateAfterStale);
    check('迟到结果按其自身 key 归档缓存且有 stale 日志', stateAfterStale.cacheHasB === true && stateAfterStale.staleLogged === true, stateAfterStale);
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
