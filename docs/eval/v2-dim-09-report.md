# V2-D09 · 全链路 Trace 追踪与 Span 瀑布验证报告

- **执行 Team**：Team 09（全链路 Trace 追踪与 Span 瀑布专家）
- **测试文件**：[v2-dim-09-trace-spans.test.js](file:///Users/linan/Library/Mobile%20Documents/com~apple~CloudDocs/aicode/yxjia-furniture-mvp/tests/eval/v2-dim-09-trace-spans.test.js)
- **执行端口**：`3578`（`assertPortFree` 守卫 + 独立临时 SQLite，离线 env）
- **执行命令**：`./node_modules/.bin/playwright test tests/eval/v2-dim-09-trace-spans.test.js --workers=1 --reporter=line`
- **结果**：**20/20 passed（2.8s）**

## 1. 用例清单（20 条）

| ID | 覆盖场景 | 结果 |
|---|---|---|
| V2-D09-01 | 合法 `X-Request-Id` 原样透传与缺省生成 `req_<16hex>`（200/401/404） | PASS |
| V2-D09-02 | `X-Trace-Id` 回退解析与 `X-Request-Id` 优先级（含非法 `X-Request-Id` 回退） | PASS |
| V2-D09-03 | 非法 `X-Request-Id` 重生成（短/超长/前导符号/空格/尖括号/斜杠；Unicode 与 CRLF 单测） | PASS |
| V2-D09-04 | 边界长度 8 位与 64 位合法校验（HTTP 与 `normalizeRequestId`） | PASS |
| V2-D09-05 | `POST /api/t/yinxing/chat/stream` 生成完整 `trace_spans`（`chat.prepare` / `cache.lookup` / `rule.engine` / `safety.post_filter`）且响应头与 SSE `status/delta/done.traceId` 全一致 | PASS |
| V2-D09-06 | 二次相同问答触发 `cache.lookup` `status === 'hit'` 且跳过 `rule.engine`，`/api/ops/traces` `cacheHit=true` | PASS |
| V2-D09-07 | 安全护栏触发时 `chat.prepare` `status === 'blocked'`，跳过 `cache.lookup`/`rule.engine` | PASS |
| V2-D09-08 | `GET /api/t/yinxing/products` 产生 `catalog.cache_lookup`（`miss`）与 `catalog.search`（`ok`）Span | PASS |
| V2-D09-09 | 二次相同商品目录请求触发 `catalog.cache_lookup` `status === 'hit'` 且跳过 `catalog.search` | PASS |
| V2-D09-10 | `POST /api/t/yinxing/chat`（非流式）记录完整 Span 与 `llm_usage_details.trace_id` | PASS |
| V2-D09-11 | `GET /api/ops/traces` 摘要字段（`traceId/spanCount/maxDurationMs/sumDurationMs/hasError/cacheHit`）、`limit` 与 `tenantId` 过滤 | PASS |
| V2-D09-12 | `GET /api/ops/traces?onlySlow=1`（及 `onlySlow=true`）准确过滤慢链路（实测 350ms Span + error 标记） | PASS |
| V2-D09-13 | `GET /api/ops/traces/:traceId` 有序 `id ASC` 瀑布图及 `totalMs`/`sumMs` 数值自洽（含缺失 traceId） | PASS |
| V2-D09-14 | 租户隔离：`GET /api/ops/traces/:traceId?tenantId=<other>` 看不到他店 Span（含跨租户同 traceId 分离） | PASS |
| V2-D09-15 | `llm_usage_details.trace_id` 与同一 `X-Request-Id` 及 `trace_spans` 全链贯通（SQL JOIN 验证） | PASS |
| V2-D09-16 | `audit_logs.trace_id` 与 ops 写操作（`/budget`、`/caches/purge`）`X-Request-Id` 全链贯通 | PASS |
| V2-D09-17 | `inference_tasks.trace_id` 复用 `X-Request-Id` 与显式 `body.traceId` 优先级验证 | PASS |
| V2-D09-18 | 8 路并发 `chat/stream`（含安全拦截混合）Span 互不污染、响应头与 SSE 严格独立 | PASS |
| V2-D09-19 | `recordSpan` 韧性（循环引用、超长 meta 合法 JSON 截断、超长 spanName/status、负数/`NaN`/`Infinity` 耗时、空参数）及 `/api/ops/logs?traceId=...` 关联检索 | PASS |
| V2-D09-20 | 未登录访问 `/api/ops/traces` 返回 401；`/ops` 点击「Trace 链路瀑布」展开 `.wf-row` 瀑布条、慢链路筛选与收起无 `pageerror` | PASS |

## 2. 已修复问题（仅修改本维度文件 `src/platform/services/trace.js`）

1. **`recordSpan` 非有限耗时保护**（`src/platform/services/trace.js:52-59`）：原先 `Math.max(0, Math.round((Number(durationMs) || 0) * 10) / 10)` 会将 `Infinity` 原样落库；改为 `Number.isFinite(rawDur)` 判定，非有限值兜底 `0`。
2. **`recordSpan` 超长 `meta_json` 截断保持合法 JSON**（`src/platform/services/trace.js:68-78`）：原先 `.slice(0, 2000)` 直接截断字符串会产生非法 JSON，导致读回时 `JSON.parse` 抛错回退为 `{}`；改为超长时写入 `{ _truncated: true, originalLength, preview }`（仍保证总长 `<= 2000`，二次转义超长时退回仅含 `_truncated` 与 `originalLength`）。
3. **`getTraceWaterfall` 空 ID 返回字段一致**（`src/platform/services/trace.js:108`）：补齐 `sumMs: 0`。
4. **`getTraceWaterfall` 内存兜底分支耗时计算**（`src/platform/services/trace.js:138-142`）：DB 读取异常回退 `recentSpans` 时，原固定返回 `totalMs: 0, sumMs: 0`，改为基于命中 `spans` 计算真实最大值与累计值。

## 3. 共享文件观察与补丁建议（未直接修改）

1. **`src/platform/routes/tenant-public.js:1925-1995`（`GET /:slug/products` 的 `catalog.search` Span）**
   - 现状：`endCatSearch` 仅在成功路径第 1995 行调用，若 `searchCatalogPaged` 或 SQL 聚合抛错，该 Span 会丢失而非记录 `status: 'error'`。
   - 建议：将 `1926–1994` 包裹 `try { ... } catch (err) { endCatSearch({ status: 'error', meta: { error: err?.message } }); throw err; }`。
2. **`src/platform/services/inference-task-service.js:200`（显式 `body.traceId` 校验）**
   - 现状：`const traceId = cleanString(body.traceId, 64) || normalizeRequestId(req.requestId) || ...`；header 会走 `normalizeRequestId` 严格校验，而 `body.traceId` 仅截断长度不校验字符集。
   - 建议：若希望统一约束格式，可改为 `normalizeRequestId(body.traceId) || normalizeRequestId(req.requestId) || ...`（前提是不破坏存量调用方可能传入的 `trc_` 合法字符——`trc_` 符合 `/^[A-Za-z0-9][A-Za-z0-9._-]{7,63}$/`，只需确认无短于 8 位的测试值）。
3. **`src/platform/routes/ops.js:871-882`（`GET /api/ops/traces`）**
   - 现状：逻辑清晰且与 UI `≥200ms` 一致；若后续需要可调阈值，可在 `listRecentTraces` 与该路由增加 `slowMs` 可选查询参数（默认 200）。
