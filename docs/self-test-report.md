# 交付前自测报告

- 任务：修复校样页连续载入多张 4096×4096 灰度 PNG 后的内存泄漏。要求：
  换图 / 确认新校样后，等当前遮罩算完即释放草稿与已确认校样都用不到的灰度副本，
  页面清掉这些照片的遮罩结果缓存；计算中仍能换图；已退出照片的迟到结果不能重新进入
  缓存或替换当前候选；最近一次确认校样始终可看，恢复后可直接改框、重算、确认；
  Docker Compose 可启动；自测连续换图、旧结果晚到、恢复后重算。
- 环境：Debian 12 容器，Node `v22.23.4`，npm `10.9.9`；
  **本沙箱无 docker / docker compose 可执行文件、无 Docker daemon、无 sudo**
  （`/var/run/docker.sock` 不存在），Docker 部分以“干净目录复现 Dockerfile 全流程 +
  配置静态核对”代替。浏览器自测使用 Playwright 1.65 的 Chromium Headless Shell
  （系统缺库时用 `apt-get download` 解包 deb 到 `/tmp/chromelibs` 并注入
  `LD_LIBRARY_PATH`，脚本自动识别该目录）。

## 一、泄漏根因与修复设计

修复前每张照片的大内存副本有三处只增不减：

1. **Worker 灰度平面**（4096² 灰度 ≈ 16 MB/张，结构化克隆副本）：`mask.worker.ts`
   的 `images` Map 与 `computer.ts` 的 `attached` Set 从不删除条目，换多少张就留多少张。
2. **会话结果缓存**：`ProofSession.cache` 按 key 永久保留所有 `MaskResult`，
   且迟到结果无条件入缓存——已退出的照片可借迟到结果“复活”。
3. **主线程资产**：`app.ts` 的 `sampleCache` 永久缓存样图 `PhotoAsset`（灰度 +
   全分辨率 RGBA 画布，4096² RGBA ≈ 64 MB/张）；文件载入的资产则由旧草稿引用悬挂。

修复后的生命周期（三层联动）：

- **会话层（`session.ts`）**：新增照片世代登记 `photoGenerations` 与在途任务表
  `jobs`。一张照片只有同时满足“不被草稿/已确认校样引用”且“无在途计算”才退休：
  清掉该照片全部结果缓存（key 前缀匹配）→ 调 `computer.releasePhoto` → 经
  `onRetirePhoto` 回调通知 UI 释放主线程资产。换图/确认/恢复后立即尝试回收，
  仍在计算的照片等结果结算时再回收（计算中换图不被阻塞）。
- **世代守卫强化**：同 id 照片重新解码载入时世代 +1。结果返回时只有“世代一致 **且**
  当前仍被草稿/校样引用”才允许写缓存；已退休或旧世代的迟到结果**直接丢弃**，
  不进缓存、不替换候选，并写 `compute-stale` 日志。
- **计算端（`computer.ts` + `mask.worker.ts`）**：协议新增 `release { imageId }`。
  两端都按 `inFlight`/`releasePending` 计数：release 到达时若仍有在途计算则挂起，
  最后一个 compute 结算后才真正删除灰度；重新使用同一 id 时重新 attach，
  Worker 对已删除 id 的 compute 回 error（由会话世代守卫兜底）。
- **UI 层（`app.ts`）**：删除会导致泄漏的永久 `sampleCache`（样图每次重新解码，
  HTTP 仍走浏览器缓存）；`photoAssets` 仅作退休释放的索引，退休时移除条目、
  断开灰度引用、把画布宽高置 0 释放后备存储。

## 二、自动化检查结果（均在交付前实际运行）

| 检查 | 命令 | 结果 |
| --- | --- | --- |
| 类型检查 | `npm run typecheck`（`tsc --noEmit`，strict） | ✅ 0 error |
| 单元测试 | `npm test`（Vitest 3.2.7，pool=threads） | ✅ **5 个文件 / 28 个用例全部通过**，exit 0 |
| 生产构建 | `npm run build`（Vite 5.4） | ✅ 成功：`index.html`、`index-*.js`（37.08 kB，gzip 15.41）、`index-*.css`、独立 `mask.worker-*.js`（2.73 kB）、`samples/*.png` |
| 干净安装构建（= Dockerfile 构建阶段） | 全新拷贝目录 → 删 node_modules/dist → `npm ci` → `npm run build` | ✅ 与 Dockerfile 内步骤完全一致，构建成功，dist 含 Worker chunk 与两张样图 |
| 静态托管 | `npm run preview`（127.0.0.1:4173）+ Playwright | ✅ 全部场景实跑通过 |
| 浏览器 E2E | `npm run selfcheck:browser`（Playwright + 真实构建产物、真实 Web Worker） | ✅ **27/27 断言通过，exit 0**，无 `pageerror`、无 console error；报告 `docs/selfcheck/browser-selfcheck.json`；截图 `shots/01..08` |

### 单元测试（28 个，其中 `session.test.ts` 7 个聚焦本次修复）

- 世代守卫原有场景保留并加强：计算中换图 A→B，B 先成为候选、A 迟到不覆盖；
  确认守卫拒绝不匹配候选；改框立即失效；订阅退订。
- **新增/重写**：
  1. 计算中换图后 A 在途期间保留、不提前 release；A 结算后缓存清空、
     `releasePhoto('photo-A')` 被调用、退休回调触发、保留集只剩 B。
  2. 已退休照片的迟到结果直接丢弃（不进缓存、日志含“直接丢弃”）；
     同照片再次载入必须重新发起计算（无缓存复活）。
  3. 同 id 照片重新载入（新世代）后，旧世代在途结果晚到不入缓存、不替换候选，
     新世代结果正常落地。
  4. `revertToConfirmed` 后被换掉的照片立即退休；恢复后缓存命中直接就绪，
     且可继续改框 → 重算 → 再确认，全程不重新选文件。
  5. 确认新校样后上一份校样照片立即退休：缓存清空、计算端释放、退休回调触发。
- 其余 4 个测试文件（contrast 5、maskSolver 5、png 3、geometry 8）未受影响，全部通过。

### 浏览器自测（27 项断言，证据截图 `docs/selfcheck/shots/`）

- A 亮斑全流程（6 项）、B 计算中换图竞态（6 项，重写为新语义：切回 A 发起新世代
  任务、B 迟到结果直接丢弃不进缓存、主线程资产已释放、候选/确认均不被 B 污染）、
  C 数值改框（1 项）、D 文件选择器（1 项）、E 真实鼠标拖拽（2 项）保持通过。
- **F 连续换图内存回收（3 项，新增，截图 `07-memory-release.png`）**：测试装饰器把
  每次计算转发给**真实 Worker 计算机**（真实 attach/release 全链路生效），同时挂闸门
  控制结果时机。断言：① 计算中换图时在途照片保留（会话在途计数=1）且未提前请求
  释放；② 两张结果结算后，退出照片在会话保留集、装饰器、**真实 Worker 客户端**
  三处全部消失，缓存清空、release 已转发、主线程资产（灰度长度 0、画布宽 0）已释放，
  当前候选正确；③ 再连续换两轮后保留集不增长（至多草稿+已确认校样两张），
  每个退出照片都被彻底释放，无累积。
- **G 恢复后重算（3 项，新增，截图 `08-revert-recompute.png`）**：确认第二张为校样后
  点「恢复已确认校样」，草稿与校样同一照片且缓存命中直接就绪；不重新选文件直接改窄框
  W=900 → 重算（页面 p 与页面内求解器一致）→ 再确认，校样徽章更新为新 p。
- 全程 `pageerror=[]`、`console error=[]`。

## 三、已实现（对照需求）

- ✅ **换图/确认后等当前遮罩算完即释放**：会话在每次换图、确认、恢复、结果结算时
  执行退休检查；在途只推迟释放时机，不改变回收判定。
- ✅ **计算端释放灰度副本 + 页面清遮罩缓存**：Worker `release` 协议 + 在途计数；
  会话按照片 id 前缀清 `cache`；UI 释放主线程灰度与画布后备存储。
- ✅ **计算中仍能换图**：在途计数保证旧照片灰度活到其计算结束，新照片正常 attach；
  单测与浏览器 F-1 双重验证。
- ✅ **退出照片的迟到结果不复活**：世代号 + 引用判定双重守卫，迟到结果直接丢弃，
  不进缓存、不替换候选（单测 2/3 + 浏览器 B/F 验证）。
- ✅ **最近确认校样始终可看，恢复后免重选文件**：confirmed 独立快照保留其照片不被
  退休；`revertToConfirmed` 后可直接改框、重算、确认（单测 4 + 浏览器 G 验证）。
- ✅ **Docker Compose 可启动**：`Dockerfile`/`docker-compose.yml`/`nginx.conf` 未做
  破坏性改动；在无 Docker 的沙箱内以干净目录 `npm ci && npm run build` 复现构建阶段
  全流程通过，产物结构与 nginx 路由（SPA 回退、`/assets/`、`/samples/`）匹配。

## 四、已验证

- 内存语义：单元层 7 个会话用例（含退休、世代、延迟释放）+ 浏览器层对**真实 Worker**
  的保留集/在途计数/release 转发断言（F 场景），覆盖“连续换图、旧结果晚到、恢复重算”。
- 计算正确性回归：54% / 51% / 改框 50% 等既有答案、像素读回对比度 4.6075 全部不变。
- 工程质量：`tsc --noEmit` 0 error；28 单测 + 27 浏览器断言全绿；生产构建成功；
  浏览器无 JS 错误/控制台错误。

## 五、未完成 / 未在本环境验证（如实说明）

- ⚠️ **Docker Compose 未在本沙箱实际 `up`**：环境无 docker 二进制、daemon 与 sudo。
  已验证 Dockerfile 的等价步骤（干净 `npm ci`、`npm run build`、dist 内容）与
  compose/nginx 配置；在有 Docker 的机器执行 `docker compose up --build` 后访问
  `http://localhost:8080` 即可。Dockerfile 已设 `PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1`，
  镜像不含自测浏览器。
- 浏览器仅验证 Chromium 桌面 1600×1000（headless shell），未做多浏览器/移动矩阵。
- 内存回收的断言基于确定性的保留集/在途计数/release 调用（比 JS 堆数字更可靠，
  GC 时机不受测试控制）；未强制触发 GC 后比对 `performance.memory` 绝对值。
- 未做导出校样 PNG 等额外功能（题目未要求）；改动尚未创建 git commit
  （按约定仅在用户要求时提交）。

## 六、复现实验命令

```bash
cd /workspace
npm run typecheck
npm test
npm run build
npm run preview &        # 或另开终端
npm run selfcheck:browser
# 证据：docs/selfcheck/browser-selfcheck.json、docs/selfcheck/shots/*.png（01-08）
docker compose up --build   # 在有 Docker 的机器上；http://localhost:8080
```
