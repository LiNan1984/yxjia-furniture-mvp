/**
 * V2-D04 维度：用户长期体验与跨设备连续性（端口 3573）
 *
 * 覆盖：
 * - 未登录 GET/PUT /profile 门禁与 L0_GUEST
 * - 客户 OTP 登录态、L1_MEMBER 与 canSyncProfileCloud
 * - 云端偏好档案完整读写、SQLite 落库、全新设备空 localStorage 恢复
 * - 跨租户档案与会话隔离（yinxing vs longjiang-muye）
 * - 局部更新保留既有字段、预算钳制、compareIds 上限 6 个、XSS 载荷清洗
 * - bootstrap consumerTier 四级跃迁（L0_GUEST → L1_MEMBER → L2_LEAD_UNLOCKED → L3_VIP_PASSCODE）
 * - 伪造 HMAC Cookie 防御、localStorage 禁用降级、回访计数与租户隔离
 * - #ax-resume-card 续接、大字模式跨刷新持久、搭配方案 CRUD 跨租户隔离与越权拦截
 * - 登出后 sessions 删库及旧 token 访问 /profile 回退 L0_GUEST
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
const PORT = 3573;
const BASE = `http://127.0.0.1:${PORT}`;

let serverProc = null;
let dbPath = '';
let yxProduct = null;
let muyeProduct = null;
const serverLogs = [];

async function waitReady(timeoutMs = 25000) {
  const started = Date.now();
  for (;;) {
    try {
      const r = await fetch(`${BASE}/api/products`);
      if (r.ok) return;
    } catch { /* server starting */ }
    if (Date.now() - started > timeoutMs) {
      throw new Error(`V2-D04 server 未就绪；日志: ${serverLogs.slice(-10).join(' | ')}`);
    }
    await new Promise((r) => setTimeout(r, 200));
  }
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
  return line ? line.split(';')[0] : '';
}

async function loginCustomer(slug, phone) {
  const sc = await api('POST', `/api/t/${slug}/auth/send-code`, { body: { phone } });
  expect(sc.status).toBe(200);
  const code = sc.json?.data?.devCode;
  expect(code).toMatch(/^\d{6}$/);
  const lg = await api('POST', `/api/t/${slug}/auth/login`, { body: { phone, code } });
  expect(lg.status).toBe(200);
  const token = lg.json?.data?.token;
  expect(token).toBeTruthy();
  const leadCookieLine = findSetCookie(lg.setCookies, `pf_lead_unlocked_${slug}`);
  return {
    token,
    user: lg.json?.data?.user,
    cookie: `pf_cust_session=${token}`,
    leadCookie: cookiePair(leadCookieLine),
    setCookies: lg.setCookies,
    loginJson: lg.json,
  };
}

test.beforeAll(async () => {
  await assertPortFree(PORT);
  dbPath = path.join(os.tmpdir(), `yxjia-v2-dim04-${Date.now()}.sqlite`);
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

  const yxRes = await api('GET', '/api/t/yinxing/products');
  expect(yxRes.status).toBe(200);
  expect(yxRes.json?.data?.products?.length).toBeGreaterThan(0);
  yxProduct = yxRes.json.data.products[0];

  const muyeRes = await api('GET', '/api/t/longjiang-muye/products');
  expect(muyeRes.status).toBe(200);
  expect(muyeRes.json?.data?.products?.length).toBeGreaterThan(0);
  muyeProduct = muyeRes.json.data.products[0];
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
// 1. 未登录 GET /profile
// ---------------------------------------------------------------------------
test('V2-D04-01 未登录 GET /api/t/yinxing/profile 返回 synced: false 与 L0_GUEST', async () => {
  const res = await api('GET', '/api/t/yinxing/profile');
  expect(res.status).toBe(200);
  expect(res.json?.success).toBe(true);
  expect(res.json?.data?.synced).toBe(false);
  expect(res.json?.data?.profile).toBeNull();
  expect(res.json?.data?.consumerTier?.tier).toBe('L0_GUEST');
  expect(res.json?.data?.consumerTier?.level).toBe(0);
  expect(res.json?.data?.consumerTier?.capabilities?.canSyncProfileCloud).toBe(false);
});

// ---------------------------------------------------------------------------
// 2. 未登录 PUT /profile 返回 401 中文人话
// ---------------------------------------------------------------------------
test('V2-D04-02 未登录 PUT /api/t/yinxing/profile 返回 401 中文人话提示', async () => {
  const res = await api('PUT', '/api/t/yinxing/profile', {
    body: { preferredStyle: '奶油风', budgetMinYuan: 3000, budgetMaxYuan: 8000 },
  });
  expect(res.status).toBe(401);
  expect(res.json?.success).toBe(false);
  const errMsg = String(res.json?.error || '');
  expect(errMsg).toMatch(/[\u4e00-\u9fa5]/);
  expect(errMsg).toMatch(/登录/);
  expect(errMsg).not.toMatch(/TypeError|ReferenceError|SQLITE|stack/i);
});

// ---------------------------------------------------------------------------
// 3. OTP 登录后 GET /profile 识别为 L1_MEMBER 且可云端同步
// ---------------------------------------------------------------------------
test('V2-D04-03 客户 OTP 登录后 GET /api/t/yinxing/profile 返回 L1_MEMBER 与 canSyncProfileCloud: true', async () => {
  const auth = await loginCustomer('yinxing', '13900040003');
  // 仅携带会话 Cookie（未额外提交留资表单）
  const res = await api('GET', '/api/t/yinxing/profile', { cookie: auth.cookie });
  expect(res.status).toBe(200);
  expect(res.json?.data?.synced).toBe(true);
  expect(res.json?.data?.profile).toBeNull();
  expect(res.json?.data?.consumerTier?.capabilities?.canSyncProfileCloud).toBe(true);
  expect(res.json?.data?.consumerTier?.tier).toBe('L1_MEMBER');
  expect(res.json?.data?.consumerTier?.level).toBe(1);
});

// ---------------------------------------------------------------------------
// 4. PUT /profile 完整写入 + GET 读回 + SQLite 校验
// ---------------------------------------------------------------------------
test('V2-D04-04 PUT /api/t/yinxing/profile 保存完整偏好并 GET 与 SQLite 读回一致', async () => {
  const auth = await loginCustomer('yinxing', '13900040004');
  const payload = {
    preferredStyle: '中古奶油风',
    budgetMinYuan: 4500,
    budgetMaxYuan: 12000,
    roomType: '横厅客厅',
    roomSizeCm: '520x380',
    elderlyMode: true,
    lastProductId: yxProduct.id,
    lastProductName: yxProduct.name,
    lastSceneId: 'scene_demo_04',
    compareIds: [yxProduct.id, 'cmp_a', 'cmp_b'],
  };

  const putRes = await api('PUT', '/api/t/yinxing/profile', { body: payload, cookie: auth.cookie });
  expect(putRes.status).toBe(200);
  expect(putRes.json?.data?.synced).toBe(true);
  expect(putRes.json?.data?.profile).toMatchObject(payload);
  expect(putRes.json?.data?.profile?.updatedAt).toBeTruthy();

  const getRes = await api('GET', '/api/t/yinxing/profile', { cookie: auth.cookie });
  expect(getRes.status).toBe(200);
  expect(getRes.json?.data?.synced).toBe(true);
  expect(getRes.json?.data?.profile).toMatchObject(payload);

  const dbRow = withDb((db) => db.prepare(`
    SELECT cp.* FROM customer_profiles cp
    JOIN tenants t ON t.id = cp.tenant_id
    WHERE t.slug = 'yinxing' AND cp.user_id = ?
  `).get(auth.user.id));
  expect(dbRow).toBeTruthy();
  expect(dbRow.preferred_style).toBe('中古奶油风');
  expect(dbRow.budget_min_yuan).toBe(4500);
  expect(dbRow.budget_max_yuan).toBe(12000);
  expect(dbRow.room_type).toBe('横厅客厅');
  expect(dbRow.room_size_cm).toBe('520x380');
  expect(dbRow.elderly_mode).toBe(1);
  expect(dbRow.last_product_id).toBe(yxProduct.id);
  expect(dbRow.last_product_name).toBe(yxProduct.name);
  expect(dbRow.last_scene_id).toBe('scene_demo_04');
  expect(JSON.parse(dbRow.compare_ids_json)).toEqual([yxProduct.id, 'cmp_a', 'cmp_b']);
});

// ---------------------------------------------------------------------------
// 5. 模拟新设备（全新空 localStorage，仅带同一账号登录态）恢复云端档案
// ---------------------------------------------------------------------------
test('V2-D04-05 模拟新设备空 localStorage 仅带登录态从云端完整恢复档案', async ({ browser }) => {
  const auth = await loginCustomer('yinxing', '13900040005');
  const saved = {
    preferredStyle: '原木侘寂风',
    budgetMinYuan: 6000,
    budgetMaxYuan: 18000,
    roomType: '大平层客餐厅',
    roomSizeCm: '680x420',
    elderlyMode: true,
    lastProductId: yxProduct.id,
    lastProductName: yxProduct.name,
    compareIds: [yxProduct.id, 'cmp_new_dev'],
  };
  const putRes = await api('PUT', '/api/t/yinxing/profile', { body: saved, cookie: auth.cookie });
  expect(putRes.status).toBe(200);

  // 全新 BrowserContext（相当于另一台手机，localStorage 完全为空）
  const device2 = await browser.newContext({ viewport: { width: 390, height: 844 } });
  try {
    await device2.addCookies([{
      name: 'pf_cust_session',
      value: auth.token,
      domain: '127.0.0.1',
      path: '/',
      httpOnly: true,
      sameSite: 'Lax',
    }]);
    // 确认新设备在页面加载前 localStorage 为空，且加载后不含旧商品挑选记录
    const bootEmpty = await device2.addInitScript(() => {
      window.__d04InitialStorageLen = localStorage.length;
    });
    void bootEmpty;
    const page = await device2.newPage();
    await page.goto(`${BASE}/s/yinxing`, { waitUntil: 'networkidle' });

    const storageCheck = await page.evaluate(() => ({
      initialLen: window.__d04InitialStorageLen,
      state: JSON.parse(localStorage.getItem('tenant:yinxing:state-v2') || 'null'),
    }));
    expect(storageCheck.initialLen).toBe(0);
    expect(storageCheck.state?.productId || null).toBeNull();
    expect(storageCheck.state?.productName || null).toBeNull();
    expect(storageCheck.state?.roomUrl || null).toBeNull();

    // 通过页面内真实封装 window.AXING.api.getProfile() 拉取云端档案
    const recovered = await page.evaluate(() => window.AXING.api.getProfile());
    expect(recovered?.synced).toBe(true);
    expect(recovered?.profile).toMatchObject(saved);
  } finally {
    await device2.close();
  }
});

// ---------------------------------------------------------------------------
// 6. 跨租户档案隔离：同手机号在 longjiang-muye 看不到 yinxing 档案
// ---------------------------------------------------------------------------
test('V2-D04-06 跨租户档案隔离：同一手机号在 longjiang-muye 看不到 yinxing 偏好且互不覆盖', async () => {
  const phone = '13900040006';
  const yxAuth = await loginCustomer('yinxing', phone);
  const muyeAuth = await loginCustomer('longjiang-muye', phone);
  // 同一手机号映射到同一 user.id
  expect(muyeAuth.user.id).toBe(yxAuth.user.id);

  await api('PUT', '/api/t/yinxing/profile', {
    cookie: yxAuth.cookie,
    body: {
      preferredStyle: '银杏原木风',
      budgetMinYuan: 3000,
      budgetMaxYuan: 9000,
      roomType: '小三房客厅',
    },
  });

  // 慕野读取应为空档案，不能串入银杏数据
  const muyeEmpty = await api('GET', '/api/t/longjiang-muye/profile', { cookie: muyeAuth.cookie });
  expect(muyeEmpty.status).toBe(200);
  expect(muyeEmpty.json?.data?.synced).toBe(true);
  expect(muyeEmpty.json?.data?.profile).toBeNull();

  // 在慕野写入不同偏好后，银杏侧应保持原值不变
  const muyeWrite = await api('PUT', '/api/t/longjiang-muye/profile', {
    cookie: muyeAuth.cookie,
    body: {
      preferredStyle: '意式极简高定',
      budgetMinYuan: 20000,
      budgetMaxYuan: 60000,
      roomType: '别墅横厅',
      lastProductId: muyeProduct.id,
      lastProductName: muyeProduct.name,
    },
  });
  expect(muyeWrite.status).toBe(200);

  const yxCheck = await api('GET', '/api/t/yinxing/profile', { cookie: yxAuth.cookie });
  expect(yxCheck.json?.data?.profile?.preferredStyle).toBe('银杏原木风');
  expect(yxCheck.json?.data?.profile?.budgetMaxYuan).toBe(9000);

  const rowCount = withDb((db) => db.prepare(
    'SELECT COUNT(*) AS cnt FROM customer_profiles WHERE user_id = ?'
  ).get(yxAuth.user.id).cnt);
  expect(rowCount).toBe(2);
});

// ---------------------------------------------------------------------------
// 7. 跨租户会话令牌隔离
// ---------------------------------------------------------------------------
test('V2-D04-07 跨租户会话令牌隔离：yinxing 会话访问 longjiang-muye /profile 被视为未登录', async () => {
  const yxAuth = await loginCustomer('yinxing', '13900040007');
  await api('PUT', '/api/t/yinxing/profile', {
    cookie: yxAuth.cookie,
    body: { preferredStyle: '北欧清新' },
  });

  const crossGet = await api('GET', '/api/t/longjiang-muye/profile', {
    headers: { Authorization: `Bearer ${yxAuth.token}` },
  });
  expect(crossGet.status).toBe(200);
  expect(crossGet.json?.data?.synced).toBe(false);
  expect(crossGet.json?.data?.profile).toBeNull();
  expect(crossGet.json?.data?.consumerTier?.tier).toBe('L0_GUEST');

  const crossPut = await api('PUT', '/api/t/longjiang-muye/profile', {
    cookie: yxAuth.cookie,
    body: { preferredStyle: '越权篡改' },
  });
  expect(crossPut.status).toBe(401);
});

// ---------------------------------------------------------------------------
// 8. 局部更新保留既有字段不丢失
// ---------------------------------------------------------------------------
test('V2-D04-08 局部更新 PUT /profile 保留既有字段不丢失', async () => {
  const auth = await loginCustomer('yinxing', '13900040008');
  const initial = {
    preferredStyle: '现代简约',
    budgetMinYuan: 5000,
    budgetMaxYuan: 15000,
    roomType: '标准两房客厅',
    roomSizeCm: '400x320',
    elderlyMode: false,
    lastProductId: yxProduct.id,
    lastProductName: yxProduct.name,
    lastSceneId: 'sc_keep_08',
    compareIds: ['id_1', 'id_2'],
  };
  const r1 = await api('PUT', '/api/t/yinxing/profile', { body: initial, cookie: auth.cookie });
  expect(r1.status).toBe(200);

  // 仅更新 roomSizeCm 与 elderlyMode
  const r2 = await api('PUT', '/api/t/yinxing/profile', {
    body: { roomSizeCm: '460x360', elderlyMode: true },
    cookie: auth.cookie,
  });
  expect(r2.status).toBe(200);
  expect(r2.json?.data?.profile).toMatchObject({
    ...initial,
    roomSizeCm: '460x360',
    elderlyMode: true,
  });

  // 再 GET 复核
  const r3 = await api('GET', '/api/t/yinxing/profile', { cookie: auth.cookie });
  expect(r3.json?.data?.profile).toMatchObject({
    ...initial,
    roomSizeCm: '460x360',
    elderlyMode: true,
  });
});

// ---------------------------------------------------------------------------
// 9. 预算边界钳制
// ---------------------------------------------------------------------------
test('V2-D04-09 预算边界保护：budgetMaxYuan < budgetMinYuan 自动钳制且负值/超大值受限', async () => {
  const auth = await loginCustomer('yinxing', '13900040009');

  // 1) max < min
  const r1 = await api('PUT', '/api/t/yinxing/profile', {
    cookie: auth.cookie,
    body: { budgetMinYuan: 15000, budgetMaxYuan: 8000 },
  });
  expect(r1.status).toBe(200);
  expect(r1.json?.data?.profile?.budgetMinYuan).toBe(15000);
  expect(r1.json?.data?.profile?.budgetMaxYuan).toBe(15000);

  // 2) 负值与超大值
  const r2 = await api('PUT', '/api/t/yinxing/profile', {
    cookie: auth.cookie,
    body: { budgetMinYuan: -500, budgetMaxYuan: 99999999 },
  });
  expect(r2.status).toBe(200);
  expect(r2.json?.data?.profile?.budgetMinYuan).toBe(0);
  expect(r2.json?.data?.profile?.budgetMaxYuan).toBe(2000000);

  // 3) 先设置正常区间，再局部把 budgetMinYuan 抬高超过既有 budgetMaxYuan
  const r3 = await api('PUT', '/api/t/yinxing/profile', {
    cookie: auth.cookie,
    body: { budgetMinYuan: 3000, budgetMaxYuan: 8000 },
  });
  expect(r3.status).toBe(200);
  const r4 = await api('PUT', '/api/t/yinxing/profile', {
    cookie: auth.cookie,
    body: { budgetMinYuan: 12000 },
  });
  expect(r4.status).toBe(200);
  expect(r4.json?.data?.profile?.budgetMinYuan).toBe(12000);
  expect(r4.json?.data?.profile?.budgetMaxYuan).toBeGreaterThanOrEqual(12000);
});

// ---------------------------------------------------------------------------
// 10. compareIds 数量上限 6 个与空白过滤
// ---------------------------------------------------------------------------
test('V2-D04-10 compareIds 边界保护：过滤空白并上限截断为 6 个，非数组不破坏旧值', async () => {
  const auth = await loginCustomer('yinxing', '13900040010');
  const r1 = await api('PUT', '/api/t/yinxing/profile', {
    cookie: auth.cookie,
    body: { compareIds: ['p1', '  ', '', 'p2', 'p3', 'p4', 'p5', 'p6', 'p7', 'p8'] },
  });
  expect(r1.status).toBe(200);
  expect(r1.json?.data?.profile?.compareIds).toEqual(['p1', 'p2', 'p3', 'p4', 'p5', 'p6']);

  // 非数组输入应保留既有 6 个 compareIds
  const r2 = await api('PUT', '/api/t/yinxing/profile', {
    cookie: auth.cookie,
    body: { preferredStyle: '极简', compareIds: 'not-an-array' },
  });
  expect(r2.status).toBe(200);
  expect(r2.json?.data?.profile?.compareIds).toEqual(['p1', 'p2', 'p3', 'p4', 'p5', 'p6']);
});

// ---------------------------------------------------------------------------
// 11. XSS 载荷清洗
// ---------------------------------------------------------------------------
test('V2-D04-11 XSS 载荷清洗：文本字段与 SQLite 落库均清除 script/onerror/javascript', async () => {
  const auth = await loginCustomer('yinxing', '13900040011');
  const res = await api('PUT', '/api/t/yinxing/profile', {
    cookie: auth.cookie,
    body: {
      preferredStyle: '奶油风<script>alert(1)</script>',
      roomType: '<img src=x onerror=alert(2)>客厅',
      roomSizeCm: '400x300 javascript:alert(3)',
      lastProductName: '<b>云朵沙发</b><script>window.pwn=1</script>',
      compareIds: ['<script>alert(4)</script>cmp1'],
    },
  });
  expect(res.status).toBe(200);
  const p = res.json?.data?.profile;
  const serialized = JSON.stringify(p);
  expect(serialized).not.toMatch(/<script/i);
  expect(serialized).not.toMatch(/onerror\s*=/i);
  expect(serialized).not.toMatch(/javascript\s*:/i);
  expect(p.preferredStyle).toContain('奶油风');
  expect(p.roomType).toContain('客厅');
  expect(p.lastProductName).toContain('云朵沙发');

  const rawRow = withDb((db) => db.prepare(
    'SELECT * FROM customer_profiles WHERE user_id = ?'
  ).get(auth.user.id));
  const rawJson = JSON.stringify(rawRow);
  expect(rawJson).not.toMatch(/<script/i);
  expect(rawJson).not.toMatch(/onerror\s*=/i);
  expect(rawJson).not.toMatch(/javascript\s*:/i);
});

// ---------------------------------------------------------------------------
// 12. bootstrap consumerTier 四级跃迁
// ---------------------------------------------------------------------------
test('V2-D04-12 bootstrap 返回 consumerTier 从 L0_GUEST → L1_MEMBER → L2_LEAD_UNLOCKED → L3_VIP_PASSCODE 跃迁', async () => {
  // L0: 匿名访客
  const b0 = await api('GET', '/api/t/longjiang-muye/bootstrap');
  expect(b0.status).toBe(200);
  expect(b0.json?.data?.consumerTier).toMatchObject({ tier: 'L0_GUEST', level: 0 });
  expect(b0.json?.data?.consumerTier?.capabilities?.canViewUnlockedPrice).toBe(false);
  expect(b0.json?.data?.consumerTier?.capabilities?.canViewPrivateShowroom).toBe(false);
  expect(b0.json?.data?.consumerTier?.capabilities?.canSyncProfileCloud).toBe(false);

  // L1: OTP 登录后（未提交留资表单）
  const auth = await loginCustomer('longjiang-muye', '13900040012');
  const b1 = await api('GET', '/api/t/longjiang-muye/bootstrap', { cookie: auth.cookie });
  expect(b1.status).toBe(200);
  expect(b1.json?.data?.consumerTier).toMatchObject({ tier: 'L1_MEMBER', level: 1 });
  expect(b1.json?.data?.consumerTier?.capabilities?.canSyncProfileCloud).toBe(true);
  expect(b1.json?.data?.consumerTier?.capabilities?.canViewPrivateShowroom).toBe(false);

  // L2: 提交留资获取签名 Cookie
  const leadRes = await api('POST', '/api/t/longjiang-muye/leads', {
    cookie: auth.cookie,
    body: { leadType: 'appointment', customerName: '张先生', customerPhone: '13900040012', note: '周末看展' },
  });
  expect(leadRes.status).toBe(201);
  const leadCookie = cookiePair(findSetCookie(leadRes.setCookies, 'pf_lead_unlocked_longjiang-muye'));
  expect(leadCookie).toBeTruthy();

  const b2 = await api('GET', '/api/t/longjiang-muye/bootstrap', {
    cookie: `${auth.cookie}; ${leadCookie}`,
  });
  expect(b2.status).toBe(200);
  expect(b2.json?.data?.consumerTier).toMatchObject({ tier: 'L2_LEAD_UNLOCKED', level: 2 });
  expect(b2.json?.data?.consumerTier?.capabilities?.canViewUnlockedPrice).toBe(true);
  expect(b2.json?.data?.consumerTier?.capabilities?.canViewPrivateShowroom).toBe(false);

  // L3: 慕野私密新品馆口令 8899 解锁
  const passRes = await api('POST', '/api/t/longjiang-muye/unlock-passcode', {
    body: { passcode: '8899' },
  });
  expect(passRes.status).toBe(200);
  expect(passRes.json?.data?.unlocked).toBe(true);
  const passCookie = cookiePair(findSetCookie(passRes.setCookies, 'pf_passcode_longjiang-muye'));
  expect(passCookie).toBeTruthy();

  const b3 = await api('GET', '/api/t/longjiang-muye/bootstrap', {
    cookie: `${auth.cookie}; ${leadCookie}; ${passCookie}`,
  });
  expect(b3.status).toBe(200);
  expect(b3.json?.data?.consumerTier).toMatchObject({ tier: 'L3_VIP_PASSCODE', level: 3 });
  expect(b3.json?.data?.consumerTier?.capabilities?.canViewPrivateShowroom).toBe(true);
  expect(b3.json?.data?.consumerTier?.capabilities?.canSyncProfileCloud).toBe(true);
});

// ---------------------------------------------------------------------------
// 13. 伪造留资/口令 Cookie 防御
// ---------------------------------------------------------------------------
test('V2-D04-13 伪造 pf_lead_unlocked 与错误口令 Cookie 无法绕过 L0_GUEST', async () => {
  const forged = await api('GET', '/api/t/longjiang-muye/bootstrap', {
    cookie: 'pf_lead_unlocked_longjiang-muye=1; pf_passcode_longjiang-muye=8899',
  });
  expect(forged.status).toBe(200);
  expect(forged.json?.data?.leadUnlocked).toBe(false);
  expect(forged.json?.data?.passcodeUnlocked).toBe(false);
  expect(forged.json?.data?.consumerTier?.tier).toBe('L0_GUEST');

  // 错误口令返回 403 且不签发 Cookie
  const badPass = await api('POST', '/api/t/longjiang-muye/unlock-passcode', {
    body: { passcode: '0000' },
  });
  expect(badPass.status).toBe(403);
  expect(findSetCookie(badPass.setCookies, 'pf_passcode_longjiang-muye')).toBe('');

  // 从 yinxing 留资拿到的 Cookie 不可用于解锁 longjiang-muye
  const yxLead = await api('POST', '/api/t/yinxing/leads', {
    body: { leadType: 'appointment', customerName: '跨店测试', customerPhone: '13900040013' },
  });
  expect(yxLead.status).toBe(201);
  const yxCookieVal = cookiePair(findSetCookie(yxLead.setCookies, 'pf_lead_unlocked_yinxing')).split('=')[1];
  const crossReplay = await api('GET', '/api/t/longjiang-muye/bootstrap', {
    cookie: `pf_lead_unlocked_longjiang-muye=${yxCookieVal}`,
  });
  expect(crossReplay.json?.data?.leadUnlocked).toBe(false);
  expect(crossReplay.json?.data?.consumerTier?.tier).toBe('L0_GUEST');
});

// ---------------------------------------------------------------------------
// 14. localStorage 禁用降级
// ---------------------------------------------------------------------------
test('V2-D04-14 localStorage 禁用降级：抛 SecurityError 时页面无崩溃并可切换大字与请求云端档案', async ({ browser }) => {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const pageErrors = [];
  try {
    await ctx.addInitScript(() => {
      const blocked = () => { throw new DOMException('storage disabled', 'SecurityError'); };
      Object.defineProperty(Storage.prototype, 'getItem', { value: blocked, configurable: true });
      Object.defineProperty(Storage.prototype, 'setItem', { value: blocked, configurable: true });
    });
    const page = await ctx.newPage();
    page.on('pageerror', (err) => pageErrors.push(err.message));

    await page.goto(`${BASE}/s/yinxing`, { waitUntil: 'networkidle' });
    await expect(page.locator('#ax-first-visit-hint')).toBeVisible();
    expect(pageErrors).toEqual([]);

    // 大字模式切换不崩溃
    await page.locator('#elderlyToggle').click();
    await expect(page.locator('html')).toHaveClass(/ax-elderly/);
    expect(pageErrors).toEqual([]);

    // API 读取仍正常降级返回 L0_GUEST
    const prof = await page.evaluate(() => window.AXING.api.getProfile());
    expect(prof?.synced).toBe(false);
    expect(prof?.consumerTier?.tier).toBe('L0_GUEST');
  } finally {
    await ctx.close();
  }
});

// ---------------------------------------------------------------------------
// 15. 回访次数递增且租户隔离
// ---------------------------------------------------------------------------
test('V2-D04-15 回访次数递增且租户隔离：yinxing 1→2→3，longjiang-muye 独立从 1 开始', async ({ browser }) => {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
  try {
    const page = await ctx.newPage();
    await page.goto(`${BASE}/s/yinxing`, { waitUntil: 'networkidle' });
    await expect(page.locator('#ax-first-visit-hint')).toBeVisible();
    const v1 = await page.evaluate(() => JSON.parse(localStorage.getItem('tenant:yinxing:visit-v1')));
    expect(v1.visitCount).toBe(1);

    await page.reload({ waitUntil: 'networkidle' });
    await expect(page.locator('#ax-revisit-hint')).toBeVisible();
    await expect(page.locator('#ax-revisit-hint')).toContainText('第 2 次来访');

    await page.reload({ waitUntil: 'networkidle' });
    await expect(page.locator('#ax-revisit-hint')).toContainText('第 3 次来访');

    // 切换到慕野展厅应从第 1 次重新计数
    await page.goto(`${BASE}/s/longjiang-muye`, { waitUntil: 'networkidle' });
    await expect(page.locator('#ax-first-visit-hint')).toBeVisible();
    const muyeVisit = await page.evaluate(() => JSON.parse(localStorage.getItem('tenant:longjiang-muye:visit-v1')));
    expect(muyeVisit.visitCount).toBe(1);
    const yxVisitAgain = await page.evaluate(() => JSON.parse(localStorage.getItem('tenant:yinxing:visit-v1')));
    expect(yxVisitAgain.visitCount).toBe(3);
  } finally {
    await ctx.close();
  }
});

// ---------------------------------------------------------------------------
// 16. #ax-resume-card 上次挑选一键续接
// ---------------------------------------------------------------------------
test('V2-D04-16 #ax-resume-card 展示上次挑选商品并点击续接跳转到商品页', async ({ browser }) => {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
  try {
    const page = await ctx.newPage();
    await page.goto(`${BASE}/s/yinxing`, { waitUntil: 'networkidle' });
    await page.evaluate(({ id, name }) => {
      window.AXING.setState({ productId: id, productName: name });
    }, { id: yxProduct.id, name: yxProduct.name });

    await page.reload({ waitUntil: 'networkidle' });
    const card = page.locator('#ax-resume-card');
    const btn = page.locator('#ax-resume-last-btn');
    await expect(card).toBeVisible();
    await expect(btn).toContainText(`继续看「${yxProduct.name}」`);

    const box = await btn.boundingBox();
    expect(box && box.height).toBeGreaterThanOrEqual(44);

    await btn.click();
    await expect(page.locator('#view-products')).toHaveClass(/active/);
    const stateAfter = await page.evaluate(() => window.AXING.state.inspectProductId);
    expect(stateAfter).toBe(yxProduct.id);
  } finally {
    await ctx.close();
  }
});

// ---------------------------------------------------------------------------
// 17. 长辈大字模式跨刷新持久且租户隔离
// ---------------------------------------------------------------------------
test('V2-D04-17 长辈大字模式在 yinxing 跨刷新持久且不污染 longjiang-muye', async ({ browser }) => {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
  try {
    const page = await ctx.newPage();
    await page.goto(`${BASE}/s/yinxing`, { waitUntil: 'networkidle' });
    await expect(page.locator('html')).not.toHaveClass(/ax-elderly/);

    await page.locator('#elderlyToggle').click();
    await expect(page.locator('html')).toHaveClass(/ax-elderly/);
    await expect(page.locator('#elderlyToggle')).toHaveAttribute('aria-pressed', 'true');

    await page.reload({ waitUntil: 'networkidle' });
    await expect(page.locator('html')).toHaveClass(/ax-elderly/);
    await expect(page.locator('#elderlyToggle')).toHaveAttribute('aria-pressed', 'true');

    await page.goto(`${BASE}/s/longjiang-muye`, { waitUntil: 'networkidle' });
    await expect(page.locator('html')).not.toHaveClass(/ax-elderly/);
    await expect(page.locator('#elderlyToggle')).toHaveAttribute('aria-pressed', 'false');
  } finally {
    await ctx.close();
  }
});

// ---------------------------------------------------------------------------
// 18. 方案保存/修改/删除跨租户隔离
// ---------------------------------------------------------------------------
test('V2-D04-18 搭配方案（scenes）保存/修改/删除闭环且跨租户严格隔离', async () => {
  const phone = '13900040018';
  const yxAuth = await loginCustomer('yinxing', phone);
  const muyeAuth = await loginCustomer('longjiang-muye', phone);

  const created = await api('POST', '/api/t/yinxing/scenes', {
    cookie: yxAuth.cookie,
    body: {
      title: '银杏三口之家方案',
      roomUrl: '/images/default-room.jpg',
      items: [{ productId: yxProduct.id, name: yxProduct.name }],
    },
  });
  expect(created.status).toBe(201);
  const sceneId = created.json?.data?.id;
  expect(sceneId).toBeTruthy();

  // 修改
  const patched = await api('PATCH', `/api/t/yinxing/scenes/${sceneId}`, {
    cookie: yxAuth.cookie,
    body: { title: '银杏更新后方案', items: [{ productId: yxProduct.id, name: yxProduct.name, qty: 2 }] },
  });
  expect(patched.status).toBe(200);
  expect(patched.json?.data?.scene?.title).toBe('银杏更新后方案');
  expect(patched.json?.data?.scene?.items?.[0]?.qty).toBe(2);

  // 同手机号在另一租户列表不可见，且跨租户 PATCH/DELETE 返回 404
  const muyeList = await api('GET', '/api/t/longjiang-muye/scenes', { cookie: muyeAuth.cookie });
  expect(muyeList.status).toBe(200);
  expect(muyeList.json?.data?.scenes?.some((s) => s.id === sceneId)).toBe(false);

  const crossPatch = await api('PATCH', `/api/t/longjiang-muye/scenes/${sceneId}`, {
    cookie: muyeAuth.cookie,
    body: { title: '跨租户修改' },
  });
  expect(crossPatch.status).toBe(404);

  const crossDel = await api('DELETE', `/api/t/longjiang-muye/scenes/${sceneId}`, {
    cookie: muyeAuth.cookie,
  });
  expect(crossDel.status).toBe(404);

  // 原租户删除并核验 DB 真正移除
  const del = await api('DELETE', `/api/t/yinxing/scenes/${sceneId}`, { cookie: yxAuth.cookie });
  expect(del.status).toBe(200);
  expect(del.json?.data?.deleted).toBe(true);

  const rowAfter = withDb((db) => db.prepare('SELECT id FROM scenes WHERE id = ?').get(sceneId));
  expect(rowAfter).toBeUndefined();
});

// ---------------------------------------------------------------------------
// 19. 搭配方案越权修改/删除防御
// ---------------------------------------------------------------------------
test('V2-D04-19 他人越权 PATCH/DELETE 搭配方案返回 403 且数据未变更', async () => {
  const owner = await loginCustomer('yinxing', '13900040019');
  const attacker = await loginCustomer('yinxing', '13900040029');

  const created = await api('POST', '/api/t/yinxing/scenes', {
    cookie: owner.cookie,
    body: { title: '主人专属方案', items: [{ productId: yxProduct.id }] },
  });
  expect(created.status).toBe(201);
  const sceneId = created.json?.data?.id;

  const badPatch = await api('PATCH', `/api/t/yinxing/scenes/${sceneId}`, {
    cookie: attacker.cookie,
    body: { title: '恶意改名' },
  });
  expect(badPatch.status).toBe(403);
  expect(String(badPatch.json?.error || '')).toMatch(/无权/);

  const badDel = await api('DELETE', `/api/t/yinxing/scenes/${sceneId}`, {
    cookie: attacker.cookie,
  });
  expect(badDel.status).toBe(403);
  expect(String(badDel.json?.error || '')).toMatch(/无权/);

  const dbRow = withDb((db) => db.prepare('SELECT title FROM scenes WHERE id = ?').get(sceneId));
  expect(dbRow?.title).toBe('主人专属方案');
});

// ---------------------------------------------------------------------------
// 20. 登出后旧 token 读取 /profile 回到 synced: false
// ---------------------------------------------------------------------------
test('V2-D04-20 登出后 SQLite 会话删除且旧 token 读取 /profile 回到 synced: false 与 L0_GUEST', async () => {
  const auth = await loginCustomer('yinxing', '13900040020');
  const save = await api('PUT', '/api/t/yinxing/profile', {
    cookie: auth.cookie,
    body: { preferredStyle: '登出前保存风格', roomType: '主卧' },
  });
  expect(save.status).toBe(200);

  const beforeSess = withDb((db) => db.prepare('SELECT token FROM sessions WHERE token = ?').get(auth.token));
  expect(beforeSess?.token).toBe(auth.token);

  const logout = await api('POST', '/api/t/yinxing/auth/logout', { cookie: auth.cookie });
  expect(logout.status).toBe(200);
  expect(logout.json?.data?.loggedOut).toBe(true);

  const afterSess = withDb((db) => db.prepare('SELECT token FROM sessions WHERE token = ?').get(auth.token));
  expect(afterSess).toBeUndefined();

  // 使用旧 Bearer token 与旧 Cookie 读取均应回到未登录 L0_GUEST
  const staleBearer = await api('GET', '/api/t/yinxing/profile', {
    headers: { Authorization: `Bearer ${auth.token}` },
  });
  expect(staleBearer.status).toBe(200);
  expect(staleBearer.json?.data?.synced).toBe(false);
  expect(staleBearer.json?.data?.profile).toBeNull();
  expect(staleBearer.json?.data?.consumerTier?.tier).toBe('L0_GUEST');

  const staleCookie = await api('GET', '/api/t/yinxing/profile', { cookie: auth.cookie });
  expect(staleCookie.status).toBe(200);
  expect(staleCookie.json?.data?.synced).toBe(false);
  expect(staleCookie.json?.data?.profile).toBeNull();

  const stalePut = await api('PUT', '/api/t/yinxing/profile', {
    cookie: auth.cookie,
    body: { preferredStyle: '过期写入' },
  });
  expect(stalePut.status).toBe(401);
});
