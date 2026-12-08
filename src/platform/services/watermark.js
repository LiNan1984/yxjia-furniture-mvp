/**
 * GB 45438-2025 生成式 AI 合规标识 + 家具防盗图动态实名水印服务
 *
 * 能力：
 * 1. applyGb45438Compliance(imageBuffer, meta)：
 *    - 显式标识：使用 sharp 在图像右下角叠加清晰 SVG 角标「AI 生成效果图 · 仅供参考」
 *      （字高严格 ≥ 图像短边 5%，半透明深色底确保浅色/深色客厅图均清晰可读）
 *    - 隐式标识：写入国标 GB 45438-2025 AIGC JSON 溯源元数据（EXIF ImageDescription + 二进制注释兜底）
 * 2. buildWatermarkOverlayConfig(...)：生成前端斜向低干扰实名防盗水印配置（手机号脱敏后四位+品牌名+时间）
 * 3. renderWatermarkedImage(buffer, label)：服务端将防盗图斜向实名水印直接烧录至图片像素中
 */

let cachedSharpPromise = null;

async function getSharp() {
  if (!cachedSharpPromise) {
    cachedSharpPromise = import('sharp')
      .then((m) => m.default || m)
      .catch(() => null);
  }
  return cachedSharpPromise;
}

function escapeXml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function maskViewerPhone(phone) {
  const s = String(phone || '').replace(/\D/g, '');
  if (s.length >= 4) return `尾号${s.slice(-4)}`;
  return '';
}

// IEEE 802.3 CRC32（用于纯 Node PNG tEXt 块写入兜底）
const CRC32_TABLE = (() => {
  const tbl = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    tbl[i] = c >>> 0;
  }
  return tbl;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC32_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function isJpeg(buf) {
  return Buffer.isBuffer(buf) && buf.length >= 4 && buf[0] === 0xff && buf[1] === 0xd8;
}

function isPng(buf) {
  return Buffer.isBuffer(buf) && buf.length >= 8
    && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47;
}

/**
 * 纯 Node 二进制隐式元数据写入（JPEG COM 段或 PNG tEXt 块，无外部依赖）
 */
function injectBinaryAigcMetadata(imageBuffer, aigcJsonString) {
  const payloadBytes = Buffer.from(`AIGC:${aigcJsonString}`, 'utf8');

  if (isJpeg(imageBuffer)) {
    // 在 JPEG SOI (0xFF 0xD8) 后紧接写入合法 COM 注释段 (0xFF 0xFE)
    const segLen = payloadBytes.length + 2;
    if (segLen <= 65533) {
      const header = Buffer.alloc(4);
      header[0] = 0xff;
      header[1] = 0xfe;
      header.writeUInt16BE(segLen, 2);
      return Buffer.concat([imageBuffer.subarray(0, 2), header, payloadBytes, imageBuffer.subarray(2)]);
    }
  }

  if (isPng(imageBuffer)) {
    // 在 PNG IEND 块之前插入合法 tEXt 块（keyword="AIGC"\0<json>）
    const iendMarker = Buffer.from([0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44]);
    const iendPos = imageBuffer.lastIndexOf(iendMarker);
    if (iendPos > 8) {
      const typeBuf = Buffer.from('tEXt', 'ascii');
      const dataBuf = Buffer.concat([Buffer.from('AIGC\0', 'latin1'), Buffer.from(aigcJsonString, 'utf8')]);
      const lenBuf = Buffer.alloc(4);
      lenBuf.writeUInt32BE(dataBuf.length, 0);
      const crcBuf = Buffer.alloc(4);
      crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, dataBuf])), 0);
      const chunk = Buffer.concat([lenBuf, typeBuf, dataBuf, crcBuf]);
      return Buffer.concat([imageBuffer.subarray(0, iendPos), chunk, imageBuffer.subarray(iendPos)]);
    }
  }

  return imageBuffer;
}

/**
 * 构建符合 GB 45438-2025 规范的 AIGC 溯源 JSON 对象
 */
export function buildGb45438Metadata({ tenantSlug = 'platform', jobId = 'unknown', provider = 'ai', createdAt } = {}) {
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

/**
 * 为 AI 试摆图施加 GB 45438-2025 显式角标 + 隐式 EXIF/AIGC 溯源标识
 *
 * @param {Buffer} imageBuffer - 原始图像二进制 Buffer
 * @param {object} meta - { tenantSlug, jobId, provider }
 */
export async function applyGb45438Compliance(imageBuffer, { tenantSlug = 'platform', jobId = 'unknown', provider = 'ai' } = {}) {
  if (!Buffer.isBuffer(imageBuffer) || imageBuffer.length === 0) {
    throw new Error('applyGb45438Compliance 需要非空图像 Buffer');
  }

  const aigcMeta = buildGb45438Metadata({ tenantSlug, jobId, provider });
  const aigcJson = JSON.stringify(aigcMeta);
  const badgeText = 'AI 生成效果图 · 仅供参考';

  const sharp = await getSharp();
  if (sharp) {
    try {
      const base = sharp(imageBuffer).rotate();
      const meta = await base.metadata();
      const width = meta.width || 1024;
      const height = meta.height || 768;
      const shortSide = Math.min(width, height);

      // GB 45438-2025 显式标识字高不低于图像最短边的 5%
      const fontSize = Math.max(18, Math.ceil(shortSide * 0.052));
      const padX = Math.round(fontSize * 0.75);
      const padY = Math.round(fontSize * 0.42);
      // 估算中文宽字与符号总宽，确保不裁切
      const estimatedTextWidth = Math.ceil(badgeText.length * fontSize * 0.88);
      const badgeW = Math.min(width - 16, estimatedTextWidth + padX * 2);
      const badgeH = fontSize + padY * 2;
      const margin = Math.max(12, Math.round(shortSide * 0.025));
      const radius = Math.round(badgeH * 0.28);

      const badgeSvg = Buffer.from(`
        <svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">
          <g transform="translate(${Math.max(8, width - badgeW - margin)}, ${Math.max(8, height - badgeH - margin)})">
            <rect x="0" y="0" width="${badgeW}" height="${badgeH}" rx="${radius}" ry="${radius}"
                  fill="rgba(24, 24, 24, 0.74)" stroke="rgba(255, 255, 255, 0.28)" stroke-width="1"/>
            <text x="${badgeW / 2}" y="${padY + Math.round(fontSize * 0.82)}"
                  text-anchor="middle"
                  font-family="'PingFang SC', 'Hiragino Sans GB', 'Microsoft YaHei', 'Noto Sans CJK SC', sans-serif"
                  font-size="${fontSize}" font-weight="600" fill="#FFFFFF">${escapeXml(badgeText)}</text>
          </g>
        </svg>
      `, 'utf8');

      const outBuf = await sharp(imageBuffer)
        .rotate()
        .composite([{ input: badgeSvg, top: 0, left: 0 }])
        .jpeg({ quality: 88, mozjpeg: false })
        .withMetadata({
          exif: {
            IFD0: {
              ImageDescription: aigcJson,
              Software: 'yxjia-platform GB 45438-2025',
            },
          },
        })
        .toBuffer();

      // 同时写入 JPEG COM 注释块作为双保险（便于轻量无 EXIF 解析器也读取到国标溯源信息）
      const finalBuffer = injectBinaryAigcMetadata(outBuf, aigcJson);

      return {
        buffer: finalBuffer,
        format: 'jpeg',
        width,
        height,
        badgeFontSizePx: fontSize,
        explicitBadgeApplied: true,
        implicitMetadataApplied: true,
        aigcMeta,
        engine: 'sharp',
      };
    } catch (err) {
      console.warn(`[watermark] sharp 处理异常，降级为二进制隐式溯源写入: ${err.message}`);
    }
  }

  // 优雅降级：即使当前环境尚未安装 sharp，也写入完整合规的二进制隐式 AIGC 溯源段
  const fallbackBuffer = injectBinaryAigcMetadata(imageBuffer, aigcJson);
  const format = isPng(imageBuffer) ? 'png' : (isJpeg(imageBuffer) ? 'jpeg' : 'binary');

  return {
    buffer: fallbackBuffer,
    format,
    width: 0,
    height: 0,
    badgeFontSizePx: 0,
    explicitBadgeApplied: false,
    explicitBadgeCssHint: badgeText,
    implicitMetadataApplied: true,
    aigcMeta,
    engine: 'native-metadata-fallback',
  };
}

/**
 * 从图片 Buffer 中提取 GB 45438-2025 AIGC 隐式元数据（用于合规校验与测试）
 */
export function extractGb45438Metadata(imageBuffer) {
  if (!Buffer.isBuffer(imageBuffer)) return null;
  const latin = imageBuffer.toString('utf8');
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
 * 构造前端防盗图斜向实名动态水印配置（支持脱敏手机号后 4 位 + 品牌名 + 时间戳）
 */
export function buildWatermarkOverlayConfig({
  tenantName = '',
  viewerPhone = '',
  dealerName = '',
  enabled = false,
} = {}) {
  const now = new Date();
  const stamp = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')} ${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
  const phoneTail = maskViewerPhone(viewerPhone);
  const viewerTag = [dealerName, phoneTail].filter(Boolean).join(' · ') || '专享展厅访客';
  const primaryText = [tenantName || '原创展厅', viewerTag].filter(Boolean).join(' | ');

  return {
    enabled: Boolean(enabled),
    text: primaryText,
    subtext: `禁止盗图 · ${stamp}`,
    angleDeg: -28,
    opacity: 0.14,
    fontSizePx: 14,
    gapX: 230,
    gapY: 145,
    color: '#2C2C2C',
    disableContextMenu: Boolean(enabled),
    disableLongPress: Boolean(enabled),
    timestamp: stamp,
  };
}

/**
 * 服务端生成带斜向防盗实名水印的图片 Buffer（供工厂私密款导出或防爬保护）
 */
export async function renderWatermarkedImage(imageBuffer, label = '原创专享 · 严禁盗图', options = {}) {
  if (!Buffer.isBuffer(imageBuffer) || imageBuffer.length === 0) {
    throw new Error('renderWatermarkedImage 需要非空图像 Buffer');
  }
  const safeLabel = escapeXml(String(label || '原创专享 · 严禁盗图').slice(0, 64));
  const opacity = Number(options.opacity) > 0 ? Math.min(0.45, Number(options.opacity)) : 0.18;

  const sharp = await getSharp();
  if (sharp) {
    try {
      const meta = await sharp(imageBuffer).metadata();
      const width = meta.width || 1024;
      const height = meta.height || 768;
      const fontSize = Math.max(16, Math.round(Math.min(width, height) * 0.026));
      const tileW = Math.max(260, Math.round(fontSize * safeLabel.length * 0.95));
      const tileH = Math.max(160, Math.round(fontSize * 6.5));

      const watermarkSvg = Buffer.from(`
        <svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">
          <defs>
            <pattern id="wmPattern" width="${tileW}" height="${tileH}" patternUnits="userSpaceOnUse" patternTransform="rotate(-28)">
              <text x="${tileW / 2}" y="${tileH / 2}" text-anchor="middle"
                    font-family="'PingFang SC', 'Microsoft YaHei', sans-serif"
                    font-size="${fontSize}" font-weight="600"
                    fill="rgba(44, 44, 44, ${opacity})"
                    stroke="rgba(255, 255, 255, ${opacity * 0.7})" stroke-width="0.6">${safeLabel}</text>
            </pattern>
          </defs>
          <rect width="${width}" height="${height}" fill="url(#wmPattern)"/>
        </svg>
      `, 'utf8');

      return await sharp(imageBuffer)
        .rotate()
        .composite([{ input: watermarkSvg, top: 0, left: 0 }])
        .jpeg({ quality: 86 })
        .toBuffer();
    } catch (err) {
      console.warn(`[watermark] renderWatermarkedImage sharp fallback: ${err.message}`);
    }
  }

  return injectBinaryAigcMetadata(imageBuffer, JSON.stringify({
    WatermarkLabel: label,
    ProtectedAt: new Date().toISOString(),
  }));
}
