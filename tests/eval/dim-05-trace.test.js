/**
 * D05 · Trace 链路追踪与关联（端口 3564）
 *
 * 覆盖：X-Request-Id 透传/生成/边界/并发、SSE status/done/delta traceId、
 * 错误响应（含非法 JSON）关联、访问日志与 chat.stream.done 日志关联、
 * inference_tasks.trace_id 创建/PATCH/列表/跨租户隔离、响应不泄露内部字段。
 *
 * 起飞前 assertPortFree 守卫；beforeAll spawn 独立临时 DB 服务器；afterAll 清理。
 */
import { test, expect } from '@playwright/test';
import { spawn } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { DatabaseSync } from 'node:sqlite';
import { assertPortFree } from './helpers/assert-port-free.mjs';
import { normalizeRequestId, REQUEST_ID_HEADER } from '../../src/platform/services/trace.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, '..', '..');
const PORT = 3564;
const BASE = `http://127.0.0.1:${PORT}`;
const DB_PATH = path.join(os.tmpdir(), `yxjia-dim05-${Date.now()}.sqlite`);
const VALID_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{7,63}$/;
const GENERATED_ID_RE = /^req_[0-9a-f]{16}$/;

let serverProc = null;
let serverLogs = '';

async function waitReady(timeoutMs = 25000) {
  const started = Date.now();
  for (;;) {
    try {
      const r = await fetch(`${BASE}/api/products`);
      if (r.ok) return;
    } catch { /* not up yet */ }
    if (Date.now() - started > timeoutMs) throw new Error(`Server on ${BASE} did not become ready`);
    await new Promise((r) => setTimeout(r, 250));
  }
}

/** 发请求，返回 status / headers / 原始文本 / 解析后的 JSON（非 JSON 则为 null） */
async function api(pathname, { method = 'GET', headers = {}, body, rawBody } = {}) {
  const init = { method, headers: { ...headers } };
  if (rawBody !== undefined) {
    init.body = rawBody;
  } else if (body !== undefined) {
    init.headers['Content-Type'] = init.headers['Content-Type'] || 'application/json';
    init.body = JSON.stringify(body);
  }
  const res = await fetch(`${BASE}${pathname}`, init);
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* SSE or plain text */ }
  return { status: res.status, headers: res.headers, text, json };
}

function parseSse(text) {
  return text
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.startsWith('data:'))
    .map((l) => {
      try { return JSON.parse(l.replace(/^data:\s*/, '')); } catch { return null; }
    })
    .filter(Boolean);
}

function readTaskRow(taskId) {
  const db = new DatabaseSync(DB_PATH, { readOnly: true });
  try {
    return db.prepare('SELECT id, tenant_id, status, trace_id, anon_id FROM inference_tasks WHERE id = ?').get(taskId);
  } finally {
    db.close();
  }
}

function logLines() {
  return serverLogs
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.startsWith('{'))
    .map((l) => { try { return JSON.parse(l); } catch { return null; } })
    .filter(Boolean);
}

async function waitForLog(predicate, timeoutMs = 3000) {
  const started = Date.now();
  for (;;) {
    const hit = logLines().find(predicate);
    if (hit) return hit;
    if (Date.now() - started > timeoutMs) return null;
    await new Promise((r) => setTimeout(r, 100));
  }
}

test.beforeAll(async () => {
  await assertPortFree(PORT);
  const env = { ...process.env };
  delete env.NODE_ENV; // 必须非 test，否则 server.js 不 listen
  serverProc = spawn('node', ['src/server.js'], {
    cwd: ROOT,
    env: {
      ...env,
      PORT: String(PORT),
      PLATFORM_DB_PATH: DB_PATH,
      CHAT_GUIDE_FAKE_MODEL: '1',
      OPENAI_API_KEY: '',
      STEP_API_KEY: '',
      ARK_API_KEY: '',
      DASHSCOPE_API_KEY: '',
      TWO_FISH_API_KEY: '',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  serverProc.stdout.on('data', (d) => { serverLogs += d.toString(); });
  serverProc.stderr.on('data', (d) => { serverLogs += d.toString(); });
  await waitReady();
});

test.afterAll(async () => {
  if (serverProc) {
    serverProc.kill('SIGTERM');
    await new Promise((r) => setTimeout(r, 300));
  }
  for (const suffix of ['', '-wal', '-shm']) {
    try { fs.rmSync(`${DB_PATH}${suffix}`, { force: true }); } catch { /* ignore */ }
  }
});

// ============================================================================
// 1. 基础响应头：生成 / 透传 / 边界 / 错误 / 并发
// ============================================================================
test('D05-01 任意 /api 响应（正常/404/401/租户）都带合法 X-Request-Id', async () => {
  const targets = [
    ['/api/products', 200],
    ['/api/t/yinxing/bootstrap', 200],
    ['/api/ops/overview', 401],
    ['/api/studio/me', 401],
    ['/api/nope', 404],
    ['/api/t/nope/bootstrap', 404],
  ];
  for (const [p, expectedStatus] of targets) {
    const r = await api(p);
    expect(r.status, p).toBe(expectedStatus);
    const id = r.headers.get('x-request-id');
    expect(id, `${p} 应带 X-Request-Id`).toBeTruthy();
    expect(id, `${p} 生成的 requestId 格式`).toMatch(GENERATED_ID_RE);
    expect(id, `${p} 长度合法`).toMatch(VALID_ID_RE);
  }
  expect(REQUEST_ID_HEADER).toBe('X-Request-Id');
});

test('D05-02 客户端传入合法 X-Request-Id 被原样透传（含 8/64 边界与 X-Trace-Id 回退）', async () => {
  const mid = 'client-trace-abc123';
  const r1 = await api('/api/products', { headers: { 'X-Request-Id': mid } });
  expect(r1.status).toBe(200);
  expect(r1.headers.get('x-request-id')).toBe(mid);

  const minLen = 'abcd1234';
  const r2 = await api('/api/products', { headers: { 'X-Request-Id': minLen } });
  expect(r2.headers.get('x-request-id')).toBe(minLen);

  const maxLen = 'A' + 'b'.repeat(63);
  expect(maxLen.length).toBe(64);
  const r3 = await api('/api/products', { headers: { 'X-Request-Id': maxLen } });
  expect(r3.headers.get('x-request-id')).toBe(maxLen);

  const viaTrace = 'trace-via-xtrace-01';
  const r4 = await api('/api/products', { headers: { 'X-Trace-Id': viaTrace } });
  expect(r4.headers.get('x-request-id')).toBe(viaTrace);
});

test('D05-03 非法或过短的 X-Request-Id 被重新生成且与传入值不同', async () => {
  const invalid = ['short', '1234567', 'has space 123', '-leadingdash1', '_underscore1', 'a'.repeat(65), 'bad/slash/12345', 'req@invalid1234'];
  for (const bad of invalid) {
    const r = await api('/api/products', { headers: { 'X-Request-Id': bad } });
    expect(r.status, bad).toBe(200);
    const id = r.headers.get('x-request-id');
    expect(id, bad).toMatch(GENERATED_ID_RE);
    expect(id, bad).not.toBe(bad);
    expect(id.length).toBeGreaterThanOrEqual(8);
    expect(id.length).toBeLessThanOrEqual(64);
  }
});

test('D05-04 SSE status 事件 traceId 与响应头 X-Request-Id 一致', async () => {
  const sent = 'sse-status-trace-01';
  const r = await api('/api/t/yinxing/chat/stream', {
    method: 'POST',
    headers: { 'X-Request-Id': sent },
    body: { message: '推荐沙发' },
  });
  expect(r.status).toBe(200);
  expect(r.headers.get('content-type')).toContain('text/event-stream');
  expect(r.headers.get('x-request-id')).toBe(sent);
  const events = parseSse(r.text);
  expect(events.length).toBeGreaterThan(0);
  expect(events[0].type).toBe('status');
  expect(events[0].phase).toBe('searching');
  expect(events[0].traceId).toBe(sent);
});

test('D05-05 SSE done 事件 traceId 与响应头一致且带 TTFT/总耗时 metrics', async () => {
  const sent = 'sse-done-trace-0001';
  const r = await api('/api/t/yinxing/chat/stream', {
    method: 'POST',
    headers: { 'X-Request-Id': sent },
    body: { message: '推荐沙发' },
  });
  expect(r.status).toBe(200);
  const headerId = r.headers.get('x-request-id');
  expect(headerId).toBe(sent);
  const events = parseSse(r.text);
  const done = events.find((e) => e.type === 'done');
  expect(done).toBeTruthy();
  expect(done.traceId).toBe(headerId);
  expect(typeof done.reply).toBe('string');
  expect(done.reply.length).toBeGreaterThan(0);
  expect(typeof done.metrics.ttftMs).toBe('number');
  expect(typeof done.metrics.totalMs).toBe('number');
  expect(done.metrics.ttftMs).toBeGreaterThanOrEqual(0);
  expect(done.metrics.totalMs).toBeGreaterThanOrEqual(done.metrics.ttftMs);
  expect(typeof done.metrics.provider).toBe('string');
});

test('D05-06 错误响应（404/400/403）仍带 X-Request-Id，非法 JSON 也透传', async () => {
  const id404 = 'err-404-trace-0001';
  const r404 = await api('/api/nope', { headers: { 'X-Request-Id': id404 } });
  expect(r404.status).toBe(404);
  expect(r404.headers.get('x-request-id')).toBe(id404);

  const idTenant404 = 'err-tenant-trace-01';
  const rTenant = await api('/api/t/nope/bootstrap', { headers: { 'X-Request-Id': idTenant404 } });
  expect(rTenant.status).toBe(404);
  expect(rTenant.headers.get('x-request-id')).toBe(idTenant404);

  const idJson = 'err-json-trace-0001';
  const rJson = await api('/api/t/yinxing/chat', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Request-Id': idJson },
    rawBody: '{bad json',
  });
  expect(rJson.status).toBe(400);
  expect(rJson.json.success).toBe(false);
  expect(rJson.headers.get('x-request-id')).toBe(idJson);

  const id400 = 'err-400-trace-00001';
  const r400 = await api('/api/t/yinxing/chat', {
    method: 'POST',
    headers: { 'X-Request-Id': id400 },
    body: { message: '' },
  });
  expect(r400.status).toBe(400);
  expect(r400.headers.get('x-request-id')).toBe(id400);

  const id403 = 'err-403-trace-00001';
  const r403 = await api('/api/t/yinxing/inference/tasks', {
    method: 'POST',
    headers: { 'X-Request-Id': id403 },
    body: { modelId: 'carlofkl/DreamLite-mobile', input: {} },
  });
  expect(r403.status).toBe(403);
  expect(r403.json.code).toBe('MODEL_LICENSE_BLOCKED');
  expect(r403.headers.get('x-request-id')).toBe(id403);
});

test('D05-07 并发请求自动生成的 requestId 互不重复', async () => {
  const N = 24;
  const results = await Promise.all(Array.from({ length: N }, () => api('/api/products')));
  const ids = results.map((r) => r.headers.get('x-request-id'));
  for (const r of results) expect(r.status).toBe(200);
  for (const id of ids) expect(id).toMatch(GENERATED_ID_RE);
  expect(new Set(ids).size).toBe(N);
});

test('D05-08 自动生成 requestId 与 normalizeRequestId 边界符合规范', async () => {
  const r = await api('/api/products');
  const id = r.headers.get('x-request-id');
  expect(id).toMatch(GENERATED_ID_RE);
  expect(id.length).toBeGreaterThanOrEqual(8);
  expect(id.length).toBeLessThanOrEqual(64);
  expect(normalizeRequestId(id)).toBe(id);

  expect(normalizeRequestId('1234567')).toBeNull(); // 7 位过短
  expect(normalizeRequestId('abcd1234')).toBe('abcd1234'); // 8 位下限
  expect(normalizeRequestId('A' + 'b'.repeat(63))).toBe('A' + 'b'.repeat(63)); // 64 位上限
  expect(normalizeRequestId('A' + 'b'.repeat(64))).toBeNull(); // 65 位超长
  expect(normalizeRequestId('-startbad1')).toBeNull(); // 非字母数字开头
  expect(normalizeRequestId('has space1')).toBeNull();
  expect(normalizeRequestId('  valid-id-1234  ')).toBe('valid-id-1234'); // 首尾空白裁剪后合法
});

// ============================================================================
// 2. 日志关联
// ============================================================================
test('D05-09 访问日志 http.access 与 chat.stream.done 含 requestId 且与响应头一致', async () => {
  const sent = 'log-trace-dim05-0001';
  const r = await api('/api/t/yinxing/chat/stream', {
    method: 'POST',
    headers: { 'X-Request-Id': sent },
    body: { message: '推荐沙发' },
  });
  expect(r.status).toBe(200);
  expect(r.headers.get('x-request-id')).toBe(sent);

  const access = await waitForLog((l) => l.msg === 'http.access' && l.requestId === sent && l.path === '/api/t/yinxing/chat/stream');
  expect(access, '应有 http.access 日志且 requestId 与响应头一致').toBeTruthy();
  expect(access.method).toBe('POST');
  expect(access.status).toBe(200);
  expect(typeof access.durationMs).toBe('number');

  const doneLog = await waitForLog((l) => l.msg === 'chat.stream.done' && l.requestId === sent);
  expect(doneLog, '应有 chat.stream.done 日志且 requestId 与响应头一致').toBeTruthy();
  expect(doneLog.tenant).toBe('yinxing');
  expect(typeof doneLog.ttftMs).toBe('number');
  expect(typeof doneLog.totalMs).toBe('number');
});

// ============================================================================
// 3. 端云推理任务 trace_id 全链路
// ============================================================================
test('D05-10 inference/tasks 创建返回 traceId、默认关联请求头并落库', async () => {
  const sent = 'task-create-trace-01';
  const taskId = `tsk-dim05-10a-${Date.now()}`;
  // 不传 input / traceId：验证默认不崩溃，且 traceId 复用本次 X-Request-Id
  const r = await api('/api/t/yinxing/inference/tasks', {
    method: 'POST',
    headers: { 'X-Request-Id': sent },
    body: {
      taskId,
      toolName: 'render_furniture_placement',
      generationTrack: 'real_sku_tryon',
      mode: 'local',
      provider: 'local_compositor',
      anonId: 'dim05-create-anon',
    },
  });
  expect(r.status).toBe(201);
  expect(r.json.success).toBe(true);
  expect(r.json.data.taskId).toBe(taskId);
  expect(r.json.data.traceId).toBe(sent);
  expect(r.headers.get('x-request-id')).toBe(sent);
  const row = readTaskRow(taskId);
  expect(row).toBeTruthy();
  expect(row.trace_id).toBe(sent);
  expect(row.tenant_id).toBe('t_yinxing');
  expect(row.status).toBe('queued');

  // 显式传 body.traceId 时优先使用，并落库
  const explicit = 'trace-explicit-0001';
  const taskId2 = `tsk-dim05-10b-${Date.now()}`;
  const r2 = await api('/api/t/yinxing/inference/tasks', {
    method: 'POST',
    headers: { 'X-Request-Id': 'other-req-trace-0001' },
    body: { taskId: taskId2, traceId: explicit, input: {} },
  });
  expect(r2.status).toBe(201);
  expect(r2.json.data.traceId).toBe(explicit);
  expect(readTaskRow(taskId2).trace_id).toBe(explicit);
});

test('D05-11 PATCH inference task 保留原 trace_id，并支持显式更新 trace_id', async () => {
  const taskId = `tsk-dim05-11a-${Date.now()}`;
  const original = 'trace-keep-dim05-001';
  const created = await api('/api/t/yinxing/inference/tasks', {
    method: 'POST',
    headers: { 'X-Request-Id': 'create-11a-trace-0001' },
    body: { taskId, traceId: original, input: {} },
  });
  expect(created.status).toBe(201);

  const patched = await api(`/api/t/yinxing/inference/tasks/${taskId}`, {
    method: 'PATCH',
    headers: { 'X-Request-Id': 'patch-11a-trace-0001' },
    body: { status: 'completed', progressPct: 100 },
  });
  expect(patched.status).toBe(200);
  expect(patched.json.data.status).toBe('completed');
  expect(patched.json.data.traceId).toBe(original);
  expect(patched.headers.get('x-request-id')).toBe('patch-11a-trace-0001');
  expect(readTaskRow(taskId).trace_id).toBe(original);

  const taskId2 = `tsk-dim05-11b-${Date.now()}`;
  const created2 = await api('/api/t/yinxing/inference/tasks', {
    method: 'POST',
    body: { taskId: taskId2, traceId: 'trace-old-dim05-002', input: {} },
  });
  expect(created2.status).toBe(201);
  const updatedTrace = 'trace-new-dim05-002';
  const patched2 = await api(`/api/t/yinxing/inference/tasks/${taskId2}`, {
    method: 'PATCH',
    body: { status: 'completed', traceId: updatedTrace },
  });
  expect(patched2.status).toBe(200);
  expect(patched2.json.data.traceId).toBe(updatedTrace);
  expect(readTaskRow(taskId2).trace_id).toBe(updatedTrace);
});

test('D05-12 inference task 列表返回 traceId 且按租户/anonId 隔离', async () => {
  const anonId = `dim05-list-${Date.now()}`;
  const idA = `tsk-dim05-12a-${Date.now()}`;
  const idB = `tsk-dim05-12b-${Date.now()}`;
  const traceA = 'trace-list-a-0001';
  const traceB = 'trace-list-b-0002';
  for (const [taskId, traceId] of [[idA, traceA], [idB, traceB]]) {
    const c = await api('/api/t/yinxing/inference/tasks', {
      method: 'POST',
      body: { taskId, traceId, anonId, input: {} },
    });
    expect(c.status).toBe(201);
  }

  const list = await api(`/api/t/yinxing/inference/tasks?anonId=${anonId}`, {
    headers: { 'X-Request-Id': 'list-trace-dim05-01' },
  });
  expect(list.status).toBe(200);
  expect(list.headers.get('x-request-id')).toBe('list-trace-dim05-01');
  const byId = Object.fromEntries(list.json.data.tasks.map((t) => [t.taskId, t]));
  expect(byId[idA]).toBeTruthy();
  expect(byId[idB]).toBeTruthy();
  expect(byId[idA].traceId).toBe(traceA);
  expect(byId[idB].traceId).toBe(traceB);

  const otherTenantList = await api(`/api/t/longjiang-muye/inference/tasks?anonId=${anonId}`);
  expect(otherTenantList.status).toBe(200);
  const leaked = otherTenantList.json.data.tasks.some((t) => t.taskId === idA || t.taskId === idB);
  expect(leaked).toBe(false);
});

test('D05-13 跨租户访问 inference task 返回 404 且 trace 不串', async () => {
  const taskId = `tsk-dim05-13-${Date.now()}`;
  const taskTrace = 'trace-yx-13-0001';
  const created = await api('/api/t/yinxing/inference/tasks', {
    method: 'POST',
    body: { taskId, traceId: taskTrace, input: {} },
  });
  expect(created.status).toBe(201);

  const crossReq = 'cross-req-trace-001';
  const crossPatch = await api(`/api/t/longjiang-muye/inference/tasks/${taskId}`, {
    method: 'PATCH',
    headers: { 'X-Request-Id': crossReq },
    body: { status: 'failed' },
  });
  expect(crossPatch.status).toBe(404);
  expect(crossPatch.json.code).toBe('TASK_NOT_FOUND');
  expect(crossPatch.headers.get('x-request-id')).toBe(crossReq);
  expect(crossPatch.text).not.toContain(taskTrace);

  const row = readTaskRow(taskId);
  expect(row.status).toBe('queued');
  expect(row.trace_id).toBe(taskTrace);
});

// ============================================================================
// 4. 不泄露 / 不回显 / SSE delta / 同步 chat / ops / studio / 无效 traceId
// ============================================================================
test('D05-14 错误与正常响应不泄露 stack、SQL 细节或内部路径', async () => {
  const r404 = await api('/api/nope');
  expect(r404.status).toBe(404);
  expect(Object.keys(r404.json).sort()).toEqual(['error', 'success']);
  expect(r404.text).not.toMatch(/stack|node_modules|\/Users\/|SQLITE|constraint/i);
  expect(r404.headers.get('x-powered-by')).toBeNull();

  const rJson = await api('/api/t/yinxing/chat', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    rawBody: '{bad',
  });
  expect(rJson.status).toBe(400);
  expect(rJson.text).not.toMatch(/stack|node_modules|\/Users\/|SyntaxError|at JSON/i);
  expect(rJson.headers.get('x-powered-by')).toBeNull();

  // 重复 taskId 触发 500 兜底：只能返回人话，不得带 SQLite/唯一约束细节
  const dupId = `tsk-dim05-14-${Date.now()}`;
  const first = await api('/api/t/yinxing/inference/tasks', {
    method: 'POST',
    body: { taskId: dupId, input: {} },
  });
  expect(first.status).toBe(201);
  const dup = await api('/api/t/yinxing/inference/tasks', {
    method: 'POST',
    headers: { 'X-Request-Id': 'dup-500-trace-0001' },
    body: { taskId: dupId, traceId: 'trace-dup-0001', input: {} },
  });
  expect(dup.status).toBe(500);
  expect(dup.headers.get('x-request-id')).toBe('dup-500-trace-0001');
  expect(dup.json.error).toBe('创建端云推理任务失败');
  expect(dup.text).not.toMatch(/UNIQUE|constraint|SQLITE|stack|node_modules|\/Users\//i);

  // 任何响应头都不带堆栈/本地路径
  for (const r of [r404, rJson, dup]) {
    for (const [k, v] of r.headers.entries()) {
      expect(k).not.toMatch(/stack/i);
      expect(String(v)).not.toMatch(/node_modules|\/Users\//);
    }
  }
});

test('D05-15 X-Request-Id 不被回显到用户可见文案或错误信息中', async () => {
  const sent = 'visible-copy-trace-77';
  const sync = await api('/api/t/yinxing/chat', {
    method: 'POST',
    headers: { 'X-Request-Id': sent },
    body: { message: '推荐沙发' },
  });
  expect(sync.status).toBe(200);
  expect(sync.headers.get('x-request-id')).toBe(sent);
  expect(sync.json.data.reply).not.toContain(sent);
  expect(sync.text).not.toContain(sent);

  const stream = await api('/api/t/yinxing/chat/stream', {
    method: 'POST',
    headers: { 'X-Request-Id': sent },
    body: { message: '推荐沙发' },
  });
  expect(stream.status).toBe(200);
  const events = parseSse(stream.text);
  const done = events.find((e) => e.type === 'done');
  const status = events.find((e) => e.type === 'status');
  expect(done.reply).not.toContain(sent);
  expect(String(status.avatarName)).not.toContain(sent);

  const bad = await api('/api/t/yinxing/chat', {
    method: 'POST',
    headers: { 'X-Request-Id': sent },
    body: { message: '' },
  });
  expect(bad.status).toBe(400);
  expect(bad.headers.get('x-request-id')).toBe(sent);
  expect(bad.json.error).not.toContain(sent);
});

test('D05-16 SSE 每个 delta 事件都携带与响应头一致的 traceId', async () => {
  const sent = 'sse-delta-trace-001';
  const r = await api('/api/t/yinxing/chat/stream', {
    method: 'POST',
    headers: { 'X-Request-Id': sent },
    body: { message: '推荐沙发' },
  });
  expect(r.status).toBe(200);
  const headerId = r.headers.get('x-request-id');
  expect(headerId).toBe(sent);
  const events = parseSse(r.text);
  const deltas = events.filter((e) => e.type === 'delta');
  expect(deltas.length).toBeGreaterThanOrEqual(2);
  for (const d of deltas) {
    expect(typeof d.text).toBe('string');
    expect(d.text.length).toBeGreaterThan(0);
    expect(d.traceId).toBe(headerId);
  }
  const status = events.find((e) => e.type === 'status');
  const done = events.find((e) => e.type === 'done');
  expect(status.traceId).toBe(headerId);
  expect(done.traceId).toBe(headerId);
  // 所有 delta 拼接后应与 done.reply 一致，且全程同一 traceId 可追溯
  expect(deltas.map((d) => d.text).join('')).toBe(done.reply);
});

test('D05-17 chat 同步接口（/chat 与 /chat/guide 别名）透传 X-Request-Id', async () => {
  const id1 = 'chat-sync-trace-001';
  const r1 = await api('/api/t/yinxing/chat', {
    method: 'POST',
    headers: { 'X-Request-Id': id1 },
    body: { message: '推荐沙发' },
  });
  expect(r1.status).toBe(200);
  expect(r1.headers.get('x-request-id')).toBe(id1);
  expect(r1.json.success).toBe(true);
  expect(typeof r1.json.data.reply).toBe('string');
  expect(r1.json.data.reply.length).toBeGreaterThan(0);

  const id2 = 'chat-guide-trace-002';
  const r2 = await api('/api/t/yinxing/chat/guide', {
    method: 'POST',
    headers: { 'X-Request-Id': id2 },
    body: { message: '推荐沙发' },
  });
  expect(r2.status).toBe(200);
  expect(r2.headers.get('x-request-id')).toBe(id2);
  expect(r2.json.success).toBe(true);
});

test('D05-18 /api/ops 响应带 X-Request-Id（401 透传 + 登录后 200 透传）', async () => {
  const unauthId = 'ops-trace-unauth-01';
  const unauth = await api('/api/ops/overview', { headers: { 'X-Request-Id': unauthId } });
  expect(unauth.status).toBe(401);
  expect(unauth.headers.get('x-request-id')).toBe(unauthId);

  const loginId = 'ops-login-trace-0001';
  const login = await api('/api/ops/login', {
    method: 'POST',
    headers: { 'X-Request-Id': loginId },
    body: { phone: '13800000001', password: 'ops123456' },
  });
  expect(login.status).toBe(200);
  expect(login.headers.get('x-request-id')).toBe(loginId);
  const cookie = (login.headers.getSetCookie?.() || [])[0]?.split(';')[0] || '';
  expect(cookie).toContain('=');

  const ovId = 'ops-overview-trace-01';
  const overview = await api('/api/ops/overview', { headers: { 'X-Request-Id': ovId, Cookie: cookie } });
  expect(overview.status).toBe(200);
  expect(overview.headers.get('x-request-id')).toBe(ovId);
  expect(overview.json.data.tenants.total).toBeGreaterThanOrEqual(3);
});

test('D05-19 /api/studio 响应带 X-Request-Id（未登录/登录失败/登录成功）', async () => {
  const meId = 'studio-me-trace-0001';
  const me = await api('/api/studio/me', { headers: { 'X-Request-Id': meId } });
  expect(me.status).toBe(401);
  expect(me.headers.get('x-request-id')).toBe(meId);

  const badLoginId = 'studio-bad-login-001';
  const badLogin = await api('/api/studio/login', {
    method: 'POST',
    headers: { 'X-Request-Id': badLoginId },
    body: { phone: '13359140982', password: 'wrong-password' },
  });
  expect(badLogin.status).toBe(401);
  expect(badLogin.headers.get('x-request-id')).toBe(badLoginId);

  const loginId = 'studio-login-trace-01';
  const login = await api('/api/studio/login', {
    method: 'POST',
    headers: { 'X-Request-Id': loginId },
    body: { phone: '13359140982', password: '123456' },
  });
  expect(login.status).toBe(200);
  expect(login.headers.get('x-request-id')).toBe(loginId);
  const cookie = (login.headers.getSetCookie?.() || [])[0]?.split(';')[0] || '';
  expect(cookie).toContain('=');

  const meOk = await api('/api/studio/me', { headers: { 'X-Request-Id': 'studio-me-ok-trace-1', Cookie: cookie } });
  expect(meOk.status).toBe(200);
  expect(meOk.headers.get('x-request-id')).toBe('studio-me-ok-trace-1');
});

test('D05-20 无效 traceId 不被接受：非法头重新生成，非法 X-Request-Id 可回退合法 X-Trace-Id', async () => {
  // X-Request-Id 非法且无 X-Trace-Id → 重新生成合法 id
  const r1 = await api('/api/products', { headers: { 'X-Request-Id': 'bad' } });
  const id1 = r1.headers.get('x-request-id');
  expect(id1).toMatch(GENERATED_ID_RE);
  expect(id1).not.toBe('bad');
  expect(id1.length).toBeGreaterThanOrEqual(8);
  expect(id1.length).toBeLessThanOrEqual(64);

  // 仅 X-Trace-Id 非法 → 重新生成
  const r2 = await api('/api/products', { headers: { 'X-Trace-Id': 'x' } });
  expect(r2.headers.get('x-request-id')).toMatch(GENERATED_ID_RE);

  // X-Request-Id 非法但 X-Trace-Id 合法 → 不接受非法值，回退使用合法 X-Trace-Id
  const fallback = 'valid-xtrace-id-01';
  const r3 = await api('/api/products', { headers: { 'X-Request-Id': 'bad', 'X-Trace-Id': fallback } });
  expect(r3.headers.get('x-request-id')).toBe(fallback);

  // 两个都非法 → 重新生成
  const r4 = await api('/api/products', { headers: { 'X-Request-Id': '-x', 'X-Trace-Id': 'y' } });
  const id4 = r4.headers.get('x-request-id');
  expect(id4).toMatch(GENERATED_ID_RE);
  expect(id4).not.toBe('-x');
  expect(id4).not.toBe('y');
});
