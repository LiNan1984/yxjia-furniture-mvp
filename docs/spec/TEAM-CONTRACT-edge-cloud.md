# 端云协同 Furniture Agent · Agent Team 契约
> 分支：feat/edge-cloud-golden-tests
> 基线：main @ e5e7359

## 铁律（不可违反）
1. **零回归**：main 基线必须保持全绿
   - Golden-100: `node tests/golden-100-eval.mjs` 100/100 (端口 3542)
   - 主站 E2E: Playwright tests/e2e-customer-main-site.test.js 17/17 (端口 3517）
   - 阿杏套件：axing / axing-ui / axing-admin / axing-interaction / axing-journey 全部保持
   - 每次 Edit `src/server.js` 或核心模块后必须 `node --check src/server.js`
2. **不引前端框架**：纯原生 HTML/CSS/ESM + vendor 自托管
3. **两色调设计**：深咖 #3a2818 + 奶白 #faf6ef（SPEC§0.1）
4. **数据隔离**：SQLite 增量建表（CREATE TABLE IF NOT EXISTS)；不修改既有 21 表结构
5. **端口防撞**：新增 Playwright 测试必须用独立端口（分配见下），启动前 `assertPortFree`
6. **Feature Flag 一键回滚**：任何新端云能力必须挂到 `data/feature-flags.json` 开关，默认关闭
7. **授权硬红线**：商用默认仅启用 Bonsai(Apache-2.0) / Kandinsky ImageSR(MIT)；
   Qwen-Image 2.1/DreamLite/Ideogram/FLUX.3 Klein 生产默认禁用
8. **隐私底线**：local 模式零上传；降级云端必须用户显式二次授权并写 privacy_consent_logs
9. **GB 45438-2025 一致**：端侧生成图必须走 gb45438-browser.js 显式角标+PNG tEXt CRC32 隐式元数据
10. **诚实标签**：Track A/B/C 必须写 generation_track + honesty_badge；严禁通用文生图冒充真品试摆

## 端口分配（写新测试照此分配）
- 3517 = 主站 E2E（既有）
- 3542 = Golden-100（既有）
- 3543 / 3544 = 端云协同新测试（保留给黄金用例执行器）
- 3550 起：新测试自选，但必须 assertPortFree 守卫

## 工作流
1. 各 agent 完成指定任务后更新 task_state
2. 主会话（我）做集成与回归门禁
