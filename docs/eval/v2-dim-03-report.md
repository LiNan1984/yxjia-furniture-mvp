# V2-D03 三端前端交互与视觉体验升档评估报告

- **执行角色**：Team 03（三端前端交互与视觉体验升档专家）
- **测试文件**：`tests/eval/v2-dim-03-frontend-ux-pro.test.js`（恰好 **20** 条 `test(...)`，`V2-D03-01` ~ `V2-D03-20`）
- **运行端口**：`3572`（独占，含 `assertPortFree(PORT)` 守卫）
- **数据与模型隔离**：独立临时 SQLite（`os.tmpdir()`，`afterAll` 清理）+ `CHAT_GUIDE_FAKE_MODEL=1` 全离线确定性
- **运行命令**：`./node_modules/.bin/playwright test tests/eval/v2-dim-03-frontend-ux-pro.test.js --workers=1 --reporter=line`
- **共享源码约束**：严格只读，**未修改任何共享前端/后端源码**（以下真实 UI Bug 仅汇报精确 `file:line` 与最小补丁）

## 1. 运行结果总览

| 指标 | 结果 |
|---|---|
| 用例总数 | 20 |
| 通过（Passed） | **15** |
| 失败（Failed — 均为真实生产 UI Bug，未迁就断言） | **5** |
| 耗时 | 50.5s |

> 注：初跑为 `13 passed / 7 failed`，其中 2 处为测试端校验细节（`V2-D03-01` 误把 `.ax-ask__chips` 内部 `overflow-x:auto` 芯片条子元素计为页面越界；`V2-D03-07` 未等待 `appendAi` 异步 `paintMarkdown` 完成即读取 `innerText`），仅修正这两处测试端判定后重跑为 `15 passed / 5 failed`。剩余 5 项失败均对应 3 个可 100% 复现的真实源码缺陷。

## 2. 20 条用例明细

| ID | 覆盖端 | 场景与断言 | 状态 | 备注 |
|---|---|---|---|---|
| V2-D03-01 | C 端 `/s/yinxing` | 390×844 无页面横向溢出、零外部 CDN、零 `pageerror` | PASS | 页面 `scrollWidth=390`（见第 4 节 `.ax-ask__chips` 观察） |
| V2-D03-02 | C 端 `/s/yinxing` | 首次访问渲染 `#ax-first-visit-hint`（`data-visit="first"`），无回访卡 | PASS | — |
| V2-D03-03 | C 端 `/s/yinxing` | 二次访问（reload）出现 `#ax-revisit-hint`（`第 2 次来访`） | PASS | — |
| V2-D03-04 | C 端 `/s/yinxing` | `#ax-resume-card`（含 `productId`）渲染、`>=44px`、点击跳 `#view-products` | **FAIL** | **Bug #1**：`view-home.js:311` 误调不存在的 `ctx.show` |
| V2-D03-05 | C 端 `/s/yinxing` | `#ax-resume-card`（无 `productId`）渲染、`>=44px`、点击跳 `#view-tryon` | **FAIL** | **Bug #1**：`view-home.js:313` 误调不存在的 `ctx.show` |
| V2-D03-06 | C 端 `/s/yinxing` | 流式回复渲染、生成中 `#composerStop` 可见可聚焦、`#composerSend` 隐藏 | PASS | 结束后 `#composerStop` 正确隐藏 |
| V2-D03-07 | C 端 `/s/yinxing` | 弱网 500 时优雅人话兜底、不白屏、无 `pageerror`、无堆栈泄密 | PASS | — |
| V2-D03-08 | C 端 `/s/yinxing` | 大字长辈模式切换（`#elderlyToggle`）、字号放大、`localStorage` 刷新持久化 | PASS | `tenant:yinxing:elderly = "1"` |
| V2-D03-09 | C 端 `/s/yinxing` | 键盘 `Tab` 焦点遍历、`Esc` 关闭上传浮窗无障碍 | PASS | — |
| V2-D03-10 | B 端 `/studio` | owner 登录显示角色徽章「店铺主理人」且 `#studio-roi-strip` 漏斗条可见 | **FAIL** | **Bug #2**：漏斗条可见，但 `studio-app.js:281,284` 覆盖了角色徽章 |
| V2-D03-11 | B 端 `/studio` | owner 核销券表单：无效券人话错误 toast、合法新建报价单券成功 toast | PASS | — |
| V2-D03-12 | B 端 `/studio` | 创建并登录 `guide` 导购：隐藏 settings / `#studio-roi-strip` / `#voice-admin-bar`，显示「导购顾问」徽章 | **FAIL** | **Bug #2**：三处隐藏断言均通过，但 `studio-app.js:281,284` 覆盖了「导购顾问」徽章 |
| V2-D03-13 | Ops 端 `/ops` | 侧栏新增 4 菜单（Token / Trace / 日志 / 语义缓存）可点击切换、零 `pageerror`、零外链 | PASS | — |
| V2-D03-14 | Ops 端 `/ops` | `Token 经济与预算` 渲染 4 张 KPI 卡片、路由层级表、预算表 | PASS | — |
| V2-D03-15 | Ops 端 `/ops` | `Trace 链路瀑布` 点击真实 `traceId` 展开 `#ops-trace-waterfall`（`.wf-row` / `.wf-bar-fill`） | PASS | — |
| V2-D03-16 | Ops 端 `/ops` | `结构化日志检索` 渲染可解析脱敏 JSON 行，无明文手机号/密码泄露 | PASS | — |
| V2-D03-17 | Ops 端 `/ops` | `语义缓存与审计` 渲染 `yxjia:v2:...` 缓存键与 `audit_logs` 审计记录 | PASS | — |
| V2-D03-18 | 桌面 1440×900 | `/studio` 与 `/ops` 关键按钮可用且无横向溢出 | PASS | — |
| V2-D03-19 | 移动 390×844 | `/s/yinxing` 与 `/axing` 关键触控按钮 `>=44px` 且可见图片非空 `alt` | **FAIL** | **Bug #3**：`#composerVoice`/`#composerPlus`/`#composerImage` 实测 `h=34px` |
| V2-D03-20 | 主站 `/` | 桌面与移动零外链 CDN、零 `pageerror`、无横向溢出、商品图非空 `alt` | PASS | — |

## 3. 发现的真实 UI Bug（精确 `file:line` + 最小补丁）

### Bug #1（P0 · 阻断功能）：C 端「上次挑选一键续接卡」点击完全失效
- **位置**：`src/axing/js/view-home.js:311`、`src/axing/js/view-home.js:313`
- **影响用例**：`V2-D03-04`、`V2-D03-05`
- **根因**：点击 `#ax-resume-last-btn` 调用了 `ctx.show('view-products')` / `ctx.show('view-tryon')`，但 `src/axing/js/app.js:553-595` 的 `ctx` 对象仅暴露 `go` 与 `back`，未暴露 `show`，运行时抛出 `TypeError: ctx.show is not a function`，页面停留在首页。
- **最小补丁**：
```diff
--- a/src/axing/js/view-home.js
+++ b/src/axing/js/view-home.js
@@ -308,9 +308,9 @@ export async function mount(root, ctx) {
       onclick: () => {
         if (ctx.state.productId) {
           ctx.setState({ inspectProductId: ctx.state.productId });
-          ctx.show('view-products');
+          ctx.go('view-products');
         } else {
-          ctx.show('view-tryon');
+          ctx.go('view-tryon');
         }
       },
     });
```

### Bug #2（P1 · 角色感知徽章被覆盖）：B 端 `/studio` 顶部与侧边角色徽章永不显示
- **位置**：`src/studio/js/studio-app.js:281`、`src/studio/js/studio-app.js:284`（另附 `277` 切换账号状态残留）
- **影响用例**：`V2-D03-10`、`V2-D03-12`
- **根因**：`syncTenantChrome()` 第 `264-271` 行已将 `appState.roleLabel`（`店铺主理人` / `导购顾问`）写入 `#side-user-info` 和 `#top-tenant-type`，但第 `281`、`284` 行紧接着用无角色文案将其覆盖：
  - owner 实测：`#top-tenant-type="终端体验店"`，`#side-user-info="银杏家具张老板 · 13359140982"`
  - guide 实测：`#top-tenant-type="终端体验店"`，`#side-user-info="小林导购 · 13900007713"`
  - 另第 `277` 行 `if (voiceEl && appState.role === 'guide') voiceEl.hidden = true;` 在同一 SPA 会话从 `guide` 退出改登 `owner` 时不会重置 `voiceEl.hidden = false`。
- **最小补丁**：
```diff
--- a/src/studio/js/studio-app.js
+++ b/src/studio/js/studio-app.js
@@ -274,14 +274,14 @@ function syncTenantChrome() {
   const canEditSettings = perms['settings.brand'] !== false && appState.role !== 'guide';
   $$('[data-tab="settings"]').forEach((btn) => { btn.hidden = !canEditSettings; });
   const voiceEl = $('#voice-admin-bar');
-  if (voiceEl && appState.role === 'guide') voiceEl.hidden = true;
+  if (voiceEl) voiceEl.hidden = appState.role === 'guide';
   if ($('#side-tenant-name')) $('#side-tenant-name').textContent = t.name;
   if ($('#side-tenant-meta')) $('#side-tenant-meta').textContent = `${typeLabel}${t.industryBelt ? ` · ${t.industryBelt}` : ''}`;
   if ($('#side-preview-link')) $('#side-preview-link').href = previewHref;
-  if ($('#side-user-info')) $('#side-user-info').textContent = `${appState.user?.nickname || '老板'} · ${appState.user?.phone || ''}`;
+  if ($('#side-user-info')) $('#side-user-info').textContent = `${appState.user?.nickname || '老板'} · ${appState.roleLabel || appState.role}`;
 
   if ($('#top-tenant-name')) $('#top-tenant-name').textContent = t.name;
-  if ($('#top-tenant-type')) $('#top-tenant-type').textContent = typeLabel;
+  if ($('#top-tenant-type')) $('#top-tenant-type').textContent = `${typeLabel} · ${appState.roleLabel || appState.role}`;
   if ($('#top-tenant-slug')) $('#top-tenant-slug').textContent = `${previewHref}${t.industryBelt ? ` · ${t.industryBelt}` : ''}`;
```

### Bug #3（P2 · 适老/移动触控规范）：C 端输入栏图标按钮高度仅 34px
- **位置**：`src/axing/css/axing.css:524`
- **影响用例**：`V2-D03-19`
- **根因**：`.ax-composer__btn` 设为 `width:34px;height:34px;`，导致 `#composerVoice`、`#composerPlus`、`#composerImage` 实测高度均为 `34px`（低于 `44px` 触控热区标准）。
- **最小补丁**：
```diff
--- a/src/axing/css/axing.css
+++ b/src/axing/css/axing.css
@@ -521,7 +521,7 @@
 .ax-composer__input::placeholder{color:var(--c-gray);}
 .ax-composer__btn{
-  width:34px;height:34px;border-radius:50%;flex:0 0 auto;
+  width:44px;height:44px;min-width:44px;min-height:44px;border-radius:50%;flex:0 0 auto;
   display:flex;align-items:center;justify-content:center;color:var(--c-charcoal);
   transition:background .3s var(--ease);
 }
```

## 4. 非阻断 UX 观察

- **`src/axing/css/cards.css:83`（LOW）**：`.ax-ask--bottom .ax-ask__chips` 在 `>=380px` 视口仍使用 `overflow-x:auto`；页面本身无横向溢出（`documentElement.scrollWidth === 390`），但 `/s/yinxing` 的自定义 `quickQuestions` 较长，第 2–4 个芯片右边界分别落在 `454 / 689 / 924px`，在横向滚动容器内被裁切，与同文件第 `80-82`、`89-91` 行注释“不靠横滑避免老人漏看”相悖。建议改为 `flex-wrap:wrap;overflow-x:visible;`。

## 5. 亮点确认（全绿模块）

- **Ops 端 `/ops` v2.2 四大新增面板 100% 全绿**（`V2-D03-13` ~ `V2-D03-18`）：侧栏菜单切换无 `pageerror`、Token 经济 4 大 KPI + 路由层/预算表渲染正常、Trace 瀑布展开真实阶段耗时条、脱敏日志可 `JSON.parse` 且无明文密码/手机号泄露、语义缓存键符合 `yxjia:v2:...` 规范且 `audit_logs` 有真实审计记录。
- **B 端 `/studio` RBAC 显隐与核销闭环**：`#studio-roi-strip` 商业转化漏斗条渲染正常、核销券表单错误/成功 toast 完整、`guide` 登录后 `[data-tab="settings"]` / `#studio-roi-strip` / `#voice-admin-bar` 均按预期隐藏。
- **C 端 `/s/yinxing` 与主站 `/` 零外链 CDN、零 `pageerror`**、首次/回访卡、流式回复 + `#composerStop` 可聚焦、弱网 500 优雅人话兜底、大字模式持久化、键盘 Tab/Esc 无障碍均验证通过。
