/**
 * 商家工作台 / AI 形象工坊 / 厂带百店 / 语音管店 REST API（/api/studio/*）
 *
 * 安全与隔离准则：
 * - requireStudioAuth 强制校验 scope='studio' 且属于 tenant_members(owner/operator/guide)
 * - 除 /register /login /logout /demo-switch 外，全部读写操作严格绑定 req.tenant.id
 * - 厂带百店：下游门店只能看上游批发提货价与自家零售价，绝不可见上游出厂成本；
 *   上游工厂只能看下游门店脱敏汇总的爆款试摆热度榜，绝不可见门店顾客手机号/姓名/私域线索
 */

import express from 'express';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import multer from 'multer';
import {
  getDb,
  newId,
  withTransaction,
  safeJsonParse,
  parsePriceTextToFen,
  parseSizeTextToMm,
  buildProductSearchText,
  ROOT_DIR,
} from '../db/sqlite.js';
import {
  isValidChinaPhone,
  maskPhone,
  hashPassword,
  verifyPassword,
  createSession,
  revokeSession,
  extractSessionToken,
  resolveSession,
  buildSessionCookie,
  clearSessionCookie,
} from '../services/auth.js';
import { deriveThemeTokens } from '../services/theme.js';
import {
  DEFAULT_FABRIC_PALETTE,
  roundPriceFen,
  formatFenToYuanText,
  formatProductForViewer,
} from '../services/pricing.js';
import {
  AVATAR_TEMPLATES,
  VOICE_PRESETS,
  recommendTemplateByPrice,
  generateAvatarBundle,
} from '../services/avatar-factory.js';
import {
  previewVoiceCommand,
  applyVoiceOp,
  undoVoiceOp,
  listVoiceOps,
} from '../services/voice-admin.js';
import { isSafeWebhookUrl } from '../services/notify.js';
import { transcribeAudioBuffer } from '../services/llm-client.js';
import { generateStudioReshootImage } from '../services/tryon-router.js';
import {
  buildDailyBriefing,
  dispatchDailyBriefing,
  listRecentBriefings,
} from '../services/daily-briefing.js';
import { invalidateTenantCache } from '../services/semantic-cache.js';
import {
  ROLE_LABELS,
  getPermissionMap,
  hasPermission,
  listRoleMatrix,
  writeAuditLog,
  queryAuditLogs,
} from '../services/rbac.js';
import { getTokenEconomicsSummary } from '../services/token-economics.js';
import {
  claimLead,
  reclaimStaleLeads,
  listTenantStaff,
  handoverStaffAssets,
  listHandoverLogs,
} from '../services/lead-pool.js';

const STUDIO_ROLES = new Set(['owner', 'operator', 'guide']);
const DEMO_SLUGS = new Set(['yinxing', 'longjiang-muye', 'nankang-songhe']);
const VALID_LEAD_STATUSES = new Set(['new', 'contacted', 'visited', 'won', 'lost']);
const VALID_PRODUCT_STATUSES = new Set(['draft', 'on_sale', 'off_shelf']);
const VALID_SHOWROOM_LEVELS = new Set(['public', 'passcode', 'vip_dealer']);
const VALID_CATEGORIES = new Set(['sofa', 'bed', 'cabinet', 'table', 'other']);
const VALID_ROUNDING = new Set(['none', 'round_100', 'end_99']);
const VALID_AI_PAYERS = new Set(['retailer', 'factory_subsidy']);
const ALLOWED_IMAGE_MIMES = new Set(['image/jpeg', 'image/jpg', 'image/png', 'image/webp', 'image/gif']);
const ALLOWED_CATALOG_MIMES = new Set(['text/csv', 'application/csv', 'application/vnd.ms-excel', 'application/json', 'text/plain']);
const FORBIDDEN_UPLOAD_EXTS = new Set([
  '.html', '.htm', '.xhtml', '.svg', '.svgz', '.js', '.mjs', '.cjs', '.jsx', '.ts',
  '.php', '.asp', '.aspx', '.jsp', '.sh', '.bash', '.bat', '.cmd', '.ps1', '.exe', '.dll', '.xml',
]);

const CATEGORY_FALLBACK_IMAGE = {
  sofa: '/images/sofa-1.jpg',
  bed: '/images/bed-double.jpg',
  cabinet: '/images/cabinet-tv.jpg',
  table: '/images/cabinet-wardrobe.jpg',
  other: '/images/sofa-1.jpg',
};

let cachedSharpPromise = null;
async function getSharp() {
  if (!cachedSharpPromise) {
    cachedSharpPromise = import('sharp')
      .then((m) => m.default || m)
      .catch(() => null);
  }
  return cachedSharpPromise;
}

const ALLOWED_AUDIO_MIMES = new Set([
  'audio/wav', 'audio/x-wav', 'audio/wave', 'audio/mpeg', 'audio/mp3',
  'audio/mp4', 'audio/m4a', 'audio/x-m4a', 'audio/aac',
  'audio/ogg', 'audio/webm', 'audio/flac', 'application/octet-stream',
]);
const ALLOWED_AUDIO_EXTS = new Set(['.wav', '.mp3', '.m4a', '.mp4', '.ogg', '.webm', '.aac', '.flac']);

const uploadAudio = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024, files: 1 },
  fileFilter: (_req, file, cb) => {
    const ext = path.extname(String(file?.originalname || '')).toLowerCase();
    const mime = String(file?.mimetype || '').toLowerCase().split(';')[0].trim();
    if (ext && FORBIDDEN_UPLOAD_EXTS.has(ext)) {
      const err = new Error(`不支持上传不安全的文件类型（${ext}）`);
      err.status = 400;
      return cb(err);
    }
    const mimeOk = ALLOWED_AUDIO_MIMES.has(mime) || mime.startsWith('audio/');
    const extOk = !ext || ALLOWED_AUDIO_EXTS.has(ext);
    if (!mimeOk || !extOk) {
      const err = new Error(`不支持的音频格式（${mime || ext || 'unknown'}），请上传 WAV/MP3/M4A/OGG/WebM 语音`);
      err.status = 400;
      return cb(err);
    }
    return cb(null, true);
  },
});

const uploadAny = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 15 * 1024 * 1024, files: 20 },
  fileFilter: (_req, file, cb) => {
    const ext = path.extname(String(file?.originalname || '')).toLowerCase();
    const mime = String(file?.mimetype || '').toLowerCase().trim();
    if (ext && FORBIDDEN_UPLOAD_EXTS.has(ext)) {
      const err = new Error(`不支持上传不安全的文件类型（${ext}）`);
      err.status = 400;
      return cb(err);
    }
    if (!ALLOWED_IMAGE_MIMES.has(mime) && !ALLOWED_CATALOG_MIMES.has(mime)) {
      const err = new Error(`不支持的文件 MIME 类型（${mime || 'unknown'}），仅允许常见图片（JPG/PNG/WebP/GIF）或 CSV/JSON 表格`);
      err.status = 400;
      return cb(err);
    }
    return cb(null, true);
  },
});

function hasValidImageMagicBytes(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return false;
  // JPEG: FF D8 FF
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return true;
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return true;
  // GIF: GIF87a / GIF89a
  if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38) return true;
  // WebP: RIFF....WEBP
  if (
    buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46
    && buf[8] === 0x57 && buf[9] === 0x45 && buf[10] === 0x42 && buf[11] === 0x50
  ) {
    return true;
  }
  return false;
}

function isSafeImageUrl(rawUrl, tenantId = '') {
  if (typeof rawUrl !== 'string') return false;
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > 2048 || /[\s<>"'\0\r\n\\]/.test(trimmed)) return false;

  // 允许安全公网 HTTPS 外链图片（防 SSRF）
  if (/^https:\/\//i.test(trimmed)) {
    if (!isSafeWebhookUrl(trimmed)) return false;
    const ext = path.extname(trimmed.split('?')[0].split('#')[0]).toLowerCase();
    return !FORBIDDEN_UPLOAD_EXTS.has(ext);
  }

  // 严禁其他任何协议头（javascript:, data:, http:, file:, // 等）
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed) || trimmed.startsWith('//')) {
    return false;
  }

  let decoded = trimmed;
  try {
    decoded = decodeURIComponent(trimmed);
  } catch {
    return false;
  }
  if (decoded.includes('\0') || decoded.includes('\\')) return false;
  const pathOnly = decoded.split('?')[0].split('#')[0];
  const ext = path.extname(pathOnly).toLowerCase();
  if (ext && FORBIDDEN_UPLOAD_EXTS.has(ext)) return false;

  const segs = pathOnly.split('/').filter(Boolean);
  if (segs.length < 2 || segs.some((s) => s === '..' || s === '.')) return false;

  if (segs[0] === 'images') return true;
  if (segs[0] === 'axing' && segs[1] === 'images' && segs.length >= 3) return true;
  if (segs[0] === 'uploads' && segs[1] === 'tenants' && tenantId && segs[2] === tenantId && segs.length >= 4) {
    return true;
  }
  return false;
}

function isCategoryAllowedByLink(allowedCategoriesJson, categoryId) {
  const allowed = safeJsonParse(allowedCategoriesJson, []);
  if (!Array.isArray(allowed) || allowed.length === 0) return true;
  return allowed.includes(categoryId);
}

function stripGuideSensitivePrices(item, role) {
  if (role !== 'guide' || !item || typeof item !== 'object') return item;
  const copy = { ...item };
  delete copy.costPriceFen;
  delete copy.cost_price_fen;
  delete copy.wholesalePriceFen;
  delete copy.wholesale_price_fen;
  delete copy.supplyWholesaleFen;
  delete copy.supplyWholesaleText;
  return copy;
}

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
        console.error(`[platform.studio] ${req.method} ${req.originalUrl}:`, err?.stack || err);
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

function formatStudioTenant(row) {
  if (!row) return null;
  const rawTheme = safeJsonParse(row.theme_config_json, {}) || {};
  const theme = rawTheme.cssVars ? rawTheme : deriveThemeTokens(rawTheme.seedHex || '#C8A86B', rawTheme.surfaceTone || 'warm');
  const pricingPolicy = safeJsonParse(row.pricing_policy_json, {}) || {};
  const privacyConfig = safeJsonParse(row.privacy_config_json, {}) || {};
  const notifyConfig = safeJsonParse(row.notify_config_json, {}) || {};
  const fabricPalette = safeJsonParse(row.fabric_palette_json, DEFAULT_FABRIC_PALETTE);

  return {
    id: row.id,
    slug: row.slug,
    customDomain: row.custom_domain || null,
    name: row.name,
    slogan: row.slogan || '',
    tenantType: row.tenant_type,
    industryBelt: row.industry_belt || '',
    city: row.city || '',
    status: row.status,
    verifyStatus: row.verify_status,
    contactPhone: row.contact_phone || '',
    contactWechat: row.contact_wechat || '',
    address: row.address || '',
    businessHours: row.business_hours || '',
    theme,
    pricingPolicy,
    privacyConfig,
    notifyConfig,
    fabricPalette: Array.isArray(fabricPalette) && fabricPalette.length ? fabricPalette : DEFAULT_FABRIC_PALETTE,
    storeUrl: `/s/${row.slug}`,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function formatStudioAvatar(row) {
  if (!row) return null;
  return {
    id: row.id,
    tenantId: row.tenant_id,
    name: row.name,
    roleTitle: row.role_title || '',
    roleType: row.role_type || 'retail_guide',
    styleTrack: row.style_track || 'friendly',
    deCuteMode: ['editorial_portrait', 'kinfolk_minimal', 'craft_seal'].includes(row.style_track),
    status: row.status,
    isDefault: Boolean(row.is_default),
    boundCategories: safeJsonParse(row.bound_categories_json, []),
    portraitUrl: row.portrait_url || '',
    avatarThumbUrl: row.avatar_thumb_url || '',
    expressions: safeJsonParse(row.expressions_json, {}),
    personaPrompt: row.persona_prompt || '',
    greetingText: row.greeting_text || '',
    quickQuestions: safeJsonParse(row.quick_questions_json, []),
    forbidRules: safeJsonParse(row.forbid_rules_json, []),
    voiceProvider: row.voice_provider || 'doubao',
    voiceId: row.voice_id || 'zh_female_warm',
    dialect: row.dialect || 'mandarin',
    speechRate: Number(row.speech_rate) || 1.0,
    bundleVersion: Number(row.bundle_version) || 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function formatLeadRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    tenantId: row.tenant_id,
    leadType: row.lead_type,
    customerName: row.customer_name || '',
    customerPhone: row.customer_phone || '',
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

function formatSubscription(row) {
  if (!row) return null;
  return {
    id: row.id,
    tenantId: row.tenant_id,
    planCode: row.plan_code,
    status: row.status,
    annualPriceFen: Number(row.annual_price_fen) || 0,
    annualPriceYuan: Math.round((Number(row.annual_price_fen) || 0) / 100),
    quotaTryonTotal: Number(row.quota_tryon_total) || 0,
    quotaTryonUsed: Number(row.quota_tryon_used) || 0,
    addonTryonBalance: Number(row.addon_tryon_balance) || 0,
    quotaChatTotal: Number(row.quota_chat_total) || 0,
    quotaChatUsed: Number(row.quota_chat_used) || 0,
    quotaSkuLimit: Number(row.quota_sku_limit) || 0,
    quotaAvatarLimit: Number(row.quota_avatar_limit) || 0,
    periodStart: row.period_start,
    periodEnd: row.period_end,
    updatedAt: row.updated_at,
  };
}

function inferCategoryFromText(text) {
  const s = String(text || '');
  if (/(双人床|软床|大床|实木床|悬浮床|卧室床|床架|床)/.test(s)) return 'bed';
  if (/(电视柜|衣柜|餐边柜|斗柜|鞋柜|书柜|柜子|柜)/.test(s)) return 'cabinet';
  if (/(餐桌|茶几|书桌|边几|圆桌|大板桌|桌)/.test(s)) return 'table';
  if (/(沙发|贵妃|转角|豆腐块|云朵|岛屿|直排|三人位)/.test(s)) return 'sofa';
  return 'sofa';
}

function inferTagsFromText(text) {
  const s = String(text || '');
  const styleDict = ['新中式', '意式', '极简', '轻奢', '现代简约', '奶油风', '美式', '宋韵', '东方禅意', '复古', '中古', '侘寂'];
  const materialDict = ['真皮', '头层牛皮', '纳帕', '生态皮', '科技布', '雪尼尔', '亚麻', '天鹅绒', '布艺', '实木', '黑胡桃', '原木', '岩板', '落叶松', '海绵', '鹅绒', '榫卯'];
  const sceneDict = ['客厅', '卧室', '餐厅', '大户型', '小户型', '大横厅', '贵妃位', '转角', '三人位', '双人床'];
  return {
    styleTags: styleDict.filter((kw) => s.includes(kw)),
    materialTags: materialDict.filter((kw) => s.includes(kw)),
    sceneTags: sceneDict.filter((kw) => s.includes(kw)),
  };
}

function toFen(fenVal, yuanVal, fallbackText = '') {
  if (fenVal !== undefined && fenVal !== null && fenVal !== '' && Number.isFinite(Number(fenVal))) {
    return Math.max(0, Math.round(Number(fenVal)));
  }
  if (yuanVal !== undefined && yuanVal !== null && yuanVal !== '' && Number.isFinite(Number(yuanVal))) {
    return Math.max(0, Math.round(Number(yuanVal) * 100));
  }
  return parsePriceTextToFen(fallbackText);
}

async function saveProductImageBuffer(UPLOADS_DIR, tenantId, buffer, mimeType = 'image/jpeg') {
  const normalizedMime = String(mimeType || '').toLowerCase().trim();
  if (!ALLOWED_IMAGE_MIMES.has(normalizedMime)) {
    const err = new Error('仅支持上传 JPG/PNG/WebP/GIF 格式的图片文件');
    err.status = 400;
    throw err;
  }

  const dir = path.join(UPLOADS_DIR, 'tenants', tenantId, 'products');
  fs.mkdirSync(dir, { recursive: true });

  let outBuf = buffer;
  let ext = 'jpg';
  const sharp = await getSharp();
  if (sharp) {
    try {
      outBuf = await sharp(buffer)
        .rotate()
        .resize({ width: 1600, height: 1600, fit: 'inside', withoutEnlargement: true })
        .jpeg({ quality: 88 })
        .toBuffer();
      ext = 'jpg';
    } catch {
      if (!hasValidImageMagicBytes(buffer)) {
        const err = new Error('文件内容不是有效的图片，已拒绝上传');
        err.status = 400;
        throw err;
      }
      const m = normalizedMime.split('/')[1];
      ext = ['png', 'webp', 'gif'].includes(m) ? m : 'jpg';
    }
  } else {
    if (!hasValidImageMagicBytes(buffer)) {
      const err = new Error('文件内容不是有效的图片，已拒绝上传');
      err.status = 400;
      throw err;
    }
    const m = normalizedMime.split('/')[1];
    ext = ['png', 'webp', 'gif'].includes(m) ? m : 'jpg';
  }

  const filename = `${crypto.randomUUID()}.${ext}`;
  fs.writeFileSync(path.join(dir, filename), outBuf);
  return `/uploads/tenants/${tenantId}/products/${filename}`;
}

function decodeBase64Image(input) {
  if (!input || typeof input !== 'string') return null;
  const trimmed = input.trim();
  const match = trimmed.match(/^data:(image\/(?:png|jpeg|jpg|webp|gif));base64,(.+)$/i);
  const mime = match ? match[1].toLowerCase() : 'image/jpeg';
  const b64 = match ? match[2] : trimmed;
  try {
    const buf = Buffer.from(b64, 'base64');
    return buf.length > 32 ? { buffer: buf, mime } : null;
  } catch {
    return null;
  }
}

/**
 * 解析微信合并转发图文成结构化商品草稿数组
 */
function parseWechatForwardText(rawText) {
  const text = String(rawText || '').replace(/\r\n/g, '\n').trim();
  if (!text) return [];

  // 清除微信聊天转发常见头部（如 "xxx 2026/05/01 14:20"）
  const cleanedLines = text.split('\n').map((l) => l.trim());
  const blocks = [];
  let current = [];

  for (const line of cleanedLines) {
    if (!line || /^[-—=]{3,}$/.test(line)) {
      if (current.length) {
        blocks.push(current.join('\n'));
        current = [];
      }
      continue;
    }
    // 识别编号开头（如 "1. 云朵沙发" 或 "【款1】..."）或“上一行已含价格且本行同时含品类词+价格”作为新条目分隔
    const lineHasItemPrice = /(?:零售|售价|出厂|批发|标价|价格|[¥￥])\s*\d{3,6}/.test(line)
      && /(?:沙发|床|茶几|餐桌|电视柜|衣柜|餐椅|边柜|床头柜|妆台|书桌|单椅|柜)/.test(line);
    const currentHasPrice = current.some((l) => /(?:零售|售价|出厂|批发|标价|价格|[¥￥])\s*\d{3,6}/.test(l));
    if (current.length > 0 && (/^(?:\d+[.、)）]|【[^】]{1,12}】)/.test(line) || (currentHasPrice && lineHasItemPrice))) {
      blocks.push(current.join('\n'));
      current = [line];
      continue;
    }
    // 跳过纯微信发送人时间行
    if (/^.{1,20}\s+\d{1,2}:\d{2}(?::\d{2})?$/.test(line) || /^\[图片\]$/.test(line)) {
      continue;
    }
    current.push(line);
  }
  if (current.length) blocks.push(current.join('\n'));

  return blocks
    .map((block, idx) => {
      const lines = block.split('\n').map((s) => s.trim()).filter(Boolean);
      if (!lines.length) return null;

      const full = lines.join(' ');
      // 抽批发价 / 出厂价
      const whMatch = full.match(/(?:批发|出厂|拿货|供货|提货|经销)[价：:\s]*[¥￥]?\s*(\d{3,6})/);
      const wholesaleYuan = whMatch ? parseInt(whMatch[1], 10) : 0;

      // 抽零售价
      const rtMatch = full.match(/(?:零售|售价|卖价|指导价|标价|价格|直享价)[：:\s]*[¥￥]?\s*(\d{3,6})/)
        || full.match(/[¥￥]\s*(\d{3,6})/)
        || full.match(/(\d{3,5})\s*(?:元|块)/);
      let retailYuan = rtMatch ? parseInt(rtMatch[1], 10) : 0;
      if (retailYuan === wholesaleYuan && wholesaleYuan > 0 && !/(?:零售|售价|指导价)/.test(full)) {
        retailYuan = Math.round((wholesaleYuan * 1.8) / 100) * 100 - 1;
      }

      // 抽尺寸
      const sizeMatch = full.match(/(?:尺寸|规格)[：:\s]*([^\n，,；;]+)/)
        || full.match(/(\d+(?:\.\d+)?\s*(?:米|m|cm|厘米)(?:\s*[×xX*]\s*\d+(?:\.\d+)?\s*(?:米|m|cm|厘米)){0,2})/i);
      const sizeText = sizeMatch ? sizeMatch[1].trim() : '常规尺寸（支持定制）';
      const dims = parseSizeTextToMm(sizeText);

      // 抽名称（去掉编号和价格尾巴）
      let name = lines[0]
        .replace(/^(?:\d+[.、)）]\s*|【[^】]+】\s*)/, '')
        .replace(/[¥￥]\s*\d{3,6}.*$/, '')
        .replace(/(?:批发|出厂|零售|售价|价格)[：:\s]*\d{3,6}.*$/, '')
        .trim();
      if (!name || name.length < 2) {
        name = `微信转发新款 #${idx + 1}`;
      }
      name = name.slice(0, 48);

      const categoryId = inferCategoryFromText(full);
      const highlights = lines
        .slice(1)
        .flatMap((l) => l.split(/[；;，,、]+/))
        .map((s) => s.replace(/^(?:卖点|特点|材质|工艺)[：:\s]*/, '').trim())
        .filter((s) => s.length >= 3 && s.length <= 40 && !/^(?:批发|出厂|拿货)/.test(s))
        .slice(0, 5);

      return {
        name,
        subtitle: highlights[0] || '微信图文快速识别导入',
        categoryId,
        minRetailPriceFen: retailYuan > 0 ? retailYuan * 100 : 0,
        wholesalePriceFen: wholesaleYuan > 0 ? wholesaleYuan * 100 : (retailYuan > 0 ? Math.round(retailYuan * 60) : 0),
        costPriceFen: wholesaleYuan > 0 ? Math.round(wholesaleYuan * 78) : 0,
        displayPriceText: retailYuan > 0 ? `¥${retailYuan.toLocaleString('zh-CN')} 起` : '到店询价',
        sizeText,
        lengthMm: dims.lengthMm,
        widthMm: dims.widthMm,
        heightMm: dims.heightMm,
        description: full,
        highlights,
      };
    })
    .filter(Boolean);
}

/**
 * 简单稳健 CSV/TSV 解析器（支持双引号字段与中英表头）
 */
function parseCsvText(csvText) {
  const text = String(csvText || '').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').trim();
  if (!text) return [];

  const firstLine = text.split('\n')[0] || '';
  const delimiter = firstLine.includes('\t') && !firstLine.includes(',') ? '\t' : ',';

  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"' && text[i + 1] === '"') {
        field += '"';
        i += 1;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === delimiter) {
      row.push(field.trim());
      field = '';
    } else if (ch === '\n') {
      row.push(field.trim());
      if (row.some((cell) => cell !== '')) rows.push(row);
      row = [];
      field = '';
    } else {
      field += ch;
    }
  }
  row.push(field.trim());
  if (row.some((cell) => cell !== '')) rows.push(row);

  if (rows.length < 2) return [];

  const headers = rows[0].map((h) => h.trim().toLowerCase());
  const pick = (obj, keys) => {
    for (const k of keys) {
      if (obj[k] !== undefined && obj[k] !== '') return obj[k];
    }
    return '';
  };

  return rows.slice(1).map((cols) => {
    const rec = {};
    headers.forEach((h, idx) => {
      rec[h] = cols[idx] !== undefined ? cols[idx] : '';
    });
    const name = pick(rec, ['name', '商品名', '商品名称', '名称', '款式', '标题']);
    if (!name) return null;

    const rawCat = pick(rec, ['category', 'categoryid', 'category_id', '品类', '分类']);
    const categoryId = VALID_CATEGORIES.has(rawCat) ? rawCat : inferCategoryFromText(`${rawCat} ${name}`);
    const retailStr = pick(rec, ['retailprice', 'retail_price', 'minretailpriceyuan', 'price', '零售价', '售价', '标价']);
    const wholesaleStr = pick(rec, ['wholesaleprice', 'wholesale_price', '批发价', '出厂价', '提货价']);
    const costStr = pick(rec, ['costprice', 'cost_price', '成本价']);
    const sizeText = pick(rec, ['size', 'sizetext', 'size_text', '尺寸', '规格']) || '常规尺寸';
    const highlightsStr = pick(rec, ['highlights', '卖点', '亮点', '特点']);
    const description = pick(rec, ['description', 'desc', '描述', '详情']) || '';
    const subtitle = pick(rec, ['subtitle', '副标题', '简称']) || '';
    const coverImage = pick(rec, ['coverimage', 'cover_image', 'image', '主图', '图片']) || '';

    const retailFen = parsePriceTextToFen(retailStr);
    const wholesaleFen = parsePriceTextToFen(wholesaleStr);
    const costFen = parsePriceTextToFen(costStr);
    const dims = parseSizeTextToMm(sizeText);

    return {
      name,
      subtitle,
      categoryId,
      minRetailPriceFen: retailFen,
      wholesalePriceFen: wholesaleFen,
      costPriceFen: costFen,
      displayPriceText: retailFen > 0 ? formatFenToYuanText(retailFen, { suffix: ' 起' }) : (retailStr || '到店询价'),
      sizeText,
      lengthMm: dims.lengthMm,
      widthMm: dims.widthMm,
      heightMm: dims.heightMm,
      description,
      highlights: highlightsStr ? highlightsStr.split(/[|｜;；、,，]+/).map((s) => s.trim()).filter(Boolean) : [],
      coverImage,
    };
  }).filter(Boolean);
}

function buildProductInsertRecord(tenantId, input, defaultStatus = 'on_sale') {
  const now = new Date().toISOString();
  const id = newId('prod');
  const name = String(input.name || '').trim() || '未命名家具';
  const subtitle = String(input.subtitle || '').trim();
  const rawCat = String(input.categoryId || input.category || '').trim();
  const categoryId = VALID_CATEGORIES.has(rawCat) ? rawCat : inferCategoryFromText(`${rawCat} ${name} ${subtitle}`);

  const minRetailFen = toFen(input.minRetailPriceFen, input.minRetailPriceYuan ?? input.retailPriceYuan ?? input.retailPrice, input.displayPriceText || input.price);
  const maxRetailFen = toFen(input.maxRetailPriceFen, input.maxRetailPriceYuan, '') || (minRetailFen > 0 ? Math.round(minRetailFen * 1.2) : 0);
  const wholesaleFen = toFen(input.wholesalePriceFen, input.wholesalePriceYuan ?? input.wholesalePrice, '');
  const costFen = toFen(input.costPriceFen, input.costPriceYuan ?? input.costPrice, '');
  const displayPriceText = String(input.displayPriceText || '').trim()
    || (minRetailFen > 0 ? formatFenToYuanText(minRetailFen, { suffix: ' 起' }) : '到店询价');

  const sizeText = String(input.sizeText || input.size || '').trim() || '常规尺寸';
  const parsedDims = parseSizeTextToMm(sizeText);
  const lengthMm = Number(input.lengthMm) > 0 ? Math.round(Number(input.lengthMm)) : parsedDims.lengthMm;
  const widthMm = Number(input.widthMm) > 0 ? Math.round(Number(input.widthMm)) : parsedDims.widthMm;
  const heightMm = Number(input.heightMm) > 0 ? Math.round(Number(input.heightMm)) : parsedDims.heightMm;

  const description = String(input.description || '').trim();
  const highlights = Array.isArray(input.highlights)
    ? input.highlights.map((s) => String(s).trim()).filter(Boolean)
    : String(input.highlights || '').split(/[\n;；]+/).map((s) => s.trim()).filter(Boolean);

  const inferred = inferTagsFromText([name, subtitle, description, ...highlights].join(' '));
  const styleTags = Array.isArray(input.styleTags) && input.styleTags.length ? input.styleTags : inferred.styleTags;
  const materialTags = Array.isArray(input.materialTags) && input.materialTags.length ? input.materialTags : inferred.materialTags;
  const sceneTags = Array.isArray(input.sceneTags) && input.sceneTags.length ? input.sceneTags : inferred.sceneTags;

  const rawCover = String(input.coverImage || input.image || '').trim();
  const coverImage = (rawCover && isSafeImageUrl(rawCover, tenantId))
    ? rawCover
    : (CATEGORY_FALLBACK_IMAGE[categoryId] || '/images/sofa-1.jpg');
  const rawGallery = Array.isArray(input.gallery)
    ? input.gallery.map((u) => String(u || '').trim()).filter((u) => u && isSafeImageUrl(u, tenantId))
    : [];
  const gallery = rawGallery.length ? rawGallery : [coverImage];
  const craftProof = input.craftProof && typeof input.craftProof === 'object' ? input.craftProof : {};
  const showroomLevel = VALID_SHOWROOM_LEVELS.has(input.showroomLevel) ? input.showroomLevel : 'public';
  const status = VALID_PRODUCT_STATUSES.has(input.status) ? input.status : defaultStatus;
  const sortOrder = Number.isFinite(Number(input.sortOrder)) ? Math.round(Number(input.sortOrder)) : 100;
  const suitableFor = String(input.suitableFor || '').trim();
  const placementTip = String(input.placementTip || '').trim();

  const searchText = buildProductSearchText({
    name,
    subtitle,
    category_id: categoryId,
    size_text: sizeText,
    description,
    suitable_for: suitableFor,
    placement_tip: placementTip,
    highlights,
    styleTags,
    materialTags,
    sceneTags,
  });

  return {
    id,
    tenantId,
    legacyCode: input.legacyCode ? String(input.legacyCode).trim() : null,
    categoryId,
    name,
    subtitle,
    styleTagsJson: JSON.stringify(styleTags),
    materialTagsJson: JSON.stringify(materialTags),
    sceneTagsJson: JSON.stringify(sceneTags),
    minRetailFen,
    maxRetailFen,
    wholesaleFen,
    costFen,
    displayPriceText,
    lengthMm,
    widthMm,
    heightMm,
    sizeText,
    description,
    highlightsJson: JSON.stringify(highlights),
    suitableFor,
    placementTip,
    coverImage,
    galleryJson: JSON.stringify(gallery),
    craftProofJson: JSON.stringify(craftProof),
    showroomLevel,
    status,
    sortOrder,
    searchText,
    now,
  };
}

function insertProductRow(tx, rec) {
  tx.prepare(`
    INSERT INTO products (
      id, tenant_id, legacy_code, category_id, name, subtitle,
      style_tags_json, material_tags_json, scene_tags_json,
      min_retail_price_fen, max_retail_price_fen, wholesale_price_fen, cost_price_fen,
      display_price_text, length_mm, width_mm, height_mm, size_text,
      description, highlights_json, suitable_for, placement_tip,
      cover_image, gallery_json, craft_proof_json, showroom_level,
      status, sort_order, search_text, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    rec.id,
    rec.tenantId,
    rec.legacyCode,
    rec.categoryId,
    rec.name,
    rec.subtitle,
    rec.styleTagsJson,
    rec.materialTagsJson,
    rec.sceneTagsJson,
    rec.minRetailFen,
    rec.maxRetailFen,
    rec.wholesaleFen,
    rec.costFen,
    rec.displayPriceText,
    rec.lengthMm,
    rec.widthMm,
    rec.heightMm,
    rec.sizeText,
    rec.description,
    rec.highlightsJson,
    rec.suitableFor,
    rec.placementTip,
    rec.coverImage,
    rec.galleryJson,
    rec.craftProofJson,
    rec.showroomLevel,
    rec.status,
    rec.sortOrder,
    rec.searchText,
    rec.now,
    rec.now
  );

  tx.prepare(`
    INSERT INTO product_skus (
      id, tenant_id, product_id, sku_code, spec_label, attrs_json,
      length_mm, width_mm, height_mm, retail_price_fen, wholesale_price_fen,
      cost_price_fen, stock_qty, stock_mode, lead_time_days, sku_image, status, created_at
    ) VALUES (?, ?, ?, ?, ?, '{}', ?, ?, ?, ?, ?, ?, 10, 'made_to_order', 10, ?, 'active', ?)
  `).run(
    newId('sku'),
    rec.tenantId,
    rec.id,
    `${rec.id.slice(-6).toUpperCase()}-STD`,
    rec.sizeText,
    rec.lengthMm,
    rec.widthMm,
    rec.heightMm,
    rec.minRetailFen,
    rec.wholesaleFen,
    rec.costFen,
    rec.coverImage,
    rec.now
  );
}

function sanitizeSlug(raw) {
  return String(raw || '')
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/-{2,}/g, '-')
    .slice(0, 40);
}

export function createStudioRouter(options = {}) {
  const UPLOADS_DIR = options.UPLOADS_DIR || path.join(ROOT_DIR, 'uploads');
  const router = express.Router();
  router.use(express.json({ limit: '15mb' }));

  // ---------- 商家工作台鉴权中间件 ----------
  const requireStudioAuth = wrapAsync(async (req, res, next) => {
    const cookies = parseCookies(req);
    const session = resolveSession({ headers: req.headers, cookies }, { expectedScope: 'studio' });

    if (!session || session.scope !== 'studio') {
      return fail(res, 401, '请先登录商家工作台');
    }

    const db = getDb();
    let activeTenantId = session.tenantId;
    const validMemberships = (session.memberships || []).filter((m) => STUDIO_ROLES.has(m.role));

    let membership = activeTenantId
      ? validMemberships.find((m) => m.tenant_id === activeTenantId)
      : null;

    if (!membership && validMemberships.length > 0) {
      membership = validMemberships[0];
      activeTenantId = membership.tenant_id;
    }

    if (!membership || !activeTenantId) {
      return fail(res, 403, '您暂无可用的商家工作台权限');
    }

    const tenant = db.prepare('SELECT * FROM tenants WHERE id = ? AND status != \'suspended\'').get(activeTenantId);
    if (!tenant) {
      return fail(res, 403, '该店铺/工厂当前不可访问或已被暂停');
    }

    req.studioSession = session;
    req.studioUser = {
      id: session.userId,
      phone: session.phone,
      maskedPhone: session.maskedPhone,
      nickname: session.nickname,
      avatarUrl: session.avatarUrl,
      isPlatformAdmin: session.isPlatformAdmin,
    };
    req.tenant = tenant;
    req.memberRole = membership.role;
    req.studioMemberships = validMemberships;
    return next();
  });

  // ---------- RBAC 细粒度角色分权中间件 ----------
  function requireStudioRoles(roles = ['owner', 'operator']) {
    const allowed = new Set(roles);
    return (req, res, next) => {
      if (!req.memberRole || !allowed.has(req.memberRole)) {
        return fail(res, 403, '当前角色无权执行此操作，请联系店铺主理人或运营管理员');
      }
      return next();
    };
  }

  // ---------- 1. POST /register（30 秒自助开厂 / 开店） ----------
  router.post('/register', wrapAsync(async (req, res) => {
    const body = req.body || {};
    const phone = String(body.phone || '').trim();
    const password = String(body.password || '');
    const factoryName = String(body.factoryName || body.name || '').trim();
    const tenantType = ['factory', 'retailer', 'hybrid'].includes(body.tenantType) ? body.tenantType : 'factory';
    const industryBelt = String(body.industryBelt || '').trim();
    const city = String(body.city || '').trim();
    const contactPhone = String(body.contactPhone || phone).trim();
    const address = String(body.address || '').trim();
    const seedColor = String(body.seedColor || '#C8A86B').trim();
    const styleTrack = AVATAR_TEMPLATES.some((t) => t.id === body.styleTrack)
      ? body.styleTrack
      : (tenantType === 'factory' ? 'editorial_portrait' : 'friendly');

    if (!isValidChinaPhone(phone)) {
      return fail(res, 400, '请输入有效的 11 位中国大陆手机号');
    }
    if (password.length < 6) {
      return fail(res, 400, '登录密码至少需要 6 位');
    }
    if (!factoryName || factoryName.length < 2) {
      return fail(res, 400, '请输入工厂或门店名称（至少 2 个字）');
    }

    const db = getDb();
    const existingUser = db.prepare('SELECT id FROM users WHERE phone = ?').get(phone);
    if (existingUser) {
      return fail(res, 409, '该手机号已注册，请直接登录工作台');
    }

    let slug = sanitizeSlug(body.slug);
    if (body.slug && (!slug || slug.length < 2)) {
      return fail(res, 400, '展厅短链标识（slug）仅支持小写字母、数字和短横线，且至少 2 位');
    }
    if (!slug) {
      slug = `${tenantType === 'factory' ? 'fac' : 'shop'}-${crypto.randomBytes(3).toString('hex')}`;
    }

    const dupSlug = db.prepare('SELECT id FROM tenants WHERE slug = ?').get(slug);
    if (dupSlug) {
      return fail(res, 409, `展厅短链「${slug}」已被占用，请更换一个标识`);
    }

    const theme = deriveThemeTokens(seedColor, styleTrack === 'kinfolk_minimal' ? 'ivory' : 'warm');
    const now = new Date();
    const nowIso = now.toISOString();
    const trialEnd = new Date(now.getTime() + 30 * 86400 * 1000).toISOString();

    const userId = newId('u');
    const tenantId = newId('t');
    const memberId = newId('tm');
    const subId = newId('sub');
    const nickname = `${factoryName.slice(0, 12)}主理人`;

    const defaultPricingPolicy = tenantType === 'factory'
      ? {
          mode: 'l0_blind',
          l0Display: 'inquiry_only',
          l0Text: '留资解锁工厂直享价',
          l1UnlockLabel: '留下手机号或完成客厅 AI 试摆，立即解锁工厂直供估价',
          guideFloorRatio: 0.86,
          allowDealer: true,
          showWholesaleToDealer: true,
          dealerTiers: { A: 0.92, B: 1.0, C: 1.08 },
        }
      : {
          mode: 'public_retail',
          l0Display: 'retail_range',
          guideFloorRatio: 0.88,
          allowDealer: tenantType === 'hybrid',
        };

    const defaultPrivacyConfig = {
      watermarkEnabled: tenantType === 'factory',
      showroomPasscode: '',
      disableLongPressSave: false,
      tryonEnabled: true,
      roomRetentionDays: 90,
    };

    const defaultNotifyConfig = {
      serverchanSendKey: '',
      wecomWebhookUrl: '',
      radarOnTryon: true,
      radarOnLead: true,
    };

    withTransaction((tx) => {
      tx.prepare(`
        INSERT INTO users (id, phone, password_hash, nickname, avatar_url, is_platform_admin, status, created_at)
        VALUES (?, ?, ?, ?, '', 0, 'active', ?)
      `).run(userId, phone, hashPassword(password), nickname, nowIso);

      tx.prepare(`
        INSERT INTO tenants (
          id, slug, custom_domain, name, slogan, tenant_type, industry_belt, city,
          status, verify_status, contact_phone, contact_wechat, address, business_hours,
          theme_config_json, pricing_policy_json, privacy_config_json, notify_config_json,
          fabric_palette_json, created_at, updated_at
        ) VALUES (?, ?, NULL, ?, ?, ?, ?, ?, 'active', 'pending', ?, ?, ?, '09:00 – 20:00', ?, ?, ?, ?, ?, ?, ?)
      `).run(
        tenantId,
        slug,
        factoryName,
        String(body.slogan || (tenantType === 'factory' ? '源头工厂直供 · 实景试摆所见即所得' : '品质家居体验馆 · 拍客厅照免费试摆')).trim(),
        tenantType,
        industryBelt,
        city,
        contactPhone,
        String(body.contactWechat || `同号 ${contactPhone}`),
        address,
        JSON.stringify(theme),
        JSON.stringify(defaultPricingPolicy),
        JSON.stringify(defaultPrivacyConfig),
        JSON.stringify(defaultNotifyConfig),
        JSON.stringify(DEFAULT_FABRIC_PALETTE),
        nowIso,
        nowIso
      );

      tx.prepare(`
        INSERT INTO tenant_members (id, tenant_id, user_id, role, dealer_tier, dealer_company, status, created_at)
        VALUES (?, ?, ?, 'owner', '', ?, 'active', ?)
      `).run(memberId, tenantId, userId, factoryName, nowIso);

      tx.prepare(`
        INSERT INTO subscriptions (
          id, tenant_id, plan_code, status, annual_price_fen,
          quota_tryon_total, quota_tryon_used, quota_chat_total, quota_chat_used,
          quota_sku_limit, quota_avatar_limit, addon_tryon_balance,
          period_start, period_end, updated_at
        ) VALUES (?, ?, 'trial', 'active', 0, 50, 0, 2000, 0, 30, 2, 0, ?, ?, ?)
      `).run(subId, tenantId, nowIso, trialEnd, nowIso);
    }, db);

    // 自动生成首发品牌 AI 形象资产包
    const defaultAvatarName = String(body.avatarName || (tenantType === 'factory' ? '主理人顾问' : '小木顾问')).trim();
    const avatar = await generateAvatarBundle({
      tenantId,
      name: defaultAvatarName,
      roleTitle: tenantType === 'factory' ? '高定空间主理人' : '家居导购顾问',
      roleType: 'retail_guide',
      styleTrack,
      seedColor: theme.seedHex,
      priceMode: defaultPricingPolicy.mode,
      setAsDefault: true,
    });

    const session = createSession({
      userId,
      tenantId,
      scope: 'studio',
    });
    res.append('Set-Cookie', buildSessionCookie(session.token, { scope: 'studio', maxAgeSec: 7 * 86400 }));

    const tenantRow = db.prepare('SELECT * FROM tenants WHERE id = ?').get(tenantId);

    return ok(res, {
      token: session.token,
      user: {
        id: userId,
        phone,
        maskedPhone: maskPhone(phone),
        nickname,
      },
      tenant: formatStudioTenant(tenantRow),
      avatar,
      storeUrl: `/s/${slug}`,
    }, 201);
  }));

  // ---------- 2. POST /login ----------
  router.post('/login', wrapAsync(async (req, res) => {
    const phone = String(req.body?.phone || '').trim();
    const password = String(req.body?.password || '');

    if (!phone || !password) {
      return fail(res, 400, '请输入手机号和密码');
    }

    const db = getDb();
    const user = db.prepare('SELECT * FROM users WHERE phone = ? AND status = \'active\' LIMIT 1').get(phone);
    if (!user || !verifyPassword(password, user.password_hash)) {
      return fail(res, 401, '手机号或密码不正确');
    }

    const memberships = db.prepare(`
      SELECT m.tenant_id, m.role, t.slug, t.name, t.tenant_type, t.city, t.industry_belt
      FROM tenant_members m
      JOIN tenants t ON t.id = m.tenant_id
      WHERE m.user_id = ? AND m.status = 'active' AND m.role IN ('owner', 'operator', 'guide')
        AND t.status != 'suspended'
      ORDER BY m.created_at ASC
    `).all(user.id);

    if (memberships.length === 0) {
      return fail(res, 403, '该账号暂未绑定任何商家工作台，请先免费注册开店');
    }

    const activeTenantRow = db.prepare('SELECT * FROM tenants WHERE id = ?').get(memberships[0].tenant_id);
    const session = createSession({
      userId: user.id,
      tenantId: activeTenantRow.id,
      scope: 'studio',
    });

    res.append('Set-Cookie', buildSessionCookie(session.token, { scope: 'studio', maxAgeSec: 7 * 86400 }));

    return ok(res, {
      token: session.token,
      user: {
        id: user.id,
        phone: user.phone,
        maskedPhone: maskPhone(user.phone),
        nickname: user.nickname,
        avatarUrl: user.avatar_url,
      },
      tenants: memberships.map((m) => ({
        tenantId: m.tenant_id,
        slug: m.slug,
        name: m.name,
        tenantType: m.tenant_type,
        role: m.role,
        city: m.city,
        industryBelt: m.industry_belt,
      })),
      activeTenant: formatStudioTenant(activeTenantRow),
    });
  }));

  // ---------- 3. POST /logout ----------
  router.post('/logout', wrapAsync(async (req, res) => {
    const token = extractSessionToken(req, { expectedScope: 'studio' });
    if (token) revokeSession(token);
    res.append('Set-Cookie', clearSessionCookie('studio'));
    res.append('Set-Cookie', clearSessionCookie());
    return ok(res, { ok: true });
  }));

  // ---------- 4. POST /demo-switch（仅非生产环境一键体验三家示范厂） ----------
  router.post('/demo-switch', wrapAsync(async (req, res) => {
    if (process.env.NODE_ENV === 'production' && process.env.ALLOW_DEMO_SWITCH !== '1') {
      return fail(res, 403, '生产环境已关闭一键演示切换');
    }

    const slug = String(req.body?.slug || '').trim().toLowerCase();
    if (!DEMO_SLUGS.has(slug)) {
      return fail(res, 400, '仅支持切换示范展厅：yinxing / longjiang-muye / nankang-songhe');
    }

    const db = getDb();
    const tenant = db.prepare('SELECT * FROM tenants WHERE slug = ? AND status != \'suspended\' LIMIT 1').get(slug);
    if (!tenant) {
      return fail(res, 404, '未找到对应示范租户');
    }

    const ownerRow = db.prepare(`
      SELECT u.*
      FROM tenant_members m
      JOIN users u ON u.id = m.user_id
      WHERE m.tenant_id = ? AND m.role = 'owner' AND m.status = 'active'
      ORDER BY m.created_at ASC
      LIMIT 1
    `).get(tenant.id);

    if (!ownerRow) {
      return fail(res, 404, '该示范租户未配置主理人账号');
    }

    const session = createSession({
      userId: ownerRow.id,
      tenantId: tenant.id,
      scope: 'studio',
    });
    res.append('Set-Cookie', buildSessionCookie(session.token, { scope: 'studio', maxAgeSec: 7 * 86400 }));

    return ok(res, {
      token: session.token,
      user: {
        id: ownerRow.id,
        phone: ownerRow.phone,
        maskedPhone: maskPhone(ownerRow.phone),
        nickname: ownerRow.nickname,
      },
      activeTenant: formatStudioTenant(tenant),
      storeUrl: `/s/${tenant.slug}`,
    });
  }));

  // ---------- 以下接口均需商家工作台登录鉴权 ----------
  router.use(requireStudioAuth);

  // ---------- 5. GET /me & POST /switch-tenant ----------
  router.get('/me', wrapAsync(async (req, res) => {
    return ok(res, {
      user: req.studioUser,
      role: req.memberRole,
      activeTenant: formatStudioTenant(req.tenant),
      tenants: req.studioMemberships.map((m) => ({
        tenantId: m.tenant_id,
        slug: m.slug,
        name: m.name,
        tenantType: m.tenant_type,
        role: m.role,
      })),
    });
  }));

  router.post('/switch-tenant', wrapAsync(async (req, res) => {
    const targetTenantId = String(req.body?.tenantId || '').trim();
    if (!targetTenantId) {
      return fail(res, 400, '缺少目标 tenantId');
    }

    const membership = req.studioMemberships.find((m) => m.tenant_id === targetTenantId);
    if (!membership) {
      return fail(res, 403, '您没有该店铺/工厂的操作权限');
    }

    const db = getDb();
    const targetTenant = db.prepare('SELECT * FROM tenants WHERE id = ? AND status != \'suspended\'').get(targetTenantId);
    if (!targetTenant) {
      return fail(res, 404, '目标租户不存在或已被暂停');
    }

    db.prepare('UPDATE sessions SET tenant_id = ? WHERE token = ?').run(targetTenant.id, req.studioSession.token);
    return ok(res, {
      activeTenant: formatStudioTenant(targetTenant),
      role: membership.role,
    });
  }));

  // ---------- 6. GET /dashboard ----------
  router.get('/dashboard', wrapAsync(async (req, res) => {
    const db = getDb();
    const tenantId = req.tenant.id;
    const todayPrefix = `${new Date().toISOString().slice(0, 10)}T00:00:00.000Z`;

    const todayLeadsRow = db.prepare(`
      SELECT COUNT(*) AS cnt FROM leads_appointments
      WHERE tenant_id = ? AND created_at >= ?
    `).get(tenantId, todayPrefix);

    const totalLeadsRow = db.prepare(`
      SELECT COUNT(*) AS cnt FROM leads_appointments WHERE tenant_id = ?
    `).get(tenantId);

    const tryonStats = db.prepare(`
      SELECT
        COUNT(*) AS total,
        SUM(CASE WHEN cache_hit = 1 THEN 1 ELSE 0 END) AS cacheHits
      FROM tryon_jobs
      WHERE tenant_id = ?
    `).get(tenantId);

    const totalTryons = Number(tryonStats?.total) || 0;
    const cacheHits = Number(tryonStats?.cacheHits) || 0;
    const cacheHitRate = totalTryons > 0 ? Math.round((cacheHits / totalTryons) * 1000) / 10 : 0;

    const ownOnSaleRow = db.prepare(`
      SELECT COUNT(*) AS cnt FROM products WHERE tenant_id = ? AND status = 'on_sale'
    `).get(tenantId);
    const ownDraftRow = db.prepare(`
      SELECT COUNT(*) AS cnt FROM products WHERE tenant_id = ? AND status = 'draft'
    `).get(tenantId);
    const sourcedOnSaleRows = db.prepare(`
      SELECT l.id, p.category_id, s.allowed_categories_json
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
    `).all(tenantId);
    const sourcedOnSaleCount = sourcedOnSaleRows.filter((r) => isCategoryAllowedByLink(r.allowed_categories_json, r.category_id)).length;

    const avatarsRows = db.prepare(`
      SELECT * FROM avatars
      WHERE tenant_id = ? AND status != 'archived'
      ORDER BY is_default DESC, created_at ASC
    `).all(tenantId);
    const activeAvatarsCount = avatarsRows.filter((a) => a.status === 'active').length;

    const subRow = db.prepare('SELECT * FROM subscriptions WHERE tenant_id = ? LIMIT 1').get(tenantId);

    const latestRadarRows = db.prepare(`
      SELECT * FROM leads_appointments
      WHERE tenant_id = ?
      ORDER BY created_at DESC
      LIMIT 10
    `).all(tenantId);

    const downstreamCountRow = db.prepare(`
      SELECT COUNT(*) AS cnt FROM tenant_supply_links
      WHERE factory_tenant_id = ? AND status = 'active'
    `).get(tenantId);
    const upstreamCountRow = db.prepare(`
      SELECT COUNT(*) AS cnt FROM tenant_supply_links
      WHERE retailer_tenant_id = ? AND status = 'active'
    `).get(tenantId);

    return ok(res, {
      tenant: formatStudioTenant(req.tenant),
      role: req.memberRole,
      metrics: {
        todayLeadsCount: Number(todayLeadsRow?.cnt) || 0,
        totalLeadsCount: Number(totalLeadsRow?.cnt) || 0,
        totalTryons,
        cacheHits,
        cacheHitRate,
        ownProductsCount: Number(ownOnSaleRow?.cnt) || 0,
        draftProductsCount: Number(ownDraftRow?.cnt) || 0,
        sourcedProductsCount: sourcedOnSaleCount,
        onSaleProductsCount: (Number(ownOnSaleRow?.cnt) || 0) + sourcedOnSaleCount,
        activeAvatarsCount,
      },
      subscription: formatSubscription(subRow),
      latestRadar: latestRadarRows.map(formatLeadRow),
      avatars: avatarsRows.map(formatStudioAvatar),
      networkSummary: {
        downstreamStoresCount: Number(downstreamCountRow?.cnt) || 0,
        upstreamFactoriesCount: Number(upstreamCountRow?.cnt) || 0,
        claimedListingsCount: sourcedOnSaleCount,
      },
    });
  }));

  // ---------- 7. PUT /settings ----------
  router.put('/settings', requireStudioRoles(['owner', 'operator']), wrapAsync(async (req, res) => {
    const db = getDb();
    const tenantId = req.tenant.id;
    const body = req.body || {};

    // 高危安全策略（私密口令 / 定价模式 / 经销商阶梯折扣）仅限 owner 修改
    const touchingSecurity = Boolean(
      (body.privacyConfig && typeof body.privacyConfig === 'object' && body.privacyConfig.showroomPasscode !== undefined)
      || (body.pricingPolicy && typeof body.pricingPolicy === 'object' && (body.pricingPolicy.mode !== undefined || body.pricingPolicy.dealerTiers !== undefined || body.pricingPolicy.guideFloorRatio !== undefined))
    );
    if (touchingSecurity && !hasPermission(req.memberRole, 'settings.security')) {
      return fail(res, 403, '修改展厅私密口令或核心定价策略仅限店铺主理人（owner）操作');
    }

    // 防 Webhook SSRF：校验 notifyConfig 中的外连 Webhook 地址必须为公网安全 HTTPS
    if (body.notifyConfig && typeof body.notifyConfig === 'object') {
      const wecomUrl = String(body.notifyConfig.wecomWebhookUrl || '').trim();
      const webhookUrl = String(body.notifyConfig.webhookUrl || '').trim();
      if (wecomUrl && !isSafeWebhookUrl(wecomUrl)) {
        return fail(res, 400, '企业微信 Webhook 地址仅支持公网 HTTPS 地址，禁止填写内网或本机地址');
      }
      if (webhookUrl && !isSafeWebhookUrl(webhookUrl)) {
        return fail(res, 400, '通知 Webhook 地址仅支持公网 HTTPS 地址，禁止填写内网或本机地址');
      }
    }

    const updated = withTransaction((tx) => {
      const tenant = tx.prepare('SELECT * FROM tenants WHERE id = ?').get(tenantId);
      if (!tenant) {
        const err = new Error('未找到对应门店/工厂租户');
        err.status = 404;
        throw err;
      }

      const curTheme = safeJsonParse(tenant.theme_config_json, {}) || {};
      const curPricing = safeJsonParse(tenant.pricing_policy_json, {}) || {};
      const curPrivacy = safeJsonParse(tenant.privacy_config_json, {}) || {};
      const curNotify = safeJsonParse(tenant.notify_config_json, {}) || {};
      const curPalette = safeJsonParse(tenant.fabric_palette_json, DEFAULT_FABRIC_PALETTE);

      // 品牌色强制经 deriveThemeTokens 防丑钳位！
      const seedHex = body.seedColor || body.theme?.seedHex || curTheme.seedHex || '#C8A86B';
      const surfaceTone = body.surfaceTone || body.theme?.surfaceTone || curTheme.surfaceTone || 'warm';
      const nextTheme = deriveThemeTokens(seedHex, surfaceTone);

      const nextPricing = body.pricingPolicy && typeof body.pricingPolicy === 'object'
        ? { ...curPricing, ...body.pricingPolicy }
        : curPricing;

      const nextPrivacy = body.privacyConfig && typeof body.privacyConfig === 'object'
        ? { ...curPrivacy, ...body.privacyConfig }
        : curPrivacy;

      const nextNotify = body.notifyConfig && typeof body.notifyConfig === 'object'
        ? { ...curNotify, ...body.notifyConfig }
        : curNotify;

      const nextPalette = Array.isArray(body.fabricPalette) && body.fabricPalette.length > 0
        ? body.fabricPalette
        : curPalette;

      const nextName = body.name !== undefined ? String(body.name).trim() || tenant.name : tenant.name;
      const nextSlogan = body.slogan !== undefined ? String(body.slogan).trim() : tenant.slogan;
      const nextType = ['factory', 'retailer', 'hybrid'].includes(body.tenantType) ? body.tenantType : tenant.tenant_type;
      const nextBelt = body.industryBelt !== undefined ? String(body.industryBelt).trim() : tenant.industry_belt;
      const nextCity = body.city !== undefined ? String(body.city).trim() : tenant.city;
      const nextPhone = body.contactPhone !== undefined ? String(body.contactPhone).trim() : tenant.contact_phone;
      const nextWechat = body.contactWechat !== undefined ? String(body.contactWechat).trim() : tenant.contact_wechat;
      const nextAddress = body.address !== undefined ? String(body.address).trim() : tenant.address;
      const nextHours = body.businessHours !== undefined ? String(body.businessHours).trim() : tenant.business_hours;
      const now = new Date().toISOString();

      tx.prepare(`
        UPDATE tenants
        SET name = ?, slogan = ?, tenant_type = ?, industry_belt = ?, city = ?,
            contact_phone = ?, contact_wechat = ?, address = ?, business_hours = ?,
            theme_config_json = ?, pricing_policy_json = ?, privacy_config_json = ?,
            notify_config_json = ?, fabric_palette_json = ?, updated_at = ?
        WHERE id = ?
      `).run(
        nextName,
        nextSlogan,
        nextType,
        nextBelt,
        nextCity,
        nextPhone,
        nextWechat,
        nextAddress,
        nextHours,
        JSON.stringify(nextTheme),
        JSON.stringify(nextPricing),
        JSON.stringify(nextPrivacy),
        JSON.stringify(nextNotify),
        JSON.stringify(nextPalette),
        now,
        tenant.id
      );

      return tx.prepare('SELECT * FROM tenants WHERE id = ?').get(tenant.id);
    }, db);

    invalidateTenantCache(updated.slug, ['catalog', 'chat_faq', 'prompt_prefix']);
    writeAuditLog({
      tenantId,
      actorUserId: req.studioUser.id,
      actorPhone: req.studioUser.phone,
      actorRole: req.memberRole,
      action: touchingSecurity ? 'settings.security_update' : 'settings.brand_update',
      targetType: 'tenant',
      targetId: tenantId,
      diff: { fields: Object.keys(body).slice(0, 20) },
      traceId: req.requestId || '',
      ip: req.ip || '',
    });

    return ok(res, { tenant: formatStudioTenant(updated) });
  }));

  function fetchSkusByProductIds(db, productIds, memberRole) {
    if (!Array.isArray(productIds) || productIds.length === 0) return new Map();
    const placeholders = productIds.map(() => '?').join(',');
    const rows = db.prepare(`
      SELECT * FROM product_skus
      WHERE product_id IN (${placeholders}) AND status = 'active'
      ORDER BY retail_price_fen ASC, created_at ASC
    `).all(...productIds);

    const map = new Map();
    for (const r of rows) {
      if (!map.has(r.product_id)) map.set(r.product_id, []);
      const item = {
        id: r.id,
        skuCode: r.sku_code,
        specLabel: r.spec_label || r.sku_code,
        attrs: safeJsonParse(r.attrs_json, {}),
        lengthMm: Number(r.length_mm) || 0,
        widthMm: Number(r.width_mm) || 0,
        heightMm: Number(r.height_mm) || 0,
        retailPriceFen: Number(r.retail_price_fen) || 0,
        stockQty: Number(r.stock_qty) || 0,
        stockMode: r.stock_mode || 'in_stock',
        leadTimeDays: Number(r.lead_time_days) || 7,
        skuImage: r.sku_image || '',
      };
      if (memberRole !== 'guide') {
        item.wholesalePriceFen = Number(r.wholesale_price_fen) || 0;
        item.costPriceFen = Number(r.cost_price_fen) || 0;
      }
      map.get(r.product_id).push(item);
    }
    return map;
  }

  function syncProductSkusTx(tx, tenantId, productId, skusInput, memberRole) {
    if (!Array.isArray(skusInput)) return null;
    const existingRows = tx.prepare('SELECT * FROM product_skus WHERE tenant_id = ? AND product_id = ?').all(tenantId, productId);
    const existingById = new Map(existingRows.map((r) => [r.id, r]));

    tx.prepare('DELETE FROM product_skus WHERE tenant_id = ? AND product_id = ?').run(tenantId, productId);
    const now = new Date().toISOString();
    const cleanSkus = skusInput
      .filter((s) => s && typeof s === 'object' && String(s.specLabel || s.skuCode || '').trim())
      .slice(0, 30);

    const ins = tx.prepare(`
      INSERT INTO product_skus (
        id, tenant_id, product_id, sku_code, spec_label, attrs_json,
        length_mm, width_mm, height_mm,
        retail_price_fen, wholesale_price_fen, cost_price_fen,
        stock_qty, stock_mode, lead_time_days, sku_image, status, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?)
    `);

    const retailPrices = [];
    cleanSkus.forEach((s, idx) => {
      const prev = s.id ? existingById.get(s.id) : null;
      const skuId = (s.id && typeof s.id === 'string' && prev) ? s.id : newId('sku');
      const specLabel = String(s.specLabel || s.label || s.skuCode || `规格${idx + 1}`).trim().slice(0, 60);
      const skuCode = String(s.skuCode || `SKU-${idx + 1}`).trim().slice(0, 40);
      const retailFen = toFen(s.retailPriceFen, s.retailPriceYuan, '');
      const wholesaleFen = memberRole === 'guide'
        ? (Number(prev?.wholesale_price_fen) || 0)
        : toFen(s.wholesalePriceFen, s.wholesalePriceYuan, '');
      const costFen = memberRole === 'guide'
        ? (Number(prev?.cost_price_fen) || 0)
        : toFen(s.costPriceFen, s.costPriceYuan, '');
      const dims = s.lengthMm ? { lengthMm: Number(s.lengthMm) || 0, widthMm: Number(s.widthMm) || 0, heightMm: Number(s.heightMm) || 0 } : parseSizeTextToMm(specLabel);
      const lengthMm = Math.max(0, Math.round(Number(s.lengthMm) || dims.lengthMm || 0));
      const widthMm = Math.max(0, Math.round(Number(s.widthMm) || dims.widthMm || 0));
      const heightMm = Math.max(0, Math.round(Number(s.heightMm) || dims.heightMm || 0));
      const stockQty = Math.max(0, Math.round(Number(s.stockQty) || 0));
      const stockMode = ['in_stock', 'made_to_order', 'out_of_stock'].includes(s.stockMode) ? s.stockMode : 'in_stock';
      const leadTimeDays = Math.max(0, Math.min(180, Math.round(Number(s.leadTimeDays) || 7)));
      const attrs = (s.attrs && typeof s.attrs === 'object') ? s.attrs : {};
      const skuImage = (s.skuImage && isSafeImageUrl(s.skuImage, tenantId)) ? String(s.skuImage).trim() : '';

      ins.run(
        skuId, tenantId, productId, skuCode, specLabel, JSON.stringify(attrs),
        lengthMm, widthMm, heightMm,
        retailFen, wholesaleFen, costFen,
        stockQty, stockMode, leadTimeDays, skuImage, now
      );
      if (retailFen > 0) retailPrices.push(retailFen);
    });

    if (retailPrices.length > 0) {
      const minFen = Math.min(...retailPrices);
      const maxFen = Math.max(...retailPrices);
      tx.prepare(`
        UPDATE products
        SET min_retail_price_fen = ?,
            max_retail_price_fen = CASE WHEN ? > max_retail_price_fen THEN ? ELSE max_retail_price_fen END,
            display_price_text = CASE WHEN display_price_text = '' OR display_price_text = '到店询价' THEN ? ELSE display_price_text END,
            updated_at = ?
        WHERE id = ? AND tenant_id = ?
      `).run(minFen, maxFen, maxFen, formatFenToYuanText(minFen, { suffix: ' 起' }), now, productId, tenantId);
    }

    return cleanSkus.length;
  }

  // ---------- 8. Products CRUD & 3 模批量极速建库 ----------
  router.get('/products', wrapAsync(async (req, res) => {
    const db = getDb();
    const tenantId = req.tenant.id;
    const pricingPolicy = safeJsonParse(req.tenant.pricing_policy_json, {}) || {};
    const statusFilter = String(req.query.status || '').trim();
    const categoryFilter = String(req.query.category || '').trim();

    const ownWhere = ['tenant_id = ?'];
    const ownParams = [tenantId];
    if (VALID_PRODUCT_STATUSES.has(statusFilter)) {
      ownWhere.push('status = ?');
      ownParams.push(statusFilter);
    }
    if (VALID_CATEGORIES.has(categoryFilter)) {
      ownWhere.push('category_id = ?');
      ownParams.push(categoryFilter);
    }

    const ownRows = db.prepare(`
      SELECT * FROM products
      WHERE ${ownWhere.join(' AND ')}
      ORDER BY sort_order ASC, created_at DESC
    `).all(...ownParams);

    const ownSkuMap = fetchSkusByProductIds(db, ownRows.map((r) => r.id), req.memberRole);

    const ownProducts = ownRows.map((row) => stripGuideSensitivePrices({
      ...formatProductForViewer(row, {
        viewerRole: req.memberRole,
        tenantPricingPolicy: pricingPolicy,
      }),
      skus: ownSkuMap.get(row.id) || [],
      isSourced: false,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }, req.memberRole));

    const sourcedRows = db.prepare(`
      SELECT
        p.*,
        l.id AS _listingId,
        l.is_visible AS _isVisible,
        l.custom_name AS _customName,
        l.custom_retail_fen AS _customRetailFen,
        l.custom_price_text AS _customPriceText,
        l.sort_order AS _effectiveSort,
        l.updated_at AS _listingUpdatedAt,
        s.id AS _supplyLinkId,
        s.default_markup_ratio AS _markupRatio,
        s.price_rounding AS _priceRounding,
        s.ai_cost_payer AS _aiCostPayer,
        s.allowed_categories_json AS _allowedCategoriesJson,
        ft.name AS _factoryName
      FROM store_catalog_listings l
      JOIN tenant_supply_links s
        ON s.factory_tenant_id = l.factory_tenant_id
       AND s.retailer_tenant_id = l.retailer_tenant_id
       AND s.status = 'active'
      JOIN products p
        ON p.id = l.source_product_id
       AND p.status = 'on_sale'
       AND p.showroom_level = 'public'
      JOIN tenants ft ON ft.id = l.factory_tenant_id
      WHERE l.retailer_tenant_id = ?
      ORDER BY l.sort_order ASC, l.updated_at DESC
    `).all(tenantId);

    const sourcedProducts = sourcedRows
      .filter((r) => isCategoryAllowedByLink(r._allowedCategoriesJson, r.category_id))
      .filter((r) => (!categoryFilter || r.category_id === categoryFilter))
      .map((row) => stripGuideSensitivePrices({
        ...formatProductForViewer(row, {
          viewerRole: req.memberRole,
          tenantPricingPolicy: pricingPolicy,
          supplyLink: {
            id: row._supplyLinkId,
            default_markup_ratio: row._markupRatio,
            price_rounding: row._priceRounding,
            ai_cost_payer: row._aiCostPayer,
          },
          listing: {
            id: row._listingId,
            custom_name: row._customName,
            custom_retail_fen: row._customRetailFen,
            custom_price_text: row._customPriceText,
            sort_order: row._effectiveSort,
          },
        }),
        isSourced: true,
        isVisible: Boolean(row._isVisible),
        factoryName: row._factoryName,
        sourceName: row.name,
        customName: row._customName || '',
        customRetailFen: row._customRetailFen,
        updatedAt: row._listingUpdatedAt,
      }, req.memberRole));

    return ok(res, {
      ownProducts,
      sourcedProducts,
      products: [...ownProducts, ...sourcedProducts],
      total: ownProducts.length + sourcedProducts.length,
    });
  }));

  router.post('/products', requireStudioRoles(['owner', 'operator']), wrapAsync(async (req, res) => {
    const db = getDb();
    const tenantId = req.tenant.id;
    const body = req.body || {};

    if (!String(body.name || '').trim()) {
      return fail(res, 400, '请输入商品名称');
    }

    const explicitCover = String(body.coverImage || body.image || '').trim();
    if (explicitCover && !isSafeImageUrl(explicitCover, tenantId)) {
      return fail(res, 400, '商品主图地址不合法，仅允许站内图片、本租户上传图或安全公网 HTTPS 链接');
    }
    if (Array.isArray(body.gallery) && body.gallery.some((u) => !isSafeImageUrl(String(u || '').trim(), tenantId))) {
      return fail(res, 400, '商品相册图片地址不合法，仅允许站内图片、本租户上传图或安全公网 HTTPS 链接');
    }

    const rec = buildProductInsertRecord(tenantId, body, 'on_sale');
    withTransaction((tx) => {
      insertProductRow(tx, rec);
      if (Array.isArray(body.skus)) {
        syncProductSkusTx(tx, tenantId, rec.id, body.skus, req.memberRole);
      }
    }, db);

    const row = db.prepare('SELECT * FROM products WHERE id = ? AND tenant_id = ?').get(rec.id, tenantId);
    const skuMap = fetchSkusByProductIds(db, [rec.id], req.memberRole);
    const pricingPolicy = safeJsonParse(req.tenant.pricing_policy_json, {}) || {};
    invalidateTenantCache(req.tenant.slug, ['catalog', 'chat_faq']);
    writeAuditLog({
      tenantId,
      actorUserId: req.studioUser.id,
      actorPhone: req.studioUser.phone,
      actorRole: req.memberRole,
      action: 'product.create',
      targetType: 'product',
      targetId: rec.id,
      diff: { name: rec.name, categoryId: rec.categoryId },
      traceId: req.requestId || '',
      ip: req.ip || '',
    });
    return ok(res, {
      product: stripGuideSensitivePrices(
        {
          ...formatProductForViewer(row, { viewerRole: req.memberRole, tenantPricingPolicy: pricingPolicy }),
          skus: skuMap.get(rec.id) || [],
        },
        req.memberRole
      ),
    }, 201);
  }));

  router.patch('/products/:id', requireStudioRoles(['owner', 'operator']), wrapAsync(async (req, res) => {
    const db = getDb();
    const tenantId = req.tenant.id;
    const prodId = req.params.id;

    const existing = db.prepare('SELECT * FROM products WHERE id = ? AND tenant_id = ?').get(prodId, tenantId);
    if (!existing) {
      return fail(res, 404, '未找到该自有商品');
    }

    const body = req.body || {};
    const name = body.name !== undefined ? String(body.name).trim() || existing.name : existing.name;
    const subtitle = body.subtitle !== undefined ? String(body.subtitle).trim() : existing.subtitle;
    const categoryId = VALID_CATEGORIES.has(body.categoryId || body.category)
      ? (body.categoryId || body.category)
      : existing.category_id;

    const minRetailFen = (body.minRetailPriceFen !== undefined || body.minRetailPriceYuan !== undefined || body.retailPriceYuan !== undefined)
      ? toFen(body.minRetailPriceFen, body.minRetailPriceYuan ?? body.retailPriceYuan, '')
      : existing.min_retail_price_fen;
    const maxRetailFen = (body.maxRetailPriceFen !== undefined || body.maxRetailPriceYuan !== undefined)
      ? toFen(body.maxRetailPriceFen, body.maxRetailPriceYuan, '')
      : Math.max(minRetailFen, existing.max_retail_price_fen);
    const wholesaleFen = (req.memberRole !== 'guide' && (body.wholesalePriceFen !== undefined || body.wholesalePriceYuan !== undefined))
      ? toFen(body.wholesalePriceFen, body.wholesalePriceYuan, '')
      : existing.wholesale_price_fen;
    const costFen = (req.memberRole !== 'guide' && (body.costPriceFen !== undefined || body.costPriceYuan !== undefined))
      ? toFen(body.costPriceFen, body.costPriceYuan, '')
      : existing.cost_price_fen;

    const displayPriceText = body.displayPriceText !== undefined
      ? String(body.displayPriceText).trim()
      : (minRetailFen !== existing.min_retail_price_fen && minRetailFen > 0
          ? formatFenToYuanText(minRetailFen, { suffix: ' 起' })
          : existing.display_price_text);

    const sizeText = body.sizeText !== undefined ? String(body.sizeText).trim() : existing.size_text;
    const parsedDims = body.sizeText !== undefined ? parseSizeTextToMm(sizeText) : { lengthMm: 0, widthMm: 0, heightMm: 0 };
    const lengthMm = body.lengthMm !== undefined ? Math.max(0, Math.round(Number(body.lengthMm) || 0)) : (parsedDims.lengthMm || existing.length_mm);
    const widthMm = body.widthMm !== undefined ? Math.max(0, Math.round(Number(body.widthMm) || 0)) : (parsedDims.widthMm || existing.width_mm);
    const heightMm = body.heightMm !== undefined ? Math.max(0, Math.round(Number(body.heightMm) || 0)) : (parsedDims.heightMm || existing.height_mm);

    const description = body.description !== undefined ? String(body.description).trim() : existing.description;
    const highlights = body.highlights !== undefined
      ? (Array.isArray(body.highlights) ? body.highlights : String(body.highlights).split(/[\n;；]+/).map((s) => s.trim()).filter(Boolean))
      : safeJsonParse(existing.highlights_json, []);
    const styleTags = Array.isArray(body.styleTags) ? body.styleTags : safeJsonParse(existing.style_tags_json, []);
    const materialTags = Array.isArray(body.materialTags) ? body.materialTags : safeJsonParse(existing.material_tags_json, []);
    const sceneTags = Array.isArray(body.sceneTags) ? body.sceneTags : safeJsonParse(existing.scene_tags_json, []);
    const suitableFor = body.suitableFor !== undefined ? String(body.suitableFor).trim() : existing.suitable_for;
    const placementTip = body.placementTip !== undefined ? String(body.placementTip).trim() : existing.placement_tip;
    const coverImage = body.coverImage !== undefined ? String(body.coverImage).trim() : existing.cover_image;
    if (body.coverImage !== undefined && coverImage && !isSafeImageUrl(coverImage, tenantId)) {
      return fail(res, 400, '商品主图地址不合法，仅允许站内图片、本租户上传图或安全 HTTPS 图片链接');
    }
    if (Array.isArray(body.gallery) && body.gallery.some((u) => !isSafeImageUrl(String(u || '').trim(), tenantId))) {
      return fail(res, 400, '商品相册图片地址不合法，仅允许站内图片、本租户上传图或安全公网 HTTPS 链接');
    }
    const gallery = Array.isArray(body.gallery) ? body.gallery : safeJsonParse(existing.gallery_json, []);
    const craftProof = body.craftProof && typeof body.craftProof === 'object'
      ? { ...safeJsonParse(existing.craft_proof_json, {}), ...body.craftProof }
      : safeJsonParse(existing.craft_proof_json, {});
    const showroomLevel = VALID_SHOWROOM_LEVELS.has(body.showroomLevel) ? body.showroomLevel : existing.showroom_level;
    const status = VALID_PRODUCT_STATUSES.has(body.status) ? body.status : existing.status;
    const sortOrder = body.sortOrder !== undefined ? Math.round(Number(body.sortOrder) || 100) : existing.sort_order;

    const searchText = buildProductSearchText({
      name,
      subtitle,
      category_id: categoryId,
      size_text: sizeText,
      description,
      suitable_for: suitableFor,
      placement_tip: placementTip,
      highlights,
      styleTags,
      materialTags,
      sceneTags,
    });

    const now = new Date().toISOString();
    db.prepare(`
      UPDATE products
      SET category_id = ?, name = ?, subtitle = ?,
          style_tags_json = ?, material_tags_json = ?, scene_tags_json = ?,
          min_retail_price_fen = ?, max_retail_price_fen = ?, wholesale_price_fen = ?, cost_price_fen = ?,
          display_price_text = ?, length_mm = ?, width_mm = ?, height_mm = ?, size_text = ?,
          description = ?, highlights_json = ?, suitable_for = ?, placement_tip = ?,
          cover_image = ?, gallery_json = ?, craft_proof_json = ?, showroom_level = ?,
          status = ?, sort_order = ?, search_text = ?, updated_at = ?
      WHERE id = ? AND tenant_id = ?
    `).run(
      categoryId,
      name,
      subtitle,
      JSON.stringify(styleTags),
      JSON.stringify(materialTags),
      JSON.stringify(sceneTags),
      minRetailFen,
      maxRetailFen,
      wholesaleFen,
      costFen,
      displayPriceText,
      lengthMm,
      widthMm,
      heightMm,
      sizeText,
      description,
      JSON.stringify(highlights),
      suitableFor,
      placementTip,
      coverImage,
      JSON.stringify(gallery),
      JSON.stringify(craftProof),
      showroomLevel,
      status,
      sortOrder,
      searchText,
      now,
      prodId,
      tenantId
    );

    if (Array.isArray(body.skus)) {
      withTransaction((tx) => {
        syncProductSkusTx(tx, tenantId, prodId, body.skus, req.memberRole);
      }, db);
    }

    const updated = db.prepare('SELECT * FROM products WHERE id = ? AND tenant_id = ?').get(prodId, tenantId);
    const skuMap = fetchSkusByProductIds(db, [prodId], req.memberRole);
    const pricingPolicy = safeJsonParse(req.tenant.pricing_policy_json, {}) || {};
    invalidateTenantCache(req.tenant.slug, ['catalog', 'chat_faq']);
    writeAuditLog({
      tenantId,
      actorUserId: req.studioUser.id,
      actorPhone: req.studioUser.phone,
      actorRole: req.memberRole,
      action: 'product.update',
      targetType: 'product',
      targetId: prodId,
      diff: { fields: Object.keys(body).slice(0, 15) },
      traceId: req.requestId || '',
      ip: req.ip || '',
    });
    return ok(res, {
      product: stripGuideSensitivePrices({
        ...formatProductForViewer(updated, { viewerRole: req.memberRole, tenantPricingPolicy: pricingPolicy }),
        skus: skuMap.get(prodId) || [],
      }, req.memberRole),
    });
  }));

  // 独立多 SKU 规格矩阵保存接口
  router.put('/products/:id/skus', requireStudioRoles(['owner', 'operator']), wrapAsync(async (req, res) => {
    const db = getDb();
    const tenantId = req.tenant.id;
    const prodId = req.params.id;
    const existing = db.prepare('SELECT id FROM products WHERE id = ? AND tenant_id = ?').get(prodId, tenantId);
    if (!existing) return fail(res, 404, '未找到该自有商品');

    const skusInput = Array.isArray(req.body?.skus) ? req.body.skus : [];
    withTransaction((tx) => {
      syncProductSkusTx(tx, tenantId, prodId, skusInput, req.memberRole);
    }, db);

    invalidateTenantCache(req.tenant.slug, ['catalog', 'chat_faq']);
    const skuMap = fetchSkusByProductIds(db, [prodId], req.memberRole);
    return ok(res, { productId: prodId, skus: skuMap.get(prodId) || [] });
  }));

  // 单品一键「AI 棚拍重生」：自动抠除车间/杂乱展厅背景换成纯净影棚主图（保留原图进相册）
  router.post(
    '/products/:id/studio-reshoot',
    requireStudioRoles(['owner', 'operator']),
    maybeMultipart(uploadAny.any()),
    wrapAsync(async (req, res) => {
      const db = getDb();
      const tenantId = req.tenant.id;
      const prodId = req.params.id;
      const existing = db.prepare('SELECT * FROM products WHERE id = ? AND tenant_id = ?').get(prodId, tenantId);
      if (!existing) return fail(res, 404, '未找到该自有商品');

      const uploaded = Array.isArray(req.files) ? req.files[0] : req.file;
      let productBuffer = null;
      if (uploaded && Buffer.isBuffer(uploaded.buffer)) {
        const mime = String(uploaded.mimetype || '').toLowerCase().trim();
        if (!ALLOWED_IMAGE_MIMES.has(mime)) {
          return fail(res, 400, '棚拍原图仅支持 JPG/PNG/WebP/GIF 格式');
        }
        productBuffer = uploaded.buffer;
      } else if (req.body?.imageBase64) {
        const decoded = decodeBase64Image(req.body.imageBase64);
        if (!decoded) return fail(res, 400, '图片 Base64 格式无效');
        productBuffer = decoded.buffer;
      }

      const sceneStyle = String(req.body?.sceneStyle || 'warm_minimal').trim();
      const reshoot = await generateStudioReshootImage({
        tenantId,
        productBuffer,
        productUrl: existing.cover_image || '',
        productName: existing.name,
        sceneStyle,
        uploadsDir: UPLOADS_DIR,
      });

      const applyAsCover = req.body?.applyAsCover !== false && req.body?.applyAsCover !== 'false';
      const prevGallery = safeJsonParse(existing.gallery_json, []);
      const nextGallery = [
        reshoot.imageUrl,
        ...(existing.cover_image ? [existing.cover_image] : []),
        ...prevGallery.filter((u) => u && u !== reshoot.imageUrl && u !== existing.cover_image),
      ].slice(0, 12);

      if (applyAsCover) {
        db.prepare(`
          UPDATE products
          SET cover_image = ?, gallery_json = ?, updated_at = ?
          WHERE id = ? AND tenant_id = ?
        `).run(reshoot.imageUrl, JSON.stringify(nextGallery), new Date().toISOString(), prodId, tenantId);
      }

      return ok(res, {
        productId: prodId,
        originalCoverImage: existing.cover_image,
        coverImage: applyAsCover ? reshoot.imageUrl : existing.cover_image,
        reshootImageUrl: reshoot.imageUrl,
        gallery: nextGallery,
        ...reshoot,
      });
    })
  );

  router.delete('/products/:id', requireStudioRoles(['owner', 'operator']), wrapAsync(async (req, res) => {
    const db = getDb();
    const resDel = db.prepare('DELETE FROM products WHERE id = ? AND tenant_id = ?').run(req.params.id, req.tenant.id);
    if (resDel.changes === 0) {
      return fail(res, 404, '未找到该商品');
    }
    invalidateTenantCache(req.tenant.slug, ['catalog', 'chat_faq']);
    writeAuditLog({
      tenantId: req.tenant.id,
      actorUserId: req.studioUser.id,
      actorPhone: req.studioUser.phone,
      actorRole: req.memberRole,
      action: 'product.delete',
      targetType: 'product',
      targetId: req.params.id,
      traceId: req.requestId || '',
      ip: req.ip || '',
    });
    return ok(res, { deleted: true, id: req.params.id });
  }));

  router.post(
    '/products/:id/image',
    requireStudioRoles(['owner', 'operator']),
    maybeMultipart(uploadAny.any()),
    wrapAsync(async (req, res) => {
      const db = getDb();
      const tenantId = req.tenant.id;
      const prodId = req.params.id;
      const existing = db.prepare('SELECT * FROM products WHERE id = ? AND tenant_id = ?').get(prodId, tenantId);
      if (!existing) {
        return fail(res, 404, '未找到该商品');
      }

      const uploaded = Array.isArray(req.files) ? req.files[0] : req.file;
      let newImageUrl = '';

      if (uploaded && Buffer.isBuffer(uploaded.buffer)) {
        const uploadedMime = String(uploaded.mimetype || '').toLowerCase().trim();
        if (!ALLOWED_IMAGE_MIMES.has(uploadedMime)) {
          return fail(res, 400, '商品主图仅支持上传 JPG/PNG/WebP/GIF 格式的图片文件');
        }
        newImageUrl = await saveProductImageBuffer(UPLOADS_DIR, tenantId, uploaded.buffer, uploadedMime);
      } else if (req.body?.imageBase64) {
        const decoded = decodeBase64Image(req.body.imageBase64);
        if (!decoded) return fail(res, 400, '图片 Base64 格式无效');
        newImageUrl = await saveProductImageBuffer(UPLOADS_DIR, tenantId, decoded.buffer, decoded.mime);
      } else if (req.body?.imageUrl) {
        const candidateUrl = String(req.body.imageUrl).trim();
        if (!isSafeImageUrl(candidateUrl, tenantId)) {
          return fail(res, 400, '图片地址不合法，仅允许站内图片、本租户上传图或安全公网 HTTPS 链接');
        }
        newImageUrl = candidateUrl;
      } else {
        return fail(res, 400, '请上传图片文件或提供图片地址');
      }

      const prevGallery = safeJsonParse(existing.gallery_json, []);
      const nextGallery = [newImageUrl, ...prevGallery.filter((u) => u && u !== newImageUrl)].slice(0, 12);
      const now = new Date().toISOString();

      db.prepare(`
        UPDATE products
        SET cover_image = ?, gallery_json = ?, updated_at = ?
        WHERE id = ? AND tenant_id = ?
      `).run(newImageUrl, JSON.stringify(nextGallery), now, prodId, tenantId);

      invalidateTenantCache(req.tenant.slug, ['catalog', 'chat_faq']);
      return ok(res, { productId: prodId, coverImage: newImageUrl, gallery: nextGallery });
    })
  );

  // 3 模极速批量建库：photos / wechat_forward / catalog_import
  router.post(
    '/products/batch-ingest',
    requireStudioRoles(['owner', 'operator']),
    maybeMultipart(uploadAny.any()),
    wrapAsync(async (req, res) => {
      const db = getDb();
      const tenantId = req.tenant.id;
      const body = req.body || {};
      const files = Array.isArray(req.files) ? req.files : [];

      const mode = ['photos', 'wechat_forward', 'catalog_import'].includes(body.mode)
        ? body.mode
        : (files.some((f) => /^image\//.test(f.mimetype || '')) ? 'photos' : (body.rawText || body.text ? 'wechat_forward' : 'catalog_import'));
      const targetStatus = (body.targetStatus === 'on_sale' || body.status === 'on_sale') ? 'on_sale' : 'draft';

      let parsedItems = [];

      if (mode === 'photos') {
        const imageFiles = files.filter((f) => ALLOWED_IMAGE_MIMES.has(String(f.mimetype || '').toLowerCase().trim()));
        const photoUrls = Array.isArray(body.photoUrls) ? body.photoUrls : [];
        if (imageFiles.length === 0 && photoUrls.length === 0) {
          return fail(res, 400, '请至少上传 1 张商品实拍图');
        }

        const wantReshoot = body.studioBeautify === true || body.studioBeautify === 'true' || body.studioBeautify === '1';
        const sceneStyle = String(body.sceneStyle || 'warm_minimal').trim();

        for (let i = 0; i < imageFiles.length; i += 1) {
          const f = imageFiles[i];
          const rawUrl = await saveProductImageBuffer(UPLOADS_DIR, tenantId, f.buffer, f.mimetype);
          const rawName = path.basename(f.originalname || `新款实拍_${i + 1}`, path.extname(f.originalname || ''))
            .replace(/[_-]+/g, ' ')
            .trim();
          const name = rawName && !/^(img|dsc|mmexport|wx_camera|photo)/i.test(rawName)
            ? rawName.slice(0, 40)
            : `${req.tenant.name.slice(0, 6)}新品实拍 #${i + 1}`;
          const categoryId = VALID_CATEGORIES.has(body.categoryId) ? body.categoryId : inferCategoryFromText(name);

          let coverUrl = rawUrl;
          let gallery = [rawUrl];
          let reshootNote = '';
          if (wantReshoot) {
            try {
              const reshoot = await generateStudioReshootImage({
                tenantId,
                productBuffer: f.buffer,
                productName: name,
                sceneStyle,
                uploadsDir: UPLOADS_DIR,
              });
              coverUrl = reshoot.imageUrl;
              gallery = [reshoot.imageUrl, rawUrl];
              reshootNote = reshoot.resultGrade === 'ai_reshoot' ? 'AI 棚拍重绘主图' : '影棚柔光增强主图';
            } catch {
              // 棚拍异常时降级保留原始实拍图
            }
          }

          parsedItems.push({
            name,
            subtitle: reshootNote ? `${reshootNote} · 建议补充零售价与尺寸` : '多图拍图极速建库草稿，建议补充零售价与尺寸',
            categoryId,
            minRetailPriceYuan: body.defaultPriceYuan || 0,
            coverImage: coverUrl,
            gallery,
            highlights: reshootNote
              ? [reshootNote, '保留车间实拍原图可查', '支持 AI 实景客厅试摆']
              : ['实体工厂/门店实拍原图', '支持 AI 实景客厅试摆'],
          });
        }

        for (let i = 0; i < photoUrls.length; i += 1) {
          const url = String(photoUrls[i] || '').trim();
          if (!url) continue;
          if (!isSafeImageUrl(url, tenantId)) {
            return fail(res, 400, `第 ${i + 1} 张图片地址不合法，仅允许站内图片、本租户上传图或安全公网 HTTPS 链接`);
          }
          const name = `${req.tenant.name.slice(0, 6)}新品 #${imageFiles.length + i + 1}`;
          parsedItems.push({
            name,
            subtitle: '多图建库草稿',
            categoryId: VALID_CATEGORIES.has(body.categoryId) ? body.categoryId : 'sofa',
            minRetailPriceYuan: body.defaultPriceYuan || 0,
            coverImage: url,
            gallery: [url],
          });
        }
      } else if (mode === 'wechat_forward') {
        const rawText = String(body.rawText || body.text || '').trim();
        if (!rawText) {
          return fail(res, 400, '请粘贴微信合并转发或朋友圈商品图文内容');
        }
        parsedItems = parseWechatForwardText(rawText);
        if (parsedItems.length === 0) {
          return fail(res, 400, '未能从转发内容中解析出商品条目，请检查换行与文本格式');
        }

        // 若同时附带上传了图片，按顺序绑定给解析出的草稿
        const imageFiles = files.filter((f) => ALLOWED_IMAGE_MIMES.has(String(f.mimetype || '').toLowerCase().trim()));
        for (let i = 0; i < Math.min(imageFiles.length, parsedItems.length); i += 1) {
          const url = await saveProductImageBuffer(UPLOADS_DIR, tenantId, imageFiles[i].buffer, imageFiles[i].mimetype);
          parsedItems[i].coverImage = url;
          parsedItems[i].gallery = [url];
        }
      } else {
        // catalog_import: 支持 JSON items / csvText / 上传 .csv 或 .json 文件
        let itemsSource = body.items;
        if (typeof itemsSource === 'string') {
          itemsSource = safeJsonParse(itemsSource, null);
        }

        if (Array.isArray(itemsSource) && itemsSource.length > 0) {
          parsedItems = itemsSource.filter((it) => it && typeof it === 'object' && it.name);
        } else if (body.csvText) {
          parsedItems = parseCsvText(body.csvText);
        } else if (files.length > 0) {
          const fileText = files[0].buffer.toString('utf8');
          const maybeJson = safeJsonParse(fileText, null);
          if (Array.isArray(maybeJson)) {
            parsedItems = maybeJson.filter((it) => it && typeof it === 'object' && it.name);
          } else if (maybeJson && Array.isArray(maybeJson.products)) {
            parsedItems = maybeJson.products.filter((it) => it && typeof it === 'object' && it.name);
          } else {
            parsedItems = parseCsvText(fileText);
          }
        }

        if (parsedItems.length === 0) {
          return fail(res, 400, '未解析到可导入的商品数据，请提供有效的 items JSON 数组或 CSV 表格内容');
        }
      }

      const capped = parsedItems.slice(0, 100);
      const createdIds = [];
      withTransaction((tx) => {
        for (const item of capped) {
          const rec = buildProductInsertRecord(tenantId, item, targetStatus);
          insertProductRow(tx, rec);
          createdIds.push(rec.id);
        }
      }, db);

      const pricingPolicy = safeJsonParse(req.tenant.pricing_policy_json, {}) || {};
      const placeholders = createdIds.map(() => '?').join(', ');
      const insertedRows = createdIds.length > 0
        ? db.prepare(`SELECT * FROM products WHERE tenant_id = ? AND id IN (${placeholders})`).all(tenantId, ...createdIds)
        : [];

      const products = insertedRows.map((row) =>
        formatProductForViewer(row, { viewerRole: req.memberRole, tenantPricingPolicy: pricingPolicy })
      );

      return ok(res, {
        mode,
        targetStatus,
        importedCount: products.length,
        products,
      }, 201);
    })
  );

  // ---------- 9. AI 形象工坊 Avatars ----------
  router.get('/avatars/presets', wrapAsync(async (req, res) => {
    const avgPriceYuan = req.query.avgPriceYuan !== undefined ? Number(req.query.avgPriceYuan) : 6000;
    const categoryHint = String(req.query.categoryHint || req.tenant.slogan || req.tenant.industry_belt || '');
    return ok(res, {
      templates: AVATAR_TEMPLATES,
      voicePresets: VOICE_PRESETS,
      recommendation: recommendTemplateByPrice(avgPriceYuan, categoryHint),
    });
  }));

  router.get('/avatars', wrapAsync(async (req, res) => {
    const db = getDb();
    const rows = db.prepare(`
      SELECT * FROM avatars
      WHERE tenant_id = ? AND status != 'archived'
      ORDER BY is_default DESC, created_at ASC
    `).all(req.tenant.id);

    return ok(res, { avatars: rows.map(formatStudioAvatar) });
  }));

  router.post('/avatars/generate', requireStudioRoles(['owner', 'operator']), wrapAsync(async (req, res) => {
    const body = req.body || {};
    const db = getDb();
    const pricingPolicy = safeJsonParse(req.tenant.pricing_policy_json, {}) || {};

    // 合规校验：生物特征（声音克隆 / 真人肖像）支持绑定已有授权留痕或一步内联留痕落库
    let consentIdToLink = String(body.biometricConsentId || '').trim();
    const usesBiometric = Boolean(body.clonedVoiceSample || body.customPhotoBase64 || body.styleTrack === 'editorial_portrait' && body.customPhotoBase64);
    if (body.strictBiometricConsent === true && usesBiometric && !consentIdToLink && !body.biometricConsent) {
      return fail(res, 400, '使用真人肖像或老板声音克隆前，必须先完成本人 10 秒生物特征授权留痕');
    }
    if (consentIdToLink) {
      const hit = db.prepare('SELECT id, status FROM biometric_consents WHERE id = ? AND tenant_id = ?').get(consentIdToLink, req.tenant.id);
      if (!hit || hit.status !== 'active') {
        return fail(res, 400, '生物特征授权记录无效或已撤回，请重新签署本人授权');
      }
    } else if (body.biometricConsent && typeof body.biometricConsent === 'object') {
      const bc = body.biometricConsent;
      const subjectName = String(bc.subjectName || '').trim();
      if (!subjectName) return fail(res, 400, '生物特征授权须填写被授权人真实姓名');
      const consentType = ['voice_clone', 'portrait_likeness', 'both'].includes(bc.consentType) ? bc.consentType : 'both';
      const nowIso = new Date().toISOString();
      const declaration = String(bc.declarationText || '本人确认授权本展厅将本人声纹/肖像用于品牌AI导购展示，随时可撤回').trim();
      const proofHash = crypto.createHash('sha256')
        .update(`${req.tenant.id}|${subjectName}|${bc.subjectPhone || ''}|${consentType}|${declaration}|${nowIso}`)
        .digest('hex');
      consentIdToLink = newId('bioc');
      db.prepare(`
        INSERT INTO biometric_consents (
          id, tenant_id, avatar_id, subject_name, subject_phone, consent_type, proof_hash, status, consented_at
        ) VALUES (?, ?, NULL, ?, ?, ?, ?, 'active', ?)
      `).run(consentIdToLink, req.tenant.id, subjectName.slice(0, 60), String(bc.subjectPhone || '').slice(0, 20), consentType, proofHash, nowIso);
    }

    const bundle = await generateAvatarBundle({
      tenantId: req.tenant.id,
      name: body.name,
      roleTitle: body.roleTitle || '',
      roleType: body.roleType || 'retail_guide',
      styleTrack: body.styleTrack || 'friendly',
      seedColor: body.seedColor || '',
      slogan: body.slogan || req.tenant.slogan || '',
      sellingPoints: body.sellingPoints || [],
      priceMode: body.priceMode || pricingPolicy.mode || 'public_retail',
      forbidRules: body.forbidRules || [],
      dialect: body.dialect || 'mandarin',
      voiceId: body.voiceId || '',
      customPhotoBase64: body.customPhotoBase64 || '',
      boundCategories: body.boundCategories || ['sofa', 'bed', 'cabinet', 'table'],
      setAsDefault: Boolean(body.setAsDefault || body.makeDefault || body.isDefault),
    });

    if (body.clonedVoiceSample) {
      db.prepare('UPDATE avatars SET cloned_voice_sample = ?, updated_at = ? WHERE id = ? AND tenant_id = ?')
        .run(String(body.clonedVoiceSample).trim().slice(0, 120), new Date().toISOString(), bundle.id, req.tenant.id);
      bundle.clonedVoiceSample = String(body.clonedVoiceSample).trim().slice(0, 120);
    }

    if (consentIdToLink) {
      db.prepare('UPDATE biometric_consents SET avatar_id = ? WHERE id = ? AND tenant_id = ?')
        .run(bundle.id, consentIdToLink, req.tenant.id);
    }

    return ok(res, {
      avatar: bundle,
      biometricConsentId: consentIdToLink || null,
      storePreviewUrl: `/s/${req.tenant.slug}?avatar=${encodeURIComponent(bundle.id)}`,
    }, 201);
  }));

  // 声音克隆 / 真人肖像本人 10 秒授权留痕（biometric_consents）
  router.get('/compliance/biometric-consents', wrapAsync(async (req, res) => {
    const db = getDb();
    const rows = db.prepare(`
      SELECT bc.*, a.name AS avatar_name
      FROM biometric_consents bc
      LEFT JOIN avatars a ON a.id = bc.avatar_id
      WHERE bc.tenant_id = ?
      ORDER BY bc.consented_at DESC
      LIMIT 50
    `).all(req.tenant.id);

    return ok(res, {
      consents: rows.map((r) => ({
        id: r.id,
        tenantId: r.tenant_id,
        avatarId: r.avatar_id,
        avatarName: r.avatar_name || '',
        subjectName: r.subject_name,
        subjectPhoneMasked: maskPhone(r.subject_phone),
        consentType: r.consent_type,
        proofHash: r.proof_hash,
        status: r.status,
        consentedAt: r.consented_at,
        revokedAt: r.revoked_at,
      })),
    });
  }));

  router.post('/compliance/biometric-consents', requireStudioRoles(['owner', 'operator']), wrapAsync(async (req, res) => {
    const db = getDb();
    const body = req.body || {};
    const subjectName = String(body.subjectName || '').trim();
    const subjectPhone = String(body.subjectPhone || '').trim();
    const consentType = ['voice_clone', 'portrait_likeness', 'both'].includes(body.consentType) ? body.consentType : 'both';
    const declarationText = String(body.declarationText || '').trim();
    const avatarId = String(body.avatarId || '').trim() || null;

    if (!subjectName) {
      return fail(res, 400, '请填写本人真实姓名（肖像/声纹权利人）');
    }
    if (subjectPhone && !isValidChinaPhone(subjectPhone)) {
      return fail(res, 400, '授权人手机号格式不正确');
    }
    if (declarationText.length < 8) {
      return fail(res, 400, '请确认完整的 10 秒本人授权声明文案');
    }
    if (avatarId) {
      const av = db.prepare('SELECT id FROM avatars WHERE id = ? AND tenant_id = ?').get(avatarId, req.tenant.id);
      if (!av) return fail(res, 404, '关联的 AI 形象不存在');
    }

    const id = newId('bioc');
    const consentedAt = new Date().toISOString();
    const proofHash = crypto.createHash('sha256')
      .update(`${req.tenant.id}|${subjectName}|${subjectPhone}|${consentType}|${declarationText}|${consentedAt}|${req.headers['user-agent'] || ''}`)
      .digest('hex');

    db.prepare(`
      INSERT INTO biometric_consents (
        id, tenant_id, avatar_id, subject_name, subject_phone, consent_type, proof_hash, status, consented_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?)
    `).run(id, req.tenant.id, avatarId, subjectName.slice(0, 60), subjectPhone, consentType, proofHash, consentedAt);

    return ok(res, {
      consent: {
        id,
        tenantId: req.tenant.id,
        avatarId,
        subjectName: subjectName.slice(0, 60),
        subjectPhoneMasked: maskPhone(subjectPhone),
        consentType,
        proofHash,
        status: 'active',
        consentedAt,
      },
    }, 201);
  }));

  router.post('/compliance/biometric-consents/:id/revoke', requireStudioRoles(['owner', 'operator']), wrapAsync(async (req, res) => {
    const db = getDb();
    const consentId = req.params.id;
    const row = db.prepare('SELECT * FROM biometric_consents WHERE id = ? AND tenant_id = ?').get(consentId, req.tenant.id);
    if (!row) return fail(res, 404, '未找到该授权记录');

    const now = new Date().toISOString();
    withTransaction((tx) => {
      tx.prepare("UPDATE biometric_consents SET status = 'revoked', revoked_at = ? WHERE id = ? AND tenant_id = ?")
        .run(now, consentId, req.tenant.id);
      if (row.avatar_id) {
        tx.prepare("UPDATE avatars SET cloned_voice_sample = '', updated_at = ? WHERE id = ? AND tenant_id = ?")
          .run(now, row.avatar_id, req.tenant.id);
      }
    }, db);

    return ok(res, { id: consentId, status: 'revoked', revokedAt: now });
  }));

  router.patch('/avatars/:id', requireStudioRoles(['owner', 'operator']), wrapAsync(async (req, res) => {
    const db = getDb();
    const tenantId = req.tenant.id;
    const avatarId = req.params.id;
    const existing = db.prepare('SELECT * FROM avatars WHERE id = ? AND tenant_id = ?').get(avatarId, tenantId);
    if (!existing) {
      return fail(res, 404, '未找到该 AI 形象');
    }

    const body = req.body || {};
    const now = new Date().toISOString();
    const name = body.name !== undefined ? String(body.name).trim() || existing.name : existing.name;
    const roleTitle = body.roleTitle !== undefined ? String(body.roleTitle).trim() : existing.role_title;
    const roleType = ['retail_guide', 'b2b_manager', 'after_sales'].includes(body.roleType) ? body.roleType : existing.role_type;
    const status = ['draft', 'active', 'archived'].includes(body.status) ? body.status : existing.status;
    const greetingText = body.greetingText !== undefined ? String(body.greetingText).trim() : existing.greeting_text;
    const personaPrompt = body.personaPrompt !== undefined ? String(body.personaPrompt).trim() : existing.persona_prompt;
    const quickQuestionsJson = Array.isArray(body.quickQuestions)
      ? JSON.stringify(body.quickQuestions)
      : existing.quick_questions_json;
    const forbidRulesJson = Array.isArray(body.forbidRules)
      ? JSON.stringify(body.forbidRules)
      : existing.forbid_rules_json;
    const boundCategoriesJson = Array.isArray(body.boundCategories)
      ? JSON.stringify(body.boundCategories)
      : existing.bound_categories_json;
    const voiceId = body.voiceId !== undefined ? String(body.voiceId).trim() : existing.voice_id;
    const dialect = body.dialect !== undefined ? String(body.dialect).trim() : existing.dialect;
    const speechRate = body.speechRate !== undefined ? Math.min(1.5, Math.max(0.6, Number(body.speechRate) || 1.0)) : existing.speech_rate;
    const setDefault = body.isDefault === true || body.setAsDefault === true;

    withTransaction((tx) => {
      if (setDefault) {
        tx.prepare('UPDATE avatars SET is_default = 0, updated_at = ? WHERE tenant_id = ? AND is_default = 1').run(now, tenantId);
      }
      tx.prepare(`
        UPDATE avatars
        SET name = ?, role_title = ?, role_type = ?, status = ?,
            is_default = ?, bound_categories_json = ?, persona_prompt = ?,
            greeting_text = ?, quick_questions_json = ?, forbid_rules_json = ?,
            voice_id = ?, dialect = ?, speech_rate = ?, updated_at = ?
        WHERE id = ? AND tenant_id = ?
      `).run(
        name,
        roleTitle,
        roleType,
        status,
        setDefault ? 1 : existing.is_default,
        boundCategoriesJson,
        personaPrompt,
        greetingText,
        quickQuestionsJson,
        forbidRulesJson,
        voiceId,
        dialect,
        speechRate,
        now,
        avatarId,
        tenantId
      );
    }, db);

    const updated = db.prepare('SELECT * FROM avatars WHERE id = ? AND tenant_id = ?').get(avatarId, tenantId);
    return ok(res, { avatar: formatStudioAvatar(updated) });
  }));

  router.delete('/avatars/:id', requireStudioRoles(['owner', 'operator']), wrapAsync(async (req, res) => {
    const db = getDb();
    const tenantId = req.tenant.id;
    const avatarId = req.params.id;
    const existing = db.prepare('SELECT * FROM avatars WHERE id = ? AND tenant_id = ?').get(avatarId, tenantId);
    if (!existing) {
      return fail(res, 404, '未找到该 AI 形象');
    }

    const others = db.prepare('SELECT id FROM avatars WHERE tenant_id = ? AND id != ? AND status = \'active\' ORDER BY created_at ASC').all(tenantId, avatarId);
    if (others.length === 0) {
      return fail(res, 400, '至少需保留 1 个在线的品牌 AI 形象');
    }

    const now = new Date().toISOString();
    withTransaction((tx) => {
      tx.prepare('DELETE FROM avatars WHERE id = ? AND tenant_id = ?').run(avatarId, tenantId);
      if (existing.is_default) {
        tx.prepare('UPDATE avatars SET is_default = 1, updated_at = ? WHERE id = ? AND tenant_id = ?').run(now, others[0].id, tenantId);
      }
    }, db);

    return ok(res, { deleted: true, id: avatarId });
  }));

  // ---------- 10. 商机与线索管理 Leads（含 10 分钟公海回收、导购离职交接与每日 08:30 经营早报） ----------
  function formatLeadWithPool(row) {
    const base = formatLeadRow(row);
    const assignedUserId = row.assigned_user_id || null;
    const isClosed = row.status === 'won' || row.status === 'lost';
    const poolState = isClosed ? 'closed' : (assignedUserId ? 'claimed' : 'pool');
    return {
      ...base,
      assignedUserId,
      assignedUserName: row.assigned_user_name || '',
      claimedAt: row.claimed_at || null,
      firstContactedAt: row.first_contacted_at || null,
      reclaimedCount: Number(row.reclaimed_count || 0),
      poolState,
    };
  }

  router.get('/leads', wrapAsync(async (req, res) => {
    const db = getDb();
    const tenantId = req.tenant.id;
    const statusFilter = String(req.query.status || '').trim();
    const typeFilter = String(req.query.leadType || '').trim();
    const poolFilter = String(req.query.pool || '').trim();
    const limit = Math.min(Math.max(1, parseInt(req.query.limit || '50', 10) || 50), 200);

    const where = ['l.tenant_id = ?'];
    const params = [tenantId];
    if (VALID_LEAD_STATUSES.has(statusFilter)) {
      where.push('l.status = ?');
      params.push(statusFilter);
    }
    if (typeFilter) {
      where.push('l.lead_type = ?');
      params.push(typeFilter);
    }
    if (poolFilter === 'unassigned' || poolFilter === 'pool') {
      where.push("l.assigned_user_id IS NULL AND l.status NOT IN ('won', 'lost')");
    } else if (poolFilter === 'mine') {
      where.push('l.assigned_user_id = ?');
      params.push(req.studioUser.id);
    }

    const rows = db.prepare(`
      SELECT l.*, COALESCE(NULLIF(u.nickname, ''), u.phone, '') AS assigned_user_name
      FROM leads_appointments l
      LEFT JOIN users u ON u.id = l.assigned_user_id
      WHERE ${where.join(' AND ')}
      ORDER BY l.created_at DESC
      LIMIT ?
    `).all(...params, limit);

    const statRows = db.prepare(`
      SELECT status, COUNT(*) AS cnt
      FROM leads_appointments
      WHERE tenant_id = ?
      GROUP BY status
    `).all(tenantId);

    const poolCntRow = db.prepare(`
      SELECT COUNT(*) AS cnt
      FROM leads_appointments
      WHERE tenant_id = ? AND assigned_user_id IS NULL AND status NOT IN ('won', 'lost')
    `).get(tenantId);

    const stats = { new: 0, contacted: 0, visited: 0, won: 0, lost: 0, total: 0, publicPool: Number(poolCntRow?.cnt || 0) };
    for (const s of statRows) {
      if (stats[s.status] !== undefined) stats[s.status] = Number(s.cnt) || 0;
      stats.total += Number(s.cnt) || 0;
    }

    return ok(res, { leads: rows.map(formatLeadWithPool), stats });
  }));

  router.patch('/leads/:id', wrapAsync(async (req, res) => {
    const db = getDb();
    const tenantId = req.tenant.id;
    const leadId = req.params.id;
    const existing = db.prepare('SELECT * FROM leads_appointments WHERE id = ? AND tenant_id = ?').get(leadId, tenantId);
    if (!existing) {
      return fail(res, 404, '未找到该线索记录');
    }

    const body = req.body || {};
    const status = VALID_LEAD_STATUSES.has(body.status) ? body.status : existing.status;
    const note = body.note !== undefined ? String(body.note).trim() : existing.note;
    const now = new Date().toISOString();
    const firstContactedAt = existing.first_contacted_at
      || (['contacted', 'visited', 'won'].includes(status) ? now : null);
    const assignedUserId = existing.assigned_user_id
      || (['contacted', 'visited', 'won'].includes(status) ? req.studioUser.id : null);
    const claimedAt = existing.claimed_at || (assignedUserId ? now : null);

    db.prepare(`
      UPDATE leads_appointments
      SET status = ?, note = ?, assigned_user_id = ?, claimed_at = ?, first_contacted_at = ?, updated_at = ?
      WHERE id = ? AND tenant_id = ?
    `).run(status, note, assignedUserId, claimedAt, firstContactedAt, now, leadId, tenantId);

    const updated = db.prepare(`
      SELECT l.*, COALESCE(NULLIF(u.nickname, ''), u.phone, '') AS assigned_user_name
      FROM leads_appointments l
      LEFT JOIN users u ON u.id = l.assigned_user_id
      WHERE l.id = ? AND l.tenant_id = ?
    `).get(leadId, tenantId);
    return ok(res, { lead: formatLeadWithPool(updated) });
  }));

  // 抢单认领公海线索（支持老板指派 assigneeUserId）
  router.post('/leads/:id/claim', wrapAsync(async (req, res) => {
    const requestedAssignee = String(req.body?.assigneeUserId || '').trim();
    const canAssignOthers = req.memberRole === 'owner' || req.memberRole === 'operator';
    const targetUserId = (requestedAssignee && canAssignOthers) ? requestedAssignee : req.studioUser.id;
    const forceAssign = Boolean(req.body?.force && canAssignOthers);
    const result = claimLead({
      tenantId: req.tenant.id,
      leadId: req.params.id,
      userId: targetUserId,
      forceAssign,
    });
    return ok(res, result);
  }));

  // 手动巡检触发 10 分钟试摆线索超时回收至公海
  router.post('/leads/pool/reclaim', requireStudioRoles(['owner', 'operator']), wrapAsync(async (req, res) => {
    const timeoutMinutes = req.body?.timeoutMinutes !== undefined
      ? Math.max(0, Math.min(1440, Number(req.body.timeoutMinutes)))
      : 10;
    const result = reclaimStaleLeads({
      tenantId: req.tenant.id,
      timeoutMinutes,
    });
    return ok(res, result);
  }));

  // 老板每日 08:30 微信经营早报（预览、历史与一键立即推送）
  router.get('/briefing/daily', wrapAsync(async (req, res) => {
    const briefing = buildDailyBriefing(req.tenant.id);
    const recentDispatches = listRecentBriefings(req.tenant.id, 7);
    return ok(res, { briefing, recentDispatches });
  }));

  router.post('/briefing/daily/send', requireStudioRoles(['owner', 'operator']), wrapAsync(async (req, res) => {
    const force = req.body?.force !== false;
    const result = await dispatchDailyBriefing(req.tenant.id, { force });
    return ok(res, result);
  }));

  // 门店团队管理与导购离职一键资产交接
  router.get('/staff', wrapAsync(async (req, res) => {
    const staff = listTenantStaff(req.tenant.id);
    const handovers = listHandoverLogs(req.tenant.id, 20);
    return ok(res, { staff, handovers });
  }));

  router.post('/staff', requireStudioRoles(['owner']), wrapAsync(async (req, res) => {
    const db = getDb();
    const body = req.body || {};
    const phone = String(body.phone || '').trim();
    const nickname = String(body.nickname || '').trim();
    const password = String(body.password || '123456').trim();
    const role = ['guide', 'operator'].includes(body.role) ? body.role : 'guide';

    if (!isValidChinaPhone(phone)) {
      return fail(res, 400, '请填写有效的 11 位导购手机号');
    }
    if (password.length < 6) {
      return fail(res, 400, '初始密码至少 6 位');
    }

    const now = new Date().toISOString();
    const created = withTransaction((tx) => {
      let user = tx.prepare('SELECT * FROM users WHERE phone = ?').get(phone);
      if (!user) {
        const uid = newId('usr');
        tx.prepare(`
          INSERT INTO users (id, phone, password_hash, nickname, avatar_url, is_platform_admin, status, created_at)
          VALUES (?, ?, ?, ?, '', 0, 'active', ?)
        `).run(uid, phone, hashPassword(password), nickname || `导购${phone.slice(-4)}`, now);
        user = tx.prepare('SELECT * FROM users WHERE id = ?').get(uid);
      }
      const existedMember = tx.prepare('SELECT * FROM tenant_members WHERE tenant_id = ? AND user_id = ?').get(req.tenant.id, user.id);
      if (existedMember) {
        tx.prepare("UPDATE tenant_members SET role = ?, status = 'active' WHERE id = ?").run(role, existedMember.id);
      } else {
        tx.prepare(`
          INSERT INTO tenant_members (id, tenant_id, user_id, role, dealer_tier, dealer_company, status, created_at)
          VALUES (?, ?, ?, ?, '', '', 'active', ?)
        `).run(newId('mem'), req.tenant.id, user.id, role, now);
      }
      return { userId: user.id, phone: user.phone, nickname: user.nickname || nickname, role, status: 'active' };
    }, db);

    writeAuditLog({
      tenantId: req.tenant.id,
      actorUserId: req.studioUser.id,
      actorPhone: req.studioUser.phone,
      actorRole: req.memberRole,
      action: 'staff.upsert',
      targetType: 'user',
      targetId: created.userId,
      diff: { role: created.role, phoneMasked: maskPhone(created.phone) },
      traceId: req.requestId || '',
      ip: req.ip || '',
    });

    return ok(res, { member: created }, 201);
  }));

  router.post('/staff/:userId/handover', requireStudioRoles(['owner']), wrapAsync(async (req, res) => {
    const fromUserId = String(req.params.userId || '').trim();
    const toUserId = String(req.body?.toUserId || '').trim();
    const deactivateSource = req.body?.deactivateSource !== false;
    const reason = String(req.body?.reason || '导购离职一键交接').trim();

    const result = handoverStaffAssets({
      tenantId: req.tenant.id,
      fromUserId,
      toUserId,
      actorUserId: req.studioUser.id,
      deactivateSource,
      reason,
    });
    writeAuditLog({
      tenantId: req.tenant.id,
      actorUserId: req.studioUser.id,
      actorPhone: req.studioUser.phone,
      actorRole: req.memberRole,
      action: 'staff.handover',
      targetType: 'user',
      targetId: fromUserId,
      diff: { toUserId, deactivateSource, reason },
      traceId: req.requestId || '',
      ip: req.ip || '',
    });
    return ok(res, result);
  }));

  // ---------- 11. 厂带百店网络 Network ----------
  router.post('/network/invite', requireStudioRoles(['owner']), wrapAsync(async (req, res) => {
    const db = getDb();
    const tenant = req.tenant;
    const body = req.body || {};

    const defaultMarkupRatio = Math.min(10, Math.max(1.0, Number(body.defaultMarkupRatio) || 1.8));
    const aiCostPayer = VALID_AI_PAYERS.has(body.aiCostPayer) ? body.aiCostPayer : 'retailer';
    const maxUses = Math.min(1000, Math.max(1, parseInt(body.maxUses || '50', 10) || 50));
    const expiresDays = Math.min(1095, Math.max(1, parseInt(body.expiresDays || '365', 10) || 365));

    let code = String(body.code || '').trim().toUpperCase().replace(/[^A-Z0-9_-]/g, '');
    if (!code) {
      const prefix = tenant.slug.replace(/[^a-z0-9]/gi, '').slice(0, 4).toUpperCase() || 'FAC';
      code = `${prefix}${crypto.randomBytes(2).toString('hex').toUpperCase()}`;
    }

    const dup = db.prepare('SELECT code FROM dealer_invites WHERE code = ?').get(code);
    if (dup) {
      return fail(res, 409, `邀请码 ${code} 已存在，请换一个邀请码`);
    }

    const now = new Date();
    const expiresAt = new Date(now.getTime() + expiresDays * 86400 * 1000).toISOString();

    db.prepare(`
      INSERT INTO dealer_invites (
        code, factory_tenant_id, default_markup_ratio, ai_cost_payer, max_uses, used_count, expires_at, created_at
      ) VALUES (?, ?, ?, ?, ?, 0, ?, ?)
    `).run(code, tenant.id, defaultMarkupRatio, aiCostPayer, maxUses, expiresAt, now.toISOString());

    return ok(res, {
      invite: {
        code,
        factoryTenantId: tenant.id,
        defaultMarkupRatio,
        aiCostPayer,
        maxUses,
        usedCount: 0,
        expiresAt,
        createdAt: now.toISOString(),
      },
    }, 201);
  }));

  router.post('/network/claim', requireStudioRoles(['owner', 'operator']), wrapAsync(async (req, res) => {
    const db = getDb();
    const retailer = req.tenant;
    const body = req.body || {};

    const code = String(body.inviteCode || body.code || '').trim().toUpperCase();
    if (!code) {
      return fail(res, 400, '请输入源头工厂授权邀请码');
    }

    const priceRounding = VALID_ROUNDING.has(body.priceRounding) ? body.priceRounding : 'end_99';
    const allowedCategories = Array.isArray(body.allowedCategories) ? body.allowedCategories.filter((c) => VALID_CATEGORIES.has(c)) : [];
    const now = new Date().toISOString();

    const txResult = withTransaction((tx) => {
      const invite = tx.prepare('SELECT * FROM dealer_invites WHERE UPPER(code) = ? LIMIT 1').get(code);
      if (!invite) {
        const err = new Error('邀请码不存在，请向源头工厂主理人核实');
        err.status = 404;
        throw err;
      }
      if (invite.factory_tenant_id === retailer.id) {
        const err = new Error('不能认领自家工厂的授权邀请码');
        err.status = 400;
        throw err;
      }
      if (invite.expires_at && invite.expires_at < now) {
        const err = new Error('该邀请码已过期');
        err.status = 400;
        throw err;
      }

      const factory = tx.prepare('SELECT id, slug, name, industry_belt, city FROM tenants WHERE id = ? AND status = \'active\'').get(invite.factory_tenant_id);
      if (!factory) {
        const err = new Error('上游源头工厂当前不可用');
        err.status = 404;
        throw err;
      }

      const markupRatio = Math.min(10, Math.max(1.0, Number(body.markupRatio) || Number(invite.default_markup_ratio) || 1.8));
      const existingLink = tx.prepare(`
        SELECT * FROM tenant_supply_links
        WHERE factory_tenant_id = ? AND retailer_tenant_id = ?
      `).get(factory.id, retailer.id);

      // 安全红线：已被源头厂撤销的供货链接绝不允许下游门店用邀请码自行重新激活！
      if (existingLink && existingLink.status === 'revoked') {
        const err = new Error('您与该源头工厂的供货授权已被撤销，无法使用邀请码自行恢复，请联系源头厂主理人重新授权');
        err.status = 403;
        err.code = 'SUPPLY_LINK_REVOKED';
        throw err;
      }

      let linkId = '';
      if (existingLink) {
        linkId = existingLink.id;
        tx.prepare(`
          UPDATE tenant_supply_links
          SET status = 'active', invite_code = ?, default_markup_ratio = ?,
              price_rounding = ?, allowed_categories_json = ?, ai_cost_payer = ?
          WHERE id = ?
        `).run(code, markupRatio, priceRounding, JSON.stringify(allowedCategories), invite.ai_cost_payer, linkId);
      } else {
        // 原子条件扣减邀请码名额，彻底杜绝并发超发
        const updInvite = tx.prepare(`
          UPDATE dealer_invites
          SET used_count = used_count + 1
          WHERE code = ? AND used_count < max_uses
        `).run(invite.code);
        if (updInvite.changes !== 1) {
          const err = new Error('该邀请码使用名额已满');
          err.status = 400;
          throw err;
        }

        linkId = newId('link');
        tx.prepare(`
          INSERT INTO tenant_supply_links (
            id, factory_tenant_id, retailer_tenant_id, invite_code, status,
            default_markup_ratio, price_rounding, allowed_categories_json, ai_cost_payer, created_at
          ) VALUES (?, ?, ?, ?, 'active', ?, ?, ?, ?, ?)
        `).run(
          linkId,
          factory.id,
          retailer.id,
          code,
          markupRatio,
          priceRounding,
          JSON.stringify(allowedCategories),
          invite.ai_cost_payer,
          now
        );
      }

      const factoryProducts = tx.prepare(`
        SELECT * FROM products
        WHERE tenant_id = ? AND status = 'on_sale' AND showroom_level = 'public'
        ORDER BY sort_order ASC, created_at ASC
      `).all(factory.id);

      const filtered = allowedCategories.length > 0
        ? factoryProducts.filter((p) => allowedCategories.includes(p.category_id))
        : factoryProducts;

      let claimedCount = 0;
      const storePrefix = retailer.name.slice(0, 4);
      filtered.forEach((p, idx) => {
        const existsListing = tx.prepare(`
          SELECT id FROM store_catalog_listings
          WHERE retailer_tenant_id = ? AND source_product_id = ?
        `).get(retailer.id, p.id);

        if (!existsListing) {
          // 门店侧自动脱去原厂名前缀，保护源头工厂隐私的同时完成一键换肤
          const strippedName = String(p.name || '').replace(/^[^·\-]{2,8}[·\-]/, '').trim();
          const customName = strippedName ? `${storePrefix}严选·${strippedName}` : p.name;
          tx.prepare(`
            INSERT INTO store_catalog_listings (
              id, retailer_tenant_id, factory_tenant_id, source_product_id,
              is_visible, custom_name, custom_retail_fen, custom_price_text, sort_order, updated_at
            ) VALUES (?, ?, ?, ?, 1, ?, NULL, '', ?, ?)
          `).run(newId('lst'), retailer.id, factory.id, p.id, customName, 200 + idx, now);
        } else {
          tx.prepare(`
            UPDATE store_catalog_listings SET is_visible = 1, updated_at = ? WHERE id = ?
          `).run(now, existsListing.id);
        }
        claimedCount += 1;
      });

      return { linkId, factory, markupRatio, claimedCount };
    }, db);

    const { linkId, factory, markupRatio, claimedCount } = txResult;
    const linkRow = db.prepare('SELECT * FROM tenant_supply_links WHERE id = ?').get(linkId);
    const listings = db.prepare(`
      SELECT l.id AS listingId, l.source_product_id AS sourceProductId, l.custom_name AS customName,
             l.is_visible AS isVisible, p.name AS sourceName, p.wholesale_price_fen AS supplyWholesaleFen,
             p.category_id AS categoryId, p.cover_image AS coverImage
      FROM store_catalog_listings l
      JOIN products p ON p.id = l.source_product_id AND p.status = 'on_sale' AND p.showroom_level = 'public'
      WHERE l.retailer_tenant_id = ? AND l.factory_tenant_id = ?
      ORDER BY l.sort_order ASC
    `).all(retailer.id, factory.id)
      .filter((r) => isCategoryAllowedByLink(linkRow.allowed_categories_json, r.categoryId))
      .map((r) => stripGuideSensitivePrices({
        ...r,
        isVisible: Boolean(r.isVisible),
        computedRetailFen: roundPriceFen((Number(r.supplyWholesaleFen) || 0) * markupRatio, priceRounding),
      }, req.memberRole));

    return ok(res, {
      link: {
        id: linkRow.id,
        factoryTenantId: linkRow.factory_tenant_id,
        retailerTenantId: linkRow.retailer_tenant_id,
        inviteCode: linkRow.invite_code,
        status: linkRow.status,
        defaultMarkupRatio: linkRow.default_markup_ratio,
        priceRounding: linkRow.price_rounding,
        aiCostPayer: linkRow.ai_cost_payer,
      },
      factoryName: factory.name,
      claimedCount,
      listings,
    }, 201);
  }));

  router.get('/network/overview', wrapAsync(async (req, res) => {
    const db = getDb();
    const tenantId = req.tenant.id;

    // 工厂视角：下游授权门店列表（严格脱敏，绝不含门店顾客手机号/姓名/线索）
    const downstreamLinks = db.prepare(`
      SELECT
        s.id, s.retailer_tenant_id AS retailerTenantId, s.invite_code AS inviteCode,
        s.status, s.default_markup_ratio AS defaultMarkupRatio, s.price_rounding AS priceRounding,
        s.ai_cost_payer AS aiCostPayer, s.created_at AS createdAt,
        t.name AS retailerName, t.slug AS retailerSlug, t.city AS retailerCity,
        (SELECT COUNT(*) FROM store_catalog_listings l
         JOIN products sp ON sp.id = l.source_product_id AND sp.status = 'on_sale' AND sp.showroom_level = 'public'
         WHERE l.retailer_tenant_id = s.retailer_tenant_id
           AND l.factory_tenant_id = s.factory_tenant_id
           AND l.is_visible = 1
           AND s.status = 'active') AS activeListingCount,
        (SELECT COUNT(*) FROM tryon_jobs tj
         WHERE tj.tenant_id = s.retailer_tenant_id
           AND tj.source_product_id IN (SELECT id FROM products WHERE tenant_id = s.factory_tenant_id)) AS aggregateTryonCount
      FROM tenant_supply_links s
      JOIN tenants t ON t.id = s.retailer_tenant_id
      WHERE s.factory_tenant_id = ?
      ORDER BY s.created_at DESC
    `).all(tenantId);

    const invites = db.prepare(`
      SELECT code, default_markup_ratio AS defaultMarkupRatio, ai_cost_payer AS aiCostPayer,
             max_uses AS maxUses, used_count AS usedCount, expires_at AS expiresAt, created_at AS createdAt
      FROM dealer_invites
      WHERE factory_tenant_id = ?
      ORDER BY created_at DESC
    `).all(tenantId);

    // 严格脱敏的爆款试摆热度榜（仅聚合计数，绝无任何顾客 PII）
    const hotProducts = db.prepare(`
      SELECT
        p.id AS productId,
        p.name AS productName,
        p.category_id AS categoryId,
        p.cover_image AS coverImage,
        COUNT(tj.id) AS tryonCount,
        COUNT(DISTINCT tj.tenant_id) AS activeStoreCount
      FROM products p
      LEFT JOIN tryon_jobs tj
        ON (tj.source_product_id = p.id OR (tj.tenant_id = p.tenant_id AND tj.product_id = p.id))
      WHERE p.tenant_id = ? AND p.status = 'on_sale'
      GROUP BY p.id
      ORDER BY tryonCount DESC, p.sort_order ASC
      LIMIT 10
    `).all(tenantId);

    // 门店视角：已绑定的上游源头厂（含待一键同步的新增爆款数）
    const upstreamLinks = db.prepare(`
      SELECT
        s.id, s.factory_tenant_id AS factoryTenantId, s.invite_code AS inviteCode,
        s.status, s.default_markup_ratio AS defaultMarkupRatio, s.price_rounding AS priceRounding,
        s.ai_cost_payer AS aiCostPayer, s.allowed_categories_json AS allowedCategoriesJson,
        s.created_at AS createdAt,
        t.name AS factoryName, t.industry_belt AS industryBelt, t.city AS factoryCity
      FROM tenant_supply_links s
      JOIN tenants t ON t.id = s.factory_tenant_id
      WHERE s.retailer_tenant_id = ?
      ORDER BY s.created_at DESC
    `).all(tenantId).map((row) => {
      const allowedCats = safeJsonParse(row.allowedCategoriesJson, []);
      let pendingNewCount = 0;
      if (row.status === 'active') {
        const unSyncedRows = db.prepare(`
          SELECT p.id, p.category_id
          FROM products p
          WHERE p.tenant_id = ?
            AND p.status = 'on_sale'
            AND p.showroom_level = 'public'
            AND NOT EXISTS (
              SELECT 1 FROM store_catalog_listings l
              WHERE l.retailer_tenant_id = ? AND l.source_product_id = p.id
            )
        `).all(row.factoryTenantId, tenantId);
        pendingNewCount = unSyncedRows.filter((p) => isCategoryAllowedByLink(row.allowedCategoriesJson, p.category_id)).length;
      }
      return {
        ...row,
        allowedCategories: allowedCats,
        pendingNewCount,
      };
    });

    // 门店认领商品清单（强制过滤有效授权链 + 上游在售公开款 + 品类许可；绝不返回上游出厂 cost_price_fen；guide 导购同步剥离批发进货价）
    const claimedListings = db.prepare(`
      SELECT
        l.id AS listingId, l.factory_tenant_id AS factoryTenantId, l.source_product_id AS sourceProductId,
        l.is_visible AS isVisible, l.custom_name AS customName, l.custom_retail_fen AS customRetailFen,
        l.custom_price_text AS customPriceText, l.sort_order AS sortOrder, l.updated_at AS updatedAt,
        p.name AS sourceName, p.category_id AS categoryId, p.cover_image AS coverImage,
        p.wholesale_price_fen AS supplyWholesaleFen,
        s.default_markup_ratio AS markupRatio, s.price_rounding AS priceRounding,
        s.allowed_categories_json AS allowedCategoriesJson,
        ft.name AS factoryName
      FROM store_catalog_listings l
      JOIN tenant_supply_links s
        ON s.factory_tenant_id = l.factory_tenant_id
       AND s.retailer_tenant_id = l.retailer_tenant_id
       AND s.status = 'active'
      JOIN products p
        ON p.id = l.source_product_id
       AND p.status = 'on_sale'
       AND p.showroom_level = 'public'
      JOIN tenants ft ON ft.id = l.factory_tenant_id
      WHERE l.retailer_tenant_id = ?
      ORDER BY l.sort_order ASC, l.updated_at DESC
    `).all(tenantId)
      .filter((r) => isCategoryAllowedByLink(r.allowedCategoriesJson, r.categoryId))
      .map((r) => {
        const effectiveRetailFen = r.customRetailFen > 0
          ? Number(r.customRetailFen)
          : roundPriceFen((Number(r.supplyWholesaleFen) || 0) * (Number(r.markupRatio) || 1.8), r.priceRounding || 'end_99');
        return stripGuideSensitivePrices({
          listingId: r.listingId,
          sourceProductId: r.sourceProductId,
          factoryName: r.factoryName,
          sourceName: r.sourceName,
          customName: r.customName || r.sourceName,
          categoryId: r.categoryId,
          coverImage: r.coverImage,
          isVisible: Boolean(r.isVisible),
          supplyWholesaleFen: Number(r.supplyWholesaleFen) || 0,
          supplyWholesaleText: formatFenToYuanText(r.supplyWholesaleFen),
          customRetailFen: r.customRetailFen,
          effectiveRetailFen,
          effectiveRetailText: r.customPriceText || formatFenToYuanText(effectiveRetailFen, { suffix: ' 起' }),
          markupRatio: Number(r.markupRatio) || 1.8,
          priceRounding: r.priceRounding || 'end_99',
          sortOrder: r.sortOrder,
          updatedAt: r.updatedAt,
        }, req.memberRole);
      });

    return ok(res, {
      tenantType: req.tenant.tenant_type,
      downstreamLinks,
      invites,
      hotProducts,
      upstreamLinks,
      claimedListings,
    });
  }));

  router.patch('/network/listings/:listingId', requireStudioRoles(['owner', 'operator']), wrapAsync(async (req, res) => {
    const db = getDb();
    const tenantId = req.tenant.id;
    const listingId = req.params.listingId;

    const existing = db.prepare(`
      SELECT l.*, s.allowed_categories_json AS _allowedCategoriesJson, p.category_id AS _categoryId
      FROM store_catalog_listings l
      JOIN tenant_supply_links s
        ON s.factory_tenant_id = l.factory_tenant_id
       AND s.retailer_tenant_id = l.retailer_tenant_id
       AND s.status = 'active'
      JOIN products p
        ON p.id = l.source_product_id
       AND p.status = 'on_sale'
       AND p.showroom_level = 'public'
      WHERE l.id = ? AND l.retailer_tenant_id = ?
    `).get(listingId, tenantId);
    if (!existing || !isCategoryAllowedByLink(existing._allowedCategoriesJson, existing._categoryId)) {
      return fail(res, 404, '未找到可用的认领商品记录（可能已被源头厂下架、设为私密或撤销授权）');
    }

    const body = req.body || {};
    const isVisible = body.isVisible !== undefined ? (body.isVisible ? 1 : 0) : existing.is_visible;
    const customName = body.customName !== undefined ? String(body.customName).trim() : existing.custom_name;
    let customRetailFen = existing.custom_retail_fen;
    if (body.customRetailFen !== undefined) {
      customRetailFen = body.customRetailFen === null || body.customRetailFen === ''
        ? null
        : Math.max(0, Math.round(Number(body.customRetailFen) || 0));
    } else if (body.customRetailYuan !== undefined) {
      customRetailFen = body.customRetailYuan === null || body.customRetailYuan === ''
        ? null
        : Math.max(0, Math.round(Number(body.customRetailYuan) * 100));
    }
    const customPriceText = body.customPriceText !== undefined
      ? String(body.customPriceText).trim()
      : (customRetailFen && customRetailFen > 0 ? formatFenToYuanText(customRetailFen, { suffix: ' 起' }) : '');
    const sortOrder = body.sortOrder !== undefined ? Math.round(Number(body.sortOrder) || 100) : existing.sort_order;
    const now = new Date().toISOString();

    db.prepare(`
      UPDATE store_catalog_listings
      SET is_visible = ?, custom_name = ?, custom_retail_fen = ?, custom_price_text = ?, sort_order = ?, updated_at = ?
      WHERE id = ? AND retailer_tenant_id = ?
    `).run(isVisible, customName, customRetailFen, customPriceText, sortOrder, now, listingId, tenantId);

    invalidateTenantCache(req.tenant.slug, ['catalog', 'chat_faq']);
    const updated = db.prepare('SELECT * FROM store_catalog_listings WHERE id = ?').get(listingId);
    return ok(res, {
      listing: {
        listingId: updated.id,
        sourceProductId: updated.source_product_id,
        isVisible: Boolean(updated.is_visible),
        customName: updated.custom_name,
        customRetailFen: updated.custom_retail_fen,
        customPriceText: updated.custom_price_text,
        sortOrder: updated.sort_order,
        updatedAt: updated.updated_at,
      },
    });
  }));

  router.patch('/network/links/:linkId', requireStudioRoles(['owner', 'operator']), wrapAsync(async (req, res) => {
    const db = getDb();
    const tenantId = req.tenant.id;
    const linkId = req.params.linkId;

    const existing = db.prepare(`
      SELECT * FROM tenant_supply_links
      WHERE id = ? AND (retailer_tenant_id = ? OR factory_tenant_id = ?)
    `).get(linkId, tenantId, tenantId);
    if (!existing) {
      return fail(res, 404, '未找到该上下游供货链接');
    }

    const body = req.body || {};
    const isRetailer = existing.retailer_tenant_id === tenantId;
    const isFactory = existing.factory_tenant_id === tenantId;

    // 安全红线：仅上游源头厂可将 status 从 revoked 恢复为 active，严禁被撤销门店自行解封！
    if (body.status === 'active' && existing.status !== 'active' && !isFactory) {
      return fail(res, 403, '供货授权已被源头工厂撤销或未激活，仅源头工厂可恢复授权，请联系厂方主理人');
    }

    const defaultMarkupRatio = (isRetailer && body.defaultMarkupRatio !== undefined)
      ? Math.min(10, Math.max(1.0, Number(body.defaultMarkupRatio) || existing.default_markup_ratio))
      : existing.default_markup_ratio;
    const priceRounding = (isRetailer && VALID_ROUNDING.has(body.priceRounding))
      ? body.priceRounding
      : existing.price_rounding;
    const aiCostPayer = (isFactory && VALID_AI_PAYERS.has(body.aiCostPayer))
      ? body.aiCostPayer
      : existing.ai_cost_payer;
    const status = ['active', 'revoked'].includes(body.status) ? body.status : existing.status;

    db.prepare(`
      UPDATE tenant_supply_links
      SET default_markup_ratio = ?, price_rounding = ?, ai_cost_payer = ?, status = ?
      WHERE id = ?
    `).run(defaultMarkupRatio, priceRounding, aiCostPayer, status, linkId);

    // 若下游门店修改默认加价倍率且勾选重算，可同步清理历史手工锁价以统一按新倍率生效
    let recomputedCount = 0;
    if (isRetailer && (body.defaultMarkupRatio !== undefined || body.priceRounding !== undefined)) {
      const now = new Date().toISOString();
      if (body.clearCustomPrices === true || body.repriceExisting === true) {
        const upd = db.prepare(`
          UPDATE store_catalog_listings
          SET custom_retail_fen = NULL, custom_price_text = '', updated_at = ?
          WHERE retailer_tenant_id = ? AND factory_tenant_id = ?
        `).run(now, existing.retailer_tenant_id, existing.factory_tenant_id);
        recomputedCount = Number(upd.changes || 0);
      } else {
        const cntRow = db.prepare(`
          SELECT COUNT(*) AS cnt FROM store_catalog_listings
          WHERE retailer_tenant_id = ? AND factory_tenant_id = ? AND (custom_retail_fen IS NULL OR custom_retail_fen <= 0)
        `).get(existing.retailer_tenant_id, existing.factory_tenant_id);
        recomputedCount = Number(cntRow?.cnt || 0);
      }
    }

    const updated = db.prepare('SELECT * FROM tenant_supply_links WHERE id = ?').get(linkId);
    return ok(res, {
      recomputedCount,
      link: {
        id: updated.id,
        factoryTenantId: updated.factory_tenant_id,
        retailerTenantId: updated.retailer_tenant_id,
        status: updated.status,
        defaultMarkupRatio: updated.default_markup_ratio,
        priceRounding: updated.price_rounding,
        aiCostPayer: updated.ai_cost_payer,
      },
    });
  }));

  // 下游门店「一键同步上游厂新增爆款」
  router.post('/network/links/:linkId/sync-new', requireStudioRoles(['owner', 'operator']), wrapAsync(async (req, res) => {
    const db = getDb();
    const tenantId = req.tenant.id;
    const linkId = req.params.linkId;

    const link = db.prepare(`
      SELECT s.*, ft.name AS factory_name
      FROM tenant_supply_links s
      JOIN tenants ft ON ft.id = s.factory_tenant_id
      WHERE s.id = ? AND s.retailer_tenant_id = ?
    `).get(linkId, tenantId);

    if (!link) {
      return fail(res, 404, '未找到该上游供货关系');
    }
    if (link.status !== 'active') {
      return fail(res, 403, '该上游供货授权已暂停或被撤销，无法同步新品');
    }

    const candidates = db.prepare(`
      SELECT p.id, p.name, p.category_id, p.wholesale_price_fen, p.sort_order
      FROM products p
      WHERE p.tenant_id = ?
        AND p.status = 'on_sale'
        AND p.showroom_level = 'public'
        AND NOT EXISTS (
          SELECT 1 FROM store_catalog_listings l
          WHERE l.retailer_tenant_id = ? AND l.source_product_id = p.id
        )
      ORDER BY p.created_at DESC
    `).all(link.factory_tenant_id, tenantId)
      .filter((p) => isCategoryAllowedByLink(link.allowed_categories_json, p.category_id));

    const now = new Date().toISOString();
    const newlyClaimed = [];
    if (candidates.length > 0) {
      withTransaction((tx) => {
        const ins = tx.prepare(`
          INSERT OR IGNORE INTO store_catalog_listings (
            id, retailer_tenant_id, factory_tenant_id, source_product_id,
            is_visible, custom_name, custom_retail_fen, custom_price_text, sort_order, updated_at
          ) VALUES (?, ?, ?, ?, 1, '', NULL, '', ?, ?)
        `);
        for (const p of candidates) {
          const listingId = newId('lst');
          const r = ins.run(listingId, tenantId, link.factory_tenant_id, p.id, p.sort_order || 100, now);
          if (r.changes > 0) {
            const computedRetailFen = roundPriceFen((Number(p.wholesale_price_fen) || 0) * (Number(link.default_markup_ratio) || 1.8), link.price_rounding || 'end_99');
            newlyClaimed.push({
              listingId,
              sourceProductId: p.id,
              sourceName: p.name,
              categoryId: p.category_id,
              computedRetailFen,
            });
          }
        }
      }, db);
    }

    return ok(res, {
      linkId: link.id,
      factoryName: link.factory_name,
      syncedCount: newlyClaimed.length,
      defaultMarkupRatio: link.default_markup_ratio,
      priceRounding: link.price_rounding,
      newlyClaimed,
    });
  }));

  // ---------- 12. 语音管店 Agent (Human-in-the-Loop) ----------
  router.post('/voice-admin/transcribe', requireStudioRoles(['owner', 'operator']), (req, res, next) => {
    const ct = String(req.headers['content-type'] || '').toLowerCase();
    if (ct.includes('multipart/form-data')) {
      return uploadAudio.fields([{ name: 'audio', maxCount: 1 }, { name: 'file', maxCount: 1 }])(req, res, (err) => {
        if (err) return fail(res, err.status || 400, err.message || '音频上传失败');
        return next();
      });
    }
    return next();
  }, wrapAsync(async (req, res) => {
    const db = getDb();
    let audioBuffer = null;
    let mimetype = 'audio/wav';
    let filename = 'voice.wav';

    const fileObj = req.files?.audio?.[0] || req.files?.file?.[0] || req.file || null;
    if (fileObj && Buffer.isBuffer(fileObj.buffer) && fileObj.buffer.length > 0) {
      audioBuffer = fileObj.buffer;
      mimetype = fileObj.mimetype || mimetype;
      filename = fileObj.originalname || filename;
    } else if (req.body?.audioBase64) {
      const rawB64 = String(req.body.audioBase64 || '').trim();
      const cleaned = rawB64.includes(',') ? rawB64.split(',')[1] : rawB64;
      audioBuffer = Buffer.from(cleaned, 'base64');
      mimetype = String(req.body.mimetype || mimetype);
      filename = String(req.body.filename || filename);
    }

    if (!audioBuffer || audioBuffer.length === 0) {
      return fail(res, 400, '请上传语音录音文件（支持 WAV/MP3/M4A/OGG/WebM）');
    }
    if (audioBuffer.length > 10 * 1024 * 1024) {
      return fail(res, 400, '单段语音不可超过 10MB，建议控制在 30 秒内');
    }

    // 注入当前租户商品名作为方言识别热词，大幅提升家具款式识别率
    const hotRows = db.prepare(`
      SELECT name FROM products WHERE tenant_id = ? AND status != 'draft'
      ORDER BY updated_at DESC LIMIT 25
    `).all(req.tenant.id);
    const hotwords = hotRows.map((r) => String(r.name || '').trim()).filter((n) => n.length >= 2 && n.length <= 16);

    const asr = await transcribeAudioBuffer(audioBuffer, { mimetype, filename, hotwords });
    if (!asr.ok) {
      const code = asr.reason === 'ASR_NOT_CONFIGURED' ? 503 : 502;
      return fail(res, code, asr.error || '语音转写失败，请改用文字输入');
    }

    const transcript = String(asr.text || '').trim();
    const autoPreview = req.body?.autoPreview === true
      || req.body?.autoPreview === '1'
      || req.body?.autoPreview === 'true'
      || req.query?.autoPreview === '1';

    let preview = null;
    if (autoPreview && transcript) {
      preview = previewVoiceCommand({
        tenantId: req.tenant.id,
        actorUserId: req.studioUser.id,
        commandText: transcript,
      });
    }

    return ok(res, {
      text: transcript,
      transcript,
      emptySpeech: !transcript,
      provider: asr.provider,
      model: asr.model,
      format: asr.format,
      hint: transcript ? '' : '未识别到有效人声，请靠近麦克风重试或直接手输文字指令',
      ...(preview ? { preview } : {}),
    });
  }));

  router.post('/voice-admin/preview', requireStudioRoles(['owner', 'operator']), wrapAsync(async (req, res) => {
    const commandText = String(req.body?.commandText || req.body?.command || '').trim();
    const preview = previewVoiceCommand({
      tenantId: req.tenant.id,
      actorUserId: req.studioUser.id,
      commandText,
    });
    return ok(res, preview);
  }));

  router.post('/voice-admin/:opId/apply', requireStudioRoles(['owner', 'operator']), wrapAsync(async (req, res) => {
    const result = applyVoiceOp({
      tenantId: req.tenant.id,
      opId: req.params.opId,
    });
    return ok(res, result);
  }));

  router.post('/voice-admin/:opId/undo', requireStudioRoles(['owner', 'operator']), wrapAsync(async (req, res) => {
    const result = undoVoiceOp({
      tenantId: req.tenant.id,
      opId: req.params.opId,
    });
    return ok(res, result);
  }));

  router.get('/voice-admin/history', wrapAsync(async (req, res) => {
    const limit = Math.min(Math.max(1, parseInt(req.query.limit || '20', 10) || 20), 100);
    const ops = listVoiceOps(req.tenant.id, { limit });
    return ok(res, { ops });
  }));

  // ---------- 12. RBAC 权限矩阵 / ROI 漏斗 / 报价单核销 / 审计日志 ----------
  router.get('/permissions', wrapAsync(async (req, res) => {
    return ok(res, {
      role: req.memberRole,
      roleLabel: ROLE_LABELS[req.memberRole] || req.memberRole,
      permissions: getPermissionMap(req.memberRole),
      matrix: listRoleMatrix(),
    });
  }));

  router.get('/roi', requireStudioRoles(['owner', 'operator']), wrapAsync(async (req, res) => {
    const db = getDb();
    const tenantId = req.tenant.id;
    const tryons = Number(db.prepare('SELECT COUNT(*) AS cnt FROM tryon_jobs WHERE tenant_id = ?').get(tenantId)?.cnt) || 0;
    const leads = Number(db.prepare('SELECT COUNT(*) AS cnt FROM leads_appointments WHERE tenant_id = ?').get(tenantId)?.cnt) || 0;
    const quotes = Number(db.prepare('SELECT COUNT(*) AS cnt FROM quote_sheets WHERE tenant_id = ?').get(tenantId)?.cnt) || 0;
    const redeemedQuotes = Number(db.prepare("SELECT COUNT(*) AS cnt FROM quote_sheets WHERE tenant_id = ? AND coupon_redeemed_at IS NOT NULL").get(tenantId)?.cnt) || 0;
    const orders = Number(db.prepare('SELECT COUNT(*) AS cnt FROM customer_orders WHERE tenant_id = ?').get(tenantId)?.cnt) || 0;
    const orderGmvFen = Number(db.prepare('SELECT COALESCE(SUM(product_price_fen * quantity), 0) AS sum FROM customer_orders WHERE tenant_id = ?').get(tenantId)?.sum) || 0;
    const quoteGmvFen = Number(db.prepare('SELECT COALESCE(SUM(total_price_fen), 0) AS sum FROM quote_sheets WHERE tenant_id = ?').get(tenantId)?.sum) || 0;
    const tokenEcon = getTokenEconomicsSummary({ tenantId, days: 30 });

    const tryonCostMicro = Number(db.prepare('SELECT COALESCE(SUM(cost_micro_cny), 0) AS sum FROM tryon_jobs WHERE tenant_id = ?').get(tenantId)?.sum) || 0;
    const totalAiCostMicro = tryonCostMicro + tokenEcon.totals.upstreamCostMicro;
    const totalAiCostYuan = Number((totalAiCostMicro / 10000).toFixed(4));
    const cplYuan = leads > 0 ? Number((totalAiCostYuan / leads).toFixed(4)) : 0;

    return ok(res, {
      funnel: {
        tryons,
        leads,
        quotes,
        redeemedQuotes,
        orders,
        tryonToLeadRate: tryons > 0 ? Math.round((leads / tryons) * 1000) / 10 : 0,
        leadToQuoteRate: leads > 0 ? Math.round((quotes / leads) * 1000) / 10 : 0,
        quoteToOrderRate: quotes > 0 ? Math.round((orders / quotes) * 1000) / 10 : 0,
      },
      financials: {
        totalAiCostMicro,
        totalAiCostYuan,
        savedByCacheYuan: tokenEcon.totals.savedCostYuan,
        cacheHitRate: tokenEcon.totals.cacheHitRate,
        zeroCostRate: tokenEcon.totals.zeroCostRate,
        cplYuan,
        quoteGmvYuan: Number((quoteGmvFen / 100).toFixed(2)),
        orderGmvYuan: Number((orderGmvFen / 100).toFixed(2)),
      },
      ttft: tokenEcon.ttft,
      budget: tokenEcon.budgets[0] || null,
    });
  }));

  router.get('/quotes', wrapAsync(async (req, res) => {
    const db = getDb();
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit || '50', 10) || 50));
    const rows = db.prepare(`
      SELECT * FROM quote_sheets
      WHERE tenant_id = ?
      ORDER BY created_at DESC
      LIMIT ?
    `).all(req.tenant.id, limit);

    return ok(res, {
      quotes: rows.map((r) => ({
        id: r.id,
        shareToken: r.share_token,
        customerName: r.customer_name,
        customerPhoneMasked: maskPhone(r.customer_phone),
        productId: r.product_id,
        productName: r.product_name,
        fabricGrade: r.fabric_grade,
        extraCm: Number(r.extra_cm) || 0,
        chaiseSide: r.chaise_side,
        totalPriceFen: Number(r.total_price_fen) || 0,
        totalPriceYuan: Math.round((Number(r.total_price_fen) || 0) / 100),
        viewCount: Number(r.view_count) || 0,
        couponCode: r.coupon_code,
        couponRedeemedAt: r.coupon_redeemed_at || null,
        status: r.status,
        createdAt: r.created_at,
        expiresAt: r.expires_at,
      })),
    });
  }));

  router.post('/quotes/:id/redeem', wrapAsync(async (req, res) => {
    const db = getDb();
    const quoteId = req.params.id;
    const row = db.prepare('SELECT * FROM quote_sheets WHERE (id = ? OR coupon_code = ?) AND tenant_id = ? LIMIT 1')
      .get(quoteId, String(req.body?.couponCode || quoteId).trim().toUpperCase(), req.tenant.id);
    if (!row) return fail(res, 404, '未找到本门店对应的报价单或核销券码');
    if (row.coupon_redeemed_at) {
      return fail(res, 409, '该到店核销券已核销使用，请勿重复核销');
    }
    if (row.expires_at && row.expires_at < new Date().toISOString()) {
      return fail(res, 400, '该报价单核销券已过有效期');
    }
    const now = new Date().toISOString();
    const upd = db.prepare(`
      UPDATE quote_sheets
      SET coupon_redeemed_at = ?, status = 'converted'
      WHERE id = ? AND tenant_id = ? AND coupon_redeemed_at IS NULL
    `).run(now, row.id, req.tenant.id);
    if (upd.changes !== 1) return fail(res, 409, '该到店核销券已核销使用，请勿重复核销');

    writeAuditLog({
      tenantId: req.tenant.id,
      actorUserId: req.studioUser.id,
      actorPhone: req.studioUser.phone,
      actorRole: req.memberRole,
      action: 'quote.coupon_redeem',
      targetType: 'quote_sheet',
      targetId: row.id,
      diff: { couponCode: row.coupon_code, totalPriceFen: row.total_price_fen },
      traceId: req.requestId || '',
      ip: req.ip || '',
    });

    return ok(res, { id: row.id, couponCode: row.coupon_code, status: 'converted', couponRedeemedAt: now });
  }));

  router.get('/audit-logs', requireStudioRoles(['owner', 'operator']), wrapAsync(async (req, res) => {
    const result = queryAuditLogs({
      tenantId: req.tenant.id,
      action: String(req.query.action || '').trim(),
      actorRole: String(req.query.actorRole || '').trim(),
      limit: req.query.limit || 50,
      offset: req.query.offset || 0,
    });
    return ok(res, result);
  }));

  return router;
}

const studioRouter = createStudioRouter();
export default studioRouter;
