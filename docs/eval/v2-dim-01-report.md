# V2-D01 · TTFT 首 Token 延迟与四级智能路由 — 评测报告

- **测试文件**：`tests/eval/v2-dim-01-ttft-routing.test.js`（恰好 20 条 `test(...)`）
- **端口 / 环境**：`3570` / 独立临时 SQLite（`os.tmpdir()`）/ 离线确定性 env（`CHAT_GUIDE_FAKE_MODEL=1`，清空全部上游 Key）
- **运行命令**：`PW_NO_WEBSERVER=1 ./node_modules/.bin/playwright test tests/eval/v2-dim-01-ttft-routing.test.js --workers=1 --reporter=line`
- **结果**：首轮实证 `16 passed / 4 failed`（捕获 2 个 `model-router.js` 真实 Bug + 2 处测试脚本笔误）→ 修复 `src/platform/services/model-router.js` 并修正测试路径/长度后复测 **`20/20 passed (4.9s)`**

## 20 条用例清单与通过情况

| 编号 | 用例 | 核心断言 | 状态 |
|---|---|---|---|
| V2-D01-01 | L0 语义化缓存二次命中（流式 SSE） | 首问 `L1_RULE` / `cacheHit=false`；二问 `L0_CACHE` / `cacheHit=true` / `provider=semantic_cache` / `modelId=semantic-cache` / `promptTokens=0` / `ttftMs < 80ms`，DB `hit_count >= 1` | PASS |
| V2-D01-02 | L0 语义化缓存二次命中（同步 `/chat`） | 同步二问命中同一 `cacheKey`、`routeTier=L0_CACHE`、`cacheHit=true`、`provider=semantic_cache`、DB `hit_count >= 1` | PASS |
| V2-D01-03 | L1 确定性规则直出（营业时间/地址/预约/售后质保） | 4 类 FAQ 均 `L1_RULE`、`tenant_guide_engine`、`tenant-guide-engine-v2`、`promptTokens=0`、`upstreamCostMicro=0`、`savedCostMicro > 0` | PASS |
| V2-D01-04 | `routeChatTurn` 单测：`realLlmAvailable=true` | FAQ→`L1_RULE`(`DIRECT_FAQ_FASTPATH`)、普通对话→`L2_FAST`(`STANDARD_DIALOG_FAST`)、全屋/预算/改尺/对比/混合→`L3_REASONING`(`COMPLEX_MULTI_CONSTRAINT`, `cacheEligible=false`) | PASS |
| V2-D01-05 | `routeChatTurn` 单测：`realLlmAvailable=false` | 离线模式全部收敛至 `L1_RULE`，区分 `OFFLINE_COMPLEX_RULE` / `DIRECT_FAQ_RULE` / `OFFLINE_GUIDE_ENGINE` | PASS |
| V2-D01-06 | `routeChatTurn` 单测：`budgetExceeded` 降级 | `status=exceeded` + `downgradeOnExceed=true` 将 L2/L3 降级 `L1_RULE` + `budgetDowngraded=true`；关闭降级或 `warning` 保持原路由 | PASS |
| V2-D01-07 | 端到端预算超限熔断降级（SQLite 实测） | 写入 `tenant_token_budgets` 与超额 `llm_usage_details` 后 `/chat/stream` 返回 `routeTier=L1_RULE`、`budgetDowngraded=true`（测后还原） | PASS |
| V2-D01-08 | `buildPromptPrefixKey` 语义格式与空值归一化 | 符合 `yxjia:v2:prompt_prefix:<tenant>:<avatar>:sys_v2:p_<12hex>`；多租户/数字人/版本隔离；`undefined`/`null`/`''`/`'default'` 归一化为同一键 | PASS（已修 Bug） |
| V2-D01-09 | SSE `status.promptPrefixKey` 与 `done`/同步三处一致 | `status.promptPrefixKey === done.metrics.promptPrefixKey === sync.data.promptPrefixKey` | PASS |
| V2-D01-10 | `buildChatCacheKey` 多维隔离（48 组合全遍历） | `tenantSlug(2) × category(2) × priceMode(3: public_retail/l0_blind/l1_unlock_retail) × isLeadUnlocked(2) × passcodeUnlocked(2)` 48 个键零碰撞 | PASS（已修 Bug） |
| V2-D01-11 | HTTP 端到端缓存隔离（跨租户/口令/留资登录态） | `yinxing` vs `longjiang-muye` 游客(`l0b_pub`) vs 口令 `8899`(`l0b_vip`) vs 登录解锁(`l1u_l0b_pub`) 四者 `cacheKey` 全不同且互不命中 | PASS |
| V2-D01-12 | 同义标点/空白/全角符号归一化命中同一 L0 缓存键 | `'你们佛山或者门店地址在哪里？'` 与 `'  你们佛山或者门店地址在哪里。！！ '` 命中同一 `cacheKey`、`L0_CACHE` | PASS |
| V2-D01-13 | 多轮带 `history` 与超长 (>80 字) 不误命中/写入 L0 | 带 `history` 同文请求 `cacheHit=false, cacheKey=null`；>80 字长句 `cacheEligible=false, cacheKey=null` | PASS |
| V2-D01-14 | 安全护栏 blocked 走 `SAFETY_GUARD` 且不写缓存 | 投诉/注入请求 `routeTier=SAFETY_GUARD`、`provider=safety_guardrail`、`cacheHit=false`、`cacheKey=null`、`response_cache_entries` 计数零增加 | PASS |
| V2-D01-15 | 连续采样 P50/P95 TTFT 预算 | 5 次 L1 冷规则均 `< 300ms` 且 P50 `< 200ms`；10 次 L0 热命中每次 `0 < ttftMs < 80ms`、P50 `< 30ms`、P95 `< 60ms` | PASS |
| V2-D01-16 | 流式 `delta` 拼接与 `done.reply` 严格一致 | L1_RULE / L0_CACHE / SAFETY_GUARD 三条路径均满足 `status → ... → delta → done` 且 `deltaText === done.reply` | PASS |
| V2-D01-17 | 客户端提前 `abort` 后服务健壮 | 收到首个 `delta` 后 `AbortController.abort()`，服务进程存活，后续同步/流式请求均 200 且完整 `done` | PASS |
| V2-D01-18 | 并发 4 条混合流不串 `traceId`/`routeTier`/`reply` | L0/L1/SAFETY_GUARD/跨租户 4 流并发，响应头 / `status` / `delta` / `done` / DB `llm_usage_details` 全部一一对应无串扰 | PASS |
| V2-D01-19 | `llm_usage_details` 与 `trace_spans` 持久化核对 | 首问记录 `L1_RULE` + `cache.lookup(miss)`，二问记录 `L0_CACHE` + `cache.lookup(hit)` + `ttft_ms < 80ms` + `saved_cost_micro > 0` | PASS |
| V2-D01-20 | 兼容别名 `/chat/guide` 与 `/chat/guide/stream` | 别名路由共享四级路由、`promptPrefixKey` 与同一 L0 语义缓存键，响应正文完全一致 | PASS |

## 已直接修复的真实 Bug（独占服务文件 `src/platform/services/model-router.js`）

1. **`buildPromptPrefixKey` 空值未归一化导致哈希分裂**（`src/platform/services/model-router.js:25-33`）
   - 现象：`buildPromptPrefixKey('yinxing', 'default')` 返回 `...:default:sys_v2:p_81f8e39b13cd`，而 `buildPromptPrefixKey('yinxing', null)` 返回 `...:default:sys_v2:p_bc34ae9d8982`（`entity` 标签均为 `default`，但 `discriminator` 拼入了未归一化的原始 `avatarId`）。
   - 修复：统一先做 `safeTenant` / `safeAvatar` / `safeVersion` trim+fallback，再同时传入语义段和 `discriminator`。
2. **`buildChatCacheKey` 价格模式碰撞**（`src/platform/services/model-router.js:44`）
   - 现象：原实现 `const tierVariant = `${isLeadUnlocked ? 'l1u' : priceMode === 'l0_blind' ? 'l0b' : 'l0p'}_${passcodeUnlocked ? 'vip' : 'pub'}`` 存在两处碰撞：
     - `isLeadUnlocked=true` 时 `l0_blind` 与 `public_retail`（以及 `l1_unlock_retail`）全部碰撞到 `l1u_pub` / `l1u_vip`（而 `src/platform/services/pricing.js:135-138` 在解锁态下 `l0_blind`/`l1_unlock_retail` 与 `public_retail` 展示文案不同：`起（直享估价）` vs `起`）。
     - `isLeadUnlocked=false` 时 `l1_unlock_retail` 与 `public_retail` 碰撞到 `l0p_pub` / `l0p_vip`。
   - 修复：引入 `modeCode`（`l0b` / `l0p` / `l1r` / 自定义安全缩略名），输出 `${isLeadUnlocked ? 'l1u_' : ''}${modeCode}_${passcodeUnlocked ? 'vip' : 'pub'}`；全 48 组组合实测零碰撞。

## 发现但未改动的共享文件 Bug（供主控统一合入）

| 文件:行号 | 真实问题 | 建议最小补丁 |
|---|---|---|
| `src/platform/routes/tenant-public.js:2627-2636` & `2687-2700` | `handleChatStream` 在执行 L0 语义缓存查询（L2689）**之前**就写出了 SSE `status` 事件（L2627），导致 L0 缓存二次命中时 `status.routeTier` 仍报 `'L1_RULE'`，而 `done.metrics.routeTier` 报 `'L0_CACHE'`，前后事件不一致。 | 将 `route.cacheEligible && cacheKey` 的 `getSemanticCache` 查询前移到 `writeSse(res, { type: 'status', ... })` 之前；命中时直接将 `status.routeTier` 设为 `'L0_CACHE'` 并补 `cacheHit: true`。 |
| `src/platform/services/token-economics.js:104-106`（配合 `tenant-public.js:2463` & `2698`） | L0 缓存命中时调用方显式传了 `cachedTokens = estimateTokens(ctx.message)`，但 `promptTokens` 传 `0`；`recordTurnEconomics` 第 106 行执行 `Math.min(safePt, Math.max(0, Math.round(cachedTokens)))`，把 `cachedTokens` 强制截断为 `0`，导致大盘与 `done.metrics.cachedTokens` 永远无法观测 L0 语义缓存节省的输入 Token。 | 在 `token-economics.js:106` 区分语义缓存命中（或 L0 传入 `routeTier === 'L0_CACHE'` 时不以 `safePt` 上限裁切 `cachedTokens`，保持 `upstreamCostMicro=0`），或在 `tenant-public.js` 为 `L0_CACHE` 单独暴露 `savedPromptTokens`。 |
| `src/platform/routes/tenant-public.js:2713-2727`（潜在，真实 LLM 流式路径） | 逐片 `ev.type === 'delta'` 先执行 `applySafetyPostFilter` 并累加到 `finalReply`，随后 `ev.type === 'done'` 用未经分片过滤的 `ev.reply` 覆盖 `finalReply`，仅在末尾再过滤一次；若某跨 chunk 敏感词/绝对化承诺被分片拆开，流式 `delta` 拼接结果可能与 `done.reply` 不完全一致。 | 在真实 LLM 流式结束时不无条件覆盖已吐出内容，或记录 `streamedReply` 并在发现差异时发送修订说明/统一缓冲短前缀检查后再输出。 |
| `src/platform/services/semantic-cache.js:103`（观察项） | `normalizeQueryForCache` 把中文间空白替换为单个空格 `' '` 而非移除，故 `'展厅 地址'` 与 `'展厅地址'` 仍会落到不同键（但首尾空白与标点已正确归一化）。 | 如需提升中英文混合/误敲空格命中率，可按需对 CJK 相邻空格做折叠（需兼顾英文单词间隔）。 |

## 修改文件列表

- `tests/eval/v2-dim-01-ttft-routing.test.js`（新增，20 条用例）
- `src/platform/services/model-router.js`（最小修复 2 处：`buildPromptPrefixKey` 空值归一化、`buildChatCacheKey` 价格模式防碰撞）
- `docs/eval/v2-dim-01-report.md`（新增）
