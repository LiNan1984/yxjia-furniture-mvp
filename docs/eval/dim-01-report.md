# D01 · 首 token 延迟 TTFT 与流式体验 — 评测报告

- 测试文件：`tests/eval/dim-01-ttft-stream.test.js`
- 端口：3560（独立临时 SQLite + `CHAT_GUIDE_FAKE_MODEL=1` 离线假模型）
- 运行命令：`PW_NO_WEBSERVER=1 ./node_modules/.bin/playwright test tests/eval/dim-01-ttft-stream.test.js --workers=1 --reporter=line`
- 结果：**20/20 passed**（连续两轮均 20 passed，约 6.6s）

## 20 条用例清单

| 编号 | 用例 | 断言要点 |
|---|---|---|
| D01-01 | SSE 响应头齐全 | 200、`text/event-stream; charset=utf-8`、`no-cache, no-transform`、`X-Accel-Buffering: no`、`X-Request-Id` 合法 |
| D01-02 | 首事件为 status 且带 traceId | `type=status`、`phase=searching`、tenantSlug、avatarId/avatarName、traceId 与响应头一致 |
| D01-03 | tool 在 delta 前且无匹配商品时无 tool | 命中商品：tool 在首个 delta 之前、商品含合法 category、无底价字段；问地址：无 tool 事件且仍有 done |
| D01-04 | delta 拼接 === done.reply | 多段非空 delta，拼接结果与 done.reply 逐字符相等 |
| D01-05 | done.metrics 字段与单调性 | `ttftMs/totalMs` 为数字，`0 <= ttftMs <= totalMs`，provider/modelId 非空 |
| D01-06 | 假模型首 delta 客户端到达 <1500ms | 客户端实测首 delta 耗时 >0 且 <1500ms，metrics.ttftMs <1500ms |
| D01-07 | 事件顺序 status→tool→card→delta…→done | 高意向消息触发 card，各类型下标严格递增，done 为最后一个事件 |
| D01-08 | 安全护栏 blocked 仍流式 | 投诉消息：无 tool、多段 delta、`provider=safety_guardrail`、`modelId=after_sales_escalation`、`fallback=false`、delta 拼接===done.reply |
| D01-09 | 空/空白/缺失 message 返回 400 | 非 SSE JSON、`success=false`、有 error 文案、带 X-Request-Id |
| D01-10 | 超长 >500 字 400，500 字边界可用 | 501 字返回 400 且提示 500；恰好 500 字返回 200 且 done |
| D01-11 | 客户端首 delta 后提前 abort | abort 后服务进程仍存活，同步 /chat 200，后续流式完整 done |
| D01-12 | 并发两个 SSE 均 done | 两条流各自 delta 拼接===done.reply，traceId 非空且互不相同、各与自身响应头一致，回复内容不同 |
| D01-13 | 假模型路径 fallback 语义 | `done.fallback=true`、`provider=tenant_guide_engine`、`modelId=tenant-guide-engine-v2` |
| D01-14 | X-Request-Id 与 traceId 一致 | 合法透传、缺失自动生成 `req_<16hex>`、非法值重生成；status/done/响应头三处一致 |
| D01-15 | 多次采样 TTFT 稳定性 | 连续 5 次：`ttftMs>0` 且 <1500ms、`totalMs>=ttftMs` 且 <3000ms、平均 TTFT <500ms |
| D01-16 | done 含 products/cards/avatar | 高意向消息 cards 非空且出现 card 事件、products 非空、avatar 含 id/name；无商品消息 products 为空数组 |
| D01-17 | 总耗时预算 <3s 且前后端自洽 | 客户端总耗时 <3s、服务端 totalMs <3s、`totalMs <= 客户端总耗时+100ms`、首 delta 不晚于总耗时 |
| D01-18 | 每个 SSE 事件为合法 `data: {...}` JSON | 原始响应按 `\n\n` 切块数与解析事件数一致，每行均 `data: ` 开头、JSON 可解析、type 属合法集合、无 `event:` 行 |
| D01-19 | 不存在 slug 404 快速失败 | 404、耗时 <500ms、JSON 错误、带自动生成的 X-Request-Id |
| D01-20 | 同步 /chat 与流式 /chat/stream 一致 | 正常消息与护栏消息：去空白后 reply 相等、fallback 一致、products 名称与 cards 类型一致 |

## 修复清单

| 文件 | 行号 | 根因 | 修法 |
|---|---|---|---|
| `src/platform/routes/tenant-public.js` | 2302、2320、2459-2462 | `handleChatStream` 用 `Date.now()` 记录流起始/首 delta 时间，精度仅 1ms；离线/快速路径首包常在 1ms 内完成，`ttftMs` 被记成 `0`，无法观测真实 TTFT，也无法稳定断言「首包延迟可测」 | 改用 `performance.now()` 亚毫秒计时，输出保留 1 位小数（`roundMs`），`totalMs` 同口径；`ttftMs>=0`、`totalMs>=ttftMs` 契约不变 |

其余行为（SSE 响应头、status/tool/card/delta/done 顺序、护栏降级、400/404、断连恢复、并发、traceId 透传、同步/流式一致性）经实测均已符合预期，未做改动。

## 修改文件列表

- `tests/eval/dim-01-ttft-stream.test.js`（新增）
- `docs/eval/dim-01-report.md`（新增）
- `src/platform/routes/tenant-public.js`（TTFT 计时精度修复，3 处最小 Edit）
