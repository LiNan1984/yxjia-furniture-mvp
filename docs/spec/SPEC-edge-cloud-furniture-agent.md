# SPEC：端云协同家具空间设计 Agent 架构升级方案（Diffusers.js + WebGPU）

> **文档编号**：`SPEC-YXJIA-EDGE-CLOUD-001`  
> **版本**：`v1.0.0-draft`  
> **日期**：2026-12-17  
> **目标仓库**：`yxjia-furniture-mvp`（分支 `main`，基线提交 `e5e7359`）  
> **参考开源项目**：`huggingface/diffusers.js`（已基于真实源码核验 `@huggingface/diffusers@0.0.1-preview.2`、`@huggingface/kernels@0.0.1-preview.5`、`index.d.ts`、`AGENTS.md`、`src/loaders/registry.ts` 与 Hugging Face 模型卡真实许可条款）  
> **关联文档**：
> - 验收标准文档：[ACCEPTANCE-CRITERIA-edge-cloud.md](./ACCEPTANCE-CRITERIA-edge-cloud.md)
> - 测试案例文档：[TEST-CASES-edge-cloud.md](./TEST-CASES-edge-cloud.md)
> - 黄金测试集说明：[GOLDEN-DATASET-edge-cloud.md](./GOLDEN-DATASET-edge-cloud.md)
> - 黄金测试集清单：[golden-edge-cloud-60.json](../../tests/eval/golden-edge-cloud-60.json)

---

## 0. 目标与设计原则（Non-Negotiable Invariants）

### 0.1 改造目标
将 `yxjia-furniture-mvp`（当前已具备多租户白标展厅 `/s/:slug`、商家工作台 `/studio`、超管大盘 `/ops`、公域广场 `/mall`、异步云试摆与 Golden-100 全绿基线）渐进式升级为**端云协同的家具空间设计 Agent**：
1. **端侧算力引入（非替换）**：将 `@huggingface/diffusers`（WebGPU）封装为统一的 `BrowserDiffusionProvider`，与**确定性本地画布合成引擎** (`LocalCanvasCompositorProvider`) 及**既有国内合规云端生图链路** (`CloudImageProvider`) 共同受 `ImageInferenceRouter` 调度。
2. **三轨能力诚实隔离**：严禁把通用文生图伪装成真实商品精准试摆，系统强制区分 **Track A（风格灵感生成）**、**Track B（真实 SKU 试摆）**、**Track C（全屋搭配设计）**。
3. **零回归与渐进灰度**：100% 保留既有 `/`、`/axing`、`/s/:slug`、`/studio`、`/ops`、`/mall`、`/admin` 业务能力与存量测试门禁（`Golden-100` 100/100、主站 E2E 17/17、全仓 172+ Playwright 回归）；所有新能力受 Feature Flag 管控，支持一键回滚至纯云端方案。
4. **法律、隐私与商用授权底线**：
   - **商用模型授权红线**：商业生产环境默认仅启用经源码与协议原文核验为**无门槛商用许可**的模型（`Bonsai Image` Apache-2.0、`Kandinsky ImageSR 2.0` MIT）；非商用/受限模型（`Qwen-Image 2.1` Qwen Research、`DreamLite` CC-BY-NC-4.0、`Ideogram 4.6` Non-Commercial Gated）生产默认硬锁禁用。
   - **隐私底线（PIPL 第 38 条 + 本地模式零上传）**：`local` 模式下用户客厅照片**绝不离开浏览器**；发生端侧失败需降级云端且涉及上传用户原始房间照时，**必须经用户显式二次同意**并写入 `privacy_consent_logs`。
   - **国标合规一致（GB 45438-2025）**：端侧浏览器本地生成/保存的图像，同样强制附加**显式角标（字高 ≥ 短边 5%）**与**隐式二进制 AIGC 元数据（PNG `tEXt` 块 / JPEG `COM` 段）**，与云端 `src/platform/services/watermark.js` 保持一致。
   - **既有体验红线**：保持 0 外部 CDN 强依赖（前端 vendor 自托管）、首页 `< 65 KB` 弱网预算、A2 低饱和宋式两色调红线、全交互 CTA `≥ 44px` 适老底线、普通模式不暴露 WebGPU/Diffusion 等技术黑话。

---

## 1. 第一阶段：现有架构深度审计（As-Is Audit）

### 1.1 现有技术栈与入口全景（经源码核验）

| 维度 | 现状实现（核验文件） | 约束与特征 |
|---|---|---|
| 后端运行时 | Node 22 ESM + Express 4（[src/server.js](../../src/server.js) + [src/platform/index.js](../../src/platform/index.js)） | 单进程启动，端口 `3000`，零前端构建打包器（原生 ESM + `importmap`） |
| 数据持久层 | Node 22 原生 `node:sqlite` WAL（[src/platform/db/sqlite.js](../../src/platform/db/sqlite.js)，21 表含 3 张合规表）+ `data/*.json`（兼容旧银杏单店）+ `schema.postgres.sql`（PG16 演进脚本） | 含 `tenants`、`products`、`product_skus`、`rooms`、`tryon_jobs`、`scenes`、`subscriptions`、`usage_ledger`、`leads_appointments`、`privacy_consent_logs`、`biometric_consents`、`ip_takedown_tickets` |
| 对象与文件存储 | 本地租户隔离目录 `uploads/tenants/{tenantId}/{rooms,tryon,products}` + 旧路径 MinIO（9000） | `resolveLocalAssetPath` 白名单 + `realpathSync` 防穿越与防 SSRF；90 天留存清理（[retention-cleanup.js](../../src/platform/services/retention-cleanup.js)） |
| 前端技术栈 | 零框架原生 HTML/CSS/ESM：`src/index.html`（64.3KB 宋式禅意首页）、`src/axing/`（16 模块 SPA，复用为 `/axing` 与 `/s/:slug`）、`src/studio/`、`src/ops/`、`src/mall/`、`src/whole-home.html` | 已自托管 `three@0.180.0`（`src/vendor/three/`）与 `ynet-markdown-render-h5`（`src/vendor/`）；支持大字长辈模式、0 emoji（首页与 `/axing` 首屏） |
| 导购 Agent 层 | 旧版 `@openai/agents`（[src/chat-guide-agent.js](../../src/chat-guide-agent.js)，3 工具：`list_on_sale_products`/`search_products`/`get_store_info`）；多租户版内置 `src/platform/routes/tenant-public.js`（口语检索 + `evaluateSafetyGuardrails` + 成交三卡 + StepFun `step-5` OpenAI/Anthropic 双协议 [llm-client.js](../../src/platform/services/llm-client.js)） | 已具备强安全护栏、多租户隔离、四层价格权限（[pricing.js](../../src/platform/services/pricing.js)），但**缺少空间设计画布工具链与客户端工具回调协议** |
| 图像试摆引擎 | 多租户异步队列 [src/platform/services/tryon-router.js](../../src/platform/services/tryon-router.js)（`ark_seedream` ¥0.08 → `dashscope_bailian` ¥0.20 → 境外 `twofish` ¥0.25 仅 `ALLOW_CROSS_BORDER_TRYON=1` 开启 → 诚实降级 `local_preview` sharp 拼贴并退额）；旧同步接口 `/api/tryon/ai-anon`、`/api/tryon/ai-custom` | 支持 `cache_key` 内容寻址缓存、原子配额预扣/退还、`SSE` 四阶段进度推送、GB 45438-2025 双标识、试摆商机雷达 |
| 3D 与全屋能力 | `src/axing/js/view-3d.js` + `three-viewer.js`（程序化几何体 3D 预览）；`src/whole-home.html` + `/api/whole-home/analyze` & `/recommend` | 3D 仅覆盖 6 类基础程序化几何体，与实拍房间未联动；全屋定制独立于 `/s/:slug` 试摆画布 |
| 现有测试基线 | `tests/golden-100-eval.mjs`（100/100, ~3.6s, 端口 3542）、`tests/e2e-customer-main-site.test.js`（17/17, 端口 3517）、`tests/platform-e2e.test.js`、`tests/phase0-fixes.test.js` 及 30+ 存量 Playwright/Pytest 套件 | 严格端口守卫防假绿；严禁破坏 A1/A2/A3b/Golden-100 任意断言 |

### 1.2 现有架构图（As-Is）

```mermaid
flowchart TB
    subgraph Client["客户端（浏览器 / 微信 WebView / 小程序）"]
        HOME["/ 宋式禅意首页 (64KB)"]
        SHOWROOM["/s/:slug 白标展厅 (src/axing)<br/>view-tryon / chat-core / view-3d / view-plans"]
        STUDIO["/studio 商家工作台 & /ops & /mall"]
    end

    subgraph Server["Node 22 + Express 4 单体服务 (src/server.js + src/platform)"]
        PUB["/api/t/:slug/*<br/>chat / rooms / tryon/jobs / price-calc / leads / scenes"]
        LEG["Legacy /api/tryon/* & /api/chat/guide & /api/whole-home/*"]
        ROUTER["tryon-router.js (纯云端异步队列)<br/>cache_key → 原子配额预扣 → 4阶段进度 → GB45438"]
        GUARD["catalog-search + pricing(4层保密价) + SafetyGuardrails"]
        DB[("SQLite WAL (21 表)<br/>products / product_skus / rooms / tryon_jobs / usage_ledger")]
        FS[("uploads/tenants/{tenantId}/")]
    end

    subgraph CloudAI["国内合规云端模型"]
        LLM["StepFun step-5 / Doubao LLM + StepAudio ASR"]
        ARK["火山方舟 Seedream (¥0.08/图)"]
        ALI["阿里百炼 qwen-image-edit-plus (¥0.20/图)"]
    end

    HOME --> LEG
    SHOWROOM --> PUB
    STUDIO --> DB
    PUB --> GUARD --> LLM
    PUB --> ROUTER
    ROUTER --> ARK
    ROUTER --> ALI
    ROUTER --> DB
    ROUTER --> FS
```

### 1.3 现有成本瓶颈、体验瓶颈与架构问题清单

| 编号 | 类别 | 现状问题（基于代码核验） | 业务影响 |
|---|---|---|---|
| **GAP-01** | 成本瓶颈 | 所有生图与灵感探索 100% 走云端 API（¥0.08–¥0.25/次）；C 端高频试色、换风格、多次微调直接消耗商户年度配额（`subscriptions.quota_tryon_total`） | 免费游客被 3 次/日硬限流（429），小微门店担心算力超支直接关掉 `tryonEnabled` |
| **GAP-02** | 隐私顾虑 | 房间实拍图必须先 `multipart` 上传到服务端磁盘 `uploads/tenants/{tid}/rooms/` 才能试摆，且传给云端厂商推理 | 对家居隐私敏感的业主拒绝上传真实客厅/卧室照片，流失高意向试摆线索 |
| **GAP-03** | 真实 SKU 失真 | 纯云端图生图（Seedream/百炼）仅凭 1 张商品图 + 自然语言 Prompt 融合，无空间坐标/物理尺寸/透视/遮挡约束 | 易出现家具款式漂移（扶手/腿型被脑补改形）、比例失真（3.4m 沙发画成 2m）、误改墙面窗帘等未指定区域 |
| **GAP-04** | 能力混同 | 未将「风格灵感探索」与「真实在售 SKU 精准试摆」解耦；未提供画布级摆放（拖拽/缩放/旋转/局部选区重绘）与多方案并排比较 | 顾客无法像在专业设计工具里微调落位，难以形成整屋购买清单与预算闭环 |
| **GAP-05** | Agent 割裂 | `chat-guide-agent.js` 仅有 3 个只读查询工具；前端试摆、3D、方案、预算算价彼此割裂，缺乏统一任务协议与 Client Tool Executor | Agent 无法自主编排「分析房间 → 查商品 → 端侧试摆/灵感预览 → 质量自检 → 预算核算 → 发起留资」闭环 |
| **GAP-06** | 端侧缺失与离线体验 | 浏览器端零 AI 推理能力；云端无密钥或断网时仅回退 `sharp` 左下角贴小卡片的 `preview_fallback`，交互感弱 | 无法利用 Apple Silicon / 现代桌面 GPU 的本地免费算力 |
| **GAP-07** | 弱网与跨境风险 | 现有系统强依赖 0 外部 CDN，而 `diffusers.js` 默认从 `huggingface.co` 拉取 3.4–13.1 GB 权重及 65 个 `webgpu-kernels` | 若不设计境内镜像与显式用户触发下载，中国大陆用户首次使用将彻底失败或耗干流量 |

---

## 2. 第二阶段：目标架构与端云能力分工（To-Be Architecture）

### 2.1 目标架构图（To-Be）

```mermaid
flowchart TB
    subgraph Browser["浏览器端 · 家具空间设计工作台 (/s/:slug & 空间设计工作台)"]
        UI["空间画布 UI（保持宋式低饱和禅意 + 44px 适老）<br/>画布摆放/Mask选区/卷帘对比/多方案比较/预算清单/模型管理抽屉"]
        CTE["Client Tool Executor<br/>统一任务信封 TaskEnvelope + 本地 Artifact 管理器 (OPFS/IDB)"]
        ROUTER_C["ImageInferenceRouter (端云动态路由器)<br/>模式: local / cloud / smart + 隐私授权门禁"]
        DET["DeviceCapabilityDetector<br/>WebGPU Limits + 真实微算子 Probe + 内存/缓存状态"]
        REG["ModelRegistry + ModelCacheManager<br/>商用授权闸 + IDB(safetensors/gguf) + CacheStorage"]

        subgraph Worker["Dedicated Web Worker (零主线程阻塞)"]
            EDGE_DIFF["BrowserDiffusionProvider<br/>@huggingface/diffusers@0.0.1-preview.2<br/>Bonsai(T2I) / KandinskySR(1x/2x/4x) / [Lab: Qwen2.1]"]
            EDGE_COMP["LocalCanvasCompositorProvider<br/>确定性 2D/透视/阴影/标尺真品合成 + 端侧 GB 45438"]
        end

        QUAL_C["ImageQualityEvaluator<br/>分辨率/黑图/结构SSIM/未选区漂移/SKU追踪校验"]
        CLOUD_P["CloudImageProvider (适配层)"]
    end

    subgraph Server["Node 22 + Express 4 服务端 (保留 100% 既有能力)"]
        AGENT["Furniture Spatial Agent Orchestrator<br/>(@openai/agents + 多租户护栏 + MCP Hub 适配)"]
        TASK_API["/api/t/:slug/inference/* & /api/t/:slug/agent/tools<br/>任务同步 / 隐私授权落库 / 遥测账本"]
        TRYON_S["既有 tryon-router.js (云端执行器)<br/>ark_seedream → dashscope_bailian → preview_fallback"]
        BIZ["既有业务域：catalog-search / pricing / leads / scenes / retention"]
        MIRROR["可选：静态自托管 /vendor/diffusers/ & 境内权重/Kernel 镜像代理"]
        DB[("SQLite WAL / PG16<br/>既有 21 表 + inference_tasks / edge_telemetry / artifact_manifests")]
    end

    UI <--> CTE
    CTE <--> ROUTER_C
    ROUTER_C --> DET
    ROUTER_C --> REG
    ROUTER_C --> EDGE_DIFF
    ROUTER_C --> EDGE_COMP
    ROUTER_C --> CLOUD_P
    EDGE_DIFF --> QUAL_C
    EDGE_COMP --> QUAL_C
    CLOUD_P --> TRYON_S
    CTE <--> TASK_API
    AGENT <--> TASK_API
    AGENT <--> BIZ
    TRYON_S --> DB
    TASK_API --> DB
    EDGE_DIFF -. "Range Fetch (仅权重/Kernel，零用户图)" .-> MIRROR
```

### 2.2 改造差异清单（Delta Matrix）

| 领域 | 保留不变（Zero Regression） | 新增 / 增量升级 |
|---|---|---|
| 首页与多租户路由 | `/`（64.3KB 禅意首页）、`/axing`、`/s/:slug`、`/studio`、`/ops`、`/mall`、`/admin` 路由与全部旧 API 签名 100% 保留 | 新增按需加载的 `/axing/js/edge-ai/*` 模块与 `/vendor/diffusers/` 自托管包；首页首屏零新增字节 |
| 试摆核心路由 | `/api/t/:slug/tryon/jobs`、`/api/tryon/ai-anon`、`/api/tryon/ai-custom` 全部契约、配额预扣退还与 GB 45438 保持完全兼容 | 新增前端 `ImageInferenceRouter` 前置调度 + 服务端 `/api/t/:slug/inference/tasks`（统一任务协议同步/遥测/授权审计）与 `/api/t/:slug/edge/config`（下发租户 Feature Flag 与镜像策略） |
| 数据层 | 既有 21 张 SQLite 表结构零破坏性修改（仅增量 `CREATE TABLE IF NOT EXISTS`） | 新增 3 张增量表：`inference_tasks`、`edge_telemetry_events`、`artifact_manifests`；复用 `privacy_consent_logs`（新增 `consent_scope='edge_to_cloud_room_photo_fallback'`）与 `usage_ledger`（新增 `event_type='edge_inference_free'`） |
| 导购 Agent | 保留 `evaluateSafetyGuardrails`、成交三卡、四层价格剥离、高定去萌清洗器 | 扩展为 10 个标准业务工具（服务端 MCP/Tool + 浏览器 Client Tool Executor 双轨）与统一 `TaskEnvelope` |
| UI 体验 | 保留卷帘对比器、家庭群投票长图、大字模式、44px 触控、两色调/动态 HSL 防丑 | 在 `#view-tryon` 及独立空间设计工作台视图增量引入：三轨切换（灵感/真品试摆/全屋方案）、画布拖拽缩放旋转与局部选区、多方案横比、总预算清单、折叠式「端侧模型管理面板」（普通/高级双视角） |

### 2.3 改造后能力分工矩阵

| 业务能力 | 端侧执行（Browser Runtime） | 云端执行（Cloud / MCP / API） | 路由默认策略（`smart` 模式） |
|---|---|---|---|
| **Track A：家具风格灵感生成** | **优先**（`Bonsai Image` Apache-2.0，T2I） | 降级（云端文生图 / 既有预设） | WebGPU 可用且模型已缓存/用户确认下载 → 端侧；否则云端降级 |
| **Track A：房间风格预览** | 有限验证（仅 Lab 态 `Qwen-Image 2.1`；商用需单独授权） | **商用默认**（`ark_seedream` / `dashscope_bailian`） | 商用态经用户授权上传走云端；本地模式下走风格调色+参考灵感板 |
| **图片超分辨率 / 画质精修** | **优先**（`Kandinsky ImageSR 2.0` MIT，1×/2×/4×） | 降级（`sharp` 锐化或云端精修） | 已缓存且通过 WebGPU Probe → 端侧分块超分；低端机降级 |
| **家具局部重绘（Mask Inpaint）** | **当前 Diffusers.js 不原生支持 Mask** → 端侧仅做选区裁剪合成 + `Kandinsky 1×` 融合 | **主路径**（云端受控编辑 + 服务端未选区像素贴回保护 `mask_blend`） | 选区合成先给即时预览，精修经授权走云端并严格锁定未选区像素 |
| **Track B：精准真实 SKU 试摆** | **一级即时层**：`LocalCanvasCompositorProvider`（确定性透视/尺寸标尺/投影合成，100% 保持 SKU 外观，0 成本 0 上传） | **二级精修层**：云端 `ark_seedream` / `dashscope_bailian`（光影材质融合，带 SKU 身份校验与诚实标签） | 先在端侧画布完成精准定位/比例确认（0 成本），用户满意后再按模式触发端侧精修或授权云端光影真合成 |
| **Track C：全屋空间设计** | 辅助多件画布合成与风格板生成 | **主控**：Agent 决策 + `catalog-search` + `pricing` + 库存校验 | 云端 Agent 规划 SKU 组合与预算，端侧画布交互微调与对比 |
| **商品检索 / 非标算价 / 订单转化** | —（不承载核心业务真值） | **100% 服务端 / MCP**（严守四层保密价与租户隔离） | 永远云端权威执行 |
| **用户隐私房间照片** | **默认优先保留本地**（`local://idb/...`） | **仅在用户显式二次授权后上传**（落盘加密目录 + 90 天自动清理 + 一键物理销毁） | 严禁静默上传 |

---

## 3. Diffusers.js 源码级技术核验与模型能力矩阵（Phase 1 / 4 权威输入）

> **强制核验声明**：以下全部接口、缓存机制、模型权重与许可协议均直接提取自 `huggingface/diffusers.js`（`main` 分支，2026-12-16 提交、`package.json` 版本 `@huggingface/diffusers@0.0.1-preview.2`、`@huggingface/kernels@0.0.1-preview.5`、`index.d.ts`、`AGENTS.md`、`src/loaders/registry.ts`）与 Hugging Face Hub API 实时返回，**零臆造**。

### 3.1 Diffusers.js 真实 API 与运行时机制核验

1. **包与导入方式**：
   - NPM 安装：`npm install --save-exact @huggingface/diffusers@preview`（当前精确版本 `0.0.1-preview.2`）。
   - 无打包器架构（匹配本仓原生 ESM）：应通过本地构建脚本将 `@huggingface/diffusers` 与其依赖打包/镜像至 `src/vendor/diffusers/` 并通过 `importmap` 暴露，**严禁在生产页面直接强依赖海外 `cdn.jsdelivr.net`**。
2. **真实公开类与调用契约（核验自 `index.d.ts`）**：
   - 标准管线加载：`DiffusionPipeline.checkAvailability(repoId, { revision?, gguf_file? })` → `{ ok: boolean, reason?: string }`（永不 throw；Bonsai 会读取 safetensors 头校验 GPU `maxBufferSize` 限制）。
   - 加载实例：`const pipe = await DiffusionPipeline.from_pretrained(repoId, { device?, device_map?: "webgpu" | "cpu", gguf_file?, text_encoder_gguf_file?, dtype?, token?, progress_callback?, signal? })`；**注意 `FLUX.3 Klein` 与 `Kandinsky ImageSR 2.0` 必须用 `ModularPipeline.from_pretrained(...)` 且返回 `RawImage[]` 而非 `{ images }`！**
   - 推理执行：
     - `Flux2KleinPipeline`（Bonsai）：`await pipe({ prompt, height, width, num_inference_steps: 4, generator: new Generator().manual_seed(seed), progress_callback, signal })` → `{ images: RawImage[] }`。
     - `QwenImage21Pipeline`：**唯一支持 `image` 条件图**，接受 `image?: ImageLike | readonly ImageLike[]`（在 `prompt` 中通过 `"Picture 1"`, `"Picture 2"` 引用），支持 `output_resolution`、`callback_on_step_end` + `decode_latents`（配合 `AutoencoderTiny` `madebyollin/taeqi2_1` 实现逐步预览）与 2-step DMD2 LoRA。
     - `KandinskyImageSRModularPipeline`：**无 `prompt`**，接受 `{ image: ImageLike | readonly ImageLike[], upscale_factor?: 1 | 2 | 4, overlap?: number, creativity?: 0..8, progress_callback?, signal? }` → `Promise<RawImage[]>`。
   - 并发与内存管理（`AGENTS.md` 硬规则）：
     - **单管线严格单飞**：同一 pipeline 实例一次仅允许执行 1 个推理调用，必须串行排队。
     - **显存控制三档**：默认 `device_map: "webgpu"`（常驻快） / `device_map: "cpu"`（按组件惰性上传） / `device_map: "cpu"` + `pipe.enable_model_cpu_offload()`（每阶段释放，支持 `_exclude_from_cpu_offload = ["transformer"]`）。
     - **释放 GPU**：切换大模型或退出工作台必须调用 `await pipe.dispose()`。
     - **取消机制**：`AbortSignal` 通过 `signal` 传入 `from_pretrained`（管线生命周期有效）和 `pipe(...)`（在阶段与去噪步之间中断）。
3. **缓存底层真实机制（核验自 `lazy-open.ts` / `range-reader.ts` / `resource-url.ts`）**：
   - Safetensors / MLX / NF4 权重字节范围缓存：**IndexedDB** 数据库 `"safetensors-cache-v1"`（ObjectStores：`"chunks"`、`"meta"`）。
   - GGUF 权重字节范围缓存：**IndexedDB** 数据库 `"gguf-cache-v1"`（ObjectStores：`"chunks"`、`"meta"`）。
   - 小体积 JSON 配置 / Tokenizer：**Cache Storage** `"resource-cache-v1"`。
   - 支持 HTTP Range 断点续传，并通过文件大小 + `resourceIdentity` 强校验防止脏缓存；**注意**：`device_map: "cpu"` 与 CPU offload 要求浏览器具备足够 IndexedDB 配额保存完整权重。
4. **Web Worker 兼容性核验（核验自 `raw-image.ts` & `pipeline-runtime.ts`）**：
   - `pipeline-runtime.ts` 使用 `globalThis.navigator?.gpu`，`raw-image.ts` 的 `toCanvas()` 优先使用 `OffscreenCanvas`（仅 `downloadBlob` 依赖 `document`）。因此推理全流程（`checkAvailability` / `from_pretrained` / `pipe(...)` / `images[0].png()`）**可在 Dedicated Web Worker 中零 DOM 依赖执行**，通过 `Transferable` (`ArrayBuffer`) 将 PNG/RGBA 字节零拷贝回传主线程。
5. **关键技术短板与大陆网络风险（显式标记）**：
   - **不支持原生像素级 Mask Inpainting**：`index.d.ts` 中所有 6 个图像管线均**没有 `mask_image` 参数**（`Ideogram46Pipeline` 甚至显式标注 `reference_images?: undefined`；`DreamLite` 显式标注 `editing an image is not supported yet`；`FLUX.3 Klein` 预览版仅开放 T2I）。
   - **仅支持白名单 `SUPPORTED_MODELS`**：预览版禁止加载任意第三方微调家具模型，除非通过自定义 snapshot URL 或上游合入。
   - **65 个 WebGPU Kernels 与权重默认硬编码指向 `https://huggingface.co`**（`hub-url.ts` `HF_BASE` + `pinned-kernel.ts` `getKernel("webgpu-kernels/...")`）：中国大陆用户直连将超时或失败，必须在 Worker 中通过 `fetch` 镜像重写层指向境内合法镜像/私有 OSS 加速桶（仅限商用允许再分发的 Apache-2.0 / MIT 权重及 Apache-2.0 Kernels）。

### 3.2 六大候选图像模型能力矩阵（源码 + HF 实测数据 + 授权审计）

| 模型家族 | 默认仓库 ID & 加载类 | 权重格式与下载大小 | 单步耗时（M4 Max 实测¹）与默认步数 | 文本生图 (T2I) | 图生图 / 多图编辑 (I2I) | 局部重绘 (Mask) | 超分 (SR) | 参考图 / SKU 一致性 | 商用授权状态（**核验自官方 LICENSE**） | Apple Silicon 16GB / 移动端兼容性 | 本项目准入结论 |
|---|---|---|---|---|---|---|---|---|---|---|---|
| **Bonsai Image** (2-bit / 1-bit) | `prism-ml/bonsai-image-ternary-4B-mlx-2bit` (`Flux2KleinPipeline`)<br>可选 1-bit (`...-mlx-1bit`) | MLX 2-bit: **3.89 GB**<br>MLX 1-bit: **3.43 GB** | **2.76 s/步** × 4 步 ≈ **11 s** (1024²) | **支持**（高性价比默认） | 不支持 | 不支持 | 不支持 | 无参考图能力（仅风格灵感） | **Apache-2.0（可商用，免 Token）** | M1–M4 16GB 良好（支持 `checkAvailability` 头文件显存预检 + 阶段卸载）；移动端暂不推荐（3.4GB+） | **商用主推（Track A 灵感生成）** |
| **Kandinsky ImageSR 2.0** | `kandinskylab/Kandinsky-ImageSR-2.0-GGUF` (`ModularPipeline`) | GGUF Q8_0: **4.4 GB** | **3.77 s/tile** × 1 步/tile (1024² tile) | 不支持（无 prompt） | 仅画质增强 (`upscale_factor: 1`, `creativity: 0..8`) | 不支持 | **支持 (1×/2×/4×)** | 强保真（`creativity=0..2` 保留细节，可做合成后融合锐化） | **MIT（可商用，免 Token）** | M1–M4 16GB 需开启 `device_map:"cpu"` + `enable_model_cpu_offload()`；移动端降级云端 | **商用主推（超分与画布合成精修）** |
| **Qwen-Image 2.1 Turbo / Base** | `unsloth/Qwen-Image-2.1-Turbo-GGUF` (`QwenImage21Pipeline`)<br>可选小量化 `Q2_K` (2.47GB denoiser) / `Q3_K_M` (3.17GB) | 默认全套 **9.3 GB**（含 Qwen3-VL-8B 文本编码器） | **5.77 s/步** × 8 步 ≈ **46 s**（配 DMD2 LoRA 2 步 ≈ **11.5 s**） | 支持 | **唯一支持**（单/多图 `"Picture 1"`, `"Picture 2"` 融合编辑） | 不支持原生 Mask | 不支持 | 中高（视觉编码器支持双图参照，但复杂纹理仍有轻微漂移，需实测验证） | **⛔ Qwen Research License（非商用！Sec 2a 明确仅限研究评估，商用需联系 `model-business@notice.qwencloud.com` 单独获权）** | 16GB 需 `Q2_K`/`Q3_K_M` + 强制 `enable_model_cpu_offload()`；移动端不可运行 | **⛔ 生产默认禁用**；仅限内部实验室开关 `EDGE_ENABLE_LAB_MODELS=1` 验证，获商用授权后方可解锁 |
| **FLUX.3 Klein** | `unsloth/flux-3-image-klein-GGUF` (`ModularPipeline`) | GGUF Q4_K_XL 全套 **13.1 GB** | **3.56 s/步** × 16 步 ≈ **57 s**（支持 4–16 步） | 支持（高写实质感） | **预览版不支持**（`index.d.ts` 无 `image` 参数） | 不支持 | 不支持 | 无参考图能力 | **⚠️ FLUX Kommunity v1.0（条件商用：年营收 < $5M 且强制内容过滤 + AI 标识 + 归属声明）** | 16GB 内存压力极大（13.1GB 下载 + 常驻风险高），建议仅 24GB+ 桌面高级模式可选 | **条件准入（P2 高级档可选，需营收合规审计与内容过滤闸）** |
| **DreamLite Mobile** | `carlofkl/DreamLite-mobile` (`DreamLiteMobilePipeline`) | Safetensors **3.6 GB** | **276 ms/步** × 4 步 ≈ **1.1 s**（最快！） | 支持 | **不支持**（源码明注暂不支持） | 不支持 | 不支持 | 无参考图能力 | **⛔ CC-BY-NC-4.0（严禁商用！）** | 16GB 极速；未来移动端潜质最佳，但受非商用协议限制 | **⛔ 严禁进商用生产**；仅作研发期内部性能压测参考 |
| **Ideogram 4.6** | `ideogram-ai/Ideogram-4.6-dev-nf4` (`Ideogram46Pipeline`) | bitsandbytes NF4 **9.7 GB** | **9.09 s/步** × 12 步 ≈ **109 s**（DMD2 LoRA 2 步） | 支持（文字排版极强） | **不支持**（`reference_images?: undefined`） | 不支持 | 不支持 | 无参考图能力 | **⛔ Non-Commercial + Gated（严禁商用且强制用户自带 HF Token）** | 16GB 高压力，移动端不可运行 | **⛔ 严禁进商用生产** |

> ¹ 基准数据来源：Hugging Face Diffusers.js 官方发布博客（2026-12-15，Apple M4 Max，Chrome Dawn + `enable-unsafe-webgpu`，中位单步去噪耗时，不含首次加载/编译/编解码）。本项目需在 Phase 1 补充 **Apple Silicon 16GB（M1/M2/M3/M4 标准版，未开与已开 unsafe-webgpu 两种条件）** 实测数据回填 `docs/evaluation-report.md`。

---

## 4. 第三阶段：端云协同 AI Runtime 详细设计

### 4.1 模块目录规划（融入现有仓库，零破坏）

```text
src/
├── vendor/
│   └── diffusers/                     # 自托管 @huggingface/diffusers@0.0.1-preview.2 ESM 产物（零外链 CDN）
├── axing/js/edge-ai/                  # 浏览器端 AI Runtime（未来可独立抽离为 @yxjia/browser-ai-runtime SDK）
│   ├── types.js                       # 统一 Provider / Capability / TaskEnvelope / Artifact JSDoc 类型契约
│   ├── device-capability.js           # DeviceCapabilityDetector（静态 Limits + 真实微算子 WebGPU Probe）
│   ├── model-registry.js              # ModelRegistry（基于 SUPPORTED_MODELS + 商用许可闸 + 境内镜像映射）
│   ├── model-cache-manager.js         # ModelCacheManager（IDB safetensors-cache-v1/gguf-cache-v1 + CacheStorage 统计/清理）
│   ├── inference-worker.js            # Dedicated Web Worker（承载 BrowserDiffusionProvider + fetch 镜像重写 + 单飞队列）
│   ├── browser-diffusion-provider.js  # BrowserDiffusionProvider（主线程代理 + Worker RPC + Device Lost 恢复）
│   ├── local-compositor-provider.js   # LocalCanvasCompositorProvider（确定性 2D/透视/投影/标尺合成 + 端侧 GB 45438）
│   ├── cloud-image-provider.js        # CloudImageProvider（桥接 /api/t/:slug/tryon/jobs 与 SSE 进度流）
│   ├── inference-router.js            # ImageInferenceRouter（local / cloud / smart 三模式路由 + 隐私降级授权门禁）
│   ├── task-manager.js                # InferenceTaskManager（统一状态机、取消、超时、重试、前后端同步）
│   ├── quality-evaluator.js           # ImageQualityEvaluator（像素/结构/未选区漂移/SKU 追溯自检）
│   ├── client-tool-executor.js        # ClientToolExecutor（执行 Agent 下发端侧工具 + Local/Cloud Artifact 桥接）
│   └── gb45438-browser.js             # 浏览器端 GB 45438-2025 显式角标（≥5%短边）+ PNG tEXt CRC32 隐式元数据写入
└── platform/
    ├── services/
    │   ├── edge-config.js             # 租户/平台 Feature Flag、商用模型白名单与镜像策略下发
    │   ├── inference-task-service.js  # 统一任务协议落库、状态同步、隐私降级审计与成本账本记录
    │   └── spatial-agent-tools.js     # 10 大家具空间设计 Agent 工具定义与服务端/MCP 适配
    └── routes/
        └── tenant-public.js           # 增量挂载 /api/t/:slug/edge/* 与 /api/t/:slug/inference/*
```

### 4.2 统一 `ImageInferenceProvider` 接口契约

所有端侧与云端图像执行器均实现以下统一接口，未支持能力**必须显式返回 `{ supported: false, reason }` 并在注册表中声明**，禁止占位假实现：

```ts
export type ImageCapability =
  | 'text_to_image'          // Track A：灵感生成
  | 'image_to_image'         // 风格参考转换
  | 'image_edit'             // 多图条件编辑
  | 'inpaint_masked'         // 局部选区重绘（带未选区锁定）
  | 'upscale'                // 超分辨率 / 1x 画质融合精修
  | 'deterministic_compose'; // Track B 一级：确定性真品透视合成

export type InferenceMode = 'local' | 'cloud' | 'smart';

export interface ProviderCapabilities {
  providerId: 'browser_diffusion' | 'local_compositor' | 'cloud_image';
  runtime: 'webgpu_worker' | 'browser_canvas' | 'cloud_api';
  requiresNetworkForInference: boolean;
  uploadsUserRoomPhoto: boolean;
  supported: Record<ImageCapability, boolean>;
  models: ModelDescriptor[];
}

export interface ImageInferenceProvider {
  readonly id: ProviderCapabilities['providerId'];
  getCapabilities(context?: { commercialOnly?: boolean }): Promise<ProviderCapabilities>;
  initModel(modelId: string, options?: InitModelOptions): Promise<InitModelResult>;
  generateImage(req: TextToImageRequest, callbacks?: RunCallbacks): Promise<InferenceResult>;
  imageToImage(req: ImageToImageRequest, callbacks?: RunCallbacks): Promise<InferenceResult>;
  editImage(req: ImageEditRequest, callbacks?: RunCallbacks): Promise<InferenceResult>;
  inpaint(req: InpaintRequest, callbacks?: RunCallbacks): Promise<InferenceResult>;
  upscale(req: UpscaleRequest, callbacks?: RunCallbacks): Promise<InferenceResult>;
  composeDeterministic?(req: DeterministicComposeRequest, callbacks?: RunCallbacks): Promise<InferenceResult>;
  cancel(taskId: string, reason?: string): Promise<boolean>;
  dispose(modelId?: string): Promise<void>;
}
```

### 4.3 `DeviceCapabilityDetector`：静态特征 + 真实微算子 Probe

严格禁止仅凭 `adapterInfo.vendor` 或 GPU 名称白名单判断设备可跑性，采用**三段式检测**：
1. **Stage 1：环境与 WebGPU 能力探测（< 50ms，零下载）**
   - 检查 `isSecureContext`（HTTPS / localhost）、`typeof Worker !== 'undefined'`、`typeof OffscreenCanvas !== 'undefined'`、`typeof navigator.gpu !== 'undefined'`。
   - 调用 `navigator.gpu.requestAdapter({ powerPreference: 'high-performance' })`，采集：
     - `limits.maxBufferSize`、`limits.maxStorageBufferBindingSize`、`limits.maxComputeInvocationsPerWorkgroup`
     - `features.has('shader-f16')`、`features.has('subgroups')`（区分是否开启 `enable-unsafe-webgpu`）
     - `adapter.info`（`vendor`、`architecture`、`description` — 仅作观测与 Metal 布局参考，不作唯一门禁）
   - 检查浏览器存储配额：`navigator.storage?.estimate()`（可用配额 `< modelDownloadBytes * 1.35` 直接标记缓存空间不足），以及可选 `navigator.deviceMemory`（Chromium 仅给粗粒度上限 8GB，因此不可作为 16GB 判据）。
   - 监听 `device.lost` Promise，若当前会话曾发生超过 2 次 `GPUDeviceLost`，自动将该会话降级冷却 30 分钟（`gpuStability = 'degraded'`）。
2. **Stage 2：模型级头文件预检（< 500ms，仅 Range 读头）**
   - 调用官方真实 API：`await DiffusionPipeline.checkAvailability(modelId)` 或 `ModularPipeline.checkAvailability(modelId)`，核验模型最大权重 buffer 是否超过 `device.limits.maxBufferSize`。
3. **Stage 3：真实小规模 WebGPU 计算 Probe（首次启用端侧前执行一次，< 800ms，结果缓存于 `sessionStorage`）**
   - 在 Inference Worker 内真实提交一次轻量 WGSL Compute Shader（如 `256×256` 矩阵乘加 + `32 MB` Storage Buffer 分配/回读 + 校验数值精度误差 `< 1e-3`）。
   - 测量 `probeLatencyMs` 与 `effectiveGflops`，分级输出设备画像：
     - `tier: 'desktop_high'`（`maxBufferSize >= 1GB` 且 `probeLatencyMs <= 120ms` 且非移动端 UA）：允许 `Bonsai 2-bit` + `Kandinsky ImageSR`（默认 `device_map: 'cpu'` + 按需 offload）。
     - `tier: 'desktop_mid'`（`maxBufferSize >= 512MB` 且 `probeLatencyMs <= 350ms`）：仅建议 `Bonsai 1-bit`（强制 `enable_model_cpu_offload()`），超分视剩余内存决定。
     - `tier: 'edge_unsupported'`（无 WebGPU / Probe 失败 / 移动端低内存 / 微信内置 WebView 无 WebGPU）：仅启用 `LocalCanvasCompositorProvider`（即时真品预览），AI 精修直接走云端路由（经授权）。

### 4.4 `ImageInferenceRouter`：三模式决策树与隐私降级门禁

#### 三种推理模式语义
- **`local`（本地隐私模式）**：
  - 房间原图**严禁上传**至任何服务端或第三方 API（网络层零房间照字节外发）。
  - 灵感生成走 `BrowserDiffusionProvider`（Bonsai）；真品试摆走 `LocalCanvasCompositorProvider` + 可选 `Kandinsky ImageSR 1×` 局部光影柔化。
  - 若端侧 WebGPU 不可用或发生 `GPUDeviceLost`：**不得静默降级至云端**，必须暂停任务并弹窗明确提示原因，仅当用户手动点击「授权本次上传房间照并用云端生成」（记录 `privacy_consent_logs`）后，才允许单次切换至云端。
- **`cloud`（云端高质量模式）**：
  - 直接走既有国内合规 `CloudImageProvider`（`ark_seedream` → `dashscope_bailian`，严守 PIPL 第 38 条不出境；若用户尚未同意过房间照上传条款，先弹一次隐私授权确认）。
- **`smart`（智能端云协同模式，系统默认）**：
  - 按「能力支持 × 授权合规 × 设备档位 × 模型缓存命中 × 质量要求 × 隐私设置」动态决策：
    1. `deterministic_compose` → 永远优先 `local_compositor`（0ms 等待、0 成本、0 上传）。
    2. `text_to_image`（灵感生成）→ 若 `tier >= desktop_mid` 且目标商用模型**已缓存** → 端侧；若未缓存但设备达标 → 询问「下载 3.4–3.9GB 永久本地免费生成」或「立即用云端快速生成」（**严禁静默自动下载 GB 级权重**）；设备不达标 → 云端。
    3. `upscale` → 若 `tier == desktop_high` 且 `Kandinsky ImageSR` 已缓存 → 端侧分块超分（`enable_model_cpu_offload()`）；否则云端或本地 `canvas` 双三次插值降级。
    4. `image_edit` / `inpaint_masked`（真品复杂光影融合）→ 商用生产态因 `Qwen-Image 2.1` 无商用授权且无原生 Mask，默认先输出端侧确定性合成图（即时可调位置比例），用户点击「AI 光影精修」时**请求授权上传**并交由 `CloudImageProvider` 执行，服务端执行未选区回贴锁定（`mask_preserve`）与 GB 45438 合规标识。

#### 端侧失败降级状态机（Fallback & Consent Guard）
```mermaid
stateDiagram-v2
    [*] --> EdgeDispatch: 用户触发任务
    EdgeDispatch --> EdgeRunning: WebGPU Probe & 缓存就绪
    EdgeDispatch --> NeedDownloadConfirm: 设备达标但权重未缓存
    NeedDownloadConfirm --> EdgeDownloading: 用户确认下载
    NeedDownloadConfirm --> CloudConsentCheck: 用户选择立即云端
    EdgeDownloading --> EdgeRunning: 下载校验完成
    EdgeDownloading --> EdgeFailed: 网络中断/配额不足/取消
    EdgeRunning --> QualityCheck: 推理完成
    EdgeRunning --> EdgeFailed: GPUDeviceLost / OOM / 超时
    EdgeRunning --> Cancelled: 用户 AbortSignal 取消
    QualityCheck --> CompletedLocal: 质量达标 + 端侧 GB 45438 盖章
    QualityCheck --> EdgeFailed: 黑图/严重畸变
    EdgeFailed --> LocalFallbackOnly: 当前为 local 模式且用户拒绝上传
    EdgeFailed --> CloudConsentCheck: smart 模式或用户请求降级云端
    CloudConsentCheck --> CloudRunning: 已存在有效授权或用户点击二次同意(写入 privacy_consent_logs)
    CloudConsentCheck --> LocalFallbackOnly: 用户拒绝上传房间照(退回确定性画布预览)
    CloudRunning --> CompletedCloud: 云端真合成 + GB 45438
    CloudRunning --> PreviewFallback: 云端不可用(退还预扣配额)
```

### 4.5 `ModelCacheManager` 与境内镜像策略

1. **真实缓存盘点与清理**：
   - 精确对接 `diffusers.js` 真实存储位置：
     - IndexedDB：`safetensors-cache-v1`、`gguf-cache-v1`（读 `meta` 与 `chunks` 统计每模型实际占用字节）
     - Cache Storage：`resource-cache-v1`（小配置与 tokenizer）
     - 本应用自有 IndexedDB：`yxjia-local-artifacts-v1`（存储本地生成的 `local://` 房间图、合成图与画布工程，独立于模型权重，便于分别清理！）
   - 提供 API：`estimateStorage()`、`listCachedModels()`、`requestPersistence()`（调用 `navigator.storage.persist()`）、`evictModel(modelId)`（精准删除对应 URL 前缀在 `safetensors-cache-v1`/`gguf-cache-v1` 中的 `meta` 与 `chunks`，不误删用户作品）、`clearAllModelCaches()`。
2. **中国大陆可访问性保障（镜像重写）**：
   - 服务端通过 `GET /api/t/:slug/edge/config` 下发 `{ hubMirrorBaseUrl, kernelMirrorBaseUrl, allowedCommercialModels, featureFlags }`。
   - Inference Worker 在加载 `@huggingface/diffusers` 前包装 `self.fetch`：
     - 将白名单商用模型权重（`prism-ml/bonsai-image-*`、`kandinskylab/Kandinsky-ImageSR-2.0-GGUF`）及 65 个固定 revision 的 `webgpu-kernels/*` 请求透明重写至配置好的境内镜像（如 `https://hf-mirror.com` 或企业自建支持 HTTP Range + CORS 的 OSS/COS 加速域名）。
     - **安全铁律**：重写白名单仅限受控域名，绝不将用户 `token` 发往非官方 Hub 域（复用 `diffusers.js` 的 `isHubUrl` 安全原则）。

---

## 5. 第五阶段：家具商品级试摆三轨流水线

### 5.1 三轨硬隔离协议（Anti-Hallucination Contract）

系统对每张产出图像强制写入不可篡改的 `generation_track` 与 `honesty_badge`：

| 轨道 | `generation_track` | 允许绑定真实 SKU 购买卡？ | 强制显式角标 / UI 标签 | 技术流水线 |
|---|---|---|---|---|
| **Track A：灵感生成** | `style_inspiration` | **否**（仅可触发「按此风格检索店内相似在售款」，绝不能标为某真实 SKU 实拍试摆） | `AI 风格灵感参考 · 非店内实售同款` | `BrowserDiffusionProvider` (Bonsai T2I) 或云端灵感图 → 端侧/云端 GB 45438 |
| **Track B：真实商品试摆** | `real_sku_tryon` | **是**（强绑定 `tenant_id` + `product_id` + `sku_id` + 实测毫米尺寸 + 四层合规价） | 一级：`实景尺度摆位预览 · 0 成本本地合成`<br>二级：`AI 真实商品试摆 · 仅供参考` | Stage 1 房间理解 → Stage 2 SKU 检索与防呆校验 → Stage 3 画布空间锚定与确定性合成 → Stage 4 可选局部重绘/光影精修（锁未选区） → Stage 5 质量校验与 GB 45438 |
| **Track C：全屋搭配设计** | `whole_room_design` | **是**（绑定多件真实在售 SKU 列表 + `/price-calc` 实时核算总预算 + 库存/交期） | `全屋实售组合方案 · 价格按实时规格核算` | 房间多区域空间分析 → Agent 跨品类检索（沙发+茶几+电视柜/床+床头柜）→ 多件画布联合摆位/分件合成 → 总预算与过道动线体检 → `scenes` 方案保存与家庭投票 |

### 5.2 Track B 真实商品试摆九大视觉约束技术落地方案

| 视觉与商业约束 | 工程落地方案 | 失败兜底与校验机制 |
|---|---|---|
| 1. 房间原始结构保持 | 端侧画布合成天然 100% 保持原图墙面/地板/门窗；云端精修启用**双图输入 + 未选区像素级 Mask 回贴融合（羽化边缘 12px）** | `ImageQualityEvaluator` 计算未选区结构相似度（`outside_mask_ssim >= 0.92`），低于阈值自动回退确定性合成或重试 |
| 2. 家具外观与真实 SKU 一致 | 优先使用商家透明底抠图/棚拍主图进行确定性 2D/透视形变合成；云端精修强制传入真实 `sku_image` / `cover_image` 并在提示词锁死颜色/材质/腿型/扶手结构，禁用纯文生图 | 校验 SKU 绑定元数据不可为空；商品主色直方图偏移 `ΔE` 过大或外形 IoU 漂移过高时打告警并降级提示「以商品实拍图为准」 |
| 3. 家具比例与空间尺寸合理 | 强制读取 `products` / `product_skus` 中的 `length_mm`、`width_mm`、`height_mm`；提供「标尺标定」（地砖 80cm / 门框 2.1m / 背景墙净宽用户输入）换算像素-毫米比例尺 `pxPerMm`，自动约束家具初始宽度 | 当 `length_mm > room_wall_width_mm` 时红框警示「放不下，建议选 2.4m 或联系定制改尺」并给出电梯门宽 85cm 提示 |
| 4. 透视关系一致 | 画布提供地面透视网格（4 点地平线/单点透视辅助）与 2.5D 仿射/单应性变换（Homography Matrix），可微调俯仰角与水平翻转（同步防呆校验左右贵妃位方向） | 若用户拖拽导致家具底座超出地面透视线以上（悬空），自动吸附回地面线并提示 |
| 5. 遮挡关系正确 | 画布支持图层顺序（前景茶几 / 中景沙发 / 背景窗帘）与简易擦除笔刷（绘制前景遮挡 Mask 如门框/立柱/绿植，把原图前景像素覆回家具前方） | 保留原图副本支持一键恢复遮挡笔刷 |
| 6. 地面接触与阴影合理 | `LocalCanvasCompositorProvider` 自动根据房间光源方位（默认顶部/窗侧估测或用户轻拖光源滑块）生成双层接触阴影（底部硬环境光遮蔽 AO + 柔和方向投影） | 云端精修模式下通过光影提示词增强接触阴影，无阴影悬浮则扣减质量分 |
| 7. 材质、颜色和光照一致 | 端侧画布自动采样房间原图平均色温（白平衡偏移）与亮度直方图，对家具图层施加温和色温/曝光匹配（上限 ±15%，**禁止把米白沙发染变色**）；高级精修可选 `Kandinsky ImageSR 1×` (`creativity: 1..2`) 统一颗粒噪点与边缘融合 | 颜色保真红线：调光后商品主色 HSV 色相偏移 `≤ 12°` |
| 8. 不修改用户未指定区域 | 局部重绘强制生成二值+羽化 `region_mask`；端侧合成天然只改家具图层；云端返回图后在前端/服务端执行 `out = mask * refined + (1 - mask) * original_room` 强硬回贴 | 像素差校验：未选区平均像素绝对差 `MAD <= 2.0 / 255` |
| 9. 结果可追溯到真实商品 | 每个 `Artifact` 与 `tryon_jobs` / `inference_tasks` 强制记录 `tenant_id`、`product_id`、`sku_id`、`sku_code`、`spec_label`、`retail_price_fen`（按四层价格策略裁剪）、`generation_track`、`provider`、`model_id`、`gb45438_meta` | 点击画布中任意已摆家具即可直达商品详情、非标算价器、领小样/视频看厂/预约下单三卡 |

### 5.3 端侧 GB 45438-2025 双合规实现（[gb45438-browser.js](../../src/axing/js/edge-ai/gb45438-browser.js)）
- **显式标识**：在 `OffscreenCanvas` 右下角绘制深色半透明圆角角标 `AI 生成效果图 · 仅供参考`（Track A 为 `AI 风格灵感 · 仅供参考`），字高严格满足 `fontSize >= Math.max(18, Math.ceil(Math.min(w, h) * 0.052))`（≥ 短边 5%）。
- **隐式标识**：复用 `src/platform/services/watermark.js` 同构纯 JS IEEE 802.3 CRC32 算法，在导出 PNG 的 `IEND` 块前注入 `tEXt` 块 `keyword = "AIGC"`, `text = JSON.stringify({ Label: "AIGC", ContentProducer: "yxjia-platform", ProduceID: taskId, Tenant: tenantSlug, Provider: provider, Model: modelId, Track: generationTrack, Standard: "GB 45438-2025", CreatedAt })`，保证 `extractGb45438Metadata(buf)` 端云 100% 互通校验通过！

---

## 6. 第六阶段：Agent、Client Tool Executor 与 MCP 能力供给

### 6.1 十大标准业务工具清单（端云协同 + MCP 兼容）

| # | 工具名 (`tool_name`) | 执行侧 | 核心入参（摘要） | 核心出参（摘要） | 安全与业务约束 |
|---|---|---|---|---|---|
| 1 | `analyze_room` | 云端 VLM（授权后）或 端侧启发式（隐私模式：尺寸/色温/亮度/用户标尺） | `room_artifact_ref`, `room_type`, `user_wall_width_mm?`, `privacy_mode` | `lighting`, `dominant_palette`, `estimated_wall_width_mm`, `floor_plane_hint`, `recommended_styles` | `local` 模式下绝不上传房间图，走端侧像素分析 + 引导用户填墙宽 |
| 2 | `search_furniture` | **云端 / MCP**（复用 `catalog-search.js`） | `tenant_slug`, `query`, `category?`, `max_price_fen?`, `max_length_mm?`, `style_tags?`, `material_tags?` | `products[]`（经 `formatProductForViewer` 裁剪）, `total` | 严禁越租户、严禁返回 `wholesale`/`cost`/`factory_tenant_id`；零匹配返回空数组不盲推 |
| 3 | `get_product_details` | **云端 / MCP**（复用 `tenant-public.js`） | `tenant_slug`, `product_id`, `viewer_context` | `product`, `skus[]`, `fabric_palette`, `craft_proof`, `dimensions_mm` | 严格校验 `showroom_level`（`vip_dealer` 拦、`passcode` 需口令） |
| 4 | `generate_style_preview` | **端侧优先**（`Bonsai`）/ 云端降级 | `prompt`, `style`, `room_type`, `aspect_ratio`, `mode`, `seed?` | `artifact_ref`, `generation_track: 'style_inspiration'`, `provider`, `model`, `metrics` | 强制标记为 Track A 灵感图，严禁绑定真品购买卡 |
| 5 | `render_furniture_placement` | **端侧确定性合成** + 可选端侧 SR / 授权云端精修 | `room_artifact_ref`, `product_id`, `sku_id?`, `placement_box` (`x,y,scale,rotation,perspective`), `preset_id?`, `mode`, `refine_level` | `artifact_ref`, `generation_track: 'real_sku_tryon'`, `size_check_text`, `quality_score`, `gb45438_verified` | 强制校验 `product_id` 属于当前租户且 `tryonEnabled !== false` |
| 6 | `replace_furniture` | 端侧选区 Mask 提取 + 授权云端受控重绘（锁未选区回贴） | `room_artifact_ref`, `mask_artifact_ref`, `target_product_id`, `sku_id?`, `mode` | `artifact_ref`, `outside_mask_ssim`, `preserved_ratio`, `quality_score` | 未选区 `MAD <= 2.0`；`local` 模式下不支持云端重绘时明确提示需授权 |
| 7 | `generate_room_design` | **云端 Agent 编排** + 端侧画布多件渲染 | `room_artifact_ref`, `budget_fen`, `room_dims_mm`, `style`, `must_have_categories[]`, `family_profile` | `plan_id`, `items[]`（真实在售 SKU）, `layout_placements[]`, `total_budget_fen`, `preview_artifact_ref` | 所有推荐件必须来自本租户在售库且总长宽满足动线过道 ≥ 40cm |
| 8 | `evaluate_render_quality` | 端侧快速门禁 + 可选云端 VLM 复审 | `room_artifact_ref`, `result_artifact_ref`, `sku_id?`, `mask_artifact_ref?`, `generation_track` | `passed`, `overall_score`, `scores: { structure, sku_fidelity, scale, lighting, unmasked_preservation }`, `issues[]`, `suggested_action` | 质量不达标自动触发重试或诚实提示，不静默放行黑图/畸变图 |
| 9 | `compare_designs` | 端侧画布并排/叠加对比 + 云端结构化预算/尺寸对比 | `design_ids[]` (2–4 套) | `comparison_matrix`（总价、占地、风格、材质、交期、质量分）, `poster_artifact_ref` | 支持一键生成带脱敏信息的家庭群投票长图并同步 `/scenes` |
| 10 | `estimate_budget` | **云端权威**（复用 `calculateCustomFurniturePrice`） | `tenant_slug`, `items: [{ product_id, sku_id?, fabric_grade?, extra_cm?, chaise_side? }]` | `line_items[]`, `subtotal_fen`, `delivery_tip`, `elevator_check_tip`, `chaise_confirmation` | **严禁采信客户端传入单价**，全部由服务端数据库实时核算 |

### 6.2 统一任务协议（Unified Task Envelope）

前后端、Client Tool Executor 与 MCP Hub 共用同一 JSON 任务协议：

```json
{
  "task_id": "tsk_m9x2_a1b2c3d4",
  "session_id": "ses_tenant_yinxing_001",
  "tenant_slug": "yinxing",
  "tool_name": "render_furniture_placement",
  "generation_track": "real_sku_tryon",
  "mode": "smart",
  "provider": "local_compositor",
  "model": "deterministic-perspective-v1",
  "capability": "deterministic_compose",
  "input": {
    "room_artifact_ref": "local://idb/yxjia-local-artifacts-v1/art_room_01",
    "product_id": "p_yx_sofa_01",
    "sku_id": "sku_yx_01_280",
    "placement": { "x": 0.5, "y": 0.62, "scale": 0.48, "rotation_deg": 0, "flip_x": false }
  },
  "constraints": {
    "allow_cloud_upload": false,
    "privacy_consent_id": null,
    "commercial_only": true,
    "preserve_unmasked_region": true,
    "require_gb45438": true,
    "timeout_ms": 60000,
    "max_retries": 1
  },
  "status": "running",
  "progress": {
    "pct": 65,
    "stage": "denoise",
    "step": 3,
    "total_steps": 4,
    "message": "正在融合自然光影与接地阴影…"
  },
  "artifact_refs": [],
  "metrics": {
    "download_ms": 0,
    "init_ms": 420,
    "inference_ms": 1850,
    "cache_hit": true,
    "cost_micro_cny": 0,
    "fallback_from": null
  },
  "error": null,
  "trace_id": "trc_9f8e7d6c5b4a"
}
```

- **合法状态迁移**：`queued` → `awaiting_download_confirm` / `awaiting_cloud_consent` / `running` → `completed` | `failed` | `cancelled` | `timed_out`。
- **前后端同步**：
  - 端侧执行任务时，前端通过 `POST /api/t/:slug/inference/tasks` 上报轻量元数据（**不含房间图二进制和 `blob:` URL**），终止态通过 `PATCH /api/t/:slug/inference/tasks/:taskId` 同步终态、耗时与质量评分，写入 `inference_tasks` 与 `usage_ledger`（端侧 `cost_micro_cny = 0, billed_quota_delta = 0`）。
  - 云端执行任务时，通过既有 `GET /api/t/:slug/tryon/jobs/:jobId/events` SSE 推送进度，支持 `POST /api/t/:slug/inference/tasks/:taskId/cancel` 取消。

### 6.3 Local Artifact 与 Cloud Artifact 严格边界（Anti-Blob-Leak Rule）

| 属性 | Local Artifact (`local://...`) | Cloud Artifact (`cloud://...`) |
|---|---|---|
| 标识格式 | `local://idb/yxjia-local-artifacts-v1/{artifact_id}` | `cloud://tenants/{tenant_id}/{kind}/{artifact_id}.{ext}`（HTTP 访问走 `/uploads/tenants/{tenant_id}/...`） |
| 物理位置 | 仅存于用户浏览器 IndexedDB / OPFS（绝不使用裸 `blob:https://...` 作为跨上下文协议引用！） | 服务端隔离目录 `uploads/tenants/{tenant_id}/...` |
| 云端 Agent 可读性 | **不可读！** 传给云端 Agent 的上下文仅包含结构化摘要元数据（`artifact_id`, `kind`, `width`, `height`, `sha256`, `bound_sku_id`, `local_only: true`），严禁把 `blob:` URL 塞进 prompt 或后端请求假设云端能 `fetch` | 可读（受 `resolveLocalAssetPath` 租户白名单保护） |
| 升级为 Cloud Artifact 条件 | 仅当用户显式触发云端精修 / 分享家庭投票 / 提交留资看图且通过**隐私授权确认**时，由客户端显式 `POST /api/t/:slug/rooms` 或 `/artifacts/promote` 上传并换取 `cloud://` 引用 | — |
| 生命周期与销毁 | 默认保留 30 天或受用户「一键删除我的房间照」+「清除本地数据」即时物理删除（同时 `URL.revokeObjectURL` 防内存泄漏） | 受既有 90 天留存策略（`retention-cleanup.js`）与 `DELETE /api/t/:slug/privacy/my-rooms` 物理删除 |

### 6.4 服务端增量数据表（兼容 SQLite WAL & PG16）

仅新增以下 3 张表，不破坏任何既有 21 张表：
1. **`inference_tasks`**：`id (task_id)`, `tenant_id`, `session_id`, `user_id`, `anon_id`, `tool_name`, `generation_track`, `mode`, `provider`, `model_id`, `capability`, `status`, `progress_pct`, `constraints_json`, `artifact_refs_json`, `metrics_json`, `quality_score`, `error_code`, `error_message`, `trace_id`, `consent_log_id`, `created_at`, `updated_at`, `finished_at`。
2. **`edge_telemetry_events`**：`id`, `tenant_id`, `session_id`, `device_tier`, `webgpu_available`, `shader_f16`, `probe_ms`, `event_type` (`probe|download|init|infer|fallback|gpu_lost|cache_evict|product_click`), `model_id`, `provider`, `duration_ms`, `bytes_transferred`, `cache_hit`, `error_code`, `created_at`。
3. **`artifact_manifests`**：`id`, `tenant_id`, `user_id`, `anon_id`, `storage_scope` (`local|cloud`), `uri`, `kind` (`room|mask|inspiration|tryon_local|tryon_cloud|upscale|poster`), `generation_track`, `bound_product_id`, `bound_sku_id`, `sha256`, `gb45438_verified`, `expires_at`, `created_at`。

---

## 7. 第七阶段：专业家具空间设计工作台 UI/UX 改造规范

### 7.1 视觉与交互红线（继承现有品牌资产，借鉴 ShopPilot 专业工作台秩序）
- **品牌色与适老底线**：
  - 严格继承宣纸白（`#F6F3ED`）、暖素石（`#EAE5DC`）、松烟墨（`#2C2925`）、深胡桃（`#4A3525`）、古印泥赭（`#7D4D45`）宋式低饱和体系（多租户展厅继续走 `deriveThemeTokens` HSL 防丑引擎）。
  - **严禁**廉价霓虹渐变、大面积发光阴影、无意义悬浮卡片和模板化 AI 对话框。
  - 所有主操作按钮触控高度 `≥ 44px`，支持大字长辈模式无缝放大。
- **普通模式 vs 高级模式信息分层**：
  - **普通模式（默认，面向父母与终端家具买家）**：隐藏一切 `WebGPU`、`Diffusion`、`GGUF`、`VRAM`、`Shader` 术语；仅用自然中文表达，如：
    - 「极速省流量 · 照片留在本机」（`local`）
    - 「智能搭配（推荐）」（`smart`）
    - 「高清光影精修」（`cloud`）
  - **高级模式（设计师 / 门店导购 / 极客切换开启）**：展开完整「端侧模型管理抽屉」，展示运行模式、当前模型名、权重下载大小与实时进度、IndexedDB 缓存占用、推理分步进度与耗时、WebGPU Probe 设备诊断结果、以及**单个模型删除 / 一键释放显存 (`dispose`) / 清空全部本地模型缓存**按钮。

### 7.2 工作台核心功能区布局（桌面双/三栏 + 移动单栏底抽屉）
1. **顶部工具栏**：三轨模式切换（`真实商品试摆` 默认选中 / `风格灵感` / `全屋方案`）、运行模式胶囊（含隐私小盾牌图标）、模型管理入口、撤销/重做、高级模式开关。
2. **中央空间画布舞台**：
   - 房间原图上传 / 0 秒样板间切换 + **空间标尺标定条**（输入背景墙净宽如 `3.2米` 或拖地砖标尺）。
   - 真实 SKU 图层交互：拖拽定位、双指/手柄等比缩放（联动毫米尺寸实时读数）、水平旋转/镜像翻转（同步触发左右贵妃位防呆文案）、前景遮挡擦除笔刷、局部重绘矩形/画笔 Mask 选区。
   - 保留并升级**原图 vs 效果图卷帘滑动对比器**（兼容 `#view-tryon .stage img` 既有 DOM 契约）。
3. **右侧/底部抽屉面板**：
   - **选品与 SKU 面板**：按品类/预算/墙宽筛选真实在售商品，展开真实 `product_skus` 规格与四级面料色卡（A/B/C/D 级），实时显示四层合规价。
   - **多方案横向对比抽屉**：并排对比 2–4 套设计方案（视觉效果图 + 商品清单 + 总预算 + 动线尺寸体检 + 一键导出家庭群投票长图）。
   - **商品清单、总预算与商业转化底栏**：实时汇总已摆真实 SKU 清单与 `/price-calc` 总价，直连**领小样 / 预约视频看厂 / 预约到店 / 立即下单**四转化入口。
   - **设计历史与收藏**：展示本机 `local://` 作品与已同步云端作品（明确区分角标），支持一键收藏或一键彻底删除。

---

## 8. 第八阶段：可观测、成本模型与渐进式实施路线

### 8.1 端云协同可观测指标体系（13 项核心指标）

| 指标类别 | 指标名 | 统计口径 | 采集点 |
|---|---|---|---|
| 加载与缓存 | `edge_model_download_ms` | 首次下载总耗时（分模型） | `BrowserDiffusionProvider` |
| 加载与缓存 | `edge_model_init_ms` | `from_pretrained` 冷/热启动耗时 | `BrowserDiffusionProvider` |
| 加载与缓存 | `edge_cache_hit_rate` | `fromCache === true` 占比 | `ModelCacheManager` |
| 推理性能 | `edge_inference_latency_p50_ms` / `p95_ms` | 端侧单次推理 P50/P95（分设备档位与模型） | `InferenceTaskManager` |
| 稳定性 | `edge_inference_success_rate` | 端侧成功 / 端侧发起总数 | `edge_telemetry_events` |
| 稳定性 | `edge_gpu_crash_lost_rate` | `GPUDevice.lost` / 页面 OOM 崩溃率 | `DeviceCapabilityDetector` |
| 路由与成本 | `edge_coverage_rate` | 端侧完成任务 / 全部图像任务 | `inference_tasks` |
| 路由与成本 | `cloud_fallback_rate` | 端侧失败后经授权降级云端占比 | `inference_tasks` |
| 路由与成本 | `avg_cost_per_success_image_cny` | `SUM(cost_micro_cny) / 10000 / 成功出图数` | `usage_ledger` |
| 质量指标 | `sku_identity_consistency_score` | 真实 SKU 外观一致性（1–5 分 / CLIP-I + 人工抽检） | `ImageQualityEvaluator` + Golden Eval |
| 质量指标 | `room_structure_preservation_ssim` | 未选区房间结构 SSIM（目标 ≥ 0.92） | `ImageQualityEvaluator` |
| 质量指标 | `furniture_placement_accuracy` | 落位坐标/比例/接地准确度 | Golden Eval Rubric |
| 商业转化 | `post_render_product_ctr` | 出图后点击商品详情/算价/留资三卡转化率 | `leads_appointments` + 前端埋点 |

### 8.2 Feature Flag 与一键回滚控制矩阵

全部开关支持服务端 `.env` + 租户级 `tenants.privacy_config_json.edgeAi` 覆盖，**任意开关置 `false` 可在 0 秒内回滚至纯云端既有链路**：

| Feature Flag | 默认值（生产） | 说明 |
|---|---|---|
| `EDGE_AI_ENABLED` | `false`（Phase 3 灰度开启） | 端侧 AI Runtime 总闸；关闭后全部前端逻辑零加载、100% 回归既有云端链路 |
| `EDGE_LOCAL_COMPOSITOR_ENABLED` | `true`（Phase 4 开启） | Track B 确定性 2D/透视画布合成（零下载、零 WebGPU 依赖） |
| `EDGE_DIFFUSERS_INSPIRATION_ENABLED` | `false`（Phase 3 开启） | Track A 端侧 Bonsai Image（Apache-2.0）灵感生成 |
| `EDGE_DIFFUSERS_UPSCALE_ENABLED` | `false`（Phase 3/4 开启） | Kandinsky ImageSR 2.0（MIT）端侧 1×/2×/4× 超分 |
| `EDGE_ALLOW_FLUX3_COMMERCIAL` | `false` | FLUX.3 Klein 准入闸（仅当企业完成 <$5M 营收声明与内容过滤合规审查后方可开启） |
| `EDGE_ENABLE_NONCOMMERCIAL_LAB_MODELS` | **`false`（生产硬锁禁止）** | 仅 `NODE_ENV !== 'production'` 时允许开启 `Qwen-Image 2.1` / `DreamLite` 做内部技术评测 |
| `EDGE_REQUIRE_CLOUD_FALLBACK_CONSENT` | **`true`（不可关闭）** | 端侧失败降级上传用户房间照前强制弹窗授权并记录 `privacy_consent_logs` |

### 8.3 六阶段渐进式实施路线图（Phase 1–6）

| 阶段 | 周期估算 | 核心交付物 | 阶段退出门禁（Go/No-Go） |
|---|---|---|---|
| **Phase 1：架构审计与 Diffusers.js 独立验证** | 1 周 | 完成本 SPEC、验收标准、测试案例、Golden-60 清单；在 M4 16GB Chrome 实跑 Bonsai 2-bit/1-bit 与 Kandinsky ImageSR 独立 Worker 验证页并采集真实冷/热启动、显存与单步耗时数据；验证境内镜像 Range + CORS 连通性 | 实测数据落盘；明确未解决授权/性能风险；零影响现有生产代码 |
| **Phase 2：统一 Provider 与端云路由层** | 1.5 周 | 落地 `DeviceCapabilityDetector`（含真实 WGSL Probe）、`ModelRegistry`（商用许可闸）、`ModelCacheManager`、`CloudImageProvider`、`ImageInferenceRouter`、`InferenceTaskManager`、`edge-config` API、3 张增量表 | 所有路由决策单测 + 隐私降级拦截测试 + `Golden-100` 100/100 零回归 |
| **Phase 3：端侧创意生图、超分与模型管理** | 1.5 周 | 落地自托管 `/vendor/diffusers/`、`BrowserDiffusionProvider`（Web Worker）、Bonsai（Track A）与 Kandinsky ImageSR、`gb45438-browser.js`、模型管理抽屉（普通/高级双模式） | Apple Silicon 16GB 连续生成 5 次无 OOM、主线程掉帧可控、中断取消与 `dispose()` 通过、端侧产出通过 `extractGb45438Metadata` 校验 |
| **Phase 4：真实商品试摆与空间画布工作台** | 2 周 | 落地 `LocalCanvasCompositorProvider`（透视/标尺/接触阴影/前景遮挡笔刷/色温微调）、局部选区 Mask + 云端未选区回贴锁、SKU 尺寸防呆告警、多方案并排比较、预算底栏 | Track B 真实 SKU 一致性 & 未选区 SSIM ≥ 0.92 达标；绝无将 Track A 混标为真品试摆 |
| **Phase 5：Agent 工具链、状态同步与商业闭环** | 1.5 周 | 落地 10 大工具 + `ClientToolExecutor` + 统一 `TaskEnvelope` + Local/Cloud Artifact 隔离协议 + 全屋设计多 SKU 联动 `/price-calc` 与成交三卡 | Agent 端到端全屋任务闭环通过；零 `blob:` URL 泄露给云端；四层保密价与跨租户隔离 100% 守住 |
| **Phase 6：性能压测、黄金集评测与产品化验收** | 1 周 | 跑通 `Golden-100` + `Golden-Edge-Cloud-60` 全量 160 条验收；Apple Silicon 16GB + 低端安卓/iOS 微信降级实测；输出 `docs/evaluation-report.md` 与灰度上线清单 | P0 验收项 100% 通过、P1 通过率 ≥ 95%、一键回滚演练 < 1 分钟恢复纯云端 |

### 8.4 明确标记的技术限制与未决项（Open Risks & Blockers）

1. **⛔ 商业授权硬阻断（Qwen-Image 2.1 / DreamLite / Ideogram 4.6）**：当前 Diffusers.js 预览版唯一支持原生多图编辑的模型 `Qwen-Image 2.1` 受 **Qwen Research License** 约束，**禁止商业用途**。若业务希望在端侧使用原生多图融合编辑，商务侧必须先向通义实验室（`model-business@notice.qwencloud.com`）获取书面商用授权，或等待上游 Diffusers.js 新增 Apache-2.0/MIT 许可的 I2I/Inpaint 模型。
2. **⚠️ Diffusers.js 预览版 API 易变性**：当前最新包为 `@huggingface/diffusers@0.0.1-preview.2`，官方明确声明预览期 API 可能变更；本 SPEC 强制要求 `--save-exact` 锁死版本并封装于 `BrowserDiffusionProvider` 内部防腐层，业务层严禁直接 import `@huggingface/diffusers`。
3. **⚠️ 移动端 WebGPU 现实边界**：即使 2026 年旗舰手机支持 WebGPU，3.4–4.4 GB 权重在移动端 Safari/微信 WebView 仍面临严格内存上限（易触发标签页 Jetsam 闪退）。SPEC 明确将移动端的端侧能力收敛为**确定性画布合成（0 下载、0 OOM）+ 经授权云端精修**，不强行在手机上跑 4GB 扩散模型。
4. **⚠️ 中国大陆 HF Hub 连通性**：`diffusers.js` 内置 65 个 `webgpu-kernels` 及模型权重默认指向 `huggingface.co`，上线中国大陆生产环境前必须落实境内合规镜像与 OSS Range/CORS 托管（仅镜像 Apache-2.0 / MIT 权重与内核）。
5. **⚠️ 网信办深度合成备案与算法登记**：端侧本地运行扩散模型同样产出 AI 合成图像，需在现有合规备案材料中补充「客户端本地 WebGPU 推理 + GB 45438-2025 客户端强制标识」说明。
