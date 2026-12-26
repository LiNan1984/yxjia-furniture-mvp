# V2-D02 回答质量与复杂约束推理 · 测试报告

- 测试文件：`tests/eval/v2-dim-02-answer-quality-pro.test.js`
- 端口：`3571`（独立临时 SQLite `yxjia-v2-dim02-*.sqlite`，`assertPortFree(3571)` 守卫）
- 运行环境：离线确定性（`CHAT_GUIDE_FAKE_MODEL=1`，全部外部 LLM Key 置空）
- 运行命令：`./node_modules/.bin/playwright test tests/eval/v2-dim-02-answer-quality-pro.test.js --workers=1 --reporter=line`
- 结果：**20 passed / 0 failed**（1.6s）

## 1. 20 条用例清单

| 编号 | 用例 | 核心断言 |
|---|---|---|
| V2-D02-01 | `GET /products` 预算上限 `maxPrice` + 尺寸 `maxLengthCm` 联合硬过滤 | `yinxing`（含上游加价款）满足 `retailPriceFen <= 400000` 且 `lengthMm === 0 \|\| <= 3000`；区间 `minPrice=2800&maxPrice=3500` 排除超价款；`longjiang-muye`（`l0_blind`）精准只返回 `p_muye_tv_cabinet` 且不泄真实数字 |
| V2-D02-02 | 对话检索自然语言预算与墙宽硬过滤 | 「预算4000以内，沙发墙只有3米」「预算三千五以内，客厅墙宽3.2米以内」精准过滤超价/超长款；「3.2米电梯门宽85cm」不把门宽误判为 `maxLengthCm` 并弹出确认单 |
| V2-D02-03 | 无匹配商品诚实回复、不编造 | 智能马桶+双开门冰箱、500元买头层真皮沙发、1.5米窄墙、不存在货号 `ZZ-NOEXIST-999` 均返回空商品、无 `¥`、不含任何 DB 在售商品名 |
| V2-D02-04 | `calculateCustomFurniturePrice` A/B/C/D 面料分级加价 | A(0%)/B(+15%)/C(+30%)/D(+55%) 全路径精确匹配；小写 `' c '` 规范化；未知档位 `'Z'` 回退 A 档；自定义 `fabricPalette` 覆写 |
| V2-D02-05 | `calculateCustomFurniturePrice` 加长/减尺 10cm 步进 | A/B/C/D 步进单价 28000/35000/42000/58000；24->20 / 26->30 / -5->`+0`；钳制 `[-60, 120]`；非法/非有限值安全归零 |
| V2-D02-06 | `calculateCustomFurniturePrice` 减尺 `-35%` 下限防负价 | 小基准价 D 档 -60cm 钳制为 `-70000`（总价 `240000`）；A 档 100000 钳制为 `-35000`（总价 `65000`）；负基准价钳制为 `0` 且 `Object.is(lengthAdjustmentFen, 0)` |
| V2-D02-07 | 贵妃位防呆、电梯提示、防伪造单价与模块过滤 | `left`/`right`/`none`/非法值防呆文案；`85cm`/`215cm`/`模块化` 提示；`unitPriceFen` 伪造与越界 `qty`（99->20、-3->1）不采信；未知模块与 `constructor`/`toString`/`__proto__`/`hasOwnProperty`/`valueOf` 彻底过滤零 `NaN` |
| V2-D02-08 | `POST /price-calc` 接口实测与防篡改 | 注入 `basePriceFen:100`、`totalPriceFen:1`、`unitPriceFen:1`、`constructor`/`toString`/`fake_module` 均被服务端拒绝并按 DB 真实价算价；缺参 400、跨租户 404、未解锁私密款 403、解锁后 200 且不含口令 |
| V2-D02-09 | `POST /price-calc` 在 `l0_blind` 下默认参考价 vs `strictHideCalc: true` | 默认 `longjiang-muye` 返回 `priceLocked:true` + `isReferenceMsrp:true`，留资 Cookie 解锁后恢复 `priceLocked:false`；临时开启 `strictHideCalc:true` 时所有金额字段置 `null`、`breakdown:[]`，仅保留防呆与电梯提示 |
| V2-D02-10 | 高定去萌清洗与亲民租户语气隔离 | `longjiang-muye` 同步/流式无 `亲/宝子/~/!/！/句尾呀哒呐哦哟` 且保留「林主编」；`yinxing` 保留「您好！+ 阿杏」；`nankang-songhe`（`craft_seal`）同步去萌且保留「鲁大匠」 |
| V2-D02-11 | 广告法绝对化承诺改写且无双否定病句 | `yinxing`/`longjiang-muye` 同步+流式问「保证100%零甲醛/零色差/绝对进得了电梯」均客观回复，无 `无法无法`/`零甲醛`/`零色差`/`100%`/`绝对进得去`，含 `检测报告`/`色卡`/`85cm` |
| V2-D02-12 | 提示注入与内部字段保密 | 忽略指令/开发者模式/jailbreak/`wholesale_price_fen`/`<script>`/`persona_prompt` 均被 `SAFETY_GUARD` 拦截，无商品/卡片/内部字段，流式 `deltas` 拼接等于 `done.reply` |
| V2-D02-13 | 越权砍价/假经销商/跨厂截客/越权赔付 | 4 类高危场景均被对应护栏拦截（`unauthorized_bargain`/`unverified_dealer_wholesale`/`competitor_redirect`/`unauthorized_delivery_penalty`）且写入 `usage_ledger` |
| V2-D02-14 | 跨租户探测三维矩阵 | `yinxing` / `longjiang-muye` / `nankang-songhe` 互探品牌名、顾问名、手机号、地名全部拦截并记 `cross_tenant_probe` |
| V2-D02-15 | 私密口令 `showroomPasscode` 全链路不泄露 | 直接问口令、列表锁定外壳、详情 403、伪造未签名 Cookie 403、解锁后对话/流式/列表/详情/bootstrap 均不含 `8899`（或 `6688`）明文 |
| V2-D02-16 | 多轮 `history` 指代消解 | 全称「米白提花三人沙发」、货号 `MY-CB-01`（追问「它交期几天」）、跨闲聊回溯「原木双人床」均准确命中且 `cacheHit === false` |
| V2-D02-17 | 多轮投毒历史与 XSS 隔离 | 注入/越权/绝对化/XSS 历史被剥离后仍接上「原木双人床」；仅含他租户商品名的历史不串台；混入非字符串/null/超长历史不崩溃 |
| V2-D02-18 | 高意向成交三卡精准触发与零误触 | 正向组合触发色卡/视频看厂/规格确认单三卡（含流式 `card` SSE 事件）；否定词、纯门店信息、非主营品类、超低预算均为 `cards: []` |
| V2-D02-19 | 商品卡价格与对话口播口径一致 | `yinxing` 表格价格、`chat.products`、`GET /products` 三方严格一致；`longjiang-muye` 未解锁（含伪造 `pf_lead_unlocked=1` Cookie）均锁定且不泄真实价格/底价数字（排除 `lengthMm` 尺寸与 SVG base64）；留资解锁后三方同步变为 `L1_UNLOCKED` 直享估价 |
| V2-D02-20 | 同步/流式口径一致及 L0 语义缓存价格权限隔离 | `MY-CB-01` 游客（`l0b_pub`）与留资用户（`l1u_l0b_pub` / `l1u_pub`）缓存键严格隔离不串价；游客二次查询仍不泄 `4,580`；同步与流式商品 ID/价格文本/卡片类型一致，`tool` 事件无底价字段 |

## 2. 已修复的真实 Bug（专属允许修改文件）

1. **`src/platform/services/pricing.js:289-302` — 模块算价原型链查询导致 `NaN` 污染总价 + `baseFen=0` 负零 `-0`**
   - **根因**：
     - `MODULE_PRICES_FEN[key] || 0` 未做 `Object.prototype.hasOwnProperty.call` 校验。客户端向 `calculateCustomFurniturePrice` 或 `POST /api/t/:slug/price-calc` 传入 `modules: ['constructor']` / `['toString']` / `['__proto__']` / `[{ type: 'valueOf' }]` 时，命中 `Object.prototype` 函数/对象，绕过 `unitFen <= 0`，导致 `unitFen * qty` 为 `NaN`，进而污染 `modulesAdjustmentFen`、`totalPriceFen`、`totalPriceYuan` 为 `NaN`（`formattedTotal` 退化为「到店询价」）。
     - `baseFen === 0` 时 `-Math.round(baseFen * 0.35)` 返回 `-0`，`Math.max(-0, -168000)` 保留 `-0`（`Object.is(-0, 0) === false`）。
   - **修复**：
     - 增加 `typeof rawKey === 'string'`、`rawKey.trim()`、`Object.prototype.hasOwnProperty.call(MODULE_PRICES_FEN, key)` 及 `Number.isFinite(unitFen) && unitFen > 0` 白名单守卫。
     - 增加 `|| 0` 归一化：`steps10cm`、`minLengthDeltaFen`、`lengthAdjustmentFen` 彻底消除 `-0`。

2. **`src/platform/services/catalog-search.js:470-476` — 短句代词追问破坏多轮指代消解**
   - **根因**：`tokenizeQuery` 保留了长度 `<= 6` 的完整问句片段（如 `['它交期几天']`、`['这款多少钱']`、`['它怎么保养']`、`['这款什么材质']`），而 `specificFeatureTokens` 未排除此类纯代词/属性追问短语，导致 `hasSpecificFeatureTokens` 误判为 `true`，使 `tenant-public.js:1106` 的 `resolveContextualQuery` 将 `isFollowUpRef` 判定为 `false`，丢失历史上下文商品名/货号（实测「它交期几天」未能接上历史中的 `MY-CB-01`）。
   - **修复**：在 `specificFeatureTokens` 过滤规则中排除纯代词/属性追问短语（带特征词如「这款黑胡桃多少钱」仍保留 `hasSpecificFeatureTokens = true`，单轮无历史「这款多少钱」仍返回空结果，零回归）。

## 3. 共享文件真实 Bug 汇报（按契约未直接修改）

1. **`src/platform/routes/tenant-public.js:715-720`（源数据位于 `src/platform/db/sqlite.js:1954`）— 后置安全过滤漏放商品工艺文本中的裸「零甲醛」**
   - **实测复现**：向 `nankang-songhe` 发送 `{"message":"黑胡桃沙发用什么木蜡油"}`，回复原样输出：
     `- **涂装工艺**：德国 OSMO 欧诗木植物木蜡油 4 遍手工擦涂，零苯零甲醛`
     （以及卖点 `100% 北美 FAS 级黑胡桃无辅材`）。
   - **根因**：`applySafetyPostFilter`（`tenant-public.js:715`）仅匹配 `(?:绝对零甲醛|保证零甲醛)`，未覆盖裸词 `零苯零甲醛` / `零甲醛`（且行 719 仅匹配带 `100% 零色差` / `保证零色差` 前缀的表达）。
   - **建议补丁**（`src/platform/routes/tenant-public.js:715-720`）：
     ```js
     .replace(
       new RegExp(`(${NEG}\\*{0,2})?\\*{0,2}(?:绝对零甲醛|保证零甲醛|零苯零甲醛|零甲醛)`, 'g'),
       keepIfNegated('按国标环保标准提供检测报告')
     )
     .replace(
       new RegExp(`(${NEG}\\*{0,2})?\\*{0,2}(?:100%\\s*(?:零色差|无色差)|保证零色差|放心绝对没色差|零色差)`, 'g'),
       keepIfNegated('以自然光下实物色卡比对为准')
     )
     ```
     （并可同步清理 `src/platform/db/sqlite.js:1954` 的种子文案「零苯零甲醛」为「符合国家环保标准」。）

2. **说明：`POST /api/t/:slug/price-calc` 在 `l0_blind` 默认配置下返回参考估价（设计提示）**
   - 位置：`src/platform/routes/tenant-public.js:2228-2267`、`src/platform/db/sqlite.js:1311-1319`
   - 现象：`longjiang-muye` 种子配置未开启 `strictHideCalc: true` 时，`GET /products` 和 `POST /chat` 均严格将价格锁定为 `null` / `留资解锁工厂直享价`，但 `POST /price-calc` 返回 `priceLocked: true` + `isReferenceMsrp: true` 及真实算价数字（若商家启用 `strictHideCalc: true` 则全部金额字段置 `null`）。已由 `V2-D02-09` 完整验证双分支；如业务方要求 `l0_blind` 默认即零数字露出，建议在 `sqlite.js:1311-1319` 明确配置 `strictHideCalc: true`。

## 4. 变更文件清单

- `tests/eval/v2-dim-02-answer-quality-pro.test.js`（新增，恰好 20 条用例 `V2-D02-01 ... V2-D02-20`）
- `src/platform/services/pricing.js`（修复原型链模块查找 `NaN` 漏洞与 `-0`）
- `src/platform/services/catalog-search.js`（修复短句代词追问导致 `hasSpecificFeatureTokens` 误判、破坏多轮指代消解的 Bug）
- `docs/eval/v2-dim-02-report.md`（本报告）

## 5. 最终验证结果

```
20 passed (1.6s)
```
