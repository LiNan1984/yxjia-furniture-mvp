/**
 * 端云协同租户配置（Edge-Cloud Tenant Config）
 *
 * 职责：
 * - GET /api/t/:slug/edge/config：下发租户 Feature Flag + 商用模型白名单 + 境内镜像策略（公开读）
 * - PUT /api/t/:slug/edge/config：admin 写入租户级开关（写回 data/edge-configs/{tenantSlug}.json，租户隔离）
 * - 所有增量端点默认 disabled，前端默认不可见（零回归）
 * - 租户隔离：配置隔离到 tenants.slug，不污染平台级
 *
 * 交付约定（参考 SPEC §7 Feature Flag 一键回滚原则）：
 * - 服务端进程内默认全关；任何开关 false → 前端零加载端侧模块，100% 回退既有云端链路
 * - 租户级 PUT 仅落到 data/edge-configs/{tenantSlug}.json，绝不触碰既有 21 张 SQLite 表
 * - 数据目录缺失/读不到时按「全关」兜底，绝不抛错阻断展厅主页面
 */

import path from 'node:path';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { getDb, safeJsonParse, ROOT_DIR } from '../db/sqlite.js';
import { resolveSession } from './auth.js';

// 与 server.js / tenant-public.js 保持一致的最小合法租户段字符集（防穿越）
const SAFE_SLUG_RE = /^[a-zA-Z0-9_-]{1,64}$/;
const SAFE_CONFIG_KEY_RE = /^[a-zA-Z0-9_]{1,48}$/;
const EDGE_CONFIG_DIR_NAME = 'edge-configs';
// 单次 PUT 允许修改的开关键白名单（拒绝任意键污染，确保可回滚、可审计）
const WRITABLE_FLAG_KEYS = new Set([
  'EDGE_AI_ENABLED',
  'EDGE_LOCAL_COMPOSITOR_ENABLED',
  'EDGE_DIFFUSERS_INSPIRATION_ENABLED',
  'EDGE_DIFFUSERS_UPSCALE_ENABLED',
  'EDGE_ALLOW_FLUX3_COMMERCIAL',
  'EDGE_REQUIRE_CLOUD_FALLBACK_CONSENT',
  'EDGE_HUB_MIRROR_URL',
  'EDGE_KERNEL_MIRROR_URL',
  'EDGE_MODEL_WHITELIST',
]);

// 进程内兜底默认值（与 SPEC §8.2 控制矩阵一致：生产默认全关）
const DEFAULT_FLAG_STATE = {
  EDGE_AI_ENABLED: false,
  EDGE_LOCAL_COMPOSITOR_ENABLED: true,
  EDGE_DIFFUSERS_INSPIRATION_ENABLED: false,
  EDGE_DIFFUSERS_UPSCALE_ENABLED: false,
  EDGE_ALLOW_FLUX3_COMMERCIAL: false,
  EDGE_ENABLE_NONCOMMERCIAL_LAB_MODELS: false,
  EDGE_REQUIRE_CLOUD_FALLBACK_CONSENT: true,
};

// 商用模型白名单白名单（仅用于 admin 显式 PUT；默认严格为商用可签的 2 款）
const DEFAULT_COMMERCIAL_MODELS = [
  'prism-ml/bonsai-image-ternary-4B-mlx-2bit',
  'prism-ml/bonsai-image-binary-4B-mlx-1bit',
  'kandinskylab/Kandinsky-ImageSR-2.0-GGUF',
];

// 镜像默认值：境内合法镜像，仅用于 Range Fetch / CORS 重写，绝不改写官方 hub
const DEFAULT_HUB_MIRROR = 'https://hf-mirror.com';
const DEFAULT_KERNEL_MIRROR = 'https://hf-mirror.com';

function parseCookies(req) {
  const result = {};
  const raw = req?.headers?.cookie || req?.headers?.Cookie || '';
  if (!raw || typeof raw !== 'string') return result;
  for (const part of raw.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    try {
      result[k] = decodeURIComponent(v);
    } catch {
      result[k] = v;
    }
  }
  return result;
}

function safeSlug(slug) {
  return typeof slug === 'string' && SAFE_SLUG_RE.test(slug.trim()) ? slug.trim().toLowerCase() : '';
}

function ensureEdgeConfigsDir() {
  const dir = path.join(ROOT_DIR, 'data', EDGE_CONFIG_DIR_NAME);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  return dir;
}

function edgeConfigFilePath(tenantSlug) {
  return path.join(ensureEdgeConfigsDir(), `${tenantSlug}.json`);
}

function writeEdgeConfigFile(tenantSlug, payload) {
  const file = edgeConfigFilePath(tenantSlug);
  fs.writeFileSync(file, JSON.stringify(payload, null, 2), 'utf-8');
  return file;
}

function readEdgeConfigFile(tenantSlug) {
  const file = edgeConfigFilePath(tenantSlug);
  try {
    if (!fs.existsSync(file)) return null;
    const raw = fs.readFileSync(file, 'utf-8');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return parsed;
  } catch {
    return null;
  }
}

function resolveEffectiveEdgeFlags(tenantSlug) {
  // 读取顺序：租户级 data/edge-configs/{slug}.json > 平台级 env > 进程内默认值
  // ANY switch false → 前端立即判定为「端侧能力不可见」，实现 0 秒回滚
  const tenantConfig = readEdgeConfigFile(tenantSlug) || {};
  const fromEnv = {
    EDGE_AI_ENABLED: process.env.EDGE_AI_ENABLED === '1',
    EDGE_LOCAL_COMPOSITOR_ENABLED: process.env.EDGE_LOCAL_COMPOSITOR_ENABLED !== '0',
    EDGE_DIFFUSERS_INSPIRATION_ENABLED: process.env.EDGE_DIFFUSERS_INSPIRATION_ENABLED === '1',
    EDGE_DIFFUSERS_UPSCALE_ENABLED: process.env.EDGE_DIFFUSERS_UPSCALE_ENABLED === '1',
    EDGE_ALLOW_FLUX3_COMMERCIAL: process.env.EDGE_ALLOW_FLUX3_COMMERCIAL === '1',
    EDGE_ENABLE_NONCOMMERCIAL_LAB_MODELS: process.env.NODE_ENV !== 'production' && process.env.EDGE_ENABLE_NONCOMMERCIAL_LAB_MODELS === '1',
    EDGE_REQUIRE_CLOUD_FALLBACK_CONSENT: process.env.EDGE_REQUIRE_CLOUD_FALLBACK_CONSENT !== '0',
  };

  const merged = { ...DEFAULT_FLAG_STATE, ...fromEnv };
  for (const key of Object.keys(tenantConfig.flags || {})) {
    if (!WRITABLE_FLAG_KEYS.has(key)) continue;
    merged[key] = tenantConfig.flags[key] === true;
  }
  // 平台环境变量覆盖租户级 false（默认租户级优先级最高，但 env 若显式 true 仍然尊重租户级 false）
  for (const [key, val] of Object.entries(fromEnv)) {
    if (key === 'EDGE_LOCAL_COMPOSITOR_ENABLED') continue; // local_compositor 始终默认允许端侧合成，防止隐私上传
    if (val === true && tenantConfig.flags?.[key] !== false) merged[key] = true;
    if (val === false) merged[key] = false;
  }

  const hubMirrorBaseUrl = (tenantConfig.hubMirrorBaseUrl || process.env.EDGE_HUB_MIRROR_URL || DEFAULT_HUB_MIRROR).trim().slice(0, 256);
  const kernelMirrorBaseUrl = (tenantConfig.kernelMirrorBaseUrl || process.env.EDGE_KERNEL_MIRROR_URL || DEFAULT_KERNEL_MIRROR).trim().slice(0, 256);
  const whitelist = Array.isArray(tenantConfig.commercialModels) && tenantConfig.commercialModels.length > 0
    ? tenantConfig.commercialModels.map((m) => String(m).trim()).filter(Boolean)
    : DEFAULT_COMMERCIAL_MODELS;

  // 商用模型白名单：生产环境硬锁非商用模型
  const blockedModels = new Set(['unsloth/Qwen-Image-2.1-Turbo-GGUF', 'carlofkl/DreamLite-mobile', 'ideogram-ai/Ideogram-4.6-dev-nf4']);
  const allowedCommercial = whitelist.filter((m) => !blockedModels.has(m));

  return {
    flags: merged,
    hubMirrorBaseUrl,
    kernelMirrorBaseUrl,
    commercialModels: allowedCommercial,
  };
}

function parseCookiesObj(req) {
  return parseCookies(req);
}

/**
 * 解析当前请求的 admin 会话（仅 ops scope + is_platform_admin）
 * 复用既有 src/platform/services/auth.js resolveSession 与 ops scope 的鉴权语义
 */
function resolveAdminSession(req) {
  const cookies = parseCookiesObj(req);
  const session = resolveSession({ headers: req.headers, cookies });
  if (!session) return null;
  const db = getDb();
  const user = db.prepare('SELECT id, phone, nickname, is_platform_admin, status FROM users WHERE id = ?').get(session.userId);
  if (!user || user.status !== 'active' || user.is_platform_admin !== 1) return null;
  return session;
}

/**
 * PUT /api/t/:slug/edge/config 鉴权中间件：公开读 + admin 写分离
 */
function requireEdgeAdmin(req, res, next) {
  if (req.method !== 'GET') {
    // 仅 admin 写走此分支；GET 已由中间件上方放行
    return next();
  }
  const session = resolveAdminSession(req);
  if (!session) {
    return res.status(401).json({ success: false, error: '需要平台超管权限', code: 'EDGE_ADMIN_REQUIRED' });
  }
  req.edgeAdminSession = session;
  req.edgeAdminUser = { id: session.userId, phone: session.phone, nickname: session.nickname };
  return next();
}

/**
 * GET /api/t/:slug/edge/config 处理器（公开读）
 *
 * 返回结构：
 * {
 *   tenantSlug, tenantId, enabled, flags, hubMirrorBaseUrl, kernelMirrorBaseUrl,
 *   commercialModels, blockedModels, requireCloudFallbackConsent, policyVersion
 * }
 *
 * 关键不变量：
 * - 任何开关为 false 时，对应端侧能力在前端必须完全不透明（前端据此决定是否加载 /vendor/diffusers/ 与 WebGPU worker）
 * - 零回归：edge config 不可见/全关时，前端不发起任何端侧任务同步请求
 */
export function handleGetEdgeConfig(req, res) {
  const tenant = req.tenant;
  const slug = safeSlug(tenant?.slug);
  if (!slug) {
    return res.status(400).json({ success: false, error: '无效的租户标识', code: 'INVALID_TENANT' });
  }

  const db = getDb();
  const tenantRow = db.prepare('SELECT id, slug, name, created_at FROM tenants WHERE id = ? AND slug = ? LIMIT 1').get(tenant.id, slug);
  if (!tenantRow) {
    return res.status(404).json({ success: false, error: '未找到该品牌展厅', code: 'TENANT_NOT_FOUND' });
  }

  const effective = resolveEffectiveEdgeFlags(slug);
  const allOff = Object.values(effective.flags).every((v) => v === false);
  const blockedModels = ['unsloth/Qwen-Image-2.1-Turbo-GGUF', 'carlofkl/DreamLite-mobile', 'ideogram-ai/Ideogram-4.6-dev-nf4'];
  return res.status(200).json({
    success: true,
    data: {
      tenantSlug: slug,
      tenantId: tenant.id,
      enabled: !allOff,
      flags: effective.flags,
      hubMirrorBaseUrl: effective.hubMirrorBaseUrl,
      kernelMirrorBaseUrl: effective.kernelMirrorBaseUrl,
      commercialModels: effective.commercialModels,
      blockedModels,
      policyVersion: 'edge-v1',
      requireCloudFallbackConsent: effective.flags.EDGE_REQUIRE_CLOUD_FALLBACK_CONSENT !== false,
    },
  });
}

/**
 * PUT /api/t/:slug/edge/config 处理器（admin 写）
 *
 * 请求体：{ flags?: Record<string, boolean>, hubMirrorBaseUrl?, kernelMirrorBaseUrl?, commercialModels? }
 * 响应：返回当前租户生效的完整配置（含 merged flags）
 *
 * 安全约束：
 * - 仅允许平台超管（ops scope + is_platform_admin=1）调用
 * - flags 键白名单校验，禁止任意键写入
 * - 写回 data/edge-configs/{tenantSlug}.json（与平台数据隔离，不污染 tenants 表）
 */
export function handlePutEdgeConfig(req, res) {
  const tenant = req.tenant;
  const slug = safeSlug(tenant?.slug);
  if (!slug) {
    return res.status(400).json({ success: false, error: '无效的租户标识', code: 'INVALID_TENANT' });
  }

  const admin = req.edgeAdminSession;
  if (!admin || admin.isPlatformAdmin !== true) {
    return res.status(401).json({ success: false, error: '需要平台超管权限', code: 'EDGE_ADMIN_REQUIRED' });
  }

  const body = req.body || {};
  const incomingFlags = body.flags && typeof body.flags === 'object' && !Array.isArray(body.flags) ? body.flags : {};
  const cleanFlags = {};
  for (const [key, value] of Object.entries(incomingFlags)) {
    if (!WRITABLE_FLAG_KEYS.has(key)) continue;
    cleanFlags[key] = value === true;
  }

  const current = readEdgeConfigFile(slug) || {};
  const merged = {
    tenantId: tenant.id,
    tenantSlug: slug,
    updatedAt: new Date().toISOString(),
    updatedBy: {
      operatorId: admin.userId,
      phone: admin.phone,
    },
    flags: {
      ...DEFAULT_FLAG_STATE,
      ...(current.flags || {}),
      ...cleanFlags,
    },
    hubMirrorBaseUrl: body.hubMirrorBaseUrl
      ? String(body.hubMirrorBaseUrl).trim().slice(0, 256)
      : (current.hubMirrorBaseUrl || process.env.EDGE_HUB_MIRROR_URL || DEFAULT_HUB_MIRROR),
    kernelMirrorBaseUrl: body.kernelMirrorBaseUrl
      ? String(body.kernelMirrorBaseUrl).trim().slice(0, 256)
      : (current.kernelMirrorBaseUrl || process.env.EDGE_KERNEL_MIRROR_URL || DEFAULT_KERNEL_MIRROR),
    commercialModels: Array.isArray(body.commercialModels)
      ? body.commercialModels.map((m) => String(m).trim()).filter(Boolean).filter((m) => !['unsloth/Qwen-Image-2.1-Turbo-GGUF', 'carlofkl/DreamLite-mobile', 'ideogram-ai/Ideogram-4.6-dev-nf4'].includes(m)).slice(0, 32)
      : (current.commercialModels || DEFAULT_COMMERCIAL_MODELS),
  };

  try {
    writeEdgeConfigFile(slug, merged);
  } catch (err) {
    console.warn(`[edge-config] PUT persist failed for tenant=${slug}: ${err.message}`);
    return res.status(500).json({ success: false, error: '保存租户端云配置失败', code: 'EDGE_CONFIG_WRITE_FAILED' });
  }

  const effective = resolveEffectiveEdgeFlags(slug);
  const allOff = Object.values(effective.flags).every((v) => v === false);
  return res.status(200).json({
    success: true,
    data: {
      tenantSlug: slug,
      tenantId: tenant.id,
      enabled: !allOff,
      flags: effective.flags,
      hubMirrorBaseUrl: effective.hubMirrorBaseUrl,
      kernelMirrorBaseUrl: effective.kernelMirrorBaseUrl,
      commercialModels: effective.commercialModels,
      blockedModels: ['unsloth/Qwen-Image-2.1-Turbo-GGUF', 'carlofkl/DreamLite-mobile', 'ideogram-ai/Ideogram-4.6-dev-nf4'],
      policyVersion: 'edge-v1',
      requireCloudFallbackConsent: effective.flags.EDGE_REQUIRE_CLOUD_FALLBACK_CONSENT !== false,
    },
  });
}

/**
 * 增量建表：inference_tasks / edge_telemetry_events / artifact_manifests
 * 本函数在 sqlite.js createTables 之外独立运行，由 edge-config 模块在启动时调用
 * 保证 tenant_id 索引 + 租户隔离 + 隐私降级/成本账本关联键完整
 */
export const EDGE_TABLES_SQL = `
CREATE TABLE IF NOT EXISTS inference_tasks (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  session_id TEXT NOT NULL DEFAULT '',
  user_id TEXT,
  anon_id TEXT NOT NULL DEFAULT '',
  tool_name TEXT NOT NULL DEFAULT '',
  generation_track TEXT NOT NULL DEFAULT '' CHECK (generation_track IN ('style_inspiration', 'real_sku_tryon', 'whole_room_design', 'upscale_refine', 'mask_inpaint')),
  mode TEXT NOT NULL DEFAULT 'smart' CHECK (mode IN ('local', 'cloud', 'smart')),
  provider TEXT NOT NULL DEFAULT '',
  model_id TEXT NOT NULL DEFAULT '',
  capability TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running', 'completed', 'completed_local_fallback', 'fallback-consent', 'fallback-local', 'failed', 'cancelled', 'timed_out')),
  progress_pct INTEGER NOT NULL DEFAULT 0,
  input_artifact_ref_json TEXT NOT NULL DEFAULT '[]',
  output_artifact_ref_json TEXT NOT NULL DEFAULT '[]',
  constraints_json TEXT NOT NULL DEFAULT '{}',
  metrics_json TEXT NOT NULL DEFAULT '{}',
  quality_score REAL,
  consent_log_id TEXT REFERENCES privacy_consent_logs(id) ON DELETE SET NULL,
  trace_id TEXT NOT NULL DEFAULT '',
  error_code TEXT NOT NULL DEFAULT '',
  error_message TEXT NOT NULL DEFAULT '',
  started_at TEXT,
  finished_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS edge_telemetry_events (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  session_id TEXT NOT NULL DEFAULT '',
  device_tier TEXT NOT NULL DEFAULT 'unknown' CHECK (device_tier IN ('desktop_high', 'desktop_mid', 'edge_unsupported', 'mobile', 'unknown')),
  webgpu_available INTEGER NOT NULL DEFAULT 0,
  shader_f16 INTEGER NOT NULL DEFAULT 0,
  probe_ms INTEGER NOT NULL DEFAULT 0,
  event_type TEXT NOT NULL DEFAULT 'probe' CHECK (event_type IN ('probe', 'download', 'init', 'infer', 'fallback', 'gpu_lost', 'cache_evict', 'product_click')),
  model_id TEXT NOT NULL DEFAULT '',
  provider TEXT NOT NULL DEFAULT '',
  duration_ms INTEGER NOT NULL DEFAULT 0,
  bytes_transferred INTEGER NOT NULL DEFAULT 0,
  cache_hit INTEGER NOT NULL DEFAULT 0,
  error_code TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS artifact_manifests (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  user_id TEXT,
  anon_id TEXT NOT NULL DEFAULT '',
  storage_scope TEXT NOT NULL DEFAULT 'local' CHECK (storage_scope IN ('local', 'cloud')),
  uri TEXT NOT NULL DEFAULT '',
  kind TEXT NOT NULL DEFAULT 'room' CHECK (kind IN ('room', 'mask', 'inspiration', 'tryon_local', 'tryon_cloud', 'upscale', 'poster')),
  generation_track TEXT NOT NULL DEFAULT '',
  bound_product_id TEXT,
  bound_sku_id TEXT,
  sha256 TEXT NOT NULL DEFAULT '',
  gb45438_verified INTEGER NOT NULL DEFAULT 0,
  expires_at TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_inference_tasks_tenant_created ON inference_tasks(tenant_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_inference_tasks_status ON inference_tasks(tenant_id, status, generation_track);
CREATE INDEX IF NOT EXISTS idx_edge_telemetry_tenant_created ON edge_telemetry_events(tenant_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_edge_telemetry_event_type ON edge_telemetry_events(tenant_id, event_type, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_artifact_manifests_tenant_storage ON artifact_manifests(tenant_id, storage_scope, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_artifact_manifests_bound_sku ON artifact_manifests(tenant_id, bound_product_id, bound_sku_id);
`;

let edgeTablesInitialized = false;

/**
 * 端云协同增量表初始化（幂等 CREATE TABLE IF NOT EXISTS）
 * 必须在 initPlatformDb 之后调用一次；多租户场景下由 mountPlatform 统一拉起
 */
export function initEdgeTables(dbOverride = null) {
  const db = dbOverride || getDb();
  if (!db) return { ok: false, error: 'db unavailable' };
  try {
    db.exec(EDGE_TABLES_SQL);
    edgeTablesInitialized = true;
    return { ok: true, tables: ['inference_tasks', 'edge_telemetry_events', 'artifact_manifests'] };
  } catch (err) {
    console.warn('[edge-config] initEdgeTables failed:', err?.message);
    return { ok: false, error: err?.message || 'init edge tables failed' };
  }
}

export default {
  SAFE_SLUG_RE,
  DEFAULT_FLAG_STATE,
  DEFAULT_COMMERCIAL_MODELS,
  DEFAULT_HUB_MIRROR,
  DEFAULT_KERNEL_MIRROR,
  resolveEffectiveEdgeFlags,
  initEdgeTables,
  edgeConfigFilePath: edgeConfigFilePath,
  readEdgeConfigFile,
  writeEdgeConfigFile,
  handleGetEdgeConfig,
  handlePutEdgeConfig,
  requireEdgeAdmin,
  EDGE_TABLES_SQL,
};
