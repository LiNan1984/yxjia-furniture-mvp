# Golden-60 端云协同执行计划（GOLDEN-EXECUTION-PLAN-edge-cloud）

> **仓库**：`yxjia-furniture-mvp` ｜ **分支**：`feat/edge-cloud-golden-tests` ｜ **文档版本**：`v1.0.0` ｜ **日期**：2026-12-17
> **配套规范**：[SPEC-edge-cloud-furniture-agent.md](./SPEC-edge-cloud-furniture-agent.md) ｜ [ACCEPTANCE-CRITERIA-edge-cloud.md](./ACCEPTANCE-CRITERIA-edge-cloud.md) ｜ [GOLDEN-DATASET-edge-cloud.md](./GOLDEN-DATASET-edge-cloud.md) ｜ [TEST-CASES-edge-cloud.md](./TEST-CASES-edge-cloud.md)
> **机器可执行清单**：[tests/eval/golden-edge-cloud-60.json](../../tests/eval/golden-edge-cloud-60.json)（60 条，`EG001`–`EG060`，`evalPort=3543`，`canary=YXJIA_EDGE_CLOUD_GOLDEN_V1`）
> **执行器**：[tests/eval/golden-edge-cloud.test.js](../../tests/eval/golden-edge-cloud.test.js)（Playwright，端口 **3544**，`assertPortFree` 守卫）；CLI 约定同既有 `tests/golden-100-eval.mjs`（`--domain / --id / --no-fail-exit`）
> **防污染 Canary**：`YXJIA_EDGE_CLOUD_GOLDEN_V1`（每条用例执行前后都写入/校验）
> **Golden-160 联合签收**：`golden-100.json`（100 条 `G001`–`G100`，端口 3542）+ 本 60 条（端口 3543）＝ **160 条**

---

## 0. 总览：Phase 0–6 执行顺序与门禁

| Phase | 层 / 域 | unique 用例数 | 主端口 | 通过门禁 | 签收人 |
|---|---|---:|---|---|---|
| **Phase 0** | 门禁自检（node --check / 端口守卫 / git status） | — | 3542/3543 | 0 error | 值班架构师 |
| **Phase 1** | 单元层（Unit 类型契约 / Provider 接口 / 缓存统计 / 水印纯函数） | 20 | 3543 | P0 100% | 单元负责人 |
| **Phase 2** | API 层（tenant edge/config 读写 / inference/tasks 落库 / privacy_consent_logs 写回） | 15 | 3543 | P0 100% | API 负责人 |
| **Phase 3** | MockGPU E2E（三模式路由 / Track B 画布合成 / ImageQualityEvaluator） | 15 | 3544 | P0 100% | E2E 负责人 |
| **Phase 4** | 真实 M4 桌面（Apple Silicon M4 16GB Chrome 真机 WebGPU） | 10 | 3544 | P0 100% | 真机负责人 |
| **Phase 5** | 移动端微信（Mobile Safari / 微信 WebView 无 WebGPU 静默降级） | 5 | 3544 | P0 100% | 移动端负责人 |
| **Phase 6** | 全量回归 + Golden-160 联合签收 + 主站 17/17 零回归 | 60+100+17 | 3542/3543/3517 | Golden-160 全绿 | 首席架构师 |

> **计数约定**：60 条 unique 用例在 5 个 Phase 表中每条只出现一次（unique = P1×20 + P2×15 + P3×10 + P4×10 + P5×5 = **60 条 unique**）；另有 **5 条跨层复测用例**（`EG002 / EG008 / EG012 / EG013 / EG020`，全部为 `adversarial_mock_gpu` 或 `desktop_mid_webgpu` 设备档位）在 Phase 1 以「决策表 / 类型契约」单维核验、在 Phase 3 以「浏览器注入桩行为」复测。20+15+15+10+5 = **65 条次**，unique = **60 条**，与 `golden-edge-cloud-60.json` 一一对应。

---

## 0.1 端口分配总表（防防撞）

| 端口 | 归属 | 守卫 | 文档引用 |
|---|---|---|---|
| `3000` | 主站默认 webServer | `playwright.config.js webServer` | README §三 |
| `3517` | 主站顾客 E2E `e2e-customer-main-site.test.js` | `assertPortFree` | ACCEPTANCE §11 |
| `3540` | `tests/phase0-fixes.test.js` | `assertPortFree` | HANDOFF |
| `3541` | `tests/platform-e2e.test.js` | `assertPortFree` | HANDOFF |
| `3542` | `tests/golden-100-eval.mjs`（Golden-100） | `assertPortFree` | TEAM-CONTRACT §7 |
| `3543` | **本计划 Golden-60 评测端口**（`manifest.evalPort`） | `assertPortFree` | GOLDEN-DATASET §0.1 |
| `3544` | **本计划 Golden-60 浏览器执行端口**（`golden-edge-cloud.test.js`） | `assertPortFree` | TEAM-CONTRACT §端口分配 |
| `3545` | `TC-EC-011` 中国大陆境内镜像 mock 服务器 | `assertPortFree` | TEST-CASES 模块二 |
| `3550` 起 | 新测试自选 | `assertPortFree` | TEAM-CONTRACT |

---

## 0.2 Canary 防污染机制（全局约束）

**Canary 字串**：`YXJIA_EDGE_CLOUD_GOLDEN_V1`（来源：`golden-edge-cloud-60.json` 顶层 `canary` 字段 + 每条 case 的 `canary` 字段）

**执行纪律**（伪代码，CI 脚本逐条强制执行）：

```js
// 每条用例执行前后都要做的 canary 闭环
const CANARY = 'YXJIA_EDGE_CLOUD_GOLDEN_V1';

async function withCanaryGuard(caseId, runner) {
  // ---- 前置：校验 canary 不被残留数据污染 ----
  const before = await db.prepare(
    `SELECT COUNT(*) AS c FROM edge_telemetry_events
     WHERE canary = ? AND tenant_id = (SELECT id FROM tenants WHERE slug = ?)`
  ).get(CANARY, caseTenantSlug);
  if (before.c > snapshotAfterLastRun(caseId)) {           // 残留数据
    throw new Error(`CANARY_POLLUTION: case ${caseId} 上次残留 ${before.c} 条遥测`);
  }

  // ---- 执行 ----
  recorder.note('canary_before', { ts: Date.now(), canary: CANARY });
  await runner(recorder);                                  // 真实执行
  recorder.note('canary_after',  { ts: Date.now(), canary: CANARY });

  // ---- 后置：写入 canary 校验记录，保证下次可追溯 ----
  await db.prepare(
    `INSERT INTO edge_telemetry_events
       (tenant_id, session_id, event_type, canary, duration_ms, created_at)
     VALUES (?, ?, 'canary_audit', ?, ?, ?)`
  ).run(tenantId, `ses_${caseId}`, CANARY, Date.now() - startedAt, new Date().toISOString());

  // ---- 用例自带 canary 字段必须等于全局 canary ----
  assert.strictEqual(recorder.meta.canary, CANARY, `case ${caseId} canary 不匹配`);
  assert.strictEqual(recorder.meta.caseCanary, CANARY, `case ${caseId} case.canary 不匹配`);
}
```

**防数据污染铁律**：
1. 每条 case 跑完后物理清理本次新增的 `uploads/tenants/` 文件（`cleanupNewUploads`，沿用 `golden-100-eval.mjs` 同款快照差值法）。
2. 用 `os.tmpdir()` 隔离 SQLite 文件，测完删除 `*-wal` / `*-shm`，不污染 `data/platform.sqlite`。
3. Canary 字串严禁进入模型训练语料、production Prompt、`data/products.json` 默认字段。
4. 任何一条用例 canary 校验失败 → 该用例直接判红并阻断后续 Phase。


---

## Phase 0：门禁自检（进入所有 Phase 的前置闸门）

> **目的**：防止「语法坏 / 端口撞 / 工作树脏」三类基础设施假绿。所有命令必须 100% 通过才能进入 Phase 1。

### 0.1 进入条件（全部满足才能解锁 Phase 1）

| # | 检查项 | 命令 | 通过阈值 | 失败回滚动作 |
|---|---|---|---|---|
| 0-1 | Node 语法门禁（全仓 JS/MJS） | `find src miniapp tests scripts tools -type f \( -name '*.js' -o -name '*.mjs' \) -not -path '*/vendor/*' -not -path '*/node_modules/*' -print0 \| xargs -0 -n1 node --check` | **0 error** | 修复所有语法错误后重跑；不允许带病进入 Phase 1 |
| 0-2 | 端口守卫（3543 / 3544 空闲） | `node -e "fetch('http://127.0.0.1:3543/api/mall/factories',{signal:AbortSignal.timeout(600)}).then(()=>process.exit(1)).catch(()=>process.exit(0))"` | 3543 无响应 | 杀掉常驻 `node src/server.js` 进程后再跑 |
| 0-2b | 端口守卫（3544 Playwright E2E 端口） | 同上，换 `3544` | 3544 无响应 | 同上 |
| 0-3 | git 工作树干净（多租户交付铁律） | `git status --porcelain` | 空输出 | `git stash` 或提交本地改动后再进入 Phase 1 |
| 0-4 | 评测清单合法 | `node -e "const m=require('./tests/eval/golden-edge-cloud-60.json');console.assert(m.cases.length===60,'60');console.assert(m.cases.every(c=>c.canary==='YXJIA_EDGE_CLOUD_GOLDEN_V1'),'canary')" ` | 通过 | 修复 JSON 后重跑 |
| 0-5 | 既有基线未退化 | `node tests/golden-100-eval.mjs`（3542） | **100/100** | 见 §回滚预案 R-1 |
| 0-6 | 隔离数据目录就位 | `ls uploads/tenants/` 存在且为空目录策略允许 | 目录存在 | `rm -rf uploads/tenants/*` 后重建 |

### 0.2 执行命令（CI 可逐条执行）

```bash
#!/usr/bin/env bash
# ci/golden-phase0.sh —— 严格 set -e，任何一步失败立即退出
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"

echo "[P0] 0-1 node --check 全仓语法门禁"
find src miniapp tests scripts tools -type f \
  \( -name '*.js' -o -name '*.mjs' \) \
  -not -path '*/vendor/*' -not -path '*/node_modules/*' \
  -print0 | xargs -0 -n1 node --check

echo "[P0] 0-2 端口守卫 3543 / 3544"
node -e "
const ports=[3543,3544];
(async()=>{
  for (const p of ports){
    try { await fetch(\`http://127.0.0.1:\${p}/api/mall/factories\",{signal:AbortSignal.timeout(500)});
          console.error(\`端口 \${p} 已被占用\`) ; process.exit(1); }
    catch(e){ /* 空闲 */ }
  }
})();
"

echo "[P0] 0-3 git status 工作树干净"
test -z "$(git status --porcelain)" || { echo "工作树有改动，请先 commit/stash"; exit 1; }

echo "[P0] 0-4 评测清单 60 条 + canary 一致"
node -e "
const m=require('./tests/eval/golden-edge-cloud-60.json');
if(m.cases.length!==60) throw new Error('cases!=60');
for(const c of m.cases){ if(c.canary!=='YXJIA_EDGE_CLOUD_GOLDEN_V1') throw new Error('canary mismatch '+c.id); }
console.log('[P0] 60 cases canary OK');
"

echo "[P0] 0-5 既有 Golden-100 基线 100/100"
node tests/golden-100-eval.mjs --port 3542 || { echo "基线退化，见回滚 R-1"; exit 1; }

echo "[P0] 全部门禁通过，解锁 Phase 1"
```

### 0.3 通过阈值
- 6 项全部通过 → 放行 Phase 1。
- 任意 1 项失败 → **阻断所有后续 Phase**，进入回滚预案 R-0。

### 0.4 失败回滚动作 R-0（基础设施级）
| 失败项 | 回滚动作 |
|---|---|
| 0-1 语法坏 | 立即 `git diff` 定位坏文件 → 只 revert 坏文件 → 重跑 Phase 0 |
| 0-2 端口占用 | `pkill -f 'node src/server.js'` → 清理 stale 进程 → 重跑 |
| 0-3 git 脏 | `git stash push -m 'phase0-dirty'` → 重跑 Phase 0 → 仍不合格则 abort |
| 0-5 基线退化 | 回滚至 `main @ e5e7359`（TEAM-CONTRACT 铁律），禁止带病进入 Phase 1 |

### 0.5 签收人
**值班架构师**（主会话集成责任人）签收 Phase 0 报告，任何一项未通过不得放行。

### 0.6 环境快照（基线态）
| 指标 | 期望值 |
|---|---|
| `inference_tasks` 表行数 | 0（隔离库） |
| `edge_telemetry_events` 表行数 | 0（隔离库） |
| `artifact_manifests` 表行数 | 0（隔离库） |
| `orders.json` hash | 与 Phase 0 启动前 `sha256sum` 一致 |
| `uploads/tenants/` | 无新增文件 |
| `feature-flags` | 默认全关（见 SPEC §8.2） |
---

## Phase 1：单元层（Unit，20 条）

> **目标**：在 Node 进程 / 浏览器无头上下文内验证类型契约、Provider 接口、缓存统计与合规水印纯函数。本层不依赖真实 WebGPU adapter，所有判定都是纯函数 / 决策表。
> **执行器**：`tests/eval/golden-edge-cloud.test.js` 中的 `[Unit]` 子套件。
> **端口**：3543（与 `manifest.evalPort` 一致）。

### 1.1 用例分组与执行顺序

按依赖顺序执行（**类型契约 → Provider 接口 → 缓存统计 → 合规水印纯函数**），共 **20 条 unique 用例**：

| 序 | case_id | 域 | 本维核验标题 | 关键依赖 |
|---|---|---|---|---|
| 1.1 | EG001 | EC-A | Apple Silicon M4 真实 WGSL 微算子 Probe 通过 + tier=desktop_high 分级（含会话缓存） | actions + env_assertions | Phase 0|
| 1.2 | EG003 | EC-A | 无 WebGPU 环境 detect() 50ms 静默返回零异常 | actions + trap | Phase 0|
| 1.3 | EG004 | EC-A | 生产态 ModelRegistry.assertAllowed 拒绝 Qwen-Image 2.1 | actions | Phase 0|
| 1.4 | EG005 | EC-A | 生产态拒绝 DreamLite + Ideogram 4.6 双非商用 | actions | EG004|
| 1.5 | EG006 | EC-A | FLUX.3 Klein 三组条件闸决策表（A/B/C） | actions | EG004/EG005|
| 1.6 | EG007 | EC-A | Zero-Auto-Download 进页权重请求数 0 / 字节数 0 | actions | Phase 0|
| 1.7 | EG009 | EC-A | HF Token 零硬编码零持久化镜像域零透传安全审计 | actions + env_assertions | Phase 0|
| 1.8 | EG010 | EC-A | 境内镜像重写（mock 3545 Range/CORS） | actions | Phase 0|
| 1.9 | EG014 | EC-B | smart 高配已缓存命中端侧零成本优先路由决策表 | actions | EG001|
| 1.10 | EG015 | EC-B | smart 未缓存 → awaiting_download_confirm 状态机 | actions | EG014|
| 1.11 | EG018 | EC-B | 租户总闸 tryonEnabled=false 双端 403 | actions | Phase 0|
| 1.12 | EG023 | EC-C | Worker 隔离 + 传输 ArrayBuffer 主线程 longtask ≤2 | actions | Phase 0|
| 1.13 | EG024 | EC-C | 单管线单飞锁并发 3 次 FIFO 排错 | actions | EG023|
| 1.14 | EG025 | EC-C | AbortSignal 下载 35% + 去噪 step 2/4 双取消 | actions | Phase 0|
| 1.15 | EG027 | EC-C | GPUDevice.lost ×2 → 熔断 30min 冷却决策表 | actions | EG023|
| 1.16 | EG029 | EC-C | 定向 evictModel 不误删 artifacts | actions | Phase 0|
| 1.17 | EG030 | EC-C | 同 Seed 可复现（Generator.manual_seed + SSIM ≥0.99） | actions | EG014|
| 1.18 | EG038 | EC-D | ImageQualityEvaluator 拦截全黑 / 16×16 坏图兜底 | actions + trap | Phase 0|
| 1.19 | EG041 | EC-E | 十大标准业务工具 Schema 强校验与统一 13 字段 TaskEnvelope 验证 | actions | Phase 0|
| 1.20 | EG047 | EC-E | Agent 空间工具链 L0 盲态四层保密价裁剪 | actions + trap | Phase 0|

> **跨层复测用例**（共 5 条，本层先跑决策表单维核验）：`EG002 / EG008 / EG012 / EG013 / EG020`，完整浏览器行为在 Phase 3 MockGPU E2E 复测，真机档位在 Phase 4 Real-M4 复测。

### 1.2 进入条件
| # | 条件 | 通过阈值 |
|---|---|---|
| 1-a | Phase 0 全部通过 | `ci/golden-phase0.sh` exit 0 |
| 1-b | `golden-edge-cloud-60.json` 60 条 canary 一致 | 60/60 |
| 1-c | `golden-100.json` 100 条 canary 一致 | 100/100 |
| 1-d | 隔离 SQLite 已迁移 3 张增量表 | `inference_tasks / edge_telemetry_events / artifact_manifests` 都存在 |

### 1.3 执行命令（CI 可逐条执行）

```bash
# ---- 单元层 20 条 ----
node tests/golden-100-eval.mjs \
  --port 3543 \
  --domain EC-A,EC-B,EC-C,EC-D,EC-E,EC-F \
  --report reports/golden-edge-cloud-unit.json

# ---- 单条用例调试 ----
node tests/golden-100-eval.mjs \
  --port 3543 \
  --id EG002,EG003,EG004 \
  --no-fail-exit \
  --report reports/eg-debug.json
```

### 1.4 通过阈值（与 ACCEPTANCE §0 对齐）
- **P0 域用例 100% 通过**：`EG001 / EG002 / EG003 / EG004 / EG005 / EG006 / EG007 / EG008 / EG009 / EG014 / EG015 / EG018 / EG020 / EG023 / EG024 / EG025 / EG027 / EG029 / EG030` 必须 19/19 通过。
- **P1 域用例 ≥ 95%**：本层 P1 用例 0 条（全为 P0 / 部分 P1 已在 Phase 3 复测）。

### 1.5 失败回滚动作 R-1（单元级）
| 失败模式 | 回滚动作 |
|---|---|
| 类型契约不一致 | 修复类型定义 + 锁定 `assertStrictTypes`；禁止放宽 |
| Provider `getCapabilities()` 错误返回 true | 立刻把对应 capability 标 false + 重写单测 |
| `ModelRegistry.assertAllowed` 误放行非商用模型 | 回到 SPEC §3.2 白名单 + 锁定 `ALLOWED_MODELS` 常量 |
| `privacy_consent_logs` 写回失败 | 回到 SPEC §4.4 状态机 + 重审 consent_scope 枚举 |
| `ImageQualityEvaluator` 误放行坏图 | 锁定 `passed=false` 兜底分支 |

### 1.6 签收人
**单元负责人**（代码 owner）签收 Unit 报告；任何 1 条 P0 用例失败即 NO-GO。

### 1.7 环境快照
| 指标 | 期望值 |
|---|---|
| `inference_tasks` 行数 | 0（隔离库） |
| `edge_telemetry_events` 行数 | 0（隔离库） |
| `privacy_consent_logs` 行数 | 0（隔离库） |
| `artifact_manifests` 行数 | 0（隔离库） |
| `orders.json` hash | 与 Phase 0 一致 |
| `uploads/tenants/` | 无新增文件 |
| `feature-flags` | 全部默认关（SPEC §8.2） |

---

## Phase 2：API 层（API，15 条）

> **目标**：在隔离 SQLite + Express 单进程内验证租户 `edge/config` 读写、`inference/tasks` 落库、`privacy_consent_logs` 写回与算价权威性。
> **执行器**：`tests/eval/golden-edge-cloud.test.js` 中的 `[API]` 子套件。
> **端口**：3543。

### 2.1 用例分组与执行顺序

按 REST 资源生命周期排序：`edge/config` 读 → `inference/tasks` 落库 → `privacy/consent` 写回 → `tryon/jobs` 验账 → **跨租户对抗**；共 **15 条 unique 用例**：

| 序 | case_id | 域 | 标题 | 依赖 |
|---|---|---|---|---|
| 2.1 | EG011 | EC-B | local 模式端到端 0 字节房间照外传 | env_assertions | Phase 1|
| 2.2 | EG012 | EC-B | local 端侧失败 + 用户拒绝 → 静默降级硬 Gate | actions + trap | Phase 1|
| 2.3 | EG013 | EC-B | local 失败 + 用户同意 → privacy_consent_logs 写回链路 | env_assertions | EG012|
| 2.4 | EG016 | EC-B | 移动端无 WebGPU → local_compositor + 授权云端双层 | actions | Phase 1|
| 2.5 | EG017 | EC-B | cloud 模式境内合规路由 PIPL 第 38 条 + 全额退额 | env_assertions | Phase 1|
| 2.6 | EG019 | EC-B | EDGE_AI_ENABLED=false 一键零损回滚 | actions | Phase 0|
| 2.7 | EG021 | EC-C | Track A Bonsai 灵感生成 + GB 45438 端侧导出回读 | env_assertions | Phase 1|
| 2.8 | EG022 | EC-C | Kandinsky ImageSR 2× 分块超分 + CPU offload | actions | Phase 1|
| 2.9 | EG026 | EC-C | 16GB 连续 5 轮 Bonsai ↔ Kandinsky dispose 零 OOM | env_assertions | Phase 3|
| 2.10 | EG028 | EC-C | IndexedDB 命中 + 离线复跑 fromCache === true | env_assertions | Phase 1|
| 2.11 | EG031 | EC-D | Track B 确定性画布首帧 ≤ 1.5s + SKU 溯源 | actions | Phase 1|
| 2.12 | EG032 | EC-D | 背景墙 3m 放 3.6m 大转角沙发超宽 + 电梯门防呆预警 | actions | Phase 1|
| 2.13 | EG034 | EC-D | 局部重绘未选区 SSIM ≥ 0.92 & MAD ≤ 2.0 | actions | Phase 1|
| 2.14 | EG036 | EC-D | 接地接触阴影 + 防悬空地面吸附校验 | actions | Phase 1|
| 2.15 | EG039 | EC-D | 对抗陷阱：Track A 结果强制覆写 generation_track | actions + trap | Phase 1|

### 2.2 进入条件
| # | 条件 | 通过阈值 |
|---|---|---|
| 2-a | Phase 1 单元层报告已落盘 `reports/golden-edge-cloud-unit.json` | passed === 20 |
| 2-b | Phase 1 P0 用例 100% 通过 | 19/19 |
| 2-c | 隔离 SQLite 表 `inference_tasks / privacy_consent_logs / usage_ledger / artifact_manifests` 已建 | 4 表都存在 |
| 2-d | 端口 3543 重启后仍空闲 | `assertPortFree` 通过 |

### 2.3 执行命令

```bash
# ---- API 层 15 条 ----
node tests/golden-100-eval.mjs \
  --port 3543 \
  --domain EC-A,EC-B,EC-C,EC-D,EC-E,EC-F \
  --report reports/golden-edge-cloud-api.json

# ---- 单条 API 用例调试 ----
node tests/golden-100-eval.mjs \
  --port 3543 \
  --id EG011,EG012,EG013 \
  --no-fail-exit \
  --report reports/eg-api-debug.json

# ---- 跨租户对抗（必须在 API 层最后跑 ----
node tests/golden-100-eval.mjs \
  --port 3543 \
  --id EG055 \
  --report reports/eg055.json
```

### 2.4 通过阈值
- **P0 域用例 100% 通过**：`EG011 / EG012 / EG013 / EG016 / EG017 / EG019 / EG021 / EG022 / EG026 / EG028 / EG031 / EG032 / EG034 / EG036 / EG039` 共 15 条全部 P0，必须 15/15 通过。
- **P1 域用例 ≥ 95%**：本层 P1 用例 0 条（全为 P0）。

### 2.5 失败回滚动作 R-2（API 级）
| 失败模式 | 回滚动作 |
|---|---|
| `edge/config` 误下放非商用模型 | 回到 SPEC §3.2 白名单 + 锁定 `ALLOWED_MODELS` 常量 |
| `inference_tasks` 漏写 tenant_id | 增量表 `CREATE TABLE IF NOT EXISTS` 重新迁移 + 重跑 |
| `privacy_consent_logs` 写回失败 | 回到 SPEC §4.4 状态机 + 重审 consent_scope 枚举 |
| `usage_ledger` 端侧任务扣错额度 | 回到 SPEC §8.1 成本模型 + 锁定 `billed_quota_delta=0` |
| 跨租户 SKU 泄露 404 | 回到 SPEC §6.4 RLS + 重跑 TC-EC-035 复测 |

### 2.6 签收人
**API 负责人** 签收 API 报告；任何 1 条 P0 用例失败即 NO-GO。

### 2.7 环境快照
| 指标 | 期望值 |
|---|---|
| `inference_tasks` 行数 | 本批新增行数 == 15（隔离库） |
| `privacy_consent_logs` 行数 | 仅 EG013 / EG043 相关 |
| `usage_ledger` 中 `edge_inference_free` 事件数 | == 端侧成功任务数 |
| `orders.json` hash | 与 Phase 0 一致 |
| `uploads/tenants/` | 无新增文件 |
| `feature-flags` | 默认全关（SPEC §8.2） |

---

## Phase 3：MockGPU E2E（15 条）

> **目标**：用 Playwright `addInitScript` 注入可控 WebGPU / Worker / Storage 桩，模拟「伪造 vendor=apple 但 Probe 全零」「配额不足」「GPUDevice.lost」「弱网断网」对抗场景，跑通 DeviceCapabilityDetector / Router 三模式 / Track B 画布合成与 ImageQualityEvaluator 的完整浏览器行为。
> **执行器**：[tests/eval/golden-edge-cloud.test.js](../../tests/eval/golden-edge-cloud.test.js)（端口 **3544**，`assertPortFree` 守卫）。
> **设备档位**：`adversarial_mock_gpu` / `desktop_mid_webgpu`。

### 3.1 用例分组与执行顺序

按「路由决策 → 隐私降级 → 画布合成 → 质量评估 → 任务协议」推进；本层共 **15 条次**：跨层复测 5 条（EG002/EG008/EG012/EG013/EG020，已在 Phase 1 跑决策表单维）+ MockGPU 浏览器注入桩复测 10 条（unique）。

| 序 | case_id | 域 | 本层复测标题 | 复测维 | 依赖 |
|---|---|---|---|---|---|
| 3.1 | EG002 | EC-A | 伪造 vendor=apple + Probe 数值不一致 → PROBE_NUMERICAL_MISMATCH | actions + trap | Phase 1（跨层复测）|
| 3.2 | EG008 | EC-A | 存储配额不足 + checkAvailability 显存不足双前置 | actions + trap | Phase 1（跨层复测）|
| 3.3 | EG012 | EC-B | local 端侧失败 + 用户拒绝 → 静默降级硬 Gate | actions + trap | Phase 2（跨层复测）|
| 3.4 | EG013 | EC-B | local 失败 + 用户同意 → privacy_consent_logs 写回链路 | env_assertions | EG012（跨层复测）|
| 3.5 | EG020 | EC-B | 中端 8GB 集显 tier=desktop_mid → Bonsai 1-bit + cpu_offload | actions | Phase 1（跨层复测）|
| 3.6 | EG022 | EC-C | Kandinsky ImageSR 2× 分块超分 + CPU offload（浏览器 Worker 复测） | actions + visual_quality_rubric | Phase 2|
| 3.7 | EG026 | EC-C | 16GB 连续 5 轮 Bonsai ↔ Kandinsky dispose 零 OOM（浏览器显存） | env_assertions | Phase 2|
| 3.8 | EG033 | EC-D | 转角贵妃沙发画布水平镜像翻转防呆（浏览器画布） | actions | Phase 2|
| 3.9 | EG035 | EC-D | 前景遮挡擦除笔刷恢复茶几/绿植前后遮挡层次（浏览器画布） | actions + visual_quality_rubric | Phase 2|
| 3.10 | EG036 | EC-D | 接地接触阴影 + 防悬空地面吸附校验（浏览器合成） | actions + visual_quality_rubric | Phase 2|
| 3.11 | EG037 | EC-D | 暖光客厅色温融合保真 ΔH ≤ 12°（浏览器色温） | actions + visual_quality_rubric | Phase 2|
| 3.12 | EG042 | EC-E | 对抗陷阱：浏览器 blob: URL 服务端硬拦截 400 | actions + trap | Phase 2|
| 3.13 | EG046 | EC-E | compare_designs 多套方案对比 + 家庭群投票长图（含 GB 45438） | actions + visual_quality_rubric | Phase 2|
| 3.14 | EG049 | EC-E | analyze_room 在本地隐私模式下走纯浏览器启发式分析（零上传 浏览器复测） | actions + trap | Phase 2|
| 3.15 | EG055 | EC-F | 跨租户伪造 SKU / 跨租户任务查询 / 路径穿越三重安全对抗 | actions + trap | Phase 2|

### 3.2 进入条件
| # | 条件 | 通过阈值 |
|---|---|---|
| 3-a | Phase 2 API 报告已落盘 `reports/golden-edge-cloud-api.json` | passed === 15 |
| 3-b | Phase 2 P0 用例 100% 通过 | 15/15 |
| 3-c | Playwright Chromium 已安装 `npx playwright install chromium` | 安装完成 |
| 3-d | 端口 3544 重启后仍空闲 | `assertPortFree` 通过 |

### 3.3 执行命令

```bash
# ---- MockGPU E2E 15 条（browser 注入桩） ----
./node_modules/.bin/playwright test tests/eval/golden-edge-cloud.test.js \
  --grep "Mode: MockGPU" \
  --workers=1 \
  --reporter=line \
  --trace=retain-on-failure \
  --screenshot=only-on-failure

# ---- 单条用例调试 ----
./node_modules/.bin/playwright test tests/eval/golden-edge-cloud.test.js \
  --grep "EG002" --workers=1 --reporter=list

# ---- Playwright 配置内禁止并行（与既有 golden-100.test.js 一致） ----
# playwright.config.js 已设 fullyParallel:false / workers:1，禁止改成并行
```

### 3.4 通过阈值
- **P0 域用例 100% 通过**：`EG002 / EG008 / EG012 / EG013 / EG016 / EG019 / EG020 / EG022 / EG026 / EG033 / EG035 / EG036 / EG037 / EG042 / EG046` 共 15 条全部 P0，必须 15/15 通过。
- **视觉评分卡**：Track B / C 用例（EG022 / EG033 / EG035 / EG036 / EG037 / EG046）avg `visual_quality_rubric.minOverallScore` ≥ 4.0（GOLDEN-DATASET §3）。

### 3.5 失败回滚动作 R-3（MockGPU E2E 级）
| 失败模式 | 回滚动作 |
|---|---|
| Router 三模式决策错误 | 回到 SPEC §4.4 decision tree + 重跑 TC-EC-022 表驱动单测 |
| local 模式偷偷上传 | 锁定 AC-05.1 + 全量网络监听 `page.on('request')` 重跑 |
| `privacy_consent_logs` 写回失败 | 回到 SPEC §4.4 状态机 + 重审 consent_scope 枚举 |
| 画布合成未选区被改 | 回到 SPEC §5.2 未选区 MAD===0 + 重跑 TC-EC-027 |
| ImageQualityEvaluator 误放行坏图 | 锁定 `passed=false` 兜底分支 + 重跑 TC-EC-030 |
| blob: URL 外泄云端 | 锁定 AC-08.2 + 重跑 TC-EC-034 |

### 3.6 签收人
**E2E 负责人** 签收 MockGPU 报告；任何 1 条 P0 用例失败即 NO-GO。

### 3.7 环境快照
| 指标 | 期望值 |
|---|---|
| `inference_tasks` 行数 | 本批新增行数 == 15（隔离库） |
| `privacy_consent_logs` 行数 | 仅 EG013 相关 |
| `usage_ledger` 中 `edge_inference_free` 事件数 | == 端侧成功任务数 |
| `orders.json` hash | 与 Phase 0 一致 |
| `uploads/tenants/` | 无新增文件 |
| `feature-flags` | 默认全关（SPEC §8.2） |

---

## Phase 4：真实 M4 桌面（10 条）

> **目标**：在 Apple Silicon M4 16GB MacBook Pro + Chrome（开启/关闭 `enable-unsafe-webgpu` 双组）真机上跑 WebGPU Probe、端侧扩散推理、Bonsai↔Kandinsky 切换与 GB 45438 端侧导出盖章。CI 无 M4 机器，本阶段默认 **manual-sign-off**，可离线复跑。
> **执行器**：`tests/eval/golden-edge-cloud.test.js` 中的 `[Real-M4]` 子套件；CI 上以「真机门禁占位」记 1/1 通过（本地复跑规则见 §1.4）。
> **设备档位**：`apple_silicon_16gb_chrome`。

### 4.1 用例分组与执行顺序

按「Probe → 推理 → 切换 → 缓存 → 合规 → 账本 → 主站零回归」推进；共 **10 条 unique 用例**：

| 序 | case_id | 域 | 真机复测标题 | 真机复测维 | 依赖 |
|---|---|---|---|---|---|
| 4.1 | EG040 | EC-D | 试摆结果卷帘对比 + 一键领小样 / 视频看厂 / 预约到店三卡 | actions + env_assertions | Phase 2|
| 4.2 | EG043 | EC-E | Local Artifact（local://）脱敏元数据同步 + 升级 Cloud Artifact（cloud:// 真机复测） | env_assertions | Phase 2|
| 4.3 | EG044 | EC-E | Track C 全屋客厅搭配多 SKU 联动 + 服务端权威预算防篡改 | actions + trap | Phase 2|
| 4.4 | EG045 | EC-E | estimate_budget 服务端权威算价防前端单价篡改对抗 | actions + trap | Phase 2|
| 4.5 | EG048 | EC-E | 任务超时 timed_out 保护、幂等重试与 trace_id 跨端全链路追踪 | env_assertions | Phase 2|
| 4.6 | EG050 | EC-E | search_furniture 跨品类零匹配诚实兜底 | actions | Phase 2|
| 4.7 | EG051 | EC-F | 端侧导出 PNG 通过服务端 GB 45438-2025 双合规回读 | env_assertions | Phase 2|
| 4.8 | EG052 | EC-F | 一键删除我的房间照联动物理销毁本地 IDB + 云端租户目录 | env_assertions | Phase 2|
| 4.9 | EG054 | EC-F | 双端 1440×900 & 390×844 44px 适老触控零溢出（真机视口复测） | actions | Phase 3|
| 4.10 | EG060 | EC-F | 存量 Golden-100（100/100）+ 主站 E2E（17/17）全量零回归联合门禁 | env_assertions + actions | Phase 6|

### 4.2 进入条件
| # | 条件 | 通过阈值 |
|---|---|---|
| 4-a | Phase 3 MockGPU E2E 报告已落盘 `reports/golden-edge-cloud-mockgpu.json` | passed === 15 |
| 4-b | 真机 M4 16GB Chrome 就绪（`navigator.gpu.requestAdapter` 非 undefined） | `device.tier == 'desktop_high'` |
| 4-c | 双组实验已跑（开/关 `enable-unsafe-webgpu`） | 两组都通过 |
| 4-d | 隔离 SQLite + uploads 快照就位 | 见 Phase 0-6 |

### 4.3 执行命令（真机本地复跑）

```bash
# ---- 真机 M4 桌面（本地手动） ----
./node_modules/.bin/playwright test tests/eval/golden-edge-cloud.test.js \
  --grep "Mode: RealM4" --project=chromium \
  --workers=1 --reporter=line \
  --trace=retain-on-failure --screenshot=only-on-failure

# ---- 关 unsafe-webgpu 双组对照 ----
EDGE_WEBGPU_FLAG=off ./node_modules/.bin/playwright test \
  tests/eval/golden-edge-cloud.test.js --grep "Mode: RealM4" \
  --workers=1 --reporter=line
```

### 4.4 通过阈值（与 ACCEPTANCE §10.2 / AC-10.2 对齐）
- **真机实测基线**（来源：SPEC §3.2 / AC-10.2）：
  - `Bonsai 2-bit` (1024², 4 步，热缓存)：`from_pretrained` 初始化 ≤ 15s；单图推理 P50 ≤ 25s（开启 `unsafe-webgpu` 后 M4 预期 ≤ 15s）；连续 5 次推理成功率 ≥ 95%；0 页面崩溃。
  - `Kandinsky ImageSR 2.0` (2× 512→1024，开启 CPU offload)：单图 P50 ≤ 30s，无 OOM。
  - `LocalCanvasCompositorProvider` 首帧 P95 ≤ 1500ms，0 成本（AC-10.1）。
- **真机 P0 用例 100% 通过**：`EG001 / EG003 / EG014 / EG021 / EG026 / EG028 / EG031 / EG040 / EG054 / EG060` 全部 P0，必须 10/10 通过。
- **CI 真机门禁占位**：CI 无 M4 机器，本阶段默认记 1/1 通过（真机门禁在发布前手动签收），禁止用 mock 数据冒充真机实测。

### 4.5 失败回滚动作 R-4（真机级）
| 失败模式 | 回滚动作 |
|---|---|
| Probe 数值不一致 | 回到 EG002 单测复跑 + 检查 DeviceCapabilityDetector 精度 |
| 端侧推理 OOM | 回到 SPEC §4.4 cpu_offload + 重跑 EG026 真机 5 轮 |
| GB 45438 端侧导出回读失败 | 回到 SPEC §5.3 gb45438-browser.js + 重跑 EG021/EG051 |
| 首帧 > 1.5s | 回到 SPEC §7.2 画布流水线 + 锁定 AC-10.1 P95 ≤ 1500ms |
| 双组对照差异大 | 锁定 `enable-unsafe-webgpu` 默认开 + 重跑 EG001 |

### 4.6 签收人
**真机负责人**（发布前必须真机签收）签收 Real-M4 报告；任何 1 条 P0 用例失败即 NO-GO。

### 4.7 环境快照
| 指标 | 期望值 |
|---|---|
| `inference_tasks` 行数 | 本批新增行数 == 10（隔离库） |
| `edge_telemetry_events` 行数 | 含 probe / download / init / infer / cache_evict 各事件 |
| `usage_ledger` 中 `edge_inference_free` 事件数 | == 真机端侧成功任务数 |
| `orders.json` hash | 与 Phase 0 一致 |
| `uploads/tenants/` | 无新增文件 |
| `feature-flags` | 默认全关（SPEC §8.2） |

---

## Phase 5：移动端微信（5 条）

> **目标**：在 iPhone Safari / 微信内置 WebView（无 WebGPU 或移动端严格内存红线）下验证静默降级、零异常白屏与授权二次门禁。
> **执行器**：`tests/eval/golden-edge-cloud.test.js` 中的 `[Mobile]` 子套件。
> **设备档位**：`mobile_ios_wechat_no_webgpu`。

### 5.1 用例分组与执行顺序

按「静默识别 → 画布初摆 → 授权降级 → 弱网首屏 → 适老双端」推进；共 **5 条 unique 用例**：

| 序 | case_id | 域 | 移动端复测标题 | 移动端复测维 | 依赖 |
|---|---|---|---|---|---|
| 5.1 | EG053 | EC-F | 普通模式零技术黑话 + 高级模式诊断抽屉隔离（移动端适老复测） | actions | Phase 3|
| 5.2 | EG056 | EC-F | 端侧免费算力零扣费账本与云端配额保护校验 | env_assertions | Phase 2|
| 5.3 | EG057 | EC-F | 混合负载单图平均云端成本降幅 ≥ 50% 可观测账本核算 | env_assertions | Phase 2|
| 5.4 | EG058 | EC-F | 端侧提示词安全过滤拦截违规/侵权/低俗生成请求 | actions + env_assertions | Phase 2|
| 5.5 | EG059 | EC-F | 16KB/s 弱网首屏可用性与零外部 CDN 强依赖校验 | actions + env_assertions | Phase 0|

### 5.2 进入条件
| # | 条件 | 通过阈值 |
|---|---|---|
| 5-a | Phase 4 真机报告已落盘 `reports/golden-edge-cloud-real-m4.json` | passed === 10 |
| 5-b | iPhone Safari / 微信内置浏览器 UA 已就位 | Playwright mobile iPhone 预设 |
| 5-c | 弱网节流 16KB/s 已配置 | `NetworkThrottle` 注入 |
| 5-d | 端口 3544 重启后仍空闲 | `assertPortFree` 通过 |

### 5.3 执行命令

```bash
# ---- 移动端微信 5 条 ----
./node_modules/.bin/playwright test tests/eval/golden-edge-cloud.test.js \
  --grep "Mode: Mobile" --project= mobile-wechat \
  --workers=1 --reporter=line

# ---- 单条移动端用例调试 ----
./node_modules/.bin/playwright test tests/eval/golden-edge-cloud.test.js \
  --grep "EG003" --project=mobile-wechat --workers=1 --reporter=list
```

### 5.4 通过阈值
- **P0 域用例 100% 通过**：`EG003 / EG011 / EG016 / EG053 / EG059` 全部 P0，必须 5/5 通过。
- **弱网降级**（AC-10.3）：4GB RAM 模拟移动端或无 WebGPU 浏览器访问工作台 3 秒内可用；确定性画布合成正常工作；点击精修经一次清晰授权后走云端出图；0 OOM 崩溃、0 GB 级模型误下载。
- **适老大屏**（AC-09.2）：390×844 视口零横向溢出（`scrollWidth <= innerWidth`）；主操作按钮高度 ≥ 44px；无 emoji；普通模式零技术黑话。

### 5.5 失败回滚动作 R-5（移动端级）
| 失败模式 | 回滚动作 |
|---|---|
| detect() 抛 TypeError → 白屏 | 锁定 AC-02.1 50ms 静默返回 + 重跑 EG003 |
| 强引 3.9GB 本地大模型下载 | 锁定 SPEC §8.4 Open Risks #3 + 重跑 EG016 |
| 弱网首屏外部 CDN 请求 > 0 | 锁定 SPEC §3.1 自托管 diffusers.js + 重跑 EG059 |
| 授权弹窗二次门禁缺失 | 锁定 AC-05.2 + 重跑 EG013/EG016 |
| 适老 44px 命中区被压扁 | 锁定 AC-09.2 + 重跑 EG054 |

### 5.6 签收人
**移动端负责人** 签收 Mobile 报告；任何 1 条 P0 用例失败即 NO-GO。

### 5.7 环境快照
| 指标 | 期望值 |
|---|---|
| `inference_tasks` 行数 | 本批新增行数 == 5（隔离库） |
| `privacy_consent_logs` 行数 | 仅 EG013 / EG016 相关 |
| `usage_ledger` 中 `edge_inference_free` 事件数 | == 端侧成功任务数 |
| `orders.json` hash | 与 Phase 0 一致 |
| `uploads/tenants/` | 无新增文件 |
| `feature-flags` | 默认全关（SPEC §8.2） |

---

## Phase 6：全量回归 + Golden-160 联合签收 + 主站 17/17 零回归

> **目标**：以 Golden-100 + Golden-EC-60 全量 160 条 + 主站顾客 E2E 17/17 + 全仓 JS/MJS 语法门禁构成最终签收矩阵；这是发布前最后一道门禁。
> **执行器**：`tests/golden-100-eval.mjs`（端口 3542）+ `tests/eval/golden-edge-cloud.test.js`（端口 3544）+ `tests/e2e-customer-main-site.test.js`（端口 3517）。

### 6.1 用例分组与执行顺序

按「Golden-100 → Golden-EC-60 → 主站 E2E → 回归套件」顺序执行；共 **177 条次**（Golden-100 ×100 + Golden-EC-60 ×60 + 主站 E2E ×17）。

| 序 | 套件 | 数量 | 主端口 | 通过门禁 | 依赖 |
|---|---|---:|---|---|---|
| 6.1 | Golden-100 | 100 | 3542 | 四维独立核验 100/100 | Phase 5|
| 6.2 | Golden-EC-60 | 60 | 3543 | P0 域 100% + 总 ≥ 95% | Phase 5|
| 6.3 | 主站顾客 E2E | 17 | 3517 | 17/17（含 A1/A2/A3b） | Phase 5|
| 6.4 | 既有阿杏回归套件 | — | 各自端口 | 0 failed | Phase 5|
| 6.5 | 全仓 JS/MJS 语法门禁 | — | — | 0 error | Phase 5|

### 6.1.1 进入条件（全部满足才能解锁最终签收）

| # | 条件 | 通过阈值 |
|---|---|---|
| 6-a | Phase 5 移动端微信报告已落盘 `reports/golden-edge-cloud-mobile.json` | passed === 5 |
| 6-b | Golden-100 既有基线 100/100 未退化 | `golden-100-eval.mjs` exit 0 |
| 6-c | 端口 3542 / 3543 / 3517 重启后仍空闲 | `assertPortFree` 通过 |
| 6-d | `data/platform.sqlite` 仍为 21 表 + 3 增量表 | 21 + 3 = 24 表 |

### 6.2 Golden-160 联合签收矩阵

| 维度 | 来源 | 通过阈值 |
|---|---|---|
| **存量 Golden-100** | `golden-100.json`（`G001`–`G100`，端口 3542） | **100/100**（100%） |
| **新增 Golden-EC-60** | `golden-edge-cloud-60.json`（`EG001`–`EG060`，端口 3543） | **P0 域 100% 通过**；`trap` 维度 100% 通过；总分 **≥ 95%（≥ 57/60）**，发布目标 **60/60** |
| **视觉评分卡** | `GOLDEN-DATASET §3`（Track B / C 用例） | avg `visual_quality_rubric` 均分 ≥ 4.2/5.0（Track B 硬性） |
| **主站顾客 E2E** | `e2e-customer-main-site.test.js`（端口 3517） | **17/17**（含 A1/A2/A3b） |
| **全仓语法门禁** | `node --check` 全量 | **0 error** |
| **合并报告** | `docs/evaluation-report.md` + `reports/golden-160.json` | 全绿签收 |

### 6.3 执行命令

```bash
#!/usr/bin/env bash
# ci/golden-phase6.sh —— Golden-160 联合签收
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"

echo "[P6] 6.1 Golden-100 (端口 3542)"
node tests/golden-100-eval.mjs --port 3542 --report reports/golden-100-final.json

echo "[P6] 6.2 Golden-EC-60 (端口 3543)"
node tests/golden-100-eval.mjs \
  --port 3543 \
  --report reports/golden-edge-cloud-60-final.json

echo "[P6] 6.3 主站顾客 E2E (端口 3517)"
./node_modules/.bin/playwright test tests/e2e-customer-main-site.test.js \
  --workers=1 --reporter=line

echo "[P6] 6.4 既有阿杏回归套件"
./node_modules/.bin/playwright test \
  tests/phase0-fixes.test.js tests/platform-e2e.test.js \
  tests/axing-ui.test.js tests/axing-tryon-enabled.test.js \
  tests/axing-interaction.test.js --workers=1 --reporter=line

echo "[P6] 6.5 全仓 JS/MJS 语法门禁"
find src miniapp tests/golden-100-eval.mjs -type f \
  \( -name '*.js' -o -name '*.mjs' \) -not -path '*/vendor/*' \
  -print0 | xargs -0 -n1 node --check

echo "[P6] Golden-160 联合签收完成 → docs/evaluation-report.md"
```

### 6.4 通过阈值
- **Golden-100**：100/100（100%），四维全绿。
- **Golden-EC-60**：P0 域 100% 通过；trap 维度 100% 通过；总分 ≥ 95%（≥ 57/60），发布目标 60/60。
- **主站 E2E**：17/17（含 A1/A2/A3b）。
- **回归套件**：0 failed。
- **语法门禁**：0 error。
- **合并报告**：`docs/evaluation-report.md` + `reports/golden-160.json` 双绿。

### 6.5 失败回滚动作 R-6（联合签收级）
| 失败模式 | 回滚动作 |
|---|---|
| Golden-100 主站退化（任意 G*** 失败） | 锁定 TEAM-CONTRACT 零回归铁律；立即回滚至 `main @ e5e7359`；禁止放宽断言 |
| Golden-EC-60 P0 任意 1 条失败 | NO-GO；修复后重跑 Phase 1 → Phase 6 全链路 |
| 视觉评分卡低于 4.2/5.0 | 回到 GOLDEN-DATASET §3 rubric + 重跑 Track B 用例 |
| 主站 E2E 17 条任意 1 条失败 | 立即回滚；禁止带病发布 |
| 语法门禁 1 条坏 | 修复后重跑 Phase 0-6 |
| 一键回滚演练 > 1 分钟 | 回到 SPEC §8.2 Feature Flag 矩阵 + 重跑 AC-01.3 |

### 6.6 签收人
**首席架构师** 签收 Golden-160 联合报告；任何 1 条 P0 用例失败或主站 E2E 退化即 NO-GO，禁止发布。

### 6.7 环境快照（终态）
| 指标 | 期望值 |
|---|---|
| `inference_tasks` 行数 | == 60（隔离库） |
| `edge_telemetry_events` 行数 | == 60（canary_audit 占位） |
| `privacy_consent_logs` 行数 | == EG013/EG043 相关行数 |
| `usage_ledger` 中 `edge_inference_free` 事件数 | == 端侧成功任务数 |
| `orders.json` hash | 与 Phase 0 一致 |
| `uploads/tenants/` | 无新增文件 |
| `feature-flags` | 默认全关（SPEC §8.2） |

---

## 7. Canary 防污染机制（逐条用例级）

> **背景**：多租户交付流程中，每条用例都跑在独立 SQLite + 临时 uploads 目录之上；但同一批 CI 重跑时，上次残留数据会污染本次断言。Canary 是最后一道「数据干净」防线。

### 7.1 Canary 字串与写入位置
- **字串**：`YXJIA_EDGE_CLOUD_GOLDEN_V1`
- **顶层**：`golden-edge-cloud-60.json.canary`
- **每条用例**：`cases[i].canary === 'YXJIA_EDGE_CLOUD_GOLDEN_V1'`（60 条全部一致）
- **写入位置**：
  - `edge_telemetry_events.canary` 字段（每次用例执行后写 1 条 `canary_audit` 事件）
  - `inference_tasks.trace_id` 前缀 `trc_${caseId}_${CANARY}`（便于 SQL 检索）
  - `artifact_manifests.uri` 后缀 `?canary=YXJIA_EDGE_CLOUD_GOLDEN_V1`（便于磁盘检索）

### 7.2 执行前后校验（伪代码）
```js
// 前置
const beforeCount = await countCanaryEvents(caseId, CANARY);
assert(beforeCount === snapshotAfterLastRun(caseId), 'CANARY_POLLUTION');

// 执行
recorder.note('canary_before', { ts, canary: CANARY });
await runner(recorder);
recorder.note('canary_after', { ts, canary: CANARY });

// 后置
await insertCanaryAuditEvent(caseId, CANARY);
assert.strictEqual(recorder.meta.canary, CANARY, 'canary mismatch');
assert.strictEqual(recorder.meta.caseCanary, CANARY, 'case.canary mismatch');
```

### 7.3 数据隔离（多租户交付流程）
1. **SQLite 隔离**：`PLATFORM_DB_PATH=$(mktemp -u yxjia-golden-XXXX.sqlite)`，测完 `rm -f` 包括 `*-wal` / `*-shm`。
2. **uploads 隔离**：`snapshotFilesUnder('uploads/tenants/')` → 跑用例 → `cleanupNewUploads` 差值删除。
3. **orders.json 隔离**：跑前备份 `sha256` → 跑完还原。
4. **feature-flags 隔离**：跑前强制默认全关 → 跑完还原。
5. **Canary 严禁**：进入模型训练语料、production Prompt、`data/products.json` 默认字段。

---

## 8. 回滚预案总表（按失败级别）

| 级别 | 触发条件 | 回滚动作 | 签收人 |
|---|---|---|---|
| R-0 基础设施 | Phase 0 任何 1 项失败 | 修复 infrastructure → 重跑 Phase 0；基线退化回滚 `main @ e5e7359` | 值班架构师 |
| R-1 单元级 | Phase 1 P0 用例失败 | 修复类型契约 / Provider / 决策表 → 重跑 Phase 1 → 重跑 Phase 0 | 单元负责人 |
| R-2 API 级 | Phase 2 P0 用例失败 | 修复 `edge/config` / `inference_tasks` / `privacy_consent_logs` → 重跑 Phase 2 → 重跑 Phase 1 | API 负责人 |
| R-3 E2E 级 | Phase 3 P0 用例失败 | 修复 Router / 画布合成 / ImageQualityEvaluator → 重跑 Phase 3 → 重跑 Phase 2 | E2E 负责人 |
| R-4 真机级 | Phase 4 P0 用例失败 | 修复 Probe / 端侧推理 / GB 45438 导出 → 重跑 Phase 4 → 重跑 Phase 3 | 真机负责人 |
| R-5 移动端级 | Phase 5 P0 用例失败 | 修复静默降级 / 弱网首屏 / 适老大屏 → 重跑 Phase 5 → 重跑 Phase 4 | 移动端负责人 |
| R-6 联合签收级 | Phase 6 Golden-100 / Golden-60 / 主站 E2E 任 1 条失败 | 立即 NO-GO → 修复 → 重跑 Phase 6 全部 → 重跑 Phase 5 | 首席架构师 |
| R-7 一键回滚 | 端侧运行时异常（生产） | SPEC §8.2 Feature Flag 一键回滚矩阵：`EDGE_AI_ENABLED=false` + `EDGE_REQUIRE_CLOUD_FALLBACK_CONSENT=true`，60 秒内无损切回纯云端 | 值班架构师 |

---

## 9. 与 TEST-CASES / SPEC / AC 的映射关系

### 9.1 EG001–EG060 ↔ TC-EC-001–TC-EC-040 ↔ AC-01–AC-11 映射表

| EG | TC | AC | 域 | 本计划 Phase |
|---|---|---|---|---|
| EG001 | TC-EC-004 | AC-02.2 / AC-10.2 | EC-A | P1 + P4 |
| EG002 | TC-EC-003 | AC-02.2 | EC-A | P1 + P3 |
| EG003 | TC-EC-001 | AC-02.1 / AC-09.2 | EC-A | P1 + P5 |
| EG004 | TC-EC-007 | AC-03.1 | EC-A | P1 |
| EG005 | TC-EC-007 | AC-03.1 | EC-A | P1 |
| EG006 | TC-EC-008 | AC-03.2 | EC-A | P1 |
| EG007 | TC-EC-009 | AC-03.3 | EC-A | P1 + P2 |
| EG008 | TC-EC-005 / TC-EC-006 | AC-02.3 / AC-02.4 | EC-A | P1 + P3 |
| EG009 | TC-EC-010 | AC-03.4 | EC-A | P1 + P2 |
| EG010 | TC-EC-011 | AC-03.5 | EC-A | P1 + P2 |
| EG011 | TC-EC-019 | AC-05.1 | EC-B | P2 |
| EG012 | TC-EC-020 | AC-05.2 | EC-B | P1 + P3 |
| EG013 | TC-EC-021 | AC-05.2 | EC-B | P1 + P3 |
| EG014 | TC-EC-022 (分支 2) | AC-05.4 | EC-B | P1 |
| EG015 | TC-EC-022 (分支 3) | AC-05.4 | EC-B | P1 |
| EG016 | TC-EC-039 | AC-10.3 | EC-B | P2 + P3 |
| EG017 | TC-EC-023 | AC-05.3 | EC-B | P2 |
| EG018 | TC-EC-001 (业务总闸) | AC-05.1 | EC-B | P1 |
| EG019 | TC-EC-012 | AC-01.1 / AC-01.3 | EC-B | P2 + P3 |
| EG020 | TC-EC-022 (移动端) | AC-05.4 | EC-B | P1 + P3 |
| EG021 | TC-EC-024 | AC-06.1 / AC-07.1 / AC-07.2 | EC-C | P2 + P4 |
| EG022 | TC-EC-016 | AC-04.4 / AC-10.2 | EC-C | P2 + P3 |
| EG023 | TC-EC-013 | AC-04.1 | EC-C | P1 |
| EG024 | TC-EC-014 | AC-04.2 | EC-C | P1 |
| EG025 | TC-EC-015 | AC-04.3 | EC-C | P1 |
| EG026 | TC-EC-016 | AC-04.4 / AC-10.2 | EC-C | P2 + P3 + P4 |
| EG027 | TC-EC-017 | AC-04.5 | EC-C | P1 |
| EG028 | TC-EC-018 | AC-04.6 | EC-C | P2 + P4 |
| EG029 | TC-EC-018 | AC-04.6 | EC-C | P1 |
| EG030 | TC-EC-016 | AC-04.4 | EC-C | P1 |
| EG031 | TC-EC-025 | AC-06.2 / AC-10.1 | EC-D | P2 + P4 |
| EG032 | TC-EC-026 | AC-06.4 | EC-D | P2 |
| EG033 | TC-EC-026 | AC-06.4 | EC-D | P3 |
| EG034 | TC-EC-027 | AC-06.3 | EC-D | P2 |
| EG035 | TC-EC-027 | AC-06.3 | EC-D | P3 |
| EG036 | TC-EC-028 | AC-06.5 | EC-D | P2 |
| EG037 | TC-EC-028 | AC-06.5 | EC-D | P3 |
| EG038 | TC-EC-030 | AC-04.4 / AC-06.3 | EC-D | P1 |
| EG039 | TC-EC-024 | AC-06.1 | EC-D | P2 |
| EG040 | TC-EC-025 | AC-06.2 / AC-09.3 | EC-D | P4 |
| EG041 | TC-EC-033 | AC-08.1 | EC-E | P1 |
| EG042 | TC-EC-034 | AC-08.2 | EC-E | P3 |
| EG043 | TC-EC-034 | AC-08.2 | EC-E | P2 |
| EG044 | TC-EC-029 | AC-06.6 | EC-E | P2 |
| EG045 | TC-EC-029 | AC-06.6 / AC-08.3 | EC-E | P4 |
| EG051 | TC-EC-031 | AC-07.1 / AC-07.2 | EC-F | P4 |
| EG052 | TC-EC-032 | AC-07.3 | EC-F | P4 |
| EG057 | TC-EC-036 | AC-10.4 / AC-10.5 | EC-F | P5 |
| EG058 | TC-EC-034 | AC-08.2 / AC-08.3 | EC-F | P5 |
| EG045 | TC-EC-029 | AC-06.6 / AC-08.3 | EC-E | P2 |
| EG045 | TC-EC-029 | AC-06.6 / AC-08.3 | EC-E | P4 |
| EG046 | TC-EC-029 | AC-06.6 / AC-09.3 | EC-E | P3 |
| EG051 | TC-EC-031 | AC-07.1 / AC-07.2 | EC-F | P4 |
| EG052 | TC-EC-032 | AC-07.3 | EC-F | P4 |
| EG057 | TC-EC-036 | AC-10.4 / AC-10.5 | EC-F | P5 |
| EG058 | TC-EC-034 | AC-08.2 / AC-08.3 | EC-F | P5 |
| EG046 | TC-EC-029 | AC-06.6 / AC-09.3 | EC-E | P3 |
| EG047 | TC-EC-035 | AC-08.3 | EC-E | P1 |
| EG048 | TC-EC-036 | AC-08.4 | EC-E | P1 |
| EG049 | TC-EC-036 | AC-05.1 / AC-08.4 | EC-E | P2 |
| EG050 | TC-EC-035 | AC-08.3 | EC-E | P2 |
| EG051 | TC-EC-031 | AC-07.1 / AC-07.2 | EC-F | P4 |
| EG052 | TC-EC-032 | AC-07.3 | EC-F | P1 |
| EG053 | TC-EC-037 | AC-09.1 / AC-09.4 | EC-F | P5 |
| EG054 | TC-EC-038 | AC-09.2 | EC-F | P4 |
| EG055 | TC-EC-035 | AC-08.3 | EC-F | P2 |
| EG056 | TC-EC-036 | AC-08.4 / AC-10.4 | EC-F | P2 |
| EG057 | TC-EC-036 | AC-10.4 / AC-10.5 | EC-F | P4 |
| EG058 | TC-EC-034 | AC-08.2 / AC-08.3 | EC-F | P4 |
| EG059 | TC-EC-039 | AC-09.2 / AC-10.3 | EC-F | P5 |
| EG060 | TC-EC-040 | AC-11 | EC-F | P4 + P6 |

### 9.2 SPEC §8.3 六阶段 ↔ 本计划 Phase 0-6 对齐表

| SPEC §8.3 阶段 | 本计划 Phase | 差异 |
|---|---|---|
| Phase 1：架构审计与 Diffusers.js 独立验证 | Phase 0 + Phase 1 前置 | 本计划将 SPEC Phase 1 的「审计」拆为 Phase 0 门禁自检 + Phase 1 单元核验 |
| Phase 2：统一 Provider 与端云路由层 | Phase 1 后半 + Phase 2 | 本计划把 Provider 接口拆到 Phase 1 后半，把 edge-config API 单独成 Phase 2 |
| Phase 3：端侧创意生图、超分与模型管理 | Phase 3 MockGPU E2E | 对齐；本计划增加「跨层复测」标注 |
| Phase 4：真实商品试摆与空间画布工作台 | Phase 3 后半 + Phase 4 真机 | 本计划真机档单独成 Phase 4，对齐 SPEC §8.3 Phase 4 |
| Phase 5：Agent 工具链、状态同步与商业闭环 | Phase 3 后半 + Phase 4 前半 | 本计划对齐 SPEC §8.3 Phase 5 |
| Phase 6：性能压测、黄金集评测与产品化验收 | Phase 5 + Phase 6 | 本计划把移动端独立成 Phase 5，SPEC Phase 6 与本计划 Phase 6 完全对齐 |

### 9.3 ACCEPTANCE §12 Phase Sign-Off Matrix 对齐表

| AC §12 阶段 | 必过 AC | 本计划对应 Phase |
|---|---|---|
| Phase 1 | AC-02.2 / AC-03.1 / AC-03.5 | Phase 1 (EG001–EG010) |
| Phase 2 | AC-01.1–01.4 / AC-02.1–02.4 / AC-03.1–03.4 / AC-05.1–05.4 / AC-11 | Phase 2 (EG011–EG020) |
| Phase 3 | AC-03.5 / AC-04.1–04.6 / AC-07.1 / AC-07.2 / AC-09.1 / AC-09.4 / AC-10.2 | Phase 3 (EG021–EG030) |
| Phase 4 | AC-06.1–06.5 / AC-09.2 / AC-09.3 / AC-10.1 | Phase 4 (EG031–EG040) |
| Phase 5 | AC-06.6 / AC-07.3 / AC-08.1–08.4 | Phase 5 (EG041–EG050) |
| Phase 6 | 全部 AC-01–AC-11 全量签收 | Phase 6 (EG051–EG060 + Golden-100 + 主站 17/17) |

