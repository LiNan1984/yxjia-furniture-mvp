# D07 运营管理后台 · 评测报告

- 分支：`feat/edge-cloud-golden-tests`
- 测试文件：`tests/eval/dim-07-ops-admin.test.js`
- 端口：3566（临时 SQLite `PLATFORM_DB_PATH`，离线确定性，不设 `NODE_ENV=test`）
- 结果：**20/20 passed**（连续两次运行均通过，约 5s）

## 1. 用例清单（D07-01 ~ D07-20）

| 编号 | 用例 | 断言要点 |
|---|---|---|
| D07-01 | 未登录访问 /api/ops/overview 等运维接口一律返回 401 人话 JSON | overview/me/tenants/ledger 无凭据与伪造 token 均 401 JSON，error 含「超级管理员」 |
| D07-02 | 错误密码或缺少凭据登录返回 401/400 且不下发会话 Cookie | 错密码 401、错手机号 401、缺字段 400，失败响应无 Set-Cookie |
| D07-03 | 正确登录返回 token 与 pf_ops_session Cookie，/me 200，登出后 token 失效 | token 格式、HttpOnly Cookie、maskedPhone=138****0001、Bearer/Cookie 双通道 /me、logout 清 Cookie 并吊销会话 |
| D07-04 | overview 返回 tenants/tryon/network/financials/recentLedger/plans 完整结构 | 六大字段与类型、5 个套餐目录、network 含 activeSupplyLinks≥1 |
| D07-05 | overview 租户总数/类型分布与 /tenants 列表完全一致 | total/active/pendingReview/suspended/factory/retailer/hybrid 逐项对账 |
| D07-06 | overview financials 与 usage_ledger 账本汇总、订阅 ARR 对账一致 | 插入账本后 totalUpstreamCostMicro=账本求和、ARR=active 订阅求和、毛利/毛利率公式一致、recentLedger 含最新行 |
| D07-07 | /tenants 返回 3 个种子租户及订阅/统计字段，并支持筛选 | yinxing/longjiang-muye/nankang-songhe、订阅 plan/配额/商品与形象统计、type/q/status 筛选 |
| D07-08 | 挂起租户后 C 端 /api/t/:slug/products 与 bootstrap 立即 404 | PATCH suspended → C 端 404 且文案含「暂停」，随后恢复 |
| D07-09 | 挂起后恢复上线，C 端展厅 200 且商品列表恢复 | suspended 404 → active 后 products/bootstrap 200、/tenants 状态 active |
| D07-10 | 普通顾客/商家 token 访问 ops 被拒；混合 Cookie 下 ops 会话仍可用且不越权 | 顾客 OTP token、studio owner token、pf_cust_session 单独均 401/403；pf_cust_session+pf_ops_session 混合时 ops 200；顾客 Bearer 优先仍拒绝 |
| D07-11 | /ledger 支持 limit/offset 分页，返回 total 与完整账本字段 | 插入 5 条账本，limit/offset 页不重叠且降序、total 为全量、14 个字段齐全、越界空页、limit 夹取 1..200 |
| D07-12 | 外观专利避风港工单创建、下架商品、恢复商品、结案全流程 | 创建 201 + 24h SLA、pendingCount 变化、hide_product 商品 C 端 404、restore_product 恢复 200、counter_notify/resolve 状态流转与备注留痕 |
| D07-13 | retention-cleanup dryRun 返回完整统计且不删除；正式执行清理过期房间与边缘任务 | dryRun 字段齐全且 DB 行保留；dryRun=false 删除过期 room 与旧 inference_task、skippedStatic 计数正确；未登录 401 |
| D07-14 | /system/readiness 返回 postgres/llm/tryonProviders/checkedAt 且诚实报告离线状态 | sqlite 驱动、schema 存在、表数≥21、RLS 策略>0、无 PG 连接、llm 未就绪、tryon key 未配置、checkedAt 为当前 ISO |
| D07-15 | 非法参数返回 400/404 人话 JSON，不出现 500 或堆栈泄露 | 无效套餐/租户状态/审核状态/负数充值/缺字段/跨租户商品/非法动作/非法 JSON/非数字 limit 全部 400/404 且无堆栈；非法 PATCH 不污染数据 |
| D07-16 | 未知 ops 路由返回 404 JSON（已登录），未登录先 401 不泄露路由存在性 | GET/POST 未匹配路由 404 `{success:false,error:'API 不存在'}`；未登录 401；无 HTML |
| D07-17 | 跨租户统计不串：ledger 按租户过滤、overview 与各租户 stats 对账一致 | 三租户分别写账本/试摆任务，tenantId 过滤无串行、不存在租户返回空、overview 与 DB 全量对账、各租户 stats 对账 |
| D07-18 | 挂起租户在 /tenants 与 overview 状态字段准确，筛选与 C 端联动一致 | suspended 后 /tenants 字段、?status=suspended/active 筛选、overview suspended=1/active=2、C 端 404；恢复后回 3 active |
| D07-19 | /ops 页面加载 200、资源完整、登录后渲染 3 家租户且无 pageerror | 页面 200 + 标题、登录门→填凭据→控制台显示 3 家租户与同步时间、视图切换、退出清 token、静态资源无 4xx/5xx、无 pageerror |
| D07-20 | 重复挂起/恢复租户幂等返回 200，不产生重复订阅或账本副作用 | 连续两次 suspended/两次 active 均 200、状态正确、C 端联动正确、subscriptions/usage_ledger 行数不变、overview 回到 3 active |

## 2. 发现并修复的真实问题

### 问题 1：`POST /api/ops/compliance/retention-cleanup` 恒 500（`edgeTaskRows is not defined`）
- 文件：`src/platform/services/retention-cleanup.js`
- 位置：原第 113–165 行（现第 113–122、164 行）
- 根因：`edgeTaskRows` / `edgeEventRows` / `edgeArtifactRows` 用 `const` 声明在 `try` 块内，但函数末尾 `return` 的 `edgeScanned: edgeTaskRows?.length || 0` 在 `try` 块外引用。边缘表未初始化时 `try` 提前抛错被 catch 吞掉，引用仍会触发 `ReferenceError`，导致所有 dryRun 与非 dryRun 清理请求 500（前端「一键 90 天清理」按钮实际完全不可用）。
- 修法：在 `try` 外声明 `let edgeScanned = 0`，查询成功后赋值 `edgeScanned = edgeTaskRows.length`，`return` 改用 `edgeScanned`。`node --check` 通过。

### 问题 2：同浏览器同时登录 C 端/工作台时，超管 Cookie 会话被抢占导致 401
- 文件：`src/platform/routes/ops.js`
- 位置：`requireOpsAuth`，现第 154 行（原第 153 行）
- 根因：`resolveSession({ headers, cookies })` 未指定 `expectedScope`，`extractSessionToken` 按 `pf_session → pf_cust_session → pf_studio_session → pf_ops_session` 顺序取第一个 Cookie。超管在浏览器里若同时访问过 C 端展厅，`pf_cust_session` 会先被取到，`session.scope !== 'ops'` 直接 401，即使 `pf_ops_session` 有效。
- 修法：改为 `resolveSession({ headers: req.headers, cookies }, { expectedScope: 'ops' })`（注意 `expectedScope` 必须作为第二参数 options 传入），只读取 `pf_ops_session` / 兼容 `pf_session`，Bearer 优先级不变。

### 问题 3：`POST /api/ops/logout` 吊销错作用域会话且清不掉 ops Cookie
- 文件：`src/platform/routes/ops.js`
- 位置：`router.post('/logout')`，现第 213、215 行（原第 212、214 行）
- 根因：`extractSessionToken(req)` 无 `expectedScope` 时会优先取 `pf_cust_session`（吊销了顾客会话而非超管会话）；`clearSessionCookie()` 无 scope 时清的是 `pf_session`，`pf_ops_session` 残留。
- 修法：`extractSessionToken(req, { expectedScope: 'ops' })` + `clearSessionCookie('ops')`，确保登出吊销 ops 会话并下发 `pf_ops_session=; Max-Age=0`。

### 问题 4：`PATCH /api/ops/tenants/:id` 对非法 status/verifyStatus 静默忽略返回 200
- 文件：`src/platform/routes/ops.js`
- 位置：`router.patch('/tenants/:id')`，现第 419–424 行
- 根因：`VALID_TENANT_STATUSES.has(body.status) ? body.status : existing.status` 把非法值当「未传」处理，调用方传 `status:'hacked'` 得到 200 且误以为成功；与契约「非法参数 400 人话」不符。
- 修法：显式校验 `body.status !== undefined` / `rawVerify !== undefined`，不合法时返回 400 人话错误（`无效的租户状态，仅支持 pending_review / active / suspended` / `无效的审核状态，仅支持 pending / verified / rejected`）。

### 问题 5：`GET /api/ops/ledger` 无分页偏移且 `total` 只是当前页条数
- 文件：`src/platform/routes/ops.js`
- 位置：`router.get('/ledger')`，现第 539–573 行
- 根因：只接受 `limit`，无 `offset`；`total: rows.length` 等于当页条数而非匹配总数，运营无法翻页审计账本。
- 修法：新增 `offset`（默认 0，负数归 0），SQL `LIMIT ? OFFSET ?`，并查询匹配总数返回 `{ ledger, total, limit, offset }`（`total` 为全量匹配条数）。前端未依赖旧 `total` 语义，无回归。

## 3. 运行结果

```bash
node --check src/platform/routes/ops.js
node --check src/platform/services/retention-cleanup.js
node --check tests/eval/dim-07-ops-admin.test.js
PW_NO_WEBSERVER=1 ./node_modules/.bin/playwright test tests/eval/dim-07-ops-admin.test.js --workers=1 --reporter=line
```

结果：`20 passed (4.6s)`，连续两次运行均 20/20 通过；未运行其它维度测试、未改 `playwright.config.js`、未污染 `data/`。

## 4. 修改文件列表

- 新增：`tests/eval/dim-07-ops-admin.test.js`
- 修改：`src/platform/routes/ops.js`（鉴权作用域、logout 作用域、PATCH 参数校验、ledger 分页）
- 修改：`src/platform/services/retention-cleanup.js`（修复 edgeScanned 引用未定义导致的 500）
- 新增：`docs/eval/dim-07-report.md`
