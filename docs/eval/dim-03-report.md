# D03 前端交互与适老可访问性 · 测试报告

- 测试文件：`tests/eval/dim-03-frontend-interaction.test.js`
- 端口：3562（临时 SQLite `yxjia-dim03-*.sqlite`，`CHAT_GUIDE_FAKE_MODEL=1` + 清空 API keys，不设 `NODE_ENV=test`）
- 运行命令：`PW_NO_WEBSERVER=1 ./node_modules/.bin/playwright test tests/eval/dim-03-frontend-interaction.test.js --workers=1 --reporter=line`
- 结果：**20 passed / 0 failed**（约 13~14s，连跑两次稳定）

## 1. 20 条用例清单

| 编号 | 用例 | 断言要点 |
|---|---|---|
| D03-01 | 主站首页 390×844 无横向溢出 | `documentElement.scrollWidth <= clientWidth+1`、`body.scrollWidth` 不超宽；遍历可见元素无 `right > innerWidth+1`（排除固定栏/隐藏元素）；pageerror=0 |
| D03-02 | 主站首页主 CTA 与导航入口触控高度 ≥44px | 实测 `.btn-primary/.btn-secondary/.nav-actions a/.tabbar a/.voice-fab/#submitBtn/#useDefaultBtn/.cat-tab/.furn-card` 高度全部 ≥44；主 CTA 文案「把家具摆进我家」且指向 `#tryon` |
| D03-03 | 阿杏首页 `/axing` 可加载且 pageerror=0 | 激活 `view-home`、标题含「阿杏」、hero 问候与「上传客厅照片」卡齐备、初始仅 1 条 AI 问候无预置用户消息、Composer 常驻可见、pageerror=0 |
| D03-04 | 上传浮窗把手命中区 ≥44×44px 且 Esc 可关闭 | `.ax-sheet__grip` 宽高均 ≥44、`touch-action:none`、可见横条仍 4px；按 Esc 后 `is-open` 移除、`hidden=true`、`phone.dataset.sheet` 清除、仍留在 view-home |
| D03-05 | 点击浮窗蒙版可关闭且不跳离原页面 | 蒙版铺满 390×844、面板顶部露出可点区；点蒙版顶部后浮窗关闭、仍停在 view-home、`dataset.sheet` 清除 |
| D03-06 | 键盘 Tab 可依次聚焦主要按钮，Enter 可打开上传浮窗 | 18 次 Tab 覆盖 `elderlyToggle/topCall`、上传卡（`role=button`）、样板客厅、快捷问句 chip、`composerInput`、底部 Tab；聚焦上传卡按 Enter 打开浮窗、Esc 关闭 |
| D03-07 | 对话发送后时间线自动滚到底，最新回复底边在屏内 | 真实发消息等 AI 回复；`scrollTop >= scrollHeight-clientHeight-2`，最后一条 AI 消息底边 ≤ `#views` 底边且未跑出顶部，消息数 ≥3 |
| D03-08 | 预约提交加载中按钮禁用，连点 3 次只发 1 个请求 | 拦截 `/api/appointments` 延迟 600ms；同步 `requestSubmit()` 三次：按钮 `disabled`、文案「正在提交…」、loading 行「正在登记」；成功后仅 1 个 POST 且显示「预约已收到」 |
| D03-09 | 对话网络失败时展示人话兜底，输入栏恢复且不白屏 | 拦截 abort `/api/chat/guide/stream`；AI 气泡含「原因：网络不给力」且无 TypeError/stack；toast 含「网络不给力」；输入框恢复可编辑、Composer/hero 仍在、pageerror=0 |
| D03-10 | 大字长辈模式字号变大、localStorage 持久化，刷新后仍生效 | 点击 `#elderlyToggle` 后 `html.ax-elderly`、`aria-pressed=true`、按钮文案变「标准」、`tenant:yinxing:elderly='1'`、正文 12px→16px（>1.2×）；reload 后仍生效；再点恢复并写 `'0'` |
| D03-11 | 两色调：主站深咖+奶白，阿杏关键面低饱和且无红绿蓝原色 | 主站 `--x=#faf6ef`、`--w=#3a2818`、body 底色/主 CTA 底色与文字精确匹配；全页无红/绿/蓝高饱和原色；阿杏 `--c-charcoal=#2C2C2C`、`--c-cream=#F7F4EF`、关键面（body/#phone/topbar/卡片/杏色按钮/chip/tabbar/composer）无原色，杏色与墨杏色相 0~60° 且饱和度 <80% |
| D03-12 | 主站首页 HTML 体积 ≤65KB，且不靠外链脚本/样式 | `GET /` 字节数 ≤65×1024（实测 65839）、含 DOCTYPE 与主标；无 `<script src="http...">` / `<link href="http...">`；`/axing` 壳同样 ≤65KB |
| D03-13 | 主站与 `/s/yinxing` 加载全程零外部 CDN 请求 | 监听全部 request，非 `data:/blob:` 请求 host 只能是 `127.0.0.1:3562`（或 localhost）；两页 `[src]/[href]` 无 `http(s)://` 外链；实际请求数 >8 |
| D03-14 | 预约表单空手机号/错手机号给出人话提示且不提交 | 空称呼→「先填一下怎么称呼您」并聚焦称呼；空手机号/`12345`/`23800138000`/`1380013800a`→「手机号好像是 11 位数字…」并聚焦手机号；校验期间 POST 计数=0；合法手机号提交 1 次成功 |
| D03-15 | 商品卡片图片均有非空 alt（阿杏商品页 + 主站家具格） | `#view-products .p-card__img img` ≥6 张，alt 非空且与商品名一致；主站 `#furnGrid .furn-card img` ≥6 张 alt 非空 |
| D03-16 | 移动端 viewport meta 存在且生效（主站/阿杏/工作台/运维/广场） | `/`、`/axing`、`/s/yinxing`、`/studio/`、`/ops/`、`/mall/` 均含 viewport meta（width=device-width + initial-scale=1）；390 视口下 `innerWidth/clientWidth=390` |
| D03-17 | hash 路由切换 view 且商品状态在切换与刷新后保留 | `/axing#view-products` 直达并点「选它」；改 `location.hash='#view-plans'`/`'#view-home'` 切 view 且内存/`localStorage` 商品状态不丢；`#view-me` 刷新后直达 view-me 且商品名从 `axing-state-v1` 恢复；pageerror=0 |
| D03-18 | 无方案 / 无留资记录 / 无试摆记录均有明确空状态提示 | `/axing` 方案页 `.empty` 可见且含「还没有方案/保存当前方案」；`/s/yinxing` 我的页 `.empty` 含「暂无」；切「我的试摆记录」tab 后出现「还没有试摆记录」 |
| D03-19 | `/s/yinxing` 首屏可见（品牌问候+上传 CTA+样板间）且零 pageerror | 标题含「银杏家具/阿杏」、hero 与上传卡落在 390×844 视口内、3 套样板客厅、电话 `tel:13359140982`、地址含「柞水」、无横向溢出、pageerror=0 |
| D03-20 | 拖拽浮窗把手（pointer 事件）：小幅下拉不关，下拉 >60px 关闭 | 把手 `touch-action:none`；mouse 下拉 30px 浮窗保持打开（防误触）；下拉 90px 关闭并留在 view-home；pageerror=0 |

## 2. 发现并修复的真实问题

1. **阿杏首页首屏自动被顶到底部，hero 跑出首屏（真实 bug）**
   - 文件：`src/axing/js/chat-core.js:898-906`（`shouldFollowTail`）
   - 根因：`watchHostHeight()` 的 `ResizeObserver` 首次 observe 即回调；判据只写 `lr.bottom >= vr.top`。首屏时时间线（最后一条问候）位于折叠线以下，`lr.bottom` 必然大于 `#views` 顶边 → 误判「用户在跟随尾部」→ 立刻 `views.scrollTop = scrollHeight`，实测 `/s/yinxing` 加载后 `scrollTop=203`、`.ax-hero` top=-102，首屏问候与上传卡被顶出视口；同时浏览器 Tab 焦点起点被带到视口内第一项，跳过顶栏「大字/打给店里」。
   - 修法：改为「最后一条消息与滚动视口相交才跟随」：`lr.top < vr.bottom && lr.bottom > vr.top`。首屏时间线在折叠线以下不触发；发消息/流式回复时最后一条消息在视口内，照常滚到底。

2. **上传浮窗把手命中区宽度只有 38px（不满足 44×44 触控底线）**
   - 文件：`src/axing/css/axing.css:391-399`（`.ax-sheet__grip`）
   - 根因：只把高度撑到 44px（`height:44px`），宽度仍是 `38px`；对粗手指/手抖老人横向容错不足。
   - 修法：命中区改 `width:44px;height:44px`；`::after` 可见横条 `left:3px;right:3px` 保持原 38px 视觉宽度与 4px 高度不变。

3. **hash 路由变化不切 view（改 `location.hash` 无反应）**
   - 文件：`src/axing/js/app.js:681-689`（`hashchange` 监听）
   - 根因：只在启动时 `initialView()` 读一次 `location.hash`，没有 `hashchange` 监听；`tests/axing-product-card-ratio.test.js` 注释也记着「改 location.hash 不触发这个路由器」。用户手改/前进后退 `#view-plans` 等 hash 时页面不动。
   - 修法：新增 `window.addEventListener('hashchange', ...)`，命中 `VIEWS` 走 `show(id)`，空 hash 回 `view-home`；状态在内存与 localStorage 中自然保留。
   - 备注：未在 `show()` 里回写 hash——实测 fragment 命中 `#view-home` 会把 Chromium 的顺序焦点起点设到该 view 内（Tab 跳过顶栏），保持初始无 hash 时从顶栏开始的键盘顺序。

## 3. 最终运行结果

```
20 passed (13.8s)
```

回归抽查（非本维度文件，仅确认共享改动无回退）：
- `tests/axing-interaction.test.js -g "B2|B3"`：2 passed（把手 ≥44px + 鼠标拖拽收起）
- `tests/e2e-customer-chat.test.js -g "1.1 |2.3 |4.2 |7.1 "`：4 passed（发消息/滚到底/hash 直入/切 Tab/断网兜底）
- 说明：`tests/axing-ui.test.js` 的 B2 在本分支上预存在失败（fake 回复含 4 张商品卡，最后一条气泡高度超过视口，旧断言 `last.top >= views.top` 在已滚到底时天然不成立；回退本次 `shouldFollowTail` 改动后同样失败，与本维度改动无关）。

## 4. 修改文件列表

- `tests/eval/dim-03-frontend-interaction.test.js`（新增，20 条用例）
- `src/axing/js/chat-core.js`（`shouldFollowTail` 首屏误滚修复）
- `src/axing/css/axing.css`（浮窗把手命中区 44×44）
- `src/axing/js/app.js`（新增 `hashchange` 路由监听）
- `docs/eval/dim-03-report.md`（本报告）
