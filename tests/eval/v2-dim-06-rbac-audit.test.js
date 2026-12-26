/**
 * V2-D06 维度：用户权限 RBAC 升档与审计闭环（端口 3575）
 *
 * 覆盖：
 * - rbac.js 权限矩阵完备性、deny-by-default、原型链键防护、C 端 4 级权益分层与审计日志读写单测；
 * - guide 导购 15+ 越权端点全拦截（全部 403）与 4 类合法接口（商品剥离成本/批发/供货底价、线索、报价单、权限矩阵）；
 * - operator 运营 vs owner 老板分权（商品/品牌基础可改，团队/交接/邀请/安全口令/定价策略 403）；
 * - owner 老板全权闭环 + studio audit-logs（product.create/update、staff.upsert、settings.security_update）；
 * - ops_auditor（is_platform_admin = 2）只读放行 7 大接口、5 大写接口全部 403；
 * - ops_admin 挂起/调预算/清缓存写入不可变 audit_logs（手机号脱敏、含 traceId）；
 * - 跨租户 audit_logs 严格隔离与跨租户资源操作防护；
 * - 混合 Cookie、旧版 pf_session、Authorization 优先级、失效/伪造/过期/已撤销 token 防越权。
 */
import { test, expect } from '@playwright/test';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { assertPortFree } from './helpers/assert-port-free.mjs';
import { hashPassword } from '../../src/platform/services/auth.js';
import { initPlatformDb, closeDb } from '../../src/platform/db/sqlite.js';
import {
  ROLE_LABELS,
  ALL_PERMISSIONS,
  ROLE_PERMISSIONS,
  hasPermission,
  getPermissionMap,
  listRoleMatrix,
  resolveConsumerTier,
  writeAuditLog,
  queryAuditLogs,
} from '../../src/platform/services/rbac.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..', '..');
const PORT = 3575;
const BASE = `http://127.0.0.1:${PORT}`;

let serverProc = null;
let dbPath = '';
let unitDbPath = '';

// 共享上下文（仅在串行 --workers=1 下按顺序填充与验证）
const ctx = {
  yinxingTenantId: 't_yinxing',
  muyeTenantId: 't_longjiang_muye',
  yinxingOwner: null,
  muyeOwner: null,
  operator: null,
  guide: null,
  guide2: null,
  opsAdmin: null,
  opsAuditor: null,
  customerToken: '',
  dealerPhone: '13700009901',
  auditorPhone: '13800000002',
  operatorPhone: '13700001001',
  guidePhone: '13700001002',
  guide2Phone: '13700001003',
  yinxingProductId: '',
  yinxingAvatarId: '',
  yinxingListingId: 'lst_yx_muye_1',
  muyeProductId: '',
  operatorProductId: '',
  yinxingAuditTraceId: '',
  opsAuditTraceIds: {},
};

function openRawDb() {
  return new DatabaseSync(dbPath);
}

let serverStderrTail = '';

async function waitReady(timeoutMs = 25000) {
  const started = Date.now();
  for (;;) {
    try {
      const r = await fetch(`${BASE}/api/products`);
      if (r.ok) return;
    } catch { /* 等待服务监听 */ }
    if (Date.now() - started > timeoutMs) {
      throw new Error(`V2-D06 server 未在 ${timeoutMs}ms 内就绪；stderr: ${serverStderrTail.slice(-1000)}`);
    }
    await new Promise((r) => setTimeout(r, 150));
  }
}

async function apiJson(urlPath, { method = 'GET', token = '', cookie = '', body = undefined, headers = {} } = {}) {
  const reqHeaders = { ...headers };
  if (token) reqHeaders.Authorization = `Bearer ${token}`;
  if (cookie) reqHeaders.Cookie = cookie;
  let payload;
  if (body !== undefined) {
    if (body instanceof FormData) {
      payload = body;
    } else {
      reqHeaders['Content-Type'] = 'application/json';
      payload = JSON.stringify(body);
    }
  }
  const res = await fetch(`${BASE}${urlPath}`, {
    method,
    headers: reqHeaders,
    body: payload,
  });
  let json = null;
  const text = await res.text();
  try { json = JSON.parse(text); } catch { json = { raw: text }; }
  return {
    status: res.status,
    headers: res.headers,
    setCookie: res.headers.get('set-cookie') || '',
    requestId: res.headers.get('x-request-id') || '',
    json,
  };
}

async function studioLogin(phone, password) {
  const r = await apiJson('/api/studio/login', {
    method: 'POST',
    body: { phone, password },
  });
  expect(r.status).toBe(200);
  expect(r.json?.success).toBe(true);
  const cookie = r.setCookie.split(';')[0];
  expect(cookie).toContain('pf_studio_session=');
  return {
    token: r.json.data.token,
    cookie,
    user: r.json.data.user,
    activeTenant: r.json.data.activeTenant,
  };
}

async function opsLogin(phone, password) {
  const r = await apiJson('/api/ops/login', {
    method: 'POST',
    body: { phone, password },
  });
  expect(r.status).toBe(200);
  expect(r.json?.success).toBe(true);
  const cookie = r.setCookie.split(';')[0];
  expect(cookie).toContain('pf_ops_session=');
  return {
    token: r.json.data.token,
    cookie,
    user: r.json.data.user,
  };
}

function seedExtraUsers() {
  const db = openRawDb();
  const now = new Date().toISOString();
  try {
    const muyeRow = db.prepare("SELECT id FROM tenants WHERE slug = 'longjiang-muye' LIMIT 1").get();
    if (muyeRow?.id) ctx.muyeTenantId = muyeRow.id;
    const yxRow = db.prepare("SELECT id FROM tenants WHERE slug = 'yinxing' LIMIT 1").get();
    if (yxRow?.id) ctx.yinxingTenantId = yxRow.id;

    // 1. ops_auditor（is_platform_admin = 2）只读合规审计员
    db.prepare(`
      INSERT OR REPLACE INTO users (id, phone, password_hash, nickname, avatar_url, is_platform_admin, status, created_at)
      VALUES (?, ?, ?, ?, '', 2, 'active', ?)
    `).run('u_ops_auditor', ctx.auditorPhone, hashPassword('auditor123456'), '合规审计员小陈', now);

    // 2. dealer 授权经销商（不应能登录 Studio）
    db.prepare(`
      INSERT OR REPLACE INTO users (id, phone, password_hash, nickname, avatar_url, is_platform_admin, status, created_at)
      VALUES (?, ?, ?, ?, '', 0, 'active', ?)
    `).run('u_dealer_test', ctx.dealerPhone, hashPassword('dealer123456'), '测试经销商', now);
    db.prepare(`
      INSERT OR REPLACE INTO tenant_members (id, tenant_id, user_id, role, dealer_tier, dealer_company, status, created_at)
      VALUES (?, ?, ?, 'dealer', 'A', '华南软装商行', 'active', ?)
    `).run('tm_dealer_test', ctx.muyeTenantId, 'u_dealer_test', now);

    // 3. C 端会员用户与 customer scope 会话
    db.prepare(`
      INSERT OR REPLACE INTO users (id, phone, password_hash, nickname, avatar_url, is_platform_admin, status, created_at)
      VALUES (?, ?, ?, ?, '', 0, 'active', ?)
    `).run('u_customer_test', '13600001234', hashPassword('cust123456'), '测试会员', now);
    ctx.customerToken = 'pf_cust_test_token_d06_0001';
    const exp = new Date(Date.now() + 7 * 86400 * 1000).toISOString();
    db.prepare(`
      INSERT OR REPLACE INTO sessions (token, user_id, tenant_id, scope, expires_at, created_at)
      VALUES (?, ?, ?, 'customer', ?, ?)
    `).run(ctx.customerToken, 'u_customer_test', ctx.yinxingTenantId, exp, now);

    // 4. 查询种子商品 / 数字人 / 认领 ID 供后续真实越权测试
    const yxProd = db.prepare('SELECT id FROM products WHERE tenant_id = ? LIMIT 1').get(ctx.yinxingTenantId);
    if (yxProd) ctx.yinxingProductId = yxProd.id;
    const yxAv = db.prepare('SELECT id FROM avatars WHERE tenant_id = ? LIMIT 1').get(ctx.yinxingTenantId);
    if (yxAv) ctx.yinxingAvatarId = yxAv.id;
    const muyeProd = db.prepare('SELECT id FROM products WHERE tenant_id = ? LIMIT 1').get(ctx.muyeTenantId);
    if (muyeProd) ctx.muyeProductId = muyeProd.id;
  } finally {
    db.close();
  }
}

test.beforeAll(async () => {
  await assertPortFree(PORT);
  dbPath = path.join(os.tmpdir(), `yxjia-v2-dim06-${Date.now()}-${Math.random().toString(16).slice(2, 8)}.sqlite`);
  unitDbPath = path.join(os.tmpdir(), `yxjia-v2-dim06-unit-${Date.now()}-${Math.random().toString(16).slice(2, 8)}.sqlite`);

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
      LOG_LEVEL: 'info',
      LOG_JSON: '1',
      NODE_ENV: '',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  // 排干 stdio，避免子进程缓冲区阻塞，同时保留 stderr 尾部用于排障
  serverProc.stdout.resume();
  serverProc.stderr.on('data', (chunk) => {
    serverStderrTail = (serverStderrTail + chunk.toString('utf8')).slice(-4000);
  });
  await waitReady();
  seedExtraUsers();
});

test.afterAll(async () => {
  closeDb();
  if (serverProc && serverProc.exitCode === null) {
    const exited = new Promise((resolve) => serverProc.once('exit', resolve));
    serverProc.kill('SIGTERM');
    await Promise.race([exited, new Promise((r) => setTimeout(r, 3000))]);
    if (serverProc.exitCode === null) serverProc.kill('SIGKILL');
  }
  for (const p of [dbPath, unitDbPath]) {
    if (!p) continue;
    for (const suffix of ['', '-wal', '-shm']) {
      try { fs.rmSync(p + suffix, { force: true }); } catch { /* ignore */ }
    }
  }
});

test.describe.configure({ mode: 'serial' });

test('V2-D06-01 rbac.js 权限矩阵完备性与 deny-by-default/原型链键防护单测', async () => {
  const requiredRoles = ['owner', 'operator', 'guide', 'dealer', 'ops_admin', 'ops_auditor'];
  const matrix = listRoleMatrix();
  expect(matrix.map((m) => m.role)).toEqual(requiredRoles);

  // 每个角色标签非空、所有声明权限均在 ALL_PERMISSIONS 中且无越界
  const allSet = new Set(ALL_PERMISSIONS);
  expect(ALL_PERMISSIONS.length).toBeGreaterThanOrEqual(35);
  for (const item of matrix) {
    expect(ROLE_LABELS[item.role]).toBeTruthy();
    expect(item.label).toBe(ROLE_LABELS[item.role]);
    expect(item.permissions.length).toBeGreaterThan(0);
    for (const p of item.permissions) {
      expect(allSet.has(p), `未知权限未注册: ${item.role}.${p}`).toBe(true);
    }
  }

  // 分权严格单调性：guide ⊂ operator ⊂ owner
  for (const p of ROLE_PERMISSIONS.guide) {
    expect(hasPermission('operator', p), `operator 应包含 guide 权限 ${p}`).toBe(true);
    expect(hasPermission('owner', p), `owner 应包含 guide 权限 ${p}`).toBe(true);
  }
  for (const p of ROLE_PERMISSIONS.operator) {
    expect(hasPermission('owner', p), `owner 应包含 operator 权限 ${p}`).toBe(true);
  }
  expect(hasPermission('operator', 'staff.manage')).toBe(false);
  expect(hasPermission('operator', 'staff.handover')).toBe(false);
  expect(hasPermission('operator', 'network.invite')).toBe(false);
  expect(hasPermission('operator', 'settings.security')).toBe(false);
  expect(hasPermission('owner', 'staff.manage')).toBe(true);
  expect(hasPermission('owner', 'settings.security')).toBe(true);

  // ops 分权与 dealer/customer/guest
  expect(hasPermission('ops_admin', 'ops.write')).toBe(true);
  expect(hasPermission('ops_auditor', 'ops.read')).toBe(true);
  expect(hasPermission('ops_auditor', 'ops.write')).toBe(false);
  expect(hasPermission('dealer', 'b2b.catalog_read')).toBe(true);
  expect(hasPermission('dealer', 'products.read')).toBe(false);
  expect(hasPermission('customer', 'products.read')).toBe(false);
  expect(hasPermission('guest', 'ops.read')).toBe(false);

  // deny-by-default：未知角色、空值、原型链属性键一律安全返回 false
  for (const badRole of ['', null, undefined, 'superadmin', 'toString', 'constructor', 'valueOf', '__proto__']) {
    expect(hasPermission(badRole, 'products.read')).toBe(false);
  }
  expect(hasPermission('owner', 'nonexistent.perm')).toBe(false);

  // getPermissionMap 覆盖 ALL_PERMISSIONS 的全部键
  const guideMap = getPermissionMap('guide');
  expect(Object.keys(guideMap).sort()).toEqual([...ALL_PERMISSIONS].sort());
  expect(guideMap['products.read']).toBe(true);
  expect(guideMap['products.create']).toBe(false);
  expect(guideMap['products.read_cost']).toBe(false);
  expect(guideMap['roi.read']).toBe(false);
  expect(guideMap['audit.read']).toBe(false);
});

test('V2-D06-02 rbac.js C端4级权益分层 resolveConsumerTier 与审计日志读写单测', async () => {
  const l0 = resolveConsumerTier({});
  expect(l0.tier).toBe('L0_GUEST');
  expect(l0.level).toBe(0);
  expect(l0.capabilities.canViewUnlockedPrice).toBe(false);
  expect(l0.capabilities.canSyncProfileCloud).toBe(false);

  const l1 = resolveConsumerTier({ customerSession: { userId: 'u_1' } });
  expect(l1.tier).toBe('L1_MEMBER');
  expect(l1.level).toBe(1);
  expect(l1.capabilities.canSyncProfileCloud).toBe(true);
  expect(l1.capabilities.canViewPrivateShowroom).toBe(false);

  const l2 = resolveConsumerTier({ customerSession: { userId: 'u_1' }, leadUnlocked: true });
  expect(l2.tier).toBe('L2_LEAD_UNLOCKED');
  expect(l2.level).toBe(2);
  expect(l2.capabilities.canViewUnlockedPrice).toBe(true);
  expect(l2.capabilities.canViewPrivateShowroom).toBe(false);

  const l3 = resolveConsumerTier({ passcodeUnlocked: true });
  expect(l3.tier).toBe('L3_VIP_PASSCODE');
  expect(l3.level).toBe(3);
  expect(l3.capabilities.canViewPrivateShowroom).toBe(true);
  expect(l3.capabilities.canSyncProfileCloud).toBe(false);

  // 独立单测 sqlite 验证 writeAuditLog 脱敏、过滤与空 action 拦截
  const prevEnv = process.env.PLATFORM_DB_PATH;
  process.env.PLATFORM_DB_PATH = unitDbPath;
  try {
    initPlatformDb(unitDbPath);
    expect(writeAuditLog({})).toBeNull();
    const id1 = writeAuditLog({
      tenantId: 't_unit_a',
      actorUserId: 'u_1',
      actorPhone: '13800138000',
      actorRole: 'owner',
      action: 'unit.secret_change',
      targetType: 'tenant',
      targetId: 't_unit_a',
      diff: { changed: ['passcode'] },
      traceId: 'req_unit_trace_001',
      ip: '127.0.0.1',
    });
    expect(id1).toMatch(/^aud_/);
    writeAuditLog({
      tenantId: 't_unit_b',
      actorUserId: 'u_2',
      actorPhone: '13900139000',
      actorRole: 'operator',
      action: 'product.update',
      targetType: 'product',
      targetId: 'p_2',
      traceId: 'req_unit_trace_002',
    });

    const qa = queryAuditLogs({ tenantId: 't_unit_a', action: 'secret_change', actorRole: 'owner' });
    expect(qa.total).toBe(1);
    expect(qa.logs[0].actorPhoneMasked).toBe('138****8000');
    expect(qa.logs[0].actorPhoneMasked).not.toContain('13800138000');
    expect(qa.logs[0].traceId).toBe('req_unit_trace_001');
    expect(qa.logs[0].diff).toEqual({ changed: ['passcode'] });
  } finally {
    closeDb();
    if (prevEnv === undefined) delete process.env.PLATFORM_DB_PATH;
    else process.env.PLATFORM_DB_PATH = prevEnv;
  }
});

test('V2-D06-03 owner 登录建 operator/guide 账号且 dealer 经销商被拒登工作台', async () => {
  ctx.yinxingOwner = await studioLogin('13359140982', '123456');
  ctx.muyeOwner = await studioLogin('13900008888', '123456');

  // dealer 仅限 B2B 门户，不可登录 Studio 工作台
  const dealerRes = await apiJson('/api/studio/login', {
    method: 'POST',
    body: { phone: ctx.dealerPhone, password: 'dealer123456' },
  });
  expect(dealerRes.status).toBe(403);
  expect(dealerRes.json?.success).toBe(false);

  // owner 创建 operator 与两名 guide
  const opCreate = await apiJson('/api/studio/staff', {
    method: 'POST',
    token: ctx.yinxingOwner.token,
    body: { phone: ctx.operatorPhone, nickname: '运营小王', password: 'opPassword1', role: 'operator' },
  });
  expect(opCreate.status).toBe(201);
  expect(opCreate.json.data.member.role).toBe('operator');

  const gCreate = await apiJson('/api/studio/staff', {
    method: 'POST',
    token: ctx.yinxingOwner.token,
    body: { phone: ctx.guidePhone, nickname: '导购小李', password: 'guidePassword1', role: 'guide' },
  });
  expect(gCreate.status).toBe(201);
  expect(gCreate.json.data.member.role).toBe('guide');

  const g2Create = await apiJson('/api/studio/staff', {
    method: 'POST',
    token: ctx.yinxingOwner.token,
    body: { phone: ctx.guide2Phone, nickname: '导购小赵', password: 'guidePassword2', role: 'guide' },
  });
  expect(g2Create.status).toBe(201);

  ctx.operator = await studioLogin(ctx.operatorPhone, 'opPassword1');
  ctx.guide = await studioLogin(ctx.guidePhone, 'guidePassword1');
  ctx.guide2 = await studioLogin(ctx.guide2Phone, 'guidePassword2');

  expect(ctx.yinxingProductId).toBeTruthy();
  expect(ctx.muyeProductId).toBeTruthy();
});

test('V2-D06-04 guide 导购商品写入全拦截（6 个高危端点全部 403）', async () => {
  const token = ctx.guide.token;
  const pid = ctx.yinxingProductId;
  const checks = [
    ['POST', '/api/studio/products', { name: '越权新建沙发', categoryId: 'sofa', retailPriceYuan: 1999 }],
    ['PATCH', `/api/studio/products/${pid}`, { name: '越权改名' }],
    ['DELETE', `/api/studio/products/${pid}`, undefined],
    ['POST', `/api/studio/products/${pid}/image`, { imageUrl: '/axing/images/axing-avatar.jpg' }],
    ['POST', '/api/studio/products/batch-ingest', { mode: 'wechat_forward', rawText: '新品沙发 3999元' }],
    ['PUT', `/api/studio/products/${pid}/skus`, { skus: [{ specLabel: '2.8m 越权', retailPriceYuan: 999 }] }],
  ];

  for (const [method, urlPath, body] of checks) {
    const r = await apiJson(urlPath, { method, token, body });
    expect(r.status, `${method} ${urlPath} 应被 guide 拦截返回 403，实际 ${r.status}`).toBe(403);
    expect(r.json?.success).toBe(false);
  }

  // 验证商品未被删除或改名
  const rawDb = openRawDb();
  try {
    const row = rawDb.prepare('SELECT name FROM products WHERE id = ?').get(pid);
    expect(row).toBeTruthy();
    expect(row.name).not.toBe('越权改名');
  } finally {
    rawDb.close();
  }
});

test('V2-D06-05 guide 导购数字人与分销网络写拦截（5 个端点全部 403）', async () => {
  const token = ctx.guide.token;
  const avId = ctx.yinxingAvatarId || 'av_dummy';
  const lstId = ctx.yinxingListingId;

  const checks = [
    ['POST', '/api/studio/avatars/generate', { name: '越权分身', roleTitle: '导购' }],
    ['PATCH', `/api/studio/avatars/${avId}`, { name: '越权修改分身' }],
    ['POST', '/api/studio/network/claim', { inviteCode: 'SONGHE2026' }],
    ['PATCH', `/api/studio/network/listings/${lstId}`, { isVisible: false, customRetailYuan: 1 }],
    ['POST', '/api/studio/network/invite', { code: 'GUIDEINV99', defaultMarkupRatio: 1.5 }],
  ];

  for (const [method, urlPath, body] of checks) {
    const r = await apiJson(urlPath, { method, token, body });
    expect(r.status, `${method} ${urlPath} 应被 guide 拦截返回 403，实际 ${r.status}`).toBe(403);
    expect(r.json?.success).toBe(false);
  }

  // 确认邀请码未被创建
  const rawDb = openRawDb();
  try {
    const inv = rawDb.prepare("SELECT code FROM dealer_invites WHERE code = 'GUIDEINV99'").get();
    expect(inv).toBeUndefined();
  } finally {
    rawDb.close();
  }
});

test('V2-D06-06 guide 导购管理配置与敏感报表全拦截（POST staff/PUT settings/GET roi/GET audit-logs 等 403）', async () => {
  const token = ctx.guide.token;
  const checks = [
    ['POST', '/api/studio/staff', { phone: '13700007777', nickname: '越权导购', role: 'guide' }],
    ['PUT', '/api/studio/settings', { name: '越权改店名', slogan: 'hacked' }],
    ['GET', '/api/studio/roi', undefined],
    ['GET', '/api/studio/audit-logs', undefined],
    ['POST', `/api/studio/staff/${ctx.guide2.user.id}/handover`, { toUserId: ctx.guide.user.id }],
    ['POST', '/api/studio/leads/pool/reclaim', { timeoutMinutes: 1 }],
    ['POST', '/api/studio/briefing/daily/send', { force: true }],
  ];

  for (const [method, urlPath, body] of checks) {
    const r = await apiJson(urlPath, { method, token, body });
    expect(r.status, `${method} ${urlPath} 应被 guide 拦截返回 403，实际 ${r.status}`).toBe(403);
    expect(r.json?.success).toBe(false);
  }
});

test('V2-D06-07 guide 导购 GET /api/studio/products 合法 200 且彻底剥离成本/批发/供货底价', async () => {
  const r = await apiJson('/api/studio/products', { token: ctx.guide.token });
  expect(r.status).toBe(200);
  expect(r.json?.success).toBe(true);
  const { ownProducts, sourcedProducts, products } = r.json.data;
  expect(ownProducts.length).toBeGreaterThan(0);
  expect(sourcedProducts.length).toBeGreaterThan(0);
  expect(products.length).toBe(ownProducts.length + sourcedProducts.length);

  const forbiddenKeys = [
    'costPriceFen', 'cost_price_fen',
    'wholesalePriceFen', 'wholesale_price_fen',
    'supplyWholesaleFen', 'supplyWholesaleText',
  ];

  for (const item of products) {
    for (const k of forbiddenKeys) {
      expect(Object.prototype.hasOwnProperty.call(item, k), `guide 商品 DTO 泄露敏感字段 ${k}`).toBe(false);
    }
    expect(item.priceTier).toBe('L2_GUIDE');
    if (Array.isArray(item.skus)) {
      for (const sku of item.skus) {
        expect(Object.prototype.hasOwnProperty.call(sku, 'costPriceFen'), 'guide SKU 泄露 costPriceFen').toBe(false);
        expect(Object.prototype.hasOwnProperty.call(sku, 'wholesalePriceFen'), 'guide SKU 泄露 wholesalePriceFen').toBe(false);
      }
    }
  }

  // 对照验证 owner 同接口仍可见内部价
  const ownerRes = await apiJson('/api/studio/products', { token: ctx.yinxingOwner.token });
  expect(ownerRes.status).toBe(200);
  const ownerOwn = ownerRes.json.data.ownProducts[0];
  expect(Object.prototype.hasOwnProperty.call(ownerOwn, 'costPriceFen')).toBe(true);
  expect(Object.prototype.hasOwnProperty.call(ownerOwn, 'wholesalePriceFen')).toBe(true);
});

test('V2-D06-08 guide 导购 GET /leads、/quotes、/permissions 均 200 且返回精确 deny 标记', async () => {
  const leadsRes = await apiJson('/api/studio/leads', { token: ctx.guide.token });
  expect(leadsRes.status).toBe(200);
  expect(Array.isArray(leadsRes.json.data.leads)).toBe(true);

  const quotesRes = await apiJson('/api/studio/quotes', { token: ctx.guide.token });
  expect(quotesRes.status).toBe(200);
  expect(Array.isArray(quotesRes.json.data.quotes)).toBe(true);

  const permRes = await apiJson('/api/studio/permissions', { token: ctx.guide.token });
  expect(permRes.status).toBe(200);
  expect(permRes.json.data.role).toBe('guide');
  expect(permRes.json.data.roleLabel).toBe('导购顾问');

  const p = permRes.json.data.permissions;
  // allow 标记
  for (const allowKey of ['products.read', 'leads.read', 'leads.claim', 'quotes.read', 'quotes.create', 'quotes.redeem']) {
    expect(p[allowKey], `guide 应允许 ${allowKey}`).toBe(true);
  }
  // deny 标记
  for (const denyKey of [
    'products.read_cost', 'products.create', 'products.update', 'products.delete', 'products.skus',
    'avatars.generate', 'avatars.update', 'staff.manage', 'staff.handover',
    'settings.brand', 'settings.security', 'network.invite', 'network.claim',
    'network.listings_update', 'roi.read', 'audit.read', 'ops.read', 'ops.write',
  ]) {
    expect(p[denyKey], `guide 应拒绝 ${denyKey}`).toBe(false);
  }
});

test('V2-D06-09 operator 运营可建/改商品并修改品牌基础信息（name/slogan）', async () => {
  const createRes = await apiJson('/api/studio/products', {
    method: 'POST',
    token: ctx.operator.token,
    body: {
      name: 'V2-D06 运营测试云朵沙发',
      categoryId: 'sofa',
      retailPriceYuan: 4599,
      wholesalePriceYuan: 2500,
      costPriceYuan: 1800,
      sizeText: '2800×980×720mm',
      status: 'on_sale',
    },
  });
  expect(createRes.status).toBe(201);
  ctx.operatorProductId = createRes.json.data.product.id;
  expect(ctx.operatorProductId).toBeTruthy();

  const patchRes = await apiJson(`/api/studio/products/${ctx.operatorProductId}`, {
    method: 'PATCH',
    token: ctx.operator.token,
    body: { name: 'V2-D06 运营已改名云朵沙发', displayPriceText: '¥4,499 起' },
  });
  expect(patchRes.status).toBe(200);
  expect(patchRes.json.data.product.name).toBe('V2-D06 运营已改名云朵沙发');

  const brandRes = await apiJson('/api/studio/settings', {
    method: 'PUT',
    token: ctx.operator.token,
    body: { name: '银杏家具体验店（运营升级）', slogan: '好沙发自己会说话' },
  });
  expect(brandRes.status).toBe(200);
  expect(brandRes.json.data.tenant.name).toBe('银杏家具体验店（运营升级）');
  expect(brandRes.json.data.tenant.slogan).toBe('好沙发自己会说话');

  const permRes = await apiJson('/api/studio/permissions', { token: ctx.operator.token });
  expect(permRes.status).toBe(200);
  expect(permRes.json.data.role).toBe('operator');
  expect(permRes.json.data.permissions['settings.brand']).toBe(true);
  expect(permRes.json.data.permissions['settings.security']).toBe(false);
  expect(permRes.json.data.permissions['staff.manage']).toBe(false);
});

test('V2-D06-10 operator 运营越权拦截：POST /staff、/staff/:id/handover、/network/invite 均 403', async () => {
  const checks = [
    ['POST', '/api/studio/staff', { phone: '13700008888', nickname: '越权添加员工', role: 'guide' }],
    ['POST', `/api/studio/staff/${ctx.guide2.user.id}/handover`, { toUserId: ctx.guide.user.id, reason: '越权交接' }],
    ['POST', '/api/studio/network/invite', { code: 'OPINV2026', defaultMarkupRatio: 1.6 }],
  ];
  for (const [method, urlPath, body] of checks) {
    const r = await apiJson(urlPath, { method, token: ctx.operator.token, body });
    expect(r.status, `operator 调用 ${method} ${urlPath} 应返回 403，实际 ${r.status}`).toBe(403);
    expect(r.json?.success).toBe(false);
  }
});

test('V2-D06-11 operator 修改高危安全策略拦截：showroomPasscode / pricingPolicy.mode / guideFloorRatio 均 403', async () => {
  const beforeDb = openRawDb();
  let beforePrivacy;
  let beforePricing;
  try {
    const t = beforeDb.prepare('SELECT privacy_config_json, pricing_policy_json FROM tenants WHERE id = ?').get(ctx.yinxingTenantId);
    beforePrivacy = JSON.parse(t.privacy_config_json || '{}');
    beforePricing = JSON.parse(t.pricing_policy_json || '{}');
  } finally {
    beforeDb.close();
  }

  const payloads = [
    { privacyConfig: { showroomPasscode: '9999' } },
    { pricingPolicy: { mode: 'l0_blind' } },
    { pricingPolicy: { guideFloorRatio: 0.5 } },
    { pricingPolicy: { dealerTiers: { A: 0.5, B: 0.6, C: 0.7 } } },
  ];
  for (const body of payloads) {
    const r = await apiJson('/api/studio/settings', { method: 'PUT', token: ctx.operator.token, body });
    expect(r.status, `operator 修改安全配置 ${JSON.stringify(body)} 应 403`).toBe(403);
    expect(r.json?.success).toBe(false);
  }

  const afterDb = openRawDb();
  try {
    const t = afterDb.prepare('SELECT privacy_config_json, pricing_policy_json FROM tenants WHERE id = ?').get(ctx.yinxingTenantId);
    expect(JSON.parse(t.privacy_config_json || '{}').showroomPasscode).toBe(beforePrivacy.showroomPasscode);
    expect(JSON.parse(t.pricing_policy_json || '{}').mode).toBe(beforePricing.mode);
    expect(JSON.parse(t.pricing_policy_json || '{}').guideFloorRatio).toBe(beforePricing.guideFloorRatio);
  } finally {
    afterDb.close();
  }
});

test('V2-D06-12 owner 老板全权闭环：加导购/改安全口令/查 audit-logs 覆盖4类动作且脱敏', async () => {
  const secretPasscode = 'VIP7788';
  const addStaff = await apiJson('/api/studio/staff', {
    method: 'POST',
    token: ctx.yinxingOwner.token,
    body: { phone: '13700001099', nickname: '导购新人', password: 'newGuide123', role: 'guide' },
  });
  expect(addStaff.status).toBe(201);

  const secRes = await apiJson('/api/studio/settings', {
    method: 'PUT',
    token: ctx.yinxingOwner.token,
    body: { privacyConfig: { showroomPasscode: secretPasscode } },
  });
  expect(secRes.status).toBe(200);
  expect(secRes.requestId).toBeTruthy();
  ctx.yinxingAuditTraceId = secRes.requestId;

  // 确认 DB 中已更新口令
  const rawDb = openRawDb();
  try {
    const t = rawDb.prepare('SELECT privacy_config_json FROM tenants WHERE id = ?').get(ctx.yinxingTenantId);
    expect(JSON.parse(t.privacy_config_json).showroomPasscode).toBe(secretPasscode);
  } finally {
    rawDb.close();
  }

  const auditRes = await apiJson('/api/studio/audit-logs?limit=100', { token: ctx.yinxingOwner.token });
  expect(auditRes.status).toBe(200);
  const logs = auditRes.json.data.logs;
  const actions = new Set(logs.map((l) => l.action));
  for (const requiredAction of ['product.create', 'product.update', 'staff.upsert', 'settings.security_update']) {
    expect(actions.has(requiredAction), `audit-logs 缺少动作 ${requiredAction}，实际: ${[...actions].join(', ')}`).toBe(true);
  }

  // 安全校验：settings.security_update 日志绝不泄露明文口令与明文手机号
  const secLog = logs.find((l) => l.action === 'settings.security_update');
  expect(secLog).toBeTruthy();
  expect(secLog.actorRole).toBe('owner');
  expect(secLog.actorPhoneMasked).toBe('133****0982');
  expect(secLog.traceId).toBe(ctx.yinxingAuditTraceId);
  expect(JSON.stringify(secLog)).not.toContain(secretPasscode);
  expect(JSON.stringify(secLog)).not.toContain('13359140982');
});

test('V2-D06-13 ops_auditor（is_platform_admin=2）登录及 7 大只读接口全部 200', async () => {
  ctx.opsAuditor = await opsLogin(ctx.auditorPhone, 'auditor123456');
  expect(ctx.opsAuditor.user.opsRole).toBe('ops_auditor');

  const meRes = await apiJson('/api/ops/me', { token: ctx.opsAuditor.token });
  expect(meRes.status).toBe(200);
  expect(meRes.json.data.user.opsRole).toBe('ops_auditor');

  const readEndpoints = [
    '/api/ops/overview',
    '/api/ops/tenants',
    '/api/ops/token-economics',
    '/api/ops/traces',
    '/api/ops/logs',
    '/api/ops/caches',
    '/api/ops/audit-logs',
  ];
  for (const ep of readEndpoints) {
    const r = await apiJson(ep, { token: ctx.opsAuditor.token });
    expect(r.status, `ops_auditor GET ${ep} 应返回 200，实际 ${r.status}`).toBe(200);
    expect(r.json?.success).toBe(true);
  }
});

test('V2-D06-14 ops_auditor 全部 5 大写操作严格拦截 403 且无数据副作用', async () => {
  const token = ctx.opsAuditor.token;
  const writeChecks = [
    ['PATCH', `/api/ops/tenants/${ctx.muyeTenantId}`, { status: 'suspended' }],
    ['PUT', `/api/ops/tenants/${ctx.muyeTenantId}/budget`, { monthlyTokenLimit: 12345, monthlyCostLimitYuan: 50 }],
    ['POST', '/api/ops/caches/purge', { tenantSlug: 'yinxing' }],
    ['POST', '/api/ops/takedowns', { tenantId: ctx.muyeTenantId, complainantName: '审计员越权测试权利人' }],
    ['POST', '/api/ops/compliance/retention-cleanup', { dryRun: true }],
  ];
  for (const [method, ep, body] of writeChecks) {
    const r = await apiJson(ep, { method, token, body });
    expect(r.status, `ops_auditor ${method} ${ep} 应返回 403，实际 ${r.status}`).toBe(403);
    expect(r.json?.success).toBe(false);
  }

  // 验证目标租户未被挂起、未创建越权侵权工单
  const rawDb = openRawDb();
  try {
    const t = rawDb.prepare('SELECT status FROM tenants WHERE id = ?').get(ctx.muyeTenantId);
    expect(t.status).toBe('active');
    const tk = rawDb.prepare("SELECT id FROM ip_takedown_tickets WHERE complainant_name = '审计员越权测试权利人'").get();
    expect(tk).toBeUndefined();
  } finally {
    rawDb.close();
  }
});

test('V2-D06-15 ops_admin 执行挂起（含恢复）/调预算/清缓存均 200 且写入脱敏带 traceId 审计', async () => {
  ctx.opsAdmin = await opsLogin('13800000001', 'ops123456');
  expect(ctx.opsAdmin.user.opsRole).toBe('ops_admin');

  // 1. 挂起松鹤示范租户（避免影响 yinxing/muye 后续用例）
  const rawDb = openRawDb();
  let songheId = 't_nankang_songhe';
  try {
    const row = rawDb.prepare("SELECT id FROM tenants WHERE slug = 'nankang-songhe' LIMIT 1").get();
    if (row?.id) songheId = row.id;
  } finally {
    rawDb.close();
  }

  const suspendRes = await apiJson(`/api/ops/tenants/${songheId}`, {
    method: 'PATCH',
    token: ctx.opsAdmin.token,
    body: { status: 'suspended' },
  });
  expect(suspendRes.status).toBe(200);
  expect(suspendRes.json.data.tenant.status).toBe('suspended');
  ctx.opsAuditTraceIds.suspend = suspendRes.requestId;

  // 恢复 active
  const restoreRes = await apiJson(`/api/ops/tenants/${songheId}`, {
    method: 'PATCH',
    token: ctx.opsAdmin.token,
    body: { status: 'active' },
  });
  expect(restoreRes.status).toBe(200);
  expect(restoreRes.json.data.tenant.status).toBe('active');

  // 2. 调整预算
  const budgetRes = await apiJson(`/api/ops/tenants/${songheId}/budget`, {
    method: 'PUT',
    token: ctx.opsAdmin.token,
    body: { monthlyTokenLimit: 500000, monthlyCostLimitYuan: 120, alertPct: 80, downgradeOnExceed: true },
  });
  expect(budgetRes.status).toBe(200);
  expect(budgetRes.json.data.budget.monthlyTokenLimit).toBe(500000);
  ctx.opsAuditTraceIds.budget = budgetRes.requestId;

  // 3. 清理语义缓存
  const purgeRes = await apiJson('/api/ops/caches/purge', {
    method: 'POST',
    token: ctx.opsAdmin.token,
    body: { tenantSlug: 'nankang-songhe' },
  });
  expect(purgeRes.status).toBe(200);
  expect(typeof purgeRes.json.data.deleted).toBe('number');
  ctx.opsAuditTraceIds.purge = purgeRes.requestId;

  // 验证不可变 audit_logs
  const auditRes = await apiJson('/api/ops/audit-logs?limit=100', { token: ctx.opsAdmin.token });
  expect(auditRes.status).toBe(200);
  const logs = auditRes.json.data.logs;

  const suspendLog = logs.find((l) => l.action === 'ops.tenant.suspend' && l.targetId === songheId);
  const budgetLog = logs.find((l) => l.action === 'ops.tenant.budget_update' && l.targetId === songheId);
  const purgeLog = logs.find((l) => l.action === 'ops.cache.purge');
  expect(suspendLog, '缺少 ops.tenant.suspend 审计').toBeTruthy();
  expect(budgetLog, '缺少 ops.tenant.budget_update 审计').toBeTruthy();
  expect(purgeLog, '缺少 ops.cache.purge 审计').toBeTruthy();

  for (const [entry, expectedTrace] of [
    [suspendLog, ctx.opsAuditTraceIds.suspend],
    [budgetLog, ctx.opsAuditTraceIds.budget],
    [purgeLog, ctx.opsAuditTraceIds.purge],
  ]) {
    expect(entry.actorRole).toBe('ops_admin');
    expect(entry.actorPhoneMasked).toBe('138****0001');
    expect(entry.actorPhoneMasked).not.toContain('13800000001');
    expect(entry.traceId).toBeTruthy();
    expect(entry.traceId).toBe(expectedTrace);
  }
});

test('V2-D06-16 audit_logs 筛选/分页与自定义 X-Request-Id 透传关联验证', async () => {
  const customTraceId = 'req_custom_d06_audit_999';
  const createRes = await apiJson('/api/studio/products', {
    method: 'POST',
    token: ctx.yinxingOwner.token,
    headers: { 'X-Request-Id': customTraceId },
    body: { name: 'V2-D06 Trace关联茶几', categoryId: 'coffee_table', retailPriceYuan: 1299 },
  });
  expect(createRes.status).toBe(201);
  expect(createRes.requestId).toBe(customTraceId);

  const filtered = await apiJson('/api/studio/audit-logs?action=product.create&actorRole=owner&limit=20&offset=0', {
    token: ctx.yinxingOwner.token,
  });
  expect(filtered.status).toBe(200);
  expect(filtered.json.data.total).toBeGreaterThanOrEqual(1);
  const hit = filtered.json.data.logs.find((l) => l.traceId === customTraceId);
  expect(hit).toBeTruthy();
  expect(hit.action).toBe('product.create');
  expect(hit.actorRole).toBe('owner');
  expect(hit.targetId).toBe(createRes.json.data.product.id);

  // ops 侧分页验证
  const page1 = await apiJson('/api/ops/audit-logs?limit=2&offset=0', { token: ctx.opsAuditor.token });
  const page2 = await apiJson('/api/ops/audit-logs?limit=2&offset=2', { token: ctx.opsAuditor.token });
  expect(page1.status).toBe(200);
  expect(page2.status).toBe(200);
  expect(page1.json.data.logs.length).toBe(2);
  if (page2.json.data.logs.length > 0) {
    expect(page1.json.data.logs[0].id).not.toBe(page2.json.data.logs[0].id);
  }
});

test('V2-D06-17 跨租户 audit_logs 严格隔离（Studio 互不可见，含 ?tenantId 参数篡改防护）', async () => {
  // 慕野工厂 owner 制造一条独有审计记录
  const muyeCreate = await apiJson('/api/studio/products', {
    method: 'POST',
    token: ctx.muyeOwner.token,
    body: { name: '慕野独有隔离测试沙发', categoryId: 'sofa', retailPriceYuan: 8888 },
  });
  expect(muyeCreate.status).toBe(201);
  const muyeProdId = muyeCreate.json.data.product.id;

  // 银杏 owner 查 audit-logs（并试图附加 ?tenantId=muyeTenantId）
  const yxAudit = await apiJson(`/api/studio/audit-logs?limit=200&tenantId=${encodeURIComponent(ctx.muyeTenantId)}`, {
    token: ctx.yinxingOwner.token,
  });
  expect(yxAudit.status).toBe(200);
  expect(yxAudit.json.data.logs.length).toBeGreaterThan(0);
  for (const l of yxAudit.json.data.logs) {
    expect(l.tenantId).toBe(ctx.yinxingTenantId);
    expect(l.targetId).not.toBe(muyeProdId);
  }
  expect(JSON.stringify(yxAudit.json.data.logs)).not.toContain('慕野独有隔离测试沙发');

  // 慕野 owner 反向验证看不到银杏的记录（包括试图传 ?tenantId=yinxingTenantId）
  const muyeAudit = await apiJson(`/api/studio/audit-logs?limit=200&tenantId=${encodeURIComponent(ctx.yinxingTenantId)}`, {
    token: ctx.muyeOwner.token,
  });
  expect(muyeAudit.status).toBe(200);
  const hitOwn = muyeAudit.json.data.logs.find((l) => l.targetId === muyeProdId);
  expect(hitOwn).toBeTruthy();
  for (const l of muyeAudit.json.data.logs) {
    expect(l.tenantId).toBe(ctx.muyeTenantId);
  }
  expect(JSON.stringify(muyeAudit.json.data.logs)).not.toContain('V2-D06 Trace关联茶几');
  expect(JSON.stringify(muyeAudit.json.data.logs)).not.toContain('settings.security_update');
});

test('V2-D06-18 失效 / 伪造 / 过期 / 已撤销 token 访问 Studio 与 Ops 全部 401', async () => {
  // 写入一条已过期 studio session 与已过期 ops session
  const expiredStudio = 'pf_expired_studio_d06';
  const expiredOps = 'pf_expired_ops_d06';
  const past = new Date(Date.now() - 3600 * 1000).toISOString();
  const now = new Date().toISOString();
  const rawDb = openRawDb();
  try {
    rawDb.prepare(`
      INSERT OR REPLACE INTO sessions (token, user_id, tenant_id, scope, expires_at, created_at)
      VALUES (?, 'u_yinxing_owner', ?, 'studio', ?, ?)
    `).run(expiredStudio, ctx.yinxingTenantId, past, now);
    rawDb.prepare(`
      INSERT OR REPLACE INTO sessions (token, user_id, tenant_id, scope, expires_at, created_at)
      VALUES (?, 'u_ops_admin', NULL, 'ops', ?, ?)
    `).run(expiredOps, past, now);
  } finally {
    rawDb.close();
  }

  // 登录临时会话并登出撤销
  const tempStudio = await studioLogin(ctx.guide2Phone, 'guidePassword2');
  const logoutRes = await apiJson('/api/studio/logout', { method: 'POST', token: tempStudio.token });
  expect(logoutRes.status).toBe(200);

  for (const badToken of ['', 'pf_forged_fake_token_123', expiredStudio, tempStudio.token]) {
    const r = await apiJson('/api/studio/me', { token: badToken });
    expect(r.status, `Studio 应拒绝无效 token=${badToken}`).toBe(401);
  }

  const tempOps = await opsLogin('13800000001', 'ops123456');
  const opsLogout = await apiJson('/api/ops/logout', { method: 'POST', token: tempOps.token });
  expect(opsLogout.status).toBe(200);

  for (const badToken of ['', 'pf_forged_ops_token_123', expiredOps, tempOps.token]) {
    const r = await apiJson('/api/ops/overview', { token: badToken });
    expect(r.status, `Ops 应拒绝无效 token=${badToken}`).toBe(401);
  }

  // 验证过期 session 已被服务端惰性清理
  const checkDb = openRawDb();
  try {
    expect(checkDb.prepare('SELECT token FROM sessions WHERE token = ?').get(expiredStudio)).toBeUndefined();
    expect(checkDb.prepare('SELECT token FROM sessions WHERE token = ?').get(expiredOps)).toBeUndefined();
  } finally {
    checkDb.close();
  }
});

test('V2-D06-19 混合 Cookie 与跨 Scope 会话防越权（pf_cust/pf_studio/pf_ops/pf_session/Bearer）', async () => {
  // 1. 仅带 customer Cookie 访问 Studio / Ops → 401
  expect((await apiJson('/api/studio/me', { cookie: `pf_cust_session=${ctx.customerToken}` })).status).toBe(401);
  expect((await apiJson('/api/ops/overview', { cookie: `pf_cust_session=${ctx.customerToken}` })).status).toBe(401);

  // 2. 同时带 guide 的 pf_studio_session 与超管的 pf_ops_session 访问 Studio → 仍只是 guide（写操作 403）
  const mixedCookie1 = `pf_studio_session=${ctx.guide.token}; pf_ops_session=${ctx.opsAdmin.token}`;
  const me1 = await apiJson('/api/studio/me', { cookie: mixedCookie1 });
  expect(me1.status).toBe(200);
  expect(me1.json.data.role).toBe('guide');
  expect((await apiJson('/api/studio/audit-logs', { cookie: mixedCookie1 })).status).toBe(403);

  // 3. 同时带 owner 的 pf_studio_session 与伪造的 pf_ops_session 访问 Ops → 401（绝不回退到 studio）
  const mixedCookie2 = `pf_studio_session=${ctx.yinxingOwner.token}; pf_ops_session=pf_invalid_ops`;
  expect((await apiJson('/api/ops/overview', { cookie: mixedCookie2 })).status).toBe(401);

  // 4. 用 owner 的 studio token 冒充旧版 pf_session 或 Bearer 访问 Ops → 401
  expect((await apiJson('/api/ops/overview', { cookie: `pf_session=${ctx.yinxingOwner.token}` })).status).toBe(401);
  expect((await apiJson('/api/ops/overview', { token: ctx.yinxingOwner.token })).status).toBe(401);

  // 5. 用 ops_admin token 冒充 Bearer 访问 Studio → 401
  expect((await apiJson('/api/studio/me', { token: ctx.opsAdmin.token })).status).toBe(401);

  // 6. Authorization: Bearer 伪造 token + 合法 owner Cookie → 以 Bearer 为准返回 401
  const bearerWins = await apiJson('/api/studio/me', {
    token: 'pf_forged_bearer_token',
    cookie: `pf_studio_session=${ctx.yinxingOwner.token}`,
  });
  expect(bearerWins.status).toBe(401);
});

test('V2-D06-20 跨租户商品修改防护与 owner 离职交接审计闭环（staff.handover）', async () => {
  // 银杏 owner 试图修改/删除慕野商品 ID → 必须 404 且慕野数据不变
  const crossPatch = await apiJson(`/api/studio/products/${ctx.muyeProductId}`, {
    method: 'PATCH',
    token: ctx.yinxingOwner.token,
    body: { name: '跨租户篡改' },
  });
  expect(crossPatch.status).toBe(404);
  const crossDel = await apiJson(`/api/studio/products/${ctx.muyeProductId}`, {
    method: 'DELETE',
    token: ctx.yinxingOwner.token,
  });
  expect(crossDel.status).toBe(404);

  // 重新登录 guide2（先前已登出）并由 owner 执行离职一键资产交接给 guide
  const g2Fresh = await studioLogin(ctx.guide2Phone, 'guidePassword2');
  const handoverRes = await apiJson(`/api/studio/staff/${g2Fresh.user.id}/handover`, {
    method: 'POST',
    token: ctx.yinxingOwner.token,
    body: { toUserId: ctx.guide.user.id, deactivateSource: true, reason: 'V2-D06 离职交接演练' },
  });
  expect(handoverRes.status).toBe(200);

  // 已停用导购的旧 token 立即失效（403 无可用工作台权限）
  const afterHandoverMe = await apiJson('/api/studio/me', { token: g2Fresh.token });
  expect([401, 403]).toContain(afterHandoverMe.status);

  // audit-logs 存在 staff.handover 记录
  const auditRes = await apiJson('/api/studio/audit-logs?action=staff.handover&limit=10', {
    token: ctx.yinxingOwner.token,
  });
  expect(auditRes.status).toBe(200);
  const hit = auditRes.json.data.logs.find((l) => l.targetId === g2Fresh.user.id);
  expect(hit).toBeTruthy();
  expect(hit.actorRole).toBe('owner');
  expect(hit.diff.toUserId).toBe(ctx.guide.user.id);
});
