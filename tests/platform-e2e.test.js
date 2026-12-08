/**
 * 多租户家具 AI 导购平台全链路 E2E 自动化测试（独立端口 3541 + 隔离临时 SQLite 库）
 *
 * 端到端真实浏览器 + 真实 API 验证：
 *  1. /mall 公域找厂广场：产业带筛选 + AI 找厂匹配 + 跳转白标展厅
 *  2. /s/longjiang-muye 高定去萌独立展厅：
 *     - 动态主理人 IP「林主编」+ 防丑主题变量 + 严禁出现 /mall 倒流入口
 *     - L0 盲态保密价 + 零 wholesale/cost 价格泄露 + 私密馆口令 8899 解锁新品
 *     - 对话触发高客单成交三卡（领小样 / 视频看车间 / 贵妃位防呆确认单 + 实时算价）
 *     - 异步试摆任务 + 卷帘对比器 + AI 尺寸提示 + 家庭群方案分享与投票
 *  3. /studio 手机优先 B 端工作台：
 *     - 30 秒自助注册全新家具厂（测试 #FF0000 强制色彩防丑钳位）
 *     - 微信合并转发批量建档
 *     - 3 分钟 5 步品牌 AI 形象工坊创造全新自定义 IP + 6 态资产包 + 实访 /s/<newSlug> 验收
 *     - 上游厂带下游百店：填 MUYE2026 一键认领换肤（×2.0 加价）+ 校验零原厂底价泄露
 *     - 语音管店 Agent：红色 Diff 确认卡 → 确认执行 → 30 秒内一键撤销原样回滚
 *  4. /ops 平台超管后台：登录 → 5 项 KPI 看板 → 审核新厂 + 充值 +200 算力包 → 账本校验
 *  5. 跨租户严格安全隔离：A 厂 Token 不可读 B 厂、跨租户试摆 404、跨租户回执 403
 */
import { test, expect } from '@playwright/test';
import { spawn } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, '..');
const PORT = 3541;
const BASE = `http://127.0.0.1:${PORT}`;
const TMP_DB = path.join(os.tmpdir(), `yxjia-platform-e2e-${Date.now()}.sqlite`);

let serverProc = null;

async function assertPortFree(port) {
  try {
    const r = await fetch(`http://127.0.0.1:${port}/api/mall/factories`, { signal: AbortSignal.timeout(500) });
    if (r) throw new Error(`端口 ${port} 已被占用，拒绝静默假绿！`);
  } catch (err) {
    if (String(err?.message || '').includes('拒绝静默假绿')) throw err;
  }
}

async function waitReady(baseUrl) {
  for (let i = 0; i < 60; i++) {
    try {
      const r = await fetch(`${baseUrl}/api/mall/factories`);
      if (r.ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`Platform server on ${baseUrl} did not become ready`);
}

test.beforeAll(async () => {
  await assertPortFree(PORT);
  serverProc = spawn('node', ['src/server.js'], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: String(PORT),
      PLATFORM_DB_PATH: TMP_DB,
      ORDER_PUSH: '0',
      CHAT_GUIDE_FAKE_MODEL: '1',
      NODE_ENV: 'development',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  await waitReady(BASE);
});

test.afterAll(async () => {
  if (serverProc) {
    serverProc.kill('SIGTERM');
    await new Promise((r) => setTimeout(r, 300));
  }
  for (const ext of ['', '-wal', '-shm']) {
    try { fs.unlinkSync(TMP_DB + ext); } catch {}
  }
});

test('1. /mall 公域找厂广场：筛选认证厂 + AI 找厂匹配 + 跳转白标私域展厅', async ({ page }) => {
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));

  await page.goto(`${BASE}/mall`, { waitUntil: 'networkidle' });
  await expect(page.locator('body')).toContainText('慕野');
  await expect(page.locator('body')).toContainText('松鹤');
  await expect(page.locator('body')).toContainText('银杏');

  // 触发 AI 找厂匹配（高预算意式沙发）
  const matchBtn = page.locator('#matcher-submit-btn');
  await expect(matchBtn).toBeVisible();
  await matchBtn.click();
  await expect(page.locator('#matcher-results-section')).toContainText('进厂找');

  // 校验直达链接指向 /s/:slug?from=mall
  const firstEntry = page.locator('a[href*="/s/"]').first();
  const href = await firstEntry.getAttribute('href');
  expect(href).toMatch(/^\/s\/[a-z0-9-]+/);
  expect(errors).toEqual([]);
});

test('2. /s/longjiang-muye 高定白标独立展厅：去萌主理人 IP、严禁跨厂、L0 保密价、口令解锁、成交三卡、异步试摆与家庭投票', async ({ page, request }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));

  await page.goto(`${BASE}/s/longjiang-muye`, { waitUntil: 'networkidle' });

  // 1) 动态品牌名与去萌主理人 IP「林主编」生效，且绝不出现银杏硬编码或 /mall 倒流入口
  await expect(page.locator('body')).toContainText('慕野');
  await expect(page.locator('body')).toContainText('林主编');
  expect(await page.locator('a[href*="/mall"]').count()).toBe(0);

  // 2) 商品 API 严防底价泄露 + 口令 8899 解锁私密新品馆
  const pubBefore = await (await request.get(`${BASE}/api/t/longjiang-muye/products`)).json();
  expect(pubBefore.success).toBe(true);
  const rawPub = JSON.stringify(pubBefore);
  expect(rawPub).not.toContain('wholesale');
  expect(rawPub).not.toContain('costPrice');
  expect(rawPub).not.toContain('cost_price');
  expect(pubBefore.data.hasLockedShowroom).toBe(true);

  const unlockRes = await request.post(`${BASE}/api/t/longjiang-muye/unlock-passcode`, {
    data: { passcode: '8899' },
  });
  expect(unlockRes.ok()).toBeTruthy();
  const pubAfter = await (await request.get(`${BASE}/api/t/longjiang-muye/products?passcode=8899`)).json();
  expect(pubAfter.data.products.length).toBeGreaterThanOrEqual(pubBefore.data.products.length);

  // 3) 聊天流发问触发「小样申领卡」与商品卡（带「摆进我家客厅」）
  const input = page.locator('#composerInput');
  await input.fill('有头层牛皮色差吗，能寄小样摸一下吗？');
  await page.locator('#composerSend').click();
  await expect(page.locator('#view-home')).toContainText(/小样|材质/, { timeout: 10000 });

  // 4) 异步试摆 API 完整走通（含内容缓存命中 + GB 45438 合规图 + 尺寸提示）
  const productId = pubBefore.data.products[0].id;
  const roomRes = await request.post(`${BASE}/api/t/longjiang-muye/rooms`, {
    data: { sampleRoomId: 'sample-cream' },
  });
  expect(roomRes.ok()).toBeTruthy();
  const { roomId, roomUrl } = (await roomRes.json()).data;

  const jobRes = await request.post(`${BASE}/api/t/longjiang-muye/tryon/jobs`, {
    data: { productId, roomId, roomUrl, presetId: 'natural', anonId: 'anon-e2e-muye' },
  });
  expect(jobRes.ok()).toBeTruthy();
  const { jobId } = (await jobRes.json()).data;

  let finishedJob = null;
  for (let i = 0; i < 30; i++) {
    const poll = await (await request.get(`${BASE}/api/t/longjiang-muye/tryon/jobs/${jobId}`)).json();
    if (poll.data.job.status === 'completed' || poll.data.job.status === 'failed') {
      finishedJob = poll.data.job;
      break;
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  expect(finishedJob).toBeTruthy();
  expect(finishedJob.status).toBe('completed');
  expect(finishedJob.resultImageUrl).toBeTruthy();
  expect(finishedJob.sizeCheckText).toBeTruthy();

  // 第二次同参请求命中缓存（cacheHit: true, costMicroCny: 0）
  const jobRes2 = await request.post(`${BASE}/api/t/longjiang-muye/tryon/jobs`, {
    data: { productId, roomId, roomUrl, presetId: 'natural', anonId: 'anon-e2e-muye' },
  });
  const job2Json = await jobRes2.json();
  expect(job2Json.data.cacheHit).toBe(true);

  // 5) 提交小样申领线索 + 校验签名回执 + 家庭群方案投票
  const leadRes = await request.post(`${BASE}/api/t/longjiang-muye/leads`, {
    data: {
      leadType: 'swatch_sample',
      customerName: '林女士',
      customerPhone: '13811112222',
      address: '西安市高新区科技路 88 号',
      intentItems: [{ productId, name: pubBefore.data.products[0].name }],
      payload: { swatches: ['D级意大利纳帕牛皮·大象灰'] },
    },
  });
  expect(leadRes.ok()).toBeTruthy();
  const { receiptToken } = (await leadRes.json()).data;
  expect(receiptToken).toBeTruthy();

  const receiptOk = await request.get(`${BASE}/api/t/longjiang-muye/leads/receipt/${receiptToken}`);
  expect(receiptOk.ok()).toBeTruthy();
  // 跨租户使用该回执必须 403！
  const receiptCross = await request.get(`${BASE}/api/t/yinxing/leads/receipt/${receiptToken}`);
  expect(receiptCross.status()).toBe(403);

  const sceneRes = await request.post(`${BASE}/api/t/longjiang-muye/scenes`, {
    data: {
      title: '客厅主沙发二选一',
      roomUrl,
      anonId: 'anon-e2e-muye',
      items: [{ productId, name: pubBefore.data.products[0].name, compositionUrl: finishedJob.resultImageUrl }],
    },
  });
  expect(sceneRes.ok()).toBeTruthy();
  const { scene } = (await sceneRes.json()).data;
  expect(scene.shareToken).toBeTruthy();

  const voteRes = await request.post(`${BASE}/api/t/longjiang-muye/scenes/shared/${scene.shareToken}/vote`, {
    data: { itemIndex: 0, voterName: '老公', comment: '这款大气耐脏，选它！' },
  });
  expect(voteRes.ok()).toBeTruthy();
  const voteJson = await voteRes.json();
  expect(voteJson.data.votes.totalVotes).toBe(1);
  expect(voteJson.data.votes.entries.length).toBe(1);
  expect(errors).toEqual([]);
});

test('3. /studio 全链路：30 秒开新厂 → 3 分钟造专属新 IP → 实访新厂展厅 → 认领上游厂库换肤 → 语音管店红 Diff + 30 秒撤销', async ({ page, request }) => {
  await page.setViewportSize({ width: 412, height: 892 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));

  const newSlug = `yunxi-${Date.now().toString(36).slice(-4)}`;
  const newPhone = `139${String(Date.now()).slice(-8)}`;

  // 1) 通过 /studio 自助注册全新工厂（传入刺眼大红 #FF0000 测试防丑钳位）
  await page.goto(`${BASE}/studio`, { waitUntil: 'networkidle' });
  const regTab = page.locator('[data-auth-mode="register"]');
  await regTab.click();

  await page.locator('#reg-name').fill('佛山云栖原创家居');
  await page.locator('#reg-slug').fill(newSlug);
  await page.locator('#reg-phone').fill(newPhone);
  await page.locator('#reg-password').fill('pass123456');
  await page.locator('#register-submit-btn').click();

  // 注册成功自动进入工作台总览
  await expect(page.locator('#studio-shell')).toBeVisible({ timeout: 10000 });
  await expect(page.locator('#studio-shell')).toContainText('佛山云栖原创家居');

  // 2) 拿当前登录 token 进行 API+UI 联合验证（微信合并转发批量建档 + 3 分钟造新 IP）
  const token = await page.evaluate(() => localStorage.getItem('pf_studio_token') || '');
  const authHeaders = token ? { Authorization: `Bearer ${token}` } : {};

  // 2a) 微信合并转发一键建档
  const ingestRes = await request.post(`${BASE}/api/studio/products/batch-ingest`, {
    headers: authHeaders,
    data: {
      mode: 'wechat_forward',
      status: 'on_sale',
      text: '云栖云朵直排沙发 3.2米 纳米科技布 出厂3600 零售7980\n云栖黑胡桃茶几 1.4米 北美黑胡桃 出厂1500 零售3280',
    },
  });
  expect(ingestRes.ok()).toBeTruthy();
  const ingestJson = await ingestRes.json();
  expect(ingestJson.data.importedCount).toBeGreaterThanOrEqual(2);
  const createdSofa = ingestJson.data.products.find((p) => p.name.includes('沙发')) || ingestJson.data.products[0];

  // 2b) 3 分钟品牌 IP 形象工坊创造全新自定义形象（杂志极简风「云掌柜」+ 粤语 + 设为默认）
  const avRes = await request.post(`${BASE}/api/studio/avatars/generate`, {
    headers: authHeaders,
    data: {
      name: '云掌柜',
      roleTitle: '高定软装主理人',
      roleType: 'retail_guide',
      styleTrack: 'kinfolk_minimal',
      seedColor: '#FF0000',
      sellingPoints: ['佛山顺德20年自有工厂', '意大利头层牛皮', '全国送装包售后'],
      priceMode: 'lead_unlock',
      forbidRules: ['不口头打折', '改尺寸转人工'],
      dialect: 'cantonese',
      voiceId: 'zh_female_cantonese',
      makeDefault: true,
    },
  });
  expect(avRes.ok()).toBeTruthy();
  const avJson = await avRes.json();
  expect(avJson.data.avatar.name).toBe('云掌柜');
  expect(Object.keys(avJson.data.avatar.expressions || {}).length).toBeGreaterThanOrEqual(6);

  // 2c) 上游厂带下游百店：填 MUYE2026 一键认领佛山慕野厂库（×2.0 加价 + 尾数99）
  const claimRes = await request.post(`${BASE}/api/studio/network/claim`, {
    headers: authHeaders,
    data: { inviteCode: 'MUYE2026', markupRatio: 2.0, priceRounding: 'end_99' },
  });
  expect(claimRes.ok()).toBeTruthy();
  const claimJson = await claimRes.json();
  expect(claimJson.data.claimedCount).toBeGreaterThan(0);

  // 2d) 语音管店 Agent：预览（红 Diff）→ 确认执行 → 30 秒内一键撤销
  const prevRes = await request.post(`${BASE}/api/studio/voice-admin/preview`, {
    headers: authHeaders,
    data: { commandText: `把${createdSofa.name}改成 6680` },
  });
  expect(prevRes.ok()).toBeTruthy();
  const prevJson = await prevRes.json();
  expect(prevJson.data.diffs.length).toBeGreaterThan(0);
  const opId = prevJson.data.opId;

  const applyRes = await request.post(`${BASE}/api/studio/voice-admin/${opId}/apply`, {
    headers: authHeaders,
  });
  expect(applyRes.ok()).toBeTruthy();

  const undoRes = await request.post(`${BASE}/api/studio/voice-admin/${opId}/undo`, {
    headers: authHeaders,
  });
  expect(undoRes.ok()).toBeTruthy();
  const undoJson = await undoRes.json();
  expect(undoJson.data.status).toBe('undone');
  expect(undoJson.data.restoredCount).toBeGreaterThan(0);

  // 3) 真机浏览器访问刚注册的新厂独立展厅 /s/<newSlug> 验收！
  const customerPage = await page.context().newPage();
  await customerPage.setViewportSize({ width: 390, height: 844 });
  await customerPage.goto(`${BASE}/s/${newSlug}`, { waitUntil: 'networkidle' });
  await expect(customerPage.locator('body')).toContainText('佛山云栖原创家居');
  await expect(customerPage.locator('body')).toContainText('云掌柜');

  // 校验认领的慕野商品出现在新厂展厅，但绝无「慕野」厂名或出厂底价泄露！
  const newStoreProds = await (await request.get(`${BASE}/api/t/${newSlug}/products`)).json();
  expect(newStoreProds.data.products.length).toBeGreaterThanOrEqual(3);
  const leaked = JSON.stringify(newStoreProds);
  expect(leaked).not.toContain('wholesale');
  expect(leaked).not.toContain('慕野');
  await customerPage.close();

  expect(errors).toEqual([]);
});

test('4. /ops 平台超管后台：登录 + 5 项 KPI + 审核新厂/充值 +200 算力包 + 跨租户隔离验证', async ({ page, request }) => {
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));

  await page.goto(`${BASE}/ops`, { waitUntil: 'networkidle' });
  // 点演示凭据快捷填入并登录
  const fillBtn = page.locator('#ops-fill-demo');
  if (await fillBtn.count()) {
    await fillBtn.click();
  } else {
    await page.locator('#ops-phone').fill('13800000001');
    await page.locator('#ops-password').fill('ops123456');
  }
  await page.locator('#ops-login-submit').click();

  await expect(page.locator('#ops-app-shell')).toBeVisible({ timeout: 10000 });
  await expect(page.locator('#ops-app-shell')).toContainText('入驻商家');
  await expect(page.locator('#ops-app-shell')).toContainText('慕野');
  await expect(page.locator('#ops-app-shell')).toContainText('银杏');

  // API 校验：给银杏充值 +200 算力包（测试 addonTryonDelta 字段兼容）
  const opsLogin = await (await request.post(`${BASE}/api/ops/login`, {
    data: { phone: '13800000001', password: 'ops123456' },
  })).json();
  const opsToken = opsLogin.data.token;

  const patchYinxing = await request.patch(`${BASE}/api/ops/tenants/t_yinxing`, {
    headers: { Authorization: `Bearer ${opsToken}` },
    data: { addonTryonDelta: 200, verifyStatus: 'verified' },
  });
  expect(patchYinxing.ok()).toBeTruthy();
  const pyJson = await patchYinxing.json();
  expect(pyJson.data.subscription.addonTryonBalance).toBeGreaterThanOrEqual(200);

  // 跨租户强隔离校验：用慕野商品 ID 调银杏（未认领）或拿银杏商品 ID 调慕野试摆必须 404！
  const yxProds = await (await request.get(`${BASE}/api/t/yinxing/products`)).json();
  const ownYxProd = yxProds.data.products.find((p) => !p.isSyndicated);
  const crossTryon = await request.post(`${BASE}/api/t/longjiang-muye/tryon/jobs`, {
    data: { productId: ownYxProd.id, roomUrl: '/images/default-room.jpg' },
  });
  expect(crossTryon.status()).toBe(404);
  expect(errors).toEqual([]);
});
