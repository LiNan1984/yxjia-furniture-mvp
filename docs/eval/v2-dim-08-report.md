# V2 维度 08 报告：语义化缓存命名与一致性治理（Team 08）

## 1. 执行摘要

- **测试文件**：`tests/eval/v2-dim-08-semantic-cache.test.js`（恰好 **20** 条 Playwright 用例，`V2-D08-01` ~ `V2-D08-20`）
- **运行环境**：独立端口 `3577` + `assertPortFree(3577)` 守卫 + `os.tmpdir()` 独立临时 SQLite + 离线确定性环境变量（`CHAT_GUIDE_FAKE_MODEL=1`，清空全部外部 API Key）
- **运行命令**：
  ```bash
  PW_NO_WEBSERVER=1 ./node_modules/.bin/playwright test tests/eval/v2-dim-08-semantic-cache.test.js --workers=1 --reporter=line
  ```
- **最终结果**：**20/20 passed（2.0s）**
- **源码改动**：无（共享文件与 `semantic-cache.js` 均保持只读，发现的真实一致性/口径瑕疵见第 3 节精确 `file:line` 与补丁建议）

> 注：首轮运行有 4 条失败，均为测试脚本自身预期偏差：① `POST /api/studio/products` 按 REST 规范返回 `201` 而非 `200`（级联影响 D08-10/11/12）；② 失败触发 Playwright 重启新 Worker/空库后，D08-20 未自热试摆数据。修正测试断言与 D08-20 自包含初始化后重跑 `20/20 passed`。

## 2. 20 条用例清单与覆盖矩阵

| 用例 | 标题 | 核心验证点 | 结果 |
|---|---|---|---|
| V2-D08-01 | 六域 `buildSemanticCacheKey` 严格满足语义命名规范与注册表完整 | `chat_faq` / `catalog` / `prompt_prefix` / `tryon` / `model_weights` / `textures` 全部符合 `yxjia:v2:<domain>:<tenant>:<entity>:<variant>:<prefix>_<hash12>`；非法域回落；注册表完整 | PASS |
| V2-D08-02 | `isValidSemanticCacheKey` 拒绝纯 64 位 SHA-256 盲哈希与非法前缀并阻断读写 | 拒绝大小写 64 位盲哈希、`yxjia:v1`、非法域、大写段、错误 digest 长度等；`getSemanticCache` 返 `INVALID_KEY_FORMAT`，`setSemanticCache` 返 `false` | PASS |
| V2-D08-03 | `parseSemanticCacheKey` 精准拆解各语义段且 `normalizeQueryForCache` 消除标点差异 | 含连字符租户名 `longjiang-muye` 在内的 6 域拆解；中英文标点/空白/全角空格/大小写规范化 | PASS |
| V2-D08-04 | 试摆任务落库 `tryon_jobs.cache_key` 为语义键而非 64 位盲哈希 | `POST /api/t/yinxing/tryon/jobs` 轮询完成，接口与 SQLite 落库均为 `yxjia:v2:tryon:yinxing:...:rm_<hash12>` | PASS |
| V2-D08-05 | 试摆二次同参提交命中语义缓存：`cacheHit=true` 且零成本同键落库 | 二次提交 `cacheHit: true`、`status: 'completed'`、`costMicroCny: 0`、SQLite `cache_hit = 1` 且 `cache_key` 与首次一致 | PASS |
| V2-D08-06 | 试摆兼容旧 64 位盲哈希回退命中，且新记录自动升级为语义键 | 注入历史 64 位 SHA-256 完成任务后同参请求命中 `resultImageUrl`，新建命中记录自动升级为 `yxjia:v2:tryon:yinxing:...`（finally 清理注入行） | PASS |
| V2-D08-07 | 对话 L0 缓存首次 miss 写库，标点差异二次/三次 hit 且 `hit_count`/`saved_cost_micro` 累加 | 第 1 次 miss 落库（`hit_count=0, saved=15`）；第 2 次去问号 hit（`L0_CACHE, hit_count=1, saved=15`）；第 3 次加空白叹号 hit（`hit_count=2, saved=30`） | PASS |
| V2-D08-08 | 对话 SSE 流式命中 L0 语义缓存且多轮 `history` 不进入 L0 缓存 | `/chat/stream` 首次 miss + 返回 `promptPrefixKey`，二次标点差异流式 `delta` + `done.metrics.cacheHit=true`；多轮 `history` `cacheKey=null` | PASS |
| V2-D08-09 | `GET /api/t/yinxing/products` 首次 `cacheHit=false` 二次 `cacheHit=true` 且落库语义键 | `yxjia:v2:catalog:yinxing:sofa:l0p_pub_o0_l10:c_<hash12>`、`ttl_sec=600`、二次命中 `hit_count=1` | PASS |
| V2-D08-10 | 商家 `POST /api/studio/products` 精准失效 `yinxing` 的 `catalog` & `chat_faq` | 不影响 `yinxing` 的 `prompt_prefix`，不影响 `longjiang-muye` 的 `catalog` & `chat_faq` | PASS |
| V2-D08-11 | 商家 `PATCH /api/studio/products/:id` 精准失效 `yinxing` 的 `catalog` & `chat_faq` | `yinxing` 失效回源，`longjiang-muye` 保持 `cacheHit: true` | PASS |
| V2-D08-12 | 商家 `DELETE /api/studio/products/:id` 精准失效 `yinxing` 的 `catalog` & `chat_faq` | `yinxing` 失效回源，`longjiang-muye` 保持 `cacheHit: true` | PASS |
| V2-D08-13 | 跨租户读同一缓存键返回 `TENANT_MISMATCH` 且不递增 `hit_count` | `t_longjiang_muye` 读 `t_yinxing` 键被拒且 `hit_count` 保持 0；本租户正常命中 | PASS |
| V2-D08-14 | 不同 `priceMode` / `leadUnlocked` / `passcodeUnlocked` 与租户的键绝不碰撞 | 5 种权限组合两两唯一；同问跨租户键唯一；HTTP 侧 `yinxing` / `longjiang-muye` 目录键隔离 | PASS |
| V2-D08-15 | TTL 过期自动删除并返回 `EXPIRED`，坏 JSON 返 `CORRUPT_JSON`，超长值拒写 | `getSemanticCache` 物理删过期项；`listSemanticCacheEntries` 自动清扫过期项；>200KB 与空 `tenantId` 拒写 | PASS |
| V2-D08-16 | `ModelCacheManager.MODELS`/`SEMANTIC_NAMES` 与 `furniture.js` 纹理缓存命名回归 | `MODELS()` 不抛 `ReferenceError` 且返防御性拷贝；`SEMANTIC_NAMES()` 返 v2 语义名；`FABRIC_TEXTURE_CACHE_NAME === 'yxjia-3d-fabric-textures-v2'` 并与注册表对齐 | PASS |
| V2-D08-17 | Ops 缓存治理 API 严格鉴权：未登录与商家 token 均返回 401 | `GET /api/ops/caches` 与 `POST /api/ops/caches/purge` 对未登录、studio token、非法 token 均返 401 | PASS |
| V2-D08-18 | `GET /api/ops/caches` 返回 `entries` / `summary` / `descriptors`（含 6 域注册表与筛选） | 全量及 `?domain=` / `?tenantSlug=` 组合筛选，所有 `cacheKey` 均合法 | PASS |
| V2-D08-19 | `POST /api/ops/caches/purge` 支持按 `cacheKey` / `domain` / `tenantSlug` 精准清理并写入 `audit_logs` | 4 次精准清理结果精确；`audit_logs` 记录 `action=ops.cache.purge`、`actor_role=ops_admin`、`target_type=response_cache` | PASS |
| V2-D08-20 | `src/` 下无新增纯盲哈希缓存命名违规且 DB 活跃缓存键 100% 合法 | 扫描 `src/`（排除 `vendor`/`node_modules`/`*.min.js`）无违规硬编码、核心链路全部接入 `semantic-cache.js`、全库活跃键合法 | PASS |

## 3. 真实发现与补丁建议（共享文件仅汇报，未擅自修改）

1. **商品换图/棚拍重生/批量建库/联营选品缺少缓存失效调用**（共享文件 `src/platform/routes/studio.js`）
   - `src/platform/routes/studio.js:1959-1963`（`POST /products/:id/studio-reshoot`）：`applyAsCover=true` 更新了 `cover_image` / `gallery_json`，未调用 `invalidateTenantCache(req.tenant.slug, ['catalog', 'chat_faq'])`。
   - `src/platform/routes/studio.js:2038-2042`（`POST /products/:id/image`）：更新 `cover_image` / `gallery_json` 后未调用 `invalidateTenantCache(req.tenant.slug, ['catalog', 'chat_faq'])`。
   - `src/platform/routes/studio.js:2049`（`POST /products/batch-ingest`）及 `store_catalog_listings` 变更点（`2889` / `2896` / `3130` / `3195` / `3263`）：若 `status='on_sale'` 或 `is_visible` 变化，未触发 `invalidateTenantCache`，公开目录缓存最长可能陈旧 600s。
   - **补丁建议**：在以上各 `UPDATE`/`INSERT` 成功后追加 `invalidateTenantCache(req.tenant.slug, ['catalog', 'chat_faq']);`（与第 `1718`、`1874`、`1908`、`1982` 行保持一致）。

2. **`saved_cost_micro` 首写基线导致 0 命中虚高与第 1 次命中无增量**（`src/platform/services/semantic-cache.js:174-184, 235`）
   - 现状：`setSemanticCache` 在 `hit_count = 0` 时直接将 `estimatedSaveMicro`（如 `15`）写入 `saved_cost_micro`；因此未命中过的条目在 `summary.totalSavedMicro` 中已计入 1 次节省，且第 1 次命中（`row.hit_count === 0`）时 `addSave = 0`，`saved_cost_micro` 保持 `15` 不变，直到第 2 次命中才从 `15` 增至 `30`。
   - **补丁建议**：为 `response_cache_entries` 增加 `unit_save_micro INTEGER NOT NULL DEFAULT 0` 列；写入时 `saved_cost_micro = 0, unit_save_micro = estimatedSaveMicro`，命中时 `saved_cost_micro = saved_cost_micro + unit_save_micro`。因涉及表结构变更且可能影响并行 Team 07 统计口径，本次未直接改动。

3. **`isValidSemanticCacheKey` 未强校验域与短前缀一一对应**（`src/platform/services/semantic-cache.js:44`）
   - 现状：`SEMANTIC_KEY_RE` 尾段为 `[a-z]{1,4}_[a-f0-9]{12}`，例如 `yxjia:v2:chat_faq:yinxing:sofa:pub:rm_0123456789ab` 也会通过校验（`chat_faq` 预期为 `q_`）。
   - **补丁建议**：在 `isValidSemanticCacheKey` 中提取 `domain` 与短前缀后校验 `prefix === DOMAIN_SHORT_PREFIX[domain]`。

4. **`enqueueTryonJob` 缓存命中返回值漏返 `cacheKey`**（`src/platform/services/tryon-router.js:1070-1085`）
   - 现状：去重分支（第 `1004` 行）返回了 `cacheKey`，但 `if (cached)` 命中分支未返回 `cacheKey`（调用方目前靠 `getTryonJob(result.jobId).cacheKey` 读取）。
   - **补丁建议**：在第 `1070` 行命中返回对象中补上 `cacheKey,`。

5. **登录态客户命中匿名目录缓存时水印手机号为空**（`src/platform/routes/tenant-public.js:1919-1922, 2011-2018`）
   - 现状：匿名请求写入目录缓存时 `watermark.viewerPhone === ''`；已登录客户不会写缓存（避免泄漏他人手机号，安全性正确），但会读到匿名缓存，导致 `watermark` 中缺少当前登录用户手机号。
   - **补丁建议**：开启 `privacyConfig.watermarkEnabled` 且 `req.customerSession?.phone` 存在时，命中缓存后按当前会话动态重算 `watermark` 字段再返回。

## 4. 合规确认

- 未修改任何共享业务文件、未引入新依赖、未修改种子数据、未执行其他维度测试、未执行 `git commit`。
- `src/` 全目录扫描（跳过 `vendor/`、`node_modules/`、`*.min.js`）未发现新增纯盲哈希或无意义缓存命名违规；仅 `model-cache-manager.js` 为兼容 `@huggingface/diffusers` 底层库保留 `safetensors-cache-v1` / `gguf-cache-v1` / `resource-cache-v1`，并已通过 `SEMANTIC_NAMES()` 暴露 v2 语义别名。
