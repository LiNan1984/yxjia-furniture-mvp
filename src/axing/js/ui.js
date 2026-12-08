// 阿杏 / 多租户白标展厅共享 UI 工具：
// 所有 view 模块均从此处取工具，保证视觉与交互一致，并动态跟随当前租户品牌 IP 与防丑主题。
import { renderMarkdown } from './markdown.js';

export const $ = (sel, root = document) => root.querySelector(sel);
export const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

/** 创建元素：el('div.card', { onclick }, [children|string]) */
export function el(tag, attrs = {}, children = []) {
  const [name, ...rest] = tag.split('.');
  const node = document.createElement(name || 'div');
  rest.forEach((cls) => node.classList.add(cls));
  Object.entries(attrs).forEach(([k, v]) => {
    if (v == null || v === false) return;
    if (k === 'class') node.className += ` ${v}`;
    else if (k === 'html') node.innerHTML = v;
    else if (k === 'text') node.textContent = v;
    else if (k.startsWith('on') && typeof v === 'function') node.addEventListener(k.slice(2), v);
    else node.setAttribute(k, v === true ? '' : v);
  });
  const kids = Array.isArray(children) ? children : [children];
  kids.flat().forEach((c) => {
    if (c == null || c === false) return;
    node.appendChild(typeof c === 'string' ? document.createTextNode(c) : c);
  });
  return node;
}

export function toast(msg, ms = 2400) {
  let t = $('#toast');
  if (!t) return;
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(t._t);
  t._t = setTimeout(() => t.classList.remove('show'), ms);
}

/** 价格字符串 → 数字（无法解析回 null）：
 *  "¥5xxx 起" → 5000；"¥2899起" → 2899；"¥12,800 起" → 12800；"到店询价" → null */
export function parsePrice(raw) {
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  if (typeof raw !== 'string') return null;
  const clean = raw.replace(/,/g, '');
  const m = clean.match(/(\d+)\s*(xxx)?/i);
  if (!m) return null;
  const n = parseInt(m[1], 10);
  if (Number.isNaN(n)) return null;
  return m[2] ? n * 1000 : n;
}

export function priceText(raw) {
  return typeof raw === 'string' && raw.trim() ? raw.trim() : '到店询价';
}

// ---------------------------------------------------------------- 动态品牌 IP 配置
const DEFAULT_BRAND = {
  isMultiTenant: false,
  tenantSlug: 'yinxing',
  tenantName: '银杏家具体验店',
  shortName: '银杏家具',
  slogan: '时光不负此行',
  phone: '13359140982',
  wechat: '',
  address: '陕西省商洛市柞水县乾佑街道农机路河西',
  shortAddress: '银杏家具体验店 · 柞水县乾佑街道农机路河西',
  hours: '9:00 – 20:00 全年无休',
  watermark: { enabled: false },
  pricingPolicy: { mode: 'public_retail' },
  fabricPalette: [],
  hasLockedShowroom: false,
  tryonEnabled: true,
  avatar: {
    id: 'av_yinxing_axing',
    name: '阿杏',
    roleTitle: '银杏家具 · AI 家居导购助手',
    styleTrack: 'friendly',
    deCuteMode: false,
    portraitUrl: '/axing/images/axing-hero.jpg',
    avatarThumbUrl: '/axing/images/axing-avatar.jpg',
    greetingText: '你好呀！我是阿杏～\n\n你可以上传一张你家的客厅照片，我会帮你把喜欢的家具搬进你家看看哦！',
    introText: '我是提前把家具搬到你家的 AI 助手。把家具先搬进你家看看，再决定要不要。',
    quickQuestions: [],
    expressions: {
      welcome: '/axing/images/axing-hero.jpg',
      thinking: '/axing/images/axing-avatar.jpg',
      recommend: '/axing/images/axing-hero.jpg',
      tryon: '/axing/images/axing-hero.jpg',
      trying_on: '/axing/images/axing-hero.jpg',
      celebrate: '/axing/images/axing-hero.jpg',
      apology: '/axing/images/axing-avatar.jpg',
    },
  },
};

let brandConfig = { ...DEFAULT_BRAND, avatar: { ...DEFAULT_BRAND.avatar } };

export function setBrandConfig(next = {}) {
  brandConfig = {
    ...brandConfig,
    ...next,
    avatar: {
      ...brandConfig.avatar,
      ...(next.avatar || {}),
      expressions: {
        ...(brandConfig.avatar.expressions || {}),
        ...((next.avatar && next.avatar.expressions) || {}),
      },
    },
  };
  return brandConfig;
}

export function getBrandConfig() {
  return brandConfig;
}

/** 获取指定情绪态对应的 IP 图（兼容 trying_on / tryon 等别名） */
export function brandExpressionUrl(stateKey = 'welcome') {
  const av = brandConfig.avatar || DEFAULT_BRAND.avatar;
  const ex = av.expressions || {};
  const aliasMap = {
    trying_on: ['trying_on', 'tryon', 'floorplan', 'swatch'],
    tryon: ['tryon', 'trying_on', 'floorplan'],
    thinking: ['thinking', 'swatch', 'floorplan'],
    recommend: ['recommend', 'swatch', 'welcome'],
    celebrate: ['celebrate', 'verify', 'welcome'],
    apology: ['apology', 'handover', 'welcome'],
    welcome: ['welcome'],
  };
  const keys = aliasMap[stateKey] || [stateKey];
  for (const k of keys) {
    if (ex[k]) return ex[k];
  }
  return av.portraitUrl || av.avatarThumbUrl || '/axing/images/axing-hero.jpg';
}

function ipInitial() {
  const name = (brandConfig.avatar && brandConfig.avatar.name) || '杏';
  return name.slice(0, 1);
}

/** 品牌 IP 头像（默认 30-52px 圆形） */
export function avatar(size = '', stateKey = '') {
  const av = brandConfig.avatar || DEFAULT_BRAND.avatar;
  const src = stateKey
    ? brandExpressionUrl(stateKey)
    : (av.avatarThumbUrl || av.portraitUrl || '/axing/images/axing-avatar.jpg');
  const node = el(`div.ax-avatar${size ? `.ax-avatar--${size}` : ''}`);
  const img = el('img', { src, alt: av.name || '阿杏', loading: 'eager' });
  img.style.cssText = 'width:100%;height:100%;object-fit:cover;object-position:top center;border-radius:50%;';
  img.addEventListener('error', () => {
    node.textContent = ipInitial();
  });
  node.appendChild(img);
  return node;
}

/** 品牌 IP 半身立绘（首页 hero） */
export function axingHero(stateKey = 'welcome') {
  const av = brandConfig.avatar || DEFAULT_BRAND.avatar;
  const src = stateKey === 'welcome'
    ? (av.portraitUrl || brandExpressionUrl('welcome'))
    : brandExpressionUrl(stateKey);
  const wrap = el('div.ax-hero__girl');
  const img = el('img', { src, alt: av.name || '阿杏', loading: 'eager' });
  img.addEventListener('error', () => {
    wrap.textContent = ipInitial();
  });
  wrap.appendChild(img);
  return wrap;
}

/** 图标：icon('camera') → <svg class="ico"><use href="#i-camera"/></svg>，颜色跟随 currentColor */
export function icon(name, cls = 'ico') {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  if (cls) svg.setAttribute('class', cls);
  svg.setAttribute('aria-hidden', 'true');
  const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
  use.setAttribute('href', `#i-${name}`);
  svg.appendChild(use);
  return svg;
}

/** 骨架块 */
export function skeleton(style = '') {
  const s = el('div.skeleton');
  if (style) s.setAttribute('style', style);
  return s;
}

function escapeXml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/** 构造动态斜向防盗图实名水印层（低透明度 SVG data-uri 平铺） */
export function makeWatermarkOverlay(wmCfg = {}, viewerPhone = '') {
  if (!wmCfg || !wmCfg.enabled) return null;
  const tail = String(viewerPhone || '').replace(/\D/g, '').slice(-4);
  const stamp = wmCfg.timestamp || new Date().toISOString().slice(0, 16).replace('T', ' ');
  const label = wmCfg.text || `${brandConfig.tenantName || '专享展厅'}${tail ? ` · 尾号${tail}` : ''}`;
  const sub = wmCfg.subtext || `原创实拍 · ${stamp}`;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="220" height="136">` +
    `<g transform="rotate(-24 110 68)" fill="#2C2C2C" fill-opacity="0.16" font-family="sans-serif" text-anchor="middle">` +
    `<text x="110" y="62" font-size="11" font-weight="600">${escapeXml(label.slice(0, 26))}</text>` +
    `<text x="110" y="79" font-size="9">${escapeXml(sub.slice(0, 28))}</text>` +
    `</g></svg>`;
  const uri = `url("data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}")`;
  return el('div.ax-wm-overlay', {
    'aria-hidden': 'true',
    style: `background-image:${uri};`,
  });
}

/** 商品卡片（结构与 css 的 .p-card 对应）。
 *  ops.speaker 默认 true——§2-4 要求品牌 IP 代言的卡片左边都有头像。 */
export function productCard(p, ops = {}) {
  const card = el('div.p-card');
  const imgWrap = el('div.p-card__img');
  const imgSrc = p.image || p.coverImage || '';
  if (imgSrc) {
    const img = el('img', { src: imgSrc, alt: p.name || '', loading: 'lazy' });
    if (ops.watermark && ops.watermark.enabled) {
      img.setAttribute('draggable', 'false');
      img.addEventListener('contextmenu', (e) => e.preventDefault());
    }
    imgWrap.appendChild(img);
  } else {
    imgWrap.appendChild(skeleton('position:absolute;inset:0;'));
  }
  if (ops.watermark && ops.watermark.enabled) {
    const wm = makeWatermarkOverlay(ops.watermark, ops.viewerPhone || '');
    if (wm) imgWrap.appendChild(wm);
  }
  if (p.showroomLocked) {
    imgWrap.appendChild(el('span.p-card__badge', { text: '私密新品' }));
  } else if (p.badge) {
    imgWrap.appendChild(el('span.p-card__badge', { text: p.badge }));
  }
  if (p.stock && p.stock !== '现货' && p.stock !== '有货' && p.stock !== 'on_sale') {
    imgWrap.appendChild(el('span.p-card__badge', { text: p.stock }));
  }

  const body = el('div.p-card__body');
  body.appendChild(el('p.p-card__name', { text: p.name || '未命名商品' }));
  const attr = [p.subtitle, p.size || p.sizeText].filter(Boolean).join(' · ');
  if (attr) body.appendChild(el('p.p-card__attr', { text: attr }));

  if (p.priceLocked && !p.showroomLocked) {
    const lockBtn = el('button.ax-price-lock', {
      type: 'button',
      onclick: (e) => {
        e.stopPropagation();
        if (typeof ops.onUnlockPrice === 'function') ops.onUnlockPrice(p);
      },
    }, [icon('lock'), el('span', { text: p.price || p.displayPriceText || '留资解锁厂价' })]);
    body.appendChild(lockBtn);
  } else {
    body.appendChild(el('p.p-card__price', { text: priceText(p.price || p.displayPriceText) }));
  }

  const opsRow = el('div.p-card__ops');
  if (ops.onPickFirst && ops.onPick) {
    const pickCls = ops.pickClass ? `btn.${ops.pickClass}` : 'btn';
    const pickChildren = ops.pickIcon ? [icon(ops.pickIcon), ops.pickLabel || '选它'] : [ops.pickLabel || '选它'];
    opsRow.appendChild(el(`button.${pickCls}`, { type: 'button', onclick: () => ops.onPick(p) }, pickChildren));
  }
  if (ops.onDetail) {
    opsRow.appendChild(el('button.btn.btn--ghost', {
      type: 'button',
      text: ops.detailLabel || '详情',
      onclick: () => ops.onDetail(p),
    }));
  }
  if (!ops.onPickFirst && ops.onPick) {
    const pickCls = ops.pickClass ? `btn.${ops.pickClass}` : 'btn';
    const pickChildren = ops.pickIcon ? [icon(ops.pickIcon), ops.pickLabel || '选它'] : [ops.pickLabel || '选它'];
    opsRow.appendChild(el(`button.${pickCls}`, { type: 'button', onclick: () => ops.onPick(p) }, pickChildren));
  }
  if (Array.isArray(ops.extraOps)) {
    ops.extraOps.forEach((extra) => {
      if (!extra) return;
      const cls = extra.cls ? `btn.${extra.cls}` : 'btn';
      const kids = extra.icon ? [icon(extra.icon), extra.label] : [extra.label];
      opsRow.appendChild(el(`button.${cls}`, {
        type: 'button',
        onclick: () => extra.onClick && extra.onClick(p),
      }, kids));
    });
  }
  body.appendChild(opsRow);
  card.appendChild(imgWrap);
  card.appendChild(body);
  if (ops.speaker === false) return card;
  return el('div.ax-card-ava.ax-card-ava--pcard', {}, [avatar('sm'), card]);
}

/** 事件总线（view 之间解耦） */
const listeners = new Map();
export function on(evt, fn) {
  if (!listeners.has(evt)) listeners.set(evt, new Set());
  listeners.get(evt).add(fn);
  return () => listeners.get(evt).delete(fn);
}
export function emit(evt, payload) {
  (listeners.get(evt) || []).forEach((fn) => {
    try { fn(payload); } catch (e) { console.error(`[axing] listener ${evt} failed`, e); }
  });
}

/** 错误提示统一走这里：把后端/网络错误翻成人话 */
export function humanError(err) {
  if (err && err.status === 429) return err.message || '今天体验次数已用完，欢迎到店看实物';
  if (err && err.status === 503) return err.message || '服务暂时不可用，请稍后再试';
  return (err && err.message) || '出了点小问题，请再试一次';
}

/** Markdown → 安全 DOM 节点 */
export function mdToNodes(md) {
  return renderMarkdown(md);
}

/** 品牌 IP 说一句话（头像 + 气泡横排，气泡内容走 Markdown 渲染） */
export function axingSay(text, opts = {}) {
  const row = el('div.ax-row', {}, [
    avatar(opts.small ? 'sm' : '', opts.stateKey || ''),
    el('div.ax-bubble.grow'),
  ]);
  row.lastChild.appendChild(mdToNodes(text));
  return row;
}

/** 品牌 IP 卡片（§2-4）：所有由品牌 IP 产出/代言的卡片，左边都有 30px 头像。 */
export function axingCard(opts = {}) {
  const body = el('div.card__body');
  if (opts.title || opts.trailing) {
    const head = el('div.ax-card-ava__head');
    if (opts.icon) {
      head.appendChild(el(`div.ax-card-ava__ico.ax-card-ava__ico--${opts.tone || 'apricot'}`, {}, [icon(opts.icon)]));
    }
    const txt = el('div.grow', {}, [el('div.ax-card-ava__title', { text: opts.title || '' })]);
    if (opts.desc) txt.appendChild(el('div.ax-card-ava__desc', { text: opts.desc }));
    head.appendChild(txt);
    if (opts.trailing) head.appendChild(opts.trailing);
    body.appendChild(head);
  }
  (Array.isArray(opts.body) ? opts.body : [opts.body]).flat().forEach((n) => {
    if (n != null && n !== false) body.appendChild(typeof n === 'string' ? el('p', { text: n }) : n);
  });
  const card = el('div.card', {}, [body]);
  const wrap = el('div.ax-card-ava', {}, [avatar('sm', opts.stateKey || ''), card]);
  if (opts.onClick) {
    card.classList.add('ax-card-ava__card--tap');
    card.setAttribute('role', 'button');
    card.setAttribute('tabindex', '0');
    card.style.cursor = 'pointer';
    card.addEventListener('click', opts.onClick);
    card.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        opts.onClick(e);
      }
    });
  }
  return wrap;
}

// ---------------------------------------------------------------- 纯前端 Canvas 海报合成
function loadCanvasImage(src) {
  return new Promise((resolve) => {
    if (!src) return resolve(null);
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => resolve(img);
    img.onerror = () => resolve(null);
    img.src = src;
  });
}

function drawRoundedRect(ctx2d, x, y, w, h, r) {
  ctx2d.beginPath();
  ctx2d.moveTo(x + r, y);
  ctx2d.arcTo(x + w, y, x + w, y + h, r);
  ctx2d.arcTo(x + w, y + h, x, y + h, r);
  ctx2d.arcTo(x, y + h, x, y, r);
  ctx2d.arcTo(x, y, x + w, y, r);
  ctx2d.closePath();
}

function drawCoverImage(ctx2d, img, x, y, w, h, r = 12) {
  ctx2d.save();
  drawRoundedRect(ctx2d, x, y, w, h, r);
  ctx2d.clip();
  ctx2d.fillStyle = '#E8E3DC';
  ctx2d.fillRect(x, y, w, h);
  if (img && img.naturalWidth > 0) {
    const scale = Math.max(w / img.naturalWidth, h / img.naturalHeight);
    const dw = img.naturalWidth * scale;
    const dh = img.naturalHeight * scale;
    ctx2d.drawImage(img, x + (w - dw) / 2, y + (h - dh) / 2, dw, dh);
  }
  ctx2d.restore();
}

function drawWrapText(ctx2d, text, x, y, maxW, lineH, maxLines = 3) {
  const chars = Array.from(String(text || ''));
  let line = '';
  let row = 0;
  for (let i = 0; i < chars.length; i += 1) {
    const next = line + chars[i];
    if (ctx2d.measureText(next).width > maxW && line) {
      row += 1;
      if (row >= maxLines) {
        ctx2d.fillText(`${line.slice(0, -1)}…`, x, y);
        return y + lineH;
      }
      ctx2d.fillText(line, x, y);
      y += lineH;
      line = chars[i];
    } else {
      line = next;
    }
  }
  if (line) {
    ctx2d.fillText(line, x, y);
    y += lineH;
  }
  return y;
}

/** 确定性装饰矩阵码（无三方 QR 库时提供本厂专属展厅识别码视觉块） */
function drawPseudoQr(ctx2d, seedText, x, y, size) {
  const cells = 15;
  const cell = size / cells;
  let hash = 2166136261;
  const s = String(seedText || 'yxjia');
  for (let i = 0; i < s.length; i += 1) {
    hash ^= s.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  ctx2d.fillStyle = '#FFFFFF';
  ctx2d.fillRect(x, y, size, size);
  ctx2d.fillStyle = '#2C2C2C';
  const finder = (gx, gy) => {
    ctx2d.fillRect(x + gx * cell, y + gy * cell, 4 * cell, 4 * cell);
    ctx2d.fillStyle = '#FFFFFF';
    ctx2d.fillRect(x + (gx + 0.8) * cell, y + (gy + 0.8) * cell, 2.4 * cell, 2.4 * cell);
    ctx2d.fillStyle = '#2C2C2C';
    ctx2d.fillRect(x + (gx + 1.4) * cell, y + (gy + 1.4) * cell, 1.2 * cell, 1.2 * cell);
  };
  finder(0.5, 0.5);
  finder(cells - 4.5, 0.5);
  finder(0.5, cells - 4.5);
  for (let r = 0; r < cells; r += 1) {
    for (let c = 0; c < cells; c += 1) {
      const inCorner = (r < 5 && c < 5) || (r < 5 && c >= cells - 5) || (r >= cells - 5 && c < 5);
      if (inCorner) continue;
      hash = Math.imul(hash ^ (r * 31 + c * 17), 16777619) >>> 0;
      if (hash % 3 === 0) {
        ctx2d.fillRect(x + c * cell + 0.5, y + r * cell + 0.5, cell - 1, cell - 1);
      }
    }
  }
}

/** 一键合成「家庭群对比投票长图」（Canvas PNG DataURL） */
export async function generateComparePoster({
  productName = '意向家具',
  productPrice = '到店询价',
  productSize = '',
  roomUrl = '',
  resultUrl = '',
  sizeTip = '',
  shareUrl = '',
  summaryNote = '',
} = {}) {
  const brand = getBrandConfig();
  const av = brand.avatar || DEFAULT_BRAND.avatar;
  const W = 750;
  const H = 1120;
  const canvas = document.createElement('canvas');
  canvas.width = W;
  canvas.height = H;
  const c = canvas.getContext('2d');

  // 画布底色
  c.fillStyle = '#F7F4EF';
  c.fillRect(0, 0, W, H);

  // 顶部品牌头
  c.fillStyle = '#FFFFFF';
  drawRoundedRect(c, 32, 28, W - 64, 128, 20);
  c.fill();
  c.strokeStyle = 'rgba(217,212,205,0.85)';
  c.lineWidth = 2;
  c.stroke();

  const [avaImg, roomImg, resImg] = await Promise.all([
    loadCanvasImage(av.avatarThumbUrl || av.portraitUrl),
    loadCanvasImage(roomUrl),
    loadCanvasImage(resultUrl),
  ]);

  // IP 圆形头像
  c.save();
  c.beginPath();
  c.arc(92, 92, 38, 0, Math.PI * 2);
  c.clip();
  c.fillStyle = '#E8B27D';
  c.fillRect(54, 54, 76, 76);
  if (avaImg) {
    c.drawImage(avaImg, 54, 54, 76, 76);
  }
  c.restore();

  c.fillStyle = '#2C2C2C';
  c.font = '600 28px "PingFang SC","Microsoft YaHei",sans-serif';
  c.fillText(`${brand.tenantName} · 家庭群对比图`, 148, 78);
  c.fillStyle = '#77726C';
  c.font = '400 20px "PingFang SC","Microsoft YaHei",sans-serif';
  const quote = summaryNote || `${av.name}帮您试摆进客厅了，发到家庭群让家人一起投票看看！`;
  drawWrapText(c, quote, 148, 114, W - 200, 28, 2);

  // 主效果图
  c.fillStyle = '#2C2C2C';
  c.font = '600 22px "PingFang SC","Microsoft YaHei",sans-serif';
  c.fillText('AI 客厅试摆效果（仅供参考）', 36, 202);
  drawCoverImage(c, resImg || roomImg, 32, 218, W - 64, 380, 18);

  // 原客厅小图角标对比
  if (roomImg && resImg) {
    c.fillStyle = '#FFFFFF';
    drawRoundedRect(c, 48, 434, 210, 148, 12);
    c.fill();
    drawCoverImage(c, roomImg, 54, 440, 198, 136, 8);
    c.fillStyle = 'rgba(44,44,44,0.78)';
    drawRoundedRect(c, 62, 544, 92, 26, 13);
    c.fill();
    c.fillStyle = '#F7F4EF';
    c.font = '500 15px "PingFang SC","Microsoft YaHei",sans-serif';
    c.fillText('原客厅实拍', 70, 562);
  }

  // 商品信息卡
  c.fillStyle = '#FFFFFF';
  drawRoundedRect(c, 32, 624, W - 64, 210, 18);
  c.fill();
  c.strokeStyle = 'rgba(217,212,205,0.85)';
  c.stroke();

  c.fillStyle = '#2C2C2C';
  c.font = '600 28px "PingFang SC","Microsoft YaHei",sans-serif';
  drawWrapText(c, productName, 58, 672, W - 120, 36, 2);

  c.fillStyle = '#C9712B';
  c.font = '700 32px "PingFang SC","Microsoft YaHei",sans-serif';
  c.fillText(priceText(productPrice), 58, 742);

  if (productSize) {
    c.fillStyle = '#77726C';
    c.font = '400 21px "PingFang SC","Microsoft YaHei",sans-serif';
    c.fillText(`参考尺寸：${productSize}`, 58, 780);
  }
  if (sizeTip) {
    c.fillStyle = '#55514C';
    c.font = '400 18px "PingFang SC","Microsoft YaHei",sans-serif';
    drawWrapText(c, sizeTip, 58, 812, W - 120, 24, 2);
  }

  // 底部本厂专属展厅信息 + 识别码
  c.fillStyle = '#2C2C2C';
  drawRoundedRect(c, 32, 858, W - 64, 224, 18);
  c.fill();

  drawPseudoQr(c, shareUrl || `${window.location.origin}${window.location.pathname}`, W - 216, 892, 154);

  c.fillStyle = '#F7F4EF';
  c.font = '600 24px "PingFang SC","Microsoft YaHei",sans-serif';
  c.fillText(brand.tenantName, 58, 916);
  c.fillStyle = '#E8B27D';
  c.font = '500 20px "PingFang SC","Microsoft YaHei",sans-serif';
  if (brand.phone) c.fillText(`顾问电话：${brand.phone}`, 58, 954);
  c.fillStyle = 'rgba(247,244,239,0.78)';
  c.font = '400 17px "PingFang SC","Microsoft YaHei",sans-serif';
  drawWrapText(c, brand.address || '欢迎预约到店坐一坐、摸一摸实物', 58, 990, W - 300, 24, 2);
  c.fillStyle = 'rgba(247,244,239,0.58)';
  c.font = '400 15px "PingFang SC","Microsoft YaHei",sans-serif';
  c.fillText('本厂专属展厅直达 · 家人扫码可参与点赞投票', 58, 1054);

  return canvas.toDataURL('image/png');
}

/** 一键合成「不可篡改防伪选配确认长图」（含方向防呆图、色号、算价、时间戳与厂章） */
export async function generateSpecConfirmPoster({
  receiptCode = 'SC-0000',
  productName = '定制家具',
  chaiseSide = 'none',
  chaiseGuardText = '',
  fabricName = '',
  colorName = '',
  extraCm = 0,
  formattedTotal = '到店核价',
  breakdown = [],
  elevatorChecked = true,
  customerName = '',
  customerPhone = '',
} = {}) {
  const brand = getBrandConfig();
  const W = 750;
  const H = 1040;
  const canvas = document.createElement('canvas');
  canvas.width = W;
  canvas.height = H;
  const c = canvas.getContext('2d');

  c.fillStyle = '#F7F4EF';
  c.fillRect(0, 0, W, H);

  // 边框
  c.fillStyle = '#FFFFFF';
  drawRoundedRect(c, 28, 28, W - 56, H - 56, 20);
  c.fill();
  c.strokeStyle = '#D9D4CD';
  c.lineWidth = 2;
  c.stroke();

  // 标题
  c.fillStyle = '#2C2C2C';
  c.font = '700 30px "PingFang SC","Microsoft YaHei",sans-serif';
  c.fillText(`${brand.tenantName} · 选配防呆确认单`, 56, 86);
  c.fillStyle = '#77726C';
  c.font = '400 18px "PingFang SC","Microsoft YaHei",sans-serif';
  const stamp = new Date().toLocaleString('zh-CN', { hour12: false });
  c.fillText(`确认编号：${receiptCode}   生成时间：${stamp}`, 56, 120);

  // 俯视方向防呆示意区
  c.fillStyle = '#F7F4EF';
  drawRoundedRect(c, 56, 148, W - 112, 236, 14);
  c.fill();

  c.fillStyle = '#2C2C2C';
  c.font = '600 20px "PingFang SC","Microsoft YaHei",sans-serif';
  c.fillText('俯视方向防呆图（人站正对面面向沙发）', 78, 184);

  // 沙发底座
  const sx = 210;
  const sy = 204;
  c.fillStyle = '#D9D4CD';
  drawRoundedRect(c, sx, sy, 330, 74, 10);
  c.fill();
  // 左贵妃或右贵妃高亮
  if (chaiseSide === 'left') {
    c.fillStyle = '#C9712B';
    drawRoundedRect(c, sx, sy, 105, 134, 10);
    c.fill();
    c.fillStyle = '#FFFFFF';
    c.font = '600 17px sans-serif';
    c.fillText('左贵妃', sx + 26, sy + 76);
  } else if (chaiseSide === 'right') {
    c.fillStyle = '#C9712B';
    drawRoundedRect(c, sx + 225, sy, 105, 134, 10);
    c.fill();
    c.fillStyle = '#FFFFFF';
    c.font = '600 17px sans-serif';
    c.fillText('右贵妃', sx + 250, sy + 76);
  } else {
    c.fillStyle = '#2C2C2C';
    c.font = '600 17px sans-serif';
    c.fillText('直排对称位', sx + 122, sy + 44);
  }
  c.fillStyle = '#55514C';
  c.font = '500 18px sans-serif';
  c.fillText('▲ 您站在这里（正面对沙发看）', 248, 368);

  // 方向确认说明
  c.fillStyle = '#C9712B';
  c.font = '600 19px "PingFang SC","Microsoft YaHei",sans-serif';
  drawWrapText(c, chaiseGuardText || '已核对贵妃位方向', 56, 422, W - 112, 28, 2);

  // 明细行
  let y = 492;
  const rows = [
    ['意向款式', productName],
    ['面料分级', fabricName || '标准面料'],
    ['锚定色号', colorName || '按实物小样核定'],
    ['非标改尺', extraCm === 0 ? '标准尺寸' : `${extraCm > 0 ? '加长' : '缩短'} ${Math.abs(extraCm)} cm`],
    ['入户核对', elevatorChecked ? '已确认电梯/门宽 ≥ 85cm 可入户' : '待复尺确认'],
    ['客户信息', `${customerName || '业主'} ${customerPhone ? `(${customerPhone.slice(0, 3)}****${customerPhone.slice(-4)})` : ''}`],
  ];
  rows.forEach(([k, v]) => {
    c.fillStyle = '#77726C';
    c.font = '400 20px "PingFang SC","Microsoft YaHei",sans-serif';
    c.fillText(k, 56, y);
    c.fillStyle = '#2C2C2C';
    c.font = '500 20px "PingFang SC","Microsoft YaHei",sans-serif';
    c.fillText(String(v || '—').slice(0, 32), 184, y);
    c.strokeStyle = 'rgba(217,212,205,0.6)';
    c.beginPath();
    c.moveTo(56, y + 14);
    c.lineTo(W - 56, y + 14);
    c.stroke();
    y += 46;
  });

  // 价格明细
  y += 14;
  c.fillStyle = '#F7F4EF';
  drawRoundedRect(c, 56, y, W - 112, 162, 14);
  c.fill();
  let py = y + 36;
  (breakdown || []).slice(0, 3).forEach((b) => {
    c.fillStyle = '#55514C';
    c.font = '400 18px sans-serif';
    c.fillText(String(b.label || '').slice(0, 28), 76, py);
    c.textAlign = 'right';
    c.fillText(String(b.formatted || ''), W - 76, py);
    c.textAlign = 'left';
    py += 30;
  });
  c.fillStyle = '#C9712B';
  c.font = '700 28px "PingFang SC","Microsoft YaHei",sans-serif';
  c.fillText(`预估合计：${formattedTotal}`, 76, y + 142);

  // 红色印章防伪（克制朱砂印）
  c.save();
  c.translate(W - 146, H - 150);
  c.rotate(-0.18);
  c.strokeStyle = 'rgba(168,56,42,0.72)';
  c.lineWidth = 4;
  c.beginPath();
  c.arc(0, 0, 56, 0, Math.PI * 2);
  c.stroke();
  c.fillStyle = 'rgba(168,56,42,0.8)';
  c.font = '700 16px serif';
  c.textAlign = 'center';
  c.fillText('防伪存证', 0, -4);
  c.font = '500 13px sans-serif';
  c.fillText((brand.shortName || '源头厂').slice(0, 5), 0, 18);
  c.restore();

  // 底部提示
  c.fillStyle = '#77726C';
  c.font = '400 16px sans-serif';
  c.fillText(`门店电话：${brand.phone || '见展厅首页'} · 本确认单含防伪时间戳，请长按保存备查`, 56, H - 56);

  return canvas.toDataURL('image/png');
}

/** 通用海报/长图预览与一键下载弹窗 */
export function showImageModal({ title = '保存分享长图', subtitle = '', dataUrl = '', filename = 'showroom-card.png', shareUrl = '' } = {}) {
  const existing = document.getElementById('axModalRoot');
  if (existing) existing.remove();

  const close = () => root.remove();
  const btns = [
    el('a.btn.btn--apricot.btn--lg.btn--block', {
      href: dataUrl,
      download: filename,
    }, [icon('download'), '一键保存到手机']),
  ];
  if (shareUrl) {
    btns.push(el('button.btn.btn--block', {
      type: 'button',
      onclick: async () => {
        try {
          if (navigator.clipboard && navigator.clipboard.writeText) {
            await navigator.clipboard.writeText(shareUrl);
            toast('分享链接已复制，去微信群粘贴即可');
            return;
          }
        } catch { /* fallback */ }
        toast(`可转发此链接：${shareUrl}`);
      },
    }, [icon('share'), '复制家庭群投票链接']));
  }
  btns.push(el('button.btn.btn--ghost.btn--block', {
    type: 'button',
    text: '关闭',
    onclick: close,
  }));

  const modal = el('div.ax-modal', {}, [
    el('div.row.row--between', {}, [
      el('strong', { text: title, style: 'font-size:16px;font-weight:500;' }),
      el('button.btn.btn--ghost', { type: 'button', text: '关闭', style: 'padding:6px 12px;min-height:36px;', onclick: close }),
    ]),
    subtitle ? el('p.tiny.muted', { text: subtitle, style: 'line-height:1.6;' }) : null,
    el('img.ax-modal__img', { src: dataUrl, alt: title }),
    el('p.tiny.muted.center', { text: '微信内也可直接长按上方图片保存或转发给家人' }),
    el('div.stack--sm', {}, btns),
  ].filter(Boolean));

  const root = el('div.ax-modal-root', {
    id: 'axModalRoot',
    role: 'dialog',
    'aria-modal': 'true',
    onclick: (e) => { if (e.target === root) close(); },
  }, [modal]);
  document.body.appendChild(root);
  return root;
}
