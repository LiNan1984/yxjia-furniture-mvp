# D10 · 异常恢复与弱网容错 测试报告

- 测试文件：`tests/eval/dim-10-resilience.test.js`（独占，20 条）
- 端口：3569（自带 spawn，临时 SQLite：`os.tmpdir()/yxjia-dim10-<ts>.sqlite`，`CHAT_GUIDE_FAKE_MODEL=1`，清空所有外部 API key，不设 `NODE_ENV=test`）
- 运行命令：`PW_NO_WEBSERVER=1 ./node_modules/.bin/playwright test tests/eval/dim-10-resilience.test.js --workers=1 --reporter=line`
- 最终结果：**20 passed (1.5s)**

## 1. 20 条用例清单

| 编号 | 用例 | 断言要点 |
|---|---|---|
| D10-01 | 非法 JSON body 返回 400 JSON 人话（不是 500 / HTML） | `POST /api/orders` 畸形 JSON → 400、`application/json`、`success:false`、含「JSON」、无堆栈 |
| D10-02 | 超过 10MB 的请求体返回 413 JSON 人话且不泄露堆栈 | 10.5MB body → 413、JSON、含「过大/太大」、无内部路径 |
| D10-03 | 未知 /api 路由返回 404 JSON 而不是 HTML/500 | GET/POST `/api/definitely-not-exists-d10` → 404 JSON `API 不存在` |
| D10-04 | 未知非 api 页面返回 404 且服务不崩 | `GET /no-such-page-d10-xyz` → 404；随后 `/api/products` 仍 200 |
| D10-05 | 空 message 聊天返回 400 人话（空串与纯空格） | `""` / `"   "` / `"\n\t"` → 400「请输入您想咨询的问题」 |
| D10-06 | 不存在的租户 slug 快速返回 404 人话 | chat/bootstrap → 404「未找到该品牌展厅」，耗时 < 2s |
| D10-07 | message 传数组/对象等错误类型返回 400 人话且不崩 | 数组/对象 message（含 stream）→ 400「问题格式不对」；合法消息仍 200 |
| D10-08 | 重复提交同一订单（同手机号+同商品+同内容）幂等不重复落单 | 两次 POST 同 payload → 同 order.id、`idempotent:true`、`Idempotency-Replayed:true`，按手机号查只有 1 单 |
| D10-09 | 重复提交同一预约幂等不重复且不崩 | 两次 POST 同预约 → 同 appointment.id、`idempotent:true`；落盘 `appointments.json` 只有 1 条 |
| D10-10 | 并发 5 个 chat/stream 全部完整返回且互不串线 | 5 并发 SSE：200、`text/event-stream`、首 status 末 done、>=1 delta、reply 非空、traceId 互不相同 |
| D10-11 | 构造非法参数请求后服务仍健康返回 200（异常兜底） | 5 类畸形请求全 4xx、进程 `exitCode===null`、`/api/products` 与 bootstrap 200 |
| D10-12 | 各类错误响应不泄露堆栈或服务器内部路径 | 400/413/404/401 共 7 个响应：均 JSON、`success:false`，不含 `/Users/`、`node_modules`、`.js:行号`、`SyntaxError` 等 |
| D10-13 | 触发限流返回 429 且带人话与 Retry 信息 | 预约按手机号查询第 21 次 → 429、中文人话含门店电话、`retryAfterSeconds>0` 且等于 `Retry-After` 头 |
| D10-14 | 超长 query / 超长 header 不崩且服务继续可用 | 20KB query 与 30KB header → 431（4xx）；进程存活，`/api/products` 仍 200 |
| D10-15 | 空 body 的 POST 返回 400 人话（订单/聊天/预约） | 三个接口空 body → 400 且分别返回「商品必填」「请输入您想咨询的问题」「怎么称呼您」 |
| D10-16 | 错误 Content-Type（text/plain）容错返回 400 人话而不是 500 | orders/chat `text/plain` → 400 JSON 人话，进程存活 |
| D10-17 | 无效 token 返回 401 人话而不是 500 | `/api/auth/me` 坏 cookie → 401「未登录」；`/api/t/yinxing/leads/mine` 坏 token → 401；可选鉴权 `/auth/me` 按游客 200 `user:null` |
| D10-18 | 同一 session 并发请求不互相污染（租户隔离） | yinxing 登录 token 并发打 yinxing×3 + longjiang-muye×3：前者均返回本人手机号，后者均 `user:null`、`leadUnlocked:false` |
| D10-19 | 静态文件路径穿越（/..%2f）被拦，正常图片仍可访问 | 4 条编码穿越路径 → >=400 且不泄露源码/订单；`/images/sofa-zhongshi.jpg` 仍 200 图片 |
| D10-20 | 异常请求风暴后进程仍存活，/api/products 依然 200 | 9 个并发畸形请求全 4xx、`exitCode===null`、`/api/products` 与 bootstrap 200 |

## 2. 发现并修复的真实问题

### 2.1 message 传数组/对象被静默强转成字符串（错误参数类型）
- 文件/行号：`src/platform/routes/tenant-public.js:2125-2131`（`prepareChatContext`）
- 根因：`String(req.body?.message || '')` 会把 `["沙发","床"]` 强转成 `"沙发,床"`、把对象转成 `"[object Object]"`，返回 200 并进入导购链路，属于错误输入被静默吞掉。
- 修法：`message` 存在且非字符串时抛出 400「问题格式不对，请直接输入文字」，由 `wrapAsync` 统一返回 JSON 400。

### 2.2 429 限流响应缺少可重试信息
- 文件/行号：
  - `src/server.js:550-561`（`fail` 统一注入 `Retry-After` 头 + `retryAfterSeconds`）
  - `src/server.js:1600-1606`、`src/server.js:1630-1636`（`/api/chat/guide`、`/api/chat/guide/stream` 直接 `res.status(429)` 分支）
  - `src/platform/routes/tenant-public.js:164-172`（`fail` 统一注入，支持 `extra.retryAfterSeconds` 覆盖）
  - `src/platform/routes/tenant-public.js:2686-2693`（试摆配额 429 显式给 86400 秒）
- 根因：此前 429 只有中文文案，没有 `Retry-After` 头或剩余秒数字段，客户端/前端无法提示「多久后再试」，弱网重试也缺少退避依据。
- 修法：所有 429 经 `fail` 统一带 `Retry-After` 响应头与 `retryAfterSeconds` 字段（默认 3600，日配额 86400），文案保持人话与门店电话。

### 2.3 订单重复提交未幂等（弱网重试/双击会重复落单）
- 文件/行号：`src/server.js:2476-2496`（`POST /api/orders`）
- 根因：每次 POST 都 `unshift` 新订单，同手机号+同商品+同内容在 60 秒内重复提交会生成多张订单。
- 修法：对「手机号 + 商品 + 称呼 + 地址 + 规格 + 备注 + 数量」生成签名，60 秒内命中已有订单则直接返回原单，附 `idempotent:true` 与 `Idempotency-Replayed: true` 响应头，不再落新单。签名包含称呼/地址/备注等字段，避免影响正常的多笔不同配置订单（既有 api-v3 测试的两笔同手机号订单不受影响）。

### 2.4 预约重复提交未幂等
- 文件/行号：`src/server.js:2625-2638`（`POST /api/appointments`）
- 根因：双击/弱网重试会写入两条完全相同的预约，店主后台出现重复到店名单。
- 修法：对「手机号 + 日期 + 时段 + 称呼 + 商品列表 + 备注」生成签名，60 秒内重复提交返回原预约并标记 `idempotent:true` / `Idempotency-Replayed: true`。

### 2.5 补充说明：413 / 错误兜底（并行共享文件改动）
- 首次探测时超限请求体由 Express 默认错误处理返回 HTML 且含 `PayloadTooLargeError` 堆栈；探测期间共享文件 `src/server.js:4522-4530` 与 `src/server.js:4691-4709` 已由并行维度（D06）补齐 `entity.too.large → 413 JSON` 与统一错误兜底。本维度未重复改动该段，只通过 D10-02 / D10-12 回归锁住「413 JSON 人话 + 不泄露堆栈」。
- 进程级 `unhandledRejection` / `uncaughtException` 兜底（`src/server.js:4711-4718`）已有，本维度用 D10-11 / D10-20 的畸形请求风暴验证进程存活与后续 200。

## 3. 最终运行结果

```
Running 20 tests using 1 worker
  20 passed (1.5s)
```

- `node --check src/server.js` ✅
- `node --check src/platform/routes/tenant-public.js` ✅
- `node --check tests/eval/dim-10-resilience.test.js` ✅
- 测试后 `data/orders.json` / `data/appointments.json` 已备份还原，无测试手机号残留；临时 SQLite 已删除。

## 4. 修改文件列表

- `tests/eval/dim-10-resilience.test.js`（新增，D10 独占测试文件）
- `src/server.js`（429 Retry 信息、订单/预约幂等）
- `src/platform/routes/tenant-public.js`（message 类型校验、429 Retry 信息）
- `docs/eval/dim-10-report.md`（新增，本报告）
