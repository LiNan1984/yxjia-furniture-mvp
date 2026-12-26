/**
 * 多租户家具 AI 平台核心 SQLite 数据层（Node 22 原生 node:sqlite）
 *
 * 特性：
 * - 零外部原生编译依赖，直接使用 Node 22 内置 DatabaseSync
 * - 支持 WAL 模式、外键约束、busy_timeout，支持 :memory: 及任意测试隔离路径
 * - 完整建齐 15 张业务主表 + 3 张鉴权/邀请辅助表（共 18 表）与全部联合索引
 * - 幂等种子初始化：3 个风格鲜明租户（yinxing / longjiang-muye / nankang-songhe）+ 1 个平台超管 + 厂带店示范授权链
 */

import { DatabaseSync } from 'node:sqlite';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { deriveThemeTokens } from '../services/theme.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const ROOT_DIR = path.resolve(__dirname, '../../..');
const DEFAULT_DB_PATH = path.join(ROOT_DIR, 'data', 'platform.sqlite');

let dbInstance = null;
let currentDbPath = null;
let initializedPaths = new Set();

export function safeJsonParse(str, fallback = null) {
  if (str === null || str === undefined) return fallback;
  if (typeof str !== 'string') return str;
  const trimmed = str.trim();
  if (!trimmed) return fallback;
  try {
    return JSON.parse(trimmed);
  } catch {
    return fallback;
  }
}

export function newId(prefix = 'id') {
  const cleanPrefix = String(prefix || 'id').replace(/[^a-zA-Z0-9_]/g, '');
  const ts = Date.now().toString(36);
  const rand = crypto.randomBytes(6).toString('hex');
  return `${cleanPrefix}_${ts}_${rand}`;
}

function hashSeedPassword(plain) {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(String(plain), salt, 64).toString('hex');
  return `scrypt$${salt}$${derived}`;
}

export function parsePriceTextToFen(priceText) {
  if (typeof priceText === 'number' && Number.isFinite(priceText)) {
    return Math.max(0, Math.round(priceText));
  }
  const text = String(priceText || '').trim();
  if (!text) return 0;
  // 匹配 "¥3xxx 起" → 3000 元
  const maskedMatch = text.match(/(\d)\s*[xX]{3}/);
  if (maskedMatch) {
    return parseInt(maskedMatch[1], 10) * 1000 * 100;
  }
  const masked2Match = text.match(/(\d{2})\s*[xX]{2}/);
  if (masked2Match) {
    return parseInt(masked2Match[1], 10) * 100 * 100;
  }
  // 匹配具体数字 "¥2899起" / "4,980元"
  const numMatch = text.replace(/,/g, '').match(/(\d{3,6})/);
  if (numMatch) {
    return parseInt(numMatch[1], 10) * 100;
  }
  return 0;
}

export function parseSizeTextToMm(sizeText) {
  const text = String(sizeText || '');
  const matches = [...text.matchAll(/(\d+(?:\.\d+)?)\s*(米|m|M|厘米|cm|CM|毫米|mm|MM)/g)];
  const toMm = (val, unit) => {
    const n = parseFloat(val);
    if (!Number.isFinite(n)) return 0;
    if (unit === '米' || unit.toLowerCase() === 'm') return Math.round(n * 1000);
    if (unit === '厘米' || unit.toLowerCase() === 'cm') return Math.round(n * 10);
    return Math.round(n);
  };
  const dims = matches.map((m) => toMm(m[1], m[2])).filter((v) => v > 0);
  return {
    lengthMm: dims[0] || 0,
    widthMm: dims[1] || 0,
    heightMm: dims[2] || 0,
  };
}

function inferFurnitureTags(text) {
  const styleDict = ['新中式', '意式', '极简', '轻奢', '现代简约', '奶油风', '美式', '宋韵', '东方禅意', '复古', '中古'];
  const materialDict = ['真皮', '头层牛皮', '纳帕', '生态皮', '科技布', '雪尼尔', '亚麻', '天鹅绒', '布艺', '实木', '黑胡桃', '原木', '岩板', '落叶松', '海绵', '鹅绒', '榫卯'];
  const sceneDict = ['客厅', '卧室', '餐厅', '大户型', '小户型', '大横厅', '贵妃位', '转角', '三人位', '双人床'];

  const pick = (dict) => dict.filter((kw) => text.includes(kw));
  return {
    styleTags: pick(styleDict),
    materialTags: pick(materialDict),
    sceneTags: pick(sceneDict),
  };
}

export function buildProductSearchText(p) {
  const parts = [
    p.name,
    p.subtitle,
    p.category_id || p.category,
    p.size_text || p.size,
    p.description,
    p.suitable_for,
    p.placement_tip,
    ...(Array.isArray(p.highlights) ? p.highlights : safeJsonParse(p.highlights_json, [])),
    ...(Array.isArray(p.styleTags) ? p.styleTags : safeJsonParse(p.style_tags_json, [])),
    ...(Array.isArray(p.materialTags) ? p.materialTags : safeJsonParse(p.material_tags_json, [])),
    ...(Array.isArray(p.sceneTags) ? p.sceneTags : safeJsonParse(p.scene_tags_json, [])),
  ];
  return parts.filter(Boolean).join(' ').replace(/\s+/g, ' ').trim();
}

function makeInlineSvgDataUri(svg) {
  return `data:image/svg+xml;base64,${Buffer.from(svg, 'utf8').toString('base64')}`;
}

function buildSeedPortraitUri({ bg, accent, ink, title, subtitle, initial, variant }) {
  if (variant === 'craft_seal') {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="420" height="520" viewBox="0 0 420 520">
      <rect width="420" height="520" fill="${bg}"/>
      <rect x="24" y="24" width="372" height="472" rx="18" fill="none" stroke="${ink}" stroke-opacity="0.24" stroke-width="1.5"/>
      <circle cx="210" cy="205" r="112" fill="${accent}" fill-opacity="0.16" stroke="${ink}" stroke-width="2"/>
      <circle cx="210" cy="205" r="92" fill="none" stroke="${ink}" stroke-dasharray="4 6" stroke-width="1.2"/>
      <rect x="150" y="145" width="120" height="120" rx="14" fill="#9E3B33"/>
      <rect x="158" y="153" width="104" height="104" rx="10" fill="none" stroke="#F7F5F0" stroke-width="2"/>
      <text x="210" y="226" text-anchor="middle" font-size="62" font-family="serif" fill="#F7F5F0" font-weight="700">${initial}</text>
      <text x="210" y="380" text-anchor="middle" font-size="26" font-family="sans-serif" fill="#2C2C2C" font-weight="600">${title}</text>
      <text x="210" y="416" text-anchor="middle" font-size="14" font-family="sans-serif" fill="#77726C">${subtitle}</text>
      <line x1="150" y1="444" x2="270" y2="444" stroke="${accent}" stroke-width="2"/>
    </svg>`;
    return makeInlineSvgDataUri(svg);
  }
  if (variant === 'kinfolk_minimal') {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="420" height="520" viewBox="0 0 420 520">
      <rect width="420" height="520" fill="${bg}"/>
      <path d="M90 420 V190 A120 120 0 0 1 330 190 V420" fill="${accent}" fill-opacity="0.14"/>
      <circle cx="210" cy="172" r="46" fill="none" stroke="#2C2C2C" stroke-width="2.2"/>
      <path d="M138 320 C142 252 278 252 282 320" fill="none" stroke="#2C2C2C" stroke-width="2.2" stroke-linecap="round"/>
      <circle cx="272" cy="138" r="18" fill="${accent}" fill-opacity="0.55"/>
      <text x="210" y="388" text-anchor="middle" font-size="24" font-family="sans-serif" fill="#2C2C2C" font-weight="600">${title}</text>
      <text x="210" y="420" text-anchor="middle" font-size="14" font-family="sans-serif" fill="#77726C">${subtitle}</text>
    </svg>`;
    return makeInlineSvgDataUri(svg);
  }
  // editorial_portrait
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="420" height="520" viewBox="0 0 420 520">
    <defs>
      <linearGradient id="edBg" x1="0" y1="0" x2="1" y2="1">
        <stop offset="0%" stop-color="${bg}"/>
        <stop offset="100%" stop-color="#E7E1D9"/>
      </linearGradient>
    </defs>
    <rect width="420" height="520" fill="url(#edBg)"/>
    <rect x="26" y="26" width="368" height="468" rx="14" fill="none" stroke="${ink}" stroke-opacity="0.28" stroke-width="1.2"/>
    <ellipse cx="210" cy="184" rx="74" ry="88" fill="${accent}" fill-opacity="0.26"/>
    <circle cx="210" cy="164" r="44" fill="${ink}" fill-opacity="0.82"/>
    <path d="M126 332 C132 254 288 254 294 332 Z" fill="${ink}" fill-opacity="0.88"/>
    <text x="210" y="178" text-anchor="middle" font-size="34" font-family="serif" fill="#F5F2EE" font-weight="600">${initial}</text>
    <text x="210" y="392" text-anchor="middle" font-size="25" font-family="serif" fill="#2C2C2C" font-weight="600">${title}</text>
    <text x="210" y="424" text-anchor="middle" font-size="13" font-family="sans-serif" fill="#77726C" letter-spacing="1.5">${subtitle}</text>
    <line x1="168" y1="450" x2="252" y2="450" stroke="${ink}" stroke-width="1.5"/>
  </svg>`;
  return makeInlineSvgDataUri(svg);
}

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS tenants (
  id TEXT PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  custom_domain TEXT,
  name TEXT NOT NULL,
  slogan TEXT NOT NULL DEFAULT '',
  tenant_type TEXT NOT NULL DEFAULT 'retailer' CHECK (tenant_type IN ('factory', 'retailer', 'hybrid')),
  industry_belt TEXT NOT NULL DEFAULT '',
  city TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('pending_review', 'active', 'suspended')),
  verify_status TEXT NOT NULL DEFAULT 'verified',
  contact_phone TEXT NOT NULL DEFAULT '',
  contact_wechat TEXT NOT NULL DEFAULT '',
  address TEXT NOT NULL DEFAULT '',
  business_hours TEXT NOT NULL DEFAULT '09:00 - 20:00',
  theme_config_json TEXT NOT NULL DEFAULT '{}',
  pricing_policy_json TEXT NOT NULL DEFAULT '{}',
  privacy_config_json TEXT NOT NULL DEFAULT '{}',
  notify_config_json TEXT NOT NULL DEFAULT '{}',
  fabric_palette_json TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  phone TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  nickname TEXT NOT NULL DEFAULT '',
  avatar_url TEXT NOT NULL DEFAULT '',
  is_platform_admin INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'active',
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS tenant_members (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK (role IN ('owner', 'operator', 'guide', 'dealer')),
  dealer_tier TEXT NOT NULL DEFAULT '',
  dealer_company TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'active',
  created_at TEXT NOT NULL,
  UNIQUE(tenant_id, user_id)
);

CREATE TABLE IF NOT EXISTS avatars (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  role_title TEXT NOT NULL DEFAULT '',
  role_type TEXT NOT NULL DEFAULT 'retail_guide' CHECK (role_type IN ('retail_guide', 'b2b_manager', 'after_sales')),
  style_track TEXT NOT NULL DEFAULT 'friendly' CHECK (style_track IN ('friendly', 'editorial_portrait', 'kinfolk_minimal', 'craft_seal', 'mascot')),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('draft', 'active', 'archived')),
  is_default INTEGER NOT NULL DEFAULT 0,
  bound_categories_json TEXT NOT NULL DEFAULT '[]',
  portrait_url TEXT NOT NULL DEFAULT '',
  avatar_thumb_url TEXT NOT NULL DEFAULT '',
  expressions_json TEXT NOT NULL DEFAULT '{}',
  persona_prompt TEXT NOT NULL DEFAULT '',
  greeting_text TEXT NOT NULL DEFAULT '',
  quick_questions_json TEXT NOT NULL DEFAULT '[]',
  forbid_rules_json TEXT NOT NULL DEFAULT '[]',
  voice_provider TEXT NOT NULL DEFAULT 'doubao',
  voice_id TEXT NOT NULL DEFAULT 'zh_female_warm',
  dialect TEXT NOT NULL DEFAULT 'mandarin',
  cloned_voice_sample TEXT NOT NULL DEFAULT '',
  speech_rate REAL NOT NULL DEFAULT 1.0,
  bundle_version INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS products (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  legacy_code TEXT,
  category_id TEXT NOT NULL DEFAULT 'sofa',
  name TEXT NOT NULL,
  subtitle TEXT NOT NULL DEFAULT '',
  style_tags_json TEXT NOT NULL DEFAULT '[]',
  material_tags_json TEXT NOT NULL DEFAULT '[]',
  scene_tags_json TEXT NOT NULL DEFAULT '[]',
  min_retail_price_fen INTEGER NOT NULL DEFAULT 0,
  max_retail_price_fen INTEGER NOT NULL DEFAULT 0,
  wholesale_price_fen INTEGER NOT NULL DEFAULT 0,
  cost_price_fen INTEGER NOT NULL DEFAULT 0,
  display_price_text TEXT NOT NULL DEFAULT '',
  length_mm INTEGER NOT NULL DEFAULT 0,
  width_mm INTEGER NOT NULL DEFAULT 0,
  height_mm INTEGER NOT NULL DEFAULT 0,
  size_text TEXT NOT NULL DEFAULT '',
  description TEXT NOT NULL DEFAULT '',
  highlights_json TEXT NOT NULL DEFAULT '[]',
  suitable_for TEXT NOT NULL DEFAULT '',
  placement_tip TEXT NOT NULL DEFAULT '',
  cover_image TEXT NOT NULL DEFAULT '',
  gallery_json TEXT NOT NULL DEFAULT '[]',
  craft_proof_json TEXT NOT NULL DEFAULT '{}',
  showroom_level TEXT NOT NULL DEFAULT 'public' CHECK (showroom_level IN ('public', 'passcode', 'vip_dealer')),
  status TEXT NOT NULL DEFAULT 'on_sale' CHECK (status IN ('draft', 'on_sale', 'off_shelf')),
  sort_order INTEGER NOT NULL DEFAULT 100,
  search_text TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS product_skus (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  product_id TEXT NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  sku_code TEXT NOT NULL,
  spec_label TEXT NOT NULL DEFAULT '',
  attrs_json TEXT NOT NULL DEFAULT '{}',
  length_mm INTEGER NOT NULL DEFAULT 0,
  width_mm INTEGER NOT NULL DEFAULT 0,
  height_mm INTEGER NOT NULL DEFAULT 0,
  retail_price_fen INTEGER NOT NULL DEFAULT 0,
  wholesale_price_fen INTEGER NOT NULL DEFAULT 0,
  cost_price_fen INTEGER NOT NULL DEFAULT 0,
  stock_qty INTEGER NOT NULL DEFAULT 0,
  stock_mode TEXT NOT NULL DEFAULT 'in_stock',
  lead_time_days INTEGER NOT NULL DEFAULT 7,
  sku_image TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'active',
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS tenant_supply_links (
  id TEXT PRIMARY KEY,
  factory_tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  retailer_tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  invite_code TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('pending', 'active', 'revoked')),
  default_markup_ratio REAL NOT NULL DEFAULT 1.8,
  price_rounding TEXT NOT NULL DEFAULT 'end_99' CHECK (price_rounding IN ('none', 'round_100', 'end_99')),
  allowed_categories_json TEXT NOT NULL DEFAULT '[]',
  ai_cost_payer TEXT NOT NULL DEFAULT 'retailer' CHECK (ai_cost_payer IN ('retailer', 'factory_subsidy')),
  created_at TEXT NOT NULL,
  UNIQUE(factory_tenant_id, retailer_tenant_id)
);

CREATE TABLE IF NOT EXISTS store_catalog_listings (
  id TEXT PRIMARY KEY,
  retailer_tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  factory_tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  source_product_id TEXT NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  is_visible INTEGER NOT NULL DEFAULT 1,
  custom_name TEXT NOT NULL DEFAULT '',
  custom_retail_fen INTEGER,
  custom_price_text TEXT NOT NULL DEFAULT '',
  sort_order INTEGER NOT NULL DEFAULT 100,
  updated_at TEXT NOT NULL,
  UNIQUE(retailer_tenant_id, source_product_id)
);

CREATE TABLE IF NOT EXISTS rooms (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  user_id TEXT,
  anon_id TEXT,
  room_type TEXT NOT NULL DEFAULT 'living_room',
  image_url TEXT NOT NULL,
  image_sha256 TEXT NOT NULL,
  width INTEGER NOT NULL DEFAULT 0,
  height INTEGER NOT NULL DEFAULT 0,
  ai_analysis_json TEXT NOT NULL DEFAULT '{}',
  expires_at TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS tryon_jobs (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  user_id TEXT,
  anon_id TEXT,
  source_product_id TEXT,
  product_id TEXT,
  sku_id TEXT,
  room_id TEXT,
  room_url TEXT NOT NULL DEFAULT '',
  product_image_url TEXT NOT NULL DEFAULT '',
  preset_id TEXT NOT NULL DEFAULT '',
  custom_prompt TEXT NOT NULL DEFAULT '',
  cache_key TEXT NOT NULL,
  cache_hit INTEGER NOT NULL DEFAULT 0,
  quality_tier TEXT NOT NULL DEFAULT 'standard',
  status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running', 'completed', 'failed')),
  progress_pct INTEGER NOT NULL DEFAULT 0,
  stage_text TEXT NOT NULL DEFAULT '',
  provider TEXT NOT NULL DEFAULT '',
  model_id TEXT NOT NULL DEFAULT '',
  result_image_url TEXT NOT NULL DEFAULT '',
  result_grade TEXT NOT NULL DEFAULT '',
  size_check_text TEXT NOT NULL DEFAULT '',
  error_message TEXT NOT NULL DEFAULT '',
  cost_micro_cny INTEGER NOT NULL DEFAULT 0,
  latency_ms INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  finished_at TEXT
);

CREATE TABLE IF NOT EXISTS leads_appointments (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  lead_type TEXT NOT NULL DEFAULT 'appointment' CHECK (lead_type IN ('appointment', 'swatch_sample', 'live_walk', 'spec_confirm', 'order_intent', 'tryon_radar')),
  customer_user_id TEXT,
  anon_id TEXT,
  customer_name TEXT NOT NULL DEFAULT '',
  customer_phone TEXT NOT NULL DEFAULT '',
  address TEXT NOT NULL DEFAULT '',
  visit_date TEXT NOT NULL DEFAULT '',
  visit_slot TEXT NOT NULL DEFAULT '',
  intent_items_json TEXT NOT NULL DEFAULT '[]',
  payload_json TEXT NOT NULL DEFAULT '{}',
  chat_summary TEXT NOT NULL DEFAULT '',
  source_channel TEXT NOT NULL DEFAULT 'h5',
  status TEXT NOT NULL DEFAULT 'new' CHECK (status IN ('new', 'contacted', 'visited', 'won', 'lost')),
  note TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS scenes (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  user_id TEXT,
  anon_id TEXT,
  customer_phone TEXT NOT NULL DEFAULT '',
  title TEXT NOT NULL DEFAULT '',
  room_url TEXT NOT NULL DEFAULT '',
  items_json TEXT NOT NULL DEFAULT '[]',
  share_token TEXT UNIQUE,
  votes_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS subscriptions (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL UNIQUE REFERENCES tenants(id) ON DELETE CASCADE,
  plan_code TEXT NOT NULL DEFAULT 'trial' CHECK (plan_code IN ('trial', 'store_398', 'standard_2480', 'factory_6800', 'flagship_19800')),
  status TEXT NOT NULL DEFAULT 'active',
  annual_price_fen INTEGER NOT NULL DEFAULT 0,
  quota_tryon_total INTEGER NOT NULL DEFAULT 50,
  quota_tryon_used INTEGER NOT NULL DEFAULT 0,
  quota_chat_total INTEGER NOT NULL DEFAULT 2000,
  quota_chat_used INTEGER NOT NULL DEFAULT 0,
  quota_sku_limit INTEGER NOT NULL DEFAULT 30,
  quota_avatar_limit INTEGER NOT NULL DEFAULT 1,
  addon_tryon_balance INTEGER NOT NULL DEFAULT 0,
  period_start TEXT NOT NULL,
  period_end TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS usage_ledger (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  event_type TEXT NOT NULL,
  ref_id TEXT NOT NULL DEFAULT '',
  provider TEXT NOT NULL DEFAULT '',
  model_id TEXT NOT NULL DEFAULT '',
  units REAL NOT NULL DEFAULT 1,
  unit_type TEXT NOT NULL DEFAULT 'call',
  upstream_cost_micro INTEGER NOT NULL DEFAULT 0,
  billed_quota_delta INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS voice_admin_ops (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  actor_user_id TEXT,
  raw_command TEXT NOT NULL,
  diff_json TEXT NOT NULL DEFAULT '[]',
  rollback_snapshot_json TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'preview' CHECK (status IN ('preview', 'applied', 'undone')),
  created_at TEXT NOT NULL,
  applied_at TEXT,
  expires_at TEXT
);

CREATE TABLE IF NOT EXISTS sessions (
  token TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  tenant_id TEXT,
  scope TEXT NOT NULL CHECK (scope IN ('customer', 'studio', 'ops')),
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sms_codes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  phone TEXT NOT NULL,
  code TEXT NOT NULL,
  purpose TEXT NOT NULL DEFAULT 'login',
  expires_at TEXT NOT NULL,
  used INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS dealer_invites (
  code TEXT PRIMARY KEY,
  factory_tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  default_markup_ratio REAL NOT NULL DEFAULT 1.8,
  ai_cost_payer TEXT NOT NULL DEFAULT 'retailer' CHECK (ai_cost_payer IN ('retailer', 'factory_subsidy')),
  max_uses INTEGER NOT NULL DEFAULT 50,
  used_count INTEGER NOT NULL DEFAULT 0,
  expires_at TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS biometric_consents (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  avatar_id TEXT REFERENCES avatars(id) ON DELETE SET NULL,
  subject_name TEXT NOT NULL,
  subject_phone TEXT NOT NULL DEFAULT '',
  consent_type TEXT NOT NULL CHECK (consent_type IN ('voice_clone', 'portrait_likeness', 'both')),
  proof_hash TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked')),
  consented_at TEXT NOT NULL,
  revoked_at TEXT
);

CREATE TABLE IF NOT EXISTS ip_takedown_tickets (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  product_id TEXT REFERENCES products(id) ON DELETE SET NULL,
  complainant_name TEXT NOT NULL,
  patent_no TEXT NOT NULL DEFAULT '',
  evidence_summary TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'received' CHECK (status IN ('received', 'hidden', 'counter_notified', 'resolved', 'restored')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS privacy_consent_logs (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  user_id TEXT,
  anon_id TEXT NOT NULL DEFAULT '',
  consent_scope TEXT NOT NULL DEFAULT 'room_photo_tryon',
  policy_version TEXT NOT NULL DEFAULT 'v1.0',
  consented_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS staff_handover_logs (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  from_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  to_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  actor_user_id TEXT,
  transferred_leads INTEGER NOT NULL DEFAULT 0,
  revoked_sessions INTEGER NOT NULL DEFAULT 0,
  deactivated_source INTEGER NOT NULL DEFAULT 1,
  reason TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS briefing_dispatches (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  briefing_date TEXT NOT NULL,
  channel TEXT NOT NULL DEFAULT 'local_preview',
  status TEXT NOT NULL DEFAULT 'sent',
  summary_json TEXT NOT NULL DEFAULT '{}',
  sent_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_tenants_domain ON tenants(custom_domain);
CREATE INDEX IF NOT EXISTS idx_tenants_status ON tenants(status, tenant_type);
CREATE INDEX IF NOT EXISTS idx_tenant_members_user ON tenant_members(user_id, status);
CREATE INDEX IF NOT EXISTS idx_tenant_members_tenant_role ON tenant_members(tenant_id, role, status);
CREATE INDEX IF NOT EXISTS idx_avatars_tenant_status ON avatars(tenant_id, status, is_default);
CREATE INDEX IF NOT EXISTS idx_products_tenant_cat_status ON products(tenant_id, category_id, status, sort_order);
CREATE INDEX IF NOT EXISTS idx_products_tenant_legacy ON products(tenant_id, legacy_code);
CREATE INDEX IF NOT EXISTS idx_products_tenant_price ON products(tenant_id, min_retail_price_fen, length_mm);
CREATE INDEX IF NOT EXISTS idx_skus_tenant_product ON product_skus(tenant_id, product_id, status);
CREATE INDEX IF NOT EXISTS idx_supply_retailer ON tenant_supply_links(retailer_tenant_id, status);
CREATE INDEX IF NOT EXISTS idx_supply_factory ON tenant_supply_links(factory_tenant_id, status);
CREATE INDEX IF NOT EXISTS idx_listings_retailer_visible ON store_catalog_listings(retailer_tenant_id, is_visible, sort_order);
CREATE INDEX IF NOT EXISTS idx_listings_source ON store_catalog_listings(source_product_id);
CREATE INDEX IF NOT EXISTS idx_rooms_tenant_sha ON rooms(tenant_id, image_sha256);
CREATE INDEX IF NOT EXISTS idx_tryon_cache ON tryon_jobs(tenant_id, cache_key, status);
CREATE INDEX IF NOT EXISTS idx_tryon_tenant_created ON tryon_jobs(tenant_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_tryon_source_cache ON tryon_jobs(source_product_id, cache_key, status);
CREATE INDEX IF NOT EXISTS idx_leads_tenant_status ON leads_appointments(tenant_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_leads_tenant_type ON leads_appointments(tenant_id, lead_type, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_scenes_tenant_created ON scenes(tenant_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_usage_tenant_created ON usage_ledger(tenant_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_voice_ops_tenant ON voice_admin_ops(tenant_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id, scope);
CREATE INDEX IF NOT EXISTS idx_sms_phone_purpose ON sms_codes(phone, purpose, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_handover_tenant ON staff_handover_logs(tenant_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_briefing_tenant_date ON briefing_dispatches(tenant_id, briefing_date);
`;

/**
 * 端云协同增量表（参考 SPEC §6.4）：
 *   inference_tasks / edge_telemetry_events / artifact_manifests
 * 三张表全部带 tenant_id 联合索引，租户隔离；仅 CREATE TABLE IF NOT EXISTS，
 * 绝不修改既有 21 张表结构；在 sqlite.js createTables 之外由 edge-config 模块独立调用。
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
 * 必须在 initPlatformDb 之后调用一次；多租户场景下由 mountPlatform 统一拉起。
 * 本函数独立于既有 createTables，绝不修改既有 21 张表结构。
 */
export function initEdgeTables(dbOverride = null) {
  const dbTarget = dbOverride || getDb();
  if (!dbTarget) return { ok: false, error: 'db unavailable' };
  try {
    dbTarget.exec(EDGE_TABLES_SQL);
    edgeTablesInitialized = true;
    return { ok: true, tables: ['inference_tasks', 'edge_telemetry_events', 'artifact_manifests'] };
  } catch (err) {
    console.warn('[sqlite] initEdgeTables failed:', err?.message);
    return { ok: false, error: err?.message || 'init edge tables failed' };
  }
}

function ensureColumn(db, tableName, columnName, columnDefSql) {
  const cols = db.prepare(`PRAGMA table_info(${tableName})`).all();
  if (!cols.some((c) => c.name === columnName)) {
    db.exec(`ALTER TABLE ${tableName} ADD COLUMN ${columnName} ${columnDefSql};`);
  }
}

function runSchemaMigrations(db) {
  // P2 线索公海与导购离职交接增量列（幂等兼容既有 platform.sqlite）
  ensureColumn(db, 'leads_appointments', 'assigned_user_id', 'TEXT');
  ensureColumn(db, 'leads_appointments', 'claimed_at', 'TEXT');
  ensureColumn(db, 'leads_appointments', 'first_contacted_at', 'TEXT');
  ensureColumn(db, 'leads_appointments', 'reclaimed_count', 'INTEGER NOT NULL DEFAULT 0');
  db.exec('CREATE INDEX IF NOT EXISTS idx_leads_pool_claim ON leads_appointments(tenant_id, status, assigned_user_id, claimed_at);');

  // D04 长期体验增量表：租户隔离订单 + 试摆手机号索引（只增表，不改既有 21 张表结构）
  db.exec(`
    CREATE TABLE IF NOT EXISTS customer_orders (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
      user_id TEXT,
      anon_id TEXT,
      customer_name TEXT NOT NULL DEFAULT '',
      customer_phone TEXT NOT NULL DEFAULT '',
      product_id TEXT NOT NULL DEFAULT '',
      product_name TEXT NOT NULL DEFAULT '',
      product_price_fen INTEGER NOT NULL DEFAULT 0,
      address TEXT NOT NULL DEFAULT '',
      spec TEXT NOT NULL DEFAULT '',
      note TEXT NOT NULL DEFAULT '',
      quantity INTEGER NOT NULL DEFAULT 1,
      status TEXT NOT NULL DEFAULT '待联系',
      idempotency_key TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_customer_orders_idem
      ON customer_orders(tenant_id, idempotency_key) WHERE idempotency_key != '';
    CREATE INDEX IF NOT EXISTS idx_customer_orders_phone
      ON customer_orders(tenant_id, customer_phone, created_at DESC);
    CREATE TABLE IF NOT EXISTS tryon_phone_index (
      tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
      job_id TEXT NOT NULL,
      phone TEXT NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY (tenant_id, job_id, phone)
    );
    CREATE INDEX IF NOT EXISTS idx_tryon_phone_lookup
      ON tryon_phone_index(tenant_id, phone, created_at DESC);

    -- v2.2 商业价值 / 权限审计 / Trace / 语义缓存 / Token 经济性 / 长期记忆 增量表（零修改既有表）
    CREATE TABLE IF NOT EXISTS audit_logs (
      id TEXT PRIMARY KEY,
      tenant_id TEXT,
      actor_user_id TEXT NOT NULL DEFAULT '',
      actor_phone_masked TEXT NOT NULL DEFAULT '',
      actor_role TEXT NOT NULL DEFAULT '',
      action TEXT NOT NULL,
      target_type TEXT NOT NULL DEFAULT '',
      target_id TEXT NOT NULL DEFAULT '',
      diff_json TEXT NOT NULL DEFAULT '{}',
      trace_id TEXT NOT NULL DEFAULT '',
      ip TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_audit_logs_tenant_created ON audit_logs(tenant_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_audit_logs_action_created ON audit_logs(action, created_at DESC);

    CREATE TABLE IF NOT EXISTS trace_spans (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      trace_id TEXT NOT NULL,
      tenant_id TEXT NOT NULL DEFAULT '',
      span_name TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'ok',
      duration_ms REAL NOT NULL DEFAULT 0,
      meta_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_trace_spans_trace_id ON trace_spans(trace_id, id ASC);
    CREATE INDEX IF NOT EXISTS idx_trace_spans_tenant_created ON trace_spans(tenant_id, created_at DESC);

    CREATE TABLE IF NOT EXISTS response_cache_entries (
      cache_key TEXT PRIMARY KEY,
      domain TEXT NOT NULL,
      tenant_id TEXT NOT NULL,
      tenant_slug TEXT NOT NULL,
      entity_tag TEXT NOT NULL DEFAULT '',
      variant_tag TEXT NOT NULL DEFAULT '',
      value_json TEXT NOT NULL,
      hit_count INTEGER NOT NULL DEFAULT 0,
      saved_cost_micro INTEGER NOT NULL DEFAULT 0,
      ttl_sec INTEGER NOT NULL DEFAULT 1800,
      expires_at TEXT NOT NULL,
      created_at TEXT NOT NULL,
      last_hit_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_response_cache_tenant_domain ON response_cache_entries(tenant_slug, domain, expires_at);

    CREATE TABLE IF NOT EXISTS customer_profiles (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
      user_id TEXT NOT NULL,
      preferred_style TEXT NOT NULL DEFAULT '',
      budget_min_yuan INTEGER NOT NULL DEFAULT 0,
      budget_max_yuan INTEGER NOT NULL DEFAULT 0,
      room_type TEXT NOT NULL DEFAULT '',
      room_size_cm TEXT NOT NULL DEFAULT '',
      elderly_mode INTEGER NOT NULL DEFAULT 0,
      last_product_id TEXT NOT NULL DEFAULT '',
      last_product_name TEXT NOT NULL DEFAULT '',
      last_scene_id TEXT NOT NULL DEFAULT '',
      compare_ids_json TEXT NOT NULL DEFAULT '[]',
      updated_at TEXT NOT NULL,
      UNIQUE(tenant_id, user_id)
    );

    CREATE TABLE IF NOT EXISTS quote_sheets (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
      share_token TEXT NOT NULL UNIQUE,
      creator_user_id TEXT,
      anon_id TEXT NOT NULL DEFAULT '',
      customer_name TEXT NOT NULL DEFAULT '',
      customer_phone TEXT NOT NULL DEFAULT '',
      product_id TEXT NOT NULL,
      product_name TEXT NOT NULL,
      fabric_grade TEXT NOT NULL DEFAULT 'A',
      extra_cm INTEGER NOT NULL DEFAULT 0,
      chaise_side TEXT NOT NULL DEFAULT 'none',
      modules_json TEXT NOT NULL DEFAULT '[]',
      calc_result_json TEXT NOT NULL DEFAULT '{}',
      total_price_fen INTEGER NOT NULL DEFAULT 0,
      view_count INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'converted', 'expired')),
      coupon_code TEXT NOT NULL DEFAULT '',
      coupon_redeemed_at TEXT,
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_quote_sheets_tenant_created ON quote_sheets(tenant_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_quote_sheets_coupon ON quote_sheets(tenant_id, coupon_code);

    CREATE TABLE IF NOT EXISTS tenant_token_budgets (
      tenant_id TEXT PRIMARY KEY REFERENCES tenants(id) ON DELETE CASCADE,
      monthly_token_limit INTEGER NOT NULL DEFAULT 500000,
      monthly_cost_limit_micro INTEGER NOT NULL DEFAULT 5000000,
      alert_pct INTEGER NOT NULL DEFAULT 80,
      downgrade_on_exceed INTEGER NOT NULL DEFAULT 1,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS llm_usage_details (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
      trace_id TEXT NOT NULL DEFAULT '',
      route_tier TEXT NOT NULL,
      provider TEXT NOT NULL DEFAULT '',
      model_id TEXT NOT NULL DEFAULT '',
      prompt_tokens INTEGER NOT NULL DEFAULT 0,
      completion_tokens INTEGER NOT NULL DEFAULT 0,
      cached_tokens INTEGER NOT NULL DEFAULT 0,
      upstream_cost_micro INTEGER NOT NULL DEFAULT 0,
      saved_cost_micro INTEGER NOT NULL DEFAULT 0,
      ttft_ms REAL,
      total_ms REAL,
      cache_key TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_llm_usage_tenant_created ON llm_usage_details(tenant_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_llm_usage_trace_id ON llm_usage_details(trace_id);
  `);
  ensureColumn(db, 'response_cache_entries', 'unit_save_micro', 'INTEGER NOT NULL DEFAULT 0');
}

function resolveDbPath(customPath) {
  return customPath || process.env.PLATFORM_DB_PATH || DEFAULT_DB_PATH;
}

export function getDb(customPath) {
  const targetPath = resolveDbPath(customPath);
  if (dbInstance && currentDbPath === targetPath) {
    return dbInstance;
  }
  if (dbInstance) {
    try {
      dbInstance.close();
    } catch {
      // ignore close error
    }
    dbInstance = null;
  }

  if (targetPath !== ':memory:') {
    const dir = path.dirname(targetPath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
  }

  const db = new DatabaseSync(targetPath);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec('PRAGMA busy_timeout = 5000;');
  db.exec(SCHEMA_SQL);
  runSchemaMigrations(db);

  dbInstance = db;
  currentDbPath = targetPath;
  return dbInstance;
}

export function closeDb() {
  if (dbInstance) {
    try {
      dbInstance.close();
    } catch {
      // ignore
    }
    dbInstance = null;
    currentDbPath = null;
  }
}

const txDepthMap = new WeakMap();
let savepointSeq = 0;

export function withTransaction(fn, dbOverride = null) {
  const db = dbOverride || getDb();
  const depth = txDepthMap.get(db) || 0;
  let useSavepoint = depth > 0;
  const spName = `sp_${++savepointSeq}`;

  if (!useSavepoint) {
    try {
      db.exec('BEGIN IMMEDIATE');
    } catch (err) {
      if (/within a transaction/i.test(String(err?.message || ''))) {
        useSavepoint = true;
        db.exec(`SAVEPOINT ${spName}`);
      } else {
        throw err;
      }
    }
  } else {
    db.exec(`SAVEPOINT ${spName}`);
  }

  txDepthMap.set(db, depth + 1);
  try {
    const result = fn(db);
    if (useSavepoint) {
      db.exec(`RELEASE SAVEPOINT ${spName}`);
    } else {
      db.exec('COMMIT');
    }
    return result;
  } catch (err) {
    try {
      if (useSavepoint) {
        db.exec(`ROLLBACK TO SAVEPOINT ${spName}`);
        db.exec(`RELEASE SAVEPOINT ${spName}`);
      } else {
        db.exec('ROLLBACK');
      }
    } catch {
      // ignore rollback failure
    }
    throw err;
  } finally {
    const nextDepth = Math.max(0, (txDepthMap.get(db) || 1) - 1);
    if (nextDepth === 0) {
      txDepthMap.delete(db);
    } else {
      txDepthMap.set(db, nextDepth);
    }
  }
}

function loadLegacyYinxingProducts() {
  const productsFile = path.join(ROOT_DIR, 'data', 'products.json');
  if (!fs.existsSync(productsFile)) return [];
  try {
    const raw = JSON.parse(fs.readFileSync(productsFile, 'utf8'));
    return Array.isArray(raw.products) ? raw.products : [];
  } catch {
    return [];
  }
}

const DEFAULT_FABRIC_PALETTE = [
  {
    code: 'A',
    name: 'A级纳米防猫抓科技布',
    surchargeRatio: 0,
    extraPer10cmFen: 28000,
    colors: ['月光米白', '云雾浅灰', '燕麦奶咖', '雾霾蓝'],
    wearCycles: '50,000次耐磨',
  },
  {
    code: 'B',
    name: 'B级高克重雪尼尔提花',
    surchargeRatio: 0.15,
    extraPer10cmFen: 35000,
    colors: ['奶油杏', '暖岩灰', '苔藓绿', '落日焦糖'],
    wearCycles: '60,000次耐磨',
  },
  {
    code: 'C',
    name: 'C级超纤生态纳帕皮',
    surchargeRatio: 0.30,
    extraPer10cmFen: 42000,
    colors: ['大象灰', '意式棕', '暖砂白', '雾蓝灰'],
    wearCycles: '耐水解防刮',
  },
  {
    code: 'D',
    name: 'D级意大利进口头层纳帕牛皮',
    surchargeRatio: 0.55,
    extraPer10cmFen: 58000,
    colors: ['意式焦糖', '深邃炭咖', '象牙白', '复古马鞍棕'],
    wearCycles: '头层全粒面',
  },
];

/**
 * 幂等初始化多租户数据库表结构与 3 家高保真示范租户 + 平台超管
 */
export function initPlatformDb(customPath) {
  const db = getDb(customPath);
  const pathKey = resolveDbPath(customPath);

  const existing = db.prepare('SELECT COUNT(*) AS cnt FROM tenants').get();
  if (existing && existing.cnt > 0) {
    initializedPaths.add(pathKey);
    return { initialized: false, tenantCount: existing.cnt };
  }

  const now = new Date().toISOString();
  const oneYearLater = new Date(Date.now() + 365 * 86400 * 1000).toISOString();

  const yinxingTheme = deriveThemeTokens('#C8A86B', 'warm');
  const muyeTheme = deriveThemeTokens('#8B6F5C', 'warm');
  const songheTheme = deriveThemeTokens('#6B4E3D', 'warm');

  withTransaction((tx) => {
    const insertTenant = tx.prepare(`
      INSERT INTO tenants (
        id, slug, custom_domain, name, slogan, tenant_type, industry_belt, city,
        status, verify_status, contact_phone, contact_wechat, address, business_hours,
        theme_config_json, pricing_policy_json, privacy_config_json, notify_config_json,
        fabric_palette_json, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    const insertUser = tx.prepare(`
      INSERT INTO users (id, phone, password_hash, nickname, avatar_url, is_platform_admin, status, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);

    const insertMember = tx.prepare(`
      INSERT INTO tenant_members (id, tenant_id, user_id, role, dealer_tier, dealer_company, status, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);

    const insertSub = tx.prepare(`
      INSERT INTO subscriptions (
        id, tenant_id, plan_code, status, annual_price_fen,
        quota_tryon_total, quota_tryon_used, quota_chat_total, quota_chat_used,
        quota_sku_limit, quota_avatar_limit, addon_tryon_balance,
        period_start, period_end, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    const insertAvatar = tx.prepare(`
      INSERT INTO avatars (
        id, tenant_id, name, role_title, role_type, style_track, status, is_default,
        bound_categories_json, portrait_url, avatar_thumb_url, expressions_json,
        persona_prompt, greeting_text, quick_questions_json, forbid_rules_json,
        voice_provider, voice_id, dialect, cloned_voice_sample, speech_rate,
        bundle_version, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    const insertProduct = tx.prepare(`
      INSERT INTO products (
        id, tenant_id, legacy_code, category_id, name, subtitle,
        style_tags_json, material_tags_json, scene_tags_json,
        min_retail_price_fen, max_retail_price_fen, wholesale_price_fen, cost_price_fen,
        display_price_text, length_mm, width_mm, height_mm, size_text,
        description, highlights_json, suitable_for, placement_tip,
        cover_image, gallery_json, craft_proof_json, showroom_level,
        status, sort_order, search_text, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    const insertSku = tx.prepare(`
      INSERT INTO product_skus (
        id, tenant_id, product_id, sku_code, spec_label, attrs_json,
        length_mm, width_mm, height_mm, retail_price_fen, wholesale_price_fen,
        cost_price_fen, stock_qty, stock_mode, lead_time_days, sku_image, status, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    // ---------- 0. 平台超管账号 ----------
    insertUser.run(
      'u_ops_admin',
      '13800000001',
      hashSeedPassword('ops123456'),
      '平台运营总管',
      '',
      1,
      'active',
      now
    );

    // ---------- 1. 种子租户一：yinxing（银杏家具体验店，零售门店） ----------
    const yinxingId = 't_yinxing';
    insertTenant.run(
      yinxingId,
      'yinxing',
      null,
      '银杏家具体验店',
      '时光不负此行',
      'retailer',
      '陕西商洛县域体验店',
      '柞水县',
      'active',
      'verified',
      '13359140982',
      '同号 13359140982',
      '陕西省商洛市柞水县乾佑街道 农机路河西',
      '09:00 – 20:00（全年无休）',
      JSON.stringify(yinxingTheme),
      JSON.stringify({
        mode: 'public_retail',
        l0Display: 'retail_range',
        guideFloorRatio: 0.88,
        allowDealer: false,
      }),
      JSON.stringify({
        watermarkEnabled: false,
        showroomPasscode: '',
        disableLongPressSave: false,
        tryonEnabled: true,
        roomRetentionDays: 90,
      }),
      JSON.stringify({
        serverchanSendKey: '',
        wecomWebhookUrl: '',
        radarOnTryon: true,
        radarOnLead: true,
      }),
      JSON.stringify(DEFAULT_FABRIC_PALETTE),
      now,
      now
    );

    insertUser.run(
      'u_yinxing_owner',
      '13359140982',
      hashSeedPassword('123456'),
      '银杏家具张老板',
      '/axing/images/axing-avatar.jpg',
      0,
      'active',
      now
    );
    insertMember.run('tm_yinxing_owner', yinxingId, 'u_yinxing_owner', 'owner', '', '银杏家具体验店', 'active', now);

    insertSub.run(
      'sub_yinxing',
      yinxingId,
      'store_398',
      'active',
      39800,
      240,
      0,
      5000,
      0,
      50,
      1,
      0,
      now,
      oneYearLater,
      now
    );

    insertAvatar.run(
      'av_yinxing_axing',
      yinxingId,
      '阿杏',
      '银杏家具导购顾问',
      'retail_guide',
      'friendly',
      'active',
      1,
      JSON.stringify(['sofa', 'bed', 'cabinet', 'table']),
      '/axing/images/axing-hero.jpg',
      '/axing/images/axing-avatar.jpg',
      JSON.stringify({
        welcome: '/axing/images/axing-hero.jpg',
        thinking: '/axing/images/axing-avatar.jpg',
        recommend: '/axing/images/axing-hero.jpg',
        tryon: '/axing/images/axing-hero.jpg',
        celebrate: '/axing/images/axing-hero.jpg',
        apology: '/axing/images/axing-avatar.jpg',
      }),
      '你是银杏家具体验店的亲切家居导购“阿杏”，熟悉柞水本地家庭户型与日常耐用需求。说话大白话、不端架子、诚实报尺寸与参考价，绝不编造店内没有的款式或底价。',
      '您好，我是银杏家具的阿杏。发张您家客厅或卧室照片，我马上帮您把沙发和床摆进去看看效果！',
      JSON.stringify([
        '帮我拍张客厅照，试试哪款沙发最配',
        '预算 3000 到 5000，耐脏好打理的沙发推荐',
        '3.2 米客厅适合放直排还是 L 型转角沙发？',
        '店里有哪些现货双人床？可以周末去试躺吗',
        '家里有小孩和宠物，科技布和真皮怎么选？',
        '预约这周末到店看实物',
      ]),
      JSON.stringify([
        '严禁编造商品表中不存在的价格或型号',
        '严禁越权承诺额外返现或免费改尺寸',
        '涉及上门量尺或精确议价时主动给出门店电话 13359140982',
      ]),
      'doubao',
      'zh_female_shaanxi',
      'shaanxi',
      '',
      0.98,
      1,
      now,
      now
    );

    // 从 data/products.json 导入现有银杏全部商品（保留 legacy_code）
    const legacyProducts = loadLegacyYinxingProducts();
    legacyProducts.forEach((lp, idx) => {
      const prodId = `p_yx_${String(lp.id).replace(/[^a-zA-Z0-9_-]/g, '_')}`;
      const priceFen = parsePriceTextToFen(lp.price);
      const dims = parseSizeTextToMm(lp.size);
      const highlights = Array.isArray(lp.highlights) ? lp.highlights : [];
      const fullText = [lp.name, lp.subtitle, lp.description, ...highlights].filter(Boolean).join(' ');
      const tags = inferFurnitureTags(fullText);
      const gallery = Array.isArray(lp.images) && lp.images.length
        ? lp.images
        : (lp.image ? [lp.image] : []);
      const status = lp.status === '下架' ? 'off_shelf' : 'on_sale';

      const searchText = buildProductSearchText({
        name: lp.name || '',
        subtitle: lp.subtitle || '',
        category_id: lp.category || 'sofa',
        size_text: lp.size || '',
        description: lp.description || '',
        highlights,
        styleTags: tags.styleTags,
        materialTags: tags.materialTags,
        sceneTags: tags.sceneTags,
      });

      insertProduct.run(
        prodId,
        yinxingId,
        String(lp.id),
        lp.category || 'sofa',
        lp.name || '未命名家具',
        lp.subtitle || '',
        JSON.stringify(tags.styleTags),
        JSON.stringify(tags.materialTags),
        JSON.stringify(tags.sceneTags),
        priceFen,
        priceFen > 0 ? Math.round(priceFen * 1.25) : 0,
        priceFen > 0 ? Math.round(priceFen * 0.62) : 0,
        priceFen > 0 ? Math.round(priceFen * 0.52) : 0,
        lp.price || '到店询价',
        dims.lengthMm,
        dims.widthMm,
        dims.heightMm,
        lp.size || '常规尺寸',
        lp.description || '',
        JSON.stringify(highlights),
        tags.sceneTags.join(' / ') || '客厅卧室通用',
        dims.lengthMm >= 3000 ? '建议客厅背景墙宽度 ≥ 3.8 米，预留两侧边几空间' : '中小及常规户型均可轻松入户',
        lp.image || gallery[0] || '/images/sofa-1.jpg',
        JSON.stringify(gallery),
        JSON.stringify({
          frame: '实木承重内架 · 门店实物可掀底检视',
          sponge: '高回弹环保海绵 · 门店可现场试坐回弹',
          warranty: '本地实体门店配送安装 · 质保一年',
        }),
        'public',
        status,
        idx + 1,
        searchText,
        now,
        now
      );

      insertSku.run(
        `sku_${prodId}_std`,
        yinxingId,
        prodId,
        `${String(lp.id).toUpperCase()}-STD`,
        lp.size || '标准规格',
        JSON.stringify({ fabricGrade: 'A', color: lp.color || '默认主图色' }),
        dims.lengthMm,
        dims.widthMm,
        dims.heightMm,
        priceFen,
        priceFen > 0 ? Math.round(priceFen * 0.62) : 0,
        priceFen > 0 ? Math.round(priceFen * 0.52) : 0,
        lp.stock === '现货' ? 10 : 3,
        lp.stock === '现货' ? 'in_stock' : 'made_to_order',
        lp.stock === '现货' ? 2 : 12,
        lp.image || '/images/sofa-1.jpg',
        'active',
        now
      );
    });

    // ---------- 2. 种子租户二：longjiang-muye（佛山龙江·慕野意式极简工厂） ----------
    const muyeId = 't_longjiang_muye';
    insertTenant.run(
      muyeId,
      'longjiang-muye',
      null,
      '佛山龙江·慕野意式极简工厂',
      '意式极简软体源头厂 · 进口头层纳帕与高定布艺直供',
      'factory',
      '佛山龙江',
      '佛山市顺德区龙江镇',
      'active',
      'verified',
      '13900008888',
      'MUYE_FS8888',
      '广东省佛山市顺德区龙江镇 325 国道家具智造园 B 区 8 栋',
      '08:30 – 19:30（展厅接待需预约）',
      JSON.stringify(muyeTheme),
      JSON.stringify({
        mode: 'l0_blind',
        l0Display: 'inquiry_only',
        l0Text: '留资解锁工厂直享价',
        l1UnlockLabel: '留手机号或完成客厅AI试摆，立即解锁工厂直供估价',
        guideFloorRatio: 0.86,
        allowDealer: true,
        showWholesaleToDealer: true,
        dealerTiers: { A: 0.92, B: 1.0, C: 1.08 },
      }),
      JSON.stringify({
        watermarkEnabled: true,
        showroomPasscode: '8899',
        disableLongPressSave: true,
        blindWatermark: true,
        tryonEnabled: true,
        roomRetentionDays: 90,
      }),
      JSON.stringify({
        serverchanSendKey: '',
        wecomWebhookUrl: '',
        radarOnTryon: true,
        radarOnLead: true,
      }),
      JSON.stringify(DEFAULT_FABRIC_PALETTE),
      now,
      now
    );

    insertUser.run(
      'u_muye_owner',
      '13900008888',
      hashSeedPassword('123456'),
      '林总（慕野主理人）',
      '',
      0,
      'active',
      now
    );
    insertMember.run('tm_muye_owner', muyeId, 'u_muye_owner', 'owner', '', '佛山龙江慕野家具厂', 'active', now);

    insertSub.run(
      'sub_muye',
      muyeId,
      'factory_6800',
      'active',
      680000,
      2000,
      0,
      30000,
      0,
      9999,
      3,
      0,
      now,
      oneYearLater,
      now
    );

    const linPortrait = buildSeedPortraitUri({
      bg: muyeTheme.cream,
      accent: muyeTheme.brandAccent,
      ink: muyeTheme.brandInk,
      title: '林主编',
      subtitle: '高定空间主理人 · MUYE',
      initial: '林',
      variant: 'editorial_portrait',
    });

    const chenPortrait = buildSeedPortraitUri({
      bg: '#EEEAE4',
      accent: '#7A6C60',
      ink: '#4A3D33',
      title: '陈经理',
      subtitle: '工厂直供招商总监',
      initial: '陈',
      variant: 'editorial_portrait',
    });

    // 慕野形象 1：高定空间主理人（去萌顾问体）
    insertAvatar.run(
      'av_muye_lin',
      muyeId,
      '林主编',
      '高定空间主理人',
      'retail_guide',
      'editorial_portrait',
      'active',
      1,
      JSON.stringify(['sofa', 'bed', 'cabinet']),
      linPortrait,
      linPortrait,
      JSON.stringify({
        welcome: linPortrait,
        swatch: linPortrait,
        floorplan: linPortrait,
        tryon: linPortrait,
        verify: linPortrait,
        handover: linPortrait,
      }),
      '你是佛山龙江慕野意式极简工厂的高定空间主理人“林主编”。严禁使用“亲”“宝子”“~”等卖萌口癖，坚持克制、客观、专业的软装顾问表达，重点讲解俄罗斯落叶松实木内架、45D 高回弹冷发泡海绵、意大利头层纳帕牛皮与客厅动线比例。未留资访客仅展示官方指导口径或引导留资解锁直享价，绝不泄露经销提货价与出厂成本。',
      '您好，我是慕野工厂的高定空间主理人林主编。上传您的客厅或卧室实景，我为您模拟真皮与意式面料的落位比例，也可为您免费寄送皮布实样色卡。',
      JSON.stringify([
        '上传客厅照片，预览意式云朵沙发比例',
        'A级科技布与D级意大利纳帕牛皮如何选配？',
        '申请邮寄 4 块真实皮布色卡在家对自然光',
        '查看俄罗斯落叶松实木内架与45D海绵工艺证明',
        '3.6 米大横厅定制尺寸与贵妃位方向确认',
        '预约视频连线佛山龙江车间看实物回弹',
      ]),
      JSON.stringify([
        '严禁使用波浪号、叠字或卖萌称呼',
        '严禁向 C 端或未授权访客泄露工厂批发价与出厂成本',
        '私密新品馆仅限持有展厅授权口令的客户查阅，严禁在对话中透露任何口令数字',
      ]),
      'doubao',
      'zh_female_cantonese',
      'cantonese',
      '',
      0.96,
      1,
      now,
      now
    );

    // 慕野形象 2：B 端招商经理
    insertAvatar.run(
      'av_muye_chen',
      muyeId,
      '陈经理',
      '工厂直供总监',
      'b2b_manager',
      'editorial_portrait',
      'active',
      0,
      JSON.stringify(['sofa', 'bed', 'cabinet']),
      chenPortrait,
      chenPortrait,
      JSON.stringify({
        welcome: chenPortrait,
        swatch: chenPortrait,
        floorplan: chenPortrait,
        tryon: chenPortrait,
        verify: chenPortrait,
        handover: chenPortrait,
      }),
      '你是慕野工厂直供招商总监“陈经理”，面向全国县城体验店、全案设计师和家具买手介绍顺德龙江工厂 OEM/ODM 供货体系、一件代发周期与「上游建库、下游门店一键加价换肤」合作方案。',
      '您好，我是慕野工厂直供总监陈经理。欢迎家具门店主理人与全案设计师对接工厂样板库，凭邀请码 MUYE2026 可一键同步我厂全系新品并按自家门店倍率对外展示。',
      JSON.stringify([
        '凭邀请码 MUYE2026 如何一键认领工厂全系商品？',
        '工厂支持补贴下游门店 AI 试摆额度吗？',
        '常规软体订单排产周期和顺德物流直发路线？',
        '经销商 A/B/C 分级提货政策说明',
        '能否提供无厂标中性包装与售后件补发？',
        '预约来佛山龙江 8 栋展厅实地验厂',
      ]),
      JSON.stringify([
        '仅向已审核经销商展示分级提货价，严禁明文披露生产成本',
        '承诺下游门店客户线索 100% 私有归属门店，工厂绝不跳单',
      ]),
      'doubao',
      'zh_male_steady',
      'mandarin',
      '',
      1.0,
      1,
      now,
      now
    );

    // 慕野 5 款精选高定软体商品
    const muyeProducts = [
      {
        id: 'p_muye_cloud_sofa',
        legacy: 'MY-SF-01',
        category: 'sofa',
        name: '慕野·云朵意式豆腐块沙发',
        subtitle: '意式极简模块组合 · 羽绒+45D高回弹冷发泡',
        wholesale: 420000,
        cost: 320000,
        retail: 898000,
        maxRetail: 1280000,
        displayPrice: '¥8,980 起',
        dims: [3400, 1050, 760],
        sizeText: '3.4 米 × 1.05 米（支持每 10cm 定制）',
        cover: '/images/sofa-tihua-hero.jpg',
        gallery: ['/images/sofa-tihua-hero.jpg', '/images/sofa-tihua.jpg'],
        showroom: 'public',
        desc: '佛山龙江自研模块化豆腐块沙发，座包内置 70% 白鹅绒配比 45D 高回弹冷发泡海绵，支持 A-D 四档面料自由选配与左右贵妃位定制。',
        highlights: [
          '俄罗斯进口落叶松全实木加厚内架（防虫防开裂）',
          '45D 高回弹冷发泡海绵 + 白鹅绒羽绒包，久坐不塌陷',
          '支持 A级科技布至 D级意大利头层纳帕牛皮四档选配',
          '模块化自由拼合，进出常规电梯零压力',
        ],
        craft: {
          frame: '俄罗斯进口落叶松全实木内架，含水率 10%-12%，质保 10 年',
          sponge: '45D 高密度冷发泡海绵 + 70% 白鹅绒夹层，回弹率 ≥ 58%',
          fabric: 'SGS 50,000 次马丁代尔耐磨测试认证，支持免费寄实样',
          inspection: '出厂前全检底布拉链可拉开查验内部木架与海绵',
        },
        suitable: '现代极简 / 奶油意式 / 大平层与改善三居客厅',
        tip: '3.4 米适合 4.0 米以上背景墙，小户型可选 2.8 米直排模块',
      },
      {
        id: 'p_muye_baxter_corner',
        legacy: 'MY-SF-02',
        category: 'sofa',
        name: '慕野·Baxter风焦糖纳帕真皮转角沙发',
        subtitle: '意大利头层纳帕牛皮 · 宽景贵妃躺位',
        wholesale: 680000,
        cost: 530000,
        retail: 1480000,
        maxRetail: 1980000,
        displayPrice: '¥14,800 起',
        dims: [3600, 1780, 740],
        sizeText: '3.6 米 × 1.78 米（左/右贵妃可选）',
        cover: '/images/sofa-corner-real.png',
        gallery: ['/images/sofa-corner-real.png', '/images/sofa-1.jpg'],
        showroom: 'public',
        desc: '对标意式高定设计，接触面精选 1.4mm 厚意大利进口头层摔纹纳帕牛皮，细腻亲肤透气；宽大低重心扶手配金属隐形承重脚。',
        highlights: [
          '1.4mm 进口头层全粒面纳帕牛皮，无涂层呼吸感',
          '4.0mm 锰钢蛇形弹簧 + 意大利高弹绷带双层承托',
          '下单标配俯视防呆确认单，杜绝贵妃位左右做反',
          '顺德源头厂直发，支持车间视频验货',
        ],
        craft: {
          frame: '烘干落叶松实木 + 碳素钢加固承重梁',
          sponge: '东亚 45D 高回弹海绵 + 羽绒靠包',
          fabric: '意大利进口头层纳帕牛皮（附原皮色卡与气味检测报告）',
          inspection: '提供装车前 360° 视频验货及皮料边角料随箱对比',
        },
        suitable: '35㎡+ 大横厅 / 意式轻奢 / 精装改善户型',
        tip: '贵妃位深 1.78 米，建议沙发至电视墙净距 ≥ 3.6 米',
      },
      {
        id: 'p_muye_milan_bed',
        legacy: 'MY-BD-01',
        category: 'bed',
        name: '慕野·米兰极简悬浮头层牛皮大床',
        subtitle: '内收悬浮脚设计 · 贴合人体工学软靠包',
        wholesale: 360000,
        cost: 270000,
        retail: 768000,
        maxRetail: 980000,
        displayPrice: '¥7,680 起',
        dims: [2150, 2020, 920],
        sizeText: '适配 1.8 米 × 2.0 米床垫（可改 1.5 米）',
        cover: '/images/bed-double.jpg',
        gallery: ['/images/bed-double.jpg'],
        showroom: 'public',
        desc: '极简意式悬浮视觉，床体四周齐边不占主卧过道，内配加厚松木静音排骨架与感应暖光底灯槽。',
        highlights: [
          '齐边省空间设计，主卧净宽 3.2 米也能轻松放下双床头柜',
          '32 根加厚实木静音排骨架，承重 500kg 翻身零异响',
          '高靠背 108° 黄金倾角，睡前阅读支撑腰背',
          '全拆洗床围设计，A-D 四档面料任意选',
        ],
        craft: {
          frame: '加厚碳钢内框 + 实木静音排骨架（EVA 防噪缓冲条）',
          sponge: '靠包 40D 软弹棉 + 鹅绒填充',
          fabric: '可选科技布 / 生态皮 / 意大利头层牛皮',
          inspection: '环保 E0 级胶水，甲醛释放量优于国标 ENF 参考值',
        },
        suitable: '意式极简主卧 / 现代轻奢改善房',
        tip: '齐边结构总长仅 2.15 米，电梯净深 ≥ 2.1 米即可直入',
      },
      {
        id: 'p_muye_island_secret',
        legacy: 'MY-SF-SECRET-09',
        category: 'sofa',
        name: '慕野·2026秋季米兰展私密款弧形岛屿沙发',
        subtitle: '双面落座大横厅雕塑感 · 展厅口令 8899 专享',
        wholesale: 790000,
        cost: 610000,
        retail: 1680000,
        maxRetail: 2280000,
        displayPrice: '¥16,800 起',
        dims: [3800, 1250, 720],
        sizeText: '3.8 米 × 1.25 米双面弧形岛屿',
        cover: '/images/sofa-1.jpg',
        gallery: ['/images/sofa-1.jpg', '/images/sofa-tihua-hero.jpg'],
        showroom: 'passcode',
        desc: '本季龙江展厅闭门首发原创版型，专为无电视墙开放式大横厅研发，弧面靠背可 360° 自由移位。为防同行抄版，仅对持有展厅口令或认证合作商开放。',
        highlights: [
          '2026 闭门原创版型，含外观专利保护',
          '可移动配重弧形靠背，双面自由落座',
          '防滑硅胶底托 + 全实木弧形弯板内架',
          '全系开启实名防盗水印与底价保护',
        ],
        craft: {
          frame: '18 层高温热压弯曲木模 + 落叶松主梁',
          sponge: '三层复合 45D/50D 分区承托海绵',
          fabric: '意大利进口粗纺雪尼尔 / 头层磨砂皮',
          inspection: '工厂展厅一对一视频实拍，谢绝无水印发图',
        },
        suitable: '大平层横厅 / 别墅会客厅 / 全案设计样板间',
        tip: '建议放置在客厅中央作为空间分隔，四周保留 ≥ 90cm 通道',
      },
      {
        id: 'p_muye_tv_cabinet',
        legacy: 'MY-CB-01',
        category: 'cabinet',
        name: '慕野·轻奢意式岩板悬浮电视柜',
        subtitle: '12mm 亮光/哑光雪山白岩板 · 烤漆实木多层柜体',
        wholesale: 210000,
        cost: 155000,
        retail: 458000,
        maxRetail: 598000,
        displayPrice: '¥4,580 起',
        dims: [2200, 420, 460],
        sizeText: '2.2 米 × 0.42 米 × 0.46 米（可定制 2.0-3.0 米）',
        cover: '/images/cabinet-tv.jpg',
        gallery: ['/images/cabinet-tv.jpg'],
        showroom: 'public',
        desc: '12mm 食品级耐磨耐高温岩板台面，搭配无拉手按弹缓冲抽屉与隐藏走线孔，轻松消化机顶盒与路由器杂线。',
        highlights: [
          '12mm 防刮耐高温意式岩板台面',
          '百隆/海蒂诗同级静音缓冲导轨',
          '背部预留隐形走线与散热通道',
          '落地与壁挂悬浮双版本可选',
        ],
        craft: {
          frame: 'ENF 级实木多层板 + 环保净味哑光烤漆',
          sponge: '不适用（柜类结构件）',
          fabric: '12mm 莫氏硬度 6 级岩板',
          inspection: '整装木架加固发货，到家即摆',
        },
        suitable: '意式极简客厅 / 与云朵或真皮沙发成套搭配',
        tip: '电视柜长度建议比电视机宽 60-100cm，视觉更稳重',
      },
    ];

    muyeProducts.forEach((mp, idx) => {
      const fullText = [mp.name, mp.subtitle, mp.desc, ...mp.highlights, mp.suitable].join(' ');
      const tags = inferFurnitureTags(fullText);
      const searchText = buildProductSearchText({
        name: mp.name,
        subtitle: mp.subtitle,
        category_id: mp.category,
        size_text: mp.sizeText,
        description: mp.desc,
        highlights: mp.highlights,
        suitable_for: mp.suitable,
        placement_tip: mp.tip,
        styleTags: tags.styleTags,
        materialTags: tags.materialTags,
        sceneTags: tags.sceneTags,
      });

      insertProduct.run(
        mp.id,
        muyeId,
        mp.legacy,
        mp.category,
        mp.name,
        mp.subtitle,
        JSON.stringify(tags.styleTags),
        JSON.stringify(tags.materialTags),
        JSON.stringify(tags.sceneTags),
        mp.retail,
        mp.maxRetail,
        mp.wholesale,
        mp.cost,
        mp.displayPrice,
        mp.dims[0],
        mp.dims[1],
        mp.dims[2],
        mp.sizeText,
        mp.desc,
        JSON.stringify(mp.highlights),
        mp.suitable,
        mp.tip,
        mp.cover,
        JSON.stringify(mp.gallery),
        JSON.stringify(mp.craft),
        mp.showroom,
        'on_sale',
        idx + 1,
        searchText,
        now,
        now
      );

      insertSku.run(
        `sku_${mp.id}_std`,
        muyeId,
        mp.id,
        `${mp.legacy}-A`,
        mp.sizeText,
        JSON.stringify({ fabricGrade: 'A', chaiseSide: 'none' }),
        mp.dims[0],
        mp.dims[1],
        mp.dims[2],
        mp.retail,
        mp.wholesale,
        mp.cost,
        20,
        'made_to_order',
        12,
        mp.cover,
        'active',
        now
      );
    });

    // 慕野邀请码 MUYE2026 + 示范上下游授权链接 longjiang-muye -> yinxing (1.85 倍率 + 厂家补贴 AI 额度)
    tx.prepare(`
      INSERT INTO dealer_invites (code, factory_tenant_id, default_markup_ratio, ai_cost_payer, max_uses, used_count, expires_at, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run('MUYE2026', muyeId, 1.85, 'factory_subsidy', 100, 1, oneYearLater, now);

    tx.prepare(`
      INSERT INTO tenant_supply_links (
        id, factory_tenant_id, retailer_tenant_id, invite_code, status,
        default_markup_ratio, price_rounding, allowed_categories_json, ai_cost_payer, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      'link_muye_yinxing',
      muyeId,
      yinxingId,
      'MUYE2026',
      'active',
      1.85,
      'end_99',
      JSON.stringify(['sofa', 'bed', 'cabinet']),
      'factory_subsidy',
      now
    );

    // 银杏门店默认认领慕野 3 款公开款（不暴露原厂名，按 1.85 倍自动算门店零售价）
    const insertListing = tx.prepare(`
      INSERT INTO store_catalog_listings (
        id, retailer_tenant_id, factory_tenant_id, source_product_id,
        is_visible, custom_name, custom_retail_fen, custom_price_text, sort_order, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    insertListing.run('lst_yx_muye_1', yinxingId, muyeId, 'p_muye_cloud_sofa', 1, '银杏严选·意式云朵豆腐块沙发', null, '', 201, now);
    insertListing.run('lst_yx_muye_2', yinxingId, muyeId, 'p_muye_baxter_corner', 1, '银杏严选·头层纳帕真皮转角沙发', null, '', 202, now);
    insertListing.run('lst_yx_muye_3', yinxingId, muyeId, 'p_muye_milan_bed', 1, '银杏严选·米兰悬浮真皮大床', null, '', 203, now);

    // ---------- 3. 种子租户三：nankang-songhe（江西南康·松鹤黑胡桃实木厂） ----------
    const songheId = 't_nankang_songhe';
    insertTenant.run(
      songheId,
      'nankang-songhe',
      null,
      '江西南康·松鹤黑胡桃实木厂',
      '北美 FAS 级黑胡桃 · 传统燕尾榫卯与德国木蜡油直造',
      'factory',
      '江西南康',
      '赣州市南康区',
      'active',
      'verified',
      '13900006666',
      'SONGHE_NK6666',
      '江西省赣州市南康区龙岭家具产业园东区 12 号',
      '08:30 – 19:00',
      JSON.stringify(songheTheme),
      JSON.stringify({
        mode: 'l1_unlock_retail',
        l0Display: 'retail_range',
        l1UnlockLabel: '留号获取实木厂直供价与黑胡桃木蜡油保养手册',
        guideFloorRatio: 0.88,
        allowDealer: true,
        showWholesaleToDealer: true,
        dealerTiers: { A: 0.93, B: 1.0, C: 1.06 },
      }),
      JSON.stringify({
        watermarkEnabled: true,
        showroomPasscode: '6688',
        disableLongPressSave: false,
        tryonEnabled: true,
        roomRetentionDays: 90,
      }),
      JSON.stringify({
        serverchanSendKey: '',
        wecomWebhookUrl: '',
        radarOnTryon: true,
        radarOnLead: true,
      }),
      JSON.stringify([
        { code: 'A', name: 'A级北美FAS黑胡桃（德国欧诗木木蜡油）', surchargeRatio: 0, extraPer10cmFen: 40000, colors: ['原木黑胡桃', '浅暖胡桃'] },
        { code: 'B', name: 'B级黑胡桃+绵麻软包坐垫', surchargeRatio: 0.12, extraPer10cmFen: 45000, colors: ['胡桃配米白麻', '胡桃配灰咖麻'] },
        { code: 'C', name: 'C级黑胡桃+头层牛皮软包', surchargeRatio: 0.28, extraPer10cmFen: 52000, colors: ['胡桃配焦糖皮', '胡桃配墨绿皮'] },
      ]),
      now,
      now
    );

    insertUser.run(
      'u_songhe_owner',
      '13900006666',
      hashSeedPassword('123456'),
      '周厂长（松鹤木作）',
      '',
      0,
      'active',
      now
    );
    insertMember.run('tm_songhe_owner', songheId, 'u_songhe_owner', 'owner', '', '江西南康松鹤实木家具厂', 'active', now);

    insertSub.run(
      'sub_songhe',
      songheId,
      'standard_2480',
      'active',
      248000,
      500,
      0,
      10000,
      0,
      300,
      2,
      0,
      now,
      oneYearLater,
      now
    );

    const luPortrait = buildSeedPortraitUri({
      bg: songheTheme.cream,
      accent: songheTheme.brandAccent,
      ink: songheTheme.brandInk,
      title: '鲁大匠',
      subtitle: '东方器物木作顾问 · 松鹤',
      initial: '松',
      variant: 'craft_seal',
    });

    const mingPortrait = buildSeedPortraitUri({
      bg: '#F7F5F0',
      accent: songheTheme.brandAccent,
      ink: songheTheme.brandInk,
      title: '阿明',
      subtitle: '售后量尺与入户管家',
      initial: '明',
      variant: 'kinfolk_minimal',
    });

    insertAvatar.run(
      'av_songhe_lu',
      songheId,
      '鲁大匠',
      '东方器物木作顾问',
      'retail_guide',
      'craft_seal',
      'active',
      1,
      JSON.stringify(['sofa', 'bed', 'cabinet', 'table']),
      luPortrait,
      luPortrait,
      JSON.stringify({
        welcome: luPortrait,
        swatch: luPortrait,
        floorplan: luPortrait,
        tryon: luPortrait,
        verify: luPortrait,
        handover: luPortrait,
      }),
      '你是江西南康松鹤黑胡桃实木厂的东方器物木作顾问“鲁大匠”。表达沉稳克制，聚焦北美 FAS 级黑胡桃原木含水率（8%-12%）、大板直拼、燕尾榫卯工艺与德国欧诗木植物木蜡油环保标准。',
      '您好，我是松鹤木作顾问鲁大匠。北美黑胡桃贵在整料大板与榫卯功底，欢迎发您家空间照试摆实木成套搭配，或申领原木切块与木蜡油样片。',
      JSON.stringify([
        '拍一张客厅或餐厅照，试摆黑胡桃实木效果',
        '黑胡桃纯实木如何辨别贴皮与指接板？',
        '北方地暖家庭买黑胡桃容易开裂吗？',
        '申请邮寄北美 FAS 黑胡桃原木样块',
        '1.8 米整板黑胡桃餐桌适合多大餐厅？',
        '预约视频参观南康木工车间燕尾榫开料',
      ]),
      JSON.stringify([
        '严禁使用卖萌网络用语或波浪号',
        '不夸大木种产地，所有实木均为北美 FAS 黑胡桃纯实木无辅材',
      ]),
      'doubao',
      'zh_male_steady',
      'mandarin',
      '',
      0.95,
      1,
      now,
      now
    );

    insertAvatar.run(
      'av_songhe_aming',
      songheId,
      '阿明',
      '售后量尺管家',
      'after_sales',
      'kinfolk_minimal',
      'active',
      0,
      JSON.stringify(['sofa', 'bed', 'cabinet', 'table']),
      mingPortrait,
      mingPortrait,
      JSON.stringify({
        welcome: mingPortrait,
        swatch: mingPortrait,
        floorplan: mingPortrait,
        tryon: mingPortrait,
        verify: mingPortrait,
        handover: mingPortrait,
      }),
      '你是松鹤实木厂的售后量尺管家“阿明”，专注解决入户电梯门洞核对、到货开箱验货指引、实木冬夏湿度养护与木蜡油补涂教学。',
      '您好，我是松鹤售后量尺管家阿明。下单前帮您核对电梯门宽与楼梯转角，收货后全程指导实木开箱验收与木蜡油保养。',
      JSON.stringify([
        '帮我核对电梯门宽和过道能不能进大板餐桌',
        '黑胡桃家具平时怎么用木蜡油保养？',
        '预约安装师傅上门复尺或安装',
        '到货发现磕碰或轻微划痕怎么处理？',
        '查询我的木作排产进度与物流单号',
        '直接联系售后专线 13900006666',
      ]),
      JSON.stringify([
        '涉及定制尺寸核对必须要求用户确认电梯净高与门洞宽度 ≥ 85cm',
      ]),
      'doubao',
      'zh_male_steady',
      'mandarin',
      '',
      1.0,
      1,
      now,
      now
    );

    const songheProducts = [
      {
        id: 'p_songhe_walnut_sofa',
        legacy: 'SH-SF-01',
        category: 'sofa',
        name: '松鹤·宋韵全实木黑胡桃三人沙发',
        subtitle: '北美 FAS 黑胡桃纯实木框架 · 燕尾榫卯 · 可拆洗软包',
        wholesale: 540000,
        cost: 410000,
        retail: 1080000,
        maxRetail: 1380000,
        displayPrice: '¥10,800 起',
        dims: [2400, 860, 820],
        sizeText: '2.4 米 × 0.86 米 × 0.82 米',
        cover: '/images/sofa-1.jpg',
        gallery: ['/images/sofa-1.jpg'],
        desc: '宋式简雅线条融合北美 FAS 级黑胡桃大料直拼，全明榫咬合无一颗铁钉，配高密天然乳胶棉麻软包，冬暖夏凉。',
        highlights: ['100% 北美 FAS 级黑胡桃无辅材', '传统榫卯结构稳固耐用三十年', '德国欧诗木食品级植物木蜡油', '坐垫外套拉链全拆洗'],
        craft: {
          frame: '北美进口 FAS 级黑胡桃大料直拼，经二次蒸汽窑干含水率 9.5%',
          sponge: '45D 高回弹海绵 + 3cm 泰国天然乳胶层',
          finish: '德国 OSMO 欧诗木植物木蜡油 4 遍手工擦涂，零苯零甲醛',
        },
        suitable: '新中式 / 东方禅意 / 改善原木风客厅',
        tip: '2.4 米实木直排轻盈通透，小至 3.2 米背景墙即可轻松驾驭',
      },
      {
        id: 'p_songhe_walnut_bed',
        legacy: 'SH-BD-01',
        category: 'bed',
        name: '松鹤·燕尾榫卯北美黑胡桃大床',
        subtitle: '全实木大板床头 · 静音实木龙骨排骨架',
        wholesale: 390000,
        cost: 295000,
        retail: 788000,
        maxRetail: 960000,
        displayPrice: '¥7,880 起',
        dims: [2120, 1880, 980],
        sizeText: '1.8 米 × 2.0 米（另有 1.5 米）',
        cover: '/images/bed-double.jpg',
        gallery: ['/images/bed-double.jpg'],
        desc: '床头整块直拼黑胡桃呈现山形木纹，微倾靠背贴合脊柱曲线；床帮加厚 35mm 燕尾榫卡扣锁死，翻身彻底静音。',
        highlights: ['35mm 加厚实木床帮配锁扣燕尾榫', '北美黑胡桃原木山形纹理无贴皮', '离地 18cm 扫地机器人自由进出', '静音实木龙骨双中柱承托'],
        craft: {
          frame: '全黑胡桃主材 + 实木加密排骨条（间距 ≤ 4cm 护床垫）',
          finish: '植物木蜡油涂装，母婴级环保即买即睡',
        },
        suitable: '新中式主卧 / 注重环保与静谧睡眠的家庭',
        tip: '地暖用户建议选购室内湿度保持 40%-60%，南康车间已做伸缩缝处理',
      },
      {
        id: 'p_songhe_tv_cabinet',
        legacy: 'SH-CB-01',
        category: 'cabinet',
        name: '松鹤·东方禅意黑胡桃悬浮电视柜',
        subtitle: '格栅透气推拉门 · 燕尾榫实木抽屉',
        wholesale: 240000,
        cost: 180000,
        retail: 488000,
        maxRetail: 598000,
        displayPrice: '¥4,880 起',
        dims: [2100, 400, 480],
        sizeText: '2.1 米 × 0.40 米 × 0.48 米',
        cover: '/images/cabinet-tv.jpg',
        gallery: ['/images/cabinet-tv.jpg'],
        desc: '手工竖条格栅门兼顾路由器散热与遥控红外穿透，全实木抽屉侧板燕尾榫拼接，自带温和木质包浆光泽。',
        highlights: ['竖向格栅不挡遥控信号与散热', '全实木抽屉燕尾榫拼接', '背板隐藏线孔告别桌面杂乱', '整装出厂免复杂安装'],
        craft: {
          frame: '北美黑胡桃外框 + 实木桐木防潮抽屉底板',
          finish: '德国欧诗木植物木蜡油哑光润泽',
        },
        suitable: '新中式 / 侘寂原木客厅',
        tip: '配 75-85 寸电视推荐选 2.1-2.4 米规格',
      },
      {
        id: 'p_songhe_dining_table',
        legacy: 'SH-TB-01',
        category: 'table',
        name: '松鹤·整板大板黑胡桃餐桌（含四椅）',
        subtitle: '45mm 加厚黑胡桃桌面 · 底部防变形穿带燕尾槽',
        wholesale: 320000,
        cost: 245000,
        retail: 658000,
        maxRetail: 828000,
        displayPrice: '¥6,580 起',
        dims: [1800, 900, 750],
        sizeText: '1.8 米 × 0.9 米 × 0.75 米（一桌四椅）',
        cover: '/images/cabinet-wardrobe.jpg',
        gallery: ['/images/cabinet-wardrobe.jpg'],
        desc: '45mm 实木加厚桌面底部内置三道燕尾穿带槽，兼顾北方地暖防翘变形；圆润倒角工艺呵护老人孩子起坐安全。',
        highlights: ['45mm 厚实大料桌面气场沉稳', '桌底三道传统穿带榫有效防开裂变形', '全边 R12 圆弧倒角防磕碰', '一桌四椅成套直供'],
        craft: {
          frame: '北美 FAS 级黑胡桃直拼大板 + 榫卯梯形桌腿',
          finish: '防烫防水哑光木蜡油，日常湿布轻拭即可',
        },
        suitable: '6-8 人家庭餐厅 / 书房茶室大长桌',
        tip: '1.8 米餐桌建议餐厅净宽 ≥ 2.8 米，四周预留拉椅空间',
      },
    ];

    songheProducts.forEach((sp, idx) => {
      const fullText = [sp.name, sp.subtitle, sp.desc, ...sp.highlights, sp.suitable].join(' ');
      const tags = inferFurnitureTags(fullText);
      const searchText = buildProductSearchText({
        name: sp.name,
        subtitle: sp.subtitle,
        category_id: sp.category,
        size_text: sp.sizeText,
        description: sp.desc,
        highlights: sp.highlights,
        suitable_for: sp.suitable,
        placement_tip: sp.tip,
        styleTags: tags.styleTags,
        materialTags: tags.materialTags,
        sceneTags: tags.sceneTags,
      });

      insertProduct.run(
        sp.id,
        songheId,
        sp.legacy,
        sp.category,
        sp.name,
        sp.subtitle,
        JSON.stringify(tags.styleTags),
        JSON.stringify(tags.materialTags),
        JSON.stringify(tags.sceneTags),
        sp.retail,
        sp.maxRetail,
        sp.wholesale,
        sp.cost,
        sp.displayPrice,
        sp.dims[0],
        sp.dims[1],
        sp.dims[2],
        sp.sizeText,
        sp.desc,
        JSON.stringify(sp.highlights),
        sp.suitable,
        sp.tip,
        sp.cover,
        JSON.stringify(sp.gallery),
        JSON.stringify(sp.craft),
        'public',
        'on_sale',
        idx + 1,
        searchText,
        now,
        now
      );

      insertSku.run(
        `sku_${sp.id}_std`,
        songheId,
        sp.id,
        `${sp.legacy}-STD`,
        sp.sizeText,
        JSON.stringify({ wood: '北美FAS黑胡桃', finish: '德国欧诗木木蜡油' }),
        sp.dims[0],
        sp.dims[1],
        sp.dims[2],
        sp.retail,
        sp.wholesale,
        sp.cost,
        12,
        'made_to_order',
        15,
        sp.cover,
        'active',
        now
      );
    });

    tx.prepare(`
      INSERT INTO dealer_invites (code, factory_tenant_id, default_markup_ratio, ai_cost_payer, max_uses, used_count, expires_at, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run('SONGHE2026', songheId, 1.9, 'retailer', 50, 0, oneYearLater, now);
  }, db);

  initializedPaths.add(pathKey);
  const finalCount = db.prepare('SELECT COUNT(*) AS cnt FROM tenants').get().cnt;
  return { initialized: true, tenantCount: finalCount };
}
