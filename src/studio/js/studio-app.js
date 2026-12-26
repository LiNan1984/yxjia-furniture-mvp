/**
 * B 端商家工作台总控入口（自助入驻与登录壳 + 4 块极简总览 + 5 Tab 路由 + 演示切换）
 */

import {
  StudioApi,
  TENANT_TYPE_LABELS,
  deriveThemeTokens,
  applyThemeToDocument,
  normalizeHex,
  slugifyName,
  escHtml,
  showToast,
  setUnauthorizedHandler,
} from './studio-api.js';
import { createLeadsTab } from './tab-leads.js';
import { createProductsTab, createSettingsTab } from './tab-products.js';
import { createAvatarsTab } from './tab-avatars.js';
import { createNetworkTab } from './tab-network.js';
import { createVoiceAdminBar } from './voice-admin-bar.js';

const appState = {
  user: null,
  tenant: null,
  role: 'owner',
  roleLabel: '店铺主理人',
  permissions: {},
  roi: null,
  subscription: null,
  dashboard: null,
  activeTab: 'leads',
  justRegistered: false,
  counts: {
    leadsNew: 0,
    leadsToday: 0,
    leadsTotal: 0,
    productsOnSale: 0,
    productsTotal: 0,
    avatarsActive: 0,
    avatarsTotal: 0,
    tryonTotal: 0,
    tryonCacheHitRate: 0,
  },
};

let leadsTab = null;
let productsTab = null;
let avatarsTab = null;
let networkTab = null;
let settingsTab = null;
let voiceBar = null;

const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => Array.from(document.querySelectorAll(sel));

function getContext() {
  return {
    user: appState.user,
    tenant: appState.tenant,
    role: appState.role,
    subscription: appState.subscription,
  };
}

// =====================================================================
// 1. 认证壳（登录 / 30 秒自助开厂开店 + 一键演示切换）
// =====================================================================
function initAuthShellEvents() {
  const loginForm = $('#login-form');
  const regForm = $('#register-form');
  const loginErr = $('#login-error');
  const regErr = $('#register-error');

  // 登录 / 注册双 Tab 切换
  $$('[data-auth-mode]').forEach((tab) => {
    tab.addEventListener('click', () => {
      const mode = tab.dataset.authMode;
      $$('[data-auth-mode]').forEach((t) => {
        const active = t === tab;
        t.classList.toggle('active', active);
        t.setAttribute('aria-selected', active ? 'true' : 'false');
      });
      if (loginForm) loginForm.hidden = mode !== 'login';
      if (regForm) regForm.hidden = mode !== 'register';
      if (loginErr) loginErr.hidden = true;
      if (regErr) regErr.hidden = true;
    });
  });

  // 注册页：店名自动生成 slug 预览
  const regName = $('#reg-name');
  const regSlug = $('#reg-slug');
  const regSlugPreview = $('#reg-slug-preview');
  let slugTouchedManually = false;

  const updateSlugPreview = () => {
    const val = (regSlug?.value || '').trim().toLowerCase().replace(/[^a-z0-9-]/g, '');
    if (regSlugPreview) {
      regSlugPreview.textContent = `${window.location.origin}/s/${val || 'your-shop'}`;
    }
  };

  regName?.addEventListener('input', () => {
    if (!slugTouchedManually && regSlug) {
      regSlug.value = slugifyName(regName.value);
    }
    updateSlugPreview();
  });

  regSlug?.addEventListener('input', () => {
    slugTouchedManually = Boolean(regSlug.value.trim());
    regSlug.value = regSlug.value.toLowerCase().replace(/[^a-z0-9-]/g, '');
    updateSlugPreview();
  });
  updateSlugPreview();

  // 注册页：角色胶囊选中态
  $$('#reg-type-pills .role-pill').forEach((pill) => {
    pill.addEventListener('click', () => {
      $$('#reg-type-pills .role-pill').forEach((p) => p.classList.remove('active'));
      pill.classList.add('active');
    });
  });

  // 注册页：种子色实时美学防丑预览
  const regSeed = $('#reg-seed');
  const regSeedPreview = $('#reg-seed-preview');
  const updateRegSeedPreview = (hex) => {
    const clean = normalizeHex(hex || '#C8A86B');
    const tokens = deriveThemeTokens(clean, 'warm');
    if (regSeed) regSeed.value = clean;
    if (regSeedPreview) {
      regSeedPreview.style.background = tokens.brandSoft;
      regSeedPreview.style.color = tokens.brandInk;
      regSeedPreview.style.borderColor = tokens.brandBorder;
      regSeedPreview.textContent = clean !== tokens.brandAccent
        ? `防丑钳位 → ${tokens.brandAccent} (AA ${tokens.contrastRatio}:1 ✓)`
        : `优雅主题色 ${tokens.brandAccent} (AA ${tokens.contrastRatio}:1 ✓)`;
    }
    $$('#reg-seed-presets .seed-dot').forEach((d) => {
      d.classList.toggle('active', d.dataset.seed?.toUpperCase() === clean);
    });
  };
  regSeed?.addEventListener('input', () => updateRegSeedPreview(regSeed.value));
  $$('#reg-seed-presets .seed-dot').forEach((dot) => {
    dot.addEventListener('click', () => updateRegSeedPreview(dot.dataset.seed));
  });
  updateRegSeedPreview('#C8A86B');

  // 登录提交
  loginForm?.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (loginErr) loginErr.hidden = true;
    const phone = $('#login-phone')?.value.trim();
    const password = $('#login-password')?.value;
    const btn = $('#login-submit-btn');
    if (btn) {
      btn.disabled = true;
      btn.textContent = '登录中…';
    }
    try {
      await StudioApi.login(phone, password);
      appState.justRegistered = false;
      await enterStudio();
    } catch (err) {
      if (loginErr) {
        loginErr.textContent = err.message || '手机号或密码有误';
        loginErr.hidden = false;
      }
    } finally {
      if (btn) {
        btn.disabled = false;
        btn.textContent = '进入商家工作台';
      }
    }
  });

  // 30 秒自助开厂/开店提交
  regForm?.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (regErr) regErr.hidden = true;
    const btn = $('#register-submit-btn');
    const form = {
      phone: $('#reg-phone')?.value.trim(),
      password: $('#reg-password')?.value,
      name: $('#reg-name')?.value.trim(),
      slug: ($('#reg-slug')?.value || '').trim().toLowerCase(),
      tenantType: regForm.querySelector('input[name="tenantType"]:checked')?.value || 'factory',
      industryBelt: $('#reg-belt')?.value || '',
      city: $('#reg-city')?.value.trim() || '',
      seedHex: $('#reg-seed')?.value || '#C8A86B',
    };

    if (!/^1[3-9]\d{9}$/.test(form.phone || '')) {
      if (regErr) {
        regErr.textContent = '请输入有效的 11 位中国大陆手机号';
        regErr.hidden = false;
      }
      return;
    }

    if (btn) {
      btn.disabled = true;
      btn.textContent = '正在生成您的独立 AI 展厅…';
    }
    try {
      await StudioApi.register(form);
      appState.justRegistered = true;
      showToast('🎉 恭喜开店成功！您的专属 AI 独立展厅已就绪', 'success', 4000);
      await enterStudio();
    } catch (err) {
      if (regErr) {
        regErr.textContent = err.message || '注册开店失败，请检查手机号或链接名是否已被占用';
        regErr.hidden = false;
      }
    } finally {
      if (btn) {
        btn.disabled = false;
        btn.textContent = '立即开通我的 AI 独立展厅';
      }
    }
  });

  // 一键演示切换（登录页 + 侧边栏 + 移动端顶部下拉）
  $$('[data-demo-slug]').forEach((btn) => {
    btn.addEventListener('click', () => handleDemoSwitch(btn.dataset.demoSlug));
  });
  $('#top-demo-select')?.addEventListener('change', (e) => {
    const slug = e.target.value;
    if (slug) {
      handleDemoSwitch(slug);
      e.target.value = '';
    }
  });
}

async function handleDemoSwitch(slug) {
  if (!slug) return;
  showToast('正在切换示范工厂工作台…', 'default', 1800);
  try {
    await StudioApi.demoSwitch(slug);
    appState.justRegistered = false;
    await enterStudio();
    showToast(`已切换至「${appState.tenant?.name || slug}」`, 'success');
  } catch (err) {
    showToast(err.message || '演示切换失败', 'error');
  }
}

// =====================================================================
// 2. 顶部 / 侧边栏 / 4 块极简首页总览渲染
// =====================================================================
function syncTenantChrome() {
  const t = appState.tenant;
  if (!t) return;

  applyThemeToDocument(t.themeConfig);

  const previewHref = `/s/${encodeURIComponent(t.slug)}`;
  const typeLabel = TENANT_TYPE_LABELS[t.tenantType] || '家具商家';
  const firstChar = String(t.name || '家').slice(0, 1);

  if ($('#side-tenant-logo')) $('#side-tenant-logo').textContent = firstChar;
  // 按 RBAC 权限收敛工作台入口（导购 hide 敏感管理动作；切回 owner 时恢复）
  const perms = appState.permissions || {};
  const canEditSettings = perms['settings.brand'] !== false && appState.role !== 'guide';
  $$('[data-tab="settings"]').forEach((btn) => { btn.hidden = !canEditSettings; });
  const voiceEl = $('#voice-admin-bar');
  if (voiceEl) voiceEl.hidden = appState.role === 'guide';

  const roleBadgeLabel = appState.roleLabel || appState.role;
  if ($('#side-tenant-name')) $('#side-tenant-name').textContent = t.name;
  if ($('#side-tenant-meta')) $('#side-tenant-meta').textContent = `${typeLabel}${t.industryBelt ? ` · ${t.industryBelt}` : ''}`;
  if ($('#side-preview-link')) $('#side-preview-link').href = previewHref;
  if ($('#side-user-info')) $('#side-user-info').textContent = `${appState.user?.nickname || '老板'} · ${roleBadgeLabel}`;

  if ($('#top-tenant-name')) $('#top-tenant-name').textContent = t.name;
  if ($('#top-tenant-type')) $('#top-tenant-type').textContent = `${typeLabel} · ${roleBadgeLabel}`;
  if ($('#top-tenant-slug')) $('#top-tenant-slug').textContent = `${previewHref}${t.industryBelt ? ` · ${t.industryBelt}` : ''}`;
  if ($('#top-preview-link')) $('#top-preview-link').href = previewHref;

  // 高亮当前演示切换按钮
  $$('.sidebar-demo-btn').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.demoSlug === t.slug);
  });

  // 注册成功欢迎条
  const banner = $('#onboarding-banner');
  if (banner) {
    if (appState.justRegistered) {
      banner.hidden = false;
      banner.innerHTML = `
        <div>
          <strong>🎉 恭喜开通！您的专属独立展厅 <code>${escHtml(previewHref)}</code> 已上线</strong>
          <p>发给微信客户扫码即可聊天与实景试摆；接下来建议花 3 分钟打造您的品牌专属 AI 导购形象！</p>
        </div>
        <div class="onboarding-banner__actions">
          <a class="btn btn--accent btn--sm" href="${escHtml(previewHref)}" target="_blank" rel="noopener">👀 立即打开我的独立展厅</a>
          <button type="button" class="btn btn--outline btn--sm" id="banner-go-avatars" style="background:#FFF;color:var(--charcoal);">✨ 去 3 分钟造 AI 形象</button>
          <button type="button" class="btn btn--ghost btn--sm" id="banner-dismiss" style="color:rgba(255,255,255,0.72);">知道了</button>
        </div>
      `;
      banner.querySelector('#banner-go-avatars')?.addEventListener('click', () => {
        switchTab('avatars');
        avatarsTab?.openWizardModal();
      });
      banner.querySelector('#banner-dismiss')?.addEventListener('click', () => {
        appState.justRegistered = false;
        banner.hidden = true;
      });
    } else {
      banner.hidden = true;
    }
  }
}

function updateLeadBadges(newCount) {
  const n = Math.max(0, Number(newCount) || 0);
  [$('#side-badge-leads'), $('#tab-badge-leads')].forEach((el) => {
    if (!el) return;
    el.hidden = n === 0;
    el.textContent = n > 99 ? '99+' : String(n);
  });
}

function renderOverviewKpis() {
  const el = $('#overview-kpis');
  if (!el) return;

  const dash = appState.dashboard || {};
  const m = dash.metrics || dash;
  const c = appState.counts;

  const todayLeads = m.todayLeadsCount ?? m.leadsToday ?? c.leadsToday ?? c.leadsTotal;
  const totalLeads = m.totalLeadsCount ?? c.leadsTotal;
  const newLeads = c.leadsNew;
  const tryonCount = m.totalTryons ?? m.tryonCount ?? c.tryonTotal ?? 0;
  const hitRateRaw = m.cacheHitRate ?? m.tryonCacheHitRate ?? c.tryonCacheHitRate ?? 0;
  const hitRatePct = hitRateRaw > 1 ? Math.round(hitRateRaw) : Math.round(hitRateRaw * 100);
  const onSaleCount = m.onSaleProductsCount ?? m.productsOnSaleCount ?? c.productsOnSale;
  const totalProducts = c.productsTotal || onSaleCount;
  const activeAvatars = m.activeAvatarsCount ?? c.avatarsActive;
  const sub = appState.subscription || dash.subscription || null;
  const quotaText = sub
    ? `额度 ${sub.quotaTryonUsed ?? sub.quota_tryon_used ?? 0}/${sub.quotaTryonTotal ?? sub.quota_tryon_total ?? 50}`
    : `缓存命中率 ${hitRatePct}%`;

  el.innerHTML = `
    <div class="kpi-card" data-kpi-tab="leads">
      <div class="kpi-card__label">今日高意向线索</div>
      <div class="kpi-card__val">${todayLeads}</div>
      <div class="kpi-card__sub">${newLeads > 0 ? `🔥 ${newLeads} 条新线索待跟进` : `累计 ${totalLeads} 条商机`}</div>
    </div>
    <div class="kpi-card" data-kpi-tab="network">
      <div class="kpi-card__label">AI 客厅试摆 / 缓存命中</div>
      <div class="kpi-card__val">${tryonCount}</div>
      <div class="kpi-card__sub">命中率 ${hitRatePct}% · ${escHtml(quotaText)}</div>
    </div>
    <div class="kpi-card" data-kpi-tab="products">
      <div class="kpi-card__label">展厅在售商品</div>
      <div class="kpi-card__val">${onSaleCount}</div>
      <div class="kpi-card__sub">共 ${totalProducts} 款 · 点此极速上新 →</div>
    </div>
    <div class="kpi-card" data-kpi-tab="avatars">
      <div class="kpi-card__label">在线 AI 数字员工</div>
      <div class="kpi-card__val">${activeAvatars}</div>
      <div class="kpi-card__sub">一厂多岗 · 3 分钟造新形象 →</div>
    </div>
  `;

  el.querySelectorAll('[data-kpi-tab]').forEach((card) => {
    card.addEventListener('click', () => switchTab(card.dataset.kpiTab));
  });

  renderRoiStrip();
}

function renderRoiStrip() {
  const strip = $('#studio-roi-strip');
  if (!strip) return;
  if (appState.role === 'guide' || !appState.roi) {
    strip.hidden = true;
    return;
  }
  const f = appState.roi.funnel || {};
  const fin = appState.roi.financials || {};
  strip.hidden = false;
  strip.innerHTML = `
    <div style="display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;">
      <div style="display:flex;align-items:center;gap:14px;flex-wrap:wrap;font-size:12.5px;">
        <strong>📈 商业转化漏斗</strong>
        <span>试摆 <b>${f.tryons || 0}</b> → 线索 <b>${f.leads || 0}</b> → 报价 <b>${f.quotes || 0}</b> → 到店核销 <b>${f.redeemedQuotes || 0}</b> → 成交 <b>${f.orders || 0}</b></span>
        <span style="color:#6c6963;">单线索 AI 成本 <b>¥${Number(fin.cplYuan || 0).toFixed(4)}</b> · 缓存已省 <b>¥${Number(fin.savedByCacheYuan || 0).toFixed(4)}</b></span>
      </div>
      <form id="studio-coupon-form" style="display:flex;gap:6px;align-items:center;">
        <input id="studio-coupon-input" type="text" placeholder="核销券码如 YX-AB12CD" style="height:32px;padding:0 8px;border:1px solid #d5cfc5;border-radius:6px;font-size:12px;width:155px;" />
        <button type="submit" class="btn btn--primary btn--sm" style="height:32px;">核销</button>
      </form>
    </div>
  `;
  const form = strip.querySelector('#studio-coupon-form');
  form?.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const code = (strip.querySelector('#studio-coupon-input')?.value || '').trim().toUpperCase();
    if (!code) { showToast('请输入到店核销券码', 'error'); return; }
    try {
      await StudioApi.redeemQuoteCoupon(code, code);
      showToast(`券码 ${code} 核销成功`, 'success');
      await refreshDashboardMetrics();
    } catch (err) {
      showToast(err.message || '核销失败', 'error');
    }
  });
}

// =====================================================================
// 3. 5 Tab 视图切换与模块初始化
// =====================================================================
function initModulesOnce() {
  if (leadsTab) return;

  leadsTab = createLeadsTab({
    mountEl: $('#leads-mount'),
    getContext,
    onLeadsUpdated: (leads) => {
      const todayKey = new Date().toISOString().slice(0, 10);
      appState.counts.leadsTotal = leads.length;
      appState.counts.leadsNew = leads.filter((l) => l.status === 'new').length;
      appState.counts.leadsToday = leads.filter((l) => String(l.createdAt || '').startsWith(todayKey)).length;
      updateLeadBadges(appState.counts.leadsNew);
      renderOverviewKpis();
    },
  });

  productsTab = createProductsTab({
    mountEl: $('#products-mount'),
    getContext,
    onProductsUpdated: (products) => {
      appState.counts.productsTotal = products.length;
      appState.counts.productsOnSale = products.filter((p) => p.status === 'on_sale').length;
      renderOverviewKpis();
    },
    onGoNetwork: () => switchTab('network'),
  });

  avatarsTab = createAvatarsTab({
    mountEl: $('#avatars-mount'),
    getContext,
    onAvatarsUpdated: (avatars) => {
      appState.counts.avatarsTotal = avatars.length;
      appState.counts.avatarsActive = avatars.filter((a) => a.status === 'active').length;
      renderOverviewKpis();
    },
  });

  networkTab = createNetworkTab({
    mountEl: $('#network-mount'),
    getContext,
    onNetworkChanged: () => {
      refreshDashboardMetrics();
    },
  });

  settingsTab = createSettingsTab({
    mountEl: $('#settings-mount'),
    getContext,
    onTenantUpdated: (tenant) => {
      appState.tenant = tenant;
      syncTenantChrome();
    },
  });

  voiceBar = createVoiceAdminBar({
    mountEl: $('#voice-admin-bar'),
    getContext,
    onMutated: async () => {
      await refreshAllActiveData();
    },
  });

  // 绑定侧边栏与底部 5 Tab 导航
  $$('[data-tab]').forEach((btn) => {
    btn.addEventListener('click', () => switchTab(btn.dataset.tab));
  });

  // 退出登录
  const handleLogout = async () => {
    voiceBar?.clearUndoToast();
    await StudioApi.logout();
    showAuthShell();
    showToast('已安全退出商家工作台');
  };
  $('#side-logout-btn')?.addEventListener('click', handleLogout);
  $('#top-logout-btn')?.addEventListener('click', handleLogout);
}

async function switchTab(tabName) {
  const valid = ['leads', 'products', 'avatars', 'network', 'settings'].includes(tabName) ? tabName : 'leads';
  appState.activeTab = valid;

  $$('[data-tab]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.tab === valid);
  });

  $$('.tab-view').forEach((sec) => {
    const isMatch = sec.dataset.view === valid;
    sec.hidden = !isMatch;
    sec.classList.toggle('active', isMatch);
  });

  // 切换 Tab 时按需拉取最新数据
  if (valid === 'leads') await leadsTab?.refresh();
  else if (valid === 'products') await productsTab?.refresh();
  else if (valid === 'avatars') await avatarsTab?.refresh();
  else if (valid === 'network') await networkTab?.refresh();
  else if (valid === 'settings') await settingsTab?.refresh();
}

async function refreshDashboardMetrics() {
  const dash = await StudioApi.getDashboard();
  if (dash) {
    appState.dashboard = dash;
    if (dash.subscription) appState.subscription = dash.subscription;
  }
  if (appState.role !== 'guide') {
    appState.roi = await StudioApi.getRoi().catch(() => null);
  } else {
    appState.roi = null;
  }
  renderOverviewKpis();
}

async function refreshAllActiveData() {
  try {
    const me = await StudioApi.getMe();
    if (me.tenant) {
      appState.tenant = me.tenant;
      appState.subscription = me.subscription || appState.subscription;
      syncTenantChrome();
    }
  } catch {
    // ignore
  }
  await Promise.allSettled([
    refreshDashboardMetrics(),
    leadsTab?.refresh(),
    productsTab?.refresh(),
    avatarsTab?.refresh(),
    appState.activeTab === 'network' ? networkTab?.refresh() : Promise.resolve(),
    appState.activeTab === 'settings' ? settingsTab?.refresh() : Promise.resolve(),
  ]);
  voiceBar?.render();
}

function showAuthShell() {
  $('#boot-screen').hidden = true;
  $('#studio-shell').hidden = true;
  $('#auth-shell').hidden = false;
  appState.user = null;
  appState.tenant = null;
}

async function enterStudio() {
  initModulesOnce();
  const me = await StudioApi.getMe();
  appState.user = me.user;
  appState.tenant = me.tenant;
  appState.role = me.role;
  appState.subscription = me.subscription;
  appState.dashboard = me.stats || null;

  const permInfo = await StudioApi.getPermissions().catch(() => null);
  if (permInfo) {
    appState.roleLabel = permInfo.roleLabel || appState.role;
    appState.permissions = permInfo.permissions || {};
  } else {
    appState.roleLabel = appState.role;
    appState.permissions = {};
  }

  $('#boot-screen').hidden = true;
  $('#auth-shell').hidden = true;
  $('#studio-shell').hidden = false;

  syncTenantChrome();
  networkTab?.resetViewModeForTenant();
  voiceBar?.render();

  const urlTab = new URLSearchParams(window.location.search).get('tab');
  const startTab = ['leads', 'products', 'avatars', 'network', 'settings'].includes(urlTab) ? urlTab : appState.activeTab;

  // 并行加载首页关键数据（总览 + 雷达 + 商品数 + 形象数）
  await Promise.allSettled([
    refreshDashboardMetrics(),
    leadsTab.refresh(),
    productsTab.refresh(),
    avatarsTab.refresh(),
  ]);

  if (startTab !== 'leads') {
    await switchTab(startTab);
  } else {
    renderOverviewKpis();
  }
}

// =====================================================================
// 4. 启动入口
// =====================================================================
async function boot() {
  setUnauthorizedHandler(() => {
    showAuthShell();
  });

  initAuthShellEvents();

  const params = new URLSearchParams(window.location.search);
  const demoSlug = params.get('demo');
  if (demoSlug) {
    try {
      await StudioApi.demoSwitch(demoSlug);
      await enterStudio();
      return;
    } catch {
      // fallback to normal check
    }
  }

  try {
    await enterStudio();
  } catch {
    showAuthShell();
  }
}

boot();
