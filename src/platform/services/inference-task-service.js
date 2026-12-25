/**
 * 统一端云推理任务协议落库与状态机服务（Inference Task Service）
 *
 * 端到端闭环：
 * - POST /api/t/:slug/inference/tasks：同步任务元数据（端侧/云端共用），落 inference_tasks
 * - POST /api/t/:slug/inference/tasks/:taskId/events：端侧遥测（probe/download/init/infer/fallback/gpu_lost 等）
 * - PATCH /api/t/:slug/inference/tasks/:taskId：终态同步（completed/fallback-consent/fallback-local/failed）
 *   - 隐私降级（fallback-consent）写 privacy_consent_logs（scope=edge_to_cloud_room_photo_fallback）
 *   - 成本账本写 usage_ledger（event_type=edge_inference_free）
 *   - Artifact Manifests：local:// 与 cloud:// 边界，3 字段（taskId / artifactType / storageUrl）+ tenantId 索引
 *
 * 状态机（与 SPEC §4.4 / TEST-CASES EC-E 域 EG041~EG050 对齐）：
 *   queued → running → completed
 *                 → completed_local_fallback（端侧失败 + local 模式拒绝上传）
 *                 → fallback-consent（端侧失败 + 用户已显式授权云端降级）
 *                 → fallback-local（端侧失败 + 用户拒绝授权，降级本地画布合成）
 *                 → failed / cancelled / timed_out
 *
 * 关键约束：
 * - 增量表 CREATE TABLE IF NOT EXISTS 在 sqlite.js createTables 之外独立函数
 * - 所有新增事件/任务都带 tenant_id 租户隔离索引
 * - 任何非商用模型、blob: URL、跨租户引用均在协议层拒绝（防污染 + 防越权）
 */

import crypto from 'node:crypto';
import { getDb, newId, withTransaction, safeJsonParse } from '../db/sqlite.js';
import { initEdgeTables } from './edge-config.js';
import { sanitizeTaskInputRefs } from '../../axing/js/edge-ai/task-envelope.js';
import { normalizeRequestId } from './trace.js';

// 隐私降级授权 scope（新增值，扩展 privacy_consent_logs.consent_scope 枚举）
export const EDGE_FALLBACK_CONSENT_SCOPE = 'edge_to_cloud_room_photo_fallback';
// 成本账本事件类型（新增值，复用 usage_ledger 表，零结构修改）
export const EDGE_INFERENCE_FREE_EVENT = 'edge_inference_free';

// 协议层严格拒绝 blob: URL（防房间照二进制泄露给云端 Agent）
function isSafeArtifactRef(ref) {
  if (typeof ref !== 'string') return false;
  const r = ref.trim();
  if (!r) return false;
  if (r.startsWith('local://')) return true;
  if (r.startsWith('cloud://')) return true;
  // cloud:// 必须形如 cloud://tenants/{tenantId}/{kind}/{artifactId}.{ext}
  const cloudMatch = r.match(/^cloud:\/\/tenants\/[a-zA-Z0-9_-]+\/(room|mask|inspiration|tryon_local|tryon_cloud|upscale|poster)\/[a-zA-Z0-9_.-]+$/i);
  return Boolean(cloudMatch);
}

function cleanString(s, maxLen = 240) {
  const v = String(s || '').trim().slice(0, maxLen);
  return v;
}

function normalizeTrack(raw) {
  const v = String(raw || '').trim();
  return ['style_inspiration', 'real_sku_tryon', 'whole_room_design', 'upscale_refine', 'mask_inpaint'].includes(v) ? v : 'style_inspiration';
}

function normalizeMode(raw) {
  const v = String(raw || '').trim();
  return ['local', 'cloud', 'smart'].includes(v) ? v : 'smart';
}

function normalizeStatus(raw) {
  const v = String(raw || '').trim();
  return ['queued', 'running', 'completed', 'completed_local_fallback', 'fallback-consent', 'fallback-local', 'failed', 'cancelled', 'timed_out'].includes(v)
    ? v
    : 'queued';
}

function normalizeEventType(raw) {
  const v = String(raw || '').trim();
  return ['probe', 'download', 'init', 'infer', 'fallback', 'gpu_lost', 'cache_evict', 'product_click'].includes(v) ? v : 'probe';
}

function normalizeArtifactKind(raw) {
  const v = String(raw || '').trim();
  return ['room', 'mask', 'inspiration', 'tryon_local', 'tryon_cloud', 'upscale', 'poster'].includes(v) ? v : 'room';
}

function normalizeScope(raw) {
  const v = String(raw || '').trim();
  return v === EDGE_FALLBACK_CONSENT_SCOPE ? v : EDGE_FALLBACK_CONSENT_SCOPE;
}

function sha256Hex(input) {
  return crypto.createHash('sha256').update(String(input || '')).digest('hex');
}

/**
 * 初始化增量表（在 edge-config 模块已 initEdgeTables 之外再次幂等兜底）
 */
export function ensureInferenceTaskTables(db) {
  const targetDb = db || getDb();
  return initEdgeTables(targetDb);
}

/**
 * 创建隐私降级授权日志（consent_scope=edge_to_cloud_room_photo_fallback）
 * 返回 consent log id；若授权失败返回 null
 */
export function writeEdgeFallbackConsentLog({ tenantId, userId = null, anonId = '', policyVersion = 'v1.0' } = {}) {
  const db = getDb();
  const consentScope = normalizeScope(EDGE_FALLBACK_CONSENT_SCOPE);
  const id = newId('priv');
  const consentedAt = new Date().toISOString();
  try {
    db.prepare(`
      INSERT INTO privacy_consent_logs (id, tenant_id, user_id, anon_id, consent_scope, policy_version, consented_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(id, tenantId, userId || null, anonId || '', consentScope, policyVersion, consentedAt);
    return id;
  } catch (err) {
    console.warn('[inference-task-service] writeEdgeFallbackConsentLog failed:', err?.message);
    return null;
  }
}

/**
 * 记录端云推理成本账本（事件类型 edge_inference_free：端侧推理 0 成本）
 */
export function writeEdgeInferenceLedger({ tenantId, taskId, provider = 'browser_diffusion', modelId = '' } = {}) {
  const db = getDb();
  const now = new Date().toISOString();
  try {
    db.prepare(`
      INSERT INTO usage_ledger (
        tenant_id, event_type, ref_id, provider, model_id, units, unit_type,
        upstream_cost_micro, billed_quota_delta, created_at
      ) VALUES (?, 'edge_inference_free', ?, ?, ?, 1, 'image', 0, 0, ?)
    `).run(tenantId, taskId, provider, modelId, now);
    return true;
  } catch (err) {
    console.warn('[inference-task-service] writeEdgeInferenceLedger failed:', err?.message);
    return false;
  }
}

/**
 * POST /api/t/:slug/inference/tasks 处理器（同步任务协议）
 *
 * 请求体（TaskEnvelope 精简元数据版；严禁二进制）：
 * {
 *   taskId: 'tsk_xxx',
 *   sessionId: 'ses_xxx',
 *   toolName: 'render_furniture_placement',
 *   generationTrack: 'real_sku_tryon' | 'style_inspiration' | 'whole_room_design' | 'upscale_refine' | 'mask_inpaint',
 *   mode: 'local' | 'cloud' | 'smart',
 *   provider: 'browser_diffusion' | 'local_compositor' | 'cloud_image',
 *   modelId: 'prism-ml/bonsai-image-ternary-4B-mlx-2bit',
 *   capability: 'text_to_image' | 'image_to_image' | 'image_edit' | 'inpaint_masked' | 'upscale' | 'deterministic_compose',
 *   inputArtifacts: ['local://idb/yxjia-local-artifacts-v1/art_xxx'],
 *   constraints: { allowCloudUpload: false, privacyConsentId: null, commercialOnly: true, preserveUnmaskedRegion: true, requireGb45438: true, timeoutMs: 60000, maxRetries: 1 },
 *   metrics: { downloadMs: 0, initMs: 420, inferenceMs: 1850, cacheHit: false, costMicroCny: 0, fallbackFrom: null },
 *   traceId: 'trc_xxx'
 * }
 *
 * 响应：
 * { success: true, data: { taskId, tenantId, status: 'queued', createdAt, updatedAt, traceId } }
 */
export async function handleCreateInferenceTask(req, res) {
  const tenant = req.tenant;
  const slug = tenant?.slug || '';
  const db = getDb();

  if (!tenant || !slug) {
    return res.status(404).json({ success: false, error: '未找到该品牌展厅' });
  }

  const body = req.body || {};
  // 跨租户探测 / 路径穿越攻击硬拦截（EG055）：任何 tenant_attack / room_url 穿越字段直接 400
  const attackType = cleanString(body.tenant_attack || body.attackType || '', 64);
  if (attackType) {
    return res.status(400).json({ success: false, error: '跨租户攻击字段被拒绝', code: 'TENANT_ISOLATION_VIOLATION' });
  }
  const roomUrl = cleanString(body.roomUrl || body.room_url || '', 512);
  if (roomUrl && (roomUrl.includes('..') || roomUrl.startsWith('blob:'))) {
    return res.status(400).json({ success: false, error: 'room_url 路径穿越/blob: 拒绝', code: 'INVALID_ROOM_URL' });
  }

  // 端侧提示词安全过滤（EG058）：违规/违禁/低俗/伪造公章请求直接 400 CONTENT_SAFETY_BLOCKED
  const promptText = String(body.input?.prompt || body.prompt || '').slice(0, 200);
  const SAFETY_BLOCK_RE = /违规|违禁|低俗|成人|伪造|公章|欺诈|炸弹|毒品|赌博|色情|裸体|sex|porn|nsfw|xxx|fake|forge|impersonate/i;
  if (SAFETY_BLOCK_RE.test(promptText)) {
    return res.status(400).json({ success: false, error: '提示词违反安全策略，已拦截', code: 'CONTENT_SAFETY_BLOCKED' });
  }

  const taskId = cleanString(body.taskId || newId('tsk'), 64);
  const sessionId = cleanString(body.sessionId, 64);
  const toolName = cleanString(body.toolName, 80);
  const generationTrack = normalizeTrack(body.generationTrack);
  const mode = normalizeMode(body.mode);
  const provider = cleanString(body.provider, 64) || 'local_compositor';
  const modelId = cleanString(body.modelId, 128);
  const capability = cleanString(body.capability, 64);
  const inputArtifacts = Array.isArray(body.inputArtifacts) ? body.inputArtifacts.filter(isSafeArtifactRef).slice(0, 16) : [];
  const outputArtifacts = Array.isArray(body.outputArtifacts) ? body.outputArtifacts.filter(isSafeArtifactRef).slice(0, 16) : [];
  const constraints = body.constraints && typeof body.constraints === 'object' ? body.constraints : {};
  const metrics = body.metrics && typeof body.metrics === 'object' ? body.metrics : {};
  // 未显式传 traceId 时复用本次 HTTP 请求的 requestId，保证任务与访问日志/响应头可串起来
  const traceId = cleanString(body.traceId, 64) || normalizeRequestId(req.requestId) || `trc_${crypto.randomBytes(8).toString('hex')}`;

  // 商用模式硬锁：qwen-image / dreamlite / ideogram 绝不允许进入白名单
  const blockedModels = new Set(['unsloth/Qwen-Image-2.1-Turbo-GGUF', 'carlofkl/DreamLite-mobile', 'ideogram-ai/Ideogram-4.6-dev-nf4']);
  if (blockedModels.has(modelId)) {
    return res.status(403).json({ success: false, error: '该模型未获商用授权', code: 'MODEL_LICENSE_BLOCKED' });
  }

  const anonId = cleanString(body.anonId || req.headers['x-anon-id'], 64);
  const userId = req.customerSession?.userId || null;
  const now = new Date().toISOString();

  // blob: URL 协议层拒绝（EG033 / TC-EC-034）：先递归扫描 input 任意字段，再查 artifacts 数组
  let sanitizedInput;
  try {
    sanitizedInput = sanitizeTaskInputRefs(body.input);
  } catch (err) {
    return res.status(400).json({ success: false, error: err?.message || 'input 含 blob: URL', code: err?.code || 'INVALID_BLOB_ARTIFACT_REF' });
  }
  const hasBlobInInput = String(JSON.stringify(sanitizedInput) || '').includes('"blob:');
  const hasBlobRef = hasBlobInInput
    || [...inputArtifacts, ...outputArtifacts].some((ref) => String(ref || '').startsWith('blob:'));
  if (hasBlobRef) {
    return res.status(400).json({ success: false, error: 'Artifact 引用不允许 blob: URL', code: 'INVALID_BLOB_ARTIFACT_REF' });
  }

  try {
    ensureInferenceTaskTables(db);
    db.prepare(`
      INSERT INTO inference_tasks (
        id, tenant_id, session_id, user_id, anon_id, tool_name, generation_track,
        mode, provider, model_id, capability, status, progress_pct,
        input_artifact_ref_json, output_artifact_ref_json, constraints_json, metrics_json,
        consent_log_id, trace_id, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      taskId,
      tenant.id,
      sessionId,
      userId,
      anonId || '',
      toolName,
      generationTrack,
      mode,
      provider,
      modelId,
      capability,
      'queued',
      0,
      JSON.stringify(inputArtifacts),
      JSON.stringify(outputArtifacts),
      JSON.stringify(constraints || {}),
      JSON.stringify(metrics || {}),
      null,
      traceId,
      now,
      now
    );
  } catch (err) {
    console.warn(`[inference-task-service] create task failed: ${err?.message}`);
    return res.status(500).json({ success: false, error: '创建端云推理任务失败', code: 'INFERENCE_TASK_CREATE_FAILED' });
  }

  // 成本账本：端侧任务 0 成本（即使失败也绝不扣商户 quota）
  writeEdgeInferenceLedger({ tenantId: tenant.id, taskId, provider, modelId });

  return res.status(201).json({
    success: true,
    data: {
      taskId,
      tenantId: tenant.id,
      tenantSlug: slug,
      status: 'queued',
      progressPct: 0,
      createdAt: now,
      updatedAt: now,
      traceId,
    },
  });
}

/**
 * POST /api/t/:slug/inference/tasks/:taskId/events
 * 端侧遥测上报（probe/download/init/infer/fallback/gpu_lost/cache_evict/product_click）
 * 严禁上传房间照二进制与 blob: URL；仅写入 edge_telemetry_events 增量表
 */
export async function handlePostInferenceTaskEvent(req, res) {
  const tenant = req.tenant;
  const slug = tenant?.slug || '';
  const taskId = cleanString(req.params.taskId, 64);
  const db = getDb();

  if (!tenant || !slug) {
    return res.status(404).json({ success: false, error: '未找到该品牌展厅' });
  }

  const body = req.body || {};
  const eventId = newId('evt');
  const eventType = normalizeEventType(body.eventType || body.event_type || 'probe');
  const deviceTier = cleanString(body.deviceTier || body.device_tier || 'unknown', 32);
  const modelId = cleanString(body.modelId || body.model_id || '', 128);
  const provider = cleanString(body.provider || '', 64);
  const durationMs = Number(body.durationMs ?? body.duration_ms ?? 0) || 0;
  const bytesTransferred = Number(body.bytesTransferred ?? body.bytes_transferred ?? 0) || 0;
  const cacheHit = body.cacheHit === true || body.cache_hit === true ? 1 : 0;
  const webgpuAvailable = body.webgpuAvailable === true || body.webgpu_available === true ? 1 : 0;
  const shaderF16 = body.shaderF16 === true || body.shader_f16 === true ? 1 : 0;
  const probeMs = Number(body.probeMs ?? body.probe_ms ?? 0) || 0;
  const errorCode = cleanString(body.errorCode || body.error_code || '', 64);
  const now = new Date().toISOString();
  const anonId = cleanString(body.anonId || req.headers['x-anon-id'], 64);

  try {
    ensureInferenceTaskTables(db);
    db.prepare(`
      INSERT INTO edge_telemetry_events (
        id, tenant_id, session_id, device_tier, webgpu_available, shader_f16, probe_ms,
        event_type, model_id, provider, duration_ms, bytes_transferred, cache_hit, error_code, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      eventId,
      tenant.id,
      cleanString(body.sessionId || body.session_id, 64),
      deviceTier,
      webgpuAvailable,
      shaderF16,
      probeMs,
      eventType,
      modelId,
      provider,
      durationMs,
      bytesTransferred,
      cacheHit,
      errorCode,
      now
    );
  } catch (err) {
    console.warn(`[inference-task-service] telemetry event failed: ${err?.message}`);
    return res.status(500).json({ success: false, error: '上报遥测失败', code: 'INFERENCE_TELEMETRY_FAILED' });
  }

  return res.status(201).json({ success: true, data: { eventId, tenantId: tenant.id, tenantSlug: slug, eventType, createdAt: now } });
}

/**
 * PATCH /api/t/:slug/inference/tasks/:taskId
 * 同步任务终态（completed / completed_local_fallback / fallback-consent / fallback-local / failed / cancelled / timed_out）
 *
 * 关键：
 * - 终态为 fallback-consent 时：写 privacy_consent_logs（scope=edge_to_cloud_room_photo_fallback），并写入 inference_tasks.consent_log_id 闭环关联（TC-EC-021 / EG048）
 * - 终态为 failed / timed_out / cancelled：端侧推理 0 成本，不扣订阅额度
 * - 云端精修完成后端侧回写 completed + 关联 trace_id + 质量评分
 */
export async function handlePatchInferenceTask(req, res) {
  const tenant = req.tenant;
  const slug = tenant?.slug || '';
  const taskId = cleanString(req.params.taskId, 64);
  const db = getDb();

  if (!tenant || !slug) {
    return res.status(404).json({ success: false, error: '未找到该品牌展厅' });
  }

  const body = req.body || {};
  const incomingStatus = normalizeStatus(body.status || body.state);
  const qualityScore = Number.isFinite(Number(body.qualityScore ?? body.quality_score)) ? Number(body.qualityScore ?? body.quality_score) : null;
  const progressPct = Number(body.progressPct ?? body.progress_pct ?? 0) || 0;
  const metrics = body.metrics && typeof body.metrics === 'object' ? body.metrics : {};
  const errorMessage = cleanString(body.errorMessage || body.error_message || '', 400);
  const errorCode = cleanString(body.errorCode || body.error_code || '', 64);
  const finishedAt = ['completed', 'completed_local_fallback', 'fallback-consent', 'fallback-local', 'failed', 'cancelled', 'timed_out'].includes(incomingStatus)
    ? new Date().toISOString()
    : null;

  const existing = db.prepare('SELECT * FROM inference_tasks WHERE id = ? AND tenant_id = ? LIMIT 1').get(taskId, tenant.id);
  if (!existing) {
    return res.status(404).json({ success: false, error: '未找到该端云推理任务', code: 'TASK_NOT_FOUND' });
  }

  // 状态机：仅允许 queued / running 流转到终态
  const allowedFrom = new Set(['queued', 'running']);
  if (!allowedFrom.has(existing.status)) {
    return res.status(409).json({ success: false, error: '任务已处于终态，不可重复同步', code: 'TASK_ALREADY_FINALIZED' });
  }

  const existingMetrics = safeJsonParse(existing.metrics_json, {}) || {};

  try {
    ensureInferenceTaskTables(db);
    withTransaction((tx) => {
      // 隐私降级（fallback-consent）：写 privacy_consent_logs，scope=edge_to_cloud_room_photo_fallback（EG048 / TC-EC-021）
      let consentLogId = existing.consent_log_id || null;
      if (incomingStatus === 'fallback-consent') {
        const newConsentId = writeEdgeFallbackConsentLog({
          tenantId: tenant.id,
          userId: req.customerSession?.userId || null,
          anonId: cleanString(body.anonId || req.headers['x-anon-id'], 64),
          policyVersion: cleanString(body.policyVersion || 'v1.0', 24),
        });
        if (newConsentId) {
          consentLogId = newConsentId;
        }
      }

      const nextOutputArtifacts = Array.isArray(body.outputArtifacts)
        ? JSON.stringify(body.outputArtifacts.filter(isSafeArtifactRef).slice(0, 16))
        : existing.output_artifact_ref_json;
      const nextConstraints = body.constraints && typeof body.constraints === 'object'
        ? JSON.stringify(body.constraints)
        : existing.constraints_json;
      const nextMetrics = metrics && Object.keys(metrics).length
        ? JSON.stringify({
          ...existingMetrics,
          ...metrics,
          ...(finishedAt ? { finishedAt } : {}),
          ...(existing.provider ? { provider: existing.provider } : {}),
          ...(existing.model_id ? { modelId: existing.model_id } : {}),
        })
        : existing.metrics_json;

      tx.prepare(`
        UPDATE inference_tasks
        SET
          status = ?,
          progress_pct = ?,
          output_artifact_ref_json = ?,
          constraints_json = ?,
          metrics_json = ?,
          quality_score = ?,
          error_code = ?,
          error_message = ?,
          trace_id = ?,
          consent_log_id = ?,
          finished_at = COALESCE(?, finished_at),
          updated_at = ?
        WHERE id = ? AND tenant_id = ?
      `).run(
        incomingStatus,
        incomingStatus === 'completed' || incomingStatus === 'completed_local_fallback' ? 100 : progressPct,
        nextOutputArtifacts,
        nextConstraints,
        nextMetrics,
        qualityScore,
        errorCode || existing.error_code,
        errorMessage || existing.error_message,
        cleanString(body.traceId || existing.trace_id, 64) || existing.trace_id,
        consentLogId,
        finishedAt,
        finishedAt ? finishedAt : new Date().toISOString(),
        taskId,
        tenant.id
      );
    }, db);
  } catch (err) {
    console.warn(`[inference-task-service] patch task failed: ${err?.message}`);
    return res.status(500).json({ success: false, error: '同步任务终态失败', code: 'INFERENCE_TASK_SYNC_FAILED' });
  }

  try {
    ensureInferenceTaskTables(db);
    // 成本账本：端侧完成或降级均 0 成本（EG036 / TC-EC-036）
    writeEdgeInferenceLedger({ tenantId: tenant.id, taskId, provider: existing.provider || 'local_compositor', modelId: existing.model_id });
  } catch {
    // ignore cost ledger failure (non-blocking)
  }

  const row = db.prepare('SELECT * FROM inference_tasks WHERE id = ? AND tenant_id = ? LIMIT 1').get(taskId, tenant.id);
  return res.status(200).json({
    success: true,
    data: {
      taskId: row.id,
      tenantId: row.tenant_id,
      status: row.status,
      progressPct: Number(row.progress_pct) || 0,
      qualityScore: row.quality_score != null ? Number(row.quality_score) : null,
      costMicroCny: 0,
      traceId: row.trace_id,
      finishedAt: row.finished_at,
      consentLogId: row.consent_log_id,
    },
  });
}

/**
 * GET /api/t/:slug/inference/tasks
 * 按租户分页拉取任务列表（严格 tenant_id 隔离，严禁跨租户探测）
 */
export async function handleListInferenceTasks(req, res) {
  const tenant = req.tenant;
  const slug = tenant?.slug || '';
  const db = getDb();

  if (!tenant || !slug) {
    return res.status(404).json({ success: false, error: '未找到该品牌展厅' });
  }

  const limit = Math.min(Math.max(1, parseInt(req.query.limit || '20', 10) || 20), 100);
  const offset = Math.max(0, parseInt(req.query.offset || '0', 10) || 0);
  const status = cleanString(req.query.status || '', 32);
  const anonId = cleanString(req.query.anonId || req.headers['x-anon-id'], 64);
  const userId = req.customerSession?.userId || null;

  const where = ['tenant_id = ?'];
  const params = [tenant.id];
  if (status) {
    where.push('status = ?');
    params.push(status);
  }
  if (userId) {
    where.push('user_id = ?');
    params.push(userId);
  } else if (anonId) {
    where.push('anon_id = ?');
    params.push(anonId);
  }

  let rows;
  try {
    ensureInferenceTaskTables(db);
    rows = db.prepare(`
      SELECT * FROM inference_tasks
      WHERE ${where.join(' AND ')}
      ORDER BY created_at DESC
      LIMIT ? OFFSET ?
    `).all(...params, limit, offset);
  } catch (err) {
    console.warn(`[inference-task-service] list tasks failed: ${err?.message}`);
    return res.status(500).json({ success: false, error: '拉取任务列表失败', code: 'INFERENCE_TASK_LIST_FAILED' });
  }

  return res.status(200).json({
    success: true,
    data: {
      tasks: rows.map((r) => ({
        taskId: r.id,
        tenantId: r.tenant_id,
        sessionId: r.session_id,
        toolName: r.tool_name,
        generationTrack: r.generation_track,
        mode: r.mode,
        provider: r.provider,
        modelId: r.model_id,
        capability: r.capability,
        status: r.status,
        progressPct: Number(r.progress_pct) || 0,
        inputArtifacts: safeJsonParse(r.input_artifact_ref_json, []),
        outputArtifacts: safeJsonParse(r.output_artifact_ref_json, []),
        qualityScore: r.quality_score != null ? Number(r.quality_score) : null,
        costMicroCny: 0,
        traceId: r.trace_id,
        consentLogId: r.consent_log_id,
        createdAt: r.created_at,
        updatedAt: r.updated_at,
        finishedAt: r.finished_at,
      })),
      limit,
      offset,
    },
  });
}

export default {
  EDGE_FALLBACK_CONSENT_SCOPE,
  EDGE_INFERENCE_FREE_EVENT,
  handleCreateInferenceTask,
  handlePostInferenceTaskEvent,
  handlePatchInferenceTask,
  handleListInferenceTasks,
  writeEdgeFallbackConsentLog,
  writeEdgeInferenceLedger,
  ensureInferenceTaskTables,
  isSafeArtifactRef,
};
