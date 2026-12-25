/**
 * D04 维度：用户长期体验与状态连续性（端口 3563）
 *
 * 覆盖：localStorage 租户隔离/刷新恢复、大字模式持久、首次/回访引导、
 * 订单/方案/预约/试摆历史按手机号找回、留资解锁 HMAC Cookie、隐私同意入库、
 * 登录登出/过期 token、订单幂等与多单完整、方案更新删除、跨租户隔离、手机号脱敏。
 */
import { test, expect } from '@playwright/test';
import { spawn } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { DatabaseSync } from 'node:sqlite';
import { assertPortFree } from './helpers/assert-port-free.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..', '..');
const PORT = 3563;
const BASE = `http://127.0.0.1:${PORT}`;

let serverProc = null;
let dbPath = '';
let yxProductId = '';
let yxProducts = [];

const serverLogs = [];

function waitReady(timeoutMs = 25000) {
  const started = Date.now();
  return (async () => {
    for (;;) {
      try {
        const r = await fetch(`${BASE}/api/products`);
        if (r.ok) return;
      } catch { /* not ready */ }
      if (Date.now() - started > timeoutMs) {
        throw new Error(`D04 server 未就绪；日志: ${serverLogs.slice(-8).join(' | ')}`);
      }
      await new Promise((r) => setTimeout(r, 200));
    }
  })();
}

function withDb(fn) {
  const db = new DatabaseSync(dbPath);
  try {
    db.exec('PRAGMA busy_timeout = 5000;');
    return fn(db);
  } finally {
    db.close();
  }
}

async function api(method, urlPath, { body, headers = {}, cookie } = {}) {
  const h = { ...headers };
  if (cookie) h.Cookie = cookie;
  if (body !== undefined && !h['Content-Type']) h['Content-Type'] = 'application/json';
  const res = await fetch(`${BASE}${urlPath}`, {
    method,
    headers: h,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  let json = null;
  try { json = await res.json(); } catch { /* non-json */ }
  return {
    status: res.status,
    ok: res.ok,
    json,
    setCookies: typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [],
    headers: res.headers,
  };
}

function findSetCookie(setCookies, name) {
  return setCookies.find((c) => c.startsWith(`${name}=`)) || '';
}

function cookiePair(line) {
  return line.split(';')[0];
}

async function loginCustomer(slug, phone) {
  const sc = await api('POST', `/api/t/${slug}/auth/send-code`, { body: { phone } });
  expect(sc.status).toBe(200);
  const code = sc.json.data.devCode;
  expect(code).toMatch(/^\d{6}$/);
  const lg = await api('POST', `/api/t/${slug}/auth/login`, { body: { phone, code } });
  expect(lg.status).toBe(200);
  const token = lg.json.data.token;
  expect(token).toBeTruthy();
  return { token, cookie: `pf_cust_session=${token}`, code };
}

test.beforeAll(async () => {
  await assertPortFree(PORT);
  dbPath = path.join(os.tmpdir(), `yxjia-dim04-${Date.now()}.sqlite`);
  serverProc = spawn(process.execPath, ['src/server.js'], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: String(PORT),
      PLATFORM_DB_PATH: dbPath,
      CHAT_GUIDE_FAKE_MODEL: '1',
      OPENAI_API_KEY: '',
      STEP_API_KEY: '',
      ARK_API_KEY: '',
      DASHSCOPE_API_KEY: '',
      TWO_FISH_API_KEY: '',
      NODE_ENV: '',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const collect = (chunk) => {
    for (const line of String(chunk).split('\n')) {
      if (line.trim()) serverLogs.push(line.trim());
      if (serverLogs.length > 200) serverLogs.shift();
    }
  };
  serverProc.stdout.on('data', collect);
  serverProc.stderr.on('data', collect);
  await waitReady();

  const prodRes = await api('GET', '/api/t/yinxing/products');
  expect(prodRes.status).toBe(200);
  yxProducts = prodRes.json.data.products;
  expect(yxProducts.length).toBeGreaterThan(0);
  yxProductId = yxProducts[0].id;
});

test.afterAll(async () => {
  if (serverProc && serverProc.exitCode === null) {
    serverProc.kill('SIGTERM');
    await new Promise((r) => setTimeout(r, 400));
  }
  for (const ext of ['', '-wal', '-shm']) {
    try { fs.unlinkSync(dbPath + ext); } catch { /* ignore */ }
  }
});

// ---------------------------------------------------------------------------
// 1. localStorage 状态按租户隔离
// ---------------------------------------------------------------------------
test('D04-01 localStorage 状态与匿名 ID 按租户隔离（yinxing 与 longjiang-muye 不串）', async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const page = await context.newPage();

  await page.goto(`${BASE}/s/yinxing`, { waitUntil: 'networkidle' });
  await page.evaluate(() => window.AXING.setState({ productId: 'p_yx_iso_1', phone: '13800130001' }));
  await page.evaluate(() => window.AXING.api.listTryonJobs());

  const yxState = await page.evaluate(() => JSON.parse(localStorage.getItem('tenant:yinxing:state-v2') || '{}'));
  expect(yxState.productId).toBe('p_yx_iso_1');
  expect(yxState.phone).toBe('13800130001');
  const yxAnon = await page.evaluate(() => localStorage.getItem('tenant:yinxing:anon-id'));
  expect(yxAnon).toMatch(/^ax-anon-/);
  expect(await page.evaluate(() => localStorage.getItem('axing-state-v1'))).toBeNull();

  await page.goto(`${BASE}/s/longjiang-muye`, { waitUntil: 'networkidle' });
  const ljState = await page.evaluate(() => window.AXING.state);
  expect(ljState.productId).toBeNull();
  expect(ljState.phone).toBe('');
  await page.evaluate(() => window.AXING.api.listTryonJobs());
  const ljAnon = await page.evaluate(() => localStorage.getItem('tenant:longjiang-muye:anon-id'));
  expect(ljAnon).toMatch(/^ax-anon-/);
  expect(ljAnon).not.toBe(yxAnon);
  // 回看：yinxing 的存储仍在，没有被跨租户覆盖
  const yxStill = await page.evaluate(() => JSON.parse(localStorage.getItem('tenant:yinxing:state-v2') || '{}'));
  expect(yxStill.phone).toBe('13800130001');

  await context.close();
});

// ---------------------------------------------------------------------------
// 2. 刷新后状态恢复
// ---------------------------------------------------------------------------
test('D04-02 刷新页面后 productId / phone / roomUrl 从 localStorage 恢复并回填预约表单', async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const page = await context.newPage();

  await page.goto(`${BASE}/s/yinxing`, { waitUntil: 'networkidle' });
  await page.evaluate((pid) => {
    window.AXING.setState({
      productId: pid,
      productName: '测试恢复沙发',
      phone: '13800130002',
      roomUrl: '/images/default-room-real.png',
    });
  }, yxProductId);

  await page.reload({ waitUntil: 'networkidle' });
  const restored = await page.evaluate(() => ({
    state: window.AXING.state,
    raw: JSON.parse(localStorage.getItem('tenant:yinxing:state-v2') || '{}'),
  }));
  expect(restored.state.productId).toBe(yxProductId);
  expect(restored.state.productName).toBe('测试恢复沙发');
  expect(restored.state.phone).toBe('13800130002');
  expect(restored.state.roomUrl).toBe('/images/default-room-real.png');
  expect(restored.raw.phone).toBe('13800130002');

  // 进预约页并刷新，手机号应自动回填
  await page.goto(`${BASE}/s/yinxing#view-booking`, { waitUntil: 'networkidle' });
  await page.reload({ waitUntil: 'networkidle' });
  await expect(page.locator('#ax-bk-phone')).toHaveValue('13800130002');

  await context.close();
});

// ---------------------------------------------------------------------------
// 3. 下单后按手机号可查
// ---------------------------------------------------------------------------
test('D04-03 下单成功后可按手机号查到该订单并下发留资解锁 Cookie', async () => {
  const phone = '13800130003';
  const create = await api('POST', '/api/t/yinxing/orders', {
    body: {
      productId: yxProductId,
      name: '王阿姨',
      phone,
      address: '柞水县乾佑街 1 号',
      spec: '3.2 米',
      note: '周末送货',
      quantity: 2,
    },
  });
  expect(create.status).toBe(201);
  expect(create.json.success).toBe(true);
  const order = create.json.data.order;
  expect(order.id).toBeTruthy();
  expect(order.productId).toBe(yxProductId);
  expect(order.productName).toBeTruthy();
  expect(order.productPriceFen).toBeGreaterThan(0);
  expect(order.quantity).toBe(2);
  expect(order.status).toBe('待联系');
  expect(order.createdAt).toBeTruthy();
  expect(findSetCookie(create.setCookies, 'pf_lead_unlocked_yinxing')).toContain('HttpOnly');

  const query = await api('GET', `/api/t/yinxing/orders/by-phone/${phone}`);
  expect(query.status).toBe(200);
  const found = query.json.data.orders.find((o) => o.id === order.id);
  expect(found).toBeTruthy();
  expect(found.productName).toBe(order.productName);
});

// ---------------------------------------------------------------------------
// 4. 我的订单列表含刚下单
// ---------------------------------------------------------------------------
test('D04-04 我的订单列表包含刚下的订单且按时间倒序排列', async () => {
  const phone = '13800130004';
  const first = await api('POST', '/api/t/yinxing/orders', {
    body: { productId: yxProductId, name: '刘叔', phone, note: '第一单' },
  });
  expect(first.status).toBe(201);
  const second = await api('POST', '/api/t/yinxing/orders', {
    body: { productId: yxProductId, name: '刘叔', phone, note: '第二单' },
  });
  expect(second.status).toBe(201);

  const list = await api('GET', `/api/t/yinxing/orders/by-phone/${phone}`);
  expect(list.status).toBe(200);
  const orders = list.json.data.orders;
  expect(orders.length).toBe(2);
  expect(list.json.data.total).toBe(2);
  expect(orders[0].id).toBe(second.json.data.order.id);
  expect(orders[1].id).toBe(first.json.data.order.id);
  expect(orders[0].createdAt >= orders[1].createdAt).toBe(true);
});

// ---------------------------------------------------------------------------
// 5. 保存方案后按手机号可查
// ---------------------------------------------------------------------------
test('D04-05 保存方案后可按手机号与匿名 ID 查询，非法手机号被拒', async () => {
  const phone = '13800130005';
  const anonId = 'anon-dim04-scene-05';
  const saved = await api('POST', '/api/t/yinxing/scenes', {
    body: {
      title: '客厅方案 A',
      customerPhone: phone,
      anonId,
      items: [{ productId: yxProductId, productName: yxProducts[0].name }],
    },
  });
  expect(saved.status).toBe(201);
  const scene = saved.json.data.scene;
  expect(saved.json.data.id).toBeTruthy();
  expect(scene.customerPhone).toBe(phone);
  expect(scene.title).toBe('客厅方案 A');

  const byPhone = await api('GET', `/api/t/yinxing/scenes/by-phone/${phone}`);
  expect(byPhone.status).toBe(200);
  const hit = byPhone.json.data.scenes.find((s) => s.id === scene.id);
  expect(hit).toBeTruthy();
  expect(hit.customerPhone).toBe('138****0005');
  expect(hit.maskedPhone).toBe('138****0005');

  const viaQuery = await api('GET', `/api/t/yinxing/scenes?phone=${phone}&anonId=${anonId}`);
  expect(viaQuery.status).toBe(200);
  expect(viaQuery.json.data.scenes.some((s) => s.id === scene.id)).toBe(true);

  const viaAnon = await api('GET', '/api/t/yinxing/scenes', { headers: { 'X-Anon-Id': anonId } });
  expect(viaAnon.status).toBe(200);
  expect(viaAnon.json.data.scenes.some((s) => s.id === scene.id)).toBe(true);

  const bad = await api('POST', '/api/t/yinxing/scenes', {
    body: { title: '坏手机号', customerPhone: '12345', items: [{ productId: yxProductId }] },
  });
  expect(bad.status).toBe(400);
});

// ---------------------------------------------------------------------------
// 6. 预约提交后按手机号可查
// ---------------------------------------------------------------------------
test('D04-06 预约提交后按手机号可查且回执凭证可验证、跨租户回执被拒', async () => {
  const phone = '13800130006';
  const submitted = await api('POST', '/api/t/yinxing/appointments', {
    body: {
      name: '李大爷',
      phone,
      date: '2026-12-30',
      slot: '上午 9:00-12:00',
      productIds: [yxProductId],
      note: '想看沙发',
      anonId: 'anon-dim04-appt-06',
    },
  });
  expect(submitted.status).toBe(201);
  const data = submitted.json.data;
  expect(data.id).toBeTruthy();
  expect(data.appointment.id).toBe(data.id);
  expect(data.appointment.date).toBe('2026-12-30');
  expect(data.appointment.slot).toBe('上午 9:00-12:00');
  expect(data.receiptToken).toBeTruthy();

  const list = await api('GET', `/api/t/yinxing/appointments/by-phone/${phone}`);
  expect(list.status).toBe(200);
  const hit = list.json.data.appointments.find((a) => a.id === data.id);
  expect(hit).toBeTruthy();
  expect(hit.date).toBe('2026-12-30');
  expect(hit.slot).toBe('上午 9:00-12:00');
  expect(hit.status).toBe('待到店');
  expect(hit.rawStatus).toBe('new');
  expect(hit.maskedPhone).toBe('138****0006');

  const receipt = await api('GET', `/api/t/yinxing/leads/receipt/${encodeURIComponent(data.receiptToken)}`);
  expect(receipt.status).toBe(200);
  expect(receipt.json.data.lead.id).toBe(data.id);
  expect(receipt.json.data.lead.customerPhone).toBe('138****0006');

  const cross = await api('GET', `/api/t/longjiang-muye/leads/receipt/${encodeURIComponent(data.receiptToken)}`);
  expect(cross.status).toBe(403);
});

// ---------------------------------------------------------------------------
// 7. 试摆历史按手机号可查
// ---------------------------------------------------------------------------
test('D04-07 提交试摆任务后可按手机号查到试摆历史', async () => {
  const phone = '13800130007';
  const created = await api('POST', '/api/t/yinxing/tryon/jobs', {
    body: { productId: yxProductId, anonId: 'anon-dim04-tryon-07', phone, presetId: 'default' },
  });
  expect(created.status).toBe(201);
  const jobId = created.json.data.jobId;
  expect(jobId).toBeTruthy();

  const hist = await api('GET', `/api/t/yinxing/tryon/history?phone=${phone}&limit=20`);
  expect(hist.status).toBe(200);
  expect(hist.json.data.jobs.some((j) => j.id === jobId)).toBe(true);
  expect(hist.json.data.history.some((j) => j.id === jobId)).toBe(true);
  expect(hist.json.data.total).toBeGreaterThanOrEqual(1);
  expect(hist.json.data.maskedPhone).toBe('138****0007');
  expect(JSON.stringify(hist.json)).not.toContain(phone);

  const bad = await api('GET', '/api/t/yinxing/tryon/history?phone=123');
  expect(bad.status).toBe(400);
});

// ---------------------------------------------------------------------------
// 8. 留资解锁状态持久 + HMAC 防伪
// ---------------------------------------------------------------------------
test('D04-08 留资解锁 Cookie 持久有效且伪造/篡改/跨租户 Cookie 一律不认', async () => {
  const phone = '13800130008';
  const lead = await api('POST', '/api/t/yinxing/leads', {
    body: {
      leadType: 'appointment',
      customerName: '赵先生',
      customerPhone: phone,
      visitDate: '2026-12-30',
      visitSlot: '下午 12:00-18:00',
    },
  });
  expect(lead.status).toBe(201);
  const line = findSetCookie(lead.setCookies, 'pf_lead_unlocked_yinxing');
  expect(line).toBeTruthy();
  expect(line).toContain('HttpOnly');
  expect(line).toContain('SameSite=Lax');
  expect(line).toContain('Max-Age=2592000');
  const pair = cookiePair(line);
  expect(pair.startsWith('pf_lead_unlocked_yinxing=')).toBe(true);
  const token = decodeURIComponent(pair.split('=').slice(1).join('='));
  expect(token).toContain('.');

  // 1) 有效 Cookie → 解锁
  const okBoot = await api('GET', '/api/t/yinxing/bootstrap', { cookie: pair });
  expect(okBoot.status).toBe(200);
  expect(okBoot.json.data.leadUnlocked).toBe(true);

  // 2) 客户端伪造 pf_lead_unlocked=1 → 不认
  const forged = await api('GET', '/api/t/yinxing/bootstrap', { cookie: 'pf_lead_unlocked_yinxing=1' });
  expect(forged.json.data.leadUnlocked).toBe(false);

  // 3) 篡改签名一位 → 不认
  const tamperedToken = `${token.slice(0, -1)}${token.slice(-1) === 'A' ? 'B' : 'A'}`;
  const tampered = await api('GET', '/api/t/yinxing/bootstrap', {
    cookie: `pf_lead_unlocked_yinxing=${encodeURIComponent(tamperedToken)}`,
  });
  expect(tampered.json.data.leadUnlocked).toBe(false);

  // 4) 拿 yinxing 的有效 Cookie 去 longjiang-muye → 不认
  const cross = await api('GET', '/api/t/longjiang-muye/bootstrap', { cookie: pair });
  expect(cross.json.data.leadUnlocked).toBe(false);
});

// ---------------------------------------------------------------------------
// 9. 无 localStorage 仍可凭手机号找回订单
// ---------------------------------------------------------------------------
test('D04-09 浏览器禁用 localStorage 时页面不崩，仍可凭手机号找回订单', async ({ browser }) => {
  const phone = '13800130009';
  const created = await api('POST', '/api/t/yinxing/orders', {
    body: { productId: yxProductId, name: '周奶奶', phone, address: '柞水县营盘镇' },
  });
  expect(created.status).toBe(201);
  const orderId = created.json.data.order.id;

  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  await context.addInitScript(() => {
    Object.defineProperty(window, 'localStorage', {
      configurable: true,
      get() { throw new Error('localStorage disabled'); },
    });
  });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));

  await page.goto(`${BASE}/s/yinxing`, { waitUntil: 'networkidle' });
  expect(errors).toEqual([]);
  expect(await page.evaluate(() => typeof window.AXING)).toBe('object');

  const result = await page.evaluate(async (p) => {
    const r = await fetch(`/api/t/yinxing/orders/by-phone/${p}`);
    return { status: r.status, body: await r.json() };
  }, phone);
  expect(result.status).toBe(200);
  expect(result.body.data.orders.some((o) => o.id === orderId)).toBe(true);
  expect(result.body.data.orders[0].maskedPhone).toBe('138****0009');

  await context.close();
});

// ---------------------------------------------------------------------------
// 10. 登出后会话失效
// ---------------------------------------------------------------------------
test('D04-10 登出后服务端会话被删除、Cookie 被清除且旧 token 立即失效', async () => {
  const phone = '13800130010';
  const { token, cookie } = await loginCustomer('yinxing', phone);

  const meBefore = await api('GET', '/api/t/yinxing/auth/me', { cookie });
  expect(meBefore.status).toBe(200);
  expect(meBefore.json.data.user.phone).toBe(phone);
  expect(meBefore.json.data.leadUnlocked).toBe(true);

  const logout = await api('POST', '/api/t/yinxing/auth/logout', { cookie, headers: { Authorization: `Bearer ${token}` } });
  expect(logout.status).toBe(200);
  expect(logout.json.data.loggedOut).toBe(true);
  const clearCust = findSetCookie(logout.setCookies, 'pf_cust_session');
  expect(clearCust).toContain('Max-Age=0');
  const clearLead = findSetCookie(logout.setCookies, 'pf_lead_unlocked_yinxing');
  expect(clearLead).toContain('Max-Age=0');

  const meCookie = await api('GET', '/api/t/yinxing/auth/me', { cookie });
  expect(meCookie.status).toBe(200);
  expect(meCookie.json.data.user).toBeNull();
  expect(meCookie.json.data.leadUnlocked).toBe(false);

  const meBearer = await api('GET', '/api/t/yinxing/auth/me', { headers: { Authorization: `Bearer ${token}` } });
  expect(meBearer.json.data.user).toBeNull();

  const rows = withDb((db) => db.prepare('SELECT COUNT(*) AS cnt FROM sessions WHERE token = ?').get(token));
  expect(rows.cnt).toBe(0);
});

// ---------------------------------------------------------------------------
// 11. 隐私同意写入 privacy_consent_logs
// ---------------------------------------------------------------------------
test('D04-11 隐私同意写入 privacy_consent_logs 且按租户隔离可查询', async () => {
  const anonId = 'anon-dim04-priv-11';
  const res = await api('POST', '/api/t/yinxing/privacy/consent', {
    body: { anonId, consentScope: 'room_photo_tryon', policyVersion: 'v1.0' },
  });
  expect(res.status).toBe(201);
  const consent = res.json.data.consent;
  expect(consent.id).toBeTruthy();
  expect(consent.tenantId).toBe('t_yinxing');

  const row = withDb((db) => db.prepare('SELECT * FROM privacy_consent_logs WHERE id = ?').get(consent.id));
  expect(row).toBeTruthy();
  expect(row.tenant_id).toBe('t_yinxing');
  expect(row.anon_id).toBe(anonId);
  expect(row.consent_scope).toBe('room_photo_tryon');
  expect(row.policy_version).toBe('v1.0');
  expect(row.consented_at).toBeTruthy();

  const status = await api('GET', `/api/t/yinxing/privacy/status?anonId=${anonId}`);
  expect(status.status).toBe(200);
  expect(status.json.data.consented).toBe(true);
  expect(status.json.data.lastConsentedAt).toBe(row.consented_at);

  const cross = await api('GET', `/api/t/longjiang-muye/privacy/status?anonId=${anonId}`);
  expect(cross.status).toBe(200);
  expect(cross.json.data.consented).toBe(false);
});

// ---------------------------------------------------------------------------
// 12. 大字模式偏好跨刷新保留
// ---------------------------------------------------------------------------
test('D04-12 大字长辈模式偏好写入 localStorage 并在刷新后保留（租户独立）', async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const page = await context.newPage();

  await page.goto(`${BASE}/s/yinxing`, { waitUntil: 'networkidle' });
  await expect(page.locator('html')).not.toHaveClass(/ax-elderly/);
  await page.locator('#elderlyToggle').click();
  await expect(page.locator('html')).toHaveClass(/ax-elderly/);
  await expect(page.locator('#elderlyToggle')).toHaveAttribute('aria-pressed', 'true');
  expect(await page.evaluate(() => localStorage.getItem('tenant:yinxing:elderly'))).toBe('1');

  await page.reload({ waitUntil: 'networkidle' });
  await expect(page.locator('html')).toHaveClass(/ax-elderly/);
  await expect(page.locator('#elderlyToggle')).toHaveAttribute('aria-pressed', 'true');
  expect(await page.evaluate(() => localStorage.getItem('tenant:yinxing:elderly'))).toBe('1');

  // 另一租户不继承 yinxing 的大字偏好
  await page.goto(`${BASE}/s/longjiang-muye`, { waitUntil: 'networkidle' });
  await expect(page.locator('html')).not.toHaveClass(/ax-elderly/);
  expect(await page.evaluate(() => localStorage.getItem('tenant:longjiang-muye:elderly'))).not.toBe('1');
  expect(await page.evaluate(() => localStorage.getItem('tenant:yinxing:elderly'))).toBe('1');

  await context.close();
});

// ---------------------------------------------------------------------------
// 13. 重复提交订单不产生重复
// ---------------------------------------------------------------------------
test('D04-13 带幂等键重复提交订单返回同一订单且只入库一条，无幂等键则正常生成多单', async () => {
  const phone = '13800130013';
  const key = 'idem-dim04-13';
  const payload = { productId: yxProductId, name: '孙先生', phone, address: '柞水县下梁镇', idempotencyKey: key };

  const first = await api('POST', '/api/t/yinxing/orders', { body: payload });
  expect(first.status).toBe(201);
  expect(first.json.data.idempotent).toBe(false);
  const orderId = first.json.data.order.id;

  const second = await api('POST', '/api/t/yinxing/orders', { body: payload });
  expect(second.status).toBe(200);
  expect(second.json.data.idempotent).toBe(true);
  expect(second.json.data.order.id).toBe(orderId);

  const count = withDb((db) => db.prepare(
    'SELECT COUNT(*) AS cnt FROM customer_orders WHERE tenant_id = ? AND idempotency_key = ?'
  ).get('t_yinxing', key));
  expect(count.cnt).toBe(1);

  // 无幂等键：两次提交产生两条独立订单
  const a = await api('POST', '/api/t/yinxing/orders', { body: { productId: yxProductId, name: '孙先生', phone } });
  const b = await api('POST', '/api/t/yinxing/orders', { body: { productId: yxProductId, name: '孙先生', phone } });
  expect(a.status).toBe(201);
  expect(b.status).toBe(201);
  expect(a.json.data.order.id).not.toBe(b.json.data.order.id);
  const total = withDb((db) => db.prepare(
    'SELECT COUNT(*) AS cnt FROM customer_orders WHERE tenant_id = ? AND customer_phone = ?'
  ).get('t_yinxing', phone));
  expect(total.cnt).toBe(3);
});

// ---------------------------------------------------------------------------
// 14. 同一手机号多订单列表完整
// ---------------------------------------------------------------------------
test('D04-14 同一手机号多笔订单全部可查且字段完整', async () => {
  const phone = '13800130014';
  const notes = ['第一单-沙发', '第二单-床', '第三单-餐桌'];
  const ids = [];
  for (let i = 0; i < notes.length; i += 1) {
    const p = yxProducts[i % yxProducts.length];
    const res = await api('POST', '/api/t/yinxing/orders', {
      body: { productId: p.id, name: '钱女士', phone, address: `柞水县测试路 ${i + 1} 号`, note: notes[i], quantity: i + 1 },
    });
    expect(res.status).toBe(201);
    ids.push(res.json.data.order.id);
  }

  const list = await api('GET', `/api/t/yinxing/orders/by-phone/${phone}`);
  expect(list.status).toBe(200);
  const orders = list.json.data.orders;
  expect(orders.length).toBe(3);
  expect(orders.map((o) => o.id).sort()).toEqual([...ids].sort());
  expect(orders[0].id).toBe(ids[2]);
  for (const o of orders) {
    expect(o.productName).toBeTruthy();
    expect(o.productPriceFen).toBeGreaterThan(0);
    expect(o.createdAt).toBeTruthy();
    expect(o.maskedPhone).toBe('138****0014');
    expect(typeof o.quantity).toBe('number');
  }
  expect(orders.map((o) => o.quantity).sort()).toEqual([1, 2, 3]);
});

// ---------------------------------------------------------------------------
// 15. 跨租户手机号查询隔离
// ---------------------------------------------------------------------------
test('D04-15 同一手机号在 yinxing 的数据在 longjiang-muye 查不到（订单/方案/预约/试摆）', async () => {
  const phone = '13800130015';
  const anonId = 'anon-dim04-iso-15';

  const order = await api('POST', '/api/t/yinxing/orders', {
    body: { productId: yxProductId, name: '隔离测试', phone },
  });
  expect(order.status).toBe(201);
  const scene = await api('POST', '/api/t/yinxing/scenes', {
    body: { title: '隔离方案', customerPhone: phone, anonId, items: [{ productId: yxProductId }] },
  });
  expect(scene.status).toBe(201);
  const appt = await api('POST', '/api/t/yinxing/appointments', {
    body: { name: '隔离测试', phone, date: '2026-12-30', slot: '上午 9:00-12:00' },
  });
  expect(appt.status).toBe(201);
  const tryon = await api('POST', '/api/t/yinxing/tryon/jobs', {
    body: { productId: yxProductId, anonId, phone },
  });
  expect(tryon.status).toBe(201);

  // yinxing 自己能查到
  const yxOrders = await api('GET', `/api/t/yinxing/orders/by-phone/${phone}`);
  expect(yxOrders.json.data.orders.length).toBe(1);
  const yxScenes = await api('GET', `/api/t/yinxing/scenes/by-phone/${phone}`);
  expect(yxScenes.json.data.scenes.length).toBe(1);
  const yxAppts = await api('GET', `/api/t/yinxing/appointments/by-phone/${phone}`);
  expect(yxAppts.json.data.appointments.length).toBe(1);
  const yxTryon = await api('GET', `/api/t/yinxing/tryon/history?phone=${phone}`);
  expect(yxTryon.json.data.total).toBe(1);

  // longjiang-muye 全部查不到
  const ljOrders = await api('GET', `/api/t/longjiang-muye/orders/by-phone/${phone}`);
  expect(ljOrders.status).toBe(200);
  expect(ljOrders.json.data.orders).toEqual([]);
  const ljScenes = await api('GET', `/api/t/longjiang-muye/scenes/by-phone/${phone}`);
  expect(ljScenes.status).toBe(200);
  expect(ljScenes.json.data.scenes).toEqual([]);
  const ljAppts = await api('GET', `/api/t/longjiang-muye/appointments/by-phone/${phone}`);
  expect(ljAppts.status).toBe(200);
  expect(ljAppts.json.data.appointments).toEqual([]);
  const ljTryon = await api('GET', `/api/t/longjiang-muye/tryon/history?phone=${phone}`);
  expect(ljTryon.status).toBe(200);
  expect(ljTryon.json.data.total).toBe(0);

  // 跨租户商品不能下单
  const crossOrder = await api('POST', '/api/t/longjiang-muye/orders', {
    body: { productId: yxProductId, name: '隔离测试', phone },
  });
  expect(crossOrder.status).toBe(404);
});

// ---------------------------------------------------------------------------
// 16. 方案更新 / 删除
// ---------------------------------------------------------------------------
test('D04-16 方案支持更新与删除，越权操作被拒且跨租户不可见', async () => {
  const phone = '13800130016';
  const anonId = 'anon-dim04-scene-own-16';
  const saved = await api('POST', '/api/t/yinxing/scenes', {
    body: {
      title: '旧标题',
      customerPhone: phone,
      anonId,
      items: [{ productId: yxProductId, productName: '旧沙发' }],
    },
  });
  expect(saved.status).toBe(201);
  const { id: sceneId, shareToken } = saved.json.data;

  const patched = await api('PATCH', `/api/t/yinxing/scenes/${sceneId}`, {
    headers: { 'X-Anon-Id': anonId },
    body: {
      title: '新标题',
      roomUrl: '/images/default-room-real.png',
      items: [{ productId: yxProductId, productName: '新沙发' }],
    },
  });
  expect(patched.status).toBe(200);
  expect(patched.json.data.scene.title).toBe('新标题');
  expect(patched.json.data.scene.items[0].productName).toBe('新沙发');
  expect(patched.json.data.scene.roomUrl).toBe('/images/default-room-real.png');

  const shared = await api('GET', `/api/t/yinxing/scenes/shared/${shareToken}`);
  expect(shared.status).toBe(200);
  expect(shared.json.data.scene.title).toBe('新标题');

  const wrongOwner = await api('PATCH', `/api/t/yinxing/scenes/${sceneId}`, {
    headers: { 'X-Anon-Id': 'anon-other-owner' },
    body: { title: '恶意改名' },
  });
  expect(wrongOwner.status).toBe(403);
  const noOwner = await api('PATCH', `/api/t/yinxing/scenes/${sceneId}`, { body: { title: '匿名改名' } });
  expect(noOwner.status).toBe(403);
  const crossTenant = await api('PATCH', `/api/t/longjiang-muye/scenes/${sceneId}`, {
    headers: { 'X-Anon-Id': anonId },
    body: { title: '跨租户改名' },
  });
  expect(crossTenant.status).toBe(404);

  const wrongDel = await api('DELETE', `/api/t/yinxing/scenes/${sceneId}`, {
    headers: { 'X-Anon-Id': 'anon-other-owner' },
  });
  expect(wrongDel.status).toBe(403);

  const del = await api('DELETE', `/api/t/yinxing/scenes/${sceneId}`, {
    headers: { 'X-Anon-Id': anonId },
  });
  expect(del.status).toBe(200);
  expect(del.json.data.deleted).toBe(true);

  const gone = await api('GET', `/api/t/yinxing/scenes/shared/${shareToken}`);
  expect(gone.status).toBe(404);
  const rowCount = withDb((db) => db.prepare('SELECT COUNT(*) AS cnt FROM scenes WHERE id = ?').get(sceneId));
  expect(rowCount.cnt).toBe(0);
});

// ---------------------------------------------------------------------------
// 17. 登录态过期 / 无效 token 处理
// ---------------------------------------------------------------------------
test('D04-17 过期会话被清理、无效 token 与商家 token 不被当作顾客会话、错误验证码 401', async () => {
  const phone = '13800130017';
  const { token } = await loginCustomer('yinxing', phone);

  // 过期会话：直接改库把 expires_at 置为过去
  withDb((db) => db.prepare("UPDATE sessions SET expires_at = '2000-01-01T00:00:00.000Z' WHERE token = ?").run(token));
  const expired = await api('GET', '/api/t/yinxing/auth/me', { headers: { Authorization: `Bearer ${token}` } });
  expect(expired.status).toBe(200);
  expect(expired.json.data.user).toBeNull();
  const left = withDb((db) => db.prepare('SELECT COUNT(*) AS cnt FROM sessions WHERE token = ?').get(token));
  expect(left.cnt).toBe(0);

  // 伪造/无效 token
  const invalid = await api('GET', '/api/t/yinxing/auth/me', {
    headers: { Authorization: 'Bearer pf_invalid_token_dim04' },
  });
  expect(invalid.status).toBe(200);
  expect(invalid.json.data.user).toBeNull();

  // 商家工作台 token 不能冒充顾客会话
  const studioLogin = await api('POST', '/api/studio/login', { body: { phone: '13359140982', password: '123456' } });
  expect(studioLogin.status).toBe(200);
  const studioToken = studioLogin.json.data.token;
  const studioAsCustomer = await api('GET', '/api/t/yinxing/auth/me', {
    headers: { Authorization: `Bearer ${studioToken}` },
  });
  expect(studioAsCustomer.status).toBe(200);
  expect(studioAsCustomer.json.data.user).toBeNull();

  // 错误验证码登录 → 401
  const sc = await api('POST', '/api/t/yinxing/auth/send-code', { body: { phone: '13800130099' } });
  const realCode = sc.json.data.devCode;
  const wrongCode = realCode === '000000' ? '000001' : '000000';
  const badLogin = await api('POST', '/api/t/yinxing/auth/login', { body: { phone: '13800130099', code: wrongCode } });
  expect(badLogin.status).toBe(401);
  expect(badLogin.json.success).toBe(false);
});

// ---------------------------------------------------------------------------
// 18. 首次访问 vs 回访引导差异
// ---------------------------------------------------------------------------
test('D04-18 首次访问与回访引导文案不同且按租户记录访问次数', async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const page = await context.newPage();

  await page.goto(`${BASE}/s/yinxing`, { waitUntil: 'networkidle' });
  await expect(page.locator('#ax-first-visit-hint')).toBeVisible();
  await expect(page.locator('#ax-revisit-hint')).toHaveCount(0);
  const visit1 = await page.evaluate(() => JSON.parse(localStorage.getItem('tenant:yinxing:visit-v1') || '{}'));
  expect(visit1.visitCount).toBe(1);
  expect(visit1.firstVisit).toBe(true);
  expect(visit1.firstVisitAt).toBeTruthy();

  await page.reload({ waitUntil: 'networkidle' });
  await expect(page.locator('#ax-revisit-hint')).toBeVisible();
  await expect(page.locator('#ax-revisit-hint')).toContainText('第 2 次');
  await expect(page.locator('#ax-first-visit-hint')).toHaveCount(0);
  const visit2 = await page.evaluate(() => JSON.parse(localStorage.getItem('tenant:yinxing:visit-v1') || '{}'));
  expect(visit2.visitCount).toBe(2);
  expect(visit2.firstVisit).toBe(false);
  expect(visit2.firstVisitAt).toBe(visit1.firstVisitAt);

  // 另一租户仍是首次访问
  await page.goto(`${BASE}/s/longjiang-muye`, { waitUntil: 'networkidle' });
  await expect(page.locator('#ax-first-visit-hint')).toBeVisible();
  const ljVisit = await page.evaluate(() => JSON.parse(localStorage.getItem('tenant:longjiang-muye:visit-v1') || '{}'));
  expect(ljVisit.visitCount).toBe(1);

  await context.close();
});

// ---------------------------------------------------------------------------
// 19. 预约状态可查且字段完整
// ---------------------------------------------------------------------------
test('D04-19 预约按手机号查询字段完整，商家推进状态后顾客侧同步可见', async () => {
  const phone = '13800130019';
  const created = await api('POST', '/api/t/yinxing/appointments', {
    body: {
      name: '陈女士',
      phone,
      date: '2026-12-31',
      slot: '晚上 18:00-20:00',
      productIds: [yxProductId],
      note: '想约晚上看沙发',
      anonId: 'anon-dim04-appt-19',
    },
  });
  expect(created.status).toBe(201);
  const leadId = created.json.data.id;

  const { token } = await loginCustomer('yinxing', phone);
  const auth = { Authorization: `Bearer ${token}` };

  const mine = await api('GET', `/api/t/yinxing/appointments/by-phone/${phone}`, { headers: auth });
  expect(mine.status).toBe(200);
  const appt = mine.json.data.appointments.find((a) => a.id === leadId);
  expect(appt).toBeTruthy();
  expect(appt.date).toBe('2026-12-31');
  expect(appt.slot).toBe('晚上 18:00-20:00');
  expect(appt.visitDate).toBe('2026-12-31');
  expect(appt.visitSlot).toBe('晚上 18:00-20:00');
  expect(appt.status).toBe('待到店');
  expect(appt.rawStatus).toBe('new');
  expect(appt.customerName).toBe('陈女士');
  expect(appt.customerPhone).toBe(phone);
  expect(appt.note).toBe('想约晚上看沙发');
  expect(appt.intentItems[0].productId).toBe(yxProductId);
  expect(appt.productNames.length).toBe(1);
  expect(appt.createdAt).toBeTruthy();
  expect(appt.updatedAt).toBeTruthy();

  // 商家工作台推进预约状态 → contacted
  const studioLogin = await api('POST', '/api/studio/login', { body: { phone: '13359140982', password: '123456' } });
  expect(studioLogin.status).toBe(200);
  const studioAuth = { Authorization: `Bearer ${studioLogin.json.data.token}` };
  const patched = await api('PATCH', `/api/studio/leads/${leadId}`, {
    headers: studioAuth,
    body: { status: 'contacted' },
  });
  expect(patched.status).toBe(200);
  expect(patched.json.data.lead.status).toBe('contacted');

  const after = await api('GET', `/api/t/yinxing/appointments/by-phone/${phone}`, { headers: auth });
  const appt2 = after.json.data.appointments.find((a) => a.id === leadId);
  expect(appt2.rawStatus).toBe('contacted');
  expect(appt2.status).toBe('已联系');

  // 登录用户只能查自己的预约
  const otherPhone = '13800130098';
  const forbidden = await api('GET', `/api/t/yinxing/appointments/by-phone/${otherPhone}`, { headers: auth });
  expect(forbidden.status).toBe(403);
  const badPhone = await api('GET', '/api/t/yinxing/appointments/by-phone/12345');
  expect(badPhone.status).toBe(400);
});

// ---------------------------------------------------------------------------
// 20. 手机号脱敏展示不泄露完整号
// ---------------------------------------------------------------------------
test('D04-20 未登录查询订单/方案/预约/试摆均脱敏展示手机号，登录本人可见完整信息', async () => {
  const phone = '13800130020';
  const name = '张三丰';
  const address = '陕西省商洛市柞水县乾佑街道 88 号';
  const note = '请下午送货';
  const anonId = 'anon-dim04-mask-20';

  const orderRes = await api('POST', '/api/t/yinxing/orders', {
    body: { productId: yxProductId, name, phone, address, note },
  });
  expect(orderRes.status).toBe(201);
  const apptRes = await api('POST', '/api/t/yinxing/appointments', {
    body: { name, phone, date: '2026-12-31', slot: '上午 9:00-12:00', note, productIds: [yxProductId] },
  });
  expect(apptRes.status).toBe(201);
  const sceneRes = await api('POST', '/api/t/yinxing/scenes', {
    body: { title: '脱敏测试方案', customerPhone: phone, anonId, items: [{ productId: yxProductId }] },
  });
  expect(sceneRes.status).toBe(201);
  const tryonRes = await api('POST', '/api/t/yinxing/tryon/jobs', {
    body: { productId: yxProductId, anonId, phone },
  });
  expect(tryonRes.status).toBe(201);

  // 匿名查订单：手机号/姓名/地址脱敏，备注清空
  const orders = await api('GET', `/api/t/yinxing/orders/by-phone/${phone}`);
  expect(orders.status).toBe(200);
  const orderRaw = JSON.stringify(orders.json);
  expect(orderRaw).not.toContain(phone);
  expect(orderRaw).not.toContain(name);
  expect(orderRaw).not.toContain(address);
  expect(orderRaw).not.toContain(note);
  const o = orders.json.data.orders[0];
  expect(o.customerPhone).toBe('138****0020');
  expect(o.maskedPhone).toBe('138****0020');
  expect(o.customerName).toBe('张**');
  expect(o.address).toBe('陕西省商****');
  expect(o.note).toBe('');

  // 匿名查预约
  const appts = await api('GET', `/api/t/yinxing/appointments/by-phone/${phone}`);
  expect(appts.status).toBe(200);
  const apptRaw = JSON.stringify(appts.json);
  expect(apptRaw).not.toContain(phone);
  expect(apptRaw).not.toContain(name);
  expect(apptRaw).not.toContain(note);
  expect(appts.json.data.appointments[0].customerPhone).toBe('138****0020');
  expect(appts.json.data.appointments[0].customerName).toBe('张**');
  expect(appts.json.data.appointments[0].note).toBe('');

  // 匿名查方案
  const scenes = await api('GET', `/api/t/yinxing/scenes/by-phone/${phone}`);
  expect(scenes.status).toBe(200);
  expect(JSON.stringify(scenes.json)).not.toContain(phone);
  expect(scenes.json.data.scenes[0].customerPhone).toBe('138****0020');

  // 匿名查试摆历史
  const history = await api('GET', `/api/t/yinxing/tryon/history?phone=${phone}`);
  expect(history.status).toBe(200);
  expect(JSON.stringify(history.json)).not.toContain(phone);
  expect(history.json.data.phone).toBe('138****0020');
  expect(history.json.data.maskedPhone).toBe('138****0020');

  // 回执凭证脱敏
  const receipt = await api('GET', `/api/t/yinxing/leads/receipt/${encodeURIComponent(apptRes.json.data.receiptToken)}`);
  expect(receipt.status).toBe(200);
  expect(JSON.stringify(receipt.json)).not.toContain(phone);
  expect(receipt.json.data.lead.customerPhone).toBe('138****0020');

  // 本人登录后查自己的订单可见完整信息
  const { token } = await loginCustomer('yinxing', phone);
  const mine = await api('GET', `/api/t/yinxing/orders/by-phone/${phone}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  expect(mine.status).toBe(200);
  const myOrder = mine.json.data.orders.find((x) => x.id === orderRes.json.data.order.id);
  expect(myOrder.customerPhone).toBe(phone);
  expect(myOrder.customerName).toBe(name);
  expect(myOrder.address).toBe(address);
  expect(myOrder.note).toBe(note);
});
