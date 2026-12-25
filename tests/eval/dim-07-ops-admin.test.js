/**
 * D07 维度：运营管理后台（端口 3566）
 *
 * 覆盖：/api/ops/* 鉴权（未登录/错误密码/普通用户/混合 Cookie）、overview 统计口径与财务对账、
 * tenants 挂起/恢复与 C 端联动、ledger 分页与字段、takedowns 工单全流程、retention-cleanup dryRun、
 * system/readiness、非法参数 400 人话、未知路由 404 JSON、重复挂起/恢复幂等、/ops 前端页面。
 */
import { test, expect } from '@playwright/test';
import { spawn } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { DatabaseSync } from 'node:sqlite';
import { assertPortFree } from './helpers/assert-port-free.mjs';
import { EDGE_TABLES_SQL } from '../../src/platform/db/sqlite.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..', '..');
const PORT = 3566;
const BASE = `http://127.0.0.1:${PORT}`;
const OPS_PHONE = '13800000001';
const OPS_PASSWORD = 'ops123456';

let serverProc = null;
let dbPath = '';
let serverLog = '';
let opsToken = '';
let opsCookie = '';

async function waitReady(timeoutMs = 25000) {
  const started = Date.now();
  for (;;) {
    try {
      const r = await fetch(`${BASE}/api/products`);
      if (r.ok) return;
    } catch { /* 尚未监听 */ }
    if (Date.now() - started > timeoutMs) {
      throw new Error(`D07 server 未在预期时间内就绪；日志: ${serverLog.slice(-800)}`);
    }
    await new Promise((r) => setTimeout(r, 200));
  }
}

async function req(urlPath, { method = 'GET', token, cookie, body, rawBody, headers = {} } = {}) {
  const h = { ...headers };
  if (token) h.Authorization = `Bearer ${token}`;
  if (cookie) h.Cookie = cookie;
  let payload;
  if (rawBody !== undefined) {
    payload = rawBody;
    if (!h['Content-Type']) h['Content-Type'] = 'application/json';
  } else if (body !== undefined) {
    payload = JSON.stringify(body);
    if (!h['Content-Type']) h['Content-Type'] = 'application/json';
  }
  const res = await fetch(`${BASE}${urlPath}`, { method, headers: h, body: payload });
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { /* 非 JSON */ }
  return { status: res.status, headers: res.headers, json, text };
}

function cookiePairFrom(res, name) {
  const raw = res.headers.get('set-cookie') || '';
  const part = raw.split(/,(?=\s*[a-zA-Z0-9_-]+=)/).map((s) => s.trim()).find((s) => s.startsWith(`${name}=`));
  return part ? part.split(';')[0] : '';
}

async function loginOps() {
  const r = await req('/api/ops/login', { method: 'POST', body: { phone: OPS_PHONE, password: OPS_PASSWORD } });
  const token = r.json?.data?.token || '';
  return { r, token, cookie: cookiePairFrom(r, 'pf_ops_session') };
}

function withDb(fn) {
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA busy_timeout = 5000;');
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

function insertLedger({
  tenantId = 't_yinxing',
  eventType = 'tryon_call',
  refId = 'ref_dim07',
  provider = 'ark',
  modelId = 'dim07-model',
  units = 1,
  unitType = 'call',
  costMicro = 0,
  quotaDelta = 0,
  createdAt = new Date().toISOString(),
} = {}) {
  return withDb((db) => {
    const r = db.prepare(`
      INSERT INTO usage_ledger (
        tenant_id, event_type, ref_id, provider, model_id,
        units, unit_type, upstream_cost_micro, billed_quota_delta, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(tenantId, eventType, refId, provider, modelId, units, unitType, costMicro, quotaDelta, createdAt);
    return Number(r.lastInsertRowid);
  });
}

function insertTryonJob({ id, tenantId = 't_yinxing', cacheHit = 0, resultGrade = 'real_ai', status = 'completed' }) {
  withDb((db) => {
    db.prepare(`
      INSERT INTO tryon_jobs (id, tenant_id, cache_key, cache_hit, status, result_grade, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(id, tenantId, `ck_${id}`, cacheHit, status, resultGrade, new Date().toISOString());
  });
}

test.beforeAll(async () => {
  await assertPortFree(PORT);
  dbPath = path.join(os.tmpdir(), `yxjia-dim07-${Date.now()}.sqlite`);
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
      DATABASE_URL: '',
      DB_DRIVER: '',
      NODE_ENV: '',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  serverProc.stdout.on('data', (c) => { serverLog += c.toString('utf8'); });
  serverProc.stderr.on('data', (c) => { serverLog += c.toString('utf8'); });
  await waitReady();
  const { token, cookie } = await loginOps();
  expect(token, '超管种子账号应能登录').toBeTruthy();
  opsToken = token;
  opsCookie = cookie;
});

test.afterAll(async () => {
  if (serverProc && !serverProc.killed) {
    serverProc.kill('SIGTERM');
    await new Promise((resolve) => {
      const t = setTimeout(() => { try { serverProc.kill('SIGKILL'); } catch { /* ignore */ } resolve(); }, 3000);
      serverProc.once('exit', () => { clearTimeout(t); resolve(); });
    });
  }
  for (const suffix of ['', '-wal', '-shm']) {
    try { fs.unlinkSync(`${dbPath}${suffix}`); } catch { /* ignore */ }
  }
});

/* ==================== D07-01 ~ D07-20 ==================== */

test('D07-01 未登录访问 /api/ops/overview 等运维接口一律返回 401 人话 JSON', async () => {
  for (const p of ['/api/ops/overview', '/api/ops/me', '/api/ops/tenants', '/api/ops/ledger']) {
    const r = await req(p);
    expect(r.status, `${p} 未登录应 401`).toBe(401);
    expect(r.headers.get('content-type') || '').toContain('application/json');
    expect(r.json?.success).toBe(false);
    expect(r.json?.error).toContain('超级管理员');
  }
  const bad = await req('/api/ops/me', { token: 'pf_forged_token' });
  expect(bad.status).toBe(401);
  expect(bad.json?.success).toBe(false);
});

test('D07-02 错误密码或缺少凭据登录返回 401/400 且不下发会话 Cookie', async () => {
  const wrongPw = await req('/api/ops/login', { method: 'POST', body: { phone: OPS_PHONE, password: 'wrong-password' } });
  expect(wrongPw.status).toBe(401);
  expect(wrongPw.json?.success).toBe(false);
  expect(wrongPw.json?.error).toContain('密码错误');
  expect(wrongPw.headers.get('set-cookie')).toBeNull();

  const wrongPhone = await req('/api/ops/login', { method: 'POST', body: { phone: '13999999999', password: OPS_PASSWORD } });
  expect(wrongPhone.status).toBe(401);
  expect(wrongPhone.json?.success).toBe(false);

  const missing = await req('/api/ops/login', { method: 'POST', body: {} });
  expect(missing.status).toBe(400);
  expect(missing.json?.success).toBe(false);
  expect(missing.json?.error).toContain('手机号');
});

test('D07-03 正确登录返回 token 与 pf_ops_session Cookie，/me 200，登出后 token 失效', async () => {
  const { r, token, cookie } = await loginOps();
  expect(r.status).toBe(200);
  expect(r.json?.success).toBe(true);
  expect(token).toMatch(/^pf_[a-f0-9]{20,}$/);
  expect(cookie).toMatch(/^pf_ops_session=pf_/);
  expect(r.headers.get('set-cookie') || '').toContain('HttpOnly');
  expect(r.json?.data?.user?.maskedPhone).toBe('138****0001');
  expect(r.json?.data?.user?.isPlatformAdmin).toBe(true);

  const meBearer = await req('/api/ops/me', { token });
  expect(meBearer.status).toBe(200);
  expect(meBearer.json?.data?.user?.id).toBe('u_ops_admin');
  expect(meBearer.json?.data?.user?.isPlatformAdmin).toBe(true);

  const meCookie = await req('/api/ops/me', { cookie });
  expect(meCookie.status).toBe(200);
  expect(meCookie.json?.data?.user?.phone).toBe(OPS_PHONE);

  const out = await req('/api/ops/logout', { method: 'POST', token });
  expect(out.status).toBe(200);
  expect(out.headers.get('set-cookie') || '').toMatch(/pf_ops_session=;.*Max-Age=0/);

  const afterLogout = await req('/api/ops/me', { token });
  expect(afterLogout.status).toBe(401);
});

test('D07-04 overview 返回 tenants/tryon/network/financials/recentLedger/plans 完整结构', async () => {
  const r = await req('/api/ops/overview', { token: opsToken });
  expect(r.status).toBe(200);
  const d = r.json?.data;
  expect(d).toBeTruthy();
  for (const key of ['tenants', 'tryon', 'network', 'financials', 'recentLedger', 'plans']) {
    expect(d, `overview 缺少 ${key}`).toHaveProperty(key);
  }
  expect(typeof d.tenants.total).toBe('number');
  expect(d.tenants.total).toBeGreaterThanOrEqual(3);
  expect(typeof d.tryon.totalTryons).toBe('number');
  expect(typeof d.tryon.cacheHitRate).toBe('number');
  expect(typeof d.network.totalLeads).toBe('number');
  expect(typeof d.network.activeSupplyLinks).toBe('number');
  expect(d.network.activeSupplyLinks).toBeGreaterThanOrEqual(1);
  expect(typeof d.financials.totalArrFen).toBe('number');
  expect(typeof d.financials.totalUpstreamCostYuan).toBe('number');
  expect(typeof d.financials.grossMarginPct).toBe('number');
  expect(Array.isArray(d.recentLedger)).toBe(true);
  expect(Array.isArray(d.plans)).toBe(true);
  const planCodes = d.plans.map((p) => p.planCode);
  for (const code of ['trial', 'store_398', 'standard_2480', 'factory_6800', 'flagship_19800']) {
    expect(planCodes).toContain(code);
  }
  for (const p of d.plans) {
    expect(typeof p.annualPriceFen).toBe('number');
    expect(typeof p.quotaTryonTotal).toBe('number');
    expect(typeof p.name).toBe('string');
  }
});

test('D07-05 overview 租户总数/类型分布与 /tenants 列表完全一致', async () => {
  const [ov, list] = await Promise.all([
    req('/api/ops/overview', { token: opsToken }),
    req('/api/ops/tenants', { token: opsToken }),
  ]);
  expect(ov.status).toBe(200);
  expect(list.status).toBe(200);
  const tenants = list.json?.data?.tenants || [];
  expect(list.json?.data?.total).toBe(tenants.length);
  expect(tenants.length).toBe(3);
  const t = ov.json.data.tenants;
  expect(t.total).toBe(tenants.length);
  expect(t.active).toBe(tenants.filter((x) => x.status === 'active').length);
  expect(t.pendingReview).toBe(tenants.filter((x) => x.status === 'pending_review').length);
  expect(t.suspended).toBe(tenants.filter((x) => x.status === 'suspended').length);
  expect(t.factoryCount).toBe(tenants.filter((x) => x.tenantType === 'factory').length);
  expect(t.retailerCount).toBe(tenants.filter((x) => x.tenantType === 'retailer').length);
  expect(t.hybridCount).toBe(tenants.filter((x) => x.tenantType === 'hybrid').length);
});

test('D07-06 overview financials 与 usage_ledger 账本汇总、订阅 ARR 对账一致', async () => {
  insertLedger({ tenantId: 't_yinxing', modelId: 'dim07-fin-a', costMicro: 12345 });
  insertLedger({ tenantId: 't_longjiang_muye', modelId: 'dim07-fin-b', costMicro: 6789 });

  const [ov, ledger] = await Promise.all([
    req('/api/ops/overview', { token: opsToken }),
    req('/api/ops/ledger?limit=200', { token: opsToken }),
  ]);
  expect(ov.status).toBe(200);
  expect(ledger.status).toBe(200);
  const rows = ledger.json.data.ledger;
  expect(rows.length).toBe(ledger.json.data.total);
  const sumCost = rows.reduce((s, x) => s + Number(x.upstreamCostMicro || 0), 0);
  expect(sumCost).toBeGreaterThanOrEqual(12345 + 6789);
  const f = ov.json.data.financials;
  expect(f.totalUpstreamCostMicro).toBe(sumCost);
  expect(f.totalUpstreamCostYuan).toBe(Number((sumCost / 10000).toFixed(4)));

  const arrFen = withDb((db) => Number(db.prepare("SELECT COALESCE(SUM(annual_price_fen), 0) AS s FROM subscriptions WHERE status = 'active'").get().s));
  expect(f.totalArrFen).toBe(arrFen);
  expect(f.totalArrYuan).toBe(Number((arrFen / 100).toFixed(2)));
  expect(f.grossProfitYuan).toBe(Number((f.totalArrYuan - f.totalUpstreamCostYuan).toFixed(2)));
  const expectedMargin = f.totalArrYuan > 0
    ? Number((((f.totalArrYuan - f.totalUpstreamCostYuan) / f.totalArrYuan) * 100).toFixed(2))
    : 100;
  expect(f.grossMarginPct).toBe(expectedMargin);

  const recentIds = ov.json.data.recentLedger.map((x) => x.id);
  expect(recentIds).toContain(rows[0].id);
});

test('D07-07 /tenants 返回 3 个种子租户及订阅/统计字段，并支持状态/类型/关键词筛选', async () => {
  const r = await req('/api/ops/tenants', { token: opsToken });
  expect(r.status).toBe(200);
  const tenants = r.json.data.tenants;
  const slugs = tenants.map((t) => t.slug).sort();
  expect(slugs).toEqual(['longjiang-muye', 'nankang-songhe', 'yinxing']);

  const yx = tenants.find((t) => t.slug === 'yinxing');
  expect(yx.id).toBe('t_yinxing');
  expect(yx.name).toBe('银杏家具体验店');
  expect(yx.tenantType).toBe('retailer');
  expect(yx.status).toBe('active');
  expect(yx.subscription.planCode).toBe('store_398');
  expect(yx.subscription.annualPriceFen).toBe(39800);
  expect(yx.subscription.quotaTryonTotal).toBe(240);
  expect(typeof yx.stats.onSaleProducts).toBe('number');
  expect(yx.stats.onSaleProducts).toBeGreaterThan(0);
  expect(yx.stats.activeAvatars).toBeGreaterThanOrEqual(1);
  expect(typeof yx.stats.upstreamCostYuan).toBe('number');
  expect(yx.storeUrl).toBe('/s/yinxing');

  const factory = await req('/api/ops/tenants?type=factory', { token: opsToken });
  expect(factory.json.data.tenants.map((t) => t.slug).sort()).toEqual(['longjiang-muye', 'nankang-songhe']);

  const q = await req('/api/ops/tenants?q=松鹤', { token: opsToken });
  expect(q.json.data.total).toBe(1);
  expect(q.json.data.tenants[0].slug).toBe('nankang-songhe');

  const active = await req('/api/ops/tenants?status=active', { token: opsToken });
  expect(active.json.data.total).toBe(3);
});

test('D07-08 挂起租户后 C 端 /api/t/:slug/products 与 bootstrap 立即 404', async () => {
  const patch = await req('/api/ops/tenants/t_nankang_songhe', {
    method: 'PATCH', token: opsToken, body: { status: 'suspended' },
  });
  expect(patch.status).toBe(200);
  expect(patch.json.data.tenant.status).toBe('suspended');

  const products = await req('/api/t/nankang-songhe/products');
  expect(products.status).toBe(404);
  expect(products.json?.success).toBe(false);
  expect(products.json?.error).toContain('暂停');

  const bootstrap = await req('/api/t/nankang-songhe/bootstrap');
  expect(bootstrap.status).toBe(404);

  // 还原，避免影响后续用例
  const restore = await req('/api/ops/tenants/t_nankang_songhe', {
    method: 'PATCH', token: opsToken, body: { status: 'active' },
  });
  expect(restore.status).toBe(200);
  expect(restore.json.data.tenant.status).toBe('active');
});

test('D07-09 挂起后恢复上线，C 端展厅 200 且商品列表恢复', async () => {
  const suspend = await req('/api/ops/tenants/t_longjiang_muye', {
    method: 'PATCH', token: opsToken, body: { status: 'suspended' },
  });
  expect(suspend.status).toBe(200);
  expect((await req('/api/t/longjiang-muye/products')).status).toBe(404);

  const restore = await req('/api/ops/tenants/t_longjiang_muye', {
    method: 'PATCH', token: opsToken, body: { status: 'active' },
  });
  expect(restore.status).toBe(200);
  expect(restore.json.data.tenant.status).toBe('active');

  const products = await req('/api/t/longjiang-muye/products');
  expect(products.status).toBe(200);
  expect(products.json?.success).toBe(true);
  expect(Array.isArray(products.json?.data?.products)).toBe(true);
  expect(products.json.data.products.length).toBeGreaterThan(0);

  const boot = await req('/api/t/longjiang-muye/bootstrap');
  expect(boot.status).toBe(200);
  expect(boot.json?.data?.tenant?.slug).toBe('longjiang-muye');

  const list = await req('/api/ops/tenants?q=longjiang', { token: opsToken });
  expect(list.json.data.tenants[0].status).toBe('active');
});

test('D07-10 普通顾客/商家 token 访问 ops 被拒；混合 Cookie 下 ops 会话仍可用且不越权', async () => {
  // 顾客 OTP 登录
  const phone = '13800138007';
  const sc = await req('/api/t/yinxing/auth/send-code', { method: 'POST', body: { phone } });
  expect(sc.status).toBe(200);
  const code = sc.json.data.devCode;
  expect(code).toMatch(/^\d{6}$/);
  const custLogin = await req('/api/t/yinxing/auth/login', { method: 'POST', body: { phone, code } });
  expect(custLogin.status).toBe(200);
  const custToken = custLogin.json.data.token;
  const custCookie = cookiePairFrom(custLogin, 'pf_cust_session');
  expect(custCookie).toContain('pf_cust_session=');

  const custBearer = await req('/api/ops/overview', { token: custToken });
  expect([401, 403]).toContain(custBearer.status);
  expect(custBearer.json?.success).toBe(false);

  const custOnlyCookie = await req('/api/ops/overview', { cookie: custCookie });
  expect([401, 403]).toContain(custOnlyCookie.status);

  // 商家 owner token
  const studioLogin = await req('/api/studio/login', { method: 'POST', body: { phone: '13359140982', password: '123456' } });
  expect(studioLogin.status).toBe(200);
  const studioToken = studioLogin.json.data.token;
  const studioBearer = await req('/api/ops/me', { token: studioToken });
  expect([401, 403]).toContain(studioBearer.status);

  // 同浏览器同时有顾客 Cookie 与超管 Cookie：ops 请求必须按 pf_ops_session 解析
  const freshOps = await loginOps();
  const mixed = await req('/api/ops/me', { cookie: `${custCookie}; ${freshOps.cookie}` });
  expect(mixed.status).toBe(200);
  expect(mixed.json.data.user.id).toBe('u_ops_admin');

  // 同时带顾客 Bearer 时仍必须拒绝（Bearer 优先，不可提权）
  const bearerWins = await req('/api/ops/me', { token: custToken, cookie: freshOps.cookie });
  expect([401, 403]).toContain(bearerWins.status);
});

test('D07-11 /ledger 支持 limit/offset 分页，返回 total 与完整账本字段', async () => {
  for (let i = 1; i <= 5; i += 1) {
    insertLedger({
      tenantId: 't_nankang_songhe',
      eventType: i % 2 === 0 ? 'chat_call' : 'tryon_call',
      modelId: `dim07-page-${i}`,
      costMicro: i * 1000,
      quotaDelta: -1,
      units: i,
    });
  }
  const all = await req('/api/ops/ledger?limit=200&tenantId=t_nankang_songhe', { token: opsToken });
  expect(all.status).toBe(200);
  const allRows = all.json.data.ledger;
  expect(allRows.length).toBeGreaterThanOrEqual(5);
  expect(all.json.data.total).toBe(allRows.length);

  const page1 = await req('/api/ops/ledger?limit=2&offset=0&tenantId=t_nankang_songhe', { token: opsToken });
  expect(page1.status).toBe(200);
  expect(page1.json.data.ledger.length).toBe(2);
  expect(page1.json.data.total).toBe(allRows.length);
  expect(page1.json.data.limit).toBe(2);
  expect(page1.json.data.offset).toBe(0);
  expect(page1.json.data.ledger.map((x) => x.id)).toEqual(allRows.slice(0, 2).map((x) => x.id));

  const page2 = await req('/api/ops/ledger?limit=2&offset=2&tenantId=t_nankang_songhe', { token: opsToken });
  expect(page2.status).toBe(200);
  expect(page2.json.data.ledger.length).toBe(2);
  const ids1 = page1.json.data.ledger.map((x) => x.id);
  const ids2 = page2.json.data.ledger.map((x) => x.id);
  expect(ids1.filter((id) => ids2.includes(id))).toEqual([]);
  expect(ids2).toEqual(allRows.slice(2, 4).map((x) => x.id));
  expect(page2.json.data.ledger[0].id).toBeGreaterThan(page2.json.data.ledger[1].id);

  const row = page1.json.data.ledger[0];
  for (const key of [
    'id', 'tenantId', 'tenantSlug', 'tenantName', 'eventType', 'refId', 'provider', 'modelId',
    'units', 'unitType', 'upstreamCostMicro', 'upstreamCostYuan', 'billedQuotaDelta', 'createdAt',
  ]) {
    expect(row, `ledger 行缺少 ${key}`).toHaveProperty(key);
  }
  expect(row.tenantId).toBe('t_nankang_songhe');
  expect(row.tenantSlug).toBe('nankang-songhe');
  expect(row.tenantName).toBeTruthy();
  expect(typeof row.units).toBe('number');
  expect(typeof row.upstreamCostMicro).toBe('number');
  expect(typeof row.upstreamCostYuan).toBe('number');
  expect(Number.isFinite(Date.parse(row.createdAt))).toBe(true);

  const beyond = await req('/api/ops/ledger?limit=2&offset=9999&tenantId=t_nankang_songhe', { token: opsToken });
  expect(beyond.status).toBe(200);
  expect(beyond.json.data.ledger).toEqual([]);
  expect(beyond.json.data.total).toBe(allRows.length);

  const clamped = await req('/api/ops/ledger?limit=999&offset=-5', { token: opsToken });
  expect(clamped.status).toBe(200);
  expect(clamped.json.data.limit).toBe(200);
  expect(clamped.json.data.offset).toBe(0);
});

test('D07-12 外观专利避风港工单创建、下架商品、恢复商品、结案全流程', async () => {
  const before = await req('/api/ops/takedowns', { token: opsToken });
  expect(before.status).toBe(200);
  const basePending = before.json.data.summary.pendingCount;

  const create = await req('/api/ops/takedowns', {
    method: 'POST',
    token: opsToken,
    body: {
      tenantId: 'nankang-songhe',
      productId: 'p_songhe_tv_cabinet',
      complainantName: '外观专利权人测试',
      patentNo: 'ZL202530001234.5',
      evidenceSummary: '外观轮廓高度近似',
    },
  });
  expect(create.status).toBe(201);
  const ticket = create.json.data.ticket;
  expect(ticket.id).toMatch(/^iptk_/);
  expect(ticket.tenantId).toBe('t_nankang_songhe');
  expect(ticket.tenantSlug).toBe('nankang-songhe');
  expect(ticket.productId).toBe('p_songhe_tv_cabinet');
  expect(ticket.productName).toContain('电视柜');
  expect(ticket.productStatus).toBe('on_sale');
  expect(ticket.status).toBe('received');
  expect(ticket.slaRemainingHours).toBeGreaterThan(23);
  expect(ticket.slaRemainingHours).toBeLessThanOrEqual(24.1);
  expect(ticket.slaBreached).toBe(false);

  const listed = await req('/api/ops/takedowns?status=received', { token: opsToken });
  expect(listed.json.data.tickets.some((t) => t.id === ticket.id)).toBe(true);
  expect(listed.json.data.summary.pendingCount).toBe(basePending + 1);

  const hide = await req(`/api/ops/takedowns/${ticket.id}/resolve`, {
    method: 'POST', token: opsToken, body: { action: 'hide_product', note: '已核实外观近似，先下架' },
  });
  expect(hide.status).toBe(200);
  expect(hide.json.data.ticket.status).toBe('hidden');
  expect(hide.json.data.ticket.productStatus).toBe('off_shelf');
  expect(hide.json.data.ticket.evidenceSummary).toContain('已核实外观近似');
  const cOff = await req('/api/t/nankang-songhe/products/p_songhe_tv_cabinet');
  expect(cOff.status).toBe(404);

  const restore = await req(`/api/ops/takedowns/${ticket.id}/resolve`, {
    method: 'POST', token: opsToken, body: { action: 'restore_product' },
  });
  expect(restore.status).toBe(200);
  expect(restore.json.data.ticket.status).toBe('restored');
  expect(restore.json.data.ticket.productStatus).toBe('on_sale');
  const cOn = await req('/api/t/nankang-songhe/products/p_songhe_tv_cabinet');
  expect(cOn.status).toBe(200);

  const counter = await req(`/api/ops/takedowns/${ticket.id}/resolve`, {
    method: 'POST', token: opsToken, body: { action: 'counter_notify' },
  });
  expect(counter.json.data.ticket.status).toBe('counter_notified');
  const afterCounter = await req('/api/ops/takedowns', { token: opsToken });
  expect(afterCounter.json.data.summary.pendingCount).toBe(basePending + 1);

  const done = await req(`/api/ops/takedowns/${ticket.id}/resolve`, {
    method: 'POST', token: opsToken, body: { action: 'resolve', note: '双方和解结案' },
  });
  expect(done.status).toBe(200);
  expect(done.json.data.ticket.status).toBe('resolved');
  const afterDone = await req('/api/ops/takedowns', { token: opsToken });
  expect(afterDone.json.data.summary.pendingCount).toBe(basePending);
});

test('D07-13 retention-cleanup dryRun 返回完整统计且不删除；正式执行清理过期房间与边缘任务', async () => {
  const oldIso = '2020-01-01T00:00:00.000Z';
  withDb((db) => {
    db.exec(EDGE_TABLES_SQL);
    db.prepare(`
      INSERT INTO rooms (id, tenant_id, image_url, image_sha256, expires_at, created_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run('room_dim07_expired', 't_yinxing', '/images/sofa-1.jpg', 'sha_dim07', oldIso, oldIso);
    db.prepare(`
      INSERT INTO inference_tasks (id, tenant_id, generation_track, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?)
    `).run('it_dim07_old', 't_yinxing', 'real_sku_tryon', oldIso, oldIso);
  });

  const unauth = await req('/api/ops/compliance/retention-cleanup', { method: 'POST', body: { dryRun: true } });
  expect(unauth.status).toBe(401);

  const dry = await req('/api/ops/compliance/retention-cleanup', { method: 'POST', token: opsToken, body: { dryRun: true } });
  expect(dry.status).toBe(200);
  const d = dry.json.data;
  expect(d.dryRun).toBe(true);
  expect(d.scanned).toBeGreaterThanOrEqual(1);
  expect(d.deletedRows).toBe(0);
  expect(d.deletedFiles).toBe(0);
  expect(d.skippedStatic).toBe(0);
  expect(d.edgeScanned).toBeGreaterThanOrEqual(1);
  expect(d.edgeDeletedRows).toBe(0);
  expect(Number.isFinite(Date.parse(d.cleanedAt))).toBe(true);

  const stillThere = withDb((db) => ({
    room: db.prepare('SELECT id FROM rooms WHERE id = ?').get('room_dim07_expired'),
    task: db.prepare('SELECT id FROM inference_tasks WHERE id = ?').get('it_dim07_old'),
  }));
  expect(stillThere.room).toBeTruthy();
  expect(stillThere.task).toBeTruthy();

  const real = await req('/api/ops/compliance/retention-cleanup', { method: 'POST', token: opsToken, body: { dryRun: false } });
  expect(real.status).toBe(200);
  expect(real.json.data.dryRun).toBe(false);
  expect(real.json.data.scanned).toBeGreaterThanOrEqual(1);
  expect(real.json.data.deletedRows).toBeGreaterThanOrEqual(1);
  expect(real.json.data.skippedStatic).toBeGreaterThanOrEqual(1);
  expect(real.json.data.edgeDeletedRows).toBeGreaterThanOrEqual(1);

  const gone = withDb((db) => ({
    room: db.prepare('SELECT id FROM rooms WHERE id = ?').get('room_dim07_expired'),
    task: db.prepare('SELECT id FROM inference_tasks WHERE id = ?').get('it_dim07_old'),
  }));
  expect(gone.room).toBeUndefined();
  expect(gone.task).toBeUndefined();
});

test('D07-14 /system/readiness 返回 postgres/llm/tryonProviders/checkedAt 且诚实报告离线状态', async () => {
  const unauth = await req('/api/ops/system/readiness');
  expect(unauth.status).toBe(401);

  const r = await req('/api/ops/system/readiness', { token: opsToken });
  expect(r.status).toBe(200);
  const d = r.json.data;
  for (const key of ['postgres', 'llm', 'tryonProviders', 'checkedAt']) {
    expect(d, `readiness 缺少 ${key}`).toHaveProperty(key);
  }
  expect(d.postgres.activeDriver).toBe('sqlite');
  expect(d.postgres.schemaExists).toBe(true);
  expect(d.postgres.tableCount).toBeGreaterThanOrEqual(21);
  expect(d.postgres.rlsPolicyCount).toBeGreaterThan(0);
  expect(d.postgres.hasDatabaseUrl).toBe(false);
  expect(d.postgres.connected).toBe(false);
  expect(d.llm.ready).toBe(false);
  expect(d.llm.provider).toBe('none');
  expect(d.tryonProviders.arkKeyConfigured).toBe(false);
  expect(d.tryonProviders.dashScopeConfigured).toBe(false);
  expect(typeof d.checkedAt).toBe('string');
  const checkedMs = Date.parse(d.checkedAt);
  expect(Number.isFinite(checkedMs)).toBe(true);
  expect(Math.abs(Date.now() - checkedMs)).toBeLessThan(60_000);
});

test('D07-15 非法参数返回 400/404 人话 JSON，不出现 500 或堆栈泄露', async () => {
  const cases = [
    {
      name: '无效套餐代码',
      run: () => req('/api/ops/tenants/t_yinxing', { method: 'PATCH', token: opsToken, body: { planCode: 'no_such_plan' } }),
      status: 400, contains: '无效的套餐代码',
    },
    {
      name: '无效租户状态',
      run: () => req('/api/ops/tenants/t_yinxing', { method: 'PATCH', token: opsToken, body: { status: 'hacked' } }),
      status: 400, contains: '无效的租户状态',
    },
    {
      name: '无效审核状态',
      run: () => req('/api/ops/tenants/t_yinxing', { method: 'PATCH', token: opsToken, body: { verifyStatus: 'whatever' } }),
      status: 400, contains: '无效的审核状态',
    },
    {
      name: '负数算力充值',
      run: () => req('/api/ops/tenants/t_yinxing', { method: 'PATCH', token: opsToken, body: { addTryonCredits: -5 } }),
      status: 400, contains: '0–100,000',
    },
    {
      name: '不存在的租户',
      run: () => req('/api/ops/tenants/t_missing', { method: 'PATCH', token: opsToken, body: { status: 'active' } }),
      status: 404, contains: '未找到对应租户',
    },
    {
      name: '工单缺字段',
      run: () => req('/api/ops/takedowns', { method: 'POST', token: opsToken, body: {} }),
      status: 400, contains: '涉事租户',
    },
    {
      name: '工单租户不存在',
      run: () => req('/api/ops/takedowns', { method: 'POST', token: opsToken, body: { tenantId: 'no-such-tenant', complainantName: '测试' } }),
      status: 404, contains: '未找到对应涉事租户',
    },
    {
      name: '工单商品不属于该租户',
      run: () => req('/api/ops/takedowns', { method: 'POST', token: opsToken, body: { tenantId: 't_yinxing', productId: 'no-such-product', complainantName: '测试' } }),
      status: 404, contains: '指定商品',
    },
    {
      name: '处置不存在工单',
      run: () => req('/api/ops/takedowns/iptk_missing/resolve', { method: 'POST', token: opsToken, body: { action: 'resolve' } }),
      status: 404, contains: '未找到该侵权避风港工单',
    },
  ];

  for (const c of cases) {
    const r = await c.run();
    expect(r.status, `${c.name} 应返回 ${c.status}`).toBe(c.status);
    expect(r.headers.get('content-type') || '').toContain('application/json');
    expect(r.json?.success).toBe(false);
    expect(r.json?.error, `${c.name} 应返回人话错误`).toContain(c.contains);
    expect(r.text).not.toContain('at ');
    expect(r.text).not.toContain('TypeError');
  }

  // 已存在工单上的非法动作
  const existing = await req('/api/ops/takedowns', { token: opsToken });
  const anyTicket = existing.json.data.tickets[0];
  if (anyTicket) {
    const badAction = await req(`/api/ops/takedowns/${anyTicket.id}/resolve`, {
      method: 'POST', token: opsToken, body: { action: 'drop_table' },
    });
    expect(badAction.status).toBe(400);
    expect(badAction.json.error).toContain('无效的处置动作');
  }

  // 非法 JSON 请求体
  const badJson = await req('/api/ops/tenants/t_yinxing', {
    method: 'PATCH', token: opsToken, rawBody: '{"status":',
  });
  expect(badJson.status).toBe(400);
  expect(badJson.json?.success).toBe(false);
  expect(badJson.text).not.toContain('SyntaxError');

  // 非数字 limit 不应 500
  const badLimit = await req('/api/ops/ledger?limit=abc&offset=xyz', { token: opsToken });
  expect(badLimit.status).toBe(200);
  expect(badLimit.json.data.limit).toBe(50);
  expect(badLimit.json.data.offset).toBe(0);

  // 确认非法 PATCH 未污染租户状态/套餐
  const after = await req('/api/ops/tenants?q=yinxing', { token: opsToken });
  const yx = after.json.data.tenants[0];
  expect(yx.status).toBe('active');
  expect(yx.verifyStatus).toBe('verified');
  expect(yx.subscription.planCode).toBe('store_398');
});

test('D07-16 未知 ops 路由返回 404 JSON（已登录），未登录先 401 不泄露路由存在性', async () => {
  const authed = await req('/api/ops/does-not-exist', { token: opsToken });
  expect(authed.status).toBe(404);
  expect(authed.headers.get('content-type') || '').toContain('application/json');
  expect(authed.json).toEqual({ success: false, error: 'API 不存在' });
  expect(authed.text).not.toContain('<!DOCTYPE');

  const authedPost = await req('/api/ops/tenants/t_yinxing/unknown-action', { method: 'POST', token: opsToken, body: {} });
  expect(authedPost.status).toBe(404);
  expect(authedPost.json?.success).toBe(false);
  expect(authedPost.headers.get('content-type') || '').toContain('application/json');

  const unauth = await req('/api/ops/does-not-exist');
  expect(unauth.status).toBe(401);
  expect(unauth.json?.success).toBe(false);
  expect(unauth.text).not.toContain('<!DOCTYPE');
});

test('D07-17 跨租户统计不串：ledger 按租户过滤、overview 与各租户 stats 对账一致', async () => {
  insertLedger({ tenantId: 't_yinxing', modelId: 'dim07-cross-yx', costMicro: 1111 });
  insertLedger({ tenantId: 't_longjiang_muye', modelId: 'dim07-cross-muye', costMicro: 2222 });
  insertLedger({ tenantId: 't_nankang_songhe', modelId: 'dim07-cross-sh', costMicro: 3333 });
  insertTryonJob({ id: 'tj_dim07_yx_1', tenantId: 't_yinxing', cacheHit: 1, resultGrade: 'real_ai' });
  insertTryonJob({ id: 'tj_dim07_yx_2', tenantId: 't_yinxing', cacheHit: 0, resultGrade: 'real_ai' });
  insertTryonJob({ id: 'tj_dim07_muye_1', tenantId: 't_longjiang_muye', cacheHit: 0, resultGrade: 'preview_fallback' });

  const yxLedger = await req('/api/ops/ledger?limit=200&tenantId=t_yinxing', { token: opsToken });
  expect(yxLedger.status).toBe(200);
  expect(yxLedger.json.data.ledger.length).toBeGreaterThanOrEqual(1);
  expect(yxLedger.json.data.ledger.every((x) => x.tenantId === 't_yinxing')).toBe(true);
  expect(yxLedger.json.data.ledger.some((x) => x.modelId === 'dim07-cross-yx')).toBe(true);
  expect(yxLedger.json.data.ledger.some((x) => x.modelId === 'dim07-cross-muye')).toBe(false);
  expect(yxLedger.json.data.total).toBe(yxLedger.json.data.ledger.length);

  const muyeLedger = await req('/api/ops/ledger?limit=200&tenantId=t_longjiang_muye', { token: opsToken });
  expect(muyeLedger.json.data.ledger.every((x) => x.tenantId === 't_longjiang_muye')).toBe(true);
  expect(muyeLedger.json.data.ledger.some((x) => x.modelId === 'dim07-cross-yx')).toBe(false);

  const noneLedger = await req('/api/ops/ledger?limit=200&tenantId=t_nonexistent', { token: opsToken });
  expect(noneLedger.status).toBe(200);
  expect(noneLedger.json.data.ledger).toEqual([]);
  expect(noneLedger.json.data.total).toBe(0);

  const [allLedger, ov, tenantsRes] = await Promise.all([
    req('/api/ops/ledger?limit=200', { token: opsToken }),
    req('/api/ops/overview', { token: opsToken }),
    req('/api/ops/tenants', { token: opsToken }),
  ]);
  const sumAllCost = allLedger.json.data.ledger.reduce((s, x) => s + x.upstreamCostMicro, 0);
  expect(ov.json.data.financials.totalUpstreamCostMicro).toBe(sumAllCost);
  expect(ov.json.data.recentLedger.length).toBeLessThanOrEqual(30);

  const dbStats = withDb((db) => ({
    tryonTotal: Number(db.prepare('SELECT COUNT(*) AS c FROM tryon_jobs').get().c),
    cacheHit: Number(db.prepare('SELECT COALESCE(SUM(cache_hit), 0) AS c FROM tryon_jobs').get().c),
    realAi: Number(db.prepare("SELECT COUNT(*) AS c FROM tryon_jobs WHERE result_grade = 'real_ai'").get().c),
    preview: Number(db.prepare("SELECT COUNT(*) AS c FROM tryon_jobs WHERE result_grade = 'preview_fallback'").get().c),
    leads: Number(db.prepare('SELECT COUNT(*) AS c FROM leads_appointments').get().c),
    links: Number(db.prepare("SELECT COUNT(*) AS c FROM tenant_supply_links WHERE status = 'active'").get().c),
  }));
  expect(ov.json.data.tryon.totalTryons).toBe(dbStats.tryonTotal);
  expect(ov.json.data.tryon.cacheHitTryons).toBe(dbStats.cacheHit);
  expect(ov.json.data.tryon.realAiTryons).toBe(dbStats.realAi);
  expect(ov.json.data.tryon.previewFallbackTryons).toBe(dbStats.preview);
  expect(ov.json.data.tryon.cacheHitRate).toBe(
    dbStats.tryonTotal > 0 ? Math.round((dbStats.cacheHit / dbStats.tryonTotal) * 1000) / 10 : 0
  );
  expect(ov.json.data.network.totalLeads).toBe(dbStats.leads);
  expect(ov.json.data.network.activeSupplyLinks).toBe(dbStats.links);

  const tenants = tenantsRes.json.data.tenants;
  const yx = tenants.find((t) => t.id === 't_yinxing');
  const muye = tenants.find((t) => t.id === 't_longjiang_muye');
  const yxSum = yxLedger.json.data.ledger.reduce((s, x) => s + x.upstreamCostMicro, 0);
  const muyeSum = muyeLedger.json.data.ledger.reduce((s, x) => s + x.upstreamCostMicro, 0);
  expect(yx.stats.upstreamCostMicro).toBe(yxSum);
  expect(muye.stats.upstreamCostMicro).toBe(muyeSum);
  expect(yx.stats.upstreamCostYuan).toBe(Number((yxSum / 10000).toFixed(4)));

  const yxTryons = withDb((db) => Number(db.prepare('SELECT COUNT(*) AS c FROM tryon_jobs WHERE tenant_id = ?').get('t_yinxing').c));
  expect(yx.stats.totalTryons).toBe(yxTryons);
});

test('D07-18 挂起租户在 /tenants 与 overview 状态字段准确，筛选与 C 端联动一致', async () => {
  const suspend = await req('/api/ops/tenants/t_longjiang_muye', {
    method: 'PATCH', token: opsToken, body: { status: 'suspended' },
  });
  expect(suspend.status).toBe(200);

  const list = await req('/api/ops/tenants', { token: opsToken });
  const muye = list.json.data.tenants.find((t) => t.slug === 'longjiang-muye');
  expect(muye.status).toBe('suspended');
  expect(muye.subscription.planCode).toBe('factory_6800');
  expect(list.json.data.tenants.filter((t) => t.status === 'suspended').length).toBe(1);

  const suspendedOnly = await req('/api/ops/tenants?status=suspended', { token: opsToken });
  expect(suspendedOnly.json.data.total).toBe(1);
  expect(suspendedOnly.json.data.tenants[0].slug).toBe('longjiang-muye');

  const activeOnly = await req('/api/ops/tenants?status=active', { token: opsToken });
  expect(activeOnly.json.data.total).toBe(2);
  expect(activeOnly.json.data.tenants.some((t) => t.slug === 'longjiang-muye')).toBe(false);

  const ov = await req('/api/ops/overview', { token: opsToken });
  expect(ov.json.data.tenants.total).toBe(3);
  expect(ov.json.data.tenants.suspended).toBe(1);
  expect(ov.json.data.tenants.active).toBe(2);

  expect((await req('/api/t/longjiang-muye/products')).status).toBe(404);

  const restore = await req('/api/ops/tenants/t_longjiang_muye', {
    method: 'PATCH', token: opsToken, body: { status: 'active' },
  });
  expect(restore.status).toBe(200);
  const after = await req('/api/ops/tenants', { token: opsToken });
  expect(after.json.data.tenants.find((t) => t.slug === 'longjiang-muye').status).toBe('active');
  const ovAfter = await req('/api/ops/overview', { token: opsToken });
  expect(ovAfter.json.data.tenants.suspended).toBe(0);
  expect(ovAfter.json.data.tenants.active).toBe(3);
});

test('D07-19 /ops 页面加载 200、资源完整、登录后渲染 3 家租户且无 pageerror', async ({ page }) => {
  const pageErrors = [];
  const badResponses = [];
  page.on('pageerror', (err) => pageErrors.push(String(err)));
  page.on('response', (res) => {
    const u = res.url();
    // 登录前的 /api/ops/overview 401 是探测会话的预期行为，只盯静态资源与 5xx
    if (res.status() >= 500) badResponses.push(`${res.status()} ${u}`);
    if (u.includes('/ops/') && !u.includes('/api/') && res.status() >= 400) badResponses.push(`${res.status()} ${u}`);
  });

  const resp = await page.goto(`${BASE}/ops`, { waitUntil: 'domcontentloaded' });
  expect(resp.status()).toBe(200);
  await expect(page).toHaveTitle(/平台超管运营后台/);
  await expect(page.locator('#ops-login-gate')).toBeVisible();
  await expect(page.locator('#ops-app-shell')).toBeHidden();

  await page.fill('#ops-phone', OPS_PHONE);
  await page.fill('#ops-password', OPS_PASSWORD);
  await page.click('#ops-login-submit');
  await expect(page.locator('#ops-app-shell')).toBeVisible({ timeout: 15000 });
  await expect(page.locator('#kpi-tenants-val')).toContainText('3');
  await expect(page.locator('#tenants-tbody tr')).toHaveCount(3);
  await expect(page.locator('#tenants-tbody')).toContainText('银杏家具体验店');
  await expect(page.locator('#tenants-tbody')).toContainText('佛山龙江');
  await expect(page.locator('#ops-sync-time')).toContainText('最近同步');
  expect(badResponses).toEqual([]);

  // 切到账本视图再切回，确保交互无脚本异常
  await page.click('.nav-item[data-view="ledger"]');
  await expect(page.locator('#sec-ledger')).toBeVisible();
  await page.click('.nav-item[data-view="all"]');
  await expect(page.locator('#sec-overview')).toBeVisible();

  // 退出登录回到登录门，本地 token 清除
  await page.click('#ops-logout-btn');
  await expect(page.locator('#ops-login-gate')).toBeVisible();
  const stored = await page.evaluate(() => localStorage.getItem('pf_ops_session_token_v1'));
  expect(stored).toBeNull();
  expect(pageErrors).toEqual([]);
});

test('D07-20 重复挂起/恢复租户幂等返回 200，不产生重复订阅或账本副作用', async () => {
  const before = withDb((db) => ({
    subs: Number(db.prepare('SELECT COUNT(*) AS c FROM subscriptions WHERE tenant_id = ?').get('t_nankang_songhe').c),
    ledger: Number(db.prepare('SELECT COUNT(*) AS c FROM usage_ledger WHERE tenant_id = ?').get('t_nankang_songhe').c),
  }));

  for (let i = 0; i < 2; i += 1) {
    const r = await req('/api/ops/tenants/t_nankang_songhe', {
      method: 'PATCH', token: opsToken, body: { status: 'suspended' },
    });
    expect(r.status).toBe(200);
    expect(r.json?.success).toBe(true);
    expect(r.json.data.tenant.status).toBe('suspended');
  }
  const midList = await req('/api/ops/tenants?status=suspended', { token: opsToken });
  expect(midList.json.data.tenants.filter((t) => t.id === 't_nankang_songhe').length).toBe(1);
  expect((await req('/api/t/nankang-songhe/products')).status).toBe(404);

  for (let i = 0; i < 2; i += 1) {
    const r = await req('/api/ops/tenants/t_nankang_songhe', {
      method: 'PATCH', token: opsToken, body: { status: 'active' },
    });
    expect(r.status).toBe(200);
    expect(r.json?.success).toBe(true);
    expect(r.json.data.tenant.status).toBe('active');
  }
  expect((await req('/api/t/nankang-songhe/products')).status).toBe(200);

  const after = withDb((db) => ({
    subs: Number(db.prepare('SELECT COUNT(*) AS c FROM subscriptions WHERE tenant_id = ?').get('t_nankang_songhe').c),
    ledger: Number(db.prepare('SELECT COUNT(*) AS c FROM usage_ledger WHERE tenant_id = ?').get('t_nankang_songhe').c),
  }));
  expect(after).toEqual(before);

  const ov = await req('/api/ops/overview', { token: opsToken });
  expect(ov.json.data.tenants.suspended).toBe(0);
  expect(ov.json.data.tenants.active).toBe(3);
  expect(ov.json.data.tenants.total).toBe(3);
});
