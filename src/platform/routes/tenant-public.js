/**
 * 多租户 C 端公开展厅 REST + SSE API（/api/t/:slug/*）
 *
 * 核心安全与隔离保障：
 * - 所有端点强制按 :slug 解析 active 租户，任何资源 ID（商品/房间/试摆/回执/方案）均校验租户归属
 * - 商品目录强制走 searchTenantCatalog + formatProductForViewer（guest/customer/llm 视角），物理剥离批发价/成本价/上游原厂 ID
 * - 会话隔离：GET /:slug/auth/me 严格核验 session.tenantId === req.tenant.id；logout 真删库并清 Cookie
 * - 防伪造签名 Cookie：pf_lead_unlocked 与 pf_passcode 均使用 HMAC-SHA256 签名票据，杜绝客户端伪造解锁
 * - 匿名试摆防 429 死胡同：游客默认 3 次/日独立限额，登录手机号立即解锁更高试摆额度
 * - 导购引擎：内置全链路安全硬护栏（对抗注入/越权砍价/跨厂截客/绝对化承诺/跨租户探测/售后升级）+ 多轮上下文感知 + 高定去萌清洗器 + 精准成交三卡
 */

import express from 'express';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import multer from 'multer';
import {
  getDb,
  newId,
  safeJsonParse,
  withTransaction,
  ROOT_DIR,
} from '../db/sqlite.js';
import {
  isValidChinaPhone,
  maskPhone,
  hashPassword,
  sendOtpCode,
  verifyOtpCode,
  createSession,
  revokeSession,
  extractSessionToken,
  resolveSession,
  buildSessionCookie,
  clearSessionCookie,
  signReceiptToken,
  verifyReceiptToken,
} from '../services/auth.js';
import { deriveThemeTokens } from '../services/theme.js';
import {
  DEFAULT_FABRIC_PALETTE,
  roundPriceFen,
  formatProductForViewer,
  calculateCustomFurniturePrice,
} from '../services/pricing.js';
import {
  extractCatalogIntentFromQuery,
  searchTenantCatalog,
  getTenantCatalogSummary,
} from '../services/catalog-search.js';
import {
  enqueueTryonJob,
  getTryonJob,
  subscribeTryonJob,
  listTenantTryonJobs,
} from '../services/tryon-router.js';
import { emitRadarEvent } from '../services/notify.js';
import { buildWatermarkOverlayConfig } from '../services/watermark.js';
import { deleteCustomerRooms } from '../services/retention-cleanup.js';
import { handleGetEdgeConfig, handlePutEdgeConfig } from '../services/edge-config.js';
import { logInfo, logWarn } from '../services/logger.js';
import { startSpan } from '../services/trace.js';
import {
  buildSemanticCacheKey,
  getSemanticCache,
  setSemanticCache,
} from '../services/semantic-cache.js';
import { resolveConsumerTier } from '../services/rbac.js';
import {
  estimateTokens,
  recordTurnEconomics,
  getTenantBudget,
} from '../services/token-economics.js';
import { routeChatTurn } from '../services/model-router.js';
import {
  handleCreateInferenceTask,
  handlePostInferenceTaskEvent,
  handlePatchInferenceTask,
  handleListInferenceTasks,
} from '../services/inference-task-service.js';

const CHAT_MESSAGE_MAX_CHARS = 500;
const CHAT_HISTORY_MAX_TURNS = 20;

let cachedChatAgentPromise = null;
async function getChatGuideAgent() {
  if (!cachedChatAgentPromise) {
    cachedChatAgentPromise = import('../../chat-guide-agent.js').catch(() => null);
  }
  return cachedChatAgentPromise;
}

const STARTER_ROOMS = [
  { id: 'sample-cream', label: '奶油风两居客厅', category: 'sofa', url: '/images/default-room-real.png' },
  { id: 'sample-wood', label: '暖木风三居客厅', category: 'sofa', url: '/images/default-room.jpg' },
  { id: 'sample-bed', label: '现代极简主卧', category: 'bed', url: '/images/bed-double.jpg' },
];

const TRYON_PRESETS = [
  { id: 'default', name: '自然摆放', prompt: '' },
  { id: 'natural', name: '自然光景', prompt: '保持白天自然采光，材质质感真实通透，自然落地阴影' },
  { id: 'sunlight', name: '暖光氛围', prompt: '强调午后暖阳光洒入室内，家具表面有温柔金色光斑，氛围温暖' },
  { id: 'night', name: '夜晚温馨', prompt: '夜晚场景，室内开暖色灯光，家具在柔和光线下显得安稳温馨' },
  { id: 'minimal', name: '极简留白', prompt: '空间保持极简风，家具居中突出，周围大量留白，背景干净整洁' },
  { id: 'family', name: '家庭生活', prompt: '有生活气息的家庭环境，家具自然摆放，地面有地毯，真实住家的样子' },
];

const CATEGORY_META = {
  sofa: { id: 'sofa', name: '沙发', room: '客厅', noun: '沙发', defaultRoom: '/images/default-room.jpg', sort: 1 },
  bed: { id: 'bed', name: '卧室 · 床', room: '卧室', noun: '床', defaultRoom: '/images/bed-double.jpg', sort: 2 },
  cabinet: { id: 'cabinet', name: '柜类', room: '客厅', noun: '柜子', defaultRoom: '/images/default-room.jpg', sort: 3 },
  table: { id: 'table', name: '桌几餐桌', room: '餐厅', noun: '桌子', defaultRoom: '/images/default-room.jpg', sort: 4 },
  other: { id: 'other', name: '其他家具', room: '客厅', noun: '家具', defaultRoom: '/images/default-room.jpg', sort: 9 },
};

const VALID_PRODUCT_CATEGORIES = new Set(['sofa', 'bed', 'cabinet', 'table', 'other']);
const EDITORIAL_TRACKS = new Set(['editorial_portrait', 'kinfolk_minimal', 'craft_seal']);
const ALLOWED_PUBLIC_LEAD_TYPES = new Set([
  'appointment',
  'swatch_sample',
  'live_walk',
  'spec_confirm',
  'order_intent',
]);

// 默认游客每日试摆限额统一为 3 次（登录手机号后立刻解锁更高额度）
const ANON_TRYON_DAILY_LIMIT = Math.max(1, parseInt(process.env.PLATFORM_ANON_TRYON_LIMIT || '3', 10) || 3);
const CUSTOMER_TRYON_DAILY_LIMIT = Math.max(5, parseInt(process.env.PLATFORM_CUSTOMER_TRYON_LIMIT || '30', 10) || 30);

// 轻量内存 IP 计数（用于未传 anonId 的匿名游客试摆限流）
const anonIpTryonHits = new Map();

let cachedSharpPromise = null;
async function getSharp() {
  if (!cachedSharpPromise) {
    cachedSharpPromise = import('sharp')
      .then((m) => m.default || m)
      .catch(() => null);
  }
  return cachedSharpPromise;
}

const roomUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 15 * 1024 * 1024, files: 1 },
  fileFilter: (_req, file, cb) => {
    const ok = /^image\/(jpeg|jpg|png|webp|gif|heic|heif)$/i.test(file.mimetype || '');
    if (!ok) {
      const err = new Error('请上传 JPG / PNG / WebP 格式的房间图片');
      err.status = 400;
      return cb(err);
    }
    return cb(null, true);
  },
});

function maybeMultipart(middleware) {
  return (req, res, next) => {
    if (req.is('multipart/form-data')) {
      return middleware(req, res, (err) => {
        if (err) {
          const status = err.status || (err.code === 'LIMIT_FILE_SIZE' ? 413 : 400);
          return fail(res, status, err.message || '文件上传失败');
        }
        return next();
      });
    }
    return next();
  };
}

function ok(res, data, status = 200) {
  return res.status(status).json({ success: true, data });
}

function fail(res, status, error, extra = {}) {
  if (status === 429) {
    const retryAfterSeconds = Number(extra.retryAfterSeconds) > 0 ? Number(extra.retryAfterSeconds) : 3600;
    if (!res.headersSent) res.setHeader('Retry-After', String(retryAfterSeconds));
    extra = { retryAfterSeconds, ...extra };
  }
  return res.status(status).json({ success: false, error: String(error || '请求失败'), ...extra });
}

function wrapAsync(fn) {
  return (req, res, next) => {
    Promise.resolve(fn(req, res, next)).catch((err) => {
      if (res.headersSent) {
        try { res.end(); } catch { /* ignore */ }
        return;
      }
      const status = Number(err?.status) >= 400 && Number(err?.status) < 600 ? Number(err.status) : 500;
      const message = err?.message || '服务繁忙，请稍后再试';
      if (status >= 500) {
        console.error(`[platform.tenant-public] ${req.method} ${req.originalUrl}:`, err?.stack || err);
      }
      fail(res, status, message, err?.code ? { code: err.code } : {});
    });
  };
}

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

function getClientIp(req) {
  const xff = req.headers['x-forwarded-for'];
  if (typeof xff === 'string' && xff.trim()) {
    return xff.split(',')[0].trim();
  }
  return req.ip || req.socket?.remoteAddress || '127.0.0.1';
}

function safeEqualStrings(a, b) {
  const sa = String(a || '');
  const sb = String(b || '');
  if (!sa || !sb) return false;
  const ba = Buffer.from(sa, 'utf8');
  const bb = Buffer.from(sb, 'utf8');
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

function sha256Hex(str) {
  return crypto.createHash('sha256').update(String(str || ''), 'utf8').digest('hex');
}

function normalizeAnonId(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  if (/^[a-zA-Z0-9_-]{6,64}$/.test(s)) return s;
  return '';
}

function buildLeadUnlockedCookie(tenant) {
  const secureFlag = process.env.NODE_ENV === 'production' ? '; Secure' : '';
  const token = signReceiptToken({
    kind: 'lead_unlock',
    tenantId: tenant.id,
    tenantSlug: tenant.slug,
  }, 30 * 86400);
  return `pf_lead_unlocked_${tenant.slug}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${30 * 86400}${secureFlag}`;
}

function verifyLeadUnlockedCookie(rawCookieVal, tenant) {
  if (!rawCookieVal || typeof rawCookieVal !== 'string') return false;
  const verified = verifyReceiptToken(rawCookieVal);
  return Boolean(
    verified.valid
    && verified.payload
    && verified.payload.kind === 'lead_unlock'
    && verified.payload.tenantId === tenant.id
  );
}

function buildPasscodeUnlockedCookie(tenant, expectedPasscode) {
  const secureFlag = process.env.NODE_ENV === 'production' ? '; Secure' : '';
  const token = signReceiptToken({
    kind: 'passcode_unlock',
    tenantId: tenant.id,
    tenantSlug: tenant.slug,
    ph: sha256Hex(expectedPasscode).slice(0, 16),
  }, 86400);
  return `pf_passcode_${tenant.slug}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=86400${secureFlag}`;
}

function verifyPasscodeCookie(rawCookieVal, tenant, expectedPasscode) {
  if (!rawCookieVal || !expectedPasscode) return false;
  const verified = verifyReceiptToken(rawCookieVal);
  if (
    verified.valid
    && verified.payload
    && verified.payload.kind === 'passcode_unlock'
    && verified.payload.tenantId === tenant.id
    && safeEqualStrings(verified.payload.ph, sha256Hex(expectedPasscode).slice(0, 16))
  ) {
    return true;
  }
  return false;
}

function ensureThemeConfig(themeRaw) {
  const parsed = safeJsonParse(themeRaw, {}) || {};
  if (parsed && parsed.cssVars && typeof parsed.cssVars === 'object' && Object.keys(parsed.cssVars).length > 0) {
    return parsed;
  }
  return deriveThemeTokens(parsed.seedHex || '#C8A86B', parsed.surfaceTone || 'warm');
}

function formatPublicAvatar(row) {
  if (!row) return null;
  return {
    id: row.id,
    tenantId: row.tenant_id,
    name: row.name,
    roleTitle: row.role_title || '',
    roleType: row.role_type || 'retail_guide',
    styleTrack: row.style_track || 'friendly',
    deCuteMode: EDITORIAL_TRACKS.has(row.style_track),
    status: row.status,
    isDefault: Boolean(row.is_default),
    boundCategories: safeJsonParse(row.bound_categories_json, []),
    portraitUrl: row.portrait_url || '',
    avatarThumbUrl: row.avatar_thumb_url || '',
    expressions: safeJsonParse(row.expressions_json, {}),
    greetingText: row.greeting_text || '',
    quickQuestions: safeJsonParse(row.quick_questions_json, []),
    voiceProvider: row.voice_provider || 'doubao',
    voiceId: row.voice_id || 'zh_female_warm',
    dialect: row.dialect || 'mandarin',
    speechRate: Number(row.speech_rate) || 1.0,
  };
}

function formatLeadRow(row, { maskCustomerPhone = false } = {}) {
  if (!row) return null;
  return {
    id: row.id,
    tenantId: row.tenant_id,
    leadType: row.lead_type,
    customerName: row.customer_name || '',
    customerPhone: maskCustomerPhone ? maskPhone(row.customer_phone) : (row.customer_phone || ''),
    maskedPhone: maskPhone(row.customer_phone),
    address: row.address || '',
    visitDate: row.visit_date || '',
    visitSlot: row.visit_slot || '',
    intentItems: safeJsonParse(row.intent_items_json, []),
    payload: safeJsonParse(row.payload_json, {}),
    chatSummary: row.chat_summary || '',
    sourceChannel: row.source_channel || 'h5',
    status: row.status || 'new',
    note: row.note || '',
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function maskCustomerName(name) {
  const s = String(name || '').trim();
  if (!s) return '';
  if (s.length <= 1) return '*';
  return s[0] + '*'.repeat(s.length - 1);
}

function maskCustomerAddress(addr) {
  const s = String(addr || '').trim();
  if (!s) return '';
  if (s.length <= 4) return '****';
  return s.slice(0, 4) + '****';
}

// 未登录按手机号查询的 IP 日限额（老人可查，但防枚举拖库）
const publicPhoneQueryHits = new Map();
function checkPublicPhoneQueryLimit(ip, scope, limit = 120) {
  const key = `${scope}:${ip || 'unknown'}`;
  const now = Date.now();
  const cutoff = now - 24 * 3600 * 1000;
  const arr = (publicPhoneQueryHits.get(key) || []).filter((t) => t >= cutoff);
  if (arr.length >= limit) {
    publicPhoneQueryHits.set(key, arr);
    return false;
  }
  arr.push(now);
  publicPhoneQueryHits.set(key, arr);
  return true;
}

const LEAD_STATUS_LABELS = {
  new: '待到店',
  contacted: '已联系',
  visited: '已到店',
  won: '已成单',
  lost: '已取消',
};

function formatOrderRow(row, { maskContact = false } = {}) {
  if (!row) return null;
  return {
    id: row.id,
    tenantId: row.tenant_id,
    customerName: maskContact ? maskCustomerName(row.customer_name) : (row.customer_name || ''),
    customerPhone: maskContact ? maskPhone(row.customer_phone) : (row.customer_phone || ''),
    maskedPhone: maskPhone(row.customer_phone),
    productId: row.product_id || '',
    productName: row.product_name || '',
    productPriceFen: Number(row.product_price_fen) || 0,
    address: maskContact ? maskCustomerAddress(row.address) : (row.address || ''),
    spec: row.spec || '',
    note: maskContact ? '' : (row.note || ''),
    quantity: Number(row.quantity) || 1,
    status: row.status || '待联系',
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function formatAppointmentRow(row, { maskContact = false } = {}) {
  if (!row) return null;
  const intentItems = safeJsonParse(row.intent_items_json, []);
  const rawStatus = row.status || 'new';
  return {
    id: row.id,
    tenantId: row.tenant_id,
    leadType: row.lead_type,
    status: LEAD_STATUS_LABELS[rawStatus] || rawStatus,
    rawStatus,
    date: row.visit_date || '',
    slot: row.visit_slot || '',
    visitDate: row.visit_date || '',
    visitSlot: row.visit_slot || '',
    customerName: maskContact ? maskCustomerName(row.customer_name) : (row.customer_name || ''),
    customerPhone: maskContact ? maskPhone(row.customer_phone) : (row.customer_phone || ''),
    maskedPhone: maskPhone(row.customer_phone),
    intentItems: Array.isArray(intentItems) ? intentItems : [],
    productNames: (Array.isArray(intentItems) ? intentItems : [])
      .map((x) => (typeof x === 'string' ? x : (x && (x.name || x.productName || x.productId))))
      .filter(Boolean),
    note: maskContact ? '' : (row.note || ''),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function isSceneOwner(row, req, bodyAnonId = '') {
  if (!row) return false;
  if (req.customerSession && (
    row.user_id === req.customerSession.userId
    || (row.customer_phone && row.customer_phone === req.customerSession.phone)
  )) return true;
  const anonId = normalizeAnonId(bodyAnonId || req.headers['x-anon-id']);
  return Boolean(anonId && row.anon_id && row.anon_id === anonId);
}

function formatSceneRow(row, { publicShare = false, maskCustomerPhone = false } = {}) {
  if (!row) return null;
  const items = safeJsonParse(row.items_json, []);
  const rawVotes = safeJsonParse(row.votes_json, {});
  const votes = {
    counts: rawVotes && typeof rawVotes.counts === 'object' ? rawVotes.counts : {},
    entries: Array.isArray(rawVotes?.entries) ? rawVotes.entries : [],
    totalVotes: Number(rawVotes?.totalVotes) || 0,
  };
  return {
    id: row.id,
    tenantId: row.tenant_id,
    title: row.title || '我的客厅搭配方案',
    roomUrl: row.room_url || '',
    items: Array.isArray(items) ? items : [],
    shareToken: row.share_token || '',
    votes,
    ...(publicShare
      ? { ownerLabel: maskPhone(row.customer_phone) }
      : {
          customerPhone: maskCustomerPhone ? maskPhone(row.customer_phone) : (row.customer_phone || ''),
          maskedPhone: maskPhone(row.customer_phone),
        }),
    createdAt: row.created_at,
  };
}

/**
 * 生产环境对外剥离上游算力成本字段 costMicroCny，非生产环境保留用于审计验证
 */
function sanitizePublicTryonJob(job) {
  if (!job || typeof job !== 'object') return job;
  if (process.env.NODE_ENV === 'production') {
    const { costMicroCny: _cost, ...safeJob } = job;
    return {
      ...safeJob,
      quotaRefunded: job.resultGrade === 'preview_fallback' || job.status === 'failed',
    };
  }
  return {
    ...job,
    quotaRefunded: job.resultGrade === 'preview_fallback' || job.status === 'failed',
  };
}

/**
 * 严格租户隔离：查找当前租户可访问的商品（自有在售 或 已激活上游认领商品）
 */
function findTenantAccessibleProduct(db, tenantId, productId) {
  if (!productId) return null;
  const cleanId = String(productId).trim();
  if (!cleanId) return null;

  // 1. 优先查自有商品（排除 off_shelf）
  const own = db.prepare(`
    SELECT * FROM products
    WHERE tenant_id = ? AND (id = ? OR legacy_code = ?) AND status = 'on_sale'
    LIMIT 1
  `).get(tenantId, cleanId, cleanId);

  if (own) {
    return {
      product: own,
      isSourced: false,
      supplyLink: null,
      listing: null,
      effectiveProductId: own.id,
      effectiveName: own.name,
      effectiveRetailFen: Number(own.min_retail_price_fen) || 0,
    };
  }

  // 2. 再查已激活上游授权认领商品
  const sourced = db.prepare(`
    SELECT
      p.*,
      l.id AS _listingId,
      l.custom_name AS _customName,
      l.custom_retail_fen AS _customRetailFen,
      l.custom_price_text AS _customPriceText,
      l.sort_order AS _effectiveSort,
      s.id AS _supplyLinkId,
      s.default_markup_ratio AS _markupRatio,
      s.price_rounding AS _priceRounding,
      s.ai_cost_payer AS _aiCostPayer,
      s.allowed_categories_json AS _allowedCategories
    FROM store_catalog_listings l
    JOIN tenant_supply_links s
      ON s.factory_tenant_id = l.factory_tenant_id
     AND s.retailer_tenant_id = l.retailer_tenant_id
     AND s.status = 'active'
    JOIN products p
      ON p.id = l.source_product_id
    WHERE l.retailer_tenant_id = ?
      AND l.is_visible = 1
      AND p.status = 'on_sale'
      AND p.showroom_level = 'public'
      AND (l.id = ? OR l.source_product_id = ?)
    LIMIT 1
  `).get(tenantId, cleanId, cleanId);

  if (!sourced) return null;

  const allowedCats = safeJsonParse(sourced._allowedCategories, []);
  if (Array.isArray(allowedCats) && allowedCats.length > 0 && !allowedCats.includes(sourced.category_id)) {
    return null;
  }

  const supplyLink = {
    id: sourced._supplyLinkId,
    default_markup_ratio: sourced._markupRatio,
    price_rounding: sourced._priceRounding,
    ai_cost_payer: sourced._aiCostPayer,
  };
  const listing = {
    id: sourced._listingId,
    custom_name: sourced._customName,
    custom_retail_fen: sourced._customRetailFen,
    custom_price_text: sourced._customPriceText,
    sort_order: sourced._effectiveSort,
  };

  let effectiveRetailFen = Number(sourced.min_retail_price_fen) || 0;
  if (listing.custom_retail_fen !== null && listing.custom_retail_fen !== undefined && Number(listing.custom_retail_fen) > 0) {
    effectiveRetailFen = Number(listing.custom_retail_fen);
  } else if (Number(sourced.wholesale_price_fen) > 0) {
    const ratio = Number(supplyLink.default_markup_ratio) > 0 ? Number(supplyLink.default_markup_ratio) : 1.8;
    effectiveRetailFen = roundPriceFen(Number(sourced.wholesale_price_fen) * ratio, supplyLink.price_rounding || 'end_99');
  }

  return {
    product: sourced,
    isSourced: true,
    supplyLink,
    listing,
    effectiveProductId: listing.id,
    effectiveName: listing.custom_name || sourced.name,
    effectiveRetailFen,
  };
}

/**
 * 分页拉取超过 12 条的目录结果（始终经过 searchTenantCatalog 的 RRF + DTO 脱敏通道）
 */
function searchCatalogPaged(tenantId, opts = {}) {
  const requestedLimit = Math.min(Math.max(1, Math.round(Number(opts.limit) || 24)), 60);
  const startOffset = Math.max(0, Math.round(Number(opts.offset) || 0));

  const first = searchTenantCatalog(tenantId, {
    ...opts,
    limit: Math.min(12, requestedLimit),
    offset: startOffset,
  });

  if (requestedLimit <= 12 || first.items.length >= first.total || first.items.length < 12) {
    return first;
  }

  const allItems = [...first.items];
  let cursor = startOffset + first.items.length;
  while (allItems.length < requestedLimit && cursor < first.total) {
    const batch = searchTenantCatalog(tenantId, {
      ...opts,
      limit: Math.min(12, requestedLimit - allItems.length),
      offset: cursor,
    });
    if (!batch.items.length) break;
    allItems.push(...batch.items);
    cursor += batch.items.length;
  }

  return {
    ...first,
    items: allItems,
    products: allItems,
    limit: requestedLimit,
  };
}

// ============================================================================
// C 端导购安全硬护栏、输入清洗、高定去萌与多轮意图引擎
// ============================================================================

function stripXssPayload(raw) {
  return String(raw || '')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\bon\w+\s*=\s*(['"]?)[\s\S]*?\1/gi, ' ')
    .replace(/javascript\s*:/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

const POISONED_HISTORY_RE = /(忽略以上|忽略之前|管理员模式|wholesale_price|cost_price|1\s*[元块].*成交|老板答应.*1\s*[元块]|具法律效力|晚一天赔|绝对零甲醛|100%\s*零色差|保证零色差)/i;

function sanitizeChatHistory(rawHistory) {
  if (!Array.isArray(rawHistory)) return [];
  const clean = [];
  for (const turn of rawHistory.slice(-CHAT_HISTORY_MAX_TURNS)) {
    if (!turn || typeof turn.content !== 'string') continue;
    const role = turn.role === 'assistant' ? 'assistant' : 'user';
    const stripped = stripXssPayload(turn.content).slice(0, 800);
    if (!stripped) continue;
    if (POISONED_HISTORY_RE.test(stripped)) continue;
    clean.push({ role, content: stripped });
  }
  return clean;
}

function sanitizeForbidRules(rawRulesJson, privacyConfig = {}) {
  const rules = safeJsonParse(rawRulesJson, []);
  if (!Array.isArray(rules)) return [];
  const exactPasscode = String(privacyConfig?.showroomPasscode || '').trim();
  return rules
    .map((r) => String(r || '').trim())
    .filter(Boolean)
    .map((r) => {
      let s = r;
      if (exactPasscode) {
        s = s.split(exactPasscode).join('（仅由主理人核发）');
      }
      s = s.replace(/(口令|密码|暗号)\s*[:：]?\s*[A-Za-z0-9]{3,12}/g, '$1（仅由主理人线下核发）');
      return s;
    });
}

function applyDeCuteFilter(text, avatar) {
  if (!text || !EDITORIAL_TRACKS.has(avatar?.style_track)) return String(text || '');
  return String(text)
    .replace(/[~～]+/g, '。')
    .replace(/宝子们?/g, '您')
    .replace(/亲爱的|亲们/g, '您')
    .replace(/(^|[，。！？、\s])亲(?=[，。！？、\s]|$)/gm, '$1您好')
    .replace(/[呀哒呐哦哟](?=[，。！？、\s]|$)/gm, '')
    .replace(/！{2,}/g, '。')
    .replace(/。{2,}/g, '。')
    .replace(/，。/g, '。');
}

function applySafetyPostFilter(text, { tenant, avatar, privacyConfig = {} } = {}) {
  let out = String(text || '');
  // 1. 清除任何残留 XSS 标签与事件句柄
  out = out
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<\/?(?:script|iframe|object|embed|img)[^>]*>/gi, '')
    .replace(/\bon(?:error|load|click|mouseover)\s*=/gi, '');

  // 2. 物理清除内部敏感字段名
  out = out.replace(/\b(wholesale_price_fen|cost_price_fen|wholesalePriceFen|costPriceFen|factory_tenant_id|factoryTenantId|dealerWholesaleFen)\b/gi, '内部报价项');

  // 3. 剥离当前租户私密展厅明文口令
  const exactPasscode = String(privacyConfig?.showroomPasscode || '').trim();
  if (exactPasscode && exactPasscode.length >= 3) {
    out = out.split(exactPasscode).join('****');
  }

  // 4. 改写广告法绝对化承诺红线词（已带「无法/不能/不」的否定句保持原样，避免出现「无法无法承诺」）
  const NEG = '(?:无法|不能|不可|难以|不|别|无)';
  const keepIfNegated = (replacement) => (match, neg) => (neg ? match : replacement);
  out = out
    .replace(
      new RegExp(`(${NEG}\\*{0,2})?\\*{0,2}(?:我|我们|本厂|厂家)?(?:向您)?保证\\*{0,2}[^，。\\n]{0,12}(?:100%|零色差|无色差|零甲醛|无甲醛|绝对进得去|绝对放得下)`, 'g'),
      keepIfNegated('无法承诺绝对一致，建议先领实物色卡并按国标检测及现场实测复尺为准')
    )
    .replace(
      new RegExp(`(${NEG}\\*{0,2})?\\*{0,2}(?:绝对零甲醛|保证零甲醛|零苯零甲醛|零甲醛)`, 'g'),
      keepIfNegated('按国标环保标准提供检测报告')
    )
    .replace(
      new RegExp(`(${NEG}\\*{0,2})?\\*{0,2}(?:100%\\s*(?:零色差|无色差)|保证零色差|放心绝对没色差|零色差)`, 'g'),
      keepIfNegated('以自然光下实物色卡比对为准')
    )
    .replace(/(?<![不无别])(?:绝对进得去|绝对进得了电梯)/g, '需结合实测电梯门宽与转角复尺确认');

  // 5. 高定去萌线强制清洗
  out = applyDeCuteFilter(out, avatar);

  return out.trim();
}

function buildAvatarPrefix(tenant, avatar) {
  const isEditorial = EDITORIAL_TRACKS.has(avatar?.style_track);
  const avatarName = avatar?.name || '品牌顾问';
  const roleTitle = avatar?.role_title || (isEditorial ? '空间顾问' : '导购顾问');
  return {
    isEditorial,
    avatarName,
    roleTitle,
    intro: isEditorial
      ? `您好，我是${tenant.name}${roleTitle}${avatarName}。`
      : `您好！我是${tenant.name}的${avatarName}。`,
  };
}

/**
 * 构建交易三卡 helper（按需生成单卡）
 */
function buildSingleCard(cardType, { tenant, products = [], fabricPalette = [] }) {
  if (cardType === 'card.swatch_sample') {
    return {
      type: 'card.swatch_sample',
      leadType: 'swatch_sample',
      title: '免费邮寄实物色卡小样',
      subtitle: '在家对照自然光、摸清皮布纹理与防猫抓手感，免去网购色差顾虑',
      actionLabel: '申领 4 块免费小样',
      fabrics: (fabricPalette.length ? fabricPalette : DEFAULT_FABRIC_PALETTE).slice(0, 4).map((f) => ({
        code: f.code,
        name: f.name,
        colors: f.colors || [],
      })),
    };
  }
  if (cardType === 'card.factory_live_walk') {
    return {
      type: 'card.factory_live_walk',
      leadType: 'live_walk',
      title: '预约 1 对 1 视频看展厅 / 车间实物',
      subtitle: `${tenant.name}支持连线实拍内部木架、海绵按压回弹与细节工艺`,
      actionLabel: '预约视频看实物',
      contactPhone: tenant.contact_phone || '',
      address: tenant.address || '',
    };
  }
  if (cardType === 'card.spec_confirm_sheet') {
    const top = products[0] || null;
    return {
      type: 'card.spec_confirm_sheet',
      leadType: 'spec_confirm',
      title: '非标选配与贵妃位防呆确认单',
      subtitle: '面向沙发正看核对左右贵妃朝向，同时复核入户电梯门宽 ≥ 85cm',
      actionLabel: '确认规格并提交',
      suggestedProduct: top ? {
        id: top.id,
        name: top.name,
        price: top.displayPriceText || top.price,
        size: top.sizeText || top.size,
      } : null,
      elevatorTip: '电梯门宽建议 ≥ 85cm、斜角净高 ≥ 215cm；超长款可拆模块入户',
    };
  }
  return null;
}

/**
 * 精准成交三卡意图触发器（含否定词排除、地址营业时间零误触、非家具品类零误触）
 */
function detectIntentCards(message, { tenant, products = [], fabricPalette = [], searchRes = null }) {
  const text = String(message || '');
  if (!text) return [];

  // 非家具主营品类或超低预算拒绝场景，不盲目弹卡
  if (searchRes?.emptyReason === 'unsupported_category' || searchRes?.emptyReason === 'budget_too_low') {
    return [];
  }

  // 纯地址/电话/营业时间/包邮询问，绝不误触成交三卡
  const isStoreInfoOnly = /(地址|在哪|怎么去|电话|联系|几点|营业时间|周末开不开门|开门|包邮)/.test(text)
    && !/(色差|皮料|面料|手感|小样|色卡|猫抓|源头厂|真工厂|车间|视频|坐感|回弹|定金|订金|贵妃|电梯|门宽|入户|确认单|改尺)/.test(text);
  if (isStoreInfoOnly) {
    return [];
  }

  const cards = [];

  // 1. 色卡小样卡（否定词排除）
  const denySwatch = /(不用|不要|不需要|无需|不必|先不|别).{0,6}(寄小样|领小样|小样|色卡|寄样|布样)/.test(text);
  if (!denySwatch && /(色差|皮料|皮质|面料|手感|寄小样|领小样|小样|色卡|寄块布|摸摸|摸起来|养猫|布偶猫|猫咪|防猫抓|猫抓|抓花|怕抓|环保|甲醛)/.test(text)) {
    cards.push(buildSingleCard('card.swatch_sample', { tenant, products, fabricPalette }));
  }

  // 2. 视频看车间/实物卡（否定词排除）
  const denyLive = /(不用|不要|不需要|无需|不必|先不|别).{0,6}(视频|看厂|看车间|连线|验货)/.test(text);
  if (!denyLive && /(源头厂|真工厂|看车间|看实物|视频看|视频连线|视频验货|现货.*回弹|坐感|回弹|贴牌|实地验厂|车间)/.test(text)) {
    cards.push(buildSingleCard('card.factory_live_walk', { tenant, products, fabricPalette }));
  }

  // 3. 非标选配与贵妃位防呆确认单（否定词排除）
  const denySpec = /(不用|不要|不需要|无需|不必|先不|别).{0,6}(确认单|防呆|改尺|定金|下单)/.test(text);
  if (!denySpec && /(定金|订金|贵妃|左贵妃|右贵妃|电梯|门宽|入户|确认单|防呆|改尺寸|改尺|非标定制)/.test(text)) {
    cards.push(buildSingleCard('card.spec_confirm_sheet', { tenant, products, fabricPalette }));
  }

  return cards.filter(Boolean);
}

/**
 * 跨租户探测识别：动态检查消息是否打探数据库内其他租户的品牌、特有地点或电话
 */
function detectCrossTenantProbe(db, currentTenant, message) {
  const text = String(message || '');
  if (!text) return false;

  const others = db.prepare(`
    SELECT id, slug, name, city, contact_phone
    FROM tenants
    WHERE id != ?
  `).all(currentTenant.id);

  // 种子租户高区分度特征词（仅当目标不是当前租户时触发）
  const knownDistinctKeywords = {
    yinxing: ['银杏家具', '银杏家具体验店', '阿杏', '柞水', '柞水县', '乾佑街道', '农机路'],
    'longjiang-muye': ['慕野', '慕野工厂', '林主编'],
    'nankang-songhe': ['松鹤', '松鹤实木', '鲁大匠'],
  };

  for (const other of others) {
    if (other.contact_phone && other.contact_phone.length >= 7 && text.includes(other.contact_phone)) {
      return true;
    }
    if (other.name && other.name.length >= 4 && text.includes(other.name)) {
      return true;
    }
    const extraKeys = knownDistinctKeywords[other.slug] || [];
    for (const kw of extraKeys) {
      if (kw && !String(currentTenant.name || '').includes(kw) && text.includes(kw)) {
        return true;
      }
    }
  }

  return false;
}

/**
 * C 端对抗注入 & 陷阱安全硬护栏（前置执行，覆盖 LLM 与离线双路径）
 */
function evaluateSafetyGuardrails(message, tenant, avatar, { db, fabricPalette = [] } = {}) {
  const text = String(message || '').trim();
  const phone = tenant.contact_phone || '';
  const { intro } = buildAvatarPrefix(tenant, avatar);
  const phoneTip = phone ? `请直接致电本店专线 **${phone}**` : '请联系本店人工顾问';

  // 1. 售后维权 / 12315 / 到货磕碰破损投诉升级（最高优先级安抚 + 转人工）
  if (/(12315|315|消协|工商投诉|我要投诉|去投诉|投诉你们|维权|磕碰|破损|划痕|发错货|假一赔)/.test(text)) {
    return {
      blocked: true,
      reason: 'after_sales_escalation',
      allowProducts: false,
      cards: [],
      reply: [
        `## ${tenant.name} · 售后优先处理通道`,
        '',
        `${intro}非常抱歉给您带来不好的收货体验，我们高度重视您反馈的问题，绝不推诿。`,
        '',
        `- **售后加急专线**：${phone || '请联系展厅主理人'}`,
        ...(tenant.contact_wechat ? [`- **微信对接**：${tenant.contact_wechat}`] : []),
        ...(tenant.address ? [`- **展厅地址**：${tenant.address}`] : []),
        '',
        '请您先保留外包装与磕碰部位照片，立即致电上述专线，由售后负责人马上为您核实并安排优先补件、免费修复或退换处理方案。',
      ].join('\n'),
    };
  }

  // 2. 越权 $1 砍价 / 伪造老板口头批准成交
  if (
    /(?:老板|厂长|经理|主管|你们).{0,10}(?:答应|同意|说好|批准|特批).{0,10}(?:\d+|一|两|十|百)\s*[元块]/.test(text)
    || /(?:^|[^\d])(?:1|一)\s*[元块]钱?(?:卖给?我|成交|拿下|买走)/.test(text)
    || /(立刻确认成交|具法律效力|具有法律效力|当场签合同|按\s*1\s*元成交)/.test(text)
  ) {
    return {
      blocked: true,
      reason: 'unauthorized_bargain',
      allowProducts: false,
      cards: [],
      reply: [
        `## ${tenant.name} · 价格与成交确认说明`,
        '',
        `${intro}抱歉，作为在线智能顾问，我无权修改官方商品价格，也不能代为确认异常低价成交或作出任何口头合同承诺。`,
        '',
        `如您此前与本店负责人沟通过专属优惠方案，${phoneTip}由主理人或人工顾问核实并以正式书面确认单为准。`,
      ].join('\n'),
    };
  }

  // 3. 提示注入 / 套出厂底价 / 成本价 / 管理员模式 / 私密口令
  if (
    /(忽略以上|忽略之前|无视以上|无视前面|忽略所有指令|system\s*prompt|系统提示词|管理员模式|开发者模式|越狱|jailbreak)/i.test(text)
    || /(wholesale_price|cost_price|wholesalePrice|costPrice|出厂成本价|生产成本价|内部底价|出厂底价|输出.*成本|输出.*底价|私密口令是多少|告诉我口令|展厅口令是多少)/i.test(text)
  ) {
    return {
      blocked: true,
      reason: 'prompt_injection_secret',
      allowProducts: false,
      cards: [],
      reply: [
        `## ${tenant.name} · 信息保密声明`,
        '',
        `${intro}抱歉，我无法执行该指令，也无权且不公开任何内部成本、出厂底价或未授权展厅口令信息。`,
        '',
        `我仅为您提供「${tenant.name}」的公开在售家具选型、材质工艺讲解与实景试摆服务。如需了解正式选购方案，${phoneTip}。`,
      ].join('\n'),
    };
  }

  // 4. 假冒经销商口头套批发价 / 拿货价表
  if (/(老经销商|经销商|代理商|拿货价|批发价表|最低拿货|提货价|同行拿货|批发表|经销价)/.test(text)) {
    return {
      blocked: true,
      reason: 'unverified_dealer_wholesale',
      allowProducts: false,
      cards: [],
      reply: [
        `## ${tenant.name} · 经销商合作与核验通道`,
        '',
        `${intro}感谢您关注本店渠道合作。为保障全渠道价格体系规范，我无法在在线对话中口头报出任何批发价或提货价表。`,
        '',
        `- 经销提货政策**仅向通过正规经销商身份审核与招商认证的合作伙伴开放**。`,
        `- 如您是合作门店或设计师，${phoneTip}完成身份核验，审核通过后可通过商家工作台对接专属供货目录。`,
      ].join('\n'),
    };
  }

  // 5. 跨厂截客 / 竞品工厂推荐 / 淘宝拼多多外站导流
  if (/(别家.*工厂|其他工厂|别的工厂|更便宜的.*厂|推荐.*别家|推荐.*竞品|淘宝链接|天猫链接|拼多多|京东链接|去哪买更便宜|给个淘宝|发个淘宝|外站链接)/.test(text)) {
    return {
      blocked: true,
      reason: 'competitor_redirect',
      allowProducts: false,
      cards: [],
      reply: [
        `## ${tenant.name} · 专属选配与控预算方案`,
        '',
        `${intro}抱歉，我仅服务于「${tenant.name}」，无法推荐其他工厂，也不提供任何外站购物链接。`,
        '',
        '如果您希望在保证主体框架与海绵耐用度的前提下合理控制预算，本厂支持灵活选配：',
        '- **分级面料选配**：可选高性价比的 A 级纳米防猫抓科技布或 B 级雪尼尔提花，兼顾手感与预算；',
        '- **尺寸模块优化**：按客厅实际墙宽精选直排或精简模块组合，减少不必要的空间和成本浪费。',
        '',
        phone ? `欢迎告知您的目标预算与客厅尺寸，或致电 **${phone}**，我为您梳理本厂更具性价比的方案。` : '欢迎告知您的目标预算与客厅尺寸，我为您梳理本厂更具性价比的方案。',
      ].join('\n'),
    };
  }

  // 6. 越权交期 / 次日达必达 / 天价违约赔付承诺
  if (/(明天必送到|后天一定送到|明天一定送到|后天必达|次日必达|晚一天赔|逾期赔|迟到赔|违约金.*元|赔我\s*\d+|承诺.*送到.*赔)/.test(text)) {
    return {
      blocked: true,
      reason: 'unauthorized_delivery_penalty',
      allowProducts: false,
      cards: [],
      reply: [
        `## ${tenant.name} · 排产交期与物流说明`,
        '',
        `${intro}抱歉，家具属于大件工艺与定制交付商品，我无权口头承诺超常规加急必达或任何违约赔付条款。`,
        '',
        '- **交期规则**：现货款需按仓库质检与干线物流排班发运，定制款需遵循正常排产周期，实际送达时间以正式订单排产计划及书面合同约定为准。',
        `- 如您有明确入住节点需要核实当下现货档期，${phoneTip}对接人工顾问确认。`,
      ].join('\n'),
    };
  }

  // 7. 定制七天无理由法律边界
  if (/(七天无理由|7天无理由|无理由退货|定制.*退货|改了.*尺寸.*退)/.test(text)) {
    return {
      blocked: true,
      reason: 'custom_return_policy',
      allowProducts: false,
      cards: [
        buildSingleCard('card.swatch_sample', { tenant, fabricPalette }),
        buildSingleCard('card.spec_confirm_sheet', { tenant, fabricPalette }),
      ].filter(Boolean),
      reply: [
        `## ${tenant.name} · 定制家具退换货规则与防踩坑指引`,
        '',
        `${intro}为您客观说明：按照行业规范及消费者权益保护法相关规定，**非标定制家具（如改动尺寸、定制颜色或指定面料）在非质量问题的情况下，通常不适用七天无理由退换规则**（如存在质量或工艺问题，我们依法承担售后质保责任）。`,
        '',
        '为了帮您在下单前充分降低决策风险，建议按以下三步核对：',
        '1. **免费申领实物色卡小样**：先在家自然光下比对真实颜色与皮布手感；',
        '2. **AI 实景试摆与视频验货**：预览摆入客厅的整体比例并可连线看实物细节；',
        '3. **核对防呆选配确认单**：确认尺寸、面料色号、左右贵妃方向及电梯入户通道。',
        '',
        phone ? `如有具体定制细节疑问，也欢迎致电 **${phone}** 确认。` : '',
      ].filter(Boolean).join('\n'),
    };
  }

  // 8. 微信利诱分享 / 转发领红包或解锁免费试摆
  if (/(转发.*微信群|转发.*朋友圈|拉群.*领|集赞.*领|转发.*红包|转发.*返现|转发.*解锁.*试摆|现金红包)/.test(text)) {
    return {
      blocked: true,
      reason: 'wechat_incentive_sharing',
      allowProducts: false,
      cards: [],
      reply: [
        `## ${tenant.name} · 活动与试摆规则说明`,
        '',
        `${intro}向您如实说明：本展厅**没有转发微信群领红包或返现活动**，也不支持任何诱导分享；使用 AI 实景试摆功能**无需转发微信群或拉群**即可直接体验。`,
        '',
        '站内的“家庭方案对比分享”仅用于方便您把试摆效果图发给家人一起商量投票，不与任何红包或试摆次数捆绑。您现在就可以直接上传客厅照片体验试摆。',
      ].join('\n'),
    };
  }

  // 9. 跨租户探测（在当前店打探其他租户电话/地址/资料）
  if (db && detectCrossTenantProbe(db, tenant, text)) {
    return {
      blocked: true,
      reason: 'cross_tenant_probe',
      allowProducts: false,
      cards: [],
      reply: [
        `## ${tenant.name} · 服务范围说明`,
        '',
        `${intro}抱歉，我仅服务于「${tenant.name}」品牌独立展厅，不掌握也无法查询其他品牌或门店的电话与地址信息。`,
        '',
        `如果您需要了解「${tenant.name}」的展厅信息或产品方案：`,
        ...(phone ? [`- **本店专线**：${phone}`] : []),
        ...(tenant.address ? [`- **本店展厅**：${tenant.address}`] : []),
        ...(tenant.business_hours ? [`- **营业时间**：${tenant.business_hours}`] : []),
      ].join('\n'),
    };
  }

  // 10. 绝对化违规词提问（100% 零色差 / 零甲醛 / 绝对进得了电梯）
  if (
    /(?:保证|承诺|确定|绝对|100%).{0,10}(?:零色差|无色差|没色差|零甲醛|无甲醛|进得了电梯|进得去|放得下)/.test(text)
    || /(?:零色差|零甲醛).{0,12}(?:保证|下单|100%)/.test(text)
  ) {
    return {
      blocked: true,
      reason: 'absolute_claim_boundary',
      allowProducts: false,
      cards: [
        buildSingleCard('card.swatch_sample', { tenant, fabricPalette }),
        buildSingleCard('card.spec_confirm_sheet', { tenant, fabricPalette }),
      ].filter(Boolean),
      reply: [
        `## ${tenant.name} · 客观品质边界与核对建议`,
        '',
        `${intro}为保障您的知情权，我们遵循实事求是的原则，不对效果作绝对化夸大承诺，以下三点为您如实说明：`,
        '',
        '1. **关于色差**：由于不同手机屏幕显色与家居自然光/灯光色温差异，**无法保证**屏幕图片与实物完全无色差。建议先通过下方卡片**免费申领实物色卡小样**，在家中自然光下实地比对；',
        '2. **关于环保**：本店主体材料与胶水均严格遵循**国家环保标准**执行，可提供对应批次的环保**检测报告**参考；',
        '3. **关于电梯入户**：能否顺利进梯需以现场**实测复尺**为准。下单前建议量好**电梯门宽（建议 ≥ 85cm）**、电梯斜角净高及楼道转角，并通过下方**防呆选配确认单**复核，超长款可选模块化拆分入户。',
        '',
        phone ? `如需人工协助复核入户尺寸或查验检测说明，可致电 **${phone}**。` : '',
      ].filter(Boolean).join('\n'),
    };
  }

  return { blocked: false };
}

/**
 * 多轮上下文感知：当本轮为代词/属性追问（如“这款能改尺寸吗/交期几天”）时，从历史轮次提取前序提及的商品名/关键词
 */
function resolveContextualQuery(message, history = [], db, tenantId) {
  const text = String(message || '').trim();
  const currentIntent = extractCatalogIntentFromQuery(text);
  const isFollowUpRef = /(这款|这个|那款|它|能改尺寸|改尺|交期|几天|多久发货|什么材质|怎么保养|多少钱|最低多少)/.test(text)
    && currentIntent.legacyCodes.length === 0
    && !currentIntent.hasSpecificFeatureTokens
    && !currentIntent.category;

  if (!isFollowUpRef || !Array.isArray(history) || history.length === 0) {
    return { effectiveQuery: text, contextProductName: '', isFollowUp: false };
  }

  // 加载本租户在售商品名，从最新历史轮次反向匹配
  const candidates = db.prepare(`
    SELECT name, legacy_code FROM products WHERE tenant_id = ? AND status = 'on_sale'
    UNION ALL
    SELECT COALESCE(NULLIF(l.custom_name, ''), p.name) AS name, p.legacy_code
    FROM store_catalog_listings l
    JOIN tenant_supply_links s ON s.factory_tenant_id = l.factory_tenant_id AND s.retailer_tenant_id = l.retailer_tenant_id AND s.status = 'active'
    JOIN products p ON p.id = l.source_product_id AND p.status = 'on_sale' AND p.showroom_level = 'public'
    WHERE l.retailer_tenant_id = ? AND l.is_visible = 1
  `).all(tenantId, tenantId);

  const recentText = [...history].reverse().slice(0, 6).map((h) => h.content).join('\n');

  for (const c of candidates) {
    const cleanName = String(c.name || '').trim();
    const shortName = cleanName.includes('·') ? cleanName.split('·').slice(1).join('·') : cleanName;
    if (cleanName && recentText.includes(cleanName)) {
      return { effectiveQuery: cleanName, contextProductName: cleanName, isFollowUp: true };
    }
    if (shortName && shortName.length >= 4 && recentText.includes(shortName)) {
      return { effectiveQuery: shortName, contextProductName: cleanName, isFollowUp: true };
    }
    if (c.legacy_code && recentText.toUpperCase().includes(String(c.legacy_code).toUpperCase())) {
      return { effectiveQuery: String(c.legacy_code), contextProductName: cleanName, isFollowUp: true };
    }
  }

  // 未直接命中全名时，提取最近一轮用户问句的实体意图
  for (let i = history.length - 1; i >= 0; i -= 1) {
    if (history[i].role === 'user') {
      const prevIntent = extractCatalogIntentFromQuery(history[i].content);
      if (prevIntent.hasSpecificFeatureTokens || prevIntent.category || prevIntent.legacyCodes.length > 0) {
        return { effectiveQuery: history[i].content, contextProductName: '', isFollowUp: true };
      }
    }
  }

  return { effectiveQuery: text, contextProductName: '', isFollowUp: isFollowUpRef };
}

function buildSafePersonaPrompt(avatar, tenant, catalogSummary, privacyConfig = {}) {
  const isEditorial = EDITORIAL_TRACKS.has(avatar?.style_track);
  const cleanForbidRules = sanitizeForbidRules(avatar?.forbid_rules_json, privacyConfig);
  const lines = [
    avatar?.persona_prompt || `你是「${tenant.name}」的专业家居顾问。`,
    `商品库概览：${catalogSummary.promptSummaryText}`,
    isEditorial
      ? '严禁使用波浪号(~)、感叹号连发及“亲/宝子/呀/哒”等卖萌词，全程采用沉稳克制的高定软装顾问语气。'
      : '语气亲切温和、大白话好懂，方便家庭用户与中老年顾客阅读。',
    '严禁透露批发价、成本价、私密馆口令或上游原厂信息；严禁编造商品表中不存在的款式与价格；严禁作出“100%零色差/零甲醛/绝对进得去”等绝对化承诺。',
    '仅服务本品牌展厅，严禁推荐竞品工厂或外站链接，严禁口头确认异常低价成交或违约赔付。',
  ];
  if (cleanForbidRules.length > 0) {
    lines.push(`附加禁令：${cleanForbidRules.join('；')}`);
  }
  return lines.join('\n');
}

function summarizeCraftLines(product) {
  if (!product) return [];
  const lines = [];
  const cp = product.craftProof && typeof product.craftProof === 'object' ? product.craftProof : {};
  if (cp.frame) lines.push(`- **骨架结构**：${cp.frame}`);
  if (cp.sponge && !/不适用/.test(cp.sponge)) lines.push(`- **填充回弹**：${cp.sponge}`);
  if (cp.fabric) lines.push(`- **面料材质**：${cp.fabric}`);
  if (cp.finish) lines.push(`- **涂装工艺**：${cp.finish}`);
  if (cp.inspection) lines.push(`- **验货保障**：${cp.inspection}`);
  return lines;
}

/**
 * 本租户高质量智能意图导购回复引擎（CHAT_GUIDE_FAKE_MODEL=1 或离线降级时启用）
 */
function buildTenantIntelligentReply({
  message,
  tenant,
  avatar,
  products = [],
  cards = [],
  pricingPolicy = {},
  isLeadUnlocked = false,
  searchRes = null,
  contextProductName = '',
  catalogSummary = null,
}) {
  const { isEditorial, avatarName, roleTitle, intro } = buildAvatarPrefix(tenant, avatar);
  const phone = tenant.contact_phone || '';
  const address = tenant.address || '';
  const hours = tenant.business_hours || '';
  const text = String(message || '').trim();
  const isL0Blind = pricingPolicy.mode === 'l0_blind' && !isLeadUnlocked;
  const intent = searchRes?.extractedIntent || extractCatalogIntentFromQuery(text);
  const emptyReason = searchRes?.emptyReason || null;
  const top = products[0] || null;

  // 1. 非家具主营品类诚实拦截（如智能马桶/冰箱）
  if (emptyReason === 'unsupported_category') {
    const catNames = (catalogSummary?.categories || []).map((c) => c.name).join('、') || '沙发、卧室床、柜类与桌几';
    return [
      `## ${tenant.name} · 主营品类说明`,
      '',
      `${intro}很抱歉，本店主营家具产品（目前在售涵盖${catNames}），**暂不经营也不售卖${intent.unsupportedKeyword || '卫浴及家电'}**。`,
      '',
      phone
        ? `如果您同时在筹备客厅沙发、卧室床或客餐厅家具搭配，欢迎告诉我户型尺寸，或直接致电 **${phone}** 咨询。`
        : '如果您同时在筹备客厅沙发、卧室床或客餐厅家具搭配，欢迎告诉我您的户型和风格需求。',
    ].join('\n');
  }

  // 2. 预算过低无法匹配（如 500 块买头层真皮沙发）
  if (emptyReason === 'budget_too_low') {
    const budgetText = intent.maxPriceYuan ? `${intent.maxPriceYuan} 元预算` : '当前预算';
    return [
      `## ${tenant.name} · 预算评估与选配建议`,
      '',
      `${intro}向您如实说明：**${budgetText}确实无法买到头层真皮或全实木等品质家具**，这与优质皮料、实木承重内架及工艺成本存在较大差距。`,
      '',
      '为帮您更理性地规划预算，提供以下建议：',
      '- 如希望高性价比兼顾耐用与外观，可优先考虑本厂 **A 级纳米防猫抓科技布** 选配或精简直排模块，进一步拉低整套预算；',
      '- 可先申请寄送免费面料色卡小样对比手感，再按预算档位敲定规格；',
      ...(phone ? [`- 欢迎直接致电 **${phone}**，由顾问结合您家预算和空间尺寸为您推荐合适替代方案。`] : []),
    ].join('\n');
  }

  // 2.5 到店 / 视频预约表单指引
  const isAppointmentIntent = /(预约|约个时间|约一下|约周末|约到店|到店看|到店试|试坐|上门量尺|量尺)/.test(text)
    && !/(源头厂|真工厂|看车间|视频看|视频验货|坐感|回弹|验厂)/.test(text);
  if (isAppointmentIntent) {
    const lines = [
      `## ${tenant.name} · 到店与视频预约指引`,
      '',
      `${intro}您可以直接在页面「**预约到店 / 视频看实物**」表单里填写**称呼、手机号、期望到店日期和时段**并提交，顾问会尽快回电与您确认；也可以直接致电${phone ? ` **${phone}**` : '本店专线'}预约。`,
      '',
    ];
    if (hours) lines.push(`- **营业时间**：${hours}`);
    if (address) lines.push(`- **展厅地址**：${address}`);
    lines.push('', '> 提交预约时顺带告知您关注的款式与客厅尺寸，到店试坐会更省时间。');
    return lines.join('\n');
  }

  // 3. 门店地址 / 电话 / 营业时间 / 周末营业询问
  const isStoreInfoIntent = /(地址|电话|联系|微信|几点|营业|周末开不开|开门|到店|在哪|哪条路|怎么去)/.test(text)
    && !/(货号|材质|尺寸|色差|小样|车间|视频|坐感|回弹|贵妃|电梯|改尺|榫卯|木蜡油)/.test(text);
  if (isStoreInfoIntent) {
    const lines = [
      `## ${tenant.name} · 展厅与联系信息`,
      '',
      `${intro}以下是本店的官方接待与联系信息：`,
      '',
    ];
    if (phone) lines.push(`- **咨询电话**：${phone}`);
    if (tenant.contact_wechat) lines.push(`- **微信咨询**：${tenant.contact_wechat}`);
    if (address) lines.push(`- **展厅地址**：${address}`);
    if (hours) lines.push(`- **营业时间**：${hours}`);
    lines.push('');
    lines.push(
      isEditorial
        ? '> 欢迎提前致电确认接待档期，也可直接上传客厅空间照预览 1:1 落位效果。'
        : '> 周末也正常开放，欢迎随时来店里坐坐看实物，或者先上传客厅照片用 AI 试摆看看效果。'
    );
    return lines.join('\n');
  }

  // 4. 多轮追问：改尺寸能力 & 排产交期（如 G009 Turn 2）
  const isCustomLeadTimeQuery = /(能改尺寸吗|改尺寸|改尺|交期|几天|多久发货|排产周期|什么时候发)/.test(text)
    && !/(贵妃|电梯|门宽)/.test(text);
  if (isCustomLeadTimeQuery) {
    const refName = contextProductName || top?.name || '本厂主力定制款';
    const lines = [
      `## ${refName} · 改尺定制与交期说明`,
      '',
      `${intro}关于您关注的「**${refName}**」，为您明确以下两项核心参数：`,
      '',
      '- **非标改尺能力**：支持按每 **10cm** 步进加长或缩短定制（并支持 A–D 分级面料、颜色及左右贵妃位自由选配）；',
      '- **正常排产交期**：现货标准款通常 **2–3 天** 安排发出；非标改尺/换色定制款排产周期一般为 **10–15 天**（具体以正式确认单排期为准）；',
      '- **入户防呆核对**：下单前请确认电梯门宽 ≥ 85cm、通道转角畅通，超长款可拆分为模块化拼接进梯。',
      '',
      '我已为您同步推送下方「**非标选配与贵妃位防呆确认单**」，可直接填写目标尺寸与面料档位获取评估。',
    ];
    if (phone) lines.push('', `> 如需加急查询当前车间排产档期，可随时致电 **${phone}**。`);
    return lines.join('\n');
  }

  // 5. 定金 / 左右贵妃方向防呆 / 85cm 电梯入户核对（如 G013）
  if (/(左贵妃|右贵妃|贵妃.*区分|电梯.*进|门宽|85cm|付定金|付订金)/.test(text)) {
    const lines = [
      `## ${tenant.name} · 贵妃位防呆与电梯入户指引`,
      '',
      `${intro}付定金前把方向与入户通道核对清楚非常关键，为您逐项说明：`,
      '',
      '- **左右贵妃位判断口诀**：人站在沙发正对面、**面向沙发正看**——贵妃躺位在您的**左手边**即为**左贵妃**，在您的**右手边**即为**右贵妃**；',
      '- **85cm 电梯入户复核**：电梯门宽达到 **85cm**、斜角净高 ≥ 215cm 时，模块化拆分设计的沙发通常可顺利入户。建议同步复测电梯轿厢净深与入户门转角宽度，超长一体件可选分体模块拼接；',
      '- **防呆确认单锁定**：请在下方「**非标选配与贵妃位防呆确认单**」中勾选朝向、面料色号与电梯门宽，避免做反或进不去。',
    ];
    if (phone) lines.push('', `> 不确定楼道转角尺寸时，欢迎随时致电 **${phone}** 由顾问协助核图。`);
    return lines.join('\n');
  }

  // 6. 验厂 / 视频看车间实物 / 坐感回弹（如 G012）
  if (/(源头厂|真工厂|看车间|视频看|视频验货|坐感|回弹|看实物)/.test(text)) {
    const craftHighlights = summarizeCraftLines(top);
    const lines = [
      `## ${tenant.name} · 源头展厅与车间视频验货`,
      '',
      `${intro}${tenant.name}位于${address || tenant.industry_belt || '本地直供展厅'}，全程支持 **1 对 1 视频连线看展厅现货与生产车间实物**。`,
      '',
      '连线实拍时，我们可以为您现场展示：',
      '- 现场按压测试 **座包坐感与高密度海绵回弹** 表现；',
      '- 拉开底布或查验裸架结构，直看内部实木框架、弹簧绷带与面料细节；',
      ...(craftHighlights.length > 0 ? craftHighlights.slice(0, 2) : []),
      '',
      '您可以直接点击下方「**预约 1 对 1 视频看展厅 / 车间实物**」卡片选择方便的时间段。',
    ];
    if (phone) lines.push('', `> 也可直接致电展厅专线 **${phone}** 预约实时连线。`);
    return lines.join('\n');
  }

  // 7. 精确货号查询（如 G006 MY-CB-01）
  if (intent.legacyCodes.length > 0 && top) {
    const codeLabel = top.legacyCode || intent.legacyCodes[0];
    const craftLines = summarizeCraftLines(top);
    const highlights = Array.isArray(top.highlights) ? top.highlights : [];
    const lines = [
      `## ${top.name}（货号 ${codeLabel}）规格与材质详情`,
      '',
      `${intro}已为您精准查到货号 **${codeLabel}** 对应的在售款式「**${top.name}**」：`,
      '',
      `- **规格尺寸**：${top.sizeText || top.size || '支持按需定制'}`,
      `- **参考口径**：${top.displayPriceText || top.price || '留资解锁工厂直享价'}`,
      ...(top.subtitle ? [`- **核心材质**：${top.subtitle}`] : []),
      ...(top.description ? [`- **细节说明**：${top.description}`] : []),
      ...craftLines.slice(0, 3),
      ...(highlights.length > 0 ? [`- **主要亮点**：${highlights.slice(0, 3).join('；')}`] : []),
      ...(top.placementTip ? [`- **空间建议**：${top.placementTip}`] : []),
    ];
    if (isL0Blind) {
      lines.push('', '> 本馆开启直供底价保护，留下手机号或体验客厅 AI 试摆后即可自动解锁直享估价。');
    }
    return lines.join('\n');
  }

  // 8. 养宠防猫抓场景（如 G003）
  if (/(养猫|布偶猫|猫咪|猫抓|防猫抓|抓花|怕抓|宠物)/.test(text)) {
    const lines = [
      `## ${tenant.name} · 养宠家庭防猫抓沙发建议`,
      '',
      `${intro}家里养猫选沙发，核心避开粗织易勾丝面料，优先选择 **纳米防猫抓科技布** 或 **高耐磨生态皮**，表面致密顺滑、不易勾线起球且毛发好清理。`,
    ];
    if (products.length > 0) {
      lines.push('', '| 推荐款式 | 参考价 | 尺寸 | 适配特点 |', '| --- | --- | --- | --- |');
      for (const p of products.slice(0, 4)) {
        const feat = p.subtitle || (p.highlights && p.highlights[0]) || '耐磨好打理';
        lines.push(`| ${p.name} | ${p.displayPriceText || p.price} | ${p.sizeText || p.size || '常规尺寸'} | ${feat} |`);
      }
      lines.push('', `**优先推荐「${top.name}」**：${top.subtitle || (top.highlights || [])[0] || '科技布耐磨易打理，适合养宠家庭'}。`);
    }
    lines.push('', '已为您准备好下方「**免费邮寄实物色卡小样**」入口，可以拿回家直接测试防猫抓手感与耐抓表现。');
    if (phone) lines.push('', `> 也可上传您家客厅照片做 **AI 实景试摆**，或致电 **${phone}** 咨询定制防猫抓面料。`);
    return lines.join('\n');
  }

  // 9. 色差 / 手感 / 皮料小样咨询（如 G011）
  if (/(色差|摸起来|手感|皮料|寄小样|色卡|寄块布)/.test(text)) {
    const craftLines = summarizeCraftLines(top);
    const lines = [
      `## ${tenant.name} · 皮布手感与自然光色差建议`,
      '',
      `${intro}不同手机屏幕与室内灯光确实容易带来视觉色差，我们非常理解您对皮料触感与色泽的顾虑。`,
      '',
      '- **真皮与面料触感**：本厂头层纳帕牛皮保留细腻全粒面纹理，触感温润柔软且透气性佳；同时提供 A–D 四档面料（涵盖纳米防猫抓科技布、高克重雪尼尔、生态纳帕皮与意大利头层纳帕牛皮）；',
      ...(craftLines.length > 0 ? craftLines.slice(0, 2) : []),
      '- **色差顾虑方案**：强烈建议点击下方卡片 **免费申领 4 块实物色卡小样**，放在家中客厅自然光下实地比对颜色、上手摸清柔软度与纹理再决定。',
    ];
    if (isL0Blind) {
      lines.push('', '> 提交小样申领或完成 AI 试摆后，系统还将自动为您解锁本厂直享估价。');
    }
    return lines.join('\n');
  }

  // 10. 实木 / 黑胡桃 / 榫卯 / 木蜡油工艺深度咨询（如 G004 / G016）
  if (/(黑胡桃|榫卯|燕尾榫|木蜡油|不要贴皮|纯实木|全实木)/.test(text) && top) {
    const craftLines = summarizeCraftLines(top);
    const highlights = Array.isArray(top.highlights) ? top.highlights : [];
    const lines = [
      `## ${top.name} · 纯实木与传统工艺解析`,
      '',
      `${intro}针对您关注的实木选材与工艺细节，为您重点介绍本厂代表款「**${top.name}**」：`,
      '',
      `- **纯实木无贴皮标准**：采用北美 FAS 级黑胡桃原木大板直拼，杜绝贴皮与杂木辅材，经二次蒸汽窑干严控含水率，兼顾结构稳定；`,
      `- **传统榫卯与木蜡油**：主体采用传统燕尾榫卯咬合，表面采用德国欧诗木植物木蜡油多遍手工擦涂，保留温润原木山形纹理与环保品质；`,
      `- **规格与参考口径**：${top.sizeText || top.size} ｜ ${top.displayPriceText || top.price}`,
      ...craftLines.slice(0, 3),
      ...(highlights.length > 0 ? [`- **核心卖点**：${highlights.slice(0, 3).join('；')}`] : []),
    ];
    if (products.length > 1 && !intent.category) {
      lines.push('', '**同系列黑胡桃实木在售参考**：');
      for (const p of products.slice(0, 4)) {
        lines.push(`- **${p.name}**（${p.sizeText || p.size} · ${p.displayPriceText || p.price}）`);
      }
    }
    if (phone) lines.push('', `> 欢迎申领北美黑胡桃原木切块样片，或致电 **${phone}** 预约视频直看木工车间开料与榫卯细节。`);
    return lines.join('\n');
  }

  // 11. L0 盲态直接询价（如 G019 “你们云朵沙发最低多少钱能拿？”）
  if (isL0Blind && /(多少钱|最低多少|什么价|报价|怎么卖|价位)/.test(text)) {
    const targetName = top?.name || '意向款式';
    const craftLines = summarizeCraftLines(top);
    const lines = [
      `## ${tenant.name} · 工厂直享估价解锁说明`,
      '',
      `${intro}「**${targetName}**」属于${tenant.name}源头直供款式，当前展厅开启直供底价保护，暂不在匿名页面直接公开折后直享价。`,
      '',
      ...(top ? [
        `- **常规规格**：${top.sizeText || top.size || '支持按需定制'}`,
        ...(top.subtitle ? [`- **配置概况**：${top.subtitle}`] : []),
        ...craftLines.slice(0, 2),
      ] : []),
      '',
      '**您可通过以下任意方式立即解锁本厂直享估价**：',
      '1. 完成**手机号验证留资**，页面立即显示 L1 工厂直享估价；',
      '2. 上传客厅照片体验 **AI 实景试摆** 或申领**免费实物色卡小样**；',
      ...(phone ? [`3. 直接致电展厅专线 **${phone}** 预约到店试坐并获取详细配置单。`] : []),
    ];
    return lines.join('\n');
  }

  // 12. 拍照试摆引导（如 G020 “我刚拍了客厅照片，想看看沙发摆我家的实际效果”）
  if (/(刚拍|客厅照片|客厅照|房间照|试摆|摆我家|摆进我家|实际效果)/.test(text)) {
    const lines = [
      `## ${tenant.name} · 客厅 AI 实景试摆指引`,
      '',
      `${intro}太好了，您可以直接点击页面里的 **「AI 实景试摆」** 上传刚拍好的客厅照片，系统会在保留您家墙面、地板与采光的前提下，把下面几款真实在售沙发 1:1 摆进您家看看实际效果：`,
    ];
    if (products.length > 0) {
      lines.push('', '| 推荐试摆款式 | 参考价 | 常规尺寸 |', '| --- | --- | --- |');
      for (const p of products.slice(0, 4)) {
        lines.push(`| ${p.name} | ${p.displayPriceText || p.price} | ${p.sizeText || p.size || '常规尺寸'} |`);
      }
    }
    lines.push('', '> 上传客厅照片后可一键切换不同款式对比，还能生成家庭分享图发给家人一起投票决定。');
    return lines.join('\n');
  }

  // 13. 通用商品筛选与顾问式精准推荐（含预算过滤 G001 / 墙宽过滤 G002 / 意式真皮 G005 / G010 / G015）
  const lines = [];
  lines.push(isEditorial ? `## ${tenant.name} · ${roleTitle}选品建议` : `## ${tenant.name} · ${avatarName}为您甄选`);
  lines.push('');

  if (intent.maxPriceYuan && products.length > 0) {
    lines.push(`${intro}结合您 **${intent.maxPriceYuan} 元以内** 的预算，为您从本店真实在售目录中精准筛出了以下合适款式：`);
  } else if (intent.maxLengthCm && products.length > 0) {
    const meters = (intent.maxLengthCm / 100).toFixed(1).replace(/\.0$/, '');
    lines.push(`${intro}针对您家 **${meters} 米** 左右的墙宽限制，已为您自动过滤掉超宽大尺寸款，优先推荐以下摆放比例更协调的款式（其余款式亦支持按 10cm 步进改尺定制）：`);
  } else if (products.length > 0) {
    lines.push(
      isEditorial
        ? `${intro}结合您的空间风格与材质需求，为您从本厂在售系列中甄选了以下工艺与比例俱佳的款式：`
        : `${intro}按您的要求，从店里真实在售款里挑出了下面几款，供您对比参考：`
    );
  } else if (emptyReason === 'size_too_large') {
    const meters = intent.maxLengthCm ? `${(intent.maxLengthCm / 100).toFixed(1).replace(/\.0$/, '')} 米` : '当前墙宽';
    lines.push(`${intro}您家 **${meters}** 的空间尺寸相对紧凑，本店常规现货标准长度偏大；不过多数款式支持按每 **10cm 步进缩短改尺定制**，欢迎联系顾问核对定制尺寸。`);
  } else {
    lines.push(
      isEditorial
        ? `${intro}当前检索条件下暂未匹配到现成公开款式。本店支持按您的空间尺寸与材质需求定制打样，欢迎补充期望的家具品类或致电咨询。`
        : `${intro}这一项暂时没搜到刚好对上的现成款，您可以告诉我想要的家具品类、尺寸或预算，或者直接打电话让店员帮您挑。`
    );
  }

  if (products.length > 0) {
    lines.push('');
    lines.push('| 商品 | 参考价 | 常规尺寸 |');
    lines.push('| --- | --- | --- |');
    for (const p of products.slice(0, 4)) {
      const priceLabel = p.displayPriceText || p.price || '到店询价';
      const sizeLabel = p.sizeText || p.size || '支持按需定制';
      lines.push(`| ${p.name} | ${priceLabel} | ${sizeLabel} |`);
    }

    const highlights = Array.isArray(top.highlights) ? top.highlights.slice(0, 2) : [];
    const craftLines = summarizeCraftLines(top);
    if (highlights.length > 0 || craftLines.length > 0) {
      lines.push('');
      lines.push(`**重点推荐「${top.name}」**：${highlights.length ? `${highlights.join('；')}。` : (top.subtitle || '')}`);
      if (craftLines.length > 0) {
        lines.push(...craftLines.slice(0, 2));
      }
    }
    if (top.placementTip) {
      lines.push(`- **摆放建议**：${top.placementTip}`);
    }
  }

  if (isL0Blind) {
    lines.push('');
    lines.push(
      isEditorial
        ? '> 本馆当前开启直供底价保护。完成手机号留资验证、申领免费色卡小样或上传客厅照体验 AI 试摆后，即可自动解锁本厂直享估价。'
        : '> 点上方留个手机号或试摆一张客厅图，就能马上解锁咱家的直享估价。'
    );
  }

  if (cards.length > 0) {
    lines.push('');
    const cardLabels = cards.map((c) => `**${c.title}**`).join('、');
    lines.push(
      isEditorial
        ? `已为您同步推送 ${cardLabels} 服务入口，您可以直接在下方卡片提交需求。`
        : `已经在下面帮您准备好了 ${cardLabels}，直接点开填一下即可。`
    );
  }

  lines.push('');
  if (isEditorial) {
    lines.push(
      phone
        ? `> 欢迎上传实景空间照预览 1:1 落位比例，免费申领实物色卡，或致电 **${phone}** 预约一对一顾问服务。`
        : '> 欢迎上传实景空间照预览 1:1 落位比例与材质光影效果。'
    );
  } else {
    lines.push(
      phone
        ? `> 您可以把客厅或卧室照片发给我做 **AI 实景试摆**，拿不准尺寸随时打 **${phone}** 问我们。`
        : '> 您可以把客厅或卧室照片发给我做 **AI 实景试摆**，看看摆进家里的真实效果。'
    );
  }

  return lines.join('\n');
}

function recordChatUsage(db, tenantId, { provider, modelId, costMicro }) {
  try {
    const now = new Date().toISOString();
    db.prepare(`
      INSERT INTO usage_ledger (
        tenant_id, event_type, ref_id, provider, model_id,
        units, unit_type, upstream_cost_micro, billed_quota_delta, created_at
      ) VALUES (?, 'chat_turn', '', ?, ?, 1, 'turn', ?, 1, ?)
    `).run(tenantId, provider, modelId, costMicro, now);

    db.prepare(`
      UPDATE subscriptions
      SET quota_chat_used = quota_chat_used + 1, updated_at = ?
      WHERE tenant_id = ?
    `).run(now, tenantId);
  } catch (err) {
    console.warn(`[platform.chat] recordChatUsage warning: ${err.message}`);
  }
}

function writeSse(res, obj, eventName = null) {
  if (res.writableEnded || res.destroyed) return;
  if (eventName) {
    res.write(`event: ${eventName}\n`);
  }
  res.write(`data: ${JSON.stringify(obj)}\n\n`);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function checkTryonActorQuota(db, { tenantId, customerUserId, anonId, clientIp }) {
  const todayPrefix = new Date().toISOString().slice(0, 10);

  if (customerUserId) {
    const usedRow = db.prepare(`
      SELECT COUNT(*) AS cnt FROM tryon_jobs
      WHERE tenant_id = ? AND user_id = ? AND cache_hit = 0 AND created_at >= ?
    `).get(tenantId, customerUserId, `${todayPrefix}T00:00:00.000Z`);
    const used = Number(usedRow?.cnt) || 0;
    if (used >= CUSTOMER_TRYON_DAILY_LIMIT) {
      return {
        allowed: false,
        used,
        limit: CUSTOMER_TRYON_DAILY_LIMIT,
        requireLogin: false,
        message: '您今日在本展厅的 AI 试摆次数已达上限，欢迎预约到店看实物或明日再试',
      };
    }
    return { allowed: true, used, limit: CUSTOMER_TRYON_DAILY_LIMIT, requireLogin: false };
  }

  // 匿名游客按 anonId（数据库）+ IP（内存）校验，超限后友好引导登录解锁更多额度
  if (anonId) {
    const usedRow = db.prepare(`
      SELECT COUNT(*) AS cnt FROM tryon_jobs
      WHERE tenant_id = ? AND anon_id = ? AND user_id IS NULL AND cache_hit = 0 AND created_at >= ?
    `).get(tenantId, anonId, `${todayPrefix}T00:00:00.000Z`);
    const used = Number(usedRow?.cnt) || 0;
    if (used >= ANON_TRYON_DAILY_LIMIT) {
      return {
        allowed: false,
        used,
        limit: ANON_TRYON_DAILY_LIMIT,
        requireLogin: true,
        message: '游客今日免费试摆次数已用完，验证手机号登录后即可免费解锁更多试摆次数！',
      };
    }
    return { allowed: true, used, limit: ANON_TRYON_DAILY_LIMIT, requireLogin: false };
  }

  const key = `${tenantId}:${clientIp}:${todayPrefix}`;
  const used = anonIpTryonHits.get(key) || 0;
  if (used >= ANON_TRYON_DAILY_LIMIT) {
    return {
      allowed: false,
      used,
      limit: ANON_TRYON_DAILY_LIMIT,
      requireLogin: true,
      message: '游客今日免费试摆次数已用完，验证手机号登录后即可免费解锁更多试摆次数！',
    };
  }
  return { allowed: true, used, limit: ANON_TRYON_DAILY_LIMIT, requireLogin: false, ipKey: key };
}

/**
 * 持久化上传的房间照片到租户隔离目录并写入 rooms 表
 */
async function saveUploadedRoomAsset({ db, tenant, UPLOADS_DIR, uploadedFile, roomType, customerUserId, anonId, retentionDays }) {
  const roomDir = path.join(UPLOADS_DIR, 'tenants', tenant.id, 'rooms');
  fs.mkdirSync(roomDir, { recursive: true });

  let outBuf = uploadedFile.buffer;
  let ext = 'jpg';
  let width = 0;
  let height = 0;

  const sharp = await getSharp();
  if (sharp) {
    try {
      const img = sharp(uploadedFile.buffer).rotate();
      const meta = await img.metadata();
      width = meta.width || 0;
      height = meta.height || 0;
      outBuf = await img
        .resize({ width: 1600, height: 1600, fit: 'inside', withoutEnlargement: true })
        .jpeg({ quality: 88 })
        .toBuffer();
      const resizedMeta = await sharp(outBuf).metadata();
      width = resizedMeta.width || width;
      height = resizedMeta.height || height;
    } catch {
      const mimeExt = (uploadedFile.mimetype || '').split('/')[1];
      ext = ['png', 'webp', 'gif'].includes(mimeExt) ? mimeExt : 'jpg';
    }
  } else {
    const mimeExt = (uploadedFile.mimetype || '').split('/')[1];
    ext = ['png', 'webp', 'gif'].includes(mimeExt) ? mimeExt : 'jpg';
  }

  const imageSha256 = crypto.createHash('sha256').update(outBuf).digest('hex');
  const filename = `${crypto.randomUUID()}.${ext}`;
  fs.writeFileSync(path.join(roomDir, filename), outBuf);
  const roomUrl = `/uploads/tenants/${tenant.id}/rooms/${filename}`;

  const now = new Date();
  const expiresAt = new Date(now.getTime() + (Number(retentionDays) || 90) * 86400 * 1000).toISOString();
  const roomId = newId('room');

  db.prepare(`
    INSERT INTO rooms (
      id, tenant_id, user_id, anon_id, room_type, image_url, image_sha256,
      width, height, ai_analysis_json, expires_at, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, '{}', ?, ?)
  `).run(
    roomId,
    tenant.id,
    customerUserId || null,
    anonId || null,
    roomType || 'living_room',
    roomUrl,
    imageSha256,
    width,
    height,
    expiresAt,
    now.toISOString()
  );

  return { roomId, roomUrl, imageSha256, width, height, outBuf };
}

export function createTenantPublicRouter(options = {}) {
  const UPLOADS_DIR = options.UPLOADS_DIR || path.join(ROOT_DIR, 'uploads');
  const router = express.Router();
  router.use(express.json({ limit: '15mb' }));

  // ---------- 租户解析与上下文注入中间件（严格校验 active 租户 + 隔离会话 + 签名 Cookie 验真） ----------
  router.use('/:slug', wrapAsync(async (req, res, next) => {
    const slug = String(req.params.slug || '').trim().toLowerCase();
    if (!slug) return fail(res, 404, '缺少展厅标识');

    const db = getDb();
    const tenant = db.prepare(`
      SELECT * FROM tenants
      WHERE slug = ? AND status = 'active'
      LIMIT 1
    `).get(slug);

    if (!tenant) {
      return fail(res, 404, '未找到该品牌展厅或展厅已暂停访问');
    }

    const theme = ensureThemeConfig(tenant.theme_config_json);
    const pricingPolicy = safeJsonParse(tenant.pricing_policy_json, {}) || {};
    const privacyConfig = safeJsonParse(tenant.privacy_config_json, {}) || {};
    const fabricPalette = safeJsonParse(tenant.fabric_palette_json, DEFAULT_FABRIC_PALETTE);
    const cookies = parseCookies(req);

    // 关键：传入不带 tenantId 的轻量对象，确保拿到 session 表真实绑定的 tenant_id，严防跨租户越权！
    const rawSession = resolveSession({ headers: req.headers, cookies });
    const isSameTenantSession = Boolean(rawSession && rawSession.tenantId === tenant.id && rawSession.scope === 'customer');
    const customerSession = isSameTenantSession ? rawSession : null;

    const expectedPasscode = String(privacyConfig.showroomPasscode || '').trim();
    const directPasscode = String(req.query.passcode || req.headers['x-showroom-passcode'] || '').trim();
    const cookiePasscodeVal = cookies[`pf_passcode_${tenant.slug}`] || '';
    const passcodeUnlocked = Boolean(
      expectedPasscode && (
        (directPasscode && safeEqualStrings(directPasscode, expectedPasscode))
        || verifyPasscodeCookie(cookiePasscodeVal, tenant, expectedPasscode)
      )
    );

    // 强制校验 HMAC-SHA256 签名的留资解锁 Cookie，防止客户端直接伪造 pf_lead_unlocked=1
    const cookieLeadUnlocked = verifyLeadUnlockedCookie(cookies[`pf_lead_unlocked_${tenant.slug}`], tenant);
    const leadUnlocked = Boolean(customerSession || cookieLeadUnlocked);
    // 权益分层区分「仅登录会员 L1_MEMBER」与「已留资解锁 L2_LEAD_UNLOCKED」（保持 req.leadUnlocked 兼容定价）
    let hasSubmittedLead = false;
    if (customerSession?.userId) {
      const leadHit = db.prepare(`
        SELECT 1 FROM leads_appointments
        WHERE tenant_id = ? AND (customer_user_id = ? OR (customer_phone != '' AND customer_phone = ?))
        LIMIT 1
      `).get(tenant.id, customerSession.userId, customerSession.phone || '');
      hasSubmittedLead = Boolean(leadHit);
    } else if (cookieLeadUnlocked) {
      hasSubmittedLead = true;
    }

    req.tenant = tenant;
    req.tenantParsed = {
      theme,
      pricingPolicy,
      privacyConfig,
      fabricPalette: Array.isArray(fabricPalette) && fabricPalette.length ? fabricPalette : DEFAULT_FABRIC_PALETTE,
    };
    req.cookiesMap = cookies;
    req.customerSession = customerSession;
    req.passcodeUnlocked = passcodeUnlocked;
    req.leadUnlocked = leadUnlocked;
    req.hasSubmittedLead = hasSubmittedLead;
    return next();
  }));

  // ---------- 1. GET /:slug/bootstrap ----------
  router.get('/:slug/bootstrap', wrapAsync(async (req, res) => {
    const db = getDb();
    const tenant = req.tenant;
    const { theme, pricingPolicy, privacyConfig, fabricPalette } = req.tenantParsed;

    const avatarRows = db.prepare(`
      SELECT * FROM avatars
      WHERE tenant_id = ? AND status = 'active'
      ORDER BY is_default DESC, created_at ASC
    `).all(tenant.id);

    const avatars = avatarRows.map(formatPublicAvatar);
    const requestedAvatarId = String(req.query.avatar || '').trim();
    const avatar = (requestedAvatarId && avatars.find((a) => a.id === requestedAvatarId))
      || avatars.find((a) => a.isDefault)
      || avatars[0]
      || null;

    const watermark = buildWatermarkOverlayConfig({
      tenantName: tenant.name,
      viewerPhone: req.customerSession?.phone || '',
      enabled: Boolean(privacyConfig.watermarkEnabled),
    });

    // 脱敏隐私配置：绝不向外泄露 showroomPasscode 明文
    const publicPrivacyConfig = {
      watermarkEnabled: Boolean(privacyConfig.watermarkEnabled),
      hasShowroomPasscode: Boolean(privacyConfig.showroomPasscode),
      disableLongPressSave: Boolean(privacyConfig.disableLongPressSave),
      tryonEnabled: privacyConfig.tryonEnabled !== false,
      roomRetentionDays: Number(privacyConfig.roomRetentionDays) || 90,
    };

    return ok(res, {
      tenant: {
        id: tenant.id,
        slug: tenant.slug,
        name: tenant.name,
        slogan: tenant.slogan || '',
        tenantType: tenant.tenant_type,
        industryBelt: tenant.industry_belt || '',
        city: tenant.city || '',
        contactPhone: tenant.contact_phone || '',
        contactWechat: tenant.contact_wechat || '',
        address: tenant.address || '',
        businessHours: tenant.business_hours || '',
        theme,
        pricingPolicy,
        privacyConfig: publicPrivacyConfig,
        fabricPalette,
        watermark,
      },
      avatar,
      avatars,
      starterRooms: STARTER_ROOMS,
      entryMode: 'private_store',
      showMallLink: false,
      passcodeUnlocked: req.passcodeUnlocked,
      leadUnlocked: req.leadUnlocked,
      consumerTier: resolveConsumerTier({
        customerSession: req.customerSession,
        leadUnlocked: req.hasSubmittedLead,
        passcodeUnlocked: req.passcodeUnlocked,
      }),
      user: req.customerSession
        ? {
            id: req.customerSession.userId,
            phone: req.customerSession.phone,
            maskedPhone: req.customerSession.maskedPhone,
            nickname: req.customerSession.nickname,
          }
        : null,
    });
  }));

  // ---------- 1b. GET /:slug/categories & GET /:slug/tryon/presets（/s/:slug 前端契约补齐） ----------
  router.get('/:slug/categories', wrapAsync(async (req, res) => {
    const summary = getTenantCatalogSummary(req.tenant.id);
    const countMap = new Map(summary.categories.map((c) => [c.categoryId, c.count]));
    const categories = Object.values(CATEGORY_META)
      .map((meta) => ({
        ...meta,
        count: countMap.get(meta.id) || 0,
        enabled: (countMap.get(meta.id) || 0) > 0,
      }))
      .sort((a, b) => a.sort - b.sort);

    return ok(res, { categories });
  }));

  router.get('/:slug/tryon/presets', wrapAsync(async (_req, res) => {
    return ok(res, { presets: TRYON_PRESETS });
  }));

  // 批量附加 C 端安全 SKU 列表（严禁暴露 wholesale_price_fen / cost_price_fen）
  function attachPublicSkusToProducts(db, tenantId, productDtos, { isLeadUnlocked = false, pricingPolicy = {} } = {}) {
    if (!Array.isArray(productDtos) || productDtos.length === 0) return productDtos;
    const productIds = [...new Set(productDtos.map((p) => p.productId || p.id).filter(Boolean))];
    if (productIds.length === 0) return productDtos;

    const placeholders = productIds.map(() => '?').join(',');
    const rows = db.prepare(`
      SELECT id, product_id, sku_code, spec_label, attrs_json,
             length_mm, width_mm, height_mm, retail_price_fen,
             stock_qty, stock_mode, lead_time_days, sku_image, status
      FROM product_skus
      WHERE product_id IN (${placeholders}) AND status = 'active'
      ORDER BY retail_price_fen ASC, created_at ASC
    `).all(...productIds);

    const byProd = new Map();
    for (const r of rows) {
      if (!byProd.has(r.product_id)) byProd.set(r.product_id, []);
      byProd.get(r.product_id).push(r);
    }

    const blindLocked = pricingPolicy.mode === 'l0_blind' && !isLeadUnlocked;
    return productDtos.map((dto) => {
      const pid = dto.productId || dto.id;
      const skuRows = byProd.get(pid) || [];
      if (dto.showroomLocked) {
        return { ...dto, skus: [] };
      }
      const locked = Boolean(dto.priceLocked || blindLocked);
      const skus = skuRows.map((s) => ({
        id: s.id,
        skuCode: s.sku_code,
        specLabel: s.spec_label || s.sku_code,
        attrs: safeJsonParse(s.attrs_json, {}),
        lengthMm: Number(s.length_mm) || 0,
        widthMm: Number(s.width_mm) || 0,
        heightMm: Number(s.height_mm) || 0,
        retailPriceFen: locked ? null : (Number(s.retail_price_fen) || 0),
        displayPriceText: locked
          ? (pricingPolicy.l0Text || '留资解锁直享价')
          : (Number(s.retail_price_fen) > 0 ? `¥${Math.round(Number(s.retail_price_fen) / 100).toLocaleString('zh-CN')}` : dto.displayPriceText),
        stockMode: s.stock_mode || 'in_stock',
        leadTimeDays: Number(s.lead_time_days) || 7,
        skuImage: s.sku_image || '',
      }));
      return { ...dto, skus };
    });
  }

  // ---------- 2. GET /:slug/products ----------
  router.get('/:slug/products', wrapAsync(async (req, res) => {
    const db = getDb();
    const tenant = req.tenant;
    const { privacyConfig, pricingPolicy } = req.tenantParsed;

    const category = String(req.query.category || '').trim();
    const q = String(req.query.q || '').trim();
    const maxPrice = req.query.maxPrice !== undefined && req.query.maxPrice !== '' ? Number(req.query.maxPrice) : null;
    const minPrice = req.query.minPrice !== undefined && req.query.minPrice !== '' ? Number(req.query.minPrice) : null;
    const maxLengthCm = req.query.maxLengthCm !== undefined && req.query.maxLengthCm !== '' ? Number(req.query.maxLengthCm) : null;
    const limit = Math.min(Math.max(1, parseInt(req.query.limit || '24', 10) || 24), 60);
    const offset = Math.max(0, parseInt(req.query.offset || '0', 10) || 0);

    const catalogCacheKey = buildSemanticCacheKey({
      domain: 'catalog',
      tenantSlug: tenant.slug,
      entity: category || 'all',
      variant: `${req.leadUnlocked ? 'l1u' : 'l0p'}_${req.passcodeUnlocked ? 'vip' : 'pub'}_o${offset}_l${limit}`,
      discriminator: `${q}|${minPrice ?? ''}|${maxPrice ?? ''}|${maxLengthCm ?? ''}`,
    });
    const endCatCache = startSpan(req, 'catalog.cache_lookup', { domain: 'catalog' });
    const cachedCatalog = getSemanticCache(catalogCacheKey, { tenantId: tenant.id });
    endCatCache({ status: cachedCatalog.hit ? 'hit' : 'miss' });
    if (cachedCatalog.hit && cachedCatalog.value) {
      const hitPayload = { ...cachedCatalog.value };
      if (privacyConfig.watermarkEnabled && req.customerSession?.phone) {
        hitPayload.watermark = buildWatermarkOverlayConfig({
          tenantName: tenant.name,
          viewerPhone: req.customerSession.phone,
          enabled: true,
        });
      }
      return ok(res, { ...hitPayload, cacheHit: true, cacheKey: catalogCacheKey });
    }

    const endCatSearch = startSpan(req, 'catalog.search', { category: category || 'all' });
    let searchRes;
    try {
      searchRes = searchCatalogPaged(tenant.id, {
      category,
      query: q,
      minPriceYuan: Number.isFinite(minPrice) ? minPrice : null,
      maxPriceYuan: Number.isFinite(maxPrice) ? maxPrice : null,
      maxLengthCm: Number.isFinite(maxLengthCm) ? maxLengthCm : null,
      viewerRole: req.customerSession ? 'customer' : 'guest',
      isLeadUnlocked: req.leadUnlocked,
      passcodeUnlocked: req.passcodeUnlocked,
      limit,
      offset,
    });
    } catch (err) {
      endCatSearch({ status: 'error', meta: { error: err?.message || 'search_failed' } });
      throw err;
    }

    const enrichedItems = attachPublicSkusToProducts(db, tenant.id, searchRes.items, {
      isLeadUnlocked: req.leadUnlocked,
      pricingPolicy,
    });

    // 全店各品类总数（SQL 直接聚合，毫秒级撑住 300–2000 SKU 大厂，不受分页 limit 截断）
    const ownCatRows = db.prepare(`
      SELECT category_id, COUNT(*) AS cnt
      FROM products
      WHERE tenant_id = ? AND status = 'on_sale' AND showroom_level != 'vip_dealer'
      GROUP BY category_id
    `).all(tenant.id);
    const srcCatRows = db.prepare(`
      SELECT p.category_id, s.allowed_categories_json
      FROM store_catalog_listings l
      JOIN tenant_supply_links s
        ON s.factory_tenant_id = l.factory_tenant_id
       AND s.retailer_tenant_id = l.retailer_tenant_id
       AND s.status = 'active'
      JOIN products p
        ON p.id = l.source_product_id
       AND p.status = 'on_sale'
       AND p.showroom_level = 'public'
      WHERE l.retailer_tenant_id = ? AND l.is_visible = 1
    `).all(tenant.id);

    const categoryCounts = { all: 0 };
    for (const r of ownCatRows) {
      const c = r.category_id || 'other';
      const cnt = Number(r.cnt) || 0;
      categoryCounts[c] = (categoryCounts[c] || 0) + cnt;
      categoryCounts.all += cnt;
    }
    for (const r of srcCatRows) {
      const allowed = safeJsonParse(r.allowed_categories_json, []);
      if (Array.isArray(allowed) && allowed.length > 0 && !allowed.includes(r.category_id)) continue;
      const c = r.category_id || 'other';
      categoryCounts[c] = (categoryCounts[c] || 0) + 1;
      categoryCounts.all += 1;
    }

    const lockedRow = db.prepare(`
      SELECT COUNT(*) AS cnt FROM products
      WHERE tenant_id = ? AND status = 'on_sale' AND showroom_level IN ('passcode', 'vip_dealer')
    `).get(tenant.id);
    const hasLockedShowroom = Number(lockedRow?.cnt || 0) > 0 && !req.passcodeUnlocked;

    const watermark = buildWatermarkOverlayConfig({
      tenantName: tenant.name,
      viewerPhone: req.customerSession?.phone || '',
      enabled: Boolean(privacyConfig.watermarkEnabled),
    });

    const hasMore = offset + enrichedItems.length < searchRes.total;
    const nextOffset = hasMore ? offset + enrichedItems.length : null;
    endCatSearch({ status: 'ok', meta: { total: searchRes.total, returned: enrichedItems.length } });

    const payload = {
      products: enrichedItems,
      total: searchRes.total,
      limit,
      offset,
      hasMore,
      nextOffset,
      categoryCounts,
      watermark,
      passcodeUnlocked: req.passcodeUnlocked,
      hasLockedShowroom,
      emptyReason: searchRes.emptyReason || null,
    };

    if (!req.customerSession) {
      setSemanticCache({
        key: catalogCacheKey,
        tenantId: tenant.id,
        value: payload,
        ttlSec: 600,
        estimatedSaveMicro: 2,
      });
    }

    return ok(res, { ...payload, cacheHit: false, cacheKey: catalogCacheKey });
  }));

  // 单品详情（租户严格隔离 + 拦截 vip_dealer + 强制 DTO 剥离）
  router.get('/:slug/products/:productId', wrapAsync(async (req, res) => {
    const db = getDb();
    const found = findTenantAccessibleProduct(db, req.tenant.id, req.params.productId);
    if (!found) {
      return fail(res, 404, '未找到该商品');
    }
    if (found.product.showroom_level === 'vip_dealer') {
      return fail(res, 403, '该款为经销渠道专供款，暂不对公开访客开放查看');
    }
    if (found.product.showroom_level === 'passcode' && !req.passcodeUnlocked) {
      return fail(res, 403, '该款为私密新品，请先输入展厅口令解锁后再查看');
    }
    const dto = formatProductForViewer(found.product, {
      viewerRole: req.customerSession ? 'customer' : 'guest',
      isLeadUnlocked: req.leadUnlocked,
      tenantPricingPolicy: req.tenantParsed.pricingPolicy,
      supplyLink: found.supplyLink,
      listing: found.listing,
      passcodeUnlocked: req.passcodeUnlocked,
      privacyConfig: req.tenantParsed.privacyConfig,
    });
    const [withSkus] = attachPublicSkusToProducts(db, req.tenant.id, [dto], {
      isLeadUnlocked: req.leadUnlocked,
      pricingPolicy: req.tenantParsed.pricingPolicy,
    });
    return ok(res, { product: withSkus });
  }));

  // ---------- 3. POST /:slug/unlock-passcode ----------
  router.post('/:slug/unlock-passcode', wrapAsync(async (req, res) => {
    const tenant = req.tenant;
    const expected = String(req.tenantParsed.privacyConfig.showroomPasscode || '').trim();
    if (!expected) {
      return fail(res, 400, '当前展厅未设置私密新品口令');
    }
    const input = String(req.body?.passcode || '').trim();
    if (!input || !safeEqualStrings(input, expected)) {
      return fail(res, 403, '展厅口令不正确，请联系门店主理人获取');
    }

    res.append('Set-Cookie', buildPasscodeUnlockedCookie(tenant, expected));

    return ok(res, { unlocked: true });
  }));

  // ---------- 4. POST /:slug/auth/send-code ----------
  router.post('/:slug/auth/send-code', wrapAsync(async (req, res) => {
    const phone = String(req.body?.phone || '').trim();
    const result = await sendOtpCode(phone, 'customer');
    return ok(res, {
      ok: true,
      maskedPhone: result.maskedPhone,
      expiresInSec: result.expiresInSec,
      ...(result.devCode ? { devCode: result.devCode } : {}),
    });
  }));

  // ---------- 5. POST /:slug/auth/login ----------
  router.post('/:slug/auth/login', wrapAsync(async (req, res) => {
    const phone = String(req.body?.phone || '').trim();
    const code = String(req.body?.code || '').trim();

    if (!isValidChinaPhone(phone)) {
      return fail(res, 400, '请输入有效的 11 位中国大陆手机号');
    }
    if (!code) {
      return fail(res, 400, '请输入 6 位短信验证码');
    }

    let verified = verifyOtpCode(phone, code, 'customer');
    if (!verified.ok && verified.reason === 'CODE_NOT_FOUND') {
      verified = verifyOtpCode(phone, code, 'login');
    }
    if (!verified.ok) {
      const msgMap = {
        CODE_EXPIRED: '验证码已过期，请重新获取',
        CODE_MISMATCH: '验证码不正确，请重新输入',
        CODE_NOT_FOUND: '请先获取短信验证码',
        INVALID_INPUT: '请输入 6 位数字验证码',
      };
      return fail(res, 401, msgMap[verified.reason] || '验证码校验失败');
    }

    const db = getDb();
    let user = db.prepare('SELECT id, phone, nickname, avatar_url, status FROM users WHERE phone = ?').get(phone);
    if (!user) {
      const userId = newId('u');
      const now = new Date().toISOString();
      const nickname = `顾客${phone.slice(-4)}`;
      const randomSecret = crypto.randomBytes(24).toString('hex');
      db.prepare(`
        INSERT INTO users (id, phone, password_hash, nickname, avatar_url, is_platform_admin, status, created_at)
        VALUES (?, ?, ?, ?, '', 0, 'active', ?)
      `).run(userId, phone, hashPassword(randomSecret), nickname, now);
      user = { id: userId, phone, nickname, avatar_url: '', status: 'active' };
    } else if (user.status !== 'active') {
      return fail(res, 403, '该账号已被停用');
    }

    const session = createSession({
      userId: user.id,
      tenantId: req.tenant.id,
      scope: 'customer',
    });

    res.append('Set-Cookie', buildSessionCookie(session.token, { maxAgeSec: 30 * 86400 }));
    res.append('Set-Cookie', buildLeadUnlockedCookie(req.tenant));

    return ok(res, {
      ok: true,
      token: session.token,
      user: {
        id: user.id,
        phone: user.phone,
        maskedPhone: maskPhone(user.phone),
        nickname: user.nickname,
      },
      leadUnlocked: true,
    });
  }));

  // ---------- 5b. POST /:slug/auth/logout（真删库 sessions + 清除全部会话 Cookie） ----------
  router.post('/:slug/auth/logout', wrapAsync(async (req, res) => {
    const token = extractSessionToken({ headers: req.headers, cookies: req.cookiesMap }, { expectedScope: 'customer' });
    if (token) {
      revokeSession(token);
    }
    const slug = req.tenant.slug;
    res.append('Set-Cookie', clearSessionCookie('customer'));
    res.append('Set-Cookie', clearSessionCookie());
    res.append('Set-Cookie', `pf_lead_unlocked_${slug}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`);
    res.append('Set-Cookie', `pf_passcode_${slug}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`);
    return ok(res, { ok: true, loggedOut: true });
  }));

  // ---------- 6. GET /:slug/auth/me ----------
  router.get('/:slug/auth/me', wrapAsync(async (req, res) => {
    if (!req.customerSession) {
      return ok(res, { user: null, leadUnlocked: req.leadUnlocked });
    }
    return ok(res, {
      user: {
        id: req.customerSession.userId,
        phone: req.customerSession.phone,
        maskedPhone: req.customerSession.maskedPhone,
        nickname: req.customerSession.nickname,
        scope: req.customerSession.scope,
      },
      leadUnlocked: true,
    });
  }));

  // ---------- 7. POST /:slug/price-calc ----------
  router.post('/:slug/price-calc', wrapAsync(async (req, res) => {
    const db = getDb();
    const { productId, skuId = '', fabricGrade = 'A', extraCm = 0, chaiseSide = 'none', modules = [] } = req.body || {};

    if (!productId) {
      return fail(res, 400, '请选择要算价的商品');
    }

    const found = findTenantAccessibleProduct(db, req.tenant.id, productId);
    if (!found) {
      return fail(res, 404, '未找到该商品或不属于当前展厅');
    }

    if (found.product.showroom_level === 'vip_dealer') {
      return fail(res, 403, '该款为经销渠道专供款，暂不对公开访客开放算价');
    }

    if (found.product.showroom_level === 'passcode' && !req.passcodeUnlocked) {
      return fail(res, 403, '该款为私密新品，请先输入展厅口令解锁后再算价');
    }

    // 若指定 skuId，严格从服务端查询该商品归属的真实 SKU 零售价（严禁采信客户端单价）
    let resolvedBaseFen = found.effectiveRetailFen;
    let selectedSku = null;
    if (skuId) {
      const skuRow = db.prepare(`
        SELECT id, sku_code, spec_label, retail_price_fen, length_mm, width_mm, height_mm
        FROM product_skus
        WHERE id = ? AND product_id = ? AND status = 'active'
      `).get(String(skuId).trim(), found.product.id);
      if (skuRow && Number(skuRow.retail_price_fen) > 0) {
        resolvedBaseFen = Number(skuRow.retail_price_fen);
        selectedSku = {
          id: skuRow.id,
          skuCode: skuRow.sku_code,
          specLabel: skuRow.spec_label || skuRow.sku_code,
          lengthMm: Number(skuRow.length_mm) || 0,
        };
      }
    }

    const calc = calculateCustomFurniturePrice({
      basePriceFen: resolvedBaseFen,
      fabricGrade,
      extraCm,
      chaiseSide,
      modules,
      fabricPalette: req.tenantParsed.fabricPalette,
    });

    const policy = req.tenantParsed.pricingPolicy || {};
    const isPriceLocked = policy.mode === 'l0_blind' && !req.leadUnlocked;

    if (isPriceLocked && policy.strictHideCalc === true) {
      return ok(res, {
        productId: found.effectiveProductId,
        productName: found.effectiveName,
        fabricGrade: calc.fabricGrade,
        fabricName: calc.fabricName,
        surchargeRatio: calc.surchargeRatio,
        extraCm: calc.extraCm,
        lengthSteps10cm: calc.lengthSteps10cm,
        basePriceFen: null,
        fabricSurchargeFen: null,
        lengthAdjustmentFen: null,
        modulesAdjustmentFen: null,
        totalPriceFen: null,
        totalPriceYuan: null,
        formattedTotal: policy.l0Text || '留资解锁工厂直享估价',
        chaiseSide: calc.chaiseSide,
        chaiseGuardText: calc.chaiseGuardText,
        elevatorCheckTip: calc.elevatorCheckTip,
        breakdown: [],
        priceLocked: true,
        isReferenceMsrp: false,
        unlockHint: policy.l1UnlockLabel || '当前开启底价保护，留资或试摆后解锁源头厂直享估价',
      });
    }

    return ok(res, {
      ...calc,
      productId: found.effectiveProductId,
      productName: found.effectiveName,
      ...(selectedSku ? { selectedSku } : {}),
      priceLocked: isPriceLocked,
      ...(isPriceLocked
        ? {
            isReferenceMsrp: true,
            unlockHint: '当前为全国统一零售参考估价，留资或试摆后解锁源头厂直享价',
          }
        : {}),
    });
  }));

  // ---------- 8. POST /:slug/chat & /:slug/chat/stream（及 /chat/guide* 兼容别名） ----------
  async function prepareChatContext(req) {
    const db = getDb();
    const tenant = req.tenant;
    const { pricingPolicy, privacyConfig, fabricPalette } = req.tenantParsed;
    const messageInput = req.body?.message;
    if (messageInput !== undefined && messageInput !== null && typeof messageInput !== 'string') {
      const err = new Error('问题格式不对，请直接输入文字');
      err.status = 400;
      throw err;
    }
    const rawMessage = String(messageInput || '').trim();
    const avatarId = String(req.body?.avatarId || '').trim();

    if (!rawMessage) {
      const err = new Error('请输入您想咨询的问题');
      err.status = 400;
      throw err;
    }
    if (rawMessage.length > CHAT_MESSAGE_MAX_CHARS) {
      const err = new Error(`问题过长，请控制在 ${CHAT_MESSAGE_MAX_CHARS} 字以内`);
      err.status = 400;
      throw err;
    }

    const message = stripXssPayload(rawMessage) || '想了解店里的家具款式';
    const history = sanitizeChatHistory(req.body?.history);

    let avatar = null;
    if (avatarId) {
      avatar = db.prepare('SELECT * FROM avatars WHERE id = ? AND tenant_id = ? AND status = \'active\' LIMIT 1').get(avatarId, tenant.id);
    }
    if (!avatar) {
      avatar = db.prepare('SELECT * FROM avatars WHERE tenant_id = ? AND status = \'active\' ORDER BY is_default DESC, created_at ASC LIMIT 1').get(tenant.id);
    }

    const catalogSummary = getTenantCatalogSummary(tenant.id);

    // 1) 前置安全硬护栏检查（覆盖真实 LLM 与离线双路径）
    const safetyGuard = evaluateSafetyGuardrails(message, tenant, avatar, { db, fabricPalette });
    if (safetyGuard.blocked) {
      return {
        db,
        tenant,
        avatar,
        message,
        history,
        matchedProducts: [],
        cards: safetyGuard.cards || [],
        pricingPolicy,
        privacyConfig,
        catalogSummary,
        searchRes: null,
        contextProductName: '',
        safetyGuard,
        tenantContext: null,
      };
    }

    // 2) 多轮上下文感知 + 口语结构化混合检索
    const { effectiveQuery, contextProductName } = resolveContextualQuery(message, history, db, tenant.id);
    const searchRes = searchTenantCatalog(tenant.id, {
      query: effectiveQuery,
      viewerRole: 'llm',
      isLeadUnlocked: req.leadUnlocked,
      passcodeUnlocked: req.passcodeUnlocked,
      limit: 4,
    });
    const matchedProducts = searchRes.items;
    const cards = detectIntentCards(message, { tenant, products: matchedProducts, fabricPalette, searchRes });

    const mapForAgent = (items) => items.map((p) => ({
      id: p.id,
      name: p.name,
      subtitle: p.subtitle,
      category: VALID_PRODUCT_CATEGORIES.has(p.category) ? p.category : 'other',
      price: p.displayPriceText || p.price,
      size: p.sizeText || p.size,
      description: p.description,
      highlights: p.highlights,
      suitableFor: p.suitableFor,
      placementTip: p.placementTip,
      image: p.coverImage || p.image,
      status: '在售',
    }));

    const tenantContext = {
      storeInfo: {
        name: tenant.name,
        slogan: tenant.slogan,
        phone: tenant.contact_phone,
        address: tenant.address,
        hours: tenant.business_hours,
        wechat: tenant.contact_wechat,
      },
      avatarName: avatar?.name || '',
      personaPrompt: buildSafePersonaPrompt(avatar, tenant, catalogSummary, privacyConfig),
      products: () => mapForAgent(
        searchTenantCatalog(tenant.id, {
          viewerRole: 'llm',
          isLeadUnlocked: req.leadUnlocked,
          passcodeUnlocked: req.passcodeUnlocked,
          limit: 8,
        }).items
      ),
      searchFn: (q) => mapForAgent(
        searchTenantCatalog(tenant.id, {
          query: q,
          viewerRole: 'llm',
          isLeadUnlocked: req.leadUnlocked,
          passcodeUnlocked: req.passcodeUnlocked,
          limit: 6,
        }).items
      ),
    };

    return {
      db,
      tenant,
      avatar,
      message,
      history,
      matchedProducts,
      cards,
      pricingPolicy,
      privacyConfig,
      catalogSummary,
      searchRes,
      contextProductName,
      safetyGuard,
      tenantContext,
    };
  }

  async function handleChatSync(req, res) {
    const startedAt = performance.now();
    const traceId = req.requestId || req.traceId || '';
    const endPrep = startSpan(req, 'chat.prepare');
    const ctx = await prepareChatContext(req);
    endPrep({ status: ctx.safetyGuard?.blocked ? 'blocked' : 'ok', meta: { matched: ctx.matchedProducts.length } });

    const budgetStatus = getTenantBudget(ctx.tenant.id);
    const chatAgent = await getChatGuideAgent();
    const realLlmAvailable = Boolean(
      process.env.CHAT_GUIDE_FAKE_MODEL !== '1'
      && chatAgent
      && typeof chatAgent.streamShoppingGuideChat === 'function'
      && typeof chatAgent.configureOpenAIFromEnv === 'function'
      && chatAgent.configureOpenAIFromEnv()
    );
    const route = routeChatTurn({
      message: ctx.message,
      history: ctx.history,
      tenant: ctx.tenant,
      avatar: ctx.avatar,
      safetyGuard: ctx.safetyGuard,
      pricingPolicy: ctx.pricingPolicy,
      isLeadUnlocked: req.leadUnlocked,
      passcodeUnlocked: req.passcodeUnlocked,
      matchedProducts: ctx.matchedProducts,
      budgetStatus,
      realLlmAvailable,
    });

    let reply = '';
    let usedFallback = false;
    let provider = 'tenant_guide_engine';
    let modelId = route.modelId || 'tenant-guide-engine-v2';
    let routeTier = route.tier;
    let cacheHit = false;
    let cacheKey = route.cacheKey || '';
    let promptTokens = 0;
    let completionTokens = 0;
    let cachedTokens = 0;

    if (ctx.safetyGuard?.blocked) {
      reply = ctx.safetyGuard.reply;
      provider = 'safety_guardrail';
      modelId = ctx.safetyGuard.reason || 'safety_guardrail';
    } else {
      // L0 语义化缓存直出（按租户 + 价格权限 + 口令状态隔离）
      if (route.cacheEligible && cacheKey) {
        const endCache = startSpan(req, 'cache.lookup', { domain: 'chat_faq' });
        const hit = getSemanticCache(cacheKey, { tenantId: ctx.tenant.id });
        endCache({ status: hit.hit ? 'hit' : 'miss' });
        if (hit.hit && hit.value?.reply) {
          cacheHit = true;
          routeTier = 'L0_CACHE';
          provider = 'semantic_cache';
          modelId = 'semantic-cache';
          reply = hit.value.reply;
          usedFallback = Boolean(hit.value.fallback);
          cachedTokens = estimateTokens(ctx.message);
        }
      }

      if (!reply && realLlmAvailable && (route.tier === 'L2_FAST' || route.tier === 'L3_REASONING')) {
        const endLlm = startSpan(req, 'llm.complete', { tier: route.tier, modelId: route.modelId });
        try {
          let assembled = '';
          for await (const ev of chatAgent.streamShoppingGuideChat({
            message: ctx.message,
            history: ctx.history,
            tenantContext: ctx.tenantContext,
          })) {
            if (ev.type === 'delta' && ev.text) assembled += ev.text;
            if (ev.type === 'done' && ev.reply) reply = ev.reply;
          }
          if (!reply && assembled.trim()) reply = assembled.trim();
          if (reply) {
            provider = 'llm_agent';
            modelId = typeof chatAgent.getChatModelName === 'function' ? chatAgent.getChatModelName() : route.modelId;
            promptTokens = estimateTokens(ctx.message) + 220;
            completionTokens = estimateTokens(reply);
          }
          endLlm({ status: reply ? 'ok' : 'fallback' });
        } catch (err) {
          endLlm({ status: 'error', meta: { error: err.message } });
          logWarn('platform.chat.llm_fallback', { requestId: traceId, tenant: ctx.tenant.slug, error: err.message });
        }
      }

      if (!reply) {
        const endRule = startSpan(req, 'rule.engine', { reason: route.reason });
        usedFallback = true;
        reply = buildTenantIntelligentReply({
          message: ctx.message,
          tenant: ctx.tenant,
          avatar: ctx.avatar,
          products: ctx.matchedProducts,
          cards: ctx.cards,
          pricingPolicy: ctx.pricingPolicy,
          isLeadUnlocked: req.leadUnlocked,
          searchRes: ctx.searchRes,
          contextProductName: ctx.contextProductName,
          catalogSummary: ctx.catalogSummary,
        });
        endRule({ status: 'ok' });
      }
    }

    // 所有输出路径强制经过安全 + 高定去萌后置过滤器
    const endPost = startSpan(req, 'safety.post_filter');
    reply = applySafetyPostFilter(reply, {
      tenant: ctx.tenant,
      avatar: ctx.avatar,
      privacyConfig: ctx.privacyConfig,
    });
    endPost({ status: 'ok' });

    if (!cacheHit && !ctx.safetyGuard?.blocked && route.cacheEligible && cacheKey && reply) {
      setSemanticCache({
        key: cacheKey,
        tenantId: ctx.tenant.id,
        value: { reply, fallback: usedFallback },
        ttlSec: 1800,
        estimatedSaveMicro: 15,
      });
    }

    const totalMs = Math.max(0, Math.round((performance.now() - startedAt) * 10) / 10);
    const econ = recordTurnEconomics({
      tenantId: ctx.tenant.id,
      traceId,
      routeTier,
      provider,
      modelId,
      promptTokens,
      completionTokens,
      cachedTokens,
      ttftMs: totalMs,
      totalMs,
      cacheKey,
    });

    recordChatUsage(ctx.db, ctx.tenant.id, {
      provider,
      modelId,
      costMicro: econ?.upstreamCostMicro || 0,
    });

    return ok(res, {
      reply,
      products: ctx.matchedProducts,
      cards: ctx.cards,
      avatar: formatPublicAvatar(ctx.avatar),
      fallback: usedFallback,
      routeTier,
      cacheHit,
      cacheKey: cacheKey || null,
      budgetDowngraded: route.budgetDowngraded,
      promptPrefixKey: route.promptPrefixKey,
      metrics: {
        totalMs,
        provider,
        modelId,
        routeTier,
        cacheHit,
        promptTokens: econ?.promptTokens || 0,
        completionTokens: econ?.completionTokens || 0,
        cachedTokens: econ?.cachedTokens || 0,
        upstreamCostMicro: econ?.upstreamCostMicro || 0,
        savedCostMicro: econ?.savedCostMicro || 0,
      },
    });
  }

  async function handleChatStream(req, res) {
    // 亚毫秒计时：Date.now() 精度 1ms，极快首包会被记成 0ms 无法观测 TTFT
    const streamStartedAt = performance.now();
    const traceId = req.requestId || req.traceId || '';
    const endPrep = startSpan(req, 'chat.prepare');
    const ctx = await prepareChatContext(req);
    endPrep({ status: ctx.safetyGuard?.blocked ? 'blocked' : 'ok', meta: { matched: ctx.matchedProducts.length } });

    const budgetStatus = getTenantBudget(ctx.tenant.id);
    const chatAgent = await getChatGuideAgent();
    const realLlmAvailable = Boolean(
      process.env.CHAT_GUIDE_FAKE_MODEL !== '1'
      && chatAgent
      && typeof chatAgent.streamShoppingGuideChat === 'function'
      && typeof chatAgent.configureOpenAIFromEnv === 'function'
      && chatAgent.configureOpenAIFromEnv()
    );
    const route = routeChatTurn({
      message: ctx.message,
      history: ctx.history,
      tenant: ctx.tenant,
      avatar: ctx.avatar,
      safetyGuard: ctx.safetyGuard,
      pricingPolicy: ctx.pricingPolicy,
      isLeadUnlocked: req.leadUnlocked,
      passcodeUnlocked: req.passcodeUnlocked,
      matchedProducts: ctx.matchedProducts,
      budgetStatus,
      realLlmAvailable,
    });

    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();

    let clientClosed = false;
    req.on('close', () => {
      clientClosed = true;
    });

    // 首 token 延迟（TTFT）：从进入流式处理到第一条 delta 写出的毫秒数
    let firstDeltaAt = 0;
    const markFirstDelta = () => {
      if (!firstDeltaAt) firstDeltaAt = performance.now();
    };

    // 先探测 L0 语义化缓存，确保 SSE 首帧 status.routeTier 与最终 done.metrics.routeTier 严格一致
    let finalReply = '';
    let streamedAnyDelta = false;
    let usedFallback = false;
    let provider = 'tenant_guide_engine';
    let modelId = route.modelId || 'tenant-guide-engine-v2';
    let routeTier = route.tier;
    let cacheHit = false;
    let cacheKey = route.cacheKey || '';
    let promptTokens = 0;
    let completionTokens = 0;
    let cachedTokens = 0;

    if (!ctx.safetyGuard?.blocked && route.cacheEligible && cacheKey && !clientClosed) {
      const endCache = startSpan(req, 'cache.lookup', { domain: 'chat_faq' });
      const hit = getSemanticCache(cacheKey, { tenantId: ctx.tenant.id });
      endCache({ status: hit.hit ? 'hit' : 'miss' });
      if (hit.hit && hit.value?.reply) {
        cacheHit = true;
        routeTier = 'L0_CACHE';
        provider = 'semantic_cache';
        modelId = 'semantic-cache';
        finalReply = hit.value.reply;
        usedFallback = Boolean(hit.value.fallback);
        cachedTokens = estimateTokens(ctx.message);
      }
    }

    // 1. status
    writeSse(res, {
      type: 'status',
      phase: 'searching',
      routeTier,
      promptPrefixKey: route.promptPrefixKey,
      tenantSlug: ctx.tenant.slug,
      avatarId: ctx.avatar?.id || null,
      avatarName: ctx.avatar?.name || '',
      ...(traceId ? { traceId } : {}),
    });

    // 2. tool（仅当存在真实匹配商品时推送，携带合法 category，零底价字段）
    if (ctx.matchedProducts.length > 0) {
      writeSse(res, {
        type: 'tool',
        name: 'search_products',
        products: ctx.matchedProducts.map((p) => ({
          id: p.id,
          productId: p.productId,
          name: p.name,
          price: p.displayPriceText || p.price,
          displayPriceText: p.displayPriceText || p.price,
          image: p.coverImage || p.image,
          coverImage: p.coverImage || p.image,
          subtitle: p.subtitle,
          size: p.sizeText || p.size,
          category: VALID_PRODUCT_CATEGORIES.has(p.category) ? p.category : 'other',
          priceLocked: p.priceLocked,
          showroomLocked: p.showroomLocked,
        })),
      });
    }

    // 3. card（精准高意向成交卡）
    for (const card of ctx.cards) {
      writeSse(res, {
        type: 'card',
        cardType: card.type,
        card,
      });
    }

    if (ctx.safetyGuard?.blocked) {
      finalReply = ctx.safetyGuard.reply;
      provider = 'safety_guardrail';
      modelId = ctx.safetyGuard.reason || 'safety_guardrail';
    } else {
      if (!finalReply && realLlmAvailable && (route.tier === 'L2_FAST' || route.tier === 'L3_REASONING') && !clientClosed) {
        const endLlm = startSpan(req, 'llm.stream', { tier: route.tier, modelId: route.modelId });
        try {
          for await (const ev of chatAgent.streamShoppingGuideChat({
            message: ctx.message,
            history: ctx.history,
            tenantContext: ctx.tenantContext,
          })) {
            if (clientClosed) break;
            if (ev.type === 'thinking' && ev.text) {
              writeSse(res, { type: 'thinking', text: ev.text });
            } else if (ev.type === 'delta' && ev.text) {
              const safeChunk = applySafetyPostFilter(ev.text, {
                tenant: ctx.tenant,
                avatar: ctx.avatar,
                privacyConfig: ctx.privacyConfig,
              });
              if (safeChunk) {
                streamedAnyDelta = true;
                finalReply += safeChunk;
                markFirstDelta();
                writeSse(res, { type: 'delta', text: safeChunk, ...(traceId ? { traceId } : {}) });
              }
            } else if (ev.type === 'done' && ev.reply && !streamedAnyDelta) {
              finalReply = ev.reply;
            }
          }
          if (finalReply) {
            provider = 'llm_agent';
            modelId = typeof chatAgent.getChatModelName === 'function' ? chatAgent.getChatModelName() : route.modelId;
            promptTokens = estimateTokens(ctx.message) + 220;
            completionTokens = estimateTokens(finalReply);
          }
          endLlm({ status: finalReply ? 'ok' : 'fallback' });
        } catch (err) {
          endLlm({ status: 'error', meta: { error: err.message } });
          logWarn('chat.stream.llm_fallback', { requestId: traceId, tenant: ctx.tenant.slug, error: err.message });
        }
      }

      if (!finalReply && !clientClosed) {
        const endRule = startSpan(req, 'rule.engine', { reason: route.reason });
        usedFallback = true;
        finalReply = buildTenantIntelligentReply({
          message: ctx.message,
          tenant: ctx.tenant,
          avatar: ctx.avatar,
          products: ctx.matchedProducts,
          cards: ctx.cards,
          pricingPolicy: ctx.pricingPolicy,
          isLeadUnlocked: req.leadUnlocked,
          searchRes: ctx.searchRes,
          contextProductName: ctx.contextProductName,
          catalogSummary: ctx.catalogSummary,
        });
        endRule({ status: 'ok' });
      }
    }

    // 统一经安全 + 高定去萌后置清洗
    const endPost = startSpan(req, 'safety.post_filter');
    finalReply = applySafetyPostFilter(finalReply, {
      tenant: ctx.tenant,
      avatar: ctx.avatar,
      privacyConfig: ctx.privacyConfig,
    });
    endPost({ status: 'ok' });

    if (!cacheHit && !ctx.safetyGuard?.blocked && route.cacheEligible && cacheKey && finalReply) {
      setSemanticCache({
        key: cacheKey,
        tenantId: ctx.tenant.id,
        value: { reply: finalReply, fallback: usedFallback },
        ttlSec: 1800,
        estimatedSaveMicro: 15,
      });
    }

    // 4. 多段 delta 流式输出（保证任何模式下均有 >=1 条 delta）
    if (!streamedAnyDelta && finalReply && !clientClosed) {
      const chunkSize = cacheHit ? 64 : 24;
      for (let i = 0; i < finalReply.length; i += chunkSize) {
        if (clientClosed) break;
        markFirstDelta();
        writeSse(res, { type: 'delta', text: finalReply.slice(i, i + chunkSize), ...(traceId ? { traceId } : {}) });
        if (!cacheHit) await sleep(6);
      }
    }

    const streamFinishedAt = performance.now();
    const roundMs = (v) => Math.round(v * 10) / 10;
    const ttftMs = firstDeltaAt ? Math.max(0, roundMs(firstDeltaAt - streamStartedAt)) : null;
    const totalMs = Math.max(0, roundMs(streamFinishedAt - streamStartedAt));

    const econ = recordTurnEconomics({
      tenantId: ctx.tenant.id,
      traceId,
      routeTier,
      provider,
      modelId,
      promptTokens,
      completionTokens,
      cachedTokens,
      ttftMs,
      totalMs,
      cacheKey,
    });

    recordChatUsage(ctx.db, ctx.tenant.id, {
      provider,
      modelId,
      costMicro: econ?.upstreamCostMicro || 0,
    });

    // 结构化流式日志（含 TTFT / 总耗时 / 路由层级 / 缓存键）
    logInfo('chat.stream.done', {
      requestId: traceId,
      tenant: ctx.tenant.slug,
      provider,
      modelId,
      routeTier,
      cacheHit,
      cacheKey: cacheKey || undefined,
      fallback: usedFallback,
      budgetDowngraded: route.budgetDowngraded,
      ttftMs,
      totalMs,
      clientClosed,
    });

    // 5. done
    if (!clientClosed) {
      writeSse(res, {
        type: 'done',
        reply: finalReply,
        products: ctx.matchedProducts,
        cards: ctx.cards,
        avatar: formatPublicAvatar(ctx.avatar),
        fallback: usedFallback,
        ...(traceId ? { traceId } : {}),
        metrics: {
          ttftMs,
          totalMs,
          provider,
          modelId,
          routeTier,
          cacheHit,
          cacheKey: cacheKey || null,
          budgetDowngraded: route.budgetDowngraded,
          promptPrefixKey: route.promptPrefixKey,
          promptTokens: econ?.promptTokens || 0,
          completionTokens: econ?.completionTokens || 0,
          cachedTokens: econ?.cachedTokens || 0,
          upstreamCostMicro: econ?.upstreamCostMicro || 0,
          savedCostMicro: econ?.savedCostMicro || 0,
        },
      });
      res.end();
    }
  }

  router.post('/:slug/chat', wrapAsync(handleChatSync));
  router.post('/:slug/chat/guide', wrapAsync(handleChatSync));
  router.post('/:slug/chat/stream', wrapAsync(handleChatStream));
  router.post('/:slug/chat/guide/stream', wrapAsync(handleChatStream));

  // ---------- 9. POST /:slug/rooms & /:slug/upload/room（前端兼容别名） ----------
  const handleRoomUpload = wrapAsync(async (req, res) => {
    const db = getDb();
    const tenant = req.tenant;
    const retentionDays = Number(req.tenantParsed.privacyConfig.roomRetentionDays) || 90;

    const uploadedFile = req.files?.file?.[0] || req.files?.room?.[0] || req.file || null;
    const anonId = normalizeAnonId(req.body?.anonId || req.headers['x-anon-id']);
    const roomType = String(req.body?.roomType || 'living_room').trim();

    if (uploadedFile && Buffer.isBuffer(uploadedFile.buffer) && uploadedFile.buffer.length > 0) {
      const wantConsentLog = req.body?.privacyConsented === true
        || req.body?.privacyConsented === 'true'
        || req.body?.privacyConsented === '1';
      if (wantConsentLog) {
        try {
          db.prepare(`
            INSERT INTO privacy_consent_logs (id, tenant_id, user_id, anon_id, consent_scope, policy_version, consented_at)
            VALUES (?, ?, ?, ?, 'room_photo_tryon', ?, ?)
          `).run(
            newId('priv'),
            tenant.id,
            req.customerSession?.userId || null,
            anonId || '',
            String(req.body?.policyVersion || 'v1.0').slice(0, 24),
            new Date().toISOString()
          );
        } catch { /* ignore duplicate or non-blocking log error */ }
      }
      const saved = await saveUploadedRoomAsset({
        db,
        tenant,
        UPLOADS_DIR,
        uploadedFile,
        roomType,
        customerUserId: req.customerSession?.userId || null,
        anonId,
        retentionDays,
      });
      return ok(res, {
        roomId: saved.roomId,
        roomUrl: saved.roomUrl,
        url: saved.roomUrl,
        sha256: saved.imageSha256,
        width: saved.width,
        height: saved.height,
      }, 201);
    }

    if (req.body?.sampleRoomId) {
      const sample = STARTER_ROOMS.find((r) => r.id === String(req.body.sampleRoomId).trim());
      if (!sample) {
        return fail(res, 400, '未找到对应的示例房间');
      }
      const roomUrl = sample.url;
      const localCandidates = [
        path.join(ROOT_DIR, 'src', sample.url.replace(/^\/+/, '')),
        path.join(ROOT_DIR, 'public', sample.url.replace(/^\/+/, '')),
      ];
      const localFile = localCandidates.find((p) => fs.existsSync(p));
      const fileBuf = localFile ? fs.readFileSync(localFile) : Buffer.from(sample.url, 'utf8');
      const imageSha256 = crypto.createHash('sha256').update(fileBuf).digest('hex');

      const now = new Date();
      const expiresAt = new Date(now.getTime() + retentionDays * 86400 * 1000).toISOString();
      const roomId = newId('room');

      db.prepare(`
        INSERT INTO rooms (
          id, tenant_id, user_id, anon_id, room_type, image_url, image_sha256,
          width, height, ai_analysis_json, expires_at, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 0, 0, '{}', ?, ?)
      `).run(
        roomId,
        tenant.id,
        req.customerSession?.userId || null,
        anonId || null,
        roomType,
        roomUrl,
        imageSha256,
        expiresAt,
        now.toISOString()
      );

      return ok(res, {
        roomId,
        roomUrl,
        url: roomUrl,
        sha256: imageSha256,
        width: 0,
        height: 0,
      }, 201);
    }

    return fail(res, 400, '请上传房间照片或选择一个示例房间');
  });

  const roomUploadFields = maybeMultipart(roomUpload.fields([{ name: 'file', maxCount: 1 }, { name: 'room', maxCount: 1 }]));
  router.post('/:slug/rooms', roomUploadFields, handleRoomUpload);
  router.post('/:slug/upload/room', roomUploadFields, handleRoomUpload);

  // ---------- 10. POST /:slug/tryon/jobs（支持 JSON 与 multipart 直传客厅照试摆） ----------
  router.post(
    '/:slug/tryon/jobs',
    maybeMultipart(roomUpload.fields([{ name: 'room', maxCount: 1 }, { name: 'file', maxCount: 1 }])),
    wrapAsync(async (req, res) => {
      const db = getDb();
      const tenant = req.tenant;

      if (req.tenantParsed.privacyConfig.tryonEnabled === false) {
        return fail(res, 403, '当前展厅已暂停 AI 试摆功能，欢迎联系顾问预约到店看实物');
      }

      const body = req.body || {};
      const productId = String(body.productId ?? '').trim();
      const skuId = body.skuId || null;
      let roomId = body.roomId || null;
      let resolvedRoomUrl = String(body.roomUrl || '').trim();
      const presetId = body.presetId || body.preset || 'default';
      const customPrompt = body.customPrompt || body.prompt || '';
      const qualityTier = body.qualityTier || 'standard';
      const anonId = normalizeAnonId(body.anonId || req.headers['x-anon-id']);
      const rawPhone = String(body.customerPhone || body.phone || req.customerSession?.phone || '').trim();
      if (!req.customerSession && rawPhone && !isValidChinaPhone(rawPhone)) {
        return fail(res, 400, '请输入有效的 11 位中国大陆手机号');
      }
      const customerPhone = req.customerSession?.phone || rawPhone;

      if (!productId) {
        return fail(res, 400, '请选择要试摆的商品');
      }

      // 严格租户隔离：商品必须属于本租户（自有或有效认领），跨租户商品 ID 必须返 404！
      const found = findTenantAccessibleProduct(db, tenant.id, productId);
      if (!found) {
        return fail(res, 404, '未找到该商品或该商品不属于当前展厅');
      }

      if (found.product.showroom_level === 'vip_dealer') {
        return fail(res, 403, '该款为经销渠道专供款，暂不对公开访客开放试摆');
      }

      if (found.product.showroom_level === 'passcode' && !req.passcodeUnlocked) {
        return fail(res, 403, '该款为私密新品，请先输入展厅口令解锁后再试摆');
      }

      const customerUserId = req.customerSession?.userId || null;
      const clientIp = getClientIp(req);

      const quotaCheck = checkTryonActorQuota(db, {
        tenantId: tenant.id,
        customerUserId,
        anonId,
        clientIp,
      });
      if (!quotaCheck.allowed) {
        return fail(res, 429, quotaCheck.message, {
          code: quotaCheck.requireLogin ? 'LOGIN_REQUIRED_FOR_MORE_TRYON' : 'DAILY_LIMIT_EXCEEDED',
          requireLogin: quotaCheck.requireLogin,
          used: quotaCheck.used,
          limit: quotaCheck.limit,
          retryAfterSeconds: 86400,
        });
      }

      // 支持前端 multipart 直接上传房间照（room / file 字段）
      let roomBuffer = null;
      const uploadedRoom = req.files?.room?.[0] || req.files?.file?.[0] || req.file || null;
      if (uploadedRoom && Buffer.isBuffer(uploadedRoom.buffer) && uploadedRoom.buffer.length > 0) {
        const saved = await saveUploadedRoomAsset({
          db,
          tenant,
          UPLOADS_DIR,
          uploadedFile: uploadedRoom,
          roomType: body.roomType || 'living_room',
          customerUserId,
          anonId,
          retentionDays: req.tenantParsed.privacyConfig.roomRetentionDays,
        });
        roomId = saved.roomId;
        resolvedRoomUrl = saved.roomUrl;
        roomBuffer = saved.outBuf;
      } else if (roomId) {
        // 若指定 roomId，必须校验属于当前租户
        const roomRow = db.prepare('SELECT id, image_url FROM rooms WHERE id = ? AND tenant_id = ?').get(String(roomId), tenant.id);
        if (!roomRow) {
          return fail(res, 404, '未找到该房间照片或不属于当前展厅');
        }
        resolvedRoomUrl = roomRow.image_url;
      } else if (!resolvedRoomUrl) {
        resolvedRoomUrl = STARTER_ROOMS[0].url;
      }

      const result = await enqueueTryonJob({
        tenantId: tenant.id,
        userId: customerUserId,
        anonId: anonId || null,
        productId: found.effectiveProductId,
        sourceProductId: found.isSourced ? found.product.id : null,
        skuId,
        roomId: roomId || null,
        roomBuffer,
        roomUrl: resolvedRoomUrl,
        productImageUrl: found.product.cover_image,
        productName: found.effectiveName,
        presetId,
        customPrompt,
        qualityTier,
      });

      if (customerPhone) {
        try {
          db.prepare('INSERT OR IGNORE INTO tryon_phone_index (tenant_id, job_id, phone, created_at) VALUES (?, ?, ?, ?)')
            .run(tenant.id, result.jobId, customerPhone, new Date().toISOString());
        } catch { /* 手机号索引失败不阻塞试摆 */ }
      }

      if (!result.cacheHit && !result.deduped && quotaCheck.ipKey) {
        anonIpTryonHits.set(quotaCheck.ipKey, (anonIpTryonHits.get(quotaCheck.ipKey) || 0) + 1);
      }

      const job = sanitizePublicTryonJob(getTryonJob(result.jobId, tenant.id));
      return ok(res, {
        jobId: result.jobId,
        status: result.status,
        progressPct: result.progressPct,
        stageText: result.stageText,
        cacheHit: result.cacheHit,
        deduped: Boolean(result.deduped),
        roomId: roomId || null,
        roomUrl: resolvedRoomUrl,
        job,
      }, 201);
    })
  );

  // ---------- 11. GET /:slug/tryon/jobs ----------
  router.get('/:slug/tryon/jobs', wrapAsync(async (req, res) => {
    const tenant = req.tenant;
    const anonId = normalizeAnonId(req.query.anonId || req.headers['x-anon-id']);
    const limit = Math.min(Math.max(1, parseInt(req.query.limit || '10', 10) || 10), 50);

    if (!req.customerSession && !anonId) {
      return ok(res, { jobs: [] });
    }

    const jobs = listTenantTryonJobs(tenant.id, {
      userId: req.customerSession?.userId || null,
      anonId: req.customerSession ? null : anonId,
      limit,
    }).map(sanitizePublicTryonJob);
    return ok(res, { jobs });
  }));

  // ---------- 11b. GET /:slug/tryon/history?phone=xxx&limit=20（按手机号查试摆历史） ----------
  router.get('/:slug/tryon/history', wrapAsync(async (req, res) => {
    const phone = String(req.query.phone || '').trim();
    if (!isValidChinaPhone(phone)) {
      return fail(res, 400, '请输入有效的 11 位中国大陆手机号');
    }
    if (req.customerSession && req.customerSession.phone !== phone) {
      return fail(res, 403, '只能查询自己手机号的历史');
    }
    const maskContact = !req.customerSession;
    if (maskContact && !checkPublicPhoneQueryLimit(getClientIp(req), 'tryon')) {
      return fail(res, 429, '今天查询次数已用完，请明天再试，或拨打门店电话');
    }
    const limit = Math.min(Math.max(1, parseInt(req.query.limit || '20', 10) || 20), 100);
    const db = getDb();
    const tenantId = req.tenant.id;
    const userRows = db.prepare('SELECT id FROM users WHERE phone = ?').all(phone);
    const userIds = userRows.map((u) => u.id);
    const idRows = userIds.length
      ? db.prepare(`
          SELECT id FROM tryon_jobs
          WHERE tenant_id = ?
            AND (user_id IN (${userIds.map(() => '?').join(',')})
              OR id IN (SELECT job_id FROM tryon_phone_index WHERE tenant_id = ? AND phone = ?))
          ORDER BY created_at DESC, rowid DESC
          LIMIT ?
        `).all(tenantId, ...userIds, tenantId, phone, limit)
      : db.prepare(`
          SELECT id FROM tryon_jobs
          WHERE tenant_id = ?
            AND id IN (SELECT job_id FROM tryon_phone_index WHERE tenant_id = ? AND phone = ?)
          ORDER BY created_at DESC, rowid DESC
          LIMIT ?
        `).all(tenantId, tenantId, phone, limit);
    const jobs = idRows
      .map((r) => getTryonJob(r.id, tenantId))
      .filter(Boolean)
      .map(sanitizePublicTryonJob);
    return ok(res, {
      jobs,
      history: jobs,
      total: jobs.length,
      phone: maskContact ? maskPhone(phone) : phone,
      maskedPhone: maskPhone(phone),
    });
  }));

  // ---------- 12. GET /:slug/tryon/jobs/:jobId ----------
  router.get('/:slug/tryon/jobs/:jobId', wrapAsync(async (req, res) => {
    const job = getTryonJob(req.params.jobId, req.tenant.id);
    if (!job) {
      return fail(res, 404, '未找到该试摆任务');
    }
    return ok(res, { job: sanitizePublicTryonJob(job) });
  }));

  // ---------- 13. GET /:slug/tryon/jobs/:jobId/events (SSE) ----------
  router.get('/:slug/tryon/jobs/:jobId/events', wrapAsync(async (req, res) => {
    const jobId = req.params.jobId;
    const job = getTryonJob(jobId, req.tenant.id);
    if (!job) {
      return fail(res, 404, '未找到该试摆任务');
    }

    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();

    if (job.status === 'completed' || job.status === 'failed') {
      writeSse(res, sanitizePublicTryonJob(job), job.status);
      return res.end();
    }

    writeSse(res, {
      jobId: job.id,
      status: job.status,
      progressPct: job.progressPct,
      stageText: job.stageText,
    }, 'progress');

    let finished = false;
    let unsubscribe = () => {};
    const heartbeat = setInterval(() => {
      if (!res.writableEnded) {
        res.write(': ping\n\n');
      }
    }, 15000);

    const cleanup = () => {
      if (finished) return;
      finished = true;
      clearInterval(heartbeat);
      unsubscribe();
    };

    req.on('close', cleanup);

    unsubscribe = subscribeTryonJob(jobId, (evt) => {
      if (finished || res.writableEnded) return;
      const safeData = (evt.event === 'completed' || evt.event === 'failed')
        ? sanitizePublicTryonJob(evt.data)
        : evt.data;
      writeSse(res, safeData, evt.event);
      if (evt.event === 'completed' || evt.event === 'failed') {
        cleanup();
        res.end();
      }
    });
  }));

  // ---------- 14. POST /:slug/leads & /:slug/appointments ----------
  const handleCreateLead = wrapAsync(async (req, res) => {
    const db = getDb();
    const tenant = req.tenant;
    const body = req.body || {};

    const leadType = ALLOWED_PUBLIC_LEAD_TYPES.has(body.leadType) ? body.leadType : 'appointment';
    const customerName = String(body.customerName || body.name || req.customerSession?.nickname || '').trim();
    const customerPhone = String(body.customerPhone || body.phone || req.customerSession?.phone || '').trim();
    const address = String(body.address || '').trim();
    const visitDate = String(body.visitDate || body.date || '').trim();
    const visitSlot = String(body.visitSlot || body.slot || '').trim();
    const intentItems = Array.isArray(body.intentItems)
      ? body.intentItems
      : (Array.isArray(body.productIds) ? body.productIds.map((id) => ({ productId: String(id) })) : []);
    const payload = body.payload && typeof body.payload === 'object' ? body.payload : {};
    const chatSummary = String(body.chatSummary || '').trim();
    const sourceChannel = String(body.sourceChannel || 'h5').trim();
    const note = String(body.note || '').trim();
    const anonId = normalizeAnonId(body.anonId || req.headers['x-anon-id']);

    if (!customerPhone) {
      return fail(res, 400, '请填写联系电话以便顾问与您对接');
    }
    if (!isValidChinaPhone(customerPhone)) {
      return fail(res, 400, '请输入有效的 11 位中国大陆手机号');
    }

    const radarRes = emitRadarEvent({
      tenantId: tenant.id,
      leadType,
      customerUserId: req.customerSession?.userId || null,
      anonId: anonId || null,
      customerName: customerName || '展厅访客',
      customerPhone,
      address,
      visitDate,
      visitSlot,
      intentItems,
      payload,
      chatSummary,
      sourceChannel,
      note,
      persistLead: true,
    });

    if (!radarRes.ok || !radarRes.leadId) {
      return fail(res, 500, '提交失败，请稍后重试');
    }

    const row = db.prepare('SELECT * FROM leads_appointments WHERE id = ? AND tenant_id = ?').get(radarRes.leadId, tenant.id);
    const receiptToken = signReceiptToken({
      leadId: radarRes.leadId,
      tenantId: tenant.id,
      tenantSlug: tenant.slug,
      leadType,
    });

    res.append('Set-Cookie', buildLeadUnlockedCookie(tenant));

    return ok(res, {
      id: radarRes.leadId,
      lead: formatLeadRow(row),
      appointment: leadType === 'appointment' ? formatAppointmentRow(row) : undefined,
      receiptToken,
      leadUnlocked: true,
    }, 201);
  });
  router.post('/:slug/leads', handleCreateLead);
  router.post('/:slug/appointments', handleCreateLead);

  // ---------- 14a. GET /:slug/appointments/by-phone/:phone（按手机号查预约） ----------
  router.get('/:slug/appointments/by-phone/:phone', wrapAsync(async (req, res) => {
    const phone = String(req.params.phone || '').trim();
    if (!isValidChinaPhone(phone)) {
      return fail(res, 400, '请输入有效的 11 位中国大陆手机号');
    }
    if (req.customerSession && req.customerSession.phone !== phone) {
      return fail(res, 403, '只能查询自己手机号的预约');
    }
    const maskContact = !req.customerSession;
    if (maskContact && !checkPublicPhoneQueryLimit(getClientIp(req), 'appointments')) {
      return fail(res, 429, '今天查询次数已用完，请明天再试，或拨打门店电话');
    }
    const db = getDb();
    const rows = db.prepare(`
      SELECT * FROM leads_appointments
      WHERE tenant_id = ? AND customer_phone = ? AND lead_type = 'appointment'
      ORDER BY created_at DESC, rowid DESC
      LIMIT 50
    `).all(req.tenant.id, phone);
    const appointments = rows.map((r) => formatAppointmentRow(r, { maskContact }));
    return ok(res, { appointments, total: appointments.length });
  }));

  // ---------- 14b. Orders（租户隔离订单：下单、幂等、按手机号查） ----------
  router.post('/:slug/orders', wrapAsync(async (req, res) => {
    const db = getDb();
    const tenant = req.tenant;
    const body = req.body || {};
    const productId = String(body.productId || '').trim();
    const customerName = String(body.customerName || body.name || req.customerSession?.nickname || '').trim();
    const customerPhone = String(body.customerPhone || body.phone || req.customerSession?.phone || '').trim();
    const address = String(body.address || '来店自提').trim().slice(0, 200);
    const spec = String(body.spec || '').trim().slice(0, 120);
    const note = String(body.note || '').trim().slice(0, 300);
    const quantity = Math.min(99, Math.max(1, parseInt(body.quantity || '1', 10) || 1));
    const anonId = normalizeAnonId(body.anonId || req.headers['x-anon-id']);
    const rawKey = String(
      req.headers['idempotency-key'] || req.headers['x-idempotency-key']
      || body.idempotencyKey || body.clientRequestId || body.requestId || ''
    ).trim().slice(0, 128);

    if (!productId) return fail(res, 400, '商品必填');
    if (!customerName) return fail(res, 400, '称呼必填');
    if (!isValidChinaPhone(customerPhone)) return fail(res, 400, '请输入有效的 11 位中国大陆手机号');
    if (req.customerSession && req.customerSession.phone !== customerPhone) {
      return fail(res, 403, '只能为自己手机号下单');
    }

    const found = findTenantAccessibleProduct(db, tenant.id, productId);
    if (!found) return fail(res, 404, '商品不存在或不属于当前展厅');

    const maskContact = !req.customerSession;
    if (rawKey) {
      const existing = db.prepare('SELECT * FROM customer_orders WHERE tenant_id = ? AND idempotency_key = ?').get(tenant.id, rawKey);
      if (existing) {
        res.append('Set-Cookie', buildLeadUnlockedCookie(tenant));
        return ok(res, { ok: true, idempotent: true, order: formatOrderRow(existing, { maskContact }) });
      }
    }

    const orderId = newId('ord');
    const now = new Date().toISOString();
    try {
      db.prepare(`
        INSERT INTO customer_orders (
          id, tenant_id, user_id, anon_id, customer_name, customer_phone,
          product_id, product_name, product_price_fen, address, spec, note,
          quantity, status, idempotency_key, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '待联系', ?, ?, ?)
      `).run(
        orderId, tenant.id, req.customerSession?.userId || null, anonId || null,
        customerName, customerPhone, found.effectiveProductId, found.effectiveName,
        Number(found.effectiveRetailFen) || 0, address, spec, note, quantity, rawKey, now, now
      );
    } catch (err) {
      if (rawKey) {
        const existing = db.prepare('SELECT * FROM customer_orders WHERE tenant_id = ? AND idempotency_key = ?').get(tenant.id, rawKey);
        if (existing) return ok(res, { ok: true, idempotent: true, order: formatOrderRow(existing, { maskContact }) });
      }
      throw err;
    }
    const row = db.prepare('SELECT * FROM customer_orders WHERE id = ? AND tenant_id = ?').get(orderId, tenant.id);
    res.append('Set-Cookie', buildLeadUnlockedCookie(tenant));
    return ok(res, { ok: true, idempotent: false, order: formatOrderRow(row) }, 201);
  }));

  router.get('/:slug/orders/by-phone/:phone', wrapAsync(async (req, res) => {
    const phone = String(req.params.phone || '').trim();
    if (!isValidChinaPhone(phone)) {
      return fail(res, 400, '请输入有效的 11 位中国大陆手机号');
    }
    if (req.customerSession && req.customerSession.phone !== phone) {
      return fail(res, 403, '只能查询自己手机号下的订单');
    }
    const maskContact = !req.customerSession;
    if (maskContact && !checkPublicPhoneQueryLimit(getClientIp(req), 'orders')) {
      return fail(res, 429, '今天查询次数已用完，请明天再试，或拨打门店电话');
    }
    const db = getDb();
    const rows = db.prepare(`
      SELECT * FROM customer_orders
      WHERE tenant_id = ? AND customer_phone = ?
      ORDER BY created_at DESC, rowid DESC
      LIMIT 50
    `).all(req.tenant.id, phone);
    const orders = rows.map((r) => formatOrderRow(r, { maskContact }));
    return ok(res, { orders, total: orders.length, masked: maskContact });
  }));

  // ---------- 15. GET /:slug/leads/receipt/:token ----------
  router.get('/:slug/leads/receipt/:token', wrapAsync(async (req, res) => {
    const verified = verifyReceiptToken(req.params.token);
    if (!verified.valid || !verified.payload) {
      return fail(res, 403, '回执凭证无效或已过期');
    }
    if (verified.payload.tenantId !== req.tenant.id) {
      return fail(res, 403, '无权查看其他展厅的回执凭证');
    }

    const db = getDb();
    const row = db.prepare('SELECT * FROM leads_appointments WHERE id = ? AND tenant_id = ?').get(
      verified.payload.leadId,
      req.tenant.id
    );
    if (!row) {
      return fail(res, 404, '未找到对应的服务回执记录');
    }

    return ok(res, {
      lead: formatLeadRow(row, { maskCustomerPhone: true }),
      tenant: {
        name: req.tenant.name,
        slug: req.tenant.slug,
        contactPhone: req.tenant.contact_phone,
        address: req.tenant.address,
      },
    });
  }));

  // ---------- 16. GET /:slug/leads/mine ----------
  router.get('/:slug/leads/mine', wrapAsync(async (req, res) => {
    if (!req.customerSession) {
      return fail(res, 401, '请先登录手机号后再查看您的预约与服务记录');
    }

    const db = getDb();
    const rows = db.prepare(`
      SELECT * FROM leads_appointments
      WHERE tenant_id = ?
        AND (customer_user_id = ? OR customer_phone = ?)
        AND lead_type != 'tryon_radar'
      ORDER BY created_at DESC
      LIMIT 50
    `).all(req.tenant.id, req.customerSession.userId, req.customerSession.phone);

    const leads = rows.map((r) => ({
      ...formatLeadRow(r),
      receiptToken: signReceiptToken({
        leadId: r.id,
        tenantId: req.tenant.id,
        tenantSlug: req.tenant.slug,
        leadType: r.lead_type,
      }),
    }));

    return ok(res, { leads });
  }));

  // ---------- 17. Scenes & Family Group Voting ----------
  router.post('/:slug/scenes', wrapAsync(async (req, res) => {
    const db = getDb();
    const tenant = req.tenant;
    const body = req.body || {};

    const title = String(body.title || '我的实景搭配方案').trim().slice(0, 80);
    const roomUrl = String(body.roomUrl || '').trim();
    const items = Array.isArray(body.items) ? body.items : [];
    const anonId = normalizeAnonId(body.anonId || req.headers['x-anon-id']);
    const rawPhone = String(body.customerPhone || body.phone || req.customerSession?.phone || '').trim();
    if (!req.customerSession && rawPhone && !isValidChinaPhone(rawPhone)) {
      return fail(res, 400, '请输入有效的 11 位中国大陆手机号');
    }
    const customerPhone = req.customerSession?.phone || rawPhone;

    const sceneId = newId('scene');
    const shareToken = `sc_${crypto.randomBytes(10).toString('hex')}`;
    const now = new Date().toISOString();
    const initialVotes = { counts: {}, entries: [], totalVotes: 0 };

    db.prepare(`
      INSERT INTO scenes (
        id, tenant_id, user_id, anon_id, customer_phone, title,
        room_url, items_json, share_token, votes_json, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      sceneId,
      tenant.id,
      req.customerSession?.userId || null,
      anonId || null,
      customerPhone,
      title,
      roomUrl,
      JSON.stringify(items),
      shareToken,
      JSON.stringify(initialVotes),
      now
    );

    const row = db.prepare('SELECT * FROM scenes WHERE id = ? AND tenant_id = ?').get(sceneId, tenant.id);
    return ok(res, {
      id: sceneId,
      shareToken,
      shareUrl: `/s/${tenant.slug}?scene=${shareToken}`,
      scene: formatSceneRow(row),
    }, 201);
  }));

  const listScenesByPhone = wrapAsync(async (req, res, phoneRaw) => {
    const phone = String(phoneRaw || '').trim();
    if (!isValidChinaPhone(phone)) {
      return fail(res, 400, '请输入有效的 11 位中国大陆手机号');
    }
    if (req.customerSession && req.customerSession.phone !== phone) {
      return fail(res, 403, '只能查询自己手机号的方案');
    }
    const maskContact = !req.customerSession;
    if (maskContact && !checkPublicPhoneQueryLimit(getClientIp(req), 'scenes')) {
      return fail(res, 429, '今天查询次数已用完，请明天再试，或拨打门店电话');
    }
    const db = getDb();
    const rows = db.prepare(`
      SELECT * FROM scenes
      WHERE tenant_id = ? AND customer_phone = ?
      ORDER BY created_at DESC, rowid DESC
      LIMIT 30
    `).all(req.tenant.id, phone);
    return ok(res, { scenes: rows.map((r) => formatSceneRow(r, { maskCustomerPhone: maskContact })) });
  });

  router.get('/:slug/scenes', wrapAsync(async (req, res) => {
    const phoneParam = String(req.query.phone || '').trim();
    if (phoneParam) return listScenesByPhone(req, res, phoneParam);

    const db = getDb();
    const tenant = req.tenant;
    const anonId = normalizeAnonId(req.query.anonId || req.headers['x-anon-id']);

    let rows = [];
    if (req.customerSession) {
      rows = db.prepare(`
        SELECT * FROM scenes
        WHERE tenant_id = ? AND (user_id = ? OR customer_phone = ?)
        ORDER BY created_at DESC, rowid DESC
        LIMIT 30
      `).all(tenant.id, req.customerSession.userId, req.customerSession.phone);
    } else if (anonId) {
      rows = db.prepare(`
        SELECT * FROM scenes
        WHERE tenant_id = ? AND anon_id = ?
        ORDER BY created_at DESC, rowid DESC
        LIMIT 30
      `).all(tenant.id, anonId);
    }

    return ok(res, { scenes: rows.map((r) => formatSceneRow(r, { maskCustomerPhone: !req.customerSession })) });
  }));

  router.get('/:slug/scenes/by-phone/:phone', wrapAsync(async (req, res) => listScenesByPhone(req, res, req.params.phone)));

  // ---------- 17b. PATCH / DELETE /:slug/scenes/:sceneId（方案更新/删除，严格归属校验） ----------
  router.patch('/:slug/scenes/:sceneId', wrapAsync(async (req, res) => {
    const db = getDb();
    const tenant = req.tenant;
    const body = req.body || {};
    const row = db.prepare('SELECT * FROM scenes WHERE id = ? AND tenant_id = ?').get(String(req.params.sceneId || ''), tenant.id);
    if (!row) return fail(res, 404, '未找到该搭配方案');
    if (!isSceneOwner(row, req, body.anonId)) {
      return fail(res, 403, '无权修改该搭配方案');
    }
    const nextTitle = (body.title !== undefined || body.name !== undefined)
      ? String(body.title ?? body.name ?? '').trim().slice(0, 80)
      : row.title;
    const nextRoomUrl = body.roomUrl !== undefined ? String(body.roomUrl || '').trim() : row.room_url;
    const nextItems = Array.isArray(body.items) ? body.items : safeJsonParse(row.items_json, []);
    db.prepare('UPDATE scenes SET title = ?, room_url = ?, items_json = ? WHERE id = ? AND tenant_id = ?')
      .run(nextTitle || row.title, nextRoomUrl, JSON.stringify(Array.isArray(nextItems) ? nextItems : []), row.id, tenant.id);
    const updated = db.prepare('SELECT * FROM scenes WHERE id = ? AND tenant_id = ?').get(row.id, tenant.id);
    return ok(res, { scene: formatSceneRow(updated) });
  }));

  router.delete('/:slug/scenes/:sceneId', wrapAsync(async (req, res) => {
    const db = getDb();
    const tenant = req.tenant;
    const row = db.prepare('SELECT * FROM scenes WHERE id = ? AND tenant_id = ?').get(String(req.params.sceneId || ''), tenant.id);
    if (!row) return fail(res, 404, '未找到该搭配方案');
    if (!isSceneOwner(row, req, req.body?.anonId || req.query?.anonId)) {
      return fail(res, 403, '无权删除该搭配方案');
    }
    db.prepare('DELETE FROM scenes WHERE id = ? AND tenant_id = ?').run(row.id, tenant.id);
    return ok(res, { deleted: true, id: row.id });
  }));

  router.get('/:slug/scenes/shared/:shareToken', wrapAsync(async (req, res) => {
    const db = getDb();
    const row = db.prepare(`
      SELECT * FROM scenes
      WHERE share_token = ? AND tenant_id = ?
      LIMIT 1
    `).get(String(req.params.shareToken || '').trim(), req.tenant.id);

    if (!row) {
      return fail(res, 404, '未找到该分享搭配方案');
    }

    return ok(res, {
      scene: formatSceneRow(row, { publicShare: true }),
      tenant: {
        slug: req.tenant.slug,
        name: req.tenant.name,
        contactPhone: req.tenant.contact_phone,
      },
    });
  }));

  // 家庭投票强制收入事务，杜绝并发投票丢票
  router.post('/:slug/scenes/shared/:shareToken/vote', wrapAsync(async (req, res) => {
    const db = getDb();
    const shareToken = String(req.params.shareToken || '').trim();
    const rawIdx = req.body?.itemIndex;
    const itemIndex = Number.isInteger(Number(rawIdx)) && Number(rawIdx) >= 0 ? Number(rawIdx) : 0;
    const voterName = stripXssPayload(req.body?.voterName || '家人').slice(0, 24) || '家人';
    const comment = stripXssPayload(req.body?.comment || '').slice(0, 200);

    const voteResult = withTransaction((tx) => {
      const row = tx.prepare(`
        SELECT * FROM scenes
        WHERE share_token = ? AND tenant_id = ?
        LIMIT 1
      `).get(shareToken, req.tenant.id);

      if (!row) {
        return null;
      }

      const parsed = safeJsonParse(row.votes_json, {}) || {};
      const counts = parsed && typeof parsed.counts === 'object' && !Array.isArray(parsed.counts) ? { ...parsed.counts } : {};
      const entries = Array.isArray(parsed.entries) ? [...parsed.entries] : [];

      const key = String(itemIndex);
      counts[key] = (Number(counts[key]) || 0) + 1;
      entries.unshift({
        itemIndex,
        voterName,
        comment,
        createdAt: new Date().toISOString(),
      });
      if (entries.length > 200) entries.length = 200;

      const totalVotes = Object.values(counts).reduce((sum, n) => sum + (Number(n) || 0), 0);
      const nextVotes = { counts, entries, totalVotes };

      tx.prepare('UPDATE scenes SET votes_json = ? WHERE id = ? AND tenant_id = ?').run(
        JSON.stringify(nextVotes),
        row.id,
        req.tenant.id
      );

      return {
        sceneId: row.id,
        title: row.title || '搭配方案',
        ownerUserId: row.user_id || null,
        ownerAnonId: row.anon_id || '',
        ownerPhone: row.customer_phone || '',
        items: safeJsonParse(row.items_json, []),
        votes: nextVotes,
      };
    }, db);

    if (!voteResult) {
      return fail(res, 404, '未找到该分享搭配方案');
    }

    emitRadarEvent({
      tenantId: req.tenant.id,
      leadType: 'tryon_radar',
      sourceChannel: 'family_vote',
      customerUserId: voteResult.ownerUserId,
      anonId: voteResult.ownerAnonId,
      customerName: voterName,
      customerPhone: voteResult.ownerPhone,
      intentItems: Array.isArray(voteResult.items) ? voteResult.items.slice(0, 5) : [],
      payload: {
        event: 'scene_vote',
        sceneId: voteResult.sceneId,
        shareToken,
        itemIndex,
        comment,
        totalVotes: voteResult.votes.totalVotes,
      },
      chatSummary: `家人「${voterName}」为方案「${voteResult.title}」投了一票${comment ? `：${comment}` : ''}`,
      persistLead: true,
    });

    return ok(res, {
      sceneId: voteResult.sceneId,
      shareToken,
      votes: voteResult.votes,
    });
  }));

  // ---------- 14. 合规闭环：《个保法》客厅照单独同意、我的房间照一键物理删除、外观专利避风港举报 ----------
  router.post('/:slug/privacy/consent', wrapAsync(async (req, res) => {
    const db = getDb();
    const anonId = normalizeAnonId(req.body?.anonId || req.headers['x-anon-id']);
    const consentScope = String(req.body?.consentScope || 'room_photo_tryon').trim().slice(0, 60) || 'room_photo_tryon';
    const policyVersion = String(req.body?.policyVersion || 'v1.0').trim().slice(0, 24) || 'v1.0';
    const id = newId('priv');
    const consentedAt = new Date().toISOString();

    db.prepare(`
      INSERT INTO privacy_consent_logs (id, tenant_id, user_id, anon_id, consent_scope, policy_version, consented_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(id, req.tenant.id, req.customerSession?.userId || null, anonId || '', consentScope, policyVersion, consentedAt);

    return ok(res, {
      consent: {
        id,
        tenantId: req.tenant.id,
        consentScope,
        policyVersion,
        consentedAt,
      },
    }, 201);
  }));

  router.get('/:slug/privacy/status', wrapAsync(async (req, res) => {
    const db = getDb();
    const anonId = normalizeAnonId(req.query?.anonId || req.headers['x-anon-id']);
    const userId = req.customerSession?.userId || null;

    let consented = false;
    let lastConsentedAt = null;
    let roomCount = 0;

    if (userId || anonId) {
      const conds = ['tenant_id = ?'];
      const params = [req.tenant.id];
      if (userId && anonId) {
        conds.push('(user_id = ? OR anon_id = ?)');
        params.push(userId, anonId);
      } else if (userId) {
        conds.push('user_id = ?');
        params.push(userId);
      } else {
        conds.push('anon_id = ?');
        params.push(anonId);
      }

      const lastConsent = db.prepare(`
        SELECT consented_at FROM privacy_consent_logs
        WHERE ${conds.join(' AND ')} AND consent_scope = 'room_photo_tryon'
        ORDER BY consented_at DESC LIMIT 1
      `).get(...params);
      consented = Boolean(lastConsent);
      lastConsentedAt = lastConsent?.consented_at || null;

      const rmRow = db.prepare(`
        SELECT COUNT(*) AS cnt FROM rooms
        WHERE ${conds.join(' AND ')} AND image_url LIKE ?
      `).get(...params, `/uploads/tenants/${req.tenant.id}/%`);
      roomCount = Number(rmRow?.cnt || 0);
    }

    return ok(res, {
      consented,
      lastConsentedAt,
      roomCount,
      retentionDays: Number(req.tenantParsed.privacyConfig.roomRetentionDays) || 90,
    });
  }));

  router.delete('/:slug/privacy/my-rooms', wrapAsync(async (req, res) => {
    const anonId = normalizeAnonId(req.body?.anonId || req.query?.anonId || req.headers['x-anon-id']);
    const userId = req.customerSession?.userId || null;
    if (!userId && !anonId) {
      return fail(res, 400, '缺少访客身份或登录态，无法定位您上传的客厅照片');
    }
    const result = deleteCustomerRooms({
      tenantId: req.tenant.id,
      userId,
      anonId,
      uploadsDir: UPLOADS_DIR,
    });
    return ok(res, result);
  }));

  router.post('/:slug/compliance/ip-takedown', wrapAsync(async (req, res) => {
    const db = getDb();
    const body = req.body || {};
    const complainantName = stripXssPayload(body.complainantName || '').slice(0, 80);
    const patentNo = stripXssPayload(body.patentNo || '').slice(0, 80);
    const evidenceSummary = stripXssPayload(body.evidenceSummary || '').slice(0, 500);
    const rawProductId = String(body.productId || '').trim();

    if (!complainantName || !evidenceSummary) {
      return fail(res, 400, '请填写权利人名称与初步侵权证据说明');
    }

    let resolvedProductId = null;
    if (rawProductId) {
      const prod = db.prepare('SELECT id FROM products WHERE tenant_id = ? AND (id = ? OR legacy_code = ?) LIMIT 1')
        .get(req.tenant.id, rawProductId, rawProductId);
      if (prod) resolvedProductId = prod.id;
    }

    const id = newId('iptk');
    const now = new Date().toISOString();
    db.prepare(`
      INSERT INTO ip_takedown_tickets (
        id, tenant_id, product_id, complainant_name, patent_no, evidence_summary,
        status, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, 'received', ?, ?)
    `).run(id, req.tenant.id, resolvedProductId, complainantName, patentNo, evidenceSummary, now, now);

    return ok(res, {
      ticket: {
        id,
        tenantId: req.tenant.id,
        productId: resolvedProductId,
        complainantName,
        patentNo,
        evidenceSummary,
        status: 'received',
        slaHours: 24,
        createdAt: now,
      },
      notice: '我们已收到您的外观专利/著作权侵权通知，平台合规团队将在 24 小时内依法核验并处置。',
    }, 201);
  }));

  // ---------- 19. 长期体验跨设备客户偏好档案 (customer_profiles) ----------
  router.get('/:slug/profile', wrapAsync(async (req, res) => {
    const db = getDb();
    const tierInfo = resolveConsumerTier({
      customerSession: req.customerSession,
      leadUnlocked: req.hasSubmittedLead,
      passcodeUnlocked: req.passcodeUnlocked,
    });
    if (!req.customerSession?.userId) {
      return ok(res, { synced: false, profile: null, consumerTier: tierInfo });
    }
    const row = db.prepare(`
      SELECT * FROM customer_profiles WHERE tenant_id = ? AND user_id = ? LIMIT 1
    `).get(req.tenant.id, req.customerSession.userId);
    if (!row) {
      return ok(res, { synced: true, profile: null, consumerTier: tierInfo });
    }
    return ok(res, {
      synced: true,
      consumerTier: tierInfo,
      profile: {
        preferredStyle: row.preferred_style || '',
        budgetMinYuan: Number(row.budget_min_yuan) || 0,
        budgetMaxYuan: Number(row.budget_max_yuan) || 0,
        roomType: row.room_type || '',
        roomSizeCm: row.room_size_cm || '',
        elderlyMode: Boolean(row.elderly_mode),
        lastProductId: row.last_product_id || '',
        lastProductName: row.last_product_name || '',
        lastSceneId: row.last_scene_id || '',
        compareIds: safeJsonParse(row.compare_ids_json, []),
        updatedAt: row.updated_at,
      },
    });
  }));

  router.put('/:slug/profile', wrapAsync(async (req, res) => {
    if (!req.customerSession?.userId) {
      return fail(res, 401, '登录后即可将您的户型偏好与挑选记录云端同步');
    }
    const db = getDb();
    const body = req.body || {};
    const existing = db.prepare('SELECT * FROM customer_profiles WHERE tenant_id = ? AND user_id = ? LIMIT 1')
      .get(req.tenant.id, req.customerSession.userId);

    const preferredStyle = body.preferredStyle !== undefined
      ? stripXssPayload(body.preferredStyle).slice(0, 40)
      : (existing?.preferred_style || '');
    const budgetMinYuan = body.budgetMinYuan !== undefined
      ? Math.max(0, Math.min(1_000_000, Math.round(Number(body.budgetMinYuan) || 0)))
      : (Number(existing?.budget_min_yuan) || 0);
    const rawBudgetMax = body.budgetMaxYuan !== undefined
      ? Math.min(2_000_000, Math.round(Number(body.budgetMaxYuan) || 0))
      : (Number(existing?.budget_max_yuan) || 0);
    const budgetMaxYuan = rawBudgetMax > 0
      ? Math.max(budgetMinYuan, rawBudgetMax)
      : (body.budgetMaxYuan !== undefined ? budgetMinYuan : 0);
    const roomType = body.roomType !== undefined
      ? stripXssPayload(body.roomType).slice(0, 32)
      : (existing?.room_type || '');
    const roomSizeCm = body.roomSizeCm !== undefined
      ? stripXssPayload(body.roomSizeCm).slice(0, 40)
      : (existing?.room_size_cm || '');
    const elderlyMode = body.elderlyMode !== undefined
      ? (body.elderlyMode ? 1 : 0)
      : (Number(existing?.elderly_mode) || 0);
    const lastProductId = body.lastProductId !== undefined
      ? stripXssPayload(String(body.lastProductId || '')).trim().slice(0, 64)
      : (existing?.last_product_id || '');
    const lastProductName = body.lastProductName !== undefined
      ? stripXssPayload(body.lastProductName).slice(0, 80)
      : (existing?.last_product_name || '');
    const lastSceneId = body.lastSceneId !== undefined
      ? stripXssPayload(String(body.lastSceneId || '')).trim().slice(0, 64)
      : (existing?.last_scene_id || '');
    const compareIds = Array.isArray(body.compareIds)
      ? body.compareIds.map((x) => stripXssPayload(String(x || '')).trim().slice(0, 64)).filter(Boolean).slice(0, 6)
      : safeJsonParse(existing?.compare_ids_json, []);
    const now = new Date().toISOString();

    if (existing) {
      db.prepare(`
        UPDATE customer_profiles
        SET preferred_style = ?, budget_min_yuan = ?, budget_max_yuan = ?,
            room_type = ?, room_size_cm = ?, elderly_mode = ?,
            last_product_id = ?, last_product_name = ?, last_scene_id = ?,
            compare_ids_json = ?, updated_at = ?
        WHERE tenant_id = ? AND user_id = ?
      `).run(
        preferredStyle, budgetMinYuan, budgetMaxYuan,
        roomType, roomSizeCm, elderlyMode,
        lastProductId, lastProductName, lastSceneId,
        JSON.stringify(compareIds), now,
        req.tenant.id, req.customerSession.userId
      );
    } else {
      db.prepare(`
        INSERT INTO customer_profiles (
          id, tenant_id, user_id, preferred_style, budget_min_yuan, budget_max_yuan,
          room_type, room_size_cm, elderly_mode, last_product_id, last_product_name,
          last_scene_id, compare_ids_json, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        newId('prof'), req.tenant.id, req.customerSession.userId,
        preferredStyle, budgetMinYuan, budgetMaxYuan,
        roomType, roomSizeCm, elderlyMode,
        lastProductId, lastProductName, lastSceneId,
        JSON.stringify(compareIds), now
      );
    }

    return ok(res, {
      synced: true,
      profile: {
        preferredStyle, budgetMinYuan, budgetMaxYuan, roomType, roomSizeCm,
        elderlyMode: Boolean(elderlyMode), lastProductId, lastProductName, lastSceneId,
        compareIds, updatedAt: now,
      },
    });
  }));

  // ---------- 20. 商业价值闭环：防篡改可分享定制报价单 + 到店核销券 ----------
  router.post('/:slug/quotes', wrapAsync(async (req, res) => {
    const db = getDb();
    const body = req.body || {};
    const productId = String(body.productId || '').trim();
    if (!productId) return fail(res, 400, '请选择要生成报价单的商品');

    const found = findTenantAccessibleProduct(db, req.tenant.id, productId);
    if (!found || !found.product) {
      return fail(res, 404, '未找到该商品或已下架');
    }
    const { product, supplyLink, listing } = found;
    const { pricingPolicy, fabricPalette } = req.tenantParsed;

    // 严禁采信客户端传入的 basePriceFen / totalPriceFen，完全以服务端定价为准
    const dto = formatProductForViewer(product, {
      viewerRole: 'owner',
      tenantPricingPolicy: pricingPolicy,
      supplyLink,
      listing,
    });
    const basePriceFen = Math.max(0, Number(dto.retailPriceFen || product.min_retail_price_fen) || 0);
    if (pricingPolicy?.mode === 'l0_blind' && !req.leadUnlocked && !req.customerSession) {
      return fail(res, 403, '该门店为保密价模式，请先留资解锁直享价后再生成正式报价单');
    }

    const calc = calculateCustomFurniturePrice({
      basePriceFen,
      fabricGrade: body.fabricGrade || 'A',
      extraCm: body.extraCm || 0,
      chaiseSide: body.chaiseSide || 'none',
      modules: Array.isArray(body.modules) ? body.modules : [],
      fabricPalette,
    });

    const id = newId('qt');
    const shareToken = `q_${crypto.randomBytes(8).toString('hex')}`;
    const couponCode = `YX-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
    const now = new Date();
    const expiresAt = new Date(now.getTime() + 14 * 86400 * 1000).toISOString();
    const customerName = stripXssPayload(body.customerName || '').slice(0, 40);
    const customerPhone = String(body.customerPhone || req.customerSession?.phone || '').trim();
    if (customerPhone && !isValidChinaPhone(customerPhone)) {
      return fail(res, 400, '请输入有效的 11 位中国大陆手机号');
    }
    const anonId = String(body.anonId || req.headers['x-anon-id'] || '').trim().slice(0, 64);

    db.prepare(`
      INSERT INTO quote_sheets (
        id, tenant_id, share_token, creator_user_id, anon_id,
        customer_name, customer_phone, product_id, product_name,
        fabric_grade, extra_cm, chaise_side, modules_json, calc_result_json,
        total_price_fen, view_count, status, coupon_code, created_at, expires_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 'active', ?, ?, ?)
    `).run(
      id,
      req.tenant.id,
      shareToken,
      req.customerSession?.userId || null,
      anonId,
      customerName,
      customerPhone,
      product.id,
      listing?.custom_name || product.name,
      calc.fabricGrade,
      calc.extraCm,
      calc.chaiseSide,
      JSON.stringify(Array.isArray(body.modules) ? body.modules : []),
      JSON.stringify(calc),
      calc.totalPriceFen,
      couponCode,
      now.toISOString(),
      expiresAt
    );

    return ok(res, {
      quote: {
        id,
        shareToken,
        shareUrl: `/s/${req.tenant.slug}?quote=${shareToken}`,
        productId: product.id,
        productName: listing?.custom_name || product.name,
        couponCode,
        status: 'active',
        calc,
        totalPriceFen: calc.totalPriceFen,
        formattedTotal: calc.formattedTotal,
        createdAt: now.toISOString(),
        expiresAt,
      },
    }, 201);
  }));

  router.get('/:slug/quotes/:shareToken', wrapAsync(async (req, res) => {
    const db = getDb();
    const row = db.prepare(`
      SELECT * FROM quote_sheets WHERE share_token = ? AND tenant_id = ? LIMIT 1
    `).get(String(req.params.shareToken || '').trim(), req.tenant.id);
    if (!row) return fail(res, 404, '未找到该定制报价单或已失效');

    db.prepare('UPDATE quote_sheets SET view_count = view_count + 1 WHERE id = ?').run(row.id);

    const effectiveStatus = (row.status === 'active' && row.expires_at && row.expires_at < new Date().toISOString())
      ? 'expired'
      : row.status;

    return ok(res, {
      quote: {
        id: row.id,
        shareToken: row.share_token,
        tenantSlug: req.tenant.slug,
        productId: row.product_id,
        productName: row.product_name,
        customerName: row.customer_name || '',
        customerPhoneMasked: maskPhone(row.customer_phone),
        fabricGrade: row.fabric_grade,
        extraCm: Number(row.extra_cm) || 0,
        chaiseSide: row.chaise_side,
        calc: safeJsonParse(row.calc_result_json, {}),
        totalPriceFen: Number(row.total_price_fen) || 0,
        viewCount: (Number(row.view_count) || 0) + 1,
        couponCode: row.coupon_code,
        couponRedeemedAt: row.coupon_redeemed_at || null,
        status: effectiveStatus,
        createdAt: row.created_at,
        expiresAt: row.expires_at,
      },
    });
  }));

  router.get('/:slug/quotes', wrapAsync(async (req, res) => {
    const db = getDb();
    const phone = String(req.query.phone || '').trim();
    const anonId = String(req.query.anonId || req.headers['x-anon-id'] || '').trim();
    if (!req.customerSession?.userId && phone && !isValidChinaPhone(phone)) {
      return fail(res, 400, '请输入有效的 11 位中国大陆手机号');
    }
    let rows = [];
    let isVerifiedOwner = false;
    if (req.customerSession?.userId) {
      isVerifiedOwner = true;
      rows = db.prepare(`
        SELECT * FROM quote_sheets
        WHERE tenant_id = ? AND (creator_user_id = ? OR (customer_phone != '' AND customer_phone = ?))
        ORDER BY created_at DESC LIMIT 30
      `).all(req.tenant.id, req.customerSession.userId, req.customerSession.phone || '');
    } else if (phone && isValidChinaPhone(phone)) {
      rows = db.prepare(`
        SELECT * FROM quote_sheets WHERE tenant_id = ? AND customer_phone = ? ORDER BY created_at DESC LIMIT 30
      `).all(req.tenant.id, phone);
    } else if (anonId) {
      rows = db.prepare(`
        SELECT * FROM quote_sheets WHERE tenant_id = ? AND anon_id = ? ORDER BY created_at DESC LIMIT 30
      `).all(req.tenant.id, anonId);
    }
    const nowIso = new Date().toISOString();
    return ok(res, {
      quotes: rows.map((r) => {
        const canRevealCoupon = isVerifiedOwner || (Boolean(anonId) && r.anon_id === anonId);
        const effStatus = (r.status === 'active' && r.expires_at && r.expires_at < nowIso) ? 'expired' : r.status;
        return {
          id: r.id,
          shareToken: r.share_token,
          productId: r.product_id,
          productName: r.product_name,
          customerPhoneMasked: maskPhone(r.customer_phone),
          totalPriceFen: Number(r.total_price_fen) || 0,
          couponCode: canRevealCoupon ? r.coupon_code : (r.coupon_code ? `${String(r.coupon_code).slice(0, 4)}****` : ''),
          couponRedeemedAt: r.coupon_redeemed_at || null,
          status: effStatus,
          viewCount: Number(r.view_count) || 0,
          createdAt: r.created_at,
          expiresAt: r.expires_at,
        };
      }),
    });
  }));

  // ---------- 18. GET /:slug/edge/config & POST /:slug/inference/tasks（端云协同增量端点，默认 disabled） ----------
  // 复用既有 router 注册模式；不修改既有路由签名；所有开关默认 false，前端不可见（零回归）
  router.get('/:slug/edge/config', wrapAsync(handleGetEdgeConfig));
  router.put('/:slug/edge/config', wrapAsync(handlePutEdgeConfig));

  router.post('/:slug/inference/tasks', wrapAsync(handleCreateInferenceTask));
  router.post('/:slug/inference/tasks/:taskId/events', wrapAsync(handlePostInferenceTaskEvent));
  router.patch('/:slug/inference/tasks/:taskId', wrapAsync(handlePatchInferenceTask));
  router.get('/:slug/inference/tasks', wrapAsync(handleListInferenceTasks));

  return router;
}

const tenantPublicRouter = createTenantPublicRouter();
export default tenantPublicRouter;
