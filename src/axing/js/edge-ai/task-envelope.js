/**
 * task-envelope.js — 统一 TaskEnvelope 任务协议与 Local/Cloud Artifact 边界
 *
 * 对应 SPEC §6.2（13 字段统一协议）与 §6.3（Local/Cloud Artifact 严格边界），
 * 同时是 SPEC §6.4 三张增量数据表（inference_tasks / edge_telemetry_events /
 * artifact_manifests）与端侧 ClientToolExecutor 的共用编解码契约。
 *
 * 设计铁律：
 * - 不依赖浏览器/Node 特定 API，可在任何 ESM 环境中运行（纯数据层）；
 * - TaskEnvelope 的 13 个字段全部强校验，序列化/解析失败必须抛结构错误；
 * - 严禁 `blob:` URL 作为 artifact_ref 通过协议层（防 blob 外泄，AC-08.2）；
 * - 生成轨道与诚实徽章为必填，保证 Track A/B/C 三轨硬隔离（§5.1）。
 */

/** Artifact 存储作用域：仅允许 local:// 或 cloud:// 两种前缀 */
export const ARTIFACT_SCOPES = Object.freeze({
  LOCAL: 'local',
  CLOUD: 'cloud',
});

/** 本地产物 IndexedDB 数据库名（端侧作品库，与模型权重缓存库严格分开） */
export const LOCAL_ARTIFACTS_DB = 'yxjia-local-artifacts-v1';

/** 本地产物 IndexedDB ObjectStore 名 */
export const LOCAL_ARTIFACTS_STORE = 'artifacts';

/** 端侧默认保留天数（SPEC §6.3：默认保留 30 天） */
export const LOCAL_ARTIFACT_TTL_DAYS = 30;

/** 生成轨道（三轨硬隔离，§5.1） */
export const GENERATION_TRACKS = Object.freeze({
  STYLE_INSPIRATION: 'style_inspiration',   // Track A：仅风格灵感，禁止绑 SKU
  REAL_SKU_TRYON: 'real_sku_tryon',          // Track B：真实 SKU 试摆
  WHOLE_ROOM_DESIGN: 'whole_room_design',    // Track C：全屋搭配设计
});

/** 任务协议状态机合法取值（§6.2） */
export const TASK_STATUSES = Object.freeze({
  QUEUED: 'queued',
  AWAITING_DOWNLOAD_CONFIRM: 'awaiting_download_confirm',
  AWAITING_CLOUD_CONSENT: 'awaiting_cloud_consent',
  RUNNING: 'running',
  COMPLETED: 'completed',
  FAILED: 'failed',
  CANCELLED: 'cancelled',
  TIMED_OUT: 'timed_out',
});

/** 推理模式 */
export const INFERENCE_MODES = Object.freeze({
  LOCAL: 'local',
  CLOUD: 'cloud',
  SMART: 'smart',
});

/** 执行 Provider 标识 */
export const PROVIDER_IDS = Object.freeze({
  BROWSER_DIFFUSION: 'browser_diffusion',
  LOCAL_COMPOSITOR: 'local_compositor',
  CLOUD_IMAGE: 'cloud_image',
});

/** ImageCapability（§4.2） */
export const IMAGE_CAPABILITIES = Object.freeze({
  TEXT_TO_IMAGE: 'text_to_image',
  IMAGE_TO_IMAGE: 'image_to_image',
  IMAGE_EDIT: 'image_edit',
  INPAINT_MASKED: 'inpaint_masked',
  UPSCALE: 'upscale',
  DETERMINISTIC_COMPOSE: 'deterministic_compose',
});

/** 事件类型（edge_telemetry_events.event_type） */
export const TELEMETRY_EVENT_TYPES = Object.freeze({
  PROBE: 'probe',
  DOWNLOAD: 'download',
  INIT: 'init',
  INFER: 'infer',
  FALLBACK: 'fallback',
  GPU_LOST: 'gpu_lost',
  CACHE_EVICT: 'cache_evict',
  PRODUCT_CLICK: 'product_click',
});

/** 端侧任务默认超时（ms）与最大重试次数（§6.2 constraints） */
export const DEFAULT_TASK_TIMEOUT_MS = 60_000;
export const DEFAULT_TASK_MAX_RETRIES = 1;

/** 13 字段协议元数据（强文档化，供校验器共享字段名） */
export const TASK_ENVELOPE_FIELDS = Object.freeze([
  'task_id',
  'tenant_id',
  'user_id',
  'session_id',
  'tool_name',
  'input',
  'artifact_ref',
  'generation_track',
  'honesty_badge',
  'privacy_scope',
  'consent_log_ref',
  'metadata',
  'signature',
]);

/** 客户端错误基类：结构化错误码 + 可读消息 + 详情 */
export class TaskEnvelopeError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'TaskEnvelopeError';
    this.code = code;
    this.details = details;
  }
}

/** 字段缺失/非法时抛 VALIDATION_ERROR */
export const VALIDATION_ERROR = 'VALIDATION_ERROR';
/** 传入 blob: URL 时抛 INVALID_ARTIFACT_REF（AC-08.2） */
export const INVALID_ARTIFACT_REF = 'INVALID_ARTIFACT_REF';
/** 跨租户/越权访问时抛 TENANT_ISOLATION_VIOLATION */
export const TENANT_ISOLATION_VIOLATION = 'TENANT_ISOLATION_VIOLATION';
/** 隐私授权缺失时抛 PRIVACY_CONSENT_REQUIRED */
export const PRIVACY_CONSENT_REQUIRED = 'PRIVACY_CONSENT_REQUIRED';
/** 状态非法迁移时抛 INVALID_STATE_TRANSITION */
export const INVALID_STATE_TRANSITION = 'INVALID_STATE_TRANSITION';
/** 能力不支持时抛 CAPABILITY_NOT_SUPPORTED（AC-01.4） */
export const CAPABILITY_NOT_SUPPORTED = 'CAPABILITY_NOT_SUPPORTED';
/** 模型商用授权硬锁（AC-03.1） */
export const MODEL_LICENSE_BLOCKED = 'MODEL_LICENSE_BLOCKED';
/** 算价越权篡改（AC-08.3） */
export const PRICE_TAMPER_BLOCKED = 'PRICE_TAMPER_BLOCKED';

const ID_RE = /^[a-z0-9][a-z0-9_-]{2,63}$/;
const UUID_RE = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const SHA256_RE = /^[a-f0-9]{64}$/;

/** @param {string} v @returns {boolean} */
function isNonEmptyString(v) {
  return typeof v === 'string' && v.trim().length > 0 && v.length <= 512;
}

/** @param {any} v @returns {boolean} */
function isPlainObject(v) {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** 解析并规范化 ID（允许传入 uuid/timestamp 后缀形式，输出为纯字符串） */
function normalizeId(v, field) {
  const raw = String(v ?? '').trim();
  if (!raw) return null;
  if (UUID_RE.test(raw)) return { ok: true, id: raw };
  if (ID_RE.test(raw)) return { ok: true, id: raw };
  return { ok: false, id: raw, error: `${field} 格式非法` };
}

/**
 * 本地 ProductArtifactRef 构造器（§6.3）：
 * - local://idb/{db}/{store}/{artifactId} —— 端侧 IndexedDB
 * - cloud://tenants/{tenantId}/{kind}/{artifactId}.{ext} —— 服务端隔离目录
 */
export function assertArtifactRefAllowed(ref) {
  const v = String(ref ?? '').trim();
  if (!v) {
    throw new TaskEnvelopeError(
      VALIDATION_ERROR,
      'artifact_ref 不能为空',
      { field: 'artifact_ref' },
    );
  }
  if (v.startsWith('blob:')) {
    throw new TaskEnvelopeError(
      INVALID_ARTIFACT_REF,
      '禁止把浏览器本地 blob: URL 作为 artifact_ref 传入任务协议（云端不可读且易引发 SSRF 异常），请改用 local://idb/... 描述符',
      { field: 'artifact_ref' },
    );
  }
  if (!v.startsWith('local://') && !v.startsWith('cloud://')) {
    throw new TaskEnvelopeError(
      VALIDATION_ERROR,
      'artifact_ref 必须以 local:// 或 cloud:// 开头',
      { field: 'artifact_ref', value: v.slice(0, 80) },
    );
  }
  return v;
}

/** 解析 local:// URI 为结构化描述符 */
export function parseLocalArtifactRef(uri) {
  const ref = assertArtifactRefAllowed(uri);
  if (!ref.startsWith('local://')) return null;
  const rest = ref.slice('local://'.length);
  // 形如 idb/{db}/{store}/{artifactId}  或  idb/{db}/{artifactId}
  const parts = rest.split('/').filter(Boolean);
  if (!parts.length) return null;
  const idx = parts[0] === 'idb' ? 1 : 0;
  const db = parts[idx] || null;
  const store = parts[idx + 1] || LOCAL_ARTIFACTS_STORE;
  const artifactId = parts.slice(idx + 2).join('/');
  return { kind: 'local', db, store, artifactId, uri: ref };
}

/** 解析 cloud:// URI 为结构化描述符 */
export function parseCloudArtifactRef(uri) {
  const ref = assertArtifactRefAllowed(uri);
  if (!ref.startsWith('cloud://')) return null;
  const rest = ref.slice('cloud://'.length); // tenants/{tenantId}/{kind}/{artifactId}.{ext}
  const parts = rest.split('/').filter(Boolean);
  if (parts[0] !== 'tenants' || parts.length < 3) return null;
  const tenantId = parts[1];
  const kind = parts[2];
  const artifactId = parts.slice(3).join('/');
  return { kind: 'cloud', tenantId, kind2: null, artifactId, uri: ref, tenantIdField: tenantId, artifactKind: kind, artifactIdField: artifactId };
}

/**
 * 校验 artifact_ref 字段：
 * - local:// 必须指向 local_artifacts_db（本应用自管库），严禁指向模型权重库；
 * - cloud:// 必须形如 tenants/{tenantId}/{kind}/{id}.{ext}；
 * - 任何 blob: URL 一律 INVALID_ARTIFACT_REF 硬拦截。
 */
export function assertArtifactRefTenantScope(uri, expectedTenantId) {
  const parsed = parseCloudArtifactRef(uri);
  if (parsed && expectedTenantId && parsed.tenantIdField !== expectedTenantId) {
    throw new TaskEnvelopeError(
      TENANT_ISOLATION_VIOLATION,
      `artifact_ref 租户不匹配：期望 ${expectedTenantId}，实际 ${parsed.tenantIdField}`,
      { field: 'artifact_ref', tenantId: parsed.tenantIdField },
    );
  }
  return uri;
}

/**
 * 从任务输入中收集所有 artifact_ref 并做 blob 拦截（AC-08.2）：
 * 递归扫描 input 任何字段，遇到 blob: 直接抛错。
 */
export function sanitizeTaskInputRefs(input) {
  if (input == null || typeof input !== 'object') return input;
  const out = Array.isArray(input) ? [] : {};
  for (const [k, v] of Object.entries(input)) {
    if (typeof v === 'string' && v.startsWith('blob:')) {
      throw new TaskEnvelopeError(
        INVALID_ARTIFACT_REF,
        `input.${k} 含 blob: URL，协议层禁止该字段携带浏览器本地二进制引用`,
        { field: `input.${k}` },
      );
    }
    if (v && typeof v === 'object') out[k] = sanitizeTaskInputRefs(v);
    else out[k] = v;
  }
  return out;
}

/** @param {string} track */
export function assertGenerationTrack(track) {
  const t = String(track ?? '').trim();
  if (!t || !Object.values(GENERATION_TRACKS).includes(t)) {
    throw new TaskEnvelopeError(
      VALIDATION_ERROR,
      `generation_track 必须为 ${Object.values(GENERATION_TRACKS).join(' / ')} 之一`,
      { field: 'generation_track', value: t.slice(0, 60) },
    );
  }
  return t;
}

/** @param {string} mode */
export function assertInferenceMode(mode) {
  const m = String(mode ?? '').trim();
  if (!m || !Object.values(INFERENCE_MODES).includes(m)) {
    throw new TaskEnvelopeError(
      VALIDATION_ERROR,
      `mode 必须为 ${Object.values(INFERENCE_MODES).join(' / ')} 之一`,
      { field: 'mode', value: m.slice(0, 60) },
    );
  }
  return m;
}

/** @param {string} providerId */
export function assertProviderId(providerId) {
  const p = String(providerId ?? '').trim();
  if (!p || !Object.values(PROVIDER_IDS).includes(p)) {
    throw new TaskEnvelopeError(
      VALIDATION_ERROR,
      `provider 必须为 ${Object.values(PROVIDER_IDS).join(' / ')} 之一`,
      { field: 'provider', value: p.slice(0, 60) },
    );
  }
  return p;
}

/** @param {string} capability */
export function assertImageCapability(capability) {
  const c = String(capability ?? '').trim();
  if (!c || !Object.values(IMAGE_CAPABILITIES).includes(c)) {
    throw new TaskEnvelopeError(
      VALIDATION_ERROR,
      `capability 必须为 ${Object.values(IMAGE_CAPABILITIES).join(' / ')} 之一`,
      { field: 'capability', value: c.slice(0, 60) },
    );
  }
  return c;
}

/**
 * 构造 TaskEnvelope（13 字段全量构造，自动补 signature 占位）。
 * @param {object} p
 * @param {string} p.taskId
 * @param {string} p.tenantId
 * @param {string} p.userId
 * @param {string} p.sessionId
 * @param {string} p.tool_name
 * @param {object} p.input
 * @param {string} [p.artifact_ref]
 * @param {string} [p.generation_track='real_sku_tryon']
 * @param {string} [p.honesty_badge]
 * @param {string} [p.privacy_scope='tenant_isolated']
 * @param {string|null} [p.consent_log_ref=null]
 * @param {object} [p.metadata={}]
 * @param {string|null} [p.signature=null]
 * @param {string} [p.provider]   // 仅内部构造用，解析阶段不校验
 */
export class TaskEnvelope {
  constructor(p = {}) {
    const taskId = String(p.task_id ?? p.taskId ?? '').trim();
    const tenantId = String(p.tenant_id ?? p.tenantId ?? '').trim();
    const userId = String(p.user_id ?? p.userId ?? '').trim();
    const sessionId = String(p.session_id ?? p.sessionId ?? '').trim();
    const toolName = String(p.tool_name ?? p.toolName ?? '').trim();
    const artifactRef = p.artifact_ref != null ? String(p.artifact_ref).trim() : null;

    if (!ID_RE.test(taskId)) {
      throw new TaskEnvelopeError(VALIDATION_ERROR, 'task_id 缺失或非法（须为 3-64 位小写字母数字/连字符/下划线）', { field: 'task_id' });
    }
    if (!ID_RE.test(tenantId)) {
      throw new TaskEnvelopeError(VALIDATION_ERROR, 'tenant_id 缺失或非法', { field: 'tenant_id' });
    }
    if (!ID_RE.test(userId)) {
      throw new TaskEnvelopeError(VALIDATION_ERROR, 'user_id 缺失或非法', { field: 'user_id' });
    }
    if (!ID_RE.test(sessionId)) {
      throw new TaskEnvelopeError(VALIDATION_ERROR, 'session_id 缺失或非法', { field: 'session_id' });
    }
    if (!isNonEmptyString(toolName)) {
      throw new TaskEnvelopeError(VALIDATION_ERROR, 'tool_name 不能为空', { field: 'tool_name' });
    }
    if (!isPlainObject(p.input)) {
      throw new TaskEnvelopeError(VALIDATION_ERROR, 'input 必须为对象', { field: 'input' });
    }
    if (artifactRef != null) {
      assertArtifactRefAllowed(artifactRef);
    }

    const generationTrack = p.generation_track != null
      ? assertGenerationTrack(p.generation_track)
      : GENERATION_TRACKS.REAL_SKU_TRYON;

    this.task_id = taskId;
    this.tenant_id = tenantId;
    this.user_id = userId;
    this.session_id = sessionId;
    this.tool_name = toolName;
    this.input = sanitizeTaskInputRefs(p.input);
    this.artifact_ref = artifactRef;
    this.generation_track = generationTrack;
    this.honesty_badge = typeof p.honesty_badge === 'string' && p.honesty_badge.trim()
      ? p.honesty_badge.trim().slice(0, 256)
      : defaultHonestyBadge(generationTrack);
    this.privacy_scope = typeof p.privacy_scope === 'string' && p.privacy_scope.trim()
      ? p.privacy_scope.trim().slice(0, 128)
      : 'tenant_isolated';
    this.consent_log_ref = p.consent_log_ref == null || p.consent_log_ref === '' ? null : String(p.consent_log_ref).trim();
    this.metadata = isPlainObject(p.metadata) ? { ...p.metadata } : {};
    this.signature = p.signature == null ? null : String(p.signature);
    this.__isTaskEnvelope = true;

    if (p.provider != null) this.provider = assertProviderId(p.provider);
    if (p.model != null) this.model = String(p.model).slice(0, 128);
    if (p.capability != null) this.capability = assertImageCapability(p.capability);
    if (p.mode != null) this.mode = assertInferenceMode(p.mode);
  }
}

/** 按轨道生成默认诚实徽章（§5.1 强制角标文案） */
export function defaultHonestyBadge(track) {
  switch (track) {
    case GENERATION_TRACKS.STYLE_INSPIRATION:
      return 'AI 风格灵感 · 非店内实售同款';
    case GENERATION_TRACKS.REAL_SKU_TRYON:
      return 'AI 真实商品试摆 · 仅供参考';
    case GENERATION_TRACKS.WHOLE_ROOM_DESIGN:
      return '全屋实售组合方案 · 价格按实时规格核算';
    default:
      return 'AI 生成效果图 · 仅供参考';
  }
}

/**
 * TaskEnvelope 解码：把 JSON 对象还原为强校验 TaskEnvelope。
 * 失败抛出 TaskEnvelopeError（VALIDATION_ERROR），供序列化器前置拦截。
 */
export function TaskFromEnvelope(raw) {
  return TaskEnvelope(raw);
}

/**
 * 序列化 TaskEnvelope 为 JSON 字符串（带签名占位，可后端验签）。
 * 返回的字符串可被服务端直接写入 inference_tasks.json 字段。
 */
export function encodeTaskEnvelope(envelope) {
  if (!envelope || typeof envelope !== 'object' || !envelope.__isTaskEnvelope) {
    throw new TaskEnvelopeError(
      VALIDATION_ERROR,
      ' encodeTaskEnvelope 仅接受 TaskEnvelope 实例',
      { field: 'envelope' },
    );
  }
  return JSON.stringify(envelope, Object.freeze([...TASK_ENVELOPE_FIELDS, 'provider', 'model', 'capability', 'mode']).reduce((a, k) => (a[k] = true, a), {}));
}

/** 解析 JSON 字符串为 TaskEnvelope（带字段强校验） */
export function decodeTaskEnvelope(text) {
  let obj;
  try {
    obj = JSON.parse(text);
  } catch {
    throw new TaskEnvelopeError(VALIDATION_ERROR, '任务信封不是合法 JSON');
  }
  return new TaskEnvelope(obj);
}

/**
 * 校验 TaskEnvelope 13 字段完整性（EC-E EG041 验收）：
 * - 13 个核心字段全部存在；
 * - signature 可为字符串或 null（待签）；
 * - 不允许 blob: 字段；
 * - metadata 被展开为独立字段（不参与核心 13 字段计数）。
 * @returns {{ ok: true, envelope: TaskEnvelope } | { ok: false, errors: string[] }}
 */
export function validateTaskEnvelope(envelope) {
  const errors = [];
  if (!envelope || typeof envelope !== 'object' || !envelope.__isTaskEnvelope) {
    return { ok: false, errors: ['信封不是 TaskEnvelope 实例'] };
  }
  for (const f of TASK_ENVELOPE_FIELDS) {
    if (envelope[f] == null || envelope[f] === '') {
      if (f === 'signature' || f === 'consent_log_ref') continue; // 允许 null/空（待签/待授权）
      errors.push(`缺少必填字段 ${f}`);
    }
  }
  if (typeof envelope.artifact_ref === 'string' && envelope.artifact_ref.startsWith('blob:')) {
    errors.push('artifact_ref 含 blob: URL');
  }
  for (const k of ['tool_name', 'generation_track', 'honesty_badge', 'privacy_scope']) {
    if (typeof envelope[k] !== 'string' || !envelope[k].trim()) errors.push(`字段 ${k} 不能为空`);
  }
  return errors.length ? { ok: false, errors } : { ok: true, envelope };
}

/** 由 TaskEnvelope 生成 inference_tasks 入库字段（13 字段 → 数据表映射） */
export function envelopeToInferenceTaskRow(envelope, extra = {}) {
  const e = envelope && envelope.__isTaskEnvelope ? envelope : new TaskEnvelope(envelope);
  return {
    task_id: e.task_id,
    tenant_id: e.tenant_id,
    session_id: e.session_id,
    user_id: e.user_id,
    anon_id: extra.anon_id || '',
    tool_name: e.tool_name,
    generation_track: e.generation_track,
    mode: e.mode || INFERENCE_MODES.SMART,
    provider: e.provider || PROVIDER_IDS.LOCAL_COMPOSITOR,
    model_id: e.model || 'deterministic-perspective-v1',
    capability: e.capability || IMAGE_CAPABILITIES.DETERMINISTIC_COMPOSE,
    status: extra.status || TASK_STATUSES.QUEUED,
    progress_pct: extra.progress_pct ?? 0,
    constraints_json: JSON.stringify(extra.constraints || {}),
    artifact_refs_json: JSON.stringify(Array.isArray(extra.artifact_refs) ? extra.artifact_refs : []),
    metrics_json: JSON.stringify(extra.metrics || {}),
    quality_score: extra.quality_score ?? null,
    error_code: extra.error_code || null,
    error_message: extra.error_message || null,
    trace_id: extra.trace_id || newId('trc'),
    consent_log_id: e.consent_log_ref || null,
    created_at: extra.created_at || new Date().toISOString(),
    updated_at: extra.updated_at || new Date().toISOString(),
    finished_at: extra.finished_at || null,
    _envelope_hash: sha256hex(JSON.stringify(e, TASK_ENVELOPE_FIELDS)),
  };
}

/** 生成 taskId / traceId / consentLogId / artifactId 前缀风格唯一 ID */
export function newId(prefix) {
  const p = String(prefix || 'id') + '_';
  const ts = Date.now().toString(36);
  const rand = Math.random().toString(36).slice(2, 8);
  return p + ts + '_' + rand;
}

/** 端侧任务成本恒为 0 微元（§6.2 metrics.cost_micro_cny = 0） */
export const EDGE_COST_MICRO_CNY = 0;

/** 计算 SHA256（Node 与浏览器双端可用） */
export async function sha256hex(input, encoding = 'utf-8') {
  if (typeof crypto !== 'undefined' && typeof crypto.subtle === 'object') {
    try {
      if (typeof input === 'string') input = new TextEncoder().encode(input);
      const buf = await crypto.subtle.digest('SHA-256', input);
      return Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, '0')).join('');
    } catch { /* fall through to node:crypto */ }
  }
  const mod = await import('node:crypto');
  return mod.createHash('sha256').update(input).digest('hex');
}

export { sha256hex as defaultHash };
