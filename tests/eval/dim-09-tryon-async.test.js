// D09 · 试摆与异步任务链路（20 条，端口 3568）
// 自带临时 SQLite 服务器；离线确定性（CHAT_GUIDE_FAKE_MODEL=1、清空所有外部 key）→ 诚实降级 preview_fallback。
// 所有试摆输出图 / 上传房间图在 afterAll 精确删除，不污染 uploads/ 与 data/*.json。
import { test, expect } from '@playwright/test';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { assertPortFree } from './helpers/assert-port-free.mjs';
import { extractGb45438Metadata } from '../../src/platform/services/watermark.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..', '..');
const PORT = 3568;
const BASE = `http://127.0.0.1:${PORT}`;
const DB_PATH = path.join(os.tmpdir(), `yxjia-dim09-${Date.now()}.sqlite`);
const SLUG = 'yinxing';
const OTHER_SLUG = 'longjiang-muye';
const YX_PRODUCT = 'p_yx_sofa-1';
const SH_PRODUCT = 'p_songhe_walnut_sofa';
const ANON_LIMIT = 3;

let child = null;
let serverLogs = '';
const createdFiles = new Set();

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitForServer(timeoutMs = 25000) {
  const started = Date.now();
  for (;;) {
    if (child && child.exitCode !== null) {
      throw new Error(`服务提前退出 exit=${child.exitCode}\n${serverLogs.slice(-2000)}`);
    }
    try {
      const r = await fetch(`${BASE}/api/products`, { signal: AbortSignal.timeout(1000) });
      if (r.ok) return;
    } catch { /* not up yet */ }
    if (Date.now() - started > timeoutMs) {
      throw new Error(`服务启动超时\n${serverLogs.slice(-2000)}`);
    }
    await sleep(200);
  }
}

async function api(pathname, { method = 'GET', headers = {}, body } = {}) {
  const init = { method, headers: { ...headers } };
  if (body !== undefined) {
    init.headers['Content-Type'] = init.headers['Content-Type'] || 'application/json';
    init.body = typeof body === 'string' ? body : JSON.stringify(body);
  }
  const res = await fetch(`${BASE}${pathname}`, init);
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* non-JSON */ }
  return { status: res.status, headers: res.headers, text, json };
}

function trackUrl(url) {
  if (typeof url === 'string' && url.startsWith('/uploads/')) {
    createdFiles.add(path.join(ROOT, url));
  }
}

async function submitTryon(slug, payload, headers = {}) {
  const r = await api(`/api/t/${slug}/tryon/jobs`, { method: 'POST', headers, body: payload });
  if (r.json?.data?.jobId) createdFiles.add(`job:${r.json.data.jobId}`);
  if (r.json?.data?.roomUrl) trackUrl(r.json.data.roomUrl);
  return r;
}

async function getJob(slug, jobId, headers = {}) {
  const r = await api(`/api/t/${slug}/tryon/jobs/${jobId}`, { headers });
  if (r.json?.data?.job?.resultImageUrl) trackUrl(r.json.data.job.resultImageUrl);
  return r;
}

async function waitJob(slug, jobId, timeoutMs = 15000, headers = {}) {
  const started = Date.now();
  for (;;) {
    const r = await getJob(slug, jobId, headers);
    const job = r.json?.data?.job;
    if (job && (job.status === 'completed' || job.status === 'failed')) return job;
    if (Date.now() - started > timeoutMs) throw new Error(`任务 ${jobId} 未在 ${timeoutMs}ms 内结束: ${r.text}`);
    await sleep(60);
  }
}

function readSubscription(tenantId) {
  const db = new DatabaseSync(DB_PATH, { readOnly: true });
  try {
    return db.prepare('SELECT quota_tryon_total, quota_tryon_used, addon_tryon_balance FROM subscriptions WHERE tenant_id = ?').get(tenantId);
  } finally {
    db.close();
  }
}

function readDb(sql, ...params) {
  const db = new DatabaseSync(DB_PATH, { readOnly: true });
  try {
    return db.prepare(sql).get(...params);
  } finally {
    db.close();
  }
}

function updateDb(sql, ...params) {
  const db = new DatabaseSync(DB_PATH);
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    return db.prepare(sql).run(...params);
  } finally {
    db.close();
  }
}

function parseSseEvents(text) {
  return text
    .split(/\n\n/)
    .map((block) => {
      const lines = block.split('\n').map((l) => l.trim()).filter(Boolean);
      let event = null;
      let data = null;
      for (const line of lines) {
        if (line.startsWith('event:')) event = line.slice(6).trim();
        else if (line.startsWith('data:')) {
          try { data = JSON.parse(line.slice(5).trim()); } catch { data = null; }
        }
      }
      return data ? { event, data } : null;
    })
    .filter(Boolean);
}

async function loginCustomer(slug, phone) {
  const sent = await api(`/api/t/${slug}/auth/send-code`, { method: 'POST', body: { phone } });
  expect(sent.status).toBe(200);
  const code = sent.json?.data?.devCode;
  expect(code).toMatch(/^\d{6}$/);
  const login = await api(`/api/t/${slug}/auth/login`, { method: 'POST', body: { phone, code } });
  expect(login.status).toBe(200);
  const token = login.json?.data?.token;
  expect(token).toBeTruthy();
  return { token, headers: { Authorization: `Bearer ${token}` }, userId: login.json?.data?.user?.id };
}

test.setTimeout(60000);

test.beforeAll(async () => {
  await assertPortFree(PORT);
  const env = { ...process.env };
  delete env.NODE_ENV; // NODE_ENV=test 下 server.js 不 listen
  child = spawn('node', ['src/server.js'], {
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
  child.stdout.on('data', (d) => { serverLogs += d.toString(); });
  child.stderr.on('data', (d) => { serverLogs += d.toString(); });
  await waitForServer();
});

test.afterAll(async () => {
  if (child && child.exitCode === null) {
    child.kill('SIGTERM');
    await sleep(400);
    if (child.exitCode === null) { try { child.kill('SIGKILL'); } catch { /* ignore */ } }
  }
  // 精确删除本测试产生的上传文件 / 试摆输出图，不碰其它并发维度文件
  for (const entry of createdFiles) {
    if (entry.startsWith('job:')) {
      const jobId = entry.slice(4);
      for (const tenantId of ['t_yinxing', 't_longjiang_muye', 't_nankang_songhe']) {
        const dir = path.join(ROOT, 'uploads', 'tenants', tenantId, 'tryon');
        if (!fs.existsSync(dir)) continue;
        for (const f of fs.readdirSync(dir)) {
          if (f === `${jobId}.jpg` || f === `${jobId}.png` || f.startsWith(`${jobId}.`)) {
            try { fs.rmSync(path.join(dir, f), { force: true }); } catch { /* ignore */ }
          }
        }
      }
    } else {
      try { fs.rmSync(entry, { force: true }); } catch { /* ignore */ }
    }
  }
  for (const suffix of ['', '-wal', '-shm']) {
    try { fs.rmSync(`${DB_PATH}${suffix}`, { force: true }); } catch { /* ignore */ }
  }
});

// ============================================================================
// 1. 提交与查询
// ============================================================================
test('D09-01 提交试摆任务返回 201、jobId 与 queued 状态', async () => {
  const r = await submitTryon(SLUG, { productId: YX_PRODUCT, anonId: 'd09t01anon', customPrompt: 'd09-01' });
  expect(r.status).toBe(201);
  expect(r.json?.success).toBe(true);
  const d = r.json.data;
  expect(d.jobId).toMatch(/^tryon_/);
  expect(d.status).toBe('queued');
  expect(d.progressPct).toBe(5);
  expect(d.cacheHit).toBe(false);
  expect(d.deduped).toBe(false);
  expect(d.roomUrl).toBeTruthy();
  expect(d.job?.id).toBe(d.jobId);
  expect(d.job?.tenantId).toBe('t_yinxing');
  expect(d.job?.productId).toBe(YX_PRODUCT);
  const done = await waitJob(SLUG, d.jobId);
  expect(done.status).toBe('completed');
});

test('D09-02 任务查询返回完整状态字段并在完成后落终态', async () => {
  const created = await submitTryon(SLUG, { productId: YX_PRODUCT, anonId: 'd09t02anon', customPrompt: 'd09-02' });
  expect(created.status).toBe(201);
  const jobId = created.json.data.jobId;

  const immediate = await getJob(SLUG, jobId);
  expect(immediate.status).toBe(200);
  const j0 = immediate.json.data.job;
  expect(['queued', 'running', 'completed']).toContain(j0.status);
  expect(typeof j0.progressPct).toBe('number');
  expect(typeof j0.stageText).toBe('string');
  expect(j0.cacheHit).toBe(false);
  expect(j0.createdAt).toBeTruthy();

  const done = await waitJob(SLUG, jobId);
  expect(done.status).toBe('completed');
  expect(done.progressPct).toBe(100);
  expect(done.finishedAt).toBeTruthy();
  expect(done.resultImageUrl).toMatch(/^\/uploads\/tenants\/t_yinxing\/tryon\/.+\.jpg$/);
  expect(done.sizeCheckText).toBeTruthy();
  expect(done.quotaRefunded).toBe(true);
  expect(done.latencyMs).toBeGreaterThan(0);
});

test('D09-03 SSE 事件流收到四阶段进度事件并以 completed 结束', async () => {
  const created = await submitTryon(SLUG, { productId: YX_PRODUCT, anonId: 'd09t03anon', customPrompt: 'd09-03' });
  expect(created.status).toBe(201);
  const jobId = created.json.data.jobId;

  const res = await fetch(`${BASE}/api/t/${SLUG}/tryon/jobs/${jobId}/events`, {
    headers: { Accept: 'text/event-stream' },
    signal: AbortSignal.timeout(20000),
  });
  expect(res.status).toBe(200);
  expect(res.headers.get('content-type')).toContain('text/event-stream');
  expect(res.headers.get('cache-control')).toContain('no-cache');
  const text = await res.text();
  const events = parseSseEvents(text);
  expect(events.length).toBeGreaterThanOrEqual(5);

  const progressEvents = events.filter((e) => e.event === 'progress' || e.event === 'queued');
  const pcts = progressEvents.map((e) => e.data.progressPct);
  for (const expected of [15, 42, 72, 92]) {
    expect(pcts).toContain(expected);
  }
  const doneEvt = events[events.length - 1];
  expect(doneEvt.event).toBe('completed');
  expect(doneEvt.data.status).toBe('completed');
  expect(doneEvt.data.progressPct).toBe(100);
  expect(doneEvt.data.resultImageUrl).toBeTruthy();
  if (doneEvt.data.resultImageUrl) trackUrl(doneEvt.data.resultImageUrl);
});

// ============================================================================
// 2. 诚实降级、配额预扣/退还、缓存命中
// ============================================================================
test('D09-04 无上游生图 key 时诚实降级 preview_fallback 而非假装真合成', async () => {
  const created = await submitTryon(SLUG, { productId: YX_PRODUCT, anonId: 'd09t04anon', customPrompt: 'd09-04' });
  const jobId = created.json.data.jobId;
  const job = await waitJob(SLUG, jobId);
  expect(job.status).toBe('completed');
  expect(job.resultGrade).toBe('preview_fallback');
  expect(job.provider).toBe('local_preview');
  expect(job.modelId).toBe('honest-preview-v1');
  expect(job.costMicroCny).toBe(0);
  expect(job.quotaRefunded).toBe(true);
  expect(job.errorMessage).toContain('退还额度');
  expect(job.resultImageUrl).toBeTruthy();
  expect(job.sizeCheckText).toContain('沙发');
});

test('D09-05 降级后全额退还预扣配额（subscriptions.quota_tryon_used 不变）', async () => {
  const before = readSubscription('t_yinxing');
  const created = await submitTryon(SLUG, { productId: YX_PRODUCT, anonId: 'd09t05anon', customPrompt: 'd09-05' });
  expect(created.status).toBe(201);
  const job = await waitJob(SLUG, created.json.data.jobId);
  expect(job.resultGrade).toBe('preview_fallback');
  expect(job.quotaRefunded).toBe(true);
  const after = readSubscription('t_yinxing');
  expect(after.quota_tryon_used).toBe(before.quota_tryon_used);
  expect(after.addon_tryon_balance).toBe(before.addon_tryon_balance);
});

test('D09-06 同 cache_key 二次提交命中缓存 cacheHit=true 且不重复扣额', async () => {
  const prompt = 'd09-06-cache-key';
  const first = await submitTryon(SLUG, { productId: YX_PRODUCT, anonId: 'd09t06anon', customPrompt: prompt });
  expect(first.status).toBe(201);
  expect(first.json.data.cacheHit).toBe(false);
  const firstJob = await waitJob(SLUG, first.json.data.jobId);
  expect(firstJob.status).toBe('completed');
  const quotaAfterFirst = readSubscription('t_yinxing').quota_tryon_used;

  const second = await submitTryon(SLUG, { productId: YX_PRODUCT, anonId: 'd09t06anon', customPrompt: prompt });
  expect(second.status).toBe(201);
  const d2 = second.json.data;
  expect(d2.cacheHit).toBe(true);
  expect(d2.status).toBe('completed');
  expect(d2.progressPct).toBe(100);
  expect(d2.jobId).not.toBe(first.json.data.jobId);
  expect(d2.job.resultImageUrl).toBe(firstJob.resultImageUrl);
  expect(d2.job.cacheHit).toBe(true);
  expect(d2.job.costMicroCny).toBe(0);
  expect(readSubscription('t_yinxing').quota_tryon_used).toBe(quotaAfterFirst);
  const row = readDb('SELECT cache_hit, cache_key FROM tryon_jobs WHERE id = ?', d2.jobId);
  expect(row.cache_hit).toBe(1);
  expect(row.cache_key).toBeTruthy();
});

// ============================================================================
// 3. 列表、租户隔离、限额、历史
// ============================================================================
test('D09-07 试摆任务列表按租户隔离（他店看不到本店任务）', async () => {
  const anonId = 'd09t07anon';
  const created = await submitTryon(SLUG, { productId: YX_PRODUCT, anonId, customPrompt: 'd09-07' });
  expect(created.status).toBe(201);
  const jobId = created.json.data.jobId;
  await waitJob(SLUG, jobId);

  const own = await api(`/api/t/${SLUG}/tryon/jobs?anonId=${anonId}`);
  expect(own.status).toBe(200);
  const ownJobs = own.json.data.jobs;
  expect(ownJobs.some((j) => j.id === jobId)).toBe(true);
  expect(ownJobs.every((j) => j.tenantId === 't_yinxing')).toBe(true);

  const other = await api(`/api/t/${OTHER_SLUG}/tryon/jobs?anonId=${anonId}`);
  expect(other.status).toBe(200);
  expect(other.json.data.jobs).toEqual([]);

  const anonymous = await api(`/api/t/${SLUG}/tryon/jobs`);
  expect(anonymous.status).toBe(200);
  expect(anonymous.json.data.jobs).toEqual([]);
});

test('D09-08 跨租户查询试摆任务与 SSE 事件均返回 404', async () => {
  const created = await submitTryon(SLUG, { productId: YX_PRODUCT, anonId: 'd09t08anon', customPrompt: 'd09-08' });
  expect(created.status).toBe(201);
  const jobId = created.json.data.jobId;
  await waitJob(SLUG, jobId);

  const crossJob = await api(`/api/t/${OTHER_SLUG}/tryon/jobs/${jobId}`);
  expect(crossJob.status).toBe(404);
  expect(crossJob.json.error).toContain('未找到该试摆任务');

  const crossEvents = await api(`/api/t/${OTHER_SLUG}/tryon/jobs/${jobId}/events`);
  expect(crossEvents.status).toBe(404);

  const own = await getJob(SLUG, jobId);
  expect(own.status).toBe(200);
});

test('D09-09 匿名试摆每日限额 3 次，第 4 次返回 429 并引导登录', async () => {
  const anonId = 'd09t09limit';
  const jobIds = [];
  for (let i = 1; i <= ANON_LIMIT; i += 1) {
    const r = await submitTryon(SLUG, { productId: YX_PRODUCT, anonId, customPrompt: `d09-09-${i}` });
    expect(r.status, `第 ${i} 次应成功: ${r.text}`).toBe(201);
    jobIds.push(r.json.data.jobId);
  }
  const blocked = await submitTryon(SLUG, { productId: YX_PRODUCT, anonId, customPrompt: 'd09-09-over' });
  expect(blocked.status).toBe(429);
  expect(blocked.json.success).toBe(false);
  expect(blocked.json.code).toBe('LOGIN_REQUIRED_FOR_MORE_TRYON');
  expect(blocked.json.requireLogin).toBe(true);
  expect(blocked.json.limit).toBe(ANON_LIMIT);
  expect(blocked.json.used).toBe(ANON_LIMIT);
  expect(blocked.json.error).toContain('登录');
  expect(blocked.headers.get('retry-after')).toBeTruthy();
  await Promise.all(jobIds.map((id) => waitJob(SLUG, id)));
});

test('D09-10 试摆历史按手机号可查：本人可查全量、他人 403、游客仅见脱敏号', async () => {
  const phone = '13900009109';
  const { headers } = await loginCustomer(SLUG, phone);
  const created = await submitTryon(SLUG, { productId: YX_PRODUCT, customPrompt: 'd09-10-history' }, headers);
  expect(created.status).toBe(201);
  const jobId = created.json.data.jobId;
  const job = await waitJob(SLUG, jobId, 15000, headers);
  expect(job.status).toBe('completed');
  expect(job.userId).toBeTruthy();

  const mine = await api(`/api/t/${SLUG}/tryon/history?phone=${phone}`, { headers });
  expect(mine.status).toBe(200);
  expect(mine.json.data.phone).toBe(phone);
  expect(mine.json.data.maskedPhone).toBe('139****9109');
  expect(mine.json.data.total).toBeGreaterThanOrEqual(1);
  const hit = mine.json.data.jobs.find((j) => j.id === jobId);
  expect(hit).toBeTruthy();
  expect(hit.resultImageUrl).toBe(job.resultImageUrl);
  expect(hit.status).toBe('completed');

  const otherPhone = await api(`/api/t/${SLUG}/tryon/history?phone=13900009108`, { headers });
  expect(otherPhone.status).toBe(403);
  expect(otherPhone.json.error).toContain('只能查询自己手机号');

  const invalidPhone = await api(`/api/t/${SLUG}/tryon/history?phone=12345`, { headers });
  expect(invalidPhone.status).toBe(400);
  expect(invalidPhone.json.error).toContain('11 位');

  // 未登录游客按手机号可查但只回脱敏号；跨租户查不到本店记录
  const guest = await api(`/api/t/${SLUG}/tryon/history?phone=${phone}`);
  expect(guest.status).toBe(200);
  expect(guest.json.data.phone).toBe('139****9109');
  const crossTenant = await api(`/api/t/${OTHER_SLUG}/tryon/history?phone=${phone}`);
  expect(crossTenant.status).toBe(200);
  expect(crossTenant.json.data.jobs.some((j) => j.id === jobId)).toBe(false);
});

// ============================================================================
// 4. GB 45438 合规、参数校验、配额用尽
// ============================================================================
test('D09-11 试摆结果图含 GB 45438-2025 AIGC 隐式溯源元数据', async () => {
  const created = await submitTryon(SLUG, { productId: YX_PRODUCT, anonId: 'd09t11anon', customPrompt: 'd09-11' });
  const jobId = created.json.data.jobId;
  const job = await waitJob(SLUG, jobId);
  expect(job.status).toBe('completed');
  const filePath = path.join(ROOT, job.resultImageUrl);
  expect(fs.existsSync(filePath)).toBe(true);
  const meta = extractGb45438Metadata(fs.readFileSync(filePath));
  expect(meta).toBeTruthy();
  expect(meta.Label).toBe('AIGC');
  expect(meta.Standard).toBe('GB 45438-2025');
  expect(meta.ProduceID).toBe(jobId);
  expect(meta.Tenant).toBe('yinxing');
  expect(meta.Provider).toBe('local_preview');
  expect(meta.ContentProducer).toBe('yxjia-platform');
  expect(meta.CreatedAt).toBeTruthy();

  const imgRes = await fetch(`${BASE}${job.resultImageUrl}`);
  expect(imgRes.status).toBe(200);
  expect(imgRes.headers.get('content-type')).toContain('image');
});

test('D09-12 缺少 productId 返回 400 人话提示', async () => {
  const missing = await api(`/api/t/${SLUG}/tryon/jobs`, { method: 'POST', body: { anonId: 'd09t12anon' } });
  expect(missing.status).toBe(400);
  expect(missing.json.success).toBe(false);
  expect(missing.json.error).toBe('请选择要试摆的商品');

  const blank = await api(`/api/t/${SLUG}/tryon/jobs`, { method: 'POST', body: { productId: '   ', anonId: 'd09t12anon' } });
  expect(blank.status).toBe(400);
  expect(blank.json.error).toContain('请选择要试摆的商品');
});

test('D09-13 不存在的商品或跨租户商品返回 404', async () => {
  const ghost = await api(`/api/t/${SLUG}/tryon/jobs`, { method: 'POST', body: { productId: 'p_does_not_exist_d09', anonId: 'd09t13anon' } });
  expect(ghost.status).toBe(404);
  expect(ghost.json.success).toBe(false);
  expect(ghost.json.error).toContain('未找到该商品');

  const cross = await api(`/api/t/${SLUG}/tryon/jobs`, { method: 'POST', body: { productId: SH_PRODUCT, anonId: 'd09t13anon' } });
  expect(cross.status).toBe(404);
  expect(cross.json.error).toContain('不属于当前展厅');

  const valid = await api(`/api/t/${SLUG}/tryon/jobs`, { method: 'POST', body: { productId: YX_PRODUCT, anonId: 'd09t13anon', customPrompt: 'd09-13' } });
  expect(valid.status).toBe(201);
  await waitJob(SLUG, valid.json.data.jobId);
});

test('D09-14 门店试摆配额用尽时返回 429 人话提示', async () => {
  updateDb('UPDATE subscriptions SET quota_tryon_used = quota_tryon_total, addon_tryon_balance = 0 WHERE tenant_id = ?', 't_nankang_songhe');
  const sub = readSubscription('t_nankang_songhe');
  expect(sub.quota_tryon_used).toBe(sub.quota_tryon_total);

  const r = await api(`/api/t/nankang-songhe/tryon/jobs`, {
    method: 'POST',
    body: { productId: SH_PRODUCT, anonId: 'd09t14anon', customPrompt: 'd09-14' },
  });
  expect(r.status).toBe(429);
  expect(r.json.success).toBe(false);
  expect(r.json.code).toBe('QUOTA_EXCEEDED');
  expect(r.json.error).toContain('额度已用完');
  expect(r.json.error).toContain('顾问');
  expect(r.headers.get('retry-after')).toBeTruthy();
  const row = readDb('SELECT COUNT(*) AS cnt FROM tryon_jobs WHERE anon_id = ?', 'd09t14anon');
  expect(row.cnt).toBe(0);
});

// ============================================================================
// 5. 端云推理任务（edge inference tasks）
// ============================================================================
test('D09-15 edge inference task 创建返回 201、traceId 并落库', async () => {
  const taskId = `tsk_d09_create_${Date.now()}`;
  const reqId = 'd09-trace-create-01';
  const r = await api(`/api/t/${SLUG}/inference/tasks`, {
    method: 'POST',
    headers: { 'X-Request-Id': reqId },
    body: {
      taskId,
      sessionId: 'ses_d09_15',
      toolName: 'render_furniture_placement',
      generationTrack: 'real_sku_tryon',
      mode: 'local',
      provider: 'local_compositor',
      modelId: 'local/compositor-v1',
      capability: 'deterministic_compose',
      inputArtifacts: ['local://idb/yxjia-local-artifacts-v1/art_room_1'],
      constraints: { allowCloudUpload: false, commercialOnly: true, requireGb45438: true },
      metrics: { initMs: 120, inferenceMs: 900, costMicroCny: 0 },
      anonId: 'd09t15anon',
    },
  });
  expect(r.status).toBe(201);
  expect(r.json.success).toBe(true);
  const d = r.json.data;
  expect(d.taskId).toBe(taskId);
  expect(d.tenantId).toBe('t_yinxing');
  expect(d.tenantSlug).toBe(SLUG);
  expect(d.status).toBe('queued');
  expect(d.traceId).toBe(reqId);
  expect(d.createdAt).toBeTruthy();

  const row = readDb('SELECT id, tenant_id, status, trace_id, anon_id FROM inference_tasks WHERE id = ?', taskId);
  expect(row).toBeTruthy();
  expect(row.tenant_id).toBe('t_yinxing');
  expect(row.status).toBe('queued');
  expect(row.trace_id).toBe(reqId);
  expect(row.anon_id).toBe('d09t15anon');
});

test('D09-16 edge inference task PATCH 同步终态，终态后重复同步 409', async () => {
  const taskId = `tsk_d09_patch_${Date.now()}`;
  const created = await api(`/api/t/${SLUG}/inference/tasks`, {
    method: 'POST',
    body: { taskId, sessionId: 'ses_d09_16', toolName: 'render_furniture_placement', anonId: 'd09t16anon' },
  });
  expect(created.status).toBe(201);
  const traceId = created.json.data.traceId;

  const patched = await api(`/api/t/${SLUG}/inference/tasks/${taskId}`, {
    method: 'PATCH',
    body: {
      status: 'completed',
      progressPct: 100,
      qualityScore: 0.91,
      outputArtifacts: ['local://idb/yxjia-local-artifacts-v1/art_out_1'],
      metrics: { inferenceMs: 1500, cacheHit: false },
    },
  });
  expect(patched.status).toBe(200);
  expect(patched.json.success).toBe(true);
  const p = patched.json.data;
  expect(p.taskId).toBe(taskId);
  expect(p.status).toBe('completed');
  expect(p.progressPct).toBe(100);
  expect(p.qualityScore).toBe(0.91);
  expect(p.costMicroCny).toBe(0);
  expect(p.finishedAt).toBeTruthy();
  expect(p.traceId).toBe(traceId);

  const row = readDb('SELECT status, progress_pct, output_artifact_ref_json, finished_at FROM inference_tasks WHERE id = ?', taskId);
  expect(row.status).toBe('completed');
  expect(row.progress_pct).toBe(100);
  expect(JSON.parse(row.output_artifact_ref_json)).toEqual(['local://idb/yxjia-local-artifacts-v1/art_out_1']);
  expect(row.finished_at).toBeTruthy();

  const again = await api(`/api/t/${SLUG}/inference/tasks/${taskId}`, { method: 'PATCH', body: { status: 'failed' } });
  expect(again.status).toBe(409);
  expect(again.json.code).toBe('TASK_ALREADY_FINALIZED');
});

test('D09-17 edge inference task 跨租户 PATCH 404 且列表不串租户', async () => {
  const taskId = `tsk_d09_cross_${Date.now()}`;
  const anonId = 'd09t17anon';
  const created = await api(`/api/t/${SLUG}/inference/tasks`, {
    method: 'POST',
    body: { taskId, sessionId: 'ses_d09_17', toolName: 'render_furniture_placement', anonId },
  });
  expect(created.status).toBe(201);

  const crossPatch = await api(`/api/t/${OTHER_SLUG}/inference/tasks/${taskId}`, {
    method: 'PATCH',
    body: { status: 'completed' },
  });
  expect(crossPatch.status).toBe(404);
  expect(crossPatch.json.code).toBe('TASK_NOT_FOUND');

  const crossList = await api(`/api/t/${OTHER_SLUG}/inference/tasks?anonId=${anonId}`);
  expect(crossList.status).toBe(200);
  expect(crossList.json.data.tasks.some((t) => t.taskId === taskId)).toBe(false);

  const ownList = await api(`/api/t/${SLUG}/inference/tasks?anonId=${anonId}`);
  expect(ownList.status).toBe(200);
  const hit = ownList.json.data.tasks.find((t) => t.taskId === taskId);
  expect(hit).toBeTruthy();
  expect(hit.tenantId).toBe('t_yinxing');
  expect(hit.status).toBe('queued');

  const row = readDb('SELECT status FROM inference_tasks WHERE id = ?', taskId);
  expect(row.status).toBe('queued');
});

test('D09-18 edge inference task 列表支持 limit/offset 分页且无重叠', async () => {
  const anonId = 'd09t18pager';
  const taskIds = [];
  for (let i = 1; i <= 3; i += 1) {
    const taskId = `tsk_d09_page_${i}_${Date.now()}`;
    const r = await api(`/api/t/${SLUG}/inference/tasks`, {
      method: 'POST',
      body: { taskId, sessionId: 'ses_d09_18', toolName: 'render_furniture_placement', anonId },
    });
    expect(r.status).toBe(201);
    taskIds.push(taskId);
    await sleep(15);
  }

  const page1 = await api(`/api/t/${SLUG}/inference/tasks?anonId=${anonId}&limit=2&offset=0`);
  expect(page1.status).toBe(200);
  expect(page1.json.data.limit).toBe(2);
  expect(page1.json.data.offset).toBe(0);
  expect(page1.json.data.tasks).toHaveLength(2);
  expect(page1.json.data.tasks[0].taskId).toBe(taskIds[2]);

  const page2 = await api(`/api/t/${SLUG}/inference/tasks?anonId=${anonId}&limit=2&offset=2`);
  expect(page2.status).toBe(200);
  expect(page2.json.data.tasks).toHaveLength(1);
  expect(page2.json.data.tasks[0].taskId).toBe(taskIds[0]);

  const merged = [...page1.json.data.tasks, ...page2.json.data.tasks].map((t) => t.taskId);
  expect(new Set(merged).size).toBe(3);
  expect(merged.sort()).toEqual([...taskIds].sort());

  const capped = await api(`/api/t/${SLUG}/inference/tasks?anonId=${anonId}&limit=999`);
  expect(capped.status).toBe(200);
  expect(capped.json.data.limit).toBe(100);
});

// ============================================================================
// 6. 上传校验与并发去重
// ============================================================================
test('D09-19 上传房间图校验文件类型与大小（非图片 400、超 15MB 413、合法图片 201）', async () => {
  const badFd = new FormData();
  badFd.append('room', new Blob(['this is not an image'], { type: 'text/plain' }), 'note.txt');
  badFd.append('anonId', 'd09t19anon');
  const bad = await fetch(`${BASE}/api/t/${SLUG}/rooms`, { method: 'POST', body: badFd });
  expect(bad.status).toBe(400);
  const badJson = await bad.json();
  expect(badJson.success).toBe(false);
  expect(badJson.error).toContain('JPG');

  const bigBuf = Buffer.alloc(15 * 1024 * 1024 + 2048, 1);
  const bigFd = new FormData();
  bigFd.append('room', new Blob([bigBuf], { type: 'image/jpeg' }), 'big.jpg');
  bigFd.append('anonId', 'd09t19anon');
  const big = await fetch(`${BASE}/api/t/${SLUG}/rooms`, { method: 'POST', body: bigFd });
  expect(big.status).toBe(413);
  const bigJson = await big.json();
  expect(bigJson.success).toBe(false);

  const imgBuf = fs.readFileSync(path.join(ROOT, 'src', 'images', 'sofa-1.jpg'));
  const okFd = new FormData();
  okFd.append('room', new Blob([imgBuf], { type: 'image/jpeg' }), 'living-room.jpg');
  okFd.append('anonId', 'd09t19anon');
  const okRes = await fetch(`${BASE}/api/t/${SLUG}/rooms`, { method: 'POST', body: okFd });
  expect(okRes.status).toBe(201);
  const okJson = await okRes.json();
  expect(okJson.success).toBe(true);
  expect(okJson.data.roomId).toMatch(/^room_/);
  expect(okJson.data.roomUrl).toMatch(/^\/uploads\/tenants\/t_yinxing\/rooms\//);
  expect(okJson.data.sha256).toMatch(/^[0-9a-f]{64}$/);
  expect(fs.existsSync(path.join(ROOT, okJson.data.roomUrl))).toBe(true);
  trackUrl(okJson.data.roomUrl);
});

test('D09-20 并发重复提交同参数任务去重：复用/缓存且不重复扣配额', async () => {
  const anonId = 'd09t20anon';
  const payload = { productId: YX_PRODUCT, anonId, customPrompt: 'd09-20-dedupe' };
  const before = readSubscription('t_yinxing');

  const [r1, r2] = await Promise.all([
    submitTryon(SLUG, payload),
    submitTryon(SLUG, payload),
  ]);
  expect(r1.status).toBe(201);
  expect(r2.status).toBe(201);
  const d1 = r1.json.data;
  const d2 = r2.json.data;
  // 并发时第二请求应被去重（同 jobId）或已命中缓存；两者都不允许重复建非缓存任务
  expect(d2.deduped || d2.cacheHit).toBe(true);
  if (d2.deduped) {
    expect(d2.jobId).toBe(d1.jobId);
    expect(d2.cacheHit).toBe(false);
  }

  const rows = readDb('SELECT COUNT(*) AS cnt FROM tryon_jobs WHERE anon_id = ? AND cache_hit = 0', anonId);
  expect(rows.cnt).toBe(1);

  const job = await waitJob(SLUG, d1.jobId);
  expect(job.status).toBe('completed');
  expect(job.resultGrade).toBe('preview_fallback');
  // 若第二请求命中缓存，等其对应的缓存行也是 completed
  if (d2.jobId !== d1.jobId) await waitJob(SLUG, d2.jobId);
  await sleep(50);
  const after = readSubscription('t_yinxing');
  expect(after.quota_tryon_used).toBe(before.quota_tryon_used);
  expect(after.addon_tryon_balance).toBe(before.addon_tryon_balance);
});
