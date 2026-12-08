/**
 * 产业带选厂发现广场公开 REST API（/api/mall/*）
 *
 * 隐私铁律：
 * - 仅暴露 status = 'active' 租户的公开档案、默认 IP 形象、公开在售款数与产业带标签
 * - 严禁返回任何批发底价、成本价、私密馆口令、通知密钥或私域顾客线索
 * - 与独立私域展厅单向解耦：广场卡片通过 /s/:slug?from=mall 导流至各家白标展厅，私域展厅绝不反向回流广场
 */

import express from 'express';
import { getDb, safeJsonParse } from '../db/sqlite.js';
import { deriveThemeTokens } from '../services/theme.js';
import { roundPriceFen } from '../services/pricing.js';

const CATEGORY_LABELS = {
  sofa: '沙发',
  bed: '卧室床',
  cabinet: '柜类',
  table: '桌几餐桌',
  other: '其他家具',
};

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
        console.error(`[platform.mall] ${req.method} ${req.originalUrl}:`, err?.stack || err);
      }
      fail(res, status, message);
    });
  };
}

function loadPublicFactoryProfiles(db) {
  const tenants = db.prepare(`
    SELECT
      id, slug, name, slogan, tenant_type, industry_belt, city,
      verify_status, address, business_hours, theme_config_json,
      pricing_policy_json, created_at
    FROM tenants
    WHERE status = 'active'
    ORDER BY
      CASE WHEN verify_status = 'verified' THEN 0 ELSE 1 END ASC,
      created_at ASC
  `).all();

  return tenants.map((t) => {
    const rawTheme = safeJsonParse(t.theme_config_json, {}) || {};
    const theme = rawTheme.cssVars ? rawTheme : deriveThemeTokens(rawTheme.seedHex || '#C8A86B', rawTheme.surfaceTone || 'warm');
    const pricingPolicy = safeJsonParse(t.pricing_policy_json, {}) || {};

    const defaultAvatar = db.prepare(`
      SELECT id, name, role_title, role_type, style_track, portrait_url, avatar_thumb_url, greeting_text, dialect
      FROM avatars
      WHERE tenant_id = ? AND status = 'active'
      ORDER BY is_default DESC, created_at ASC
      LIMIT 1
    `).get(t.id);

    // 仅查公开在售自有商品 + 公开认领可见商品（严禁查 wholesale_price_fen / cost_price_fen）
    const ownProducts = db.prepare(`
      SELECT id, category_id, name, cover_image, style_tags_json, material_tags_json, min_retail_price_fen
      FROM products
      WHERE tenant_id = ? AND status = 'on_sale' AND showroom_level = 'public'
      ORDER BY sort_order ASC, created_at DESC
    `).all(t.id);

    const sourcedProducts = db.prepare(`
      SELECT p.id, p.category_id, COALESCE(NULLIF(l.custom_name, ''), p.name) AS name,
             p.cover_image, p.style_tags_json, p.material_tags_json,
             l.custom_retail_fen AS _custom_retail_fen,
             p.min_retail_price_fen AS _source_min_retail_fen,
             p.wholesale_price_fen AS _source_wholesale_fen,
             s.default_markup_ratio AS _markup_ratio,
             s.price_rounding AS _price_rounding
      FROM store_catalog_listings l
      JOIN tenant_supply_links s
        ON s.factory_tenant_id = l.factory_tenant_id
       AND s.retailer_tenant_id = l.retailer_tenant_id
       AND s.status = 'active'
      JOIN products p ON p.id = l.source_product_id AND p.status = 'on_sale' AND p.showroom_level = 'public'
      WHERE l.retailer_tenant_id = ? AND l.is_visible = 1
      ORDER BY l.sort_order ASC
    `).all(t.id).map((row) => {
      // 仅在服务端内部将上游认领款换算为下游门店有效零售价（严禁对外暴露上游底价）
      let effectiveRetailFen = Number(row._source_min_retail_fen) || 0;
      if (row._custom_retail_fen !== null && row._custom_retail_fen !== undefined && Number(row._custom_retail_fen) > 0) {
        effectiveRetailFen = Number(row._custom_retail_fen);
      } else if (Number(row._source_wholesale_fen) > 0) {
        const ratio = Number(row._markup_ratio) > 0 ? Number(row._markup_ratio) : 1.8;
        effectiveRetailFen = roundPriceFen(Number(row._source_wholesale_fen) * ratio, row._price_rounding || 'end_99');
      }
      return {
        id: row.id,
        category_id: row.category_id,
        name: row.name,
        cover_image: row.cover_image,
        style_tags_json: row.style_tags_json,
        material_tags_json: row.material_tags_json,
        min_retail_price_fen: effectiveRetailFen,
      };
    });

    const allPublicProducts = [...ownProducts, ...sourcedProducts];
    const tagCounts = new Map();
    const categoriesSet = new Set();
    let minYuan = Infinity;
    let maxYuan = 0;

    for (const p of allPublicProducts) {
      if (p.category_id) categoriesSet.add(p.category_id);
      const yuan = Math.round((Number(p.min_retail_price_fen) || 0) / 100);
      if (yuan > 0) {
        if (yuan < minYuan) minYuan = yuan;
        if (yuan > maxYuan) maxYuan = yuan;
      }
      const tags = [
        ...safeJsonParse(p.style_tags_json, []),
        ...safeJsonParse(p.material_tags_json, []),
      ];
      for (const tg of tags) {
        if (tg) tagCounts.set(tg, (tagCounts.get(tg) || 0) + 1);
      }
    }

    const tags = [...tagCounts.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 6)
      .map(([tag]) => tag);

    const isBlind = pricingPolicy.mode === 'l0_blind';
    const priceHint = isBlind
      ? '工厂直享价（入馆解锁）'
      : (minYuan !== Infinity
          ? (maxYuan > minYuan ? `¥${minYuan.toLocaleString('zh-CN')} – ¥${maxYuan.toLocaleString('zh-CN')}` : `¥${minYuan.toLocaleString('zh-CN')} 起`)
          : '到店询价');

    const sampleProducts = allPublicProducts.slice(0, 3).map((p) => ({
      id: p.id,
      name: p.name,
      categoryId: p.category_id,
      coverImage: p.cover_image,
    }));

    return {
      id: t.id,
      slug: t.slug,
      name: t.name,
      slogan: t.slogan || '',
      tenantType: t.tenant_type,
      tenantTypeLabel: t.tenant_type === 'factory' ? '源头工厂' : (t.tenant_type === 'hybrid' ? '前店后厂' : '线下体验店'),
      industryBelt: t.industry_belt || '本地优选',
      city: t.city || '',
      verifyStatus: t.verify_status,
      verified: t.verify_status === 'verified',
      address: t.address || '',
      businessHours: t.business_hours || '',
      onSaleCount: allPublicProducts.length,
      categories: [...categoriesSet],
      categoryLabels: [...categoriesSet].map((c) => CATEGORY_LABELS[c] || c),
      tags,
      priceHint,
      priceRangeYuan: {
        min: isBlind ? null : (minYuan === Infinity ? 0 : minYuan),
        max: isBlind ? null : maxYuan,
        blind: isBlind,
      },
      sampleProducts,
      themeAccent: theme.brandAccent,
      themeInk: theme.brandInk,
      avatar: defaultAvatar ? {
        id: defaultAvatar.id,
        name: defaultAvatar.name,
        roleTitle: defaultAvatar.role_title || '',
        roleType: defaultAvatar.role_type || 'retail_guide',
        styleTrack: defaultAvatar.style_track || 'friendly',
        portraitUrl: defaultAvatar.portrait_url || '',
        avatarThumbUrl: defaultAvatar.avatar_thumb_url || '',
        greetingText: defaultAvatar.greeting_text || '',
        dialect: defaultAvatar.dialect || 'mandarin',
      } : null,
      storeUrl: `/s/${t.slug}?from=mall`,
    };
  });
}

export function createMallRouter() {
  const router = express.Router();
  router.use(express.json({ limit: '2mb' }));

  // ---------- 1. GET /factories?belt=&type=&q= ----------
  router.get('/factories', wrapAsync(async (req, res) => {
    const db = getDb();
    const belt = String(req.query.belt || '').trim();
    const type = String(req.query.type || '').trim();
    const q = String(req.query.q || '').trim().toLowerCase();

    const all = loadPublicFactoryProfiles(db);
    const belts = [...new Set(all.map((f) => f.industryBelt).filter(Boolean))];

    const filtered = all.filter((f) => {
      if (belt && !f.industryBelt.includes(belt)) return false;
      if (type && ['factory', 'retailer', 'hybrid'].includes(type) && f.tenantType !== type) return false;
      if (q) {
        const hay = [
          f.name,
          f.slogan,
          f.industryBelt,
          f.city,
          f.slug,
          ...f.tags,
          ...f.categoryLabels,
          f.avatar?.name || '',
        ].join(' ').toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    return ok(res, {
      factories: filtered,
      total: filtered.length,
      belts,
    });
  }));

  // ---------- 2. POST /match ----------
  router.post('/match', wrapAsync(async (req, res) => {
    const db = getDb();
    const body = req.body || {};
    const rawBudget = body.budgetYuan ?? body.budget;
    let budgetYuan = Number(rawBudget) > 0 ? Number(rawBudget) : null;
    if (!budgetYuan && typeof rawBudget === 'string') {
      if (rawBudget.includes('3千') || rawBudget === 'under_3k') budgetYuan = 3000;
      else if (rawBudget.includes('5千') || rawBudget === '5k_10k') budgetYuan = 7500;
      else if (rawBudget.includes('1万') || rawBudget.includes('3万') || rawBudget === 'over_10k') budgetYuan = 18000;
      else {
        const m = rawBudget.match(/(\d+(?:\.\d+)?)/);
        if (m) budgetYuan = Math.round(Number(m[1]) * (rawBudget.includes('万') ? 10000 : 1));
      }
    }
    const style = String(body.style || '').trim();
    const category = String(body.category || '').trim();
    const city = String(body.city || '').trim();

    const all = loadPublicFactoryProfiles(db);

    const scored = all.map((f) => {
      let score = 20; // 基础分
      const reasons = [];

      // 1. 认证与源头厂加分
      if (f.verified) {
        score += 10;
      }
      if (f.tenantType === 'factory') {
        score += 8;
        reasons.push(`${f.industryBelt || f.city || '源头'}认证源头厂直供，省去中间加价`);
      } else {
        reasons.push(`${f.city || '本地'}实体体验馆，支持预约到店试坐验货`);
      }

      // 2. 品类匹配（+30）
      if (category) {
        const catMap = { 沙发: 'sofa', 床: 'bed', 卧室床: 'bed', 柜: 'cabinet', 柜类: 'cabinet', 电视柜: 'cabinet', 餐桌: 'table', 桌几: 'table' };
        const normCat = catMap[category] || category;
        if (f.categories.includes(normCat)) {
          score += 30;
          reasons.push(`主营包含「${CATEGORY_LABELS[normCat] || category}」品类，共有 ${f.onSaleCount} 款在售可 AI 试摆`);
        }
      } else if (f.onSaleCount > 0) {
        score += Math.min(12, f.onSaleCount * 2);
      }

      // 3. 风格/材质关键词匹配（按命中占比给分，最高 +32）
      if (style) {
        const styleTokens = style
          .split(/[\s,，、/]+/)
          .map((s) => s.trim())
          .filter(Boolean);
        const hay = `${f.name} ${f.slogan} ${f.industryBelt} ${f.tags.join(' ')} ${f.sampleProducts.map((p) => p.name).join(' ')}`;
        const hits = styleTokens.filter((tk) => hay.includes(tk));
        if (hits.length > 0) {
          const hitRatio = styleTokens.length > 0 ? hits.length / styleTokens.length : 1;
          score += Math.round(12 + hitRatio * 20);
          reasons.push(`擅长「${hits.join('、')}」风格与材质工艺`);
        }
      }

      // 4. 预算带贴合（+25）
      if (budgetYuan) {
        const { min, max } = f.priceRangeYuan;
        if (min > 0 && max > 0) {
          if (budgetYuan >= min * 0.85 && budgetYuan <= max * 1.25) {
            score += 25;
            reasons.push(`主力价格带契合您的 ¥${budgetYuan.toLocaleString('zh-CN')} 预算区间`);
          } else if (budgetYuan >= min * 0.6) {
            score += 12;
            reasons.push(`支持按面料等级（A-D 档）与尺寸灵活定制控预算`);
          }
        } else {
          score += 10;
        }
      }

      // 5. 城市/产业带匹配（+22）
      if (city) {
        if (f.city.includes(city) || f.industryBelt.includes(city) || f.address.includes(city)) {
          score += 22;
          reasons.push(`位于或临近「${city}」，看厂试坐与物流交付更便利`);
        }
      }

      if (f.avatar) {
        reasons.push(`配备专属 AI 顾问「${f.avatar.name}」提供客厅 1:1 实景试摆`);
      }

      const maxPossible = 38 + (category ? 30 : 12) + (style ? 32 : 0) + (budgetYuan ? 25 : 0) + (city ? 22 : 0);
      const normalizedScore = Math.min(99, Math.max(40, Math.round((score / Math.max(1, maxPossible)) * 99)));

      return {
        ...f,
        _rawScore: score,
        matchScore: normalizedScore,
        matchReasons: [...new Set(reasons)].slice(0, 4),
      };
    });

    scored.sort((a, b) => b._rawScore - a._rawScore || b.onSaleCount - a.onSaleCount);

    const recommendations = scored.slice(0, 3).map(({ _rawScore, ...pub }) => pub);

    return ok(res, {
      recommendations,
      totalEvaluated: scored.length,
      criteria: {
        budgetYuan,
        style,
        category,
        city,
      },
    });
  }));

  return router;
}

const mallRouter = createMallRouter();
export default mallRouter;
