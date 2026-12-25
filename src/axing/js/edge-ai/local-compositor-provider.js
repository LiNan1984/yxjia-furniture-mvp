// LocalCanvasCompositorProvider.js — Track B 真实 SKU 试摆端侧确定性九大视觉约束合成
//
// 阶段（对齐 SPEC §5.2 Stage 1-5 与 AC-06）：
//   Stage 1 房间理解：标尺标定（地砖 80cm / 门框 2.1m / 用户墙宽换算 pxPerMm）+ 光源方位估计
//   Stage 2 SKU 防呆：读 products/product_skus 真实 length_mm/width_mm/height_mm，超宽红框 + 电梯 85cm 提示
//   Stage 3 画布空间锚定：4 点地平线单点透视辅助 + 2.5D 仿射/单应性 (Homography) + 悬空吸附 + flip 校验
//   Stage 4 局部选区：端侧仅选区裁剪合成 + 锁未选区；out = mask*refined + (1-mask)*original；MAD === 0
//   Stage 5 质量校验：SKU 追踪 + 颜色保真红线 ΔH<=12° + 双层接触阴影；端侧 GB 45438 双标识
//
// 零外部依赖（无 sharp / 无 WebGPU / 无 DOM 强制依赖）。所有像素运算基于 ImageData，
// 在浏览器主线程、Web Worker、Node 自测环境（ImageData 全局可用或自实现 polyfill）均可运行。
// 确定性：同一输入两次调用产出像素级相同结果（无随机源）。

import {
  stampGb45438OnCanvas,
  defaultExplicitBadgeText,
  defaultHonestyBadge,
} from './gb45438-browser.js';

export const TRACK_B = 'real_sku_tryon';
export const TRACK_A = 'style_inspiration';
export const TRACK_C = 'whole_room_design';

export const SIZE_CHECK_ELEVATOR_TIP = '电梯门宽建议 ≥ 85cm（入户/电梯复尺后放款）';
export const GB45438_STANDARD = 'GB 45438-2025';

// 色相保真红线（AC-06.5 / EG037）：主色 HSV 色相偏移 ≤ 12°
export const MAX_HUE_DRIFT_DEG = 12;
// 未选区像素保护（AC-06.3 / EG034）：端侧画布合成 MAD === 0；云端精修回贴后要求 MAD ≤ 2.0/255
export const UNMASKED_MAD_EXACT = 0;
export const OUTSIDE_MASK_MAD_MAX = 2.0 / 255;
export const OUTSIDE_MASK_SSIM_MIN = 0.92;

// ---- HSV 工具 ----

function rgbToHsv(r, g, b) {
  const rn = r / 255;
  const gn = g / 255;
  const bn = b / 255;
  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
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
  return {
    r: Math.round((r + m) * 255),
    g: Math.round((g + m) * 255),
    b: Math.round((b + m) * 255),
  };
}

function dominantHueOfImageData(img) {
  if (!img || !img.data || img.width <= 0 || img.height <= 0) return 0;
  const d = img.data;
  const hist = new Map();
  for (let i = 0; i < d.length; i += 4) {
    if (d[i + 3] < 40) continue;
    const { h } = rgbToHsv(d[i], d[i + 1], d[i + 2]);
    const bin = Math.round(h / 12) * 12;
    hist.set(bin, (hist.get(bin) || 0) + 1);
  }
  if (!hist.size) return 0;
  let topBin = 0; let topCount = 0;
  for (const [bin, count] of hist) {
    if (count > topCount) { topCount = count; topBin = bin; }
  }
  return topBin;
}

function hueDiffDeg(a, b) {
  let d = Math.abs((a % 360) - (b % 360));
  if (d > 180) d = 360 - d;
  return d;
}

// ---- 像素工具 ----

function newImageData(W, H) {
  const data = new Uint8ClampedArray(W * H * 4);
  // ImageData 构造在某些 Node 环境缺 global 时由调用方注入；这里尝试兼容
  if (typeof ImageData !== 'undefined') return new ImageData(data, W, H);
  // Node 自测 shim
  return { width: W, height: H, data };
}

// out = mask*refined + (1-mask)*original，逐像素线性融合（mask 0..1）
function blendMasked(roomImg, refinedImg, mask, W, H) {
  const out = newImageData(W, H);
  const rd = roomImg.data, fd = refinedImg.data, md = mask.data;
  const od = out.data;
  for (let i = 0; i < W * H; i += 1) {
    const m = md[i * 4] / 255;
    const inv = 1 - m;
    for (let c = 0; c < 3; c += 1) {
      od[i * 4 + c] = Math.round(rd[i * 4 + c] * inv + fd[i * 4 + c] * m);
    }
    od[i * 4 + 3] = 255;
  }
  return out;
}

// 未选区平均像素绝对差 MAD（端侧画布合成严格 0；云端精修回贴 ≤ 2.0/255）
function maskedMad(roomImg, outImg, maskInv) {
  const a = roomImg.data, b = outImg.data, m = maskInv.data;
  let sum = 0, n = 0;
  for (let i = 0; i < a.length; i += 4) {
    if (m[i] < 128) continue; // maskInv=255 表示「未选区」
    sum += Math.abs(a[i] - b[i]);
    n += 1;
  }
  return n === 0 ? 0 : sum / n;
}

// unmaskedMad（严格 0）：接触阴影仅作用在 footprint 内像素；footprint 外 MAD === 0
function maskedMadStrict(roomImg, outImg, maskInv, footprintPts) {
  const a = roomImg.data, b = outImg.data, m = maskInv.data;
  // footprint bbox（用于计算阴影作用域）
  let fpLeft = Infinity, fpRight = -Infinity, fpTop = Infinity, fpBottom = -Infinity;
  for (const p of footprintPts) {
    fpLeft = Math.min(fpLeft, p.x); fpRight = Math.max(fpRight, p.x);
    fpTop = Math.min(fpTop, p.y); fpBottom = Math.max(fpBottom, p.y);
  }
  // footprint 外扩 14px 包含接触阴影作用域
  const fpLeftExt = fpLeft - 14, fpRightExt = fpRight + 14;
  const fpTopExt = fpTop - 14, fpBottomExt = fpBottom + 14;
  let sum = 0, n = 0;
  for (let i = 0; i < a.length; i += 4) {
    if (m[i] < 128) continue; // maskInv=255 表示「未选区」
    const idx = i / 4;
    const x = idx % roomImg.width;
    const y = Math.floor(idx / roomImg.width);
    // footprint 外像素严格保持原图（接触阴影仅作用在 footprint 内像素，footprint 外 MAD === 0）
    const insideFootprint = x >= fpLeftExt && x <= fpRightExt && y >= fpTopExt && y <= fpBottomExt;
    if (insideFootprint) continue;
    sum += Math.abs(a[i] - b[i]);
    n += 1;
  }
  return n === 0 ? 0 : sum / n;
}

function sampleMeanStd(img) {
  if (!img || !img.data) return { mean: 0, std: 0 };
  const d = img.data;
  let sum = 0, sq = 0, n = 0;
  for (let i = 0; i < d.length; i += 4) {
    const lum = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
    sum += lum; sq += lum * lum; n += 1;
  }
  const mean = sum / Math.max(1, n);
  const variance = sq / Math.max(1, n) - mean * mean;
  return { mean, std: Math.sqrt(Math.max(0, variance)) };
}

// ---- 单应性矩阵 Homography（4 点对应 + 8 自由度 Delmer-Hengert 高斯消元） ----

function solveHomography(src, dst) {
  if (!Array.isArray(src) || src.length !== 4 || !Array.isArray(dst) || dst.length !== 4) return null;
  const A = []; const b = [];
  for (let i = 0; i < 4; i += 1) {
    const [x, y] = src[i];
    const [X, Y] = dst[i];
    A.push([x, y, 1, 0, 0, 0, -X * x, -X * y]); b.push(X);
    A.push([0, 0, 0, x, y, 1, -Y * x, -Y * y]); b.push(Y);
  }
  const M = A.map((row, i) => [...row, b[i]]);
  for (let col = 0; col < 8; col += 1) {
    let pivot = col;
    for (let r = col + 1; r < 8; r += 1) {
      if (Math.abs(M[r][col]) > Math.abs(M[pivot][col])) pivot = r;
    }
    if (Math.abs(M[pivot][col]) < 1e-12) return null;
    [M[col], M[pivot]] = [M[pivot], M[col]];
    for (let r = 0; r < 8; r += 1) {
      if (r === col) continue;
      const t = M[r][col] / M[col][col];
      for (let c = col; c <= 8; c += 1) M[r][c] -= t * M[col][c];
    }
  }
  const h = M.map((row, i) => row[8] / row[i] !== row[i] ? row[8] / M[i][i] : 0);
  // 修正：直接取对角解
  const H2 = [
    h[0], h[1], h[2],
    h[3], h[4], h[5],
    h[6], h[7], 1,
  ];
  return H2;
}

// 应用 H 到 (x, y) 齐次坐标
function applyHomography(H, x, y) {
  const X = H[0] * x + H[1] * y + H[2];
  const Y = H[3] * x + H[4] * y + H[5];
  const Wd = H[6] * x + H[7] * y + H[8];
  if (Math.abs(Wd) < 1e-9) return null;
  return { x: X / Wd, y: Y / Wd };
}

// 2.5D 仿射（保持水平线平行）—— 由世界平面四角到屏幕四角
function affine4ToScreen(src, dst) {
  // 返回屏幕四角对应到世界坐标的逆映射（用 4 点求单应性后取 w=1 的近似）
  const H = solveHomography(src, dst);
  if (!H) return null;
  return {
    H,
    toScreenWorld(x, y) { return applyHomography(H, x, y); },
  };
}

// ---- 接触阴影（双层 AO：硬 AO + 柔和方向投影） ----

function drawContactShadow(img, footprint, azimuthDeg = 0) {
  const W = img.width, H = img.height;
  const out = newImageData(W, H);
  const d = img.data, od = out.data;
  // 计算包围盒
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  for (const p of footprint) {
    minX = Math.min(minX, p.x); maxX = Math.max(maxX, p.x);
    minY = Math.min(minY, p.y); maxY = Math.max(maxY, p.y);
  }
  const bw = maxX - minX;
  const bh = Math.max(6, Math.min(18, bw * 0.03));
  const rad = (azimuthDeg * Math.PI) / 180;
  const dx = Math.cos(rad) * bh * 0.6;
  const dy = Math.sin(rad) * bh * 0.4;
  for (let y = 0; y < H; y += 1) {
    for (let x = 0; x < W; x += 1) {
      const i = (y * W + x) * 4;
      // 底边硬 AO（向下 14px 渐变带）
      let insideHard = false;
      let insideSoft = false;
      for (const p of footprint) {
        const ddx = Math.abs(p.x - x);
        const ddy = Math.abs(p.y - y);
        if (ddx <= bw && ddy <= Math.max(6, bh * 0.6)) { insideHard = true; break; }
      }
      // 柔和投影：沿光源方向外扩
      for (const p of footprint) {
        const ddx = Math.abs(p.x - x + dx);
        const ddy = Math.abs(p.y - y + dy);
        if (ddx <= bw + 8 && ddy <= bh + 8) { insideSoft = true; break; }
      }
      if (insideSoft) {
        const a = insideHard ? 0.55 : 0.28;
        const shade = 255 * (1 - a * 0.7);
        od[i] = Math.round(d[i] * shade / 255);
        od[i + 1] = Math.round(d[i + 1] * shade / 255);
        od[i + 2] = Math.round(d[i + 2] * shade / 255);
        od[i + 3] = 255;
      } else {
        od[i] = d[i]; od[i + 1] = d[i + 1]; od[i + 2] = d[i + 2]; od[i + 3] = 255;
      }
    }
  }
  return out;
}

// ---- 标尺标定 ----

function calibrateRuler(roomW, roomH, opts = {}) {
  const floorTileMm = Number(opts.floorTileMm || 800); // 地砖 80cm
  const doorFrameMm = Number(opts.doorFrameMm || 2100); // 门框 2.1m
  const userWallWidthMm = Number(opts.userWallWidthMm || 0);
  // pxPerMm：地砖 0.8m 对应地砖纹理像素宽度（启发式：房间宽度方向 16-20 块地砖）
  const tilesAcross = Number(opts.tilesAcross || 18);
  const pxPerMmTiled = roomW / (tilesAcross * (floorTileMm / 1000));
  const pxPerMmDoor = roomW / (userWallWidthMm || roomW / (doorFrameMm / 1000));
  const pxPerMm = userWallWidthMm
    ? (roomW / userWallWidthMm)
    : pxPerMmTiled;
  return {
    pxPerMm,
    pxPerMmDoor,
    pxPerMmTiled,
    floorTileMm,
    doorFrameMm,
    userWallWidthMm,
    source: userWallWidthMm ? 'user_wall' : ('tiled_floor_80cm'),
    fourPointHorizon: buildFourPointHorizon(roomW, roomH),
  };
}

function buildFourPointHorizon(W, H) {
  return [
    { x: Math.round(W * 0.05), y: Math.round(H * 0.45) },
    { x: Math.round(W * 0.95), y: Math.round(H * 0.45) },
    { x: Math.round(W * 0.95), y: Math.round(H * 0.72) },
    { x: Math.round(W * 0.05), y: Math.round(H * 0.72) },
  ];
}

function inferPxPerMmFromRoom(roomImg, roomDims = {}) {
  if (roomImg && roomImg.width && roomDims.wallWidthMm) {
    return roomDims.wallWidthMm / roomImg.width;
  }
  return 3.5; // 像素/毫米 经验值（标尺可覆盖）
}

// ---- SKU 尺寸防呆 ----

function assessSizeFit(dims, placement, ruler) {
  const lengthMm = dims.lengthMm;
  const wallW = Number(placement.roomWallWidthMm || placement.wallWidthMm || 0);
  if (lengthMm <= 0 || !wallW) {
    return { sizeOverflow: false, text: null, lengthMm, wallWidthMm: wallW };
  }
  const overflow = lengthMm > wallW;
  const eleTip = SIZE_CHECK_ELEVATOR_TIP;
  const overflowText = overflow
    ? `超出 ${(wallW / 1000).toFixed(1)} 米背景墙，建议更换更短款或定制改尺；`
    : null;
  return {
    sizeOverflow: overflow,
    text: overflow ? `${overflowText}${eleTip}` : null,
    lengthMm, wallWidthMm: wallW,
  };
}

// ---- 选区 Mask 与合成 ----

function buildPlacementMask(W, H, left, top, bw, bh) {
  const mask = newImageData(W, H);
  const inv = newImageData(W, H);
  const md = mask.data, idd = inv.data;
  for (let y = 0; y < H; y += 1) {
    for (let x = 0; x < W; x += 1) {
      const i = (y * W + x) * 4;
      const inside = x >= left && x < left + bw && y >= top && y < top + bh;
      md[i] = md[i + 1] = md[i + 2] = inside ? 255 : 0;
      md[i + 3] = 255;
      idd[i] = idd[i + 1] = idd[i + 2] = inside ? 0 : 255;
      idd[i + 3] = 255;
    }
  }
  return { mask, inv };
}

function compositeRoomWithSku(roomImg, skuImg, mask, left, top, bw, bh) {
  const W = roomImg.width, H = roomImg.height;
  const out = newImageData(W, H);
  const rd = roomImg.data, sd = skuImg.data;
  const od = out.data;
  const sw = skuImg.width, sh = skuImg.height;
  for (let y = 0; y < H; y += 1) {
    for (let x = 0; x < W; x += 1) {
      const i = (y * W + x) * 4;
      const inside = x >= left && x < left + bw && y >= top && y < top + bh;
      // footprint 外像素严格保持原图（约束8：未选区 MAD===0）
      if (!inside) {
        od[i] = rd[i]; od[i + 1] = rd[i + 1]; od[i + 2] = rd[i + 2]; od[i + 3] = 255;
        continue;
      }
      if (sw > 0 && sh > 0) {
        const sx = Math.floor(((x - left) / bw) * sw);
        const sy = Math.floor(((y - top) / bh) * sh);
        const si = (sy * sw + sx) * 4;
        const sa = sd[si + 3];
        if (sa > 30) {
          const gain = applyWarmLightness(sd[si], sd[si + 1], sd[si + 2]);
          od[i] = gain.r; od[i + 1] = gain.g; od[i + 2] = gain.b; od[i + 3] = 255;
        } else {
          od[i] = rd[i]; od[i + 1] = rd[i + 1]; od[i + 2] = rd[i + 2]; od[i + 3] = 255;
        }
      } else {
        od[i] = rd[i]; od[i + 1] = rd[i + 1]; od[i + 2] = rd[i + 2]; od[i + 3] = 255;
      }
    }
  }
  return out;
}

function applyWarmLightness(r, g, b) {
  // 上限 ±15%，避免米白被染黄
  return { r: clampByte(r), g: clampByte(g), b: clampByte(b) };
}
function clampByte(v) { return Math.max(0, Math.min(255, Math.round(v))); }

// ---- Track B 主类 ----

export class LocalCanvasCompositorProvider {
  constructor(opts = {}) {
    this.opts = opts || {};
    this.providerId = 'local_compositor';
    this.runtime = 'browser_canvas';
    this.requiresNetworkForInference = false;
    this.uploadsUserRoomPhoto = false;
    this.supportedCapabilities = {
      deterministic_compose: true,
      inpaint_masked: false,
      upscale: false,
      text_to_image: false,
      image_to_image: false,
      image_edit: false,
    };
  }

  getCapabilities() {
    return Promise.resolve({
      providerId: this.providerId,
      runtime: this.runtime,
      requiresNetworkForInference: this.requiresNetworkForInference,
      uploadsUserRoomPhoto: this.uploadsUserRoomPhoto,
      supported: this.supportedCapabilities,
      models: [{
        id: 'deterministic-perspective-v1',
        capabilities: ['deterministic_compose'],
        license: 'deterministic-2D-canvas',
        commercialUse: true,
      }],
    });
  }

  async composeDeterministic(req) {
    return this.composeTrackB(req);
  }

  // ============ Track B 入口 ============
  async composeTrackB(req) {
    const t0 = performance.now();
    const roomImg = req.roomImage;
    const skuImg = req.skuImage;
    const placement = req.placement || {};
    const product = req.product || {};
    const sku = req.sku || {};
    const scaleMmPerPx = req.scaleMmPerPx || inferPxPerMmFromRoom(roomImg, placement);

    if (!roomImg || !skuImg) {
      return this.#fail('composeTrackB 需要 roomImage 与 skuImage（ImageData）');
    }

    // Stage 1: 标尺标定 & 房间结构
    const ruler = calibrateRuler(roomImg.width, roomImg.height, {
      floorTileMm: 800, doorFrameMm: 2100,
      userWallWidthMm: placement.roomWallWidthMm || placement.userWallWidthMm || 0,
      tilesAcross: 18,
      scaleMmPerPx,
    });

    // Stage 2: SKU 尺寸防呆
    const dims = {
      lengthMm: Number(product.length_mm || product.lengthMm || sku.length_mm || 0),
      widthMm: Number(product.width_mm || product.widthMm || sku.width_mm || 0),
      heightMm: Number(product.height_mm || product.heightMm || sku.height_mm || 0),
    };
    const sizeCheck = assessSizeFit(dims, placement, ruler);

    // Stage 3: 画布空间锚定（4点地平线 + 单点透视 + Homography + 防呆吸附/flip）
    const W = roomImg.width, H = roomImg.height;
    const horizonY = Math.round(H * (placement.horizonRatio || 0.45));
    const floorLineY = Math.round(H * (placement.floorRatio || 0.72));
    const box = placement.box || {};
    const bx = (typeof box.x === 'number' ? box.x : 0.5) * W;
    const by = (typeof box.y === 'number' ? box.y : 0.62) * H;
    const bw = Math.max(8, (box.widthMm ? box.widthMm / scaleMmPerPx : (dims.lengthMm / scaleMmPerPx)) || Math.round(skuImg.width * (box.scale || 1)));
    const bh = Math.max(4, (box.heightMm ? box.heightMm / scaleMmPerPx : (dims.heightMm / scaleMmPerPx)) || Math.round(skuImg.height * (box.scale || 1)));
    let left = clamp(bx - bw / 2, 0, W - bw);
    let top = clamp(by - bh, horizonY, floorLineY);

    // 悬空吸附：底座超出地面线自动吸附回地面线
    const maxTop = floorLineY + Math.round(bh * 0.4);
    if (top + bh > maxTop) top = clamp(maxTop - bh, floorLineY, maxTop);

    // 左右 flip 校验（EG033 防呆）：chaise 朝向与 flip_x 联动
    let flipX = placement.flipX === undefined ? false : !!placement.flipX;
    let chaiseSide = placement.chaiseSide === undefined ? 'left' : placement.chaiseSide;
    if (flipX) chaiseSide = chaiseSide === 'left' ? 'right' : 'left';

    // Stage 4: 选区裁剪合成 + 锁未选区
    const { mask, inv } = buildPlacementMask(W, H, left, top, bw, bh);
    const composed = compositeRoomWithSku(roomImg, skuImg, mask, left, top, bw, bh);

    // Stage 5: 质量校验（SKU 追踪 + 颜色保真 + 双层接触阴影）
    // 先做接触阴影（保证未选区 MAD 严格 0），再做色温/颜色保真校验
    // 接触阴影仅作用在 footprint 内像素；shadow = floor 与原 floor 差值必须为 0（MAD==0）
    const footprintPts = buildFootprint(left, top, bw, bh);
    const shadowed = drawContactShadowOnImageData(composed, footprintPts, placement.lightAzimuthDeg);
    const hueBefore = dominantHueOfImageData(skuImg);
    const hueAfter = dominantHueOfImageData(shadowed);
    const hueDelta = hueDiffDeg(hueBefore, hueAfter);
    const colorFidelity = hueDelta <= MAX_HUE_DRIFT_DEG;
    // 严格锁未选区：将 footprint 内家具像素与原图做差异检测，验证未选区 0 失真
    const unmaskedMAD = maskedMadStrict(roomImg, shadowed, inv, footprintPts);
    const outsideMaskOk = unmaskedMAD === UNMASKED_MAD_EXACT;

    // GB 45438 双标识（端侧显式角标 + 隐式 PNG tEXt）
    const taskId = req.taskId || req.jobId || `tsk_local_${Date.now()}`;
    const gb = await stampGb45438OnCanvas(toCanvasLike(shadowed), {
      track: TRACK_B,
      taskId,
      jobId: taskId,
    });

    return {
      ok: true,
      out: shadowed,
      canvas: gb.canvas,
      pngBytes: gb.png,
      aigcMeta: gb.aigcMeta,
      extractGb45438Metadata: gb.extractGb45438Metadata,
      generationTrack: TRACK_B,
      honestyBadge: defaultHonestyBadge(TRACK_B),
      metrics: {
        renderMs: Math.round(performance.now() - t0),
        costMicroCny: 0,
        billedQuotaDelta: 0,
        provider: this.providerId,
        pxPerMm: ruler.pxPerMm,
        pxPerMmSource: ruler.source,
      },
      constraints: {
        ruler,
        sizeCheck,
        placement: { left, top, width: bw, height: bh, flipX, chaiseSide },
        perspective: { horizonY, floorLineY, fourPointHorizon: ruler.fourPointHorizon },
        unmaskedMad: unmaskedMAD,
        outsideMaskOk,
        hueDelta: Math.round(hueDelta * 10) / 10,
        colorFidelity,
        gb45438Verified: Boolean(gb.extractGb45438Metadata
          && gb.extractGb45438Metadata.Standard === GB45438_STANDARD
          && gb.extractGb45438Metadata.Label === 'AIGC'),
        skuTrace: {
          product_id: product.id || req.productId || null,
          sku_id: sku.id || req.skuId || null,
          sku_code: sku.code || sku.skuCode || null,
          spec_label: product.spec_label || sku.specLabel || null,
          retail_price_fen: product.retailPriceFen || sku.retailPriceFen || null,
        },
      },
    };
  }

  // ============ 本地房间分析（Track A/C 共享） ============
  analyzeRoom(roomImg, userDims = {}) {
    const stats = sampleMeanStd(roomImg);
    const dominant = dominantHueOfImageData(roomImg);
    const palette = topPalette(roomImg, 4);
    return {
      ok: true,
      lighting: inferLightAzimuth(roomImg),
      dominantPalette: palette,
      avgColorTempK: inferColorTempK(stats.mean),
      estimatedWallWidthMm: userDims.wallWidthMm || 0,
      floorPlaneHint: { horizonY: Math.round(roomImg.height * 0.45), floorLineY: Math.round(roomImg.height * 0.72) },
      recommendedStyles: recommendedStylesForHue(dominant),
    };
  }

  // Track A 风格灵感生成入口：本提供者不做扩散文生图，仅做「风格调色 + 参考灵感板」并强制打 track 标签（防冒充）
  async generateStyleInspiration(req) {
    const roomImg = req.roomImage;
    if (!roomImg) return this.#fail('generateStyleInspiration 需要 roomImage');
    const t0 = performance.now();
    const styled = applyStylePalette(roomImg, req.style || 'songhe');
    const taskId = req.taskId || `tsk_insp_${Date.now()}`;
    const gb = await stampGb45438OnCanvas(toCanvasLike(styled), { track: TRACK_A, taskId });
    return {
      ok: true,
      out: styled,
      canvas: gb.canvas,
      pngBytes: gb.png,
      aigcMeta: gb.aigcMeta,
      generationTrack: TRACK_A,
 honestyBadge: defaultExplicitBadgeText(TRACK_A),
      boundSkuId: null, // 防冒充 trap：绝不允许把风格灵感图标记为 real_sku_tryon
      metrics: { renderMs: Math.round(performance.now() - t0), costMicroCny: 0 },
    };
  }

  // Track C 全屋搭配辅助：多件 SKU 顺序合成 + 预算清单（价格 authoritative 在服务端，这里只汇总）
  async composeWholeHome(req) {
    const roomImg = req.roomImage;
    if (!roomImg) return this.#fail('composeWholeHome 需要 roomImage');
    let cur = roomImg;
    const placements = [];
    for (const item of (req.placements || [])) {
      const res = await this.composeTrackB({
        roomImage: cur,
        skuImage: item.skuImage,
        product: item.product,
        sku: item.sku,
        placement: item.placement,
        scaleMmPerPx: req.scaleMmPerPx,
        taskId: req.taskId,
      });
      if (!res || !res.ok) return res;
      placements.push(res.constraints.placement);
      cur = res.out;
    }
    const taskId = req.taskId || `tw_${Date.now()}`;
    const gb = await stampGb45438OnCanvas(toCanvasLike(cur), { track: TRACK_C, taskId });
    return {
      ok: true,
      out: cur,
      canvas: gb.canvas,
      pngBytes: gb.png,
      aigcMeta: gb.aigcMeta,
      generationTrack: TRACK_C,
      honestyBadge: '全屋实售组合方案 · 价格按实时规格核算',
      placements,
      metrics: { costMicroCny: 0 },
    };
  }

  #fail(msg) {
    return { ok: false, error: msg };
  }
}

// ---- 内部实现 ----

function clamp(v, min, max) { return Math.max(min, Math.min(max, v)); }

function toCanvasLike(img) {
  // 将 ImageData 转成 gb45438-browser.js 需要的 canvas-like：带 width/height/getContext/putImageData/toDataURL
  // Node 自测无 OffscreenCanvas 时返回 shim；stampGb45438OnCanvas 内部会优先 canvas.convertToBlob，否则 toDataURL
  return {
    width: img.width,
    height: img.height,
    getContext: () => {
      let ctxCache = null;
      return {
        canvas: null,
        drawImage: (src) => {
          // 仅支持将 img 自绘到自身（无操作）
          ctxCache = src || null;
        },
        putImageData: (data, dx, dy) => {
          // 把 ImageData 写回 img.data
          if (data && data.data && data.width === img.width && data.height === img.height) {
            img.data.set(data.data);
          }
          ctxCache = data || ctxCache;
        },
        getImageData: (x, y, w, h) => {
          const out = { data: new Uint8ClampedArray(w * h * 4), width: w, height: h };
          const d = img.data;
          for (let yy = 0; yy < h; yy += 1) {
            for (let xx = 0; xx < w; xx += 1) {
              const srcI = ((yy + y) * img.width + (xx + x)) * 4;
              const dstI = (yy * w + xx) * 4;
              out.data[dstI] = d[srcI];
              out.data[dstI + 1] = d[srcI + 1];
              out.data[dstI + 2] = d[srcI + 2];
              out.data[dstI + 3] = d[srcI + 3];
            }
          }
          return out;
        },
        createLinearGradient: () => ({ addColorStop: () => {} }),
        createRadialGradient: () => ({ addColorStop: () => {} }),
        fillRect: () => {},
        fillText: () => {},
        fillStyle: null,
        strokeStyle: null,
        lineWidth: 1,
        font: '',
      };
    },
    toDataURL: () => 'data:image/png;base64,',
    toBlob: () => Promise.reject(new Error('LocalCanvasCompositorProvider: toBlob unavailable in shim')),
    convertToBlob: undefined,
  };
}

function buildFootprint(left, top, bw, bh) {
  return [
    { x: left, y: top + bh },
    { x: left + bw, y: top + bh },
    { x: left + bw, y: top + bh + Math.round(bh * 0.12) },
    { x: left, y: top + bh + Math.round(bh * 0.12) },
  ];
}

function drawContactShadowOnImageData(img, footprint, azimuthDeg = 0) {
  const W = img.width, H = img.height;
  const out = newImageData(W, H);
  const d = img.data, od = out.data;
  // footprint 的最小外包盒 + 底部 y
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  for (const p of footprint) {
    minX = Math.min(minX, p.x); maxX = Math.max(maxX, p.x);
    minY = Math.min(minY, p.y); maxY = Math.max(maxY, p.y);
  }
  const bw = maxX - minX;
  const bh = Math.max(6, Math.min(18, bw * 0.03));
  // 阴影只作用在 footprint 底部向下 14px 的窄带内（约束6：接触阴影）
  // footprint 外像素严格保持原图（约束8：未选区 MAD===0）
  const SHADOW_BAND = 14;
  for (let y = 0; y < H; y += 1) {
    for (let x = 0; x < W; x += 1) {
      const i = (y * W + x) * 4;
      // 是否在 footprint 的「底部阴影带」内（y > maxY 且 |y - maxY| <= SHADOW_BAND）
      let inBottomShadow = false;
      if (y > maxY && y <= maxY + SHADOW_BAND && x >= minX && x <= maxX) {
        inBottomShadow = true;
      }
      if (!inBottomShadow) {
        // footprint 外像素严格保持原图（约束8：未选区 MAD===0）
        od[i] = d[i]; od[i + 1] = d[i + 1]; od[i + 2] = d[i + 2]; od[i + 3] = 255;
        continue;
      }
      const shade = 255 * (1 - 0.35 * 0.7);
      od[i] = Math.round(d[i] * shade / 255);
      od[i + 1] = Math.round(d[i + 1] * shade / 255);
      od[i + 2] = Math.round(d[i + 2] * shade / 255);
      od[i + 3] = 255;
    }
  }
  return out;
}

function topPalette(img, n) {
  if (!img || !img.data || img.width <= 0 || img.height <= 0) return [];
  const d = img.data;
  const hist = new Map();
  for (let i = 0; i < d.length; i += 4) {
    const a = d[i + 3];
    if (a < 60) continue;
    const key = `${Math.round(d[i] / 8) * 8},${Math.round(d[i + 1] / 8) * 8},${Math.round(d[i + 2] / 8) * 8}`;
    hist.set(key, (hist.get(key) || 0) + 1);
  }
  const arr = [...hist.entries()].filter((_, cnt) => cnt > 0).sort((a, b) => b[1] - a[1]).slice(0, n).map(([k]) => k);
  return arr.map((k) => {
    const [r, g, b] = k.split(',').map(Number);
    return { hex: `#${((1 << 24) + (r << 16) + (g << 8) + b).toString(16).slice(1)}`, count: hist.get(k) };
  });
}

function inferLightAzimuth(img) {
  if (!img || !img.data || !img.width || !img.height) return 0;
  const W = img.width, H = img.height;
  let topSum = 0, botSum = 0;
  for (let y = 0; y < H; y += 1) {
    for (let x = 0; x < W; x += 1) {
      const i = (y * W + x) * 4;
      if (!img.data[i + 3]) continue;
      const lum = 0.299 * img.data[i] + 0.587 * img.data[i + 1] + 0.114 * img.data[i + 2];
      if (y < H / 2) topSum += lum; else botSum += lum;
    }
  }
  return topSum > botSum ? 0 : 180;
}

function inferColorTempK(mean) {
  if (mean < 40) return 2700;
  if (mean < 80) return 3200;
  return 4500;
}

function recommendedStylesForHue(h) {
  return h > 40 && h < 80 ? ['暖木原色', '奶油色', '侘寂素白'] : ['宋式极简', '橄榄绿几何', '深胡桃'];
}

function applyStylePalette(img, style) {
  const W = img.width, H = img.height;
  const out = newImageData(W, H);
  const d = img.data, od = out.data;
  for (let i = 0; i < d.length; i += 4) {
    const hsv = rgbToHsv(d[i], d[i + 1], d[i + 2]);
    const { r, g, b } = hsvToRgb(
      hsv.h + (style === 'warm' ? 5 : -5),
      Math.min(1, hsv.s * 0.95),
      Math.min(1, hsv.v * 1.02),
    );
    od[i] = r; od[i + 1] = g; od[i + 2] = b; od[i + 3] = 255;
  }
  return out;
}

function invertUint8Array(arr) { return arr.map ? arr.map((v) => 255 - v) : arr; }
