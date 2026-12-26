/**
 * V2-D10 · 结构化脱敏日志与三端韧性（端口 3579，恰好 20 条）
 *
 * 覆盖：
 *   - maskPhone / redact 全路径脱敏、循环引用与深层嵌套防崩溃
 *   - queryLogs 内存环形缓冲（上限 500）、LOG_LEVEL=error 时缓冲保留 info/warn、LOG_JSON=0 文本脱敏
 *   - GET /api/ops/logs 401 鉴权与 level / traceId / tenant / q / limit 精确检索及 totalBuffered
 *   - chat.stream.done 结构化日志含 routeTier / cacheHit / cacheKey / ttftMs / totalMs / requestId
 *   - 异常输入风暴（非法 JSON / 错误 Content-Type / 413 / 数组 message / 畸形 URI / 路径穿越 / 401 / 404）后零泄露且服务健康
 *   - 访问日志手机号脱敏 & query string 密钥防泄露
 *   - 并发 6 个混合请求零崩溃、零串线
 *   - 幂等性：租户订单并发 Idempotency-Key、门店预约 60s 去重、核销券并发防重放
 *   - /ops 页面端到端点击「结构化日志检索」并检索 .log-line，零明文手机/密钥、零 pageerror
 */
import { test, expect } from '@playwright/test';
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { assertPortFree } from './helpers/assert-port-free.mjs';
import {
  maskPhone,
  redact,
  shouldLog,
  logInfo,
  queryLogs,
} from '../../src/platform/services/logger.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..', '..');
const PORT = 3579;
const BASE = `http://127.0.0.1:${PORT}`;
const LOGGER_URL = pathToFileURL(path.join(ROOT, 'src', 'platform', 'services', 'logger.js')).href;
const APPOINTMENTS_FILE = path.join(ROOT, 'data', 'appointments.json');
const ORDERS_FILE = path.join(ROOT, 'data', 'orders.json');

const OPS_PHONE = '13800000001';
const OPS_PASSWORD = 'ops123456';
const STUDIO_PHONE = '13359140982';
const STUDIO_PASSWORD = '123456';

const STACK_LEAK_RE = /\/Users\/|node_modules|\.js:\d+|SyntaxError|PayloadTooLargeError|URIError|at\s+[\w.]+\s+\(/;
const RAW_PHONE_RE = /(?<!\d)1[3-9]\d{9}(?!\d)/;

let serverProc = null;
let dbPath = '';
let apptsBackup = null;
let ordersBackup = null;
let cachedProductId = '';

const logLines = [];
const pending = { stdout: '', stderr: '' };

test.setTimeout(45000);

function consume(stream, chunk) {
  pending[stream] += chunk.toString('utf8');
  const parts = pending[stream].split('\n');
  pending[stream] = parts.pop();
  for (const raw of parts) {
    const line = raw.replace(/\r$/, '');
    if (!line.trim()) continue;
    let parsed = null;
    try { parsed = JSON.parse(line); } catch { /* 非 JSON 行 */ }
    logLines.push({ stream, raw: line, parsed });
  }
}

async function waitForLog(predicate, timeoutMs = 8000) {
  const started = Date.now();
  for (;;) {
    const found = logLines.find((l) => l.parsed && predicate(l.parsed, l));
    if (found) return found;
    if (Date.now() - started > timeoutMs) {
      throw new Error(`等待日志超时；最近 5 条: ${logLines.slice(-5).map((l) => l.raw).join(' | ')}`);
    }
    await new Promise((r) => setTimeout(r, 25));
  }
}

async function waitReady(timeoutMs = 25000) {
  const started = Date.now();
  for (;;) {
    if (serverProc && serverProc.exitCode !== null) {
      throw new Error(`服务提前退出 exit=${serverProc.exitCode}\n${logLines.slice(-20).map((l) => l.raw).join('\n')}`);
    }
    try {
      const r = await fetch(`${BASE}/api/products`, { signal: AbortSignal.timeout(1000) });
      if (r.ok) return;
    } catch { /* 尚未监听 */ }
    if (Date.now() - started > timeoutMs) {
      throw new Error(`V2-D10 server 未在预期时间内就绪\n${logLines.slice(-20).map((l) => l.raw).join('\n')}`);
    }
    await new Promise((r) => setTimeout(r, 200));
  }
}

async function req(pathname, { method = 'GET', headers = {}, body } = {}) {
  const r = await fetch(`${BASE}${pathname}`, { method, headers, body });
  const text = await r.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* 非 JSON */ }
  return { status: r.status, headers: r.headers, text, json };
}

function rawHttp(pathname, { method = 'GET', headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port: PORT, path: pathname, method, headers }, (res) => {
      let data = '';
      res.on('data', (c) => { data += c; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: data }));
    });
    r.on('error', reject);
    if (body !== null) r.write(body);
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

async function opsLogin() {
  const r = await req('/api/ops/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ phone: OPS_PHONE, password: OPS_PASSWORD }),
  });
  expect(r.status).toBe(200);
  const cookie = (r.headers.get('set-cookie') || '').split(';')[0];
  expect(cookie).toContain('pf_ops_session=');
  const token = r.json?.data?.token || '';
  expect(token).toBeTruthy();
  return { cookie, token, body: r.json };
}

async function studioLogin() {
  const r = await req('/api/studio/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ phone: STUDIO_PHONE, password: STUDIO_PASSWORD }),
  });
  expect(r.status).toBe(200);
  const cookie = (r.headers.get('set-cookie') || '').split(';')[0];
  expect(cookie).toContain('pf_studio_session=');
  return { cookie, token: r.json?.data?.token || '' };
}

async function getFirstYinxingProductId() {
  if (cachedProductId) return cachedProductId;
  const r = await req('/api/t/yinxing/products');
  expect(r.status).toBe(200);
  const list = r.json?.data?.products || r.json?.data?.items || r.json?.products || [];
  expect(list.length).toBeGreaterThan(0);
  cachedProductId = list[0].id || list[0].productId;
  expect(cachedProductId).toBeTruthy();
  return cachedProductId;
}

function localToday() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

test.beforeAll(async () => {
  await assertPortFree(PORT);
  apptsBackup = fs.existsSync(APPOINTMENTS_FILE) ? fs.readFileSync(APPOINTMENTS_FILE, 'utf8') : null;
  ordersBackup = fs.existsSync(ORDERS_FILE) ? fs.readFileSync(ORDERS_FILE, 'utf8') : null;
  dbPath = path.join(os.tmpdir(), `yxjia-v2-dim10-${Date.now()}.sqlite`);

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
  serverProc.stdout.on('data', (c) => consume('stdout', c));
  serverProc.stderr.on('data', (c) => consume('stderr', c));
  await waitReady();
});

test.afterAll(async () => {
  if (serverProc && serverProc.exitCode === null) {
    const exited = new Promise((resolve) => serverProc.once('exit', resolve));
    serverProc.kill('SIGTERM');
    await Promise.race([exited, new Promise((r) => setTimeout(r, 3000))]);
    if (serverProc.exitCode === null) serverProc.kill('SIGKILL');
  }
  for (const suffix of ['', '-wal', '-shm']) {
    try { fs.rmSync(dbPath + suffix, { force: true }); } catch { /* ignore */ }
  }
  if (apptsBackup !== null) {
    try { fs.writeFileSync(APPOINTMENTS_FILE, apptsBackup, 'utf8'); } catch { /* ignore */ }
  }
  if (ordersBackup !== null) {
    try { fs.writeFileSync(ORDERS_FILE, ordersBackup, 'utf8'); } catch { /* ignore */ }
  }
});

test('V2-D10-01 maskPhone 与 redact 全路径脱敏（手机号/密码/口令/密钥/msg）', async () => {
  expect(maskPhone('13800138000')).toBe('138****8000');
  expect(maskPhone('请联系客户13912345678确认送货')).toBe('请联系客户139****5678确认送货');
  expect(maskPhone('单号12345678901234567不是手机号')).toBe('单号12345678901234567不是手机号');
  expect(maskPhone(null)).toBe('');

  const input = {
    phone: '13800138000',
    customerPhone: '13999998888',
    password: 'MySecretPassword!',
    showroomPasscode: '8866',
    token: 'pf_live_token_abc123',
    apiKey: 'sk-live-9876543210',
    api_key: 'sk-underscore-xyz',
    cookie: 'pf_ops_session=pf_secret_cookie',
    authorization: 'Bearer eyJhbGciOiJIUzI1NiJ9',
    verifyCode: '654321',
    secret: 'top_secret_hmac',
    idCard: '510101199001011234',
    openid: 'oUpF8uMuAJO_M2pxb1Q9zNjWeS6o',
    nested: {
      note: '回拨 15800001111 咨询沙发',
      items: [{ token: 'inner-tok-99', desc: '备选 17766665555' }],
    },
    emptyToken: '',
  };
  const out = redact(input);
  expect(out.phone).toBe('[REDACTED]');
  expect(out.customerPhone).toBe('[REDACTED]');
  expect(out.password).toBe('[REDACTED]');
  expect(out.showroomPasscode).toBe('[REDACTED]');
  expect(out.token).toBe('[REDACTED]');
  expect(out.apiKey).toBe('[REDACTED]');
  expect(out.api_key).toBe('[REDACTED]');
  expect(out.cookie).toBe('[REDACTED]');
  expect(out.authorization).toBe('[REDACTED]');
  expect(out.verifyCode).toBe('[REDACTED]');
  expect(out.secret).toBe('[REDACTED]');
  expect(out.idCard).toBe('[REDACTED]');
  expect(out.openid).toBe('[REDACTED]');
  expect(out.nested.note).toBe('回拨 158****1111 咨询沙发');
  expect(out.nested.items[0].token).toBe('[REDACTED]');
  expect(out.nested.items[0].desc).toBe('备选 177****5555');
  expect(out.emptyToken).toBe('');

  const dumped = JSON.stringify(out);
  expect(dumped).not.toMatch(RAW_PHONE_RE);
  for (const rawSecret of ['MySecretPassword!', '8866', 'pf_live_token_abc123', 'sk-live-9876543210', 'pf_secret_cookie', 'eyJhbGciOiJIUzI1NiJ9', '654321', 'top_secret_hmac', 'inner-tok-99']) {
    expect(dumped).not.toContain(rawSecret);
  }

  // msg 字符串内手机号写入缓冲也必须脱敏
  const marker = `d10_msg_${Date.now()}`;
  logInfo(`${marker} 客户13611112222来电`, { note: '已联系 13733334444', password: 'pw_in_msg_test' });
  const hit = queryLogs({ q: marker, limit: 5 });
  expect(hit.logs.length).toBe(1);
  expect(hit.logs[0].msg).toContain('136****2222');
  expect(hit.logs[0].msg).not.toContain('13611112222');
  expect(hit.logs[0].note).toContain('137****4444');
  expect(hit.logs[0].password).toBe('[REDACTED]');
});

test('V2-D10-02 循环引用对象与深层嵌套传入 redact/logInfo 不抛错', async () => {
  const circular = { name: 'node', password: 'secret-value-1', phone: '13800009999' };
  circular.self = circular;
  circular.arr = [circular, '电话13900001111'];

  const outCirc = redact(circular);
  expect(outCirc.self).toBe('[circular]');
  expect(outCirc.arr[0]).toBe('[circular]');
  expect(outCirc.arr[1]).toBe('电话139****1111');
  expect(outCirc.password).toBe('[REDACTED]');
  expect(outCirc.phone).toBe('[REDACTED]');

  const deep = { l1: { l2: { l3: { l4: { l5: { l6: { secret: 'hidden' } } } } } } };
  const outDeep = redact(deep);
  expect(outDeep.l1.l2.l3.l4.l5).toBe('[deep]');

  const marker = `d10_circ_${Date.now()}`;
  expect(() => logInfo(marker, { circular, deep, big: BigInt(12345) })).not.toThrow();
  const hit = queryLogs({ q: marker, limit: 5 });
  expect(hit.logs.length).toBe(1);
  expect(hit.logs[0].circular.self).toBe('[circular]');
  // fields 外层对象自身为 depth=0，故 deep(1).l1(2).l2(3).l3(4).l4(5) 触发 depth > 4 截断
  expect(hit.logs[0].deep.l1.l2.l3.l4).toBe('[deep]');
  // BigInt 经 redact 转字符串后，JSON.stringify / /api/ops/logs 响应序列化绝不崩溃
  expect(hit.logs[0].big).toBe('12345');
  expect(JSON.stringify(hit.logs[0])).not.toMatch(RAW_PHONE_RE);
});

test('V2-D10-03 queryLogs 内存环形缓冲上限 500 不内存泄漏（保留最新）', async () => {
  const prefix = `ring_${Date.now()}_`;
  for (let i = 0; i < 620; i += 1) {
    logInfo(`${prefix}${i}`, { seq: i });
  }
  const latest = queryLogs({ limit: 300 });
  expect(latest.totalBuffered).toBe(500);
  expect(latest.logs.length).toBe(300);
  expect(latest.logs[0].msg).toBe(`${prefix}619`);

  const evicted = queryLogs({ q: `${prefix}0`, limit: 10 });
  expect(evicted.logs.filter((l) => l.msg === `${prefix}0`).length).toBe(0);

  const retained = queryLogs({ q: `${prefix}619`, limit: 10 });
  expect(retained.logs.length).toBe(1);
});

test('V2-D10-04 LOG_LEVEL=error 时控制台抑制 info/warn 但缓冲仍可查脱敏记录', async () => {
  const script = `
    import { shouldLog, logInfo, logWarn, logError, queryLogs } from ${JSON.stringify(LOGGER_URL)};
    logInfo('quiet_info_13811112222', { tenant: 'yinxing', password: 'pw_hidden_1', token: 'tok_hidden_1', apiKey: 'ak_hidden_1' });
    logWarn('quiet_warn_13922223333', { tenant: 'yinxing', showroomPasscode: '9527', verifyCode: '1234' });
    logError('loud_error_13733334444', { tenant: 'yinxing', cookie: 'sid=abc', authorization: 'Bearer xyz' });
    const all = queryLogs({ limit: 20 });
    process.stdout.write('__PROBE__:' + JSON.stringify({
      shouldInfo: shouldLog('info'),
      shouldWarn: shouldLog('warn'),
      shouldError: shouldLog('error'),
      totalBuffered: all.totalBuffered,
      levels: all.logs.map((l) => l.level),
      logs: all.logs,
    }) + '\\n');
  `;
  const raw = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    env: { ...process.env, LOG_LEVEL: 'error', LOG_JSON: '1' },
    encoding: 'utf8',
  });
  const lines = raw.trim().split('\n');
  const probeLine = lines.find((l) => l.startsWith('__PROBE__:'));
  expect(probeLine).toBeTruthy();
  const nonProbe = lines.filter((l) => !l.startsWith('__PROBE__:')).join('\n');
  expect(nonProbe).not.toContain('quiet_info_');
  expect(nonProbe).not.toContain('quiet_warn_');

  const probe = JSON.parse(probeLine.slice('__PROBE__:'.length));
  expect(probe.shouldInfo).toBe(false);
  expect(probe.shouldWarn).toBe(false);
  expect(probe.shouldError).toBe(true);
  expect(probe.totalBuffered).toBe(3);
  expect(probe.levels).toEqual(['error', 'warn', 'info']);

  const serialized = JSON.stringify(probe.logs);
  expect(serialized).not.toMatch(RAW_PHONE_RE);
  expect(serialized).toContain('138****2222');
  expect(serialized).toContain('139****3333');
  expect(serialized).toContain('137****4444');
  for (const s of ['pw_hidden_1', 'tok_hidden_1', 'ak_hidden_1', '9527', '1234', 'sid=abc', 'Bearer xyz']) {
    expect(serialized).not.toContain(s);
  }
});

test('V2-D10-05 LOG_JSON=0 文本回退格式仍脱敏手机号与敏感字段', async () => {
  const script = `
    import { logInfo, logWarn } from ${JSON.stringify(LOGGER_URL)};
    logInfo('text_mode_call 13512345678', { password: 'pw_text_0', token: 'tk_text_0', showroomPasscode: '7788' });
    logWarn('text_mode_warn 18698765432', { apiKey: 'ak_text_0', verifyCode: '8899' });
  `;
  let out = '';
  const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
    env: { ...process.env, LOG_LEVEL: 'info', LOG_JSON: '0' },
  });
  let errOut = '';
  child.stdout.on('data', (c) => { out += c.toString('utf8'); });
  child.stderr.on('data', (c) => { errOut += c.toString('utf8'); });
  await new Promise((resolve) => child.on('close', resolve));

  expect(out).toMatch(/^\[info\] text_mode_call 135\*\*\*\*5678/m);
  expect(errOut).toMatch(/^\[warn\] text_mode_warn 186\*\*\*\*5432/m);
  const combined = out + errOut;
  expect(combined).not.toMatch(RAW_PHONE_RE);
  expect(combined).toContain('[REDACTED]');
  for (const s of ['pw_text_0', 'tk_text_0', '7788', 'ak_text_0', '8899']) {
    expect(combined).not.toContain(s);
  }
  expect(() => JSON.parse(out.trim())).toThrow();
});

test('V2-D10-06 未登录/伪造 Token 访问 GET /api/ops/logs 返回 401 且无堆栈泄露', async () => {
  const anon = await req('/api/ops/logs');
  expect(anon.status).toBe(401);
  expect(anon.json?.success).toBe(false);
  expect(anon.text).not.toMatch(STACK_LEAK_RE);

  const fakeBearer = await req('/api/ops/logs', {
    headers: { Authorization: 'Bearer pf_forged_token_12345' },
  });
  expect(fakeBearer.status).toBe(401);
  expect(fakeBearer.text).not.toMatch(STACK_LEAK_RE);

  const studio = await studioLogin();
  const wrongScope = await req('/api/ops/logs', {
    headers: { Cookie: studio.cookie },
  });
  expect(wrongScope.status).toBe(401);
});

test('V2-D10-07 已登录 GET /api/ops/logs 返回 totalBuffered 与 limit 边界控制', async () => {
  const { cookie } = await opsLogin();
  const rSmall = await req('/api/ops/logs?limit=3', { headers: { Cookie: cookie } });
  expect(rSmall.status).toBe(200);
  expect(rSmall.json?.success).toBe(true);
  expect(Array.isArray(rSmall.json?.data?.logs)).toBe(true);
  expect(rSmall.json.data.logs.length).toBeLessThanOrEqual(3);
  expect(typeof rSmall.json.data.totalBuffered).toBe('number');
  expect(rSmall.json.data.totalBuffered).toBeGreaterThan(0);

  const rBadLimit = await req('/api/ops/logs?limit=notanumber', { headers: { Cookie: cookie } });
  expect(rBadLimit.status).toBe(200);
  expect(rBadLimit.json.data.logs.length).toBeLessThanOrEqual(100);

  const rMaxLimit = await req('/api/ops/logs?limit=9999', { headers: { Cookie: cookie } });
  expect(rMaxLimit.status).toBe(200);
  expect(rMaxLimit.json.data.logs.length).toBeLessThanOrEqual(300);

  expect(JSON.stringify(rMaxLimit.json.data.logs)).not.toContain(OPS_PASSWORD);
  expect(JSON.stringify(rMaxLimit.json.data.logs)).not.toContain(OPS_PHONE);
});

test('V2-D10-08 chat.stream.done 日志含 routeTier/cacheHit/cacheKey/ttftMs/totalMs/requestId', async () => {
  const { cookie } = await opsLogin();
  const q = `营业时间是几点D10_${Date.now()}`;
  const reqId1 = `d10-stream-miss-${Date.now()}`;
  const reqId2 = `d10-stream-hit-${Date.now()}`;

  const r1 = await req('/api/t/yinxing/chat/stream', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Request-Id': reqId1 },
    body: JSON.stringify({ message: q, history: [] }),
  });
  expect(r1.status).toBe(200);
  expect(r1.headers.get('x-request-id')).toBe(reqId1);
  const ev1 = parseSse(r1.text);
  const done1 = ev1.find((e) => e.type === 'done');
  expect(done1).toBeTruthy();

  const log1 = await waitForLog((l) => l.msg === 'chat.stream.done' && l.requestId === reqId1);
  expect(log1.parsed.tenant).toBe('yinxing');
  expect(log1.parsed.requestId).toBe(reqId1);
  expect(typeof log1.parsed.routeTier).toBe('string');
  expect(log1.parsed.cacheHit).toBe(false);
  expect(typeof log1.parsed.cacheKey).toBe('string');
  expect(log1.parsed.cacheKey.length).toBeGreaterThan(5);
  expect(typeof log1.parsed.ttftMs).toBe('number');
  expect(typeof log1.parsed.totalMs).toBe('number');
  expect(log1.parsed.totalMs).toBeGreaterThanOrEqual(log1.parsed.ttftMs);

  // 第二次相同单轮 FAQ 应命中 L0 语义缓存
  const r2 = await req('/api/t/yinxing/chat/stream', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Request-Id': reqId2 },
    body: JSON.stringify({ message: q, history: [] }),
  });
  expect(r2.status).toBe(200);
  const log2 = await waitForLog((l) => l.msg === 'chat.stream.done' && l.requestId === reqId2);
  expect(log2.parsed.cacheHit).toBe(true);
  expect(log2.parsed.routeTier).toBe('L0_CACHE');
  expect(log2.parsed.cacheKey).toBe(log1.parsed.cacheKey);

  // 同时通过 /api/ops/logs 检索到该条日志
  const opsRes = await req(`/api/ops/logs?traceId=${encodeURIComponent(reqId2)}`, { headers: { Cookie: cookie } });
  expect(opsRes.status).toBe(200);
  const hit = opsRes.json.data.logs.find((l) => l.msg === 'chat.stream.done');
  expect(hit).toBeTruthy();
  expect(hit.cacheHit).toBe(true);
  expect(hit.routeTier).toBe('L0_CACHE');
  expect(hit.cacheKey).toBe(log1.parsed.cacheKey);
});

test('V2-D10-09 GET /api/ops/logs 支持 level=warn|error、traceId、tenant、q 精确检索', async () => {
  const { cookie } = await opsLogin();
  const traceId = `d10-filter-${Date.now()}`;

  // 制造一条真实服务端 error 日志（参数含畸形 URI 触发 Express decode_param URIError -> 兜底 logError('http.error')）
  const errUriRes = await rawHttp('/api/t/%E0%A4%A/products', { headers: { 'X-Request-Id': traceId } });
  expect(errUriRes.status).toBe(400);
  await waitForLog((l) => l.level === 'error' && l.requestId === traceId);

  // 制造一条 tenant=yinxing 的 chat.stream.done 日志
  const chatTrace = `d10-tenant-chat-${Date.now()}`;
  await req('/api/t/yinxing/chat/stream', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Request-Id': chatTrace },
    body: JSON.stringify({ message: '门店地址在哪', history: [] }),
  });
  await waitForLog((l) => l.msg === 'chat.stream.done' && l.requestId === chatTrace);

  const byTrace = await req(`/api/ops/logs?traceId=${encodeURIComponent(traceId)}`, { headers: { Cookie: cookie } });
  expect(byTrace.status).toBe(200);
  expect(byTrace.json.data.logs.length).toBeGreaterThanOrEqual(1);
  expect(byTrace.json.data.logs.every((l) => l.requestId === traceId || l.traceId === traceId)).toBe(true);

  const byTenant = await req('/api/ops/logs?tenant=yinxing&limit=50', { headers: { Cookie: cookie } });
  expect(byTenant.status).toBe(200);
  expect(byTenant.json.data.logs.length).toBeGreaterThanOrEqual(1);
  expect(byTenant.json.data.logs.every((l) => String(l.tenant).toLowerCase() === 'yinxing')).toBe(true);

  const byKw = await req('/api/ops/logs?q=chat.stream.done&limit=50', { headers: { Cookie: cookie } });
  expect(byKw.status).toBe(200);
  expect(byKw.json.data.logs.length).toBeGreaterThanOrEqual(1);
  expect(byKw.json.data.logs.every((l) => JSON.stringify(l).toLowerCase().includes('chat.stream.done'))).toBe(true);

  const byWarn = await req('/api/ops/logs?level=warn&limit=50', { headers: { Cookie: cookie } });
  expect(byWarn.status).toBe(200);
  expect(byWarn.json.data.logs.length).toBeGreaterThanOrEqual(1);
  expect(byWarn.json.data.logs.every((l) => l.level === 'warn' || l.level === 'error')).toBe(true);

  const byErr = await req('/api/ops/logs?level=error&limit=50', { headers: { Cookie: cookie } });
  expect(byErr.status).toBe(200);
  expect(byErr.json.data.logs.length).toBeGreaterThanOrEqual(1);
  expect(byErr.json.data.logs.every((l) => l.level === 'error')).toBe(true);
});

test('V2-D10-10 异常输入风暴：非法 JSON 与错误 Content-Type 不泄栈且入日志', async () => {
  const badJsonTrace = `d10-badjson-${Date.now()}`;
  const r1 = await req('/api/t/yinxing/chat', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Request-Id': badJsonTrace },
    body: '{"message": broken',
  });
  expect(r1.status).toBe(400);
  expect(r1.headers.get('x-request-id')).toBe(badJsonTrace);
  expect(r1.text).not.toMatch(STACK_LEAK_RE);
  const access1 = await waitForLog((l) => l.msg === 'http.access' && l.requestId === badJsonTrace);
  expect(access1.parsed.status).toBe(400);

  const wrongCtTrace = `d10-wrongct-${Date.now()}`;
  const r2 = await req('/api/t/yinxing/chat', {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain', 'X-Request-Id': wrongCtTrace },
    body: '{"message":"沙发"}',
  });
  expect(r2.status).toBeGreaterThanOrEqual(400);
  expect(r2.status).toBeLessThan(500);
  expect(r2.text).not.toMatch(STACK_LEAK_RE);
  const access2 = await waitForLog((l) => l.msg === 'http.access' && l.requestId === wrongCtTrace);
  expect(access2.parsed.status).toBe(r2.status);
});

test('V2-D10-11 异常输入风暴：超大 body 触发 413 且无堆栈/内部路径泄露', async () => {
  const traceId = `d10-413-${Date.now()}`;
  const huge = JSON.stringify({ message: 'x'.repeat(10 * 1024 * 1024 + 512 * 1024) });
  const r = await req('/api/t/yinxing/chat', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Request-Id': traceId },
    body: huge,
  });
  expect(r.status).toBe(413);
  expect(r.headers.get('x-request-id')).toBe(traceId);
  expect(r.text).not.toMatch(STACK_LEAK_RE);
  expect(r.json?.success).toBe(false);

  // 注：src/server.js:4582-4590 早于兜底错误处理提前返回 413，目前仅产生 http.access（已记入报告建议补 logError）
  const accessLog = await waitForLog((l) => l.msg === 'http.access' && l.requestId === traceId);
  expect(accessLog.parsed.status).toBe(413);
});

test('V2-D10-12 异常输入风暴：数组/对象 message 发往对话接口不崩溃', async () => {
  const syncRes = await req('/api/t/yinxing/chat', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ message: ['数组1', '数组2'] }),
  });
  expect(syncRes.status).toBeLessThan(500);
  expect(syncRes.text).not.toMatch(STACK_LEAK_RE);

  const streamRes = await req('/api/t/yinxing/chat/stream', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ message: { nested: 'object' }, history: 'not-an-array' }),
  });
  expect(streamRes.status).toBeLessThan(500);
  expect(streamRes.text).not.toMatch(STACK_LEAK_RE);
});

test('V2-D10-13 异常输入风暴：畸形 URI 与路径穿越 /..%2f 零泄露拦截', async () => {
  const malformed1 = await rawHttp('/api/%E0%A4%A');
  expect([400, 404]).toContain(malformed1.status);
  expect(malformed1.body).not.toMatch(STACK_LEAK_RE);

  const malformed2 = await rawHttp('/%c0%af');
  expect([400, 404]).toContain(malformed2.status);
  expect(malformed2.body).not.toMatch(STACK_LEAK_RE);

  const trav1 = await rawHttp('/api/t/yinxing/..%2f..%2fetc/passwd');
  expect([400, 403, 404]).toContain(trav1.status);
  expect(trav1.body).not.toContain('root:x:');
  expect(trav1.body).not.toMatch(STACK_LEAK_RE);

  const trav2 = await rawHttp('/..%2fpackage.json');
  expect([400, 403, 404]).toContain(trav2.status);
  expect(trav2.body).not.toContain('"dependencies"');
  expect(trav2.body).not.toMatch(STACK_LEAK_RE);
});

test('V2-D10-14 异常输入风暴后（无效 Token 401 / 不存在租户 404）服务持续 200 健康', async () => {
  const { cookie } = await opsLogin();
  const r401 = await req('/api/studio/me', { headers: { Authorization: 'Bearer invalid_d10_tok' } });
  expect(r401.status).toBe(401);
  expect(r401.text).not.toMatch(STACK_LEAK_RE);

  const r404 = await req('/api/t/no-such-tenant-d10-xyz/products');
  expect(r404.status).toBe(404);
  expect(r404.text).not.toMatch(STACK_LEAK_RE);

  // 风暴后服务持续健康
  const h1 = await req('/api/products');
  expect(h1.status).toBe(200);
  const h2 = await req('/api/t/yinxing/products');
  expect(h2.status).toBe(200);
  const h3 = await req('/api/ops/system/readiness', { headers: { Cookie: cookie } });
  expect(h3.status).toBe(200);
});

test('V2-D10-15 访问日志对路径手机号脱敏且剥离 query string 中的敏感密钥', async () => {
  const { cookie } = await opsLogin();
  const tracePhone = `d10-phone-path-${Date.now()}`;
  const rawPhone = '13912345678';
  const secretQueryTok = 'SECRET_TOK_D10_XYZ';
  const secretQueryKey = 'SK_D10_KEY_999';

  await req(`/api/t/yinxing/appointments/by-phone/${rawPhone}?token=${secretQueryTok}&apiKey=${secretQueryKey}`, {
    headers: { 'X-Request-Id': tracePhone },
  });

  const tracePasscode = `d10-passcode-${Date.now()}`;
  await req('/api/t/yinxing/unlock-passcode', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Request-Id': tracePasscode },
    body: JSON.stringify({ passcode: '0000', showroomPasscode: '998877' }),
  });

  await waitForLog((l) => l.msg === 'http.access' && l.requestId === tracePhone);
  await waitForLog((l) => l.msg === 'http.access' && l.requestId === tracePasscode);

  const opsRes = await req(`/api/ops/logs?traceId=${encodeURIComponent(tracePhone)}`, { headers: { Cookie: cookie } });
  expect(opsRes.status).toBe(200);
  expect(opsRes.json.data.logs.length).toBeGreaterThanOrEqual(1);
  const text = JSON.stringify(opsRes.json.data.logs);
  expect(text).toContain('139****5678');
  expect(text).not.toContain(rawPhone);
  expect(text).not.toContain(secretQueryTok);
  expect(text).not.toContain(secretQueryKey);

  const opsPass = await req(`/api/ops/logs?traceId=${encodeURIComponent(tracePasscode)}`, { headers: { Cookie: cookie } });
  expect(opsPass.status).toBe(200);
  expect(JSON.stringify(opsPass.json.data.logs)).not.toContain('998877');
});

test('V2-D10-16 并发 6 个混合请求（SSE+products+quote+ops logs）零崩溃零串线', async () => {
  const { cookie } = await opsLogin();
  const productId = await getFirstYinxingProductId();
  const ts = Date.now();
  const ids = {
    sse1: `d10-mix-sse1-${ts}`,
    sse2: `d10-mix-sse2-${ts}`,
    prod: `d10-mix-prod-${ts}`,
    quote: `d10-mix-quote-${ts}`,
    logs: `d10-mix-logs-${ts}`,
    overview: `d10-mix-ov-${ts}`,
  };

  const [rSse1, rSse2, rProd, rQuote, rLogs, rOverview] = await Promise.all([
    req('/api/t/yinxing/chat/stream', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Request-Id': ids.sse1 },
      body: JSON.stringify({ message: '客厅沙发怎么选', history: [] }),
    }),
    req('/api/t/yinxing/chat/stream', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Request-Id': ids.sse2 },
      body: JSON.stringify({ message: '送装运费怎么算', history: [] }),
    }),
    req('/api/t/yinxing/products', { headers: { 'X-Request-Id': ids.prod } }),
    req('/api/t/yinxing/quotes', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Request-Id': ids.quote },
      body: JSON.stringify({ productId, customerName: '并发测试客', fabricGrade: 'A' }),
    }),
    req('/api/ops/logs?limit=20', { headers: { Cookie: cookie, 'X-Request-Id': ids.logs } }),
    req('/api/ops/overview', { headers: { Cookie: cookie, 'X-Request-Id': ids.overview } }),
  ]);

  expect(rSse1.status).toBe(200);
  expect(rSse2.status).toBe(200);
  expect(rProd.status).toBe(200);
  expect(rQuote.status).toBe(201);
  expect(rLogs.status).toBe(200);
  expect(rOverview.status).toBe(200);

  // 零串线：每个响应头回写的 requestId 严格对应各自请求
  expect(rSse1.headers.get('x-request-id')).toBe(ids.sse1);
  expect(rSse2.headers.get('x-request-id')).toBe(ids.sse2);
  expect(rProd.headers.get('x-request-id')).toBe(ids.prod);
  expect(rQuote.headers.get('x-request-id')).toBe(ids.quote);
  expect(rLogs.headers.get('x-request-id')).toBe(ids.logs);
  expect(rOverview.headers.get('x-request-id')).toBe(ids.overview);

  // SSE 事件内 traceId 也严格不串线
  expect(parseSse(rSse1.text).find((e) => e.type === 'done')?.traceId).toBe(ids.sse1);
  expect(parseSse(rSse2.text).find((e) => e.type === 'done')?.traceId).toBe(ids.sse2);
  expect(rQuote.json?.data?.quote?.couponCode).toMatch(/^YX-/);

  // 各请求独立进入结构化日志
  await waitForLog((l) => l.msg === 'chat.stream.done' && l.requestId === ids.sse1);
  await waitForLog((l) => l.msg === 'chat.stream.done' && l.requestId === ids.sse2);
  await waitForLog((l) => l.msg === 'http.access' && l.requestId === ids.quote);
});

test('V2-D10-17 幂等性：租户订单 POST /api/t/yinxing/orders 并发 Idempotency-Key 只落一单', async () => {
  const productId = await getFirstYinxingProductId();
  const idemKey = `d10-ord-idem-${Date.now()}`;
  const payload = {
    productId,
    customerName: '幂等下单测试',
    customerPhone: '13800138999',
    address: '三台县测试路',
    quantity: 1,
  };

  const results = await Promise.all(
    Array.from({ length: 4 }, () =>
      req('/api/t/yinxing/orders', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Idempotency-Key': idemKey,
        },
        body: JSON.stringify(payload),
      })
    )
  );

  for (const r of results) {
    expect([200, 201]).toContain(r.status);
    expect(r.json?.success).toBe(true);
  }
  const orderIds = new Set(results.map((r) => r.json?.data?.order?.id));
  expect(orderIds.size).toBe(1);
  const createdCount = results.filter((r) => r.json?.data?.idempotent === false).length;
  const replayedCount = results.filter((r) => r.json?.data?.idempotent === true).length;
  expect(createdCount).toBe(1);
  expect(replayedCount).toBe(3);
});

test('V2-D10-18 幂等性：重复预约 POST /api/appointments 60s 内去重返回原预约', async () => {
  const prodRes = await req('/api/products');
  expect(prodRes.status).toBe(200);
  const prodList = prodRes.json?.data?.products || prodRes.json?.products || prodRes.json?.data || [];
  const pid = prodList[0]?.id;
  expect(pid).toBeTruthy();

  const body = JSON.stringify({
    name: '幂等预约测试',
    phone: '13800138777',
    date: localToday(),
    slot: '下午 12:00-18:00',
    productIds: [pid],
    note: `d10_appt_${Date.now()}`,
  });

  const r1 = await req('/api/appointments', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body,
  });
  expect(r1.status).toBe(200);
  const id1 = r1.json?.appointment?.id || r1.json?.data?.appointment?.id;
  expect(id1).toBeTruthy();

  const r2 = await req('/api/appointments', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body,
  });
  expect(r2.status).toBe(200);
  const id2 = r2.json?.appointment?.id || r2.json?.data?.appointment?.id;
  expect(id2).toBe(id1);
  expect(r2.headers.get('idempotency-replayed')).toBe('true');
  expect(r2.json?.idempotent ?? r2.json?.data?.idempotent).toBe(true);
});

test('V2-D10-19 幂等性：报价单核销券并发 4 次核销仅 1 次 200、其余 3 次 409', async () => {
  const productId = await getFirstYinxingProductId();
  const quoteRes = await req('/api/t/yinxing/quotes', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ productId, customerName: '核销防重放测试', fabricGrade: 'B' }),
  });
  expect(quoteRes.status).toBe(201);
  const quote = quoteRes.json?.data?.quote;
  expect(quote?.id).toBeTruthy();
  expect(quote?.couponCode).toMatch(/^YX-/);

  const studio = await studioLogin();
  const attempts = await Promise.all(
    Array.from({ length: 4 }, () =>
      req(`/api/studio/quotes/${quote.id}/redeem`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: studio.cookie },
        body: JSON.stringify({ couponCode: quote.couponCode }),
      })
    )
  );

  const okList = attempts.filter((a) => a.status === 200);
  const conflictList = attempts.filter((a) => a.status === 409);
  expect(okList.length).toBe(1);
  expect(conflictList.length).toBe(3);
  expect(okList[0].json?.data?.status).toBe('converted');
});

test('V2-D10-20 /ops 页面点击「结构化日志检索」检索关键词渲染 .log-line 且零泄露零 pageerror', async ({ page }) => {
  const pageErrors = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  await page.goto(`${BASE}/ops`, { waitUntil: 'domcontentloaded' });
  await expect(page.locator('#ops-login-gate')).toBeVisible();
  await page.fill('#ops-phone', OPS_PHONE);
  await page.fill('#ops-password', OPS_PASSWORD);
  await page.click('#ops-login-submit');
  await expect(page.locator('#ops-login-gate')).toBeHidden({ timeout: 10000 });

  // 点击左侧「结构化日志检索」菜单
  await page.locator('button.nav-item[data-view="logs"]', { hasText: '结构化日志检索' }).click();
  await expect(page.locator('#sec-logs')).toBeVisible();
  await expect(page.locator('#ops-logs-list .log-line').first()).toBeVisible({ timeout: 8000 });

  // 关键词检索 chat.stream.done（等待筛选请求返回后再读 DOM，避免读到旧列表）
  await page.fill('#ops-logs-q', 'chat.stream.done');
  await Promise.all([
    page.waitForResponse((resp) => resp.url().includes('/api/ops/logs') && resp.url().includes('q=chat.stream.done') && resp.status() === 200),
    page.locator('#ops-logs-filter-form button[type="submit"]').click(),
  ]);
  await expect(page.locator('#ops-logs-meta')).toContainText(/命中\s+\d+\s+条\s*\/\s*缓冲\s+\d+\s+条/);
  const lines = await page.locator('#ops-logs-list .log-line').allInnerTexts();
  expect(lines.length).toBeGreaterThanOrEqual(1);
  expect(lines.every((t) => t.includes('chat.stream.done'))).toBe(true);

  // 清空关键词查看全部缓冲日志并断言无明文手机号或密钥
  await page.fill('#ops-logs-q', '');
  await Promise.all([
    page.waitForResponse((resp) => resp.url().includes('/api/ops/logs') && !resp.url().includes('q=chat.stream.done') && resp.status() === 200),
    page.locator('#ops-logs-filter-form button[type="submit"]').click(),
  ]);
  await expect(page.locator('#ops-logs-list .log-line').first()).toBeVisible();
  const allText = await page.locator('#ops-logs-list').innerText();
  expect(allText).not.toMatch(RAW_PHONE_RE);
  for (const rawSecret of [OPS_PASSWORD, OPS_PHONE, '13912345678', 'SECRET_TOK_D10_XYZ', 'SK_D10_KEY_999', '998877']) {
    expect(allText).not.toContain(rawSecret);
  }
  expect(pageErrors).toEqual([]);
});
