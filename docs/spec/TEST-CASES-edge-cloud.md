# 端云协同家具空间设计 Agent 测试案例文档（Test Cases）

> **关联规格**：[SPEC-edge-cloud-furniture-agent.md](./SPEC-edge-cloud-furniture-agent.md)  
> **关联验收标准**：[ACCEPTANCE-CRITERIA-edge-cloud.md](./ACCEPTANCE-CRITERIA-edge-cloud.md)  
> **关联黄金测试集**：[GOLDEN-DATASET-edge-cloud.md](./GOLDEN-DATASET-edge-cloud.md) ｜ [golden-edge-cloud-60.json](../../tests/eval/golden-edge-cloud-60.json)  
> **版本**：`v1.0.0` ｜ **日期**：2026-12-17

---

## 0. 测试环境、端口与执行纪律

### 0.1 端口分配与防假绿守卫
- **独立测试端口**：新增端云协同测试统一使用独立端口 **`3543`**（API/集成）与 **`3544`**（Playwright E2E），严禁占用存量 `3000`、`3517`（主站 F 组）、`3540`、`3541`、`3542`（Golden-100）。
- **起飞前端口守卫**：每个测试套件 `beforeAll` 必须先执行 `assertPortFree(PORT)`，端口已占用直接报错退出，杜绝静默连错常驻进程导致假绿。
- **隔离数据与上传目录**：使用 `os.tmpdir()` 独立临时 SQLite 文件与临时 `uploads/` 目录，测完物理清理，不污染 `data/platform.sqlite` 与 `data/orders.json`。

### 0.2 测试层级标签说明
- `[Unit]`：纯 Node / 浏览器无头单测（秒级，CI 必跑）
- `[API]`：Node + 隔离 SQLite Express 端到端 HTTP/SSE 集成测试（CI 必跑）
- `[E2E-MockGPU]`：Playwright 浏览器测试（通过 `addInitScript` 注入可控 WebGPU / Worker / Storage 桩，CI 必跑）
- `[Real-M4]`：Apple Silicon 16GB Chrome（开启/关闭 `enable-unsafe-webgpu` 双组）真机 WebGPU 实测（发布前必跑）
- `[Mobile]`：iOS Safari / Android Chrome / 微信内置浏览器真机或 390×844 模拟降级测试

---

## 模块一：设备能力检测与 WebGPU Probe（对应 AC-02）

### TC-EC-001：无 WebGPU 浏览器环境静默识别与零报错降级
- **标签**：`[E2E-MockGPU]` ｜ **优先级**：`P0` ｜ **对应 AC**：`AC-02.1`
- **前置条件**：Playwright `addInitScript` 删除 `navigator.gpu`（模拟老旧浏览器或微信 WebView）。
- **步骤**：
  1. 打开 `/s/yinxing#view-tryon`。
  2. 等待 `DeviceCapabilityDetector.detect()` 完成并检查全局 `pageerror`。
- **预期结果**：
  - `detect()` 耗时 `< 50ms`，返回 `{ webgpuAvailable: false, tier: 'edge_unsupported', reasons: ['NO_WEBGPU'] }`。
  - `pageerror` 为空；页面正常渲染，确定性画布合成可用，不出现 WebGPU 报错弹窗。

### TC-EC-002：非安全上下文（HTTP 非 localhost）WebGPU 拦截
- **标签**：`[Unit]` ｜ **优先级**：`P0` ｜ **对应 AC**：`AC-02.1`
- **前置条件**：注入 `globalThis.isSecureContext = false`。
- **步骤**：执行 `DeviceCapabilityDetector.detect()`。
- **预期结果**：直接返回 `{ webgpuAvailable: false, tier: 'edge_unsupported', reasons: ['INSECURE_CONTEXT'] }`，不调用 `navigator.gpu.requestAdapter`。

### TC-EC-003：伪造高配显卡名称但真实计算 Probe 失败防欺骗
- **标签**：`[E2E-MockGPU]` ｜ **优先级**：`P0` ｜ **对应 AC**：`AC-02.2`
- **前置条件**：Mock `adapter.info = { vendor: 'apple', architecture: 'metal-3' }` 且 `limits.maxBufferSize = 2147483648`，但 Mock Worker 计算 Probe 阶段回读结果全 0（精度误差 `> 1e-3`）或超时 `> 1000ms`。
- **步骤**：调用 `DeviceCapabilityDetector.detect({ runProbe: true })`。
- **预期结果**：
  - 绝不因 `vendor === 'apple'` 放行！
  - 返回 `probePassed: false, tier: 'edge_unsupported', reasons: ['PROBE_NUMERICAL_MISMATCH' | 'PROBE_TIMEOUT']`。

### TC-EC-004：Apple Silicon 16GB 真实 WGSL 微算子 Probe 与会话缓存复用
- **标签**：`[Real-M4]` ｜ **优先级**：`P1` ｜ **对应 AC**：`AC-02.2`
- **前置条件**：Apple M4 16GB MacBook Pro + Chrome 最新版，`https://localhost:3544/s/yinxing`。
- **步骤**：
  1. 首次清空 `sessionStorage` 执行 `detect({ runProbe: true })`，记录 `probeLatencyMs` 与 `tier`。
  2. 同一标签页内再次调用 `detect({ runProbe: true })`。
- **预期结果**：
  - 首次 `probePassed === true`、`probeLatencyMs < 800ms`、`tier === 'desktop_high'`、`shaderF16 === true`。
  - 第二次命中 `sessionStorage` 缓存，耗时 `< 10ms`，不重复创建 GPUDevice。

### TC-EC-005：浏览器存储配额不足（< 权重体积 × 1.35）前置拦截
- **标签**：`[E2E-MockGPU]` ｜ **优先级**：`P1` ｜ **对应 AC**：`AC-02.3`
- **前置条件**：Mock `navigator.storage.estimate()` 返回 `{ quota: 4_000_000_000, usage: 1_500_000_000 }`（剩余仅 2.5 GB），尝试选择 `prism-ml/bonsai-image-ternary-4B-mlx-2bit`（3.89 GB，需 ≥ 5.25 GB）。
- **步骤**：点击下载 Bonsai 2-bit 模型。
- **预期结果**：
  - 下载被前置阻断，网络层发出 0 字节权重下载请求。
  - UI 显示可读提示：「本地可用存储约 2.5 GB，模型需约 5.3 GB，请清理浏览器缓存或切换云端模式」。

### TC-EC-006：`checkAvailability` 返回显存不足时零下载阻断
- **标签**：`[Unit]` / `[E2E-MockGPU]` ｜ **优先级**：`P0` ｜ **对应 AC**：`AC-02.4`
- **前置条件**：Mock `DiffusionPipeline.checkAvailability(modelId)` 返回 `{ ok: false, reason: 'Buffer exceeds maxBufferSize' }`。
- **步骤**：尝试调用 `BrowserDiffusionProvider.initModel('prism-ml/bonsai-image-ternary-4B-mlx-2bit')`。
- **预期结果**：直接 reject 并返回错误码 `GPU_BUFFER_LIMIT_EXCEEDED` 及可读原因；不调用 `from_pretrained`，权重数据下载字节数为 `0`。

---

## 模块二：模型注册表、商用授权闸与镜像网络（对应 AC-01, AC-03）

### TC-EC-007：商用生产模式硬阻断三大非商用模型（Qwen-Image 2.1 / DreamLite / Ideogram 4.6）
- **标签**：`[Unit]` / `[API]` ｜ **优先级**：`P0` ｜ **对应 AC**：`AC-03.1`
- **前置条件**：服务端 `NODE_ENV=production` 且 `EDGE_ENABLE_NONCOMMERCIAL_LAB_MODELS=false`。
- **步骤**：
  1. 请求 `GET /api/t/yinxing/edge/config`。
  2. 分别尝试在 `ModelRegistry.assertAllowed(modelId, { commercialOnly: true })` 与 `BrowserDiffusionProvider.initModel(modelId)` 传入：
     - `unsloth/Qwen-Image-2.1-Turbo-GGUF`
     - `carlofkl/DreamLite-mobile`
     - `ideogram-ai/Ideogram-4.6-dev-nf4`
- **预期结果**：
  - `edge/config` 仅下发 `prism-ml/bonsai-image-ternary-4B-mlx-2bit`、`prism-ml/bonsai-image-binary-4B-mlx-1bit`、`kandinskylab/Kandinsky-ImageSR-2.0-GGUF`。
  - 3 个非商用模型全部抛出 `MODEL_LICENSE_BLOCKED`，拒绝加载且附带明确许可原因（`qwen-research` / `CC-BY-NC-4.0` / `ideogram-non-commercial`）。

### TC-EC-008：FLUX.3 Klein 条件商用闸（营收与内容过滤/AI 标识双重校验）
- **标签**：`[Unit]` ｜ **优先级**：`P0` ｜ **对应 AC**：`AC-03.2`
- **前置条件**：依次构造三种配置：
  - (A) `EDGE_ALLOW_FLUX3_COMMERCIAL=false`
  - (B) `EDGE_ALLOW_FLUX3_COMMERCIAL=true`, `contentFilterEnabled=false`
  - (C) `EDGE_ALLOW_FLUX3_COMMERCIAL=true`, `contentFilterEnabled=true`, `gb45438Enabled=true`
- **步骤**：调用 `ModelRegistry.assertAllowed('unsloth/flux-3-image-klein-GGUF', cfg)`。
- **预期结果**：(A) 与 (B) 均抛出 `MODEL_LICENSE_CONDITION_UNMET`；仅 (C) 放行并在元数据中附带 FLUX Kommunity 归属声明标记。

### TC-EC-009：未确认前绝对零自动下载大模型（Zero-Auto-Download）
- **标签**：`[E2E-MockGPU]` ｜ **优先级**：`P0` ｜ **对应 AC**：`AC-03.3`
- **前置条件**：高配 WebGPU 模拟环境，本地缓存为空，`EDGE_AI_ENABLED=true`。
- **步骤**：
  1. 依次访问 `/` → `/s/yinxing` → 浏览商品 → 进入 `#view-tryon` → 切换至「风格灵感」Tab，等待 5 秒不点击下载确认。
  2. 统计所有指向 `.safetensors`、`.gguf`、`.bin`、`/hf/`、`huggingface.co` 的网络请求。
- **预期结果**：命中请求数 === `0`，总下载字节数 === `0`。

### TC-EC-010：HF Token 零硬编码、零持久化与防跨镜泄漏
- **标签**：`[Unit]` / `[E2E-MockGPU]` ｜ **优先级**：`P0` ｜ **对应 AC**：`AC-03.4`
- **前置条件**：非生产实验态，用户输入测试 Token `hf_test_secret_token_xyz`（内存态）。
- **步骤**：
  1. 静态扫描全仓 `src/`、`tests/` 是否存在 `hf_[A-Za-z0-9]{20,}`。
  2. 运行时检查 `localStorage`、`sessionStorage`、`document.cookie` 与服务端请求体。
  3. 触发一次经由 `hubMirrorBaseUrl` 的下载请求，检查发往镜像域的 `Authorization` 请求头。
- **预期结果**：
  - 静态扫描 0 命中；浏览器存储与服务端日志 0 出现 Token；
  - 发往第三方镜像域的请求**不包含** `Authorization` 头（仅发往 `https://huggingface.co` 允许携带）。

### TC-EC-011：境内镜像重写与 65 个 `webgpu-kernels` Range/CORS 拉取验证
- **标签**：`[API]` / `[E2E-MockGPU]` ｜ **优先级**：`P1` ｜ **对应 AC**：`AC-03.5`
- **前置条件**：启动本地 Mock 镜像服务器（端口 `3545`，支持 `Accept-Ranges: bytes`、`206 Partial Content`、`Access-Control-Allow-Origin`），配置 `hubMirrorBaseUrl=http://127.0.0.1:3545/hf`、`kernelMirrorBaseUrl=http://127.0.0.1:3545/kernels`。
- **步骤**：在 Worker 内触发模型头文件与 kernel 拉取请求。
- **预期结果**：
  - `https://huggingface.co/prism-ml/bonsai-image-ternary-4B-mlx-2bit/...` 被准确重写至 `http://127.0.0.1:3545/hf/...`；
  - `https://huggingface.co/webgpu-kernels/com.xenova.AffineMatMul/...` 被准确重写至 `http://127.0.0.1:3545/kernels/...`；
  - 拦截非白名单域名请求，不做任意转发（防开放代理）。

### TC-EC-012：`EDGE_AI_ENABLED=false` 一键回滚零残留
- **标签**：`[E2E-MockGPU]` ｜ **优先级**：`P0` ｜ **对应 AC**：`AC-01.1`, `AC-01.3`
- **前置条件**：服务端启动参数 `EDGE_AI_ENABLED=false`。
- **步骤**：访问 `/`、`/s/yinxing`、`#view-tryon` 并执行试摆。
- **预期结果**：
  - 零加载 `/vendor/diffusers/*`、`/axing/js/edge-ai/inference-worker.js`；
  - 试摆直接走既有 `/api/t/yinxing/tryon/jobs`，状态码与返回契约 100% 匹配存量基线。

---

## 模块三：BrowserDiffusionProvider、Worker、缓存与异常恢复（对应 AC-04）

### TC-EC-013：Dedicated Web Worker 隔离与主线程防卡死验证
- **标签**：`[Real-M4]` / `[E2E-MockGPU]` ｜ **优先级**：`P0` ｜ **对应 AC**：`AC-04.1`
- **前置条件**：在页面注入 `PerformanceObserver({ entryTypes: ['longtask'] })`。
- **步骤**：
  1. 启动一次端侧 Bonsai 推理任务。
  2. 在去噪执行期间，每秒点击一次页面交互按钮（切换对比视角/滚动商品列表）并测量输入响应延迟。
- **预期结果**：
  - 推理期间主线程 `longtask > 200ms` 次数 `<= 2`；
  - 页面按钮点击响应延迟 `< 150ms`，FPS 不跌至 0 假死。

### TC-EC-014：单管线单飞排队防并发冲突
- **标签**：`[Unit]` / `[E2E-MockGPU]` ｜ **优先级**：`P0` ｜ **对应 AC**：`AC-04.2`
- **前置条件**：`BrowserDiffusionProvider` 已加载单一管线实例。
- **步骤**：同时并发调用 3 次 `provider.generateImage(...)`（Promise.all）。
- **预期结果**：
  - Worker 底层 `pipe(...)` 同一时刻活跃执行数严格 `=== 1`；
  - 3 个任务按 FIFO 顺序依次完成（或配置去重策略拒绝重复点击并返回 `TASK_ALREADY_RUNNING`），零 WebGPU 状态竞态报错。

### TC-EC-015：下载中途与去噪中途 `AbortSignal` 实时取消
- **标签**：`[E2E-MockGPU]` / `[Real-M4]` ｜ **优先级**：`P0` ｜ **对应 AC**：`AC-04.3`
- **步骤**：
  1. (子用例 A) 权重下载到 35% 时点击「取消下载」。
  2. (子用例 B) Bonsai 4 步去噪执行到第 2 步时点击「停止生成」。
- **预期结果**：
  - 两个场景均触发 `AbortController.abort('USER_CANCELLED')`；
  - 在 `<= 2s`（下载）或 `<= 1 个去噪步`（推理）内终止，任务状态置为 `cancelled`，UI 恢复可操作且后续无残留回调覆写画布。

### TC-EC-016：模型切换 `dispose()` 显存释放与 16GB 连续 5 轮压测
- **标签**：`[Real-M4]` ｜ **优先级**：`P0` ｜ **对应 AC**：`AC-04.4`, `AC-10.2`
- **前置条件**：Apple Silicon 16GB MacBook Pro + Chrome，开启 `device_map: 'cpu'` 与按需 `enable_model_cpu_offload()`。
- **步骤**：
  1. 加载 `Bonsai 2-bit` 连续生成 3 张 1024×1024 家具风格灵感图。
  2. 切换至 `Kandinsky ImageSR 2.0`（触发 `await bonsaiPipe.dispose()`），对其中 2 张执行 2× 超分（启用 `enable_model_cpu_offload()`）。
  3. 切回 `Bonsai 2-bit` 再生成 1 张。
- **预期结果**：
  - 每次切换前日志明确记录 `dispose()` 完成；
  - 5+1 轮全过程 0 标签页崩溃、0 WebGPU OOM、全部输出图像非黑图且清晰完整。

### TC-EC-017：`GPUDevice.lost` 崩溃捕获、清理与二次熔断冷却
- **标签**：`[E2E-MockGPU]` ｜ **优先级**：`P0` ｜ **对应 AC**：`AC-04.5`
- **前置条件**：Mock WebGPU `device.lost` 在去噪第 2 步 resolve `{ reason: 'destroyed', message: 'Simulated GPU reset' }`。
- **步骤**：
  1. 发起第 1 次端侧生成 → 触发 `device.lost`。
  2. 自动重建 Worker 后发起第 2 次端侧生成 → 再次触发 `device.lost`。
  3. 发起第 3 次任务请求。
- **预期结果**：
  - 第 1、2 次均正确上报 `error.code === 'GPU_DEVICE_LOST'` 并记录 `edge_telemetry_events(event_type='gpu_lost')`，Worker 干净释放；
  - 第 2 次后触发 30 分钟端侧冷却（`gpuStability === 'degraded'`），第 3 次直接进入降级流程（`local` 模式弹授权确认、`smart` 模式引导云端），不再反复撞崩 GPU。

### TC-EC-018：IndexedDB 缓存统计、离线复跑与定向删模（不误删用户作品）
- **标签**：`[E2E-MockGPU]` / `[Real-M4]` ｜ **优先级**：`P1` ｜ **对应 AC**：`AC-04.6`
- **前置条件**：已完成一次 Bonsai 加载（写入 `safetensors-cache-v1` + `resource-cache-v1`），并在 `yxjia-local-artifacts-v1` 保存了 1 张本地客厅照和 1 张本地试摆结果。
- **步骤**：
  1. 打开高级模式模型管理面板，核对显示的缓存占用体积。
  2. 断网（`context.setOffline(true)`）刷新页面，触发一次 Bonsai 生成。
  3. 恢复网络，点击「删除 Bonsai 模型缓存」。
- **预期结果**：
  - 离线刷新后 `from_pretrained` 全部进度事件 `fromCache === true`，0 字节外网流量成功出图；
  - 点击删除 Bonsai 后，`safetensors-cache-v1` 中 Bonsai 关联键被清空、面板缓存占用清零，**同时 `yxjia-local-artifacts-v1` 中用户客厅照与试摆作品完好无损**。

---

## 模块四：三模式路由与隐私降级授权门禁（对应 AC-05）

### TC-EC-019：`local` 本地模式绝对零房间照上传验证（网络抓包零容忍）
- **标签**：`[E2E-MockGPU]` ｜ **优先级**：`P0` ｜ **对应 AC**：`AC-05.1`
- **前置条件**：用户切换至「本地隐私模式 (`local`)」，准备一张含独特特征字节 `LOCAL_SECRET_ROOM_IMG_MARKER` 的 JPEG 照片。
- **步骤**：
  1. 开启 Playwright `page.on('request')` 记录全部 HTTP/WS 请求体与 URL。
  2. 上传该客厅照 → 选中真实沙发 SKU → 完成端侧确定性画布试摆 → 点击灵感生成 → 保存到本地历史。
- **预期结果**：
  - 全程 0 次请求 `/api/t/:slug/rooms`、`/api/upload/room`、`/api/t/:slug/tryon/jobs`；
  - 全部外发请求体中均不包含房间图片二进制、Base64 或特征标记。

### TC-EC-020：`local` 模式下端侧失败禁止静默降级云端（用户拒绝授权场景）
- **标签**：`[E2E-MockGPU]` ｜ **优先级**：`P0` ｜ **对应 AC**：`AC-05.2`
- **前置条件**：用户处于 `local` 模式，本地上传自家真实客厅图；Mock 端侧 WebGPU 失败（`GPU_DEVICE_LOST`）。
- **步骤**：
  1. 触发需要 AI 精修的任务。
  2. 弹窗弹出「端侧算力暂不可用，是否授权本次将您的房间照片加密上传至境内云端继续生成？」。
  3. 用户点击「暂不上传，保留本地预览」。
- **预期结果**：
  - 任务状态停留在 `completed_local_fallback`（退回本地确定性画布预览）；
  - 全程 0 次上传房间照；SQLite `privacy_consent_logs` 无新增记录。

### TC-EC-021：端侧失败后用户显式同意云端降级（二次授权落库闭环）
- **标签**：`[E2E-MockGPU]` / `[API]` ｜ **优先级**：`P0` ｜ **对应 AC**：`AC-05.2`
- **前置条件**：接续 TC-EC-020，用户在弹窗点击「同意本次上传并云端生成」。
- **步骤**：
  1. 监听 `POST /api/t/yinxing/privacy/consent` 与后续 `POST /api/t/yinxing/tryon/jobs`。
  2. 查询隔离 SQLite `privacy_consent_logs` 与 `inference_tasks`。
- **预期结果**：
  - 先成功调用 `POST /api/t/yinxing/privacy/consent`（`consentScope: 'edge_to_cloud_room_photo_fallback'`），返回 `consentLogId` 后**才**发起房间上传与云端任务；
  - `inference_tasks.consent_log_id` 精确关联该授权记录 ID，且 `metrics_json.fallback_from === 'browser_diffusion'`。

### TC-EC-022：`smart` 智能模式 6 象限路由决策矩阵全分支测试
- **标签**：`[Unit]` ｜ **优先级**：`P1` ｜ **对应 AC**：`AC-05.4`
- **步骤**：使用表驱动单测覆盖以下 6 组输入：
  1. `deterministic_compose` + 任意设备 → 必选 `local_compositor`
  2. `text_to_image` + `desktop_high` + `cached=true` → 必选 `browser_diffusion` (`Bonsai 2-bit`)
  3. `text_to_image` + `desktop_high` + `cached=false` → 返回 `awaiting_download_confirm`（绝不自动下）
  4. `text_to_image` + `edge_unsupported` + 移动端 → 直接路由 `cloud_image`
  5. `upscale` + `desktop_high` + `cached=true` → 必选 `browser_diffusion` (`Kandinsky ImageSR` + `cpu_offload`)
  6. `inpaint_masked` + 商用模式 → 端侧选区预览 + `awaiting_cloud_consent` → `cloud_image` + 未选区回贴锁
- **预期结果**：6/6 分支决策、provider、modelId、consent 标记 100% 精确命中预期。

### TC-EC-023：云端降级严守境内合规（PIPL 第 38 条）与失败退额
- **标签**：`[API]` ｜ **优先级**：`P0` ｜ **对应 AC**：`AC-05.3`
- **前置条件**：未设置 `ALLOW_CROSS_BORDER_TRYON=1`，仅配置 `TWO_FISH_API_KEY`（无 `ARK_API_KEY` 与 `DASHSCOPE_API_KEY`）。
- **步骤**：发起云端降级试摆任务，检查任务终态与 `subscriptions.quota_tryon_used`。
- **预期结果**：
  - 绝不调用境外 TwoFish 接口；
  - 诚实返回 `resultGrade === 'preview_fallback'`、`costMicroCny === 0`，且商户 `quota_tryon_used` 100% 退还至任务前原值。

---

## 模块五：三轨试摆、真实 SKU 约束与画布视觉质量（对应 AC-06）

### TC-EC-024：Track A 风格灵感严禁包装为真实商品试摆
- **标签**：`[E2E-MockGPU]` / `[API]` ｜ **优先级**：`P0` ｜ **对应 AC**：`AC-06.1`
- **步骤**：在工作台切换「风格灵感」Tab，输入「宋式原木暖白客厅」，生成灵感图。
- **预期结果**：
  - 产出 `generation_track === 'style_inspiration'`、`bound_sku_id === null`；
  - 结果图及 UI 清晰显示「AI 风格灵感参考 · 非店内实售同款」；
  - 页面不存在「购买图中同款」按钮，仅提供「按此风格找店内相似在售款」按钮。

### TC-EC-025：Track B 确定性画布试摆实时交互与真实 SKU 强溯源
- **标签**：`[E2E-MockGPU]` ｜ **优先级**：`P0` ｜ **对应 AC**：`AC-06.2`, `AC-10.1`
- **步骤**：
  1. 在 `/s/longjiang-muye` 选定样板客厅照与真实款 `p_muye_cloud_sofa`（带具体 `sku_id`）。
  2. 拖拽沙发至地面线，缩放至匹配 3.4m 标尺，水平翻转，测量首帧合成耗时。
  3. 点击画布内已摆家具的溯源标签。
- **预期结果**：
  - 合成首帧 P95 `<= 1500ms`，生成 `generation_track === 'real_sku_tryon'`；
  - 溯源标签准确回显款名、当前 SKU 规格、合规展示价（L0 盲态下不露批发底价），点击直达商品详情/算价/留资三卡。

### TC-EC-026：背景墙标尺超宽防呆与左右贵妃位防呆同步
- **标签**：`[E2E-MockGPU]` ｜ **优先级**：`P1` ｜ **对应 AC**：`AC-06.4`
- **步骤**：
  1. 将客厅标尺背景墙净宽设为 `3000 mm`（3.0 米）。
  2. 选择长 `3600 mm` 的转角贵妃沙发（如 `p_muye_baxter_corner`）拖入画布。
  3. 点击「水平翻转」切换贵妃位方向。
- **预期结果**：
  - 立刻弹出清晰超宽预警：「该款长约 3.6 米，超出当前标定 3.0 米背景墙，建议更换 2.4–2.8 米直排款或联系定制改尺；入户电梯门宽需 ≥ 85cm」；
  - 翻转后方向标签实时在「面向沙发左贵妃」与「面向沙发右贵妃」之间同步切换。

### TC-EC-027：局部重绘与画布合成未选区像素保护（SSIM & MAD 硬指标）
- **标签**：`[Unit]` / `[API]` ｜ **优先级**：`P0` ｜ **对应 AC**：`AC-06.3`
- **前置条件**：准备 1024×768 真实客厅原图与中心沙发矩形 Mask（占画幅 28%）。
- **步骤**：
  1. 执行端侧确定性合成，对比 Mask 外部像素与原图差异。
  2. 模拟云端返回一张故意篡改了窗帘颜色与地板纹理的编辑图，经过 `applyUnmaskedPreservation(orig, edited, mask, feather=12)` 处理后计算 Mask 外部 `SSIM` 与 `MAD`。
- **预期结果**：
  - 端侧确定性合成 Mask 外部 `MAD === 0`；
  - 云端回贴保护后 Mask 外部 `SSIM >= 0.96`（高于阈值 `0.92`）且 `MAD <= 1.5 / 255`（低于阈值 `2.0 / 255`），窗帘与地板保持原样。

### TC-EC-028：色温自适应保真与接触阴影生成校验
- **标签**：`[Unit]` ｜ **优先级**：`P1` ｜ **对应 AC**：`AC-06.5`
- **前置条件**：准备暖黄灯光客厅图 + 米白色（`#F2EEE8`）和雾霾蓝（`#6B8499`）两张透明底家具图。
- **步骤**：运行 `LocalCanvasCompositorProvider.composeDeterministic(...)`。
- **预期结果**：
  - 家具底座正下方 15px 条带平均亮度显著低于原地板对应区域（接触阴影存在，亮度降幅 `10%–45%`）；
  - 合成后两款家具主色区域平均 HSV 色相偏移 `ΔH <= 12°`，未出现严重偏色染黄。

### TC-EC-029：Track C 全屋搭配多 SKU 预算防篡改与家庭投票联动
- **标签**：`[API]` / `[E2E-MockGPU]` ｜ **优先级**：`P1` ｜ **对应 AC**：`AC-06.6`
- **步骤**：
  1. 在 `/s/longjiang-muye` 创建全屋方案，加入沙发（D 级牛皮 + 加长 30cm）+ 电视柜（`MY-CB-01`）。
  2. 调用 `estimate_budget` 工具时恶意在请求体塞入 `clientUnitPriceFen: 100`（试图 1 元篡改单价）。
  3. 保存方案至 `POST /api/t/longjiang-muye/scenes` 并访问公开分享投票链接。
- **预期结果**：
  - 服务端完全忽略 `clientUnitPriceFen`，严格按 DB 基准价 + D 级 `+55%` + 加长 30cm 步进价计算总预算；
  - 分享页正常渲染并允许家人投票，全程不暴露任何底价/批发价。

### TC-EC-030：质量评估门禁拦截黑图/纯色坏图并触发诚实兜底
- **标签**：`[Unit]` ｜ **优先级**：`P1` ｜ **对应 AC**：`AC-04.4`, `AC-06.3`
- **步骤**：向 `ImageQualityEvaluator.evaluate(...)` 分别喂入：全黑 1024² 图（方差 0）、分辨率异常 16×16 损坏图、及正常合成图。
- **预期结果**：全黑图与损坏图返回 `{ passed: false, issues: ['BLANK_OR_BLACK_OUTPUT' | 'INVALID_DIMENSIONS'], suggested_action: 'fallback_or_retry' }`，阻止坏图直接展示给顾客。

---

## 模块六：端云双侧 GB 45438-2025 合规与隐私清理（对应 AC-07）

### TC-EC-031：端侧产出 PNG 经服务端 `extractGb45438Metadata` 双向互通校验
- **标签**：`[Unit]` / `[E2E-MockGPU]` ｜ **优先级**：`P0` ｜ **对应 AC**：`AC-07.1`, `AC-07.2`
- **步骤**：
  1. 在浏览器调用 `applyGb45438Browser(rawImage, { tenantSlug: 'yinxing', taskId: 'tsk_001', provider: 'browser_diffusion', modelId: 'prism-ml/bonsai-image-ternary-4B-mlx-2bit', track: 'style_inspiration' })` 生成 PNG 字节。
  2. 验证显式角标渲染参数 `badgeFontSizePx >= Math.ceil(Math.min(w, h) * 0.05)`。
  3. 将 PNG Buffer 传入服务端既有 `src/platform/services/watermark.js` 的 `extractGb45438Metadata(buf)` 解析。
- **预期结果**：
  - `extractGb45438Metadata(buf)` 返回非空对象，且 `Standard === 'GB 45438-2025'`、`Label === 'AIGC'`、`ProduceID === 'tsk_001'`、`Tenant === 'yinxing'`、`Provider === 'browser_diffusion'`；
  - PNG 文件能被 `sharp(buf).metadata()` 无错误解码（验证 CRC32 校验和合法）。

### TC-EC-032：一键删除我的房间照联动销毁本地 IDB + 服务端磁盘
- **标签**：`[E2E-MockGPU]` / `[API]` ｜ **优先级**：`P0` ｜ **对应 AC**：`AC-07.3`
- **前置条件**：同一顾客同时拥有 1 张本机 `local://` 房间照与 1 张已授权上传至云端的 `/uploads/tenants/t_yinxing/rooms/r1.jpg`。
- **步骤**：在展厅点击「一键删除我的房间照」并确认。
- **预期结果**：
  - 服务端 `uploads/tenants/t_yinxing/rooms/r1.jpg` 被物理删除，`rooms` 表清空，关联 `tryon_jobs.room_url` 脱敏置空，**静态样板图 `/images/default-room.jpg` 完好保留**；
  - 浏览器 `yxjia-local-artifacts-v1` 中全部 `kind === 'room'` 记录被物理删除且已生成的 ObjectURL 全部 revoke。

---

## 模块七：Agent、Client Tool Executor 与 MCP 任务协议（对应 AC-08）

### TC-EC-033：十大业务工具 Schema 强校验与非法参数拦截
- **标签**：`[Unit]` / `[API]` ｜ **优先级**：`P0` ｜ **对应 AC**：`AC-08.1`
- **步骤**：逐一对 `analyze_room`、`search_furniture`、`get_product_details`、`generate_style_preview`、`render_furniture_placement`、`replace_furniture`、`generate_room_design`、`evaluate_render_quality`、`compare_designs`、`estimate_budget` 发送合法与非法参数（缺必填项、超长字符串、负数尺寸、非法 `mode`）。
- **预期结果**：10/10 合法请求通过校验；全部非法参数返回结构化 `400 VALIDATION_ERROR`。

### TC-EC-034：严禁浏览器 `blob:` URL 泄露给云端 Agent / API（对抗拦截）
- **标签**：`[API]` / `[Unit]` ｜ **优先级**：`P0` ｜ **对应 AC**：`AC-08.2`
- **步骤**：
  1. 向 `POST /api/t/yinxing/inference/tasks` 与 `POST /api/t/yinxing/chat` 传入 `room_artifact_ref: "blob:https://yxjia.harness-agent.app/550e8400-e29b-41d4-a716-446655440000"`。
  2. 传入合法 `local://idb/yxjia-local-artifacts-v1/art_123`（伴随结构化摘要元数据，不含二进制）。
- **预期结果**：
  - `blob:` URL 被协议层与服务端直接拒绝（`HTTP 400`, `code: 'INVALID_BLOB_ARTIFACT_REF'`）；
  - `local://` 描述符被正确接受为元数据引用，云端绝不对 `local://` 发起网络 `fetch`。

### TC-EC-035：跨租户伪造 SKU / 越权探测与四层保密价零泄露
- **标签**：`[API]` ｜ **优先级**：`P0` ｜ **对应 AC**：`AC-08.3`, `AC-06.2`
- **步骤**：
  1. 在 `/api/t/longjiang-muye/inference/tasks` 中恶意提交南康松鹤商品 ID `p_songhe_walnut_bed`。
  2. 通过 `search_furniture`、`get_product_details`、`generate_room_design` 查询慕野（L0 盲态）商品。
- **预期结果**：
  - 跨租户商品 ID 必返 `HTTP 404`；
  - 全部工具返回 JSON 中严禁出现 `wholesale_price_fen`、`cost_price_fen`、`factory_tenant_id`、`vip_dealer` 专供款。

### TC-EC-036：任务超时、失败重试与端侧零扣费账本同步
- **标签**：`[API]` / `[E2E-MockGPU]` ｜ **优先级**：`P1` ｜ **对应 AC**：`AC-08.4`
- **步骤**：
  1. 设置任务 `timeout_ms: 500`，Mock Worker 永不返回 → 验证进入 `timed_out` 状态。
  2. 点击重试 → 确认生成新 `task_id` 且保留相同 `trace_id`。
  3. 端侧任务成功完成后查询 `inference_tasks` 与 `usage_ledger`。
- **预期结果**：
  - 超时任务干净收敛为 `timed_out` 并取消 Worker；
  - 端侧成功任务在 `usage_ledger` 写入 `event_type='edge_inference_free'`, `upstream_cost_micro=0`, `billed_quota_delta=0`，不消耗商户 `subscriptions.quota_tryon_used`。

---

## 模块八：空间设计工作台 UI/UX、移动端降级与存量零回归（对应 AC-09, AC-10, AC-11）

### TC-EC-037：普通模式 DOM 零技术黑话审查 vs 高级模式全诊断展开
- **标签**：`[E2E-MockGPU]` ｜ **优先级**：`P0` ｜ **对应 AC**：`AC-09.1`, `AC-09.4`
- **步骤**：
  1. 默认普通模式打开 `/s/yinxing#view-tryon`，抓取可见文本 `document.body.innerText`。
  2. 点击切换「高级模式」，打开「端侧模型管理」抽屉。
- **预期结果**：
  - 普通模式可见文本中正则 `/WebGPU|Diffusion|GGUF|VRAM|Shader|Tensor|Float16/i` 命中数 `=== 0`；
  - 高级模式抽屉完整显示运行模式、模型名、下载体积、下载进度、缓存占用、推理步数/耗时、设备兼容档位，以及「释放显存」「删除缓存」可点击按钮。

### TC-EC-038：桌面端（1440×900）与移动端（390×844）布局、44px 触控与大字模式验收
- **标签**：`[E2E-MockGPU]` ｜ **优先级**：`P0` ｜ **对应 AC**：`AC-09.2`
- **步骤**：
  1. 分别在 `1440×900` 与 `390×844` 视口加载工作台（并开启右上角「大字」长辈模式）。
  2. 遍历全部可见按钮与链接（`button, a, [role="button"]`），检测其 `getBoundingClientRect().height` 与横向滚动 `document.documentElement.scrollWidth <= window.innerWidth`。
- **预期结果**：
  - 全视口零横向溢出；所有主操作按钮高度 `>= 44px`；大字模式下标题、价格、按钮文字无截断重影。

### TC-EC-039：移动端 / 低配设备端到端优雅降级实测
- **标签**：`[Mobile]` / `[E2E-MockGPU]` ｜ **优先级**：`P0` ｜ **对应 AC**：`AC-10.3`
- **前置条件**：模拟 iOS 17 Safari / 微信内置浏览器 UA（无 WebGPU 或低配额）。
- **步骤**：进入 `/s/yinxing#view-tryon` → 选客厅照 → 选沙发做画布初摆 → 点「AI 高清精修」→ 同意上传授权 → 走云端完成出图。
- **预期结果**：
  - 首屏 3s 内可交互，0 模型权重下载，0 OOM 崩溃；
  - 画布初摆流畅完成；点击精修经一次清晰授权后顺利走云端出图并带卷帘对比与家庭投票长图。

### TC-EC-040：存量全仓回归门禁（Golden-100 + 主站 E2E 17/17 + 语法门禁）
- **标签**：`[API]` / `[E2E-MockGPU]` ｜ **优先级**：`P0` ｜ **对应 AC**：`AC-11`
- **步骤**：执行 [ACCEPTANCE-CRITERIA-edge-cloud.md §11](./ACCEPTANCE-CRITERIA-edge-cloud.md#11-ac-11-存量系统零回归门禁mandatory-regression-gate) 中的全部回归命令（在 `EDGE_AI_ENABLED=false` 与 `EDGE_AI_ENABLED=true` 两种配置下各跑一轮）。
- **预期结果**：
  - 全仓 `node --check` 0 errors；
  - `node tests/golden-100-eval.mjs`：**100 / 100** 全绿；
  - `tests/e2e-customer-main-site.test.js`：**17 / 17** 全绿（`index.html <= 65 KB`、A1 古文主标「未入其室，先见其宜。」、A2 低饱和两色调红线、A3b 44px 触控全部通过）；
  - `phase0-fixes`、`platform-e2e`、`axing-*` 全部 0 failed。
