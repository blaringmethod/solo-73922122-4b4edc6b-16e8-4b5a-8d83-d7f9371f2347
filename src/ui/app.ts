import { BOX_META, type BoxId, type PhotoAsset } from '../types';
import { ProofSession } from '../core/session';
import { createWorkerComputer } from '../workers/computer';
import { loadPhotoFromFile, loadPhotoFromUrl } from '../core/photo';
import { clampRectToImage, defaultBoxes } from '../core/geometry';
import { solveSharedMask } from '../core/maskSolver';
import { L_MAX, GRAY_BYTE_CAP, TARGET_RATIO } from '../core/contrast';
import { drawProofCanvas, type ViewTransform } from './canvasView';
import { attachEditorInteraction, type EditorUiState } from './editorController';

const SAMPLE_DEFS = [
  {
    testid: 'load-sample-bright',
    urlPath: 'samples/bright-spots.png',
    name: 'bright-spots.png（亮斑测试图 4096×2304）',
    cacheKey: 'bright',
  },
  {
    testid: 'load-sample-second',
    urlPath: 'samples/second-photo.png',
    name: 'second-photo.png（第二张 4096×4096）',
    cacheKey: 'second',
  },
] as const;

const SHELL = `
<div class="page">
  <header class="topbar">
    <div class="brand">
      <div class="brand-mark" aria-hidden="true">◐</div>
      <div class="brand-text">
        <h1>展讯封面校样页</h1>
        <p>同一张黑白照片的横版 / 窄版白标题分区 · 共用黑色遮罩最低整数百分比不透明度（白字对每个背景像素的相对亮度对比度 ≥ 4.5）</p>
      </div>
    </div>
    <div class="top-badges">
      <span class="badge">Vite + TypeScript</span>
      <span class="badge">8-bit 灰度 PNG · 最长边 ≤ 4096</span>
      <span class="badge" data-testid="docker-badge">Docker Compose · 端口 8080</span>
    </div>
  </header>

  <section class="card toolbar" aria-label="照片载入">
    <div class="toolbar-group">
      <button type="button" class="btn primary" id="load-file-btn">📁 载入 PNG 照片</button>
      <input type="file" id="file-input" accept="image/png,.png" hidden />
      ${SAMPLE_DEFS.map(
        (s) =>
          `<button type="button" class="btn" data-testid="${s.testid}" data-sample="${s.cacheKey}">${
            s.cacheKey === 'bright' ? '✨ 亮斑样图（4096×2304）' : '🖼 第二张样图（4096×4096）'
          }</button>`,
      ).join('')}
    </div>
    <div class="toolbar-group toolbar-hint">
      <span id="drop-hint">可将 PNG 直接拖到页面任意位置；计算在 Web Worker 中进行，拖拽与旧校样不受阻塞</span>
    </div>
  </section>

  <main class="layout">
    <section class="card proof-card" aria-label="已确认校样">
      <div class="card-head">
        <h2>① 已确认校样 <span class="sub">改框 / 换图期间，这里始终保留上一份已确认校样</span></h2>
        <label class="switch">
          <input type="checkbox" id="proof-mask-toggle" checked />
          <span>显示黑色遮罩</span>
        </label>
      </div>
      <div class="canvas-wrap proof-wrap">
        <canvas id="proof-canvas" data-testid="proof-canvas" role="img" aria-label="已确认的展讯封面校样"></canvas>
        <div class="empty-state" id="proof-empty">
          <div class="empty-icon">🖼️</div>
          <p><strong>尚未确认校样</strong></p>
          <p class="muted">在右侧载入照片、框出横版与窄版两处标题区；新遮罩计算完成后，点击「确认采用」才会替换本栏。</p>
        </div>
        <div class="proof-badge" id="proof-badge" hidden>
          <span class="proof-badge-label">已确认共用遮罩</span>
          <strong data-testid="confirmed-opacity">—</strong>
        </div>
      </div>
      <div class="proof-meta" id="proof-meta"></div>
    </section>

    <section class="card editor-card" aria-label="草稿编辑与遮罩计算">
      <div class="card-head">
        <h2>② 框选两处标题区并求解</h2>
        <span class="status-pill" id="status-pill" data-testid="status" data-state="idle">
          <span class="spinner" id="status-spinner" hidden aria-hidden="true"></span>
          <span id="status-text">未载入照片</span>
        </span>
      </div>

      <div class="canvas-wrap editor-wrap">
        <canvas id="editor-canvas" data-testid="editor-canvas" tabindex="0" role="img"
          aria-label="草稿照片与两个标题框：拖动框体移动，拖动手柄缩放，方向键微调"></canvas>
        <div class="editor-hint">拖动框体移动 · 拖动 8 个手柄缩放 · 方向键微调（Shift = 10px）</div>
      </div>

      <div class="box-panels" id="box-panels"></div>

      <div class="compute-panel">
        <div class="result-readout">
          <div class="result-main">
            <span class="result-label">候选共用不透明度（最低整数 %）</span>
            <strong class="result-pct" data-testid="candidate-opacity">—</strong>
          </div>
          <div class="result-stats" id="result-stats">
            <span class="muted">载入照片并完成框选后显示计算结果</span>
          </div>
        </div>
        <p class="error-line" id="error-line" hidden></p>
        <div class="action-row">
          <button type="button" class="btn primary big" id="confirm-btn" data-testid="confirm-button" disabled>
            ✓ 确认采用此遮罩为校样
          </button>
          <button type="button" class="btn ghost" id="revert-btn" data-testid="revert-button" disabled>
            恢复已确认校样
          </button>
          <button type="button" class="btn ghost" id="reset-boxes-btn">重置两框</button>
        </div>
      </div>

      <details class="method">
        <summary>计算口径、公式与陈旧结果规则</summary>
        <div class="method-body" id="method-body"></div>
      </details>
    </section>
  </main>

  <section class="card log-card" aria-label="会话事件日志">
    <div class="card-head">
      <h2>会话事件日志 <span class="sub">世代令牌守卫：迟到结果只归属于它对应的照片与框；已退出照片的迟到结果直接丢弃</span></h2>
      <button type="button" class="btn tiny" id="clear-log-btn">清空日志</button>
    </div>
    <ol class="event-log" id="event-log" data-testid="event-log"></ol>
  </section>

  <footer class="footer">
    <span>灰度标题遮罩校样 · Vite + TypeScript · Web Worker 计算</span>
    <span><code>docker compose up --build</code> 后访问 <code>http://localhost:8080</code></span>
  </footer>

  <div class="toast-stack" id="toast-stack" aria-live="polite"></div>
</div>
`;

interface Refs {
  fileInput: HTMLInputElement;
  loadFileBtn: HTMLButtonElement;
  proofCanvas: HTMLCanvasElement;
  proofEmpty: HTMLDivElement;
  proofBadge: HTMLDivElement;
  confirmedOpacity: HTMLElement;
  proofMeta: HTMLDivElement;
  maskToggle: HTMLInputElement;
  editorCanvas: HTMLCanvasElement;
  statusPill: HTMLSpanElement;
  statusSpinner: HTMLSpanElement;
  statusText: HTMLSpanElement;
  boxPanels: HTMLDivElement;
  candidateOpacity: HTMLElement;
  resultStats: HTMLDivElement;
  errorLine: HTMLParagraphElement;
  confirmBtn: HTMLButtonElement;
  revertBtn: HTMLButtonElement;
  resetBoxesBtn: HTMLButtonElement;
  eventLog: HTMLOListElement;
  clearLogBtn: HTMLButtonElement;
  toastStack: HTMLDivElement;
  methodBody: HTMLDivElement;
}

export function mountApp(root: HTMLElement): void {
  root.innerHTML = SHELL;
  const $ = <T extends HTMLElement>(sel: string): T => {
    const el = root.querySelector<T>(sel);
    if (!el) throw new Error(`缺少 DOM 元素：${sel}`);
    return el;
  };

  const refs: Refs = {
    fileInput: $<HTMLInputElement>('#file-input'),
    loadFileBtn: $<HTMLButtonElement>('#load-file-btn'),
    proofCanvas: $<HTMLCanvasElement>('#proof-canvas'),
    proofEmpty: $<HTMLDivElement>('#proof-empty'),
    proofBadge: $<HTMLDivElement>('#proof-badge'),
    confirmedOpacity: $<HTMLElement>('[data-testid="confirmed-opacity"]'),
    proofMeta: $<HTMLDivElement>('#proof-meta'),
    maskToggle: $<HTMLInputElement>('#proof-mask-toggle'),
    editorCanvas: $<HTMLCanvasElement>('#editor-canvas'),
    statusPill: $<HTMLSpanElement>('#status-pill'),
    statusSpinner: $<HTMLSpanElement>('#status-spinner'),
    statusText: $<HTMLSpanElement>('#status-text'),
    boxPanels: $<HTMLDivElement>('#box-panels'),
    candidateOpacity: $<HTMLElement>('[data-testid="candidate-opacity"]'),
    resultStats: $<HTMLDivElement>('#result-stats'),
    errorLine: $<HTMLParagraphElement>('#error-line'),
    confirmBtn: $<HTMLButtonElement>('#confirm-btn'),
    revertBtn: $<HTMLButtonElement>('#revert-btn'),
    resetBoxesBtn: $<HTMLButtonElement>('#reset-boxes-btn'),
    eventLog: $<HTMLOListElement>('#event-log'),
    clearLogBtn: $<HTMLButtonElement>('#clear-log-btn'),
    toastStack: $<HTMLDivElement>('#toast-stack'),
    methodBody: $<HTMLDivElement>('#method-body'),
  };

  /**
   * 主线程上各照片资产的引用表，仅用于退休时释放后备存储；
   * 不再做“样图永久缓存”——那样会把每张 4096 照片的灰度与 RGBA 画布一直留在内存里。
   */
  const photoAssets = new Map<string, PhotoAsset>();

  function disposePhotoAsset(photoId: string): void {
    const asset = photoAssets.get(photoId);
    if (!asset) return;
    photoAssets.delete(photoId);
    // 断开灰度平面引用（Uint8Array 由 GC 回收）。
    asset.gray = new Uint8Array(0);
    // 释放画布后备存储（RGBA 全分辨率位图，4096² 约 64 MB）。
    const source = asset.source as unknown as { width?: number; height?: number };
    if (
      typeof HTMLCanvasElement !== 'undefined' &&
      asset.source instanceof HTMLCanvasElement
    ) {
      asset.source.width = 0;
      asset.source.height = 0;
    } else if (source && typeof source.width === 'number') {
      source.width = 0;
      source.height = 0;
    }
  }

  const computer = createWorkerComputer();
  const session = new ProofSession(computer, {
    onRetirePhoto: (photoId) => disposePhotoAsset(photoId),
  });
  const ui: EditorUiState = { selectedId: 'wide', activeHandle: null };
  const views: { proof: ViewTransform | null; editor: ViewTransform | null } = {
    proof: null,
    editor: null,
  };
  let computeTimer: ReturnType<typeof setTimeout> | null = null;
  let busy = false;

  // 供浏览器自测 / 人工调试使用的只读挂钩
  (window as unknown as Record<string, unknown>).__proof = {
    session,
    computer,
    computerDebug: (computer as unknown as Record<string, unknown>)['computerDebug'],
    ui,
    views,
    photoAssets,
    disposePhotoAsset,
    core: { solveSharedMask },
  };

  function scheduleCompute(delayMs = 160): void {
    if (computeTimer) clearTimeout(computeTimer);
    computeTimer = setTimeout(() => {
      computeTimer = null;
      session.recompute();
    }, delayMs);
  }

  function showToast(message: string, kind: 'ok' | 'error' | 'info' = 'ok'): void {
    const toast = document.createElement('div');
    toast.className = `toast toast-${kind}`;
    toast.textContent = message;
    refs.toastStack.appendChild(toast);
    setTimeout(() => {
      toast.classList.add('toast-leave');
      setTimeout(() => toast.remove(), 320);
    }, 3600);
  }

  function fmtTime(ts: number): string {
    const d = new Date(ts);
    return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(
      d.getSeconds(),
    ).padStart(2, '0')}`;
  }

  function buildBoxPanels(): void {
    refs.boxPanels.innerHTML = '';
    (['wide', 'narrow'] as BoxId[]).forEach((id) => {
      const meta = BOX_META[id];
      const panel = document.createElement('div');
      panel.className = 'box-editor';
      panel.dataset.box = id;
      panel.style.setProperty('--box-color', meta.color);
      panel.innerHTML = `
        <div class="box-editor-head">
          <button type="button" class="box-select" data-select="${id}" aria-pressed="false">
            <span class="box-dot"></span>${meta.label}
          </button>
          <button type="button" class="btn tiny" data-reset="${id}">默认位置</button>
        </div>
        <div class="num-grid">
          <label>X<input type="number" data-field="x" min="0" step="1" /></label>
          <label>Y<input type="number" data-field="y" min="0" step="1" /></label>
          <label>宽 W<input type="number" data-field="w" min="1" step="1" /></label>
          <label>高 H<input type="number" data-field="h" min="1" step="1" /></label>
        </div>
        <div class="box-stat" data-box-stat="${id}">尚未计算</div>
      `;
      refs.boxPanels.appendChild(panel);

      panel.querySelector<HTMLButtonElement>(`[data-select="${id}"]`)!.addEventListener('click', () => {
        ui.selectedId = id;
        session.emit();
      });
      panel.querySelector<HTMLButtonElement>(`[data-reset="${id}"]`)!.addEventListener('click', () => {
        const photo = session.state.draft.photo;
        if (!photo) return;
        const defaults = defaultBoxes(photo.width, photo.height);
        session.setBox(id, defaults[id]);
        session.recordEvent('edit', `「${meta.label}」已恢复默认位置 ${rectText(defaults[id])}。`);
        scheduleCompute(60);
      });

      panel.querySelectorAll<HTMLInputElement>('input[data-field]').forEach((input) => {
        input.addEventListener('change', () => {
          const photo = session.state.draft.photo;
          if (!photo) return;
          const field = input.dataset.field as 'x' | 'y' | 'w' | 'h';
          const value = Number.parseInt(input.value, 10);
          if (Number.isNaN(value)) {
            render();
            return;
          }
          const current = { ...session.state.draft.boxes[id] };
          current[field] = value;
          const clamped = clampRectToImage(current, photo.width, photo.height);
          session.setBox(id, clamped);
          session.recordEvent(
            'edit',
            `数值框提交「${meta.label}」${field.toUpperCase()}=${clamped[field]} → ${rectText(clamped)}；旧校样保持不变。`,
          );
          scheduleCompute(120);
        });
      });
    });
  }

  function rectText(r: { x: number; y: number; w: number; h: number }): string {
    return `x${r.x}, y${r.y}, ${r.w}×${r.h}`;
  }

  function renderMethodBody(): void {
    refs.methodBody.innerHTML = `
      <ol>
        <li>像素口径：8 位灰度 PNG 的采样值 <code>g∈[0,255]</code> 视为 sRGB 编码灰度 <code>c₀=g/255</code>。</li>
        <li>黑色遮罩：整数不透明度 <code>p%</code> 按 source-over 在编码值空间与黑混合（与 CSS/Canvas 的 <code>rgba(0,0,0,p/100)</code> 一致）：<code>c = c₀·(1−p/100)</code>。</li>
        <li>相对亮度（WCAG 2.1）：<code>L = c/12.92</code>（c≤0.04045），否则 <code>L = ((c+0.055)/1.055)^2.4</code>；白字 <code>L=1</code>。</li>
        <li>对比度：<code>C = (1+0.05)/(L_bg+0.05) ≥ ${TARGET_RATIO}</code>，等价于 <code>L_bg ≤ ${L_MAX.toFixed(6)}</code>，即混合后编码灰度 ≤ <code>${GRAY_BYTE_CAP.toFixed(2)}/255</code>。</li>
        <li>求解：扫描两框内<strong>每一个</strong>像素，对 <code>p=0..100</code> 逐档用完整公式判定，取最小整数；并复核所选档违例像素为 0、上一档存在违例。</li>
        <li>一致性与内存回收：每次改框 / 换图都有世代令牌；异步结果返回时核对照片世代、id 与两个整数框组成的 key。仍在使用的照片其迟到结果只写入该 key 的缓存、绝不可能应用到新草稿；<strong>已退出草稿与已确认校样的照片，其迟到结果直接丢弃，不进缓存、不替换候选</strong>，并在当前遮罩算完后释放计算端灰度副本与主线程画布。</li>
      </ol>
    `;
  }

  function renderProofMeta(): void {
    const confirmed = session.state.confirmed;
    if (!confirmed) {
      refs.proofMeta.innerHTML =
        '<p class="muted proof-meta-empty">确认后的校样（照片、两框、遮罩不透明度）将显示在这里，并在后续改框/换图时持续保留。</p>';
      return;
    }
    const { photo, boxes, result, confirmedAt } = confirmed;
    const points = result.controllingPoints
      .slice(0, 4)
      .map((p) => `(${p.x},${p.y}) g=${p.g}`)
      .join('；');
    refs.proofMeta.innerHTML = `
      <div class="meta-grid">
        <div><span>照片</span><strong>${escapeHtml(photo.name)}</strong></div>
        <div><span>尺寸</span><strong>${photo.width}×${photo.height} px</strong></div>
        <div><span>确认时间</span><strong>${fmtTime(confirmedAt)}</strong></div>
        <div><span>遮罩 p</span><strong class="meta-p">${result.opacity}%</strong></div>
        <div><span>该档最低对比度</span><strong>${result.minContrast.toFixed(3)}:1 ${result.minContrast >= TARGET_RATIO ? '✓' : '✗'}</strong></div>
        <div><span>p−1 对比度</span><strong>${result.previousContrast === null ? '—（p=0）' : `${result.previousContrast.toFixed(3)}:1（不达标）`}</strong></div>
        <div class="meta-wide"><span>两框最亮像素</span><strong>g=${result.gMax} · ${escapeHtml(points)}</strong></div>
        <div class="meta-wide"><span>横版框</span><strong>${rectText(boxes.wide)}</strong></div>
        <div class="meta-wide"><span>窄版框</span><strong>${rectText(boxes.narrow)}</strong></div>
      </div>`;
  }

  function renderBoxPanels(): void {
    const { draft, candidate } = session.state;
    (['wide', 'narrow'] as BoxId[]).forEach((id) => {
      const panel = refs.boxPanels.querySelector<HTMLDivElement>(`[data-box="${id}"]`);
      if (!panel) return;
      panel.classList.toggle('is-selected', ui.selectedId === id);
      panel.querySelector<HTMLButtonElement>('[data-select]')?.setAttribute(
        'aria-pressed',
        ui.selectedId === id ? 'true' : 'false',
      );
      const rect = draft.boxes[id];
      panel.querySelectorAll<HTMLInputElement>('input[data-field]').forEach((input) => {
        const field = input.dataset.field as keyof typeof rect;
        if (document.activeElement !== input) input.value = String(rect[field]);
        input.max = field === 'x' || field === 'w' ? String(draft.photo?.width ?? 4096) : String(draft.photo?.height ?? 4096);
      });
      const stat = panel.querySelector<HTMLDivElement>('[data-box-stat]');
      if (stat) {
        const rs = candidate?.rectStats.find((r) => r.id === id);
        if (rs) {
          const pts = rs.maxPoints.slice(0, 2).map((p) => `(${p.x},${p.y})`).join(' ');
          stat.innerHTML = `框内像素 <b>${rs.pixels.toLocaleString()}</b> · 最亮 g=<b>${rs.maxGray}</b> <span class="muted">${escapeHtml(pts)}</span>`;
        } else if (draft.photo) {
          stat.textContent = '计算中 / 待计算…';
        } else {
          stat.textContent = '尚未载入照片';
        }
      }
    });
  }

  function renderResult(): void {
    const s = session.state;
    if (s.candidate) {
      const r = s.candidate;
      refs.candidateOpacity.textContent = `${r.opacity}%`;
      refs.candidateOpacity.dataset.opacity = String(r.opacity);
      refs.resultStats.dataset.minContrast = r.minContrast.toFixed(6);
      refs.resultStats.dataset.gmax = String(r.gMax);
      const prev =
        r.previousContrast === null
          ? '<span class="chip chip-ok">p=0 即达标</span>'
          : `<span class="chip chip-bad">p−1=${r.opacity - 1}% 时 C=${r.previousContrast.toFixed(3)}（&lt;4.5）</span>`;
      refs.resultStats.innerHTML = `
        <span class="chip chip-ok">选定档最低 C=${r.minContrast.toFixed(3)} ≥ 4.5 ✓</span>
        ${prev}
        <span class="chip">最亮 g=${r.gMax} @ ${r.controllingPoints.slice(0, 2).map((p) => `(${p.x},${p.y})`).join(' ')}</span>
        <span class="chip">扫描 ${r.scannedPixels.toLocaleString()} 像素 · 违例 ${r.violationsAtChosen}</span>
      `;
    } else {
      refs.candidateOpacity.textContent = s.status === 'computing' ? '计算中…' : '—';
      delete refs.candidateOpacity.dataset.opacity;
      delete refs.resultStats.dataset.minContrast;
      refs.resultStats.innerHTML =
        s.status === 'computing'
          ? '<span class="muted">Worker 正在逐像素核对两框…</span>'
          : '<span class="muted">载入照片并完成框选后显示计算结果</span>';
    }

    if (s.error) {
      refs.errorLine.hidden = false;
      refs.errorLine.textContent = `⚠ ${s.error}`;
    } else {
      refs.errorLine.hidden = true;
      refs.errorLine.textContent = '';
    }

    const canConfirm =
      s.status === 'ready' && !!s.candidate && s.candidate.key === session.currentKey();
    refs.confirmBtn.disabled = !canConfirm;
    refs.revertBtn.disabled = !s.confirmed;
    refs.resetBoxesBtn.disabled = !s.draft.photo;
  }

  function renderStatus(): void {
    const s = session.state;
    refs.statusPill.dataset.state = s.status;
    refs.statusSpinner.hidden = s.status !== 'computing';
    if (!s.draft.photo) {
      refs.statusText.textContent = '未载入照片';
    } else if (s.status === 'computing') {
      refs.statusText.textContent = `计算中… 任务 #${s.jobSeq}`;
    } else if (s.status === 'ready' && s.candidate) {
      refs.statusText.textContent = `计算完成 · 候选 p=${s.candidate.opacity}% · 待确认`;
    } else if (s.status === 'error') {
      refs.statusText.textContent = '计算失败';
    } else {
      refs.statusText.textContent = '框已修改 · 等待计算';
    }
  }

  function renderLog(): void {
    const events = session.state.events;
    const frag = document.createDocumentFragment();
    for (const ev of events) {
      const li = document.createElement('li');
      li.className = `log-item kind-${ev.kind}`;
      const time = document.createElement('time');
      time.textContent = fmtTime(ev.at);
      const msg = document.createElement('span');
      msg.className = 'log-msg';
      msg.textContent = ev.message;
      li.appendChild(time);
      li.appendChild(msg);
      frag.appendChild(li);
    }
    refs.eventLog.replaceChildren(frag);
  }

  function render(): void {
    const s = session.state;
    // 左栏：已确认校样
    const confirmed = s.confirmed;
    refs.proofEmpty.hidden = !!confirmed;
    refs.proofBadge.hidden = !confirmed;
    if (confirmed) {
      refs.confirmedOpacity.textContent = `${confirmed.result.opacity}%`;
      views.proof = drawProofCanvas(refs.proofCanvas, {
        photo: confirmed.photo,
        boxes: confirmed.boxes,
        maskOpacity: refs.maskToggle.checked ? confirmed.result.opacity : null,
        drawBoxes: true,
        boxFill: false,
      });
    } else {
      views.proof = drawProofCanvas(refs.proofCanvas, { photo: null, boxes: null, maskOpacity: null });
    }
    renderProofMeta();

    // 右栏：草稿编辑器（候选遮罩就绪后作为候选预览叠在编辑画布上）
    views.editor = drawProofCanvas(refs.editorCanvas, {
      photo: s.draft.photo,
      boxes: s.draft.boxes,
      maskOpacity: s.candidate ? s.candidate.opacity : null,
      drawBoxes: true,
      selectedId: ui.selectedId,
      activeHandle: ui.activeHandle,
      handles: true,
    });

    renderStatus();
    renderBoxPanels();
    renderResult();
    renderLog();
  }

  function escapeHtml(text: string): string {
    return text
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  // ---- 载入流程 ----
  async function handleFile(file: File | null | undefined): Promise<void> {
    if (!file || busy) return;
    busy = true;
    refs.loadFileBtn.disabled = true;
    refs.loadFileBtn.textContent = '解码中…';
    try {
      const photo = await loadPhotoFromFile(file);
      photoAssets.set(photo.id, photo);
      session.loadPhoto(photo);
      session.recompute();
      showToast(`已载入 ${photo.name}（${photo.width}×${photo.height}）`);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      session.reportError(`载入失败：${message}`);
      showToast(`载入失败：${message}`, 'error');
    } finally {
      busy = false;
      refs.loadFileBtn.disabled = false;
      refs.loadFileBtn.textContent = '📁 载入 PNG 照片';
      refs.fileInput.value = '';
    }
  }

  async function loadSample(defIndex: number): Promise<void> {
    const def = SAMPLE_DEFS[defIndex];
    if (busy) return;
    busy = true;
    const btn = root.querySelector<HTMLButtonElement>(`[data-testid="${def.testid}"]`);
    if (btn) {
      btn.disabled = true;
      btn.textContent = '加载中…';
    }
    try {
      const url = `${import.meta.env.BASE_URL}${def.urlPath}`;
      // 每次点击都重新解码；照片退休后旧资产已被释放，不做会导致内存泄漏的永久缓存。
      const photo = await loadPhotoFromUrl(url, def.name);
      photoAssets.set(photo.id, photo);
      session.loadPhoto(photo);
      session.recompute();
      showToast(`已载入样图：${def.name}`);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      session.reportError(`样图加载失败：${message}`);
      showToast(`样图加载失败：${message}`, 'error');
    } finally {
      busy = false;
      if (btn) {
        btn.disabled = false;
        btn.textContent = defIndex === 0 ? '✨ 亮斑样图（4096×2304）' : '🖼 第二张样图（4096×4096）';
      }
    }
  }

  // ---- 事件接线 ----
  refs.loadFileBtn.addEventListener('click', () => refs.fileInput.click());
  refs.fileInput.addEventListener('change', () => handleFile(refs.fileInput.files?.[0]));

  SAMPLE_DEFS.forEach((def, i) => {
    root
      .querySelector<HTMLButtonElement>(`[data-testid="${def.testid}"]`)!
      .addEventListener('click', () => void loadSample(i));
  });

  // 拖放载入
  let dragDepth = 0;
  window.addEventListener('dragenter', (e) => {
    if (e.dataTransfer?.types.includes('Files')) {
      e.preventDefault();
      dragDepth += 1;
      document.body.classList.add('dragging-file');
    }
  });
  window.addEventListener('dragover', (e) => {
    if (e.dataTransfer?.types.includes('Files')) e.preventDefault();
  });
  window.addEventListener('dragleave', () => {
    dragDepth -= 1;
    if (dragDepth <= 0) {
      dragDepth = 0;
      document.body.classList.remove('dragging-file');
    }
  });
  window.addEventListener('drop', (e) => {
    if (e.dataTransfer?.types.includes('Files')) {
      e.preventDefault();
      dragDepth = 0;
      document.body.classList.remove('dragging-file');
      void handleFile(e.dataTransfer.files?.[0]);
    }
  });

  const commitEdit = (): void => {
    const id = ui.selectedId;
    const photo = session.state.draft.photo;
    if (id && photo) {
      session.recordEvent(
        'edit',
        `完成「${BOX_META[id].label}」调整 → ${rectText(session.state.draft.boxes[id])}；旧校样继续保留。`,
      );
    }
    scheduleCompute(120);
  };
  attachEditorInteraction(refs.editorCanvas, session, ui, commitEdit);

  refs.confirmBtn.addEventListener('click', () => {
    const proof = session.confirm();
    if (proof) {
      showToast(`校样已确认：共用黑遮罩 p=${proof.result.opacity}%`);
    } else {
      showToast('新遮罩尚未算好或已过期，不能确认。', 'error');
    }
  });

  refs.revertBtn.addEventListener('click', () => {
    if (session.revertToConfirmed()) {
      session.recompute();
      showToast('草稿已恢复为已确认校样');
    }
  });

  refs.resetBoxesBtn.addEventListener('click', () => {
    session.resetBoxes();
    scheduleCompute(60);
  });

  refs.clearLogBtn.addEventListener('click', () => session.clearEvents());
  refs.maskToggle.addEventListener('change', () => render());

  // 尺寸变化重绘（DPR / 响应式）
  const resizeObserver = new ResizeObserver(() => render());
  resizeObserver.observe(refs.proofCanvas);
  resizeObserver.observe(refs.editorCanvas);
  window.addEventListener('resize', render);

  buildBoxPanels();
  renderMethodBody();
  session.subscribe(render);
  render();
}
