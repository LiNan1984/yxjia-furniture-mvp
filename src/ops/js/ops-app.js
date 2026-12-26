/**
 * 平台超管运营后台前端主控模块 (/ops)
 * 对齐接口契约：
 * - POST  /api/ops/login
 * - GET   /api/ops/overview
 * - GET   /api/ops/tenants
 * - PATCH /api/ops/tenants/:id
 * - GET   /api/ops/ledger?limit=50
 */

const TOKEN_STORAGE_KEY = 'pf_ops_session_token_v1';
const USER_STORAGE_KEY = 'pf_ops_admin_user_v1';

const PLAN_CATALOG = [
  { code: 'trial', label: '免费试用版', annualYuan: 0, tryonQuota: 50 },
  { code: 'store_398', label: '门店轻享版', annualYuan: 398, tryonQuota: 240 },
  { code: 'standard_2480', label: '商家标准版', annualYuan: 2480, tryonQuota: 500 },
  { code: 'factory_6800', label: '工厂专业版', annualYuan: 6800, tryonQuota: 2000 },
  { code: 'flagship_19800', label: '品牌旗舰版', annualYuan: 19800, tryonQuota: 5000 },
];

const PLAN_MAP = Object.fromEntries(PLAN_CATALOG.map((p) => [p.code, p]));

const TENANT_TYPE_META = {
  factory: { label: '源头工厂', cls: 'pill--info' },
  retailer: { label: '零售门店', cls: 'pill--accent' },
  hybrid: { label: '厂店一体', cls: 'pill--purple' },
};

const state = {
  token: '',
  admin: null,
  activeView: 'all',
  overview: null,
  tenants: [],
  ledger: [],
  takedowns: [],
  complianceSummary: { pendingCount: 0, activeBiometricConsents: 0, privacyConsentLogs: 0 },
  tenantFilters: {
    q: '',
    status: 'all',
    type: 'all',
  },
  ledgerFilters: {
    event: 'all',
    tenantId: 'all',
    limit: 50,
  },
  loading: false,
  modalResolver: null,
};

const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => Array.from(document.querySelectorAll(sel));

/* ==================== 工具函数 ==================== */

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function toFiniteNumber(val, fallback = 0) {
  if (val === null || val === undefined || val === '') return fallback;
  const n = Number(val);
  return Number.isFinite(n) ? n : fallback;
}

function pickFirstDefined(obj, keys, fallback = undefined) {
  if (!obj || typeof obj !== 'object') return fallback;
  for (const key of keys) {
    if (obj[key] !== undefined && obj[key] !== null) return obj[key];
  }
  return fallback;
}

function formatYuan(val, decimals = 2) {
  const n = toFiniteNumber(val, 0);
  return `¥${n.toLocaleString('zh-CN', {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  })}`;
}

function formatExactCostYuan(val) {
  const n = toFiniteNumber(val, 0);
  return `¥${n.toFixed(4)}`;
}

function formatDateTime(isoStr) {
  if (!isoStr) return '--';
  const d = new Date(isoStr);
  if (Number.isNaN(d.getTime())) return String(isoStr).slice(0, 19).replace('T', ' ');
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function maskPhoneDisplay(phone) {
  const s = String(phone || '').trim();
  if (s.length === 11) return `${s.slice(0, 3)}****${s.slice(7)}`;
  return s || '超管账号';
}

function saveAuth(token, admin) {
  state.token = token || '';
  state.admin = admin || null;
  try {
    if (state.token) {
      localStorage.setItem(TOKEN_STORAGE_KEY, state.token);
      sessionStorage.setItem(TOKEN_STORAGE_KEY, state.token);
    } else {
      localStorage.removeItem(TOKEN_STORAGE_KEY);
      sessionStorage.removeItem(TOKEN_STORAGE_KEY);
    }
    if (state.admin) {
      localStorage.setItem(USER_STORAGE_KEY, JSON.stringify(state.admin));
    } else {
      localStorage.removeItem(USER_STORAGE_KEY);
    }
  } catch {
    // 忽略无痕模式存储限制
  }
}

function loadStoredAuth() {
  try {
    state.token = sessionStorage.getItem(TOKEN_STORAGE_KEY) || localStorage.getItem(TOKEN_STORAGE_KEY) || '';
    const rawUser = localStorage.getItem(USER_STORAGE_KEY);
    state.admin = rawUser ? JSON.parse(rawUser) : null;
  } catch {
    state.token = '';
    state.admin = null;
  }
}

function showToast(message, type = 'info') {
  const stack = $('#ops-toast-stack');
  if (!stack) return;
  const el = document.createElement('div');
  el.className = `toast ${type === 'success' ? 'toast--success' : type === 'error' ? 'toast--error' : ''}`;
  el.textContent = message;
  stack.appendChild(el);
  setTimeout(() => {
    el.style.opacity = '0';
    el.style.transform = 'translateY(-6px)';
    el.style.transition = 'opacity 0.2s, transform 0.2s';
    setTimeout(() => el.remove(), 220);
  }, 3200);
}

function openConfirmModal({ title, desc, confirmText = '确认执行', confirmClass = 'btn--primary' }) {
  return new Promise((resolve) => {
    const modal = $('#ops-modal');
    const titleEl = $('#ops-modal-title');
    const descEl = $('#ops-modal-desc');
    const confirmBtn = $('#ops-modal-confirm');

    titleEl.textContent = title || '确认运营操作';
    descEl.textContent = desc || '';
    confirmBtn.textContent = confirmText;
    confirmBtn.className = `btn ${confirmClass}`;
    modal.hidden = false;
    state.modalResolver = resolve;
    confirmBtn.focus();
  });
}

function closeConfirmModal(accepted) {
  const modal = $('#ops-modal');
  modal.hidden = true;
  if (typeof state.modalResolver === 'function') {
    const fn = state.modalResolver;
    state.modalResolver = null;
    fn(Boolean(accepted));
  }
}

/* ==================== API 请求层 ==================== */

async function opsFetch(url, options = {}) {
  const headers = {
    Accept: 'application/json',
    ...(options.body ? { 'Content-Type': 'application/json' } : {}),
    ...(options.headers || {}),
  };
  if (state.token && !headers.Authorization) {
    headers.Authorization = `Bearer ${state.token}`;
  }

  const resp = await fetch(url, {
    credentials: 'same-origin',
    ...options,
    headers,
  });

  const text = await resp.text();
  let data = {};
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = { message: text };
  }

  if (!resp.ok) {
    const err = new Error(data.error || data.message || `请求失败（HTTP ${resp.status}）`);
    err.status = resp.status;
    err.payload = data;
    throw err;
  }

  if (data && data.success === true && data.data !== undefined && typeof data.data === 'object') {
    return data.data;
  }
  return data;
}

/* ==================== 数据结构兼容归一化 ==================== */

function normalizeTenant(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const sub = raw.subscription && typeof raw.subscription === 'object' ? raw.subscription : {};
  const planCode = String(
    pickFirstDefined(sub, ['planCode', 'plan_code'])
      ?? pickFirstDefined(raw, ['planCode', 'plan_code'], 'trial')
  );
  const planMeta = PLAN_MAP[planCode] || PLAN_MAP.trial;

  const annualPriceFen = toFiniteNumber(
    pickFirstDefined(sub, ['annualPriceFen', 'annual_price_fen'])
      ?? pickFirstDefined(raw, ['annualPriceFen', 'annual_price_fen']),
    planMeta.annualYuan * 100
  );

  const verifyStatus = String(
    pickFirstDefined(raw, ['verifyStatus', 'verify_status'], raw.status === 'pending_review' ? 'pending' : 'verified')
  );
  const status = String(pickFirstDefined(raw, ['status'], 'active'));

  const quotaTryonUsed = toFiniteNumber(
    pickFirstDefined(sub, ['quotaTryonUsed', 'quota_tryon_used'])
      ?? pickFirstDefined(raw, ['quotaTryonUsed', 'quota_tryon_used']),
    0
  );
  const quotaTryonTotal = toFiniteNumber(
    pickFirstDefined(sub, ['quotaTryonTotal', 'quota_tryon_total'])
      ?? pickFirstDefined(raw, ['quotaTryonTotal', 'quota_tryon_total']),
    planMeta.tryonQuota
  );
  const addonTryonBalance = toFiniteNumber(
    pickFirstDefined(sub, ['addonTryonBalance', 'addon_tryon_balance'])
      ?? pickFirstDefined(raw, ['addonTryonBalance', 'addon_tryon_balance']),
    0
  );

  return {
    id: String(raw.id || ''),
    slug: String(raw.slug || ''),
    name: String(raw.name || '未命名租户'),
    slogan: String(raw.slogan || ''),
    tenantType: String(pickFirstDefined(raw, ['tenantType', 'tenant_type'], 'retailer')),
    industryBelt: String(pickFirstDefined(raw, ['industryBelt', 'industry_belt'], '')),
    city: String(raw.city || ''),
    contactPhone: String(pickFirstDefined(raw, ['contactPhone', 'contact_phone'], '')),
    status,
    verifyStatus,
    planCode,
    annualPriceFen,
    quotaTryonUsed,
    quotaTryonTotal,
    addonTryonBalance,
    productCount: toFiniteNumber(pickFirstDefined(raw, ['productCount', 'product_count']), 0),
    tryonCount: toFiniteNumber(pickFirstDefined(raw, ['tryonCount', 'tryon_count']), quotaTryonUsed),
    createdAt: pickFirstDefined(raw, ['createdAt', 'created_at'], ''),
  };
}

function normalizeLedgerItem(raw, tenantById) {
  if (!raw || typeof raw !== 'object') return null;
  const tenantId = String(pickFirstDefined(raw, ['tenantId', 'tenant_id'], ''));
  const mappedTenant = tenantById.get(tenantId);

  const explicitYuan = pickFirstDefined(raw, ['upstreamCostYuan', 'upstream_cost_yuan', 'costYuan', 'cost_yuan']);
  const costMicro = toFiniteNumber(
    pickFirstDefined(raw, ['upstreamCostMicro', 'upstream_cost_micro', 'costMicroCny', 'cost_micro_cny']),
    0
  );
  const costYuan = explicitYuan !== undefined ? toFiniteNumber(explicitYuan, 0) : costMicro / 10000;

  return {
    id: pickFirstDefined(raw, ['id'], ''),
    tenantId,
    tenantName: String(pickFirstDefined(raw, ['tenantName', 'tenant_name'], mappedTenant?.name || tenantId || '未知租户')),
    tenantSlug: String(pickFirstDefined(raw, ['tenantSlug', 'tenant_slug'], mappedTenant?.slug || '')),
    eventType: String(pickFirstDefined(raw, ['eventType', 'event_type'], 'unknown')),
    refId: String(pickFirstDefined(raw, ['refId', 'ref_id'], '')),
    provider: String(pickFirstDefined(raw, ['provider'], '--')),
    modelId: String(pickFirstDefined(raw, ['modelId', 'model_id'], '--')),
    units: toFiniteNumber(pickFirstDefined(raw, ['units'], 1), 1),
    unitType: String(pickFirstDefined(raw, ['unitType', 'unit_type'], 'call')),
    costMicro,
    costYuan,
    billedQuotaDelta: toFiniteNumber(pickFirstDefined(raw, ['billedQuotaDelta', 'billed_quota_delta']), 0),
    createdAt: String(pickFirstDefined(raw, ['createdAt', 'created_at'], '')),
  };
}

function normalizeOverview(raw, tenants, ledger) {
  const root = (raw && (raw.overview || raw.kpis || raw.summary || raw.data)) || raw || {};
  const tObj = root.tenants && typeof root.tenants === 'object' ? root.tenants : {};
  const tryObj = (root.tryon || root.tryons) && typeof (root.tryon || root.tryons) === 'object' ? (root.tryon || root.tryons) : {};
  const costObj = (root.cost || root.costs || root.aiCost) && typeof (root.cost || root.costs || root.aiCost) === 'object'
    ? (root.cost || root.costs || root.aiCost)
    : {};
  const revObj = (root.revenue || root.arr || root.finance) && typeof (root.revenue || root.arr || root.finance) === 'object'
    ? (root.revenue || root.arr || root.finance)
    : {};
  const marginObj = root.margin && typeof root.margin === 'object' ? root.margin : {};

  // 1. 租户数统计（支持后端直接回传或由 tenants 列表兜底补齐）
  const fallbackTotal = tenants.length;
  const fallbackFactory = tenants.filter((t) => t.tenantType === 'factory').length;
  const fallbackRetailer = tenants.filter((t) => t.tenantType === 'retailer').length;
  const fallbackHybrid = tenants.filter((t) => t.tenantType === 'hybrid').length;
  const fallbackPending = tenants.filter((t) => t.verifyStatus === 'pending' || t.status === 'pending_review').length;

  const totalTenants = toFiniteNumber(
    pickFirstDefined(tObj, ['total', 'count']) ?? pickFirstDefined(root, ['totalTenants', 'tenantCount', 'tenantsTotal', 'total_tenants']),
    fallbackTotal
  );
  const factoryCount = toFiniteNumber(
    pickFirstDefined(tObj, ['factory', 'factories', 'factoryCount']) ?? pickFirstDefined(root, ['factoryCount', 'factory_count']),
    fallbackFactory
  );
  const retailerCount = toFiniteNumber(
    pickFirstDefined(tObj, ['retailer', 'retailers', 'retailerCount']) ?? pickFirstDefined(root, ['retailerCount', 'retailer_count']),
    fallbackRetailer
  );
  const hybridCount = toFiniteNumber(
    pickFirstDefined(tObj, ['hybrid', 'hybrids', 'hybridCount']) ?? pickFirstDefined(root, ['hybridCount', 'hybrid_count']),
    fallbackHybrid
  );
  const pendingCount = toFiniteNumber(
    pickFirstDefined(tObj, ['pending', 'pendingReview', 'pendingCount']) ?? pickFirstDefined(root, ['pendingCount', 'pendingTenants', 'pending_tenants']),
    fallbackPending
  );

  // 2. 试摆与内容缓存命中率
  const totalTryons = toFiniteNumber(
    pickFirstDefined(tryObj, ['total', 'totalJobs', 'count']) ?? pickFirstDefined(root, ['totalTryons', 'tryonTotal', 'total_tryons', 'tryonCount']),
    0
  );
  const cacheHits = toFiniteNumber(
    pickFirstDefined(tryObj, ['cacheHits', 'cache_hits', 'hits']) ?? pickFirstDefined(root, ['cacheHits', 'cache_hits', 'tryonCacheHits']),
    0
  );
  const rawCacheRate = pickFirstDefined(tryObj, ['cacheHitRate', 'cache_hit_rate', 'hitRatePct'])
    ?? pickFirstDefined(root, ['cacheHitRate', 'cache_hit_rate', 'tryonCacheHitRate']);
  let cacheHitRatePct = 0;
  if (rawCacheRate !== undefined) {
    const n = toFiniteNumber(rawCacheRate, 0);
    cacheHitRatePct = n > 0 && n <= 1 && (totalTryons === 0 || Math.abs(n * 100 - (cacheHits / Math.max(1, totalTryons)) * 100) < 2)
      ? n * 100
      : (n <= 1 && cacheHits > 0 ? n * 100 : n);
  } else if (totalTryons > 0) {
    cacheHitRatePct = (cacheHits / totalTryons) * 100;
  }

  const rawSavedYuan = pickFirstDefined(tryObj, ['savedCostYuan', 'saved_cost_yuan', 'cacheSavedYuan'])
    ?? pickFirstDefined(root, ['savedCostYuan', 'cacheSavedYuan', 'saved_cost_yuan']);
  const rawSavedMicro = pickFirstDefined(tryObj, ['savedCostMicro', 'saved_cost_micro'])
    ?? pickFirstDefined(root, ['savedCostMicro', 'saved_cost_micro']);
  const savedCostYuan = rawSavedYuan !== undefined
    ? toFiniteNumber(rawSavedYuan, 0)
    : rawSavedMicro !== undefined
      ? toFiniteNumber(rawSavedMicro, 0) / 10000
      : cacheHits * 0.08;

  // 3. 累计真实 AI 上游成本
  const rawCostYuan = pickFirstDefined(costObj, ['totalUpstreamCostYuan', 'upstreamCostYuan', 'totalYuan', 'yuan'])
    ?? pickFirstDefined(root, ['totalUpstreamCostYuan', 'upstreamCostYuan', 'totalCostYuan', 'aiCostYuan', 'total_upstream_cost_yuan']);
  const rawCostMicro = pickFirstDefined(costObj, ['totalUpstreamCostMicro', 'upstreamCostMicro', 'totalMicro'])
    ?? pickFirstDefined(root, ['totalUpstreamCostMicro', 'upstreamCostMicro', 'total_upstream_cost_micro', 'upstream_cost_micro']);
  const ledgerSumYuan = ledger.reduce((acc, row) => acc + row.costYuan, 0);
  const totalCostYuan = rawCostYuan !== undefined
    ? toFiniteNumber(rawCostYuan, 0)
    : rawCostMicro !== undefined
      ? toFiniteNumber(rawCostMicro, 0) / 10000
      : ledgerSumYuan;

  const ledgerCount = toFiniteNumber(
    pickFirstDefined(costObj, ['ledgerCount', 'entries', 'count']) ?? pickFirstDefined(root, ['ledgerCount', 'ledger_count', 'usageEventsCount']),
    ledger.length
  );

  // 4. 平台估算年费 ARR
  const fallbackArrYuan = tenants
    .filter((t) => t.status !== 'suspended')
    .reduce((acc, t) => acc + (t.annualPriceFen / 100), 0);
  const rawArrYuan = pickFirstDefined(revObj, ['estimatedArrYuan', 'arrYuan', 'annualYuan'])
    ?? pickFirstDefined(root, ['estimatedArrYuan', 'arrYuan', 'estimated_arr_yuan', 'arr_yuan']);
  const rawArrFen = pickFirstDefined(revObj, ['estimatedArrFen', 'arrFen', 'totalAnnualPriceFen'])
    ?? pickFirstDefined(root, ['estimatedArrFen', 'arrFen', 'estimated_arr_fen', 'arr_fen', 'totalAnnualPriceFen']);
  const estimatedArrYuan = rawArrYuan !== undefined
    ? toFiniteNumber(rawArrYuan, 0)
    : rawArrFen !== undefined
      ? toFiniteNumber(rawArrFen, 0) / 100
      : fallbackArrYuan;

  const paidTenantsCount = toFiniteNumber(
    pickFirstDefined(revObj, ['paidTenants', 'paidCount']) ?? pickFirstDefined(root, ['paidTenants', 'paid_tenants']),
    tenants.filter((t) => t.annualPriceFen > 0 && t.status !== 'suspended').length
  );

  // 5. 平台综合毛利率
  const rawMargin = pickFirstDefined(marginObj, ['grossMarginPct', 'pct', 'rate'])
    ?? pickFirstDefined(root, ['grossMarginPct', 'grossMarginPercent', 'gross_margin_pct', 'marginPct', 'grossMarginRate']);
  const computedMarginPct = estimatedArrYuan > 0
    ? ((estimatedArrYuan - totalCostYuan) / estimatedArrYuan) * 100
    : (totalCostYuan === 0 ? 100 : 0);

  let grossMarginPct = computedMarginPct;
  if (rawMargin !== undefined) {
    const m = toFiniteNumber(rawMargin, 0);
    grossMarginPct = m > 0 && m <= 1 ? m * 100 : m;
  }
  const grossProfitYuan = estimatedArrYuan - totalCostYuan;

  return {
    totalTenants,
    factoryCount,
    retailerCount,
    hybridCount,
    pendingCount,
    totalTryons,
    cacheHits,
    cacheHitRatePct,
    savedCostYuan,
    totalCostYuan,
    ledgerCount,
    estimatedArrYuan,
    paidTenantsCount,
    grossMarginPct,
    grossProfitYuan,
  };
}

/* ==================== 视图渲染 ==================== */

function renderAdminIdentity() {
  const name = state.admin?.nickname || state.admin?.name || '平台运营总管';
  const phone = maskPhoneDisplay(state.admin?.phone || '13800000001');
  $('#ops-admin-name').textContent = name;
  $('#ops-admin-phone').textContent = phone;
  $('#ops-admin-avatar').textContent = name.slice(0, 1);
}

function renderOverview() {
  const ov = state.overview;
  if (!ov) return;

  // KPI 1: 入驻商家总数
  $('#kpi-tenants-val').textContent = `${ov.totalTenants} 家`;
  $('#kpi-tenants-sub').textContent = `源头厂 ${ov.factoryCount} · 零售门店 ${ov.retailerCount} · 厂店一体 ${ov.hybridCount}`;
  const pendingPill = $('#kpi-pending-pill');
  pendingPill.textContent = `待审核 ${ov.pendingCount}`;
  pendingPill.className = `pill ${ov.pendingCount > 0 ? 'pill--warn' : 'pill--success'}`;

  const navBadge = $('#nav-pending-badge');
  if (ov.pendingCount > 0) {
    navBadge.textContent = String(ov.pendingCount);
    navBadge.hidden = false;
  } else {
    navBadge.hidden = true;
  }

  // KPI 2: 总试摆 & 内容缓存命中率
  $('#kpi-tryon-val').textContent = `${ov.totalTryons.toLocaleString('zh-CN')} 次`;
  $('#kpi-cache-rate-pill').textContent = `命中率 ${ov.cacheHitRatePct.toFixed(1)}%`;
  $('#kpi-tryon-sub').textContent = `内容缓存命中 ${ov.cacheHits} 次 · 约省成本 ${formatYuan(ov.savedCostYuan, 2)}`;

  // KPI 3: 累计真实 AI 上游成本
  $('#kpi-cost-val').textContent = formatYuan(ov.totalCostYuan, 2);
  $('#kpi-cost-sub').textContent = `精确成本 ${formatExactCostYuan(ov.totalCostYuan)} · 账本 ${ov.ledgerCount} 笔`;

  // KPI 4: 平台估算年费 ARR
  $('#kpi-arr-val').textContent = formatYuan(ov.estimatedArrYuan, ov.estimatedArrYuan % 1 === 0 ? 0 : 2);
  $('#kpi-arr-sub').textContent = `有效付费订阅 ${ov.paidTenantsCount} 家 · 年付口径`;

  // KPI 5: 平台综合毛利率
  const clampedPct = Math.max(0, Math.min(100, ov.grossMarginPct));
  $('#kpi-margin-val').textContent = `${ov.grossMarginPct.toFixed(1)}%`;
  const bar = $('#kpi-margin-bar');
  bar.style.width = `${clampedPct.toFixed(1)}%`;
  bar.classList.remove('is-warn', 'is-danger');

  const badge = $('#kpi-margin-badge');
  if (ov.grossMarginPct >= 80) {
    badge.textContent = '毛利健康';
    badge.className = 'pill pill--success';
  } else if (ov.grossMarginPct >= 60) {
    badge.textContent = '关注成本';
    badge.className = 'pill pill--warn';
    bar.classList.add('is-warn');
  } else {
    badge.textContent = '成本预警';
    badge.className = 'pill pill--danger';
    bar.classList.add('is-danger');
  }
  $('#kpi-margin-sub').textContent = `估算年化毛利 ${formatYuan(ov.grossProfitYuan, 2)}`;
}

function getFilteredTenants() {
  const q = state.tenantFilters.q.trim().toLowerCase();
  const statusFilter = state.tenantFilters.status;
  const typeFilter = state.tenantFilters.type;

  return state.tenants.filter((t) => {
    if (typeFilter !== 'all' && t.tenantType !== typeFilter) return false;
    if (statusFilter === 'pending') {
      if (t.verifyStatus !== 'pending' && t.status !== 'pending_review') return false;
    } else if (statusFilter === 'verified') {
      if (t.verifyStatus !== 'verified') return false;
    } else if (statusFilter === 'suspended') {
      if (t.status !== 'suspended') return false;
    }
    if (q) {
      const haystack = [t.name, t.slug, t.industryBelt, t.city, t.contactPhone, t.planCode]
        .join(' ')
        .toLowerCase();
      if (!haystack.includes(q)) return false;
    }
    return true;
  });
}

function renderTenantsTable() {
  const tbody = $('#tenants-tbody');
  const filtered = getFilteredTenants();
  $('#tenants-count').textContent = String(filtered.length);

  if (filtered.length === 0) {
    tbody.innerHTML = '<tr><td colspan="6" class="table-empty">暂无符合筛选条件的入驻商家</td></tr>';
    return;
  }

  tbody.innerHTML = filtered.map((t) => {
    const typeInfo = TENANT_TYPE_META[t.tenantType] || { label: t.tenantType, cls: 'pill--neutral' };
    const isPending = t.verifyStatus === 'pending' || t.status === 'pending_review';
    const isSuspended = t.status === 'suspended';

    const verifyPill = isPending
      ? '<span class="pill pill--warn">待审核 (pending)</span>'
      : '<span class="pill pill--success">已认证 (verified)</span>';

    const runPill = isSuspended
      ? '<span class="pill pill--danger">已挂起 (suspended)</span>'
      : (t.status === 'pending_review'
        ? '<span class="pill pill--warn">待启用</span>'
        : '<span class="pill pill--info">运行中 (active)</span>');

    const totalPool = Math.max(1, t.quotaTryonTotal);
    const usagePct = Math.min(100, Math.round((t.quotaTryonUsed / totalPool) * 100));
    const planOptionsHtml = PLAN_CATALOG.map((p) => {
      const selected = p.code === t.planCode ? 'selected' : '';
      return `<option value="${escapeHtml(p.code)}" ${selected}>${escapeHtml(p.label)} (¥${p.annualYuan})</option>`;
    }).join('');

    const approveBtn = isPending
      ? `<button type="button" class="btn btn--success btn--xs" data-action="approve" data-id="${escapeHtml(t.id)}">✅ 审核通过</button>`
      : '';

    const suspendBtn = isSuspended
      ? `<button type="button" class="btn btn--success-soft btn--xs" data-action="restore" data-id="${escapeHtml(t.id)}">▶ 恢复运行</button>`
      : `<button type="button" class="btn btn--danger-soft btn--xs" data-action="suspend" data-id="${escapeHtml(t.id)}">⏸ 挂起</button>`;

    return `
      <tr data-tenant-row="${escapeHtml(t.id)}">
        <td>
          <div class="tenant-cell">
            <span class="tenant-cell__name">${escapeHtml(t.name)}</span>
            <div class="tenant-cell__meta">
              <code>${escapeHtml(t.slug)}</code>
              ${t.city ? `<span>${escapeHtml(t.city)}</span>` : ''}
              ${t.contactPhone ? `<span>· ${escapeHtml(t.contactPhone)}</span>` : ''}
            </div>
          </div>
        </td>
        <td>
          <div class="status-stack">
            <span class="pill ${typeInfo.cls}">${escapeHtml(typeInfo.label)}</span>
            <span class="plan-fee">${escapeHtml(t.industryBelt || '未填产业带')}</span>
          </div>
        </td>
        <td>
          <div class="status-stack">
            ${verifyPill}
            ${runPill}
          </div>
        </td>
        <td>
          <div class="plan-cell">
            <div class="plan-editor">
              <select class="select-ctrl select-ctrl--inline" data-plan-select="${escapeHtml(t.id)}" aria-label="选择套餐档位">
                ${planOptionsHtml}
              </select>
              <button type="button" class="btn btn--outline btn--xs" data-action="change-plan" data-id="${escapeHtml(t.id)}">
                变更套餐
              </button>
            </div>
            <span class="plan-fee">当前年费：${formatYuan(t.annualPriceFen / 100, 0)} / 年 · 档位 <code>${escapeHtml(t.planCode)}</code></span>
          </div>
        </td>
        <td>
          <div class="quota-cell">
            <span class="quota-nums">${t.quotaTryonUsed} / ${t.quotaTryonTotal} 次</span>
            <div class="quota-bar">
              <div class="quota-bar__fill ${usagePct >= 85 ? 'is-high' : ''}" style="width:${usagePct}%"></div>
            </div>
            <span class="quota-addon">算力加油包余额：+${t.addonTryonBalance} 次</span>
          </div>
        </td>
        <td>
          <div class="action-group">
            ${approveBtn}
            ${suspendBtn}
            <button type="button" class="btn btn--soft btn--xs" data-action="topup" data-id="${escapeHtml(t.id)}">
              ⚡ +200 算力包
            </button>
            <a href="/s/${encodeURIComponent(t.slug)}" target="_blank" rel="noopener" class="btn btn--outline btn--xs">
              🔗 直达展厅
            </a>
          </div>
        </td>
      </tr>
    `;
  }).join('');
}

function classifyEventType(eventType) {
  const et = String(eventType || '').toLowerCase();
  if (et.includes('tryon')) {
    return { bucket: 'tryon', label: eventType, cls: 'pill--accent' };
  }
  if (et.includes('avatar')) {
    return { bucket: 'avatar', label: eventType, cls: 'pill--purple' };
  }
  if (et.includes('chat') || et.includes('llm')) {
    return { bucket: 'chat', label: eventType, cls: 'pill--success' };
  }
  return { bucket: 'other', label: eventType || 'other', cls: 'pill--neutral' };
}

function syncLedgerTenantDropdown() {
  const select = $('#ledger-tenant-filter');
  const current = state.ledgerFilters.tenantId;
  const opts = ['<option value="all">全部租户</option>'];
  for (const t of state.tenants) {
    const selected = t.id === current ? 'selected' : '';
    opts.push(`<option value="${escapeHtml(t.id)}" ${selected}>${escapeHtml(t.name)} (${escapeHtml(t.slug)})</option>`);
  }
  select.innerHTML = opts.join('');
}

function getFilteredLedger() {
  const { event, tenantId } = state.ledgerFilters;
  return state.ledger.filter((row) => {
    if (tenantId !== 'all' && row.tenantId !== tenantId) return false;
    if (event !== 'all') {
      const meta = classifyEventType(row.eventType);
      if (meta.bucket !== event) return false;
    }
    return true;
  });
}

function renderLedgerTable() {
  const tbody = $('#ledger-tbody');
  const rows = getFilteredLedger();
  const sumCost = rows.reduce((acc, r) => acc + r.costYuan, 0);
  $('#ledger-page-cost').textContent = `当前视图合计成本：${formatExactCostYuan(sumCost)}（${rows.length} 笔）`;

  if (rows.length === 0) {
    tbody.innerHTML = '<tr><td colspan="7" class="table-empty">暂无匹配的 AI 算力计费流水记录</td></tr>';
    return;
  }

  tbody.innerHTML = rows.map((r) => {
    const ev = classifyEventType(r.eventType);
    const refShort = r.refId ? (r.refId.length > 18 ? `${r.refId.slice(0, 18)}…` : r.refId) : '--';
    const quotaText = r.billedQuotaDelta > 0 ? `-${r.billedQuotaDelta} 次` : (r.billedQuotaDelta < 0 ? `+${Math.abs(r.billedQuotaDelta)} 次` : '0');
    const quotaCls = r.billedQuotaDelta > 0 ? 'pill--warn' : 'pill--neutral';

    return `
      <tr>
        <td class="time-mono">${escapeHtml(formatDateTime(r.createdAt))}</td>
        <td>
          <div class="tenant-cell">
            <span class="tenant-cell__name">${escapeHtml(r.tenantName)}</span>
            ${r.tenantSlug ? `<span class="plan-fee"><code>${escapeHtml(r.tenantSlug)}</code></span>` : ''}
          </div>
        </td>
        <td>
          <span class="pill ${ev.cls}">${escapeHtml(ev.label)}</span>
        </td>
        <td>
          <div class="provider-cell">
            <strong>${escapeHtml(r.provider || '--')}</strong>
            <span class="provider-cell__model">${escapeHtml(r.modelId || '--')}</span>
          </div>
        </td>
        <td>
          <div class="provider-cell">
            <span>${escapeHtml(r.units)} ${escapeHtml(r.unitType)}</span>
            <span class="provider-cell__model" title="${escapeHtml(r.refId)}">#${escapeHtml(r.id)} · ${escapeHtml(refShort)}</span>
          </div>
        </td>
        <td class="col-num">
          <span class="cost-mono ${r.costYuan <= 0 ? 'cost-mono--zero' : ''}">${formatExactCostYuan(r.costYuan)}</span>
        </td>
        <td class="col-num">
          <span class="pill ${quotaCls}">${escapeHtml(quotaText)}</span>
        </td>
      </tr>
    `;
  }).join('');
}

function renderTakedownsTable() {
  const tbody = $('#takedowns-tbody');
  const statsEl = $('#ops-compliance-stats');
  const badgeEl = $('#nav-takedown-badge');
  const tenantSelect = $('#tk-tenant-select');

  if (tenantSelect && state.tenants.length > 0) {
    const prev = tenantSelect.value;
    tenantSelect.innerHTML = [
      '<option value="">选择涉事租户…</option>',
      ...state.tenants.map((t) => `<option value="${escapeHtml(t.id)}">${escapeHtml(t.name)} (${escapeHtml(t.slug)})</option>`),
    ].join('');
    if (prev) tenantSelect.value = prev;
  }

  const sum = state.complianceSummary || {};
  const pendingCount = Number(sum.pendingCount || 0);
  if (statsEl) {
    statsEl.textContent = `待处置工单 ${pendingCount} · 生物授权 ${Number(sum.activeBiometricConsents || 0)} · 隐私同意 ${Number(sum.privacyConsentLogs || 0)}`;
  }
  if (badgeEl) {
    badgeEl.textContent = String(pendingCount);
    badgeEl.hidden = pendingCount <= 0;
  }

  if (!tbody) return;
  if (!state.takedowns || state.takedowns.length === 0) {
    tbody.innerHTML = '<tr><td colspan="6" class="table-empty">当前暂无外观专利或版权避风港投诉工单</td></tr>';
    return;
  }

  const STATUS_META = {
    received: { label: '待 24h 处置', cls: 'pill--danger' },
    hidden: { label: '已全网下架', cls: 'pill--warn' },
    counter_notified: { label: '已发反通知', cls: 'pill--info' },
    resolved: { label: '已核验结案', cls: 'pill--success' },
    restored: { label: '已恢复上架', cls: 'pill--neutral' },
  };

  tbody.innerHTML = state.takedowns.map((tk) => {
    const st = STATUS_META[tk.status] || { label: tk.status, cls: 'pill--neutral' };
    const slaText = (tk.status === 'received' || tk.status === 'counter_notified')
      ? (tk.slaBreached ? `⚠️ 已超时 ${Math.abs(tk.slaRemainingHours)}h` : `剩余 ${tk.slaRemainingHours}h`)
      : 'SLA 已闭环';
    return `
      <tr data-takedown-id="${escapeHtml(tk.id)}">
        <td>
          <div class="provider-cell">
            <strong><code>${escapeHtml(tk.id)}</code></strong>
            <span class="provider-cell__model">${formatDateTime(tk.createdAt)}</span>
          </div>
        </td>
        <td>
          <div class="tenant-cell">
            <span class="tenant-cell__name">${escapeHtml(tk.tenantName || tk.tenantId)}</span>
            <span class="plan-fee">${escapeHtml(tk.productName || tk.productId || '整店/未指定单品')}${tk.productStatus ? ` (${escapeHtml(tk.productStatus)})` : ''}</span>
          </div>
        </td>
        <td>
          <div class="provider-cell">
            <strong>${escapeHtml(tk.complainantName)}</strong>
            <span class="provider-cell__model">${escapeHtml(tk.patentNo || '未填专利号')}</span>
          </div>
        </td>
        <td style="max-width:260px;font-size:12.5px;line-height:1.45;">${escapeHtml(tk.evidenceSummary || '--')}</td>
        <td>
          <div class="provider-cell">
            <span class="pill ${st.cls}">${escapeHtml(st.label)}</span>
            <span class="provider-cell__model">${escapeHtml(slaText)}</span>
          </div>
        </td>
        <td class="col-actions">
          <div class="action-group" style="display:flex;gap:6px;flex-wrap:wrap;justify-content:flex-end;">
            ${tk.status !== 'hidden' ? `<button type="button" class="btn btn--danger-soft btn--xs" data-tk-action="hide_product" data-tk-id="${escapeHtml(tk.id)}">24h 下架商品</button>` : ''}
            ${tk.status === 'hidden' ? `<button type="button" class="btn btn--outline btn--xs" data-tk-action="restore_product" data-tk-id="${escapeHtml(tk.id)}">恢复上架</button>` : ''}
            ${tk.status !== 'resolved' ? `<button type="button" class="btn btn--soft btn--xs" data-tk-action="resolve" data-tk-id="${escapeHtml(tk.id)}">标记结案</button>` : ''}
          </div>
        </td>
      </tr>
    `;
  }).join('');
}

function applyViewMode() {
  const mode = state.activeView;
  $('#sec-overview').hidden = mode === 'tokens' || mode === 'traces' || mode === 'logs' || mode === 'caches';
  $('#sec-tenants').hidden = mode !== 'all' && mode !== 'tenants';
  $('#sec-ledger').hidden = mode !== 'all' && mode !== 'ledger';
  const compSec = $('#sec-compliance');
  if (compSec) compSec.hidden = mode !== 'all' && mode !== 'compliance';
  const tokSec = $('#sec-tokens');
  if (tokSec) tokSec.hidden = mode !== 'tokens';
  const trSec = $('#sec-traces');
  if (trSec) trSec.hidden = mode !== 'traces';
  const lgSec = $('#sec-logs');
  if (lgSec) lgSec.hidden = mode !== 'logs';
  const caSec = $('#sec-caches');
  if (caSec) caSec.hidden = mode !== 'caches';

  $$('.nav-item[data-view]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.view === mode);
  });

  if (mode === 'tokens') loadTokenEconomics();
  else if (mode === 'traces') loadTraces();
  else if (mode === 'logs') loadLogs();
  else if (mode === 'caches') { loadCaches(); loadAuditLogs(); }
}

async function loadTokenEconomics() {
  try {
    const res = await opsFetch('/api/ops/token-economics?days=30');
    const d = res?.data || res || {};
    const t = d.totals || {};
    const ttft = d.ttft || {};
    const kpiEl = $('#ops-token-kpis');
    if (kpiEl) {
      kpiEl.innerHTML = `
        <article class="kpi-card"><div class="kpi-card__top"><span class="kpi-card__label">总对话轮数 / 零成本率</span><span class="pill pill--success">${t.zeroCostRate ?? 0}% 零成本</span></div><div class="kpi-card__value">${t.totalTurns || 0}</div><div class="kpi-card__sub">缓存命中 ${t.cacheHitTurns || 0} · 规则直出 ${t.ruleTurns || 0}</div></article>
        <article class="kpi-card"><div class="kpi-card__top"><span class="kpi-card__label">累计 Token 用量</span><span class="pill pill--info">前缀命中 ${t.cachedTokens || 0}</span></div><div class="kpi-card__value">${(t.totalTokens || 0).toLocaleString('zh-CN')}</div><div class="kpi-card__sub">输入 ${t.promptTokens || 0} · 输出 ${t.completionTokens || 0}</div></article>
        <article class="kpi-card"><div class="kpi-card__top"><span class="kpi-card__label">真实成本 / 节省金额</span><span class="pill pill--accent">CPL ¥${Number(t.cplYuan || 0).toFixed(4)}</span></div><div class="kpi-card__value">${formatExactCostYuan(t.upstreamCostYuan || 0)}</div><div class="kpi-card__sub">对比基线已省 ${formatExactCostYuan(t.savedCostYuan || 0)}</div></article>
        <article class="kpi-card"><div class="kpi-card__top"><span class="kpi-card__label">TTFT 首字延迟分位</span><span class="pill pill--neutral">${ttft.samples || 0} 样本</span></div><div class="kpi-card__value">${ttft.p50Ms ?? '--'}ms</div><div class="kpi-card__sub">P95 ${ttft.p95Ms ?? '--'}ms · P99 ${ttft.p99Ms ?? '--'}ms</div></article>
      `;
    }
    const tierBody = $('#ops-tier-tbody');
    if (tierBody) {
      const tiers = Array.isArray(d.byTier) ? d.byTier : [];
      tierBody.innerHTML = tiers.length ? tiers.map((r) => `
        <tr>
          <td><code>${escapeHtml(r.routeTier)}</code></td>
          <td>${r.turns}</td>
          <td>${r.tokens}</td>
          <td class="col-num">${formatExactCostYuan(r.costYuan)}</td>
          <td class="col-num" style="color:var(--ops-success);">${formatExactCostYuan(r.savedYuan)}</td>
          <td class="col-num">${r.avgTtftMs ?? '--'}ms</td>
        </tr>
      `).join('') : '<tr><td colspan="6" class="table-empty">暂无对话 Token 记录，先在展厅发起几轮对话即可采集</td></tr>';
    }
    const bBody = $('#ops-budget-tbody');
    if (bBody) {
      const budgets = Array.isArray(d.budgets) ? d.budgets : [];
      bBody.innerHTML = budgets.length ? budgets.map((b) => {
        const pillCls = b.status === 'exceeded' ? 'pill--danger' : (b.status === 'warning' ? 'pill--warn' : 'pill--success');
        const label = b.status === 'exceeded' ? '已超限降级' : (b.status === 'warning' ? '接近告警' : '健康');
        return `
          <tr>
            <td><strong>${escapeHtml(b.name || b.slug)}</strong><br><span class="plan-fee">${escapeHtml(b.slug)}</span></td>
            <td>${b.usedTokens} / ${b.monthlyTokenLimit} (${b.tokenUsagePct}%)</td>
            <td>${formatExactCostYuan(b.usedCostYuan)} / ¥${Number(b.monthlyCostLimitYuan || 0).toFixed(2)}</td>
            <td>${b.alertPct}%</td>
            <td><span class="pill ${pillCls}">${label}</span></td>
            <td class="col-actions"><button type="button" class="btn btn--outline btn--xs" data-budget-tenant="${escapeHtml(b.tenantId)}" data-budget-limit="${b.monthlyTokenLimit}">调整上限</button></td>
          </tr>
        `;
      }).join('') : '<tr><td colspan="6" class="table-empty">暂无租户预算记录</td></tr>';
    }
  } catch (err) {
    showToast(err.message || '加载 Token 经济性数据失败', 'error');
  }
}

async function loadTraces() {
  try {
    const slow = $('#ops-trace-slow-only')?.checked ? '1' : '0';
    const res = await opsFetch(`/api/ops/traces?limit=40&onlySlow=${slow}`);
    const traces = res?.data?.traces || res?.traces || [];
    const tbody = $('#ops-traces-tbody');
    if (!tbody) return;
    tbody.innerHTML = traces.length ? traces.map((tr) => `
      <tr>
        <td><button type="button" class="btn btn--outline btn--xs" data-trace-id="${escapeHtml(tr.traceId)}"><code>${escapeHtml(tr.traceId)}</code></button></td>
        <td>${tr.spanCount}</td>
        <td class="col-num">${tr.maxDurationMs}ms</td>
        <td class="col-num">${tr.sumDurationMs}ms</td>
        <td>${tr.cacheHit ? '<span class="pill pill--success">缓存命中</span> ' : ''}${tr.hasError ? '<span class="pill pill--danger">含错误</span>' : '<span class="pill pill--neutral">正常</span>'}</td>
        <td>${escapeHtml(formatDateTime(tr.startedAt))}</td>
      </tr>
    `).join('') : '<tr><td colspan="6" class="table-empty">暂无 Trace 链路数据</td></tr>';
  } catch (err) {
    showToast(err.message || '加载 Trace 链路失败', 'error');
  }
}

async function loadTraceWaterfall(traceId) {
  const box = $('#ops-trace-waterfall');
  if (!box) return;
  try {
    const res = await opsFetch(`/api/ops/traces/${encodeURIComponent(traceId)}`);
    const d = res?.data || res || {};
    const spans = Array.isArray(d.spans) ? d.spans : [];
    const maxMs = Math.max(1, ...spans.map((s) => Number(s.durationMs) || 0));
    box.hidden = false;
    box.innerHTML = `
      <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:10px;">
        <strong>链路瀑布图 · <code>${escapeHtml(traceId)}</code>（共 ${spans.length} 个阶段 · 累计 ${d.sumMs || 0}ms）</strong>
        <button type="button" class="btn btn--outline btn--xs" onclick="this.closest('#ops-trace-waterfall').hidden=true">收起</button>
      </div>
      ${spans.map((s) => {
        const pct = Math.max(3, Math.min(100, Math.round(((Number(s.durationMs) || 0) / maxMs) * 100)));
        const cls = s.status === 'hit' ? 'is-hit' : (s.status === 'error' ? 'is-error' : (s.status === 'blocked' ? 'is-blocked' : ''));
        return `<div class="wf-row"><code>${escapeHtml(s.spanName)}</code><div class="wf-bar-track"><div class="wf-bar-fill ${cls}" style="width:${pct}%"></div></div><span>${escapeHtml(s.status)}</span><strong style="text-align:right;">${s.durationMs}ms</strong></div>`;
      }).join('')}
    `;
  } catch (err) {
    showToast(err.message || '读取链路详情失败', 'error');
  }
}

async function loadLogs() {
  try {
    const qs = new URLSearchParams({
      level: $('#ops-logs-level')?.value || '',
      traceId: ($('#ops-logs-trace')?.value || '').trim(),
      q: ($('#ops-logs-q')?.value || '').trim(),
      limit: '100',
    });
    const res = await opsFetch(`/api/ops/logs?${qs.toString()}`);
    const d = res?.data || res || {};
    const logs = Array.isArray(d.logs) ? d.logs : [];
    const meta = $('#ops-logs-meta');
    if (meta) meta.textContent = `命中 ${logs.length} 条 / 缓冲 ${d.totalBuffered || 0} 条`;
    const box = $('#ops-logs-list');
    if (!box) return;
    box.innerHTML = logs.length ? logs.map((row) => {
      const cls = row.level === 'error' ? 'is-error' : (row.level === 'warn' ? 'is-warn' : '');
      return `<div class="log-line ${cls}">${escapeHtml(JSON.stringify(row))}</div>`;
    }).join('') : '<div class="log-line">未检索到匹配日志</div>';
  } catch (err) {
    showToast(err.message || '检索日志失败', 'error');
  }
}

async function loadCaches() {
  try {
    const qs = new URLSearchParams();
    const dom = $('#ops-cache-domain')?.value || '';
    const tslug = ($('#ops-cache-tenant')?.value || '').trim();
    if (dom) qs.set('domain', dom);
    if (tslug) qs.set('tenantSlug', tslug);
    const res = await opsFetch(`/api/ops/caches?${qs.toString()}`);
    const d = res?.data || res || {};
    const sum = d.summary || {};
    const sumEl = $('#ops-cache-summary');
    if (sumEl) sumEl.textContent = `${sum.totalEntries || 0} 条 · 命中 ${sum.totalHits || 0} 次 · 已省 ¥${Number(sum.totalSavedYuan || 0).toFixed(4)}`;
    const entries = Array.isArray(d.entries) ? d.entries : [];
    const tbody = $('#ops-caches-tbody');
    if (!tbody) return;
    tbody.innerHTML = entries.length ? entries.map((e) => `
      <tr>
        <td class="ops-cache-key">${escapeHtml(e.cacheKey)}</td>
        <td><code>${escapeHtml(e.domain)}</code></td>
        <td>${escapeHtml(e.tenantSlug)}</td>
        <td class="col-num">${e.hitCount}</td>
        <td class="col-num">${formatExactCostYuan(e.savedCostYuan)}</td>
        <td>${escapeHtml(formatDateTime(e.expiresAt))}</td>
        <td class="col-actions"><button type="button" class="btn btn--danger-soft btn--xs" data-purge-key="${escapeHtml(e.cacheKey)}">失效</button></td>
      </tr>
    `).join('') : '<tr><td colspan="7" class="table-empty">当前筛选下无活跃语义缓存（去展厅发一句提问或拉取商品即产生）</td></tr>';
  } catch (err) {
    showToast(err.message || '加载缓存视图失败', 'error');
  }
}

async function loadAuditLogs() {
  try {
    const res = await opsFetch('/api/ops/audit-logs?limit=50');
    const logs = res?.data?.logs || res?.logs || [];
    const tbody = $('#ops-audit-tbody');
    if (!tbody) return;
    tbody.innerHTML = logs.length ? logs.map((l) => `
      <tr>
        <td>${escapeHtml(formatDateTime(l.createdAt))}</td>
        <td>${escapeHtml(l.actorPhoneMasked || l.actorUserId || '--')} <span class="pill pill--neutral">${escapeHtml(l.actorRole || '--')}</span></td>
        <td><code>${escapeHtml(l.action)}</code></td>
        <td>${escapeHtml(l.targetType)}:${escapeHtml(l.targetId)}</td>
        <td><code>${escapeHtml(l.traceId || '--')}</code></td>
      </tr>
    `).join('') : '<tr><td colspan="5" class="table-empty">暂无审计记录</td></tr>';
  } catch (err) {
    showToast(err.message || '加载审计日志失败', 'error');
  }
}

/* ==================== 数据加载与租户变更 ==================== */

async function loadAllOpsData({ silent = false } = {}) {
  state.loading = true;
  const refreshBtn = $('#ops-refresh-all');
  if (refreshBtn) refreshBtn.disabled = true;

  try {
    const limit = state.ledgerFilters.limit || 50;
    const [overviewRaw, tenantsRaw, ledgerRaw, takedownsRaw] = await Promise.all([
      opsFetch('/api/ops/overview'),
      opsFetch('/api/ops/tenants'),
      opsFetch(`/api/ops/ledger?limit=${encodeURIComponent(limit)}`),
      opsFetch('/api/ops/takedowns').catch(() => ({ tickets: [], summary: {} })),
    ]);

    const rawTenantList = Array.isArray(tenantsRaw)
      ? tenantsRaw
      : (tenantsRaw.tenants || tenantsRaw.items || tenantsRaw.data || []);
    state.tenants = rawTenantList.map(normalizeTenant).filter(Boolean);

    const tenantById = new Map(state.tenants.map((t) => [t.id, t]));
    const rawLedgerList = Array.isArray(ledgerRaw)
      ? ledgerRaw
      : (ledgerRaw.ledger || ledgerRaw.entries || ledgerRaw.items || ledgerRaw.data || []);
    state.ledger = rawLedgerList.map((row) => normalizeLedgerItem(row, tenantById)).filter(Boolean);

    state.takedowns = Array.isArray(takedownsRaw?.tickets) ? takedownsRaw.tickets : [];
    state.complianceSummary = takedownsRaw?.summary || { pendingCount: 0, activeBiometricConsents: 0, privacyConsentLogs: 0 };

    state.overview = normalizeOverview(overviewRaw, state.tenants, state.ledger);

    renderAdminIdentity();
    renderOverview();
    renderTenantsTable();
    syncLedgerTenantDropdown();
    renderLedgerTable();
    renderTakedownsTable();

    $('#ops-sync-time').textContent = `最近同步：${formatDateTime(new Date().toISOString())}`;
    if (!silent) showToast('全平台实时经营与账本数据已刷新', 'success');
    return true;
  } catch (err) {
    if (err.status === 401 || err.status === 403) {
      saveAuth('', null);
      showLoginGate('超管登录状态已失效，请重新登录');
      return false;
    }
    showToast(err.message || '加载运营数据失败', 'error');
    return false;
  } finally {
    state.loading = false;
    if (refreshBtn) refreshBtn.disabled = false;
  }
}

async function patchTenant(tenantId, payload, successMessage) {
  try {
    await opsFetch(`/api/ops/tenants/${encodeURIComponent(tenantId)}`, {
      method: 'PATCH',
      body: JSON.stringify(payload),
    });
    showToast(successMessage, 'success');
    await loadAllOpsData({ silent: true });
  } catch (err) {
    if (err.status === 401 || err.status === 403) {
      saveAuth('', null);
      showLoginGate('会话已过期，请重新登录');
      return;
    }
    showToast(err.message || '更新租户配置失败', 'error');
  }
}

async function handleTenantAction(action, tenantId, triggerBtn) {
  const tenant = state.tenants.find((t) => t.id === tenantId);
  if (!tenant) return;

  if (action === 'approve') {
    triggerBtn.disabled = true;
    await patchTenant(
      tenantId,
      { verifyStatus: 'verified', verify_status: 'verified', status: 'active' },
      `已审核通过「${tenant.name}」，展厅 /s/${tenant.slug} 现已启用`
    );
    return;
  }

  if (action === 'suspend') {
    const ok = await openConfirmModal({
      title: `确认挂起租户「${tenant.name}」？`,
      desc: `挂起后其独立展厅 /s/${tenant.slug} 与商家工作台将暂停对外服务，可随时一键恢复。`,
      confirmText: '确认挂起',
      confirmClass: 'btn--danger-soft',
    });
    if (!ok) return;
    triggerBtn.disabled = true;
    await patchTenant(tenantId, { status: 'suspended' }, `已挂起租户「${tenant.name}」`);
    return;
  }

  if (action === 'restore') {
    triggerBtn.disabled = true;
    await patchTenant(tenantId, { status: 'active' }, `已恢复租户「${tenant.name}」正常运行`);
    return;
  }

  if (action === 'change-plan') {
    const select = document.querySelector(`[data-plan-select="${CSS.escape(tenantId)}"]`);
    const nextPlan = select ? select.value : tenant.planCode;
    const planInfo = PLAN_MAP[nextPlan] || { label: nextPlan, annualYuan: 0 };
    if (nextPlan === tenant.planCode) {
      showToast(`「${tenant.name}」当前已是 ${planInfo.label}`, 'info');
      return;
    }
    const ok = await openConfirmModal({
      title: `变更「${tenant.name}」订阅套餐`,
      desc: `将套餐从 ${tenant.planCode} 变更为 ${planInfo.label}（¥${planInfo.annualYuan}/年，含 ${planInfo.tryonQuota} 次试摆配额），ARR 与毛利率将立即重算。`,
      confirmText: '确认变更套餐',
      confirmClass: 'btn--accent',
    });
    if (!ok) return;
    triggerBtn.disabled = true;
    await patchTenant(
      tenantId,
      { planCode: nextPlan, plan_code: nextPlan },
      `已将「${tenant.name}」套餐更新为 ${planInfo.label}`
    );
    return;
  }

  if (action === 'topup') {
    triggerBtn.disabled = true;
    await patchTenant(
      tenantId,
      {
        addonTryonDelta: 200,
        addAddonTryon: 200,
      },
      `已为「${tenant.name}」成功充值 +200 次 AI 试摆算力加油包`
    );
  }
}

function exportLedgerCsv() {
  const rows = getFilteredLedger();
  if (!rows.length) {
    showToast('当前筛选下没有可导出的账本记录', 'info');
    return;
  }
  const header = ['记录ID', '时间', '租户ID', '租户名称', 'Slug', '计费事件', '供应商', '模型ID', '用量', '单位', '关联单号', '真实上游成本(元)', '扣减配额'];
  const csvCell = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const lines = [
    header.map(csvCell).join(','),
    ...rows.map((r) => [
      r.id,
      formatDateTime(r.createdAt),
      r.tenantId,
      r.tenantName,
      r.tenantSlug,
      r.eventType,
      r.provider,
      r.modelId,
      r.units,
      r.unitType,
      r.refId,
      r.costYuan.toFixed(4),
      r.billedQuotaDelta,
    ].map(csvCell).join(',')),
  ];

  const blob = new Blob([`\uFEFF${lines.join('\n')}`], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `usage_ledger_${new Date().toISOString().slice(0, 10)}.csv`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
  showToast(`已导出 ${rows.length} 笔账本记录 CSV`, 'success');
}

/* ==================== 登录门与事件绑定 ==================== */

function showLoginGate(errorMsg = '') {
  $('#ops-app-shell').hidden = true;
  $('#ops-login-gate').hidden = false;
  const errEl = $('#ops-login-error');
  if (errorMsg) {
    errEl.textContent = errorMsg;
    errEl.hidden = false;
  } else {
    errEl.hidden = true;
  }
}

function showConsoleShell() {
  $('#ops-login-gate').hidden = true;
  $('#ops-app-shell').hidden = false;
  applyViewMode();
}

function bindEvents() {
  // 密码显隐切换
  $('#ops-toggle-pw')?.addEventListener('click', () => {
    const pw = $('#ops-password');
    pw.type = pw.type === 'password' ? 'text' : 'password';
  });

  // 默认演示凭据一键填入
  $('#ops-fill-demo')?.addEventListener('click', () => {
    $('#ops-phone').value = '13800000001';
    $('#ops-password').value = 'ops123456';
    const errEl = $('#ops-login-error');
    if (errEl) errEl.hidden = true;
    $('#ops-login-submit')?.focus();
    showToast('已填入默认超管凭据（13800000001 / ops123456）', 'info');
  });

  // 登录表单提交
  $('#ops-login-form')?.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const phone = $('#ops-phone').value.trim();
    const password = $('#ops-password').value;
    const errEl = $('#ops-login-error');
    const submitBtn = $('#ops-login-submit');

    errEl.hidden = true;
    if (!phone || !password) {
      errEl.textContent = '请输入超管手机号与登录密码';
      errEl.hidden = false;
      return;
    }

    submitBtn.disabled = true;
    submitBtn.textContent = '正在校验超管凭据…';

    try {
      const res = await opsFetch('/api/ops/login', {
        method: 'POST',
        body: JSON.stringify({ phone, password }),
      });

      const token = res.token || res.sessionToken || res.data?.token || res.session?.token || '';
      const user = res.user || res.admin || res.data?.user || { phone, nickname: '平台运营总管' };
      saveAuth(token, user);

      showConsoleShell();
      const loaded = await loadAllOpsData({ silent: true });
      if (loaded) {
        showToast(`欢迎回来，${user.nickname || '平台运营总管'}`, 'success');
      }
    } catch (err) {
      errEl.textContent = err.message || '登录失败，请核对超管手机号与密码';
      errEl.hidden = false;
    } finally {
      submitBtn.disabled = false;
      submitBtn.textContent = '登录平台运营后台';
    }
  });

  // 退出登录
  $('#ops-logout-btn')?.addEventListener('click', async () => {
    try {
      await opsFetch('/api/ops/logout', { method: 'POST' });
    } catch {
      // 后端若无显式 logout 路由则忽略，仍清除本地令牌
    }
    saveAuth('', null);
    showLoginGate('');
    showToast('已退出平台超管后台', 'info');
  });

  // 侧栏视图切换
  $$('.nav-item[data-view]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.activeView = btn.dataset.view || 'all';
      applyViewMode();
    });
  });

  // 手动刷新全量数据
  $('#ops-refresh-all')?.addEventListener('click', () => {
    loadAllOpsData({ silent: false });
  });

  // 租户筛选与搜索
  $('#tenant-search-input')?.addEventListener('input', (ev) => {
    state.tenantFilters.q = ev.target.value || '';
    renderTenantsTable();
  });

  $('#tenant-status-filters')?.addEventListener('click', (ev) => {
    const btn = ev.target.closest('.chip[data-status]');
    if (!btn) return;
    state.tenantFilters.status = btn.dataset.status || 'all';
    $$('#tenant-status-filters .chip').forEach((c) => c.classList.toggle('active', c === btn));
    renderTenantsTable();
  });

  $('#tenant-type-filter')?.addEventListener('change', (ev) => {
    state.tenantFilters.type = ev.target.value || 'all';
    renderTenantsTable();
  });

  // 租户行内操作（事件委托）
  $('#tenants-tbody')?.addEventListener('click', (ev) => {
    const btn = ev.target.closest('button[data-action][data-id]');
    if (!btn) return;
    handleTenantAction(btn.dataset.action, btn.dataset.id, btn);
  });

  // 账本筛选与条数切换
  $('#ledger-event-filters')?.addEventListener('click', (ev) => {
    const btn = ev.target.closest('.chip[data-event]');
    if (!btn) return;
    state.ledgerFilters.event = btn.dataset.event || 'all';
    $$('#ledger-event-filters .chip').forEach((c) => c.classList.toggle('active', c === btn));
    renderLedgerTable();
  });

  $('#ledger-tenant-filter')?.addEventListener('change', (ev) => {
    state.ledgerFilters.tenantId = ev.target.value || 'all';
    renderLedgerTable();
  });

  $('#ledger-limit-select')?.addEventListener('change', async (ev) => {
    state.ledgerFilters.limit = Number(ev.target.value) || 50;
    await loadAllOpsData({ silent: true });
    showToast(`已加载最近 ${state.ledgerFilters.limit} 笔算力账本`, 'info');
  });

  $('#ledger-export-csv')?.addEventListener('click', exportLedgerCsv);

  // 外观专利避风港工单录入与 24h 处置
  $('#ops-create-takedown-form')?.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const tenantId = ($('#tk-tenant-select')?.value || '').trim();
    const productId = ($('#tk-product-id')?.value || '').trim();
    const complainantName = ($('#tk-complainant')?.value || '').trim();
    const patentNo = ($('#tk-patent-no')?.value || '').trim();
    const evidenceSummary = ($('#tk-evidence')?.value || '').trim();
    if (!tenantId || !complainantName || !evidenceSummary) {
      showToast('请选择涉事租户并填写权利人与证据摘要', 'error');
      return;
    }
    const submitBtn = $('#tk-create-submit');
    if (submitBtn) submitBtn.disabled = true;
    try {
      await opsFetch('/api/ops/takedowns', {
        method: 'POST',
        body: JSON.stringify({ tenantId, productId, complainantName, patentNo, evidenceSummary }),
      });
      if ($('#tk-product-id')) $('#tk-product-id').value = '';
      if ($('#tk-complainant')) $('#tk-complainant').value = '';
      if ($('#tk-patent-no')) $('#tk-patent-no').value = '';
      if ($('#tk-evidence')) $('#tk-evidence').value = '';
      showToast('已录入外观专利避风港工单，进入 24h SLA 处置队列', 'success');
      await loadAllOpsData({ silent: true });
    } catch (err) {
      showToast(err.message || '录入侵权工单失败', 'error');
    } finally {
      if (submitBtn) submitBtn.disabled = false;
    }
  });

  $('#takedowns-tbody')?.addEventListener('click', async (ev) => {
    const btn = ev.target.closest('button[data-tk-action][data-tk-id]');
    if (!btn) return;
    const id = btn.dataset.tkId;
    const action = btn.dataset.tkAction;
    btn.disabled = true;
    try {
      await opsFetch(`/api/ops/takedowns/${encodeURIComponent(id)}/resolve`, {
        method: 'POST',
        body: JSON.stringify({ action }),
      });
      const msgMap = {
        hide_product: '已执行 24h 避风港极速下架，涉事商品已在全网展厅隐藏',
        restore_product: '已恢复涉事商品在售状态',
        resolve: '工单已标记核验结案',
      };
      showToast(msgMap[action] || '工单状态已更新', 'success');
      await loadAllOpsData({ silent: true });
    } catch (err) {
      showToast(err.message || '处置侵权工单失败', 'error');
      btn.disabled = false;
    }
  });

  $('#ops-run-retention-btn')?.addEventListener('click', async () => {
    const btn = $('#ops-run-retention-btn');
    if (btn) btn.disabled = true;
    try {
      const res = await opsFetch('/api/ops/compliance/retention-cleanup', {
        method: 'POST',
        body: JSON.stringify({ dryRun: false }),
      });
      const d = res?.data || res || {};
      showToast(`🧹 90 天清理完成：扫描 ${d.scanned || 0} 条，删除 ${d.deletedRows || 0} 条记录 / ${d.deletedFiles || 0} 个原图`, 'success');
    } catch (err) {
      showToast(err.message || '执行房间照清理失败', 'error');
    } finally {
      if (btn) btn.disabled = false;
    }
  });

  // 确认弹窗事件
  $('#ops-modal-cancel')?.addEventListener('click', () => closeConfirmModal(false));
  $('#ops-modal-confirm')?.addEventListener('click', () => closeConfirmModal(true));
  $('#ops-modal')?.addEventListener('click', (ev) => {
    if (ev.target === ev.currentTarget) closeConfirmModal(false);
  });

  // v2.2 运维进阶面板事件
  $('#ops-tokens-refresh')?.addEventListener('click', loadTokenEconomics);
  $('#ops-budget-tbody')?.addEventListener('click', async (ev) => {
    const btn = ev.target.closest('button[data-budget-tenant]');
    if (!btn) return;
    const tid = btn.dataset.budgetTenant;
    const cur = Number(btn.dataset.budgetLimit) || 500000;
    const next = cur >= 1000000 ? 500000 : cur + 200000;
    const ok = await openConfirmModal({
      title: '调整月度 Token 预算上限',
      desc: `将该租户月度 Token 上限由 ${cur} 调整为 ${next}？超出阈值将自动触发 L0/L1 零成本降级保活。`,
      confirmText: '确认更新',
    });
    if (!ok) return;
    try {
      await opsFetch(`/api/ops/tenants/${encodeURIComponent(tid)}/budget`, {
        method: 'PUT',
        body: JSON.stringify({ monthlyTokenLimit: next }),
      });
      showToast('租户预算上限已更新并记录审计日志', 'success');
      await loadTokenEconomics();
    } catch (err) {
      showToast(err.message || '更新预算失败', 'error');
    }
  });
  $('#ops-traces-refresh')?.addEventListener('click', loadTraces);
  $('#ops-trace-slow-only')?.addEventListener('change', loadTraces);
  $('#ops-traces-tbody')?.addEventListener('click', (ev) => {
    const btn = ev.target.closest('button[data-trace-id]');
    if (btn) loadTraceWaterfall(btn.dataset.traceId);
  });
  $('#ops-logs-filter-form')?.addEventListener('submit', (ev) => {
    ev.preventDefault();
    loadLogs();
  });
  $('#ops-cache-refresh')?.addEventListener('click', loadCaches);
  $('#ops-cache-purge-all')?.addEventListener('click', async () => {
    const domain = $('#ops-cache-domain')?.value || null;
    const tenantSlug = ($('#ops-cache-tenant')?.value || '').trim() || null;
    try {
      const res = await opsFetch('/api/ops/caches/purge', {
        method: 'POST',
        body: JSON.stringify({ domain, tenantSlug }),
      });
      const deleted = res?.data?.deleted ?? res?.deleted ?? 0;
      showToast(`已精准失效 ${deleted} 条语义缓存`, 'success');
      await loadCaches();
    } catch (err) {
      showToast(err.message || '清理缓存失败', 'error');
    }
  });
  $('#ops-caches-tbody')?.addEventListener('click', async (ev) => {
    const btn = ev.target.closest('button[data-purge-key]');
    if (!btn) return;
    try {
      await opsFetch('/api/ops/caches/purge', {
        method: 'POST',
        body: JSON.stringify({ cacheKey: btn.dataset.purgeKey }),
      });
      showToast('已失效指定语义缓存键', 'success');
      await loadCaches();
    } catch (err) {
      showToast(err.message || '失效缓存失败', 'error');
    }
  });
  $('#ops-audit-refresh')?.addEventListener('click', loadAuditLogs);
  document.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape' && !$('#ops-modal').hidden) {
      closeConfirmModal(false);
    }
  });
}

async function bootstrapOps() {
  loadStoredAuth();
  bindEvents();

  // 优先探测现有 Cookie 或本地 Token 是否有效，免重复登录
  try {
    await opsFetch('/api/ops/overview');
    showConsoleShell();
    await loadAllOpsData({ silent: true });
  } catch {
    showLoginGate('');
  }
}

bootstrapOps();
