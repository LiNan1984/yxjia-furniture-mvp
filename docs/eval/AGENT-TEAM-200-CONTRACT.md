# Agent Team 200 测试案例 · 10 维度契约

> 基线分支：feat/edge-cloud-golden-tests（HEAD 含端云协同交付 1f5c696 + 可观测性基础）
> 目标：10 个 agent team 各负责 1 个维度，每维度 20 条有意义测试（共 200 条），发现并修复真实缺口。

## 1. 十个维度（各 20 条，共 200 条）

| ID | 维度 | 测试文件（每 agent 独占） | 端口 | 关注范围 |
|---|---|---|---|---|
| D01 | 首 token 延迟 TTFT 与流式体验 | tests/eval/dim-01-ttft-stream.test.js | 3560 | /api/t/:slug/chat/stream SSE 事件顺序、TTFT metrics、超时/断连/降级 |
| D02 | 回答质量与安全护栏 | tests/eval/dim-02-answer-quality.test.js | 3561 | 去萌清洗、绝对化承诺、底价泄露、提示注入、跨租户探测、商品接地、成交三卡 |
| D03 | 前端交互与适老可访问性 | tests/eval/dim-03-frontend-interaction.test.js | 3562 | 44px 触控、键盘/焦点、浮窗/Esc、滚动、加载/错误态、移动端视口、两色调、大字模式 |
| D04 | 用户长期体验与状态连续性 | tests/eval/dim-04-long-term-ux.test.js | 3563 | localStorage 租户隔离/持久化、订单/方案/预约/历史按手机号找回、留资解锁、回访连续性 |
| D05 | Trace 链路追踪与关联 | tests/eval/dim-05-trace.test.js | 3564 | X-Request-Id 透传/生成、SSE traceId、错误响应关联、inference_tasks.trace_id、日志关联 |
| D06 | 结构化日志与可观测性 | tests/eval/dim-06-logging.test.js | 3565 | JSON 日志、手机号/token 脱敏、访问日志、readiness、日志级别、错误不泄露栈 |
| D07 | 运营管理后台 | tests/eval/dim-07-ops-admin.test.js | 3566 | /api/ops/* 鉴权、overview 统计准确、tenants 挂起/恢复、ledger、takedowns、retention、readiness |
| D08 | 多租户隔离与商家工作台 | tests/eval/dim-08-studio-tenant.test.js | 3567 | studio 注册/登录/RBAC、商品 CRUD、线索、形象、网络、跨租户隔离、路径穿越 |
| D09 | 试摆与异步任务链路 | tests/eval/dim-09-tryon-async.test.js | 3568 | tryon jobs、SSE 四阶段、配额预扣/退还、缓存命中、降级、GB 45438、edge inference tasks |
| D10 | 异常恢复与弱网容错 | tests/eval/dim-10-resilience.test.js | 3569 | 超时降级、幂等、限流 429、并发限制、大请求体、非法 JSON、未捕获异常兜底、人话错误 |

## 2. 测试文件规范

- 使用 Playwright 测试运行器（`import { test, expect } from '@playwright/test'`），每文件恰好 **20 个 `test(...)`**，用例标题以 `DXX-01 ... DXX-20` 开头。
- 每个文件自带服务器：`beforeAll` 用 `spawn('node', ['src/server.js'], { env: { ...process.env, PORT: '35XX', PLATFORM_DB_PATH: <os.tmpdir() 临时 sqlite>, CHAT_GUIDE_FAKE_MODEL: '1', OPENAI_API_KEY: '', STEP_API_KEY: '', ARK_API_KEY: '', DASHSCOPE_API_KEY: '', TWO_FISH_API_KEY: '' } })`；`afterAll` kill 进程 + 删临时 DB。
- 起飞前 `assertPortFree(PORT)` 守卫（可复用 `tests/eval/helpers/assert-port-free.mjs` 或自写）。
- 只可修改自己的测试文件；不得修改其它维度的测试文件。
- 不要依赖真实外部网络/真实 LLM key；全部离线确定性。
- 若测试写 `data/*.json`（如 orders.json），必须备份/还原，避免污染并发测试。

## 3. 「有意义」标准（硬性）

- 每条用例必须断言真实可观测行为（HTTP 状态/响应体/SSE 事件/DOM/DB 行/日志行/耗时），
  不允许 `expect(true).toBe(true)`、不允许 mock 掉被测对象本身、不允许只断言「不报错」。
- 用例标题要能说明业务价值（如「未登录访问 /api/ops/overview 返回 401」）。
- 20 条要覆盖：正常路径 + 边界 + 负向/安全 + 幂等/并发。
- 发现被测行为不符合 SPEC/业务预期时：修被测源码（遵循第 4 节），不要改期望去迁就 bug。

## 4. 修复规则与文件归属

- **共享文件已预置可观测性基础**（trace.js / logger.js / server.js 中间件 / chat stream TTFT+traceId）：
  不要回退，可在此基础上扩展。
- 可自由新增 `src/platform/services/dim-*` 或独立模块。
- 修改共享文件（`src/server.js`、`src/platform/routes/tenant-public.js`）时：
  只做最小增量化 Edit（不要重写整文件），编辑前先重读目标行，改后 `node --check`。
- 各自优先改自己维度相关的模块：
  - D01: tenant-public.js 的 handleChatStream、llm-client.js
  - D02: tenant-public.js 的 applySafetyPostFilter / evaluateSafetyGuardrails / buildTenantIntelligentReply
  - D03/D04: src/axing/js/*、src/*.html（仅必要处）
  - D05: src/platform/services/trace.js（可扩展）
  - D06: src/platform/services/logger.js（可扩展）、server.js 中间件
  - D07: src/platform/routes/ops.js、src/ops/js/*
  - D08: src/platform/routes/studio.js、src/studio/js/*
  - D09: src/platform/services/tryon-router.js、tenant-public.js 的 tryon 段
  - D10: 按发现点（超时/限流/幂等）最小修改
- 禁止引入新 npm 依赖；禁止改既有 21 张 SQLite 表结构（只允许增量表）。
- 禁止把 `data/products.json` / `data/orders.json` 等数据整体覆盖。

## 5. 运行与验收

```bash
# 只跑自己的维度（不要跑别人的文件/不要跑 golden-100，避免端口冲突）
./node_modules/.bin/playwright test tests/eval/dim-XX-*.test.js --workers=1 --reporter=line
```

验收门槛：自己的测试文件 20/20 通过 + 修改过的文件 `node --check` 通过。

## 6. 汇报格式

完成后汇报：
1. 20 条用例清单（DXX-01..DXX-20，每条一句话）
2. 发现并修复的真实问题（文件 + 行号 + 根因 + 修法）
3. 最终运行结果（20/20 passed）
4. 修改文件列表
