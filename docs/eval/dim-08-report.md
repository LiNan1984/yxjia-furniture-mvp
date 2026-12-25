# D08 · 多租户隔离与商家工作台 — 评测报告

- 测试文件：`tests/eval/dim-08-studio-tenant.test.js`（独占）
- 端口：3567（自带 spawn 服务器 + 临时 SQLite，不写 `data/*.json` / `uploads/`）
- 运行命令：`PW_NO_WEBSERVER=1 ./node_modules/.bin/playwright test tests/eval/dim-08-studio-tenant.test.js --workers=1 --reporter=line`
- 结果：**20 passed / 0 failed**（约 3.8s）

## 1. 20 条用例清单

| 编号 | 标题 | 覆盖点 |
|---|---|---|
| D08-01 | 商家正确手机号密码登录成功并返回 studio token 与当前租户 | 登录 200、`pf_` token、用户/租户/角色、`pf_studio_session` HttpOnly Cookie |
| D08-02 | 错误密码与不存在手机号均返回 401 且提示一致 | 401、统一「手机号或密码不正确」、不下发会话（防账号枚举） |
| D08-03 | /studio/me 返回当前商家、角色与租户列表（Bearer 与 Cookie 双通道） | Bearer / Cookie 双通道、角色 owner、activeTenant、无 password_hash |
| D08-04 | 商品列表只返回本租户商品，不混入其它租户数据 | 银杏新建标记商品不出现在慕野列表；C 端跨租户详情 404 |
| D08-05 | 跨租户商品读写删一律 404 | 慕野 token 对银杏商品 PATCH / PUT SKU / DELETE 均 404，原商品未被篡改 |
| D08-06 | 创建商品后商家列表与 C 端展厅均可见 | POST 201、列表命中、C 端列表与详情可见、价格分换算 |
| D08-07 | 上下架切换生效：下架后 C 端不可见，重新上架恢复 | PATCH status off_shelf/on_sale、C 端列表/详情可见性、商家侧仍可见下架款 |
| D08-08 | 删除商品后商家列表消失、C 端详情 404，重复删除 404 | DELETE 200、C 端 404、列表消失、重复删除 404 |
| D08-09 | 导购（guide）角色删除商品 403，且查看商品时被剥离批发价/成本价 | 新建 guide 成员、登录角色 guide、DELETE 403、商品/SKU 敏感价格字段剥离 |
| D08-10 | 线索列表与状态流转（new → contacted → visited）且跨租户改线索 404 | 公海 new → contacted（自动分配/首触时间）→ visited、统计与筛选、跨租户 404 |
| D08-11 | 线索认领后进入 mine，超时未跟进可回收至公海并累计回收次数 | claim → pool=mine → reclaim(0min) → 回公海、reclaimedCount、备注留痕 |
| D08-12 | 形象列表只含本租户形象，PATCH 更新可持久化，跨租户改形象 404 | 列表 tenantId 隔离、name/greetingText/speechRate 持久化、跨租户 404 |
| D08-13 | dashboard 统计字段完整且与商品/线索实时列表一致 | metrics 10 字段类型/范围、subscription、networkSummary、与实时列表交叉校验 |
| D08-14 | 商家设置更新后持久化到 /me 与 C 端展厅，且脱敏不泄露展厅口令 | PUT /settings → /me + /api/t/:slug/bootstrap 持久化；口令 8899 不外泄；测试后还原 |
| D08-15 | 网络概览字段完整：工厂可见下游门店与邀请码，且不含下游顾客 PII | downstreamLinks/invites/hotProducts/upstreamLinks/claimedListings；无手机号 PII；门店侧见上游厂 |
| D08-16 | 路径穿越防护：静态/上传路径不泄露源码，商品主图拒绝穿越与跨租户上传路径 | 6 条编码穿越 GET 不泄露源码；coverImage/gallery 非法路径 400；批量导入非法主图/相册被过滤 |
| D08-17 | 登出后原 token 立即失效且清除 studio Cookie | POST /logout 清 Cookie（Max-Age=0）、原 token 再访问 /me 401 |
| D08-18 | 未登录访问商家工作台受保护接口一律 401 人话 | 9 个 GET/POST/PUT 受保护端点统一 401「请先登录商家工作台」 |
| D08-19 | 非法输入返回 400 中文人话且不泄露堆栈/英文内部错误 | 注册/登录/商品/员工/设置 Webhook SSRF/网络认领共 10 组非法输入 400 + 中文提示 + 无堆栈 |
| D08-20 | /studio 商家工作台页面加载 200，未登录展示登录壳且无 pageerror | 页面 200 HTML、登录壳/表单可见、工作台壳隐藏、JS/CSS 200、无 pageerror |

覆盖：正常路径 + 边界 + 负向/安全 + 幂等（重复删除）/状态流转。

## 2. 发现并修复的真实缺口

### 缺口：商品相册 `gallery` 与批量导入图片地址绕过 URL 白名单（路径穿越 / 跨租户 / 非法协议）

- 文件：`src/platform/routes/studio.js`
  - `buildProductInsertRecord` 第 716-723 行
  - `POST /products` 第 1670-1672 行
  - `PATCH /products/:id` 第 1751-1753 行
- 根因：
  1. `POST /products` 与 `PATCH /products/:id` 只对 `coverImage` 调用了 `isSafeImageUrl`，`gallery` 数组原样入库，可写入 `javascript:`、`/uploads/tenants/<其它租户>/...`、含 `..` 的穿越路径；
  2. `POST /products/batch-ingest` 的 `catalog_import` 模式直接走 `buildProductInsertRecord`，其 `coverImage`/`gallery` 均未校验，可批量落库非法图片地址。
- 修法（最小增量）：
  1. `buildProductInsertRecord` 内统一兜底：`coverImage` 经 `isSafeImageUrl(rawCover, tenantId)` 校验，不合法回退品类默认图；`gallery` 过滤为仅保留安全地址，空则回退 `[coverImage]`（同时覆盖 `batch-ingest` 等所有调用方）；
  2. `POST /products` 与 `PATCH /products/:id` 对显式传入的 `gallery` 逐项校验，不合法返回 400「商品相册图片地址不合法…」。
- 验证：D08-16 新增 POST gallery 非法（3 组）、PATCH gallery 越权（1 组）、`batch-ingest` catalog_import 非法主图/相册（1 组）断言。

> 说明：首轮 D08-06 / D08-07 失败是测试断言取错字段（C 端单品详情返回 `data.product` 而非 `data`），已修正测试期望，非源码缺陷。

## 3. 最终运行结果

```
Running 20 tests using 1 worker
...
20 passed (3.8s)
```

## 4. 修改文件列表

- `tests/eval/dim-08-studio-tenant.test.js`（新增，20 条用例）
- `src/platform/routes/studio.js`（3 处最小增量 Edit：gallery / 批量导入图片 URL 白名单校验）
- `docs/eval/dim-08-report.md`（本报告）

未修改 `playwright.config.js`、其它维度测试文件、`data/*.json`、`uploads/`。
