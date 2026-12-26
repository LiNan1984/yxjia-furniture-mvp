# V2-D04 报告：用户长期体验与跨设备连续性（Team 04）

- **测试文件**：`tests/eval/v2-dim-04-long-term-memory.test.js`（恰好 **20** 条 `V2-D04-01 ... V2-D04-20`）
- **独立端口 / 存储**：`3573`（`assertPortFree(3573)` 守卫）+ `os.tmpdir()/yxjia-v2-dim04-*.sqlite`（`afterAll` 清理）
- **离线确定性 env**：`CHAT_GUIDE_FAKE_MODEL=1`，清空全部模型 API Key
- **运行命令**：
  ```bash
  PW_NO_WEBSERVER=1 ./node_modules/.bin/playwright test tests/eval/v2-dim-04-long-term-memory.test.js --workers=1 --reporter=line
  ```
- **实测结果**：**15 passed / 5 failed**（20.3s）—— **5 条失败全部命中真实共享源码 Bug**（严格按契约未改共享文件、未弱化断言）。
- **边界遵守**：仅创建 `tests/eval/v2-dim-04-long-term-memory.test.js` 与 `docs/eval/v2-dim-04-report.md`；未运行其他测试文件；未执行 `git commit`。

---

## 1. 20 条用例执行明细

| 用例 | 标题 | 结果 | 备注 |
|---|---|---|---|
| V2-D04-01 | 未登录 `GET /api/t/yinxing/profile` 返回 `synced: false` 与 `L0_GUEST` | PASS | `level: 0`, `canSyncProfileCloud: false` |
| V2-D04-02 | 未登录 `PUT /api/t/yinxing/profile` 返回 `401` 中文人话提示 | PASS | 无堆栈/内部错误码 |
| V2-D04-03 | 客户 OTP 登录后 `GET /api/t/yinxing/profile` 返回 `L1_MEMBER` 与 `canSyncProfileCloud: true` | **FAIL** | 实测返回 `L2_LEAD_UNLOCKED`（见 Bug #2） |
| V2-D04-04 | `PUT /api/t/yinxing/profile` 保存完整偏好并 `GET` 与 SQLite 读回一致 | PASS | `customer_profiles` 全字段落库准确 |
| V2-D04-05 | 模拟新设备空 `localStorage` 仅带登录态从云端完整恢复档案 | PASS | 初始 `localStorage.length === 0`，`api.getProfile()` 完整恢复 |
| V2-D04-06 | 跨租户档案隔离：同一手机号在 `longjiang-muye` 看不到 `yinxing` 偏好且互不覆盖 | PASS | SQLite `customer_profiles` 按 `(tenant_id, user_id)` 独立 2 行 |
| V2-D04-07 | 跨租户会话令牌隔离：`yinxing` 会话访问 `longjiang-muye /profile` 被视为未登录 | PASS | `GET` 返 `L0_GUEST`/`synced: false`，`PUT` 返 `401` |
| V2-D04-08 | 局部更新 `PUT /profile` 保留既有字段不丢失 | PASS | 仅更新 `roomSizeCm`、`elderlyMode` |
| V2-D04-09 | 预算边界保护：`budgetMaxYuan < budgetMinYuan` 自动钳制且负值/超大值受限 | **FAIL** | 仅传 `budgetMinYuan: 12000` 时既有 `budgetMaxYuan: 8000` 未钳制（见 Bug #4） |
| V2-D04-10 | `compareIds` 边界保护：过滤空白并上限截断为 6 个，非数组不破坏旧值 | PASS | `[p1..p6]` |
| V2-D04-11 | XSS 载荷清洗：文本字段与 SQLite 落库均清除 `script`/`onerror`/`javascript` | **FAIL** | `compareIds` 未清洗，残留 `<script>alert(4)</script>cmp1`（见 Bug #3） |
| V2-D04-12 | `bootstrap` 返回 `consumerTier` 从 `L0_GUEST → L1_MEMBER → L2_LEAD_UNLOCKED → L3_VIP_PASSCODE` 跃迁 | **FAIL** | OTP 登录后直接返回 `L2_LEAD_UNLOCKED`（`level: 2`），跳过了 `L1_MEMBER`（见 Bug #2） |
| V2-D04-13 | 伪造 `pf_lead_unlocked` 与错误口令 Cookie 无法绕过 `L0_GUEST` | PASS | 错口令 `403`，跨租户 Cookie 重放无效 |
| V2-D04-14 | `localStorage` 禁用降级：抛 `SecurityError` 时页面无崩溃并可切换大字与请求云端档案 | PASS | `getItem`/`setItem` 抛错零 `pageerror` |
| V2-D04-15 | 回访次数递增且租户隔离：`yinxing` 1→2→3，`longjiang-muye` 独立从 1 开始 | PASS | `#ax-first-visit-hint` → `#ax-revisit-hint` |
| V2-D04-16 | `#ax-resume-card` 展示上次挑选商品并点击续接跳转到商品页 | **FAIL** | 点击 `#ax-resume-last-btn` 未跳转，`#view-products` 保持 `class="view"`（见 Bug #1） |
| V2-D04-17 | 长辈大字模式在 `yinxing` 跨刷新持久且不污染 `longjiang-muye` | PASS | `html.ax-elderly` 与 `aria-pressed` |
| V2-D04-18 | 搭配方案（`scenes`）保存/修改/删除闭环且跨租户严格隔离 | PASS | 跨租户 `PATCH`/`DELETE` 返 `404`，删除后 DB 无记录 |
| V2-D04-19 | 他人越权 `PATCH`/`DELETE` 搭配方案返回 `403` 且数据未变更 | PASS | 中文「无权」提示 |
| V2-D04-20 | 登出后 SQLite 会话删除且旧 token 读取 `/profile` 回到 `synced: false` 与 `L0_GUEST` | PASS | 旧 Bearer/Cookie 均失效，`PUT` 返 `401` |

---

## 2. 真实发现的共享文件 Bug 与建议最小补丁

### Bug #1（P0 / 运行时崩溃）：`#ax-resume-last-btn` 调用不存在的 `ctx.show()`
- **位置**：`src/axing/js/view-home.js:311`、`src/axing/js/view-home.js:313`
- **现象**：点击首页 `#ax-resume-card` 内的 `#ax-resume-last-btn` 后无法跳转到 `#view-products` / `#view-tryon`（`V2-D04-16` 超时）。
- **根因**：`src/axing/js/app.js:553-574` 构造的 `ctx` 只暴露了 `ctx.go`，没有 `ctx.show`。`view-home.js` 第 73、262 行使用 `ctx.go`，但第 311、313 行误写成 `ctx.show(...)`。
- **建议补丁**：
  ```diff
  -          ctx.show('view-products');
  +          ctx.go('view-products');
           } else {
  -          ctx.show('view-tryon');
  +          ctx.go('view-tryon');
           }
  ```

### Bug #2（P1 / 逻辑死代码）：`L1_MEMBER` 层级 100% 不可达，OTP 登录即变为 `L2_LEAD_UNLOCKED`
- **位置**：
  - `src/platform/routes/tenant-public.js:1735-1736`
  - `src/platform/routes/tenant-public.js:1812-1816`
  - `src/platform/routes/tenant-public.js:2129`
  - `src/platform/routes/tenant-public.js:3820-3824`
  - 关联定义：`src/platform/services/rbac.js:135-177`
- **现象**：仅完成 OTP 登录、未提交留资表单的客户调用 `GET /api/t/yinxing/profile` 与 `GET /api/t/longjiang-muye/bootstrap`，`consumerTier` 返回 `{ tier: 'L2_LEAD_UNLOCKED', level: 2 }` 而非 `{ tier: 'L1_MEMBER', level: 1 }`（`V2-D04-03`、`V2-D04-12`）。
- **根因**：第 1736 行 `const leadUnlocked = Boolean(customerSession || cookieLeadUnlocked);` 使已登录态下 `req.leadUnlocked` 恒为 `true`；且第 2129 行 `POST /:slug/auth/login` 额外签发了 `pf_lead_unlocked_<slug>` Cookie。`resolveConsumerTier()` 先判 `leadUnlocked` 后判 `loggedIn`，导致 `L1_MEMBER` 永远无法命中。
- **兼容提示**：`tests/golden-100-eval.mjs:1399` 要求 OTP 登录后 `loginRes.json.data.leadUnlocked === true` 且商品 API 解锁 `L1_UNLOCKED` 估价。因此**不能直接移除定价用的 `req.leadUnlocked`**，应将 `consumerTier` 的「真实留资」判定与定价解锁解耦。
- **建议补丁**：
  1. 在 `tenant-public.js` 中为 `GET /:slug/bootstrap`（1812 行）与 `GET /:slug/profile`（3820 行）单独计算 `hasSubmittedLead`（例如 `POST /:slug/leads` 签发独立标识或直接查 `SELECT 1 FROM leads_appointments WHERE tenant_id = ? AND (customer_user_id = ? OR customer_phone = ?) LIMIT 1`；若未登录但有 `cookieLeadUnlocked` 则也算已留资）。
  2. 调用 `resolveConsumerTier({ customerSession: req.customerSession, leadUnlocked: hasSubmittedLead, passcodeUnlocked: req.passcodeUnlocked })`，同时保留原有 `req.leadUnlocked` 供定价与 `golden-100` 使用。
  3. 同步确认 `rbac.js:167-176` 中 `L1_MEMBER.capabilities.canViewUnlockedPrice` 语义是否与 `golden-100` 对齐。

### Bug #3（P1 / XSS 存储隐患）：`PUT /:slug/profile` 未对 `compareIds`（及 `lastProductId`/`lastSceneId`）做 `stripXssPayload`
- **位置**：`src/platform/routes/tenant-public.js:3880-3891`
- **现象**：`V2-D04-11` 传入 `compareIds: ['<script>alert(4)</script>cmp1']`，响应 JSON 与 SQLite `customer_profiles.compare_ids_json` 原样保留 `<script>alert(4)</script>cmp1`（`preferredStyle`/`roomType`/`roomSizeCm`/`lastProductName` 已清洗成功）。
- **建议补丁**：
  ```diff
       const lastProductId = body.lastProductId !== undefined
  -      ? String(body.lastProductId || '').trim().slice(0, 64)
  +      ? stripXssPayload(body.lastProductId).slice(0, 64)
         : (existing?.last_product_id || '');
       ...
       const lastSceneId = body.lastSceneId !== undefined
  -      ? String(body.lastSceneId || '').trim().slice(0, 64)
  +      ? stripXssPayload(body.lastSceneId).slice(0, 64)
         : (existing?.last_scene_id || '');
       const compareIds = Array.isArray(body.compareIds)
  -      ? body.compareIds.map((x) => String(x || '').trim()).filter(Boolean).slice(0, 6)
  +      ? body.compareIds.map((x) => stripXssPayload(x).slice(0, 64)).filter(Boolean).slice(0, 6)
         : safeJsonParse(existing?.compare_ids_json, []);
  ```

### Bug #4（P2 / 数据一致性）：局部更新 `PUT /:slug/profile` 仅抬高 `budgetMinYuan` 时产生倒挂区间
- **位置**：`src/platform/routes/tenant-public.js:3868-3870`
- **现象**：既有档案 `{ budgetMinYuan: 3000, budgetMaxYuan: 8000 }`，仅传 `{ budgetMinYuan: 12000 }` 后保存结果为 `{ budgetMinYuan: 12000, budgetMaxYuan: 8000 }`（`V2-D04-09`）。
- **建议补丁**：
  ```diff
       const budgetMaxYuan = body.budgetMaxYuan !== undefined
         ? Math.max(budgetMinYuan, Math.min(2_000_000, Math.round(Number(body.budgetMaxYuan) || 0)))
  -      : (Number(existing?.budget_max_yuan) || 0);
  +      : (Number(existing?.budget_max_yuan) > 0
  +          ? Math.max(budgetMinYuan, Number(existing.budget_max_yuan))
  +          : 0);
  ```

---

## 3. 非阻塞缺口与后续建议

1. **前端未接线云端档案自动同步**：`src/axing/js/api.js:748-753` 已封装 `getProfile()` / `updateProfile()`，但 `src/axing/js/` 全量代码中**尚无任何调用点**；因此新设备仅通过 API 层可恢复档案，UI（`#ax-resume-card`、大字模式等）暂不会在登录后自动水合恢复。
2. **`PUT /:slug/profile` 响应字段不一致**：`src/platform/routes/tenant-public.js:3925-3932` 返回 `{ synced, profile }`，缺少 `GET` 端返回的 `consumerTier`。
3. **极端 `localStorage` getter 禁用场景**：`src/axing/js/api.js:78` 与 `111` 在 `try` 外部执行 `typeof localStorage === 'undefined'`；若宿主连 `window.localStorage` getter 本身都抛 `SecurityError` 会抛出未捕获异常（仅禁用 `getItem`/`setItem` 已由 `V2-D04-14` 验证通过）。
4. **`stripXssPayload` 对 `javascript:` 残留参数文本**：`roomSizeCm: '400x300 javascript:alert(3)'` 被清洗为 `'400x300 alert(3)'`，已移除协议前缀无执行风险；如要更整洁可连同后续调用表达式剥离。

---

## 4. 主控修复后复验命令

主控合并 Bug #1–#4 补丁后，直接重跑以下命令即可验收 `20/20 passed`：

```bash
PW_NO_WEBSERVER=1 ./node_modules/.bin/playwright test tests/eval/v2-dim-04-long-term-memory.test.js --workers=1 --reporter=line
```
