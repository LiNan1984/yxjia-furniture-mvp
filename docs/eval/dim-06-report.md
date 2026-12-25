# D06 维度报告 · 结构化日志与可观测性

- 测试文件：`tests/eval/dim-06-logging.test.js`
- 端口：3565（独立临时 SQLite：`os.tmpdir()/yxjia-dim06-*.sqlite`）
- 运行命令：`PW_NO_WEBSERVER=1 ./node_modules/.bin/playwright test tests/eval/dim-06-logging.test.js --workers=1 --reporter=line`
- 运行结果：**20 passed (2.1s)**

## 1. 20 条用例清单

| ID | 用例 | 断言要点 |
|---|---|---|
| D06-01 | 访问日志为单行合法 JSON 且包含 ts/level/msg/requestId | 解析 `http.access` 原始行，字段齐全且为单行 |
| D06-02 | /api 请求产生 http.access 行且含 method/path/status/durationMs | `GET /api/products` → 200，字段类型与取值正确 |
| D06-03 | 非 /api 静态资源请求不产生访问日志 | `GET /index.html` 前后 `http.access` 行数不变 |
| D06-04 | 含手机号的 API 路径在访问日志中脱敏 | `GET /api/orders/by-phone/13800138000` 日志无完整 11 位号，path 为 `138****8000` |
| D06-05 | maskPhone 单测 | `13800138000 → 138****8000`，文本内号码脱敏，非手机号/null 原样 |
| D06-06 | redact 敏感 key 脱敏为 [REDACTED] | password/token/apiKey/cookie/code/authorization/verifyCode；空值保留；值内手机号脱敏 |
| D06-07 | redact 处理循环引用与深层嵌套不崩溃 | 自引用/数组循环 → `[circular]`；超深 → `[deep]`；数组截断 50 |
| D06-08 | LOG_LEVEL=error 抑制 info/warn，仅输出 error | 子进程真实环境变量，校验 `shouldLog` 与 stdout/stderr 输出 |
| D06-09 | 超管登录后 readiness 返回 200 且字段完整 | postgres/llm/tryonProviders/checkedAt 及子字段类型、ISO 时间 |
| D06-10 | 无 API key 时 readiness 诚实报告未配置 | llm.ready=false、provider=none、asrReady=false、ark/dashScope=false、pg 未连接、sqlite |
| D06-11 | 错误响应不泄露堆栈或内部路径 | 404 / 畸形 URI 400 / 11MB 请求体 413 均为 JSON、无 stack/`node_modules`/`.js:` |
| D06-12 | 错误响应带人话中文 message | 404/400(非法 JSON)/400(畸形 URI)/401 均为中文可读文案，无英文异常类型 |
| D06-13 | 启动日志包含端口与已启动提示 | 捕获 stdout 含「已启动」「银杏家具 MVP」「:3565」 |
| D06-14 | chat.stream.done 日志含 ttftMs/totalMs/requestId | 与 SSE done.traceId 一致，fallback=true，耗时字段为数字 |
| D06-15 | SSE 流式请求完成后产生 http.access 行 | POST `/api/t/yinxing/chat/stream` 200，含 durationMs |
| D06-16 | 4xx 请求也被访问日志记录 | 未登录 readiness 401 仍输出 `http.access` status=401 |
| D06-17 | logInfo 传入循环引用对象不抛错且输出合法 JSON | 拦截 console.log，解析输出含 `[circular]` |
| D06-18 | 日志 ts 为 ISO 8601 且可被 Date.parse | 正则校验毫秒 Z 格式，时间落在当前窗口 |
| D06-19 | 访问日志 requestId === 响应头 X-Request-Id | 透传指定 ID 与自动生成 `req_<16hex>` 两条路径 |
| D06-20 | 未登录访问 /api/ops/system/readiness 返回 401 | 401 + 中文提示 + 无 data，且该请求写入访问日志 |

## 2. 发现并修复的真实问题

1. **超大请求体（413）回退到 Express 默认错误处理器，泄露 HTML 堆栈**
   - 文件：`src/server.js` 第 4553-4555 行（原 JSON 错误处理器）
   - 根因：全局 `express.json({ limit: '10mb' })` 抛出的 `entity.too.large` 未被原处理器识别，`next(err)` 后落到 Express 默认错误处理器；非 production 环境返回 HTML 堆栈（含内部路径）。
   - 修法：在 JSON 错误处理器中增加 `entity.too.large` 分支，返回 `fail(res, 413, '请求内容过大，请精简后再试')`。

2. **平台路由/路由层抛出的漏网异常（如畸形百分号编码）泄露 HTML 堆栈**
   - 文件：`src/server.js` 第 4718-4732 行（新增最终兜底错误处理器），第 20 行（引入 `logError`）
   - 根因：原有 4 参错误处理器注册在 `mountPlatform`（第 4705 行）之前，Express 只把错误交给「之后」的错误中间件；因此平台路由内未被 `wrapAsync` 捕获的异常（如 Express 路由 `decodeURIComponent` 抛出的 URIError）直接进入默认错误处理器，输出带堆栈的 HTML。且全站没有 500 JSON 兜底。
   - 修法：在 `/api` 404 兜底之后新增最终 4 参错误处理器：按 `err.status` 取 4xx/5xx，输出人话 JSON（4xx「请求无法处理，请稍后再试」、5xx「服务繁忙，请稍后再试」），并以结构化 `http.error` 日志记录 requestId/method/path/status/error（仅 5xx 才把 stack 打到服务端 stderr，绝不回给客户端）。

> `src/platform/services/logger.js` 预置实现（JSON 行、脱敏、LOG_LEVEL、accessLogMiddleware）经测试验证符合预期，未改动。

## 3. 最终运行结果

```
20 passed (2.1s)
```

## 4. 修改文件列表

- `tests/eval/dim-06-logging.test.js`（新增，20 条用例）
- `src/server.js`（最小增量：引入 `logError`；413 分支；最终兜底错误处理器）
- `docs/eval/dim-06-report.md`（本报告）
