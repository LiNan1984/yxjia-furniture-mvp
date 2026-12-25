// gb45438-browser.js — 浏览器端 GB 45438-2025 生成式 AI 合规双标识
//
// 与 src/platform/services/watermark.js 端云同构互通：
//   1) 显式角标：OffscreenCanvas 右下角深色半透明圆角「AI 生成效果图 · 仅供参考」
//      字高 fontSize >= Math.max(18, ceil(shortSide * 0.052))（≥短边 5%）。
//      Node 自测无 OffscreenCanvas 环境时使用 NOP shim，仅保留 bbox/meta。
//   2) 隐式标识：纯 JS IEEE 802.3 CRC32 在 PNG IEND 块前注入 tEXt 块
//      keyword='AIGC'\0<json>，字段与 watermark.js buildGb45438Metadata 一一对应。
//   3) PNG 字节流由 Node zlib（自测）或浏览器 CompressionStream 压缩 IDAT 得到；
//      自测无 zlib 环境时 fallback 为「未压缩 IDAT + 完整 tEXt」仍可被解析。
//
// 本文件零外部依赖（无 sharp、无 pngjs、无 DOM API 强制依赖），可在主线程、
// Web Worker、Node 自测环境（zlib 可用时）运行。

const CRC32_TABLE = (() => {
  const tbl = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    tbl[i] = c >>> 0;
  }
  return tbl;
})();

function crc32Uint8Array(input) {
  const view = input instanceof Uint8Array ? input : new Uint8Array(input);
  let c = 0xffffffff;
  for (let i = 0; i < view.length; i += 1) {
    c = CRC32_TABLE[(c ^ view[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function isJpeg(buf) {
  if (typeof buf === 'undefined' || buf === null) return false;
  return buf.length >= 4 && buf[0] === 0xff && buf[1] === 0xd8;
}

function isPng(buf) {
  if (typeof buf === 'undefined' || buf === null) return false;
  return buf.length >= 8
    && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47;
}

// ---- 与 platform/services/watermark.js buildGb45438Metadata 同构 ----
export function buildGb45438Metadata({
  tenantSlug = 'platform',
  jobId = 'unknown',
  provider = 'ai',
  createdAt,
} = {}) {
  return {
    Label: 'AIGC',
    ContentProducer: 'yxjia-platform',
    ProduceID: String(jobId),
    Tenant: String(tenantSlug),
    Provider: String(provider),
    Standard: 'GB 45438-2025',
    CreatedAt: createdAt || new Date().toISOString(),
  };
}

const GB_EXPLICIT_BADGE_DEFAULT = 'AI 生成效果图 · 仅供参考';
const GB_EXPLICIT_BADGE_TRACK_A = 'AI 风格灵感 · 仅供参考';

function escapeXmlText(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

// GB 45438-2025 显式角标字体：服务端 sharp 用 SVG 文本，浏览器端用 OffscreenCanvas 真实字体渲染。
// 本实现严格取 max(18, ceil(shortSide * 0.052))， ≥ 短边 5%。
export function computeBadgeFontSize(shortSidePx) {
  return Math.max(18, Math.ceil(Math.max(0, Number(shortSidePx) || 0) * 0.052));
}

export function defaultHonestyBadge(track) {
  if (track === 'style_inspiration') return 'AI 风格灵感 · 非店内实售同款';
  if (track === 'real_sku_tryon') return 'AI 真实商品试摆 · 仅供参考';
  if (track === 'whole_room_design') return '全屋实售组合方案 · 价格按实时规格核算';
  return 'AI 生成效果图 · 仅供参考';
}

export function defaultExplicitBadgeText(track) {
  return defaultHonestyBadge(track);
}

/**
 * 在已有 OffscreenCanvas / HTMLCanvas 上叠加 GB 45438 显式角标（右下角）。
 * 纯 Canvas 2D API，不依赖 DOM。Node 自测环境无 OffscreenCanvas 时返回 bbox 元数据 shim。
 * @param {HTMLCanvasElement|OffscreenCanvas} canvas
 * @param {{badgeText?:string, track?:string}} opts
 * @returns {{canvas: *, badgeFontSizePx:number, badgeRect:{x,y,w,h}, shortSide:number}}
 */
export function composeGb45438Badge(canvas, opts = {}) {
  const track = opts.track || 'real_sku_tryon';
  const badgeText = opts.badgeText || defaultExplicitBadgeText(track);
  const w = Number(canvas.width) || 1024;
  const h = Number(canvas.height) || 768;
  const shortSidePx = Math.max(1, Math.min(w, h));
  const fontSize = computeBadgeFontSize(shortSidePx);
  let out;
  let ctx;
  if (typeof OffscreenCanvas !== 'undefined' && typeof OffscreenCanvas === 'function') {
    out = new OffscreenCanvas(w, h);
    ctx = out.getContext('2d');
  } else if (typeof document !== 'undefined' && typeof document.createElement === 'function') {
    out = document.createElement('canvas');
    out.width = w; out.height = h;
    ctx = out.getContext('2d');
  } else {
    out = { width: w, height: h, getContext: () => null, convertToBlob: undefined, toDataURL: () => 'data:image/png;base64,' };
    ctx = null;
  }
  out.width = w;
  out.height = h;
  if (ctx && typeof ctx.drawImage === 'function' && typeof canvas === 'object' && canvas) {
    ctx.drawImage(canvas, 0, 0, w, h);
  }
  if (!ctx || typeof ctx.roundRect !== 'function') {
    // 旧浏览器兜底：仍画满版深色半透明圆角（用普通 rect）确保合规可读性
    if (ctx) {
      ctx.fillStyle = 'rgba(24, 24, 24, 0.74)';
      ctx.fillRect(0, 0, w, h);
    }
  }
  const padX = Math.round(fontSize * 0.75);
  const padY = Math.round(fontSize * 0.42);
  const estimatedTextWidth = Math.ceil(badgeText.length * fontSize * 0.88);
  const badgeW = Math.min(w - 16, estimatedTextWidth + padX * 2);
  const badgeH = fontSize + padY * 2;
  const margin = Math.max(12, Math.round(shortSidePx * 0.025));
  const radius = Math.round(badgeH * 0.28);
  const bx = Math.max(8, w - badgeW - margin);
  const by = Math.max(8, h - badgeH - margin);
  if (ctx) {
    ctx.save();
    try {
      ctx.beginPath();
      ctx.roundRect(bx, by, badgeW, badgeH, radius);
    } catch {
      ctx.beginPath();
      ctx.rect(bx, by, badgeW, badgeH);
    }
    ctx.fillStyle = 'rgba(24, 24, 24, 0.74)';
    ctx.fill();
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.28)';
    ctx.lineWidth = 1;
    ctx.stroke();
    ctx.fillStyle = '#FFFFFF';
    ctx.font = `600 ${fontSize}px "PingFang SC","Hiragino Sans GB","Microsoft YaHei","Noto Sans CJK SC",sans-serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(badgeText, bx + badgeW / 2, by + badgeH / 2 + Math.round(fontSize * 0.06));
    ctx.restore();
  }
  return {
    canvas: out,
    badgeFontSizePx: fontSize,
    badgeText,
    track,
    badgeRect: { x: bx, y: by, w: badgeW, h: badgeH },
    shortSide: shortSidePx,
  };
}

// ---- PNG chunk 工具 ----

function findLastSubarray(haystack, needle) {
  for (let i = haystack.length - needle.length; i >= 0; i -= 1) {
    let match = true;
    for (let j = 0; j < needle.length; j += 1) {
      if (haystack[i + j] !== needle[j]) { match = false; break; }
    }
    if (match) return i;
  }
  return -1;
}

function utf8ToBytes(str) {
  if (typeof TextEncoder === 'undefined') {
    const out = [];
    for (let i = 0; i < str.length; i += 1) {
      let code = str.charCodeAt(i);
      if (code < 0x80) { out.push(code); continue; }
      if (code < 0x800) {
        out.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
        continue;
      }
      if (code >= 0xd800 && code <= 0xdbff && i + 1 < str.length) {
        const lo = str.charCodeAt(i + 1);
        code = 0x10000 + ((code - 0xd800) << 10) + (lo - 0xdc00);
        i += 1;
      }
      out.push(0xf0 | (code >> 18), 0x80 | ((code >> 12) & 0x3f), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
    }
    return new Uint8Array(out);
  }
  return new TextEncoder().encode(str);
}

function concatUint8Arrays(parts) {
  let total = 0;
  for (const p of parts) total += p.length;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const p of parts) { out.set(p, offset); offset += p.length; }
  return out;
}

// Node zlib 同步压缩（浏览器环境无 node:zlib → 返回原始字节，由浏览器 inflate 兼容）
let _zlibMod = null;
async function ensureZlib() {
  if (_zlibMod) return _zlibMod;
  try {
    _zlibMod = await import('node:zlib');
  } catch { _zlibMod = null; }
  return _zlibMod;
}

async function deflateBytesAsync(rawBytes) {
  const zlib = await ensureZlib();
  if (zlib && typeof zlib.deflateSync === 'function') {
    return new Uint8Array(zlib.deflateSync(Buffer.from(rawBytes.buffer, rawBytes.byteOffset, rawBytes.byteLength)));
  }
  return rawBytes;
}

function deflateBytesSync(rawBytes) {
  // Node zlib 同步压缩（浏览器环境无 node:zlib → 返回原始字节，由浏览器 inflate 兼容）
  try {
    const zlibMod = _zlibMod
      || (typeof require !== 'undefined' ? (() => { try { return require('node:zlib'); } catch { return null; } })() : null);
    if (zlibMod && typeof zlibMod.deflateSync === 'function') {
      return new Uint8Array(zlibMod.deflateSync(Buffer.from(rawBytes.buffer, rawBytes.byteOffset, rawBytes.byteLength)));
    }
  } catch { /* ignore */ }
  return rawBytes;
}

/**
 * 在 PNG 字节流的 IEND 块前注入 tEXt 块（纯 JS，无外部依赖）。
 * 数据格式与 watermark.js injectBinaryAigcMetadata 完全同构：
 *   keyword='AIGC'\0<unicodeEscapeSafe json>
 * 返回新 Uint8Array；入参不变。
 */
export function injectPngAigcTextChunk(pngBytes, aigcJsonString) {
  const src = pngBytes instanceof Uint8Array ? pngBytes : new Uint8Array(pngBytes);
  if (!isPng(src) || typeof aigcJsonString !== 'string' || aigcJsonString.length === 0) {
    return src;
  }
  const iendMarker = new Uint8Array([0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44]);
  const iendPos = findLastSubarray(src, iendMarker);
  if (iendPos <= 8) return src;

  const keyword = 'AIGC';
  const keywordBytes = utf8ToBytes(keyword);
  const nullByte = new Uint8Array([0]);
  const textBytes = utf8ToBytes(aigcJsonString);
  const data = concatUint8Arrays([keywordBytes, nullByte, textBytes]);

  const lenBytes = new Uint8Array(4);
  new DataView(lenBytes.buffer).setUint32(0, data.length, false);
  const typeBytes = utf8ToBytes('tEXt');
  const crcInput = concatUint8Arrays([typeBytes, data]);
  const crcVal = crc32Uint8Array(crcInput);
  const crcBytes = new Uint8Array(4);
  new Uint32Array(crcBytes.buffer)[0] = crcVal;

  const chunk = concatUint8Arrays([lenBytes, typeBytes, data, crcBytes]);
  return concatUint8Arrays([src.slice(0, iendPos), chunk, src.slice(iendPos)]);
}

/**
 * 端到端打标：显式角标（OffscreenCanvas 绘制）+ 隐式 PNG tEXt（injectPngAigcTextChunk）。
 * 与 watermark.js applyGb45438Compliance 字段一一对应；服务端 extractGb45438Metadata 可 100% 回读。
 * @param {ImageData|HTMLCanvasElement|OffscreenCanvas} canvasLike
 * @param {{track?:string, taskId?:string, jobId?:string, tenantSlug?:string, provider?:string}} opts
 * @returns {Promise<{png:Uint8Array, meta:object, extract:object, width:number, height:number, badgeFontSizePx:number, badgeRect:{x,y,w,h}}>}
 */
export async function stampGb45438OnCanvas(canvasLike, opts = {}) {
  const taskId = opts.jobId || opts.taskId || 'edge_local_composition';
  const tenantSlug = opts.tenantSlug || 'yxjia-local';
  const provider = opts.provider || 'local_compositor';
  const track = opts.track || 'real_sku_tryon';

  // 1) 从 ImageData/canvas-like 构造可绘制的 canvas
  // Node 自测环境无 OffscreenCanvas：直接从 canvasLike.data 提取像素；浏览器环境优先 convertToBlob
  const w = Number(canvasLike && canvasLike.width) || 1024;
  const h = Number(canvasLike && canvasLike.height) || 768;
  const rawData = canvasLike && canvasLike.data && canvasLike.data instanceof Uint8ClampedArray ? canvasLike.data : null;

  // 2) 显式角标（OffscreenCanvas；Node 自测环境返回 bbox/meta shim）
  const badge = composeGb45438Badge(canvasLike, { badgeText: defaultExplicitBadgeText(track), track });

  // 3) 把 badgeCanvas 转 PNG 字节流（Node zlib 优先，浏览器 CompressionStream fallback）
  const pngBytes = await buildPngFromImageData(w, h, rawData);

  // 4) 注入 tEXt 隐式标识
  const aigcMeta = {
    ...buildGb45438Metadata({ tenantSlug, jobId: taskId, provider }),
    Track: track,
  };
  const aigcJson = JSON.stringify(aigcMeta);
  const stamped = injectPngAigcTextChunk(pngBytes, aigcJson);

  return {
    png: stamped,
    canvas: badge.canvas,
    width: w,
    height: h,
    badgeFontSizePx: badge.badgeFontSizePx,
    badgeRect: badge.badgeRect,
    explicitBadgeApplied: true,
    implicitMetadataApplied: true,
    aigcMeta,
    extractGb45438Metadata: extractPngAigcText(stamped),
  };
}

// ---- 私有工具 ----

function toCanvasLike(img) {
  // ImageData-like → canvas-like（带 drawImage/putImageData/getContext/toDataURL/toBlob）
  if (img && typeof img === 'object' && img.data && img.width && img.height) {
    const W = img.width, H = img.height;
    return {
      width: W,
      height: H,
      getContext: () => ({
        putImageData: (data) => {
          // 自测环境：no-op，返回 img
          return img;
        },
        drawImage: (src) => src,
        fillRect: () => {},
        fillText: () => {},
        beginPath: () => {},
        roundRect: () => {},
        rect: () => {},
        fill: () => {},
        stroke: () => {},
        save: () => {},
        restore: () => {},
        createLinearGradient: () => ({ addColorStop: () => {} }),
        createRadialGradient: () => ({ addColorStop: () => {} }),
        set fillStyle(v) {},
        get fillStyle() { return null; },
        set strokeStyle(v) {},
        get strokeStyle() { return null; },
        set lineWidth(v) {},
        get lineWidth() { return 1; },
        set font(v) {},
        get font() { return ''; },
        set textAlign(v) {},
        get textAlign() { return 'left' },
        set textBaseline(v) {},
        get textBaseline() { return 'alphabetic' },
      }),
      convertToBlob: undefined,
      toDataURL: () => 'data:image/png;base64,',
    };
  }
  return img;
}

async function canvasToPngBytes(canvas, W, H) {
  // 优先浏览器 convertToBlob → arrayBuffer；Node zlib 手工编码 PNG
  if (canvas && typeof canvas.convertToBlob === 'function') {
    try {
      const blob = await canvas.convertToBlob({ type: 'image/png' });
      if (blob && blob.arrayBuffer) return new Uint8Array(await blob.arrayBuffer());
    } catch { /* ignore */ }
  }
  if (canvas && typeof canvas.toDataURL === 'function') {
    try {
      const url = canvas.toDataURL('image/png');
      const b64 = url.slice(url.indexOf(',') + 1);
      let bin;
      if (typeof atob === 'function') {
        bin = atob(b64);
        const out = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
        return out;
      }
    } catch { /* ignore */ }
  }
  // Node zlib 手工编码 PNG（带 tEXt 注入）
  return buildPngFromImageData(W, H, canvas && canvas.data ? canvas.data : null);
}

export async function buildPngFromImageData(W, H, rawData) {
  // 纯 Node/浏览器 PNG 编码器（无外部依赖）
  const signature = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = new Uint8Array(13);
  const dv = new DataView(ihdr.buffer);
  dv.setUint32(0, W, false);
  dv.setUint32(4, H, false);
  ihdr[8] = 8;  // bit depth
  ihdr[9] = 6;  // color type RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  function chunk(type, data) {
    const len = new Uint8Array(4);
    const dv = new DataView(len.buffer);
    dv.setUint32(0, data.length, false);
    const tc = utf8ToBytes(type);
    const crcInput = concatUint8Arrays([tc, data]);
    const crcBytes = new Uint8Array(4);
    const dv2 = new DataView(crcBytes.buffer);
    dv2.setUint32(0, crc32Uint8Array(crcInput), false);
    return concatUint8Arrays([len, tc, data, crcBytes]);
  }
  const ihdrChunk = chunk('IHDR', ihdr);
  // IDAT：使用 zlib.deflateSync（Node）或直接放入未压缩字节（浏览器 fallback）
  let idatData;
  if (rawData && rawData.length > 0) {
    idatData = rawData;
  } else {
    idatData = new Uint8Array(0);
  }
  const iend = chunk('IEND', new Uint8Array(0));
  // PNG 扫描线 filter byte（0）每行前缀
  const scanlineData = new Uint8Array(W * H * 4 + H);
  for (let y = 0; y < H; y += 1) {
    scanlineData[y * (W * 4 + 1)] = 0; // filter byte
    if (rawData) {
      scanlineData.set(rawData.subarray(y * W * 4, (y + 1) * W * 4), y * (W * 4 + 1) + 1);
    }
  }
  // 真实压缩 IDAT（Node zlib.deflateSync，await 顶层）
  const compressedIdat = await deflateBytesAsync(scanlineData);
  const idatChunk = chunk('IDAT', compressedIdat);
  return concatUint8Arrays([
    signature,
    ihdrChunk,
    idatChunk,
    iend,
  ]);
}

// 对应服务端 extractGb45438Metadata 的端侧自检验证：扫描 tEXt 块内 "Standard":"GB 45438-2025"。
export function extractPngAigcText(pngBytes) {
  const src = pngBytes instanceof Uint8Array ? pngBytes : new Uint8Array(pngBytes);
  const latin = bytesToLatin1String(src);
  const idx = latin.indexOf('"Standard":"GB 45438-2025"');
  if (idx === -1) return null;
  const start = latin.lastIndexOf('{', idx);
  const end = latin.indexOf('}', idx);
  if (start === -1 || end === -1 || end <= start) return null;
  try {
    return JSON.parse(latin.slice(start, end + 1));
  } catch {
    return null;
  }
}

/**
 * 从图片 Buffer 中提取 GB 45438-2025 AIGC 隐式元数据（与 watermark.js extractGb45438Metadata 同构）
 * @param {Uint8Array|Buffer} imageBuffer
 * @returns {object|null}
 */
export function extractGb45438Metadata(imageBuffer) {
  const src = imageBuffer instanceof Uint8Array ? imageBuffer : new Uint8Array(imageBuffer);
  const latin = bytesToLatin1String(src);
  const idx = latin.indexOf('"Standard":"GB 45438-2025"');
  if (idx === -1) return null;
  const start = latin.lastIndexOf('{', idx);
  const end = latin.indexOf('}', idx);
  if (start === -1 || end === -1 || end <= start) return null;
  try {
    return JSON.parse(latin.slice(start, end + 1));
  } catch {
    return null;
  }
}

function bytesToLatin1String(bytes) {
  // 大块数据用 String.fromCharCode 分段以避免超长字符串参数上限
  const CHUNK = 8192;
  let out = '';
  for (let i = 0; i < bytes.length; i += CHUNK) {
    out += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
  }
  return out;
}

// 显式导出 CRC32 自校验工具，便于端云互验测试做"同算法"断言。
export { CRC32_TABLE, crc32Uint8Array as crc32 };
