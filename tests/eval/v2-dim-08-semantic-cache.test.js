// V2-D08 · 语义化缓存命名与一致性治理（20 条）
// 端口 3577 + 独立临时 SQLite；离线确定性（CHAT_GUIDE_FAKE_MODEL=1、清空所有外部 key）。
import { test, expect } from '@playwright/test';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { assertPortFree } from './helpers/assert-port-free.mjs';
import {
  CACHE_NAMESPACE,
  VALID_CACHE_DOMAINS,
  SEMANTIC_CACHE_DESCRIPTORS,
  normalizeQueryForCache,
  shortHash12,
  buildSemanticCacheKey,
  isValidSemanticCacheKey,
  parseSemanticCacheKey,
} from '../../src/platform/services/semantic-cache.js';
import {
  buildChatCacheKey,
  buildPromptPrefixKey,
} from '../../src/platform/services/model-router.js';
import { ModelCacheManager } from '../../src/axing/js/edge-ai/model-cache-manager.js';
import { FABRIC_TEXTURE_CACHE_NAME } from '../../src/axing/js/furniture.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..', '..');
const PORT = 3577;
const BASE = `http://127.0.0.1:${PORT}`;
const DB_PATH = path.join(os.tmpdir(), `yxjia-v2-dim08-${Date.now()}-${process.pid}.sqlite`);

const YINXING_SLUG = 'yinxing';
const YINXING_ID = 't_yinxing';
const YINXING_PHONE = '13359140982';
const MUYE_SLUG = 'longjiang-muye';
const MUYE_ID = 't_longjiang_muye';
const STUDIO_PASS = '123456';
const OPS_PHONE = '13800000001';
const OPS_PASS = 'ops123456';

const FULL_KEY_RE = /^yxjia:v2:(chat_faq|catalog|prompt_prefix|tryon|model_weights|textures):([a-z0-9][a-z0-9_-]{0,47}):([a-z0-9][a-z0-9_-]{0,47}):([a-z0-9][a-z0-9_-]{0,47}):([a-z]{1,4}_[a-f0-9]{12})$/;
const DOMAIN_PREFIX = {
  chat_faq: 'q',
  catalog: 'c',
  prompt_prefix: 'p',
  tryon: 'rm',
  model_weights: 'mw',
  textures: 'tx',
};

let serverProc = null;
const serverLogs = [];
let sqliteMod = null;
let cacheMod = null;

// 跨用例复用的确定性状态
let tryonSampleProduct = null;
let firstTryonCacheKey = '';
let firstTryonAnonId = 'anon_v2d08_tryon';
let yinxingToken = '';
let opsToken = '';
let lifecycleProductId = '';

test.setTimeout(45000);

function sha256Hex(input) {
  return crypto.createHash('sha256').update(String(input)).digest('hex');
}

function withDb(fn) {
  const db = new DatabaseSync(DB_PATH);
  db.exec('PRAGMA busy_timeout = 5000;');
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

async function waitForServer(timeoutMs = 25000) {
  const started = Date.now();
  for (;;) {
    if (serverProc && serverProc.exitCode !== null) {
      throw new Error(`服务提前退出 exit=${serverProc.exitCode}\n${serverLogs.slice(-20).join('')}`);
    }
    try {
      const r = await fetch(`${BASE}/api/products`, { signal: AbortSignal.timeout(1000) });
      if (r.status === 200) return;
    } catch { /* 等待启动 */ }
    if (Date.now() - started > timeoutMs) {
      throw new Error(`服务启动超时\n${serverLogs.slice(-20).join('')}`);
    }
    await new Promise((r) => setTimeout(r, 200));
  }
}

function stopServer() {
  return new Promise((resolve) => {
    if (!serverProc || serverProc.exitCode !== null) return resolve();
    const timer = setTimeout(() => {
      try { serverProc.kill('SIGKILL'); } catch { /* ignore */ }
      resolve();
    }, 3000);
    serverProc.once('exit', () => { clearTimeout(timer); resolve(); });
    try { serverProc.kill('SIGTERM'); } catch { /* ignore */ }
  });
}

async function api(pathname, { method = 'GET', token = '', body, headers = {} } = {}) {
  const h = { ...headers };
  if (token) h.Authorization = `Bearer ${token}`;
  let payload;
  if (body !== undefined) {
    h['Content-Type'] = 'application/json';
    payload = typeof body === 'string' ? body : JSON.stringify(body);
  }
  const res = await fetch(`${BASE}${pathname}`, { method, headers: h, body: payload });
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { /* 非 JSON */ }
  return { status: res.status, headers: res.headers, text, json };
}

function parseSseEvents(rawText) {
  const events = [];
  for (const block of String(rawText || '').split(/\n\n+/)) {
    const line = block.split('\n').find((l) => l.startsWith('data:'));
    if (!line) continue;
    const jsonText = line.slice(5).trim();
    if (!jsonText || jsonText === '[DONE]') continue;
    try { events.push(JSON.parse(jsonText)); } catch { /* 忽略非 JSON */ }
  }
  return events;
}

async function ensureYinxingToken() {
  if (yinxingToken) return yinxingToken;
  const r = await api('/api/studio/login', {
    method: 'POST',
    body: { phone: YINXING_PHONE, password: STUDIO_PASS },
  });
  expect(r.status).toBe(200);
  yinxingToken = r.json?.data?.token || '';
  expect(yinxingToken).toBeTruthy();
  return yinxingToken;
}

async function ensureOpsToken() {
  if (opsToken) return opsToken;
  const r = await api('/api/ops/login', {
    method: 'POST',
    body: { phone: OPS_PHONE, password: OPS_PASS },
  });
  expect(r.status).toBe(200);
  opsToken = r.json?.data?.token || '';
  expect(opsToken).toBeTruthy();
  return opsToken;
}

async function getFirstPublicProduct(slug = YINXING_SLUG) {
  const r = await api(`/api/t/${slug}/products?limit=5`);
  expect(r.status).toBe(200);
  const items = r.json?.data?.products || [];
  expect(items.length).toBeGreaterThan(0);
  return items[0];
}

async function pollTryonDone(slug, jobId, timeoutMs = 15000) {
  const started = Date.now();
  for (;;) {
    const r = await api(`/api/t/${slug}/tryon/jobs/${encodeURIComponent(jobId)}`);
    expect(r.status).toBe(200);
    const job = r.json?.data?.job;
    if (job && (job.status === 'completed' || job.status === 'failed')) {
      return job;
    }
    if (Date.now() - started > timeoutMs) {
      throw new Error(`试摆任务轮询超时: ${jobId}, last=${JSON.stringify(job)}`);
    }
    await new Promise((r) => setTimeout(r, 150));
  }
}

async function warmTenantCatalogAndFaq(slug, faqMessage) {
  const cat = await api(`/api/t/${slug}/products?category=sofa&limit=6`);
  expect(cat.status).toBe(200);
  const chat = await api(`/api/t/${slug}/chat`, {
    method: 'POST',
    body: { message: faqMessage },
  });
  expect(chat.status).toBe(200);
  return {
    catalogKey: cat.json?.data?.cacheKey || '',
    chatKey: chat.json?.data?.cacheKey || '',
  };
}

function walkSourceFiles(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (['node_modules', 'vendor'].includes(entry.name)) continue;
      walkSourceFiles(full, out);
    } else if (/\.(js|mjs|cjs)$/.test(entry.name) && !entry.name.endsWith('.min.js')) {
      out.push(full);
    }
  }
  return out;
}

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
  delete env.NODE_ENV;

  serverProc = spawn('node', ['src/server.js'], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
  serverProc.stdout.on('data', (d) => serverLogs.push(String(d)));
  serverProc.stderr.on('data', (d) => serverLogs.push(String(d)));
  await waitForServer();

  // 等待子进程完成 SQLite 初始化与种子写入后，再将测试进程连接到同一临时 WAL 数据库
  process.env.PLATFORM_DB_PATH = DB_PATH;
  sqliteMod = await import('../../src/platform/db/sqlite.js');
  cacheMod = await import('../../src/platform/services/semantic-cache.js');
});

test.afterAll(async () => {
  try { sqliteMod?.closeDb?.(); } catch { /* ignore */ }
  await stopServer();
  for (const suffix of ['', '-shm', '-wal']) {
    try { fs.rmSync(DB_PATH + suffix, { force: true }); } catch { /* ignore */ }
  }
});

// ---------------------------------------------------------------------------
// 1–3：语义化缓存键规范、盲哈希拒绝与拆解
// ---------------------------------------------------------------------------

test('V2-D08-01 六域 buildSemanticCacheKey 严格满足语义命名规范与注册表完整', async () => {
  expect(CACHE_NAMESPACE).toBe('yxjia:v2');
  expect(VALID_CACHE_DOMAINS).toEqual([
    'chat_faq',
    'catalog',
    'prompt_prefix',
    'tryon',
    'model_weights',
    'textures',
  ]);

  for (const domain of VALID_CACHE_DOMAINS) {
    const key = buildSemanticCacheKey({
      domain,
      tenantSlug: domain === 'textures' ? 'Global Tenant!' : 'YinXing',
      entity: `Prod/Sofa_${domain}`,
      variant: 'std_v2#vip',
      discriminator: `disc_${domain}`,
    });
    expect(key).toMatch(FULL_KEY_RE);
    expect(isValidSemanticCacheKey(key)).toBe(true);
    expect(key.startsWith(`yxjia:v2:${domain}:`)).toBe(true);
    const digest = key.split(':')[6];
    expect(digest).toMatch(new RegExp(`^${DOMAIN_PREFIX[domain]}_[a-f0-9]{12}$`));
  }

  // 非法域安全回落到 chat_faq，且依然符合语义规范
  const fallbackKey = buildSemanticCacheKey({
    domain: 'invalid_domain',
    tenantSlug: 'yinxing',
    entity: 'sofa',
    variant: 'pub',
    discriminator: 'hello',
  });
  expect(fallbackKey.startsWith('yxjia:v2:chat_faq:yinxing:sofa:pub:q_')).toBe(true);
  expect(isValidSemanticCacheKey(fallbackKey)).toBe(true);

  // 全局注册表必须完整覆盖 6 大域
  const descDomains = SEMANTIC_CACHE_DESCRIPTORS.map((d) => d.domain);
  expect(descDomains).toEqual(VALID_CACHE_DOMAINS);
  for (const d of SEMANTIC_CACHE_DESCRIPTORS) {
    expect(d.keyPattern.length).toBeGreaterThan(5);
    expect(d.owner.length).toBeGreaterThan(3);
    expect(d.description.length).toBeGreaterThan(5);
  }
});

test('V2-D08-02 isValidSemanticCacheKey 拒绝纯 64 位 SHA-256 盲哈希与非法前缀并阻断读写', async () => {
  const blindLower = sha256Hex('yinxing|room|sofa|default|standard');
  const blindUpper = blindLower.toUpperCase();
  expect(blindLower).toMatch(/^[a-f0-9]{64}$/);

  const invalidKeys = [
    blindLower,
    blindUpper,
    '',
    '   ',
    null,
    undefined,
    12345,
    {},
    `yxjia:v1:tryon:yinxing:sofa:std:rm_${shortHash12('a')}`,
    `yxjia:v2:unknown:yinxing:sofa:std:k_${shortHash12('a')}`,
    `yxjia:v2:chat_faq:YINXING:sofa:pub:q_${shortHash12('a')}`,
    `yxjia:v2:chat_faq:yinxing:sofa:pub:q_${shortHash12('a').slice(0, 11)}`,
    `yxjia:v2:chat_faq:yinxing:sofa:pub:q_${shortHash12('a')}f`,
    'yxjia:v2:chat_faq:yinxing:sofa:onlysix',
    `yxjia:v2:chat_faq:yinxing:sofa:pub:q_${shortHash12('a')} `,
    `legacy_${blindLower.slice(0, 16)}`,
  ];

  for (const bad of invalidKeys) {
    expect(isValidSemanticCacheKey(bad)).toBe(false);
    expect(parseSemanticCacheKey(bad)).toBeNull();
  }

  expect(cacheMod.getSemanticCache(blindLower, { tenantId: YINXING_ID })).toEqual({
    hit: false,
    value: null,
    entry: null,
    reason: 'INVALID_KEY_FORMAT',
  });
  expect(cacheMod.setSemanticCache({
    key: blindLower,
    tenantId: YINXING_ID,
    value: { reply: 'must reject' },
  })).toBe(false);
});

test('V2-D08-03 parseSemanticCacheKey 精准拆解各语义段且 normalizeQueryForCache 消除标点差异', async () => {
  const key = buildSemanticCacheKey({
    domain: 'tryon',
    tenantSlug: MUYE_SLUG,
    entity: 'prod_sofa_09',
    variant: 'standard_natural',
    discriminator: 'room-sha-001',
  });
  const parsed = parseSemanticCacheKey(key);
  expect(parsed).toEqual({
    namespace: 'yxjia',
    version: 'v2',
    domain: 'tryon',
    tenantSlug: 'longjiang-muye',
    entity: 'prod_sofa_09',
    variant: 'standard_natural',
    digest: expect.stringMatching(/^rm_[a-f0-9]{12}$/),
  });

  // 全域拆解校验
  for (const domain of VALID_CACHE_DOMAINS) {
    const k = buildSemanticCacheKey({ domain, tenantSlug: 'yinxing', entity: 'e1', variant: 'v1', discriminator: 'x' });
    const p = parseSemanticCacheKey(k);
    expect(p?.domain).toBe(domain);
    expect(p?.namespace).toBe('yxjia');
    expect(p?.version).toBe('v2');
    expect(p?.tenantSlug).toBe('yinxing');
    expect(p?.entity).toBe('e1');
    expect(p?.variant).toBe('v1');
  }

  // 文本规范化消除标点/全角空格/大小写差异
  const q1 = normalizeQueryForCache('客厅三人沙发多少钱？');
  const q2 = normalizeQueryForCache('客厅三人沙发多少钱');
  const q3 = normalizeQueryForCache('  客厅三人沙发多少钱！。  ');
  const q4 = normalizeQueryForCache('客厅\u3000三人沙发，多少钱～');
  expect(q1).toBe(q2);
  expect(q2).toBe(q3);
  expect(q3).toBe('客厅三人沙发多少钱');
  expect(q4).toBe('客厅 三人沙发多少钱');
  expect(normalizeQueryForCache('Sofa Size?')).toBe(normalizeQueryForCache('sofa size!'));
});

// ---------------------------------------------------------------------------
// 4–6：试摆缓存语义键与旧盲哈希回退迁移
// ---------------------------------------------------------------------------

test('V2-D08-04 试摆任务落库 tryon_jobs.cache_key 为语义键而非 64 位盲哈希', async () => {
  tryonSampleProduct = await getFirstPublicProduct(YINXING_SLUG);
  const submit = await api(`/api/t/${YINXING_SLUG}/tryon/jobs`, {
    method: 'POST',
    body: {
      productId: tryonSampleProduct.id,
      roomUrl: '/images/default-room.jpg',
      presetId: 'natural',
      qualityTier: 'standard',
      anonId: firstTryonAnonId,
    },
  });
  expect(submit.status).toBe(201);
  expect(submit.json?.data?.cacheHit).toBe(false);
  const jobId = submit.json?.data?.jobId;
  expect(jobId).toBeTruthy();

  const doneJob = await pollTryonDone(YINXING_SLUG, jobId);
  expect(doneJob.status).toBe('completed');
  expect(doneJob.resultImageUrl).toBeTruthy();
  expect(isValidSemanticCacheKey(doneJob.cacheKey)).toBe(true);
  expect(doneJob.cacheKey).toMatch(/^yxjia:v2:tryon:yinxing:[a-z0-9_-]+:standard_natural:rm_[a-f0-9]{12}$/);
  expect(doneJob.cacheKey).not.toMatch(/^[a-f0-9]{64}$/i);

  const row = withDb((db) => db.prepare('SELECT cache_key, cache_hit, status FROM tryon_jobs WHERE id = ?').get(jobId));
  expect(row?.cache_key).toBe(doneJob.cacheKey);
  expect(row?.cache_hit).toBe(0);
  expect(row?.status).toBe('completed');
  firstTryonCacheKey = doneJob.cacheKey;
});

test('V2-D08-05 试摆二次同参提交命中语义缓存：cacheHit=true 且零成本同键落库', async () => {
  expect(tryonSampleProduct).toBeTruthy();
  expect(firstTryonCacheKey).toBeTruthy();

  const submit2 = await api(`/api/t/${YINXING_SLUG}/tryon/jobs`, {
    method: 'POST',
    body: {
      productId: tryonSampleProduct.id,
      roomUrl: '/images/default-room.jpg',
      presetId: 'natural',
      qualityTier: 'standard',
      anonId: `${firstTryonAnonId}_2`,
    },
  });
  expect(submit2.status).toBe(201);
  expect(submit2.json?.data?.cacheHit).toBe(true);
  expect(submit2.json?.data?.status).toBe('completed');
  expect(submit2.json?.data?.progressPct).toBe(100);

  const hitJob = submit2.json?.data?.job;
  expect(hitJob?.cacheHit).toBe(true);
  expect(hitJob?.cacheKey).toBe(firstTryonCacheKey);
  expect(hitJob?.costMicroCny).toBe(0);

  const row = withDb((db) => db.prepare('SELECT cache_key, cache_hit, cost_micro_cny FROM tryon_jobs WHERE id = ?').get(hitJob.id));
  expect(row?.cache_key).toBe(firstTryonCacheKey);
  expect(row?.cache_hit).toBe(1);
  expect(row?.cost_micro_cny).toBe(0);
});

test('V2-D08-06 试摆兼容旧 64 位盲哈希回退命中，且新记录自动升级为语义键', async () => {
  const prod = tryonSampleProduct || await getFirstPublicProduct(YINXING_SLUG);
  const roomUrl = '/images/default-room.jpg';
  const presetId = 'sunlight';
  const qualityTier = 'standard';
  const productCover = prod.coverImage || prod.image || '/images/sofa-1.jpg';
  const roomSha = sha256Hex(roomUrl);
  const legacyKey = sha256Hex([
    YINXING_ID,
    roomSha,
    productCover,
    presetId,
    '',
    qualityTier,
  ].join('|'));
  expect(legacyKey).toMatch(/^[a-f0-9]{64}$/);

  const legacyJobId = `tryon_legacy_compat_${Date.now()}`;
  const sentinelUrl = '/images/default-room-real.png';
  withDb((db) => {
    db.prepare(`
      INSERT INTO tryon_jobs (
        id, tenant_id, product_id, room_url, product_image_url, preset_id, custom_prompt,
        cache_key, cache_hit, quality_tier, status, progress_pct, stage_text,
        provider, model_id, result_image_url, result_grade, size_check_text,
        cost_micro_cny, latency_ms, created_at, finished_at
      ) VALUES (?, ?, ?, ?, ?, ?, '', ?, 0, ?, 'completed', 100, '旧缓存', 'legacy', 'legacy-v1', ?, 'preview_fallback', '尺寸合适', 0, 10, ?, ?)
    `).run(
      legacyJobId,
      YINXING_ID,
      prod.id,
      roomUrl,
      productCover,
      presetId,
      legacyKey,
      qualityTier,
      sentinelUrl,
      new Date().toISOString(),
      new Date().toISOString()
    );
  });

  try {
    const res = await api(`/api/t/${YINXING_SLUG}/tryon/jobs`, {
      method: 'POST',
      body: {
        productId: prod.id,
        roomUrl,
        presetId,
        qualityTier,
        anonId: 'anon_v2d08_legacy_hit',
      },
    });
    expect(res.status).toBe(201);
    expect(res.json?.data?.cacheHit).toBe(true);
    const hitJob = res.json?.data?.job;
    expect(hitJob?.resultImageUrl).toBe(sentinelUrl);
    expect(isValidSemanticCacheKey(hitJob?.cacheKey)).toBe(true);
    expect(hitJob?.cacheKey).toMatch(/^yxjia:v2:tryon:yinxing:.*:standard_sunlight:rm_[a-f0-9]{12}$/);
    expect(hitJob?.cacheKey).not.toBe(legacyKey);
  } finally {
    // 清理临时注入的历史盲哈希记录，确保 DB 最终只保留合法语义键
    withDb((db) => db.prepare('DELETE FROM tryon_jobs WHERE id = ?').run(legacyJobId));
  }
});

// ---------------------------------------------------------------------------
// 7–8：对话 L0 语义缓存（Sync + SSE）
// ---------------------------------------------------------------------------

test('V2-D08-07 对话 L0 缓存首次 miss 写库，标点差异二次/三次 hit 且 hit_count/saved_cost_micro 累加', async () => {
  const q1 = '客厅三人沙发怎么选？';
  const q2 = '客厅三人沙发怎么选';
  const q3 = '  客厅三人沙发怎么选！ ';

  const r1 = await api(`/api/t/${YINXING_SLUG}/chat`, { method: 'POST', body: { message: q1 } });
  expect(r1.status).toBe(200);
  const d1 = r1.json?.data;
  expect(d1?.cacheHit).toBe(false);
  expect(isValidSemanticCacheKey(d1?.cacheKey)).toBe(true);
  expect(d1?.cacheKey).toMatch(/^yxjia:v2:chat_faq:yinxing:.*:q_[a-f0-9]{12}$/);

  const row1 = withDb((db) => db.prepare('SELECT hit_count, saved_cost_micro, domain, tenant_slug, last_hit_at FROM response_cache_entries WHERE cache_key = ?').get(d1.cacheKey));
  expect(row1).toBeTruthy();
  expect(row1.domain).toBe('chat_faq');
  expect(row1.tenant_slug).toBe(YINXING_SLUG);
  expect(Number(row1.hit_count)).toBe(0);
  expect(Number(row1.saved_cost_micro)).toBe(0);

  // 第 2 次提问（去掉问号）应直接命中 L0 语义缓存
  const r2 = await api(`/api/t/${YINXING_SLUG}/chat`, { method: 'POST', body: { message: q2 } });
  expect(r2.status).toBe(200);
  const d2 = r2.json?.data;
  expect(d2?.cacheHit).toBe(true);
  expect(d2?.cacheKey).toBe(d1.cacheKey);
  expect(d2?.routeTier).toBe('L0_CACHE');
  expect(d2?.metrics?.provider).toBe('semantic_cache');
  expect(d2?.metrics?.modelId).toBe('semantic-cache');
  expect(d2?.reply).toBe(d1.reply);

  const row2 = withDb((db) => db.prepare('SELECT hit_count, saved_cost_micro, last_hit_at FROM response_cache_entries WHERE cache_key = ?').get(d1.cacheKey));
  expect(Number(row2.hit_count)).toBe(1);
  expect(row2.last_hit_at).toBeTruthy();
  expect(Number(row2.saved_cost_micro)).toBeGreaterThan(0);

  // 第 3 次提问（空白 + 叹号）应继续命中且 saved_cost_micro 明确累加递增
  const r3 = await api(`/api/t/${YINXING_SLUG}/chat`, { method: 'POST', body: { message: q3 } });
  expect(r3.status).toBe(200);
  expect(r3.json?.data?.cacheHit).toBe(true);
  expect(r3.json?.data?.cacheKey).toBe(d1.cacheKey);

  const row3 = withDb((db) => db.prepare('SELECT hit_count, saved_cost_micro FROM response_cache_entries WHERE cache_key = ?').get(d1.cacheKey));
  expect(Number(row3.hit_count)).toBe(2);
  expect(Number(row3.saved_cost_micro)).toBeGreaterThan(Number(row2.saved_cost_micro));
  expect(Number(row3.saved_cost_micro)).toBe(Number(row2.saved_cost_micro) * 2);
});

test('V2-D08-08 对话 SSE 流式命中 L0 语义缓存且多轮 history 不进入 L0 缓存', async () => {
  const s1 = await api(`/api/t/${YINXING_SLUG}/chat/stream`, {
    method: 'POST',
    body: { message: '门店营业时间几点到几点？' },
  });
  expect(s1.status).toBe(200);
  const ev1 = parseSseEvents(s1.text);
  const done1 = ev1.find((e) => e.type === 'done');
  expect(done1).toBeTruthy();
  expect(done1.metrics?.cacheHit).toBe(false);
  expect(isValidSemanticCacheKey(done1.metrics?.cacheKey)).toBe(true);
  expect(done1.metrics?.cacheKey).toMatch(/^yxjia:v2:chat_faq:yinxing:.*:q_[a-f0-9]{12}$/);
  expect(done1.metrics?.promptPrefixKey).toMatch(/^yxjia:v2:prompt_prefix:yinxing:.*:p_[a-f0-9]{12}$/);

  const s2 = await api(`/api/t/${YINXING_SLUG}/chat/stream`, {
    method: 'POST',
    body: { message: '门店营业时间几点到几点!' },
  });
  expect(s2.status).toBe(200);
  const ev2 = parseSseEvents(s2.text);
  expect(ev2.some((e) => e.type === 'delta')).toBe(true);
  const done2 = ev2.find((e) => e.type === 'done');
  expect(done2?.metrics?.cacheHit).toBe(true);
  expect(done2?.metrics?.routeTier).toBe('L0_CACHE');
  expect(done2?.metrics?.cacheKey).toBe(done1.metrics.cacheKey);

  const row = withDb((db) => db.prepare('SELECT hit_count FROM response_cache_entries WHERE cache_key = ?').get(done1.metrics.cacheKey));
  expect(Number(row?.hit_count)).toBe(1);

  // 多轮上下文对话禁止进入 L0 缓存，避免指代误命中
  const sMulti = await api(`/api/t/${YINXING_SLUG}/chat`, {
    method: 'POST',
    body: {
      message: '它多少钱？',
      history: [{ role: 'user', content: '看看三人沙发' }],
    },
  });
  expect(sMulti.status).toBe(200);
  expect(sMulti.json?.data?.cacheHit).toBe(false);
  expect(sMulti.json?.data?.cacheKey).toBeNull();
});

// ---------------------------------------------------------------------------
// 9–12：目录缓存实测与商品增删改精准失效
// ---------------------------------------------------------------------------

test('V2-D08-09 GET /api/t/yinxing/products 首次 cacheHit=false 二次 cacheHit=true 且落库语义键', async () => {
  cacheMod.purgeSemanticCache({ tenantSlug: YINXING_SLUG, domain: 'catalog' });

  const r1 = await api(`/api/t/${YINXING_SLUG}/products?category=sofa&limit=10`);
  expect(r1.status).toBe(200);
  const d1 = r1.json?.data;
  expect(d1?.cacheHit).toBe(false);
  expect(isValidSemanticCacheKey(d1?.cacheKey)).toBe(true);
  expect(d1?.cacheKey).toMatch(/^yxjia:v2:catalog:yinxing:sofa:l0p_pub_o0_l10:c_[a-f0-9]{12}$/);

  const row1 = withDb((db) => db.prepare('SELECT domain, tenant_slug, ttl_sec, hit_count FROM response_cache_entries WHERE cache_key = ?').get(d1.cacheKey));
  expect(row1?.domain).toBe('catalog');
  expect(row1?.tenant_slug).toBe(YINXING_SLUG);
  expect(Number(row1?.ttl_sec)).toBe(600);
  expect(Number(row1?.hit_count)).toBe(0);

  const r2 = await api(`/api/t/${YINXING_SLUG}/products?category=sofa&limit=10`);
  expect(r2.status).toBe(200);
  const d2 = r2.json?.data;
  expect(d2?.cacheHit).toBe(true);
  expect(d2?.cacheKey).toBe(d1.cacheKey);
  expect(d2?.total).toBe(d1.total);
  expect(d2?.products.map((p) => p.id)).toEqual(d1.products.map((p) => p.id));

  const row2 = withDb((db) => db.prepare('SELECT hit_count FROM response_cache_entries WHERE cache_key = ?').get(d1.cacheKey));
  expect(Number(row2?.hit_count)).toBe(1);
});

test('V2-D08-10 商家 POST /api/studio/products 精准失效 yinxing 的 catalog & chat_faq，不影响 longjiang-muye 与 prompt_prefix', async () => {
  const token = await ensureYinxingToken();
  cacheMod.purgeSemanticCache({ tenantSlug: YINXING_SLUG });
  cacheMod.purgeSemanticCache({ tenantSlug: MUYE_SLUG });

  // 预热两租户 catalog + chat_faq
  const yxWarm = await warmTenantCatalogAndFaq(YINXING_SLUG, '银杏沙发尺寸多长？');
  const myWarm = await warmTenantCatalogAndFaq(MUYE_SLUG, '慕野沙发支持定制吗？');

  // 额外写入 yinxing 的 prompt_prefix，验证域选择性不被误删
  const yxPrefixKey = buildPromptPrefixKey(YINXING_SLUG, 'av_yinxing_axing');
  expect(cacheMod.setSemanticCache({
    key: yxPrefixKey,
    tenantId: YINXING_ID,
    value: { prefix: 'keep-me' },
    ttlSec: 3600,
  })).toBe(true);

  const created = await api('/api/studio/products', {
    method: 'POST',
    token,
    body: {
      name: 'V2-D08 缓存失效测试沙发',
      categoryId: 'sofa',
      minRetailPriceYuan: 4599,
      showroomLevel: 'public',
      status: 'on_sale',
      coverImage: '/images/sofa-1.jpg',
    },
  });
  expect(created.status).toBe(201);
  lifecycleProductId = created.json?.data?.product?.id || '';
  expect(lifecycleProductId).toBeTruthy();

  // yinxing catalog & chat_faq 已清，prompt_prefix 保留
  const leftKeys = withDb((db) => db.prepare('SELECT cache_key FROM response_cache_entries').all().map((r) => r.cache_key));
  expect(leftKeys).not.toContain(yxWarm.catalogKey);
  expect(leftKeys).not.toContain(yxWarm.chatKey);
  expect(leftKeys).toContain(yxPrefixKey);

  // longjiang-muye 缓存完全不受影响
  expect(leftKeys).toContain(myWarm.catalogKey);
  expect(leftKeys).toContain(myWarm.chatKey);
  const myAgain = await api(`/api/t/${MUYE_SLUG}/products?category=sofa&limit=6`);
  expect(myAgain.json?.data?.cacheHit).toBe(true);

  // yinxing 重新拉取必然 cacheHit=false
  const yxAfter = await api(`/api/t/${YINXING_SLUG}/products?category=sofa&limit=6`);
  expect(yxAfter.json?.data?.cacheHit).toBe(false);
});

test('V2-D08-11 商家 PATCH /api/studio/products/:id 精准失效 yinxing 的 catalog & chat_faq，不影响 longjiang-muye', async () => {
  const token = await ensureYinxingToken();
  expect(lifecycleProductId).toBeTruthy();

  const yxWarm = await warmTenantCatalogAndFaq(YINXING_SLUG, '银杏店有哪些热卖沙发？');
  const myWarm = await warmTenantCatalogAndFaq(MUYE_SLUG, '慕野展厅在哪？');

  const patched = await api(`/api/studio/products/${encodeURIComponent(lifecycleProductId)}`, {
    method: 'PATCH',
    token,
    body: { name: 'V2-D08 缓存失效测试沙发-已改名', minRetailPriceYuan: 4799 },
  });
  expect(patched.status).toBe(200);

  const leftKeys = withDb((db) => db.prepare('SELECT cache_key FROM response_cache_entries').all().map((r) => r.cache_key));
  expect(leftKeys).not.toContain(yxWarm.catalogKey);
  expect(leftKeys).not.toContain(yxWarm.chatKey);
  expect(leftKeys).toContain(myWarm.catalogKey);
  expect(leftKeys).toContain(myWarm.chatKey);

  const myAgain = await api(`/api/t/${MUYE_SLUG}/products?category=sofa&limit=6`);
  expect(myAgain.json?.data?.cacheHit).toBe(true);
  const yxAfter = await api(`/api/t/${YINXING_SLUG}/products?category=sofa&limit=6`);
  expect(yxAfter.json?.data?.cacheHit).toBe(false);
});

test('V2-D08-12 商家 DELETE /api/studio/products/:id 精准失效 yinxing 的 catalog & chat_faq，不影响 longjiang-muye', async () => {
  const token = await ensureYinxingToken();
  expect(lifecycleProductId).toBeTruthy();

  const yxWarm = await warmTenantCatalogAndFaq(YINXING_SLUG, '这款测试沙发还在售吗？');
  const myWarm = await warmTenantCatalogAndFaq(MUYE_SLUG, '慕野支持质保几年？');

  const deleted = await api(`/api/studio/products/${encodeURIComponent(lifecycleProductId)}`, {
    method: 'DELETE',
    token,
  });
  expect(deleted.status).toBe(200);
  expect(deleted.json?.data?.deleted).toBe(true);

  const leftKeys = withDb((db) => db.prepare('SELECT cache_key FROM response_cache_entries').all().map((r) => r.cache_key));
  expect(leftKeys).not.toContain(yxWarm.catalogKey);
  expect(leftKeys).not.toContain(yxWarm.chatKey);
  expect(leftKeys).toContain(myWarm.catalogKey);
  expect(leftKeys).toContain(myWarm.chatKey);

  const myAgain = await api(`/api/t/${MUYE_SLUG}/products?category=sofa&limit=6`);
  expect(myAgain.json?.data?.cacheHit).toBe(true);
  const yxAfter = await api(`/api/t/${YINXING_SLUG}/products?category=sofa&limit=6`);
  expect(yxAfter.json?.data?.cacheHit).toBe(false);
  lifecycleProductId = '';
});

// ---------------------------------------------------------------------------
// 13–15：跨租户隔离、权限变体防碰撞、TTL 过期自动清理
// ---------------------------------------------------------------------------

test('V2-D08-13 跨租户读同一缓存键返回 TENANT_MISMATCH 且不递增 hit_count', async () => {
  const key = buildSemanticCacheKey({
    domain: 'chat_faq',
    tenantSlug: YINXING_SLUG,
    entity: 'sofa',
    variant: 'l0p_pub',
    discriminator: 'tenant_isolation_probe',
  });
  expect(cacheMod.setSemanticCache({
    key,
    tenantId: YINXING_ID,
    value: { reply: '银杏专属答复' },
    ttlSec: 300,
    estimatedSaveMicro: 10,
  })).toBe(true);

  const wrong = cacheMod.getSemanticCache(key, { tenantId: MUYE_ID });
  expect(wrong).toEqual({
    hit: false,
    value: null,
    entry: null,
    reason: 'TENANT_MISMATCH',
  });

  const rowAfterBlocked = withDb((db) => db.prepare('SELECT hit_count FROM response_cache_entries WHERE cache_key = ?').get(key));
  expect(Number(rowAfterBlocked?.hit_count)).toBe(0);

  const right = cacheMod.getSemanticCache(key, { tenantId: YINXING_ID });
  expect(right.hit).toBe(true);
  expect(right.reason).toBe('HIT');
  expect(right.value).toEqual({ reply: '银杏专属答复' });
  expect(right.entry?.hitCount).toBe(1);
});

test('V2-D08-14 不同 priceMode / leadUnlocked / passcodeUnlocked 与租户的键绝不碰撞', async () => {
  const combos = [
    { priceMode: 'public_retail', isLeadUnlocked: false, passcodeUnlocked: false },
    { priceMode: 'l0_blind', isLeadUnlocked: false, passcodeUnlocked: false },
    { priceMode: 'public_retail', isLeadUnlocked: true, passcodeUnlocked: false },
    { priceMode: 'public_retail', isLeadUnlocked: false, passcodeUnlocked: true },
    { priceMode: 'public_retail', isLeadUnlocked: true, passcodeUnlocked: true },
  ];
  const keys = combos.map((c) => buildChatCacheKey({
    tenantSlug: YINXING_SLUG,
    category: 'sofa',
    message: '这款沙发多少钱',
    ...c,
  }));
  for (const k of keys) expect(isValidSemanticCacheKey(k)).toBe(true);
  expect(new Set(keys).size).toBe(combos.length);

  // 同问同权限跨租户键绝不碰撞
  const muyeKey = buildChatCacheKey({
    tenantSlug: MUYE_SLUG,
    category: 'sofa',
    message: '这款沙发多少钱',
    priceMode: 'public_retail',
    isLeadUnlocked: false,
    passcodeUnlocked: false,
  });
  expect(keys).not.toContain(muyeKey);

  // HTTP 侧不同租户目录键隔离
  const yxCat = await api(`/api/t/${YINXING_SLUG}/products?category=sofa&limit=4`);
  const myCat = await api(`/api/t/${MUYE_SLUG}/products?category=sofa&limit=4`);
  expect(yxCat.json?.data?.cacheKey).not.toBe(myCat.json?.data?.cacheKey);
  expect(yxCat.json?.data?.cacheKey).toContain(':yinxing:');
  expect(myCat.json?.data?.cacheKey).toContain(':longjiang-muye:');
});

test('V2-D08-15 TTL 过期自动删除并返回 EXPIRED，坏 JSON 返回 CORRUPT_JSON，超长值拒写', async () => {
  const expiredKey = buildSemanticCacheKey({
    domain: 'catalog',
    tenantSlug: YINXING_SLUG,
    entity: 'ttl_probe',
    variant: 'l0p_pub',
    discriminator: `exp_${Date.now()}`,
  });
  expect(cacheMod.setSemanticCache({
    key: expiredKey,
    tenantId: YINXING_ID,
    value: { ok: true },
    ttlSec: 60,
  })).toBe(true);

  withDb((db) => {
    db.prepare('UPDATE response_cache_entries SET expires_at = ? WHERE cache_key = ?')
      .run('2020-01-01T00:00:00.000Z', expiredKey);
  });

  const expiredRes = cacheMod.getSemanticCache(expiredKey, { tenantId: YINXING_ID });
  expect(expiredRes).toEqual({
    hit: false,
    value: null,
    entry: null,
    reason: 'EXPIRED',
  });
  const deletedRow = withDb((db) => db.prepare('SELECT cache_key FROM response_cache_entries WHERE cache_key = ?').get(expiredKey));
  expect(deletedRow).toBeUndefined();

  // listSemanticCacheEntries 亦须自动扫除过期记录
  const expiredKey2 = buildSemanticCacheKey({
    domain: 'catalog',
    tenantSlug: YINXING_SLUG,
    entity: 'ttl_sweep',
    variant: 'l0p_pub',
    discriminator: `sweep_${Date.now()}`,
  });
  expect(cacheMod.setSemanticCache({ key: expiredKey2, tenantId: YINXING_ID, value: { ok: 1 }, ttlSec: 60 })).toBe(true);
  withDb((db) => db.prepare('UPDATE response_cache_entries SET expires_at = ? WHERE cache_key = ?').run('2020-01-01T00:00:00.000Z', expiredKey2));
  const listed = cacheMod.listSemanticCacheEntries({ tenantSlug: YINXING_SLUG });
  expect(listed.entries.map((e) => e.cacheKey)).not.toContain(expiredKey2);

  // 损坏 JSON 降级为 CORRUPT_JSON
  const corruptKey = buildSemanticCacheKey({
    domain: 'chat_faq',
    tenantSlug: YINXING_SLUG,
    entity: 'corrupt',
    variant: 'l0p_pub',
    discriminator: `bad_${Date.now()}`,
  });
  expect(cacheMod.setSemanticCache({ key: corruptKey, tenantId: YINXING_ID, value: { ok: 1 }, ttlSec: 60 })).toBe(true);
  withDb((db) => db.prepare('UPDATE response_cache_entries SET value_json = ? WHERE cache_key = ?').run('{broken', corruptKey));
  expect(cacheMod.getSemanticCache(corruptKey, { tenantId: YINXING_ID }).reason).toBe('CORRUPT_JSON');
  cacheMod.purgeSemanticCache({ cacheKey: corruptKey });

  // 拒写缺失 tenantId 或 >200_000 字节超大 payload
  expect(cacheMod.setSemanticCache({ key: corruptKey, tenantId: '', value: { ok: 1 } })).toBe(false);
  expect(cacheMod.setSemanticCache({ key: corruptKey, tenantId: YINXING_ID, value: { blob: 'x'.repeat(210_000) } })).toBe(false);
});

// ---------------------------------------------------------------------------
// 16：已修 Bug 回归（ModelCacheManager / furniture.js）
// ---------------------------------------------------------------------------

test('V2-D08-16 ModelCacheManager.MODELS/SEMANTIC_NAMES 与 furniture.js 纹理缓存命名回归', async () => {
  let models;
  expect(() => { models = ModelCacheManager.MODELS(); }).not.toThrow();
  expect(Array.isArray(models)).toBe(true);
  expect(models).toEqual([
    'prism-ml/bonsai-image-ternary-4B-mlx-2bit',
    'prism-ml/bonsai-image-binary-4B-mlx-1bit',
    'kandinskylab/Kandinsky-ImageSR-2.0-GGUF',
  ]);
  // 校验返回拷贝，避免调用方污染内部常量
  models.push('mutate-check');
  expect(ModelCacheManager.MODELS()).toHaveLength(3);

  const semanticNames = ModelCacheManager.SEMANTIC_NAMES();
  expect(semanticNames).toEqual({
    safetensors: 'yxjia-edge-weights-safetensors-v2',
    gguf: 'yxjia-edge-weights-gguf-v2',
    resources: 'yxjia-edge-configs-v2',
    localArtifacts: 'yxjia-local-artifacts-v1',
  });

  expect(FABRIC_TEXTURE_CACHE_NAME).toBe('yxjia-3d-fabric-textures-v2');

  // 与全局注册表命名严格对齐
  const mwDesc = SEMANTIC_CACHE_DESCRIPTORS.find((d) => d.domain === 'model_weights');
  const txDesc = SEMANTIC_CACHE_DESCRIPTORS.find((d) => d.domain === 'textures');
  expect(mwDesc?.keyPattern).toContain(semanticNames.safetensors);
  expect(mwDesc?.keyPattern).toContain(semanticNames.gguf);
  expect(txDesc?.keyPattern).toBe(FABRIC_TEXTURE_CACHE_NAME);
});

// ---------------------------------------------------------------------------
// 17–19：Ops 缓存治理 API 与审计日志
// ---------------------------------------------------------------------------

test('V2-D08-17 Ops 缓存治理 API 严格鉴权：未登录与商家 token 均返回 401', async () => {
  const studioToken = await ensureYinxingToken();

  for (const [method, url, body] of [
    ['GET', '/api/ops/caches'],
    ['POST', '/api/ops/caches/purge', { domain: 'catalog' }],
  ]) {
    const anonRes = await api(url, { method, body });
    expect(anonRes.status).toBe(401);

    const studioRes = await api(url, { method, token: studioToken, body });
    expect(studioRes.status).toBe(401);

    const fakeRes = await api(url, { method, token: 'invalid_token_v2d08', body });
    expect(fakeRes.status).toBe(401);
  }
});

test('V2-D08-18 GET /api/ops/caches 返回 entries / summary / descriptors（含 6 域注册表与筛选）', async () => {
  const token = await ensureOpsToken();
  cacheMod.purgeSemanticCache({});

  await warmTenantCatalogAndFaq(YINXING_SLUG, '银杏质保多久？');
  const myCat = await api(`/api/t/${MUYE_SLUG}/products?category=sofa&limit=3`);
  expect(myCat.status).toBe(200);

  const allRes = await api('/api/ops/caches', { token });
  expect(allRes.status).toBe(200);
  const d = allRes.json?.data;
  expect(Array.isArray(d?.entries)).toBe(true);
  expect(d.entries.length).toBeGreaterThanOrEqual(3);
  for (const e of d.entries) {
    expect(isValidSemanticCacheKey(e.cacheKey)).toBe(true);
  }
  expect(d.summary?.totalEntries).toBe(d.entries.length);
  expect(typeof d.summary?.totalHits).toBe('number');
  expect(typeof d.summary?.totalSavedMicro).toBe('number');
  expect(typeof d.summary?.totalSavedYuan).toBe('number');
  expect(Array.isArray(d.summary?.byDomain)).toBe(true);

  const descDomains = (d.descriptors || []).map((x) => x.domain);
  expect(descDomains).toEqual(VALID_CACHE_DOMAINS);

  const filterCat = await api('/api/ops/caches?domain=catalog', { token });
  expect(filterCat.status).toBe(200);
  expect(filterCat.json.data.entries.every((e) => e.domain === 'catalog')).toBe(true);

  const filterYx = await api(`/api/ops/caches?tenantSlug=${YINXING_SLUG}&domain=chat_faq`, { token });
  expect(filterYx.status).toBe(200);
  expect(filterYx.json.data.entries.length).toBeGreaterThanOrEqual(1);
  expect(filterYx.json.data.entries.every((e) => e.tenantSlug === YINXING_SLUG && e.domain === 'chat_faq')).toBe(true);
});

test('V2-D08-19 POST /api/ops/caches/purge 支持按 cacheKey / domain / tenantSlug 精准清理并写入 audit_logs', async () => {
  const token = await ensureOpsToken();
  cacheMod.purgeSemanticCache({});

  const keyYxFaq = buildSemanticCacheKey({ domain: 'chat_faq', tenantSlug: YINXING_SLUG, entity: 'sofa', variant: 'l0p_pub', discriminator: 'purge_a' });
  const keyYxCat = buildSemanticCacheKey({ domain: 'catalog', tenantSlug: YINXING_SLUG, entity: 'sofa', variant: 'l0p_pub', discriminator: 'purge_b' });
  const keyMyCat = buildSemanticCacheKey({ domain: 'catalog', tenantSlug: MUYE_SLUG, entity: 'sofa', variant: 'l0p_pub', discriminator: 'purge_c' });
  const keyMyFaq = buildSemanticCacheKey({ domain: 'chat_faq', tenantSlug: MUYE_SLUG, entity: 'sofa', variant: 'l0p_pub', discriminator: 'purge_d' });

  cacheMod.setSemanticCache({ key: keyYxFaq, tenantId: YINXING_ID, value: { a: 1 }, ttlSec: 600 });
  cacheMod.setSemanticCache({ key: keyYxCat, tenantId: YINXING_ID, value: { b: 2 }, ttlSec: 600 });
  cacheMod.setSemanticCache({ key: keyMyCat, tenantId: MUYE_ID, value: { c: 3 }, ttlSec: 600 });
  cacheMod.setSemanticCache({ key: keyMyFaq, tenantId: MUYE_ID, value: { d: 4 }, ttlSec: 600 });

  // 1. 按 cacheKey 精确删除 A
  const p1 = await api('/api/ops/caches/purge', { method: 'POST', token, body: { cacheKey: keyYxFaq } });
  expect(p1.status).toBe(200);
  expect(p1.json?.data?.deleted).toBe(1);
  expect(withDb((db) => db.prepare('SELECT COUNT(*) AS c FROM response_cache_entries').get().c)).toBe(3);

  // 2. 按 tenantSlug + domain 删除 B
  const p2 = await api('/api/ops/caches/purge', { method: 'POST', token, body: { tenantSlug: YINXING_SLUG, domain: 'catalog' } });
  expect(p2.status).toBe(200);
  expect(p2.json?.data?.deleted).toBe(1);

  // 3. 按 domain 全局删除 C
  const p3 = await api('/api/ops/caches/purge', { method: 'POST', token, body: { domain: 'catalog' } });
  expect(p3.status).toBe(200);
  expect(p3.json?.data?.deleted).toBe(1);

  // 4. 按 tenantSlug 删除 D
  const p4 = await api('/api/ops/caches/purge', { method: 'POST', token, body: { tenantSlug: MUYE_SLUG } });
  expect(p4.status).toBe(200);
  expect(p4.json?.data?.deleted).toBe(1);
  expect(withDb((db) => db.prepare('SELECT COUNT(*) AS c FROM response_cache_entries').get().c)).toBe(0);

  // 校验 audit_logs 完整记录了 4 次 ops.cache.purge 审计
  const auditRes = await api('/api/ops/audit-logs?action=ops.cache.purge&limit=20', { token });
  expect(auditRes.status).toBe(200);
  const logs = auditRes.json?.data?.logs || [];
  expect(logs.length).toBeGreaterThanOrEqual(4);
  expect(logs.some((l) => l.targetType === 'response_cache' && l.targetId === keyYxFaq && l.actorRole === 'ops_admin')).toBe(true);
  expect(logs.some((l) => l.targetId === `${YINXING_SLUG}:catalog`)).toBe(true);
  expect(logs.some((l) => l.targetId === '*:catalog')).toBe(true);
  expect(logs.some((l) => l.targetId === `${MUYE_SLUG}:*`)).toBe(true);
});

// ---------------------------------------------------------------------------
// 20：src/ 静态合规扫描 + 全库活体缓存键一致性检查
// ---------------------------------------------------------------------------

test('V2-D08-20 src/ 下无新增纯盲哈希缓存命名违规且 DB 活跃缓存键 100% 合法', async () => {
  const srcFiles = walkSourceFiles(path.join(ROOT, 'src'));
  expect(srcFiles.length).toBeGreaterThan(20);

  const bannedCacheNameRe = /['"`](cache-v0|temp-cache|my-cache|tex-cache|blind-cache|fabric-cache-v0)['"`]/i;
  const legacyOnlyInsertRe = /VALUES\s*\([^;]*legacyCacheKey/;
  const violations = [];

  for (const file of srcFiles) {
    const rel = path.relative(ROOT, file);
    const content = fs.readFileSync(file, 'utf8');
    if (bannedCacheNameRe.test(content)) {
      violations.push(`${rel}: 存在禁用无意义缓存名`);
    }
    if (legacyOnlyInsertRe.test(content)) {
      violations.push(`${rel}: INSERT 语句直接落库 legacyCacheKey`);
    }
    // 禁止除兼容 diffusers.js 底层名外的 *-cache-v1 硬编码
    if (!rel.endsWith('model-cache-manager.js') && /['"`](safetensors|gguf|resource)-cache-v1['"`]/.test(content)) {
      violations.push(`${rel}: 非 model-cache-manager 模块硬编码 diffusers v1 缓存名`);
    }
  }
  expect(violations).toEqual([]);

  // 核心链路必须全部统一接入 semantic-cache.js
  for (const rel of [
    'src/platform/routes/tenant-public.js',
    'src/platform/routes/studio.js',
    'src/platform/routes/ops.js',
    'src/platform/services/model-router.js',
    'src/platform/services/tryon-router.js',
  ]) {
    const txt = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    expect(txt).toContain('semantic-cache.js');
  }

  // 全库活体检查：若单独执行此用例导致库空，先产生一条真实目录与试摆缓存，再校验全表 100% 合法
  let allTryonKeys = withDb((db) => db.prepare('SELECT cache_key FROM tryon_jobs').all().map((r) => r.cache_key));
  if (allTryonKeys.length === 0) {
    const prod = await getFirstPublicProduct(YINXING_SLUG);
    const sub = await api(`/api/t/${YINXING_SLUG}/tryon/jobs`, {
      method: 'POST',
      body: { productId: prod.id, roomUrl: '/images/default-room.jpg', presetId: 'natural', qualityTier: 'standard', anonId: 'anon_v2d08_d20' },
    });
    expect(sub.status).toBe(201);
    await pollTryonDone(YINXING_SLUG, sub.json.data.jobId);
    allTryonKeys = withDb((db) => db.prepare('SELECT cache_key FROM tryon_jobs').all().map((r) => r.cache_key));
  }
  expect(allTryonKeys.length).toBeGreaterThan(0);
  for (const k of allTryonKeys) {
    expect(isValidSemanticCacheKey(k)).toBe(true);
  }
  let allRespKeys = withDb((db) => db.prepare('SELECT cache_key FROM response_cache_entries').all().map((r) => r.cache_key));
  if (allRespKeys.length === 0) {
    await warmTenantCatalogAndFaq(YINXING_SLUG, '合规巡检问答？');
    allRespKeys = withDb((db) => db.prepare('SELECT cache_key FROM response_cache_entries').all().map((r) => r.cache_key));
  }
  expect(allRespKeys.length).toBeGreaterThan(0);
  for (const k of allRespKeys) {
    expect(isValidSemanticCacheKey(k)).toBe(true);
  }
});
