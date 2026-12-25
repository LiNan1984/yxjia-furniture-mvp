/**
 * D06 维度：结构化日志与可观测性（端口 3565）
 *
 * 覆盖：JSON 行日志、访问日志字段/脱敏、maskPhone/redact 单测、LOG_LEVEL 抑制、
 * ops readiness 鉴权与诚实报告、错误响应不泄露堆栈、启动日志、chat.stream.done 指标、
 * SSE/4xx 访问日志、requestId 与响应头关联。
 */
import { test, expect } from '@playwright/test';
import { spawn } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';
import { assertPortFree } from './helpers/assert-port-free.mjs';
import { maskPhone, redact, shouldLog, logInfo } from '../../src/platform/services/logger.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..', '..');
const PORT = 3565;
const BASE = `http://127.0.0.1:${PORT}`;
const LOGGER_URL = pathToFileURL(path.join(ROOT, 'src', 'platform', 'services', 'logger.js')).href;

let serverProc = null;
let dbPath = '';

// 捕获子进程 stdout/stderr，按行解析 JSON（普通文本行保留 raw）
const logLines = [];
const pending = { stdout: '', stderr: '' };

function consume(stream, chunk) {
  pending[stream] += chunk.toString('utf8');
  const parts = pending[stream].split('\n');
  pending[stream] = parts.pop();
  for (const raw of parts) {
    const line = raw.replace(/\r$/, '');
    if (!line.trim()) continue;
    let parsed = null;
    try { parsed = JSON.parse(line); } catch { /* 普通文本行 */ }
    logLines.push({ stream, raw: line, parsed });
  }
}

async function waitForLog(predicate, timeoutMs = 8000) {
  const started = Date.now();
  for (;;) {
    const found = logLines.find((l) => l.parsed && predicate(l.parsed, l));
    if (found) return found;
    if (Date.now() - started > timeoutMs) {
      throw new Error(`等待日志超时；最近日志: ${logLines.slice(-5).map((l) => l.raw).join(' | ')}`);
    }
    await new Promise((r) => setTimeout(r, 25));
  }
}

async function waitReady(timeoutMs = 25000) {
  const started = Date.now();
  for (;;) {
    try {
      const r = await fetch(`${BASE}/api/products`);
      if (r.ok) return;
    } catch { /* 尚未监听 */ }
    if (Date.now() - started > timeoutMs) throw new Error('D06 server 未在预期时间内就绪');
    await new Promise((r) => setTimeout(r, 200));
  }
}

async function opsLogin() {
  const r = await fetch(`${BASE}/api/ops/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ phone: '13800000001', password: 'ops123456' }),
  });
  expect(r.status).toBe(200);
  const setCookie = r.headers.get('set-cookie') || '';
  const cookie = setCookie.split(';')[0];
  expect(cookie).toContain('pf_ops_session=');
  const body = await r.json();
  return { cookie, body };
}

test.beforeAll(async () => {
  await assertPortFree(PORT);
  dbPath = path.join(os.tmpdir(), `yxjia-dim06-${Date.now()}.sqlite`);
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
});

test('D06-01 访问日志为单行合法 JSON 且包含 ts/level/msg/requestId', async () => {
  const id = 'req_d06t01json';
  const r = await fetch(`${BASE}/api/products`, { headers: { 'X-Request-Id': id } });
  expect(r.status).toBe(200);
  await r.text();
  const line = await waitForLog((p) => p.msg === 'http.access' && p.requestId === id);
  expect(line.raw.startsWith('{')).toBe(true);
  expect(line.raw.endsWith('}')).toBe(true);
  expect(line.raw).not.toContain('\n');
  expect(line.parsed.level).toBe('info');
  expect(line.parsed.msg).toBe('http.access');
  expect(typeof line.parsed.ts).toBe('string');
  expect(line.parsed.requestId).toBe(id);
});

test('D06-02 /api 请求产生 http.access 行且含 method/path/status/durationMs', async () => {
  const id = 'req_d06t02access';
  const r = await fetch(`${BASE}/api/products`, { headers: { 'X-Request-Id': id } });
  expect(r.status).toBe(200);
  await r.text();
  const line = await waitForLog((p) => p.msg === 'http.access' && p.requestId === id);
  expect(line.parsed.method).toBe('GET');
  expect(line.parsed.path).toBe('/api/products');
  expect(line.parsed.status).toBe(200);
  expect(typeof line.parsed.durationMs).toBe('number');
  expect(line.parsed.durationMs).toBeGreaterThanOrEqual(0);
});

test('D06-03 非 /api 静态资源请求不产生访问日志', async () => {
  const before = logLines.filter((l) => l.parsed && l.parsed.msg === 'http.access').length;
  const r = await fetch(`${BASE}/index.html`);
  expect(r.status).toBe(200);
  const html = await r.text();
  expect(html.length).toBeGreaterThan(100);
  await new Promise((res) => setTimeout(res, 200));
  const after = logLines.filter((l) => l.parsed && l.parsed.msg === 'http.access').length;
  expect(after).toBe(before);
  expect(logLines.some((l) => l.parsed && l.parsed.msg === 'http.access' && l.parsed.path === '/index.html')).toBe(false);
});

test('D06-04 含手机号的 API 路径在访问日志中脱敏（不出现完整 11 位手机号）', async () => {
  const id = 'req_d06t04phone';
  const r = await fetch(`${BASE}/api/orders/by-phone/13800138000`, { headers: { 'X-Request-Id': id } });
  expect(r.status).toBe(200);
  await r.text();
  const line = await waitForLog((p) => p.msg === 'http.access' && p.requestId === id);
  expect(line.raw).not.toContain('13800138000');
  expect(line.parsed.path).toContain('138****8000');
  expect(/(?<!\d)1[3-9]\d{9}(?!\d)/.test(line.raw)).toBe(false);
});

test('D06-05 maskPhone 单测：13800138000 → 138****8000，非手机号原样保留', () => {
  expect(maskPhone('13800138000')).toBe('138****8000');
  expect(maskPhone(13800138000)).toBe('138****8000');
  expect(maskPhone('电话 13912345678 请联系')).toBe('电话 139****5678 请联系');
  expect(maskPhone('12345')).toBe('12345');
  expect(maskPhone('')).toBe('');
  expect(maskPhone(null)).toBe('');
});

test('D06-06 redact 敏感 key（password/token/apiKey/cookie/code）脱敏为 [REDACTED]', () => {
  const input = {
    password: 'p@ssw0rd',
    token: 'tok_123',
    apiKey: 'sk-secret',
    cookie: 'pf_ops_session=abc',
    code: '123456',
    nested: { authorization: 'Bearer xyz', verifyCode: '999999', safe: 'ok' },
    note: '客户电话 13800138000',
    emptyPassword: '',
  };
  const out = redact(input);
  expect(out.password).toBe('[REDACTED]');
  expect(out.token).toBe('[REDACTED]');
  expect(out.apiKey).toBe('[REDACTED]');
  expect(out.cookie).toBe('[REDACTED]');
  expect(out.code).toBe('[REDACTED]');
  expect(out.nested.authorization).toBe('[REDACTED]');
  expect(out.nested.verifyCode).toBe('[REDACTED]');
  expect(out.nested.safe).toBe('ok');
  expect(out.emptyPassword).toBe('');
  expect(out.note).toBe('客户电话 138****8000');
  const serialized = JSON.stringify(out);
  expect(serialized).not.toContain('p@ssw0rd');
  expect(serialized).not.toContain('tok_123');
  expect(serialized).not.toContain('sk-secret');
  expect(serialized).not.toContain('13800138000');
});

test('D06-07 redact 处理循环引用与深层嵌套不崩溃', () => {
  const a = { name: 'root' };
  a.self = a;
  a.list = [a];
  const out = redact(a);
  expect(out.name).toBe('root');
  expect(out.self).toBe('[circular]');
  expect(out.list[0]).toBe('[circular]');

  let deep = { v: 'leaf' };
  for (let i = 0; i < 8; i++) deep = { child: deep };
  expect(() => redact(deep)).not.toThrow();
  const deepOut = redact(deep);
  let cur = deepOut;
  let hitDeep = false;
  for (let i = 0; i < 10 && cur && typeof cur === 'object'; i++) {
    cur = cur.child;
    if (cur === '[deep]') { hitDeep = true; break; }
  }
  expect(hitDeep).toBe(true);

  const big = redact({ arr: Array.from({ length: 80 }, (_, i) => i) });
  expect(big.arr.length).toBe(50);
});

test('D06-08 LOG_LEVEL=error 抑制 info/warn，仅输出 error', async () => {
  const code = `
    const m = await import(${JSON.stringify(LOGGER_URL)});
    console.log('SHOULD_INFO=' + m.shouldLog('info'));
    console.log('SHOULD_WARN=' + m.shouldLog('warn'));
    console.log('SHOULD_ERROR=' + m.shouldLog('error'));
    m.logInfo('dim06.info.suppressed');
    m.logWarn('dim06.warn.suppressed');
    m.logError('dim06.error.visible', { k: 1 });
  `;
  const child = spawn(process.execPath, ['--input-type=module', '-e', code], {
    env: { ...process.env, LOG_LEVEL: 'error', LOG_JSON: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (c) => { stdout += c.toString(); });
  child.stderr.on('data', (c) => { stderr += c.toString(); });
  await new Promise((resolve) => child.on('close', resolve));

  expect(stdout).toContain('SHOULD_INFO=false');
  expect(stdout).toContain('SHOULD_WARN=false');
  expect(stdout).toContain('SHOULD_ERROR=true');
  expect(stdout).not.toContain('dim06.info.suppressed');
  expect(stderr).not.toContain('dim06.warn.suppressed');
  expect(stderr).toContain('dim06.error.visible');
  const errLine = stderr.split('\n').find((l) => l.includes('dim06.error.visible'));
  const parsed = JSON.parse(errLine);
  expect(parsed.level).toBe('error');
  expect(parsed.k).toBe(1);
});

test('D06-09 超管登录后 GET /api/ops/system/readiness 返回 200 且字段完整', async () => {
  const { cookie } = await opsLogin();
  const r = await fetch(`${BASE}/api/ops/system/readiness`, { headers: { cookie } });
  expect(r.status).toBe(200);
  const body = await r.json();
  expect(body.success).toBe(true);
  const data = body.data;
  expect(data).toBeTruthy();
  expect(data.postgres && typeof data.postgres === 'object').toBe(true);
  expect(typeof data.postgres.connected).toBe('boolean');
  expect(typeof data.postgres.hasDatabaseUrl).toBe('boolean');
  expect(data.llm && typeof data.llm === 'object').toBe(true);
  expect(typeof data.llm.ready).toBe('boolean');
  expect(typeof data.llm.asrReady).toBe('boolean');
  expect(typeof data.llm.provider).toBe('string');
  expect(data.tryonProviders && typeof data.tryonProviders === 'object').toBe(true);
  expect(typeof data.tryonProviders.arkKeyConfigured).toBe('boolean');
  expect(typeof data.tryonProviders.dashScopeConfigured).toBe('boolean');
  expect(typeof data.checkedAt).toBe('string');
  expect(Number.isNaN(Date.parse(data.checkedAt))).toBe(false);
  expect(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(data.checkedAt)).toBe(true);
});

test('D06-10 无 API key 时 readiness 诚实报告未配置', async () => {
  const { cookie } = await opsLogin();
  const r = await fetch(`${BASE}/api/ops/system/readiness`, { headers: { cookie } });
  expect(r.status).toBe(200);
  const { data } = await r.json();
  expect(data.llm.ready).toBe(false);
  expect(data.llm.provider).toBe('none');
  expect(data.llm.asrReady).toBe(false);
  expect(data.tryonProviders.arkKeyConfigured).toBe(false);
  expect(data.tryonProviders.dashScopeConfigured).toBe(false);
  expect(data.postgres.connected).toBe(false);
  expect(data.postgres.hasDatabaseUrl).toBe(false);
  expect(data.postgres.activeDriver).toBe('sqlite');
});

test('D06-11 错误响应不泄露堆栈或内部路径（404 / 畸形 URI / 超大请求体）', async () => {
  const r404 = await fetch(`${BASE}/api/dim06/no-such-endpoint`);
  expect(r404.status).toBe(404);
  const raw404 = await r404.text();
  expect(raw404).not.toMatch(/node_modules|\.js:\d+|\bat\s+\w+/);
  const body404 = JSON.parse(raw404);
  expect(body404.success).toBe(false);
  expect(body404).not.toHaveProperty('stack');

  // 畸形百分号编码触发 Express 路由层 decodeURIComponent 错误（原先会被默认错误处理器输出 HTML 堆栈）
  const rUri = await fetch(`${BASE}/api/t/yinxing/scenes/shared/%E0%A4`);
  expect(rUri.status).toBe(400);
  const rawUri = await rUri.text();
  expect(rUri.headers.get('content-type') || '').toContain('application/json');
  expect(rawUri).not.toMatch(/URIError|node_modules|\.js:\d+|\bat\s+\w+/);
  const bodyUri = JSON.parse(rawUri);
  expect(bodyUri.success).toBe(false);
  expect(bodyUri).not.toHaveProperty('stack');

  // 超过 10mb 的 JSON 请求体（原先走 Express 默认错误处理器）
  const bigBody = '{"name":"' + 'a'.repeat(11 * 1024 * 1024) + '"}';
  const rBig = await fetch(`${BASE}/api/orders`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: bigBody,
  });
  expect(rBig.status).toBe(413);
  const rawBig = await rBig.text();
  expect(rBig.headers.get('content-type') || '').toContain('application/json');
  expect(rawBig).not.toMatch(/PayloadTooLargeError|node_modules|\.js:\d+|\bat\s+\w+/);
  const bodyBig = JSON.parse(rawBig);
  expect(bodyBig.success).toBe(false);
  expect(bodyBig).not.toHaveProperty('stack');
});

test('D06-12 错误响应带人话中文 message，不暴露英文异常类型', async () => {
  const cjk = /[一-龥]/;
  const r404 = await fetch(`${BASE}/api/dim06/no-such-endpoint`);
  const b404 = await r404.json();
  expect(b404.success).toBe(false);
  expect(typeof b404.error).toBe('string');
  expect(cjk.test(b404.error)).toBe(true);
  expect(b404.error).toBe('API 不存在');

  const rBadJson = await fetch(`${BASE}/api/orders`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{bad json',
  });
  expect(rBadJson.status).toBe(400);
  const bBadJson = await rBadJson.json();
  expect(bBadJson.success).toBe(false);
  expect(bBadJson.error).toBe('请求体不是合法 JSON');

  const rUri = await fetch(`${BASE}/api/t/yinxing/scenes/shared/%E0%A4`);
  expect(rUri.status).toBe(400);
  const bUri = await rUri.json();
  expect(bUri.success).toBe(false);
  expect(cjk.test(bUri.error)).toBe(true);
  expect(bUri.error).not.toMatch(/URIError|Failed to decode|Error:/);

  const r401 = await fetch(`${BASE}/api/ops/system/readiness`);
  expect(r401.status).toBe(401);
  const b401 = await r401.json();
  expect(b401.success).toBe(false);
  expect(cjk.test(b401.error)).toBe(true);
  expect(b401.error).not.toMatch(/Error:/);
});

test('D06-13 启动日志包含端口与已启动提示', async () => {
  const started = logLines.find((l) => l.raw.includes('已启动'));
  expect(started).toBeTruthy();
  expect(started.raw).toContain(`:${PORT}`);
  expect(started.raw).toContain('银杏家具 MVP');
  expect(started.stream).toBe('stdout');
});

test('D06-14 chat.stream.done 日志含 ttftMs/totalMs/requestId 且与 SSE traceId 一致', async () => {
  const id = 'req_d06t14chat';
  const r = await fetch(`${BASE}/api/t/yinxing/chat/stream`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Request-Id': id },
    body: JSON.stringify({ message: '你好，想看看沙发' }),
  });
  expect(r.status).toBe(200);
  expect(r.headers.get('content-type') || '').toContain('text/event-stream');
  const sse = await r.text();
  const events = sse
    .split('\n')
    .filter((l) => l.startsWith('data:'))
    .map((l) => { try { return JSON.parse(l.slice(5).trim()); } catch { return null; } })
    .filter(Boolean);
  const doneEvt = events.find((e) => e.type === 'done');
  expect(doneEvt).toBeTruthy();
  expect(doneEvt.traceId).toBe(id);

  const line = await waitForLog((p) => p.msg === 'chat.stream.done' && p.requestId === id);
  expect(line.parsed.tenant).toBe('yinxing');
  expect(typeof line.parsed.ttftMs).toBe('number');
  expect(line.parsed.ttftMs).toBeGreaterThanOrEqual(0);
  expect(typeof line.parsed.totalMs).toBe('number');
  expect(line.parsed.totalMs).toBeGreaterThanOrEqual(0);
  expect(typeof line.parsed.provider).toBe('string');
  expect(line.parsed.fallback).toBe(true);
});

test('D06-15 SSE 流式请求完成后产生 http.access 行', async () => {
  const id = 'req_d06t15sse';
  const r = await fetch(`${BASE}/api/t/yinxing/chat/stream`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Request-Id': id },
    body: JSON.stringify({ message: '有床吗' }),
  });
  expect(r.status).toBe(200);
  await r.text();
  const line = await waitForLog((p) => p.msg === 'http.access' && p.requestId === id);
  expect(line.parsed.method).toBe('POST');
  expect(line.parsed.path).toBe('/api/t/yinxing/chat/stream');
  expect(line.parsed.status).toBe(200);
  expect(typeof line.parsed.durationMs).toBe('number');
  expect(line.parsed.durationMs).toBeGreaterThanOrEqual(0);
});

test('D06-16 4xx 请求也被访问日志记录（status 401）', async () => {
  const id = 'req_d06t16unauth';
  const r = await fetch(`${BASE}/api/ops/system/readiness`, { headers: { 'X-Request-Id': id } });
  expect(r.status).toBe(401);
  await r.text();
  const line = await waitForLog((p) => p.msg === 'http.access' && p.requestId === id);
  expect(line.parsed.method).toBe('GET');
  expect(line.parsed.path).toBe('/api/ops/system/readiness');
  expect(line.parsed.status).toBe(401);
  expect(line.parsed.status).toBeGreaterThanOrEqual(400);
  expect(line.parsed.status).toBeLessThan(500);
});

test('D06-17 logInfo 传入循环引用对象不抛错且输出合法 JSON', () => {
  const prevLevel = process.env.LOG_LEVEL;
  const prevJson = process.env.LOG_JSON;
  process.env.LOG_LEVEL = 'info';
  process.env.LOG_JSON = '1';
  const captured = [];
  const origLog = console.log;
  console.log = (line) => { captured.push(line); };
  const circular = { name: 'loop', ok: true };
  circular.self = circular;
  try {
    expect(() => logInfo('dim06.circular.obj', circular)).not.toThrow();
  } finally {
    console.log = origLog;
    if (prevLevel === undefined) delete process.env.LOG_LEVEL; else process.env.LOG_LEVEL = prevLevel;
    if (prevJson === undefined) delete process.env.LOG_JSON; else process.env.LOG_JSON = prevJson;
  }
  expect(captured.length).toBe(1);
  const parsed = JSON.parse(captured[0]);
  expect(parsed.msg).toBe('dim06.circular.obj');
  expect(parsed.level).toBe('info');
  expect(parsed.name).toBe('loop');
  expect(parsed.ok).toBe(true);
  expect(parsed.self).toBe('[circular]');
});

test('D06-18 日志 ts 为 ISO 8601 格式且可被 Date.parse', async () => {
  const id = 'req_d06t18ts';
  const before = Date.now();
  const r = await fetch(`${BASE}/api/products`, { headers: { 'X-Request-Id': id } });
  expect(r.status).toBe(200);
  await r.text();
  const line = await waitForLog((p) => p.msg === 'http.access' && p.requestId === id);
  const ts = line.parsed.ts;
  expect(typeof ts).toBe('string');
  expect(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(ts)).toBe(true);
  const parsedMs = Date.parse(ts);
  expect(Number.isNaN(parsedMs)).toBe(false);
  expect(parsedMs).toBeGreaterThanOrEqual(before - 5000);
  expect(parsedMs).toBeLessThanOrEqual(Date.now() + 5000);
});

test('D06-19 同一请求的访问日志 requestId === 响应头 X-Request-Id（透传与生成）', async () => {
  const id = 'req_d06t19reqid';
  const r1 = await fetch(`${BASE}/api/products`, { headers: { 'X-Request-Id': id } });
  expect(r1.status).toBe(200);
  await r1.text();
  const headerId = r1.headers.get('x-request-id');
  expect(headerId).toBe(id);
  const line1 = await waitForLog((p) => p.msg === 'http.access' && p.requestId === headerId);
  expect(line1.parsed.requestId).toBe(headerId);

  const r2 = await fetch(`${BASE}/api/products`);
  expect(r2.status).toBe(200);
  await r2.text();
  const generatedId = r2.headers.get('x-request-id');
  expect(generatedId).toMatch(/^req_[0-9a-f]{16}$/);
  const line2 = await waitForLog((p) => p.msg === 'http.access' && p.requestId === generatedId);
  expect(line2.parsed.requestId).toBe(generatedId);
});

test('D06-20 未登录访问 /api/ops/system/readiness 返回 401', async () => {
  const id = 'req_d06t20unauth';
  const r = await fetch(`${BASE}/api/ops/system/readiness`, { headers: { 'X-Request-Id': id } });
  expect(r.status).toBe(401);
  const body = await r.json();
  expect(body.success).toBe(false);
  expect(typeof body.error).toBe('string');
  expect(body.error).toContain('超级管理员');
  expect(body.data).toBeUndefined();
  const line = await waitForLog((p) => p.msg === 'http.access' && p.requestId === id);
  expect(line.parsed.path).toBe('/api/ops/system/readiness');
  expect(line.parsed.status).toBe(401);
});
