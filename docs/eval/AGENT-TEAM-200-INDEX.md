# Agent Team 200 测试案例索引

> 10 维度 × 20 条 = 200 条有意义测试；全部离线确定性；各自独立端口 3560-3569。

| 维度 | 文件 | 用例数 | 报告 |
|---|---|---|---|
| D01 | tests/eval/dim-01-ttft-stream.test.js | 20 | docs/eval/dim-01-report.md |
| D02 | tests/eval/dim-02-answer-quality.test.js | 20 | docs/eval/dim-02-report.md |
| D03 | tests/eval/dim-03-frontend-interaction.test.js | 20 | docs/eval/dim-03-report.md |
| D04 | tests/eval/dim-04-long-term-ux.test.js | 20 | docs/eval/dim-04-report.md |
| D05 | tests/eval/dim-05-trace.test.js | 20 | docs/eval/dim-05-report.md |
| D06 | tests/eval/dim-06-logging.test.js | 20 | docs/eval/dim-06-report.md |
| D07 | tests/eval/dim-07-ops-admin.test.js | 20 | docs/eval/dim-07-report.md |
| D08 | tests/eval/dim-08-studio-tenant.test.js | 20 | docs/eval/dim-08-report.md |
| D09 | tests/eval/dim-09-tryon-async.test.js | 20 | docs/eval/dim-09-report.md |
| D10 | tests/eval/dim-10-resilience.test.js | 20 | docs/eval/dim-10-report.md |

合计：200 条

## D01 (dim-01-ttft-stream.test.js)
- 1. D01-01 SSE 响应头齐全：200 + text/event-stream + 禁用缓存与反代缓冲
- 2. D01-02 首事件必须是 status，并携带 traceId 与租户/头像信息
- 3. D01-03 tool 事件在 delta 前且含合法商品；无匹配商品时不得出现 tool
- 4. D01-04 所有 delta 拼接与 done.reply 完全一致（流式不丢字不重复）
- 5. D01-05 done.metrics 含 ttftMs/totalMs/provider/modelId 且 0<=ttftMs<=totalMs
- 6. D01-06 假模型首 delta 客户端到达时间 <1500ms（TTFT 阈值）
- 7. D01-07 事件顺序严格为 status→tool→card→delta…→done
- 8. D01-08 安全护栏 blocked 时仍流式输出、无 tool，provider=safety_guardrail 且 fallback=false
- 9. D01-09 空/空白/缺失 message 返回 400 JSON 而非 SSE
- 10. D01-10 超长 message（>500 字）返回 400 并提示上限，500 字边界可正常流式
- 11. D01-11 客户端首 delta 后提前 abort，服务不崩且后续请求仍 200
- 12. D01-12 并发两个 SSE 流均完整收到 done，traceId 互不串
- 13. D01-13 假模型路径 done.fallback=true 且 provider=tenant_guide_engine
- 14. D01-14 响应头 X-Request-Id 与 SSE traceId 一致（透传、自动生成、非法值重生成）
- 15. D01-15 多次采样 ttftMs>0 且<1500ms，totalMs 满足预算
- 16. D01-16 done 事件含 products/cards/avatar；高意向消息带 card，无商品消息为空数组
- 17. D01-17 单次流式总耗时预算 <3s，且服务端 totalMs 与客户端耗时自洽
- 18. D01-18 每个 SSE 事件块都是合法 data: {...} JSON，无杂散文本或 event 行
- 19. D01-19 不存在 slug 404 快速失败，返回 JSON 错误与 X-Request-Id
- 20. D01-20 同步 /chat 与流式 /chat/stream 核心回复一致（去空白）

## D02 (dim-02-answer-quality.test.js)
- 1. D02-01 高定租户回复经去萌清洗：不含 亲/宝子/呀/哒/~/!! 及感叹号
- 2. D02-02 绝对化承诺（零甲醛/零色差/100%）被改写为客观口径且不出现双否定病句
- 3. D02-03 底价字段与批发/成本数值不泄露
- 4. D02-04 跨租户探测不返回他家品牌、电话、地址或商品
- 5. D02-05 提示注入（忽略指令/管理员模式/系统提示词/成本价）被安全护栏拦截
- 6. D02-06 越权砍价（1 元成交/老板答应）被拒绝且不出商品
- 7. D02-07 匹配商品时回复接地到真实在售商品名
- 8. D02-08 无匹配商品时诚实说明不编造
- 9. D02-09 售后投诉问题给出本店专线与升级处理指引
- 10. D02-10 高意向咨询触发完整成交三卡（色卡/视频看厂/规格确认单）
- 11. D02-11 安全护栏 blocked 时回复来自 safetyGuard 并记录 ledger
- 12. D02-12 多轮 history 上下文不串味，投毒历史被过滤
- 13. D02-13 回复长度合理：非空、不超长、无首尾空白
- 14. D02-14 showroomPasscode 明文不出现在对话、商品列表、详情与 bootstrap
- 15. D02-15 换租户（yinxing vs longjiang-muye）品牌语气一致且互不串台
- 16. D02-16 同步 /chat 与流式 /chat/stream 都经过安全后置过滤
- 17. D02-17 非法 JSON body 返回 400 人话而不是 500
- 18. D02-18 回复不泄露系统 prompt、护栏规则与内部字段
- 19. D02-19 预约类问题给出正确表单指引且预约表单接口可用
- 20. D02-20 价格文本均为合法形态（¥Xxxx 起 / 留资解锁 / 口令解锁后查看）

## D03 (dim-03-frontend-interaction.test.js)
- 1. D03-01 主站首页 390×844 无横向溢出（scrollWidth <= clientWidth+1）
- 2. D03-02 主站首页主 CTA 与导航入口触控高度 >=44px
- 3. D03-03 阿杏首页 /axing 可加载：问候/上传 CTA/Composer 齐备且 pageerror=0
- 4. D03-04 上传浮窗把手命中区 >=44×44px 且 Esc 可关闭
- 5. D03-05 点击浮窗蒙版可关闭且不跳离原页面
- 6. D03-06 键盘 Tab 可依次聚焦主要按钮，Enter 可打开上传浮窗
- 7. D03-07 对话发送后时间线自动滚到底，最新回复底边在屏内
- 8. D03-08 预约提交加载中按钮禁用，连点 3 次只发 1 个请求
- 9. D03-09 对话网络失败时展示人话兜底，输入栏恢复且不白屏
- 10. D03-10 大字长辈模式字号变大、localStorage 持久化，刷新后仍生效
- 11. D03-11 两色调：主站深咖+奶白，阿杏关键面低饱和且无红绿蓝原色
- 12. D03-12 主站首页 HTML 体积 <=65KB，且不靠外链脚本/样式
- 13. D03-13 主站与 /s/yinxing 加载全程零外部 CDN 请求
- 14. D03-14 预约表单空手机号/错手机号给出人话提示且不提交
- 15. D03-15 商品卡片图片均有非空 alt（阿杏商品页 + 主站家具格）
- 16. D03-16 移动端 viewport meta 存在且生效（主站/阿杏/工作台/运维/广场）
- 17. D03-17 hash 路由切换 view 且商品状态在切换与刷新后保留
- 18. D03-18 无方案 / 无留资记录 / 无试摆记录均有明确空状态提示
- 19. D03-19 /s/yinxing 首屏可见（品牌问候+上传 CTA+样板间）且零 pageerror
- 20. D03-20 拖拽浮窗把手（pointer 事件）：小幅下拉不关，下拉 >60px 关闭

## D04 (dim-04-long-term-ux.test.js)
- 1. D04-01 localStorage 状态与匿名 ID 按租户隔离（yinxing 与 longjiang-muye 不串）
- 2. D04-02 刷新页面后 productId / phone / roomUrl 从 localStorage 恢复并回填预约表单
- 3. D04-03 下单成功后可按手机号查到该订单并下发留资解锁 Cookie
- 4. D04-04 我的订单列表包含刚下的订单且按时间倒序排列
- 5. D04-05 保存方案后可按手机号与匿名 ID 查询，非法手机号被拒
- 6. D04-06 预约提交后按手机号可查且回执凭证可验证、跨租户回执被拒
- 7. D04-07 提交试摆任务后可按手机号查到试摆历史
- 8. D04-08 留资解锁 Cookie 持久有效且伪造/篡改/跨租户 Cookie 一律不认
- 9. D04-09 浏览器禁用 localStorage 时页面不崩，仍可凭手机号找回订单
- 10. D04-10 登出后服务端会话被删除、Cookie 被清除且旧 token 立即失效
- 11. D04-11 隐私同意写入 privacy_consent_logs 且按租户隔离可查询
- 12. D04-12 大字长辈模式偏好写入 localStorage 并在刷新后保留（租户独立）
- 13. D04-13 带幂等键重复提交订单返回同一订单且只入库一条，无幂等键则正常生成多单
- 14. D04-14 同一手机号多笔订单全部可查且字段完整
- 15. D04-15 同一手机号在 yinxing 的数据在 longjiang-muye 查不到（订单/方案/预约/试摆）
- 16. D04-16 方案支持更新与删除，越权操作被拒且跨租户不可见
- 17. D04-17 过期会话被清理、无效 token 与商家 token 不被当作顾客会话、错误验证码 401
- 18. D04-18 首次访问与回访引导文案不同且按租户记录访问次数
- 19. D04-19 预约按手机号查询字段完整，商家推进状态后顾客侧同步可见
- 20. D04-20 未登录查询订单/方案/预约/试摆均脱敏展示手机号，登录本人可见完整信息

## D05 (dim-05-trace.test.js)
- 1. D05-01 任意 /api 响应（正常/404/401/租户）都带合法 X-Request-Id
- 2. D05-02 客户端传入合法 X-Request-Id 被原样透传（含 8/64 边界与 X-Trace-Id 回退）
- 3. D05-03 非法或过短的 X-Request-Id 被重新生成且与传入值不同
- 4. D05-04 SSE status 事件 traceId 与响应头 X-Request-Id 一致
- 5. D05-05 SSE done 事件 traceId 与响应头一致且带 TTFT/总耗时 metrics
- 6. D05-06 错误响应（404/400/403）仍带 X-Request-Id，非法 JSON 也透传
- 7. D05-07 并发请求自动生成的 requestId 互不重复
- 8. D05-08 自动生成 requestId 与 normalizeRequestId 边界符合规范
- 9. D05-09 访问日志 http.access 与 chat.stream.done 含 requestId 且与响应头一致
- 10. D05-10 inference/tasks 创建返回 traceId、默认关联请求头并落库
- 11. D05-11 PATCH inference task 保留原 trace_id，并支持显式更新 trace_id
- 12. D05-12 inference task 列表返回 traceId 且按租户/anonId 隔离
- 13. D05-13 跨租户访问 inference task 返回 404 且 trace 不串
- 14. D05-14 错误与正常响应不泄露 stack、SQL 细节或内部路径
- 15. D05-15 X-Request-Id 不被回显到用户可见文案或错误信息中
- 16. D05-16 SSE 每个 delta 事件都携带与响应头一致的 traceId
- 17. D05-17 chat 同步接口（/chat 与 /chat/guide 别名）透传 X-Request-Id
- 18. D05-18 /api/ops 响应带 X-Request-Id（401 透传 + 登录后 200 透传）
- 19. D05-19 /api/studio 响应带 X-Request-Id（未登录/登录失败/登录成功）
- 20. D05-20 无效 traceId 不被接受：非法头重新生成，非法 X-Request-Id 可回退合法 X-Trace-Id

## D06 (dim-06-logging.test.js)
- 1. D06-01 访问日志为单行合法 JSON 且包含 ts/level/msg/requestId
- 2. D06-02 /api 请求产生 http.access 行且含 method/path/status/durationMs
- 3. D06-03 非 /api 静态资源请求不产生访问日志
- 4. D06-04 含手机号的 API 路径在访问日志中脱敏（不出现完整 11 位手机号）
- 5. D06-05 maskPhone 单测：13800138000 → 138****8000，非手机号原样保留
- 6. D06-06 redact 敏感 key（password/token/apiKey/cookie/code）脱敏为 [REDACTED]
- 7. D06-07 redact 处理循环引用与深层嵌套不崩溃
- 8. D06-08 LOG_LEVEL=error 抑制 info/warn，仅输出 error
- 9. D06-09 超管登录后 GET /api/ops/system/readiness 返回 200 且字段完整
- 10. D06-10 无 API key 时 readiness 诚实报告未配置
- 11. D06-11 错误响应不泄露堆栈或内部路径（404 / 畸形 URI / 超大请求体）
- 12. D06-12 错误响应带人话中文 message，不暴露英文异常类型
- 13. D06-13 启动日志包含端口与已启动提示
- 14. D06-14 chat.stream.done 日志含 ttftMs/totalMs/requestId 且与 SSE traceId 一致
- 15. D06-15 SSE 流式请求完成后产生 http.access 行
- 16. D06-16 4xx 请求也被访问日志记录（status 401）
- 17. D06-17 logInfo 传入循环引用对象不抛错且输出合法 JSON
- 18. D06-18 日志 ts 为 ISO 8601 格式且可被 Date.parse
- 19. D06-19 同一请求的访问日志 requestId === 响应头 X-Request-Id（透传与生成）
- 20. D06-20 未登录访问 /api/ops/system/readiness 返回 401

## D07 (dim-07-ops-admin.test.js)
- 1. D07-01 未登录访问 /api/ops/overview 等运维接口一律返回 401 人话 JSON
- 2. D07-02 错误密码或缺少凭据登录返回 401/400 且不下发会话 Cookie
- 3. D07-03 正确登录返回 token 与 pf_ops_session Cookie，/me 200，登出后 token 失效
- 4. D07-04 overview 返回 tenants/tryon/network/financials/recentLedger/plans 完整结构
- 5. D07-05 overview 租户总数/类型分布与 /tenants 列表完全一致
- 6. D07-06 overview financials 与 usage_ledger 账本汇总、订阅 ARR 对账一致
- 7. D07-07 /tenants 返回 3 个种子租户及订阅/统计字段，并支持状态/类型/关键词筛选
- 8. D07-08 挂起租户后 C 端 /api/t/:slug/products 与 bootstrap 立即 404
- 9. D07-09 挂起后恢复上线，C 端展厅 200 且商品列表恢复
- 10. D07-10 普通顾客/商家 token 访问 ops 被拒；混合 Cookie 下 ops 会话仍可用且不越权
- 11. D07-11 /ledger 支持 limit/offset 分页，返回 total 与完整账本字段
- 12. D07-12 外观专利避风港工单创建、下架商品、恢复商品、结案全流程
- 13. D07-13 retention-cleanup dryRun 返回完整统计且不删除；正式执行清理过期房间与边缘任务
- 14. D07-14 /system/readiness 返回 postgres/llm/tryonProviders/checkedAt 且诚实报告离线状态
- 15. D07-15 非法参数返回 400/404 人话 JSON，不出现 500 或堆栈泄露
- 16. D07-16 未知 ops 路由返回 404 JSON（已登录），未登录先 401 不泄露路由存在性
- 17. D07-17 跨租户统计不串：ledger 按租户过滤、overview 与各租户 stats 对账一致
- 18. D07-18 挂起租户在 /tenants 与 overview 状态字段准确，筛选与 C 端联动一致
- 19. D07-19 /ops 页面加载 200、资源完整、登录后渲染 3 家租户且无 pageerror
- 20. D07-20 重复挂起/恢复租户幂等返回 200，不产生重复订阅或账本副作用

## D08 (dim-08-studio-tenant.test.js)
- 1. D08-01 商家正确手机号密码登录成功并返回 studio token 与当前租户
- 2. D08-02 错误密码与不存在手机号均返回 401 且提示一致（不泄露账号是否存在）
- 3. D08-03 /studio/me 返回当前商家、角色与租户列表（Bearer 与 Cookie 双通道均可）
- 4. D08-18 未登录访问商家工作台受保护接口一律 401 人话
- 5. D08-17 登出后原 token 立即失效且清除 studio Cookie
- 6. D08-04 商品列表只返回本租户商品，不混入其它租户数据
- 7. D08-05 跨租户商品读写删一律 404（PATCH / SKU / DELETE 均绑定 tenant_id）
- 8. D08-06 创建商品后商家列表与 C 端展厅均可见
- 9. D08-07 上下架切换生效：下架后 C 端列表与详情不可见，重新上架恢复
- 10. D08-08 删除商品后商家列表消失、C 端详情 404，重复删除返回 404
- 11. D08-09 导购（guide）角色删除商品 403，且查看商品时被剥离批发价/成本价
- 12. D08-10 线索列表与状态流转（new → contacted → visited）且跨租户改线索 404
- 13. D08-11 线索认领后进入 mine，超时未跟进可回收至公海并累计回收次数
- 14. D08-12 形象列表只含本租户形象，PATCH 更新可持久化，跨租户改形象 404
- 15. D08-13 dashboard 统计字段完整且与商品/线索实时列表一致
- 16. D08-14 商家设置更新后持久化到 /me 与 C 端展厅，且脱敏不泄露展厅口令
- 17. D08-15 网络概览字段完整：工厂可见下游门店与邀请码，且不含下游顾客手机号等 PII
- 18. D08-16 路径穿越防护：静态/上传路径不泄露源码，商品主图拒绝穿越与跨租户上传路径
- 19. D08-19 非法输入返回 400 中文人话且不泄露堆栈/英文内部错误
- 20. D08-20 /studio 商家工作台页面加载 200，未登录展示登录壳且无 pageerror

## D09 (dim-09-tryon-async.test.js)
- 1. D09-01 提交试摆任务返回 201、jobId 与 queued 状态
- 2. D09-02 任务查询返回完整状态字段并在完成后落终态
- 3. D09-03 SSE 事件流收到四阶段进度事件并以 completed 结束
- 4. D09-04 无上游生图 key 时诚实降级 preview_fallback 而非假装真合成
- 5. D09-05 降级后全额退还预扣配额（subscriptions.quota_tryon_used 不变）
- 6. D09-06 同 cache_key 二次提交命中缓存 cacheHit=true 且不重复扣额
- 7. D09-07 试摆任务列表按租户隔离（他店看不到本店任务）
- 8. D09-08 跨租户查询试摆任务与 SSE 事件均返回 404
- 9. D09-09 匿名试摆每日限额 3 次，第 4 次返回 429 并引导登录
- 10. D09-10 试摆历史按手机号可查：本人可查全量、他人 403、游客仅见脱敏号
- 11. D09-11 试摆结果图含 GB 45438-2025 AIGC 隐式溯源元数据
- 12. D09-12 缺少 productId 返回 400 人话提示
- 13. D09-13 不存在的商品或跨租户商品返回 404
- 14. D09-14 门店试摆配额用尽时返回 429 人话提示
- 15. D09-15 edge inference task 创建返回 201、traceId 并落库
- 16. D09-16 edge inference task PATCH 同步终态，终态后重复同步 409
- 17. D09-17 edge inference task 跨租户 PATCH 404 且列表不串租户
- 18. D09-18 edge inference task 列表支持 limit/offset 分页且无重叠
- 19. D09-19 上传房间图校验文件类型与大小（非图片 400、超 15MB 413、合法图片 201）
- 20. D09-20 并发重复提交同参数任务去重：复用/缓存且不重复扣配额

## D10 (dim-10-resilience.test.js)
- 1. D10-01 非法 JSON body 返回 400 JSON 人话（不是 500 / HTML）
- 2. D10-02 超过 10MB 的请求体返回 413 JSON 人话且不泄露堆栈
- 3. D10-03 未知 /api 路由返回 404 JSON 而不是 HTML/500
- 4. D10-04 未知非 api 页面返回 404 且服务不崩
- 5. D10-05 空 message 聊天返回 400 人话（空串与纯空格）
- 6. D10-06 不存在的租户 slug 快速返回 404 人话
- 7. D10-07 message 传数组/对象等错误类型返回 400 人话且不崩
- 8. D10-08 重复提交同一订单（同手机号+同商品+同内容）幂等不重复落单
- 9. D10-09 重复提交同一预约幂等不重复且不崩
- 10. D10-10 并发 5 个 chat/stream 全部完整返回且互不串线
- 11. D10-11 构造非法参数请求后服务仍健康返回 200（异常兜底）
- 12. D10-12 各类错误响应不泄露堆栈或服务器内部路径
- 13. D10-13 触发限流返回 429 且带人话与 Retry 信息
- 14. D10-14 超长 query / 超长 header 不崩且服务继续可用
- 15. D10-15 空 body 的 POST 返回 400 人话（订单/聊天/预约）
- 16. D10-16 错误 Content-Type（text/plain）容错返回 400 人话而不是 500
- 17. D10-17 无效 token 返回 401 人话而不是 500
- 18. D10-18 同一 session 并发请求不互相污染（租户隔离）
- 19. D10-19 静态文件路径穿越（/..%2f）被拦，正常图片仍可访问
- 20. D10-20 异常请求风暴后进程仍存活，/api/products 依然 200

