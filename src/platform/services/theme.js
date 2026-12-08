/**
 * 色彩防丑算法与多租户视觉 Token 派生服务
 *
 * 设计约束：
 * - 平台锁死双色调骨架：深炭主文 #2C2C2C + 极浅暖/冷画布底色 + 中性石纹 #D9D4CD
 * - 仅开放 1 个品牌强调色种子 seedHex，经 HSL 强制钳位 + WCAG AA (>= 4.5:1) 对比度校验
 * - 即使输入大红 #FF0000、荧光绿 #00FF00 或纯白/纯黑，均会转为克制、耐看的莫兰迪/陶土色系
 */

const DEFAULT_SEED_HEX = '#C8A86B'; // 银杏暖金默认种子

const SURFACE_PALETTES = {
  warm: {
    cream: '#F5F2EE',
    surfaceCard: '#FFFFFF',
    surfaceSoft: '#EFEAE3',
    stone: '#D9D4CD',
    gray: '#77726C',
    charcoal: '#2C2C2C',
  },
  cool: {
    cream: '#F4F5F6',
    surfaceCard: '#FFFFFF',
    surfaceSoft: '#ECEEEF',
    stone: '#D9D4CD',
    gray: '#77726C',
    charcoal: '#2C2C2C',
  },
  ivory: {
    cream: '#F7F5F0',
    surfaceCard: '#FFFFFF',
    surfaceSoft: '#F0ECE4',
    stone: '#D9D4CD',
    gray: '#77726C',
    charcoal: '#2C2C2C',
  },
};

function clamp(val, min, max) {
  return Math.min(max, Math.max(min, val));
}

export function normalizeHex(input, fallback = DEFAULT_SEED_HEX) {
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
    switch (max) {
      case r:
        h = ((g - b) / delta) % 6;
        break;
      case g:
        h = (b - r) / delta + 2;
        break;
      default:
        h = (r - g) / delta + 4;
        break;
    }
    h *= 60;
    if (h < 0) h += 360;
  }

  return {
    h: Math.round(h * 10) / 10,
    s: Math.round(s * 1000) / 10,
    l: Math.round(l * 1000) / 10,
  };
}

export function hslToHex({ h, s, l }) {
  const hue = ((h % 360) + 360) % 360;
  const sat = clamp(s, 0, 100) / 100;
  const lig = clamp(l, 0, 100) / 100;

  const c = (1 - Math.abs(2 * lig - 1)) * sat;
  const x = c * (1 - Math.abs(((hue / 60) % 2) - 1));
  const m = lig - c / 2;

  let r1 = 0;
  let g1 = 0;
  let b1 = 0;

  if (hue < 60) [r1, g1, b1] = [c, x, 0];
  else if (hue < 120) [r1, g1, b1] = [x, c, 0];
  else if (hue < 180) [r1, g1, b1] = [0, c, x];
  else if (hue < 240) [r1, g1, b1] = [0, x, c];
  else if (hue < 300) [r1, g1, b1] = [x, 0, c];
  else [r1, g1, b1] = [c, 0, x];

  return rgbToHex({
    r: (r1 + m) * 255,
    g: (g1 + m) * 255,
    b: (b1 + m) * 255,
  });
}

/**
 * 计算 WCAG 2.1 相对亮度（0.0 ~ 1.0）
 */
export function relativeLuminance(hex) {
  const { r, g, b } = hexToRgb(hex);
  const linearize = (channel) => {
    const sRGB = channel / 255;
    return sRGB <= 0.03928 ? sRGB / 12.92 : ((sRGB + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * linearize(r) + 0.7152 * linearize(g) + 0.0722 * linearize(b);
}

/**
 * 计算 WCAG 2.1 对比度比值（1.0 ~ 21.0）
 */
export function wcagContrastRatio(hexA, hexB) {
  const lumA = relativeLuminance(hexA);
  const lumB = relativeLuminance(hexB);
  const lighter = Math.max(lumA, lumB);
  const darker = Math.min(lumA, lumB);
  return Math.round(((lighter + 0.05) / (darker + 0.05)) * 100) / 100;
}

/**
 * 色彩防丑算法主入口
 *
 * @param {string} seedHex - 品牌种子色（任意 hex，如 '#FF0000'）
 * @param {'warm'|'cool'|'ivory'} [surfaceTone='warm'] - 画布底色基调
 */
export function deriveThemeTokens(seedHex, surfaceTone = 'warm') {
  const normalizedSeed = normalizeHex(seedHex, DEFAULT_SEED_HEX);
  const toneKey = SURFACE_PALETTES[surfaceTone] ? surfaceTone : 'warm';
  const surface = SURFACE_PALETTES[toneKey];

  const baseHsl = hexToHsl(normalizedSeed);
  // 若输入纯黑/纯白/纯灰（无色相），赋予雅致暖砂金作为默认色相，避免彻底失去品牌感
  const effectiveHue = baseHsl.s < 5 ? 36 : baseHsl.h;

  // brandAccent: S ∈ [30, 55]%, L ∈ [55, 70]%
  const accentS = clamp(baseHsl.s < 5 ? 34 : baseHsl.s, 30, 55);
  const accentL = clamp(baseHsl.l, 55, 70);
  const brandAccent = hslToHex({ h: effectiveHue, s: accentS, l: accentL });

  // brandInk: S ∈ [38, 62]%, L ∈ [32, 42]%，并强制满足对画布底色 WCAG AA >= 4.5:1
  const inkS = clamp(baseHsl.s < 5 ? 40 : baseHsl.s, 38, 62);
  let inkL = clamp(baseHsl.l, 32, 42);
  let brandInk = hslToHex({ h: effectiveHue, s: inkS, l: inkL });
  let contrast = wcagContrastRatio(brandInk, surface.cream);

  // 对高明度色相（如明黄/浅青）若 L=32% 仍未达 4.5:1，则平滑压暗 L 直至达标
  while (contrast < 4.5 && inkL > 14) {
    inkL -= 1;
    brandInk = hslToHex({ h: effectiveHue, s: inkS, l: inkL });
    contrast = wcagContrastRatio(brandInk, surface.cream);
  }

  // 柔和辅助色（标签浅底 / 描边 / 渐变柔光）
  const brandSoft = hslToHex({ h: effectiveHue, s: clamp(accentS * 0.55, 16, 30), l: 94 });
  const brandBorder = hslToHex({ h: effectiveHue, s: clamp(accentS * 0.5, 14, 28), l: 82 });

  const cssVars = {
    '--charcoal': surface.charcoal,
    '--cream': surface.cream,
    '--stone': surface.stone,
    '--gray': surface.gray,
    '--brand-accent': brandAccent,
    '--brand-ink': brandInk,
    '--brand-soft': brandSoft,
    '--brand-border': brandBorder,
    '--surface-card': surface.surfaceCard,
    '--surface-soft': surface.surfaceSoft,
    // 兼容现有阿杏 C 端 CSS 变量命名
    '--ginkgo': brandAccent,
    '--ginkgo-deep': brandInk,
    '--accent': brandAccent,
    '--accent-ink': brandInk,
  };

  return {
    seedHex: normalizedSeed,
    charcoal: surface.charcoal,
    cream: surface.cream,
    stone: surface.stone,
    gray: surface.gray,
    brandAccent,
    brandInk,
    brandSoft,
    brandBorder,
    surfaceTone: toneKey,
    contrastRatio: contrast,
    cssVars,
  };
}
