// 阿杏 / 多租户独立展厅 App 壳：
// - /axing 路径保持既有 DOM / state key / API 100% 兼容
// - /s/:slug 路径自动加载租户 bootstrap（动态防丑 CSS 变量 + 专属品牌 IP + 私有存储命名空间 + 零跨店入口）
// - 统一管理长辈大字模式、全局异步试摆悬浮胶囊「边聊边等」、跨 view 状态与对话中枢。
import * as apiModule from './api.js';
import * as ui from './ui.js';
import { initComposer } from './chat-composer.js';
import { initChat } from './chat-core.js';

const { $, $$, el, toast, humanError, on, emit } = ui;
const tenantCtx = apiModule.getTenantContext();

// ---------------------------------------------------------------- 租户隔离 localStorage
const STATE_KEY = tenantCtx.isMultiTenant
  ? `tenant:${tenantCtx.tenantSlug}:state-v2`
  : 'axing-state-v1';
const ELDERLY_KEY = tenantCtx.isMultiTenant
  ? `tenant:${tenantCtx.tenantSlug}:elderly`
  : 'axing-elderly';

const defaultState = {
  productId: null,
  productName: null,
  productCategory: null,
  productPrice: null,
  productPriceFen: null,
  productSize: null,
  productImage: null,
  roomUrl: null,
  roomName: null,
  phone: '',
  lastTryonUrl: null,
  lastTryonMeta: null,
  pendingRoomFile: null,
  planItems: [],              // 多商品组合方案清单
  inspectProductId: null,     // 聊天/其他页点「看详情」时自动展开的商品 id
  hasShowroomPasscode: false, // 展厅是否启用私密新品馆口令
  passcodeUnlocked: false,    // 私密新品馆口令解锁状态
  leadUnlocked: false,        // L0 保密价留资解锁状态（与后端 bootstrap.leadUnlocked 对齐）
  isLeadUnlocked: false,      // 兼容旧字段别名
};

function loadState() {
  try { return { ...defaultState, ...(JSON.parse(localStorage.getItem(STATE_KEY)) || {}) }; }
  catch { return { ...defaultState }; }
}
const state = loadState();
function setState(patch) {
  Object.assign(state, patch);
  if (patch && 'isLeadUnlocked' in patch && !('leadUnlocked' in patch)) {
    state.leadUnlocked = Boolean(patch.isLeadUnlocked);
  } else if (patch && 'leadUnlocked' in patch && !('isLeadUnlocked' in patch)) {
    state.isLeadUnlocked = Boolean(patch.leadUnlocked);
  }
  try { localStorage.setItem(STATE_KEY, JSON.stringify(state)); } catch { /* 隐私模式 */ }
  emit('state:changed', state);
  return state;
}

// ---------------------------------------------------------------- 首次访问 / 回访标记（按租户隔离）
const VISIT_KEY = tenantCtx.isMultiTenant
  ? `tenant:${tenantCtx.tenantSlug}:visit-v1`
  : 'axing-visit-v1';
function recordVisit() {
  const nowIso = new Date().toISOString();
  try {
    const prev = JSON.parse(localStorage.getItem(VISIT_KEY) || 'null');
    const visitCount = prev && Number(prev.visitCount) > 0 ? Number(prev.visitCount) + 1 : 1;
    const info = {
      visitCount,
      firstVisit: visitCount === 1,
      firstVisitAt: (prev && prev.firstVisitAt) || nowIso,
      lastVisitAt: nowIso,
    };
    localStorage.setItem(VISIT_KEY, JSON.stringify(info));
    return info;
  } catch {
    return { visitCount: 1, firstVisit: true, firstVisitAt: nowIso, lastVisitAt: nowIso };
  }
}
const visitInfo = recordVisit();

// ---------------------------------------------------------------- 长辈大字模式
let elderlyMode = false;
try { elderlyMode = localStorage.getItem(ELDERLY_KEY) === '1'; } catch { /* ignore */ }

function applyElderlyMode(enabled) {
  elderlyMode = Boolean(enabled);
  document.documentElement.classList.toggle('ax-elderly', elderlyMode);
  const btn = $('#elderlyToggle');
  if (btn) {
    btn.setAttribute('aria-pressed', elderlyMode ? 'true' : 'false');
    const sp = btn.querySelector('span');
    if (sp) sp.textContent = elderlyMode ? '标准' : '大字';
  }
  try { localStorage.setItem(ELDERLY_KEY, elderlyMode ? '1' : '0'); } catch { /* ignore */ }
  emit('elderly:changed', elderlyMode);
}

// ---------------------------------------------------------------- 动态品牌防丑主题与 IP 注入
function relativeLuminance(hex) {
  const clean = String(hex || '').trim().replace(/^#/, '');
  if (!/^[0-9a-fA-F]{6}$/.test(clean)) return 0.5;
  const ch = [0, 2, 4].map((i) => {
    const v = parseInt(clean.slice(i, i + 2), 16) / 255;
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * ch[0] + 0.7152 * ch[1] + 0.0722 * ch[2];
}

function normalizeBootstrap(raw = {}) {
  const t = raw.tenant || raw.store || {};
  const av = raw.avatar || raw.activeAvatar || {};
  const theme = raw.theme || t.themeConfig || t.theme_config || {};
  const cssVars = theme.cssVars || theme.css_vars || raw.cssVars || {};
  const privacy = raw.privacyConfig || t.privacyConfig || t.privacy_config || {};
  const pricingPolicy = raw.pricingPolicy || t.pricingPolicy || t.pricing_policy || { mode: 'public_retail' };
  const watermark = raw.watermark || {
    enabled: Boolean(privacy.watermarkEnabled || privacy.watermark_enabled),
    tenantName: t.name || '',
  };
  const fabricPalette = raw.fabricPalette || t.fabricPalette || t.fabric_palette || [];

  const tenantName = t.name || raw.tenantName || '品牌家居展厅';
  const shortName = tenantName.replace(/(体验店|工厂|家居展厅|有限公司)$/g, '') || tenantName;
  const avatarName = av.name || '导购顾问';
  const roleTitle = av.roleTitle || av.role_title || `${shortName} · AI 家居导购顾问`;
  const styleTrack = av.styleTrack || av.style_track || 'friendly';
  const deCuteMode = ['editorial_portrait', 'kinfolk_minimal', 'craft_seal'].includes(styleTrack);
  const hasShowroomPasscode = Boolean(
    privacy.hasShowroomPasscode
    ?? privacy.showroomPasscodeEnabled
    ?? privacy.hasLockedShowroom
    ?? privacy.showroomPasscode
    ?? raw.hasShowroomPasscode
    ?? raw.hasLockedShowroom
    ?? raw.has_locked_showroom,
  );
  const leadUnlocked = Boolean(
    raw.leadUnlocked
    ?? pricingPolicy.isLeadUnlocked
    ?? pricingPolicy.leadUnlocked,
  );
  const passcodeUnlocked = Boolean(
    raw.passcodeUnlocked
    ?? privacy.passcodeUnlocked,
  );
  const portraitUrl = av.portraitUrl || av.portrait_url || '/axing/images/axing-hero.jpg';
  const avatarThumbUrl = av.avatarThumbUrl || av.avatar_thumb_url || portraitUrl;
  const rawExpr = av.expressions || av.expressions_json || {};
  const expressions = typeof rawExpr === 'string'
    ? (() => { try { return JSON.parse(rawExpr); } catch { return {}; } })()
    : (rawExpr || {});
  const rawQuick = av.quickQuestions || av.quick_questions || [];
  const quickQuestions = Array.isArray(rawQuick) ? rawQuick.filter(Boolean) : [];
  const phone = t.contactPhone || t.contact_phone || t.phone || '';
  const address = t.address || '';
  const hours = t.businessHours || t.business_hours || t.hours || '9:00 – 20:00';
  const greetingText = av.greetingText || av.greeting_text
    || (deCuteMode
      ? `您好，我是${tenantName}的${avatarName}。发送一张您家客厅照片，我为您将意向家具实景落位预览。`
      : `你好呀！我是${tenantName}的${avatarName}，发张您家客厅照片，我马上帮您把喜欢的家具搬进去看看！`);
  const introText = av.introText || t.slogan
    || (deCuteMode
      ? `${tenantName}专属 AI 空间顾问。实景试摆、材质甄选与尺寸规划一站协同。`
      : '我是提前把家具搬到你家的 AI 助手。把家具先搬进你家看看，再决定要不要。');

  return {
    isMultiTenant: true,
    tenantId: t.id || raw.tenantId || '',
    tenantSlug: t.slug || tenantCtx.tenantSlug,
    tenantType: t.tenantType || t.tenant_type || 'retailer',
    tenantName,
    shortName,
    slogan: t.slogan || '',
    phone,
    wechat: t.contactWechat || t.contact_wechat || '',
    address,
    shortAddress: address ? `${tenantName} · ${address}` : tenantName,
    hours,
    theme,
    cssVars,
    watermark,
    pricingPolicy: { ...pricingPolicy, isLeadUnlocked: leadUnlocked, leadUnlocked },
    privacyConfig: { ...privacy, hasShowroomPasscode },
    fabricPalette: Array.isArray(fabricPalette) ? fabricPalette : [],
    styleTrack,
    deCuteMode,
    hasShowroomPasscode,
    hasLockedShowroom: hasShowroomPasscode,
    passcodeUnlocked,
    leadUnlocked,
    user: raw.user || null,
    tryonEnabled: privacy.tryonEnabled !== false,
    avatars: Array.isArray(raw.avatars) ? raw.avatars : [],
    avatar: {
      id: av.id || '',
      name: avatarName,
      roleTitle,
      roleType: av.roleType || av.role_type || 'retail_guide',
      styleTrack,
      deCuteMode,
      portraitUrl,
      avatarThumbUrl,
      greetingText,
      introText,
      quickQuestions,
      expressions: {
        welcome: expressions.welcome || portraitUrl,
        thinking: expressions.thinking || expressions.swatch || avatarThumbUrl,
        recommend: expressions.recommend || expressions.swatch || portraitUrl,
        tryon: expressions.tryon || expressions.trying_on || expressions.floorplan || portraitUrl,
        trying_on: expressions.trying_on || expressions.tryon || expressions.floorplan || portraitUrl,
        celebrate: expressions.celebrate || expressions.verify || portraitUrl,
        apology: expressions.apology || expressions.handover || avatarThumbUrl,
      },
    },
  };
}

function applyBrandThemeAndChrome(brand) {
  const rootStyle = document.documentElement.style;
  const vars = brand.cssVars || {};
  const theme = brand.theme || {};
  const accent = theme.brandAccent || vars['--brand-accent'] || vars['--c-apricot'];
  const ink = theme.brandInk || vars['--brand-ink'] || vars['--c-apricot-ink'];
  const soft = theme.brandSoft || vars['--brand-soft'];
  const border = theme.brandBorder || vars['--brand-border'];
  const cream = theme.cream || vars['--cream'] || vars['--c-cream'];
  const stone = theme.stone || vars['--stone'];

  if (accent) {
    rootStyle.setProperty('--c-apricot', accent);
    rootStyle.setProperty('--c-brand-accent', accent);
    const btnText = relativeLuminance(accent) < 0.36 ? '#FFFFFF' : '#3D2912';
    rootStyle.setProperty('--c-apricot-btn-text', btnText);
  }
  if (ink) {
    rootStyle.setProperty('--c-apricot-deep', ink);
    rootStyle.setProperty('--c-apricot-ink', ink);
    rootStyle.setProperty('--c-brand-ink', ink);
  }
  if (soft) rootStyle.setProperty('--c-brand-soft', soft);
  if (border) rootStyle.setProperty('--c-brand-border', border);
  if (cream) {
    rootStyle.setProperty('--c-cream', cream);
    const metaTheme = document.querySelector('meta[name="theme-color"]');
    if (metaTheme) metaTheme.setAttribute('content', cream);
  }
  if (stone) rootStyle.setProperty('--c-stone', stone);

  ui.setBrandConfig(brand);
  ctx.brand = brand;

  const avName = (brand.avatar && brand.avatar.name) || '阿杏';
  document.title = `${avName} · ${brand.tenantName}`;
  const homeSec = document.getElementById('view-home');
  if (homeSec) homeSec.dataset.title = avName;
  if (!current || current === 'view-home') {
    const titleEl = $('#topTitle');
    if (titleEl) titleEl.textContent = avName;
  }

  const callEl = $('#topCall');
  const callTxt = $('#topCallText');
  if (callEl && callTxt) {
    if (brand.phone) {
      callEl.hidden = false;
      callEl.setAttribute('href', `tel:${brand.phone}`);
      callEl.setAttribute('aria-label', `打给店里 ${brand.phone}`);
      callTxt.textContent = `打给店里 ${brand.phone}`;
    } else {
      callEl.hidden = true;
    }
  }
  const addrEl = $('#topAddr');
  if (addrEl) {
    addrEl.textContent = brand.shortAddress || brand.tenantName;
  }
  const compInput = $('#composerInput');
  if (compInput) {
    compInput.setAttribute('aria-label', `跟${avName}说话`);
  }

  // 多租户模式下同步 bootstrap 透传的私密馆/留资解锁与去萌配置到 ctx.brand 与 ctx.state
  const statePatch = {
    hasShowroomPasscode: Boolean(brand.hasShowroomPasscode),
    leadUnlocked: Boolean(brand.leadUnlocked),
    isLeadUnlocked: Boolean(brand.leadUnlocked),
  };
  if (brand.passcodeUnlocked) {
    statePatch.passcodeUnlocked = true;
  }
  if (brand.user && brand.user.phone && !state.phone) {
    statePatch.phone = brand.user.phone;
  }
  setState(statePatch);

  emit('brand:updated', brand);
}

// ---------------------------------------------------------------- 全局异步试摆追踪器 & 悬浮胶囊
function createTryonTracker() {
  let active = null; // { jobId, es, pollTimer, productName, productPrice, productSize, roomUrl, status, minimized, result }
  const capsule = $('#tryonCapsule');
  const capBtn = $('#tryonCapsuleBtn');
  const capText = $('#tryonCapsuleText');
  const capCta = $('#tryonCapsuleCta');

  function updateCapsule(visible, text, cta, done = false) {
    if (!capsule) return;
    capsule.hidden = !visible;
    capsule.classList.toggle('is-done', Boolean(done));
    if (capText && text != null) capText.textContent = text;
    if (capCta && cta != null) capCta.textContent = cta;
  }

  function stopConnections(entry) {
    if (!entry) return;
    if (entry.es) { try { entry.es.close(); } catch { /* ignore */ } entry.es = null; }
    if (entry.pollTimer) { clearInterval(entry.pollTimer); entry.pollTimer = null; }
  }

  if (capBtn) {
    capBtn.addEventListener('click', () => {
      if (active && active.status === 'completed') {
        updateCapsule(false);
      }
      go('view-tryon');
    });
  }

  function finishJob(entry, jobData) {
    if (!entry || entry.settled) return;
    entry.settled = true;
    entry.status = 'completed';
    entry.result = jobData;
    stopConnections(entry);

    const resUrl = jobData.resultImageUrl || jobData.result_image_url || jobData.compositionUrl || '';
    if (resUrl) {
      setState({
        lastTryonUrl: resUrl,
        lastTryonMeta: {
          jobId: entry.jobId,
          productId: entry.productId,
          productName: entry.productName,
          productPrice: entry.productPrice,
          productSize: entry.productSize,
          roomUrl: entry.roomUrl || jobData.roomUrl || state.roomUrl || '',
          resultImageUrl: resUrl,
          resultGrade: jobData.resultGrade || jobData.result_grade || 'real_ai',
          sizeCheckText: jobData.sizeCheckText || jobData.size_check_text || '',
          errorMessage: jobData.errorMessage || jobData.error_message || '',
          cacheHit: Boolean(jobData.cacheHit || jobData.cache_hit),
          latencyMs: jobData.latencyMs || jobData.latency_ms || 0,
        },
      });
    }

    emit('tryon:job:completed', { entry, job: jobData });
    if (typeof entry.onDone === 'function') entry.onDone(jobData);

    // 若顾客切走了（边聊边等），高亮悬浮胶囊并往对话流推一张带 IP 头像的试摆结果卡
    if (current !== 'view-tryon' || entry.minimized) {
      const deCute = Boolean(ctx.brand && (ctx.brand.deCuteMode || (ctx.brand.avatar && ctx.brand.avatar.deCuteMode)));
      updateCapsule(
        true,
        deCute
          ? `已为您生成「${entry.productName || '家具'}」客厅实景试摆效果`
          : `「${entry.productName || '家具'}」试摆好了！点此看卷帘对比`,
        '去查看',
        true,
      );
      toast(
        deCute
          ? `已为您生成「${entry.productName || '家具'}」客厅实景试摆效果`
          : `「${entry.productName || '家具'}」试摆完成啦！`,
      );
      if (ctx.chat && typeof ctx.chat.appendTryonResultCard === 'function' && resUrl) {
        ctx.chat.appendTryonResultCard({
          productId: entry.productId,
          productName: entry.productName,
          productPrice: entry.productPrice,
          productSize: entry.productSize,
          roomUrl: entry.roomUrl || jobData.roomUrl || state.roomUrl || '',
          resultUrl: resUrl,
          resultGrade: jobData.resultGrade || jobData.result_grade || 'real_ai',
          sizeCheckText: jobData.sizeCheckText || jobData.size_check_text || '',
        });
      }
    } else {
      updateCapsule(false);
    }
  }

  function failJob(entry, message) {
    if (!entry || entry.settled) return;
    entry.settled = true;
    entry.status = 'failed';
    stopConnections(entry);
    updateCapsule(false);
    emit('tryon:job:failed', { entry, message });
    if (typeof entry.onError === 'function') entry.onError(message);
  }

  function handleProgress(entry, data) {
    if (!entry || entry.settled || !data) return;
    const pct = Number(data.progressPct ?? data.progress_pct ?? entry.progressPct ?? 15);
    const stageText = data.stageText || data.stage_text || '正在为您摆进客厅…';
    entry.progressPct = pct;
    entry.stageText = stageText;
    if (data.status === 'completed' || data.resultImageUrl || data.result_image_url) {
      finishJob(entry, data);
      return;
    }
    if (data.status === 'failed') {
      failJob(entry, data.errorMessage || data.error_message || '试摆任务未能完成');
      return;
    }
    if (entry.minimized || current !== 'view-tryon') {
      updateCapsule(true, `试摆中 ${Math.min(99, Math.max(5, Math.round(pct)))}% · ${stageText}`, '查看', false);
    }
    emit('tryon:job:progress', { entry, data: { progressPct: pct, stageText, status: data.status || 'running' } });
    if (typeof entry.onProgress === 'function') {
      entry.onProgress({ progressPct: pct, stageText, status: data.status || 'running' });
    }
  }

  function startPolling(entry) {
    if (entry.pollTimer || entry.settled) return;
    const pollOnce = async () => {
      if (entry.settled) { stopConnections(entry); return; }
      try {
        const res = await apiModule.api.getTryonJob(entry.jobId);
        const job = (res && (res.job || res)) || null;
        if (job) handleProgress(entry, job);
      } catch {
        // 短暂网络抖动，继续下一次轮询
      }
    };
    entry.pollTimer = setInterval(pollOnce, 1800);
    pollOnce();
  }

  function track(opts = {}) {
    if (active) stopConnections(active);
    const entry = {
      jobId: opts.jobId,
      productId: opts.productId || state.productId,
      productName: opts.productName || state.productName || '意向家具',
      productPrice: opts.productPrice || state.productPrice || '',
      productSize: opts.productSize || state.productSize || '',
      roomUrl: opts.roomUrl || state.roomUrl || '',
      progressPct: opts.initialProgress || 10,
      stageText: opts.initialStage || '已进入试摆队列…',
      status: 'running',
      minimized: false,
      settled: false,
      es: null,
      pollTimer: null,
      onProgress: opts.onProgress,
      onDone: opts.onDone,
      onError: opts.onError,
      result: null,
    };
    active = entry;

    if (opts.immediateJob && (opts.immediateJob.status === 'completed' || opts.immediateJob.resultImageUrl)) {
      finishJob(entry, opts.immediateJob);
      return entry;
    }

    if (typeof window !== 'undefined' && typeof window.EventSource === 'function' && entry.jobId) {
      try {
        const es = new EventSource(apiModule.api.tryonJobEventsUrl(entry.jobId));
        entry.es = es;
        const onFrame = (evt) => {
          try {
            const parsed = JSON.parse(evt.data);
            handleProgress(entry, parsed);
          } catch { /* ignore */ }
        };
        es.onmessage = onFrame;
        ['queued', 'progress', 'running', 'completed', 'failed'].forEach((name) => {
          es.addEventListener(name, (evt) => {
            try {
              const parsed = JSON.parse(evt.data);
              if (!parsed.status && (name === 'completed' || name === 'failed')) parsed.status = name;
              handleProgress(entry, parsed);
            } catch { /* ignore */ }
          });
        });
        es.onerror = () => {
          try { es.close(); } catch { /* ignore */ }
          entry.es = null;
          startPolling(entry);
        };
      } catch {
        startPolling(entry);
      }
    } else {
      startPolling(entry);
    }

    // 双保险：若 4 秒内 SSE 没推任何进展，拉起轻量兜底轮询
    setTimeout(() => {
      if (active === entry && !entry.settled && !entry.pollTimer) startPolling(entry);
    }, 4000);

    return entry;
  }

  return {
    track,
    minimize() {
      if (!active || active.settled) return;
      active.minimized = true;
      updateCapsule(true, `试摆中 ${Math.round(active.progressPct || 20)}% · ${active.stageText}`, '查看', false);
      go('view-home');
    },
    dismissCapsule() {
      updateCapsule(false);
    },
    getCurrent() {
      return active;
    },
  };
}

// ---------------------------------------------------------------- view 注册表
const VIEWS = {
  'view-home':     { module: () => import('./view-home.js'),     tab: true },
  'view-products': { module: () => import('./view-products.js'), tab: true },
  'view-3d':       { module: () => import('./view-3d.js'),       tab: true },
  'view-plans':    { module: () => import('./view-plans.js'),    tab: true },
  'view-me':       { module: () => import('./view-me.js'),       tab: true },
  'view-voice':    { module: () => import('./view-voice.js') },
  'view-upload':   { module: () => import('./view-upload.js') },
  'view-tryon':    { module: () => import('./view-tryon.js') },
  'view-material': { module: () => import('./view-material.js') },
  'view-booking':  { module: () => import('./view-booking.js') },
};

const mounted = new Map();
const historyStack = [];
let current = null;

const initialBrand = ui.getBrandConfig();
const initialStyleTrack = initialBrand.styleTrack || (initialBrand.avatar && initialBrand.avatar.styleTrack) || 'friendly';
const initialDeCuteMode = ['editorial_portrait', 'kinfolk_minimal', 'craft_seal'].includes(initialStyleTrack);

const ctx = {
  api: apiModule.api,
  ui,
  state,
  setState,
  on,
  emit,
  go,
  back,
  toast,
  humanError,
  tenant: tenantCtx,
  isMultiTenant: tenantCtx.isMultiTenant,
  visit: visitInfo,
  brand: {
    ...initialBrand,
    styleTrack: initialStyleTrack,
    deCuteMode: initialDeCuteMode,
    hasShowroomPasscode: Boolean(initialBrand.hasShowroomPasscode || initialBrand.hasLockedShowroom),
    leadUnlocked: Boolean(initialBrand.leadUnlocked || (initialBrand.pricingPolicy && initialBrand.pricingPolicy.isLeadUnlocked)),
  },
  isElderlyMode: () => elderlyMode,
  setElderlyMode: applyElderlyMode,
  toggleElderlyMode: () => applyElderlyMode(!elderlyMode),
  get current() { return current; },
  pickProduct(product) {
    if (!product) return;
    setState({
      productId: product.id,
      productName: product.name,
      productCategory: product.category || product.categoryId || product.category_id || null,
      productPrice: product.price || product.displayPriceText || null,
      productPriceFen: product.retailPriceFen || null,
      productSize: product.size || product.sizeText || null,
      productImage: product.image || product.coverImage || null,
    });
    emit('product:selected', product);
  },
  appendChat(role, text) {
    if (role === 'user') ctx.chat.appendUser(text);
    else ctx.chat.appendAi(text);
  },
};

ctx.tryonTracker = createTryonTracker();
ctx.chat = initChat(ctx);

const COMPOSER_HIDDEN_VIEWS = new Set(['view-voice']);

function setActive(viewId) {
  $$('.view').forEach((v) => v.classList.toggle('active', v.id === viewId));
  $$('.tab').forEach((t) => t.classList.toggle('active', t.dataset.view === viewId));
  const section = document.getElementById(viewId);
  const homeFallback = (ctx.brand && ctx.brand.avatar && ctx.brand.avatar.name) || '阿杏';
  $('#topTitle').textContent = (section && section.dataset.title) || homeFallback;
  $('#backBtn').hidden = historyStack.length === 0;
  const phone = $('#phone');
  if (phone) phone.dataset.composer = COMPOSER_HIDDEN_VIEWS.has(viewId) ? 'off' : 'on';
  const views = $('#views');
  if (views) views.scrollTop = 0;
  if (viewId === 'view-tryon' && ctx.tryonTracker) {
    const cur = ctx.tryonTracker.getCurrent();
    if (cur && cur.status === 'completed') ctx.tryonTracker.dismissCapsule();
  }
}

async function show(viewId, { push = true } = {}) {
  if (!VIEWS[viewId]) return;
  if (current === viewId) return;
  if (current && push) historyStack.push(current);
  current = viewId;
  setActive(viewId);
  if (typeof ctx.closeUpload === 'function') ctx.closeUpload();
  emit('view:changed', viewId);
  if (mounted.has(viewId)) return;
  const section = document.getElementById(viewId);
  try {
    const mod = await VIEWS[viewId].module();
    const cleanup = await mod.mount(section, ctx);
    if (typeof cleanup === 'function') mounted.set(viewId, cleanup);
  } catch (err) {
    console.error(`[axing] mount ${viewId} failed`, err);
    section.appendChild(el('div.empty', { text: '这个页面加载失败了，返回重试一下' }));
  }
}

function go(viewId) {
  if (viewId === current) return;
  return show(viewId);
}

function back() {
  const prev = historyStack.pop();
  return prev ? show(prev, { push: false }) : go('view-home');
}

// ---------------------------------------------------------------- 绑定壳事件
$('#tabbar').addEventListener('click', (e) => {
  const tab = e.target.closest('.tab');
  if (tab) go(tab.dataset.view);
});
$('#backBtn').addEventListener('click', back);

const elderlyBtn = $('#elderlyToggle');
if (elderlyBtn) {
  elderlyBtn.addEventListener('click', () => {
    ctx.toggleElderlyMode();
    toast(elderlyMode ? '已开启大字长辈模式' : '已切换回标准字号');
  });
}
applyElderlyMode(elderlyMode);

// ---------------------------------------------------------------- 底部浮窗：上传客厅照
ctx.openUpload = () => go('view-upload');
ctx.closeUpload = () => {};

(async function bindUploadSheet() {
  try {
    const mod = await import('./sheet-upload.js');
    ctx.openUpload = () => mod.openUploadSheet(ctx);
    ctx.closeUpload = () => mod.closeUploadSheet(ctx);
  } catch { /* 保持降级实现 */ }
})();

// 供浏览器地址栏 #view-3d 或分享参数 ?share=token 直入
function initialView() {
  if (tenantCtx.shareToken) return 'view-plans';
  const id = location.hash.replace('#', '');
  return VIEWS[id] ? id : 'view-home';
}

// 地址栏 hash 切换（前进/后退或手改 #view-xxx）也走同一个路由器；状态在内存/localStorage 不丢
window.addEventListener('hashchange', () => {
  const id = location.hash.replace('#', '');
  if (VIEWS[id]) show(id);
  else if (!id) show('view-home');
});

window.AXING = ctx;
initComposer(ctx);

// 启动流程：
// - /axing 零额外请求同步首屏（保证 G1/G2/A9 100% 绿灯）
// - /s/:slug 拉取租户 bootstrap 注入动态品牌 IP、防丑主题变量和门店信息后再渲染首屏
(async function boot() {
  if (tenantCtx.isMultiTenant) {
    try {
      const bootData = await Promise.race([
        apiModule.api.bootstrap(tenantCtx.avatarId),
        new Promise((_, reject) => setTimeout(() => reject(new Error('bootstrap timeout')), 3800)),
      ]);
      if (bootData) {
        const brand = normalizeBootstrap(bootData);
        applyBrandThemeAndChrome(brand);
      }
    } catch (err) {
      console.warn('[showroom] bootstrap fallback:', err && err.message);
    }
  }
  await show(initialView());
})();
