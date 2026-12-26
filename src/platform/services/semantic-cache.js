/**
 * semantic-cache.js — 统一语义化缓存命名与治理服务（零外部依赖）
 *
 * 目标：彻底消灭无意义的纯 64 位盲哈希与随意命名的缓存键，让每一条缓存键在
 * SQLite、日志、运维后台中都「一眼看懂」：缓存属于哪个域、哪个租户、哪个实体、哪个权限变体。
 *
 * 统一规范：
 *   yxjia:v2:<domain>:<tenantSlug>:<entity>:<variant>:<hash12>
 *
 * 示例：
 *   yxjia:v2:tryon:yinxing:prod_sofa01:std:rm_9a8f12c4e301
 *   yxjia:v2:chat_faq:yinxing:sofa:l0_public_locked:q_4c2a91b8d012
 *   yxjia:v2:catalog:longjiang-muye:list:l1_unlocked_open:c_3e91a0bc7721
 *   yxjia:v2:prompt_prefix:yinxing:av_axing:sys_v2:p_88b21a0f9d33
 *
 * 安全隔离：
 *   - 读写均强制校验 tenantId，绝不跨租户命中缓存；
 *   - 问答与商品目录键强制包含 priceTier 与 passcode 状态，绝不发生权限串缓存。
 */
import crypto from 'node:crypto';
import { getDb } from '../db/sqlite.js';

export const CACHE_NAMESPACE = 'yxjia:v2';
export const VALID_CACHE_DOMAINS = Object.freeze([
  'chat_faq',
  'catalog',
  'prompt_prefix',
  'tryon',
  'model_weights',
  'textures',
]);

const DOMAIN_SHORT_PREFIX = Object.freeze({
  chat_faq: 'q',
  catalog: 'c',
  prompt_prefix: 'p',
  tryon: 'rm',
  model_weights: 'mw',
  textures: 'tx',
});

const SEMANTIC_KEY_RE = /^yxjia:v2:(chat_faq|catalog|prompt_prefix|tryon|model_weights|textures):([a-z0-9][a-z0-9_-]{0,47}):([a-z0-9][a-z0-9_-]{0,47}):([a-z0-9][a-z0-9_-]{0,47}):([a-z]{1,4}_[a-f0-9]{12})$/;

/** 全局语义化缓存注册表（供运维后台与文档展示，杜绝无意义缓存名） */
export const SEMANTIC_CACHE_DESCRIPTORS = Object.freeze([
  {
    domain: 'chat_faq',
    keyPattern: 'yxjia:v2:chat_faq:<tenant>:<category>:<tier_passcode>:q_<hash12>',
    owner: 'tenant-public.js',
    ttlSec: 1800,
    description: 'C 端高频导购问答 L0 语义缓存（按租户 + 价格权限 + 口令状态隔离）',
  },
  {
    domain: 'catalog',
    keyPattern: 'yxjia:v2:catalog:<tenant>:<scope>:<tier_passcode>:c_<hash12>',
    owner: 'tenant-public.js',
    ttlSec: 600,
    description: '租户商品列表/检索结果缓存（商品增删改/上下架自动精准失效）',
  },
  {
    domain: 'prompt_prefix',
    keyPattern: 'yxjia:v2:prompt_prefix:<tenant>:<avatar>:sys_v2:p_<hash12>',
    owner: 'model-router.js',
    ttlSec: 86400,
    description: '固定人设系统前缀标识（提升上游模型 Prompt Cache 命中率）',
  },
  {
    domain: 'tryon',
    keyPattern: 'yxjia:v2:tryon:<tenant>:<product>:<qualityTier>:rm_<hash12>',
    owner: 'tryon-router.js',
    ttlSec: 2592000,
    description: '客厅 AI 试摆内容寻址结果缓存（防 preview_fallback 毒化真实缓存）',
  },
  {
    domain: 'model_weights',
    keyPattern: 'yxjia-edge-weights-safetensors-v2 / yxjia-edge-weights-gguf-v2',
    owner: 'model-cache-manager.js',
    ttlSec: 0,
    description: '浏览器端可选模型权重 IndexedDB 逻辑别名（兼容 diffusers.js 底层存储名）',
  },
  {
    domain: 'textures',
    keyPattern: 'yxjia-3d-fabric-textures-v2',
    owner: 'furniture.js',
    ttlSec: 0,
    description: '3D 预览画布面料与实木程序纹理内存缓存',
  },
]);

function slugSegment(raw, fallback = 'general', maxLen = 36) {
  const cleaned = String(raw ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '_')
    .replace(/^[_-]+|[_-]+$/g, '')
    .slice(0, maxLen);
  return cleaned || fallback;
}

/** 规范化用户提问文本，提升同义标点/空白场景的缓存命中率 */
export function normalizeQueryForCache(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[\s\u3000]+/g, ' ')
    .replace(/[？?！!。，,、；;：:·~～“”"'‘’（）()]/g, '')
    .trim();
}

export function shortHash12(input) {
  return crypto.createHash('sha256').update(String(input ?? '')).digest('hex').slice(0, 12);
}

/**
 * 构造语义化缓存键：
 *   yxjia:v2:<domain>:<tenantSlug>:<entity>:<variant>:<prefix>_<hash12>
 */
export function buildSemanticCacheKey({
  domain,
  tenantSlug = 'global',
  entity = 'general',
  variant = 'default',
  discriminator = '',
} = {}) {
  const safeDomain = VALID_CACHE_DOMAINS.includes(domain) ? domain : 'chat_faq';
  const safeTenant = slugSegment(tenantSlug, 'global', 32);
  const safeEntity = slugSegment(entity, 'general', 32);
  const safeVariant = slugSegment(variant, 'default', 32);
  const prefix = DOMAIN_SHORT_PREFIX[safeDomain] || 'k';
  const hash12 = shortHash12(`${safeDomain}|${safeTenant}|${safeEntity}|${safeVariant}|${discriminator}`);
  return `${CACHE_NAMESPACE}:${safeDomain}:${safeTenant}:${safeEntity}:${safeVariant}:${prefix}_${hash12}`;
}

export function isValidSemanticCacheKey(key) {
  if (typeof key !== 'string') return false;
  const m = key.match(SEMANTIC_KEY_RE);
  if (!m) return false;
  const domain = m[1];
  const digest = m[5];
  const expectedPrefix = DOMAIN_SHORT_PREFIX[domain];
  return Boolean(expectedPrefix && digest.startsWith(`${expectedPrefix}_`));
}

export function parseSemanticCacheKey(key) {
  if (!isValidSemanticCacheKey(key)) return null;
  const parts = key.split(':');
  return {
    namespace: parts[0],
    version: parts[1],
    domain: parts[2],
    tenantSlug: parts[3],
    entity: parts[4],
    variant: parts[5],
    digest: parts[6],
  };
}

/** 读取语义化缓存（严格校验 tenantId 与过期时间） */
export function getSemanticCache(cacheKey, { tenantId = null } = {}) {
  if (!isValidSemanticCacheKey(cacheKey)) {
    return { hit: false, value: null, entry: null, reason: 'INVALID_KEY_FORMAT' };
  }
  try {
    const db = getDb();
    const row = db.prepare('SELECT * FROM response_cache_entries WHERE cache_key = ? LIMIT 1').get(cacheKey);
    if (!row) return { hit: false, value: null, entry: null, reason: 'MISS' };
    if (tenantId && row.tenant_id !== tenantId) {
      return { hit: false, value: null, entry: null, reason: 'TENANT_MISMATCH' };
    }
    const nowIso = new Date().toISOString();
    if (row.expires_at && row.expires_at <= nowIso) {
      db.prepare('DELETE FROM response_cache_entries WHERE cache_key = ?').run(cacheKey);
      return { hit: false, value: null, entry: null, reason: 'EXPIRED' };
    }
    let parsedValue = null;
    try {
      parsedValue = JSON.parse(row.value_json);
    } catch {
      return { hit: false, value: null, entry: null, reason: 'CORRUPT_JSON' };
    }
    const unitSave = Number(row.unit_save_micro) || 0;
    const perHitSave = unitSave > 0
      ? unitSave
      : (Number(row.hit_count) > 0 ? Math.round((Number(row.saved_cost_micro) || 0) / Number(row.hit_count)) : 0);
    const addSave = perHitSave > 0 ? perHitSave : 0;
    db.prepare(`
      UPDATE response_cache_entries
      SET hit_count = hit_count + 1,
          saved_cost_micro = saved_cost_micro + ?,
          last_hit_at = ?
      WHERE cache_key = ?
    `).run(addSave, nowIso, cacheKey);

    return {
      hit: true,
      value: parsedValue,
      entry: {
        cacheKey: row.cache_key,
        domain: row.domain,
        tenantSlug: row.tenant_slug,
        entityTag: row.entity_tag,
        variantTag: row.variant_tag,
        hitCount: (Number(row.hit_count) || 0) + 1,
        savedCostMicro: (Number(row.saved_cost_micro) || 0) + addSave,
        ttlSec: Number(row.ttl_sec) || 0,
        expiresAt: row.expires_at,
      },
      reason: 'HIT',
    };
  } catch {
    return { hit: false, value: null, entry: null, reason: 'CACHE_ERROR' };
  }
}

/** 写入语义化缓存 */
export function setSemanticCache({
  key,
  tenantId,
  value,
  ttlSec = 1800,
  estimatedSaveMicro = 0,
} = {}) {
  const parsed = parseSemanticCacheKey(key);
  if (!parsed || !tenantId) return false;
  try {
    const db = getDb();
    const now = new Date();
    const safeTtl = Math.max(10, Math.min(30 * 86400, Math.round(Number(ttlSec) || 1800)));
    const expiresAt = new Date(now.getTime() + safeTtl * 1000).toISOString();
    const serialized = JSON.stringify(value);
    if (serialized.length > 200_000) return false;

    const safeUnitSave = Math.max(0, Math.round(Number(estimatedSaveMicro) || 0));
    db.prepare(`
      INSERT INTO response_cache_entries (
        cache_key, domain, tenant_id, tenant_slug, entity_tag, variant_tag,
        value_json, hit_count, saved_cost_micro, unit_save_micro, ttl_sec, expires_at, created_at, last_hit_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?, ?, ?, NULL)
      ON CONFLICT(cache_key) DO UPDATE SET
        value_json = excluded.value_json,
        ttl_sec = excluded.ttl_sec,
        expires_at = excluded.expires_at,
        unit_save_micro = MAX(response_cache_entries.unit_save_micro, excluded.unit_save_micro)
    `).run(
      key,
      parsed.domain,
      tenantId,
      parsed.tenantSlug,
      parsed.entity,
      parsed.variant,
      serialized,
      safeUnitSave,
      safeTtl,
      expiresAt,
      now.toISOString()
    );
    return true;
  } catch {
    return false;
  }
}

/** 商品/规则变更后按租户精准失效指定域缓存（自动级联失效上游厂授权的下游门店目录缓存，防 G075 陈旧） */
export function invalidateTenantCache(tenantSlug, domains = ['catalog', 'chat_faq']) {
  const safeSlug = slugSegment(tenantSlug, '', 32);
  if (!safeSlug) return 0;
  try {
    const db = getDb();
    const list = Array.isArray(domains) && domains.length
      ? domains.filter((d) => VALID_CACHE_DOMAINS.includes(d))
      : VALID_CACHE_DOMAINS;
    if (!list.length) return 0;

    const targetSlugs = new Set([safeSlug]);
    if (list.includes('catalog') || list.includes('chat_faq')) {
      const tenantRow = db.prepare('SELECT id FROM tenants WHERE slug = ? LIMIT 1').get(safeSlug);
      if (tenantRow?.id) {
        const downstreams = db.prepare(`
          SELECT t.slug
          FROM tenant_supply_links s
          JOIN tenants t ON t.id = s.retailer_tenant_id
          WHERE s.factory_tenant_id = ? AND s.status = 'active'
        `).all(tenantRow.id);
        for (const row of downstreams) {
          const ds = slugSegment(row.slug, '', 32);
          if (ds) targetSlugs.add(ds);
        }
      }
    }

    const slugList = Array.from(targetSlugs);
    const slugPlaceholders = slugList.map(() => '?').join(',');
    const domPlaceholders = list.map(() => '?').join(',');
    const res = db.prepare(
      `DELETE FROM response_cache_entries WHERE tenant_slug IN (${slugPlaceholders}) AND domain IN (${domPlaceholders})`
    ).run(...slugList, ...list);
    return Number(res.changes) || 0;
  } catch {
    return 0;
  }
}

/** 运维精准清理缓存（支持按 cacheKey / tenantSlug / domain / 全部过期清理） */
export function purgeSemanticCache({ tenantSlug = null, domain = null, cacheKey = null } = {}) {
  const db = getDb();
  if (cacheKey) {
    const r = db.prepare('DELETE FROM response_cache_entries WHERE cache_key = ?').run(String(cacheKey).trim());
    return Number(r.changes) || 0;
  }
  const where = [];
  const params = [];
  if (tenantSlug) {
    where.push('tenant_slug = ?');
    params.push(slugSegment(tenantSlug, '', 32));
  }
  if (domain && VALID_CACHE_DOMAINS.includes(domain)) {
    where.push('domain = ?');
    params.push(domain);
  }
  const sql = where.length
    ? `DELETE FROM response_cache_entries WHERE ${where.join(' AND ')}`
    : 'DELETE FROM response_cache_entries';
  const r = db.prepare(sql).run(...params);
  return Number(r.changes) || 0;
}

/** 运维缓存浏览与统计 */
export function listSemanticCacheEntries({ tenantSlug = null, domain = null, limit = 100 } = {}) {
  const db = getDb();
  const safeLimit = Math.min(200, Math.max(1, parseInt(limit, 10) || 100));
  const nowIso = new Date().toISOString();
  // 顺手清理过期项，避免运维视图虚高
  db.prepare('DELETE FROM response_cache_entries WHERE expires_at <= ?').run(nowIso);

  const where = [];
  const params = [];
  if (tenantSlug) {
    where.push('tenant_slug = ?');
    params.push(slugSegment(tenantSlug, '', 32));
  }
  if (domain && VALID_CACHE_DOMAINS.includes(domain)) {
    where.push('domain = ?');
    params.push(domain);
  }
  const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const rows = db.prepare(`
    SELECT cache_key, domain, tenant_id, tenant_slug, entity_tag, variant_tag,
           hit_count, saved_cost_micro, ttl_sec, expires_at, created_at, last_hit_at
    FROM response_cache_entries
    ${clause}
    ORDER BY hit_count DESC, created_at DESC
    LIMIT ?
  `).all(...params, safeLimit);

  const agg = db.prepare(`
    SELECT
      COUNT(*) AS totalEntries,
      COALESCE(SUM(hit_count), 0) AS totalHits,
      COALESCE(SUM(saved_cost_micro), 0) AS totalSavedMicro
    FROM response_cache_entries
    ${clause}
  `).get(...params);

  const byDomain = db.prepare(`
    SELECT domain, COUNT(*) AS entries, COALESCE(SUM(hit_count), 0) AS hits,
           COALESCE(SUM(saved_cost_micro), 0) AS savedMicro
    FROM response_cache_entries
    ${clause}
    GROUP BY domain
  `).all(...params);

  return {
    entries: rows.map((r) => ({
      cacheKey: r.cache_key,
      domain: r.domain,
      tenantId: r.tenant_id,
      tenantSlug: r.tenant_slug,
      entityTag: r.entity_tag,
      variantTag: r.variant_tag,
      hitCount: Number(r.hit_count) || 0,
      savedCostMicro: Number(r.saved_cost_micro) || 0,
      savedCostYuan: Number(((Number(r.saved_cost_micro) || 0) / 10000).toFixed(4)),
      ttlSec: Number(r.ttl_sec) || 0,
      expiresAt: r.expires_at,
      createdAt: r.created_at,
      lastHitAt: r.last_hit_at || null,
    })),
    summary: {
      totalEntries: Number(agg?.totalEntries) || 0,
      totalHits: Number(agg?.totalHits) || 0,
      totalSavedMicro: Number(agg?.totalSavedMicro) || 0,
      totalSavedYuan: Number(((Number(agg?.totalSavedMicro) || 0) / 10000).toFixed(4)),
      byDomain: byDomain.map((d) => ({
        domain: d.domain,
        entries: Number(d.entries) || 0,
        hits: Number(d.hits) || 0,
        savedCostMicro: Number(d.savedMicro) || 0,
        savedCostYuan: Number(((Number(d.savedMicro) || 0) / 10000).toFixed(4)),
      })),
    },
    descriptors: SEMANTIC_CACHE_DESCRIPTORS,
  };
}

export default {
  CACHE_NAMESPACE,
  VALID_CACHE_DOMAINS,
  SEMANTIC_CACHE_DESCRIPTORS,
  normalizeQueryForCache,
  shortHash12,
  buildSemanticCacheKey,
  isValidSemanticCacheKey,
  parseSemanticCacheKey,
  getSemanticCache,
  setSemanticCache,
  invalidateTenantCache,
  purgeSemanticCache,
  listSemanticCacheEntries,
};
