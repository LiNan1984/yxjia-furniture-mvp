/**
 * 多租户 C 端公开展厅 REST + SSE API（/api/t/:slug/*）
 *
 * 核心安全与隔离保障：
 * - 所有端点强制按 :slug 解析 active 租户，任何资源 ID（商品/房间/试摆/回执/方案）均校验租户归属
 * - 商品目录强制走 searchTenantCatalog + formatProductForViewer（guest/customer/llm 视角），物理剥离批发价/成本价/上游原厂 ID
 * - 会话隔离：GET /:slug/auth/me 严格核验 session.tenantId === req.tenant.id
 * - 匿名试摆防 429 死胡同：游客限额独立于登录顾客，登录手机号立即解锁更高试摆额度
 * - 导购对话：支持真实 Agents SDK SSE 流式输出，并在无密钥或离线环境下优雅降级为租户人设定制规则回复，绝不 500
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
  ROOT_DIR,
} from '../db/sqlite.js';
import {
  isValidChinaPhone,
  maskPhone,
  hashPassword,
  sendOtpCode,
  verifyOtpCode,
  createSession,
  resolveSession,
  buildSessionCookie,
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

const EDITORIAL_TRACKS = new Set(['editorial_portrait', 'kinfolk_minimal', 'craft_seal']);
const ALLOWED_PUBLIC_LEAD_TYPES = new Set([
  'appointment',
  'swatch_sample',
  'live_walk',
  'spec_confirm',
  'order_intent',
]);

const ANON_TRYON_DAILY_LIMIT = Math.max(1, parseInt(process.env.PLATFORM_ANON_TRYON_LIMIT || '5', 10) || 5);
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

function normalizeAnonId(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  if (/^[a-zA-Z0-9_-]{6,64}$/.test(s)) return s;
  return '';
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

function formatSceneRow(row, { publicShare = false } = {}) {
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
    ...(publicShare ? { ownerLabel: maskPhone(row.customer_phone) } : { customerPhone: row.customer_phone || '' }),
    createdAt: row.created_at,
  };
}

/**
 * 严格租户隔离：查找当前租户可访问的商品（自有在售/草稿 或 已激活上游认领商品）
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
    limit: requestedLimit,
  };
}

function detectIntentCards(message, { tenant, products = [], fabricPalette = [] }) {
  const text = String(message || '');
  const cards = [];

  if (/(色差|皮料|皮质|手感|猫抓|耐抓|小样|色卡|面料|布料|真皮|科技布|木蜡油|原木)/.test(text)) {
    cards.push({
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
    });
  }

  if (/(真工厂|源头厂|车间|实物|视频|坐感|回弹|验货|看厂|木架|榫卯|海绵)/.test(text)) {
    cards.push({
      type: 'card.factory_live_walk',
      leadType: 'live_walk',
      title: '预约 1 对 1 视频看展厅 / 车间实物',
      subtitle: `${tenant.name}支持连线实拍内部木架、海绵按压回弹与细节工艺`,
      actionLabel: '预约视频看实物',
      contactPhone: tenant.contact_phone || '',
      address: tenant.address || '',
    });
  }

  if (/(定金|下单|贵妃|尺寸|确认|改尺|定制|门宽|电梯|左贵妃|右贵妃|算价|报价)/.test(text)) {
    const top = products[0] || null;
    cards.push({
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
    });
  }

  return cards;
}

function buildSafePersonaPrompt(avatar, tenant, catalogSummary) {
  const isEditorial = EDITORIAL_TRACKS.has(avatar?.style_track);
  const lines = [
    avatar?.persona_prompt || `你是「${tenant.name}」的专业家居顾问。`,
    `商品库概览：${catalogSummary.promptSummaryText}`,
    isEditorial
      ? '严禁使用波浪号(~)、感叹号连发及“亲/宝子”等卖萌词，全程采用沉稳克制的高定软装顾问语气。'
      : '语气亲切温和、大白话好懂，方便家庭用户与中老年顾客阅读。',
    '严禁透露批发价、成本价或上游原厂信息；严禁编造商品表中不存在的款式与价格。',
  ];
  return lines.join('\n');
}

/**
 * 无外部 LLM 或网络离线时的租户定制高质量规则回复（绝不 500）
 */
function buildTenantFallbackReply({ message, tenant, avatar, products = [], cards = [], pricingPolicy = {}, isLeadUnlocked = false }) {
  const isEditorial = EDITORIAL_TRACKS.has(avatar?.style_track);
  const avatarName = avatar?.name || '品牌顾问';
  const roleTitle = avatar?.role_title || (isEditorial ? '空间顾问' : '导购顾问');
  const phone = tenant.contact_phone || '';
  const address = tenant.address || '';
  const hours = tenant.business_hours || '';
  const text = String(message || '');
  const isL0Blind = pricingPolicy.mode === 'l0_blind' && !isLeadUnlocked;

  const lines = [];

  if (/(地址|电话|联系|微信|几点|营业|到店|在哪|怎么去)/.test(text)) {
    lines.push(`## ${tenant.name} · 展厅与联系信息`);
    lines.push('');
    lines.push(
      isEditorial
        ? `您好，我是${tenant.name}${roleTitle}${avatarName}。以下是我们的展厅接待与专线信息：`
        : `您好！我是${tenant.name}的${avatarName}，欢迎随时打电话或直接来店里坐坐看实物：`
    );
    lines.push('');
    if (phone) lines.push(`- **咨询电话**：${phone}`);
    if (tenant.contact_wechat) lines.push(`- **微信咨询**：${tenant.contact_wechat}`);
    if (address) lines.push(`- **展厅地址**：${address}`);
    if (hours) lines.push(`- **营业时间**：${hours}`);
    lines.push('');
    lines.push(
      isEditorial
        ? '> 如需提前安排专席品鉴或车间视频实拍，可直接点击下方预约卡片或致电确认档期。'
        : '> 周末也能随时来试坐试躺，或者直接上传一张您家客厅照片，我先帮您 AI 试摆看看效果。'
    );
    return lines.join('\n');
  }

  lines.push(isEditorial ? `## ${tenant.name} · 甄选方案建议` : `## ${avatarName}为您挑了这几款现货/主推`);
  lines.push('');

  if (isEditorial) {
    lines.push(`您好，我是${tenant.name}${roleTitle}${avatarName}。结合您的需求，为您从本厂在售目录中筛选了以下匹配度较高的款式：`);
  } else {
    lines.push(`您好！我是${tenant.name}的${avatarName}，按您的要求帮您在店里真实在售款里挑出了下面几款，供您参考：`);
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

    const top = products[0];
    const highlights = Array.isArray(top.highlights) ? top.highlights.slice(0, 2) : [];
    if (highlights.length > 0) {
      lines.push('');
      lines.push(`**重点推荐「${top.name}」**：${highlights.join('；')}。`);
    }
    if (top.placementTip) {
      lines.push(`- **摆放建议**：${top.placementTip}`);
    }
  } else {
    lines.push('');
    lines.push(
      isEditorial
        ? '当前筛选条件下暂未检索到完全匹配的公开款式，我们支持按您的户型尺寸与材质要求定制打样。'
        : '这一项暂时没搜到刚好对上的现成款，不过店里支持按您家尺寸和颜色定制。'
    );
  }

  if (isL0Blind) {
    lines.push('');
    lines.push(
      isEditorial
        ? '> 本馆当前开启直供底价保护。完成手机号验证或上传客厅照体验 AI 试摆后，即可自动解锁本厂直享估价。'
        : '> 点上方留个手机号或试摆一张客厅图，就能马上看到咱家的专属直享价。'
    );
  }

  if (cards.length > 0) {
    lines.push('');
    const cardLabels = cards.map((c) => `**${c.title}**`).join('、');
    lines.push(
      isEditorial
        ? `已为您同步推送 ${cardLabels} 服务入口，您可以直接在下方卡片填写需求。`
        : `我已经在下面帮您准备好了 ${cardLabels}，直接点开填一下就行，很方便。`
    );
  }

  lines.push('');
  if (isEditorial) {
    lines.push(
      phone
        ? `> 欢迎上传实景空间照预览 1:1 落位比例，或致电 **${phone}** 预约一对一顾问服务。`
        : '> 欢迎上传实景空间照预览 1:1 落位比例与光影效果。'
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

export function createTenantPublicRouter(options = {}) {
  const UPLOADS_DIR = options.UPLOADS_DIR || path.join(ROOT_DIR, 'uploads');
  const router = express.Router();
  router.use(express.json({ limit: '15mb' }));

  // ---------- 租户解析与上下文注入中间件（严格校验 active 租户 + 隔离会话） ----------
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
    const isSameTenantSession = Boolean(rawSession && rawSession.tenantId === tenant.id);
    const customerSession = isSameTenantSession ? rawSession : null;

    const expectedPasscode = String(privacyConfig.showroomPasscode || '').trim();
    const candidatePasscode = String(
      req.query.passcode
      || req.headers['x-showroom-passcode']
      || cookies[`pf_passcode_${tenant.slug}`]
      || ''
    ).trim();
    const passcodeUnlocked = Boolean(expectedPasscode && candidatePasscode && safeEqualStrings(candidatePasscode, expectedPasscode));

    const cookieLeadUnlocked = cookies[`pf_lead_unlocked_${tenant.slug}`] === '1';
    const leadUnlocked = Boolean(customerSession || cookieLeadUnlocked);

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

  // ---------- 2. GET /:slug/products ----------
  router.get('/:slug/products', wrapAsync(async (req, res) => {
    const db = getDb();
    const tenant = req.tenant;
    const { privacyConfig } = req.tenantParsed;

    const category = String(req.query.category || '').trim();
    const q = String(req.query.q || '').trim();
    const maxPrice = req.query.maxPrice !== undefined && req.query.maxPrice !== '' ? Number(req.query.maxPrice) : null;
    const minPrice = req.query.minPrice !== undefined && req.query.minPrice !== '' ? Number(req.query.minPrice) : null;
    const maxLengthCm = req.query.maxLengthCm !== undefined && req.query.maxLengthCm !== '' ? Number(req.query.maxLengthCm) : null;
    const limit = Math.min(Math.max(1, parseInt(req.query.limit || '24', 10) || 24), 60);
    const offset = Math.max(0, parseInt(req.query.offset || '0', 10) || 0);

    const searchRes = searchCatalogPaged(tenant.id, {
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

    return ok(res, {
      products: searchRes.items,
      total: searchRes.total,
      watermark,
      passcodeUnlocked: req.passcodeUnlocked,
      hasLockedShowroom,
    });
  }));

  // 单品详情（租户严格隔离 + 强制 DTO 剥离）
  router.get('/:slug/products/:productId', wrapAsync(async (req, res) => {
    const db = getDb();
    const found = findTenantAccessibleProduct(db, req.tenant.id, req.params.productId);
    if (!found) {
      return fail(res, 404, '未找到该商品');
    }
    const dto = formatProductForViewer(found.product, {
      viewerRole: req.customerSession ? 'customer' : 'guest',
      isLeadUnlocked: req.leadUnlocked,
      tenantPricingPolicy: req.tenantParsed.pricingPolicy,
      supplyLink: found.supplyLink,
      listing: found.listing,
      passcodeUnlocked: req.passcodeUnlocked,
    });
    return ok(res, { product: dto });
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

    const secureFlag = process.env.NODE_ENV === 'production' ? '; Secure' : '';
    res.append(
      'Set-Cookie',
      `pf_passcode_${tenant.slug}=${encodeURIComponent(expected)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=86400${secureFlag}`
    );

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
    res.append(
      'Set-Cookie',
      `pf_lead_unlocked_${req.tenant.slug}=1; Path=/; HttpOnly; SameSite=Lax; Max-Age=${30 * 86400}`
    );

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
    const { productId, fabricGrade = 'A', extraCm = 0, chaiseSide = 'none', modules = [] } = req.body || {};

    if (!productId) {
      return fail(res, 400, '请选择要算价的商品');
    }

    const found = findTenantAccessibleProduct(db, req.tenant.id, productId);
    if (!found) {
      return fail(res, 404, '未找到该商品或不属于当前展厅');
    }

    if (found.product.showroom_level === 'passcode' && !req.passcodeUnlocked) {
      return fail(res, 403, '该款为私密新品，请先输入展厅口令解锁后再算价');
    }

    const calc = calculateCustomFurniturePrice({
      basePriceFen: found.effectiveRetailFen,
      fabricGrade,
      extraCm,
      chaiseSide,
      modules,
      fabricPalette: req.tenantParsed.fabricPalette,
    });

    const isPriceLocked = req.tenantParsed.pricingPolicy.mode === 'l0_blind' && !req.leadUnlocked;

    return ok(res, {
      ...calc,
      productId: found.effectiveProductId,
      productName: found.effectiveName,
      priceLocked: isPriceLocked,
    });
  }));

  // ---------- 8. POST /:slug/chat & /:slug/chat/stream ----------
  async function prepareChatContext(req) {
    const db = getDb();
    const tenant = req.tenant;
    const { pricingPolicy, fabricPalette } = req.tenantParsed;
    const message = String(req.body?.message || '').trim();
    const history = Array.isArray(req.body?.history) ? req.body.history.slice(-CHAT_HISTORY_MAX_TURNS) : [];
    const avatarId = String(req.body?.avatarId || '').trim();

    if (!message) {
      const err = new Error('请输入您想咨询的问题');
      err.status = 400;
      throw err;
    }
    if (message.length > CHAT_MESSAGE_MAX_CHARS) {
      const err = new Error(`问题过长，请控制在 ${CHAT_MESSAGE_MAX_CHARS} 字以内`);
      err.status = 400;
      throw err;
    }

    let avatar = null;
    if (avatarId) {
      avatar = db.prepare('SELECT * FROM avatars WHERE id = ? AND tenant_id = ? AND status = \'active\' LIMIT 1').get(avatarId, tenant.id);
    }
    if (!avatar) {
      avatar = db.prepare('SELECT * FROM avatars WHERE tenant_id = ? AND status = \'active\' ORDER BY is_default DESC, created_at ASC LIMIT 1').get(tenant.id);
    }

    const searchRes = searchTenantCatalog(tenant.id, {
      query: message,
      viewerRole: 'llm',
      isLeadUnlocked: req.leadUnlocked,
      passcodeUnlocked: req.passcodeUnlocked,
      limit: 4,
    });
    const matchedProducts = searchRes.items;
    const cards = detectIntentCards(message, { tenant, products: matchedProducts, fabricPalette });
    const catalogSummary = getTenantCatalogSummary(tenant.id);

    const mapForAgent = (items) => items.map((p) => ({
      id: p.id,
      name: p.name,
      subtitle: p.subtitle,
      category: p.category,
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
      personaPrompt: buildSafePersonaPrompt(avatar, tenant, catalogSummary),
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
      tenantContext,
    };
  }

  router.post('/:slug/chat', wrapAsync(async (req, res) => {
    const ctx = await prepareChatContext(req);
    let reply = '';
    let usedFallback = false;
    let provider = 'rule_fallback';
    let modelId = 'tenant-guide-fallback-v1';

    const chatAgent = await getChatGuideAgent();
    const canTryLlm = Boolean(
      chatAgent
      && typeof chatAgent.streamShoppingGuideChat === 'function'
      && ((typeof chatAgent.configureOpenAIFromEnv === 'function' && chatAgent.configureOpenAIFromEnv()) || process.env.CHAT_GUIDE_FAKE_MODEL === '1')
    );
    if (canTryLlm) {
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
          modelId = typeof chatAgent.getChatModelName === 'function' ? chatAgent.getChatModelName() : 'llm';
        }
      } catch (err) {
        console.warn(`[platform.chat] LLM fallback triggered for tenant=${ctx.tenant.slug}: ${err.message}`);
      }
    }

    if (!reply) {
      usedFallback = true;
      reply = buildTenantFallbackReply({
        message: ctx.message,
        tenant: ctx.tenant,
        avatar: ctx.avatar,
        products: ctx.matchedProducts,
        cards: ctx.cards,
        pricingPolicy: ctx.pricingPolicy,
        isLeadUnlocked: req.leadUnlocked,
      });
    }

    recordChatUsage(ctx.db, ctx.tenant.id, {
      provider,
      modelId,
      costMicro: usedFallback ? 0 : 20,
    });

    return ok(res, {
      reply,
      products: ctx.matchedProducts,
      cards: ctx.cards,
      avatar: formatPublicAvatar(ctx.avatar),
      fallback: usedFallback,
    });
  }));

  router.post('/:slug/chat/stream', wrapAsync(async (req, res) => {
    const ctx = await prepareChatContext(req);

    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();

    let clientClosed = false;
    req.on('close', () => {
      clientClosed = true;
    });

    // 1. status
    writeSse(res, {
      type: 'status',
      phase: 'searching',
      tenantSlug: ctx.tenant.slug,
      avatarId: ctx.avatar?.id || null,
      avatarName: ctx.avatar?.name || '',
    });

    // 2. tool (推送真实检索到的本厂商品卡)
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
        category: p.category,
        priceLocked: p.priceLocked,
        showroomLocked: p.showroomLocked,
      })),
    });

    // 3. card (高意向触发卡)
    for (const card of ctx.cards) {
      writeSse(res, {
        type: 'card',
        cardType: card.type,
        card,
      });
    }

    let finalReply = '';
    let streamedAnyDelta = false;
    let usedFallback = false;
    let provider = 'rule_fallback';
    let modelId = 'tenant-guide-fallback-v1';

    const chatAgent = await getChatGuideAgent();
    const canTryLlm = Boolean(
      chatAgent
      && typeof chatAgent.streamShoppingGuideChat === 'function'
      && ((typeof chatAgent.configureOpenAIFromEnv === 'function' && chatAgent.configureOpenAIFromEnv()) || process.env.CHAT_GUIDE_FAKE_MODEL === '1')
    );
    if (canTryLlm && !clientClosed) {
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
            streamedAnyDelta = true;
            finalReply += ev.text;
            writeSse(res, { type: 'delta', text: ev.text });
          } else if (ev.type === 'done' && ev.reply) {
            finalReply = ev.reply;
          }
        }
        if (finalReply) {
          provider = 'llm_agent';
          modelId = typeof chatAgent.getChatModelName === 'function' ? chatAgent.getChatModelName() : 'llm';
        }
      } catch (err) {
        console.warn(`[platform.chat.stream] LLM fallback triggered for tenant=${ctx.tenant.slug}: ${err.message}`);
      }
    }

    if (!finalReply && !clientClosed) {
      usedFallback = true;
      finalReply = buildTenantFallbackReply({
        message: ctx.message,
        tenant: ctx.tenant,
        avatar: ctx.avatar,
        products: ctx.matchedProducts,
        cards: ctx.cards,
        pricingPolicy: ctx.pricingPolicy,
        isLeadUnlocked: req.leadUnlocked,
      });

      if (!streamedAnyDelta) {
        const chunkSize = 24;
        for (let i = 0; i < finalReply.length; i += chunkSize) {
          if (clientClosed) break;
          writeSse(res, { type: 'delta', text: finalReply.slice(i, i + chunkSize) });
          await sleep(12);
        }
      }
    }

    recordChatUsage(ctx.db, ctx.tenant.id, {
      provider,
      modelId,
      costMicro: usedFallback ? 0 : 20,
    });

    if (!clientClosed) {
      writeSse(res, {
        type: 'done',
        reply: finalReply,
        products: ctx.matchedProducts,
        cards: ctx.cards,
        fallback: usedFallback,
      });
      res.end();
    }
  }));

  // ---------- 9. POST /:slug/rooms ----------
  router.post(
    '/:slug/rooms',
    maybeMultipart(roomUpload.fields([{ name: 'file', maxCount: 1 }, { name: 'room', maxCount: 1 }])),
    wrapAsync(async (req, res) => {
      const db = getDb();
      const tenant = req.tenant;
      const retentionDays = Number(req.tenantParsed.privacyConfig.roomRetentionDays) || 90;
      const now = new Date();
      const expiresAt = new Date(now.getTime() + retentionDays * 86400 * 1000).toISOString();

      const uploadedFile = req.files?.file?.[0] || req.files?.room?.[0] || req.file || null;
      const anonId = normalizeAnonId(req.body?.anonId || req.headers['x-anon-id']);
      const roomType = String(req.body?.roomType || 'living_room').trim();

      let roomUrl = '';
      let imageSha256 = '';
      let width = 0;
      let height = 0;

      if (uploadedFile && Buffer.isBuffer(uploadedFile.buffer) && uploadedFile.buffer.length > 0) {
        const roomDir = path.join(UPLOADS_DIR, 'tenants', tenant.id, 'rooms');
        fs.mkdirSync(roomDir, { recursive: true });

        let outBuf = uploadedFile.buffer;
        let ext = 'jpg';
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
            // 保留原始 buffer
            const mimeExt = (uploadedFile.mimetype || '').split('/')[1];
            ext = ['png', 'webp', 'gif'].includes(mimeExt) ? mimeExt : 'jpg';
          }
        } else {
          const mimeExt = (uploadedFile.mimetype || '').split('/')[1];
          ext = ['png', 'webp', 'gif'].includes(mimeExt) ? mimeExt : 'jpg';
        }

        imageSha256 = crypto.createHash('sha256').update(outBuf).digest('hex');
        const filename = `${crypto.randomUUID()}.${ext}`;
        fs.writeFileSync(path.join(roomDir, filename), outBuf);
        roomUrl = `/uploads/tenants/${tenant.id}/rooms/${filename}`;
      } else if (req.body?.sampleRoomId) {
        const sample = STARTER_ROOMS.find((r) => r.id === String(req.body.sampleRoomId).trim());
        if (!sample) {
          return fail(res, 400, '未找到对应的示例房间');
        }
        roomUrl = sample.url;
        const localCandidates = [
          path.join(ROOT_DIR, 'src', sample.url.replace(/^\/+/, '')),
          path.join(ROOT_DIR, 'public', sample.url.replace(/^\/+/, '')),
        ];
        const localFile = localCandidates.find((p) => fs.existsSync(p));
        const fileBuf = localFile ? fs.readFileSync(localFile) : Buffer.from(sample.url, 'utf8');
        imageSha256 = crypto.createHash('sha256').update(fileBuf).digest('hex');
      } else {
        return fail(res, 400, '请上传房间照片或选择一个示例房间');
      }

      const roomId = newId('room');
      db.prepare(`
        INSERT INTO rooms (
          id, tenant_id, user_id, anon_id, room_type, image_url, image_sha256,
          width, height, ai_analysis_json, expires_at, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, '{}', ?, ?)
      `).run(
        roomId,
        tenant.id,
        req.customerSession?.userId || null,
        anonId || null,
        roomType,
        roomUrl,
        imageSha256,
        width,
        height,
        expiresAt,
        now.toISOString()
      );

      return ok(res, {
        roomId,
        roomUrl,
        sha256: imageSha256,
        width,
        height,
      }, 201);
    })
  );

  // ---------- 10. POST /:slug/tryon/jobs ----------
  router.post('/:slug/tryon/jobs', wrapAsync(async (req, res) => {
    const db = getDb();
    const tenant = req.tenant;

    if (req.tenantParsed.privacyConfig.tryonEnabled === false) {
      return fail(res, 403, '当前展厅已暂停 AI 试摆功能，欢迎联系顾问预约到店看实物');
    }

    const {
      productId,
      skuId = null,
      roomId = null,
      roomUrl = '',
      presetId = 'default',
      customPrompt = '',
      qualityTier = 'standard',
      anonId: rawAnonId = '',
    } = req.body || {};

    if (!productId) {
      return fail(res, 400, '请选择要试摆的商品');
    }

    // 严格租户隔离：商品必须属于本租户（自有或有效认领），跨租户商品 ID 必须返 404！
    const found = findTenantAccessibleProduct(db, tenant.id, productId);
    if (!found) {
      return fail(res, 404, '未找到该商品或该商品不属于当前展厅');
    }

    if (found.product.showroom_level === 'passcode' && !req.passcodeUnlocked) {
      return fail(res, 403, '该款为私密新品，请先输入展厅口令解锁后再试摆');
    }

    // 若指定 roomId，必须校验属于当前租户
    let resolvedRoomUrl = String(roomUrl || '').trim();
    if (roomId) {
      const roomRow = db.prepare('SELECT id, image_url FROM rooms WHERE id = ? AND tenant_id = ?').get(String(roomId), tenant.id);
      if (!roomRow) {
        return fail(res, 404, '未找到该房间照片或不属于当前展厅');
      }
      resolvedRoomUrl = roomRow.image_url;
    } else if (!resolvedRoomUrl) {
      resolvedRoomUrl = STARTER_ROOMS[0].url;
    }

    const anonId = normalizeAnonId(rawAnonId || req.headers['x-anon-id']);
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
      });
    }

    const result = await enqueueTryonJob({
      tenantId: tenant.id,
      userId: customerUserId,
      anonId: anonId || null,
      productId: found.effectiveProductId,
      sourceProductId: found.isSourced ? found.product.id : null,
      skuId,
      roomId: roomId || null,
      roomUrl: resolvedRoomUrl,
      productImageUrl: found.product.cover_image,
      productName: found.effectiveName,
      presetId,
      customPrompt,
      qualityTier,
    });

    if (!result.cacheHit && quotaCheck.ipKey) {
      anonIpTryonHits.set(quotaCheck.ipKey, (anonIpTryonHits.get(quotaCheck.ipKey) || 0) + 1);
    }

    const job = getTryonJob(result.jobId, tenant.id);
    return ok(res, {
      jobId: result.jobId,
      status: result.status,
      progressPct: result.progressPct,
      stageText: result.stageText,
      cacheHit: result.cacheHit,
      job,
    }, 201);
  }));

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
    });
    return ok(res, { jobs });
  }));

  // ---------- 12. GET /:slug/tryon/jobs/:jobId ----------
  router.get('/:slug/tryon/jobs/:jobId', wrapAsync(async (req, res) => {
    const job = getTryonJob(req.params.jobId, req.tenant.id);
    if (!job) {
      return fail(res, 404, '未找到该试摆任务');
    }
    return ok(res, { job });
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
      writeSse(res, job, job.status);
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
      writeSse(res, evt.data, evt.event);
      if (evt.event === 'completed' || evt.event === 'failed') {
        cleanup();
        res.end();
      }
    });
  }));

  // ---------- 14. POST /:slug/leads ----------
  router.post('/:slug/leads', wrapAsync(async (req, res) => {
    const db = getDb();
    const tenant = req.tenant;
    const body = req.body || {};

    const leadType = ALLOWED_PUBLIC_LEAD_TYPES.has(body.leadType) ? body.leadType : 'appointment';
    const customerName = String(body.customerName || body.name || req.customerSession?.nickname || '').trim();
    const customerPhone = String(body.customerPhone || body.phone || req.customerSession?.phone || '').trim();
    const address = String(body.address || '').trim();
    const visitDate = String(body.visitDate || '').trim();
    const visitSlot = String(body.visitSlot || '').trim();
    const intentItems = Array.isArray(body.intentItems) ? body.intentItems : [];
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

    res.append(
      'Set-Cookie',
      `pf_lead_unlocked_${tenant.slug}=1; Path=/; HttpOnly; SameSite=Lax; Max-Age=${30 * 86400}`
    );

    return ok(res, {
      id: radarRes.leadId,
      lead: formatLeadRow(row),
      receiptToken,
      leadUnlocked: true,
    }, 201);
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
      req.customerSession?.phone || '',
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

  router.get('/:slug/scenes', wrapAsync(async (req, res) => {
    const db = getDb();
    const tenant = req.tenant;
    const anonId = normalizeAnonId(req.query.anonId || req.headers['x-anon-id']);

    let rows = [];
    if (req.customerSession) {
      rows = db.prepare(`
        SELECT * FROM scenes
        WHERE tenant_id = ? AND (user_id = ? OR customer_phone = ?)
        ORDER BY created_at DESC
        LIMIT 30
      `).all(tenant.id, req.customerSession.userId, req.customerSession.phone);
    } else if (anonId) {
      rows = db.prepare(`
        SELECT * FROM scenes
        WHERE tenant_id = ? AND anon_id = ?
        ORDER BY created_at DESC
        LIMIT 30
      `).all(tenant.id, anonId);
    }

    return ok(res, { scenes: rows.map((r) => formatSceneRow(r)) });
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

  router.post('/:slug/scenes/shared/:shareToken/vote', wrapAsync(async (req, res) => {
    const db = getDb();
    const shareToken = String(req.params.shareToken || '').trim();
    const row = db.prepare(`
      SELECT * FROM scenes
      WHERE share_token = ? AND tenant_id = ?
      LIMIT 1
    `).get(shareToken, req.tenant.id);

    if (!row) {
      return fail(res, 404, '未找到该分享搭配方案');
    }

    const rawIdx = req.body?.itemIndex;
    const itemIndex = Number.isInteger(Number(rawIdx)) && Number(rawIdx) >= 0 ? Number(rawIdx) : 0;
    const voterName = String(req.body?.voterName || '家人').trim().slice(0, 24) || '家人';
    const comment = String(req.body?.comment || '').trim().slice(0, 200);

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

    db.prepare('UPDATE scenes SET votes_json = ? WHERE id = ? AND tenant_id = ?').run(
      JSON.stringify(nextVotes),
      row.id,
      req.tenant.id
    );

    return ok(res, {
      sceneId: row.id,
      shareToken,
      votes: nextVotes,
    });
  }));

  return router;
}

const tenantPublicRouter = createTenantPublicRouter();
export default tenantPublicRouter;
