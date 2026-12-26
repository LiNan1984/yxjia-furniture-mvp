# V2-D06 评估报告：用户权限 RBAC 升档与审计闭环

- **Team**：Team 06（用户权限 RBAC 升档与审计闭环专家）
- **测试文件**：[`tests/eval/v2-dim-06-rbac-audit.test.js`](../../tests/eval/v2-dim-06-rbac-audit.test.js)
- **独立端口**：`3575`（`assertPortFree(3575)` 守卫）
- **数据库与模型模式**：独立临时 SQLite（`os.tmpdir()`），离线确定性 `env`（`CHAT_GUIDE_FAKE_MODEL=1`，全部模型 Key 置空），`afterAll` 停服并清理临时 sqlite 与 single-test sqlite。
- **运行命令**：
  ```bash
  ./node_modules/.bin/playwright test tests/eval/v2-dim-06-rbac-audit.test.js --workers=1 --reporter=line
  ```
- **最终结果**：**`20 passed (1.5s)`（20/20 通过）**

## 1. 已执行的本维度服务修复

仅修改本团队归属文件 [`src/platform/services/rbac.js`](../../src/platform/services/rbac.js)：

- **`rbac.js:112-118`（`hasPermission` 原型链键防护）**：
  - **问题**：原实现直接访问 `ROLE_PERMISSIONS[String(role || '').trim()]`，传入 `'toString'` / `'constructor'` / `'valueOf'` 等原型链属性名时会返回函数对象并调用 `.has(...)`，抛出 `TypeError: perms.has is not a function`。
  - **修复**：增加 `Object.prototype.hasOwnProperty.call(ROLE_PERMISSIONS, key)` 与 `typeof perms.has === 'function'` 守卫，统一 deny-by-default 返回 `false`。

## 2. 20 条测试用例清单（全部真实断言，零假绿）

| 用例 | 覆盖范围 | 结果 |
|---|---|---|
| `V2-D06-01` | `rbac.js` 权限矩阵完备性：`ROLE_LABELS`、`ALL_PERMISSIONS`、`listRoleMatrix`、`guide ⊂ operator ⊂ owner`、`ops_admin`/`ops_auditor`/`dealer`/`customer`/`guest`、未知角色与原型链键（`toString`/`constructor`/`valueOf`/`__proto__`）防护、`getPermissionMap` | PASS |
| `V2-D06-02` | `rbac.js` C 端 4 级权益分层 `resolveConsumerTier`（L0–L3）与独立临时 SQLite `writeAuditLog`/`queryAuditLogs`（空 `action` 返回 `null`、手机号脱敏、`traceId`、`diff` 与过滤） | PASS |
| `V2-D06-03` | `owner` 登录并创建 `operator` 与两名 `guide`；`dealer` 授权经销商尝试登录 `/api/studio/login` 返回 `403` | PASS |
| `V2-D06-04` | `guide` 商品写入全拦截：`POST /products`、`PATCH /products/:id`、`DELETE /products/:id`、`POST /products/:id/image`、`POST /products/batch-ingest`、`PUT /products/:id/skus` 全部 `403`，DB 无变更 | PASS |
| `V2-D06-05` | `guide` 数字人与分销网络写拦截：`POST /avatars/generate`、`PATCH /avatars/:id`、`POST /network/claim`、`PATCH /network/listings/:id`、`POST /network/invite` 全部 `403`，未写入邀请码 | PASS |
| `V2-D06-06` | `guide` 管理/敏感报表全拦截：`POST /staff`、`PUT /settings`、`GET /roi`、`GET /audit-logs`、`POST /staff/:id/handover`、`POST /leads/pool/reclaim`、`POST /briefing/daily/send` 全部 `403` | PASS |
| `V2-D06-07` | `guide` `GET /api/studio/products` 合法 `200`：自有与认领商品均彻底剥离 `costPriceFen`/`cost_price_fen`/`wholesalePriceFen`/`wholesale_price_fen`/`supplyWholesaleFen`/`supplyWholesaleText`，SKU 亦不含成本与批发价，`priceTier='L2_GUIDE'`；`owner` 对照可见内部价 | PASS |
| `V2-D06-08` | `guide` `GET /leads`、`GET /quotes`、`GET /permissions` 均 `200`，精准返回 `role='guide'` 与全部 allow/deny 标记 | PASS |
| `V2-D06-09` | `operator` 合法权限：`POST /products` `201`、`PATCH /products/:id` `200`、`PUT /settings` 修改品牌基础信息 `name/slogan` `200`；`GET /permissions` 确认 `settings.brand=true`、`settings.security=false`、`staff.manage=false` | PASS |
| `V2-D06-10` | `operator` 越权拦截：`POST /staff`、`POST /staff/:id/handover`、`POST /network/invite` 全部 `403` | PASS |
| `V2-D06-11` | `operator` 安全策略拦截：`PUT /settings` 修改 `privacyConfig.showroomPasscode`、`pricingPolicy.mode`、`pricingPolicy.guideFloorRatio`、`pricingPolicy.dealerTiers` 全部 `403`，数据库原值未被篡改 | PASS |
| `V2-D06-12` | `owner` 全权闭环：添加导购 `201`、修改 `showroomPasscode` `200` 并落库；`/api/studio/audit-logs` 包含 `product.create`、`product.update`、`staff.upsert`、`settings.security_update`，且审计记录不含明文口令与明文手机号（`133****0982`） | PASS |
| `V2-D06-13` | `ops_auditor`（临时 SQLite 插入 `is_platform_admin=2`）登录 `/api/ops/login` 返回 `opsRole='ops_auditor'`；`/overview`、`/tenants`、`/token-economics`、`/traces`、`/logs`、`/caches`、`/audit-logs` 全部 `200` | PASS |
| `V2-D06-14` | `ops_auditor` 写操作全拦截：`PATCH /tenants/:id`、`PUT /tenants/:id/budget`、`POST /caches/purge`、`POST /takedowns`、`POST /compliance/retention-cleanup` 全部 `403`，目标租户仍为 `active`、未生成工单 | PASS |
| `V2-D06-15` | `ops_admin` 执行租户挂起（含恢复）、调预算、清缓存均 `200`，写入 `audit_logs`（`ops.tenant.suspend` / `ops.tenant.budget_update` / `ops.cache.purge`），`actorPhoneMasked='138****0001'` 且 `traceId` 与响应头 `X-Request-Id` 精确一致 | PASS |
| `V2-D06-16` | `audit_logs` 筛选（`action` / `actorRole`）、分页（`limit` / `offset`）与自定义请求头 `X-Request-Id` 透传关联验证 | PASS |
| `V2-D06-17` | 跨租户 `audit_logs` 严格隔离：Studio 端 `yinxing` 与 `longjiang-muye` 互不可见（含试图传入对方 `?tenantId=` 查询参数绕过） | PASS |
| `V2-D06-18` | 失效 / 伪造 / 过期 / 已登出撤销 token 访问 `/api/studio/me` 与 `/api/ops/overview` 全部 `401`，过期 `sessions` 行被服务端惰性清理 | PASS |
| `V2-D06-19` | 混合 Cookie 与跨 Scope 防越权：`pf_cust_session` 访问 Studio/Ops 401；`pf_studio_session=<guide>; pf_ops_session=<ops_admin>` 访问 Studio 不升权（仍为 `guide`，`/audit-logs` 403）；`pf_studio_session=<owner>; pf_ops_session=bad` 访问 Ops 401；旧版 `pf_session=<owner>` / Bearer `<owner>` 访问 Ops 401；Bearer `<ops_admin>` 访问 Studio 401；伪造 Bearer + 合法 Cookie 时以 Bearer 为准返回 401 | PASS |
| `V2-D06-20` | 跨租户商品 ID 越权防护（`yinxing` owner `PATCH`/`DELETE` `muye` 商品均 `404`）及 `owner` 离职交接闭环（`POST /staff/:userId/handover` `200`、被停用导购旧 token 立即失效、写入 `staff.handover` 审计） | PASS |

## 3. 共享文件审计发现与精确补丁建议（未改动共享文件）

本次评估确认**全部核心 RBAC 拦截与主干审计闭环均已生效通过**；另发现以下防御纵深与审计覆盖缺口供主控统筹：

1. **权限守卫与 `rbac.js` 口径不一致**
   - `src/platform/routes/studio.js:3371`（`POST /voice-admin/preview`）与 `src/platform/routes/studio.js:3296`（`POST /voice-admin/transcribe`）：未挂载 `requireStudioRoles(['owner', 'operator'])`，但 `rbac.js` 已将 `voice.preview` 从 `guide` 权限集排除。
   - **建议补丁**：在两个路由的 handler 前统一加上 `requireStudioRoles(['owner', 'operator'])`。

2. **高危写操作缺少 `writeAuditLog` 审计记录**
   - `src/platform/routes/studio.js:2728`（`POST /network/invite`）、`studio.js:2772`（`POST /network/claim`）、`studio.js:3088`（`PATCH /network/listings/:listingId`）、`studio.js:3150`（`PATCH /network/links/:linkId`）、`studio.js:3225`（`POST /network/links/:linkId/sync-new`）
   - `src/platform/routes/studio.js:1896`（`PUT /products/:id/skus`）、`studio.js:1914`（`POST /products/:id/studio-reshoot`）、`studio.js:1997`（`POST /products/:id/image`）、`studio.js:2048`（`POST /products/batch-ingest`）
   - `src/platform/routes/studio.js:2231`（`POST /avatars/generate`）、`studio.js:2399`（`PATCH /avatars/:id`）、`studio.js:2465`（`DELETE /avatars/:id`）
   - `src/platform/routes/studio.js:2613`（`POST /leads/pool/reclaim`）、`studio.js:2631`（`POST /briefing/daily/send`）、`studio.js:3381`（`POST /voice-admin/:opId/apply`）、`studio.js:3389`（`POST /voice-admin/:opId/undo`）
   - `src/platform/routes/ops.js:683`（`POST /takedowns` 创建侵权下架工单）
   - **建议补丁**：在成功响应前补齐 `writeAuditLog({ tenantId, actorUserId, actorPhone, actorRole, action, targetType, targetId, diff, traceId: req.requestId || '', ip: req.ip || '' })`（注意 `diff` 中仅记录字段名/ID/脱敏信息，避免写入明文口令或手机号）。

3. **会话层级信息防御纵深**
   - `src/platform/services/auth.js:354`：`resolveSession` 将 `is_platform_admin` 压扁为布尔值 `Boolean(row.is_platform_admin)` 且 `role` 统一返回 `'platform_admin'`，使 `ops.js` 必须二次查库才能区分 `ops_admin` (1) 与 `ops_auditor` (2)。
   - **建议补丁**：在 `resolveSession` 返回体中补充 `isPlatformAdminLevel: Number(row.is_platform_admin) || 0` 与 `opsRole`（`2 ? 'ops_auditor' : (1 ? 'ops_admin' : null)`），减少漏判风险。

4. **小幅备注**
   - `src/platform/services/rbac.js` 中 `writeAuditLog` 对 `diff` 做 `.slice(0, 4000)` 截断，极端大对象可能截断为非法 JSON（读回时 `queryAuditLogs` 安全降级为 `{}`）；若后续需要可改为在截断时写入 `{ truncated: true }` 占位。
   - `src/platform/routes/studio.js:1369-1372` 目前已严格保护 `showroomPasscode` 与 `pricingPolicy.{mode,dealerTiers,guideFloorRatio}`；若 `watermarkEnabled` / `roomRetentionDays` 等隐私策略也被视为安全敏感项，可一并纳入 `touchingSecurity` 检查。
