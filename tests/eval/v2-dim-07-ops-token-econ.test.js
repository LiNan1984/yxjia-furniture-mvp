/**
 * V2-D07 维度：运营管理与 Token 经济性大盘（端口 3576）
 *
 * 覆盖：estimateTokens、computeTokenCostMicro、computeSavedCostMicro、recordTurnEconomics、
 * /api/t/yinxing/chat 与 /chat/stream 实时写入与 GET /api/ops/token-economics 聚合、
 * TTFT P50/P95/P99 分位、CPL 单线索成本、租户预算水位（ok / warning / exceeded）、
 * PUT /api/ops/tenants/:id/budget 与 audit_logs 审计、预算超限自动降级保活、
 * tenantId 严格隔离、鉴权 401/403 与不存在租户 404、days 窗口过滤、
 * ops overview / usage_ledger / llm_usage_details 三方财务对账、/ops 前端面板与调额交互。
 */
import { test, expect } from '@playwright/test';
import { spawn } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { DatabaseSync } from 'node:sqlite';
import { assertPortFree } from './helpers/assert-port-free.mjs';
import { getDb, closeDb } from '../../src/platform/db/sqlite.js';
import { hashPassword, createSession } from '../../src/platform/services/auth.js';
import {
  MODEL_PRICING_MICRO_PER_1M,
  estimateTokens,
  computeTokenCostMicro,
  computeSavedCostMicro,
  recordTurnEconomics,
  getTenantBudget,
  upsertTenantBudget,
  getTokenEconomicsSummary,
} from '../../src/platform/services/token-economics.js';
import { routeChatTurn } from '../../src/platform/services/model-router.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..', '..');
const PORT = 3576;
const BASE = `http://127.0.0.1:${PORT}`;
const OPS_PHONE = '13800000001';
const OPS_PASSWORD = 'ops123456';
const AUDITOR_PHONE = '13800000099';
const AUDITOR_PASSWORD = 'audit123456';

let serverProc = null;
let dbPath = '';
let serverLog = '';
let opsToken = '';
let prevPlatformDbPath = undefined;

async function waitReady(timeoutMs = 25000) {
  const started = Date.now();
  for (;;) {
    try {
      const r = await fetch(`${BASE}/api/products`);
      if (r.ok) return;
    } catch { /* 等待服务监听 */ }
    if (Date.now() - started > timeoutMs) {
      throw new Error(`V2-D07 server 未在预期时间内就绪；日志: ${serverLog.slice(-800)}`);
    }
    await new Promise((r) => setTimeout(r, 200));
  }
}

async function req(urlPath, { method = 'GET', token, cookie, body, headers = {} } = {}) {
  const h = { ...headers };
  if (token) h.Authorization = `Bearer ${token}`;
  if (cookie) h.Cookie = cookie;
  const payload = body !== undefined ? JSON.stringify(body) : undefined;
  if (payload !== undefined && !h['Content-Type']) {
    h['Content-Type'] = 'application/json';
  }
  const res = await fetch(`${BASE}${urlPath}`, { method, headers: h, body: payload });
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { /* 非 JSON 或 SSE */ }
  return { status: res.status, headers: res.headers, json, text };
}

function parseSseEvents(rawText) {
  const events = [];
  for (const block of String(rawText || '').split(/\n\n+/)) {
    const line = block.split('\n').find((l) => l.startsWith('data:'));
    if (!line) continue;
    const jsonText = line.slice(5).trim();
    if (!jsonText || jsonText === '[DONE]') continue;
    try { events.push(JSON.parse(jsonText)); } catch { /* ignore malformed chunk */ }
  }
  return events;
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

function resetEconomicsTables() {
  withDb((db) => {
    db.exec(`
      DELETE FROM llm_usage_details;
      DELETE FROM tenant_token_budgets;
      DELETE FROM response_cache_entries;
    `);
  });
}

function insertLedgerRow({
  tenantId = 't_yinxing',
  eventType = 'chat_turn',
  refId = '',
  provider = 'llm_agent',
  modelId = 'step-5',
  units = 1,
  unitType = 'turn',
  costMicro = 0,
  quotaDelta = 1,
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

function insertLeadRow({ id, tenantId = 't_yinxing', name = '测试线索', phone = '13912345678' }) {
  const now = new Date().toISOString();
  withDb((db) => {
    db.prepare(`
      INSERT INTO leads_appointments (
        id, tenant_id, lead_type, customer_name, customer_phone, status, created_at, updated_at
      ) VALUES (?, ?, 'appointment', ?, ?, 'new', ?, ?)
    `).run(id, tenantId, name, phone, now, now);
  });
}

test.beforeAll(async () => {
  await assertPortFree(PORT);
  dbPath = path.join(os.tmpdir(), `yxjia-v2-dim07-${Date.now()}.sqlite`);
  prevPlatformDbPath = process.env.PLATFORM_DB_PATH;
  process.env.PLATFORM_DB_PATH = dbPath;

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
  // 绑定当前测试进程 token-economics 服务到同一临时 SQLite
  getDb(dbPath);

  const login = await req('/api/ops/login', {
    method: 'POST',
    body: { phone: OPS_PHONE, password: OPS_PASSWORD },
  });
  expect(login.status).toBe(200);
  opsToken = login.json?.data?.token || '';
  expect(opsToken).toBeTruthy();
});

test.afterAll(async () => {
  closeDb();
  if (prevPlatformDbPath === undefined) delete process.env.PLATFORM_DB_PATH;
  else process.env.PLATFORM_DB_PATH = prevPlatformDbPath;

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

test('V2-D07-01 estimateTokens 中英文混合估算合理性（空串为 0、中文高于同长度英文、公式精确）', () => {
  expect(estimateTokens('')).toBe(0);
  expect(estimateTokens(null)).toBe(0);
  expect(estimateTokens(undefined)).toBe(0);

  // 单字符下限为 1
  expect(estimateTokens('a')).toBe(1);
  expect(estimateTokens('家')).toBe(1);

  // 同字符长度对比：中文（≈1.4 字/token）显著高于英文（≈4 字符/token）
  const zh = '客厅真皮沙发尺寸怎么选择搭配茶几和地毯好'; // 20 汉字
  const en = 'living room sofa 123'; // 20 ASCII
  const zhTokens = estimateTokens(zh);
  const enTokens = estimateTokens(en);
  expect(zhTokens).toBe(Math.ceil(20 / 1.4)); // 15
  expect(enTokens).toBe(Math.ceil(20 / 4));   // 5
  expect(zhTokens).toBeGreaterThan(enTokens);

  // 中英文混合公式精确校验：10 汉字 + 16 其他字符（含空格与数字）
  const mixed = '意式极简真皮沙发尺寸 280x95cm VIP!';
  let cjk = 0;
  let other = 0;
  for (let i = 0; i < mixed.length; i += 1) {
    const code = mixed.charCodeAt(i);
    if (code >= 0x4e00 && code <= 0x9fff) cjk += 1;
    else other += 1;
  }
  expect(estimateTokens(mixed)).toBe(Math.max(1, Math.ceil(cjk / 1.4 + other / 4)));
  expect(estimateTokens('a'.repeat(400))).toBe(100);
  expect(estimateTokens('沙'.repeat(140))).toBe(100);
});

test('V2-D07-02 computeTokenCostMicro 阶梯定价与前缀 cachedTokens 折扣精确折算', () => {
  // step-5: input 20000, output 60000, cachedInput 5000 (micro CNY / 1M tokens)
  expect(computeTokenCostMicro({ modelId: 'step-5', promptTokens: 1_000_000, completionTokens: 1_000_000 })).toBe(80_000);
  expect(computeTokenCostMicro({ modelId: 'step-5', promptTokens: 1_000_000, completionTokens: 0, cachedTokens: 600_000 })).toBe(11_000);

  // step-3.7-flash 及 step-*flash* 变体: input 5000, output 15000, cachedInput 1500
  expect(computeTokenCostMicro({ modelId: 'step-3.7-flash', promptTokens: 1_000_000, completionTokens: 1_000_000 })).toBe(20_000);
  expect(computeTokenCostMicro({ modelId: 'step-2-flash', promptTokens: 1_000_000, completionTokens: 1_000_000 })).toBe(20_000);
  expect(computeTokenCostMicro({ modelId: 'step-3.7-flash', promptTokens: 1_000_000, completionTokens: 0, cachedTokens: 500_000 })).toBe(3_250);

  // gpt-4o-mini: input 11000, output 44000, cachedInput 5500
  expect(computeTokenCostMicro({ modelId: 'gpt-4o-mini', promptTokens: 1_000_000, completionTokens: 1_000_000 })).toBe(55_000);
  expect(computeTokenCostMicro({ modelId: 'gpt-4o-mini', promptTokens: 1_000_000, completionTokens: 0, cachedTokens: 400_000 })).toBe(8_800);

  // doubao 短名与完整型号均映射到 15000 / 45000 / 4000
  expect(computeTokenCostMicro({ modelId: 'doubao', promptTokens: 1_000_000, completionTokens: 1_000_000 })).toBe(60_000);
  expect(computeTokenCostMicro({ modelId: 'doubao-seed-2-1-pro-260628', promptTokens: 1_000_000, completionTokens: 0, cachedTokens: 1_000_000 })).toBe(4_000);

  // cachedTokens 超过 promptTokens 时自动截断为 promptTokens
  expect(computeTokenCostMicro({ modelId: 'step-5', promptTokens: 100_000, completionTokens: 0, cachedTokens: 500_000 })).toBe(500);
  // 前缀缓存命中后成本显著低于无缓存成本
  const uncached = computeTokenCostMicro({ modelId: 'step-5', promptTokens: 500_000, completionTokens: 100_000, cachedTokens: 0 });
  const cached = computeTokenCostMicro({ modelId: 'step-5', promptTokens: 500_000, completionTokens: 100_000, cachedTokens: 400_000 });
  expect(cached).toBeLessThan(uncached);
  expect(uncached - cached).toBe(6_000);
});

test('V2-D07-03 computeTokenCostMicro 零成本模型恒为 0 且负值输入钳位为 0', () => {
  for (const modelId of ['semantic-cache', 'tenant-guide-engine-v2', 'safety_guardrail']) {
    expect(computeTokenCostMicro({ modelId, promptTokens: 5_000_000, completionTokens: 2_000_000, cachedTokens: 1_000_000 })).toBe(0);
  }
  expect(computeTokenCostMicro({ modelId: 'step-5', promptTokens: -500_000, completionTokens: -200_000, cachedTokens: -100 })).toBe(0);
  expect(computeTokenCostMicro({ modelId: 'step-5', promptTokens: 0, completionTokens: 0, cachedTokens: 0 })).toBe(0);
});

test('V2-D07-04 computeSavedCostMicro 对比基线节省金额准确且不为负', () => {
  // 默认 step-5 基线最小兜底：prompt >= 260, completion >= 120 => (260*20000+120*60000)/1e6 = 12.4 => 12
  expect(computeSavedCostMicro({ promptTokens: 0, completionTokens: 0, actualCostMicro: 0 })).toBe(12);

  // step-3.7-flash 对比 step-5：80000 - 20000 = 60000
  const fastCost = computeTokenCostMicro({ modelId: 'step-3.7-flash', promptTokens: 1_000_000, completionTokens: 1_000_000 });
  expect(computeSavedCostMicro({ promptTokens: 1_000_000, completionTokens: 1_000_000, actualCostMicro: fastCost })).toBe(60_000);

  // 自定义基线 doubao：60000 - 20000 = 40000
  expect(computeSavedCostMicro({
    baselineModelId: 'doubao-seed-2-1-pro-260628',
    promptTokens: 1_000_000,
    completionTokens: 1_000_000,
    actualCostMicro: fastCost,
  })).toBe(40_000);

  // 实付高于基线时节省金额钳位为 0，绝不为负
  expect(computeSavedCostMicro({ promptTokens: 1_000, completionTokens: 1_000, actualCostMicro: 999_999 })).toBe(0);
});

test('V2-D07-05 recordTurnEconomics 落库 llm_usage_details 含全量追踪与耗时字段', () => {
  resetEconomicsTables();
  // 缺少 tenantId 时安全返回 null 且不落库
  expect(recordTurnEconomics({ traceId: 'no-tenant' })).toBeNull();

  const res = recordTurnEconomics({
    tenantId: 't_yinxing',
    traceId: 'tr_d07_unit_001',
    routeTier: 'L2_FAST',
    provider: 'stepfun',
    modelId: 'step-3.7-flash',
    promptTokens: 100_000,
    completionTokens: 50_000,
    cachedTokens: 120_000, // 超出 promptTokens，应被截断为 100_000
    ttftMs: 42.36,
    totalMs: 185.74,
    cacheKey: 'chat_faq:yinxing:sofa:l0p_pub:h123',
  });
  expect(res).not.toBeNull();
  expect(res.cachedTokens).toBe(100_000);
  // (0*5000 + 100000*1500 + 50000*15000)/1e6 = 150 + 750 = 900
  expect(res.upstreamCostMicro).toBe(900);
  // step-5 baseline: (100000*20000 + 50000*60000)/1e6 = 2000 + 3000 = 5000; saved = 4100
  expect(res.savedCostMicro).toBe(4_100);

  const row = withDb((db) => db.prepare('SELECT * FROM llm_usage_details WHERE trace_id = ?').get('tr_d07_unit_001'));
  expect(row).toBeTruthy();
  expect(row.tenant_id).toBe('t_yinxing');
  expect(row.route_tier).toBe('L2_FAST');
  expect(row.provider).toBe('stepfun');
  expect(row.model_id).toBe('step-3.7-flash');
  expect(row.prompt_tokens).toBe(100_000);
  expect(row.completion_tokens).toBe(50_000);
  expect(row.cached_tokens).toBe(100_000);
  expect(row.upstream_cost_micro).toBe(900);
  expect(row.saved_cost_micro).toBe(4_100);
  expect(row.ttft_ms).toBe(42.4);
  expect(row.total_ms).toBe(185.7);
  expect(row.cache_key).toBe('chat_faq:yinxing:sofa:l0p_pub:h123');
  expect(row.created_at).toMatch(/^\d{4}-\d{2}-\d{2}T/);

  // 显式覆盖成本与节省字段 + 超长字符串截断
  const overrideRes = recordTurnEconomics({
    tenantId: 't_yinxing',
    traceId: 'x'.repeat(80),
    routeTier: 'L3_REASONING',
    provider: 'stepfun',
    modelId: 'step-5',
    promptTokens: 1000,
    completionTokens: 500,
    upstreamCostMicro: 321,
    savedCostMicro: 654,
    cacheKey: 'k'.repeat(250),
  });
  expect(overrideRes.upstreamCostMicro).toBe(321);
  expect(overrideRes.savedCostMicro).toBe(654);
  const ovRow = withDb((db) => db.prepare('SELECT trace_id, cache_key FROM llm_usage_details ORDER BY id DESC LIMIT 1').get());
  expect(ovRow.trace_id.length).toBe(64);
  expect(ovRow.cache_key.length).toBe(200);
});

test('V2-D07-06 同步 /chat 首轮 L1_RULE 与二轮 L0_CACHE 命中实时聚合到 GET /api/ops/token-economics', async () => {
  resetEconomicsTables();
  const question = '展厅营业时间是几点到几点';

  const r1 = await req('/api/t/yinxing/chat', {
    method: 'POST',
    headers: { 'X-Request-Id': 'tr_d07_sync_1' },
    body: { message: question },
  });
  expect(r1.status).toBe(200);
  expect(r1.json?.success).toBe(true);
  expect(r1.json.data.routeTier).toBe('L1_RULE');
  expect(r1.json.data.cacheHit).toBe(false);
  expect(r1.json.data.budgetDowngraded).toBe(false);
  expect(r1.json.data.cacheKey).toBeTruthy();

  const r2 = await req('/api/t/yinxing/chat', {
    method: 'POST',
    headers: { 'X-Request-Id': 'tr_d07_sync_2' },
    body: { message: question },
  });
  expect(r2.status).toBe(200);
  expect(r2.json?.success).toBe(true);
  expect(r2.json.data.routeTier).toBe('L0_CACHE');
  expect(r2.json.data.cacheHit).toBe(true);
  expect(r2.json.data.metrics.modelId).toBe('semantic-cache');
  expect(r2.json.data.metrics.upstreamCostMicro).toBe(0);

  const econ = await req('/api/ops/token-economics?tenantId=t_yinxing&days=30', { token: opsToken });
  expect(econ.status).toBe(200);
  const d = econ.json.data;
  expect(d.totals.totalTurns).toBe(2);
  expect(d.totals.ruleTurns).toBe(1);
  expect(d.totals.cacheHitTurns).toBe(1);
  expect(d.totals.cacheHitRate).toBe(50);
  expect(d.totals.zeroCostRate).toBe(100);
  expect(d.totals.upstreamCostMicro).toBe(0);
  expect(d.totals.savedCostMicro).toBe(24); // 2 * 12 micro CNY
  expect(d.totals.savedCostYuan).toBe(0.0024);

  const tiers = new Map(d.byTier.map((t) => [t.routeTier, t]));
  expect(tiers.get('L1_RULE')?.turns).toBe(1);
  expect(tiers.get('L0_CACHE')?.turns).toBe(1);

  const models = new Map(d.byModel.map((m) => [m.modelId, m]));
  expect(models.get('tenant-guide-engine-v2')?.turns).toBe(1);
  expect(models.get('semantic-cache')?.turns).toBe(1);
  expect(Array.isArray(d.budgets)).toBe(true);
  expect(d.budgets.length).toBe(1);
  expect(d.budgets[0].tenantId).toBe('t_yinxing');
});

test('V2-D07-07 流式 /chat/stream 采集 TTFT 且 GET /api/ops/token-economics 分位数 p50/p95/p99 精确', async () => {
  resetEconomicsTables();
  const sr = await req('/api/t/yinxing/chat/stream', {
    method: 'POST',
    headers: { 'X-Request-Id': 'tr_d07_stream_1' },
    body: { message: '门店地址在哪里怎么停车' },
  });
  expect(sr.status).toBe(200);
  const events = parseSseEvents(sr.text);
  const doneEv = events.find((e) => e.type === 'done');
  expect(doneEv).toBeTruthy();
  expect(typeof doneEv.metrics.ttftMs).toBe('number');
  expect(doneEv.metrics.ttftMs).toBeGreaterThanOrEqual(0);
  expect(doneEv.metrics.totalMs).toBeGreaterThanOrEqual(doneEv.metrics.ttftMs);

  const row = withDb((db) => db.prepare('SELECT ttft_ms, total_ms, route_tier FROM llm_usage_details WHERE trace_id = ?').get('tr_d07_stream_1'));
  expect(row).toBeTruthy();
  expect(row.ttft_ms).toBe(doneEv.metrics.ttftMs);
  expect(row.total_ms).toBe(doneEv.metrics.totalMs);

  // 注入 1..100ms 共 100 个已知 TTFT 样本校验分位公式（nearest-rank ceil(p/100 * n)）
  resetEconomicsTables();
  for (let ms = 1; ms <= 100; ms += 1) {
    recordTurnEconomics({
      tenantId: 't_yinxing',
      traceId: `tr_pct_${ms}`,
      routeTier: 'L1_RULE',
      modelId: 'tenant-guide-engine-v2',
      ttftMs: ms,
      totalMs: ms + 10,
    });
  }
  const econ = await req('/api/ops/token-economics?tenantId=t_yinxing&days=30', { token: opsToken });
  expect(econ.status).toBe(200);
  expect(econ.json.data.ttft).toEqual({
    p50Ms: 50,
    p95Ms: 95,
    p99Ms: 99,
    samples: 100,
  });

  // 回归校验：超过 1000 条样本时应取最近 1000 条（保留最新长尾延迟，而非只取最快 1000 条）
  resetEconomicsTables();
  const olderIso = new Date(Date.now() - 3600 * 1000).toISOString();
  const newerIso = new Date().toISOString();
  withDb((db) => {
    const ins = db.prepare(`
      INSERT INTO llm_usage_details (
        tenant_id, trace_id, route_tier, provider, model_id,
        prompt_tokens, completion_tokens, cached_tokens,
        upstream_cost_micro, saved_cost_micro, ttft_ms, total_ms, cache_key, created_at
      ) VALUES ('t_yinxing', ?, 'L1_RULE', 'tenant_guide_engine', 'tenant-guide-engine-v2', 0, 0, 0, 0, 12, ?, ?, '', ?)
    `);
    for (let i = 0; i < 1000; i += 1) ins.run(`tr_old_${i}`, 2, 5, olderIso);
    for (let i = 0; i < 60; i += 1) ins.run(`tr_new_${i}`, 500, 600, newerIso);
  });
  const tail = await req('/api/ops/token-economics?tenantId=t_yinxing&days=30', { token: opsToken });
  expect(tail.status).toBe(200);
  expect(tail.json.data.ttft.samples).toBe(1000);
  expect(tail.json.data.ttft.p95Ms).toBe(500);
  expect(tail.json.data.ttft.p99Ms).toBe(500);
});

test('V2-D07-08 CPL 单线索 AI 成本计算（0 线索为 0，有线索按成本/线索精确折算）', async () => {
  resetEconomicsTables();
  withDb((db) => db.prepare('DELETE FROM leads_appointments WHERE tenant_id = ?').run('t_longjiang_muye'));

  recordTurnEconomics({
    tenantId: 't_longjiang_muye',
    traceId: 'tr_cpl_1',
    routeTier: 'L3_REASONING',
    provider: 'stepfun',
    modelId: 'step-5',
    promptTokens: 1_000_000,
    completionTokens: 1_000_000, // 80,000 micro = ¥8.00
  });

  const before = await req('/api/ops/token-economics?tenantId=t_longjiang_muye&days=30', { token: opsToken });
  expect(before.status).toBe(200);
  expect(before.json.data.totals.upstreamCostYuan).toBe(8);
  expect(before.json.data.totals.totalLeads).toBe(0);
  expect(before.json.data.totals.cplYuan).toBe(0);

  insertLeadRow({ id: 'lead_d07_1', tenantId: 't_longjiang_muye', name: '王先生' });
  insertLeadRow({ id: 'lead_d07_2', tenantId: 't_longjiang_muye', name: '李女士' });

  const after = await req('/api/ops/token-economics?tenantId=t_longjiang_muye&days=30', { token: opsToken });
  expect(after.status).toBe(200);
  expect(after.json.data.totals.totalLeads).toBe(2);
  expect(after.json.data.totals.cplYuan).toBe(4); // ¥8.00 / 2 leads

  // 清理测试线索避免污染其他统计
  withDb((db) => db.prepare("DELETE FROM leads_appointments WHERE id IN ('lead_d07_1', 'lead_d07_2')").run());
});

test('V2-D07-09 租户 Token 预算水位三态跃迁（ok → warning@80% → exceeded@100%）', () => {
  resetEconomicsTables();
  upsertTenantBudget('t_yinxing', {
    monthlyTokenLimit: 1000,
    monthlyCostLimitMicro: 5_000_000,
    alertPct: 80,
    downgradeOnExceed: true,
  });

  // 0 / 1000 => ok
  let b = getTenantBudget('t_yinxing');
  expect(b.status).toBe('ok');
  expect(b.tokenUsagePct).toBe(0);

  // 799 / 1000 = 79.9% => ok
  recordTurnEconomics({ tenantId: 't_yinxing', routeTier: 'L2_FAST', modelId: 'step-3.7-flash', promptTokens: 500, completionTokens: 299 });
  b = getTenantBudget('t_yinxing');
  expect(b.usedTokens).toBe(799);
  expect(b.tokenUsagePct).toBe(79.9);
  expect(b.status).toBe('ok');

  // +1 => 800 / 1000 = 80.0% => warning
  recordTurnEconomics({ tenantId: 't_yinxing', routeTier: 'L2_FAST', modelId: 'step-3.7-flash', promptTokens: 1, completionTokens: 0 });
  b = getTenantBudget('t_yinxing');
  expect(b.usedTokens).toBe(800);
  expect(b.tokenUsagePct).toBe(80);
  expect(b.status).toBe('warning');

  // +200 => 1000 / 1000 = 100% => exceeded
  recordTurnEconomics({ tenantId: 't_yinxing', routeTier: 'L2_FAST', modelId: 'step-3.7-flash', promptTokens: 150, completionTokens: 50 });
  b = getTenantBudget('t_yinxing');
  expect(b.usedTokens).toBe(1000);
  expect(b.tokenUsagePct).toBe(100);
  expect(b.status).toBe('exceeded');
});

test('V2-D07-10 租户成本预算水位（monthlyCostLimitYuan）与自定义 alertPct 精确跃迁', () => {
  resetEconomicsTables();
  upsertTenantBudget('t_yinxing', {
    monthlyTokenLimit: 50_000_000,
    monthlyCostLimitYuan: 10, // 100,000 micro CNY
    alertPct: 70,
    downgradeOnExceed: true,
  });

  let b = getTenantBudget('t_yinxing');
  expect(b.monthlyCostLimitMicro).toBe(100_000);
  expect(b.monthlyCostLimitYuan).toBe(10);
  expect(b.alertPct).toBe(70);
  expect(b.status).toBe('ok');

  // 70,000 micro = ¥7.00 (70%) => warning
  recordTurnEconomics({ tenantId: 't_yinxing', routeTier: 'L3_REASONING', modelId: 'step-5', promptTokens: 100, completionTokens: 100, upstreamCostMicro: 70_000 });
  b = getTenantBudget('t_yinxing');
  expect(b.costUsagePct).toBe(70);
  expect(b.usedCostYuan).toBe(7);
  expect(b.status).toBe('warning');

  // +30,000 micro => ¥10.00 (100%) => exceeded
  recordTurnEconomics({ tenantId: 't_yinxing', routeTier: 'L3_REASONING', modelId: 'step-5', promptTokens: 100, completionTokens: 100, upstreamCostMicro: 30_000 });
  b = getTenantBudget('t_yinxing');
  expect(b.costUsagePct).toBe(100);
  expect(b.usedCostYuan).toBe(10);
  expect(b.status).toBe('exceeded');
});

test('V2-D07-11 PUT /api/ops/tenants/:id/budget 更新预算（ID/slug）并写入脱敏 audit_logs', async () => {
  resetEconomicsTables();
  const r1 = await req('/api/ops/tenants/t_yinxing/budget', {
    method: 'PUT',
    token: opsToken,
    headers: { 'X-Request-Id': 'tr_budget_upd_1' },
    body: {
      monthlyTokenLimit: 250_000,
      monthlyCostLimitYuan: 120.5,
      alertPct: 75,
      downgradeOnExceed: false,
    },
  });
  expect(r1.status).toBe(200);
  expect(r1.json?.success).toBe(true);
  expect(r1.json.data.tenant.id).toBe('t_yinxing');
  expect(r1.json.data.budget.monthlyTokenLimit).toBe(250_000);
  expect(r1.json.data.budget.monthlyCostLimitMicro).toBe(1_205_000);
  expect(r1.json.data.budget.monthlyCostLimitYuan).toBe(120.5);
  expect(r1.json.data.budget.alertPct).toBe(75);
  expect(r1.json.data.budget.downgradeOnExceed).toBe(false);

  // 通过 slug 局部更新（未传字段应保留原值）
  const r2 = await req('/api/ops/tenants/yinxing/budget', {
    method: 'PUT',
    token: opsToken,
    headers: { 'X-Request-Id': 'tr_budget_upd_2' },
    body: { alertPct: 85, downgradeOnExceed: true },
  });
  expect(r2.status).toBe(200);
  expect(r2.json.data.budget.monthlyTokenLimit).toBe(250_000);
  expect(r2.json.data.budget.monthlyCostLimitMicro).toBe(1_205_000);
  expect(r2.json.data.budget.alertPct).toBe(85);
  expect(r2.json.data.budget.downgradeOnExceed).toBe(true);

  const logs = withDb((db) => db.prepare(`
    SELECT * FROM audit_logs
    WHERE action = 'ops.tenant.budget_update' AND tenant_id = 't_yinxing'
    ORDER BY created_at DESC LIMIT 5
  `).all());
  expect(logs.length).toBeGreaterThanOrEqual(2);
  const latest = logs[0];
  expect(latest.target_type).toBe('tenant_token_budget');
  expect(latest.target_id).toBe('t_yinxing');
  expect(latest.actor_role).toBe('ops_admin');
  expect(latest.actor_phone_masked).not.toBe(OPS_PHONE); // 手机号必须脱敏
  expect(latest.actor_phone_masked).toContain('****');
  expect(latest.trace_id).toBe('tr_budget_upd_2');
  const diff = JSON.parse(latest.diff_json);
  expect(diff).toEqual({
    monthlyTokenLimit: 250_000,
    monthlyCostLimitMicro: 1_205_000,
    alertPct: 85,
    downgradeOnExceed: true,
  });
});

test('V2-D07-12 预算超限自动降级（同步 /chat）：极低预算超限后零中断返回 budgetDowngraded=true 且不走付费 LLM', async () => {
  resetEconomicsTables();
  const put = await req('/api/ops/tenants/t_yinxing/budget', {
    method: 'PUT',
    token: opsToken,
    body: { monthlyTokenLimit: 50, monthlyCostLimitYuan: 1, alertPct: 80, downgradeOnExceed: true },
  });
  expect(put.status).toBe(200);

  // 写入超限用量 120 tokens > 50
  recordTurnEconomics({
    tenantId: 't_yinxing',
    traceId: 'tr_over_seed_sync',
    routeTier: 'L2_FAST',
    modelId: 'step-3.7-flash',
    promptTokens: 80,
    completionTokens: 40,
  });
  expect(getTenantBudget('t_yinxing').status).toBe('exceeded');

  const chat = await req('/api/t/yinxing/chat', {
    method: 'POST',
    headers: { 'X-Request-Id': 'tr_downgrade_sync' },
    body: { message: '推荐一款适合小户型的布艺沙发' },
  });
  expect(chat.status).toBe(200);
  expect(chat.json?.success).toBe(true);
  expect(chat.json.data.reply.length).toBeGreaterThan(5);
  expect(chat.json.data.budgetDowngraded).toBe(true);
  expect(['L0_CACHE', 'L1_RULE']).toContain(chat.json.data.routeTier);
  expect(['L2_FAST', 'L3_REASONING']).not.toContain(chat.json.data.routeTier);
  expect(chat.json.data.metrics.upstreamCostMicro).toBe(0);
});

test('V2-D07-13 预算超限自动降级（流式 /chat/stream）：复杂全屋问句降级 L1_RULE 零中断流式输出', async () => {
  resetEconomicsTables();
  const put = await req('/api/ops/tenants/t_yinxing/budget', {
    method: 'PUT',
    token: opsToken,
    body: { monthlyTokenLimit: 500_000, monthlyCostLimitMicro: 100, alertPct: 80, downgradeOnExceed: true },
  });
  expect(put.status).toBe(200);

  // 成本超限：200 micro > 100 micro
  recordTurnEconomics({
    tenantId: 't_yinxing',
    traceId: 'tr_over_seed_stream',
    routeTier: 'L3_REASONING',
    modelId: 'step-5',
    promptTokens: 500,
    completionTokens: 200,
    upstreamCostMicro: 200,
  });
  expect(getTenantBudget('t_yinxing').status).toBe('exceeded');

  // 复杂全屋多约束问句（有模型时本应走 L3_REASONING）
  const sr = await req('/api/t/yinxing/chat/stream', {
    method: 'POST',
    headers: { 'X-Request-Id': 'tr_downgrade_stream' },
    body: { message: '帮我规划三居室全屋客厅卧室餐厅沙发搭配方案，预算30000元还要非标定制尺寸' },
  });
  expect(sr.status).toBe(200);
  const events = parseSseEvents(sr.text);
  const statusEv = events.find((e) => e.type === 'status');
  const deltas = events.filter((e) => e.type === 'delta');
  const doneEv = events.find((e) => e.type === 'done');

  expect(statusEv?.routeTier).toBe('L1_RULE');
  expect(deltas.length).toBeGreaterThanOrEqual(1);
  expect(doneEv).toBeTruthy();
  expect(doneEv.reply.length).toBeGreaterThan(5);
  expect(doneEv.metrics.budgetDowngraded).toBe(true);
  expect(['L0_CACHE', 'L1_RULE']).toContain(doneEv.metrics.routeTier);
  expect(doneEv.metrics.upstreamCostMicro).toBe(0);
});

test('V2-D07-14 关闭 downgradeOnExceed 时超限租户不再强制降级（路由保持付费层）', () => {
  const downgraded = routeChatTurn({
    message: '三居室全屋客厅卧室搭配方案预算3万元',
    tenant: { slug: 'yinxing' },
    budgetStatus: { status: 'exceeded', downgradeOnExceed: true },
    realLlmAvailable: true,
  });
  expect(downgraded.budgetDowngraded).toBe(true);
  expect(downgraded.tier).toBe('L1_RULE');
  expect(downgraded.reason).toBe('BUDGET_EXCEEDED_DOWNGRADE');

  const kept = routeChatTurn({
    message: '三居室全屋客厅卧室搭配方案预算3万元',
    tenant: { slug: 'yinxing' },
    budgetStatus: { status: 'exceeded', downgradeOnExceed: false },
    realLlmAvailable: true,
  });
  expect(kept.budgetDowngraded).toBe(false);
  expect(kept.tier).toBe('L3_REASONING');

  const fastKept = routeChatTurn({
    message: '这款真皮沙发透气性怎么样',
    tenant: { slug: 'yinxing' },
    budgetStatus: { status: 'exceeded', downgradeOnExceed: false },
    realLlmAvailable: true,
  });
  expect(fastKept.budgetDowngraded).toBe(false);
  expect(fastKept.tier).toBe('L2_FAST');
});

test('V2-D07-15 GET /api/ops/token-economics 按 tenantId 过滤严格隔离（多租户零串扰）', async () => {
  resetEconomicsTables();
  recordTurnEconomics({
    tenantId: 't_yinxing',
    traceId: 'tr_iso_yx',
    routeTier: 'L2_FAST',
    modelId: 'step-3.7-flash',
    promptTokens: 1000,
    completionTokens: 500,
    ttftMs: 25,
  });
  recordTurnEconomics({
    tenantId: 't_longjiang_muye',
    traceId: 'tr_iso_lj',
    routeTier: 'L3_REASONING',
    modelId: 'step-5',
    promptTokens: 200_000,
    completionTokens: 100_000,
    ttftMs: 320,
  });
  recordTurnEconomics({
    tenantId: 't_longjiang_muye',
    traceId: 'tr_iso_lj_2',
    routeTier: 'L0_CACHE',
    modelId: 'semantic-cache',
    ttftMs: 8,
  });

  const yx = await req('/api/ops/token-economics?tenantId=t_yinxing&days=30', { token: opsToken });
  expect(yx.status).toBe(200);
  expect(yx.json.data.totals.totalTurns).toBe(1);
  expect(yx.json.data.totals.totalTokens).toBe(1500);
  expect(yx.json.data.ttft.p50Ms).toBe(25);
  expect(yx.json.data.budgets.map((b) => b.tenantId)).toEqual(['t_yinxing']);

  const lj = await req('/api/ops/token-economics?tenantId=t_longjiang_muye&days=30', { token: opsToken });
  expect(lj.status).toBe(200);
  expect(lj.json.data.totals.totalTurns).toBe(2);
  expect(lj.json.data.totals.cacheHitTurns).toBe(1);
  expect(lj.json.data.totals.totalTokens).toBe(300_000);
  expect(lj.json.data.totals.upstreamCostMicro).toBe(10_000); // (200k*20k + 100k*60k)/1e6
  expect(lj.json.data.budgets.map((b) => b.tenantId)).toEqual(['t_longjiang_muye']);

  const all = await req('/api/ops/token-economics?days=30', { token: opsToken });
  expect(all.status).toBe(200);
  expect(all.json.data.totals.totalTurns).toBe(3);
  expect(all.json.data.budgets.length).toBe(3);
});

test('V2-D07-16 鉴权与异常守卫（未登录/跨作用域 401、只读审计员 403、不存在租户 404）', async () => {
  // 未登录
  expect((await req('/api/ops/token-economics')).status).toBe(401);
  expect((await req('/api/ops/tenants/t_yinxing/budget', { method: 'PUT', body: { monthlyTokenLimit: 100 } })).status).toBe(401);
  // 伪造/无效 token
  expect((await req('/api/ops/token-economics', { token: 'invalid-ops-token' })).status).toBe(401);

  // 不存在的租户更新预算返回 404
  const notFound = await req('/api/ops/tenants/no_such_tenant_999/budget', {
    method: 'PUT',
    token: opsToken,
    body: { monthlyTokenLimit: 10_000 },
  });
  expect(notFound.status).toBe(404);
  expect(notFound.json?.success).toBe(false);

  // 查询不存在租户严格返回 404，不泄露其他租户数据
  const ghost = await req('/api/ops/token-economics?tenantId=no_such_tenant_999', { token: opsToken });
  expect(ghost.status).toBe(404);
  expect(ghost.json?.success).toBe(false);

  // 只读审计员（is_platform_admin = 2）可读取大盘，但无权修改预算（403）
  const pwHash = hashPassword(AUDITOR_PASSWORD);
  withDb((db) => {
    db.prepare(`
      INSERT OR REPLACE INTO users (id, phone, password_hash, nickname, is_platform_admin, status, created_at)
      VALUES ('u_ops_auditor_d07', ?, ?, 'D07 审计员', 2, 'active', ?)
    `).run(AUDITOR_PHONE, pwHash, new Date().toISOString());
  });
  // 跨作用域守卫：即使持有有效 userId 的 studio 作用域令牌，也不能访问 /api/ops/*
  const studioSession = createSession({
    userId: 'u_ops_auditor_d07',
    tenantId: 't_yinxing',
    scope: 'studio',
    ttlHours: 1,
  });
  expect((await req('/api/ops/token-economics', { token: studioSession.token })).status).toBe(401);
  expect((await req('/api/ops/token-economics', { cookie: `pf_cust_session=${studioSession.token}` })).status).toBe(401);
  const audLogin = await req('/api/ops/login', {
    method: 'POST',
    body: { phone: AUDITOR_PHONE, password: AUDITOR_PASSWORD },
  });
  expect(audLogin.status).toBe(200);
  expect(audLogin.json.data.user.opsRole).toBe('ops_auditor');
  const audToken = audLogin.json.data.token;

  expect((await req('/api/ops/token-economics', { token: audToken })).status).toBe(200);
  const forbidden = await req('/api/ops/tenants/t_yinxing/budget', {
    method: 'PUT',
    token: audToken,
    body: { monthlyTokenLimit: 10_000 },
  });
  expect(forbidden.status).toBe(403);
  expect(forbidden.json?.success).toBe(false);
});

test('V2-D07-17 时间窗口 days 过滤排除过期明细且 pricingTable 与定价常量一致', () => {
  resetEconomicsTables();
  const nowIso = new Date().toISOString();
  const oldIso = new Date(Date.now() - 10 * 86400 * 1000).toISOString();

  withDb((db) => {
    db.prepare(`
      INSERT INTO llm_usage_details (
        tenant_id, trace_id, route_tier, provider, model_id,
        prompt_tokens, completion_tokens, cached_tokens,
        upstream_cost_micro, saved_cost_micro, ttft_ms, total_ms, cache_key, created_at
      ) VALUES (?, ?, 'L2_FAST', 'stepfun', 'step-3.7-flash', 1000, 500, 0, 13, 20, 40, 120, '', ?)
    `).run('t_yinxing', 'tr_win_recent', nowIso);

    db.prepare(`
      INSERT INTO llm_usage_details (
        tenant_id, trace_id, route_tier, provider, model_id,
        prompt_tokens, completion_tokens, cached_tokens,
        upstream_cost_micro, saved_cost_micro, ttft_ms, total_ms, cache_key, created_at
      ) VALUES (?, ?, 'L3_REASONING', 'stepfun', 'step-5', 50000, 20000, 0, 2200, 0, 280, 650, '', ?)
    `).run('t_yinxing', 'tr_win_old', oldIso);
  });

  const s7 = getTokenEconomicsSummary({ tenantId: 't_yinxing', days: 7 });
  expect(s7.windowDays).toBe(7);
  expect(s7.totals.totalTurns).toBe(1);
  expect(s7.totals.upstreamCostMicro).toBe(13);

  const s30 = getTokenEconomicsSummary({ tenantId: 't_yinxing', days: 30 });
  expect(s30.windowDays).toBe(30);
  expect(s30.totals.totalTurns).toBe(2);
  expect(s30.totals.upstreamCostMicro).toBe(2213);
  expect(s30.pricingTable).toEqual(MODEL_PRICING_MICRO_PER_1M);
});

test('V2-D07-18 ops 财务 overview 与 usage_ledger / llm_usage_details / quota_chat_used 三方对账自洽', async () => {
  resetEconomicsTables();
  withDb((db) => db.exec("DELETE FROM usage_ledger WHERE event_type = 'chat_turn'"));
  const beforeSub = withDb((db) => db.prepare('SELECT quota_chat_used FROM subscriptions WHERE tenant_id = ?').get('t_yinxing'));

  // 真实触发 2 轮对话（1 轮规则直出 + 1 轮语义缓存）
  expect((await req('/api/t/yinxing/chat', { method: 'POST', body: { message: '退换货质保政策怎么算' } })).status).toBe(200);
  expect((await req('/api/t/yinxing/chat/stream', { method: 'POST', body: { message: '预约到店怎么报名' } })).status).toBe(200);

  // 追加一笔对账一致的付费 LLM 流水，校验 micro CNY -> Yuan 与毛利/毛利率
  recordTurnEconomics({
    tenantId: 't_yinxing',
    traceId: 'tr_reconcile_paid',
    routeTier: 'L3_REASONING',
    provider: 'stepfun',
    modelId: 'step-5',
    promptTokens: 500_000,
    completionTokens: 250_000,
    upstreamCostMicro: 25_000, // ¥2.50
  });
  insertLedgerRow({
    tenantId: 't_yinxing',
    eventType: 'chat_turn',
    refId: 'tr_reconcile_paid',
    provider: 'stepfun',
    modelId: 'step-5',
    costMicro: 25_000,
  });

  const ov = await req('/api/ops/overview', { token: opsToken });
  expect(ov.status).toBe(200);
  const fin = ov.json.data.financials;

  const dbCheck = withDb((db) => ({
    ledgerAllMicro: Number(db.prepare('SELECT COALESCE(SUM(upstream_cost_micro), 0) AS s FROM usage_ledger').get().s),
    ledgerChatMicro: Number(db.prepare("SELECT COALESCE(SUM(upstream_cost_micro), 0) AS s FROM usage_ledger WHERE event_type = 'chat_turn'").get().s),
    ledgerChatCnt: Number(db.prepare("SELECT COUNT(*) AS c FROM usage_ledger WHERE event_type = 'chat_turn'").get().c),
    detailsMicro: Number(db.prepare('SELECT COALESCE(SUM(upstream_cost_micro), 0) AS s FROM llm_usage_details').get().s),
    detailsCnt: Number(db.prepare('SELECT COUNT(*) AS c FROM llm_usage_details').get().c),
    afterQuotaUsed: Number(db.prepare('SELECT quota_chat_used FROM subscriptions WHERE tenant_id = ?').get('t_yinxing').quota_chat_used),
  }));

  expect(fin.totalUpstreamCostMicro).toBe(dbCheck.ledgerAllMicro);
  expect(fin.totalUpstreamCostYuan).toBe(Number((dbCheck.ledgerAllMicro / 10000).toFixed(4)));
  expect(fin.grossProfitYuan).toBe(Number((fin.totalArrYuan - fin.totalUpstreamCostYuan).toFixed(2)));
  if (fin.totalArrYuan > 0) {
    const expectedMargin = Number((((fin.totalArrYuan - fin.totalUpstreamCostYuan) / fin.totalArrYuan) * 100).toFixed(2));
    expect(fin.grossMarginPct).toBe(expectedMargin);
  }
  expect(dbCheck.ledgerChatCnt).toBe(dbCheck.detailsCnt);
  expect(dbCheck.ledgerChatMicro).toBe(dbCheck.detailsMicro);
  expect(dbCheck.afterQuotaUsed - Number(beforeSub.quota_chat_used)).toBe(2);
});

test('V2-D07-19 /ops 页面点击「Token 经济与预算」渲染 KPI、层级表与租户预算三态徽章且无 pageerror', async ({ page }) => {
  resetEconomicsTables();
  // 构造三家租户分别对应：健康 / 接近告警 / 已超限降级
  upsertTenantBudget('t_yinxing', { monthlyTokenLimit: 1000, monthlyCostLimitYuan: 100, alertPct: 80, downgradeOnExceed: true });
  recordTurnEconomics({ tenantId: 't_yinxing', routeTier: 'L1_RULE', modelId: 'tenant-guide-engine-v2', promptTokens: 100, completionTokens: 50, ttftMs: 12.5 });

  upsertTenantBudget('t_longjiang_muye', { monthlyTokenLimit: 1000, monthlyCostLimitYuan: 100, alertPct: 80, downgradeOnExceed: true });
  recordTurnEconomics({ tenantId: 't_longjiang_muye', routeTier: 'L2_FAST', modelId: 'step-3.7-flash', promptTokens: 500, completionTokens: 350, ttftMs: 85.2 });

  upsertTenantBudget('t_nankang_songhe', { monthlyTokenLimit: 1000, monthlyCostLimitYuan: 100, alertPct: 80, downgradeOnExceed: true });
  recordTurnEconomics({ tenantId: 't_nankang_songhe', routeTier: 'L0_CACHE', modelId: 'semantic-cache', promptTokens: 800, completionTokens: 300, ttftMs: 5.1 });

  const pageErrors = [];
  const badResponses = [];
  page.on('pageerror', (err) => pageErrors.push(String(err)));
  page.on('response', (res) => {
    const u = res.url();
    if (res.status() >= 500) badResponses.push(`${res.status()} ${u}`);
    if (u.includes('/ops/') && !u.includes('/api/') && res.status() >= 400) badResponses.push(`${res.status()} ${u}`);
  });

  await page.goto(`${BASE}/ops`, { waitUntil: 'domcontentloaded' });
  await page.fill('#ops-phone', OPS_PHONE);
  await page.fill('#ops-password', OPS_PASSWORD);
  await page.click('#ops-login-submit');
  await expect(page.locator('#ops-app-shell')).toBeVisible({ timeout: 15000 });

  await page.click('.nav-item[data-view="tokens"]');
  await expect(page.locator('#sec-tokens')).toBeVisible();
  await expect(page.locator('#ops-token-kpis .kpi-card')).toHaveCount(4);
  await expect(page.locator('#ops-token-kpis')).toContainText('总对话轮数 / 零成本率');
  await expect(page.locator('#ops-token-kpis')).toContainText('TTFT 首字延迟分位');
  await expect(page.locator('#ops-token-kpis')).toContainText('CPL');

  await expect(page.locator('#ops-tier-tbody tr')).toHaveCount(3);
  await expect(page.locator('#ops-tier-tbody')).toContainText('L0_CACHE');
  await expect(page.locator('#ops-tier-tbody')).toContainText('L1_RULE');
  await expect(page.locator('#ops-tier-tbody')).toContainText('L2_FAST');

  await expect(page.locator('#ops-budget-tbody tr')).toHaveCount(3);
  await expect(page.locator('#ops-budget-tbody')).toContainText('健康');
  await expect(page.locator('#ops-budget-tbody')).toContainText('接近告警');
  await expect(page.locator('#ops-budget-tbody')).toContainText('已超限降级');

  expect(badResponses).toEqual([]);
  expect(pageErrors).toEqual([]);
});

test('V2-D07-20 /ops 页面「调整上限」交互闭环更新预算、落审计日志并支持手动刷新无 pageerror', async ({ page }) => {
  resetEconomicsTables();
  upsertTenantBudget('t_yinxing', { monthlyTokenLimit: 500_000, monthlyCostLimitYuan: 500, alertPct: 80, downgradeOnExceed: true });

  const pageErrors = [];
  page.on('pageerror', (err) => pageErrors.push(String(err)));

  await page.goto(`${BASE}/ops`, { waitUntil: 'domcontentloaded' });
  await page.fill('#ops-phone', OPS_PHONE);
  await page.fill('#ops-password', OPS_PASSWORD);
  await page.click('#ops-login-submit');
  await expect(page.locator('#ops-app-shell')).toBeVisible({ timeout: 15000 });

  await page.click('.nav-item[data-view="tokens"]');
  await expect(page.locator('#sec-tokens')).toBeVisible();

  const btn = page.locator('#ops-budget-tbody button[data-budget-tenant="t_yinxing"]');
  await expect(btn).toBeVisible();
  await expect(btn).toHaveAttribute('data-budget-limit', '500000');

  const putPromise = page.waitForResponse((res) => (
    res.url().includes('/api/ops/tenants/t_yinxing/budget') && res.request().method() === 'PUT'
  ));
  await btn.click();
  await expect(page.locator('#ops-modal')).toBeVisible();
  await expect(page.locator('#ops-modal')).toContainText('500000');
  await expect(page.locator('#ops-modal')).toContainText('700000');
  await page.click('#ops-modal-confirm');

  const putRes = await putPromise;
  expect(putRes.status()).toBe(200);
  await expect(btn).toHaveAttribute('data-budget-limit', '700000');
  await expect(page.locator('#ops-budget-tbody')).toContainText('700000');

  // 确认手动刷新按钮请求 200 且数据持久化
  const refreshPromise = page.waitForResponse((res) => res.url().includes('/api/ops/token-economics'));
  await page.click('#ops-tokens-refresh');
  expect((await refreshPromise).status()).toBe(200);
  await expect(btn).toHaveAttribute('data-budget-limit', '700000');

  const audit = withDb((db) => db.prepare(`
    SELECT action, diff_json FROM audit_logs
    WHERE action = 'ops.tenant.budget_update' AND tenant_id = 't_yinxing'
    ORDER BY created_at DESC LIMIT 1
  `).get());
  expect(audit?.action).toBe('ops.tenant.budget_update');
  expect(JSON.parse(audit.diff_json).monthlyTokenLimit).toBe(700_000);
  expect(pageErrors).toEqual([]);
});
