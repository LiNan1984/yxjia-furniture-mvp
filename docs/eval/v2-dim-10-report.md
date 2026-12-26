# V2-D10 结构化脱敏日志与三端韧性报告

> 执行团队：Team 10（结构化脱敏日志与三端韧性专家）  
> 测试文件：[`tests/eval/v2-dim-10-logging-ops-resilience.test.js`](file:///Users/linan/Library/Mobile%20Documents/com~apple~CloudDocs/aicode/yxjia-furniture-mvp/tests/eval/v2-dim-10-logging-ops-resilience.test.js)  
> 独立端口：`3579` · 临时 SQLite（`os.tmpdir()`，结束后清理）· 离线确定性模式（`CHAT_GUIDE_FAKE_MODEL=1`）  
> 最终结果：**20/20 passed（2.1s）**

## 1. 运行命令与结果

```bash
./node_modules/.bin/playwright test tests/eval/v2-dim-10-logging-ops-resilience.test.js --workers=1 --reporter=line
# 输出：20 passed (2.1s)
```

## 2. 用例清单（恰好 20 条）

| 编号 | 覆盖重点 | 结果 |
|---|---|---|
| V2-D10-01 | `maskPhone` & `redact` 全路径脱敏（手机号 / `password` / `showroomPasscode` / `token` / `apiKey` / `api_key` / `cookie` / `authorization` / `verifyCode` / `secret` / `idCard` / `openid` / `msg` 内手机号；不误伤 17 位长单号） | PASS |
| V2-D10-02 | 循环引用对象、循环数组、深层嵌套（`depth > 4` → `[deep]`）、`BigInt` 传入 `redact` / `logInfo` 不抛错且可被 `JSON.stringify` 安全序列化 | PASS |
| V2-D10-03 | `queryLogs` 内存环形缓冲上限 `500`：写入 620 条后 `totalBuffered === 500`，淘汰旧记录、保留最新记录 | PASS |
| V2-D10-04 | `LOG_LEVEL=error` 子进程：stdout/stderr 抑制 `info`/`warn`，但 `queryLogs()` 缓冲完整保留脱敏后的 `info`/`warn`/`error`（零明文） | PASS |
| V2-D10-05 | `LOG_JSON=0` 文本回退格式：输出可读 `[info]` / `[warn]` 文本且手机号与敏感字段全部脱敏 | PASS |
| V2-D10-06 | 未登录、伪造 `Bearer` Token、错误作用域（`studio`）访问 `GET /api/ops/logs` 全部返回 `401` 且无堆栈泄露 | PASS |
| V2-D10-07 | 超管登录检索 `GET /api/ops/logs`：验证 `totalBuffered`、`limit=3` 精确截断、`limit=notanumber` 兜底、`limit=9999` 封顶 `300`，无超管明文凭据 | PASS |
| V2-D10-08 | 对话流式 `chat.stream.done` 日志（stdout + `/api/ops/logs`）：含 `routeTier` / `cacheHit` / `cacheKey` / `ttftMs` / `totalMs` / `requestId` / `tenant`；第二次同问命中 `L0_CACHE`（`cacheHit: true`） | PASS |
| V2-D10-09 | `GET /api/ops/logs` 按 `traceId`、`tenant=yinxing`、`q=chat.stream.done`、`level=warn`（warn+error）、`level=error` 精确过滤 | PASS |
| V2-D10-10 | 异常输入风暴：非法 JSON（400）与错误 `Content-Type`（`text/plain`）不泄栈，`X-Request-Id` 与 `http.access` 全量捕获 | PASS |
| V2-D10-11 | 异常输入风暴：超大 body（>10MB）触发 `413` JSON、无 `PayloadTooLargeError` / 内部路径泄露，`http.access` 捕获 413 | PASS |
| V2-D10-12 | 异常输入风暴：数组/对象 `message` 与非法 `history` 发往 `/api/t/yinxing/chat` 及 `/chat/stream` 不崩溃（`< 500`、无堆栈泄露） | PASS |
| V2-D10-13 | 异常输入风暴：畸形 URI（`/api/%E0%A4%A`、`/%c0%af`）与路径穿越（`/api/t/yinxing/..%2f..%2fetc/passwd`、`/..%2fpackage.json`）零泄露拦截 | PASS |
| V2-D10-14 | 异常输入风暴后（无效 Token `401` / 不存在租户 `404`）服务持续 `200` 健康（`/api/products`、`/api/t/yinxing/products`、`/api/ops/system/readiness`） | PASS |
| V2-D10-15 | 访问日志对路径中手机号自动脱敏（`139****5678`），剥离 query string 中的 `token`/`apiKey`，不落请求体 `showroomPasscode` | PASS |
| V2-D10-16 | 并发 6 个混合请求（2× SSE 对话 + products + quote + ops logs + ops overview）零崩溃、零串线（`X-Request-Id` / SSE `traceId` 严格对应） | PASS |
| V2-D10-17 | 幂等性：租户订单 `POST /api/t/yinxing/orders` 并发 4 次相同 `Idempotency-Key`，仅落 1 单（1 次 `idempotent: false` + 3 次 `idempotent: true`） | PASS |
| V2-D10-18 | 幂等性：门店预约 `POST /api/appointments` 60s 内重复提交返回原预约 ID、`Idempotency-Replayed: true`、`idempotent: true` | PASS |
| V2-D10-19 | 幂等性：报价单核销券 `POST /api/studio/quotes/:id/redeem` 并发 4 次核销，恰好 1 次 `200`（`converted`）、3 次 `409` | PASS |
| V2-D10-20 | `/ops` 页面登录后点击「结构化日志检索」，输入关键词 `chat.stream.done` 检索渲染 `.log-line`、`#ops-logs-meta` 计数正确，清空后无明文手机号/密钥且零 `pageerror` | PASS |

## 3. 已修复缺陷（仅限本维度独立服务文件）

### 修复 1：`src/platform/services/logger.js:27-28`（`redact` 未处理 `BigInt` 导致 `/api/ops/logs` 序列化风险）
- **根因**：`redact()` 对 `typeof value !== 'object'` 原样返回 `BigInt`，`write()` 外层 `try/catch` 虽阻止了 `logInfo()` 抛错，但 `logBuffer.push(entry)` 发生在 `JSON.stringify` 之前，导致含 `BigInt` 的条目残留进环形缓冲。后续 `GET /api/ops/logs` 执行 `res.json()` 时会抛出 `TypeError: Do not know how to serialize a BigInt`。
- **修复**：在 `redact()` 中新增一行 `if (typeof value === 'bigint') return value.toString();`。

## 4. 发现的共享文件缺陷与补丁建议（未直接修改）

1. **`src/server.js:4582-4590`（JSON 解析失败 400 与超大请求体 413 未写入 `http.error`/`http.parse_error` 结构化日志）**
   - 现状：该中间件早于兜底错误处理（`src/server.js:4752-4765`）捕获 `entity.parse.failed` 与 `entity.too.large` 并直接 `return fail(...)`，导致畸形 JSON 与 413 攻击流量只有 `level: 'info'` 的 `http.access`，在 `/api/ops/logs?level=warn` 或 `level=error` 中不可见。
   - 建议补丁：
     ```js
     app.use((err, req, res, next) => {
       if (err && err.type === 'entity.parse.failed') {
         logWarn('http.parse_error', { requestId: req.requestId || '', method: req.method, path: String(req.originalUrl || req.url || '').split('?')[0], status: 400, type: err.type });
         return fail(res, 400, '请求体不是合法 JSON');
       }
       if (err && err.type === 'entity.too.large') {
         logWarn('http.payload_too_large', { requestId: req.requestId || '', method: req.method, path: String(req.originalUrl || req.url || '').split('?')[0], status: 413, type: err.type });
         return fail(res, 413, '请求内容过大，请精简后再试');
       }
       return next(err);
     });
     ```

2. **`src/platform/routes/tenant-public.js:3240-3303`（多租户 `POST /api/t/:slug/leads` 与 `/appointments` 缺少幂等防重放）**
   - 现状：老端点 `POST /api/appointments`（`src/server.js:2660-2670`）有 60 秒内容签名去重，多租户订单 `POST /api/t/:slug/orders`（`src/platform/routes/tenant-public.js:3342-3385`）有 `Idempotency-Key` 唯一索引防重放；但多租户 `handleCreateLead`（服务 `/leads` 与 `/appointments`）未读取 `Idempotency-Key`，也未做 60 秒重复预约去重，弱网双击会插入重复线索。
   - 建议补丁：在 `leads_appointments` 增补可选 `idempotency_key` 索引，或在 `handleCreateLead` 写入前增加 `(tenant_id, lead_type, customer_phone, visit_date, visit_slot, note)` 60 秒去重查询并返回 `idempotent: true` 与 `Idempotency-Replayed: true`。

3. **`src/server.js:2683`（老版预约端点 `console.log` 打印明文手机号）**
   - 现状：`console.log(\`[axing] appointment ${appointment.id} ${name} ${phone} ...\`)` 直接输出原始 11 位手机号到标准输出（虽未进 `logBuffer`，但会污染宿主机/容器日志采集）。
   - 建议补丁：替换为 `logInfo('legacy.appointment.created', { id: appointment.id, phone, date, slot, productCount: productIds.length })` 或 `maskPhone(phone)`。

4. **可观测性微调建议（`src/platform/services/logger.js`，非阻断）**
   - `logger.js:15`：`SENSITIVE_KEY_RE` 末尾泛匹配 `code`，可能误伤 `statusCode` / `planCode` 等非敏感字段；可收紧为 `(?:^|_)code$`（保留 `passcode` / `verifycode` / `verify_code`）。
   - `logger.js:116-123`：`accessLogMiddleware` 目前未提取 `/api/t/:slug/` 中的 `tenant`，导致 `GET /api/ops/logs?tenant=yinxing` 仅命中 `chat.stream.done` 等显式携带 `tenant` 的业务日志，未覆盖访问日志；可正则提取 `const m = path.match(/^\/api\/t\/([^/]+)/); if (m) fields.tenant = m[1];`。
