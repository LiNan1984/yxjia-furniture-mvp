# D05 · Trace 链路追踪与关联 — 评测报告

- 维度：D05 Trace 链路追踪与关联
- 测试文件：`tests/eval/dim-05-trace.test.js`（独占）
- 端口：3564（临时 SQLite DB，`CHAT_GUIDE_FAKE_MODEL=1`，清空全部 LLM API key，不设 `NODE_ENV=test`）
- 运行命令：`PW_NO_WEBSERVER=1 ./node_modules/.bin/playwright test tests/eval/dim-05-trace.test.js --workers=1 --reporter=line`
- 结果：**20/20 passed**（连续两次运行稳定，约 2.7s）

## 1. 20 条用例清单

| # | 标题 | 断言要点 |
|---|---|---|
| D05-01 | 任意 /api 响应（正常/404/401/租户）都带合法 X-Request-Id | `/api/products`、`/api/t/yinxing/bootstrap`、`/api/ops/overview`(401)、`/api/studio/me`(401)、`/api/nope`(404)、`/api/t/nope/bootstrap`(404) 均返回合法 `req_<16hex>` |
| D05-02 | 客户端传入合法 X-Request-Id 被原样透传（含 8/64 边界与 X-Trace-Id 回退） | 普通 id、8 位下限、64 位上限原样回写；仅传 `X-Trace-Id` 时回退使用 |
| D05-03 | 非法或过短的 X-Request-Id 被重新生成且与传入值不同 | 8 种非法值（过短/空格/横线开头/下划线开头/65 位/斜杠/@）全部重生成且 ≠ 原值 |
| D05-04 | SSE status 事件 traceId 与响应头 X-Request-Id 一致 | `chat/stream` 首事件为 `status`，`traceId === X-Request-Id === 传入值` |
| D05-05 | SSE done 事件 traceId 与响应头一致且带 TTFT/总耗时 metrics | `done.traceId === header`，`ttftMs`/`totalMs` 为数值且 `totalMs >= ttftMs` |
| D05-06 | 错误响应（404/400/403）仍带 X-Request-Id，非法 JSON 也透传 | 404/404/非法 JSON 400/空消息 400/封禁模型 403 均透传请求头 |
| D05-07 | 并发请求自动生成的 requestId 互不重复 | 24 个并发 `/api/products` 生成 id 全部合法且 Set 大小 = 24 |
| D05-08 | 自动生成 requestId 与 normalizeRequestId 边界符合规范 | 生成 id 匹配 `req_[0-9a-f]{16}`；`normalizeRequestId` 7/8/64/65 位与非法前缀边界 |
| D05-09 | 访问日志 http.access 与 chat.stream.done 含 requestId 且与响应头一致 | 捕获子进程 stdout JSON 日志，两条日志 `requestId` 均等于响应头 |
| D05-10 | inference/tasks 创建返回 traceId、默认关联请求头并落库 | 不传 `input`/`traceId` 也能 201；默认 `traceId === X-Request-Id`；显式 `body.traceId` 优先；DB `trace_id` 一致 |
| D05-11 | PATCH inference task 保留原 trace_id，并支持显式更新 trace_id | 不传 traceId 时响应与 DB 均保留原值；传新 traceId 时响应与 DB 更新 |
| D05-12 | inference task 列表返回 traceId 且按租户/anonId 隔离 | 列表每条带 `traceId`；换租户同 anonId 查不到 |
| D05-13 | 跨租户访问 inference task 返回 404 且 trace 不串 | 跨租户 PATCH 返回 404 `TASK_NOT_FOUND`；响应头为本次请求 id 而非任务 trace；DB 行未被修改 |
| D05-14 | 错误与正常响应不泄露 stack、SQL 细节或内部路径 | 404/400/重复 taskId 500 响应体无人话外细节；无 `X-Powered-By`；响应头无堆栈/本地路径 |
| D05-15 | X-Request-Id 不被回显到用户可见文案或错误信息中 | 同步 chat、SSE 回复、400 错误文案均不含请求 id |
| D05-16 | SSE 每个 delta 事件都携带与响应头一致的 traceId | 全部 delta 带同一 traceId；拼接等于 `done.reply` |
| D05-17 | chat 同步接口（/chat 与 /chat/guide 别名）透传 X-Request-Id | 两个同步入口均透传响应头且返回正常回复 |
| D05-18 | /api/ops 响应带 X-Request-Id（401 透传 + 登录后 200 透传） | 未登录 401 透传；超管登录后 `/api/ops/overview` 200 透传 |
| D05-19 | /api/studio 响应带 X-Request-Id（未登录/登录失败/登录成功） | 401/401/200 及登录后 `/api/studio/me` 200 均透传 |
| D05-20 | 无效 traceId 不被接受：非法头重新生成，非法 X-Request-Id 可回退合法 X-Trace-Id | 非法单头重生成；非法 `X-Request-Id` + 合法 `X-Trace-Id` 回退使用后者；双非法重生成 |

## 2. 发现并修复的真实问题

### 问题 1：请求体解析失败（400/413）响应缺少 X-Request-Id 与访问日志
- 文件：`src/server.js` 第 1372–1380 行（原 `express.json` 在 `traceMiddleware()` 之前）
- 根因：`express.json()` 注册在 `traceMiddleware()` 之前；非法 JSON 时 express 直接 `next(err)` 跳过 trace 中间件，错误响应既无 `X-Request-Id` 头，也不进 `accessLogMiddleware` 的 finish 日志。
- 修法：把 `traceMiddleware()` / `accessLogMiddleware()` 移到 `express.json()` 之前（最小顺序调整）。

### 问题 2：响应头泄露框架内部信息 `X-Powered-By: Express`
- 文件：`src/server.js` 第 1375 行
- 根因：Express 默认开启 `x-powered-by`，属于不必要的内部实现暴露。
- 修法：`app.disable('x-powered-by')`。

### 问题 3：SSE delta 事件不带 traceId，流式回复中途无法关联链路
- 文件：`src/platform/routes/tenant-public.js` 第 2414、2459 行
- 根因：仅 `status`/`done` 写了 `traceId`，`delta`（LLM 真流式路径与分段兜底路径）都没带。
- 修法：两处 `writeSse` 的 delta 对象追加 `...(traceId ? { traceId } : {})`。

### 问题 4：inference/tasks 创建在未传 `input` 时直接抛异常（500）
- 文件：`src/platform/services/inference-task-service.js` 第 219 行
- 根因：`sanitizeTaskInputRefs(undefined)` 返回 `undefined`，随后 `JSON.stringify(undefined).includes(...)` 抛 `TypeError: Cannot read properties of undefined (reading 'includes')`；`wrapAsync` 把内部错误文案透给客户端。
- 修法：`String(JSON.stringify(sanitizedInput) || '').includes('"blob:')`。

### 问题 5：inference/tasks 创建 INSERT 占位符数量与列数不匹配，任务永远创建失败
- 文件：`src/platform/services/inference-task-service.js` 第 234 行
- 根因：21 列却只有 20 个 `?`，SQLite 报 `20 values for 21 columns`，被 catch 吞成 500 `INFERENCE_TASK_CREATE_FAILED`。
- 修法：补齐第 21 个 `?`（`.run` 实参本来就是 21 个）。

### 问题 6：inference task 默认 traceId 与本次 HTTP 请求脱节
- 文件：`src/platform/services/inference-task-service.js` 第 29、200 行
- 根因：未传 `body.traceId` 时直接生成随机 `trc_xxx`，无法和响应头/访问日志的 requestId 串起来，违背 D05「同一 trace 串起请求与任务」。
- 修法：引入 `normalizeRequestId`，优先级改为 `body.traceId → req.requestId → 随机 trc_`。

### 问题 7：PATCH inference task 响应体不返回 traceId
- 文件：`src/platform/services/inference-task-service.js` 第 476 行
- 根因：PATCH 返回的 `data` 缺少 `traceId`，调用方无法确认终态同步后 trace 是否保留/更新。
- 修法：`data` 增补 `traceId: row.trace_id`（只加字段，不改结构）。

### 问题 8：非法 X-Request-Id 存在时不会回退到合法的 X-Trace-Id
- 文件：`src/platform/services/trace.js` 第 31–36 行
- 根因：`headers['x-request-id'] || headers['x-trace-id']` 在 `X-Request-Id` 非空但非法时会直接忽略后面合法的 `X-Trace-Id` 并重生成。
- 修法：分别 `normalizeRequestId` 两个头再按序回退，最后才 `newRequestId()`。

## 3. 最终运行结果

```
PW_NO_WEBSERVER=1 ./node_modules/.bin/playwright test tests/eval/dim-05-trace.test.js --workers=1 --reporter=line
20 passed (2.8s)
```

语法门禁：`node --check` 通过（server.js / tenant-public.js / inference-task-service.js / trace.js）。

## 4. 修改文件列表

- `tests/eval/dim-05-trace.test.js`（新增，20 条用例）
- `src/server.js`（trace/access-log 中间件前置、关闭 x-powered-by）
- `src/platform/routes/tenant-public.js`（SSE delta 携带 traceId）
- `src/platform/services/inference-task-service.js`（创建崩溃/占位符/默认 traceId/PATCH 返回 traceId）
- `src/platform/services/trace.js`（非法 X-Request-Id 回退合法 X-Trace-Id）
- `docs/eval/dim-05-report.md`（本报告）
