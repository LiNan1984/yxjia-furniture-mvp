# V2-D05 商业价值与转化闭环测试报告（Team 05）

- **测试文件**：`tests/eval/v2-dim-05-commercial-value.test.js`（恰好 20 条 Playwright `test(...)`）
- **运行端口 / 数据隔离**：`127.0.0.1:3574` + 独立临时 SQLite（`os.tmpdir()/yxjia-v2-dim05-*.sqlite`），离线确定性 env（`CHAT_GUIDE_FAKE_MODEL=1`，清空全部外部 API key）
- **运行命令**：
  ```bash
  ./node_modules/.bin/playwright test tests/eval/v2-dim-05-commercial-value.test.js --workers=1 --reporter=line
  ```
- **实测结果**：**19 passed / 1 failed（总耗时 1.4s）**
  - 唯一失败项 `V2-D05-20` 捕获到共享文件真实功能缺口：`POST /:slug/scenes/shared/:shareToken/vote` 未调用 `emitRadarEvent` 联动写入 `leads_appointments` 雷达线索（未改写断言以迁就 Bug，未改动任何共享源码）。

---

## 1. 用例清单（20 条）

| # | 用例标题 | 结果 | 核心断言 |
|---|---|---|---|
| 01 | `V2-D05-01` 生成定制报价单返回 201、shareToken、YX-核销券码并完整落库 | PASS | `201`、`qt_` ID、`q_` 16 hex shareToken、`YX-` 6 hex 券码、14 天有效期、DB `quote_sheets` 落库一致 |
| 02 | `V2-D05-02` 防篡改硬断言：忽略客户端恶意 basePriceFen/totalPriceFen/unitPriceFen 并按服务端价表算价 | PASS | 恶意传 `basePriceFen:1, totalPriceFen:1, modules:[chaise:1, ottoman:2]` 被忽略，服务端严格按 `600000 + 120000 + 68000 = 788000` 落库 |
| 03 | `V2-D05-03` 防篡改边界：恶意负数量/超大数量/未知模块/极端减尺均被钳位且减尺折让不超过 35% | PASS | `extraCm:-500` 钳位 `-60cm` 且折让封顶 `-140000`（¥4,000 × 35%）；`qty:-5`→`1`、`qty:999`→`20`；未知模块 `hacked_free_sofa` 被忽略 |
| 04 | `V2-D05-04` fabricGrade A/B/C/D 四档阶梯加价与比例精确核算 | PASS | A(0%)=600000、B(15%)=690000、C(30%)=780000、D(55%)=930000（支持大小写归一化） |
| 05 | `V2-D05-05` extraCm 正负改尺与非整十取整按对应面料单价准确计价并含电梯提示 | PASS | A+30cm=`+84000`、B-20cm=`-70000`、C+25cm→3 步(`+30cm`)=`+126000`，含电梯入户提示 |
| 06 | `V2-D05-06` chaiseSide 左右方向防呆文案准确且非法方向安全回退 none | PASS | `left`/`RIGHT`/`diagonal` 分别输出「左侧（左手边）」「右侧（右手边）」「直排无贵妃位」 |
| 07 | `V2-D05-07` 打开分享报价单每次 viewCount 精准 +1 且手机号脱敏 | PASS | 连续 3 次打开 `viewCount` 为 `1 -> 2 -> 3`，DB `view_count === 3`，`customerPhoneMasked === '138****0002'`，响应体不含明文手机号 |
| 08 | `V2-D05-08` 跨租户读取报价单返回 404 且不污染原租户 view_count | PASS | `longjiang-muye` 读 `yinxing` shareToken 返回 `404` 且原记录 `view_count === 0`；不存在 token 返回 `404` |
| 09 | `V2-D05-09` l0_blind 保密价租户未留资调用 POST /quotes 返回 403 且拒绝伪造 Cookie | PASS | 未留资 `403` 人话提示；伪造 `pf_lead_unlocked_longjiang-muye=1` 仍被 HMAC 校验拦截 `403` |
| 10 | `V2-D05-10` l0_blind 保密价租户留资解锁后可正常生成报价单并按真实零售价算价 | PASS | `POST /leads` 获取签名 Cookie 后调用 `POST /quotes` 返回 `201`，忽略恶意 `basePriceFen:1`，按真实 `898000` 分算价 |
| 11 | `V2-D05-11` 报价单参数校验：缺 productId/不存在商品/非法手机号返回人话且清洗 XSS | PASS | 缺 `productId`→`400`、不存在商品→`404`、非法手机号→`400`，无栈泄漏；`<script>` 被剥离 |
| 12 | `V2-D05-12` GET /api/t/yinxing/quotes 按客户登录态仅返回本人报价单 | PASS | SMS OTP 登录态仅可见本人报价单，不含他人报价单 |
| 13 | `V2-D05-13` GET /api/t/yinxing/quotes 按脱敏手机号与 anonId 精准过滤且无标识返回空 | PASS | `?phone=` 返回脱敏手机号且不含明文；`x-anon-id` 精准过滤；无标识返回 `[]`；跨租户同手机号返回 `[]` |
| 14 | `V2-D05-14` 商家工作台 GET /api/studio/quotes 鉴权严格、手机号脱敏且租户隔离 | PASS | 未登录 `401`；`yinxing` 列表含脱敏 `138****0006`、`couponCode`、`totalPriceYuan`；`longjiang-muye` 不可见 |
| 15 | `V2-D05-15` 到店核销券防重放：首次 200 转 converted、二次 409、并发 5 次仅 1 次成功 | PASS | 首次 `200` 转 `converted` 并持久化 `coupon_redeemed_at`；二次 `409`；5 并发结果 `[200,409,409,409,409]` |
| 16 | `V2-D05-16` 支持按 couponCode（含小写与 body 传参）核销且跨租户核销返回 404 | PASS | URL 小写券码 / body `{ couponCode }` 均可核销；`longjiang-muye` 持 `yinxing` ID 或券码均返回 `404` |
| 17 | `V2-D05-17` 过期报价单核销返回 400 且 DB 保持未核销状态 | PASS | `expires_at` 置为过去时间后核销返回 `400`（含「有效期」），DB 仍为 `active` 且 `coupon_redeemed_at IS NULL` |
| 18 | `V2-D05-18` 核销动作写入不可变 audit_logs（quote.coupon_redeem）且操作人手机号脱敏 | PASS | DB 与 `GET /api/studio/audit-logs?action=quote.coupon_redeem` 均可查到，`actor_phone_masked='133****0982'`，`diff_json` 含 `couponCode` 与 `totalPriceFen` |
| 19 | `V2-D05-19` GET /api/studio/roi 全漏斗与财务指标与真实 DB 分毫不差且 guide 角色返回 403 | PASS | `tryons / leads / quotes / redeemedQuotes / orders / tryonToLeadRate / leadToQuoteRate / quoteToOrderRate / totalAiCostMicro / totalAiCostYuan / cplYuan / savedByCacheYuan / quoteGmvYuan / orderGmvYuan` 与 SQLite 独立聚合完全一致；`guide` 访问 `/quotes` 为 `200`、访问 `/roi` 与 `/audit-logs` 为 `403` |
| 20 | `V2-D05-20` 方案投票计数持久化、跨租户隔离及联动雷达线索验证 | **FAIL** | 投票计数 `counts['0']===2, counts['1']===1, totalVotes===3`、`entries` 顺序、XSS 过滤、DB 持久化与跨租户 `404` 均通过；**但投票后 `leads_appointments` 行数未增长（`1 -> 1`）** |

---

## 2. 真实发现（共享文件 Bug / 缺口，未擅自修改）

### 发现 1（导致 `V2-D05-20` 失败）：方案投票未联动 `emitRadarEvent` 写入雷达线索
- **位置**：`src/platform/routes/tenant-public.js:3631-3686`（`POST /:slug/scenes/shared/:shareToken/vote`）
- **现象**：仅在事务内更新 `scenes.votes_json` 并返回 `{ sceneId, shareToken, votes }`，未调用已导入的 `emitRadarEvent(...)`（见同文件第 58 行导入）。导致商家工作台雷达/线索池收不到家庭群投票意向事件，商业漏斗丢失高意向社交裂变信号。
- **注意约束**：`leads_appointments.lead_type` CHECK 约束（`src/platform/db/sqlite.js:383`）当前仅允许 `('appointment', 'swatch_sample', 'live_walk', 'spec_confirm', 'order_intent', 'tryon_radar')`，不改 schema 时可复用 `leadType: 'tryon_radar'` + `sourceChannel: 'family_vote'`，在 `payload` 中携带 `{ event: 'scene_vote', sceneId, shareToken, itemIndex, voterName }`；同时保留脱敏手机号（不把投票者文本当作手机号）。
- **建议补丁**（插入在 `src/platform/routes/tenant-public.js:3673` 返回前与 `if (!voteResult)` 之后，即第 3679 行后）：
  ```js
    emitRadarEvent({
      tenantId: req.tenant.id,
      leadType: 'tryon_radar',
      customerUserId: voteResult.ownerUserId || null,
      anonId: voteResult.ownerAnonId || null,
      customerName: voterName,
      customerPhone: voteResult.ownerPhone || '',
      intentItems: Array.isArray(voteResult.items) && voteResult.items[itemIndex] ? [voteResult.items[itemIndex]] : [],
      payload: { event: 'scene_vote', sceneId: voteResult.sceneId, shareToken, itemIndex, comment },
      chatSummary: `家庭群成员「${voterName}」为方案 #${itemIndex} 投票${comment ? `：${comment}` : ''}`,
      sourceChannel: 'family_vote',
      persistLead: true,
    });
  ```
  并在事务 `return` 对象（第 3673 行）中一并带出：`ownerUserId: row.user_id, ownerAnonId: row.anon_id, ownerPhone: row.customer_phone, items: safeJsonParse(row.items_json, [])`。

### 发现 2（附加发现，未阻塞 API 测试）：前端投票页面与后端契约字段不一致
- **位置**：`src/axing/js/view-plans.js:85-103` vs `src/platform/routes/tenant-public.js:3634-3665`
- **现象**：前端发送 `{ choice, vote: choice }`（`'like'`/`'pass'`）并读取 `votes.like` / `votes.pass`；后端只读取 `req.body?.itemIndex`（缺省为 `0`）并返回 `{ counts: { "0": n }, entries, totalVotes }`。结果前端点击「喜欢这套」或「再看看」后，服务端一律计入 `counts['0']`，前端刷新后票数永远显示为 `0`。
- **建议修法**：后端兼容 `itemIndex` 与 `choice`（如将 `like`->`0`, `pass`->`1` 或独立统计），或在 `view-plans.js` 改传 `itemIndex` 并从 `votes.counts` 读取展示。

### 发现 3（附加发现，隐私与校验细节）
1. **未登录按手机号查报价单直接暴露 `couponCode`**（`src/platform/routes/tenant-public.js:4071-4090`）：`GET /:slug/quotes?phone=138...` 仅做了 `customerPhoneMasked` 脱敏，但未校验登录态即返回可用 `couponCode`（存在撞库枚举风险），建议对未登录按手机号查询时脱敏或隐去 `couponCode`，且对非法 `phone` 参数返回 `400`。
2. **`assert-port-free.mjs` 探测路径 `/api/health` 返回 404**（`tests/eval/helpers/assert-port-free.mjs:7`）：当前服务端无 `/api/health` 路由，因此即使端口已被本服务占用，`res.ok` 也为 `false`，导致端口占用守卫静默放行。建议改探 `/api/products`（判断 `res.status > 0`）或在服务端补 `GET /api/health`。
3. **分享链接不检查报价单过期态**（`src/platform/routes/tenant-public.js:4028-4059`）：`GET /:slug/quotes/:shareToken` 即使报价单已超过 `expires_at` 仍原样返回 `status: 'active'`，建议在返回 DTO 中实时派生 `status: row.expires_at < now && !row.coupon_redeemed_at ? 'expired' : row.status`（核销端第 3498 行已有 `400` 过期拦截）。

---

## 3. 范围合规检查
- 仅新建：`tests/eval/v2-dim-05-commercial-value.test.js`、`docs/eval/v2-dim-05-report.md`
- 未修改任何共享源码或种子文件
- 未运行其他测试文件，未执行 `git commit`
