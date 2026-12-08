// sheet-upload.js — 上传客厅照（底部浮窗，交互规范 §1-2 / §5-2）
// 修复手势文案矛盾（下拉收起）+ 底部隐私承诺 + 3 套常见户型样板间 3 秒直达试摆。

function resolveApi(ctx) {
  const a = (ctx && ctx.api) || {};
  const wrapped = a.api;
  if (wrapped && typeof wrapped === 'object' && typeof wrapped.products === 'function') return wrapped;
  return typeof a.products === 'function' ? a : wrapped || a;
}

const MAX_EDGE = 1600;
const MAX_BYTES = 15 * 1024 * 1024;

export const MODEL_ROOMS = [
  { id: 'model-cream-2br', name: '奶油小两居', url: '/images/default-room.jpg', presetHint: '奶油暖光' },
  { id: 'model-wood-3br', name: '原木刚需三居', url: '/images/default-room.jpg', presetHint: '自然日光' },
  { id: 'model-modern-hall', name: '现代大横厅', url: '/images/default-room.jpg', presetHint: '极简客厅' },
];

// ---------------------------------------------------------------- 浮窗开合
let bodyCleanup = null;
let shellBound = false;

function sheetNodes() {
  return {
    root: document.getElementById('sheetRoot'),
    mask: document.getElementById('sheetMask'),
    panel: document.getElementById('sheetPanel'),
    phone: document.getElementById('phone'),
  };
}

function ensureBody(ctx) {
  const { panel } = sheetNodes();
  if (!panel || bodyCleanup !== null) return;
  panel.replaceChildren();
  bodyCleanup = mountUploadSheetBody(panel, ctx);
}

function bindShell() {
  if (shellBound) return;
  shellBound = true;
  const { root, mask, panel } = sheetNodes();
  if (mask) mask.addEventListener('click', closeUploadSheet);

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && root && root.classList.contains('is-open')) {
      e.preventDefault();
      closeUploadSheet();
    }
  });

  // 下拉把手取消：pointerdown 记起点，向下拖超过 60px 即关
  if (panel) {
    let startY = null;
    let activePointer = null;
    panel.addEventListener('pointerdown', (e) => {
      const grip = e.target.closest && e.target.closest('.ax-sheet__grip');
      if (!grip) return;
      startY = e.clientY;
      activePointer = e.pointerId;
      if (typeof grip.setPointerCapture === 'function' && activePointer != null) {
        try { grip.setPointerCapture(activePointer); } catch { /* ignore */ }
      }
    });
    panel.addEventListener('pointermove', (e) => {
      if (startY == null || (activePointer != null && e.pointerId !== activePointer)) return;
      if (e.clientY - startY > 60) {
        startY = null;
        closeUploadSheet();
      }
    });
    const endDrag = (e) => {
      if (startY == null) return;
      if (activePointer != null && e.pointerId !== activePointer) return;
      startY = null;
      activePointer = null;
    };
    panel.addEventListener('pointerup', endDrag);
    panel.addEventListener('pointercancel', endDrag);
    panel.addEventListener('lostpointercapture', endDrag);
  }
}

export function openUploadSheet(ctx) {
  const { root, panel, phone } = sheetNodes();
  if (!root || !panel) return;
  bindShell();
  ensureBody(ctx);
  if (root.classList.contains('is-open')) return;
  root.hidden = false;
  void panel.offsetHeight;
  root.classList.add('is-open');
  if (phone) phone.dataset.sheet = 'on';
}

export function closeUploadSheet() {
  const { root, phone } = sheetNodes();
  if (!root || !root.classList.contains('is-open')) return;
  root.classList.remove('is-open');
  if (phone) delete phone.dataset.sheet;
  setTimeout(() => {
    if (!root.classList.contains('is-open')) root.hidden = true;
  }, 150);
}

export function isUploadSheetOpen() {
  const root = document.getElementById('sheetRoot');
  return !!(root && root.classList.contains('is-open'));
}

// ---------------------------------------------------------------- 取图工具
function fileInput(capture, onPick) {
  const input = document.createElement('input');
  input.type = 'file';
  input.accept = 'image/*';
  input.style.display = 'none';
  if (capture) input.setAttribute('capture', 'environment');
  input.addEventListener('change', () => {
    const file = input.files && input.files[0];
    input.value = '';
    if (file) onPick(file);
  });
  return input;
}

function loadBitmap(file) {
  if (window.createImageBitmap) {
    return createImageBitmap(file).catch(() => loadImg(file));
  }
  return loadImg(file);
}

function loadImg(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => { URL.revokeObjectURL(url); resolve(img); };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('这张图读不出来，换一张试试')); };
    img.src = url;
  });
}

async function compress(file) {
  try {
    const src = await loadBitmap(file);
    const sw = src.width || src.naturalWidth || 0;
    const sh = src.height || src.naturalHeight || 0;
    if (!sw || !sh) return file;
    const scale = Math.min(1, MAX_EDGE / Math.max(sw, sh));
    const w = Math.max(1, Math.round(sw * scale));
    const h = Math.max(1, Math.round(sh * scale));
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx2d = canvas.getContext('2d');
    if (!ctx2d) return file;
    ctx2d.drawImage(src, 0, 0, w, h);
    if (typeof src.close === 'function') src.close();
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.85));
    if (!blob) return file;
    return new File([blob], 'room.jpg', { type: 'image/jpeg' });
  } catch {
    return file;
  }
}

export async function fileFromUrl(url, name = 'room.jpg') {
  const res = await fetch(url);
  if (!res.ok) throw new Error('这张图片没读到，换一张试试');
  const blob = await res.blob();
  return new File([blob], name, { type: blob.type || 'image/jpeg' });
}

// ---------------------------------------------------------------- 浮窗内容
export function mountUploadSheetBody(panel, ctx, opts = {}) {
  const { el, icon, axingSay } = ctx.ui;
  const api = resolveApi(ctx);
  const offs = [];
  const on = (fn) => offs.push(fn);

  if (opts.chrome !== false) {
    panel.appendChild(el('div.ax-sheet__grip'));
    panel.appendChild(el('h2.sec-title', { text: '把家具搬进你家', style: 'font-size:21px;' }));
    panel.appendChild(el('p.sec-desc', {
      text: '拍一张完整的客厅，尽量把地面和墙面都拍进去，这样摆进去更准。',
      style: 'margin-bottom:6px;',
    }));
    // 修复手势文案矛盾：与 pointermove 的 e.clientY - startY > 60（下拉收起）完全一致
    panel.appendChild(el('p.tiny.muted', {
      text: '↓ 下拉顶部小横条或点空白处即可收起',
      style: 'text-align:center;margin:0 0 14px;letter-spacing:.02em;line-height:1.6;',
    }));
  }

  const stageImg = el('img', {
    alt: '我的客厅',
    style: 'position:absolute;inset:0;width:100%;height:100%;object-fit:contain;background:#fff;',
  });
  const stageHint = el('div.stage__hint', {}, [
    el('div', { text: '还没有客厅照' }),
    el('div.tiny', { text: '拍一张，或用下面的样板客厅 3 秒试摆' }),
  ]);
  const stage = el('div.stage', {}, [stageImg, stageHint]);
  panel.appendChild(stage);

  const roomNameLine = el('p.tiny.muted', { text: '', style: 'margin-top:8px;' });
  panel.appendChild(roomNameLine);

  // 多租户模式下展示《个保法》客厅照上传单独同意勾选（记录到 privacy_consent_logs）
  const consentKey = ctx.isMultiTenant
    ? `tenant:${(ctx.tenant && ctx.tenant.tenantSlug) || 'default'}:room-privacy-consent-v1`
    : '';
  let privacyAccepted = !ctx.isMultiTenant;
  if (ctx.isMultiTenant && consentKey) {
    try { privacyAccepted = localStorage.getItem(consentKey) === '1'; } catch { privacyAccepted = false; }
  }
  let consentCheckbox = null;
  if (ctx.isMultiTenant) {
    consentCheckbox = el('input', {
      type: 'checkbox',
      id: 'ax-room-privacy-consent',
      style: 'width:18px;height:18px;flex:0 0 auto;margin-top:2px;',
    });
    consentCheckbox.checked = privacyAccepted;
    consentCheckbox.addEventListener('change', async () => {
      privacyAccepted = Boolean(consentCheckbox.checked);
      try { localStorage.setItem(consentKey, privacyAccepted ? '1' : '0'); } catch { /* ignore */ }
      if (privacyAccepted && typeof api.recordPrivacyConsent === 'function') {
        try {
          await api.recordPrivacyConsent('room_photo_tryon', 'v1.0');
        } catch { /* ignore transient error; uploadRoom also passes privacyConsented=1 */ }
      }
    });
    panel.appendChild(el('label', {
      style: 'display:flex;align-items:flex-start;gap:8px;margin-top:12px;padding:10px 12px;border-radius:12px;background:var(--c-brand-soft,#F7F4EF);border:1px solid var(--c-stone,#D9D4CD);font-size:12.5px;line-height:1.55;cursor:pointer;',
    }, [
      consentCheckbox,
      el('span', {
        text: '【单独同意】我同意将本次上传的客厅实拍图仅用于本展厅境内合规 AI 家具试摆预览，超 90 天自动物理销毁，且可在「我的」页随时一键彻底删除。',
      }),
    ]));
  }

  const camInput = fileInput(true, (f) => handleFile(f));
  const albumInput = fileInput(false, (f) => handleFile(f));
  const guardConsentClick = (e) => {
    if (ctx.isMultiTenant && !privacyAccepted) {
      e.preventDefault();
      ctx.toast('请先勾选上方《客厅照片隐私处理单独同意》后再上传自家客厅照');
      if (consentCheckbox) consentCheckbox.focus();
    }
  };
  const camBtn = el('label.btn.btn--apricot.btn--lg.btn--block', { onclick: guardConsentClick }, [icon('camera'), '拍一张客厅照', camInput]);
  const albumBtn = el('label.btn.btn--lg.btn--block', { onclick: guardConsentClick }, [icon('image'), '从相册选择', albumInput]);
  panel.appendChild(el('div.stack--sm', { style: 'margin-top:12px;' }, [camBtn, albumBtn]));

  const roomRow = el('div.row', { hidden: true }, [
    el('button.btn.btn--ghost.grow', { text: '↻ 重新拍照', style: 'min-height:44px;', onclick: () => camInput.click() }),
    el('button.btn.btn--apricot.grow', {
      text: '直接去试摆 →',
      style: 'min-height:44px;',
      onclick: () => {
        closeUploadSheet();
        ctx.go('view-tryon');
      },
    }),
  ]);
  panel.appendChild(roomRow);

  // 示例房间 / 样板客厅 3 秒直达
  const catRow = el('div.chip-scroll');
  const catWrap = el('div', { style: 'margin-top:18px;' }, [
    el('p.tiny.muted', { text: '没照片？用样板客厅 3 秒试摆', style: 'margin:0 0 8px;' }),
    catRow,
  ]);
  panel.appendChild(catWrap);

  const busyLine = el('div.loading-line', { text: '', style: 'margin-top:14px;' });
  panel.appendChild(busyLine);

  const sayBox = el('div', { style: 'margin-top:14px;' });
  panel.appendChild(sayBox);

  // 底部清晰隐私承诺
  panel.appendChild(el('div.ax-privacy-bar', {}, [
    icon('shield'),
    el('span', { text: '照片仅用于本次试摆，绝不公开，随时可删' }),
  ]));

  let cats = [];
  let pickedCat = null;
  let busy = false;

  function setBusy(onFlag, text) {
    busy = onFlag;
    busyLine.textContent = onFlag ? (text || '') : '';
    [camBtn, albumBtn].forEach((b) => {
      b.style.pointerEvents = onFlag ? 'none' : '';
      b.style.opacity = onFlag ? '.5' : '';
    });
  }

  function renderRoom() {
    const url = ctx.state.roomUrl;
    if (url) {
      stageImg.src = url;
      stageImg.hidden = false;
      stageHint.hidden = true;
      roomNameLine.textContent = `当前房间：${ctx.state.roomName || '我家客厅'}`;
      roomRow.hidden = false;
    } else {
      stageImg.hidden = true;
      stageImg.removeAttribute('src');
      stageHint.hidden = false;
      roomNameLine.textContent = '';
      roomRow.hidden = true;
    }
  }

  function paintCats() {
    const items = cats.length
      ? cats
      : MODEL_ROOMS.map((m) => ({ id: m.id, name: m.name, defaultRoom: m.url }));
    catRow.replaceChildren(...items.map((c) => {
      const active = pickedCat === c.id;
      const b = el('button.chip.row', { style: 'min-height:44px;align-items:center;gap:6px;' }, [
        el('img', {
          src: c.defaultRoom,
          alt: '',
          loading: 'lazy',
          onerror: (e) => { if (e && e.currentTarget) e.currentTarget.hidden = true; },
          style: 'width:22px;height:22px;border-radius:6px;object-fit:cover;flex:0 0 auto;',
        }),
        el('span', { text: c.name || c.id }),
      ]);
      b.className = `chip row${active ? ' active' : ''}`;
      b.addEventListener('click', () => pickCategory(c));
      return b;
    }));
  }

  async function pickCategory(c) {
    if (busy) return;
    pickedCat = c.id;
    paintCats();
    setBusy(true, '正在准备样板客厅…');
    try {
      const file = await fileFromUrl(c.defaultRoom);
      ctx.roomFile = file;
      ctx.setState({ roomUrl: c.defaultRoom, roomName: `样板客厅 · ${c.name || c.id}` });
      renderRoom();
      sayBox.replaceChildren(axingSay(`先用${c.name || '样板'}的房间试试，点「直接去试摆」我马上帮您摆进去。`, { small: true }));
      ctx.toast('已选样板客厅');
    } catch (err) {
      pickedCat = null;
      paintCats();
      ctx.toast(ctx.humanError(err));
    } finally {
      setBusy(false);
    }
  }

  async function handleFile(file) {
    if (busy) return;
    if (!/^image\//.test(file.type || '')) {
      ctx.toast('请选一张图片（客厅照片）');
      return;
    }
    if (file.size > MAX_BYTES) {
      ctx.toast('照片超过 15MB 了，换一张小一点的');
      return;
    }
    setBusy(true, '正在上传照片…');
    let uploaded = file;
    try {
      uploaded = await compress(file);
      const data = await api.uploadRoom(uploaded, {
        phone: ctx.state.phone,
        productId: ctx.state.productId,
        privacyConsented: ctx.isMultiTenant ? privacyAccepted : false,
      });
      ctx.roomFile = uploaded;
      ctx.setState({ roomUrl: data.url, roomName: '我家客厅' });
      renderRoom();
      const who = ctx.state.productName
        ? `我先把「${ctx.state.productName}」给你摆进去看看。`
        : '接着选件家具，我帮你摆进去看看。';
      sayBox.replaceChildren(axingSay(`拍得真清楚！${who}`));
      setTimeout(() => {
        closeUploadSheet();
        ctx.go('view-tryon');
      }, 700);
    } catch (err) {
      ctx.toast(ctx.humanError(err));
      setBusy(false);
    }
  }

  renderRoom();
  paintCats();
  (async () => {
    try {
      const data = await api.categories();
      cats = ((data && data.categories) || []).filter((c) => c.enabled !== false && c.defaultRoom);
    } catch {
      cats = [];
    }
    paintCats();

    const pre = ctx.roomFile;
    if (pre && !ctx.state.roomUrl) {
      ctx.roomFile = null;
      handleFile(pre);
      return;
    }

    const want = ctx.state && ctx.state.sampleCategoryId;
    const hit = want ? cats.find((c) => c.id === want) : null;
    if (hit && !ctx.state.roomUrl) pickCategory(hit);
  })();

  on(ctx.on('state:changed', renderRoom));

  return () => {
    offs.forEach((off) => { try { off(); } catch { /* ignore */ } });
    offs.length = 0;
    bodyCleanup = null;
  };
}
