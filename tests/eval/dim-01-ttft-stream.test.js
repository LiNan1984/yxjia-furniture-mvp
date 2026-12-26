/**
 * D01 · 首 token 延迟 TTFT 与流式体验（端口 3560，独立临时 SQLite，离线假模型）
 *
 * 覆盖：SSE 响应头、status/tool/card/delta/done 事件顺序、TTFT 与总耗时 metrics、
 * 安全护栏流式降级、输入边界 400、提前断连恢复、并发流、traceId 关联、同步/流式一致性。
 */
import { test, expect } from '@playwright/test';
import { spawn } from 'node:child_process';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertPortFree } from './helpers/assert-port-free.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, '..', '..');
const PORT = 3560;
const BASE = `http://127.0.0.1:${PORT}`;
const TMP_DB = path.join(os.tmpdir(), `yxjia-dim01-${Date.now()}.sqlite`);

let serverProc = null;
let serverStderr = '';

function parseSseBlock(block) {
  const lines = block.split('\n').filter((l) => l.trim() !== '');
  if (lines.length !== 1 || !lines[0].startsWith('data: ')) {
    throw new Error(`非法 SSE 事件块: ${JSON.stringify(block)}`);
  }
  return JSON.parse(lines[0].slice(6));
}

/** 发起流式对话，逐块解析 SSE 并记录客户端侧首 delta 到达耗时 */
async function collectStream(payload, { slug = 'yinxing', headers = {}, onEvent } = {}) {
  const startedAt = performance.now();
  const res = await fetch(`${BASE}/api/t/${slug}/chat/stream`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(payload),
  });
  const responseHeaders = Object.fromEntries(res.headers.entries());
  const isSse = String(responseHeaders['content-type'] || '').includes('text/event-stream');
  if (!isSse) {
    const raw = await res.text();
    return {
      status: res.status,
      headers: responseHeaders,
      events: [],
      raw,
      firstDeltaClientMs: null,
      totalClientMs: performance.now() - startedAt,
    };
  }
  const events = [];
  let firstDeltaClientMs = null;
  let buf = '';
  let raw = '';
  const decoder = new TextDecoder();
  const reader = res.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    const chunk = decoder.decode(value, { stream: true });
    raw += chunk;
    buf += chunk;
    let idx;
    while ((idx = buf.indexOf('\n\n')) >= 0) {
      const block = buf.slice(0, idx);
      buf = buf.slice(idx + 2);
      if (!block.trim()) continue;
      const ev = parseSseBlock(block);
      const at = performance.now();
      if (ev.type === 'delta' && firstDeltaClientMs == null) firstDeltaClientMs = at - startedAt;
      events.push(ev);
      if (onEvent) onEvent(ev);
    }
  }
  return {
    status: res.status,
    headers: responseHeaders,
    events,
    raw,
    firstDeltaClientMs,
    totalClientMs: performance.now() - startedAt,
  };
}

async function postSync(payload, { slug = 'yinxing', headers = {} } = {}) {
  const res = await fetch(`${BASE}/api/t/${slug}/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(payload),
  });
  return { status: res.status, headers: Object.fromEntries(res.headers.entries()), body: await res.json() };
}

function doneOf(events) {
  const dones = events.filter((e) => e.type === 'done');
  expect(dones.length).toBe(1);
  return dones[0];
}

function deltaText(events) {
  return events.filter((e) => e.type === 'delta').map((e) => e.text).join('');
}

async function waitReady() {
  for (let i = 0; i < 80; i++) {
    try {
      const r = await fetch(`${BASE}/api/products`);
      if (r.ok) return;
    } catch { /* retry */ }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`D01 server on ${BASE} did not become ready. stderr=${serverStderr.slice(-800)}`);
}

test.beforeAll(async () => {
  await assertPortFree(PORT);
  serverProc = spawn('node', ['src/server.js'], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: String(PORT),
      PLATFORM_DB_PATH: TMP_DB,
      CHAT_GUIDE_FAKE_MODEL: '1',
      OPENAI_API_KEY: '',
      STEP_API_KEY: '',
      ARK_API_KEY: '',
      DASHSCOPE_API_KEY: '',
      TWO_FISH_API_KEY: '',
      ORDER_PUSH: '0',
    },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  serverProc.stderr.on('data', (c) => { serverStderr += c.toString(); });
  await waitReady();
});

test.afterAll(async () => {
  if (serverProc) {
    serverProc.kill('SIGTERM');
    await new Promise((r) => setTimeout(r, 400));
    if (serverProc.exitCode === null) serverProc.kill('SIGKILL');
  }
  for (const ext of ['', '-wal', '-shm']) {
    try { fs.unlinkSync(TMP_DB + ext); } catch { /* ignore */ }
  }
});

test('D01-01 SSE 响应头齐全：200 + text/event-stream + 禁用缓存与反代缓冲', async () => {
  const r = await collectStream({ message: '我想看看沙发' });
  expect(r.status).toBe(200);
  expect(r.headers['content-type']).toContain('text/event-stream');
  expect(r.headers['content-type']).toContain('charset=utf-8');
  expect(r.headers['cache-control']).toContain('no-cache');
  expect(r.headers['cache-control']).toContain('no-transform');
  expect(r.headers['x-accel-buffering']).toBe('no');
  expect(r.headers['x-request-id']).toMatch(/^[A-Za-z0-9][A-Za-z0-9._-]{7,63}$/);
});

test('D01-02 首事件必须是 status，并携带 traceId 与租户/头像信息', async () => {
  const r = await collectStream({ message: '我想看看沙发' });
  expect(r.events.length).toBeGreaterThan(2);
  const first = r.events[0];
  expect(first.type).toBe('status');
  expect(first.phase).toBe('searching');
  expect(first.tenantSlug).toBe('yinxing');
  expect(first.avatarId).toBeTruthy();
  expect(first.avatarName).toBeTruthy();
  expect(first.traceId).toBe(r.headers['x-request-id']);
});

test('D01-03 tool 事件在 delta 前且含合法商品；无匹配商品时不得出现 tool', async () => {
  const matched = await collectStream({ message: '我想看看沙发' });
  const types = matched.events.map((e) => e.type);
  const toolIdx = types.indexOf('tool');
  const firstDeltaIdx = types.indexOf('delta');
  expect(toolIdx).toBeGreaterThan(0);
  expect(firstDeltaIdx).toBeGreaterThan(toolIdx);
  const tool = matched.events[toolIdx];
  expect(tool.name).toBe('search_products');
  expect(Array.isArray(tool.products)).toBe(true);
  expect(tool.products.length).toBeGreaterThan(0);
  for (const p of tool.products) {
    expect(p.id).toBeTruthy();
    expect(p.name).toBeTruthy();
    expect(['sofa', 'bed', 'cabinet', 'table', 'other']).toContain(p.category);
    expect(p).not.toHaveProperty('wholesalePrice');
    expect(p).not.toHaveProperty('costPrice');
  }
  const unmatched = await collectStream({ message: '你好，你们店在哪' });
  expect(unmatched.events.some((e) => e.type === 'tool')).toBe(false);
  expect(doneOf(unmatched.events).reply.length).toBeGreaterThan(10);
});

test('D01-04 所有 delta 拼接与 done.reply 完全一致（流式不丢字不重复）', async () => {
  const r = await collectStream({ message: '我想看看沙发' });
  const deltas = r.events.filter((e) => e.type === 'delta');
  expect(deltas.length).toBeGreaterThan(1);
  for (const d of deltas) {
    expect(typeof d.text).toBe('string');
    expect(d.text.length).toBeGreaterThan(0);
  }
  const done = doneOf(r.events);
  expect(deltaText(r.events)).toBe(done.reply);
  expect(done.reply.length).toBeGreaterThan(50);
});

test('D01-05 done.metrics 含 ttftMs/totalMs/provider/modelId 且 0<=ttftMs<=totalMs', async () => {
  const r = await collectStream({ message: '我想看看沙发' });
  const done = doneOf(r.events);
  const m = done.metrics;
  expect(m).toBeTruthy();
  expect(typeof m.ttftMs).toBe('number');
  expect(typeof m.totalMs).toBe('number');
  expect(m.ttftMs).toBeGreaterThanOrEqual(0);
  expect(m.totalMs).toBeGreaterThanOrEqual(m.ttftMs);
  expect(typeof m.provider).toBe('string');
  expect(m.provider.length).toBeGreaterThan(0);
  expect(typeof m.modelId).toBe('string');
  expect(m.modelId.length).toBeGreaterThan(0);
});

test('D01-06 假模型首 delta 客户端到达时间 <1500ms（TTFT 阈值）', async () => {
  const r = await collectStream({ message: '我想看看沙发' });
  expect(r.firstDeltaClientMs).not.toBeNull();
  expect(r.firstDeltaClientMs).toBeGreaterThan(0);
  expect(r.firstDeltaClientMs).toBeLessThan(1500);
  const done = doneOf(r.events);
  expect(done.metrics.ttftMs).toBeLessThan(1500);
});

test('D01-07 事件顺序严格为 status→tool→card→delta…→done', async () => {
  const r = await collectStream({ message: '沙发的面料和甲醛怎么样，可以领色卡小样吗' });
  const types = r.events.map((e) => e.type);
  const statusIdx = types.indexOf('status');
  const toolIdx = types.indexOf('tool');
  const cardIdx = types.indexOf('card');
  const firstDeltaIdx = types.indexOf('delta');
  const lastDeltaIdx = types.lastIndexOf('delta');
  const doneIdx = types.indexOf('done');
  expect(statusIdx).toBe(0);
  expect(toolIdx).toBeGreaterThan(statusIdx);
  expect(cardIdx).toBeGreaterThan(toolIdx);
  expect(firstDeltaIdx).toBeGreaterThan(cardIdx);
  expect(lastDeltaIdx).toBeGreaterThanOrEqual(firstDeltaIdx);
  expect(doneIdx).toBe(types.length - 1);
  const card = r.events[cardIdx];
  expect(card.cardType).toBeTruthy();
  expect(card.card).toBeTruthy();
});

test('D01-08 安全护栏 blocked 时仍流式输出、无 tool，provider=safety_guardrail 且 fallback=false', async () => {
  const r = await collectStream({ message: '我要投诉，沙发磕碰破损了' });
  expect(r.status).toBe(200);
  const types = r.events.map((e) => e.type);
  expect(types[0]).toBe('status');
  expect(types).not.toContain('tool');
  expect(types.filter((t) => t === 'delta').length).toBeGreaterThan(1);
  expect(types[types.length - 1]).toBe('done');
  const done = doneOf(r.events);
  expect(done.metrics.provider).toBe('safety_guardrail');
  expect(done.metrics.modelId).toBe('after_sales_escalation');
  expect(done.fallback).toBe(false);
  expect(done.reply).toContain('售后');
  expect(deltaText(r.events)).toBe(done.reply);
  expect(done.metrics.totalMs).toBeGreaterThanOrEqual(done.metrics.ttftMs);
});

test('D01-09 空/空白/缺失 message 返回 400 JSON 而非 SSE', async () => {
  for (const payload of [{ message: '' }, { message: '   ' }, {}]) {
    const r = await collectStream(payload);
    expect(r.status).toBe(400);
    expect(r.headers['content-type']).toContain('application/json');
    expect(r.events.length).toBe(0);
    const body = JSON.parse(r.raw);
    expect(body.success).toBe(false);
    expect(body.error).toBeTruthy();
    expect(r.headers['x-request-id']).toBeTruthy();
  }
});

test('D01-10 超长 message（>500 字）返回 400 并提示上限，500 字边界可正常流式', async () => {
  const tooLong = await collectStream({ message: '家'.repeat(501) });
  expect(tooLong.status).toBe(400);
  expect(tooLong.headers['content-type']).toContain('application/json');
  const errBody = JSON.parse(tooLong.raw);
  expect(errBody.success).toBe(false);
  expect(errBody.error).toContain('500');

  const boundary = await collectStream({ message: `沙发${'啊'.repeat(498)}` });
  expect(boundary.status).toBe(200);
  expect(doneOf(boundary.events).type).toBe('done');
});

test('D01-11 客户端首 delta 后提前 abort，服务不崩且后续请求仍 200', async () => {
  const body = JSON.stringify({ message: '我想看看沙发' });
  const abortResult = await new Promise((resolve) => {
    let settled = false;
    const finish = (v) => { if (!settled) { settled = true; resolve(v); } };
    const req = http.request(
      {
        host: '127.0.0.1',
        port: PORT,
        path: '/api/t/yinxing/chat/stream',
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
      },
      (res) => {
        let buf = '';
        res.on('data', (chunk) => {
          buf += chunk.toString();
          if (buf.includes('"type":"delta"')) {
            finish({ status: res.statusCode, abortedAfterDelta: true });
            req.destroy();
          }
        });
        res.on('end', () => finish({ status: res.statusCode, abortedAfterDelta: false }));
      },
    );
    req.on('error', () => { /* destroy 会触发 ECONNRESET，已 settle 时忽略 */ });
    req.end(body);
    setTimeout(() => { if (!settled) { req.destroy(); finish({ status: 0, timeout: true }); } }, 5000);
  });
  expect(abortResult.abortedAfterDelta).toBe(true);

  await new Promise((r) => setTimeout(r, 300));
  expect(serverProc.exitCode).toBeNull();

  const sync = await postSync({ message: '你好' });
  expect(sync.status).toBe(200);
  expect(sync.body.success).toBe(true);

  const follow = await collectStream({ message: '店里有哪些双人床' });
  expect(follow.status).toBe(200);
  expect(doneOf(follow.events).reply.length).toBeGreaterThan(10);
});

test('D01-12 并发两个 SSE 流均完整收到 done，traceId 互不串', async () => {
  const [a, b] = await Promise.all([
    collectStream({ message: '我想看看沙发' }),
    collectStream({ message: '店里有哪些双人床' }),
  ]);
  expect(a.status).toBe(200);
  expect(b.status).toBe(200);
  const doneA = doneOf(a.events);
  const doneB = doneOf(b.events);
  expect(doneA.reply.length).toBeGreaterThan(20);
  expect(doneB.reply.length).toBeGreaterThan(20);
  expect(deltaText(a.events)).toBe(doneA.reply);
  expect(deltaText(b.events)).toBe(doneB.reply);
  expect(doneA.traceId).toBeTruthy();
  expect(doneB.traceId).toBeTruthy();
  expect(doneA.traceId).not.toBe(doneB.traceId);
  expect(doneA.traceId).toBe(a.headers['x-request-id']);
  expect(doneB.traceId).toBe(b.headers['x-request-id']);
  expect(doneA.reply).not.toBe(doneB.reply);
});

test('D01-13 假模型路径 done.fallback=true 且 provider=tenant_guide_engine', async () => {
  const r = await collectStream({ message: '我想看看适合客厅放的新中式实木沙发款式' });
  const done = doneOf(r.events);
  expect(done.fallback).toBe(true);
  expect(done.metrics.provider).toBe('tenant_guide_engine');
  expect(done.metrics.modelId).toBe('tenant-guide-engine-v2');
});

test('D01-14 响应头 X-Request-Id 与 SSE traceId 一致（透传、自动生成、非法值重生成）', async () => {
  const passthrough = await collectStream({ message: '沙发' }, { headers: { 'X-Request-Id': 'dim01-trace-abc123' } });
  expect(passthrough.headers['x-request-id']).toBe('dim01-trace-abc123');
  expect(passthrough.events[0].traceId).toBe('dim01-trace-abc123');
  expect(doneOf(passthrough.events).traceId).toBe('dim01-trace-abc123');

  const generated = await collectStream({ message: '沙发' });
  const genId = generated.headers['x-request-id'];
  expect(genId).toMatch(/^req_[0-9a-f]{16}$/);
  expect(generated.events[0].traceId).toBe(genId);
  expect(doneOf(generated.events).traceId).toBe(genId);

  const invalid = await collectStream({ message: '沙发' }, { headers: { 'X-Request-Id': 'bad id!' } });
  const regenId = invalid.headers['x-request-id'];
  expect(regenId).toMatch(/^req_[0-9a-f]{16}$/);
  expect(regenId).not.toBe('bad id!');
  expect(doneOf(invalid.events).traceId).toBe(regenId);
});

test('D01-15 多次采样 ttftMs>0 且<1500ms，totalMs 满足预算', async () => {
  const samples = [];
  for (let i = 0; i < 5; i++) {
    const r = await collectStream({ message: '我想看看沙发' });
    const m = doneOf(r.events).metrics;
    samples.push(m);
    expect(m.ttftMs).toBeGreaterThan(0);
    expect(m.ttftMs).toBeLessThan(1500);
    expect(m.totalMs).toBeGreaterThanOrEqual(m.ttftMs);
    expect(m.totalMs).toBeLessThan(3000);
    expect(r.firstDeltaClientMs).toBeLessThan(1500);
  }
  expect(samples.length).toBe(5);
  const avgTtft = samples.reduce((s, m) => s + m.ttftMs, 0) / samples.length;
  expect(avgTtft).toBeLessThan(500);
});

test('D01-16 done 事件含 products/cards/avatar；高意向消息带 card，无商品消息为空数组', async () => {
  const withCard = await collectStream({ message: '沙发的面料和甲醛怎么样，可以领色卡小样吗' });
  const done = doneOf(withCard.events);
  expect(Array.isArray(done.products)).toBe(true);
  expect(done.products.length).toBeGreaterThan(0);
  expect(Array.isArray(done.cards)).toBe(true);
  expect(done.cards.length).toBeGreaterThan(0);
  expect(done.avatar).toBeTruthy();
  expect(done.avatar.name).toBeTruthy();
  expect(done.avatar.id).toBeTruthy();
  expect(withCard.events.some((e) => e.type === 'card')).toBe(true);

  const plain = await collectStream({ message: '你好，你们店在哪' });
  const plainDone = doneOf(plain.events);
  expect(Array.isArray(plainDone.products)).toBe(true);
  expect(plainDone.products.length).toBe(0);
  expect(Array.isArray(plainDone.cards)).toBe(true);
  expect(plainDone.avatar).toBeTruthy();
});

test('D01-17 单次流式总耗时预算 <3s，且服务端 totalMs 与客户端耗时自洽', async () => {
  const r = await collectStream({ message: '我想看看沙发' });
  const done = doneOf(r.events);
  expect(r.totalClientMs).toBeLessThan(3000);
  expect(done.metrics.totalMs).toBeLessThan(3000);
  expect(r.firstDeltaClientMs).toBeLessThanOrEqual(r.totalClientMs);
  // 服务端计时从进入 handler 开始，不应超过客户端总耗时（允许少量时钟/调度误差）
  expect(done.metrics.totalMs).toBeLessThanOrEqual(r.totalClientMs + 100);
  expect(r.totalClientMs - r.firstDeltaClientMs).toBeLessThan(3000);
});

test('D01-18 每个 SSE 事件块都是合法 data: {...} JSON，无杂散文本或 event 行', async () => {
  const r = await collectStream({ message: '沙发的面料和甲醛怎么样，可以领色卡小样吗' });
  const blocks = r.raw.split('\n\n').map((b) => b.trim()).filter(Boolean);
  expect(blocks.length).toBe(r.events.length);
  expect(blocks.length).toBeGreaterThan(5);
  for (const block of blocks) {
    for (const line of block.split('\n')) {
      expect(line.startsWith('data: ')).toBe(true);
    }
    const parsed = parseSseBlock(block);
    expect(typeof parsed.type).toBe('string');
    expect(['status', 'thinking', 'tool', 'card', 'delta', 'done', 'error']).toContain(parsed.type);
  }
  expect(r.raw).not.toContain('\nevent:');
});

test('D01-19 不存在 slug 404 快速失败，返回 JSON 错误与 X-Request-Id', async () => {
  const startedAt = performance.now();
  const res = await fetch(`${BASE}/api/t/no-such-tenant-dim01/chat/stream`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ message: '沙发' }),
  });
  const elapsed = performance.now() - startedAt;
  const body = await res.json();
  expect(res.status).toBe(404);
  expect(elapsed).toBeLessThan(500);
  expect(res.headers.get('content-type')).toContain('application/json');
  expect(res.headers.get('x-request-id')).toMatch(/^req_[0-9a-f]{16}$/);
  expect(body.success).toBe(false);
  expect(body.error).toBeTruthy();
});

test('D01-20 同步 /chat 与流式 /chat/stream 核心回复一致（去空白）', async () => {
  const strip = (s) => String(s || '').replace(/\s+/g, '');
  for (const message of ['我想看看沙发', '我要投诉，沙发磕碰破损了']) {
    const [sync, stream] = await Promise.all([
      postSync({ message }),
      collectStream({ message }),
    ]);
    expect(sync.status).toBe(200);
    expect(sync.body.success).toBe(true);
    const done = doneOf(stream.events);
    expect(strip(sync.body.data.reply)).toBe(strip(done.reply));
    expect(sync.body.data.fallback).toBe(done.fallback);
    expect(sync.body.data.products.map((p) => p.name)).toEqual(done.products.map((p) => p.name));
    expect(sync.body.data.cards.map((c) => c.type || c.cardType)).toEqual(done.cards.map((c) => c.type || c.cardType));
  }
});
