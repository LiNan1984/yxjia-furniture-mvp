/**
 * 多租户家具混合检索服务（自有商品 UNION ALL 上游授权认领商品）
 *
 * 设计目标：
 * - 单租户 500–2000 SKU 时绝不爆 LLM Prompt（单次严格分页 limit <= 12）
 * - 自动合并租户自有商品与通过 tenant_supply_links + store_catalog_listings 认领的上游源头厂商品
 * - SQL 结构化硬过滤（品类 / 长度 mm / 状态）+ 价格区间过滤 + 词法/家具同义词语义扩展 RRF 融合排序
 * - 全部结果强制经 pricing.js formatProductForViewer() DTO 白名单脱敏，严禁向 C 端与 LLM 泄露底价与原厂信息
 */

import { getDb, safeJsonParse } from '../db/sqlite.js';
import { formatProductForViewer, roundPriceFen } from './pricing.js';

const CATEGORY_LABELS = {
  sofa: '沙发',
  bed: '卧室床',
  cabinet: '柜类',
  table: '桌几餐桌',
  other: '其他家具',
};

// 家具垂直领域同义词图谱（词法 + 语义扩展 RRF 召回）
const FURNITURE_SYNONYM_GROUPS = [
  ['猫抓', '防猫抓', '宠物', '耐抓', '耐磨', '科技布', '纳米', '纳米皮', '生态皮'],
  ['奶油', '奶油风', '奶fufu', '温柔', '浅色', '米白', '杏色', '云朵', '燕麦', '雪尼尔'],
  ['实木', '原木', '木头', '黑胡桃', '胡桃', '胡桃木', '橡木', '落叶松', '榫卯', '燕尾榫', '木蜡油'],
  ['真皮', '皮沙发', '头层牛皮', '牛皮', '纳帕', '意式', '极简', '轻奢', '焦糖', 'baxter', '高定'],
  ['大户型', '宽敞', '横厅', '大横厅', '转角', 'l形', 'l型', '贵妃', '贵妃位', '岛屿', '大尺寸'],
  ['小户型', '紧凑', '两居', '小客厅', '直排', '三人位', '齐边', '省空间'],
  ['新中式', '中式', '禅意', '东方', '宋韵', '宋式', '竹节', '国风'],
  ['软床', '大床', '双人床', '主卧', '排骨架', '悬浮床', '床'],
  ['电视柜', '岩板', '悬浮', '储物', '格栅', '客厅柜'],
  ['餐桌', '吃饭桌', '大板桌', '一桌四椅', '餐厅', '茶桌'],
  ['好打理', '防水', '耐脏', '拆洗', '可拆洗', '科技布', '生态皮', '岩板'],
];

function normalizeQuery(q) {
  return String(q || '').toLowerCase().trim();
}

function tokenizeQuery(q) {
  const clean = normalizeQuery(q);
  if (!clean) return [];
  const rawTokens = clean
    .split(/[\s,，。、；;！!？?/\-+]+/)
    .map((t) => t.trim())
    .filter(Boolean);

  const tokens = new Set(rawTokens);
  // 针对未分词的中文短句，补充命中同义词词典中的精准业务词
  for (const group of FURNITURE_SYNONYM_GROUPS) {
    for (const term of group) {
      if (clean.includes(term)) {
        tokens.add(term);
      }
    }
  }
  // 同时抽取常见 2 字家具核心词，防止整句输入如"耐猫抓的奶油沙发"漏匹配
  const coreKeywords = [
    '沙发', '转角', '贵妃', '云朵', '豆腐块', '岛屿', '弧形',
    '双人床', '软床', '大床', '电视柜', '餐桌', '茶几', '衣柜',
    '雾霾蓝', '浅灰', '米白', '大象灰', '焦糖', '原木色', '黑胡桃',
    '亚麻', '天鹅绒', '雪尼尔', '科技布', '真皮', '牛皮', '实木', '岩板',
  ];
  for (const kw of coreKeywords) {
    if (clean.includes(kw)) tokens.add(kw);
  }
  return [...tokens];
}

function expandSynonyms(tokens) {
  const expanded = new Set();
  for (const token of tokens) {
    for (const group of FURNITURE_SYNONYM_GROUPS) {
      const hit = group.some((term) => term === token || token.includes(term) || term.includes(token));
      if (hit) {
        for (const syn of group) {
          if (!tokens.includes(syn)) expanded.add(syn);
        }
      }
    }
  }
  return [...expanded];
}

function computeCandidateEffectiveRetailFen(row) {
  if (row._isSourced) {
    if (row._customRetailFen !== null && row._customRetailFen !== undefined && Number(row._customRetailFen) > 0) {
      return Number(row._customRetailFen);
    }
    const baseWholesale = Number(row.wholesale_price_fen) || 0;
    if (baseWholesale > 0) {
      const ratio = Number(row._markupRatio) > 0 ? Number(row._markupRatio) : 1.8;
      return roundPriceFen(baseWholesale * ratio, row._priceRounding || 'end_99');
    }
  }
  return Number(row.min_retail_price_fen) || 0;
}

function fetchMergedCandidates(db, tenantId, { category = '', maxLengthCm = null, minLengthCm = null, includeDraft = false } = {}) {
  const ownStatuses = includeDraft ? ['on_sale', 'draft'] : ['on_sale'];
  const statusPlaceholders = ownStatuses.map(() => '?').join(', ');

  const ownWhere = [`p.tenant_id = ?`, `p.status IN (${statusPlaceholders})`];
  const ownParams = [tenantId, ...ownStatuses];

  const srcWhere = [
    `l.retailer_tenant_id = ?`,
    `l.is_visible = 1`,
    `s.status = 'active'`,
    `p.status = 'on_sale'`,
    `p.showroom_level = 'public'`,
  ];
  const srcParams = [tenantId];

  if (category) {
    ownWhere.push('p.category_id = ?');
    ownParams.push(String(category));
    srcWhere.push('p.category_id = ?');
    srcParams.push(String(category));
  }

  if (maxLengthCm !== null && maxLengthCm !== undefined && Number(maxLengthCm) > 0) {
    const maxMm = Math.round(Number(maxLengthCm) * 10);
    ownWhere.push('(p.length_mm = 0 OR p.length_mm <= ?)');
    ownParams.push(maxMm);
    srcWhere.push('(p.length_mm = 0 OR p.length_mm <= ?)');
    srcParams.push(maxMm);
  }

  if (minLengthCm !== null && minLengthCm !== undefined && Number(minLengthCm) > 0) {
    const minMm = Math.round(Number(minLengthCm) * 10);
    ownWhere.push('(p.length_mm = 0 OR p.length_mm >= ?)');
    ownParams.push(minMm);
    srcWhere.push('(p.length_mm = 0 OR p.length_mm >= ?)');
    srcParams.push(minMm);
  }

  const sql = `
    SELECT
      p.*,
      0 AS _isSourced,
      NULL AS _listingId,
      '' AS _customName,
      NULL AS _customRetailFen,
      '' AS _customPriceText,
      p.sort_order AS _effectiveSort,
      NULL AS _markupRatio,
      NULL AS _priceRounding,
      NULL AS _aiCostPayer,
      NULL AS _supplyLinkId
    FROM products p
    WHERE ${ownWhere.join(' AND ')}

    UNION ALL

    SELECT
      p.*,
      1 AS _isSourced,
      l.id AS _listingId,
      l.custom_name AS _customName,
      l.custom_retail_fen AS _customRetailFen,
      l.custom_price_text AS _customPriceText,
      l.sort_order AS _effectiveSort,
      s.default_markup_ratio AS _markupRatio,
      s.price_rounding AS _priceRounding,
      s.ai_cost_payer AS _aiCostPayer,
      s.id AS _supplyLinkId
    FROM store_catalog_listings l
    JOIN tenant_supply_links s
      ON s.factory_tenant_id = l.factory_tenant_id
     AND s.retailer_tenant_id = l.retailer_tenant_id
    JOIN products p
      ON p.id = l.source_product_id
    WHERE ${srcWhere.join(' AND ')}
  `;

  return db.prepare(sql).all(...ownParams, ...srcParams);
}

/**
 * 多租户混合商品检索（硬过滤 + 词法/同义词 RRF 排序 + DTO 权限脱敏）
 */
export function searchTenantCatalog(tenantId, options = {}) {
  if (!tenantId) {
    return { items: [], total: 0, limit: 8, offset: 0, expandedTerms: [], query: '' };
  }

  const {
    category = '',
    minPriceYuan = null,
    maxPriceYuan = null,
    maxLengthCm = null,
    minLengthCm = null,
    query = '',
    viewerRole = 'guest',
    isLeadUnlocked = false,
    dealerTier = 'B',
    passcodeUnlocked = false,
    includeDraft = false,
    limit = 8,
    offset = 0,
  } = options;

  const effectiveLimit = Math.min(Math.max(1, Math.round(Number(limit) || 8)), 12);
  const effectiveOffset = Math.max(0, Math.round(Number(offset) || 0));

  const db = getDb();
  const tenant = db.prepare('SELECT id, pricing_policy_json FROM tenants WHERE id = ?').get(tenantId);
  if (!tenant) {
    return { items: [], total: 0, limit: effectiveLimit, offset: effectiveOffset, expandedTerms: [], query: String(query || '') };
  }
  const pricingPolicy = safeJsonParse(tenant.pricing_policy_json, {}) || {};

  let rows = fetchMergedCandidates(db, tenantId, { category, maxLengthCm, minLengthCm, includeDraft });

  // 按上游允许品类进一步过滤授权商品
  if (rows.some((r) => r._isSourced)) {
    const linkRows = db.prepare(`
      SELECT id, allowed_categories_json FROM tenant_supply_links
      WHERE retailer_tenant_id = ? AND status = 'active'
    `).all(tenantId);
    const allowedMap = new Map(linkRows.map((l) => [l.id, safeJsonParse(l.allowed_categories_json, [])]));
    rows = rows.filter((r) => {
      if (!r._isSourced) return true;
      const allowed = allowedMap.get(r._supplyLinkId);
      if (!Array.isArray(allowed) || allowed.length === 0) return true;
      return allowed.includes(r.category_id);
    });
  }

  // 价格区间过滤（以有效零售价为准，含上游加价后价格）
  const minFen = (minPriceYuan !== null && minPriceYuan !== undefined && Number(minPriceYuan) > 0)
    ? Math.round(Number(minPriceYuan) * 100)
    : null;
  const maxFen = (maxPriceYuan !== null && maxPriceYuan !== undefined && Number(maxPriceYuan) > 0)
    ? Math.round(Number(maxPriceYuan) * 100)
    : null;

  if (minFen !== null || maxFen !== null) {
    rows = rows.filter((row) => {
      const priceFen = computeCandidateEffectiveRetailFen(row);
      if (priceFen <= 0) return false;
      if (minFen !== null && priceFen < minFen) return false;
      if (maxFen !== null && priceFen > maxFen) return false;
      return true;
    });
  }

  // 词法 + 语义同义词扩展 RRF 排序
  const tokens = tokenizeQuery(query);
  const expandedTerms = expandSynonyms(tokens);

  if (tokens.length > 0) {
    const scored = rows.map((row) => {
      const effectiveName = (row._isSourced && row._customName ? row._customName : row.name).toLowerCase();
      const subtitle = String(row.subtitle || '').toLowerCase();
      const tagsText = [
        ...safeJsonParse(row.style_tags_json, []),
        ...safeJsonParse(row.material_tags_json, []),
        ...safeJsonParse(row.scene_tags_json, []),
      ].join(' ').toLowerCase();
      const bodyText = `${effectiveName} ${subtitle} ${tagsText} ${String(row.search_text || '').toLowerCase()}`;

      let lexicalScore = 0;
      for (const tk of tokens) {
        if (effectiveName.includes(tk)) lexicalScore += 10;
        else if (subtitle.includes(tk) || tagsText.includes(tk)) lexicalScore += 6;
        else if (bodyText.includes(tk)) lexicalScore += 3;
      }

      let semanticScore = 0;
      for (const syn of expandedTerms) {
        if (effectiveName.includes(syn)) semanticScore += 5;
        else if (tagsText.includes(syn) || subtitle.includes(syn)) semanticScore += 4;
        else if (bodyText.includes(syn)) semanticScore += 2;
      }

      return { row, lexicalScore, semanticScore };
    });

    // 过滤零命中项（若全库均零命中则回退按排序返回最相关前几条以避免空响应）
    const matched = scored.filter((s) => s.lexicalScore > 0 || s.semanticScore > 0);
    const pool = matched.length > 0 ? matched : scored;

    // 分别计算词法排名和语义排名并做 RRF 融合 (k = 60)
    const lexRanked = [...pool].sort((a, b) => b.lexicalScore - a.lexicalScore || a.row._effectiveSort - b.row._effectiveSort);
    const semRanked = [...pool].sort((a, b) => b.semanticScore - a.semanticScore || a.row._effectiveSort - b.row._effectiveSort);

    const lexRankMap = new Map(lexRanked.map((item, idx) => [item, idx + 1]));
    const semRankMap = new Map(semRanked.map((item, idx) => [item, idx + 1]));

    const RRF_K = 60;
    pool.sort((a, b) => {
      const rrfA = (a.lexicalScore > 0 ? 1 / (RRF_K + lexRankMap.get(a)) : 0)
        + (a.semanticScore > 0 ? 0.85 / (RRF_K + semRankMap.get(a)) : 0);
      const rrfB = (b.lexicalScore > 0 ? 1 / (RRF_K + lexRankMap.get(b)) : 0)
        + (b.semanticScore > 0 ? 0.85 / (RRF_K + semRankMap.get(b)) : 0);
      if (Math.abs(rrfB - rrfA) > 1e-6) return rrfB - rrfA;
      return (a.row._effectiveSort || 100) - (b.row._effectiveSort || 100);
    });

    rows = pool.map((p) => p.row);
  } else {
    rows.sort((a, b) => (a._effectiveSort || 100) - (b._effectiveSort || 100));
  }

  const total = rows.length;
  const page = rows.slice(effectiveOffset, effectiveOffset + effectiveLimit);

  const items = page.map((row) => {
    const supplyLink = row._isSourced
      ? {
          id: row._supplyLinkId,
          default_markup_ratio: row._markupRatio,
          price_rounding: row._priceRounding,
          ai_cost_payer: row._aiCostPayer,
        }
      : null;

    const listing = row._isSourced
      ? {
          id: row._listingId,
          custom_name: row._customName,
          custom_retail_fen: row._customRetailFen,
          custom_price_text: row._customPriceText,
          sort_order: row._effectiveSort,
        }
      : null;

    return formatProductForViewer(row, {
      viewerRole,
      isLeadUnlocked,
      tenantPricingPolicy: pricingPolicy,
      supplyLink,
      listing,
      dealerTier,
      passcodeUnlocked,
    });
  });

  return {
    items,
    total,
    limit: effectiveLimit,
    offset: effectiveOffset,
    expandedTerms,
    query: String(query || ''),
  };
}

/**
 * 生成租户商品库极简摘要（< 200 tokens，专供 LLM System Prompt 防爆）
 */
export function getTenantCatalogSummary(tenantId) {
  if (!tenantId) {
    return {
      totalCount: 0,
      ownCount: 0,
      sourcedCount: 0,
      categories: [],
      priceRangeYuan: { min: 0, max: 0 },
      promptSummaryText: '当前暂无在售商品。',
    };
  }

  const db = getDb();
  const rows = fetchMergedCandidates(db, tenantId, { includeDraft: false });

  let ownCount = 0;
  let sourcedCount = 0;
  let globalMinFen = Infinity;
  let globalMaxFen = 0;
  const catMap = new Map();

  for (const row of rows) {
    if (row._isSourced) sourcedCount += 1;
    else ownCount += 1;

    const cat = row.category_id || 'other';
    const priceFen = computeCandidateEffectiveRetailFen(row);

    if (!catMap.has(cat)) {
      catMap.set(cat, {
        categoryId: cat,
        name: CATEGORY_LABELS[cat] || cat,
        count: 0,
        minFen: Infinity,
        maxFen: 0,
      });
    }
    const entry = catMap.get(cat);
    entry.count += 1;
    if (priceFen > 0) {
      if (priceFen < entry.minFen) entry.minFen = priceFen;
      if (priceFen > entry.maxFen) entry.maxFen = priceFen;
      if (priceFen < globalMinFen) globalMinFen = priceFen;
      if (priceFen > globalMaxFen) globalMaxFen = priceFen;
    }
  }

  const categories = [...catMap.values()].map((c) => ({
    categoryId: c.categoryId,
    name: c.name,
    count: c.count,
    minYuan: c.minFen === Infinity ? 0 : Math.round(c.minFen / 100),
    maxYuan: Math.round(c.maxFen / 100),
  }));

  const catSummary = categories
    .map((c) => `${c.name}${c.count}款${c.minYuan > 0 ? `(¥${c.minYuan}${c.maxYuan > c.minYuan ? `-¥${c.maxYuan}` : '起'})` : ''}`)
    .join('、');

  const promptSummaryText = rows.length > 0
    ? `本店共在售${rows.length}款家具：${catSummary}。严禁编造商品，需要具体推荐请调用 search_catalog 工具检索。`
    : '本店目前暂无公开在售家具。';

  return {
    totalCount: rows.length,
    ownCount,
    sourcedCount,
    categories,
    priceRangeYuan: {
      min: globalMinFen === Infinity ? 0 : Math.round(globalMinFen / 100),
      max: Math.round(globalMaxFen / 100),
    },
    promptSummaryText,
  };
}
