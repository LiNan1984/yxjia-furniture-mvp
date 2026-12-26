# V2-D07 运营管理与 Token 经济性大盘验收报告

> **Team 07** | 测试文件：`tests/eval/v2-dim-07-ops-token-econ.test.js` | 端口：`3576` | DB：独立临时 SQLite（`os.tmpdir()`）| 环境：离线确定性（`CHAT_GUIDE_FAKE_MODEL=1`，所有 API Key 置空）

## 1. 验收结论

- 执行命令：
  ```bash
  PW_NO_WEBSERVER=1 ./node_modules/.bin/playwright test tests/eval/v2-dim-07-ops-token-econ.test.js --workers=1 --reporter=line
  ```
- 结果：**20/20 passed (2.2s)**，用例总数恰好 **20 条**（`V2-D07-01` ~ `V2-D07-20`），零 `pageerror`、零 5xx、零资源 4xx。
- 未改动共享文件（`ops.js` / `tenant-public.js` / `sqlite.js` / `ops-app.js` 等）；仅对独立服务文件 `src/platform/services/token-economics.js` 执行 2 处小 Bug 修复（详见第 3 节）。未执行 `git commit`。

## 2. 用例清单（20/20）

| 编号 | 覆盖内容 | 关键断言 | 结果 |
|---|---|---|---|
| V2-D07-01 | `estimateTokens` 中英文混合估算 | 空串/`null`/`undefined` 为 0；单字符下限为 1；20 汉字（15）> 20 ASCII（5）；混合文本与 `ceil(cjk/1.4 + other/4)` 一致 | PASS |
| V2-D07-02 | `computeTokenCostMicro` 阶梯定价与缓存折扣 | 精确核验 `step-5`、`step-3.7-flash`、`step-2-flash`（修复后映射）、`gpt-4o-mini`、`doubao` / `doubao-seed-2-1-pro-260628`、前缀 `cachedTokens` 折扣与超界截断 | PASS |
| V2-D07-03 | 零成本模型与负值钳位 | `semantic-cache` / `tenant-guide-engine-v2` / `safety_guardrail` 恒为 0；负 token 输入钳位为 0 | PASS |
| V2-D07-04 | `computeSavedCostMicro` 基线节省 | 默认 `step-5` 最小基线兜底（12 micro CNY）；快模型对比；自定义基线 `doubao`；实付高于基线时钳位为 0 | PASS |
| V2-D07-05 | `recordTurnEconomics` 落库完整性 | 缺 `tenantId` 返回 `null`；`llm_usage_details` 含 `trace_id / route_tier / provider / model_id / ttft_ms / total_ms / cache_key`、`cached_tokens` 截断、小数位舍入、显式覆盖、字段长度截断 | PASS |
| V2-D07-06 | `/chat` 实时聚合至 `/api/ops/token-economics` | 首轮 `L1_RULE` → 二轮命中 `L0_CACHE`；实时核验 `totalTurns=2`、`ruleTurns=1`、`cacheHitTurns=1`、`cacheHitRate=50`、`zeroCostRate=100`、`savedCostYuan=0.0024`、`byTier`、`byModel`、`budgets` | PASS |
| V2-D07-07 | `/chat/stream` TTFT 采集与分位计算 | 流式 `done.metrics.ttftMs` 与 DB 一致；1..100ms 样本验证 `p50=50 / p95=95 / p99=99`；1000 旧快样本 + 60 新慢样本回归验证保留最新长尾（`p95=500, p99=500`） | PASS |
| V2-D07-08 | `cplYuan` 单线索 AI 成本 | 0 线索时 `cplYuan=0`；插入 2 条线索且成本 ¥8.00 时 `cplYuan=4` | PASS |
| V2-D07-09 | Token 预算水位三态跃迁 | `0 → 799 (79.9%)` 为 `ok` → `800 (80%)` 为 `warning` → `1000 (100%)` 为 `exceeded` | PASS |
| V2-D07-10 | 成本预算水位与自定义 `alertPct` | `monthlyCostLimitYuan=10` 折算 `100000 micro CNY`，`alertPct=70` 下 `70%` 触发 `warning`、`100%` 触发 `exceeded` | PASS |
| V2-D07-11 | `PUT /api/ops/tenants/:id/budget` 与审计 | 支持 ID 与 `slug` 局部更新保留原字段；`audit_logs` 写入 `action='ops.tenant.budget_update'`、`actor_phone_masked` 脱敏、`trace_id`、`diff_json` | PASS |
| V2-D07-12 | 预算超限自动降级（同步 `/chat`） | 设 `monthlyTokenLimit=50` 并超限后，`POST /api/t/yinxing/chat` 200 零中断返回有效回复，`budgetDowngraded=true`，`routeTier ∈ {L0_CACHE, L1_RULE}`，`upstreamCostMicro=0` | PASS |
| V2-D07-13 | 预算超限自动降级（流式 `/chat/stream`） | 成本超限后请求三居室全屋复杂规划问句，SSE 正常输出 `status / delta / done`，`done.metrics.budgetDowngraded=true`、`routeTier ∈ {L0_CACHE, L1_RULE}`、`upstreamCostMicro=0` | PASS |
| V2-D07-14 | `downgradeOnExceed=false` 开关 | `routeChatTurn`（`realLlmAvailable=true`）对比验证：开启时强制降级 `L1_RULE`，关闭时保留 `L3_REASONING` / `L2_FAST` 且 `budgetDowngraded=false` | PASS |
| V2-D07-15 | `tenantId` 过滤严格隔离 | `t_yinxing` 与 `t_longjiang_muye` 的 `totalTurns / totalTokens / upstreamCostMicro / ttft / budgets` 严格隔离无串扰 | PASS |
| V2-D07-16 | 鉴权与异常守卫 | 未登录/无效 token/跨作用域 `studio` 会话（Bearer 与 `pf_cust_session` Cookie）均返回 401；只读审计员 `ops_auditor` 读 200 / 写 403；不存在租户 `PUT` 返回 404，`GET` 不泄露其他租户数据 | PASS |
| V2-D07-17 | `days` 窗口过滤与定价表暴露 | `days=7` 排除 10 天前记录、`days=30` 包含；`pricingTable` 与 `MODEL_PRICING_MICRO_PER_1M` 完全一致 | PASS |
| V2-D07-18 | `overview` 财务三方对账 | `totalUpstreamCostMicro` / `totalUpstreamCostYuan` / `grossProfitYuan` / `grossMarginPct` 与 `usage_ledger` 完全一致；`chat_turn` 笔数与金额和 `llm_usage_details` 逐笔一致；`quota_chat_used` 精确递增 2 | PASS |
| V2-D07-19 | `/ops`「Token 经济与预算」渲染 | 登录点击导航后渲染 4 张 KPI 卡、3 行路由层级（`L0_CACHE / L1_RULE / L2_FAST`）、3 家租户及三态徽章（健康 / 接近告警 / 已超限降级），无 `pageerror` 与 5xx | PASS |
| V2-D07-20 | `/ops`「调整上限」交互闭环 | 点击触发确认弹窗（500000 → 700000），确认发送 `PUT /api/ops/tenants/t_yinxing/budget` 200，按钮/表格刷新为 `700000`，手动刷新按钮 200，`audit_logs` 落库，无 `pageerror` | PASS |

## 3. 已修复 Bug（仅独立服务 `src/platform/services/token-economics.js`）

1. **TTFT 分位采样偏差 Bug（`src/platform/services/token-economics.js:282-291`）**
   - 原逻辑：`ORDER BY ttft_ms ASC LIMIT 1000`。当窗口内样本 > 1000 条时，仅取**最快** 1000 条计算 P50/P95/P99，严重低估长尾延迟。
   - 修复：改为 `ORDER BY created_at DESC, id DESC LIMIT 1000` 取最近 1000 条样本，再在内存中升序排序求分位（已由 `V2-D07-07` 回归断言验证）。
2. **`flash` 模型回退定价正则优先级 Bug（`src/platform/services/token-economics.js:32`）**
   - 原逻辑：未精确命中的 `*flash*` 模型（如 `step-2-flash`）会落入 `/flash|mini/i` → `gpt-4o-mini`（`11000/44000/5500`）计价。
   - 修复：在 `/flash|mini/i` 之前增加 `if (/step.*flash/i.test(key)) return MODEL_PRICING_MICRO_PER_1M['step-3.7-flash'];`（已由 `V2-D07-02` 验证）。

## 4. 发现的问题与共享文件补丁建议（未直接修改）

1. **`estimateTokens`“同字节”与“同字符”差异说明（`src/platform/services/token-economics.js:39-51`）**
   - 当前公式为 `Math.ceil(cjk / 1.4 + other / 4)`（JSDoc 注明 `汉字 ≈ 1.4 字/token，ASCII ≈ 4 字符/token`）。
   - 按**同字符数**计，中文约为英文的 `2.86×`（如 20 汉字=15 vs 20 ASCII=5）；但按**同 UTF-8 字节数**计（1 汉字=3 字节），中文密度为 `1 / (1.4 × 3) ≈ 0.238 < 0.25 = 1 / 4`，大文本下中文反而略低于同字节英文（如 300 字节：100 汉字=72，300 ASCII=75）。因 `1.4 字/token` 符合主流分词器实测，保留原公式未强改。
2. **CPL 分母未随 `days` 窗口过滤（`src/platform/services/token-economics.js:315-319`）**
   - 现状：`upstreamCostMicro` 受 `created_at >= sinceIso` 限制，但 `leadsCount` 统计的是全历史 `leads_appointments`，跨月运行会偏低估算窗口内 `cplYuan`。
   - 建议补丁：为 `leads_appointments` 增加 `AND created_at >= ?`（或 `WHERE created_at >= ?`），与 `windowDays` 口径对齐（由于可能影响跨月测试口径，暂未直接改写）。
3. **`upsertTenantBudget` 中 `alertPct: 0` 静默回退（`src/platform/services/token-economics.js:210-212`）**
   - 现状：`Number(patch.alertPct) || DEFAULT_ALERT_PCT` 当显式传入 `0` 时会变成 `80`，建议改为 `Number.isFinite(Number(patch.alertPct)) ? Number(patch.alertPct) : DEFAULT_ALERT_PCT` 后再钳位 `[10, 100]`。
4. **`GET /api/ops/token-economics` 对不存在的 `tenantId` 返回 200 空数据且不支持 `slug`（`src/platform/routes/ops.js:829-834`）**
   - 建议补丁：若传入 `tenantId`，先查 `SELECT id FROM tenants WHERE id = ? OR slug = ?`；未命中时返回 `fail(res, 404, '未找到对应租户')`，命中后使用 `tenant.id` 调用 `getTokenEconomicsSummary`，与 `PUT /api/ops/tenants/:id/budget` (`ops.js:837-839`) 行为一致。
5. **对话成本双写未包同一事务（`src/platform/routes/tenant-public.js:1540-1555`、`2526-2544`、`2793-2811`）**
   - 现状：`recordTurnEconomics` 与 `recordChatUsage` 各自 `try/catch` 独立写入 `llm_usage_details` 与 `usage_ledger`，极端情况下可能出现单表成功导致对账差异。
   - 建议补丁：用 `withTransaction` 包裹两处写入与 `quota_chat_used` 递增。
6. **`/ops` 预算「调整上限」交互过于简单（`src/ops/js/ops-app.js:1436-1449`）**
   - 现状：点击按钮仅在 `cur + 200000` 与 `500000` 之间步进切换，无法输入自定义 Token 上限、成本上限（`monthlyCostLimitYuan`）、告警阈值（`alertPct`）或切换 `downgradeOnExceed`。
   - 建议补丁：将确认弹窗扩展为轻量表单弹窗，支持按租户配置全部 4 个预算字段。
