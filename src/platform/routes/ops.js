/**
 * 平台超管运维与算力成本大盘 REST API（/api/ops/*）
 *
 * 权限控制：
 * - 仅允许 users.is_platform_admin = 1 的超管账号登录（默认种子账号：13800000001 / ops123456）
 * - requireOpsAuth 强制校验 session.scope === 'ops' && session.isPlatformAdmin === true
 * - 统一成本换算口径：10,000 micro CNY = ¥1.00（与 tryon-router.js / avatar-factory.js 完全一致）
 */

import express from 'express';
import {
  getDb,
  newId,
  withTransaction,
} from '../db/sqlite.js';
import {
  maskPhone,
  verifyPassword,
  createSession,
  revokeSession,
  extractSessionToken,
  resolveSession,
  buildSessionCookie,
  clearSessionCookie,
} from '../services/auth.js';
import { cleanupExpiredRooms } from '../services/retention-cleanup.js';
import { checkPostgresReadiness } from '../db/postgres-adapter.js';
import { getLlmStatus } from '../services/llm-client.js';
import { getTokenEconomicsSummary, upsertTenantBudget } from '../services/token-economics.js';
import { listRecentTraces, getTraceWaterfall } from '../services/trace.js';
import { queryLogs } from '../services/logger.js';
import { listSemanticCacheEntries, purgeSemanticCache, invalidateTenantCache } from '../services/semantic-cache.js';
import { writeAuditLog, queryAuditLogs } from '../services/rbac.js';

export const PLAN_CATALOG = {
  trial: {
    planCode: 'trial',
    name: '30 天体验版',
    annualPriceFen: 0,
    quotaTryonTotal: 50,
    quotaChatTotal: 2000,
    quotaSkuLimit: 30,
    quotaAvatarLimit: 1,
  },
  store_398: {
    planCode: 'store_398',
    name: '门店轻量版 ¥398/年',
    annualPriceFen: 39800,
    quotaTryonTotal: 240,
    quotaChatTotal: 5000,
    quotaSkuLimit: 50,
    quotaAvatarLimit: 1,
  },
  standard_2480: {
    planCode: 'standard_2480',
    name: '专业展厅版 ¥2,480/年',
    annualPriceFen: 248000,
    quotaTryonTotal: 500,
    quotaChatTotal: 10000,
    quotaSkuLimit: 300,
    quotaAvatarLimit: 2,
  },
  factory_6800: {
    planCode: 'factory_6800',
    name: '源头工厂版 ¥6,800/年',
    annualPriceFen: 680000,
    quotaTryonTotal: 2000,
    quotaChatTotal: 30000,
    quotaSkuLimit: 9999,
    quotaAvatarLimit: 3,
  },
  flagship_19800: {
    planCode: 'flagship_19800',
    name: '产业带旗舰版 ¥19,800/年',
    annualPriceFen: 1980000,
    quotaTryonTotal: 10000,
    quotaChatTotal: 100000,
    quotaSkuLimit: 99999,
    quotaAvatarLimit: 10,
  },
};

const VALID_TENANT_STATUSES = new Set(['pending_review', 'active', 'suspended']);
const VALID_VERIFY_STATUSES = new Set(['pending', 'verified', 'rejected']);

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
        console.error(`[platform.ops] ${req.method} ${req.originalUrl}:`, err?.stack || err);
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

function microToYuan(micro) {
  return Number(((Number(micro) || 0) / 10000).toFixed(4));
}

function formatLedgerRow(r) {
  return {
    id: r.id,
    tenantId: r.tenant_id,
    tenantSlug: r.tenant_slug || '',
    tenantName: r.tenant_name || '',
    eventType: r.event_type,
    refId: r.ref_id || '',
    provider: r.provider || '',
    modelId: r.model_id || '',
    units: Number(r.units) || 0,
    unitType: r.unit_type || 'call',
    upstreamCostMicro: Number(r.upstream_cost_micro) || 0,
    upstreamCostYuan: microToYuan(r.upstream_cost_micro),
    billedQuotaDelta: Number(r.billed_quota_delta) || 0,
    createdAt: r.created_at,
  };
}

export function createOpsRouter() {
  const router = express.Router();
  router.use(express.json({ limit: '5mb' }));

  const requireOpsAuth = wrapAsync(async (req, res, next) => {
    const cookies = parseCookies(req);
    // 只读 ops 作用域会话：同浏览器同时登录 C 端/工作台时，不能被 pf_cust_session 抢占
    const session = resolveSession({ headers: req.headers, cookies }, { expectedScope: 'ops' });

    if (!session || session.scope !== 'ops' || !session.isPlatformAdmin) {
      return fail(res, 401, '需要平台超级管理员权限，请先登录运维大盘');
    }

    const db = getDb();
    const adminRow = db.prepare('SELECT is_platform_admin FROM users WHERE id = ? LIMIT 1').get(session.userId);
    const opsRole = Number(adminRow?.is_platform_admin) === 2 ? 'ops_auditor' : 'ops_admin';

    req.opsSession = session;
    req.opsRole = opsRole;
    req.opsUser = {
      id: session.userId,
      phone: session.phone,
      maskedPhone: session.maskedPhone,
      nickname: session.nickname,
      isPlatformAdmin: true,
      opsRole,
    };
    return next();
  });

  const requireOpsWrite = (req, res, next) => {
    if (req.opsRole !== 'ops_admin') {
      return fail(res, 403, '只读合规审计员账号无权执行变更操作，请联系平台超管');
    }
    return next();
  };

  // ---------- 1. POST /login ----------
  router.post('/login', wrapAsync(async (req, res) => {
    const phone = String(req.body?.phone || '').trim();
    const password = String(req.body?.password || '');

    if (!phone || !password) {
      return fail(res, 400, '请输入超管账号手机号与密码');
    }

    const db = getDb();
    const user = db.prepare(`
      SELECT * FROM users
      WHERE phone = ? AND status = 'active' AND is_platform_admin >= 1
      LIMIT 1
    `).get(phone);

    if (!user || !verifyPassword(password, user.password_hash)) {
      return fail(res, 401, '超管手机号或密码错误');
    }

    const opsRole = Number(user.is_platform_admin) === 2 ? 'ops_auditor' : 'ops_admin';
    const session = createSession({
      userId: user.id,
      tenantId: null,
      scope: 'ops',
      ttlHours: 12,
    });

    res.append('Set-Cookie', buildSessionCookie(session.token, { maxAgeSec: 12 * 3600 }));

    writeAuditLog({
      actorUserId: user.id,
      actorPhone: user.phone,
      actorRole: opsRole,
      action: 'ops.login',
      targetType: 'session',
      targetId: user.id,
      traceId: req.requestId || '',
      ip: req.ip || '',
    });

    return ok(res, {
      token: session.token,
      user: {
        id: user.id,
        phone: user.phone,
        maskedPhone: maskPhone(user.phone),
        nickname: user.nickname,
        isPlatformAdmin: true,
        opsRole,
      },
    });
  }));

  router.post('/logout', wrapAsync(async (req, res) => {
    const token = extractSessionToken(req, { expectedScope: 'ops' });
    if (token) revokeSession(token);
    res.append('Set-Cookie', clearSessionCookie('ops'));
    return ok(res, { ok: true });
  }));

  // ---------- 以下全部需要超管鉴权 ----------
  router.use(requireOpsAuth);

  router.get('/me', wrapAsync(async (req, res) => {
    return ok(res, { user: req.opsUser });
  }));

  // ---------- 2. GET /overview ----------
  router.get('/overview', wrapAsync(async (_req, res) => {
    const db = getDb();

    const tenantStats = db.prepare(`
      SELECT
        COUNT(*) AS totalTenants,
        SUM(CASE WHEN status = 'active' THEN 1 ELSE 0 END) AS activeTenants,
        SUM(CASE WHEN status = 'pending_review' THEN 1 ELSE 0 END) AS pendingReviewTenants,
        SUM(CASE WHEN status = 'suspended' THEN 1 ELSE 0 END) AS suspendedTenants,
        SUM(CASE WHEN tenant_type = 'factory' THEN 1 ELSE 0 END) AS factoryCount,
        SUM(CASE WHEN tenant_type = 'retailer' THEN 1 ELSE 0 END) AS retailerCount,
        SUM(CASE WHEN tenant_type = 'hybrid' THEN 1 ELSE 0 END) AS hybridCount
      FROM tenants
    `).get();

    const tryonStats = db.prepare(`
      SELECT
        COUNT(*) AS totalTryons,
        SUM(CASE WHEN cache_hit = 1 THEN 1 ELSE 0 END) AS cacheHitTryons,
        SUM(CASE WHEN result_grade = 'real_ai' THEN 1 ELSE 0 END) AS realAiTryons,
        SUM(CASE WHEN result_grade = 'preview_fallback' THEN 1 ELSE 0 END) AS previewFallbackTryons
      FROM tryon_jobs
    `).get();

    const totalTryons = Number(tryonStats?.totalTryons) || 0;
    const cacheHitTryons = Number(tryonStats?.cacheHitTryons) || 0;
    const cacheHitRate = totalTryons > 0 ? Math.round((cacheHitTryons / totalTryons) * 1000) / 10 : 0;

    const arrRow = db.prepare(`
      SELECT COALESCE(SUM(annual_price_fen), 0) AS totalArrFen
      FROM subscriptions
      WHERE status = 'active'
    `).get();

    const costRow = db.prepare(`
      SELECT COALESCE(SUM(upstream_cost_micro), 0) AS totalCostMicro
      FROM usage_ledger
    `).get();

    const leadsRow = db.prepare('SELECT COUNT(*) AS cnt FROM leads_appointments').get();
    const linksRow = db.prepare('SELECT COUNT(*) AS cnt FROM tenant_supply_links WHERE status = \'active\'').get();

    const totalArrFen = Number(arrRow?.totalArrFen) || 0;
    const totalArrYuan = Number((totalArrFen / 100).toFixed(2));
    const totalUpstreamCostMicro = Number(costRow?.totalCostMicro) || 0;
    const totalUpstreamCostYuan = microToYuan(totalUpstreamCostMicro);
    const grossProfitYuan = Number((totalArrYuan - totalUpstreamCostYuan).toFixed(2));
    const grossMarginPct = totalArrYuan > 0
      ? Number((((totalArrYuan - totalUpstreamCostYuan) / totalArrYuan) * 100).toFixed(2))
      : 100;

    const recentLedgerRows = db.prepare(`
      SELECT u.*, t.slug AS tenant_slug, t.name AS tenant_name
      FROM usage_ledger u
      LEFT JOIN tenants t ON t.id = u.tenant_id
      ORDER BY u.id DESC
      LIMIT 30
    `).all();

    return ok(res, {
      tenants: {
        total: Number(tenantStats?.totalTenants) || 0,
        active: Number(tenantStats?.activeTenants) || 0,
        pendingReview: Number(tenantStats?.pendingReviewTenants) || 0,
        suspended: Number(tenantStats?.suspendedTenants) || 0,
        factoryCount: Number(tenantStats?.factoryCount) || 0,
        retailerCount: Number(tenantStats?.retailerCount) || 0,
        hybridCount: Number(tenantStats?.hybridCount) || 0,
      },
      tryon: {
        totalTryons,
        cacheHitTryons,
        cacheHitRate,
        realAiTryons: Number(tryonStats?.realAiTryons) || 0,
        previewFallbackTryons: Number(tryonStats?.previewFallbackTryons) || 0,
      },
      network: {
        totalLeads: Number(leadsRow?.cnt) || 0,
        activeSupplyLinks: Number(linksRow?.cnt) || 0,
      },
      financials: {
        totalArrFen,
        totalArrYuan,
        totalUpstreamCostMicro,
        totalUpstreamCostYuan,
        grossProfitYuan,
        grossMarginPct,
      },
      recentLedger: recentLedgerRows.map(formatLedgerRow),
      plans: Object.values(PLAN_CATALOG),
    });
  }));

  // ---------- 3. GET /tenants ----------
  router.get('/tenants', wrapAsync(async (req, res) => {
    const db = getDb();
    const statusFilter = String(req.query.status || '').trim();
    const typeFilter = String(req.query.type || '').trim();
    const q = String(req.query.q || '').trim().toLowerCase();

    const where = [];
    const params = [];
    if (VALID_TENANT_STATUSES.has(statusFilter)) {
      where.push('t.status = ?');
      params.push(statusFilter);
    }
    if (['factory', 'retailer', 'hybrid'].includes(typeFilter)) {
      where.push('t.tenant_type = ?');
      params.push(typeFilter);
    }
    if (q) {
      where.push('(LOWER(t.name) LIKE ? OR LOWER(t.slug) LIKE ? OR LOWER(t.industry_belt) LIKE ? OR LOWER(t.city) LIKE ?)');
      const like = `%${q}%`;
      params.push(like, like, like, like);
    }

    const whereClause = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
    const rows = db.prepare(`
      SELECT
        t.*,
        s.plan_code, s.status AS sub_status, s.annual_price_fen,
        s.quota_tryon_total, s.quota_tryon_used, s.addon_tryon_balance,
        s.quota_chat_total, s.quota_chat_used, s.quota_sku_limit, s.quota_avatar_limit,
        s.period_start, s.period_end,
        (SELECT COUNT(*) FROM products p WHERE p.tenant_id = t.id AND p.status = 'on_sale') AS on_sale_products,
        (SELECT COUNT(*) FROM avatars a WHERE a.tenant_id = t.id AND a.status = 'active') AS active_avatars,
        (SELECT COUNT(*) FROM tryon_jobs tj WHERE tj.tenant_id = t.id) AS total_tryons,
        (SELECT COUNT(*) FROM leads_appointments la WHERE la.tenant_id = t.id) AS total_leads,
        (SELECT COALESCE(SUM(ul.upstream_cost_micro), 0) FROM usage_ledger ul WHERE ul.tenant_id = t.id) AS upstream_cost_micro
      FROM tenants t
      LEFT JOIN subscriptions s ON s.tenant_id = t.id
      ${whereClause}
      ORDER BY t.created_at DESC
    `).all(...params);

    const tenants = rows.map((r) => ({
      id: r.id,
      slug: r.slug,
      name: r.name,
      slogan: r.slogan,
      tenantType: r.tenant_type,
      industryBelt: r.industry_belt,
      city: r.city,
      status: r.status,
      verifyStatus: r.verify_status,
      contactPhone: r.contact_phone,
      address: r.address,
      storeUrl: `/s/${r.slug}`,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
      subscription: {
        planCode: r.plan_code || 'trial',
        status: r.sub_status || 'active',
        annualPriceFen: Number(r.annual_price_fen) || 0,
        annualPriceYuan: Math.round((Number(r.annual_price_fen) || 0) / 100),
        quotaTryonTotal: Number(r.quota_tryon_total) || 0,
        quotaTryonUsed: Number(r.quota_tryon_used) || 0,
        addonTryonBalance: Number(r.addon_tryon_balance) || 0,
        quotaChatTotal: Number(r.quota_chat_total) || 0,
        quotaChatUsed: Number(r.quota_chat_used) || 0,
        quotaSkuLimit: Number(r.quota_sku_limit) || 0,
        quotaAvatarLimit: Number(r.quota_avatar_limit) || 0,
        periodEnd: r.period_end,
      },
      stats: {
        onSaleProducts: Number(r.on_sale_products) || 0,
        activeAvatars: Number(r.active_avatars) || 0,
        totalTryons: Number(r.total_tryons) || 0,
        totalLeads: Number(r.total_leads) || 0,
        upstreamCostMicro: Number(r.upstream_cost_micro) || 0,
        upstreamCostYuan: microToYuan(r.upstream_cost_micro),
      },
    }));

    return ok(res, { tenants, total: tenants.length });
  }));

  // ---------- 4. PATCH /tenants/:id ----------
  router.patch('/tenants/:id', requireOpsWrite, wrapAsync(async (req, res) => {
    const db = getDb();
    const tenantId = req.params.id;
    const body = req.body || {};

    const existing = db.prepare('SELECT * FROM tenants WHERE id = ?').get(tenantId);
    if (!existing) {
      return fail(res, 404, '未找到对应租户');
    }

    const rawVerify = body.verifyStatus ?? body.verify_status;
    const rawPlanCode = body.planCode ?? body.plan_code;
    const rawCredits = body.addTryonCredits ?? body.addonTryonDelta ?? body.addAddonTryon;

    if (body.status !== undefined && !VALID_TENANT_STATUSES.has(body.status)) {
      return fail(res, 400, '无效的租户状态，仅支持 pending_review / active / suspended');
    }
    if (rawVerify !== undefined && !VALID_VERIFY_STATUSES.has(rawVerify)) {
      return fail(res, 400, '无效的审核状态，仅支持 pending / verified / rejected');
    }

    const nextStatus = VALID_TENANT_STATUSES.has(body.status) ? body.status : existing.status;
    const nextVerify = VALID_VERIFY_STATUSES.has(rawVerify) ? rawVerify : existing.verify_status;
    const planSpec = rawPlanCode && PLAN_CATALOG[rawPlanCode] ? PLAN_CATALOG[rawPlanCode] : null;
    if (rawPlanCode && !planSpec) {
      return fail(res, 400, `无效的套餐代码：${rawPlanCode}`);
    }

    const addCredits = rawCredits !== undefined ? Math.round(Number(rawCredits) || 0) : 0;
    if (rawCredits !== undefined && (addCredits < 0 || addCredits > 100000)) {
      return fail(res, 400, '单次充值试摆算力包需在 0–100,000 次之间');
    }

    const now = new Date();
    const nowIso = now.toISOString();
    const oneYearLater = new Date(now.getTime() + 365 * 86400 * 1000).toISOString();

    withTransaction((tx) => {
      tx.prepare(`
        UPDATE tenants
        SET status = ?, verify_status = ?, updated_at = ?
        WHERE id = ?
      `).run(nextStatus, nextVerify, nowIso, tenantId);

      const sub = tx.prepare('SELECT * FROM subscriptions WHERE tenant_id = ? LIMIT 1').get(tenantId);

      if (planSpec) {
        if (sub) {
          tx.prepare(`
            UPDATE subscriptions
            SET plan_code = ?, status = 'active', annual_price_fen = ?,
                quota_tryon_total = ?, quota_chat_total = ?,
                quota_sku_limit = ?, quota_avatar_limit = ?,
                period_end = ?, updated_at = ?
            WHERE tenant_id = ?
          `).run(
            planSpec.planCode,
            planSpec.annualPriceFen,
            planSpec.quotaTryonTotal,
            planSpec.quotaChatTotal,
            planSpec.quotaSkuLimit,
            planSpec.quotaAvatarLimit,
            oneYearLater,
            nowIso,
            tenantId
          );
        } else {
          tx.prepare(`
            INSERT INTO subscriptions (
              id, tenant_id, plan_code, status, annual_price_fen,
              quota_tryon_total, quota_tryon_used, quota_chat_total, quota_chat_used,
              quota_sku_limit, quota_avatar_limit, addon_tryon_balance,
              period_start, period_end, updated_at
            ) VALUES (?, ?, ?, 'active', ?, ?, 0, ?, 0, ?, ?, 0, ?, ?, ?)
          `).run(
            newId('sub'),
            tenantId,
            planSpec.planCode,
            planSpec.annualPriceFen,
            planSpec.quotaTryonTotal,
            planSpec.quotaChatTotal,
            planSpec.quotaSkuLimit,
            planSpec.quotaAvatarLimit,
            nowIso,
            oneYearLater,
            nowIso
          );
        }
      }

      if (addCredits > 0) {
        tx.prepare(`
          UPDATE subscriptions
          SET addon_tryon_balance = addon_tryon_balance + ?, updated_at = ?
          WHERE tenant_id = ?
        `).run(addCredits, nowIso, tenantId);

        tx.prepare(`
          INSERT INTO usage_ledger (
            tenant_id, event_type, ref_id, provider, model_id,
            units, unit_type, upstream_cost_micro, billed_quota_delta, created_at
          ) VALUES (?, 'ops_credit_topup', ?, 'platform_ops', 'addon_pack', ?, 'credits', 0, ?, ?)
        `).run(tenantId, req.opsUser.id, addCredits, -addCredits, nowIso);
      }
    }, db);

    const updatedTenant = db.prepare('SELECT * FROM tenants WHERE id = ?').get(tenantId);
    const updatedSub = db.prepare('SELECT * FROM subscriptions WHERE tenant_id = ?').get(tenantId);

    writeAuditLog({
      tenantId,
      actorUserId: req.opsUser.id,
      actorPhone: req.opsUser.phone,
      actorRole: req.opsRole || 'ops_admin',
      action: body.status === 'suspended' ? 'ops.tenant.suspend' : (planSpec ? 'ops.tenant.plan_change' : (addCredits > 0 ? 'ops.credit.topup' : 'ops.tenant.update')),
      targetType: 'tenant',
      targetId: tenantId,
      diff: { status: nextStatus, verifyStatus: nextVerify, planCode: planSpec?.planCode || null, addCredits },
      traceId: req.requestId || '',
      ip: req.ip || '',
    });

    return ok(res, {
      tenant: {
        id: updatedTenant.id,
        slug: updatedTenant.slug,
        name: updatedTenant.name,
        status: updatedTenant.status,
        verifyStatus: updatedTenant.verify_status,
        updatedAt: updatedTenant.updated_at,
      },
      subscription: updatedSub ? {
        planCode: updatedSub.plan_code,
        status: updatedSub.status,
        annualPriceFen: updatedSub.annual_price_fen,
        annualPriceYuan: Math.round(updatedSub.annual_price_fen / 100),
        quotaTryonTotal: updatedSub.quota_tryon_total,
        quotaTryonUsed: updatedSub.quota_tryon_used,
        addonTryonBalance: updatedSub.addon_tryon_balance,
        quotaChatTotal: updatedSub.quota_chat_total,
        quotaSkuLimit: updatedSub.quota_sku_limit,
        quotaAvatarLimit: updatedSub.quota_avatar_limit,
        periodEnd: updatedSub.period_end,
      } : null,
    });
  }));

  // ---------- 5. GET /ledger?limit=50&offset=0 ----------
  router.get('/ledger', wrapAsync(async (req, res) => {
    const db = getDb();
    const limit = Math.min(Math.max(1, parseInt(req.query.limit || '50', 10) || 50), 200);
    const offset = Math.max(0, parseInt(req.query.offset || '0', 10) || 0);
    const tenantId = String(req.query.tenantId || '').trim();

    const rows = tenantId
      ? db.prepare(`
          SELECT u.*, t.slug AS tenant_slug, t.name AS tenant_name
          FROM usage_ledger u
          LEFT JOIN tenants t ON t.id = u.tenant_id
          WHERE u.tenant_id = ?
          ORDER BY u.id DESC
          LIMIT ? OFFSET ?
        `).all(tenantId, limit, offset)
      : db.prepare(`
          SELECT u.*, t.slug AS tenant_slug, t.name AS tenant_name
          FROM usage_ledger u
          LEFT JOIN tenants t ON t.id = u.tenant_id
          ORDER BY u.id DESC
          LIMIT ? OFFSET ?
        `).all(limit, offset);

    const totalRow = tenantId
      ? db.prepare('SELECT COUNT(*) AS cnt FROM usage_ledger WHERE tenant_id = ?').get(tenantId)
      : db.prepare('SELECT COUNT(*) AS cnt FROM usage_ledger').get();

    return ok(res, {
      ledger: rows.map(formatLedgerRow),
      total: Number(totalRow?.cnt) || 0,
      limit,
      offset,
    });
  }));

  // ---------- 6. 外观专利避风港 24h 下架处理台（ip_takedown_tickets） ----------
  function formatTakedownRow(r) {
    const createdMs = Date.parse(r.created_at) || Date.now();
    const deadlineMs = createdMs + 24 * 3600 * 1000;
    const remainHours = Number(((deadlineMs - Date.now()) / 3600000).toFixed(1));
    const isOpen = r.status === 'received' || r.status === 'counter_notified';
    return {
      id: r.id,
      tenantId: r.tenant_id,
      tenantName: r.tenant_name || '',
      tenantSlug: r.tenant_slug || '',
      productId: r.product_id || null,
      productName: r.product_name || '',
      productStatus: r.product_status || '',
      complainantName: r.complainant_name,
      patentNo: r.patent_no || '',
      evidenceSummary: r.evidence_summary || '',
      status: r.status,
      slaDeadlineAt: new Date(deadlineMs).toISOString(),
      slaRemainingHours: remainHours,
      slaBreached: isOpen && remainHours < 0,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    };
  }

  router.get('/takedowns', wrapAsync(async (req, res) => {
    const db = getDb();
    const statusFilter = String(req.query.status || '').trim();
    const validStatuses = new Set(['received', 'hidden', 'counter_notified', 'resolved', 'restored']);

    const where = [];
    const params = [];
    if (validStatuses.has(statusFilter)) {
      where.push('tk.status = ?');
      params.push(statusFilter);
    }

    const rows = db.prepare(`
      SELECT tk.*, t.name AS tenant_name, t.slug AS tenant_slug,
             p.name AS product_name, p.status AS product_status
      FROM ip_takedown_tickets tk
      LEFT JOIN tenants t ON t.id = tk.tenant_id
      LEFT JOIN products p ON p.id = tk.product_id
      ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
      ORDER BY CASE tk.status WHEN 'received' THEN 0 WHEN 'counter_notified' THEN 1 ELSE 2 END, tk.created_at DESC
      LIMIT 100
    `).all(...params);

    const pendingCountRow = db.prepare("SELECT COUNT(*) AS cnt FROM ip_takedown_tickets WHERE status IN ('received', 'counter_notified')").get();
    const bioCountRow = db.prepare("SELECT COUNT(*) AS cnt FROM biometric_consents WHERE status = 'active'").get();
    const privCountRow = db.prepare('SELECT COUNT(*) AS cnt FROM privacy_consent_logs').get();

    return ok(res, {
      tickets: rows.map(formatTakedownRow),
      summary: {
        pendingCount: Number(pendingCountRow?.cnt || 0),
        totalCount: rows.length,
        activeBiometricConsents: Number(bioCountRow?.cnt || 0),
        privacyConsentLogs: Number(privCountRow?.cnt || 0),
      },
    });
  }));

  router.post('/takedowns', requireOpsWrite, wrapAsync(async (req, res) => {
    const db = getDb();
    const body = req.body || {};
    const tenantId = String(body.tenantId || '').trim();
    const productId = String(body.productId || '').trim() || null;
    const complainantName = String(body.complainantName || '').trim();
    const patentNo = String(body.patentNo || '').trim();
    const evidenceSummary = String(body.evidenceSummary || '').trim();

    if (!tenantId || !complainantName) {
      return fail(res, 400, '请填写涉事租户 ID 与权利人名称');
    }
    const tenant = db.prepare('SELECT id FROM tenants WHERE id = ? OR slug = ?').get(tenantId, tenantId);
    if (!tenant) return fail(res, 404, '未找到对应涉事租户');

    let resolvedProductId = null;
    if (productId) {
      const prod = db.prepare('SELECT id FROM products WHERE tenant_id = ? AND (id = ? OR legacy_code = ?) LIMIT 1').get(tenant.id, productId, productId);
      if (!prod) return fail(res, 404, '未在该租户下找到指定商品');
      resolvedProductId = prod.id;
    }

    const id = newId('iptk');
    const now = new Date().toISOString();
    db.prepare(`
      INSERT INTO ip_takedown_tickets (
        id, tenant_id, product_id, complainant_name, patent_no, evidence_summary,
        status, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, 'received', ?, ?)
    `).run(id, tenant.id, resolvedProductId, complainantName.slice(0, 80), patentNo.slice(0, 80), evidenceSummary.slice(0, 500), now, now);

    const row = db.prepare(`
      SELECT tk.*, t.name AS tenant_name, t.slug AS tenant_slug,
             p.name AS product_name, p.status AS product_status
      FROM ip_takedown_tickets tk
      LEFT JOIN tenants t ON t.id = tk.tenant_id
      LEFT JOIN products p ON p.id = tk.product_id
      WHERE tk.id = ?
    `).get(id);

    writeAuditLog({
      tenantId: tenant.id,
      actorUserId: req.opsUser.id,
      actorPhone: req.opsUser.phone,
      actorRole: req.opsRole || 'ops_admin',
      action: 'ops.takedown.create',
      targetType: 'ip_takedown_ticket',
      targetId: id,
      diff: { productId: resolvedProductId, complainantName: complainantName.slice(0, 80), patentNo: patentNo.slice(0, 80) },
      traceId: req.requestId || '',
      ip: req.ip || '',
    });

    return ok(res, { ticket: formatTakedownRow(row) }, 201);
  }));

  router.post('/takedowns/:id/resolve', requireOpsWrite, wrapAsync(async (req, res) => {
    const db = getDb();
    const ticketId = req.params.id;
    const existing = db.prepare('SELECT * FROM ip_takedown_tickets WHERE id = ?').get(ticketId);
    if (!existing) return fail(res, 404, '未找到该侵权避风港工单');

    const action = String(req.body?.action || '').trim();
    const note = String(req.body?.note || '').trim().slice(0, 300);
    const validActions = new Set(['hide_product', 'restore_product', 'counter_notify', 'resolve']);
    if (!validActions.has(action)) {
      return fail(res, 400, '无效的处置动作，仅支持 hide_product / restore_product / counter_notify / resolve');
    }

    const nextStatusMap = {
      hide_product: 'hidden',
      restore_product: 'restored',
      counter_notify: 'counter_notified',
      resolve: 'resolved',
    };
    const nextStatus = nextStatusMap[action];
    const now = new Date().toISOString();
    const nextSummary = note
      ? `${existing.evidence_summary ? `${existing.evidence_summary} | ` : ''}[超管处置 ${now.slice(0, 16)}] ${note}`
      : existing.evidence_summary;

    withTransaction((tx) => {
      tx.prepare(`
        UPDATE ip_takedown_tickets
        SET status = ?, evidence_summary = ?, updated_at = ?
        WHERE id = ?
      `).run(nextStatus, nextSummary, now, ticketId);

      if (existing.product_id) {
        if (action === 'hide_product') {
          tx.prepare("UPDATE products SET status = 'off_shelf', updated_at = ? WHERE id = ? AND tenant_id = ?")
            .run(now, existing.product_id, existing.tenant_id);
        } else if (action === 'restore_product') {
          tx.prepare("UPDATE products SET status = 'on_sale', updated_at = ? WHERE id = ? AND tenant_id = ?")
            .run(now, existing.product_id, existing.tenant_id);
        }
      }
    }, db);

    const updated = db.prepare(`
      SELECT tk.*, t.name AS tenant_name, t.slug AS tenant_slug,
             p.name AS product_name, p.status AS product_status
      FROM ip_takedown_tickets tk
      LEFT JOIN tenants t ON t.id = tk.tenant_id
      LEFT JOIN products p ON p.id = tk.product_id
      WHERE tk.id = ?
    `).get(ticketId);

    if (existing.product_id && (action === 'hide_product' || action === 'restore_product') && updated?.tenant_slug) {
      invalidateTenantCache(updated.tenant_slug, ['catalog', 'chat_faq']);
    }

    writeAuditLog({
      tenantId: existing.tenant_id,
      actorUserId: req.opsUser.id,
      actorPhone: req.opsUser.phone,
      actorRole: req.opsRole || 'ops_admin',
      action: `ops.takedown.${action}`,
      targetType: 'ip_takedown_ticket',
      targetId: ticketId,
      diff: { nextStatus, note, productId: existing.product_id },
      traceId: req.requestId || '',
      ip: req.ip || '',
    });

    return ok(res, { ticket: formatTakedownRow(updated) });
  }));

  // ---------- 7. 超管手动/定时触发 90 天过期房间照物理清理 ----------
  router.post('/compliance/retention-cleanup', requireOpsWrite, wrapAsync(async (req, res) => {
    const dryRun = Boolean(req.body?.dryRun);
    const uploadsDir = String(req.app?.locals?.platformUploadsDir || '');
    const result = cleanupExpiredRooms({ uploadsDir, dryRun });
    writeAuditLog({
      actorUserId: req.opsUser.id,
      actorPhone: req.opsUser.phone,
      actorRole: req.opsRole || 'ops_admin',
      action: 'ops.compliance.retention_cleanup',
      targetType: 'rooms',
      targetId: dryRun ? 'dry_run' : 'live',
      diff: { dryRun, deletedRows: result.deletedRows || 0, deletedFiles: result.deletedFiles || 0 },
      traceId: req.requestId || '',
      ip: req.ip || '',
    });
    return ok(res, result);
  }));

  // ---------- 8. 生产基础设施与 PG16 / Step-5 模型就绪度诊断 ----------
  router.get('/system/readiness', wrapAsync(async (_req, res) => {
    const postgres = await checkPostgresReadiness();
    const llm = getLlmStatus();
    return ok(res, {
      postgres,
      llm,
      tryonProviders: {
        arkKeyConfigured: Boolean(process.env.ARK_API_KEY),
        arkImageModel: process.env.ARK_IMAGE_MODEL || null,
        dashScopeConfigured: Boolean(process.env.DASHSCOPE_API_KEY),
      },
      checkedAt: new Date().toISOString(),
    });
  }));

  // ---------- 9. Token 经济性与租户预算大盘 ----------
  router.get('/token-economics', wrapAsync(async (req, res) => {
    const rawTenant = String(req.query.tenantId || '').trim();
    let tenantId = null;
    if (rawTenant) {
      const db = getDb();
      const found = db.prepare('SELECT id FROM tenants WHERE id = ? OR slug = ? LIMIT 1').get(rawTenant, rawTenant);
      if (!found) return fail(res, 404, '未找到对应租户');
      tenantId = found.id;
    }
    const days = parseInt(req.query.days || '30', 10) || 30;
    const summary = getTokenEconomicsSummary({ tenantId, days });
    return ok(res, summary);
  }));

  router.put('/tenants/:id/budget', requireOpsWrite, wrapAsync(async (req, res) => {
    const db = getDb();
    const tenant = db.prepare('SELECT id, slug, name FROM tenants WHERE id = ? OR slug = ?').get(req.params.id, req.params.id);
    if (!tenant) return fail(res, 404, '未找到对应租户');
    const body = req.body || {};
    const budget = upsertTenantBudget(tenant.id, {
      monthlyTokenLimit: body.monthlyTokenLimit,
      monthlyCostLimitMicro: body.monthlyCostLimitMicro,
      monthlyCostLimitYuan: body.monthlyCostLimitYuan,
      alertPct: body.alertPct,
      downgradeOnExceed: body.downgradeOnExceed,
    });
    writeAuditLog({
      tenantId: tenant.id,
      actorUserId: req.opsUser.id,
      actorPhone: req.opsUser.phone,
      actorRole: req.opsRole || 'ops_admin',
      action: 'ops.tenant.budget_update',
      targetType: 'tenant_token_budget',
      targetId: tenant.id,
      diff: {
        monthlyTokenLimit: budget.monthlyTokenLimit,
        monthlyCostLimitMicro: budget.monthlyCostLimitMicro,
        alertPct: budget.alertPct,
        downgradeOnExceed: budget.downgradeOnExceed,
      },
      traceId: req.requestId || '',
      ip: req.ip || '',
    });
    return ok(res, { tenant: { id: tenant.id, slug: tenant.slug, name: tenant.name }, budget });
  }));

  // ---------- 10. Trace 全链路瀑布图排查台 ----------
  router.get('/traces', wrapAsync(async (req, res) => {
    const tenantId = String(req.query.tenantId || '').trim() || null;
    const limit = parseInt(req.query.limit || '40', 10) || 40;
    const onlySlow = req.query.onlySlow === '1' || req.query.onlySlow === 'true';
    const traces = listRecentTraces({ tenantId, limit, onlySlow });
    return ok(res, { traces, total: traces.length });
  }));

  router.get('/traces/:traceId', wrapAsync(async (req, res) => {
    const tenantId = String(req.query.tenantId || '').trim() || null;
    const wf = getTraceWaterfall(req.params.traceId, { tenantId });
    return ok(res, wf);
  }));

  // ---------- 11. 结构化脱敏日志检索 ----------
  router.get('/logs', wrapAsync(async (req, res) => {
    const result = queryLogs({
      level: req.query.level || '',
      traceId: req.query.traceId || '',
      tenant: req.query.tenant || '',
      q: req.query.q || '',
      limit: req.query.limit || 100,
    });
    return ok(res, result);
  }));

  // ---------- 12. 语义化缓存治理（查看 / 精准清理） ----------
  router.get('/caches', wrapAsync(async (req, res) => {
    const result = listSemanticCacheEntries({
      tenantSlug: req.query.tenantSlug || null,
      domain: req.query.domain || null,
      limit: req.query.limit || 100,
    });
    return ok(res, result);
  }));

  router.post('/caches/purge', requireOpsWrite, wrapAsync(async (req, res) => {
    const body = req.body || {};
    const tenantSlug = String(body.tenantSlug || '').trim() || null;
    const domain = String(body.domain || '').trim() || null;
    const cacheKey = String(body.cacheKey || '').trim() || null;
    const deleted = purgeSemanticCache({ tenantSlug, domain, cacheKey });
    writeAuditLog({
      actorUserId: req.opsUser.id,
      actorPhone: req.opsUser.phone,
      actorRole: req.opsRole || 'ops_admin',
      action: 'ops.cache.purge',
      targetType: 'response_cache',
      targetId: cacheKey || `${tenantSlug || '*'}:${domain || '*'}`,
      diff: { tenantSlug, domain, cacheKey, deleted },
      traceId: req.requestId || '',
      ip: req.ip || '',
    });
    return ok(res, { deleted, tenantSlug, domain, cacheKey });
  }));

  // ---------- 13. 不可变 RBAC 审计日志 ----------
  router.get('/audit-logs', wrapAsync(async (req, res) => {
    const result = queryAuditLogs({
      tenantId: String(req.query.tenantId || '').trim() || null,
      action: String(req.query.action || '').trim(),
      actorRole: String(req.query.actorRole || '').trim(),
      limit: req.query.limit || 50,
      offset: req.query.offset || 0,
    });
    return ok(res, result);
  }));

  return router;
}

const opsRouter = createOpsRouter();
export default opsRouter;
