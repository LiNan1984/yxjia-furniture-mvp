# 基于 SPEC 的验收标准文档（Acceptance Criteria）

> **关联规格**：[SPEC-edge-cloud-furniture-agent.md](./SPEC-edge-cloud-furniture-agent.md)（`SPEC-YXJIA-EDGE-CLOUD-001 v1.0.0`）  
> **配套文档**：[TEST-CASES-edge-cloud.md](./TEST-CASES-edge-cloud.md) ｜ [GOLDEN-DATASET-edge-cloud.md](./GOLDEN-DATASET-edge-cloud.md)  
> **版本**：`v1.0.0` ｜ **日期**：2026-12-17

---

## 0. 验收分级与发布门禁规则

| 级别 | 标识 | 含义与发布阻断规则 |
|---|---|---|
| **阻断级** | `P0` | 安全、隐私、商用授权、诚实标识、国标合规、数据隔离与存量零回归红线；**必须 100% 通过**，任意 1 条失败即一票否决（No-Go）。 |
| **核心级** | `P1` | 端云协同核心功能、WebGPU Worker 生命周期、真实 SKU 约束、Agent 工具闭环与性能基线；**通过率必须 ≥ 95%**，且遗留项必须具备可落地的降级兜底方案。 |
| **优化级** | `P2` | 进阶体验优化、高级模式诊断细项与多套对比增强；允许记录进后续迭代清单，但不得引入 P0/P1 退化。 |

> **反造假验收铁律（Zero-Fake Rule）**：禁止用静态占位图、模拟 `setTimeout` 进度条或硬编码 mock 结果冒充真实端侧 WebGPU 推理；所有验收项必须提供可复现的自动化断言报告、网络抓包记录（HAR / Playwright `page.on('request')`）、SQLite 数据库终态快照或实机录制证据。

---

## 1. AC-01 架构解耦、自托管与 Feature Flag 一键回滚

| 验收 ID | 级别 | 关联 SPEC | 验收条件与量化标准 | 验证方式 |
|---|---|---|---|---|
| **AC-01.1** | `P0` | §0.1, §2.2, §8.2 | 当 `EDGE_AI_ENABLED=false` 时，首页 `/`、`/axing`、`/s/:slug` 行为与基线 `e5e7359` 100% 一致，浏览器端**零请求** `/vendor/diffusers/*` 及外部 Hugging Face/CDN 资源。 | Playwright 拦截网络请求断言 `diffusersRequests === 0` + 存量回归全绿 |
| **AC-01.2** | `P0` | §3.1, §4.1 | `@huggingface/diffusers` 严格通过 `package.json` 精确版本锁（`0.0.1-preview.2`）构建或自托管于 `/vendor/diffusers/`；业务代码（`src/axing/js/*.js`）严禁直接 `import '@huggingface/diffusers'`，仅允许通过 `BrowserDiffusionProvider` 访问。 | 静态代码检查脚本（grep/AST 校验）+ 离线断外网环境加载 `/vendor/diffusers/` HTTP 200 |
| **AC-01.3** | `P0` | §8.2 | 生产演练一键关闭 `EDGE_AI_ENABLED=false`（或租户级关闭 `privacy_config_json.edgeAi.enabled=false`），**60 秒内**无须发版即可全部流量无损切回既有云端 `tryon-router.js`，进行中任务平滑降级不白屏。 | 集成回滚演练脚本验证 |
| **AC-01.4** | `P1` | §4.1, §4.2 | 统一 `ImageInferenceProvider` 契约被 `BrowserDiffusionProvider`、`LocalCanvasCompositorProvider`、`CloudImageProvider` 三类执行器完整实现；对不支持的能力（如 Bonsai 的 `inpaint_masked`、`image_edit`），`getCapabilities()` 必须明确返回 `false`，调用时抛标准结构化错误 `CAPABILITY_NOT_SUPPORTED`，禁止返回伪造图像。 | 单元测试套件覆盖全部 6 类 `ImageCapability` |

---

## 2. AC-02 设备能力检测与真实 WebGPU Probe

| 验收 ID | 级别 | 关联 SPEC | 验收条件与量化标准 | 验证方式 |
|---|---|---|---|---|
| **AC-02.1** | `P0` | §4.3 | `DeviceCapabilityDetector` 在不支持 WebGPU 的环境（旧浏览器、非 HTTPS 源、微信内置 WebView、无 GPU Adapter）**50ms 内**无异常返回 `{ webgpuAvailable: false, tier: 'edge_unsupported' }`，绝不抛未捕获异常阻塞页面渲染。 | Playwright 注入 `navigator.gpu = undefined` & 非安全上下文测试 |
| **AC-02.2** | `P0` | §4.3 | 严禁仅通过 `adapterInfo.vendor` / 字符串正则决定设备档位；必须在 Dedicated Web Worker 中执行真实 WGSL 微算子计算 Probe（矩阵计算 + 32MB Buffer 分配回读 + 精度误差 `< 1e-3`），耗时 `< 1000ms` 并将结果写入 `sessionStorage` 避免重复探测。 | 实机（M4 16GB Chrome）单测 + 注入伪造高配 UA 但 Probe 失败场景验证 |
| **AC-02.3** | `P1` | §4.3 | 完整采集并上报 `maxBufferSize`、`maxStorageBufferBindingSize`、`shader-f16`、`subgroups`、`storageQuotaBytes`、`storageUsageBytes`、`probeLatencyMs`；当剩余存储空间 `< 目标模型下载体积 × 1.35` 时，前置拦截下载并给出具体剩余空间提示（单位 GB）。 | 模拟 `navigator.storage.estimate` 低配额单测 |
| **AC-02.4** | `P0` | §3.1, §4.3 | 在下载任意 GB 级模型权重前，必须先调用 `DiffusionPipeline.checkAvailability(modelId)`（或 `ModularPipeline.checkAvailability`）；当 `{ ok: false, reason }` 时，界面展示可读中文原因且**零下载权重字节**。 | 拦截 `checkAvailability` 返回 `{ ok: false }` 断言零重量级 Range 请求 |

---

## 3. AC-03 模型注册表、商用授权红线与零默认大下载

| 验收 ID | 级别 | 关联 SPEC | 验收条件与量化标准 | 验证方式 |
|---|---|---|---|---|
| **AC-03.1** | `P0` | §0.1, §3.2 | **商用授权硬锁**：在 `NODE_ENV=production` 或 `commercialOnly: true` 模式下，`ModelRegistry` 仅允许启用商业无门槛模型（`prism-ml/bonsai-image-ternary-4B-mlx-2bit`、`prism-ml/bonsai-image-binary-4B-mlx-1bit`、`kandinskylab/Kandinsky-ImageSR-2.0-GGUF`）；请求加载 `unsloth/Qwen-Image-2.1-Turbo-GGUF`、`carlofkl/DreamLite-mobile`、`ideogram-ai/Ideogram-4.6-dev-nf4` 必须被硬拒绝（错误码 `MODEL_LICENSE_BLOCKED`）。 | 自动化单测 + 生产环境变量启动接口断言 |
| **AC-03.2** | `P0` | §3.2, §8.2 | `unsloth/flux-3-image-klein-GGUF` 在 `EDGE_ALLOW_FLUX3_COMMERCIAL=false`（默认）时禁止启用；开启时必须同步校验内容过滤开关与 GB 45438 AI 标识开关均为 `true`，否则拒绝注册。 | 配置校验单测 |
| **AC-03.3** | `P0` | §3.1, §4.4 | **禁止默认自动下载大模型**：用户打开页面、浏览商品或切换工作台时，未点击明确「下载模型」确认按钮前，浏览器发起的模型权重下载量必须为 **0 bytes**。 | Playwright 监控首次进页全流程网络字节统计 |
| **AC-03.4** | `P0` | §3.1 (`AGENTS.md` Rule 6) | 全仓代码、构建产物、`localStorage`、`sessionStorage`、Cookie 与服务端日志中**严禁硬编码或持久化任何 Hugging Face Token**；若实验模式传入用户运行时 Token，仅保存在内存变量并仅发往官方 `https://huggingface.co`，绝不发往第三方镜像域。 | 静态扫描 + 网络拦截头校验 |
| **AC-03.5** | `P1` | §3.1, §4.5 | 当配置 `hubMirrorBaseUrl` / `kernelMirrorBaseUrl` 时，Worker `fetch` 包装层仅将白名单 Apache-2.0/MIT 模型与 65 个固定 revision 的 `webgpu-kernels` 重写至指定镜像，且支持 HTTP `Range`（`206 Partial Content`）与 `CORS`；镜像异常时给出清晰网络报错并可回退云端。 | 本地 mock Range HTTP 服务器集成测试 |

---

## 4. AC-04 端侧推理生命周期、Worker 隔离、缓存与异常恢复

| 验收 ID | 级别 | 关联 SPEC | 验收条件与量化标准 | 验证方式 |
|---|---|---|---|---|
| **AC-04.1** | `P0` | §3.1, §4.1 | `BrowserDiffusionProvider` 全程运行于 Dedicated Web Worker 中；端侧推理期间主线程长任务（Long Task > 200ms）次数 ≤ 2 次，UI 按钮（如「取消生成」）响应延迟 `< 150ms`，页面无假死。 | Chrome DevTools Performance Trace / Playwright `PerformanceObserver('longtask')` 实测 |
| **AC-04.2** | `P0` | §3.1 (`AGENTS.md` Rule 4) | 同一 pipeline 实例严格执行单飞队列（`concurrency === 1`）；连续快速点击 3 次生成不会引发并发 WebGPU 状态破坏，后续请求按序排队或由去重门禁防抖。 | 并发压测单测 + Playwright 连续点击 E2E |
| **AC-04.3** | `P0` | §3.1, §4.4 | **可取消性**：在模型下载阶段与去噪 `denoise` 任意中间步点击「停止/取消」，通过 `AbortSignal` 在 **≤ 1 个去噪步（或下载分片 ≤ 2s）** 内终止执行，任务状态准确更新为 `cancelled`，无悬空回调覆盖 UI。 | Playwright E2E + Worker 单元测试 |
| **AC-04.4** | `P0` | §3.1, §4.5 | **显存释放与切换**：从 `Bonsai` 切换至 `Kandinsky ImageSR` 或点击「释放显存」时，必须先 `await pipe.dispose()` 确认释放完成再加载新模型；Apple Silicon 16GB 连续切换并生成 5 轮不发生浏览器标签页崩溃（OOM）。 | 实机（Apple Silicon 16GB Chrome）5 轮稳定性测试 |
| **AC-04.5** | `P0` | §4.3, §4.4 | **`GPUDevice.lost` 恢复**：模拟或触发 WebGPU `device.lost` 后，Worker 立即捕获并清理残余管线引用，向主线程回报结构化错误 `GPU_DEVICE_LOST`，不留僵尸 Worker；当单会话连续丢失 ≥ 2 次时自动进入 30 分钟冷却期并引导降级。 | 注入 mock `device.lost` Promise 拒绝验证 |
| **AC-04.6** | `P1` | §3.1, §4.5 | **精准缓存管理**：`ModelCacheManager` 能准确读取 `safetensors-cache-v1`、`gguf-cache-v1`、`resource-cache-v1` 实际占用大小；点击删除单个模型仅清除该模型键值，**不误删** `yxjia-local-artifacts-v1` 中的用户本地房间图与作品；断网刷新页面后，已缓存模型加载时 `fromCache === true` 且无需外网权重下载即可推理。 | Playwright 离线模式（`context.setOffline(true)`）实测 + IDB 快照校验 |

---

## 5. AC-05 三模式动态路由与隐私降级授权门禁

| 验收 ID | 级别 | 关联 SPEC | 验收条件与量化标准 | 验证方式 |
|---|---|---|---|---|
| **AC-05.1** | `P0` | §4.4 | **`local` 模式绝对零上传铁律**：在 `local` 模式下上传自家客厅照并完成确定性试摆或端侧生成，监听全页面所有 `fetch`/`XHR`/`sendBeacon`/WebSocket 请求，**严禁出现任何包含房间图片二进制、Base64、或向 `/api/t/:slug/rooms` / `/api/upload/room` / `/api/t/:slug/tryon/jobs` 上传房间文件的请求**。 | Playwright 网络全量监听断言（0 bytes 房间图外发） |
| **AC-05.2** | `P0` | §4.4, §8.2 | **端侧失败降级显式授权门禁**：当 `local` 或 `smart` 模式下端侧推理失败/设备不支持且需要上传用户原始房间照片至云端继续时，**必须暂停并弹出二次授权对话框**；用户点击「拒绝」→ 任务停留在本地确定性预览且零上传；用户点击「同意本次上传并云端生成」→ 调用 `POST /api/t/:slug/privacy/consent`（`consentScope: 'edge_to_cloud_room_photo_fallback'`）成功写入 `privacy_consent_logs` 后才发起云端上传。 | Playwright E2E + SQLite `privacy_consent_logs` 终态查询 |
| **AC-05.3** | `P0` | §1.1, §4.4 | **云端降级境内合规铁律**：中国境内租户走 `CloudImageProvider` 时仅允许命中 `ark_seedream` → `dashscope_bailian`；默认 `ALLOW_CROSS_BORDER_TRYON` 未开启时绝不调用境外 `twofish`；上游全部不可用时退还 100% 预扣配额并诚实标注 `preview_fallback`。 | 服务端集成测试 + `subscriptions.quota_tryon_used` 核对 |
| **AC-05.4** | `P1` | §4.4 | **`smart` 模式路由准确性**：覆盖全部 6 种组合（高配已缓存 / 高配未缓存 / 低配无 WebGPU / 断网已缓存 / 断网未缓存 / 移动端），路由决策与 §4.4 状态机 100% 一致，且 `metrics.fallback_from` 与决策原因可追溯。 | 路由决策表驱动单元测试（100% 分支覆盖） |

---

## 6. AC-06 三轨试摆诚实隔离与真实 SKU 空间约束

| 验收 ID | 级别 | 关联 SPEC | 验收条件与量化标准 | 验证方式 |
|---|---|---|---|---|
| **AC-06.1** | `P0` | §5.1 | **反冒充硬隔离**：Track A（`style_inspiration`）输出图必须携带 `AI 风格灵感参考 · 非店内实售同款` 标签，DTO 中 `bound_sku_id` 必须为 `null`，UI **严禁渲染「立即购买该图中同款」按钮**（仅允许「找店内相似在售款」）。 | E2E DOM 断言 + API 契约断言 |
| **AC-06.2** | `P0` | §5.1, §5.2 | **Track B 真实 SKU 可追溯性**：每张 `real_sku_tryon` 结果必须强关联本租户在售 `product_id`（及可选 `sku_id`），点击结果中商品标签可直接跳转对应真实商品详情、非标算价器及成交三卡；跨租户 `product_id` 或已下架/`vip_dealer` 商品必返 `404/403`。 | API 安全测试 + Playwright E2E |
| **AC-06.3** | `P0` | §5.2 | **未选区像素保护**：局部重绘 (`replace_furniture`) 与画布合成完成后，计算 Mask 外部区域与原客厅图的相似度与像素差：端侧画布合成未选区 `MAD === 0`；云端精修回贴后未选区 `SSIM >= 0.92` 且 `MAD <= 2.0 / 255`。 | Node `sharp` 像素级自动化校验脚本 |
| **AC-06.4** | `P1` | §5.2 | **尺寸与比例防呆**：房间标尺标定为 `3000mm` 背景墙，选择 `length_mm = 3600` 的大转角沙发时，画布自动触发明确超宽警示文案（含实际尺寸与建议墙宽/85cm 电梯门提示）；水平镜像转角沙发时同步更新「面向沙发左/右贵妃位」确认文案。 | Playwright E2E + Golden-60 用例验证 |
| **AC-06.5** | `P1` | §5.2 | **色温保真与接触阴影**：`LocalCanvasCompositorProvider` 合成输出必须具备真实接地阴影层（底座下方暗度梯度可测），且色温自适应微调后家具主色 HSV 色相漂移 `ΔH <= 12°`（防止白沙发染黄/蓝沙发变绿）。 | 图像处理单测（标准测试图自动化度量） |
| **AC-06.6** | `P1` | §5.1, §6.1 | **Track C 全屋设计预算真实性**：全屋方案中每件家具必须来自当前租户真实在售库，总预算由服务端 `POST /api/t/:slug/price-calc` 权威核算，篡改客户端提交单价不影响服务端返回总价；支持一键保存至 `scenes` 表并生成家庭群投票分享页。 | API 篡改对抗测试 + E2E |

---

## 7. AC-07 GB 45438-2025 端云双侧合规与隐私清理

| 验收 ID | 级别 | 关联 SPEC | 验收条件与量化标准 | 验证方式 |
|---|---|---|---|---|
| **AC-07.1** | `P0` | §0.1, §5.3 | **端侧显式标识达标**：浏览器端生成并导出的所有 AI 图像（Track A 灵感图、Track B 端侧合成/超分图），右下角显式标识字高 `>= max(18px, ceil(shortSide * 0.05))`，高对比深底白字清晰可读。 | Canvas 渲染单测 + 视觉像素检查 |
| **AC-07.2** | `P0` | §5.3 | **端侧隐式元数据互通**：浏览器端 `gb45438-browser.js` 导出的 PNG 二进制流，交由服务端既有 `extractGb45438Metadata(buf)` 解析必须 100% 成功，且包含 `Standard === "GB 45438-2025"`、`Label === "AIGC"`、`ProduceID === taskId`、`Tenant === tenantSlug`、`Provider`、`Model`、`Track`。 | 端云同构跨模块自动化测试 |
| **AC-07.3** | `P0` | §6.3 | **一键销毁本地与云端房间照**：用户点击「一键删除我的房间照」时，不仅调用既有 `DELETE /api/t/:slug/privacy/my-rooms` 物理删除服务端文件，还同步清空浏览器 `yxjia-local-artifacts-v1` 中该用户的全部 `room` 类别 Local Artifact 并调用 `URL.revokeObjectURL`；删除后无法再恢复预览。 | Playwright E2E + IDB 校验 + 服务端磁盘校验 |

---

## 8. AC-08 Agent、Client Tool Executor 与 MCP 任务协议

| 验收 ID | 级别 | 关联 SPEC | 验收条件与量化标准 | 验证方式 |
|---|---|---|---|---|
| **AC-08.1** | `P0` | §6.1, §6.2 | 10 个标准业务工具（`analyze_room` 至 `estimate_budget`）全部具备 Zod/JSON Schema 强校验，入参非法返回 `400` 清晰错误；任务对象严格包含规范规定的全部 13 个核心字段（`task_id` 至 `trace_id`）。 | Schema 契约测试套件 |
| **AC-08.2** | `P0` | §6.3 | **禁止 `blob:` URL 外泄至云端**：协议层与服务端中间件强拦截任何包含 `blob:` 前缀的 `artifact_ref` 或 `roomUrl` 字段（服务端返 `400 INVALID_ARTIFACT_REF`）；云端 Agent 上下文仅接收脱敏结构化元数据，绝不尝试 `fetch('blob:...')`。 | 契约单测 + 对抗注入测试 |
| **AC-08.3** | `P0` | §6.1, §1.1 | 所有新增 Agent 工具继续受四层保密价裁剪（`formatProductForViewer`）与 `evaluateSafetyGuardrails` 硬保护：L0 盲态下严禁泄露 `wholesale_price_fen`/`cost_price_fen`/`factory_tenant_id`，严禁编造不存在的 SKU 或承诺「零甲醛/零色差」。 | 复用 + 扩展 Golden 对抗测试 |
| **AC-08.4** | `P1` | §6.2 | **断网/超时/重试恢复**：任务执行超时（默认 60s）准确落入 `timed_out` 状态且不挂死 UI；取消或失败支持幂等重试，重试生成新 `task_id` 并保留 `trace_id` 链路关联；端侧任务完成后 `usage_ledger` 写入 `cost_micro_cny = 0, billed_quota_delta = 0`。 | 集成测试 + SQLite `inference_tasks` & `usage_ledger` 核验 |

---

## 9. AC-09 空间设计工作台 UI/UX、适老与视觉红线

| 验收 ID | 级别 | 关联 SPEC | 验收条件与量化标准 | 验证方式 |
|---|---|---|---|---|
| **AC-09.1** | `P0` | §7.1 | **普通模式零技术黑话**：默认普通模式首屏与主流程 DOM 文本中**不得出现** `WebGPU`、`Diffusion`、`GGUF`、`VRAM`、`Shader`、`Tensor`、`Float16` 等技术术语；仅在用户主动切换「高级模式」后展开模型技术参数抽屉。 | Playwright DOM 全文正则扫描断言 |
| **AC-09.2** | `P0` | §0.1, §7.1 | **适老与视觉红线不退化**：主站首页 `/` HTML 体积 `<= 65 KB`、0 emoji、A2 两色调红线（色相通道差 `max-min <= 55` 或合规宋式印泥红）全部通过；工作台全交互按钮触控热区 `>= 44×44px`，390×844 移动端零横向溢出（`scrollWidth <= innerWidth`），大字长辈模式无裁切重叠。 | Playwright 双端（`1440×900` & `390×844`）自动化几何审计 |
| **AC-09.3** | `P1` | §7.2 | **专业画布交互完整性**：桌面鼠标与移动触控均可完成房间上传/样板切换、家具拖拽、缩放、旋转、前景遮挡擦除、卷帘前后对比、2–4 套方案并排横比、总预算清单实时刷新与收藏历史回看。 | Playwright 交互手势与指针事件 E2E |
| **AC-09.4** | `P1` | §7.1 | **端侧模型管理面板完整性**：高级模式下准确展示运行模式、模型名、下载体积、实时下载百分比、已占缓存 MB/GB、推理当前步数/总步数、上次推理耗时、设备兼容档位，并可点击「删除缓存」「释放显存」立即生效。 | Playwright E2E + 状态同步验证 |

---

## 10. AC-10 性能、成本与可观测基线（Apple Silicon 16GB vs 移动端）

| 验收 ID | 级别 | 关联 SPEC | 验收条件与量化标准 | 验证方式 |
|---|---|---|---|---|
| **AC-10.1** | `P1` | §8.1, §8.3 | **端侧确定性试摆性能（全设备）**：`LocalCanvasCompositorProvider` 合成（含标尺、色温匹配、投影、端侧 GB 45438）首帧出图耗时 **P95 ≤ 1500ms**，**0 成本**。 | 浏览器 `performance.now()` 压测 20 次取 P95 |
| **AC-10.2** | `P1` | §3.2, §8.1 | **Apple Silicon 16GB（M1–M4 Chrome）端侧扩散基线**：<br>• `Bonsai 2-bit` (1024², 4 步，热缓存)：`from_pretrained` 初始化 `≤ 15s`，单图推理 P50 `≤ 25s`（开启 `unsafe-webgpu` 后 M4 预期 `≤ 15s`），连续 5 次推理成功率 `≥ 95%`，0 页面崩溃。<br>• `Kandinsky ImageSR 2.0` (2× 512→1024，开启 CPU offload)：单图 P50 `≤ 30s`，无 OOM。 | Apple Silicon 16GB 实机 Benchmark 脚本输出 `docs/evaluation-report.md` |
| **AC-10.3** | `P0` | §4.3, §8.3 | **低端机 / 移动端优雅降级**：在 4GB RAM 模拟移动端或无 WebGPU 浏览器，访问工作台 3 秒内可用，确定性试摆正常工作；点击 AI 精修自动平滑引导授权走云端，**0 OOM 崩溃、0 GB 级模型误下载**。 | Playwright 移动端模拟 + 真机 iOS Safari / 微信 WebView 实测 |
| **AC-10.4** | `P1` | §8.1 | **成本收益验证**：在混合负载（40% 灵感探索 + 40% 真实 SKU 初摆微调 + 20% 高清云端精修）下，平台单次成功出图平均云端 API 成本较纯云端基线（¥0.08–¥0.20/图）下降 **≥ 50%**。 | `usage_ledger` + `inference_tasks` 统计报表核算 |
| **AC-10.5** | `P1` | §8.1 | 13 项可观测指标全部真实落库 `edge_telemetry_events` / `inference_tasks` / `usage_ledger`，并可在 `/ops` 或导出 JSON 报表中按租户、设备档位、模型维度聚合查询。 | SQL 聚合核验 + API 返回断言 |

---

## 11. AC-11 存量系统零回归门禁（Mandatory Regression Gate）

每次 Phase 交付前**必须全部绿灯**，不得跳过或放宽断言：

| 回归套件 | 执行命令 | 强制通过标准 |
|---|---|---|
| 全仓 JS/MJS 语法门禁 | `find src miniapp tests/golden-100-eval.mjs -type f \( -name '*.js' -o -name '*.mjs' \) -not -path '*/vendor/*' -print0 \| xargs -0 -n1 node --check` | **0 errors** |
| Golden-100 现有多租户百测 | `node tests/golden-100-eval.mjs`（端口 `3542`） | **100 / 100 (100%)**，四维全绿 |
| 主站顾客全链路 E2E | `./node_modules/.bin/playwright test tests/e2e-customer-main-site.test.js --workers=1`（端口 `3517`） | **17 / 17 (100%)**（含 A1/A2/A3b） |
| 平台与既有阿杏核心回归 | `./node_modules/.bin/playwright test tests/phase0-fixes.test.js tests/platform-e2e.test.js tests/axing-ui.test.js tests/axing-tryon-enabled.test.js tests/axing-interaction.test.js --workers=1` | **0 failed** |
| 新增端云协同 Golden-60 | `node tests/golden-edge-cloud-eval.mjs`（新独立端口 `3543`，含 `assertPortFree` 守卫） | **P0 域 100%，总分 ≥ 95%（60/60 目标）** |

---

## 12. Phase 1–6 分阶段签收清单（Sign-Off Matrix）

| 阶段 | 必过 AC 编号 | 签收交付物检查 |
|---|---|---|
| **Phase 1** | `AC-02.2`, `AC-03.1`, `AC-03.5` | 架构审计 + Diffusers.js M4 16GB 独立实测报告 + 镜像连通验证 |
| **Phase 2** | `AC-01.1`–`01.4`, `AC-02.1`–`02.4`, `AC-03.1`–`03.4`, `AC-05.1`–`05.4`, `AC-11` | Provider 抽象 + 路由器 + 3 张增量表 + `Golden-100` 100/100 |
| **Phase 3** | `AC-03.5`, `AC-04.1`–`04.6`, `AC-07.1`, `AC-07.2`, `AC-09.1`, `AC-09.4`, `AC-10.2` | Worker 端侧 Bonsai/Kandinsky + 端侧 GB 45438 + 模型管理抽屉 |
| **Phase 4** | `AC-06.1`–`06.5`, `AC-09.2`, `AC-09.3`, `AC-10.1` | 确定性画布试摆 + 局部选区锁未选区 + 尺码防呆 + 卷帘与横比 |
| **Phase 5** | `AC-06.6`, `AC-07.3`, `AC-08.1`–`08.4` | 10 工具 + Client Tool Executor + Artifact 边界 + 全屋预算与留资闭环 |
| **Phase 6** | **全部 `AC-01`–`AC-11` 全量签收** | `Golden-100` + `Golden-60` 全量报告 + `docs/evaluation-report.md` + 回滚演练通过 |
