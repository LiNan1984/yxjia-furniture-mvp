/**
 * 公域找厂广场前端主控模块 (/mall)
 * 严格与各厂私域独立展厅 (/s/:slug) 物理隔离
 * 对齐接口契约：
 * - GET  /api/mall/factories?belt=&type=&q=
 * - POST /api/mall/match
 */

const STYLE_TRACK_LABELS = {
  friendly: '暖绘本陪伴',
  mascot: '品牌吉祥物',
  editorial_portrait: '高定主理人肖像',
  kinfolk_minimal: '杂志极简顾问',
  craft_seal: '东方器物印章',
};

const TENANT_TYPE_LABELS = {
  factory: '认证源头工厂',
  retailer: '认证实体体验店',
  hybrid: '认证厂店一体',
};

const CATEGORY_LABELS = {
  sofa: '沙发',
  bed: '实木床',
  table: '餐桌',
  whole_home: '全屋',
};

const state = {
  allFactories: [],
  factories: [],
  filters: {
    belt: '',
    type: '',
    q: '',
  },
  matcher: {
    budget: '5千-1万',
    category: 'sofa',
    style: '意式极简',
    city: '',
  },
  searchTimer: null,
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

function pickFirstDefined(obj, keys, fallback = undefined) {
  if (!obj || typeof obj !== 'object') return fallback;
  for (const key of keys) {
    if (obj[key] !== undefined && obj[key] !== null && obj[key] !== '') return obj[key];
  }
  return fallback;
}

function safeJsonParse(val, fallback = null) {
  if (val === null || val === undefined) return fallback;
  if (typeof val !== 'string') return val;
  try {
    return JSON.parse(val);
  } catch {
    return fallback;
  }
}

function sanitizeColor(hex, fallback) {
  const s = String(hex || '').trim();
  return /^#[0-9a-fA-F]{3,8}$/.test(s) ? s : fallback;
}

function showMallToast(message) {
  const stack = $('#mall-toast-stack');
  if (!stack) return;
  const el = document.createElement('div');
  el.className = 'mall-toast';
  el.textContent = message;
  stack.appendChild(el);
  setTimeout(() => {
    el.style.opacity = '0';
    el.style.transition = 'opacity 0.25s';
    setTimeout(() => el.remove(), 260);
  }, 2800);
}

/* ==================== 数据归一化 ==================== */

function normalizeFactory(raw) {
  if (!raw || typeof raw !== 'object') return null;

  const avatarObj = raw.defaultAvatar
    || raw.primaryAvatar
    || raw.avatar
    || raw.ip
    || (Array.isArray(raw.avatars) ? raw.avatars[0] : null)
    || {};

  const themeObj = safeJsonParse(raw.theme || raw.themeConfig || raw.theme_config_json, {}) || {};

  const slug = String(pickFirstDefined(raw, ['slug', 'tenantSlug', 'tenant_slug'], ''));
  const name = String(pickFirstDefined(raw, ['name', 'tenantName', 'tenant_name'], '认证家具商家'));
  const tenantType = String(pickFirstDefined(raw, ['tenantType', 'tenant_type', 'type'], 'factory'));
  const industryBelt = String(pickFirstDefined(raw, ['industryBelt', 'industry_belt', 'belt'], ''));
  const city = String(pickFirstDefined(raw, ['city'], ''));
  const slogan = String(pickFirstDefined(raw, ['slogan', 'tagline', 'description'], ''));
  const verifyStatus = String(pickFirstDefined(raw, ['verifyStatus', 'verify_status'], 'verified'));

  const avatarName = String(
    pickFirstDefined(avatarObj, ['name', 'avatarName'])
      || pickFirstDefined(raw, ['avatarName', 'avatar_name', 'ipName', 'ip_name'], 'AI 导购')
  );
  const avatarRole = String(
    pickFirstDefined(avatarObj, ['roleTitle', 'role_title', 'title'])
      || pickFirstDefined(raw, ['avatarRoleTitle', 'avatar_role_title', 'ipRoleTitle', 'roleTitle'], '专属空间导购顾问')
  );
  const avatarUrl = String(
    pickFirstDefined(avatarObj, ['avatarThumbUrl', 'avatar_thumb_url', 'portraitUrl', 'portrait_url', 'url', 'image'])
      || pickFirstDefined(raw, ['avatarThumbUrl', 'avatar_thumb_url', 'portraitUrl', 'portrait_url', 'avatarUrl', 'avatar_url'], '')
  );
  const styleTrack = String(
    pickFirstDefined(avatarObj, ['styleTrack', 'style_track'])
      || pickFirstDefined(raw, ['avatarStyleTrack', 'styleTrack', 'style_track'], '')
  );
  const greetingText = String(
    pickFirstDefined(avatarObj, ['greetingText', 'greeting_text'])
      || pickFirstDefined(raw, ['greetingText', 'greeting_text'], '')
  );

  const productCount = Number(
    pickFirstDefined(raw, ['productCount', 'product_count', 'onSaleCount', 'skuCount'], 0)
  ) || 0;
  const avatarCount = Number(
    pickFirstDefined(raw, ['avatarCount', 'avatar_count'], Array.isArray(raw.avatars) ? raw.avatars.length : 1)
  ) || 1;

  const rawTags = raw.tags || raw.styleTags || raw.categories || raw.highlights || [];
  const tags = Array.isArray(rawTags)
    ? rawTags.map((t) => String(t)).filter(Boolean).slice(0, 4)
    : [];

  return {
    id: String(raw.id || raw.tenantId || slug),
    slug,
    name,
    tenantType,
    industryBelt,
    city,
    slogan,
    verifyStatus,
    productCount,
    avatarCount,
    tags,
    accentColor: sanitizeColor(themeObj.brandAccent || themeObj.brandInk || raw.brandAccent, '#C9712B'),
    softBg: sanitizeColor(themeObj.brandSoft || raw.brandSoft, '#F7F4EF'),
    avatar: {
      name: avatarName,
      roleTitle: avatarRole,
      url: avatarUrl,
      styleTrack,
      greetingText,
    },
  };
}

function normalizeMatchItem(raw, index, directoryMap) {
  const baseTenant = raw.factory || raw.tenant || raw;
  const normalized = normalizeFactory(baseTenant);
  if (!normalized) return null;

  // 若匹配接口仅返回精简字段，自动从已加载名录中补全头像/口号/款数
  const cached = directoryMap.get(normalized.slug) || directoryMap.get(normalized.id);
  const merged = cached
    ? {
        ...cached,
        ...normalized,
        slogan: normalized.slogan || cached.slogan,
        industryBelt: normalized.industryBelt || cached.industryBelt,
        city: normalized.city || cached.city,
        productCount: normalized.productCount || cached.productCount,
        avatar: {
          name: normalized.avatar.name !== 'AI 导购' ? normalized.avatar.name : cached.avatar.name,
          roleTitle: normalized.avatar.roleTitle !== '专属空间导购顾问' ? normalized.avatar.roleTitle : cached.avatar.roleTitle,
          url: normalized.avatar.url || cached.avatar.url,
          styleTrack: normalized.avatar.styleTrack || cached.avatar.styleTrack,
          greetingText: normalized.avatar.greetingText || cached.avatar.greetingText,
        },
      }
    : normalized;

  const rawReasons = raw.reasons || raw.matchReasons || raw.match_reasons;
  let reasonText = '';
  if (Array.isArray(rawReasons) && rawReasons.length > 0) {
    reasonText = rawReasons.map((r) => String(r)).filter(Boolean).join('；');
  } else {
    reasonText = String(
      pickFirstDefined(raw, ['reason', 'matchReason', 'match_reason', 'explanation', 'summary'], '')
    );
  }
  if (!reasonText) {
    reasonText = `高度契合您的「${state.matcher.style} · ${CATEGORY_LABELS[state.matcher.category] || state.matcher.category}」需求，可进厂直接实景 AI 试摆对比。`;
  }

  const rawScore = pickFirstDefined(raw, ['matchScore', 'match_score', 'score'], null);
  let scoreLabel = '';
  if (rawScore !== null && Number.isFinite(Number(rawScore))) {
    const n = Number(rawScore);
    const pct = n <= 1 ? Math.round(n * 100) : Math.min(99, Math.round(n));
    scoreLabel = `匹配度 ${pct}%`;
  }

  return {
    rank: index + 1,
    factory: merged,
    reasonText,
    scoreLabel,
  };
}

/* ==================== 共享组件片段 ==================== */

function renderAvatarBoxHtml(avatar) {
  const initial = escapeHtml((avatar.name || '导').slice(0, 1));
  if (avatar.url) {
    return `
      <div class="ip-showcase__avatar">
        <img src="${escapeHtml(avatar.url)}" alt="${escapeHtml(avatar.name)} 头像" loading="lazy" data-fallback-initial="${initial}" />
      </div>
    `;
  }
  return `
    <div class="ip-showcase__avatar">
      <div class="ip-showcase__fallback">${initial}</div>
    </div>
  `;
}

function attachAvatarImageFallbacks(container) {
  container.querySelectorAll('img[data-fallback-initial]').forEach((img) => {
    img.addEventListener('error', () => {
      const parent = img.parentElement;
      if (!parent) return;
      const initial = img.dataset.fallbackInitial || '导';
      parent.innerHTML = `<div class="ip-showcase__fallback">${escapeHtml(initial)}</div>`;
    }, { once: true });
  });
}

function buildShowroomHref(slug) {
  return `/s/${encodeURIComponent(slug || 'yinxing')}?from=mall`;
}

/* ==================== 视图渲染 ==================== */

function updateHeroStats(list) {
  const factories = Array.isArray(list) ? list : [];
  const belts = new Set(factories.map((f) => f.industryBelt).filter(Boolean));
  const totalProducts = factories.reduce((sum, f) => sum + (f.productCount || 0), 0);

  $('#stat-factory-count').textContent = `${factories.length} 家`;
  $('#stat-belt-count').textContent = `${Math.max(belts.size, 1)} 大`;
  $('#stat-product-count').textContent = `${totalProducts}+ 款`;
}

function renderFactoriesGrid(list) {
  const grid = $('#factories-grid');
  $('#factory-result-count').textContent = String(list.length);

  if (!list.length) {
    grid.innerHTML = `
      <div class="grid-placeholder">
        <div>当前筛选条件下暂未找到匹配的认证工厂或体验店</div>
        <button type="button" class="btn-mall btn-mall--ghost btn-mall--sm" id="reset-dir-filters">
          查看全部已认证商家
        </button>
      </div>
    `;
    $('#reset-dir-filters')?.addEventListener('click', resetDirectoryFilters);
    return;
  }

  grid.innerHTML = list.map((f) => {
    const typeLabel = TENANT_TYPE_LABELS[f.tenantType] || '认证家具商家';
    const trackLabel = STYLE_TRACK_LABELS[f.avatar.styleTrack] || '品牌专属 IP';
    const locParts = [f.industryBelt, f.city].filter(Boolean);
    const locationText = locParts.length ? locParts.join(' · ') : '全国直供';
    const extraAvatarTag = f.avatarCount > 1 ? `<span class="factory-tag">多岗 IP ×${f.avatarCount}</span>` : '';
    const tagsHtml = [
      ...f.tags.map((t) => `<span class="factory-tag">${escapeHtml(t)}</span>`),
      extraAvatarTag,
    ].join('');

    return `
      <article class="factory-card" data-factory-slug="${escapeHtml(f.slug)}" style="--card-accent:${escapeHtml(f.accentColor)};--card-soft:${escapeHtml(f.softBg)}">
        <div class="factory-card__band"></div>
        <div class="factory-card__body">
          <div class="factory-card__badges">
            <span class="verified-badge">
              <svg class="ico"><use href="#m-verified"/></svg>
              <span>${escapeHtml(typeLabel)}</span>
            </span>
            <span class="sku-pill">在售 ${f.productCount} 款</span>
          </div>

          <div class="factory-card__head">
            <h3>${escapeHtml(f.name)}</h3>
            <div class="factory-card__loc">
              <svg class="ico"><use href="#m-pin"/></svg>
              <span>${escapeHtml(locationText)}</span>
            </div>
          </div>

          <p class="factory-card__slogan">${escapeHtml(f.slogan || '支持上传自家客厅卧室实景照，一键 AI 试摆对比尺寸与质感')}</p>

          <!-- 千厂千面专属 AI 导购 IP 展示块 -->
          <div class="ip-showcase">
            ${renderAvatarBoxHtml(f.avatar)}
            <div class="ip-showcase__info">
              <div class="ip-showcase__eyebrow">
                <span>专属 AI 导购</span>
                <span class="ip-track-tag">${escapeHtml(trackLabel)}</span>
              </div>
              <div class="ip-showcase__name">${escapeHtml(f.avatar.name)}</div>
              <div class="ip-showcase__role">${escapeHtml(f.avatar.roleTitle)}</div>
            </div>
          </div>

          ${tagsHtml ? `<div class="factory-tags">${tagsHtml}</div>` : ''}
        </div>

        <div class="factory-card__foot">
          <a href="${buildShowroomHref(f.slug)}" class="factory-cta">
            <span>✨ 进厂找 ${escapeHtml(f.avatar.name)} 试摆看货</span>
          </a>
        </div>
      </article>
    `;
  }).join('');

  attachAvatarImageFallbacks(grid);
}

function renderMatchResults(items, summaryText = '') {
  const section = $('#matcher-results-section');
  const grid = $('#matcher-results-grid');
  const summaryEl = $('#matcher-results-summary');

  const queryDesc = [
    `预算 ${state.matcher.budget}`,
    `品类 ${CATEGORY_LABELS[state.matcher.category] || state.matcher.category}`,
    `风格 ${state.matcher.style}`,
    state.matcher.city ? `城市 ${state.matcher.city}` : '',
  ].filter(Boolean).join(' · ');

  summaryEl.textContent = summaryText || `已基于「${queryDesc}」为您精选最对口的 ${items.length} 家认证工厂 / 体验店：`;

  if (!items.length) {
    grid.innerHTML = '<div class="grid-placeholder">暂未匹配到完全契合的工厂，您可直接浏览下方全国认证源头厂名录。</div>';
    section.hidden = false;
    return;
  }

  grid.innerHTML = items.slice(0, 3).map((item) => {
    const f = item.factory;
    const loc = [f.industryBelt, f.city].filter(Boolean).join(' · ') || '认证源头厂';
    return `
      <article class="match-card" data-match-slug="${escapeHtml(f.slug)}">
        <div class="match-card__top">
          <span class="rank-badge ${item.rank === 1 ? 'rank-badge--top1' : ''}">TOP ${item.rank} 优选匹配</span>
          ${item.scoreLabel ? `<span class="score-pill">${escapeHtml(item.scoreLabel)}</span>` : ''}
        </div>

        <div>
          <h3 class="match-card__title">${escapeHtml(f.name)}</h3>
          <div class="match-card__loc">
            <svg class="ico"><use href="#m-pin"/></svg>
            <span>${escapeHtml(loc)} · 在售 ${f.productCount} 款</span>
          </div>
        </div>

        <div class="ip-showcase">
          ${renderAvatarBoxHtml(f.avatar)}
          <div class="ip-showcase__info">
            <div class="ip-showcase__eyebrow"><span>本厂专属 AI 导购</span></div>
            <div class="ip-showcase__name">${escapeHtml(f.avatar.name)}</div>
            <div class="ip-showcase__role">${escapeHtml(f.avatar.roleTitle)}</div>
          </div>
        </div>

        <div class="match-reason-box">
          <strong>匹配理由：</strong>${escapeHtml(item.reasonText)}
        </div>

        <a href="${buildShowroomHref(f.slug)}" class="factory-cta">
          <span>✨ 进厂找 ${escapeHtml(f.avatar.name)} 试摆看货</span>
        </a>
      </article>
    `;
  }).join('');

  attachAvatarImageFallbacks(grid);
  section.hidden = false;
  section.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

/* ==================== API 调用 ==================== */

async function fetchFactories({ updateGlobalStats = false } = {}) {
  const grid = $('#factories-grid');
  grid.innerHTML = '<div class="grid-placeholder">正在检索认证源头家具厂与专属 AI 导购…</div>';

  const params = new URLSearchParams();
  if (state.filters.belt) params.set('belt', state.filters.belt);
  if (state.filters.type) params.set('type', state.filters.type);
  if (state.filters.q.trim()) params.set('q', state.filters.q.trim());

  const queryStr = params.toString();
  const url = queryStr ? `/api/mall/factories?${queryStr}` : '/api/mall/factories';

  try {
    const resp = await fetch(url, { headers: { Accept: 'application/json' } });
    const data = await resp.json();
    if (!resp.ok) {
      throw new Error(data.error || data.message || `加载失败 (HTTP ${resp.status})`);
    }

    const body = (data && data.success === true && data.data && typeof data.data === 'object') ? data.data : data;
    const rawList = Array.isArray(body)
      ? body
      : (body.factories || body.tenants || body.items || []);
    const list = rawList.map(normalizeFactory).filter(Boolean);

    state.factories = list;
    if (updateGlobalStats || (!state.filters.belt && !state.filters.type && !state.filters.q.trim())) {
      state.allFactories = list;
      updateHeroStats(list);
    }

    renderFactoriesGrid(list);
  } catch (err) {
    grid.innerHTML = `
      <div class="grid-placeholder">
        <div>加载公域找厂名录失败：${escapeHtml(err.message || '请稍后重试')}</div>
        <button type="button" class="btn-mall btn-mall--ghost btn-mall--sm" id="retry-load-factories">重新加载</button>
      </div>
    `;
    $('#retry-load-factories')?.addEventListener('click', () => fetchFactories({ updateGlobalStats }));
  }
}

async function submitAiFactoryMatch(ev) {
  ev.preventDefault();
  const btn = $('#matcher-submit-btn');
  state.matcher.city = ($('#matcher-city-input')?.value || '').trim();

  btn.disabled = true;
  const origHtml = btn.innerHTML;
  btn.innerHTML = '<span>正在为您智能匹配对口认证工厂…</span>';

  try {
    const payload = {
      budget: state.matcher.budget,
      category: state.matcher.category,
      categoryLabel: CATEGORY_LABELS[state.matcher.category] || state.matcher.category,
      style: state.matcher.style,
      city: state.matcher.city,
    };

    const resp = await fetch('/api/mall/match', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify(payload),
    });
    const data = await resp.json();
    if (!resp.ok) {
      throw new Error(data.error || data.message || `匹配失败 (HTTP ${resp.status})`);
    }

    const body = (data && data.success === true && data.data && typeof data.data === 'object') ? data.data : data;
    const rawMatches = Array.isArray(body)
      ? body
      : (body.matches || body.recommendations || body.factories || body.items || []);

    const directoryMap = new Map();
    for (const f of [...state.allFactories, ...state.factories]) {
      if (f.slug) directoryMap.set(f.slug, f);
      if (f.id) directoryMap.set(f.id, f);
    }

    const items = rawMatches
      .map((m, idx) => normalizeMatchItem(m, idx, directoryMap))
      .filter(Boolean)
      .slice(0, 3);

    const summary = data.summary || data.message || '';
    renderMatchResults(items, summary);
    showMallToast(`已为您精准匹配 ${items.length} 家认证源头厂 / 体验店`);
  } catch (err) {
    showMallToast(err.message || 'AI 找厂匹配暂不可用，请直接筛选下方名录');
  } finally {
    btn.disabled = false;
    btn.innerHTML = origHtml;
  }
}

function resetDirectoryFilters() {
  state.filters.belt = '';
  state.filters.type = '';
  state.filters.q = '';

  const searchInput = $('#directory-search-input');
  if (searchInput) searchInput.value = '';

  $$('#belt-filter-tabs .belt-tab').forEach((btn) => {
    const active = btn.dataset.belt === '';
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-selected', String(active));
  });

  $$('#role-filter-group .role-btn').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.type === '');
  });

  fetchFactories();
}

/* ==================== 事件绑定 ==================== */

function bindEvents() {
  // AI 找厂匹配器芯片单选
  $$('#matcher-form .pill-group[data-field]').forEach((group) => {
    const field = group.dataset.field;
    group.addEventListener('click', (ev) => {
      const chip = ev.target.closest('.m-chip[data-value]');
      if (!chip) return;
      state.matcher[field] = chip.dataset.value || '';
      group.querySelectorAll('.m-chip').forEach((c) => c.classList.toggle('active', c === chip));
    });
  });

  // 热门城市快捷填入
  $$('.mini-city[data-city]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const city = btn.dataset.city || '';
      const input = $('#matcher-city-input');
      if (input) input.value = city;
      state.matcher.city = city;
    });
  });

  // AI 找厂匹配提交 & 收起
  $('#matcher-form')?.addEventListener('submit', submitAiFactoryMatch);
  $('#matcher-clear-btn')?.addEventListener('click', () => {
    $('#matcher-results-section').hidden = true;
  });

  // 产业带筛选条
  $('#belt-filter-tabs')?.addEventListener('click', (ev) => {
    const tab = ev.target.closest('.belt-tab');
    if (!tab) return;
    state.filters.belt = tab.dataset.belt || '';
    $$('#belt-filter-tabs .belt-tab').forEach((t) => {
      const active = t === tab;
      t.classList.toggle('active', active);
      t.setAttribute('aria-selected', String(active));
    });
    fetchFactories();
  });

  // 角色筛选
  $('#role-filter-group')?.addEventListener('click', (ev) => {
    const btn = ev.target.closest('.role-btn');
    if (!btn) return;
    state.filters.type = btn.dataset.type || '';
    $$('#role-filter-group .role-btn').forEach((b) => b.classList.toggle('active', b === btn));
    fetchFactories();
  });

  // 搜索表单与防抖输入
  $('#directory-search-form')?.addEventListener('submit', (ev) => {
    ev.preventDefault();
    clearTimeout(state.searchTimer);
    state.filters.q = ($('#directory-search-input')?.value || '').trim();
    fetchFactories();
  });

  $('#directory-search-input')?.addEventListener('input', (ev) => {
    clearTimeout(state.searchTimer);
    state.filters.q = (ev.target.value || '').trim();
    state.searchTimer = setTimeout(() => {
      fetchFactories();
    }, 280);
  });
}

function bootstrapMall() {
  bindEvents();
  fetchFactories({ updateGlobalStats: true });
}

bootstrapMall();
