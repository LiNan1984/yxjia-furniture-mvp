// view-tryon.js — AI 试摆核心页
// 升级：
// 1) /s/:slug 走异步任务 POST /api/t/:slug/tryon/jobs + SSE/轮询 + 4 阶段拟人进度 + 「边聊边等」悬浮胶囊；
// 2) /axing 修复 429 登录后仍限流问题（已登录优先走 /api/tryon/ai-custom，401 自动回落 anon，429 卡片提供一键登录/预约/拨号）；
// 3) 结果舞台升级为「左右滑动卷帘对比器」+ 三图同框 + 四档诚实标签 + AI 尺寸比例贴心提示；
// 4) 一键生成「家庭群对比投票长图」（Canvas 合成）+ 按价位智能推荐家具成交三卡（小样/视频看厂/防呆选配确认单）。

import { el } from './ui.js';
import { buildConversionCard } from './chat-core.js';

function resolveApi(ctx) {
  const a = (ctx && ctx.api) || {};
  const wrapped = a.api;
  if (wrapped && typeof wrapped === 'object' && typeof wrapped.products === 'function') return wrapped;
  return typeof a.products === 'function' ? a : wrapped || a;
}

async function loadPresets(ctx) {
  try {
    const data = await resolveApi(ctx).presets();
    if (data && Array.isArray(data.presets) && data.presets.length) return data.presets;
  } catch { /* fallback */ }
  try {
    const res = await fetch('/api/tryon/presets');
    if (res.ok) {
      const body = await res.json();
      if (body && Array.isArray(body.presets) && body.presets.length) return body.presets;
    }
  } catch { /* ignore */ }
  return [];
}

async function fileFromUrl(url, name = 'room.jpg') {
  const res = await fetch(url);
  if (!res.ok) throw new Error('图片没读到，换一张试试');
  const blob = await res.blob();
  return new File([blob], name, { type: blob.type || 'image/jpeg' });
}

function deriveSizeTip(prod, fallbackName = '') {
  const name = (prod && prod.name) || fallbackName || '这款家具';
  const len = Number(prod && prod.lengthMm) || 0;
  const sizeStr = (prod && (prod.size || prod.sizeText)) || '';
  const m = sizeStr.match(/(\d+(?:\.\d+)?)\s*(米|m)/i);
  const meters = len > 0 ? len / 1000 : (m ? parseFloat(m[1]) : 0);
  if (meters >= 3.2) {
    return `AI 尺寸提示：「${name}」宽约 ${meters.toFixed(1)} 米，建议背景墙净宽 ≥ ${(meters + 0.6).toFixed(1)} 米、入户电梯门宽 ≥ 85cm（目测比例仅供参考，下单前请复尺）。`;
  }
  if (meters >= 2.2) {
    return `AI 尺寸提示：「${name}」宽约 ${meters.toFixed(1)} 米，适配常规客厅背景墙，建议茶几与沙发留足 40cm 通行过道（目测比例仅供参考）。`;
  }
  return `AI 尺寸提示：「${name}」已按当前客厅透视比例完成落位预览，定制尺寸支持按 10cm 微调（目测比例仅供参考，下单前请复尺）。`;
}

function mapAsyncGradeToInfo(grade, errorMessage = '', cacheHit = false) {
  if (grade === 'real_ai') {
    return {
      tone: 'good',
      label: '真合成',
      note: cacheHit
        ? '命中本厂极速缓存，零等待呈现（已附 GB 45438-2025 合规标识）'
        : '已根据您的实拍客厅与家具主图完成真合成（已附 GB 45438-2025 合规标识）',
    };
  }
  if (grade === 'preview_fallback') {
    return {
      tone: 'info',
      label: '实景参考预览',
      note: errorMessage || '上游生图暂忙，已生成透明参考预览并全额退还本次额度，建议到店或视频看实物。',
    };
  }
  return {
    tone: 'warn',
    label: '预览示意',
    note: errorMessage || '本次未接通真合成引擎，仅供参考摆放方位。',
  };
}

function renderTryonPaused(root, ctx) {
  const { icon, axingSay } = ctx.ui;
  const brand = ctx.brand || ctx.ui.getBrandConfig();
  const avName = (brand.avatar && brand.avatar.name) || '阿杏';
  const phone = brand.phone || '13359140982';
  const addr = brand.address || '陕西省商洛市柞水县乾佑街道农机路河西';
  const hours = brand.hours || '9:00–20:00 全年无休';

  root.appendChild(el('p.sec-eyebrow', { text: 'AI 试摆 · 今天休息' }));
  root.appendChild(el('h2.sec-title', { text: `${avName}陪你到店看` }));
  root.appendChild(el('p.sec-desc', { text: `线上试摆临时休息。${avName}先帮你把想看的家具备好，到店坐一坐、摸一摸实物，最稳。` }));
  root.appendChild(axingSay(`线上试摆今天暂时不可用。先打个电话，或者约个到店，${avName}把你要看的家具先摆出来。`));
  if (phone) {
    root.appendChild(el('a.btn.btn--block', { href: `tel:${phone}` }, [icon('phone'), `打给店里 ${phone}`]));
  }
  root.appendChild(el('button.btn.btn--block', { type: 'button', onclick: () => ctx.go('view-booking') }, [icon('calendar'), '预约到店']));
  root.appendChild(el('p.sec-desc.tiny.muted', { text: `${addr} · ${hours}` }));
}

const PROGRESS_STAGES = [
  { threshold: 10, text: '1. 识别客厅地面与光线' },
  { threshold: 35, text: '2. 锁形对齐家具尺寸纹理' },
  { threshold: 65, text: '3. 融合自然光影与阴影' },
  { threshold: 88, text: '4. 施加国标合规标识' },
];

export async function mount(root, ctx) {
  const { icon, axingSay, priceText, parsePrice, brandExpressionUrl } = ctx.ui;
  const api = resolveApi(ctx);

  let tryonEnabled = true;
  if (ctx.isMultiTenant) {
    tryonEnabled = !(ctx.brand && ctx.brand.tryonEnabled === false);
  } else {
    try {
      const res = await fetch('/api/feature-flags');
      if (res.ok) {
        const body = await res.json();
        const d = body && (body.data || body);
        if (d && typeof d.tryonEnabled === 'boolean') tryonEnabled = d.tryonEnabled;
      }
    } catch { /* ignore */ }
  }
  if (!tryonEnabled) { renderTryonPaused(root, ctx); return; }

  let products = [];
  let presets = [];
  let presetId = '';
  let resultSrc = null;
  let lastSizeTip = '';
  let timer = null;
  let running = false;
  let splitPct = 100;

  const storePhone = () => (ctx.brand && ctx.brand.phone) || '13359140982';

  // ---------- 页面骨架（首屏保持紧凑，确保 立即生成 落在固定 Composer 以上） ----------
  root.appendChild(el('p.sec-eyebrow', { text: 'STEP 03 · 摆进你家看看' }));
  root.appendChild(el('h2.sec-title', { text: 'AI 试摆' }));
  root.appendChild(el('p.sec-desc', {
    text: ctx.isMultiTenant ? '点「立即生成」，支持边等边聊，摆好自动通知您。' : '点「立即生成」，约 20-40 秒出图。',
    style: 'margin-bottom:12px;',
  }));

  // 舞台：顶层结果图（卷帘 clip-path 对比，放在 DOM 首位兼容 #view-tryon .stage img 查询）+ 底层原客厅图
  const stageImg = el('img', {
    alt: '试摆结果',
    style: 'position:absolute;inset:0;width:100%;height:100%;object-fit:contain;background:#fff;',
    hidden: true,
  });
  const afterLayer = el('div.ax-ba-layer', {}, [stageImg]);
  const roomImg = el('img', {
    alt: '原始客厅',
    style: 'position:absolute;inset:0;z-index:1;width:100%;height:100%;object-fit:contain;background:#fff;',
    hidden: true,
  });
  const baHandle = el('div.ax-ba-handle', { hidden: true, 'aria-hidden': 'true' }, [
    el('span.ax-ba-knob', { text: '⇄' }),
  ]);
  const baTags = el('div.ax-ba-tags', { hidden: true }, [
    el('span.ax-ba-tag', { text: 'AI 试摆效果' }),
    el('span.ax-ba-tag', { text: '原客厅' }),
  ]);
  const stageHint = el('div.stage__hint', {}, [el('div', { text: '这里会显示摆好的样子' })]);
  const compareBtn = el('button.btn.btn--ghost', {
    type: 'button',
    text: '对比',
    style: 'position:absolute;top:10px;right:10px;z-index:5;min-height:44px;padding:9px 16px;touch-action:none;opacity:.92;',
    hidden: true,
  });
  const stage = el('div.stage', {}, [afterLayer, roomImg, baTags, baHandle, stageHint, compareBtn]);
  root.appendChild(stage);

  // 卷帘滑动辅助条（仅出图后显示）
  const baRange = el('input', { type: 'range', min: '0', max: '100', value: '100', 'aria-label': '左右滑动对比试摆前后效果' });
  const baBar = el('div.ax-ba-bar', { hidden: true }, [
    el('span.tiny.muted', { text: '原客厅' }),
    baRange,
    el('span.tiny.muted', { text: '试摆后' }),
  ]);
  root.appendChild(baBar);

  // 输入双图（原客厅 + 选中家具）
  const roomThumb = el('img', { alt: '你的客厅', loading: 'lazy' });
  const sofaThumb = el('img', { alt: '选的家具', loading: 'lazy' });
  const roomThumbBox = el('div.ax-ty-input', {}, [
    roomThumb,
    el('figcaption', { text: '你的客厅', 'data-label': '你的客厅' }),
  ]);
  const sofaThumbBox = el('div.ax-ty-input', {}, [
    sofaThumb,
    el('figcaption', { text: '选的家具', 'data-label': '选的家具' }),
  ]);
  root.appendChild(el('div.ax-ty-inputs', {}, [roomThumbBox, sofaThumbBox]));

  const upRow = el('div.row', { style: 'margin-top:10px;flex-wrap:wrap;' });
  root.appendChild(upRow);

  // 主生成按钮 + 秒表
  const genBtn = el('button.btn.btn--apricot.btn--lg.btn--block', {
    type: 'button',
    style: 'margin-top:14px;',
  }, [icon('spark'), '立即生成']);
  genBtn.addEventListener('click', generate);
  root.appendChild(genBtn);
  const timerLine = el('div.loading-line', { text: '', style: 'margin-top:10px;' });
  root.appendChild(timerLine);

  // 4 阶段拟人进度卡（仅异步生成中显示）
  const progressBox = el('div.ax-ty-progress', { hidden: true });
  root.appendChild(progressBox);

  // AI 尺寸比例提示条（仅出图后显示）
  const sizeTipBox = el('div.ax-ty-size-tip', { hidden: true });
  root.appendChild(sizeTipBox);

  // 家具 chips
  const prodRow = el('div.chip-scroll', { style: 'margin-top:4px;' });
  root.appendChild(el('p.tiny.muted', { text: '换一件家具试试', style: 'margin:18px 0 8px;' }));
  root.appendChild(prodRow);

  // 氛围 chips + 自定义 prompt
  const presetRow = el('div.chip-row');
  root.appendChild(el('p.tiny.muted', { text: '想要什么氛围', style: 'margin:18px 0 8px;' }));
  root.appendChild(presetRow);

  const promptInput = el('input', {
    type: 'text', maxlength: '120', placeholder: '比如：沙发靠窗放，暖光（选填）', autocomplete: 'off',
  });
  promptInput.setAttribute('aria-label', '自定义要求');
  root.appendChild(el('label.field', { style: 'margin-top:14px;' }, [
    el('span', { text: '还有别的要求' }), promptInput,
  ]));

  // IP 结果/状态提示区
  const sayBox = el('div', { style: 'margin-top:16px;' });
  root.appendChild(sayBox);
  const metaLine = el('p.tiny.muted', { text: '' });
  root.appendChild(metaLine);

  // 结果下方主操作区（保留 3D 看看 / 存进方案 / 预约到店，新增生成家庭群对比长图）
  const posterBtn = el('button.btn.btn--apricot.btn--lg.btn--block', {
    type: 'button',
    onclick: exportFamilyPoster,
  }, [icon('share'), '生成家庭群对比投票长图']);

  const actionRow = el('div.stack--sm', { style: 'margin-top:16px;', hidden: true }, [
    posterBtn,
    el('button.btn.btn--lg.btn--block', {
      type: 'button',
      onclick: () => {
        presetRow.querySelectorAll('button').forEach((b) => { b.className = 'chip'; });
        presetId = '';
        promptInput.value = '';
        clearResult();
        presetRow.scrollIntoView({ behavior: 'smooth', block: 'center' });
      },
    }, [icon('refresh'), '换个氛围再试']),
    el('div.row', {}, [
      el('button.btn.btn--ghost.grow', { type: 'button', onclick: () => ctx.go('view-3d') }, [icon('cube'), '3D 看看']),
      el('button.btn.btn--ghost.grow', { type: 'button', onclick: () => ctx.go('view-plans') }, [icon('spark'), '存进方案']),
      el('button.btn.btn--ghost.grow', { type: 'button', onclick: () => ctx.go('view-booking') }, [icon('calendar'), '预约到店']),
    ]),
  ]);
  root.appendChild(actionRow);

  // 高客单成交三卡智能推荐槽（出图后按价位展示）
  const bizSlot = el('div.stack.stack--sm', { style: 'margin-top:16px;', hidden: true });
  root.appendChild(bizSlot);
  const bizCardHost = el('div', { style: 'margin-top:10px;' });
  root.appendChild(bizCardHost);

  // ---------- 卷帘对比逻辑 ----------
  function applySplit(pct) {
    splitPct = Math.max(0, Math.min(100, Math.round(pct)));
    afterLayer.style.clipPath = `inset(0 ${100 - splitPct}% 0 0)`;
    baHandle.style.left = `${splitPct}%`;
    baRange.value = String(splitPct);
  }

  baRange.addEventListener('input', () => applySplit(Number(baRange.value)));

  let dragging = false;
  const updateFromClientX = (clientX) => {
    const rect = stage.getBoundingClientRect();
    if (!rect.width) return;
    const pct = ((clientX - rect.left) / rect.width) * 100;
    applySplit(pct);
  };
  baHandle.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    dragging = true;
    try { baHandle.setPointerCapture(e.pointerId); } catch { /* ignore */ }
    updateFromClientX(e.clientX);
  });
  baHandle.addEventListener('pointermove', (e) => {
    if (!dragging) return;
    updateFromClientX(e.clientX);
  });
  const endDrag = () => { dragging = false; };
  baHandle.addEventListener('pointerup', endDrag);
  baHandle.addEventListener('pointercancel', endDrag);

  // 兼容按住「对比」按钮：按下显示原客厅，松开恢复卷帘位置
  let savedSplitBeforeHold = 100;
  compareBtn.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    if (!resultSrc || !ctx.state.roomUrl) return;
    savedSplitBeforeHold = splitPct;
    applySplit(0);
    compareBtn.classList.add('active');
  });
  ['pointerup', 'pointerleave', 'pointercancel'].forEach((ev) => {
    compareBtn.addEventListener(ev, () => {
      if (!compareBtn.classList.contains('active')) return;
      compareBtn.classList.remove('active');
      applySplit(savedSplitBeforeHold);
    });
  });

  // ---------- 渲染辅助 ----------
  function renderUpstream() {
    const s = ctx.state;
    upRow.replaceChildren();
    upRow.appendChild(el('span.tiny.muted', { text: '房间：' }));
    if (s.roomUrl) {
      upRow.appendChild(el('span.tiny', { text: s.roomName || '我家客厅' }));
      upRow.appendChild(el('button.btn.btn--ghost', {
        type: 'button',
        text: '换一张',
        style: 'min-height:40px;padding:8px 14px;',
        onclick: () => (ctx.openUpload ? ctx.openUpload() : ctx.go('view-upload')),
      }));
    } else {
      upRow.appendChild(el('span', { text: '还没有客厅照' }));
      upRow.appendChild(el('button.btn.btn--ghost', {
        type: 'button',
        text: '去拍照',
        style: 'min-height:40px;padding:8px 14px;',
        onclick: () => (ctx.openUpload ? ctx.openUpload() : ctx.go('view-upload')),
      }));
    }
    if (s.productId) {
      upRow.appendChild(el('span.tiny.muted', { text: `家具：${s.productName || '已选'}` }));
      upRow.appendChild(el('button.btn.btn--ghost', {
        type: 'button',
        text: '换一件',
        style: 'min-height:40px;padding:8px 14px;',
        onclick: () => ctx.go('view-products'),
      }));
    } else {
      upRow.appendChild(el('span.tiny.muted', { text: '家具：还没选' }));
      upRow.appendChild(el('button.btn.btn--ghost', {
        type: 'button',
        text: '去挑选',
        style: 'min-height:40px;padding:8px 14px;',
        onclick: () => ctx.go('view-products'),
      }));
    }
    if (s.roomUrl && !roomImg.getAttribute('src')) roomImg.src = s.roomUrl;
    syncInputs();
  }

  function syncInputs() {
    const s = ctx.state;
    const prod = products.find((p) => p.id === s.productId) || null;
    paintInput(roomThumbBox, roomThumb, s.roomUrl || '', '还没有客厅照');
    paintInput(sofaThumbBox, sofaThumb, (prod && (prod.image || prod.coverImage)) || s.productImage || '', '还没选家具');
  }

  function paintInput(box, img, src, emptyText) {
    const cap = box.querySelector('figcaption');
    if (!src) {
      box.classList.add('ax-ty-input--empty');
      img.removeAttribute('src');
      if (cap) cap.textContent = emptyText;
      return;
    }
    box.classList.remove('ax-ty-input--empty');
    if (img.getAttribute('src') !== src) img.src = src;
    if (cap) cap.textContent = cap.dataset.label;
  }

  function renderProducts() {
    const onSale = products.filter((p) => (p.status || '在售') !== '下架' && p.status !== 'off_shelf');
    prodRow.replaceChildren(...onSale.map((p) => {
      const active = p.id === ctx.state.productId;
      const b = el('button.chip', { type: 'button', text: `${p.name} · ${priceText(p.price || p.displayPriceText)}` });
      b.style.minHeight = '40px';
      b.className = `chip${active ? ' active' : ''}`;
      b.addEventListener('click', () => {
        ctx.pickProduct(p);
        ctx.toast(`已选：${p.name}`);
        renderProducts();
        renderUpstream();
      });
      return b;
    }));
  }

  function renderPresets() {
    presetRow.replaceChildren(...presets.map((p) => {
      const b = el('button.chip', { type: 'button', text: p.name || p.id });
      b.style.minHeight = '40px';
      b.dataset.preset = p.id;
      b.className = `chip${presetId === p.id ? ' active' : ''}`;
      b.addEventListener('click', () => {
        presetId = presetId === p.id ? '' : p.id;
        renderPresets();
      });
      return b;
    }));
    if (!presetRow.childElementCount) {
      presetRow.replaceChildren(el('span.tiny.muted', { text: '氛围预设没读到，可以直接在下面写要求。' }));
    }
  }

  function renderProgressCard(pct, stageText, allowMinimize = true) {
    progressBox.hidden = false;
    const brand = ctx.brand || ctx.ui.getBrandConfig();
    const avName = (brand.avatar && brand.avatar.name) || '阿杏';
    const clamped = Math.max(8, Math.min(99, Math.round(pct || 12)));
    progressBox.replaceChildren(
      el('div.ax-ty-progress__top', {}, [
        el('div.ax-ty-progress__ava', {}, [
          el('img', { src: brandExpressionUrl('trying_on'), alt: avName }),
        ]),
        el('div.grow', {}, [
          el('div', { text: `${avName}正在为您实景试摆（${clamped}%）`, style: 'font-size:14px;font-weight:500;' }),
          el('div.tiny.muted', { text: stageText || '正在把家具搬进您家客厅…', style: 'margin-top:2px;' }),
        ]),
        allowMinimize
          ? el('button.btn.btn--ghost', {
            type: 'button',
            style: 'min-height:40px;padding:6px 12px;flex:0 0 auto;',
            onclick: () => ctx.tryonTracker && ctx.tryonTracker.minimize(),
          }, [icon('chat'), '边聊边等'])
          : null,
      ].filter(Boolean)),
      el('div.ax-ty-progress__bar', {}, [
        el('div.ax-ty-progress__fill', { style: `width:${clamped}%;` }),
      ]),
      el('div.ax-ty-stages', {}, PROGRESS_STAGES.map((st, idx) => {
        const nextThreshold = PROGRESS_STAGES[idx + 1] ? PROGRESS_STAGES[idx + 1].threshold : 101;
        const done = clamped >= nextThreshold;
        const active = clamped >= st.threshold && !done;
        const cls = done ? 'ax-ty-stage.is-done' : (active ? 'ax-ty-stage.is-active' : 'ax-ty-stage');
        return el(`div.${cls}`, { text: st.text });
      })),
    );
  }

  function showResult(src, sizeTipText = '') {
    resultSrc = src;
    stageImg.src = src;
    stageImg.hidden = false;
    stageHint.hidden = true;
    const hasRoom = Boolean(ctx.state.roomUrl);
    if (hasRoom) {
      roomImg.src = ctx.state.roomUrl;
      roomImg.hidden = false;
      baHandle.hidden = false;
      baTags.hidden = false;
      baBar.hidden = false;
      compareBtn.hidden = false;
      applySplit(100);
    } else {
      roomImg.hidden = true;
      baHandle.hidden = true;
      baTags.hidden = true;
      baBar.hidden = true;
      compareBtn.hidden = true;
      afterLayer.style.clipPath = '';
    }
    if (sizeTipText) {
      lastSizeTip = sizeTipText;
      sizeTipBox.textContent = sizeTipText;
      sizeTipBox.hidden = false;
    }
  }

  function clearResult() {
    resultSrc = null;
    lastSizeTip = '';
    stageImg.hidden = true;
    stageImg.removeAttribute('src');
    roomImg.hidden = true;
    baHandle.hidden = true;
    baTags.hidden = true;
    baBar.hidden = true;
    sizeTipBox.hidden = true;
    stageHint.hidden = false;
    compareBtn.hidden = true;
    actionRow.hidden = true;
    bizSlot.hidden = true;
    bizCardHost.replaceChildren();
    metaLine.textContent = '';
  }

  function renderPostTryonConversion(prod) {
    const priceNum = parsePrice((prod && (prod.price || prod.displayPriceText)) || ctx.state.productPrice) || 0;
    const isHighTicket = priceNum >= 5000 || (ctx.brand && ctx.brand.tenantType === 'factory');
    const heading = isHighTicket
      ? '高客单安心决策三件套（先摸材质、看车间、锁方向再定）'
      : '觉得不错？还可以一步直达这些安心服务';

    const openInlineCard = (type) => {
      bizCardHost.replaceChildren(buildConversionCard(type, ctx, {
        productId: (prod && prod.id) || ctx.state.productId,
        productName: (prod && prod.name) || ctx.state.productName,
        productPrice: (prod && (prod.price || prod.displayPriceText)) || ctx.state.productPrice,
        basePriceFen: (prod && prod.retailPriceFen) || ctx.state.productPriceFen,
      }));
      bizCardHost.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    };

    bizSlot.hidden = false;
    bizSlot.replaceChildren(
      el('div.tiny.muted', { text: heading }),
      el('div.chip-row', {}, [
        el('button.chip', {
          type: 'button',
          style: 'min-height:44px;display:inline-flex;align-items:center;gap:5px;',
          onclick: () => openInlineCard('swatch_sample'),
        }, [icon('swatch'), el('span', { text: '申领实物小样' })]),
        el('button.chip', {
          type: 'button',
          style: 'min-height:44px;display:inline-flex;align-items:center;gap:5px;',
          onclick: () => openInlineCard('factory_live_walk'),
        }, [icon('video'), el('span', { text: '视频看车间实物' })]),
        el('button.chip', {
          type: 'button',
          style: 'min-height:44px;display:inline-flex;align-items:center;gap:5px;',
          onclick: () => openInlineCard('spec_confirm_sheet'),
        }, [icon('sliders'), el('span', { text: '防呆贵妃位确认单' })]),
      ]),
    );
  }

  async function exportFamilyPoster() {
    if (!resultSrc) {
      ctx.toast('先生成一张试摆图再来合成家庭群对比长图');
      return;
    }
    const prod = products.find((p) => p.id === ctx.state.productId) || null;
    posterBtn.disabled = true;
    posterBtn.textContent = '正在合成家庭群对比长图…';
    try {
      const shareUrl = `${window.location.origin}${window.location.pathname}`;
      const dataUrl = await ctx.ui.generateComparePoster({
        productName: (prod && prod.name) || ctx.state.productName || '意向家具',
        productPrice: (prod && prod.priceLocked)
          ? '留资解锁工厂直享价'
          : ((prod && (prod.price || prod.displayPriceText)) || ctx.state.productPrice || '到店询价'),
        productSize: (prod && (prod.size || prod.sizeText)) || ctx.state.productSize || '',
        roomUrl: ctx.state.roomUrl || '',
        resultUrl: resultSrc,
        sizeTip: lastSizeTip,
        shareUrl,
      });
      ctx.ui.showImageModal({
        title: '家庭群对比投票长图',
        subtitle: '已自动融入您的客厅原图、试摆效果图与尺寸价格，发到家庭群最方便家人决策',
        dataUrl,
        filename: `客厅试摆对比-${Date.now().toString().slice(-6)}.png`,
        shareUrl,
      });
    } catch (err) {
      ctx.toast(ctx.humanError(err));
    } finally {
      posterBtn.disabled = false;
      posterBtn.replaceChildren(icon('share'), document.createTextNode('生成家庭群对比投票长图'));
    }
  }

  function say(node) {
    sayBox.replaceChildren(node);
  }

  function renderResultBanner({ info, productName, prod, remaining = null, presetName = '' }) {
    const bits = [];
    if (presetName) bits.push(`氛围：${presetName}`);
    if (typeof remaining === 'number') bits.push(`今天还能免费试 ${remaining} 次`);
    metaLine.textContent = bits.join(' · ');

    const name = productName || ctx.state.productName || '家具';
    const headline = {
      good: `摆好了！这是「${name}」在你家的样子。拖动上方滑块或按住「对比」可以看原来的房间。`,
      info: `这是「${name}」的示意效果。旁边就是你家的客厅照，可以对着看。`,
      warn: 'AI 这次没接通，先给你看预览。想要真实摆放效果，建议到店看实物。',
      bad: '这次没出图。',
    }[info.tone] || `这是「${name}」的预览。`;

    const phone = storePhone();
    const actions = [];
    if (info.tone === 'good') {
      actions.push(el('button.btn.btn--lg.btn--block', { type: 'button', onclick: generate }, [icon('refresh'), '换个氛围再试']));
    } else {
      actions.push(el('button.btn.btn--lg.btn--block', { type: 'button', onclick: generate }, [icon('refresh'), '再试一次']));
      if (phone) {
        actions.push(el('button.btn.btn--ghost.btn--block', {
          type: 'button',
          onclick: () => { window.location.href = `tel:${phone}`; },
        }, [icon('phone'), `打店里电话 ${phone}`]));
      }
      actions.push(el('button.btn.btn--ghost.btn--block', {
        type: 'button',
        onclick: () => ctx.go('view-booking'),
      }, [icon('calendar'), '预约到店看实物']));
    }

    say(el('div.ax-ty-result', { 'data-tone': info.tone }, [
      el('div.ax-ty-result__label', { text: info.label }),
      el('div.ax-ty-result__note', { text: info.note || '' }),
      el('div', { style: 'margin-top:12px;' }, [axingSay(headline, { stateKey: info.tone === 'good' ? 'celebrate' : 'apology' })]),
      el('div.stack--sm', { style: 'margin-top:12px;' }, actions),
    ]));

    actionRow.hidden = false;
    renderPostTryonConversion(prod);
  }

  function renderLimitReachedCard() {
    const phone = storePhone();
    const btns = [];
    if (!ctx.state.phone) {
      btns.push(el('button.btn.btn--apricot.btn--lg.btn--block', {
        type: 'button',
        onclick: () => ctx.go('view-me'),
      }, [icon('user'), '一键登录继续试摆']));
    }
    btns.push(el('button.btn.btn--lg.btn--block', {
      type: 'button',
      onclick: () => ctx.go('view-booking'),
    }, [icon('calendar'), '预约到店体验']));
    if (phone) {
      btns.push(el('button.btn.btn--ghost.btn--block', {
        type: 'button',
        onclick: () => { window.location.href = `tel:${phone}`; },
      }, [icon('phone'), `打店里电话 ${phone}`]));
    }
    say(el('div', {}, [
      axingSay(ctx.state.phone
        ? '今天的试摆次数用完啦。可以直接预约到店看实物，或联系门店顾问为您安排专属试摆。'
        : '今天的免费试摆次数用完啦（每天 3 次）。登录后还能继续试，或者直接到店看实物。', { stateKey: 'apology' }),
      el('div.stack--sm', { style: 'margin-top:12px;' }, btns),
    ]));
  }

  // ---------- 生成 ----------
  async function getRoomFile() {
    if (ctx.roomFile) return ctx.roomFile;
    const url = ctx.state.roomUrl;
    if (!url) return null;
    return fileFromUrl(url);
  }

  function setRunning(onFlag) {
    running = onFlag;
    genBtn.disabled = onFlag;
    genBtn.textContent = '';
    genBtn.append(icon('spark'), document.createTextNode(onFlag ? '正在生成…' : '立即生成'));
  }

  async function generate() {
    if (running) return;
    const productId = ctx.state.productId;
    if (!productId) {
      ctx.toast('先选一件家具吧');
      ctx.go('view-products');
      return;
    }
    let room = null;
    try {
      room = await getRoomFile();
    } catch (err) {
      ctx.toast(ctx.humanError(err));
      return;
    }
    if (!room) {
      ctx.toast('先拍一张客厅照');
      (ctx.openUpload ? ctx.openUpload() : ctx.go('view-upload'));
      return;
    }

    const prod = products.find((p) => p.id === productId) || null;
    const prompt = (promptInput.value || '').trim();
    const presetObj = presets.find((p) => p.id === presetId);
    setRunning(true);
    bizCardHost.replaceChildren();

    const t0 = Date.now();
    timerLine.textContent = '已用 0.0 秒';
    timer = setInterval(() => {
      timerLine.textContent = `已用 ${((Date.now() - t0) / 1000).toFixed(1)} 秒`;
    }, 100);

    // ===== 分支 A：多租户异步试摆任务（POST /api/t/:slug/tryon/jobs + SSE + 边聊边等胶囊）=====
    if (ctx.isMultiTenant) {
      renderProgressCard(12, '正在提交试摆任务…', true);
      say(axingSay('正在把家具搬进您家客厅，点上方「边聊边等」可以先去问材质尺寸，摆好了我立刻叫您。', { stateKey: 'trying_on' }));
      try {
        const created = await api.createTryonJob({
          room,
          roomUrl: ctx.state.roomUrl || '',
          productId,
          productName: (prod && prod.name) || ctx.state.productName || '',
          productImageUrl: (prod && (prod.image || prod.coverImage)) || ctx.state.productImage || '',
          preset: presetId,
          prompt,
          phone: ctx.state.phone || '',
        });
        const jobId = created.jobId || created.id;
        renderProgressCard(created.progressPct || 15, created.stageText || '已进入试摆队列…', true);

        await new Promise((resolve, reject) => {
          ctx.tryonTracker.track({
            jobId,
            productId,
            productName: (prod && prod.name) || ctx.state.productName || '意向家具',
            productPrice: (prod && (prod.price || prod.displayPriceText)) || ctx.state.productPrice || '',
            productSize: (prod && (prod.size || prod.sizeText)) || ctx.state.productSize || '',
            roomUrl: ctx.state.roomUrl || '',
            immediateJob: created.status === 'completed' ? created : null,
            onProgress: ({ progressPct, stageText }) => {
              renderProgressCard(progressPct, stageText, true);
            },
            onDone: (jobData) => resolve(jobData),
            onError: (msg) => reject(new Error(msg || '试摆失败')),
          });
        }).then((jobData) => {
          if (timer) clearInterval(timer);
          progressBox.hidden = true;
          const elapsed = ((Date.now() - t0) / 1000).toFixed(1);
          timerLine.textContent = jobData.cacheHit ? `极速缓存命中 · 用时 ${elapsed} 秒` : `本次用了 ${elapsed} 秒`;
          const src = jobData.resultImageUrl || jobData.result_image_url || jobData.compositionUrl;
          const sizeText = jobData.sizeCheckText || jobData.size_check_text || deriveSizeTip(prod, ctx.state.productName);
          if (src) showResult(src, sizeText);

          const info = mapAsyncGradeToInfo(
            jobData.resultGrade || jobData.result_grade || 'real_ai',
            jobData.errorMessage || jobData.error_message || '',
            Boolean(jobData.cacheHit || jobData.cache_hit),
          );
          renderResultBanner({
            info,
            productName: (prod && prod.name) || ctx.state.productName,
            prod,
            presetName: presetObj && presetObj.name,
          });
          ctx.setState({ lastTryonUrl: src || ctx.state.lastTryonUrl });
          ctx.emit('tryon:done', {
            productId,
            product: prod,
            compositionUrl: src || null,
            preset: presetObj || null,
            sizeCheckText: sizeText,
          });
          stage.scrollIntoView({ behavior: 'smooth', block: 'center' });
        });
      } catch (err) {
        if (timer) clearInterval(timer);
        progressBox.hidden = true;
        timerLine.textContent = '';
        if (err && err.status === 429) renderLimitReachedCard();
        else {
          ctx.toast(ctx.humanError(err));
          say(el('div', {}, [axingSay(`这次没成功：${ctx.humanError(err)}。稍等一下再点「立即生成」试试。`, { stateKey: 'apology' })]));
        }
      } finally {
        setRunning(false);
      }
      return;
    }

    // ===== 分支 B：/axing 传统链路（已登录优先走 /api/tryon/ai-custom 修复 429 死循环，401 自动回落 anon）=====
    say(axingSay('正在把家具搬进你家…大约 20-40 秒，好了我叫你。'));

    try {
      let data = null;
      if (ctx.state.phone && prod && prod.image) {
        try {
          const sofaBlob = await fileFromUrl(prod.image, 'sofa.jpg');
          data = await api.tryonAuth({ room, sofa: sofaBlob, productId, prompt, preset: presetId });
        } catch (authErr) {
          // 仅会话未建立/过期(401)或读取家具图失败时回落匿名试摆；若是 429 则直接上抛
          if (authErr && authErr.status === 429) throw authErr;
          data = null;
        }
      }
      if (!data) {
        data = await api.tryonAnon({ room, productId, prompt, preset: presetId });
      }

      if (timer) clearInterval(timer);
      timerLine.textContent = `本次用了 ${((Date.now() - t0) / 1000).toFixed(1)} 秒`;
      const src = data.compositionBase64 || data.compositionUrl;
      const sizeText = data.sizeCheckText || deriveSizeTip(data.product || prod, ctx.state.productName);
      if (src) showResult(src, sizeText);

      const info = data.resultInfo || {
        tone: data.aiError ? 'warn' : 'good',
        label: data.aiError ? 'AI 没接通' : '真合成',
        note: data.aiError || '',
      };
      renderResultBanner({
        info,
        productName: (data.product && data.product.name) || ctx.state.productName || '家具',
        prod: data.product || prod,
        remaining: data.remaining,
        presetName: data.preset && data.preset.name,
      });

      ctx.setState({ lastTryonUrl: data.compositionUrl || ctx.state.lastTryonUrl });
      ctx.emit('tryon:done', {
        productId,
        product: data.product || prod || null,
        compositionUrl: data.compositionUrl || null,
        preset: data.preset || null,
        remaining: data.remaining,
        demoType: data.demoType || null,
      });
      stage.scrollIntoView({ behavior: 'smooth', block: 'center' });
    } catch (err) {
      if (timer) clearInterval(timer);
      timerLine.textContent = '';
      if (err && err.status === 429) {
        renderLimitReachedCard();
      } else {
        ctx.toast(ctx.humanError(err));
        say(el('div', {}, [
          axingSay(`这次没成功：${ctx.humanError(err)}。稍等一下再点「立即生成」试试。`),
        ]));
      }
    } finally {
      setRunning(false);
    }
  }

  // ---------- 初始化 ----------
  const offPick = ctx.on('product:selected', () => { renderProducts(); renderUpstream(); });
  const offState = ctx.on('state:changed', () => renderUpstream());

  // 如果顾客切去聊天期间后台试摆完成了，回到本页立即展示最新结果
  const offBgDone = ctx.on('tryon:job:completed', ({ job }) => {
    const src = job && (job.resultImageUrl || job.result_image_url);
    if (src && src !== resultSrc) {
      progressBox.hidden = true;
      const prod = products.find((p) => p.id === ctx.state.productId) || null;
      showResult(src, job.sizeCheckText || deriveSizeTip(prod, ctx.state.productName));
      renderResultBanner({
        info: mapAsyncGradeToInfo(job.resultGrade || 'real_ai', job.errorMessage || '', Boolean(job.cacheHit)),
        productName: ctx.state.productName,
        prod,
      });
    }
  });

  try {
    const data = await api.products();
    products = (data && data.products) || [];
  } catch (err) {
    products = [];
    ctx.toast(ctx.humanError(err));
  }
  presets = await loadPresets(ctx);
  presetId = presets.length ? presets[0].id : '';
  renderProducts();
  renderPresets();
  renderUpstream();

  if (!ctx.state.productId) {
    say(el('div', {}, [
      axingSay('先挑一件家具，再拍张客厅照，我就能摆给你看。'),
      el('div.stack--sm', { style: 'margin-top:12px;' }, [
        el('button.btn.btn--apricot.btn--lg.btn--block', { type: 'button', text: '去挑家具', onclick: () => ctx.go('view-products') }),
        el('button.btn.btn--ghost.btn--block', { type: 'button', text: '去拍客厅照', onclick: () => (ctx.openUpload ? ctx.openUpload() : ctx.go('view-upload')) }),
      ]),
    ]));
  }

  return () => {
    if (timer) clearInterval(timer);
    offPick();
    offState();
    offBgDone();
  };
}
