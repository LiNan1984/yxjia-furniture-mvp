/**
 * token-economics.js — Token 经济性计量、单模型阶梯定价、预算熔断与商业 ROI 引擎
 *
 * 成本口径与全平台严格一致：10,000 micro CNY = ¥1.00
 *   例：step-5 按输入 ¥2/1M tokens、输出 ¥6/1M tokens、前缀缓存输入 ¥0.5/1M tokens 折算为 micro CNY。
 */
import { getDb } from '../db/sqlite.js';

export const MODEL_PRICING_MICRO_PER_1M = Object.freeze({
  'step-5': { input: 20000, output: 60000, cachedInput: 5000 },
  'step-3.7-flash': { input: 5000, output: 15000, cachedInput: 1500 },
  'gpt-4o-mini': { input: 11000, output: 44000, cachedInput: 5500 },
  'doubao-seed-2-1-pro-260628': { input: 15000, output: 45000, cachedInput: 4000 },
  'tenant-guide-engine-v2': { input: 0, output: 0, cachedInput: 0 },
  'semantic-cache': { input: 0, output: 0, cachedInput: 0 },
  'safety_guardrail': { input: 0, output: 0, cachedInput: 0 },
});

const DEFAULT_BASELINE_MODEL = 'step-5';
const DEFAULT_MONTHLY_TOKEN_LIMIT = 500_000;
const DEFAULT_MONTHLY_COST_LIMIT_MICRO = 5_000_000; // ¥500
const DEFAULT_ALERT_PCT = 80;

function microToYuan(micro) {
  return Number(((Number(micro) || 0) / 10000).toFixed(4));
}

function getPricingForModel(modelId) {
  const key = String(modelId || '').trim();
  if (MODEL_PRICING_MICRO_PER_1M[key]) return MODEL_PRICING_MICRO_PER_1M[key];
  if (/step-5|reason|think/i.test(key)) return MODEL_PRICING_MICRO_PER_1M['step-5'];
  if (/step.*flash/i.test(key)) return MODEL_PRICING_MICRO_PER_1M['step-3.7-flash'];
  if (/flash|mini/i.test(key)) return MODEL_PRICING_MICRO_PER_1M['gpt-4o-mini'];
  if (/doubao/i.test(key)) return MODEL_PRICING_MICRO_PER_1M['doubao-seed-2-1-pro-260628'];
  if (/guide-engine|cache|guard/i.test(key)) return MODEL_PRICING_MICRO_PER_1M['tenant-guide-engine-v2'];
  return { input: 15000, output: 45000, cachedInput: 4000 };
}

/** 中英文混合 Token 估算（汉字 ≈ 1.4 字/token，ASCII ≈ 4 字符/token） */
export function estimateTokens(text) {
  const s = String(text || '');
  if (!s) return 0;
  let cjk = 0;
  let other = 0;
  for (let i = 0; i < s.length; i += 1) {
    const code = s.charCodeAt(i);
    if (code >= 0x4e00 && code <= 0x9fff) cjk += 1;
    else other += 1;
  }
  return Math.max(1, Math.ceil(cjk / 1.4 + other / 4));
}

/** 计算单次调用真实上游成本（micro CNY） */
export function computeTokenCostMicro({
  modelId = 'tenant-guide-engine-v2',
  promptTokens = 0,
  completionTokens = 0,
  cachedTokens = 0,
} = {}) {
  const p = getPricingForModel(modelId);
  const pt = Math.max(0, Math.round(Number(promptTokens) || 0));
  const ct = Math.max(0, Math.round(Number(completionTokens) || 0));
  const cached = Math.min(pt, Math.max(0, Math.round(Number(cachedTokens) || 0)));
  const uncachedPt = pt - cached;
  const micro = (uncachedPt * p.input + cached * p.cachedInput + ct * p.output) / 1_000_000;
  return Math.max(0, Math.round(micro));
}

/** 计算对比基线思考模型（如 step-5）因缓存或分级路由节省的费用（micro CNY） */
export function computeSavedCostMicro({
  baselineModelId = DEFAULT_BASELINE_MODEL,
  promptTokens = 0,
  completionTokens = 0,
  actualCostMicro = 0,
} = {}) {
  const baseline = computeTokenCostMicro({
    modelId: baselineModelId,
    promptTokens: Math.max(promptTokens, 260),
    completionTokens: Math.max(completionTokens, 120),
    cachedTokens: 0,
  });
  return Math.max(0, baseline - Math.max(0, Math.round(Number(actualCostMicro) || 0)));
}

/** 记录单轮对话粒度 Token 经济明细 */
export function recordTurnEconomics({
  tenantId,
  traceId = '',
  routeTier = 'L1_RULE',
  provider = 'tenant_guide_engine',
  modelId = 'tenant-guide-engine-v2',
  promptTokens = 0,
  completionTokens = 0,
  cachedTokens = 0,
  upstreamCostMicro = null,
  savedCostMicro = null,
  ttftMs = null,
  totalMs = null,
  cacheKey = '',
} = {}) {
  if (!tenantId) return null;
  try {
    const db = getDb();
    const safePt = Math.max(0, Math.round(Number(promptTokens) || 0));
    const safeCt = Math.max(0, Math.round(Number(completionTokens) || 0));
    // L0 语义缓存命中时 promptTokens=0，但 cachedTokens 记录的是命中节省的输入 Token
    const safeCached = routeTier === 'L0_CACHE'
      ? Math.max(0, Math.round(Number(cachedTokens) || 0))
      : Math.min(safePt, Math.max(0, Math.round(Number(cachedTokens) || 0)));
    const actualCost = upstreamCostMicro !== null && upstreamCostMicro !== undefined
      ? Math.max(0, Math.round(Number(upstreamCostMicro) || 0))
      : computeTokenCostMicro({ modelId, promptTokens: safePt, completionTokens: safeCt, cachedTokens: safeCached });
    const saved = savedCostMicro !== null && savedCostMicro !== undefined
      ? Math.max(0, Math.round(Number(savedCostMicro) || 0))
      : computeSavedCostMicro({ promptTokens: safePt, completionTokens: safeCt, actualCostMicro: actualCost });

    db.prepare(`
      INSERT INTO llm_usage_details (
        tenant_id, trace_id, route_tier, provider, model_id,
        prompt_tokens, completion_tokens, cached_tokens,
        upstream_cost_micro, saved_cost_micro, ttft_ms, total_ms, cache_key, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      tenantId,
      String(traceId || '').slice(0, 64),
      String(routeTier || 'L1_RULE').slice(0, 24),
      String(provider || '').slice(0, 48),
      String(modelId || '').slice(0, 80),
      safePt,
      safeCt,
      safeCached,
      actualCost,
      saved,
      typeof ttftMs === 'number' && Number.isFinite(ttftMs) ? Math.round(ttftMs * 10) / 10 : null,
      typeof totalMs === 'number' && Number.isFinite(totalMs) ? Math.round(totalMs * 10) / 10 : null,
      String(cacheKey || '').slice(0, 200),
      new Date().toISOString()
    );

    return { promptTokens: safePt, completionTokens: safeCt, cachedTokens: safeCached, upstreamCostMicro: actualCost, savedCostMicro: saved };
  } catch {
    return null;
  }
}

function monthStartIso() {
  const now = new Date();
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1, 0, 0, 0)).toISOString();
}

/** 读取单租户 Token 预算与本月实时水位 */
export function getTenantBudget(tenantId) {
  const db = getDb();
  const row = db.prepare('SELECT * FROM tenant_token_budgets WHERE tenant_id = ? LIMIT 1').get(tenantId);
  const monthlyTokenLimit = row ? Math.max(0, Number(row.monthly_token_limit) || 0) : DEFAULT_MONTHLY_TOKEN_LIMIT;
  const monthlyCostLimitMicro = row ? Math.max(0, Number(row.monthly_cost_limit_micro) || 0) : DEFAULT_MONTHLY_COST_LIMIT_MICRO;
  const alertPct = row ? Math.min(100, Math.max(10, Number(row.alert_pct) || DEFAULT_ALERT_PCT)) : DEFAULT_ALERT_PCT;
  const downgradeOnExceed = row ? Boolean(row.downgrade_on_exceed) : true;

  const since = monthStartIso();
  const agg = db.prepare(`
    SELECT
      COALESCE(SUM(prompt_tokens + completion_tokens), 0) AS usedTokens,
      COALESCE(SUM(upstream_cost_micro), 0) AS usedCostMicro,
      COALESCE(SUM(saved_cost_micro), 0) AS savedCostMicro
    FROM llm_usage_details
    WHERE tenant_id = ? AND created_at >= ?
  `).get(tenantId, since);

  const usedTokens = Number(agg?.usedTokens) || 0;
  const usedCostMicro = Number(agg?.usedCostMicro) || 0;
  const savedCostMicro = Number(agg?.savedCostMicro) || 0;

  const tokenUsagePct = monthlyTokenLimit > 0 ? Math.round((usedTokens / monthlyTokenLimit) * 1000) / 10 : 0;
  const costUsagePct = monthlyCostLimitMicro > 0 ? Math.round((usedCostMicro / monthlyCostLimitMicro) * 1000) / 10 : 0;
  const maxPct = Math.max(tokenUsagePct, costUsagePct);

  let status = 'ok';
  if (monthlyTokenLimit > 0 && usedTokens >= monthlyTokenLimit) status = 'exceeded';
  else if (monthlyCostLimitMicro > 0 && usedCostMicro >= monthlyCostLimitMicro) status = 'exceeded';
  else if (maxPct >= alertPct) status = 'warning';

  return {
    tenantId,
    monthlyTokenLimit,
    monthlyCostLimitMicro,
    monthlyCostLimitYuan: microToYuan(monthlyCostLimitMicro),
    alertPct,
    downgradeOnExceed,
    usedTokens,
    usedCostMicro,
    usedCostYuan: microToYuan(usedCostMicro),
    savedCostMicro,
    savedCostYuan: microToYuan(savedCostMicro),
    tokenUsagePct,
    costUsagePct,
    status,
  };
}

/** 更新租户 Token 预算阈值 */
export function upsertTenantBudget(tenantId, patch = {}) {
  const db = getDb();
  const existing = db.prepare('SELECT * FROM tenant_token_budgets WHERE tenant_id = ? LIMIT 1').get(tenantId);
  const monthlyTokenLimit = patch.monthlyTokenLimit !== undefined
    ? Math.max(0, Math.round(Number(patch.monthlyTokenLimit) || 0))
    : (existing ? Number(existing.monthly_token_limit) : DEFAULT_MONTHLY_TOKEN_LIMIT);
  const monthlyCostLimitMicro = patch.monthlyCostLimitMicro !== undefined
    ? Math.max(0, Math.round(Number(patch.monthlyCostLimitMicro) || 0))
    : (patch.monthlyCostLimitYuan !== undefined
        ? Math.max(0, Math.round(Number(patch.monthlyCostLimitYuan) * 10000))
        : (existing ? Number(existing.monthly_cost_limit_micro) : DEFAULT_MONTHLY_COST_LIMIT_MICRO));
  const alertPct = patch.alertPct !== undefined && Number.isFinite(Number(patch.alertPct))
    ? Math.min(100, Math.max(10, Math.round(Number(patch.alertPct))))
    : (existing ? Number(existing.alert_pct) : DEFAULT_ALERT_PCT);
  const downgradeOnExceed = patch.downgradeOnExceed !== undefined
    ? (patch.downgradeOnExceed ? 1 : 0)
    : (existing ? Number(existing.downgrade_on_exceed) : 1);

  db.prepare(`
    INSERT INTO tenant_token_budgets (
      tenant_id, monthly_token_limit, monthly_cost_limit_micro, alert_pct, downgrade_on_exceed, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(tenant_id) DO UPDATE SET
      monthly_token_limit = excluded.monthly_token_limit,
      monthly_cost_limit_micro = excluded.monthly_cost_limit_micro,
      alert_pct = excluded.alert_pct,
      downgrade_on_exceed = excluded.downgrade_on_exceed,
      updated_at = excluded.updated_at
  `).run(tenantId, monthlyTokenLimit, monthlyCostLimitMicro, alertPct, downgradeOnExceed, new Date().toISOString());

  return getTenantBudget(tenantId);
}

/** 聚合 Token 经济性 + TTFT 分位 + 缓存省钱 + 租户预算水位 */
export function getTokenEconomicsSummary({ tenantId = null, days = 30 } = {}) {
  const db = getDb();
  const safeDays = Math.min(365, Math.max(1, parseInt(days, 10) || 30));
  const sinceIso = new Date(Date.now() - safeDays * 86400 * 1000).toISOString();
  const where = tenantId ? 'WHERE created_at >= ? AND tenant_id = ?' : 'WHERE created_at >= ?';
  const params = tenantId ? [sinceIso, tenantId] : [sinceIso];

  const totals = db.prepare(`
    SELECT
      COUNT(*) AS totalTurns,
      COALESCE(SUM(prompt_tokens), 0) AS promptTokens,
      COALESCE(SUM(completion_tokens), 0) AS completionTokens,
      COALESCE(SUM(cached_tokens), 0) AS cachedTokens,
      COALESCE(SUM(upstream_cost_micro), 0) AS upstreamCostMicro,
      COALESCE(SUM(saved_cost_micro), 0) AS savedCostMicro,
      SUM(CASE WHEN route_tier = 'L0_CACHE' THEN 1 ELSE 0 END) AS cacheHitTurns,
      SUM(CASE WHEN route_tier = 'L1_RULE' THEN 1 ELSE 0 END) AS ruleTurns
    FROM llm_usage_details
    ${where}
  `).get(...params);

  const byTier = db.prepare(`
    SELECT
      route_tier AS routeTier,
      COUNT(*) AS turns,
      COALESCE(SUM(prompt_tokens + completion_tokens), 0) AS tokens,
      COALESCE(SUM(upstream_cost_micro), 0) AS costMicro,
      COALESCE(SUM(saved_cost_micro), 0) AS savedMicro,
      AVG(ttft_ms) AS avgTtftMs
    FROM llm_usage_details
    ${where}
    GROUP BY route_tier
    ORDER BY turns DESC
  `).all(...params);

  const byModel = db.prepare(`
    SELECT
      model_id AS modelId,
      COUNT(*) AS turns,
      COALESCE(SUM(prompt_tokens), 0) AS promptTokens,
      COALESCE(SUM(completion_tokens), 0) AS completionTokens,
      COALESCE(SUM(cached_tokens), 0) AS cachedTokens,
      COALESCE(SUM(upstream_cost_micro), 0) AS costMicro
    FROM llm_usage_details
    ${where}
    GROUP BY model_id
    ORDER BY costMicro DESC, turns DESC
  `).all(...params);

  // TTFT 分位计算：按时间倒序取最近 1000 条有效样本再升序求分位，避免 ORDER BY ttft_ms ASC 偏低估算长尾
  const ttftRows = db.prepare(`
    SELECT ttft_ms FROM llm_usage_details
    ${where} AND ttft_ms IS NOT NULL
    ORDER BY created_at DESC, id DESC
    LIMIT 1000
  `).all(...params)
    .map((r) => Number(r.ttft_ms))
    .filter((v) => Number.isFinite(v))
    .sort((a, b) => a - b);

  const pct = (arr, p) => {
    if (!arr.length) return null;
    const idx = Math.min(arr.length - 1, Math.max(0, Math.ceil((p / 100) * arr.length) - 1));
    return Math.round(arr[idx] * 10) / 10;
  };

  const totalTurns = Number(totals?.totalTurns) || 0;
  const cacheHitTurns = Number(totals?.cacheHitTurns) || 0;
  const ruleTurns = Number(totals?.ruleTurns) || 0;
  const cacheHitRate = totalTurns > 0 ? Math.round((cacheHitTurns / totalTurns) * 1000) / 10 : 0;
  const zeroCostRate = totalTurns > 0 ? Math.round(((cacheHitTurns + ruleTurns) / totalTurns) * 1000) / 10 : 0;

  const tenantRows = tenantId
    ? db.prepare('SELECT id, slug, name FROM tenants WHERE id = ?').all(tenantId)
    : db.prepare('SELECT id, slug, name FROM tenants ORDER BY created_at DESC LIMIT 50').all();

  const budgets = tenantRows.map((t) => ({
    slug: t.slug,
    name: t.name,
    ...getTenantBudget(t.id),
  }));

  const leadsCount = (tenantId
    ? db.prepare('SELECT COUNT(*) AS cnt FROM leads_appointments WHERE tenant_id = ? AND created_at >= ?').get(tenantId, sinceIso)
    : db.prepare('SELECT COUNT(*) AS cnt FROM leads_appointments WHERE created_at >= ?').get(sinceIso))?.cnt || 0;
  const totalCostMicro = Number(totals?.upstreamCostMicro) || 0;
  const cplYuan = Number(leadsCount) > 0 ? Number((microToYuan(totalCostMicro) / Number(leadsCount)).toFixed(4)) : 0;

  return {
    windowDays: safeDays,
    totals: {
      totalTurns,
      promptTokens: Number(totals?.promptTokens) || 0,
      completionTokens: Number(totals?.completionTokens) || 0,
      totalTokens: (Number(totals?.promptTokens) || 0) + (Number(totals?.completionTokens) || 0),
      cachedTokens: Number(totals?.cachedTokens) || 0,
      upstreamCostMicro: totalCostMicro,
      upstreamCostYuan: microToYuan(totalCostMicro),
      savedCostMicro: Number(totals?.savedCostMicro) || 0,
      savedCostYuan: microToYuan(totals?.savedCostMicro),
      cacheHitTurns,
      ruleTurns,
      cacheHitRate,
      zeroCostRate,
      cplYuan,
      totalLeads: Number(leadsCount) || 0,
    },
    ttft: {
      p50Ms: pct(ttftRows, 50),
      p95Ms: pct(ttftRows, 95),
      p99Ms: pct(ttftRows, 99),
      samples: ttftRows.length,
    },
    byTier: byTier.map((r) => ({
      routeTier: r.routeTier,
      turns: Number(r.turns) || 0,
      tokens: Number(r.tokens) || 0,
      costMicro: Number(r.costMicro) || 0,
      costYuan: microToYuan(r.costMicro),
      savedMicro: Number(r.savedMicro) || 0,
      savedYuan: microToYuan(r.savedMicro),
      avgTtftMs: r.avgTtftMs !== null ? Math.round(Number(r.avgTtftMs) * 10) / 10 : null,
    })),
    byModel: byModel.map((r) => ({
      modelId: r.modelId,
      turns: Number(r.turns) || 0,
      promptTokens: Number(r.promptTokens) || 0,
      completionTokens: Number(r.completionTokens) || 0,
      cachedTokens: Number(r.cachedTokens) || 0,
      costMicro: Number(r.costMicro) || 0,
      costYuan: microToYuan(r.costMicro),
    })),
    pricingTable: MODEL_PRICING_MICRO_PER_1M,
    budgets,
  };
}

export default {
  MODEL_PRICING_MICRO_PER_1M,
  estimateTokens,
  computeTokenCostMicro,
  computeSavedCostMicro,
  recordTurnEconomics,
  getTenantBudget,
  upsertTenantBudget,
  getTokenEconomicsSummary,
};
