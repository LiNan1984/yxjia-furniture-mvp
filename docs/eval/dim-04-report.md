# D04 维度报告：用户长期体验与状态连续性

- 测试文件：`tests/eval/dim-04-long-term-ux.test.js`（独占）
- 端口：3563（独立 spawn `src/server.js` + 临时 SQLite，`CHAT_GUIDE_FAKE_MODEL=1`，清空所有外部 API key，未设 `NODE_ENV=test`）
- 运行命令：`PW_NO_WEBSERVER=1 ./node_modules/.bin/playwright test tests/eval/dim-04-long-term-ux.test.js --workers=1 --reporter=line`
- 最终结果：**20 passed (10.5s)**
- 回归验证：`tests/platform-e2e.test.js` 4 passed；修改文件全部 `node --check` 通过

## 1. 20 条用例清单（D04-01 .. D04-20）

| # | 用例 | 断言要点 |
|---|---|---|
| D04-01 | localStorage 状态与匿名 ID 按租户隔离 | `/s/yinxing` 写入 `tenant:yinxing:state-v2` / `tenant:yinxing:anon-id`；切到 `/s/longjiang-muye` 后 `AXING.state` 为默认值、anon-id 不同、yinxing 数据未被覆盖、旧 `axing-state-v1` 不存在 |
| D04-02 | 刷新后状态恢复并回填预约表单 | `productId/productName/phone/roomUrl` 写入后 reload 从 localStorage 恢复；带 `#view-booking` 刷新后 `#ax-bk-phone` 自动回填 |
| D04-03 | 下单后按手机号可查 | `POST /api/t/yinxing/orders` 201，返回订单字段完整、价格 > 0、状态「待联系」，下发 HttpOnly 留资解锁 Cookie；`GET /orders/by-phone/:phone` 可查到 |
| D04-04 | 我的订单列表含刚下单且倒序 | 连续下两单，列表长度 2、`total=2`、最新一单排第一、`createdAt` 倒序 |
| D04-05 | 保存方案后按手机号可查 | `POST /scenes` 持久化 body 的 `customerPhone`；`/scenes/by-phone/:phone`、`/scenes?phone=`、`X-Anon-Id` 均可查；匿名返回脱敏号；非法手机号 400 |
| D04-06 | 预约提交后按手机号可查 | `POST /appointments` 201 返回 appointment + receiptToken；`/appointments/by-phone/:phone` 命中；回执可验真、脱敏；跨租户回执 403 |
| D04-07 | 试摆历史按手机号可查 | `POST /tryon/jobs` 带 `phone` 后，`GET /tryon/history?phone=` 返回该 jobId；匿名响应不含完整手机号；非法手机号 400 |
| D04-08 | 留资解锁状态持久 + HMAC 防伪 | 有效 `pf_lead_unlocked_yinxing` Cookie → bootstrap `leadUnlocked=true`（HttpOnly/SameSite=Lax/Max-Age=2592000）；伪造 `=1`、篡改签名、跨租户复用均 `false` |
| D04-09 | 无 localStorage 仍可凭手机号找回订单 | 浏览器注入 localStorage 抛错后页面零 pageerror、`AXING` 正常；页面内 fetch `/orders/by-phone/:phone` 找回订单且脱敏 |
| D04-10 | 登出后会话失效 | 登出返回清除 `pf_cust_session` 与 `pf_lead_unlocked_<slug>`（Max-Age=0）；旧 Cookie/Bearer 调 `/auth/me` 均为 `user:null`、`leadUnlocked:false`；DB `sessions` 行已删 |
| D04-11 | 隐私同意写入 `privacy_consent_logs` | `POST /privacy/consent` 201；DB 行 tenant_id/anon_id/consent_scope/policy_version/consented_at 完整；`/privacy/status` 同租户 `consented=true`、跨租户 `false` |
| D04-12 | 大字模式偏好跨刷新保留 | 点击 `#elderlyToggle` → `html.ax-elderly`、aria-pressed=true、`tenant:yinxing:elderly='1'`；reload 仍生效；切到 longjiang-muye 不继承（非 '1'） |
| D04-13 | 重复提交订单不产生重复 | 同 `Idempotency-Key` 两次：首 201 `idempotent:false`、次 200 `idempotent:true` 且同订单号，DB 仅 1 行；无幂等键两次生成 2 条独立订单 |
| D04-14 | 同一手机号多订单列表完整 | 3 单全返回、倒序、字段（productName/priceFen/quantity/createdAt/maskedPhone）完整 |
| D04-15 | 跨租户手机号查询隔离 | yinxing 写入订单/方案/预约/试摆后，longjiang-muye 四个 by-phone/history 查询全为空；跨租户商品下单 404 |
| D04-16 | 方案更新 / 删除 | PATCH 标题/items/roomUrl 持久且分享页可见；错误 anonId / 无身份 403；跨租户 404；DELETE 错身份 403、正确身份 200，分享页 404、DB 行删除 |
| D04-17 | 登录态过期 / 无效 token 处理 | DB 置过期后 `/auth/me` `user:null` 且过期 session 行被清理；伪造 Bearer `user:null`；studio token 不冒充顾客会话；错误验证码 401 |
| D04-18 | 首次访问 vs 回访引导差异 | 首访显示 `#ax-first-visit-hint`、无 `#ax-revisit-hint`，`visit-v1.visitCount=1`；刷新后显示「第 2 次」欢迎回来、首访时间保留；另一租户仍首访 |
| D04-19 | 预约状态可查且字段完整 | 登录本人查：date/slot/visitDate/visitSlot/status/rawStatus/customerName/customerPhone/note/intentItems/productNames/createdAt/updatedAt 全量；studio PATCH `contacted` 后顾客侧变「已联系」；查他人 403、非法号 400 |
| D04-20 | 手机号脱敏展示不泄露完整号 | 匿名查订单/预约/方案/试摆历史/回执的 JSON 均不含完整手机号，`maskedPhone=138****0020`；订单姓名/地址/备注也脱敏；本人登录后查自己订单可见完整姓名/地址/备注/手机号 |

## 2. 发现并修复的真实问题

多租户 `/api/t/:slug/*` 前端 `api.js` 已按多租户调用订单/预约/方案/试摆历史，但 `tenant-public.js` 缺失对应路由，且方案保存丢弃 `customerPhone`、无方案更新/删除、无回访标记。修复如下：

1. **多租户订单体系缺失**（`src/platform/routes/tenant-public.js:3098-3182`，`src/platform/db/sqlite.js:692-714`）
   - 根因：`POST /api/t/:slug/orders`、`GET /orders/by-phone/:phone` 不存在，订单只存在旧单租户 `data/orders.json`，多租户下无法按手机号找回，也没有租户隔离/幂等。
   - 修法：在 `runSchemaMigrations` 增量建表 `customer_orders`（不改既有 21 表，含 `(tenant_id, idempotency_key)` 部分唯一索引与手机号索引）；新增下单（商品归属校验、手机号校验、登录自校验、`Idempotency-Key` 幂等、下发留资解锁 Cookie）与按手机号查询（登录仅查自己、匿名脱敏+IP 日限额）。
2. **多租户预约按手机号查询/提交别名缺失**（`src/platform/routes/tenant-public.js:3030-3096`）
   - 根因：`/appointments/by-phone/:phone` 不存在（`api.js` 兜底请求会 404），且无 `POST /appointments`；预约提交后只能凭回执查，老人记不住回执。
   - 修法：把 `POST /:slug/leads` 抽成 `handleCreateLead`，同时挂载 `POST /:slug/appointments`（兼容 `productIds` 转 `intentItems`，响应附 `appointment`）；新增 `GET /:slug/appointments/by-phone/:phone`（状态中英文映射、字段完整、匿名脱敏、登录限本人）。
3. **方案保存丢手机号 / 无按手机号查询 / 无更新删除**（`src/platform/routes/tenant-public.js:3246-3378`）
   - 根因：`POST /scenes` 只取 `req.customerSession?.phone`，忽略 body `customerPhone`（游客填手机号保存后永远查不到）；`GET /scenes` 忽略 `?phone=`；无 `/scenes/by-phone/:phone`；无 PATCH/DELETE。
   - 修法：`POST` 持久化 `customerPhone`（校验格式）；`GET /scenes?phone=` 与 `GET /scenes/by-phone/:phone` 共用 `listScenesByPhone`（匿名脱敏+限额，登录限本人）；新增 `PATCH/DELETE /scenes/:sceneId`，按登录手机号或 `X-Anon-Id` 严格归属校验，跨租户 404。
4. **试摆历史无法按手机号查询**（`src/platform/routes/tenant-public.js:2757-2764, 2848-2853, 2892-2935`，`src/platform/db/sqlite.js:715-723`）
   - 根因：`tryon_jobs` 只记 `user_id/anon_id`，无手机号关联；`GET /tryon/history` 不存在。
   - 修法：增量建表 `tryon_phone_index`；`POST /tryon/jobs` 记录 `phone/customerPhone`（或登录手机号）到索引；新增 `GET /:slug/tryon/history?phone=`，按 `users.phone` 或索引查询，登录限本人、匿名脱敏。
5. **登出未清顾客 Cookie + 商家 token 可冒充顾客会话**（`src/platform/routes/tenant-public.js:1708, 2103-2108`）
   - 根因：`clearSessionCookie()` 无参只清 `pf_session`，实际顾客 Cookie 是 `pf_cust_session`；租户中间件只校验 `tenantId` 未校验 `scope`，studio 会话被当作 customer session。
   - 修法：登出按 `expectedScope:'customer'` 取 token 并同时清 `pf_cust_session` 与旧 `pf_session`；租户中间件要求 `rawSession.scope === 'customer'`。
6. **首次访问 vs 回访引导缺失**（`src/axing/js/app.js:61-81, 566`，`src/axing/js/view-home.js:272-296`）
   - 根因：无任何访问标记，首访与回访展示相同引导。
   - 修法：按租户写入 `tenant:<slug>:visit-v1`（visitCount/firstVisit/firstVisitAt），`ctx.visit` 暴露给 view；首页首访显示首访提示、回访显示「第 N 次来访」欢迎卡。
7. **前端 API 封装补齐**（`src/axing/js/api.js:473, 517-522, 570, 649-655`，`src/axing/js/view-tryon.js:709`）
   - 新增 `ordersByPhone` / `tryonHistory` / `updateScene` / `deleteScene`，试摆任务透传 `phone`。

## 3. 修改文件列表

- `tests/eval/dim-04-long-term-ux.test.js`（新增，20 用例）
- `docs/eval/dim-04-report.md`（新增，本报告）
- `src/platform/db/sqlite.js`（增量表 `customer_orders` / `tryon_phone_index`）
- `src/platform/routes/tenant-public.js`（订单、预约查询/别名、方案手机号/更新删除、试摆历史、脱敏/限额、会话 scope 与登出 Cookie）
- `src/axing/js/app.js`（访问标记 `visit-v1`）
- `src/axing/js/view-home.js`（首访/回访引导卡）
- `src/axing/js/api.js`（订单/试摆历史/方案更新删除封装 + 试摆 phone）
- `src/axing/js/view-tryon.js`（试摆透传 phone）

> 备注：`data/*.json` 未被测试写入（订单全部落临时 SQLite）；未修改 `playwright.config.js` 与其它维度测试文件。
