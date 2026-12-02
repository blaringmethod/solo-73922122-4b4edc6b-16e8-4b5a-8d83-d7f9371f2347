# 展讯封面校样页 · 双框共用黑色遮罩求解（Vite + TypeScript）

同一张 8 位灰度黑白照片用于展讯封面：**横版**与**窄版**两套白标题压在照片的不同部位。
本页载入最长边 ≤ 4096 px 的 8 位灰度 PNG，在照片上分别框出两处标题区，
求一个**共用的黑色遮罩**：取使两框内白字对**每一个背景像素**的 WCAG 相对亮度对比度
都达到 **4.5** 的**最低整数百分比不透明度**。

页面采用「已确认校样 / 编辑草稿」双栏与任务世代守卫：改框、换图期间旧校样始终可看；
新遮罩必须计算完成且与当前照片+框匹配，才能「确认采用」；迟到结果只归档到它对应的
照片与框（内容 key 缓存），绝不会应用到新草稿。

## 计算口径（与代码、页面「计算口径」折叠区一致）

1. 像素：8 位灰度采样 `g ∈ [0,255]`，视为 sRGB 编码灰度 `c₀ = g/255`。
2. 黑色遮罩：整数不透明度 `p%` 按标准 source-over 在 8 位 sRGB 编码值空间与黑混合
   （与 CSS `rgba(0,0,0,p/100)`、Canvas `fillStyle` 的实际合成一致）：
   `c = c₀ · (1 − p/100)`，混合后灰度字节 `g′ = g · (1 − p/100)`。
3. 相对亮度（WCAG 2.1 sRGB EOTF）：
   `L(c) = c/12.92`（`c ≤ 0.04045`），否则 `L(c) = ((c+0.055)/1.055)^2.4`；
   灰度像素 `R=G=B`，白字 `L_white = 1`。
4. 对比度：`C = (1 + 0.05) / (L_bg + 0.05)`，要求 `C ≥ 4.5`。
   等价于 `L_bg ≤ L_max = 1.05/4.5 − 0.05 ≈ 0.183333`，
   即混合后编码灰度 `≤ 0.465319`（约 **118.66 / 255**）。
5. 求解：Worker 逐像素扫描两框（直方图、每框最亮像素与控制点），对 `p = 0..100`
   用完整公式逐档判定取最小整数；随后对所选档与 `p−1` 做全像素违例复核
   （所选档违例 = 0，上一档存在违例，证明最小性）。

单调性保证：`p` 越大背景越暗、对比度越高；固定 `p` 时框内最亮像素是控制点，
因此答案由两框全局最亮灰度决定——但实现仍按题意扫描**每一个**像素并给出违例计数。

内置样例的预期答案（`npm run samples` 可重新生成，坐标刻意与默认框对齐）：

| 样图 | 尺寸 | 两框内最亮 g | 最低整数 p | 选定档最低 C | p−1 时 C |
| --- | --- | --- | --- | --- | --- |
| `public/samples/bright-spots.png`（亮斑版） | 4096×2304 | 255（横版框主亮斑） | **54%** | 4.588 | 4.425（53%） |
| `public/samples/second-photo.png` | 4096×4096 | 238（横版框主亮斑） | **51%** | 4.633 | 4.478（50%） |
| 亮斑图 + 把横版框缩到左上角暗区(60,60,220,220) | 4096×2304 | 235（窄版框亮斑） | **50%** | 4.575 | 4.424（49%） |

框外的高亮斑（如两张样图右上角 g=255/250）不参与求解，测试专门覆盖。

## 技术栈与目录

- Vite 5 + TypeScript 5（严格模式），原生 DOM，无前端框架；计算在 ES Module Web Worker。
- Vitest（worker_threads 池）+ Playwright 浏览器自测。

```
src/
  core/
    contrast.ts      # WCAG 相对亮度/对比度、阈值、整数 p 求解
    maskSolver.ts    # 逐像素扫描两框、统计、最小 p、违例复核
    png.ts           # 零依赖 8 位灰度 PNG 解码器（chunk/IDAT/5 种行滤镜）
    photo.ts         # PNG 字节 → PhotoAsset（灰度平面 + 重建画布源）
    geometry.ts      # 矩形夹紧/默认框/命中检测/手柄缩放/key
    session.ts       # 校样会话：confirmed/draft、世代令牌、key 缓存、确认守卫
  workers/
    mask.worker.ts        # Worker 求解
    computer.ts           # Worker 客户端（请求 id 关联、灰度 attach）
  ui/
    canvasView.ts     # 画布适配、照片/遮罩/双框/标签/手柄绘制与命中
    editorController.ts # 拖拽移动、8 手柄缩放、方向键微调
    app.ts            # 页面装配、状态渲染、载入/拖放/日志/Toast/调试钩子
  main.ts、styles.css
  *.test.ts          # 单元测试（数学、真实样图 PNG、会话竞态）
scripts/
  make-samples.mjs       # 生成两张确定性真灰度样图
  browser-selfcheck.ts    # Playwright 端到端自测（亮斑/竞态换图/改框/文件载入）
public/samples/           # 两张样例 PNG（已生成入库）
Dockerfile、docker-compose.yml、nginx.conf   # 容器化静态托管
docs/self-test-report.md  # 交付前自测报告（已实现/已验证/未完成）
docs/selfcheck/           # 浏览器自测 JSON 与截图证据
```

## 本地开发

```bash
npm install
npm run dev          # Vite 开发服务器（默认 http://localhost:5173）
npm run typecheck    # tsc --noEmit
npm test             # Vitest：5 个测试文件 26 个用例
npm run build        # 产出 dist/（含独立 mask.worker chunk）
npm run preview      # 预览构建产物 http://127.0.0.1:4173
npm run samples      # 重新生成 public/samples 下两张样图
```

浏览器端到端自测（会真实启动 Chromium，覆盖亮斑全流程、「计算中换图」竞态、
数值改框、文件载入与真实鼠标拖拽）：

```bash
npm run build
# 另开终端：npm run preview
npm run selfcheck:browser
# 结果：docs/selfcheck/browser-selfcheck.json（20 项断言）与 docs/selfcheck/shots/*.png（01-06）
```

> 受限 Linux 容器若缺少 Chromium 系统库，可执行 `npx playwright install-deps chromium`
> （需 root）；本仓库的自测在无 root 沙箱中通过 `apt-get download` 解包 deb 到本地前缀、
> 注入 `LD_LIBRARY_PATH` 完成，脚本会自动使用 `/tmp/chromelibs/...` 下的库（若存在）。

## Docker Compose 启动网页

```bash
docker compose up --build
# 浏览器打开 http://localhost:8080
```

- 多阶段构建：`node:22-alpine` 内 `npm ci && npm run build`；
  运行阶段 `nginx:1.27-alpine` 托管 `dist/`，配置见 `nginx.conf`
  （SPA 回退、`/assets/` 长缓存、gzip、健康检查）。
- 容器内不下载 Playwright 浏览器（`PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1`），
  镜像只包含校样页本身。
- 停止：`docker compose down`。

## 使用说明

1. 点「载入 PNG 照片」选择 8 位灰度 PNG，或拖放 PNG 到页面；也可点两个内置亮斑样图。
   仅接受 8 位灰度（color type 0；通道完全相等的 8 位 RGB/RGBA 灰度图也可），
   最长边超过 4096 或非灰度会给出中文错误。
2. 右栏编辑画布上：拖动框体移动；拖 8 个手柄缩放；选中后方向键微调（Shift=10px）；
   也可用面板里的 X/Y/W/H 数值精确输入，或「默认位置」重置单个/两个框。
   - 琥珀色 = 横版标题区（默认宽幅压底带）；青色 = 窄版标题区（默认竖向左栏）。
3. 计算在 Worker 中进行，状态胶囊显示 `计算中…/计算完成/失败`；
   候选面板给出最低整数 `p%`、选定档与 `p−1` 的对比度、控制点坐标、扫描像素与违例数。
   编辑画布在结果就绪后会叠上候选遮罩预览。
4. 点「✓ 确认采用此遮罩为校样」后，左栏「已确认校样」才更新为该照片+框+遮罩，
   并显示徽章与完整元信息；之后继续改框/换图，左栏旧校样保持不变，
   直到新候选算好并再次确认。「恢复已确认校样」可把草稿回退到最近确认版本。
5. 底部事件日志记录载入、任务起止、**迟到结果隔离（compute-stale）**、确认、回退等，
   可直接核对世代守卫行为。

## 自测与交付核对

见 [`docs/self-test-report.md`](docs/self-test-report.md)：类型检查、26 个单元测试、
构建、20 项 Playwright 浏览器断言（含亮斑读回对比度 4.6075、计算中换图的迟到结果隔离、
真实鼠标拖拽）与截图证据，以及已实现 / 已验证 / 未完成事项的诚实清单。
