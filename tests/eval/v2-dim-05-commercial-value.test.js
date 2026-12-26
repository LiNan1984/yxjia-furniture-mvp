// V2-D05 · 商业价值与转化闭环（报价单 / 防篡改算价 / 核销券防重放 / ROI 对账 / 审计 / 投票联动）（20 条）
// 独立端口 3574 + 独立临时 SQLite；离线确定性（CHAT_GUIDE_FAKE_MODEL=1、清空所有外部 key）。
import { test, expect } from '@playwright/test';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { assertPortFree } from './helpers/assert-port-free.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..', '..');
const PORT = 3574;
const BASE = `http://127.0.0.1:${PORT}`;
const DB_PATH = path.join(os.tmpdir(), `yxjia-v2-dim05-${Date.now()}.sqlite`);

const YINXING_SLUG = 'yinxing';
const YINXING_ID = 't_yinxing';
const YINXING_PHONE = '13359140982';

const MUYE_SLUG = 'longjiang-muye';
const MUYE_ID = 't_longjiang_muye';
const MUYE_PHONE = '13900008888';

const DEMO_PASSWORD = '123456';
const STACK_LEAK_RE = /\/Users\/|node_modules|\.js:\d+|SyntaxError|at\s+\w+\s+\(/;

let child = null;
let db = null;
const serverLogs = [];

let yinxingToken = '';
let muyeToken = '';
let baseProduct = null; // 银杏 ¥6,000 标准测试沙发
let cheapProduct = null; // 银杏 ¥4,000 低价测试单椅（验证 35% 减尺保底）

test.setTimeout(45000);

async function waitForServer(timeoutMs = 20000) {
  const started = Date.now();
  for (;;) {
    if (child && child.exitCode !== null) {
      throw new Error(`服务提前退出 exit=${child.exitCode}\n${serverLogs.slice(-25).join('')}`);
    }
    try {
      const r = await fetch(`${BASE}/api/products`, { signal: AbortSignal.timeout(1000) });
      if (r.status === 200) return;
    } catch { /* 服务启动中 */ }
    if (Date.now() - started > timeoutMs) {
      throw new Error(`服务启动超时\n${serverLogs.slice(-25).join('')}`);
    }
    await new Promise((r) => setTimeout(r, 200));
  }
}

function stopServer() {
  return new Promise((resolve) => {
    if (!child || child.exitCode !== null) return resolve();
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
      resolve();
    }, 3000);
    child.once('exit', () => { clearTimeout(timer); resolve(); });
    try { child.kill('SIGTERM'); } catch { /* ignore */ }
  });
}

async function api(pathname, { method = 'GET', token = '', cookie = '', body, headers = {} } = {}) {
  const h = { ...headers };
  if (token) h.Authorization = `Bearer ${token}`;
  if (cookie) h.Cookie = cookie;
  let payload;
  if (body !== undefined) {
    h['Content-Type'] = 'application/json';
    payload = typeof body === 'string' ? body : JSON.stringify(body);
  }
  const r = await fetch(`${BASE}${pathname}`, { method, headers: h, body: payload });
  const text = await r.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* 非 JSON */ }
  return { status: r.status, headers: r.headers, text, json };
}

function extractCookies(headers) {
  const list = typeof headers.getSetCookie === 'function'
    ? headers.getSetCookie()
    : (headers.get('set-cookie') ? [headers.get('set-cookie')] : []);
  return list.map((line) => line.split(';')[0]).filter(Boolean).join('; ');
}

async function studioLogin(phone, password = DEMO_PASSWORD) {
  const res = await api('/api/studio/login', { method: 'POST', body: { phone, password } });
  expect(res.status, `studioLogin ${phone} 失败: ${res.text}`).toBe(200);
  const data = res.json?.data || {};
  return {
    token: data.token || '',
    user: data.user || null,
    activeTenant: data.activeTenant || null,
    cookie: extractCookies(res.headers),
  };
}

async function createStudioProduct(token, overrides = {}) {
  const res = await api('/api/studio/products', {
    method: 'POST',
    token,
    body: {
      name: 'V2-D05 商业闭环测试沙发',
      categoryId: 'sofa',
      minRetailPriceYuan: 6000,
      showroomLevel: 'public',
      status: 'on_sale',
      coverImage: '/images/sofa-1.jpg',
      ...overrides,
    },
  });
  expect(res.status, `createStudioProduct 失败: ${res.text}`).toBe(201);
  return res.json.data.product;
}

async function createYinxingQuote(bodyOverrides = {}, opts = {}) {
  const res = await api(`/api/t/${YINXING_SLUG}/quotes`, {
    method: 'POST',
    body: {
      productId: baseProduct.id,
      fabricGrade: 'A',
      extraCm: 0,
      chaiseSide: 'none',
      modules: [],
      customerName: '测试顾客',
      ...bodyOverrides,
    },
    ...opts,
  });
  return res;
}

test.beforeAll(async () => {
  await assertPortFree(PORT);
  const env = {
    ...process.env,
    PORT: String(PORT),
    PLATFORM_DB_PATH: DB_PATH,
    CHAT_GUIDE_FAKE_MODEL: '1',
    OPENAI_API_KEY: '',
    STEP_API_KEY: '',
    ARK_API_KEY: '',
    DASHSCOPE_API_KEY: '',
    TWO_FISH_API_KEY: '',
  };
  // server.js 在 NODE_ENV=test 下不监听端口
  delete env.NODE_ENV;

  child = spawn('node', ['src/server.js'], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout.on('data', (d) => serverLogs.push(String(d)));
  child.stderr.on('data', (d) => serverLogs.push(String(d)));
  await waitForServer();

  db = new DatabaseSync(DB_PATH);
  const yx = await studioLogin(YINXING_PHONE);
  yinxingToken = yx.token;
  const my = await studioLogin(MUYE_PHONE);
  muyeToken = my.token;

  baseProduct = await createStudioProduct(yinxingToken, {
    name: 'V2-D05 旗舰模块沙发',
    minRetailPriceYuan: 6000,
  });
  cheapProduct = await createStudioProduct(yinxingToken, {
    name: 'V2-D05 入门功能单椅',
    minRetailPriceYuan: 4000,
  });
});

test.afterAll(async () => {
  try { db?.close(); } catch { /* ignore */ }
  await stopServer();
  for (const suffix of ['', '-shm', '-wal']) {
    try { fs.rmSync(DB_PATH + suffix, { force: true }); } catch { /* ignore */ }
  }
});

// ---------------------------------------------------------------------------
// 1. 报价单生成与服务端防篡改算价（01–06）
// ---------------------------------------------------------------------------
test('V2-D05-01 生成定制报价单返回 201、shareToken、YX-核销券码并完整落库', async () => {
  const res = await createYinxingQuote({
    customerName: '王阿姨',
    customerPhone: '13811110001',
    anonId: 'anon_d05_01',
  });
  expect(res.status).toBe(201);
  expect(res.json?.success).toBe(true);
  const q = res.json?.data?.quote;
  expect(q?.id).toMatch(/^qt_/);
  expect(q?.shareToken).toMatch(/^q_[0-9a-f]{16}$/);
  expect(q?.shareUrl).toBe(`/s/${YINXING_SLUG}?quote=${q.shareToken}`);
  expect(q?.couponCode).toMatch(/^YX-[0-9A-F]{6}$/);
  expect(q?.status).toBe('active');
  expect(q?.totalPriceFen).toBe(600000);
  expect(q?.calc?.basePriceFen).toBe(600000);
  expect(q?.formattedTotal).toBe('¥6,000');
  const ttlMs = new Date(q.expiresAt).getTime() - new Date(q.createdAt).getTime();
  expect(Math.round(ttlMs / 86400000)).toBe(14);

  const row = db.prepare('SELECT * FROM quote_sheets WHERE id = ?').get(q.id);
  expect(row).toBeTruthy();
  expect(row.tenant_id).toBe(YINXING_ID);
  expect(row.share_token).toBe(q.shareToken);
  expect(row.coupon_code).toBe(q.couponCode);
  expect(row.total_price_fen).toBe(600000);
  expect(row.view_count).toBe(0);
  expect(row.status).toBe('active');
  expect(row.coupon_redeemed_at).toBeNull();
});

test('V2-D05-02 防篡改硬断言：忽略客户端恶意 basePriceFen/totalPriceFen/unitPriceFen 并按服务端价表算价', async () => {
  const res = await createYinxingQuote({
    basePriceFen: 1,
    totalPriceFen: 1,
    fabricGrade: 'A',
    extraCm: 0,
    modules: [
      { type: 'chaise', unitPriceFen: 1, qty: 1 },
      { type: 'ottoman', unitPriceFen: 2, qty: 1 },
    ],
  });
  expect(res.status).toBe(201);
  const q = res.json.data.quote;
  // 基准价 ¥6,000 (600000) + 贵妃位 ¥1,200 (120000) + 脚踏 ¥680 (68000) = ¥7,880 (788000)
  expect(q.calc.basePriceFen).toBe(600000);
  expect(q.calc.modulesAdjustmentFen).toBe(188000);
  expect(q.totalPriceFen).toBe(788000);
  expect(q.calc.totalPriceFen).toBe(788000);
  expect(q.calc.totalPriceYuan).toBe(7880);

  const row = db.prepare('SELECT total_price_fen FROM quote_sheets WHERE id = ?').get(q.id);
  expect(row.total_price_fen).toBe(788000);
});

test('V2-D05-03 防篡改边界：恶意负数量/超大数量/未知模块/极端减尺均被钳位且减尺折让不超过 35%', async () => {
  const res = await createYinxingQuote({
    productId: cheapProduct.id, // ¥4,000 = 400000 fen
    fabricGrade: 'A',
    extraCm: -500, // 钳位为 -60cm -> 原始 -168000，触发 35% 折让上限 -140000
    modules: [
      { type: 'headrest', unitPriceFen: 1, qty: -5 }, // 钳位 qty=1 -> 26000
      { type: 'armrest_tray', unitPriceFen: 1, qty: 999 }, // 钳位 qty=20 -> 640000
      { type: 'hacked_free_sofa', unitPriceFen: -999999, qty: 10 }, // 未知模块忽略
    ],
  });
  expect(res.status).toBe(201);
  const calc = res.json.data.quote.calc;
  expect(calc.extraCm).toBe(-60);
  expect(calc.lengthSteps10cm).toBe(-6);
  expect(calc.lengthAdjustmentFen).toBe(-140000);
  expect(calc.modulesAdjustmentFen).toBe(26000 + 640000);
  expect(calc.totalPriceFen).toBe(400000 - 140000 + 666000);
  expect(calc.breakdown.some((b) => String(b.label).includes('hacked_free_sofa'))).toBe(false);
});

test('V2-D05-04 fabricGrade A/B/C/D 四档阶梯加价与比例精确核算', async () => {
  const cases = [
    { grade: 'A', ratio: 0, surcharge: 0, total: 600000 },
    { grade: 'B', ratio: 0.15, surcharge: 90000, total: 690000 },
    { grade: 'C', ratio: 0.30, surcharge: 180000, total: 780000 },
    { grade: 'D', ratio: 0.55, surcharge: 330000, total: 930000 },
  ];
  for (const c of cases) {
    const res = await createYinxingQuote({ fabricGrade: c.grade.toLowerCase() });
    expect(res.status, `grade=${c.grade}`).toBe(201);
    const calc = res.json.data.quote.calc;
    expect(calc.fabricGrade).toBe(c.grade);
    expect(calc.surchargeRatio).toBe(c.ratio);
    expect(calc.fabricSurchargeFen).toBe(c.surcharge);
    expect(calc.totalPriceFen).toBe(c.total);
  }
});

test('V2-D05-05 extraCm 正负改尺与非整十取整按对应面料单价准确计价并含电梯提示', async () => {
  // A 档 28000/10cm，+30cm => +84000
  const plus = await createYinxingQuote({ fabricGrade: 'A', extraCm: 30 });
  expect(plus.status).toBe(201);
  expect(plus.json.data.quote.calc.lengthSteps10cm).toBe(3);
  expect(plus.json.data.quote.calc.lengthAdjustmentFen).toBe(84000);
  expect(plus.json.data.quote.totalPriceFen).toBe(684000);
  expect(plus.json.data.quote.calc.elevatorCheckTip).toContain('电梯门宽');

  // B 档 35000/10cm，-20cm => -70000
  const minus = await createYinxingQuote({ fabricGrade: 'B', extraCm: -20 });
  expect(minus.status).toBe(201);
  expect(minus.json.data.quote.calc.lengthSteps10cm).toBe(-2);
  expect(minus.json.data.quote.calc.lengthAdjustmentFen).toBe(-70000);
  expect(minus.json.data.quote.totalPriceFen).toBe(690000 - 70000);

  // C 档 42000/10cm，+25cm => Math.round(2.5)=3 步 (+30cm) => +126000
  const rounded = await createYinxingQuote({ fabricGrade: 'C', extraCm: 25 });
  expect(rounded.status).toBe(201);
  expect(rounded.json.data.quote.calc.extraCm).toBe(30);
  expect(rounded.json.data.quote.calc.lengthAdjustmentFen).toBe(126000);
  expect(rounded.json.data.quote.totalPriceFen).toBe(780000 + 126000);
});

test('V2-D05-06 chaiseSide 左右方向防呆文案准确且非法方向安全回退 none', async () => {
  const left = await createYinxingQuote({ chaiseSide: 'left' });
  expect(left.status).toBe(201);
  expect(left.json.data.quote.calc.chaiseSide).toBe('left');
  expect(left.json.data.quote.calc.chaiseGuardText).toContain('面向沙发正看');
  expect(left.json.data.quote.calc.chaiseGuardText).toContain('左侧（左手边）');

  const right = await createYinxingQuote({ chaiseSide: 'RIGHT' });
  expect(right.status).toBe(201);
  expect(right.json.data.quote.calc.chaiseSide).toBe('right');
  expect(right.json.data.quote.calc.chaiseGuardText).toContain('面向沙发正看');
  expect(right.json.data.quote.calc.chaiseGuardText).toContain('右侧（右手边）');

  const invalid = await createYinxingQuote({ chaiseSide: 'diagonal' });
  expect(invalid.status).toBe(201);
  expect(invalid.json.data.quote.calc.chaiseSide).toBe('none');
  expect(invalid.json.data.quote.calc.chaiseGuardText).toContain('直排无贵妃位');
});

// ---------------------------------------------------------------------------
// 2. 分享归因、跨租户隔离、l0_blind 保密价门禁与校验（07–11）
// ---------------------------------------------------------------------------
test('V2-D05-07 打开分享报价单每次 viewCount 精准 +1 且手机号脱敏', async () => {
  const phone = '13822220002';
  const created = await createYinxingQuote({ customerPhone: phone, customerName: '分享测试顾客' });
  expect(created.status).toBe(201);
  const { id, shareToken } = created.json.data.quote;

  for (let i = 1; i <= 3; i += 1) {
    const view = await api(`/api/t/${YINXING_SLUG}/quotes/${shareToken}`);
    expect(view.status).toBe(200);
    expect(view.json.data.quote.viewCount).toBe(i);
    expect(view.json.data.quote.customerPhoneMasked).toBe('138****0002');
    expect(view.text).not.toContain(phone);
  }
  const row = db.prepare('SELECT view_count FROM quote_sheets WHERE id = ?').get(id);
  expect(row.view_count).toBe(3);
});

test('V2-D05-08 跨租户读取报价单返回 404 且不污染原租户 view_count', async () => {
  const created = await createYinxingQuote();
  const { id, shareToken } = created.json.data.quote;

  const cross = await api(`/api/t/${MUYE_SLUG}/quotes/${shareToken}`);
  expect(cross.status).toBe(404);
  expect(cross.json?.success).toBe(false);

  const missing = await api(`/api/t/${YINXING_SLUG}/quotes/q_0000000000000000`);
  expect(missing.status).toBe(404);

  const row = db.prepare('SELECT view_count FROM quote_sheets WHERE id = ?').get(id);
  expect(row.view_count).toBe(0);
});

test('V2-D05-09 l0_blind 保密价租户未留资调用 POST /quotes 返回 403 且拒绝伪造 Cookie', async () => {
  const unauth = await api(`/api/t/${MUYE_SLUG}/quotes`, {
    method: 'POST',
    body: { productId: 'p_muye_cloud_sofa', fabricGrade: 'A' },
  });
  expect(unauth.status).toBe(403);
  expect(String(unauth.json?.message || unauth.json?.error || '')).toContain('留资');

  const forged = await api(`/api/t/${MUYE_SLUG}/quotes`, {
    method: 'POST',
    cookie: `pf_lead_unlocked_${MUYE_SLUG}=1`,
    body: { productId: 'p_muye_cloud_sofa', fabricGrade: 'A' },
  });
  expect(forged.status).toBe(403);
});

test('V2-D05-10 l0_blind 保密价租户留资解锁后可正常生成报价单并按真实零售价算价', async () => {
  const leadRes = await api(`/api/t/${MUYE_SLUG}/leads`, {
    method: 'POST',
    body: {
      leadType: 'spec_confirm',
      customerName: '慕野留资客户',
      customerPhone: '13833330003',
      intentItems: [{ productId: 'p_muye_cloud_sofa' }],
    },
  });
  expect(leadRes.status).toBe(201);
  const unlockCookie = extractCookies(leadRes.headers);
  expect(unlockCookie).toContain(`pf_lead_unlocked_${MUYE_SLUG}=`);

  const qRes = await api(`/api/t/${MUYE_SLUG}/quotes`, {
    method: 'POST',
    cookie: unlockCookie,
    body: {
      productId: 'p_muye_cloud_sofa', // 零售价 ¥8,980 = 898000 fen
      basePriceFen: 1,
      fabricGrade: 'A',
      chaiseSide: 'left',
      customerPhone: '13833330003',
    },
  });
  expect(qRes.status).toBe(201);
  expect(qRes.json.data.quote.totalPriceFen).toBe(898000);
  expect(qRes.json.data.quote.couponCode).toMatch(/^YX-[0-9A-F]{6}$/);
});

test('V2-D05-11 报价单参数校验：缺 productId/不存在商品/非法手机号返回人话且清洗 XSS', async () => {
  const noProd = await api(`/api/t/${YINXING_SLUG}/quotes`, { method: 'POST', body: {} });
  expect(noProd.status).toBe(400);
  expect(noProd.text).toContain('商品');
  expect(noProd.text).not.toMatch(STACK_LEAK_RE);

  const badProd = await createYinxingQuote({ productId: 'p_non_existent_999' });
  expect(badProd.status).toBe(404);
  expect(badProd.text).toContain('未找到');
  expect(badProd.text).not.toMatch(STACK_LEAK_RE);

  const badPhone = await createYinxingQuote({ customerPhone: '12345abc' });
  expect(badPhone.status).toBe(400);
  expect(badPhone.text).toContain('手机号');
  expect(badPhone.text).not.toMatch(STACK_LEAK_RE);

  const xss = await createYinxingQuote({ customerName: '<script>alert(1)</script>李先生' });
  expect(xss.status).toBe(201);
  const row = db.prepare('SELECT customer_name FROM quote_sheets WHERE id = ?').get(xss.json.data.quote.id);
  expect(row.customer_name).not.toContain('<script>');
  expect(row.customer_name).toContain('李先生');
});

// ---------------------------------------------------------------------------
// 3. C 端与商家工作台报价单查询（12–14）
// ---------------------------------------------------------------------------
test('V2-D05-12 GET /api/t/yinxing/quotes 按客户登录态仅返回本人报价单', async () => {
  const myPhone = '13844440004';
  const otherPhone = '13844440005';
  const otpRes = await api(`/api/t/${YINXING_SLUG}/auth/send-code`, {
    method: 'POST',
    body: { phone: myPhone },
  });
  expect(otpRes.status).toBe(200);
  const devCode = otpRes.json?.data?.devCode;
  expect(devCode).toMatch(/^\d{6}$/);

  const loginRes = await api(`/api/t/${YINXING_SLUG}/auth/login`, {
    method: 'POST',
    body: { phone: myPhone, code: devCode },
  });
  expect(loginRes.status).toBe(200);
  const customerToken = loginRes.json.data.token;

  const qMine = await createYinxingQuote({ customerPhone: myPhone }, { token: customerToken });
  const qOther = await createYinxingQuote({ customerPhone: otherPhone });
  expect(qMine.status).toBe(201);
  expect(qOther.status).toBe(201);

  const list = await api(`/api/t/${YINXING_SLUG}/quotes`, { token: customerToken });
  expect(list.status).toBe(200);
  const ids = (list.json.data.quotes || []).map((x) => x.id);
  expect(ids).toContain(qMine.json.data.quote.id);
  expect(ids).not.toContain(qOther.json.data.quote.id);
});

test('V2-D05-13 GET /api/t/yinxing/quotes 按脱敏手机号与 anonId 精准过滤且无标识返回空', async () => {
  const targetPhone = '13855550005';
  const targetAnon = 'anon_d05_list_filter_01';
  const byPhoneCreate = await createYinxingQuote({ customerPhone: targetPhone, anonId: 'anon_other_x' });
  const byAnonCreate = await createYinxingQuote({ anonId: targetAnon });
  expect(byPhoneCreate.status).toBe(201);
  expect(byAnonCreate.status).toBe(201);

  const phoneRes = await api(`/api/t/${YINXING_SLUG}/quotes?phone=${targetPhone}`);
  expect(phoneRes.status).toBe(200);
  const phoneRows = phoneRes.json.data.quotes;
  expect(phoneRows.some((q) => q.id === byPhoneCreate.json.data.quote.id)).toBe(true);
  expect(phoneRows.some((q) => q.id === byAnonCreate.json.data.quote.id)).toBe(false);
  expect(phoneRows.every((q) => q.customerPhoneMasked === '138****0005')).toBe(true);
  expect(phoneRes.text).not.toContain(targetPhone);

  const anonRes = await api(`/api/t/${YINXING_SLUG}/quotes`, { headers: { 'x-anon-id': targetAnon } });
  expect(anonRes.status).toBe(200);
  expect(anonRes.json.data.quotes.map((q) => q.id)).toContain(byAnonCreate.json.data.quote.id);
  expect(anonRes.json.data.quotes.map((q) => q.id)).not.toContain(byPhoneCreate.json.data.quote.id);

  const emptyRes = await api(`/api/t/${YINXING_SLUG}/quotes`);
  expect(emptyRes.status).toBe(200);
  expect(emptyRes.json.data.quotes).toEqual([]);

  // 跨租户按相同手机号查不到 yinxing 报价单
  const crossPhone = await api(`/api/t/${MUYE_SLUG}/quotes?phone=${targetPhone}`);
  expect(crossPhone.status).toBe(200);
  expect(crossPhone.json.data.quotes).toEqual([]);
});

test('V2-D05-14 商家工作台 GET /api/studio/quotes 鉴权严格、手机号脱敏且租户隔离', async () => {
  const unauth = await api('/api/studio/quotes');
  expect(unauth.status).toBe(401);

  const rawPhone = '13866660006';
  const yxQuote = await createYinxingQuote({ customerPhone: rawPhone, customerName: '脱敏校验顾客' });
  expect(yxQuote.status).toBe(201);

  const yxList = await api('/api/studio/quotes?limit=100', { token: yinxingToken });
  expect(yxList.status).toBe(200);
  const found = (yxList.json.data.quotes || []).find((q) => q.id === yxQuote.json.data.quote.id);
  expect(found).toBeTruthy();
  expect(found.customerPhoneMasked).toBe('138****0006');
  expect(found.couponCode).toBe(yxQuote.json.data.quote.couponCode);
  expect(found.totalPriceYuan).toBe(6000);
  expect(yxList.text).not.toContain(rawPhone);

  const myList = await api('/api/studio/quotes?limit=100', { token: muyeToken });
  expect(myList.status).toBe(200);
  expect((myList.json.data.quotes || []).some((q) => q.id === yxQuote.json.data.quote.id)).toBe(false);
});

// ---------------------------------------------------------------------------
// 4. 到店核销券防重放、过期拦截与审计日志（15–18）
// ---------------------------------------------------------------------------
test('V2-D05-15 到店核销券防重放：首次 200 转 converted、二次 409、并发 5 次仅 1 次成功', async () => {
  const created = await createYinxingQuote({ customerName: '核销防重放顾客' });
  const q = created.json.data.quote;

  const first = await api(`/api/studio/quotes/${q.id}/redeem`, { method: 'POST', token: yinxingToken });
  expect(first.status).toBe(200);
  expect(first.json.data.status).toBe('converted');
  expect(first.json.data.couponCode).toBe(q.couponCode);
  expect(first.json.data.couponRedeemedAt).toBeTruthy();

  const second = await api(`/api/studio/quotes/${q.id}/redeem`, { method: 'POST', token: yinxingToken });
  expect(second.status).toBe(409);
  expect(second.text).toContain('重复核销');

  const row = db.prepare('SELECT status, coupon_redeemed_at FROM quote_sheets WHERE id = ?').get(q.id);
  expect(row.status).toBe('converted');
  expect(row.coupon_redeemed_at).toBe(first.json.data.couponRedeemedAt);

  // 并发 5 次核销新报价单
  const concurrentQ = (await createYinxingQuote({ customerName: '并发核销顾客' })).json.data.quote;
  const results = await Promise.all(
    Array.from({ length: 5 }, () => api(`/api/studio/quotes/${concurrentQ.id}/redeem`, { method: 'POST', token: yinxingToken }))
  );
  const statuses = results.map((r) => r.status).sort();
  expect(statuses).toEqual([200, 409, 409, 409, 409]);
});

test('V2-D05-16 支持按 couponCode（含小写与 body 传参）核销且跨租户核销返回 404', async () => {
  const q1 = (await createYinxingQuote()).json.data.quote;
  const q2 = (await createYinxingQuote()).json.data.quote;

  // 跨租户拿 ID 和 couponCode 核销均必须 404
  const crossById = await api(`/api/studio/quotes/${q1.id}/redeem`, { method: 'POST', token: muyeToken });
  expect(crossById.status).toBe(404);
  const crossByCode = await api(`/api/studio/quotes/${q1.couponCode}/redeem`, { method: 'POST', token: muyeToken });
  expect(crossByCode.status).toBe(404);

  // 原租户 URL 传小写券码成功核销
  const okUrl = await api(`/api/studio/quotes/${q1.couponCode.toLowerCase()}/redeem`, { method: 'POST', token: yinxingToken });
  expect(okUrl.status).toBe(200);
  expect(okUrl.json.data.id).toBe(q1.id);
  expect(okUrl.json.data.status).toBe('converted');

  // 原租户 body 传 couponCode 成功核销
  const okBody = await api('/api/studio/quotes/lookup/redeem', {
    method: 'POST',
    token: yinxingToken,
    body: { couponCode: q2.couponCode.toLowerCase() },
  });
  expect(okBody.status).toBe(200);
  expect(okBody.json.data.id).toBe(q2.id);
  expect(okBody.json.data.status).toBe('converted');
});

test('V2-D05-17 过期报价单核销返回 400 且 DB 保持未核销状态', async () => {
  const q = (await createYinxingQuote({ customerName: '过期核销测试' })).json.data.quote;
  const pastIso = new Date(Date.now() - 86400 * 1000).toISOString();
  db.prepare('UPDATE quote_sheets SET expires_at = ? WHERE id = ?').run(pastIso, q.id);

  const res = await api(`/api/studio/quotes/${q.id}/redeem`, { method: 'POST', token: yinxingToken });
  expect(res.status).toBe(400);
  expect(res.text).toContain('有效期');

  const row = db.prepare('SELECT status, coupon_redeemed_at FROM quote_sheets WHERE id = ?').get(q.id);
  expect(row.status).toBe('active');
  expect(row.coupon_redeemed_at).toBeNull();
});

test('V2-D05-18 核销动作写入不可变 audit_logs（quote.coupon_redeem）且操作人手机号脱敏', async () => {
  const q = (await createYinxingQuote({ fabricGrade: 'B' })).json.data.quote;
  const redeemRes = await api(`/api/studio/quotes/${q.id}/redeem`, { method: 'POST', token: yinxingToken });
  expect(redeemRes.status).toBe(200);

  const aud = db.prepare(
    "SELECT * FROM audit_logs WHERE tenant_id = ? AND action = 'quote.coupon_redeem' AND target_id = ? ORDER BY created_at DESC LIMIT 1"
  ).get(YINXING_ID, q.id);
  expect(aud).toBeTruthy();
  expect(aud.target_type).toBe('quote_sheet');
  expect(aud.actor_role).toBe('owner');
  expect(aud.actor_phone_masked).toBe('133****0982');
  expect(aud.actor_phone_masked).not.toContain(YINXING_PHONE);
  const diff = JSON.parse(aud.diff_json || '{}');
  expect(diff.couponCode).toBe(q.couponCode);
  expect(diff.totalPriceFen).toBe(690000);

  const apiAudit = await api('/api/studio/audit-logs?action=quote.coupon_redeem&limit=20', { token: yinxingToken });
  expect(apiAudit.status).toBe(200);
  expect((apiAudit.json.data.logs || []).some((l) => l.targetId === q.id && l.action === 'quote.coupon_redeem')).toBe(true);
  expect(apiAudit.text).not.toContain(YINXING_PHONE);
});

// ---------------------------------------------------------------------------
// 5. 商业漏斗与 ROI 对账 + RBAC + 方案投票联动雷达（19–20）
// ---------------------------------------------------------------------------
test('V2-D05-19 GET /api/studio/roi 全漏斗与财务指标与真实 DB 分毫不差且 guide 角色返回 403', async () => {
  // 写入确定性 tryon_jobs 与 llm_usage_details（含缓存省钱与真实上游费用）
  const now = new Date().toISOString();
  db.prepare(`
    INSERT INTO tryon_jobs (
      id, tenant_id, cache_key, status, cost_micro_cny, created_at
    ) VALUES (?, ?, ?, 'completed', ?, ?)
  `).run('tj_d05_01', YINXING_ID, 'ck_d05_01', 12000, now); // ¥1.20

  db.prepare(`
    INSERT INTO llm_usage_details (
      tenant_id, trace_id, route_tier, provider, model_id,
      prompt_tokens, completion_tokens, cached_tokens,
      upstream_cost_micro, saved_cost_micro, ttft_ms, total_ms, cache_key, created_at
    ) VALUES (?, 'tr_d05_01', 'L0_CACHE', 'semantic_cache', 'semantic-cache', 400, 180, 400, 0, 1880, 12, 15, 'k1', ?),
             (?, 'tr_d05_02', 'L3_PRO', 'stepfun', 'step-5', 1000, 500, 0, 5000, 0, 320, 900, 'k2', ?)
  `).run(YINXING_ID, now, YINXING_ID, now);

  // 真实线索 + 真实订单（2 件 ¥6,000 = ¥12,000）
  const leadRes = await api(`/api/t/${YINXING_SLUG}/leads`, {
    method: 'POST',
    body: {
      leadType: 'appointment',
      customerName: 'ROI 对账顾客',
      customerPhone: '13877770007',
      visitDate: '2026-12-30',
    },
  });
  expect(leadRes.status).toBe(201);

  const ordRes = await api(`/api/t/${YINXING_SLUG}/orders`, {
    method: 'POST',
    body: {
      productId: baseProduct.id,
      customerName: 'ROI 成交顾客',
      customerPhone: '13877770007',
      quantity: 2,
      address: '来店自提',
    },
  });
  expect(ordRes.status).toBe(201);

  // 直接从 SQLite 独立计算期望值
  const sinceIso = new Date(Date.now() - 30 * 86400 * 1000).toISOString();
  const expTryons = Number(db.prepare('SELECT COUNT(*) AS cnt FROM tryon_jobs WHERE tenant_id = ?').get(YINXING_ID).cnt);
  const expLeads = Number(db.prepare('SELECT COUNT(*) AS cnt FROM leads_appointments WHERE tenant_id = ?').get(YINXING_ID).cnt);
  const expQuotes = Number(db.prepare('SELECT COUNT(*) AS cnt FROM quote_sheets WHERE tenant_id = ?').get(YINXING_ID).cnt);
  const expRedeemed = Number(db.prepare('SELECT COUNT(*) AS cnt FROM quote_sheets WHERE tenant_id = ? AND coupon_redeemed_at IS NOT NULL').get(YINXING_ID).cnt);
  const expOrders = Number(db.prepare('SELECT COUNT(*) AS cnt FROM customer_orders WHERE tenant_id = ?').get(YINXING_ID).cnt);
  const expOrderGmvFen = Number(db.prepare('SELECT COALESCE(SUM(product_price_fen * quantity), 0) AS s FROM customer_orders WHERE tenant_id = ?').get(YINXING_ID).s);
  const expQuoteGmvFen = Number(db.prepare('SELECT COALESCE(SUM(total_price_fen), 0) AS s FROM quote_sheets WHERE tenant_id = ?').get(YINXING_ID).s);
  const expTryonCostMicro = Number(db.prepare('SELECT COALESCE(SUM(cost_micro_cny), 0) AS s FROM tryon_jobs WHERE tenant_id = ?').get(YINXING_ID).s);
  const expLlm = db.prepare('SELECT COALESCE(SUM(upstream_cost_micro), 0) AS u, COALESCE(SUM(saved_cost_micro), 0) AS sv FROM llm_usage_details WHERE tenant_id = ? AND created_at >= ?').get(YINXING_ID, sinceIso);
  const expTotalAiCostMicro = expTryonCostMicro + Number(expLlm.u);
  const expTotalAiCostYuan = Number((expTotalAiCostMicro / 10000).toFixed(4));
  const expCplYuan = Number((expTotalAiCostYuan / expLeads).toFixed(4));
  const expSavedYuan = Number((Number(expLlm.sv) / 10000).toFixed(4));

  expect(expTryons).toBeGreaterThan(0);
  expect(expLeads).toBeGreaterThan(0);
  expect(expQuotes).toBeGreaterThan(0);
  expect(expRedeemed).toBeGreaterThan(0);
  expect(expOrders).toBeGreaterThan(0);
  expect(expSavedYuan).toBeGreaterThan(0);

  const roiRes = await api('/api/studio/roi', { token: yinxingToken });
  expect(roiRes.status).toBe(200);
  const { funnel, financials } = roiRes.json.data;
  expect(funnel.tryons).toBe(expTryons);
  expect(funnel.leads).toBe(expLeads);
  expect(funnel.quotes).toBe(expQuotes);
  expect(funnel.redeemedQuotes).toBe(expRedeemed);
  expect(funnel.orders).toBe(expOrders);
  expect(funnel.tryonToLeadRate).toBe(Math.round((expLeads / expTryons) * 1000) / 10);
  expect(funnel.leadToQuoteRate).toBe(Math.round((expQuotes / expLeads) * 1000) / 10);
  expect(funnel.quoteToOrderRate).toBe(Math.round((expOrders / expQuotes) * 1000) / 10);

  expect(financials.totalAiCostMicro).toBe(expTotalAiCostMicro);
  expect(financials.totalAiCostYuan).toBe(expTotalAiCostYuan);
  expect(financials.cplYuan).toBe(expCplYuan);
  expect(financials.savedByCacheYuan).toBe(expSavedYuan);
  expect(financials.quoteGmvYuan).toBe(Number((expQuoteGmvFen / 100).toFixed(2)));
  expect(financials.orderGmvYuan).toBe(Number((expOrderGmvFen / 100).toFixed(2)));
  expect(financials.orderGmvYuan).toBe(12000);

  // 创建 guide 导购账号：允许看报价单，禁止访问 /api/studio/roi 与 /api/studio/audit-logs (403)
  const guidePhone = '13899990009';
  const createStaff = await api('/api/studio/staff', {
    method: 'POST',
    token: yinxingToken,
    body: { phone: guidePhone, nickname: '小赵导购', password: DEMO_PASSWORD, role: 'guide' },
  });
  expect(createStaff.status).toBe(201);
  const guide = await studioLogin(guidePhone);
  expect((await api('/api/studio/quotes', { token: guide.token })).status).toBe(200);
  expect((await api('/api/studio/roi', { token: guide.token })).status).toBe(403);
  expect((await api('/api/studio/audit-logs', { token: guide.token })).status).toBe(403);
});

test('V2-D05-20 方案投票计数持久化、跨租户隔离及联动雷达线索验证', async () => {
  const scRes = await api(`/api/t/${YINXING_SLUG}/scenes`, {
    method: 'POST',
    body: {
      title: '客厅沙发二选一',
      customerPhone: '13888880008',
      items: [
        { productId: baseProduct.id, name: baseProduct.name },
        { productId: cheapProduct.id, name: cheapProduct.name },
      ],
    },
  });
  expect(scRes.status).toBe(201);
  const { id: sceneId, shareToken } = scRes.json.data;

  // 跨租户投票返回 404
  const crossVote = await api(`/api/t/${MUYE_SLUG}/scenes/shared/${shareToken}/vote`, {
    method: 'POST',
    body: { itemIndex: 0, voterName: '越权访客' },
  });
  expect(crossVote.status).toBe(404);

  const leadsBefore = Number(db.prepare('SELECT COUNT(*) AS cnt FROM leads_appointments WHERE tenant_id = ?').get(YINXING_ID).cnt);

  // 连续 3 次投票并校验 XSS 过滤与顺序
  const v1 = await api(`/api/t/${YINXING_SLUG}/scenes/shared/${shareToken}/vote`, {
    method: 'POST',
    body: { itemIndex: 0, voterName: '老公', comment: '<script>x</script>选0号耐脏' },
  });
  const v2 = await api(`/api/t/${YINXING_SLUG}/scenes/shared/${shareToken}/vote`, {
    method: 'POST',
    body: { itemIndex: 1, voterName: '妈妈', comment: '1号更亮堂' },
  });
  const v3 = await api(`/api/t/${YINXING_SLUG}/scenes/shared/${shareToken}/vote`, {
    method: 'POST',
    body: { itemIndex: 0, voterName: '爸爸', comment: '支持0号' },
  });
  expect([v1.status, v2.status, v3.status]).toEqual([200, 200, 200]);

  const votes = v3.json.data.votes;
  expect(votes.counts['0']).toBe(2);
  expect(votes.counts['1']).toBe(1);
  expect(votes.totalVotes).toBe(3);
  expect(votes.entries.map((e) => e.voterName)).toEqual(['爸爸', '妈妈', '老公']);
  expect(JSON.stringify(votes.entries)).not.toContain('<script>');

  const dbScene = db.prepare('SELECT votes_json FROM scenes WHERE id = ?').get(sceneId);
  expect(JSON.parse(dbScene.votes_json).totalVotes).toBe(3);

  // 联动雷达线索硬断言：投票应通过 emitRadarEvent 写入 leads_appointments
  const leadsAfter = Number(db.prepare('SELECT COUNT(*) AS cnt FROM leads_appointments WHERE tenant_id = ?').get(YINXING_ID).cnt);
  expect(
    leadsAfter,
    '方案投票 POST /scenes/shared/:shareToken/vote 未调用 emitRadarEvent 写入 leads_appointments 雷达线索（见 src/platform/routes/tenant-public.js:3631-3686）'
  ).toBeGreaterThan(leadsBefore);
});
