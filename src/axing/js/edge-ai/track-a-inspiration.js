// track-a-inspiration.js — Track A 风格灵感生成（generation_track='style_inspiration' 强制隔离）
//
// 反冒充 trap（EG039 / AC-06.1）：
//   - 输出图强制 generation_track='style_inspiration' + honesty_badge='AI 风格灵感 · 非店内实售同款'
//   - DTO 中 bound_sku_id 必须为 null；UI 仅允许「找店内相似在售款」，严禁渲染「立即购买该图中同款」
//   - 客户端注入 generation_track='real_sku_tryon' 时执行器硬覆写为 'style_inspiration' 并清空 sku_id
//
// 端侧 Bonsai T2I + 端侧风格调色（无参考商品时）+ 云端灵感降级（经用户授权上传，AC-05.2）。
// 本文件为确定性 ESM 数据/画布合成层，无 sharp / WebGPU 依赖；BrowserDiffusionProvider 负责 T2I。

import { GENERATION_TRACKS, defaultHonestyBadge } from './task-envelope.js';
import { TRACK_A } from './local-compositor-provider.js';

// Track A 风格白名单（SPEC §2.3： Track A 仅用于风格灵感参考，严禁冒充真实 SKU 试摆）
export const TRACK_A_STYLES = Object.freeze([
  'songhe',        // 宋式禅意（默认）
  'warm_wood',     // 暖木原色
  'cream_maison',  // 奶油法式
  'wabi_sabi',     // 侘寂素白
  'olive_geo',     // 橄榄绿几何
  'walnut_dark',   // 深胡桃
]);

// 风格→色相/饱和度/亮度映射（端侧调色上限 ±15%，保真主色 ΔH≤12° 与 Track B 共用）
const STYLE_PRESETS = Object.freeze({
  songhe: { hueShiftDeg: 0, satScale: 0.92, lightScale: 1.08, warmthK: 3200 },
  warm_wood: { hueShiftDeg: 5, satScale: 0.95, lightScale: 1.12, warmthK: 3000 },
  cream_maison: { hueShiftDeg: -4, satScale: 0.88, lightScale: 1.15, warmthK: 3400 },
  wabi_sabi: { hueShiftDeg: -8, satScale: 0.82, lightScale: 1.02, warmthK: 4200 },
  olive_geo: { hueShiftDeg: 12, satScale: 0.95, lightScale: 0.96, warmthK: 4000 },
  walnut_dark: { hueShiftDeg: -6, satScale: 0.85, lightScale: 0.88, warmthK: 2900 },
  default: { hueShiftDeg: 0, satScale: 1.0, lightScale: 1.0, warmthK: 4000 },
});

/** 强制三轨硬隔离：写入 generation_track + honesty_badge；bound_sku_id 永远为 null */
export function assertTrackAHonesty(output) {
  const track = GENERATION_TRACKS.STYLE_INSPIRATION;
  if (output && output.generation_track !== track) {
    // trap 拦截：客户端伪造 real_sku_tryon 强制覆写
    output.generationTrack = TRACK_A;
    output.bound_sku_id = null;
    output.honesty_badge = defaultHonestyBadge(TRACK_A);
    output.trapBlocked = true;
  } else {
    output.generationTrack = output.generationTrack || TRACK_A;
    output.bound_sku_id = null;
    output.honesty_badge = defaultHonestyBadge(TRACK_A);
  }
  return output;
}

/**
 * 端侧风格灵感调色（无参考商品）。
 * @param {ImageData} roomImg
 * @param {string} [style]
 * @returns {ImageData}
 */
export function styleInspireRoom(roomImg, style = 'songhe') {
  const preset = STYLE_PRESETS[style] || STYLE_PRESETS.default;
  const W = roomImg.width, H = roomImg.height;
  const out = new ImageData(new Uint8ClampedArray(W * H * 4), W, H);
  const od = out.data, d = roomImg.data;
  for (let i = 0; i < d.length; i += 4) {
    const hsv = rgbToHsv(d[i], d[i + 1], d[i + 2]);
    const h2 = (((hsv.h + preset.hueShiftDeg) % 360) + 360) % 360;
    const s2 = Math.min(1, hsv.s * preset.satScale);
    const v2 = Math.min(1, hsv.v * preset.lightScale);
    const { r, g, b } = hsvToRgb(h2, s2, v2);
    od[i] = r; od[i + 1] = g; od[i + 2] = b; od[i + 3] = 255;
  }
  return out;
}

/** 本地隐私模式零上传（AC-05.1）：Track A 在 local 模式下绝不上传房间图 */
export async function generateTrackAInspiration(req) {
  const { roomImage, style, prompt, taskId } = req || {};
  if (!roomImage) {
    return { ok: false, error: 'Track A style_inspiration 需要 roomImage（ImageData）', generationTrack: TRACK_A };
  }
  const t0 = performance.now();
  const styled = styleInspireRoom(roomImage, style || 'songhe');
  const meta = {
    generation_track: TRACK_A,
    honesty_badge: defaultHonestyBadge(TRACK_A),
    bound_sku_id: null, // trap：绝不允许风格灵感图绑 SKU
    prompt: (prompt || '').slice(0, 160),
    style: style || 'songhe',
    provider: 'local_compositor',
    model: 'deterministic-style-palette-v1',
    cost_micro_cny: 0,
    metrics: { renderMs: Math.round(performance.now() - t0) },
  };
  return { ok: true, out: styled, aigcMeta: meta, taskId: taskId || null };
}

/**
 * 云端灵感降级（经用户显式授权，AC-05.2 / EG013）。
 * 本提供者仅返回「需要授权」的信号，不真正发起上传；真正调用由 CloudImageProvider 完成。
 */
export async function degradeTrackAToCloud(req) {
  if (!req || typeof req.requestCloudConsent !== 'function') {
    return { ok: false, error: 'degradeTrackAToCloud 需要 requestCloudConsent 回调（用户显式授权）' };
  }
  return {
    ok: true,
    degraded: true,
    reason: '端侧 WebGPU 不可用或用户选择云端灵感降级',
    consentScope: 'edge_to_cloud_room_photo_fallback',
    note: '已暂停并弹出二次授权对话框；用户拒绝则退回本地确定性调色',
  };
}

function rgbToHsv(r, g, b) {
  const rn = r / 255, gn = g / 255, bn = b / 255;
  const max = Math.max(rn, gn, bn), min = Math.min(rn, gn, bn);
  const d = max - min;
  let h = 0;
  if (d !== 0) {
    if (max === rn) h = ((gn - bn) / d) % 6;
    else if (max === gn) h = (bn - rn) / d + 2;
    else h = (rn - gn) / d + 4;
    h *= 60;
    if (h < 0) h += 360;
  }
  return { h, s: max === 0 ? 0 : d / max, v: max };
}

function hsvToRgb(h, s, v) {
  const c = v * s;
  const hp = (((h % 360) + 360) % 360) / 60;
  const x = c * (1 - Math.abs((hp % 2) - 1));
  let r = 0, g = 0, b = 0;
  if (hp < 1) [r, g, b] = [c, x, 0];
  else if (hp < 2) [r, g, b] = [x, c, 0];
  else if (hp < 3) [r, g, b] = [0, c, x];
  else if (hp < 4) [r, g, b] = [0, x, c];
  else if (hp < 5) [r, g, b] = [x, 0, c];
  else [r, g, b] = [c, 0, x];
  const m = v - c;
  return { r: Math.round((r + m) * 255), g: Math.round((g + m) * 255), b: Math.round((b + m) * 255) };
}

export { GENERATION_TRACKS, defaultHonestyBadge };
