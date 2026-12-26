/**
 * 多租户异步 AI 试摆路由与控本引擎
 *
 * 核心特性：
 * - 100% 国内合法企业级生图路由：火山方舟 Seedream (¥0.08) → 阿里百炼 (¥0.20) → TwoFish (¥0.25)
 * - 严禁向任何海外匿名公共图床传输客户家庭照片，全部房间图与结果图留在本地/私有桶
 * - 内容寻址缓存 cache_key（命中即 0 成本秒回）
 * - 原子配额预扣（支持上游工厂 factory_subsidy 补贴下游门店算力）
 * - 诚实分级：上游不可用时生成透明的「实景参考预览合成图」（result_grade = 'preview_fallback'）并全额退还预扣配额
 * - 真合成强制施加 GB 45438-2025 显/隐式标识、写入 usage_ledger 账本、输出 AI 尺寸校验提示并推送实时试摆雷达
 */

import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { getDb, newId, withTransaction, safeJsonParse, ROOT_DIR } from '../db/sqlite.js';
import { applyGb45438Compliance } from './watermark.js';
import { emitRadarEvent } from './notify.js';
import { buildSemanticCacheKey } from './semantic-cache.js';

const jobEmitters = new Map();
let cachedSharpPromise = null;

async function getSharp() {
  if (!cachedSharpPromise) {
    cachedSharpPromise = import('sharp')
      .then((m) => m.default || m)
      .catch(() => null);
  }
  return cachedSharpPromise;
}

function sha256(input) {
  return crypto.createHash('sha256').update(input).digest('hex');
}

function getOrCreateJobEmitter(jobId) {
  let entry = jobEmitters.get(jobId);
  if (!entry) {
    entry = {
      emitter: new EventEmitter(),
      lastEvent: null,
      history: [],
      cleanupTimer: null,
    };
    entry.emitter.setMaxListeners(50);
    jobEmitters.set(jobId, entry);
  }
  return entry;
}

function emitJobEvent(jobId, eventName, payload) {
  const entry = getOrCreateJobEmitter(jobId);
  entry.lastEvent = { event: eventName, data: payload, ts: Date.now() };
  entry.history.push(entry.lastEvent);
  if (entry.history.length > 50) entry.history.shift();
  entry.emitter.emit('update', entry.lastEvent);

  if (eventName === 'completed' || eventName === 'failed') {
    if (entry.cleanupTimer) clearTimeout(entry.cleanupTimer);
    entry.cleanupTimer = setTimeout(() => {
      jobEmitters.delete(jobId);
    }, 5 * 60 * 1000);
    entry.cleanupTimer.unref?.();
  }
}

const PUBLIC_IMAGE_ALLOWLIST_DIRS = [
  path.resolve(ROOT_DIR, 'src', 'images'),
  path.resolve(ROOT_DIR, 'public', 'images'),
  path.resolve(ROOT_DIR, 'src', 'axing', 'images'),
];

function isSafeTenantSegment(tenantId) {
  return typeof tenantId === 'string' && /^[a-zA-Z0-9_-]{1,80}$/.test(tenantId);
}

function isPathInsideDir(targetPath, baseDir) {
  const resolvedTarget = path.resolve(targetPath);
  const resolvedBase = path.resolve(baseDir);
  const rel = path.relative(resolvedBase, resolvedTarget);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function verifyExistingFileInDir(candidatePath, baseDir) {
  if (!isPathInsideDir(candidatePath, baseDir)) return null;
  if (!fs.existsSync(candidatePath)) return null;
  try {
    const stat = fs.statSync(candidatePath);
    if (!stat.isFile()) return null;
    // 防符号链接越狱：解析真实路径再次核验前缀
    const realFile = fs.realpathSync(candidatePath);
    const realBase = fs.existsSync(baseDir) ? fs.realpathSync(baseDir) : path.resolve(baseDir);
    if (!isPathInsideDir(realFile, realBase)) return null;
    return realFile;
  } catch {
    return null;
  }
}

/**
 * 严格白名单解析本地图片路径（严防 .. 路径穿越与跨租户读取他店客户家庭照）
 *
 * 允许范围：
 * 1. 本租户私有上传目录：{uploadsDir}/tenants/{tenantId}/...
 * 2. （可选，仅限商品主图且存在合法供货链）上游工厂商品目录：{uploadsDir}/tenants/{factoryTenantId}/products/...
 * 3. 公开静态样板白名单：src/images/、public/images/、src/axing/images/
 */
export function resolveLocalAssetPath(urlPath, {
  tenantId = '',
  uploadsDir = '',
  allowedExtraDirs = [],
} = {}) {
  if (!urlPath || typeof urlPath !== 'string') return null;

  let decoded = urlPath.trim();
  if (!decoded || decoded.includes('\0')) return null;
  try {
    decoded = decodeURIComponent(decoded);
  } catch {
    return null;
  }
  if (!decoded || decoded.includes('\0')) return null;

  // 严禁协议头、反斜杠或路径穿越段
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(decoded) || decoded.startsWith('//') || decoded.includes('\\')) {
    return null;
  }
  const normalizedPosix = decoded.split('?')[0].split('#')[0];
  const segments = normalizedPosix.split('/').filter(Boolean);
  if (segments.length === 0 || segments.some((seg) => seg === '..' || seg === '.')) {
    return null;
  }

  const effectiveUploadsDir = uploadsDir ? path.resolve(uploadsDir) : path.resolve(ROOT_DIR, 'uploads');

  // 1) /uploads/tenants/{tenantId}/... 路径：严格绑定当前租户（或显式授权的上游工厂 products 目录）
  if (segments[0] === 'uploads') {
    const relUnderUploads = path.join(...segments.slice(1));
    const candidate = path.resolve(effectiveUploadsDir, relUnderUploads);
    const allowedUploadDirs = [];
    if (isSafeTenantSegment(tenantId)) {
      allowedUploadDirs.push(path.resolve(effectiveUploadsDir, 'tenants', tenantId));
    }
    for (const extraDir of allowedExtraDirs) {
      if (extraDir) allowedUploadDirs.push(path.resolve(extraDir));
    }
    for (const dir of allowedUploadDirs) {
      const verified = verifyExistingFileInDir(candidate, dir);
      if (verified) return verified;
    }
    return null;
  }

  // 2) /images/... 公开静态样板白名单
  if (segments[0] === 'images') {
    const relUnderImages = path.join(...segments.slice(1));
    for (const baseDir of [PUBLIC_IMAGE_ALLOWLIST_DIRS[0], PUBLIC_IMAGE_ALLOWLIST_DIRS[1]]) {
      const candidate = path.resolve(baseDir, relUnderImages);
      const verified = verifyExistingFileInDir(candidate, baseDir);
      if (verified) return verified;
    }
    return null;
  }

  // 3) /axing/images/... 公开静态白名单
  if (segments[0] === 'axing' && segments[1] === 'images') {
    const relUnderAxing = path.join(...segments.slice(2));
    const baseDir = PUBLIC_IMAGE_ALLOWLIST_DIRS[2];
    const candidate = path.resolve(baseDir, relUnderAxing);
    const verified = verifyExistingFileInDir(candidate, baseDir);
    if (verified) return verified;
    return null;
  }

  return null;
}

function isUnsafeRoomUrlInput(roomUrl, tenantId) {
  if (!roomUrl || typeof roomUrl !== 'string') return false;
  const raw = roomUrl.trim();
  if (!raw) return false;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/i.test(raw) || raw.startsWith('//')) return true;
  let decoded = raw;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    return true;
  }
  if (decoded.includes('\0') || decoded.includes('\\')) return true;
  const pathOnly = decoded.split('?')[0].split('#')[0];
  const segs = pathOnly.split('/').filter(Boolean);
  if (segs.some((s) => s === '..' || s === '.')) return true;

  if (segs[0] === 'uploads') {
    // 仅允许本租户 /uploads/tenants/{tenantId}/...
    if (segs[1] !== 'tenants' || !isSafeTenantSegment(tenantId) || segs[2] !== tenantId || segs.length < 4) {
      return true;
    }
    return false;
  }
  if (segs[0] === 'images' && segs.length >= 2) return false;
  if (segs[0] === 'axing' && segs[1] === 'images' && segs.length >= 3) return false;
  return true;
}

/**
 * 仅从内存 Buffer 或严格白名单本地资产加载图片；彻底禁止向任意未知外部/内网 URL 发起 fetch() SSRF
 */
async function loadImageBuffer(buffer, urlPath, fallbackAsset = '/images/default-room.jpg', resolveOpts = {}) {
  if (Buffer.isBuffer(buffer) && buffer.length > 0) return buffer;

  const localPath = resolveLocalAssetPath(urlPath, resolveOpts);
  if (localPath) return fs.readFileSync(localPath);

  const fbPath = resolveLocalAssetPath(fallbackAsset, resolveOpts);
  if (fbPath) return fs.readFileSync(fbPath);

  // 最小合法 1x1 JPEG 兜底
  return Buffer.from(
    '/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=',
    'base64'
  );
}

function hasRealTryonProviderConfigured() {
  const hasArk = Boolean(process.env.ARK_API_KEY && process.env.ARK_IMAGE_MODEL);
  const hasDashScope = Boolean(process.env.DASHSCOPE_API_KEY);
  return hasArk || hasDashScope;
}

function buildSizeCheckText({ productName = '', lengthMm = 0, widthMm = 0, categoryId = 'sofa' }) {
  const len = Number(lengthMm) || 0;
  const wid = Number(widthMm) || 0;
  const nameLabel = productName ? `「${productName}」` : '这款家具';

  if (categoryId === 'sofa') {
    if (len >= 3400) {
      return `${nameLabel}长约 ${(len / 1000).toFixed(1)} 米，建议背景墙净宽 ≥ 4.0 米、入户电梯门宽 ≥ 85cm（目测比例仅供参考，下单前请复尺）。`;
    }
    if (len >= 2400) {
      return `${nameLabel}长约 ${(len / 1000).toFixed(1)} 米，适配 3.2–3.9 米常规客厅背景墙，两侧可轻松留出边几动线（比例仅供参考）。`;
    }
    return `${nameLabel}比例匀称，适合中小户型客厅摆放，建议沙发达茶几保留 40cm 以上过道（比例仅供参考）。`;
  }
  if (categoryId === 'bed') {
    const dimDesc = len > 0 && wid > 0 ? `约 ${(len / 1000).toFixed(2)}m × ${(wid / 1000).toFixed(2)}m` : '常规 1.8m 双人规格';
    return `${nameLabel}占地 ${dimDesc}，建议主卧净宽 ≥ 3.2 米以确保双侧床头柜与衣柜开门动线（比例仅供参考）。`;
  }
  return `${nameLabel}已按常规空间透视完成落位预览，实际定制尺寸支持按 10cm 步进微调（目测比例仅供参考）。`;
}

function resolveProductAndBilling(db, tenantId, { productId, sourceProductId }) {
  let product = null;
  let supplyLink = null;
  let effectiveSourceId = sourceProductId || null;

  if (productId) {
    // 1) 先查租户自有商品（按 id 或 legacy_code）
    product = db.prepare(`
      SELECT * FROM products
      WHERE tenant_id = ? AND (id = ? OR legacy_code = ?)
      LIMIT 1
    `).get(tenantId, productId, productId);

    // 2) 若未命中自有，再查下游门店认领记录（强制联动源商品在售、公开、认领可见与授权品类白名单）
    if (!product) {
      const listing = db.prepare(`
        SELECT l.*, s.id AS link_id, s.ai_cost_payer, s.factory_tenant_id AS link_factory_id,
               s.allowed_categories_json AS link_allowed_categories_json
        FROM store_catalog_listings l
        JOIN tenant_supply_links s
          ON s.factory_tenant_id = l.factory_tenant_id
         AND s.retailer_tenant_id = l.retailer_tenant_id
         AND s.status = 'active'
        JOIN products p
          ON p.id = l.source_product_id
         AND p.status = 'on_sale'
         AND p.showroom_level = 'public'
        WHERE l.retailer_tenant_id = ?
          AND l.is_visible = 1
          AND (l.id = ? OR l.source_product_id = ?)
        LIMIT 1
      `).get(tenantId, productId, productId);

      if (listing) {
        const sourceProduct = db.prepare(`
          SELECT * FROM products
          WHERE id = ? AND status = 'on_sale' AND showroom_level = 'public'
        `).get(listing.source_product_id);
        const allowedCategories = safeJsonParse(listing.link_allowed_categories_json, []);
        const categoryAllowed = !Array.isArray(allowedCategories)
          || allowedCategories.length === 0
          || (sourceProduct && allowedCategories.includes(sourceProduct.category_id));

        if (sourceProduct && categoryAllowed) {
          product = sourceProduct;
          effectiveSourceId = listing.source_product_id;
          supplyLink = {
            id: listing.link_id,
            factory_tenant_id: listing.link_factory_id,
            ai_cost_payer: listing.ai_cost_payer,
            custom_name: listing.custom_name,
          };
        }
      }
    }
  }

  const billingTenantId = (supplyLink && supplyLink.ai_cost_payer === 'factory_subsidy')
    ? supplyLink.factory_tenant_id
    : tenantId;

  return { product, supplyLink, effectiveSourceId, billingTenantId };
}

function preDeductTryonQuota(db, billingTenantId) {
  return withTransaction((tx) => {
    const sub = tx.prepare(`
      SELECT id, quota_tryon_total, quota_tryon_used, addon_tryon_balance, status
      FROM subscriptions
      WHERE tenant_id = ?
      LIMIT 1
    `).get(billingTenantId);

    if (!sub || sub.status !== 'active') {
      return { ok: false, reason: 'SUBSCRIPTION_INACTIVE' };
    }

    if (sub.quota_tryon_used < sub.quota_tryon_total) {
      tx.prepare(`
        UPDATE subscriptions
        SET quota_tryon_used = quota_tryon_used + 1, updated_at = ?
        WHERE id = ?
      `).run(new Date().toISOString(), sub.id);
      return { ok: true, bucket: 'plan', subscriptionId: sub.id };
    }

    if (sub.addon_tryon_balance > 0) {
      tx.prepare(`
        UPDATE subscriptions
        SET addon_tryon_balance = addon_tryon_balance - 1, updated_at = ?
        WHERE id = ?
      `).run(new Date().toISOString(), sub.id);
      return { ok: true, bucket: 'addon', subscriptionId: sub.id };
    }

    return { ok: false, reason: 'QUOTA_EXCEEDED' };
  }, db);
}

function refundTryonQuota(db, billingTenantId, bucket = 'plan') {
  try {
    withTransaction((tx) => {
      if (bucket === 'addon') {
        tx.prepare(`
          UPDATE subscriptions
          SET addon_tryon_balance = addon_tryon_balance + 1, updated_at = ?
          WHERE tenant_id = ?
        `).run(new Date().toISOString(), billingTenantId);
      } else {
        tx.prepare(`
          UPDATE subscriptions
          SET quota_tryon_used = CASE WHEN quota_tryon_used > 0 THEN quota_tryon_used - 1 ELSE 0 END,
              updated_at = ?
          WHERE tenant_id = ?
        `).run(new Date().toISOString(), billingTenantId);
      }
    }, db);
  } catch (err) {
    console.warn(`[tryon-router] refund quota failed: ${err.message}`);
  }
}

function buildTryonPrompt({ productName, customPrompt, presetId }) {
  const base = `将参考家具「${productName || '这款精选家具'}」自然真实地摆放入客户实拍房间中。保持房间原始墙面、地板、门窗、采光角度与生活氛围不变，仅替换或腾空原位置家具；严格保留目标家具的造型、材质纹理与色泽，落地阴影与透视比例真实可信。`;
  const parts = [base];
  if (presetId && presetId !== 'default') parts.push(`氛围预设：${presetId}`);
  if (customPrompt) parts.push(`补充要求：${customPrompt}`);
  return parts.join(' ');
}

/**
 * 1) 火山方舟 Seedream 4.0 / SeedEdit 多图融合接口
 */
async function callArkSeedream({ roomBuffer, productBuffer, prompt }) {
  const apiKey = process.env.ARK_API_KEY;
  if (!apiKey) return null;

  const model = process.env.ARK_IMAGE_MODEL || 'doubao-seedream-5-0-flash-260915';
  const baseUrl = (process.env.ARK_BASE_URL || 'https://ark.cn-beijing.volces.com/api/v3').replace(/\/+$/, '');

  const roomDataUri = `data:image/jpeg;base64,${roomBuffer.toString('base64')}`;
  const productDataUri = `data:image/jpeg;base64,${productBuffer.toString('base64')}`;

  const resp = await fetch(`${baseUrl}/images/generations`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model,
      prompt,
      image: [roomDataUri, productDataUri],
      size: '2K',
      response_format: 'b64_json',
      watermark: false,
    }),
    signal: AbortSignal.timeout(25000),
  });

  if (!resp.ok) {
    const errText = await resp.text().catch(() => '');
    const hint = /ModelNotOpen|ClosedEndpoint/i.test(errText)
      ? `（请在火山方舟控制台开通模型 ${model} 并检查 ARK_IMAGE_MODEL）`
      : '';
    throw new Error(`Ark HTTP ${resp.status}${hint}: ${errText.slice(0, 180)}`);
  }

  const json = await resp.json();
  const item = json?.data?.[0];
  if (item?.b64_json) {
    return {
      buffer: Buffer.from(item.b64_json, 'base64'),
      provider: 'ark_seedream',
      modelId: model,
      costMicroCny: 800, // ¥0.08
    };
  }
  if (item?.url) {
    const imgResp = await fetch(item.url, { signal: AbortSignal.timeout(15000) });
    if (imgResp.ok) {
      return {
        buffer: Buffer.from(await imgResp.arrayBuffer()),
        provider: 'ark_seedream',
        modelId: model,
        costMicroCny: 800,
      };
    }
  }
  throw new Error('Ark 返回体缺少有效图像数据');
}

/**
 * 2) 阿里云百炼 DashScope 图像编辑热备接口
 */
async function callDashScopeBailian({ roomBuffer, productBuffer, prompt }) {
  const apiKey = process.env.DASHSCOPE_API_KEY;
  if (!apiKey) return null;

  const model = process.env.DASHSCOPE_IMAGE_MODEL || 'qwen-image-edit-plus';
  const endpoint = process.env.DASHSCOPE_IMAGE_URL || 'https://dashscope.aliyuncs.com/api/v1/services/aigc/multimodal-generation/generation';

  const roomDataUri = `data:image/jpeg;base64,${roomBuffer.toString('base64')}`;
  const productDataUri = `data:image/jpeg;base64,${productBuffer.toString('base64')}`;

  const resp = await fetch(endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model,
      input: {
        messages: [
          {
            role: 'user',
            content: [
              { image: roomDataUri },
              { image: productDataUri },
              { text: prompt },
            ],
          },
        ],
      },
      parameters: { watermark: false },
    }),
    signal: AbortSignal.timeout(30000),
  });

  if (!resp.ok) {
    const errText = await resp.text().catch(() => '');
    throw new Error(`DashScope HTTP ${resp.status}: ${errText.slice(0, 180)}`);
  }

  const json = await resp.json();
  const content = json?.output?.choices?.[0]?.message?.content || [];
  const imgItem = content.find((c) => c?.image);
  if (imgItem?.image) {
    if (imgItem.image.startsWith('data:image/')) {
      const base64 = imgItem.image.split(',')[1];
      return {
        buffer: Buffer.from(base64, 'base64'),
        provider: 'dashscope_bailian',
        modelId: model,
        costMicroCny: 2000, // ¥0.20
      };
    }
    const imgResp = await fetch(imgItem.image, { signal: AbortSignal.timeout(15000) });
    if (imgResp.ok) {
      return {
        buffer: Buffer.from(await imgResp.arrayBuffer()),
        provider: 'dashscope_bailian',
        modelId: model,
        costMicroCny: 2000,
      };
    }
  }
  throw new Error('DashScope 返回体缺少有效图像');
}

/**
 * 3) TwoFish /v1/images/edits 备选接口
 */
async function callTwoFishEdits({ roomBuffer, productBuffer, prompt }) {
  const apiKey = process.env.TWO_FISH_API_KEY;
  if (!apiKey) return null;

  const url = process.env.TWO_FISH_EDITS_URL || 'https://twofishai.com/v1/images/edits';
  const model = process.env.TWO_FISH_IMAGE_MODEL || 'gpt-image-2';

  const form = new FormData();
  form.append('model', model);
  form.append('prompt', prompt);
  form.append('image[]', new Blob([roomBuffer], { type: 'image/jpeg' }), 'room.jpg');
  form.append('image[]', new Blob([productBuffer], { type: 'image/jpeg' }), 'product.jpg');

  const resp = await fetch(url, {
    method: 'POST',
    headers: { Authorization: `Bearer ${apiKey}` },
    body: form,
    signal: AbortSignal.timeout(35000),
  });

  if (!resp.ok) {
    const errText = await resp.text().catch(() => '');
    throw new Error(`TwoFish HTTP ${resp.status}: ${errText.slice(0, 180)}`);
  }

  const json = await resp.json();
  const item = json?.data?.[0];
  if (item?.b64_json) {
    return {
      buffer: Buffer.from(item.b64_json, 'base64'),
      provider: 'twofish',
      modelId: model,
      costMicroCny: 2500, // ¥0.25
    };
  }
  if (item?.url) {
    const imgResp = await fetch(item.url, { signal: AbortSignal.timeout(15000) });
    if (imgResp.ok) {
      return {
        buffer: Buffer.from(await imgResp.arrayBuffer()),
        provider: 'twofish',
        modelId: model,
        costMicroCny: 2500,
      };
    }
  }
  throw new Error('TwoFish 返回体缺少有效图像');
}

/**
 * 诚实兜底合成：使用 sharp 生成「实景参考预览合成图」（绝不假装 AI 真合成，且退还配额）
 */
async function buildHonestPreviewFallback({ roomBuffer, productBuffer, productName }) {
  const sharp = await getSharp();
  if (sharp) {
    try {
      const canvasW = 1024;
      const canvasH = 720;
      const bg = await sharp(roomBuffer)
        .rotate()
        .resize(canvasW, canvasH, { fit: 'cover' })
        .toBuffer();

      const cardW = 360;
      const cardH = 260;
      const productThumb = await sharp(productBuffer)
        .rotate()
        .resize(cardW - 24, cardH - 56, { fit: 'cover' })
        .jpeg({ quality: 88 })
        .toBuffer();

      const safeTitle = String(productName || '意向家具实景参考')
        .replace(/[<>&'"]/g, '')
        .slice(0, 18);

      const overlaySvg = Buffer.from(`
        <svg xmlns="http://www.w3.org/2000/svg" width="${canvasW}" height="${canvasH}">
          <rect x="28" y="24" width="388" height="44" rx="22" fill="rgba(44,44,44,0.82)"/>
          <text x="222" y="52" text-anchor="middle" font-family="'PingFang SC','Microsoft YaHei',sans-serif" font-size="18" fill="#F5F2EE" font-weight="600">实景参考预览模式 · 本次未扣除试摆额度</text>
          <rect x="34" y="${canvasH - cardH - 34}" width="${cardW}" height="${cardH}" rx="18" fill="rgba(255,255,255,0.95)" stroke="#D9D4CD" stroke-width="2"/>
          <text x="${34 + cardW / 2}" y="${canvasH - 50}" text-anchor="middle" font-family="'PingFang SC','Microsoft YaHei',sans-serif" font-size="17" fill="#2C2C2C" font-weight="600">${safeTitle}</text>
        </svg>
      `, 'utf8');

      const composed = await sharp(bg)
        .composite([
          { input: overlaySvg, top: 0, left: 0 },
          { input: productThumb, top: canvasH - cardH - 22, left: 46 },
        ])
        .jpeg({ quality: 88 })
        .toBuffer();

      return composed;
    } catch (err) {
      console.warn(`[tryon-router] sharp preview fallback warning: ${err.message}`);
    }
  }

  return roomBuffer;
}

function updateJobProgress(db, jobId, { status = 'running', progressPct, stageText }) {
  db.prepare(`
    UPDATE tryon_jobs
    SET status = ?, progress_pct = ?, stage_text = ?
    WHERE id = ?
  `).run(status, progressPct, stageText, jobId);

  emitJobEvent(jobId, 'progress', {
    jobId,
    status,
    progressPct,
    stageText,
  });
}

function saveTryonOutputFile(tenantId, jobId, buffer, ext = 'jpg', uploadsDir = '') {
  const effectiveUploadsDir = uploadsDir ? path.resolve(uploadsDir) : path.join(ROOT_DIR, 'uploads');
  const dir = path.join(effectiveUploadsDir, 'tenants', tenantId, 'tryon');
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const filename = `${jobId}.${ext}`;
  const fullPath = path.join(dir, filename);
  fs.writeFileSync(fullPath, buffer);
  return {
    fullPath,
    url: `/uploads/tenants/${tenantId}/tryon/${filename}`,
  };
}

async function runTryonWorker(ctx) {
  const {
    jobId,
    tenantId,
    tenantSlug,
    userId,
    anonId,
    productId,
    productName,
    productCategoryId,
    productLengthMm,
    productWidthMm,
    roomBuffer,
    roomUrl,
    productBuffer,
    productImageUrl,
    presetId,
    customPrompt,
    billingTenantId,
    quotaBucket,
    uploadsDir,
    sourceFactoryTenantId,
  } = ctx;

  const db = getDb();
  const startedAt = Date.now();
  const effectiveUploadsDir = uploadsDir ? path.resolve(uploadsDir) : path.join(ROOT_DIR, 'uploads');
  const roomResolveOpts = { tenantId, uploadsDir: effectiveUploadsDir };
  const productResolveOpts = {
    tenantId,
    uploadsDir: effectiveUploadsDir,
    allowedExtraDirs: isSafeTenantSegment(sourceFactoryTenantId)
      ? [path.resolve(effectiveUploadsDir, 'tenants', sourceFactoryTenantId, 'products')]
      : [],
  };

  try {
    // 阶段 1 (15%)
    updateJobProgress(db, jobId, {
      status: 'running',
      progressPct: 15,
      stageText: '正在看您家客厅的采光和地面角度…',
    });

    const [loadedRoomBuf, loadedProductBuf] = await Promise.all([
      loadImageBuffer(roomBuffer, roomUrl, '/images/default-room.jpg', roomResolveOpts),
      loadImageBuffer(productBuffer, productImageUrl, '/images/sofa-1.jpg', productResolveOpts),
    ]);

    // 阶段 2 (42%)
    updateJobProgress(db, jobId, {
      status: 'running',
      progressPct: 42,
      stageText: '先帮您把原来的旧家具腾出位置…',
    });

    const prompt = buildTryonPrompt({ productName, customPrompt, presetId });

    // 阶段 3 (72%)
    updateJobProgress(db, jobId, {
      status: 'running',
      progressPct: 72,
      stageText: `正在把「${productName || '这款家具'}」搬进来摆正…`,
    });

    let aiResult = null;
    const providerErrors = [];

    // 路由顺序（中国境内租户严格遵循《个保法》第 38 条数据不出境）：
    // ① 火山方舟 Seedream（境内合规主路径）→ ② 阿里百炼（境内热备）
    // ③ 仅显式开启 ALLOW_CROSS_BORDER_TRYON=1（如独立海外版）时才允许跨境 TwoFish 兜底
    const providers = [
      { name: 'ark_seedream', fn: callArkSeedream },
      { name: 'dashscope_bailian', fn: callDashScopeBailian },
    ];
    if (process.env.ALLOW_CROSS_BORDER_TRYON === '1') {
      providers.push({ name: 'twofish', fn: callTwoFishEdits });
    }

    for (const p of providers) {
      try {
        const res = await p.fn({ roomBuffer: loadedRoomBuf, productBuffer: loadedProductBuf, prompt });
        if (res && Buffer.isBuffer(res.buffer) && res.buffer.length > 0) {
          aiResult = res;
          break;
        }
      } catch (err) {
        providerErrors.push(`${p.name}: ${err.message}`);
      }
    }

    // 阶段 4 (92%)
    updateJobProgress(db, jobId, {
      status: 'running',
      progressPct: 92,
      stageText: '正在细调光影并添加合规标识…',
    });

    let finalBuffer;
    let resultGrade;
    let providerName;
    let modelId;
    let costMicroCny;
    let errorNote = '';

    if (aiResult) {
      const compliant = await applyGb45438Compliance(aiResult.buffer, {
        tenantSlug,
        jobId,
        provider: aiResult.provider,
      });
      finalBuffer = compliant.buffer;
      resultGrade = 'real_ai';
      providerName = aiResult.provider;
      modelId = aiResult.modelId;
      costMicroCny = aiResult.costMicroCny;

      // 真实合成写入不可变算力账本
      db.prepare(`
        INSERT INTO usage_ledger (
          tenant_id, event_type, ref_id, provider, model_id,
          units, unit_type, upstream_cost_micro, billed_quota_delta, created_at
        ) VALUES (?, 'tryon_generate', ?, ?, ?, 1, 'image', ?, 1, ?)
      `).run(
        billingTenantId,
        jobId,
        providerName,
        modelId,
        costMicroCny,
        new Date().toISOString()
      );
    } else {
      // 诚实兜底：退还配额，标记 preview_fallback，绝不假装真合成
      refundTryonQuota(db, billingTenantId, quotaBucket);
      const previewBuf = await buildHonestPreviewFallback({
        roomBuffer: loadedRoomBuf,
        productBuffer: loadedProductBuf,
        productName,
      });
      const compliant = await applyGb45438Compliance(previewBuf, {
        tenantSlug,
        jobId,
        provider: 'local_preview',
      });
      finalBuffer = compliant.buffer;
      resultGrade = 'preview_fallback';
      providerName = 'local_preview';
      modelId = 'honest-preview-v1';
      costMicroCny = 0;
      errorNote = providerErrors.length
        ? `上游模型暂不可用，已切换实景参考预览并退还额度（${providerErrors[0].slice(0, 100)}）`
        : '当前环境未配置生图密钥，已生成实景参考预览图并退还额度';
    }

    const saved = saveTryonOutputFile(tenantId, jobId, finalBuffer, 'jpg', effectiveUploadsDir);
    const sizeCheckText = buildSizeCheckText({
      productName,
      lengthMm: productLengthMm,
      widthMm: productWidthMm,
      categoryId: productCategoryId,
    });
    const latencyMs = Math.max(1, Date.now() - startedAt);
    const finishedAt = new Date().toISOString();

    db.prepare(`
      UPDATE tryon_jobs
      SET status = 'completed',
          progress_pct = 100,
          stage_text = ?,
          provider = ?,
          model_id = ?,
          result_image_url = ?,
          result_grade = ?,
          size_check_text = ?,
          error_message = ?,
          cost_micro_cny = ?,
          latency_ms = ?,
          finished_at = ?
      WHERE id = ?
    `).run(
      resultGrade === 'real_ai' ? '试摆完成！已添加 GB 45438 合规标识' : '已生成实景参考预览图（未扣额度）',
      providerName,
      modelId,
      saved.url,
      resultGrade,
      sizeCheckText,
      errorNote,
      costMicroCny,
      latencyMs,
      finishedAt,
      jobId
    );

    const donePayload = {
      jobId,
      tenantId,
      status: 'completed',
      progressPct: 100,
      provider: providerName,
      modelId,
      resultImageUrl: saved.url,
      resultGrade,
      sizeCheckText,
      errorMessage: errorNote,
      costMicroCny,
      latencyMs,
      cacheHit: false,
      finishedAt,
    };

    emitJobEvent(jobId, 'completed', donePayload);

    // 推送商家试摆实时商机雷达（归属当前 C 端所在门店，上游工厂不可见客户明细）
    emitRadarEvent({
      tenantId,
      leadType: 'tryon_radar',
      customerUserId: userId,
      anonId,
      customerName: '客厅试摆访客',
      intentItems: productName ? [{ productId, name: productName }] : [],
      payload: {
        jobId,
        resultImageUrl: saved.url,
        resultGrade,
        roomUrl,
        sizeCheckText,
      },
      chatSummary: `客户刚刚将「${productName || '意向家具'}」试摆进自家空间`,
    });
  } catch (err) {
    refundTryonQuota(db, billingTenantId, quotaBucket);
    const finishedAt = new Date().toISOString();
    const latencyMs = Math.max(1, Date.now() - startedAt);
    db.prepare(`
      UPDATE tryon_jobs
      SET status = 'failed',
          stage_text = '试摆任务执行失败，已退还本次额度',
          error_message = ?,
          latency_ms = ?,
          finished_at = ?
      WHERE id = ?
    `).run(err.message || 'UNKNOWN_ERROR', latencyMs, finishedAt, jobId);

    emitJobEvent(jobId, 'failed', {
      jobId,
      status: 'failed',
      errorMessage: err.message || 'UNKNOWN_ERROR',
      finishedAt,
    });
  }
}

/**
 * 发起异步 AI 试摆任务（含内容寻址缓存命中 + 原子配额预扣 + 后台四阶段流水线）
 */
export async function enqueueTryonJob({
  tenantId,
  userId = null,
  anonId = null,
  productId = null,
  sourceProductId = null,
  skuId = null,
  roomId = null,
  roomBuffer = null,
  roomUrl = '',
  productBuffer = null,
  productImageUrl = '',
  productName = '',
  presetId = 'default',
  customPrompt = '',
  qualityTier = 'standard',
  uploadsDir = '',
} = {}) {
  if (!tenantId) {
    const err = new Error('缺少 tenantId');
    err.status = 400;
    throw err;
  }

  const effectiveUploadsDir = uploadsDir ? path.resolve(uploadsDir) : path.join(ROOT_DIR, 'uploads');

  // 严防 roomUrl 路径穿越、跨租户读取他店房间照或内网 SSRF
  if (!Buffer.isBuffer(roomBuffer) && roomUrl && isUnsafeRoomUrlInput(roomUrl, tenantId)) {
    const err = new Error('房间图片地址不合法或无权访问该路径');
    err.status = 400;
    err.code = 'INVALID_ROOM_URL';
    throw err;
  }

  const db = getDb();
  const tenant = db.prepare('SELECT id, slug, name, privacy_config_json FROM tenants WHERE id = ?').get(tenantId);
  if (!tenant) {
    const err = new Error('未找到对应门店/工厂租户');
    err.status = 404;
    throw err;
  }

  const { product, supplyLink, effectiveSourceId, billingTenantId } = resolveProductAndBilling(db, tenantId, {
    productId,
    sourceProductId,
  });

  const resolvedProductName = productName || supplyLink?.custom_name || product?.name || '意向家具';
  const resolvedProductImg = productImageUrl || product?.cover_image || '/images/sofa-1.jpg';
  const resolvedCategoryId = product?.category_id || 'sofa';
  const resolvedLengthMm = Number(product?.length_mm) || 0;
  const resolvedWidthMm = Number(product?.width_mm) || 0;

  let roomSha = '';
  if (Buffer.isBuffer(roomBuffer) && roomBuffer.length > 0) {
    roomSha = sha256(roomBuffer);
  } else if (roomId) {
    const roomRow = db.prepare('SELECT image_sha256, image_url FROM rooms WHERE id = ? AND tenant_id = ?').get(roomId, tenantId);
    roomSha = roomRow?.image_sha256 || sha256(String(roomUrl || roomId));
  } else {
    roomSha = sha256(String(roomUrl || 'default-room'));
  }

  const legacyCacheKey = sha256([
    tenantId,
    roomSha,
    resolvedProductImg,
    String(presetId || 'default'),
    String(customPrompt || '').trim(),
    String(qualityTier || 'standard'),
  ].join('|'));

  // 语义化试摆缓存键：yxjia:v2:tryon:<tenantSlug>:<productEntity>:<qualityTier_preset>:rm_<hash12>
  const prodEntity = String(product?.legacy_code || productId || resolvedCategoryId || 'item').slice(0, 28);
  const tierVariant = `${String(qualityTier || 'std').slice(0, 10)}_${String(presetId || 'def').slice(0, 12)}`;
  const cacheKey = buildSemanticCacheKey({
    domain: 'tryon',
    tenantSlug: tenant.slug || tenantId,
    entity: prodEntity,
    variant: tierVariant,
    discriminator: legacyCacheKey,
  });

  // 0. 并发/重复提交去重：同一访客对同一 cache_key 已有进行中任务时复用，不重复建任务与扣额
  const inflight = db.prepare(`
    SELECT id, status, progress_pct, stage_text
    FROM tryon_jobs
    WHERE tenant_id = ?
      AND cache_key IN (?, ?)
      AND status IN ('queued', 'running')
      AND COALESCE(user_id, '') = ?
      AND COALESCE(anon_id, '') = ?
    ORDER BY created_at DESC
    LIMIT 1
  `).get(tenantId, cacheKey, legacyCacheKey, userId || '', anonId || '');
  if (inflight) {
    return {
      jobId: inflight.id,
      status: inflight.status,
      cacheHit: false,
      cacheKey,
      deduped: true,
      progressPct: inflight.progress_pct,
      stageText: inflight.stage_text,
      billingTenantId,
    };
  }

  // 1. 内容寻址缓存命中：零成本秒回、不扣配额（兼容读取历史旧哈希键）
  // 当生产环境配置了真实国内生图 Key 时，强制仅复用 real_ai 缓存，严防 preview_fallback 毒化生产缓存
  const requireRealAiCache = hasRealTryonProviderConfigured();
  const cached = db.prepare(`
    SELECT *
    FROM tryon_jobs
    WHERE tenant_id = ?
      AND cache_key IN (?, ?)
      AND status = 'completed'
      AND result_image_url != ''
      ${requireRealAiCache ? "AND result_grade = 'real_ai'" : ''}
    ORDER BY created_at DESC
    LIMIT 1
  `).get(tenantId, cacheKey, legacyCacheKey);

  if (cached) {
    const hitJobId = newId('tryon');
    const now = new Date().toISOString();
    db.prepare(`
      INSERT INTO tryon_jobs (
        id, tenant_id, user_id, anon_id, source_product_id, product_id, sku_id, room_id,
        room_url, product_image_url, preset_id, custom_prompt, cache_key, cache_hit,
        quality_tier, status, progress_pct, stage_text, provider, model_id,
        result_image_url, result_grade, size_check_text, error_message,
        cost_micro_cny, latency_ms, created_at, finished_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, 'completed', 100, ?, ?, ?, ?, ?, ?, '', 0, 12, ?, ?)
    `).run(
      hitJobId,
      tenantId,
      userId,
      anonId,
      effectiveSourceId,
      productId || product?.id || null,
      skuId,
      roomId,
      roomUrl || cached.room_url,
      resolvedProductImg,
      String(presetId || 'default'),
      String(customPrompt || ''),
      cacheKey,
      String(qualityTier || 'standard'),
      '命中极速缓存，零等待呈现！',
      cached.provider,
      cached.model_id,
      cached.result_image_url,
      cached.result_grade,
      cached.size_check_text,
      now,
      now
    );

    emitRadarEvent({
      tenantId,
      leadType: 'tryon_radar',
      customerUserId: userId,
      anonId,
      customerName: '客厅试摆访客',
      intentItems: resolvedProductName ? [{ productId, name: resolvedProductName }] : [],
      payload: { jobId: hitJobId, resultImageUrl: cached.result_image_url, cacheHit: true },
      chatSummary: `客户再次查看了「${resolvedProductName}」的实景试摆效果`,
    });

    return {
      jobId: hitJobId,
      status: 'completed',
      cacheHit: true,
      cacheKey,
      progressPct: 100,
      stageText: '命中极速缓存，零等待呈现！',
      provider: cached.provider,
      modelId: cached.model_id,
      resultImageUrl: cached.result_image_url,
      resultGrade: cached.result_grade,
      sizeCheckText: cached.size_check_text,
      costMicroCny: 0,
      billingTenantId,
    };
  }

  // 2. 校验并原子预扣 1 次试摆配额（支持 factory_subsidy 从上游厂扣额）
  const deduct = preDeductTryonQuota(db, billingTenantId);
  if (!deduct.ok) {
    const err = new Error(
      deduct.reason === 'QUOTA_EXCEEDED'
        ? '本店 AI 试摆额度已用完，请联系顾问到店体验或升级套餐算力包'
        : '门店订阅状态未激活，暂不可发起试摆'
    );
    err.status = 429;
    err.code = deduct.reason;
    throw err;
  }

  // 3. 写入 queued 任务并立即返回 jobId，异步拉起 Worker
  const jobId = newId('tryon');
  const now = new Date().toISOString();
  db.prepare(`
    INSERT INTO tryon_jobs (
      id, tenant_id, user_id, anon_id, source_product_id, product_id, sku_id, room_id,
      room_url, product_image_url, preset_id, custom_prompt, cache_key, cache_hit,
      quality_tier, status, progress_pct, stage_text, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, 'queued', 5, '已进入试摆队列，马上开始…', ?)
  `).run(
    jobId,
    tenantId,
    userId,
    anonId,
    effectiveSourceId,
    productId || product?.id || null,
    skuId,
    roomId,
    roomUrl || '',
    resolvedProductImg,
    String(presetId || 'default'),
    String(customPrompt || ''),
    cacheKey,
    String(qualityTier || 'standard'),
    now
  );

  emitJobEvent(jobId, 'queued', {
    jobId,
    status: 'queued',
    progressPct: 5,
    stageText: '已进入试摆队列，马上开始…',
  });

  setImmediate(() => {
    runTryonWorker({
      jobId,
      tenantId,
      tenantSlug: tenant.slug,
      userId,
      anonId,
      productId: productId || product?.id || null,
      productName: resolvedProductName,
      productCategoryId: resolvedCategoryId,
      productLengthMm: resolvedLengthMm,
      productWidthMm: resolvedWidthMm,
      roomBuffer,
      roomUrl,
      productBuffer,
      productImageUrl: resolvedProductImg,
      presetId,
      customPrompt,
      billingTenantId,
      quotaBucket: deduct.bucket,
      uploadsDir: effectiveUploadsDir,
      sourceFactoryTenantId: supplyLink?.factory_tenant_id || '',
    });
  });

  return {
    jobId,
    status: 'queued',
    cacheHit: false,
    progressPct: 5,
    stageText: '已进入试摆队列，马上开始…',
    billingTenantId,
  };
}

function formatTryonRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    jobId: row.id,
    tenantId: row.tenant_id,
    userId: row.user_id,
    anonId: row.anon_id,
    productId: row.product_id,
    sourceProductId: row.source_product_id,
    skuId: row.sku_id,
    roomId: row.room_id,
    roomUrl: row.room_url,
    productImageUrl: row.product_image_url,
    presetId: row.preset_id,
    customPrompt: row.custom_prompt,
    cacheKey: row.cache_key,
    cacheHit: Boolean(row.cache_hit),
    qualityTier: row.quality_tier,
    status: row.status,
    progressPct: row.progress_pct,
    stageText: row.stage_text,
    provider: row.provider,
    modelId: row.model_id,
    resultImageUrl: row.result_image_url,
    resultGrade: row.result_grade,
    sizeCheckText: row.size_check_text,
    errorMessage: row.error_message,
    costMicroCny: row.cost_micro_cny,
    latencyMs: row.latency_ms,
    createdAt: row.created_at,
    finishedAt: row.finished_at,
  };
}

export function getTryonJob(jobId, tenantId = null) {
  if (!jobId) return null;
  const db = getDb();
  const row = tenantId
    ? db.prepare('SELECT * FROM tryon_jobs WHERE id = ? AND tenant_id = ?').get(jobId, tenantId)
    : db.prepare('SELECT * FROM tryon_jobs WHERE id = ?').get(jobId);
  return formatTryonRow(row);
}

/**
 * 订阅试摆任务实时进度（用于 SSE 推送）；若任务已结束则立刻推送终态
 * 返回取消订阅函数 unsubscribe()
 */
export function subscribeTryonJob(jobId, listener) {
  if (!jobId || typeof listener !== 'function') return () => {};

  const entry = getOrCreateJobEmitter(jobId);
  const snapshot = getTryonJob(jobId);
  if (snapshot && (snapshot.status === 'completed' || snapshot.status === 'failed')) {
    setImmediate(() => {
      listener({ event: snapshot.status, data: snapshot, ts: Date.now() });
    });
    return () => {};
  }

  // 同步补发订阅前已产生的事件，避免快速任务漏掉早期阶段；单线程下与 on('update') 之间无竞态窗口
  for (const evt of entry.history) {
    try { listener(evt); } catch { /* 单个订阅者异常不影响其他订阅 */ }
  }
  entry.emitter.on('update', listener);

  return () => {
    entry.emitter.off('update', listener);
  };
}

export function listTenantTryonJobs(tenantId, { limit = 20, offset = 0, userId = null, anonId = null } = {}) {
  if (!tenantId) return [];
  const db = getDb();
  const safeLimit = Math.min(Math.max(1, Number(limit) || 20), 100);
  const safeOffset = Math.max(0, Number(offset) || 0);

  const where = ['tenant_id = ?'];
  const params = [tenantId];
  if (userId) {
    where.push('user_id = ?');
    params.push(userId);
  } else if (anonId) {
    where.push('anon_id = ?');
    params.push(anonId);
  }

  const rows = db.prepare(`
    SELECT * FROM tryon_jobs
    WHERE ${where.join(' AND ')}
    ORDER BY created_at DESC
    LIMIT ? OFFSET ?
  `).all(...params, safeLimit, safeOffset);

  return rows.map(formatTryonRow);
}

const RESHOOT_STYLE_MAP = {
  warm_minimal: {
    label: '暖调奶油影棚',
    bgTop: '#F7F3EC',
    bgBottom: '#E8DFD3',
    floorColor: '#DDD2C4',
    prompt: '将图中家具主体完整保留，彻底去除原有杂乱车间/展厅背景与杂物，放入高端杂志风暖调奶油极简影棚中，柔和自然漫反射光线，干净浅米灰墙面与温润木地板，保持家具造型、面料肌理、车线与色彩 100% 忠实还原。',
  },
  pure_white: {
    label: '纯净白底棚拍',
    bgTop: '#FDFDFD',
    bgBottom: '#F2F1EE',
    floorColor: '#E9E7E2',
    prompt: '将图中家具主体精细抠出并完全保留原有造型、材质纹理与色泽，去除背景一切杂物，置入专业家具电商纯白无缝影棚中，顶部柔和漫射光搭配真实细腻的落地自然阴影。',
  },
  luxury_gallery: {
    label: '意式高定艺术馆',
    bgTop: '#EFECE6',
    bgBottom: '#DDD7CE',
    floorColor: '#CFC7BC',
    prompt: '将图中家具主体原样保留，清除杂乱背景，放入意式高定艺术画廊感展厅中，微水泥质感墙面与柔光漫射大片光影，突出面料与木作工艺细节，电影级静物棚拍构图。',
  },
};

async function callArkStudioReshoot({ productBuffer, prompt }) {
  const apiKey = process.env.ARK_API_KEY;
  const model = process.env.ARK_IMAGE_MODEL;
  if (!apiKey || !model) return null;
  const baseUrl = (process.env.ARK_BASE_URL || 'https://ark.cn-beijing.volces.com/api/v3').replace(/\/+$/, '');
  const dataUri = `data:image/jpeg;base64,${productBuffer.toString('base64')}`;

  const resp = await fetch(`${baseUrl}/images/generations`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model,
      prompt,
      image: [dataUri],
      size: '2K',
      response_format: 'b64_json',
      watermark: false,
    }),
    signal: AbortSignal.timeout(30000),
  });

  if (!resp.ok) {
    const errText = await resp.text().catch(() => '');
    throw new Error(`Ark Reshoot HTTP ${resp.status}: ${errText.slice(0, 160)}`);
  }
  const json = await resp.json();
  const item = json?.data?.[0];
  if (item?.b64_json) {
    return {
      buffer: Buffer.from(item.b64_json, 'base64'),
      provider: 'ark_seedream',
      modelId: model,
      costMicroCny: 800,
    };
  }
  if (item?.url) {
    const imgResp = await fetch(item.url, { signal: AbortSignal.timeout(15000) });
    if (imgResp.ok) {
      return {
        buffer: Buffer.from(await imgResp.arrayBuffer()),
        provider: 'ark_seedream',
        modelId: model,
        costMicroCny: 800,
      };
    }
  }
  throw new Error('Ark Reshoot 返回缺少图像数据');
}

async function callDashScopeStudioReshoot({ productBuffer, prompt }) {
  const apiKey = process.env.DASHSCOPE_API_KEY;
  if (!apiKey) return null;
  const model = process.env.DASHSCOPE_IMAGE_MODEL || 'qwen-image-edit-plus';
  const endpoint = process.env.DASHSCOPE_IMAGE_URL || 'https://dashscope.aliyuncs.com/api/v1/services/aigc/multimodal-generation/generation';
  const dataUri = `data:image/jpeg;base64,${productBuffer.toString('base64')}`;

  const resp = await fetch(endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model,
      input: {
        messages: [
          {
            role: 'user',
            content: [{ image: dataUri }, { text: prompt }],
          },
        ],
      },
      parameters: { watermark: false },
    }),
    signal: AbortSignal.timeout(30000),
  });

  if (!resp.ok) {
    const errText = await resp.text().catch(() => '');
    throw new Error(`DashScope Reshoot HTTP ${resp.status}: ${errText.slice(0, 160)}`);
  }
  const json = await resp.json();
  const content = json?.output?.choices?.[0]?.message?.content || [];
  const imgItem = content.find((c) => c?.image);
  if (imgItem?.image) {
    if (imgItem.image.startsWith('data:image/')) {
      return {
        buffer: Buffer.from(imgItem.image.split(',')[1], 'base64'),
        provider: 'dashscope_bailian',
        modelId: model,
        costMicroCny: 2000,
      };
    }
    const imgResp = await fetch(imgItem.image, { signal: AbortSignal.timeout(15000) });
    if (imgResp.ok) {
      return {
        buffer: Buffer.from(await imgResp.arrayBuffer()),
        provider: 'dashscope_bailian',
        modelId: model,
        costMicroCny: 2000,
      };
    }
  }
  throw new Error('DashScope Reshoot 返回缺少图像');
}

async function buildStudioEnhancedFallback({ productBuffer, styleSpec, productName }) {
  const sharp = await getSharp();
  if (!sharp) return productBuffer;

  const canvasW = 1200;
  const canvasH = 900;
  const frameW = 1020;
  const frameH = 720;
  const padX = Math.round((canvasW - frameW) / 2);
  const padY = 66;

  // 对实拍商品图做自动色阶/亮度柔和提亮与去暗影锐化
  const enhanced = await sharp(productBuffer)
    .rotate()
    .resize(frameW, frameH, { fit: 'cover', position: 'attention' })
    .modulate({ brightness: 1.07, saturation: 1.05 })
    .sharpen({ sigma: 0.9 })
    .jpeg({ quality: 92 })
    .toBuffer();

  const safeTitle = String(productName || '精选家具').replace(/[<>&'"]/g, '').slice(0, 20);
  const safeStyle = String(styleSpec?.label || '纯净影棚').replace(/[<>&'"]/g, '');

  const backdropSvg = Buffer.from(`
    <svg xmlns="http://www.w3.org/2000/svg" width="${canvasW}" height="${canvasH}">
      <defs>
        <linearGradient id="bg" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stop-color="${styleSpec.bgTop}"/>
          <stop offset="72%" stop-color="${styleSpec.bgBottom}"/>
          <stop offset="100%" stop-color="${styleSpec.floorColor}"/>
        </linearGradient>
        <radialGradient id="glow" cx="50%" cy="28%" r="60%">
          <stop offset="0%" stop-color="#FFFFFF" stop-opacity="0.72"/>
          <stop offset="100%" stop-color="#FFFFFF" stop-opacity="0"/>
        </radialGradient>
      </defs>
      <rect width="${canvasW}" height="${canvasH}" fill="url(#bg)"/>
      <rect width="${canvasW}" height="${canvasH}" fill="url(#glow)"/>
      <rect x="${padX - 10}" y="${padY - 10}" width="${frameW + 20}" height="${frameH + 20}" rx="22" fill="#FFFFFF" fill-opacity="0.92"/>
      <text x="${canvasW / 2}" y="${canvasH - 46}" text-anchor="middle" font-family="'PingFang SC','Microsoft YaHei',sans-serif" font-size="22" fill="#3A2F27" font-weight="600">${safeTitle} · ${safeStyle}（影棚光影增强版）</text>
    </svg>
  `, 'utf8');

  return sharp(backdropSvg)
    .composite([{ input: enhanced, top: padY, left: padX }])
    .jpeg({ quality: 91 })
    .toBuffer();
}

/**
 * 「AI 棚拍重生」核心能力：
 * 将手机在车间/杂乱展厅拍的商品原图，经国内合规生图引擎重绘为纯净影棚主图（严禁任何海外图床）。
 * 未开通真生图引擎时，诚实执行「影棚柔光画布增强」并明确返回 resultGrade='studio_enhanced_fallback'（不扣生图成本）。
 */
export async function generateStudioReshootImage({
  tenantId,
  productBuffer,
  productUrl = '',
  productName = '',
  sceneStyle = 'warm_minimal',
  uploadsDir = '',
} = {}) {
  if (!isSafeTenantSegment(tenantId)) {
    throw new Error('无效的租户标识');
  }
  const effectiveUploadsDir = uploadsDir ? path.resolve(uploadsDir) : path.resolve(ROOT_DIR, 'uploads');
  const styleKey = RESHOOT_STYLE_MAP[sceneStyle] ? sceneStyle : 'warm_minimal';
  const styleSpec = RESHOOT_STYLE_MAP[styleKey];
  const srcBuffer = await loadImageBuffer(productBuffer, productUrl, '/images/sofa-1.jpg', {
    tenantId,
    uploadsDir: effectiveUploadsDir,
  });

  const t0 = Date.now();
  let outputBuffer = null;
  let provider = 'studio_local_enhance';
  let modelId = 'sharp-studio-enhance-v1';
  let resultGrade = 'studio_enhanced_fallback';
  let costMicroCny = 0;
  let fallbackReason = '';

  const prompt = `${styleSpec.prompt} 商品名称参考：${productName || '精品家具'}。`;

  if (hasRealTryonProviderConfigured()) {
    const runners = [
      () => callArkStudioReshoot({ productBuffer: srcBuffer, prompt }),
      () => callDashScopeStudioReshoot({ productBuffer: srcBuffer, prompt }),
    ];
    for (const run of runners) {
      try {
        const res = await run();
        if (res && res.buffer && res.buffer.length > 0) {
          outputBuffer = res.buffer;
          provider = res.provider;
          modelId = res.modelId;
          costMicroCny = res.costMicroCny || 800;
          resultGrade = 'ai_reshoot';
          break;
        }
      } catch (err) {
        fallbackReason = err?.message || '上游生图暂不可用';
      }
    }
  } else {
    fallbackReason = '尚未配置境内 AI 生图模型（ARK_IMAGE_MODEL 或 DASHSCOPE_API_KEY），已启用影棚柔光增强版';
  }

  if (!outputBuffer) {
    outputBuffer = await buildStudioEnhancedFallback({
      productBuffer: srcBuffer,
      styleSpec,
      productName,
    });
  }

  // 若是真 AI 重绘，强制加注 GB 45438-2025 合规标识
  const reshootId = newId('reshoot');
  if (resultGrade === 'ai_reshoot') {
    const compliant = await applyGb45438Compliance(outputBuffer, {
      jobId: reshootId,
      tenantId,
      provider,
      modelId,
      visibleBadgeText: 'AI 棚拍生成 · 仅供参考',
    });
    if (compliant?.buffer) outputBuffer = compliant.buffer;
  }

  const targetDir = path.join(effectiveUploadsDir, 'tenants', tenantId, 'products');
  fs.mkdirSync(targetDir, { recursive: true });
  const filename = `${reshootId}.jpg`;
  const absPath = path.join(targetDir, filename);
  fs.writeFileSync(absPath, outputBuffer);

  const imageUrl = `/uploads/tenants/${tenantId}/products/${filename}`;
  const latencyMs = Date.now() - t0;

  // 若发生真实上游调用则写入成本账本
  if (resultGrade === 'ai_reshoot') {
    try {
      const db = getDb();
      db.prepare(`
        INSERT INTO usage_ledger (
          tenant_id, event_type, ref_id, provider, model_id,
          units, unit_type, upstream_cost_micro, billed_quota_delta, created_at
        ) VALUES (?, 'studio_reshoot', ?, ?, ?, 1, 'image', ?, 0, ?)
      `).run(tenantId, reshootId, provider, modelId, costMicroCny, new Date().toISOString());
    } catch {
      // ignore ledger errors in isolated unit runs
    }
  }

  return {
    reshootId,
    imageUrl,
    sceneStyle: styleKey,
    sceneLabel: styleSpec.label,
    resultGrade,
    provider,
    modelId,
    costMicroCny,
    latencyMs,
    fallbackReason,
    bytes: outputBuffer.length,
  };
}
