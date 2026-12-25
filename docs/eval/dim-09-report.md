# D09 · 试摆与异步任务链路测试报告（端口 3568）

测试文件：`tests/eval/dim-09-tryon-async.test.js`（20 条，自带临时 SQLite 服务器，离线确定性，CHAT_GUIDE_FAKE_MODEL=1 + 清空全部外部 key）。
运行结果：**20/20 passed**（连续两轮稳定，约 8s；`node --check` 通过）。

## 1. 20 条用例清单

| 编号 | 用例 | 断言要点 |
|---|---|---|
| D09-01 | 提交试摆任务返回 201、jobId 与 queued 状态 | 201、`jobId` 前缀 `tryon_`、`status=queued`、`progressPct=5`、`cacheHit=false`、`deduped=false`、`job.id` 对齐，随后完成 |
| D09-02 | 任务查询返回完整状态字段并在完成后落终态 | GET 返回 status/progressPct/stageText/createdAt；终态 progressPct=100、resultImageUrl 路径、sizeCheckText、quotaRefunded、latencyMs |
| D09-03 | SSE 事件流收到四阶段进度事件并以 completed 结束 | Content-Type/Cache-Control 头、四阶段 15/42/72/92 进度事件全部收到、末帧 `event: completed` 且 100% |
| D09-04 | 无上游生图 key 时诚实降级 preview_fallback | `resultGrade=preview_fallback`、`provider=local_preview`、`modelId=honest-preview-v1`、cost=0、errorMessage 说明退还额度、sizeCheckText |
| D09-05 | 降级后全额退还预扣配额 | 提交前后 `subscriptions.quota_tryon_used` 与 `addon_tryon_balance` 不变 |
| D09-06 | 同 cache_key 二次提交命中缓存且不重复扣额 | 第二次 201 `cacheHit=true`、status=completed、结果图一致、cost=0、quota_used 不变、DB `cache_hit=1` |
| D09-07 | 试摆任务列表按租户隔离 | 本店列表含任务且 tenantId 正确；他店同 anonId 列表为空；无身份列表为空 |
| D09-08 | 跨租户查询试摆任务与 SSE 事件均返回 404 | 他店 GET job / events 均 404，本店 200 |
| D09-09 | 匿名试摆每日限额 3 次，第 4 次 429 引导登录 | 前 3 次 201；第 4 次 429、`LOGIN_REQUIRED_FOR_MORE_TRYON`、`requireLogin=true`、used/limit=3、Retry-After、人话提示 |
| D09-10 | 试摆历史按手机号可查 | 登录本人 200（全量号 + 命中任务）；他人 403；非法号 400；游客 200 仅脱敏号；跨租户查不到 |
| D09-11 | 试摆结果图含 GB 45438-2025 AIGC 隐式溯源元数据 | 磁盘图片 `extractGb45438Metadata` 校验 Label/Standard/ProduceID/Tenant/Provider/CreatedAt；HTTP 可访问 |
| D09-12 | 缺少 productId 返回 400 人话提示 | 缺失与纯空白 productId 均 400「请选择要试摆的商品」 |
| D09-13 | 不存在的商品或跨租户商品返回 404 | 幽灵 id 404、他店商品 id 404「不属于当前展厅」、本店商品 201 |
| D09-14 | 门店试摆配额用尽时返回 429 人话提示 | 耗尽松鹤配额后 429、`code=QUOTA_EXCEEDED`、人话含「额度已用完/顾问」、Retry-After、未落任务行 |
| D09-15 | edge inference task 创建返回 201、traceId 并落库 | 201、taskId/tenantId/status=queued、traceId 复用 X-Request-Id、DB 行字段一致 |
| D09-16 | edge inference task PATCH 同步终态，终态后重复同步 409 | PATCH completed → 200（100%、qualityScore、outputArtifacts、finishedAt、traceId 保留、cost=0）；再次 PATCH → 409 `TASK_ALREADY_FINALIZED` |
| D09-17 | edge inference task 跨租户 PATCH 404 且列表不串租户 | 他店 PATCH 404 `TASK_NOT_FOUND`、他店列表不含；本店列表含且 DB 状态未被改写 |
| D09-18 | edge inference task 列表支持 limit/offset 分页且无重叠 | limit=2 取 2 条且倒序、offset=2 取 1 条、合并 3 条唯一；limit=999 封顶 100 |
| D09-19 | 上传房间图校验文件类型与大小 | 非图片 400 含 JPG 提示；15MB+ 413；合法 jpg 201 返回 roomId/roomUrl/sha256 且落盘 |
| D09-20 | 并发重复提交同参数任务去重 | 并发 2 次均 201，第二请求 `deduped` 或 `cacheHit`；DB 非缓存任务仅 1 条；配额净变化为 0 |

## 2. 发现并修复的真实问题

1. **试摆任务并发/重复提交无去重，会重复建任务并双扣配额**
   - 文件：`src/platform/services/tryon-router.js:975-1001`（`enqueueTryonJob`）
   - 根因：仅对已完成任务做内容寻址缓存，任务处于 `queued/running` 时同访客重复/并发提交会各自插入新任务并各自预扣 1 次配额。
   - 修法：在缓存查询前按 `tenant_id + cache_key + user_id + anon_id` 查询进行中任务，命中则直接返回原 `jobId`（`deduped: true`），不建新任务、不扣额。路由 `tenant-public.js:2855` 同步跳过 IP 计数，`:2866` 响应新增 `deduped` 字段。

2. **SSE 快速任务丢帧：订阅时只补推 `lastEvent`，早期阶段事件丢失**
   - 文件：`src/platform/services/tryon-router.js:43,55,1219`（`getOrCreateJobEmitter` / `emitJobEvent` / `subscribeTryonJob`）
   - 根因：worker 在 `setImmediate` 内很快推进 15%/42% 等阶段，客户端建立 SSE 连接时这些事件已 emit 过且未被保留，只回放最后一个事件，导致四阶段进度不可见。
   - 修法：emitter entry 保留最近 50 条事件历史；订阅进行中任务时在注册监听前同步回放历史事件（单线程无竞态窗口），终态任务仍直接补推终态快照。

3. **纯空白 productId 返回 404 而非 400**
   - 文件：`src/platform/routes/tenant-public.js:2752`（`POST /:slug/tryon/jobs`）
   - 根因：`if (!productId)` 只拦空值，`'   '` 为真值，落入商品查询后变成 404「未找到该商品」。
   - 修法：`const productId = String(body.productId ?? '').trim();` 后统一走 400 人话提示。

> 说明：`GET /:slug/tryon/history` 已由并行维度（D04）在 `tenant-public.js` 预置（含 `tryon_phone_index` 与游客脱敏/限额），D09-10 按该契约覆盖验证，未重复注册路由。

## 3. 修改文件列表

- `src/platform/services/tryon-router.js`（进行中任务去重；SSE 事件历史回放）
- `src/platform/routes/tenant-public.js`（productId trim；响应 `deduped`；去重不计 IP 次数）
- `tests/eval/dim-09-tryon-async.test.js`（新增，20 条）
- `docs/eval/dim-09-report.md`（本报告）

## 4. 运行结果

```
PW_NO_WEBSERVER=1 ./node_modules/.bin/playwright test tests/eval/dim-09-tryon-async.test.js --workers=1 --reporter=line
20 passed (7.8s)
```
