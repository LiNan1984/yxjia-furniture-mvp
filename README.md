# 银杏家具 · 多租户家具 AI 导购平台（`yxjia-mvp`）

> 从陕西柞水「银杏家具」单店 MVP 演进为**「任意家具厂家可 30 秒自助入驻、3 分钟打造专属双轨品牌 AI 导购形象、支持上游源头厂一键授权下游百店加价换肤」的多租户家具 AI 导购平台**，同时 100% 向下兼容既有银杏主站与阿杏导购入口。

---

## 一、我在哪体验？（线上地址 + 本地一键启动）

### 1. 线上公开体验（推荐直接点开）

线上服务已部署于 **`https://yxjia.harness-agent.app`**：

| 体验场景 | 线上直达入口 | 账号 / 口令 / 体验亮点 |
|---|---|---|
| **C 端白标展厅（亲民县城体验店）** | https://yxjia.harness-agent.app/s/yinxing | 免登录 · 暖绘本 IP「阿杏」· 已认领佛山慕野 1.85× 换肤款（C 端零原厂名与底价泄露）、异步客厅试摆、卷帘对比、领小样/防呆选配确认单 |
| **C 端白标展厅（高定去萌源头厂）** | https://yxjia.harness-agent.app/s/longjiang-muye | 私密新品馆口令 **`8899`** · 高定主理人肖像「林主编」+ 招商经理「陈经理」· L0 盲态保密价 · 动态防盗水印 |
| **C 端白标展厅（东方器物实木厂）** | https://yxjia.harness-agent.app/s/nankang-songhe | 免登录 · 实木大匠「鲁大匠」+ 售后量尺管家「阿明」 |
| **B 端商家工作台 & IP 形象工坊** | https://yxjia.harness-agent.app/studio/ | 支持**顶部一键切换 3 家示范店**，或点击「30 秒自助开厂/开店」注册全新租户：<br>• 银杏店：`13359140982` / `123456`<br>• 佛山慕野厂：`13900008888` / `123456`（邀请码 `MUYE2026`）<br>• 南康松鹤厂：`13900006666` / `123456`（邀请码 `SONGHE2026`） |
| **公域找厂广场** | https://yxjia.harness-agent.app/mall/ | 按产业带筛选认证源头厂 + AI 找厂 Top 3 匹配（与 `/s/:slug` 私域单向隔离） |
| **平台超管运营后台** | https://yxjia.harness-agent.app/ops/ | 演示超管：`13800000001` / `ops123456`（登录页支持一键填入） |
| **既有兼容入口** | https://yxjia.harness-agent.app/<br>https://yxjia.harness-agent.app/axing | 银杏家具老主站与阿杏 AI 助手兼容入口 |

---

### 2. 本地 30 秒体验（零外部数据库依赖）

环境要求：**Node.js ≥ 22**（内置 `node:sqlite`，开箱即用）。

```bash
git clone https://github.com/LiNan1984/yxjia-furniture-mvp.git
cd yxjia-furniture-mvp
npm install
npm start
```

启动后默认监听 **`http://127.0.0.1:3000`**（自动初始化 `data/platform.sqlite` 与 3 家示范租户）：
- 商家工作台：<http://127.0.0.1:3000/studio>
- 银杏独立展厅：<http://127.0.0.1:3000/s/yinxing>
- 佛山慕野展厅：<http://127.0.0.1:3000/s/longjiang-muye>（私密馆口令 `8899`）
- 南康松鹤展厅：<http://127.0.0.1:3000/s/nankang-songhe>
- 公域找厂广场：<http://127.0.0.1:3000/mall>
- 平台超管后台：<http://127.0.0.1:3000/ops>

---

## 二、核心能力全景

1. **C 端白标独立展厅 (`/s/:slug`)**：
   - HSL 防丑动态色板、双轨多态品牌 IP（亲民萌系 / 高定去萌主理人肖像 / 东方器物大匠）、100% 私域隔离（零 `/mall` 倒流）。
   - 异步客厅 AI 试摆（含卷帘对比、AI 尺寸提示、GB 45438-2025 显/隐式标识、内容寻址缓存）、家庭群投票长图、领小样 / 视频看车间 / 贵妃位防呆选配确认单。
   - 多 SKU 规格矩阵联动算价、L0 保密价与私密新品馆口令解锁、服务端分页检索（支撑 300–2000 SKU 大厂）、《个保法》上传单独同意与一键物理删除房间照。
2. **B 端手机优先工作台 (`/studio`)**：
   - **30 秒自助开厂/开店**：含 `#FF0000` 实时美学防丑钳位预览。
   - **4 通道极速上新 & AI 棚拍重生**：支持连选多图（可选一键抠除车间杂物变影棚主图）、微信合并转发拆解、CSV/表格批量导入、单款多 SKU 矩阵精细编辑。
   - **3 分钟 5 步品牌 IP 形象工坊**：生成主立绘 + 6 态情绪动作包 + 6 方言音色，支持真人肖像/声纹本人 10 秒授权留痕。
   - **厂带百店一键加价换肤网络**：上游发邀请码 + 脱敏爆款试摆热度榜；下游 3 秒认领换肤、一键同步上游新增爆款、调整默认加价倍率（C 端彻底抹除原厂名与批发底价）。
   - **语音管店 Agent**：支持微信内置浏览器方言录音转写兜底 + 红色边界 Diff 安全确认卡 + 高危丢零降幅预警 + 30 秒原子撤销。
   - **防丢单与经营留存**：老板每日 08:30 微信经营早报、10 分钟试摆线索超时回流公海、导购离职一键资产交接（瞬时吊销原会话）。
3. **平台超管运营后台 (`/ops`)**：
   - 5 项实时经营与算力毛利 KPI、入驻审核/挂起/恢复、年付套餐切换、`+200` 算力加油包充值、`usage_ledger` 计费账本审计与 CSV 导出、外观专利避风港 24h 一键下架台与 90 天过期房间照清理。

---

## 三、技术栈与测试门禁

- **后端**：Node 22 + Express 4 + 原生 `node:sqlite` WAL（23 张表），附带生产级 [PostgreSQL 16 + pgvector + RLS DDL](file:///Users/linan/Desktop/aicode/peilian/yxjia-mvp/src/platform/db/schema.postgres.sql) 与 [SQLite → PG16 迁移工具](file:///Users/linan/Desktop/aicode/peilian/yxjia-mvp/src/platform/db/migrate-sqlite-to-pg.mjs)。
- **AI 能力**：StepFun Step Plan（`step-5` 双协议 + `stepaudio-2.5-asr` 方言语音转写 + StepAudio 3 Realtime）、火山方舟 Seedream / 阿里百炼（国内合规生图路由）。
- **前端**：零前端框架（原生 ES Module + CSS 变量主题 + Three.js 本地 vendor）。

```bash
# 1. 全仓语法门禁
find src miniapp scripts tests/golden-100-eval.mjs -type f \( -name '*.js' -o -name '*.mjs' \) -not -path '*/vendor/*' -print0 | xargs -0 -n1 node --check

# 2. Golden 100 黄金测试集（100 条真实痛点，3.8s）
node tests/golden-100-eval.mjs

# 3. 多租户 + P1/P2 全链路 Playwright 套件（务必 --workers=1）
./node_modules/.bin/playwright test tests/p1-p2-features.test.js tests/golden-100.test.js tests/phase0-fixes.test.js tests/platform-e2e.test.js --workers=1 --reporter=line
```

---

## 四、配套文档

- 工程交接与架构总览：[docs/HANDOFF-20261208-多租户平台与黄金百测迭代.md](file:///Users/linan/Desktop/aicode/peilian/yxjia-mvp/docs/HANDOFF-20261208-多租户平台与黄金百测迭代.md)
- 市场与产品蓝图：[docs/市场调研与多租户平台化迭代蓝图.md](file:///Users/linan/Desktop/aicode/peilian/yxjia-mvp/docs/市场调研与多租户平台化迭代蓝图.md)
- 长期战略调研（2027–2029）：[docs/长期演进与护城河战略调研-2027-2029.md](file:///Users/linan/Desktop/aicode/peilian/yxjia-mvp/docs/长期演进与护城河战略调研-2027-2029.md)
- 单店原生技术细节：[CLAUDE.md](file:///Users/linan/Desktop/aicode/peilian/yxjia-mvp/CLAUDE.md)
