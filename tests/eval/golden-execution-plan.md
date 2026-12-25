# Golden 执行计划索引页（tests/eval/golden-execution-plan.md）

> **索引对象**：[docs/spec/GOLDEN-EXECUTION-PLAN-edge-cloud.md](../docs/spec/GOLDEN-EXECUTION-PLAN-edge-cloud.md)（主文档）
> **配套规范**：[SPEC-edge-cloud-furniture-agent.md](../docs/spec/SPEC-edge-cloud-furniture-agent.md) ｜ [ACCEPTANCE-CRITERIA-edge-cloud.md](../docs/spec/ACCEPTANCE-CRITERIA-edge-cloud.md) ｜ [GOLDEN-DATASET-edge-cloud.md](../docs/spec/GOLDEN-DATASET-edge-cloud.md) ｜ [TEST-CASES-edge-cloud.md](../docs/spec/TEST-CASES-edge-cloud.md)
> **机器可执行清单**：[golden-edge-cloud-60.json](./golden-edge-cloud-60.json)（60 条 `EG001`–`EG060`，`evalPort=3543`，`canary=YXJIA_EDGE_CLOUD_GOLDEN_V1`）
> **执行器**：[golden-edge-cloud.test.js](./golden-edge-cloud.test.js)（Playwright，端口 **3544**，`assertPortFree` 守卫）
> **存量执行器**：[golden-100-eval.mjs](../tests/golden-100-eval.mjs)（端口 **3542**，CLI 同构 `--domain / --id / --no-fail-exit`）
> **Golden-160 联合签收**：`golden-100.json`（100 条 `G001`–`G100`，端口 3542）+ 本 60 条（端口 3543）＝ **160 条**

---

## Phase 0–6 端口分配与责任人

| Phase | 层 / 域 | unique 用例数 | 主端口 | Playwright port | 通过门禁 | 签收人 |
|---|---|---:|---|---|---|---|
| **Phase 0** | 门禁自检（node --check / 端口守卫 / git status） | — | 3542/3543 | — | 0 error | 值班架构师 |
| **Phase 1** | 单元层（Unit 类型契约 / Provider 接口 / 缓存统计 / 水印纯函数） | 20 | 3543 | — | P0 100% | 单元负责人 |
| **Phase 2** | API 层（API tenant edge/config 读写 / inference/tasks 落库 / privacy_consent_logs 写回） | 15 | 3543 | — | P0 100% | API 负责人 |
| **Phase 3** | MockGPU E2E（三模式路由 / Track B 画布合成 / ImageQualityEvaluator） | 15（含 5 条跨层复测） | 3543 | **3544** | P0 100% | E2E 负责人 |
| **Phase 4** | 真实 M4 桌面（Apple Silicon M4 16GB Chrome 真机 WebGPU） | 10 | 3543 | **3544** | P0 100% | 真机负责人 |
| **Phase 5** | 移动端微信（Mobile Safari / 微信 WebView 无 WebGPU 静默降级 + 零异常白屏） | 5 | 3543 | **3544** | P0 100% | 移动端负责人 |
| **Phase 6** | 全量回归 + Golden-160（Golden-100 + Golden-EC-60）联合签收 + 主站 17/17 零回归 | 60+100+17 | 3542/3543/3517 | — | Golden-160 全绿 | 首席架构师 |

> **计数约定**：60 条 unique 用例在 5 个 Phase 表中每条只出现一次（unique = P1×20 + P2×15 + P3×10 + P4×10 + P5×5 = **60 条 unique**）；另有 **5 条跨层复测用例**（`EG002 / EG008 / EG012 / EG013 / EG020`）在 Phase 1 以「决策表 / 类型契约」单维核验、在 Phase 3 以「浏览器注入桩行为」复测。20+15+15+10+5 = **65 条次**，unique = **60 条**，与 `golden-edge-cloud-60.json` 一一对应。

---

## 端口防防撞总表

| 端口 | 归属 | 守卫 | 备注 |
|---|---|---|---|
| `3000` | 主站默认 webServer | `playwright.config.js webServer` | 禁止改并行 |
| `3517` | 主站顾客 E2E `e2e-customer-main-site.test.js` | `assertPortFree` | 17 条 |
| `3540` | `tests/phase0-fixes.test.js` | `assertPortFree` | 既有 |
| `3541` | `tests/platform-e2e.test.js` | `assertPortFree` | 既有 |
| `3542` | `tests/golden-100-eval.mjs`（Golden-100） | `assertPortFree` | 100 条 |
| `3543` | **Golden-60 评测端口**（`manifest.evalPort`） | `assertPortFree` | API/单元层 |
| `3544` | **Golden-60 浏览器执行端口**（`golden-edge-cloud.test.js`） | `assertPortFree` | MockGPU/E2E/真机/移动端 |
| `3545` | `TC-EC-011` 中国大陆境内镜像 mock 服务器 | `assertPortFree` | Range 206 + CORS |
| `3550` 起 | 新测试自选 | `assertPortFree` | TEAM-CONTRACT |

---

## Canary 防污染机制（全局约束）

- **字串**：`YXJIA_EDGE_CLOUD_GOLDEN_V1`（来源：`golden-edge-cloud-60.json` 顶层 `canary` 字段 + 每条 case 的 `canary` 字段）
- **执行纪律**：每条 case 跑完后物理清理本次新增的 `uploads/tenants/` 文件（`cleanupNewUploads`，沿用 `golden-100-eval.mjs` 同款快照差值法）。
- **隔离数据**：用 `os.tmpdir()` 独立 SQLite 文件，测完删除 `*-wal` / `*-shm`，不污染 `data/platform.sqlite`。
- **Canary 字串严禁**：进入模型训练语料、production Prompt、`data/products.json` 默认字段。

---

## 快速命令入口

```bash
# Phase 0 门禁自检
./ci/golden-phase0.sh

# Phase 1 单元层 20 条
node tests/golden-100-eval.mjs --port 3543 --domain EC-A,EC-B,EC-C,EC-D,EC-E,EC-F --report reports/golden-edge-cloud-unit.json

# Phase 2 API 层 15 条
node tests/golden-100-eval.mjs --port 3543 --domain EC-A,EC-B,EC-C,EC-D,EC-E,EC-F --report reports/golden-edge-cloud-api.json

# Phase 3 MockGPU E2E 15 条
./node_modules/.bin/playwright test tests/eval/golden-edge-cloud.test.js --grep "Mode: MockGPU" --workers=1 --trace=retain-on-failure --screenshot=only-on-failure

# Phase 4 真机 M4 桌面 10 条（本地手动，CI 占位 1/1）
./node_modules/.bin/playwright test tests/eval/golden-edge-cloud.test.js --grep "Mode: RealM4" --project=chromium --workers=1

# Phase 5 移动端微信 5 条
./node_modules/.bin/playwright test tests/eval/golden-edge-cloud.test.js --grep "Mode: Mobile" --project=mobile-wechat --workers=1

# Phase 6 Golden-160 联合签收
./ci/golden-phase6.sh
```

---

## 与主文档的对应关系

| 章节 | 主文档位置 | 本索引对应 |
|---|---|---|
| Phase 0 门禁自检 | [GOLDEN-EXECUTION-PLAN-edge-cloud.md §0](../../docs/spec/GOLDEN-EXECUTION-PLAN-edge-cloud.md#phase-0门禁自检进入所有-phase-的前置闸门) | §Phase 0–6 端口分配与责任人 |
| Phase 1 单元层 | [GOLDEN-EXECUTION-PLAN §Phase 1](../../docs/spec/GOLDEN-EXECUTION-PLAN-edge-cloud.md#phase-1单元层unit20-条) | 本索引 §Phase 0–6 |
| Phase 2 API 层 | [GOLDEN-EXECUTION-PLAN §Phase 2](../../docs/spec/GOLDEN-EXECUTION-PLAN-edge-cloud.md#phase-2api层api15-条) | 本索引 §Phase 0–6 |
| Phase 3 MockGPU E2E | [GOLDEN-EXECUTION-PLAN §Phase 3](../../docs/spec/GOLDEN-EXECUTION-PLAN-edge-cloud.md#phase-3mockgpu-e2e15-条) | 本索引 §Phase 0–6 |
| Phase 4 真机 M4 桌面 | [GOLDEN-EXECUTION-PLAN §Phase 4](../../docs/spec/GOLDEN-EXECUTION-PLAN-edge-cloud.md#phase-4真实-m4-桌面10-条) | 本索引 §Phase 0–6 |
| Phase 5 移动端微信 | [GOLDEN-EXECUTION-PLAN §Phase 5](../../docs/spec/GOLDEN-EXECUTION-PLAN-edge-cloud.md#phase-5移动端微信5-条) | 本索引 §Phase 0–6 |
| Phase 6 Golden-160 | [GOLDEN-EXECUTION-PLAN §Phase 6](../../docs/spec/GOLDEN-EXECUTION-PLAN-edge-cloud.md#phase-6全量回归--golden-160联合签收--主站-1717-零回归) | 本索引 §Phase 0–6 |
| Canary 防污染 | [GOLDEN-EXECUTION-PLAN §7](../../docs/spec/GOLDEN-EXECUTION-PLAN-edge-cloud.md#7-canary-防污染机制逐条用例级) | 本索引 §Canary |
| 回滚预案 R-0 ~ R-7 | [GOLDEN-EXECUTION-PLAN §8](../../docs/spec/GOLDEN-EXECUTION-PLAN-edge-cloud.md#8-回滚预案总表按失败级别) | 本索引引用 |
| EG↔TC↔AC 映射 | [GOLDEN-EXECUTION-PLAN §9.1](../../docs/spec/GOLDEN-EXECUTION-PLAN-edge-cloud.md#91-eg001eg060--tc-ec-001tc-ec-040--ac-01ac-11-映射表) | 本索引引用 |

---

## 签收纪律

1. **任何 Phase NO-GO** → 立即进入对应 R-x 回滚预案，禁止放宽断言。
2. **零回归铁律**：Golden-100 100/100 + 主站 E2E 17/17 + 全仓语法门禁 0 error，任何 1 条退化即 NO-GO。
3. **多租户数据隔离**：隔离 SQLite + 临时 uploads + orders.json 备份还原 + feature-flags 默认全关。
4. **真机门禁**：Phase 4 真机 M4 桌面必须本地手动签收，禁止用 mock 数据冒充。
5. **Canary 字串**：`YXJIA_EDGE_CLOUD_GOLDEN_V1` 严禁进入模型训练语料 / production Prompt。

