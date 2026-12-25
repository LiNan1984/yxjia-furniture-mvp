// D08 · 多租户隔离与商家工作台（20 条）
// 自带 3567 端口服务器 + 临时 SQLite；离线确定性（CHAT_GUIDE_FAKE_MODEL=1、清空所有外部 key）。
import { test, expect } from '@playwright/test';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..', '..');
const PORT = 3567;
const BASE = `http://127.0.0.1:${PORT}`;
const DB_PATH = path.join(os.tmpdir(), `yxjia-dim08-${Date.now()}.sqlite`);

const MUYE_ID = 't_longjiang_muye';
const YINXING_ID = 't_yinxing';
const MUYE_PHONE = '13900008888';
const YINXING_PHONE = '13359140982';
const DEMO_PASSWORD = '123456';

let child = null;
const serverLogs = [];

test.setTimeout(45000);

async function assertPortFree(port) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/products`, { signal: AbortSignal.timeout(800) });
    if (res.status > 0) throw new Error(`端口 ${port} 已被占用，拒绝静默假绿！`);
  } catch (err) {
    if (String(err?.message || '').includes('拒绝静默假绿')) throw err;
  }
}

async function waitForServer(timeoutMs = 20000) {
  const started = Date.now();
  for (;;) {
    if (child && child.exitCode !== null) {
      throw new Error(`服务提前退出 exit=${child.exitCode}\n${serverLogs.slice(-20).join('')}`);
    }
    try {
      const r = await fetch(`${BASE}/api/products`, { signal: AbortSignal.timeout(1000) });
      if (r.status === 200) return;
    } catch { /* 还没起来 */ }
    if (Date.now() - started > timeoutMs) {
      throw new Error(`服务启动超时\n${serverLogs.slice(-20).join('')}`);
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

async function login(phone, password) {
  const res = await api('/api/studio/login', { method: 'POST', body: { phone, password } });
  const data = res.json?.data || {};
  const setCookie = res.headers.get('set-cookie') || '';
  const cookiePair = setCookie.split(';')[0];
  return { res, token: data.token || '', user: data.user || null, activeTenant: data.activeTenant || null, cookie: cookiePair };
}

async function ownerLogin() {
  return login(MUYE_PHONE, DEMO_PASSWORD);
}

async function yinxingLogin() {
  return login(YINXING_PHONE, DEMO_PASSWORD);
}

async function createProduct(token, overrides = {}) {
  const res = await api('/api/studio/products', {
    method: 'POST',
    token,
    body: {
      name: 'D08 测试沙发',
      categoryId: 'sofa',
      minRetailPriceYuan: 3999,
      showroomLevel: 'public',
      status: 'on_sale',
      coverImage: '/images/sofa-1.jpg',
      ...overrides,
    },
  });
  return { res, product: res.json?.data?.product || null };
}

async function deleteProduct(token, id) {
  try {
    return await api(`/api/studio/products/${encodeURIComponent(id)}`, { method: 'DELETE', token });
  } catch {
    return null;
  }
}

function rawRequest(pathname, { method = 'GET', headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port: PORT, path: pathname, method, headers }, (res) => {
      let body = '';
      res.on('data', (c) => { body += c; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
    });
    r.on('error', reject);
    r.end();
  });
}

const STACK_LEAK_RE = /\/Users\/|node_modules|\.js:\d+|SyntaxError|at\s+\w+\s+\(/;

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
  // 不设 NODE_ENV=test：server.js 在 NODE_ENV=test 下不 listen
  delete env.NODE_ENV;

  child = spawn('node', ['src/server.js'], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout.on('data', (d) => serverLogs.push(String(d)));
  child.stderr.on('data', (d) => serverLogs.push(String(d)));
  await waitForServer();
});

test.afterAll(async () => {
  await stopServer();
  for (const suffix of ['', '-shm', '-wal']) {
    try { fs.rmSync(DB_PATH + suffix, { force: true }); } catch { /* ignore */ }
  }
});

// ---------------------------------------------------------------------------
// 1. 登录 / 会话 / 鉴权
// ---------------------------------------------------------------------------
test('D08-01 商家正确手机号密码登录成功并返回 studio token 与当前租户', async () => {
  const { res, token, user, activeTenant, cookie } = await ownerLogin();
  expect(res.status).toBe(200);
  expect(res.json?.success).toBe(true);
  expect(token).toMatch(/^pf_[0-9a-f]{56}$/);
  expect(user?.phone).toBe(MUYE_PHONE);
  expect(activeTenant?.id).toBe(MUYE_ID);
  expect(activeTenant?.slug).toBe('longjiang-muye');
  expect(activeTenant?.tenantType).toBe('factory');
  const tenants = res.json?.data?.tenants || [];
  expect(tenants.some((t) => t.tenantId === MUYE_ID && t.role === 'owner')).toBe(true);
  const setCookie = res.headers.get('set-cookie') || '';
  expect(setCookie).toContain('pf_studio_session=');
  expect(setCookie).toContain('HttpOnly');
  expect(cookie.startsWith('pf_studio_session=')).toBe(true);
});

test('D08-02 错误密码与不存在手机号均返回 401 且提示一致（不泄露账号是否存在）', async () => {
  const wrongPw = await api('/api/studio/login', {
    method: 'POST',
    body: { phone: MUYE_PHONE, password: 'wrong-password-000' },
  });
  expect(wrongPw.status).toBe(401);
  expect(wrongPw.json?.success).toBe(false);
  expect(wrongPw.json?.error).toBe('手机号或密码不正确');
  expect(wrongPw.json?.data).toBeUndefined();

  const noUser = await api('/api/studio/login', {
    method: 'POST',
    body: { phone: '13811112222', password: DEMO_PASSWORD },
  });
  expect(noUser.status).toBe(401);
  expect(noUser.json?.error).toBe(wrongPw.json?.error);
  expect(noUser.headers.get('set-cookie') || '').not.toContain('pf_studio_session=pf_');
});

test('D08-03 /studio/me 返回当前商家、角色与租户列表（Bearer 与 Cookie 双通道均可）', async () => {
  const { token, cookie } = await ownerLogin();

  const viaBearer = await api('/api/studio/me', { token });
  expect(viaBearer.status).toBe(200);
  const me = viaBearer.json?.data;
  expect(me?.user?.phone).toBe(MUYE_PHONE);
  expect(me?.role).toBe('owner');
  expect(me?.activeTenant?.id).toBe(MUYE_ID);
  expect(me?.activeTenant?.name).toContain('慕野');
  expect(Array.isArray(me?.tenants)).toBe(true);
  expect(me.tenants.some((t) => t.tenantId === MUYE_ID && t.role === 'owner')).toBe(true);
  expect(JSON.stringify(me)).not.toContain('password_hash');

  const viaCookie = await api('/api/studio/me', { cookie });
  expect(viaCookie.status).toBe(200);
  expect(viaCookie.json?.data?.activeTenant?.id).toBe(MUYE_ID);
});

test('D08-18 未登录访问商家工作台受保护接口一律 401 人话', async () => {
  const cases = [
    ['GET', '/api/studio/me'],
    ['GET', '/api/studio/dashboard'],
    ['GET', '/api/studio/products'],
    ['POST', '/api/studio/products'],
    ['GET', '/api/studio/leads'],
    ['GET', '/api/studio/avatars'],
    ['GET', '/api/studio/network/overview'],
    ['GET', '/api/studio/staff'],
    ['PUT', '/api/studio/settings'],
  ];
  for (const [method, pathname] of cases) {
    const res = await api(pathname, { method, body: method === 'GET' ? undefined : {} });
    expect(res.status, `${method} ${pathname}`).toBe(401);
    expect(res.json?.success, `${method} ${pathname}`).toBe(false);
    expect(res.json?.error, `${method} ${pathname}`).toBe('请先登录商家工作台');
  }
});

test('D08-17 登出后原 token 立即失效且清除 studio Cookie', async () => {
  const { token } = await ownerLogin();
  const before = await api('/api/studio/me', { token });
  expect(before.status).toBe(200);

  const logout = await api('/api/studio/logout', { method: 'POST', token });
  expect(logout.status).toBe(200);
  expect(logout.json?.success).toBe(true);
  const setCookie = logout.headers.get('set-cookie') || '';
  expect(setCookie).toContain('pf_studio_session=');
  expect(setCookie).toContain('Max-Age=0');

  const after = await api('/api/studio/me', { token });
  expect(after.status).toBe(401);
  expect(after.json?.error).toBe('请先登录商家工作台');
});

// ---------------------------------------------------------------------------
// 2. 多租户隔离
// ---------------------------------------------------------------------------
test('D08-04 商品列表只返回本租户商品，不混入其它租户数据', async () => {
  const yx = await yinxingLogin();
  expect(yx.res.status).toBe(200);
  const markerName = `D08-隔离标记-${Date.now()}`;
  const created = await createProduct(yx.token, { name: markerName });
  expect(created.res.status).toBe(201);
  const markerId = created.product?.productId || created.product?.id;

  try {
    const muye = await ownerLogin();
    const list = await api('/api/studio/products', { token: muye.token });
    expect(list.status).toBe(200);
    const data = list.json?.data;
    expect(Array.isArray(data?.ownProducts)).toBe(true);
    const ids = data.ownProducts.map((p) => p.productId || p.id);
    expect(ids).not.toContain(markerId);
    expect(data.ownProducts.some((p) => p.name === markerName)).toBe(false);
    // 慕野自有商品仍在列表中
    expect(ids).toContain('p_muye_cloud_sofa');
    expect(data.total).toBe(data.ownProducts.length + data.sourcedProducts.length);

    // C 端也不能通过慕野展厅访问银杏的商品
    const crossPublic = await api(`/api/t/longjiang-muye/products/${encodeURIComponent(markerId)}`);
    expect(crossPublic.status).toBe(404);
  } finally {
    await deleteProduct(yx.token, markerId);
  }
});

test('D08-05 跨租户商品读写删一律 404（PATCH / SKU / DELETE 均绑定 tenant_id）', async () => {
  const yx = await yinxingLogin();
  const created = await createProduct(yx.token, { name: 'D08-跨租户目标商品' });
  expect(created.res.status).toBe(201);
  const targetId = created.product?.productId || created.product?.id;

  try {
    const muye = await ownerLogin();

    const patch = await api(`/api/studio/products/${encodeURIComponent(targetId)}`, {
      method: 'PATCH',
      token: muye.token,
      body: { name: '被越权改名', status: 'off_shelf' },
    });
    expect(patch.status).toBe(404);
    expect(patch.json?.success).toBe(false);

    const skus = await api(`/api/studio/products/${encodeURIComponent(targetId)}/skus`, {
      method: 'PUT',
      token: muye.token,
      body: { skus: [{ specLabel: '越权规格', retailPriceYuan: 1 }] },
    });
    expect(skus.status).toBe(404);

    const del = await api(`/api/studio/products/${encodeURIComponent(targetId)}`, {
      method: 'DELETE',
      token: muye.token,
    });
    expect(del.status).toBe(404);

    // 原租户商品完好未被篡改
    const yxList = await api('/api/studio/products', { token: yx.token });
    const still = yxList.json?.data?.ownProducts.find((p) => (p.productId || p.id) === targetId);
    expect(still?.name).toBe('D08-跨租户目标商品');
    expect(still?.status).toBe('on_sale');
  } finally {
    await deleteProduct(yx.token, targetId);
  }
});

// ---------------------------------------------------------------------------
// 3. 商品 CRUD 与 C 端可见性
// ---------------------------------------------------------------------------
test('D08-06 创建商品后商家列表与 C 端展厅均可见', async () => {
  const muye = await ownerLogin();
  const name = `D08-新建沙发-${Date.now()}`;
  const created = await createProduct(muye.token, { name, minRetailPriceYuan: 5888 });
  expect(created.res.status).toBe(201);
  const id = created.product?.productId || created.product?.id;
  expect(id).toBeTruthy();
  expect(created.product?.name).toBe(name);
  expect(created.product?.retailPriceFen).toBe(588800);

  try {
    const list = await api('/api/studio/products', { token: muye.token });
    const hit = list.json?.data?.ownProducts.find((p) => (p.productId || p.id) === id);
    expect(hit).toBeTruthy();
    expect(hit.name).toBe(name);

    const publicList = await api('/api/t/longjiang-muye/products?limit=60');
    expect(publicList.status).toBe(200);
    expect(publicList.json?.data?.products.some((p) => (p.productId || p.id) === id)).toBe(true);

    const detail = await api(`/api/t/longjiang-muye/products/${encodeURIComponent(id)}`);
    expect(detail.status).toBe(200);
    expect(detail.json?.data?.product?.name).toBe(name);
  } finally {
    await deleteProduct(muye.token, id);
  }
});

test('D08-07 上下架切换生效：下架后 C 端列表与详情不可见，重新上架恢复', async () => {
  const muye = await ownerLogin();
  const created = await createProduct(muye.token, { name: 'D08-上下架测试沙发' });
  expect(created.res.status).toBe(201);
  const id = created.product?.productId || created.product?.id;

  try {
    const off = await api(`/api/studio/products/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      token: muye.token,
      body: { status: 'off_shelf' },
    });
    expect(off.status).toBe(200);
    expect(off.json?.data?.product?.status).toBe('off_shelf');

    const publicDetailOff = await api(`/api/t/longjiang-muye/products/${encodeURIComponent(id)}`);
    expect(publicDetailOff.status).toBe(404);
    const publicListOff = await api('/api/t/longjiang-muye/products?limit=60');
    expect(publicListOff.json?.data?.products.some((p) => (p.productId || p.id) === id)).toBe(false);

    // 商家侧仍能看到下架商品
    const studioList = await api('/api/studio/products', { token: muye.token });
    const studioHit = studioList.json?.data?.ownProducts.find((p) => (p.productId || p.id) === id);
    expect(studioHit?.status).toBe('off_shelf');

    const on = await api(`/api/studio/products/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      token: muye.token,
      body: { status: 'on_sale' },
    });
    expect(on.status).toBe(200);
    expect(on.json?.data?.product?.status).toBe('on_sale');

    const publicDetailOn = await api(`/api/t/longjiang-muye/products/${encodeURIComponent(id)}`);
    expect(publicDetailOn.status).toBe(200);
    expect(publicDetailOn.json?.data?.product?.name).toBe('D08-上下架测试沙发');
  } finally {
    await deleteProduct(muye.token, id);
  }
});

test('D08-08 删除商品后商家列表消失、C 端详情 404，重复删除返回 404', async () => {
  const muye = await ownerLogin();
  const created = await createProduct(muye.token, { name: 'D08-待删除商品' });
  expect(created.res.status).toBe(201);
  const id = created.product?.productId || created.product?.id;

  const del = await api(`/api/studio/products/${encodeURIComponent(id)}`, { method: 'DELETE', token: muye.token });
  expect(del.status).toBe(200);
  expect(del.json?.data?.deleted).toBe(true);
  expect(del.json?.data?.id).toBe(id);

  const publicDetail = await api(`/api/t/longjiang-muye/products/${encodeURIComponent(id)}`);
  expect(publicDetail.status).toBe(404);

  const list = await api('/api/studio/products', { token: muye.token });
  expect(list.json?.data?.ownProducts.some((p) => (p.productId || p.id) === id)).toBe(false);

  const delAgain = await api(`/api/studio/products/${encodeURIComponent(id)}`, { method: 'DELETE', token: muye.token });
  expect(delAgain.status).toBe(404);
  expect(delAgain.json?.success).toBe(false);
});

test('D08-09 导购（guide）角色删除商品 403，且查看商品时被剥离批发价/成本价', async () => {
  const owner = await ownerLogin();
  const guidePhone = '13900007701';
  const add = await api('/api/studio/staff', {
    method: 'POST',
    token: owner.token,
    body: { phone: guidePhone, nickname: 'D08导购小王', password: '123456', role: 'guide' },
  });
  expect(add.status).toBe(201);
  expect(add.json?.data?.member?.role).toBe('guide');

  const guide = await login(guidePhone, '123456');
  expect(guide.res.status).toBe(200);
  const me = await api('/api/studio/me', { token: guide.token });
  expect(me.json?.data?.role).toBe('guide');
  expect(me.json?.data?.activeTenant?.id).toBe(MUYE_ID);

  const created = await createProduct(owner.token, {
    name: 'D08-导购权限测试商品',
    wholesalePriceYuan: 2000,
    costPriceYuan: 1500,
  });
  expect(created.res.status).toBe(201);
  const id = created.product?.productId || created.product?.id;

  try {
    const del = await api(`/api/studio/products/${encodeURIComponent(id)}`, { method: 'DELETE', token: guide.token });
    expect(del.status).toBe(403);
    expect(del.json?.success).toBe(false);
    expect(del.json?.error).toContain('无权');

    // 商品仍在
    const ownerList = await api('/api/studio/products', { token: owner.token });
    expect(ownerList.json?.data?.ownProducts.some((p) => (p.productId || p.id) === id)).toBe(true);

    // 导购可见商品，但敏感价格字段被剥离
    const guideList = await api('/api/studio/products', { token: guide.token });
    expect(guideList.status).toBe(200);
    const guideHit = guideList.json?.data?.ownProducts.find((p) => (p.productId || p.id) === id);
    expect(guideHit).toBeTruthy();
    expect(guideHit.wholesalePriceFen).toBeUndefined();
    expect(guideHit.costPriceFen).toBeUndefined();
    for (const sku of guideHit.skus || []) {
      expect(sku.wholesalePriceFen).toBeUndefined();
      expect(sku.costPriceFen).toBeUndefined();
    }
  } finally {
    await deleteProduct(owner.token, id);
  }
});

// ---------------------------------------------------------------------------
// 4. 线索 / 公海 / 形象 / 设置 / 网络
// ---------------------------------------------------------------------------
test('D08-10 线索列表与状态流转（new → contacted → visited）且跨租户改线索 404', async () => {
  const owner = await ownerLogin();
  const ownerMe = await api('/api/studio/me', { token: owner.token });
  const ownerUserId = ownerMe.json?.data?.user?.id;
  const leadPhone = '13800138001';

  const created = await api('/api/t/longjiang-muye/leads', {
    method: 'POST',
    body: {
      customerName: 'D08线索顾客',
      customerPhone: leadPhone,
      leadType: 'appointment',
      visitDate: '2026-12-26',
      visitSlot: '10:00-11:00',
      note: 'D08 线索状态流转',
    },
  });
  expect(created.status).toBe(201);
  const leadId = created.json?.data?.id;
  expect(leadId).toBeTruthy();

  const list = await api('/api/studio/leads', { token: owner.token });
  expect(list.status).toBe(200);
  const found = list.json?.data?.leads.find((l) => l.id === leadId);
  expect(found).toBeTruthy();
  expect(found.status).toBe('new');
  expect(found.poolState).toBe('pool');
  expect(found.assignedUserId).toBeNull();
  expect(found.customerPhone).toBe(leadPhone);
  expect(found.maskedPhone).toBe('138****8001');
  expect(list.json?.data?.stats?.total).toBeGreaterThanOrEqual(1);
  expect(list.json?.data?.stats?.publicPool).toBeGreaterThanOrEqual(1);

  const toContacted = await api(`/api/studio/leads/${encodeURIComponent(leadId)}`, {
    method: 'PATCH',
    token: owner.token,
    body: { status: 'contacted', note: '已电话联系，约周六到店' },
  });
  expect(toContacted.status).toBe(200);
  const contacted = toContacted.json?.data?.lead;
  expect(contacted?.status).toBe('contacted');
  expect(contacted?.assignedUserId).toBe(ownerUserId);
  expect(contacted?.firstContactedAt).toBeTruthy();
  expect(contacted?.poolState).toBe('claimed');

  const toVisited = await api(`/api/studio/leads/${encodeURIComponent(leadId)}`, {
    method: 'PATCH',
    token: owner.token,
    body: { status: 'visited' },
  });
  expect(toVisited.status).toBe(200);
  expect(toVisited.json?.data?.lead?.status).toBe('visited');

  const visitedList = await api('/api/studio/leads?status=visited', { token: owner.token });
  expect(visitedList.json?.data?.leads.some((l) => l.id === leadId)).toBe(true);

  // 其它租户（银杏）不能修改慕野的线索
  const yx = await yinxingLogin();
  const cross = await api(`/api/studio/leads/${encodeURIComponent(leadId)}`, {
    method: 'PATCH',
    token: yx.token,
    body: { status: 'won' },
  });
  expect(cross.status).toBe(404);
  expect(cross.json?.success).toBe(false);
});

test('D08-11 线索认领后进入 mine，超时未跟进可回收至公海并累计回收次数', async () => {
  const owner = await ownerLogin();
  const ownerMe = await api('/api/studio/me', { token: owner.token });
  const ownerUserId = ownerMe.json?.data?.user?.id;

  const created = await api('/api/t/longjiang-muye/leads', {
    method: 'POST',
    body: {
      customerName: 'D08公海顾客',
      customerPhone: '13800138002',
      leadType: 'tryon_radar',
      note: 'D08 公海认领回收',
    },
  });
  expect(created.status).toBe(201);
  const leadId = created.json?.data?.id;

  const poolBefore = await api('/api/studio/leads?pool=pool', { token: owner.token });
  expect(poolBefore.json?.data?.leads.some((l) => l.id === leadId)).toBe(true);

  const claim = await api(`/api/studio/leads/${encodeURIComponent(leadId)}/claim`, {
    method: 'POST',
    token: owner.token,
    body: {},
  });
  expect(claim.status).toBe(200);
  expect(claim.json?.data?.assignedUserId).toBe(ownerUserId);
  expect(claim.json?.data?.leadId).toBe(leadId);

  const mine = await api('/api/studio/leads?pool=mine', { token: owner.token });
  const mineLead = mine.json?.data?.leads.find((l) => l.id === leadId);
  expect(mineLead?.poolState).toBe('claimed');
  expect(mineLead?.assignedUserId).toBe(ownerUserId);

  await new Promise((r) => setTimeout(r, 30));
  const reclaim = await api('/api/studio/leads/pool/reclaim', {
    method: 'POST',
    token: owner.token,
    body: { timeoutMinutes: 0 },
  });
  expect(reclaim.status).toBe(200);
  expect(reclaim.json?.data?.leadIds).toContain(leadId);
  expect(reclaim.json?.data?.reclaimedCount).toBeGreaterThanOrEqual(1);

  const after = await api('/api/studio/leads', { token: owner.token });
  const back = after.json?.data?.leads.find((l) => l.id === leadId);
  expect(back?.assignedUserId).toBeNull();
  expect(back?.poolState).toBe('pool');
  expect(back?.reclaimedCount).toBeGreaterThanOrEqual(1);
  expect(back?.note).toContain('公海');
});

test('D08-12 形象列表只含本租户形象，PATCH 更新可持久化，跨租户改形象 404', async () => {
  const owner = await ownerLogin();
  const list = await api('/api/studio/avatars', { token: owner.token });
  expect(list.status).toBe(200);
  const avatars = list.json?.data?.avatars || [];
  expect(avatars.length).toBeGreaterThanOrEqual(1);
  expect(avatars.every((a) => a.tenantId === MUYE_ID)).toBe(true);
  expect(avatars.some((a) => a.id === 'av_muye_lin')).toBe(true);

  const newName = `林主编D08-${Date.now() % 10000}`;
  const patch = await api('/api/studio/avatars/av_muye_lin', {
    method: 'PATCH',
    token: owner.token,
    body: { name: newName, greetingText: '您好，我是 D08 更新后的主理人问候。', speechRate: 1.1 },
  });
  expect(patch.status).toBe(200);
  expect(patch.json?.data?.avatar?.name).toBe(newName);
  expect(patch.json?.data?.avatar?.greetingText).toBe('您好，我是 D08 更新后的主理人问候。');
  expect(patch.json?.data?.avatar?.speechRate).toBe(1.1);

  const listAfter = await api('/api/studio/avatars', { token: owner.token });
  const persisted = listAfter.json?.data?.avatars.find((a) => a.id === 'av_muye_lin');
  expect(persisted?.name).toBe(newName);
  expect(persisted?.greetingText).toBe('您好，我是 D08 更新后的主理人问候。');

  // 跨租户：用慕野 token 修改银杏的形象 → 404
  const cross = await api('/api/studio/avatars/av_yinxing_axing', {
    method: 'PATCH',
    token: owner.token,
    body: { name: '越权改名' },
  });
  expect(cross.status).toBe(404);
  expect(cross.json?.success).toBe(false);
});

test('D08-13 dashboard 统计字段完整且与商品/线索实时列表一致', async () => {
  const owner = await ownerLogin();
  const dash = await api('/api/studio/dashboard', { token: owner.token });
  expect(dash.status).toBe(200);
  const d = dash.json?.data;
  expect(d?.tenant?.id).toBe(MUYE_ID);
  expect(d?.role).toBe('owner');
  expect(d?.subscription?.planCode).toBeTruthy();
  expect(d?.subscription?.status).toBe('active');
  expect(Array.isArray(d?.latestRadar)).toBe(true);
  expect(Array.isArray(d?.avatars)).toBe(true);

  const m = d?.metrics || {};
  for (const key of [
    'todayLeadsCount', 'totalLeadsCount', 'totalTryons', 'cacheHits', 'cacheHitRate',
    'ownProductsCount', 'draftProductsCount', 'sourcedProductsCount', 'onSaleProductsCount',
    'activeAvatarsCount',
  ]) {
    expect(typeof m[key], `metrics.${key}`).toBe('number');
    expect(Number.isFinite(m[key]), `metrics.${key} finite`).toBe(true);
    expect(m[key], `metrics.${key} >= 0`).toBeGreaterThanOrEqual(0);
  }
  expect(m.cacheHitRate).toBeGreaterThanOrEqual(0);
  expect(m.cacheHitRate).toBeLessThanOrEqual(100);
  expect(m.onSaleProductsCount).toBe(m.ownProductsCount + m.sourcedProductsCount);

  const ns = d?.networkSummary || {};
  for (const key of ['downstreamStoresCount', 'upstreamFactoriesCount', 'claimedListingsCount']) {
    expect(typeof ns[key], `networkSummary.${key}`).toBe('number');
    expect(ns[key]).toBeGreaterThanOrEqual(0);
  }

  // 与实时列表交叉校验
  const products = await api('/api/studio/products?status=on_sale', { token: owner.token });
  expect(m.ownProductsCount).toBe(products.json?.data?.ownProducts.length);
  const leads = await api('/api/studio/leads?limit=200', { token: owner.token });
  expect(m.totalLeadsCount).toBe(leads.json?.data?.stats?.total);
  expect(m.activeAvatarsCount).toBe(d.avatars.filter((a) => a.status === 'active').length);
});

test('D08-14 商家设置更新后持久化到 /me 与 C 端展厅，且脱敏不泄露展厅口令', async () => {
  const owner = await ownerLogin();
  const meBefore = await api('/api/studio/me', { token: owner.token });
  const original = meBefore.json?.data?.activeTenant;
  const newName = `佛山龙江·慕野D08-${Date.now() % 100000}`;

  try {
    const put = await api('/api/studio/settings', {
      method: 'PUT',
      token: owner.token,
      body: {
        name: newName,
        slogan: 'D08 设置持久化验证',
        contactPhone: MUYE_PHONE,
        businessHours: '09:00 - 21:00',
        privacyConfig: { roomRetentionDays: 30 },
      },
    });
    expect(put.status).toBe(200);
    expect(put.json?.data?.tenant?.name).toBe(newName);
    expect(put.json?.data?.tenant?.slogan).toBe('D08 设置持久化验证');
    expect(put.json?.data?.tenant?.businessHours).toBe('09:00 - 21:00');
    expect(put.json?.data?.tenant?.privacyConfig?.roomRetentionDays).toBe(30);

    const meAfter = await api('/api/studio/me', { token: owner.token });
    expect(meAfter.json?.data?.activeTenant?.name).toBe(newName);
    expect(meAfter.json?.data?.activeTenant?.slogan).toBe('D08 设置持久化验证');

    const boot = await api('/api/t/longjiang-muye/bootstrap');
    expect(boot.status).toBe(200);
    expect(boot.json?.data?.tenant?.name).toBe(newName);
    expect(boot.json?.data?.tenant?.businessHours).toBe('09:00 - 21:00');
    expect(boot.json?.data?.tenant?.privacyConfig?.roomRetentionDays).toBe(30);
    // 展厅口令绝不能下发到 C 端
    expect(boot.json?.data?.tenant?.privacyConfig?.showroomPasscode).toBeUndefined();
    expect(JSON.stringify(boot.json)).not.toContain('8899');
  } finally {
    await api('/api/studio/settings', {
      method: 'PUT',
      token: owner.token,
      body: {
        name: original?.name || '佛山龙江·慕野意式极简工厂',
        slogan: original?.slogan || '',
        businessHours: original?.businessHours || '08:30 – 19:30（展厅接待需预约）',
        privacyConfig: { roomRetentionDays: original?.privacyConfig?.roomRetentionDays || 90 },
      },
    });
  }
});

test('D08-15 网络概览字段完整：工厂可见下游门店与邀请码，且不含下游顾客手机号等 PII', async () => {
  const owner = await ownerLogin();
  const ov = await api('/api/studio/network/overview', { token: owner.token });
  expect(ov.status).toBe(200);
  const d = ov.json?.data;
  expect(d?.tenantType).toBe('factory');
  expect(Array.isArray(d?.downstreamLinks)).toBe(true);
  expect(Array.isArray(d?.invites)).toBe(true);
  expect(Array.isArray(d?.hotProducts)).toBe(true);
  expect(Array.isArray(d?.upstreamLinks)).toBe(true);
  expect(Array.isArray(d?.claimedListings)).toBe(true);

  const downstream = d.downstreamLinks.find((l) => l.retailerSlug === 'yinxing');
  expect(downstream).toBeTruthy();
  expect(downstream.retailerName).toContain('银杏');
  expect(downstream.status).toBe('active');
  expect(typeof downstream.activeListingCount).toBe('number');
  expect(typeof downstream.aggregateTryonCount).toBe('number');
  expect(downstream.customerPhone).toBeUndefined();
  expect(downstream.customerName).toBeUndefined();

  const invite = d.invites.find((i) => i.code === 'MUYE2026');
  expect(invite).toBeTruthy();
  expect(typeof invite.maxUses).toBe('number');
  expect(typeof invite.usedCount).toBe('number');

  expect(d.hotProducts.length).toBeGreaterThanOrEqual(1);
  for (const hp of d.hotProducts) {
    expect(hp.productId).toBeTruthy();
    expect(typeof hp.tryonCount).toBe('number');
    expect(typeof hp.activeStoreCount).toBe('number');
  }

  // 上游工厂视角绝不泄露下游门店顾客手机号（测试在 D08-10/11 写入的线索手机号）
  const text = JSON.stringify(d);
  expect(text).not.toContain('13800138001');
  expect(text).not.toContain('13800138002');
  expect(text).not.toContain('customerPhone');

  // 门店视角：银杏可见上游慕野厂
  const yx = await yinxingLogin();
  const yxOv = await api('/api/studio/network/overview', { token: yx.token });
  expect(yxOv.status).toBe(200);
  expect(yxOv.json?.data?.upstreamLinks.some((l) => l.factoryTenantId === MUYE_ID)).toBe(true);
  expect(yxOv.json?.data?.claimedListings.length).toBeGreaterThanOrEqual(1);
});

// ---------------------------------------------------------------------------
// 5. 安全防护与校验
// ---------------------------------------------------------------------------
test('D08-16 路径穿越防护：静态/上传路径不泄露源码，商品主图拒绝穿越与跨租户上传路径', async () => {
  const traversalPaths = [
    '/uploads/tenants/..%2f..%2fpackage.json',
    '/uploads/tenants/%2e%2e/%2e%2e/package.json',
    '/uploads/tenants/t_longjiang_muye/%2e%2e/%2e%2e/%2e%2e/package.json',
    '/uploads/%2e%2e/package.json',
    '/studio/%2e%2e/%2e%2e/server.js',
    '/studio/..%2f..%2fpackage.json',
  ];
  for (const p of traversalPaths) {
    const r = await rawRequest(p);
    const body = String(r.body || '');
    expect(body, `不应泄露 package.json (${p})`).not.toContain('"dependencies"');
    expect(body, `不应泄露 server.js (${p})`).not.toContain('createStudioRouter');
    expect(body, `不应泄露源码 (${p})`).not.toContain('import express');
    if (r.status === 200) {
      // 唯一允许的 200 是 /studio SPA 兜底返回 index.html
      expect(String(r.headers['content-type'] || '')).toContain('text/html');
      expect(body).toContain('<!DOCTYPE html');
    } else {
      expect(r.status).toBeGreaterThanOrEqual(400);
    }
  }

  const owner = await ownerLogin();
  const badCovers = [
    '/uploads/tenants/t_longjiang_muye/../../package.json',
    '/uploads/tenants/t_longjiang_muye/%2e%2e/%2e%2e/package.json',
    '/uploads/tenants/t_yinxing/rooms/stolen.jpg',
    '/images/../package.json',
    'javascript:alert(1)',
  ];
  for (const coverImage of badCovers) {
    const res = await api('/api/studio/products', {
      method: 'POST',
      token: owner.token,
      body: { name: 'D08-非法主图', coverImage },
    });
    expect(res.status, `coverImage=${coverImage}`).toBe(400);
    expect(res.json?.success, `coverImage=${coverImage}`).toBe(false);
    expect(res.json?.error, `coverImage=${coverImage}`).toMatch(/不合法/);
  }

  // 相册 gallery 同样必须过 URL 白名单（不能借 gallery 绕过 coverImage 校验）
  const badGallery = [
    '/uploads/tenants/t_longjiang_muye/../../package.json',
    '/uploads/tenants/t_yinxing/rooms/stolen.jpg',
    'javascript:alert(1)',
  ];
  for (const galleryItem of badGallery) {
    const res = await api('/api/studio/products', {
      method: 'POST',
      token: owner.token,
      body: { name: 'D08-非法相册', coverImage: '/images/sofa-1.jpg', gallery: [galleryItem] },
    });
    expect(res.status, `gallery=${galleryItem}`).toBe(400);
    expect(res.json?.error, `gallery=${galleryItem}`).toMatch(/不合法/);
  }

  // 已创建商品 PATCH 相册也拒绝越权路径
  const created = await createProduct(owner.token, { name: 'D08-相册校验商品' });
  expect(created.res.status).toBe(201);
  const createdId = created.product?.productId || created.product?.id;
  try {
    const patchBad = await api(`/api/studio/products/${encodeURIComponent(createdId)}`, {
      method: 'PATCH',
      token: owner.token,
      body: { gallery: ['/uploads/tenants/t_yinxing/rooms/stolen.jpg'] },
    });
    expect(patchBad.status).toBe(400);
    expect(patchBad.json?.error).toMatch(/不合法/);
  } finally {
    await deleteProduct(owner.token, createdId);
  }

  // 批量导入（catalog_import）里的非法主图/相册不得落库
  const ingest = await api('/api/studio/products/batch-ingest', {
    method: 'POST',
    token: owner.token,
    body: {
      mode: 'catalog_import',
      items: [{
        name: 'D08-批量导入安全校验',
        coverImage: 'javascript:alert(1)',
        gallery: ['/uploads/tenants/t_yinxing/rooms/stolen.jpg', '/images/sofa-1.jpg'],
      }],
    },
  });
  expect(ingest.status).toBe(201);
  const imported = ingest.json?.data?.products?.[0];
  const importedId = imported?.productId || imported?.id;
  try {
    expect(imported?.coverImage).toMatch(/^\/images\//);
    expect(imported?.coverImage).not.toContain('javascript');
    expect(imported?.gallery).toEqual(['/images/sofa-1.jpg']);
  } finally {
    await deleteProduct(owner.token, importedId);
  }
});

test('D08-19 非法输入返回 400 中文人话且不泄露堆栈/英文内部错误', async () => {
  const owner = await ownerLogin();
  const cases = [
    {
      path: '/api/studio/register',
      body: { phone: '12345', password: '123456', name: '测试工厂' },
      expectRe: /手机号/,
    },
    {
      path: '/api/studio/register',
      body: { phone: '13911112223', password: '123', name: '测试工厂' },
      expectRe: /密码/,
    },
    {
      path: '/api/studio/register',
      body: { phone: '13911112224', password: '123456', name: 'A' },
      expectRe: /名称/,
    },
    {
      path: '/api/studio/login',
      body: { phone: '', password: '' },
      expectRe: /手机号和密码/,
    },
    {
      path: '/api/studio/products',
      token: owner.token,
      body: { name: '   ', categoryId: 'sofa' },
      expectRe: /商品名称/,
    },
    {
      path: '/api/studio/staff',
      token: owner.token,
      body: { phone: 'abc', nickname: '测试导购', role: 'guide' },
      expectRe: /导购手机号/,
    },
    {
      path: '/api/studio/staff',
      token: owner.token,
      body: { phone: '13911112225', password: '12', role: 'guide' },
      expectRe: /密码/,
    },
    {
      path: '/api/studio/settings',
      method: 'PUT',
      token: owner.token,
      body: { notifyConfig: { wecomWebhookUrl: 'http://127.0.0.1:9000/hook' } },
      expectRe: /HTTPS/,
    },
    {
      path: '/api/studio/settings',
      method: 'PUT',
      token: owner.token,
      body: { notifyConfig: { webhookUrl: 'http://169.254.169.254/latest/meta-data' } },
      expectRe: /HTTPS/,
    },
    {
      path: '/api/studio/network/claim',
      token: owner.token,
      body: { inviteCode: '' },
      expectRe: /邀请码/,
    },
  ];
  for (const c of cases) {
    const res = await api(c.path, {
      method: c.method || 'POST',
      token: c.token || '',
      body: c.body,
    });
    const label = `${c.method || 'POST'} ${c.path}`;
    expect(res.status, label).toBe(400);
    expect(res.json?.success, label).toBe(false);
    expect(res.json?.error, label).toMatch(c.expectRe);
    expect(res.json?.error, label).toMatch(/[一-龥]/);
    expect(res.text, label).not.toMatch(STACK_LEAK_RE);
  }
});

test('D08-20 /studio 商家工作台页面加载 200，未登录展示登录壳且无 pageerror', async ({ page }) => {
  const pageErrors = [];
  page.on('pageerror', (err) => pageErrors.push(String(err?.message || err)));

  const resp = await page.goto(`${BASE}/studio`, { waitUntil: 'networkidle' });
  expect(resp?.status()).toBe(200);
  expect(resp?.headers()['content-type'] || '').toContain('text/html');

  await expect(page.locator('#auth-shell')).toBeVisible({ timeout: 10000 });
  await expect(page.locator('#login-form')).toBeVisible();
  await expect(page.locator('#login-phone')).toBeVisible();
  await expect(page.locator('#studio-shell')).toBeHidden();
  await expect(page.locator('#boot-screen')).toBeHidden();
  await expect(page.locator('#login-submit-btn')).toBeVisible();

  const title = await page.title();
  expect(title.length).toBeGreaterThan(0);

  // 关键静态资源可加载
  const jsResp = await page.request.get(`${BASE}/studio/js/studio-app.js`);
  expect(jsResp.status()).toBe(200);
  expect(jsResp.headers()['content-type'] || '').toContain('javascript');
  const cssResp = await page.request.get(`${BASE}/studio/css/studio.css`);
  expect(cssResp.status()).toBe(200);

  expect(pageErrors).toEqual([]);
});
