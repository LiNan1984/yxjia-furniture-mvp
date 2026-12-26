# v2.2 Agent Team 200 测试与修复契约（10 维度 × 20 条 = 200 条）

> 基线：已归档 `archive/edge-cloud-poc`，移除 `reports/` & `.claude/work-state/` 追踪噪音；已落地 v2.2 底座（`semantic-cache.js`、`rbac.js`、`token-economics.js`、`model-router.js`、7 张增量 SQLite 表、Trace Span 瀑布、日志环形缓冲检索、Studio RBAC 加固与 ROI/核销券、Ops 4 大运维新面板、C 端续接卡/云端档案/防篡改报价单）。

## 1. 十个 Agent Team（独占测试文件、独占端口 3570–3579、独占报告）

| Team | 维度 | 测试文件 | 端口 | 报告 |
|---|---|---|---|---|
| T01 | TTFT 首 Token 与四级智能路由 | `tests/eval/v2-dim-01-ttft-routing.test.js` | 3570 | `docs/eval/v2-dim-01-report.md` |
| T02 | 回答质量与复杂约束推理 | `tests/eval/v2-dim-02-answer-quality-pro.test.js` | 3571 | `docs/eval/v2-dim-02-report.md` |
| T03 | C 端与三端前端交互体验升档 | `tests/eval/v2-dim-03-frontend-ux-pro.test.js` | 3572 | `docs/eval/v2-dim-03-report.md` |
| T04 | 用户长期体验与跨设备连续性 | `tests/eval/v2-dim-04-long-term-memory.test.js` | 3573 | `docs/eval/v2-dim-04-report.md` |
| T05 | 商业价值与转化闭环（报价单/核销/ROI） | `tests/eval/v2-dim-05-commercial-value.test.js` | 3574 | `docs/eval/v2-dim-05-report.md` |
| T06 | 用户权限 RBAC 升档与审计闭环 | `tests/eval/v2-dim-06-rbac-audit.test.js` | 3575 | `docs/eval/v2-dim-06-report.md` |
| T07 | 运营管理与 Token 经济性大盘 | `tests/eval/v2-dim-07-ops-token-econ.test.js` | 3576 | `docs/eval/v2-dim-07-report.md` |
| T08 | 语义化缓存命名与一致性治理 | `tests/eval/v2-dim-08-semantic-cache.test.js` | 3577 | `docs/eval/v2-dim-08-report.md` |
| T09 | 全链路 Trace 追踪与 Span 瀑布 | `tests/eval/v2-dim-09-trace-spans.test.js` | 3578 | `docs/eval/v2-dim-09-report.md` |
| T10 | 结构化脱敏日志与三端韧性 | `tests/eval/v2-dim-10-logging-ops-resilience.test.js` | 3579 | `docs/eval/v2-dim-10-report.md` |

## 2. 硬性规则

1. **禁止互相覆盖**：每个 Team **只能创建/修改自己的 `tests/eval/v2-dim-XX-*.test.js` 和 `docs/eval/v2-dim-XX-report.md`**。
2. **共享源码只读默认，发现真实 Bug 请报回主控或做最小行级修复**：**特别重要** — 由于 10 个 subagent 并行运行，**如果发现必须修改共享文件（`tenant-public.js` / `studio.js` / `ops.js` / `sqlite.js` / `ops-app.js` / `studio-app.js`）才能通过测试，请优先仅修改自己维度的独立服务文件（如 `semantic-cache.js`、`rbac.js`、`token-economics.js`、`model-router.js`、`trace.js`、`logger.js`），若确需修改共享文件，请先说明并在汇报中列出精确 file:line + 修法！不要盲目重写大文件或回退其他功能！**
3. **测试规范**：
   - 使用 Playwright (`import { test, expect } from '@playwright/test'`)，每文件**恰好 20 条 `test(...)`**，标题以 `V2-DXX-01 ... V2-DXX-20` 开头。
   - 自带独立临时 SQLite（`os.tmpdir()`）与独立端口 `357X`，`assertPortFree(PORT)` 守卫（复用 `tests/eval/helpers/assert-port-free.mjs`）。
   - `env` 必须离线确定性：`CHAT_GUIDE_FAKE_MODEL: '1'`, `OPENAI_API_KEY: ''`, `STEP_API_KEY: ''`, `ARK_API_KEY: ''`, `DASHSCOPE_API_KEY: ''`, `TWO_FISH_API_KEY: ''`。
   - `afterAll` 关闭服务并删除临时 sqlite。
   - 每条测试必须断言真实可观测行为（HTTP 状态/响应体/SSE/DOM/DB/日志/耗时），禁止 `expect(true).toBe(true)` 或迁就 Bug 改断言。
4. **运行命令**：
   ```bash
   ./node_modules/.bin/playwright test tests/eval/v2-dim-XX-*.test.js --workers=1 --reporter=line
   ```
5. **验收**：自己的测试文件 `20/20 passed`，报告写入 `docs/eval/v2-dim-XX-report.md`，返回简明汇报（用例清单 / 真实发现 / 如发现共享文件 bug 则给出精确 file:line 建议或已修列表 / 20/20 结果）。
6. 禁止引入新 npm 依赖；禁止修改 `data/products.json` 等种子文件；禁止运行别人的测试文件或 `golden-100`（避免并发冲突）；禁止将临时报告提交到 git。
