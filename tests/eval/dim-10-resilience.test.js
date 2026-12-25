// D10 · 异常恢复与弱网容错（20 条）
// 自带 3569 端口服务器 + 临时 SQLite；离线确定性（CHAT_GUIDE_FAKE_MODEL=1、清空所有外部 key）。
import { test, expect } from '@playwright/test';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..', '..');
const PORT = 3569;
const BASE = `http://127.0.0.1:${PORT}`;
const DB_PATH = path.join(os.tmpdir(), `yxjia-dim10-${Date.now()}.sqlite`);
const ORDERS_FILE = path.join(ROOT, 'data', 'orders.json');
const APPOINTMENTS_FILE = path.join(ROOT, 'data', 'appointments.json');

let child = null;
let serverLogs = [];
let ordersBackup = null;
let apptsBackup = null;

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

async function req(pathname, { method = 'GET', headers = {}, body } = {}) {
  const r = await fetch(`${BASE}${pathname}`, { method, headers, body });
  const text = await r.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* 非 JSON */ }
  return { status: r.status, headers: r.headers, text, json };
}

function postJson(pathname, payload) {
  return req(pathname, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: typeof payload === 'string' ? payload : JSON.stringify(payload),
  });
}

function rawGet(pathname, headers = {}) {
  return new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port: PORT, path: pathname, method: 'GET', headers }, (res) => {
      let body = '';
      res.on('data', (c) => { body += c; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
    });
    r.on('error', reject);
    r.end();
  });
}

function parseSse(text) {
  return text
    .split('\n\n')
    .map((chunk) => {
      const line = chunk.split('\n').find((l) => l.startsWith('data: '));
      if (!line) return null;
      try { return JSON.parse(line.slice(6)); } catch { return null; }
    })
    .filter(Boolean);
}

function oversizedJsonBody() {
  return JSON.stringify({ message: 'a'.repeat(10 * 1024 * 1024 + 512 * 1024) });
}

function localToday() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

const STACK_LEAK_RE = /\/Users\/|node_modules|\.js:\d+|SyntaxError|PayloadTooLargeError|at\s+\w+\s+\(/;

test.beforeAll(async () => {
  await assertPortFree(PORT);
  ordersBackup = fs.existsSync(ORDERS_FILE) ? fs.readFileSync(ORDERS_FILE, 'utf8') : null;
  apptsBackup = fs.existsSync(APPOINTMENTS_FILE) ? fs.readFileSync(APPOINTMENTS_FILE, 'utf8') : null;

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
  // 还原被下单/预约测试写过的 JSON（只还原自己动过的两个文件）
  if (ordersBackup !== null) fs.writeFileSync(ORDERS_FILE, ordersBackup);
  if (apptsBackup !== null) fs.writeFileSync(APPOINTMENTS_FILE, apptsBackup);
  for (const suffix of ['', '-shm', '-wal']) {
    try { fs.rmSync(DB_PATH + suffix, { force: true }); } catch { /* ignore */ }
  }
});

test('D10-01 非法 JSON body 返回 400 JSON 人话（不是 500 / HTML）', async () => {
  const res = await postJson('/api/orders', '{"name":"张三", "phone":');
  expect(res.status).toBe(400);
  expect(res.headers.get('content-type') || '').toContain('application/json');
  expect(res.json?.success).toBe(false);
  expect(res.json?.error).toContain('JSON');
  expect(res.text).not.toMatch(STACK_LEAK_RE);
});

test('D10-02 超过 10MB 的请求体返回 413 JSON 人话且不泄露堆栈', async () => {
  const res = await postJson('/api/t/yinxing/chat', oversizedJsonBody());
  expect(res.status).toBe(413);
  expect(res.headers.get('content-type') || '').toContain('application/json');
  expect(res.json?.success).toBe(false);
  expect(res.json?.error).toMatch(/过大|太大/);
  expect(res.text).not.toMatch(STACK_LEAK_RE);
});

test('D10-03 未知 /api 路由返回 404 JSON 而不是 HTML/500', async () => {
  const getRes = await req('/api/definitely-not-exists-d10');
  expect(getRes.status).toBe(404);
  expect(getRes.headers.get('content-type') || '').toContain('application/json');
  expect(getRes.json).toMatchObject({ success: false, error: 'API 不存在' });

  const postRes = await postJson('/api/definitely-not-exists-d10', { a: 1 });
  expect(postRes.status).toBe(404);
  expect(postRes.json?.success).toBe(false);
});

test('D10-04 未知非 api 页面返回 404 且服务不崩', async () => {
  const res = await req('/no-such-page-d10-xyz');
  expect(res.status).toBe(404);
  expect(res.text).not.toMatch(STACK_LEAK_RE);

  const alive = await req('/api/products');
  expect(alive.status).toBe(200);
  expect(alive.json?.success).toBe(true);
});

test('D10-05 空 message 聊天返回 400 人话（空串与纯空格）', async () => {
  for (const message of ['', '   ', '\n\t']) {
    const res = await postJson('/api/t/yinxing/chat', { message });
    expect(res.status, `message=${JSON.stringify(message)}`).toBe(400);
    expect(res.json?.success).toBe(false);
    expect(res.json?.error).toContain('请输入您想咨询的问题');
  }
});

test('D10-06 不存在的租户 slug 快速返回 404 人话', async () => {
  const started = Date.now();
  const res = await postJson('/api/t/no-such-tenant-d10/chat', { message: '沙发多少钱' });
  const elapsed = Date.now() - started;
  expect(res.status).toBe(404);
  expect(res.json?.success).toBe(false);
  expect(res.json?.error).toContain('未找到该品牌展厅');
  expect(elapsed).toBeLessThan(2000);

  const boot = await req('/api/t/no-such-tenant-d10/bootstrap');
  expect(boot.status).toBe(404);
  expect(boot.json?.success).toBe(false);
});

test('D10-07 message 传数组/对象等错误类型返回 400 人话且不崩', async () => {
  const arr = await postJson('/api/t/yinxing/chat', { message: ['沙发', '床'] });
  expect(arr.status).toBe(400);
  expect(arr.headers.get('content-type') || '').toContain('application/json');
  expect(arr.json?.success).toBe(false);
  expect(arr.json?.error).toContain('问题格式不对');

  const obj = await postJson('/api/t/yinxing/chat', { message: { text: '沙发' } });
  expect(obj.status).toBe(400);
  expect(obj.json?.error).toContain('问题格式不对');

  const stream = await postJson('/api/t/yinxing/chat/stream', { message: ['沙发'] });
  expect(stream.status).toBe(400);
  expect(stream.headers.get('content-type') || '').toContain('application/json');

  const okRes = await postJson('/api/t/yinxing/chat', { message: '沙发多少钱' });
  expect(okRes.status).toBe(200);
  expect(okRes.json?.data?.reply).toBeTruthy();
});

test('D10-08 重复提交同一订单（同手机号+同商品+同内容）幂等不重复落单', async () => {
  const phone = '13900001008';
  const payload = {
    name: '幂等测试客户',
    phone,
    productId: 'sofa-1',
    address: '柞水县测试路 8 号',
    spec: '3.4 米·米灰',
    note: '弱网重试',
  };
  const first = await postJson('/api/orders', payload);
  expect(first.status).toBe(200);
  expect(first.json?.success).toBe(true);
  const firstId = first.json.data.order.id;
  expect(firstId).toMatch(/^O/);
  expect(first.json.data.idempotent).toBeUndefined();

  const second = await postJson('/api/orders', payload);
  expect(second.status).toBe(200);
  expect(second.json?.success).toBe(true);
  expect(second.json.data.order.id).toBe(firstId);
  expect(second.json.data.idempotent).toBe(true);
  expect(second.headers.get('idempotency-replayed')).toBe('true');

  const list = await req(`/api/orders/by-phone/${phone}`);
  expect(list.status).toBe(200);
  const mine = list.json.data.orders.filter((o) => o.id === firstId);
  expect(mine).toHaveLength(1);
  expect(list.json.data.orders.filter((o) => o.productId === 'sofa-1')).toHaveLength(1);
});

test('D10-09 重复提交同一预约幂等不重复且不崩', async () => {
  const phone = '13900001009';
  const payload = {
    name: '重复预约测试',
    phone,
    date: localToday(),
    slot: '上午 9:00-12:00',
    productIds: ['sofa-2'],
    note: '双击提交',
  };
  const first = await postJson('/api/appointments', payload);
  expect(first.status).toBe(200);
  expect(first.json?.success).toBe(true);
  const firstId = first.json.data.appointment.id;
  expect(firstId).toMatch(/^A/);

  const second = await postJson('/api/appointments', payload);
  expect(second.status).toBe(200);
  expect(second.json?.success).toBe(true);
  expect(second.json.data.appointment.id).toBe(firstId);
  expect(second.json.data.idempotent).toBe(true);
  expect(second.headers.get('idempotency-replayed')).toBe('true');

  // 直接读落盘 JSON 验证只写了一条（也避免占用按手机号查询的 IP 限额）
  const saved = JSON.parse(fs.readFileSync(APPOINTMENTS_FILE, 'utf8'));
  const mine = saved.appointments.filter((a) => a.phone === phone);
  expect(mine).toHaveLength(1);
  expect(mine[0].id).toBe(firstId);
});

test('D10-10 并发 5 个 chat/stream 全部完整返回且互不串线', async () => {
  const messages = ['沙发多少钱', '床有现货吗', '餐桌多大尺寸', '柜子怎么保养', '想预约到店看实物'];
  const started = Date.now();
  const results = await Promise.all(
    messages.map(async (message, i) => {
      const r = await postJson('/api/t/yinxing/chat/stream', { message });
      return { i, status: r.status, ct: r.headers.get('content-type') || '', events: parseSse(r.text) };
    })
  );
  const elapsed = Date.now() - started;
  expect(elapsed).toBeLessThan(15000);

  const traceIds = new Set();
  for (const r of results) {
    expect(r.status, `req#${r.i}`).toBe(200);
    expect(r.ct, `req#${r.i}`).toContain('text/event-stream');
    const types = r.events.map((e) => e.type);
    expect(types[0], `req#${r.i} 首事件`).toBe('status');
    expect(types[types.length - 1], `req#${r.i} 末事件`).toBe('done');
    expect(types.filter((t) => t === 'delta').length, `req#${r.i} delta 数`).toBeGreaterThanOrEqual(1);
    const done = r.events.find((e) => e.type === 'done');
    expect(done.reply, `req#${r.i} reply`).toBeTruthy();
    expect(done.traceId, `req#${r.i} traceId`).toBeTruthy();
    traceIds.add(done.traceId);
  }
  expect(traceIds.size).toBe(5);
});

test('D10-11 构造非法参数请求后服务仍健康返回 200（异常兜底）', async () => {
  const bad = await Promise.all([
    postJson('/api/orders', 'not-json-at-all'),
    postJson('/api/t/yinxing/chat', { message: ['bad'] }),
    postJson('/api/t/no-such-tenant-d10/chat', { message: 'hi' }),
    postJson('/api/appointments', { name: '', phone: '123', date: 'x', slot: 'y' }),
    postJson('/api/t/yinxing/tryon/jobs', '{bad'),
  ]);
  expect(bad.map((r) => r.status).every((s) => s >= 400 && s < 500)).toBe(true);
  expect(child.exitCode).toBeNull();

  const products = await req('/api/products');
  expect(products.status).toBe(200);
  expect(products.json?.success).toBe(true);
  expect(Array.isArray(products.json?.data?.products)).toBe(true);
  expect(products.json.data.products.length).toBeGreaterThan(0);

  const boot = await req('/api/t/yinxing/bootstrap');
  expect(boot.status).toBe(200);
  expect(boot.json?.success).toBe(true);
});

test('D10-12 各类错误响应不泄露堆栈或服务器内部路径', async () => {
  const responses = await Promise.all([
    postJson('/api/orders', '{broken'),
    postJson('/api/t/yinxing/chat', oversizedJsonBody()),
    req('/api/no-such-api-d10'),
    postJson('/api/t/no-such-tenant-d10/chat', { message: 'hi' }),
    postJson('/api/t/yinxing/chat', { message: '' }),
    req('/api/auth/me', { headers: { Cookie: 'yxjia_sid=deadbeef' } }),
    postJson('/api/t/yinxing/chat', { message: ['bad'] }),
  ]);
  const statuses = responses.map((r) => r.status);
  expect(statuses).toEqual([400, 413, 404, 404, 400, 401, 400]);
  for (const r of responses) {
    expect(r.headers.get('content-type') || '', `status=${r.status}`).toContain('application/json');
    expect(r.text, `status=${r.status} 泄露堆栈/路径`).not.toMatch(STACK_LEAK_RE);
    expect(r.json?.success).toBe(false);
    expect(String(r.json?.error || '').length).toBeGreaterThan(0);
  }
});

test('D10-13 触发限流返回 429 且带人话与 Retry 信息', async () => {
  // /api/appointments/by-phone/:phone 未登录按 IP 每天 20 次；第 21 次应 429
  for (let i = 1; i <= 20; i++) {
    const r = await req('/api/appointments/by-phone/13800138000');
    expect(r.status, `第 ${i} 次`).toBe(200);
  }
  const limited = await req('/api/appointments/by-phone/13800138000');
  expect(limited.status).toBe(429);
  expect(limited.headers.get('content-type') || '').toContain('application/json');
  expect(limited.json?.success).toBe(false);
  expect(limited.json?.error).toContain('今天查询次数已用完');
  expect(limited.json?.error).toContain('13359140982');
  const retryAfter = Number(limited.json?.retryAfterSeconds);
  expect(retryAfter).toBeGreaterThan(0);
  expect(limited.headers.get('retry-after')).toBe(String(retryAfter));
});

test('D10-14 超长 query / 超长 header 不崩且服务继续可用', async () => {
  const longQuery = await rawGet(`/api/products?x=${'a'.repeat(20000)}`);
  expect([400, 414, 431]).toContain(longQuery.status);

  const longHeader = await rawGet('/api/products', { 'x-huge-header': 'a'.repeat(30000) });
  expect([400, 414, 431]).toContain(longHeader.status);

  expect(child.exitCode).toBeNull();
  const alive = await req('/api/products');
  expect(alive.status).toBe(200);
  expect(alive.json?.success).toBe(true);
});

test('D10-15 空 body 的 POST 返回 400 人话（订单/聊天/预约）', async () => {
  const order = await postJson('/api/orders', '');
  expect(order.status).toBe(400);
  expect(order.json?.success).toBe(false);
  expect(order.json?.error).toBe('商品必填');

  const chat = await postJson('/api/t/yinxing/chat', '');
  expect(chat.status).toBe(400);
  expect(chat.json?.success).toBe(false);
  expect(chat.json?.error).toContain('请输入您想咨询的问题');

  const appt = await postJson('/api/appointments', '');
  expect(appt.status).toBe(400);
  expect(appt.json?.success).toBe(false);
  expect(appt.json?.error).toContain('怎么称呼您');
});

test('D10-16 错误 Content-Type（text/plain）容错返回 400 人话而不是 500', async () => {
  const order = await req('/api/orders', {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain' },
    body: JSON.stringify({ name: '张三', phone: '13900001016', productId: 'sofa-1' }),
  });
  expect(order.status).toBe(400);
  expect(order.headers.get('content-type') || '').toContain('application/json');
  expect(order.json?.success).toBe(false);
  expect(order.json?.error).toBe('商品必填');

  const chat = await req('/api/t/yinxing/chat', {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain' },
    body: '沙发多少钱',
  });
  expect(chat.status).toBe(400);
  expect(chat.json?.success).toBe(false);
  expect(chat.json?.error).toContain('请输入您想咨询的问题');

  expect(child.exitCode).toBeNull();
});

test('D10-17 无效 token 返回 401 人话而不是 500', async () => {
  const me = await req('/api/auth/me', { headers: { Cookie: 'yxjia_sid=invalid-token-d10' } });
  expect(me.status).toBe(401);
  expect(me.headers.get('content-type') || '').toContain('application/json');
  expect(me.json?.success).toBe(false);
  expect(me.json?.error).toBe('未登录');

  const leads = await req('/api/t/yinxing/leads/mine', { headers: { Cookie: 'pf_cust_session=pf_invalid_d10' } });
  expect(leads.status).toBe(401);
  expect(leads.json?.success).toBe(false);
  expect(leads.json?.error).toContain('请先登录');

  // 可选鉴权接口收到坏 token 也只是按游客处理，不能 500
  const tenantMe = await req('/api/t/yinxing/auth/me', { headers: { Cookie: 'pf_cust_session=pf_invalid_d10' } });
  expect(tenantMe.status).toBe(200);
  expect(tenantMe.json?.data?.user).toBeNull();
});

test('D10-18 同一 session 并发请求不互相污染（租户隔离）', async () => {
  const phone = '13900001018';
  const sent = await postJson('/api/t/yinxing/auth/send-code', { phone });
  expect(sent.status).toBe(200);
  const code = sent.json?.data?.devCode;
  expect(code, '非生产环境应回显 devCode 供自动化测试').toBeTruthy();

  const login = await postJson('/api/t/yinxing/auth/login', { phone, code });
  expect(login.status).toBe(200);
  const token = login.json?.data?.token;
  expect(token).toBeTruthy();

  const cookie = `pf_cust_session=${token}`;
  const results = await Promise.all([
    ...[0, 1, 2].map(() => req('/api/t/yinxing/auth/me', { headers: { Cookie: cookie } })),
    ...[0, 1, 2].map(() => req('/api/t/longjiang-muye/auth/me', { headers: { Cookie: cookie } })),
  ]);
  for (const r of results.slice(0, 3)) {
    expect(r.status).toBe(200);
    expect(r.json?.data?.user?.phone).toBe(phone);
    expect(r.json?.data?.user?.id).toBeTruthy();
  }
  for (const r of results.slice(3)) {
    expect(r.status).toBe(200);
    expect(r.json?.data?.user).toBeNull();
    expect(r.json?.data?.leadUnlocked).toBe(false);
  }
});

test('D10-19 静态文件路径穿越（/..%2f）被拦，正常图片仍可访问', async () => {
  const attacks = [
    '/..%2f..%2fpackage.json',
    '/..%2fdata%2forders.json',
    '/images/..%2f..%2fpackage.json',
    '/uploads/..%2f..%2fdata%2forders.json',
  ];
  for (const p of attacks) {
    const r = await rawGet(p);
    expect(r.status, `路径穿越 ${p}`).toBeGreaterThanOrEqual(400);
    expect(r.status, `路径穿越 ${p}`).not.toBe(500);
    expect(r.body, `路径穿越 ${p} 泄露内容`).not.toContain('yxjia-furniture-mvp');
    expect(r.body, `路径穿越 ${p} 泄露订单`).not.toContain('13800138000');
    expect(r.body, `路径穿越 ${p} 泄露订单`).not.toContain('"orders"');
  }

  const img = await req('/images/sofa-zhongshi.jpg');
  expect(img.status).toBe(200);
  expect(img.headers.get('content-type') || '').toContain('image/');
  expect(img.text.length).toBeGreaterThan(1000);
});

test('D10-20 异常请求风暴后进程仍存活，/api/products 依然 200', async () => {
  const storm = await Promise.all([
    postJson('/api/orders', '{bad-1'),
    postJson('/api/orders', '{bad-2'),
    postJson('/api/t/yinxing/chat', { message: ['x'] }),
    postJson('/api/t/yinxing/chat', { message: { x: 1 } }),
    req('/api/unknown-d10-a'),
    req('/api/unknown-d10-b'),
    postJson('/api/t/no-such-tenant-d10/chat', { message: 'hi' }),
    rawGet('/..%2f..%2fpackage.json'),
    req('/api/appointments/by-phone/not-a-phone'),
  ]);
  expect(storm.every((r) => r.status >= 400 && r.status < 500)).toBe(true);
  expect(child.exitCode).toBeNull();

  const products = await req('/api/products');
  expect(products.status).toBe(200);
  expect(products.json?.success).toBe(true);
  expect(products.json.data.products.length).toBeGreaterThan(0);

  const health = await req('/api/t/yinxing/bootstrap');
  expect(health.status).toBe(200);
  expect(health.json?.success).toBe(true);
});
