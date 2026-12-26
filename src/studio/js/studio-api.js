/**
 * B 端商家工作台统一 API 客户端、色彩防丑引擎、纯 JS 真实 QR 码生成器与通用 UI 工具
 *
 * 严格零外部依赖（原生 ESM），自动携带 Authorization: Bearer <token> + Cookie 双通道会话。
 */

const TOKEN_STORAGE_KEY = 'pf_studio_token';

export const DEMO_TENANTS = [
  {
    slug: 'yinxing',
    name: '银杏家具·县城店',
    shortName: '银杏·县城体验店',
    phone: '13359140982',
    password: '123456',
    seedHex: '#C8A86B',
    badge: '零售体验店',
    desc: '亲民阿杏 · 现货引流 + 已认领慕野厂库',
  },
  {
    slug: 'longjiang-muye',
    name: '佛山龙江·慕野高定厂',
    shortName: '龙江·慕野高定厂',
    phone: '13900008888',
    password: '123456',
    seedHex: '#8B6F5C',
    badge: '源头高定厂',
    desc: '去萌主理人 · L0盲价 · 8899私密馆',
  },
  {
    slug: 'nankang-songhe',
    name: '江西南康·松鹤实木厂',
    shortName: '南康·松鹤实木厂',
    phone: '13900006666',
    password: '123456',
    seedHex: '#6B4E3D',
    badge: '源头实木厂',
    desc: '东方大匠印章 · 黑胡桃双角色矩阵',
  },
];

export const TENANT_TYPE_LABELS = {
  factory: '源头家具厂',
  retailer: '终端体验店',
  hybrid: '厂店一体',
};

export const CATEGORY_LABELS = {
  sofa: '沙发',
  bed: '双人床 / 软床',
  cabinet: '电视柜 / 柜类',
  table: '餐桌 / 茶几',
  chair: '单椅 / 休闲椅',
};

export const DEFAULT_FABRIC_PALETTE = [
  { code: 'A', name: 'A级纳米防猫抓科技布', surchargeRatio: 0, extraPer10cmFen: 28000, colors: ['月光米白', '云雾浅灰', '燕麦奶咖', '雾霾蓝'] },
  { code: 'B', name: 'B级高克重雪尼尔提花', surchargeRatio: 0.15, extraPer10cmFen: 35000, colors: ['奶油杏', '暖岩灰', '苔藓绿', '落日焦糖'] },
  { code: 'C', name: 'C级超纤生态纳帕皮', surchargeRatio: 0.30, extraPer10cmFen: 42000, colors: ['大象灰', '意式棕', '暖砂白', '雾蓝灰'] },
  { code: 'D', name: 'D级意大利进口头层纳帕牛皮', surchargeRatio: 0.55, extraPer10cmFen: 58000, colors: ['意式焦糖', '深邃炭咖', '象牙白', '复古马鞍棕'] },
];

// =====================================================================
// 1. 色彩防丑引擎（与服务端 src/platform/services/theme.js 算法字节级一致）
// =====================================================================
const SURFACE_PALETTES = {
  warm: { cream: '#F5F2EE', surfaceCard: '#FFFFFF', surfaceSoft: '#EFEAE3', stone: '#D9D4CD', gray: '#77726C', charcoal: '#2C2C2C' },
  cool: { cream: '#F4F5F6', surfaceCard: '#FFFFFF', surfaceSoft: '#ECEEEF', stone: '#D9D4CD', gray: '#77726C', charcoal: '#2C2C2C' },
  ivory: { cream: '#F7F5F0', surfaceCard: '#FFFFFF', surfaceSoft: '#F0ECE4', stone: '#D9D4CD', gray: '#77726C', charcoal: '#2C2C2C' },
};

function clamp(val, min, max) {
  return Math.min(max, Math.max(min, val));
}

export function normalizeHex(input, fallback = '#C8A86B') {
  if (typeof input !== 'string') return fallback;
  let hex = input.trim();
  if (!hex.startsWith('#')) hex = `#${hex}`;
  if (/^#[0-9a-fA-F]{3}$/.test(hex)) {
    hex = `#${hex[1]}${hex[1]}${hex[2]}${hex[2]}${hex[3]}${hex[3]}`;
  }
  if (!/^#[0-9a-fA-F]{6}$/.test(hex)) return fallback;
  return hex.toUpperCase();
}

export function hexToRgb(hex) {
  const clean = normalizeHex(hex).slice(1);
  return {
    r: parseInt(clean.slice(0, 2), 16),
    g: parseInt(clean.slice(2, 4), 16),
    b: parseInt(clean.slice(4, 6), 16),
  };
}

export function rgbToHex({ r, g, b }) {
  const toHex = (n) => clamp(Math.round(n), 0, 255).toString(16).padStart(2, '0');
  return `#${toHex(r)}${toHex(g)}${toHex(b)}`.toUpperCase();
}

export function hexToHsl(hex) {
  const { r: r255, g: g255, b: b255 } = hexToRgb(hex);
  const r = r255 / 255;
  const g = g255 / 255;
  const b = b255 / 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const delta = max - min;
  const l = (max + min) / 2;
  let h = 0;
  let s = 0;
  if (delta !== 0) {
    s = delta / (1 - Math.abs(2 * l - 1));
    if (max === r) h = ((g - b) / delta) % 6;
    else if (max === g) h = (b - r) / delta + 2;
    else h = (r - g) / delta + 4;
    h *= 60;
    if (h < 0) h += 360;
  }
  return { h: Math.round(h * 10) / 10, s: Math.round(s * 1000) / 10, l: Math.round(l * 1000) / 10 };
}

export function hslToHex({ h, s, l }) {
  const hue = ((h % 360) + 360) % 360;
  const sat = clamp(s, 0, 100) / 100;
  const lig = clamp(l, 0, 100) / 100;
  const c = (1 - Math.abs(2 * lig - 1)) * sat;
  const x = c * (1 - Math.abs(((hue / 60) % 2) - 1));
  const m = lig - c / 2;
  let r1 = 0, g1 = 0, b1 = 0;
  if (hue < 60) [r1, g1, b1] = [c, x, 0];
  else if (hue < 120) [r1, g1, b1] = [x, c, 0];
  else if (hue < 180) [r1, g1, b1] = [0, c, x];
  else if (hue < 240) [r1, g1, b1] = [0, x, c];
  else if (hue < 300) [r1, g1, b1] = [x, 0, c];
  else [r1, g1, b1] = [c, 0, x];
  return rgbToHex({ r: (r1 + m) * 255, g: (g1 + m) * 255, b: (b1 + m) * 255 });
}

export function relativeLuminance(hex) {
  const { r, g, b } = hexToRgb(hex);
  const lin = (ch) => {
    const sRGB = ch / 255;
    return sRGB <= 0.03928 ? sRGB / 12.92 : ((sRGB + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}

export function wcagContrastRatio(hexA, hexB) {
  const lumA = relativeLuminance(hexA);
  const lumB = relativeLuminance(hexB);
  const lighter = Math.max(lumA, lumB);
  const darker = Math.min(lumA, lumB);
  return Math.round(((lighter + 0.05) / (darker + 0.05)) * 100) / 100;
}

export function deriveThemeTokens(seedHex, surfaceTone = 'warm') {
  const normalizedSeed = normalizeHex(seedHex, '#C8A86B');
  const toneKey = SURFACE_PALETTES[surfaceTone] ? surfaceTone : 'warm';
  const surface = SURFACE_PALETTES[toneKey];
  const baseHsl = hexToHsl(normalizedSeed);
  const effectiveHue = baseHsl.s < 5 ? 36 : baseHsl.h;

  const accentS = clamp(baseHsl.s < 5 ? 34 : baseHsl.s, 30, 55);
  const accentL = clamp(baseHsl.l, 55, 70);
  const brandAccent = hslToHex({ h: effectiveHue, s: accentS, l: accentL });

  const inkS = clamp(baseHsl.s < 5 ? 40 : baseHsl.s, 38, 62);
  let inkL = clamp(baseHsl.l, 32, 42);
  let brandInk = hslToHex({ h: effectiveHue, s: inkS, l: inkL });
  let contrast = wcagContrastRatio(brandInk, surface.cream);
  while (contrast < 4.5 && inkL > 14) {
    inkL -= 1;
    brandInk = hslToHex({ h: effectiveHue, s: inkS, l: inkL });
    contrast = wcagContrastRatio(brandInk, surface.cream);
  }

  const brandSoft = hslToHex({ h: effectiveHue, s: clamp(accentS * 0.55, 16, 30), l: 94 });
  const brandBorder = hslToHex({ h: effectiveHue, s: clamp(accentS * 0.5, 14, 28), l: 82 });

  return {
    seedHex: normalizedSeed,
    ...surface,
    brandAccent,
    brandInk,
    brandSoft,
    brandBorder,
    surfaceTone: toneKey,
    contrastRatio: contrast,
  };
}

export function applyThemeToDocument(themeConfig) {
  if (typeof document === 'undefined') return;
  const seed = themeConfig?.seedHex || themeConfig?.brandAccent || '#C8A86B';
  const tone = themeConfig?.surfaceTone || 'warm';
  const tokens = deriveThemeTokens(seed, tone);
  const root = document.documentElement;
  root.style.setProperty('--brand-accent', tokens.brandAccent);
  root.style.setProperty('--brand-ink', tokens.brandInk);
  root.style.setProperty('--brand-soft', tokens.brandSoft);
  root.style.setProperty('--brand-border', tokens.brandBorder);
  return tokens;
}

// =====================================================================
// 2. 纯 JS 标准 QR Code (ISO/IEC 18004, Version 2–7, ECC Level L) SVG 生成器
// =====================================================================
const QR_GF_EXP = new Uint8Array(512);
const QR_GF_LOG = new Uint8Array(256);
(() => {
  let x = 1;
  for (let i = 0; i < 255; i++) {
    QR_GF_EXP[i] = x;
    QR_GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) QR_GF_EXP[i] = QR_GF_EXP[i - 255];
})();

function qrGfMul(a, b) {
  if (a === 0 || b === 0) return 0;
  return QR_GF_EXP[QR_GF_LOG[a] + QR_GF_LOG[b]];
}

function qrRsGenPoly(ecCount) {
  let poly = [1];
  for (let i = 0; i < ecCount; i++) {
    const next = new Array(poly.length + 1).fill(0);
    const factor = QR_GF_EXP[i];
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j];
      next[j + 1] ^= qrGfMul(poly[j], factor);
    }
    poly = next;
  }
  return poly;
}

function qrRsCompute(data, ecCount) {
  const gen = qrRsGenPoly(ecCount);
  const rem = new Uint8Array(ecCount);
  for (let i = 0; i < data.length; i++) {
    const factor = data[i] ^ rem[0];
    for (let j = 0; j < ecCount - 1; j++) rem[j] = rem[j + 1];
    rem[ecCount - 1] = 0;
    if (factor !== 0) {
      for (let j = 0; j < ecCount; j++) {
        rem[j] ^= qrGfMul(gen[j + 1], factor);
      }
    }
  }
  return rem;
}

// Version 2-7 Level L 表：[version, size, totalData, blocks, ecPerBlock, alignCoords]
const QR_VERSIONS_L = [
  { v: 2, size: 25, dataCap: 34, blocks: 1, ecPerBlock: 10, align: [6, 18] },
  { v: 3, size: 29, dataCap: 55, blocks: 1, ecPerBlock: 15, align: [6, 22] },
  { v: 4, size: 33, dataCap: 80, blocks: 1, ecPerBlock: 20, align: [6, 26] },
  { v: 5, size: 37, dataCap: 108, blocks: 1, ecPerBlock: 26, align: [6, 30] },
  { v: 6, size: 41, dataCap: 136, blocks: 2, ecPerBlock: 18, align: [6, 34] },
  { v: 7, size: 45, dataCap: 156, blocks: 2, ecPerBlock: 20, align: [6, 22, 38] },
];

// Level L (01) + Mask 0..7 的 15 位格式信息（已与 0x5412 异或）
const QR_FORMAT_BITS_L = [0x77c4, 0x72f3, 0x7daa, 0x789d, 0x662f, 0x6318, 0x6c41, 0x6976];
const QR_VERSION_INFO_7 = 0x07c94;

export function buildQrMatrix(text) {
  const bytes = new TextEncoder().encode(String(text || 'https://yxjia.local'));
  const ver = QR_VERSIONS_L.find((c) => bytes.length + 2 <= c.dataCap) || QR_VERSIONS_L[QR_VERSIONS_L.length - 1];
  const payload = bytes.slice(0, ver.dataCap - 2);

  // 1. 构造数据位流：Byte Mode (0100) + 8-bit 长度 + 数据字节 + 终止符 + 填充
  const bits = [];
  const pushBits = (val, len) => {
    for (let i = len - 1; i >= 0; i--) bits.push((val >>> i) & 1);
  };
  pushBits(0b0100, 4);
  pushBits(payload.length, 8);
  for (const b of payload) pushBits(b, 8);
  const maxBits = ver.dataCap * 8;
  for (let i = 0; i < 4 && bits.length < maxBits; i++) bits.push(0);
  while (bits.length % 8 !== 0) bits.push(0);

  const dataBytes = new Uint8Array(ver.dataCap);
  for (let i = 0; i < bits.length / 8; i++) {
    let v = 0;
    for (let b = 0; b < 8; b++) v = (v << 1) | bits[i * 8 + b];
    dataBytes[i] = v;
  }
  const padSeq = [0xec, 0x11];
  for (let i = bits.length / 8, p = 0; i < ver.dataCap; i++, p = (p + 1) & 1) {
    dataBytes[i] = padSeq[p];
  }

  // 2. 分块计算 Reed-Solomon 纠错码并交错
  const blockDataLen = Math.floor(ver.dataCap / ver.blocks);
  const dataBlocks = [];
  const ecBlocks = [];
  for (let b = 0; b < ver.blocks; b++) {
    const slice = dataBytes.subarray(b * blockDataLen, (b + 1) * blockDataLen);
    dataBlocks.push(slice);
    ecBlocks.push(qrRsCompute(slice, ver.ecPerBlock));
  }
  const finalBytes = [];
  for (let i = 0; i < blockDataLen; i++) {
    for (let b = 0; b < ver.blocks; b++) finalBytes.push(dataBlocks[b][i]);
  }
  for (let i = 0; i < ver.ecPerBlock; i++) {
    for (let b = 0; b < ver.blocks; b++) finalBytes.push(ecBlocks[b][i]);
  }

  // 3. 初始化矩阵与功能图形
  const n = ver.size;
  const mat = Array.from({ length: n }, () => new Uint8Array(n));
  const reserved = Array.from({ length: n }, () => new Uint8Array(n));

  const setFunc = (r, c, dark) => {
    if (r < 0 || c < 0 || r >= n || c >= n) return;
    mat[r][c] = dark ? 1 : 0;
    reserved[r][c] = 1;
  };

  const drawFinder = (top, left) => {
    for (let dr = -1; dr <= 7; dr++) {
      for (let dc = -1; dc <= 7; dc++) {
        const r = top + dr;
        const c = left + dc;
        if (r < 0 || c < 0 || r >= n || c >= n) continue;
        const inOuter = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6;
        const dark = inOuter && (
          dr === 0 || dr === 6 || dc === 0 || dc === 6 || (dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4)
        );
        setFunc(r, c, dark);
      }
    }
  };
  drawFinder(0, 0);
  drawFinder(0, n - 7);
  drawFinder(n - 7, 0);

  // Timing patterns
  for (let i = 8; i < n - 8; i++) {
    setFunc(6, i, i % 2 === 0);
    setFunc(i, 6, i % 2 === 0);
  }

  // Alignment patterns
  for (const ar of ver.align) {
    for (const ac of ver.align) {
      if (reserved[ar][ac]) continue;
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) {
          const dark = Math.max(Math.abs(dr), Math.abs(dc)) !== 1;
          setFunc(ar + dr, ac + dc, dark);
        }
      }
    }
  }

  // Format reserve & Dark module
  for (let i = 0; i <= 8; i++) {
    if (!reserved[8][i]) reserved[8][i] = 1;
    if (!reserved[i][8]) reserved[i][8] = 1;
  }
  for (let i = n - 8; i < n; i++) {
    reserved[8][i] = 1;
    reserved[i][8] = 1;
  }
  setFunc(n - 8, 8, true);

  // Version 7 信息位
  if (ver.v === 7) {
    for (let i = 0; i < 18; i++) {
      const bit = (QR_VERSION_INFO_7 >>> i) & 1;
      const r = Math.floor(i / 3);
      const c = n - 11 + (i % 3);
      setFunc(r, c, bit === 1);
      setFunc(c, r, bit === 1);
    }
  }

  // 4. 按蛇形轨迹填入数据与纠错位（使用 Mask 0: (r + c) % 2 === 0，轻量稳定）
  const maskId = 0;
  let bitIdx = 0;
  const totalBitCount = finalBytes.length * 8;
  let upward = true;
  for (let col = n - 1; col >= 1; col -= 2) {
    if (col === 6) col = 5;
    for (let step = 0; step < n; step++) {
      const r = upward ? (n - 1 - step) : step;
      for (let dc = 0; dc < 2; dc++) {
        const c = col - dc;
        if (reserved[r][c]) continue;
        let bit = 0;
        if (bitIdx < totalBitCount) {
          bit = (finalBytes[bitIdx >>> 3] >>> (7 - (bitIdx & 7))) & 1;
        }
        bitIdx += 1;
        const maskBit = ((r + c) % 2 === 0) ? 1 : 0;
        mat[r][c] = bit ^ maskBit;
      }
    }
    upward = !upward;
  }

  // 5. 写入 15 位 Format Information
  const fmt = QR_FORMAT_BITS_L[maskId];
  const fCoords1 = [
    [8, 0], [8, 1], [8, 2], [8, 3], [8, 4], [8, 5], [8, 7], [8, 8],
    [7, 8], [5, 8], [4, 8], [3, 8], [2, 8], [1, 8], [0, 8],
  ];
  const fCoords2 = [
    [n - 1, 8], [n - 2, 8], [n - 3, 8], [n - 4, 8], [n - 5, 8], [n - 6, 8], [n - 7, 8],
    [8, n - 8], [8, n - 7], [8, n - 6], [8, n - 5], [8, n - 4], [8, n - 3], [8, n - 2], [8, n - 1],
  ];
  for (let i = 0; i < 15; i++) {
    const bit = (fmt >>> (14 - i)) & 1;
    mat[fCoords1[i][0]][fCoords1[i][1]] = bit;
    mat[fCoords2[i][0]][fCoords2[i][1]] = bit;
  }

  return mat;
}

export function renderQrSvg(text, { dark = '#2C2C2C', light = '#FFFFFF', quietZone = 3 } = {}) {
  const mat = buildQrMatrix(text);
  const n = mat.length;
  const total = n + quietZone * 2;
  const rects = [];
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) {
      if (mat[r][c]) {
        rects.push(`<rect x="${c + quietZone}" y="${r + quietZone}" width="1" height="1"/>`);
      }
    }
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${total} ${total}" shape-rendering="crispEdges" role="img" aria-label="专属二维码">
    <rect width="${total}" height="${total}" fill="${light}"/>
    <g fill="${dark}">${rects.join('')}</g>
  </svg>`;
}

// =====================================================================
// 3. 通用安全格式化与 UI 浮层工具
// =====================================================================
export function escHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function safeJsonParse(val, fallback = null) {
  if (val === null || val === undefined) return fallback;
  if (typeof val !== 'string') return val;
  try {
    return JSON.parse(val);
  } catch {
    return fallback;
  }
}

export function formatFen(fen, fallback = '到店询价') {
  const n = Number(fen);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return `¥${Math.round(n / 100).toLocaleString('zh-CN')}`;
}

export function fenToYuanInput(fen) {
  const n = Number(fen);
  if (!Number.isFinite(n) || n <= 0) return '';
  return String(Math.round(n / 100));
}

export function yuanInputToFen(val) {
  const n = parseFloat(String(val || '').replace(/[^\d.]/g, ''));
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.round(n * 100);
}

export function formatTimeAgo(iso) {
  if (!iso) return '刚刚';
  const ts = new Date(iso).getTime();
  if (!Number.isFinite(ts)) return String(iso);
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return '刚刚';
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)} 分钟前`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)} 小时前`;
  const d = new Date(ts);
  return `${d.getMonth() + 1}月${d.getDate()}日 ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

export function slugifyName(input) {
  const raw = String(input || '').trim().toLowerCase();
  const ascii = raw
    .replace(/[^a-z0-9\s-]/g, '')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
  if (ascii.length >= 3) return ascii.slice(0, 24);
  // 中文厂名无拉丁字母时生成清晰短 slug
  let hash = 0;
  for (let i = 0; i < raw.length; i++) {
    hash = ((hash << 5) - hash + raw.charCodeAt(i)) | 0;
  }
  const suffix = Math.abs(hash).toString(36).slice(0, 5) || 'shop';
  return `jiaju-${suffix}`;
}

export async function copyText(text, successMsg = '已复制到剪贴板') {
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(String(text));
    } else {
      const ta = document.createElement('textarea');
      ta.value = String(text);
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
    }
    showToast(successMsg, 'success');
    return true;
  } catch {
    showToast('复制失败，请手动长按复制', 'error');
    return false;
  }
}

export function showToast(message, type = 'default', durationMs = 2800) {
  const root = document.getElementById('toast-root');
  if (!root) return null;
  const el = document.createElement('div');
  el.className = `toast${type !== 'default' ? ` toast--${type}` : ''}`;
  el.textContent = message;
  root.appendChild(el);
  if (durationMs > 0) {
    setTimeout(() => {
      el.remove();
    }, durationMs);
  }
  return el;
}

let activeModalCloseCb = null;

export function openModal({ title = '', bodyHtml = '', footerHtml = '', variant = '', onClose = null } = {}) {
  const root = document.getElementById('modal-root');
  if (!root) return null;
  activeModalCloseCb = onClose;
  const panelClass = variant === 'danger' ? 'modal-panel modal-panel--danger' : 'modal-panel';
  root.innerHTML = `
    <div class="${panelClass}" role="document">
      <div class="modal-header">
        <h3 class="modal-title">${escHtml(title)}</h3>
        <button type="button" class="icon-btn" data-modal-close aria-label="关闭窗口">
          <svg class="ico"><use href="#i-close"/></svg>
        </button>
      </div>
      <div class="modal-body">${bodyHtml}</div>
      ${footerHtml ? `<div class="modal-footer">${footerHtml}</div>` : ''}
    </div>
  `;
  root.hidden = false;

  const handleBackdrop = (e) => {
    if (e.target === root || e.target.closest('[data-modal-close]')) {
      closeModal();
    }
  };
  root.onclick = handleBackdrop;
  return root.querySelector('.modal-panel');
}

export function closeModal() {
  const root = document.getElementById('modal-root');
  if (!root) return;
  root.hidden = true;
  root.innerHTML = '';
  root.onclick = null;
  if (typeof activeModalCloseCb === 'function') {
    const cb = activeModalCloseCb;
    activeModalCloseCb = null;
    cb();
  }
}

// =====================================================================
// 4. Token 存取与 RESTful /api/studio/* 统一请求客户端
// =====================================================================
let onUnauthorizedHandler = null;

export function setUnauthorizedHandler(fn) {
  onUnauthorizedHandler = fn;
}

export function getStoredToken() {
  try {
    return localStorage.getItem(TOKEN_STORAGE_KEY) || '';
  } catch {
    return '';
  }
}

export function setStoredToken(token) {
  try {
    if (token) localStorage.setItem(TOKEN_STORAGE_KEY, token);
    else localStorage.removeItem(TOKEN_STORAGE_KEY);
  } catch {
    // ignore storage errors
  }
}

export async function apiRequest(url, { method = 'GET', body = null, headers = {}, skipAuthRedirect = false } = {}) {
  const token = getStoredToken();
  const reqHeaders = { ...headers };
  if (token && !reqHeaders.Authorization) {
    reqHeaders.Authorization = `Bearer ${token}`;
  }

  let fetchBody = body;
  if (body !== null && !(body instanceof FormData) && typeof body === 'object') {
    reqHeaders['Content-Type'] = 'application/json';
    fetchBody = JSON.stringify(body);
  }

  const resp = await fetch(url, {
    method,
    headers: reqHeaders,
    body: fetchBody,
    credentials: 'same-origin',
  });

  const text = await resp.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = { raw: text };
  }

  if (!resp.ok) {
    if (resp.status === 401 && !skipAuthRedirect && typeof onUnauthorizedHandler === 'function') {
      setStoredToken('');
      onUnauthorizedHandler();
    }
    const err = new Error(data?.error || data?.message || `请求失败（HTTP ${resp.status}）`);
    err.status = resp.status;
    err.code = data?.code || '';
    err.data = data;
    throw err;
  }

  return data;
}

// 规范化单条租户记录（兼容 camelCase 与 snake_case，以及后端 formatStudioTenant 的 theme 键）
export function normalizeTenant(raw) {
  if (!raw) return null;
  const themeConfig = safeJsonParse(raw.theme ?? raw.themeConfig ?? raw.theme_config_json, {}) || {};
  const pricingPolicy = safeJsonParse(raw.pricingPolicy ?? raw.pricing_policy_json, {}) || {};
  const privacyConfig = safeJsonParse(raw.privacyConfig ?? raw.privacy_config_json, {}) || {};
  const notifyConfig = safeJsonParse(raw.notifyConfig ?? raw.notify_config_json, {}) || {};
  const fabricPalette = safeJsonParse(raw.fabricPalette ?? raw.fabric_palette_json, DEFAULT_FABRIC_PALETTE);

  return {
    id: raw.id,
    slug: raw.slug || 'yinxing',
    name: raw.name || '未命名展厅',
    slogan: raw.slogan || '',
    tenantType: raw.tenantType || raw.tenant_type || 'retailer',
    industryBelt: raw.industryBelt || raw.industry_belt || '',
    city: raw.city || '',
    status: raw.status || 'active',
    contactPhone: raw.contactPhone || raw.contact_phone || '',
    contactWechat: raw.contactWechat || raw.contact_wechat || '',
    address: raw.address || '',
    businessHours: raw.businessHours || raw.business_hours || '09:00 - 20:00',
    themeConfig,
    pricingPolicy,
    privacyConfig,
    notifyConfig,
    fabricPalette: Array.isArray(fabricPalette) && fabricPalette.length ? fabricPalette : DEFAULT_FABRIC_PALETTE,
  };
}

// =====================================================================
// 5. 全模块 /api/studio/* 契约封装（严格对齐 src/platform/routes/studio.js）
// =====================================================================
export const StudioApi = {
  async getMe() {
    const res = await apiRequest('/api/studio/me', { skipAuthRedirect: true });
    const payload = res.data || res;
    return {
      user: payload.user || null,
      tenant: normalizeTenant(payload.activeTenant || payload.tenant),
      role: payload.role || payload.membership?.role || 'owner',
      memberships: payload.tenants || payload.memberships || [],
      subscription: payload.subscription || null,
      stats: payload.stats || payload.metrics || null,
    };
  },

  async login(phone, password) {
    const res = await apiRequest('/api/studio/login', {
      method: 'POST',
      body: { phone: String(phone).trim(), password: String(password) },
      skipAuthRedirect: true,
    });
    const payload = res.data || res;
    if (payload.token) setStoredToken(payload.token);
    return {
      token: payload.token || '',
      user: payload.user || null,
      tenant: normalizeTenant(payload.activeTenant || payload.tenant),
    };
  },

  async register(form) {
    const cleanSlug = String(form.slug || '').trim().toLowerCase();
    const seedColor = normalizeHex(form.seedHex || form.seedColor || '#C8A86B');
    const res = await apiRequest('/api/studio/register', {
      method: 'POST',
      body: {
        phone: String(form.phone || '').trim(),
        password: String(form.password || ''),
        nickname: form.nickname || `${form.name}主理人`,
        name: String(form.name || '').trim(),
        factoryName: String(form.name || '').trim(),
        slug: cleanSlug,
        tenantType: form.tenantType || 'factory',
        industryBelt: form.industryBelt || '',
        city: form.city || '',
        slogan: form.slogan || '',
        seedColor,
        seedHex: seedColor,
      },
      skipAuthRedirect: true,
    });
    const payload = res.data || res;
    if (payload.token) setStoredToken(payload.token);
    return {
      token: payload.token || '',
      user: payload.user || null,
      tenant: normalizeTenant(payload.tenant || payload.activeTenant),
      storefrontUrl: payload.storeUrl || payload.storefrontUrl || `/s/${payload.tenant?.slug || cleanSlug}`,
    };
  },

  async demoSwitch(slug) {
    try {
      const res = await apiRequest('/api/studio/demo-switch', {
        method: 'POST',
        body: { slug },
        skipAuthRedirect: true,
      });
      const payload = res.data || res;
      if (payload.token) setStoredToken(payload.token);
      return {
        token: payload.token || '',
        user: payload.user || null,
        tenant: normalizeTenant(payload.activeTenant || payload.tenant),
      };
    } catch (err) {
      const demo = DEMO_TENANTS.find((d) => d.slug === slug);
      if (demo && (err.status === 404 || err.status === 405 || err.status === 403)) {
        return StudioApi.login(demo.phone, demo.password);
      }
      throw err;
    }
  },

  async logout() {
    try {
      await apiRequest('/api/studio/logout', { method: 'POST', skipAuthRedirect: true });
    } catch {
      // ignore logout error
    } finally {
      setStoredToken('');
    }
  },

  async getDashboard() {
    try {
      const res = await apiRequest('/api/studio/dashboard');
      return res.data || res;
    } catch {
      return null;
    }
  },

  // --- 客户意向雷达 & 10 分钟公海回收 & 每日早报 & 导购交接 ---
  async getLeads({ type = '', status = '', pool = '', limit = 100 } = {}) {
    const qs = new URLSearchParams();
    if (type) qs.set('leadType', type);
    if (status) qs.set('status', status);
    if (pool) qs.set('pool', pool);
    if (limit) qs.set('limit', String(limit));
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    const res = await apiRequest(`/api/studio/leads${suffix}`);
    const payload = res.data || res;
    return {
      leads: Array.isArray(payload) ? payload : (payload.leads || payload.items || []),
      stats: payload.stats || payload.counts || null,
    };
  },

  async updateLead(leadId, patch) {
    const res = await apiRequest(`/api/studio/leads/${encodeURIComponent(leadId)}`, {
      method: 'PATCH',
      body: patch,
    });
    return res.data || res;
  },

  async claimLead(leadId, payload = {}) {
    const res = await apiRequest(`/api/studio/leads/${encodeURIComponent(leadId)}/claim`, {
      method: 'POST',
      body: payload,
    });
    return res.data || res;
  },

  async reclaimStaleLeads(timeoutMinutes = 10) {
    const res = await apiRequest('/api/studio/leads/pool/reclaim', {
      method: 'POST',
      body: { timeoutMinutes },
    });
    return res.data || res;
  },

  async getDailyBriefing() {
    const res = await apiRequest('/api/studio/briefing/daily');
    return res.data || res;
  },

  async sendDailyBriefing(force = true) {
    const res = await apiRequest('/api/studio/briefing/daily/send', {
      method: 'POST',
      body: { force },
    });
    return res.data || res;
  },

  async getStaff() {
    const res = await apiRequest('/api/studio/staff');
    return res.data || res;
  },

  async addStaffMember(payload) {
    const res = await apiRequest('/api/studio/staff', {
      method: 'POST',
      body: payload,
    });
    return res.data || res;
  },

  async handoverStaff(fromUserId, payload) {
    const res = await apiRequest(`/api/studio/staff/${encodeURIComponent(fromUserId)}/handover`, {
      method: 'POST',
      body: payload,
    });
    return res.data || res;
  },

  // --- 商品库 & 3 模极速批量入库 ---
  async getProducts({ status = '', category = '' } = {}) {
    const qs = new URLSearchParams();
    if (status) qs.set('status', status);
    if (category) qs.set('category', category);
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    const res = await apiRequest(`/api/studio/products${suffix}`);
    const payload = res.data || res;
    if (Array.isArray(payload)) {
      return { ownProducts: payload, sourcedProducts: [], products: payload };
    }
    return {
      ownProducts: payload.ownProducts || [],
      sourcedProducts: payload.sourcedProducts || [],
      products: payload.products || payload.ownProducts || [],
    };
  },

  async createProduct(productPayload) {
    const res = await apiRequest('/api/studio/products', {
      method: 'POST',
      body: productPayload,
    });
    return res.data || res;
  },

  async updateProduct(productId, patch) {
    const res = await apiRequest(`/api/studio/products/${encodeURIComponent(productId)}`, {
      method: 'PATCH',
      body: patch,
    });
    return res.data || res;
  },

  async deleteProduct(productId) {
    const res = await apiRequest(`/api/studio/products/${encodeURIComponent(productId)}`, {
      method: 'DELETE',
    });
    return res.data || res;
  },

  async uploadProductImage(productId, fileOrBase64) {
    const body = fileOrBase64 instanceof FormData
      ? fileOrBase64
      : { imageBase64: fileOrBase64 };
    const res = await apiRequest(`/api/studio/products/${encodeURIComponent(productId)}/image`, {
      method: 'POST',
      body,
    });
    return res.data || res;
  },

  async studioReshootProduct(productId, payload = {}) {
    const res = await apiRequest(`/api/studio/products/${encodeURIComponent(productId)}/studio-reshoot`, {
      method: 'POST',
      body: payload,
    });
    return res.data || res;
  },

  async updateProductSkus(productId, skus) {
    const res = await apiRequest(`/api/studio/products/${encodeURIComponent(productId)}/skus`, {
      method: 'PUT',
      body: { skus },
    });
    return res.data || res;
  },

  async batchIngestProducts(payloadOrFormData) {
    const res = await apiRequest('/api/studio/products/batch-ingest', {
      method: 'POST',
      body: payloadOrFormData,
    });
    return res.data || res;
  },

  // --- 店铺设置与防盗保密（读取走 /me，保存走 PUT /settings） ---
  async getSettings() {
    const me = await StudioApi.getMe();
    return me.tenant;
  },

  async updateSettings(patch) {
    const body = {
      ...patch,
      seedColor: patch.seedColor || patch.seedHex || patch.themeConfig?.seedHex,
      theme: patch.theme || patch.themeConfig,
    };
    const res = await apiRequest('/api/studio/settings', {
      method: 'PUT',
      body,
    });
    const payload = res.data || res;
    return normalizeTenant(payload.tenant || payload);
  },

  // --- 3 分钟品牌 AI 形象工坊 & 多形象矩阵 ---
  async getAvatars() {
    const [listRes, presetsRes] = await Promise.all([
      apiRequest('/api/studio/avatars'),
      apiRequest('/api/studio/avatars/presets').catch(() => null),
    ]);
    const listData = listRes.data || listRes;
    const presetsData = presetsRes ? (presetsRes.data || presetsRes) : {};
    return {
      avatars: Array.isArray(listData) ? listData : (listData.avatars || []),
      templates: presetsData.templates || null,
      voices: presetsData.voicePresets || presetsData.voices || null,
      recommendation: presetsData.recommendation || null,
    };
  },

  async generateAvatar(payload) {
    const res = await apiRequest('/api/studio/avatars/generate', {
      method: 'POST',
      body: payload,
    });
    const data = res.data || res;
    return data.avatar || data;
  },

  async updateAvatar(avatarId, patch) {
    const res = await apiRequest(`/api/studio/avatars/${encodeURIComponent(avatarId)}`, {
      method: 'PATCH',
      body: patch,
    });
    return res.data || res;
  },

  async deleteAvatar(avatarId) {
    const res = await apiRequest(`/api/studio/avatars/${encodeURIComponent(avatarId)}`, {
      method: 'DELETE',
    });
    return res.data || res;
  },

  // --- 合规：声音克隆 / 真人肖像本人 10 秒授权留痕（biometric_consents） ---
  async getBiometricConsents() {
    const res = await apiRequest('/api/studio/compliance/biometric-consents');
    return res.data || res;
  },

  async createBiometricConsent(payload) {
    const res = await apiRequest('/api/studio/compliance/biometric-consents', {
      method: 'POST',
      body: payload,
    });
    return res.data || res;
  },

  async revokeBiometricConsent(consentId) {
    const res = await apiRequest(`/api/studio/compliance/biometric-consents/${encodeURIComponent(consentId)}/revoke`, {
      method: 'POST',
      body: {},
    });
    return res.data || res;
  },

  // --- 上游厂带下游百店网络 ---
  async getNetworkOverview() {
    const res = await apiRequest('/api/studio/network/overview');
    return res.data || res;
  },

  async createInvite(payload) {
    const res = await apiRequest('/api/studio/network/invite', {
      method: 'POST',
      body: payload,
    });
    return res.data || res;
  },

  async updateSupplyLink(linkId, patch) {
    const res = await apiRequest(`/api/studio/network/links/${encodeURIComponent(linkId)}`, {
      method: 'PATCH',
      body: patch,
    });
    return res.data || res;
  },

  async syncSupplyLinkNew(linkId) {
    const res = await apiRequest(`/api/studio/network/links/${encodeURIComponent(linkId)}/sync-new`, {
      method: 'POST',
      body: {},
    });
    return res.data || res;
  },

  async claimFactory(payload) {
    const res = await apiRequest('/api/studio/network/claim', {
      method: 'POST',
      body: payload,
    });
    return res.data || res;
  },

  async updateListing(listingId, patch) {
    const res = await apiRequest(`/api/studio/network/listings/${encodeURIComponent(listingId)}`, {
      method: 'PATCH',
      body: patch,
    });
    return res.data || res;
  },

  // --- 语音管店 Agent（微信录音 ASR 兜底 → Preview → Apply → 30s Undo） ---
  async transcribeVoiceAdmin(audioBlob, { filename = 'voice.webm', autoPreview = true } = {}) {
    const fd = new FormData();
    fd.append('audio', audioBlob, filename);
    if (autoPreview) fd.append('autoPreview', '1');
    const res = await apiRequest('/api/studio/voice-admin/transcribe', {
      method: 'POST',
      body: fd,
    });
    return res.data || res;
  },

  async previewVoiceAdmin(commandText) {
    const res = await apiRequest('/api/studio/voice-admin/preview', {
      method: 'POST',
      body: { commandText, command: commandText },
    });
    return res.data || res;
  },

  async applyVoiceAdmin(opId) {
    const res = await apiRequest(`/api/studio/voice-admin/${encodeURIComponent(opId)}/apply`, {
      method: 'POST',
      body: { opId },
    });
    return res.data || res;
  },

  async undoVoiceAdmin(opId) {
    const res = await apiRequest(`/api/studio/voice-admin/${encodeURIComponent(opId)}/undo`, {
      method: 'POST',
      body: { opId },
    });
    return res.data || res;
  },

  async getVoiceAdminHistory(limit = 20) {
    const res = await apiRequest(`/api/studio/voice-admin/history?limit=${encodeURIComponent(limit)}`);
    return res.data || res;
  },

  // --- v2.2 权限矩阵 / 商业 ROI 漏斗 / 报价单核销 / 审计日志 ---
  async getPermissions() {
    const res = await apiRequest('/api/studio/permissions');
    return res.data || res;
  },

  async getRoi() {
    const res = await apiRequest('/api/studio/roi');
    return res.data || res;
  },

  async getQuotes(limit = 30) {
    const res = await apiRequest(`/api/studio/quotes?limit=${encodeURIComponent(limit)}`);
    return res.data || res;
  },

  async redeemQuoteCoupon(idOrCode, couponCode = '') {
    const res = await apiRequest(`/api/studio/quotes/${encodeURIComponent(idOrCode)}/redeem`, {
      method: 'POST',
      body: { couponCode: couponCode || idOrCode },
    });
    return res.data || res;
  },

  async getAuditLogs(limit = 30) {
    const res = await apiRequest(`/api/studio/audit-logs?limit=${encodeURIComponent(limit)}`);
    return res.data || res;
  },
};
