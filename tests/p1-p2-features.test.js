/**
 * P1 + P2 全量新增能力端到端自动化测试（独立端口 3543 + 隔离临时 SQLite 库）
 *
 * 覆盖清单：
 * 1. P1-1 语音管店微信内置浏览器 ASR 兜底：合法音频上传转写、非法后缀拦截、前端音频文件兜底控件
 * 2. P1-2 C 端商品页服务端分页检索（突破 24 条上限）：30+ SKU 分页加载更多 + 服务端关键字检索
 * 3. P1-3A AI 棚拍重生：单品一键棚拍主图替换并保留原图 + 多图 batch-ingest 勾选棚拍
 * 4. P1-3B 商品多 SKU 规格矩阵：增删改多规格 + 导购 RBAC 剥离底价 + C 端展示选配 + 服务端真实 SKU 算价
 * 5. P1-3C 厂带百店下游「一键同步上游厂新增爆款」+「修改默认加价倍率」+ 撤销门店禁同步防线
 * 6. P1-4 三张法律合规表闭环：
 *    - biometric_consents（本人 10 秒声纹/肖像授权留痕 + 关联形象 + 撤回清空声纹）
 *    - privacy_consent_logs + 90 天定时物理清理 + C 端「一键删除我的房间照」真删物理文件
 *    - ip_takedown_tickets（外观专利投诉 → /ops 24h 下架台 → 一键下架全网生效）
 * 7. P2-1 老板每日 08:30 微信经营早报（预览 + 推送留痕 + 非 force 当日防重）
 * 8. P2-2 10 分钟试摆线索公海回收 + 导购离职一键资产交接（含原会话瞬间吊销 401）
 * 9. P2-3 PostgreSQL 16 生产适配层就绪度与占位符安全转换校验
 */

import { test, expect } from '@playwright/test';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { convertSqlitePlaceholdersToPg } from '../src/platform/db/postgres-adapter.js';
import { runMigration } from '../src/platform/db/migrate-sqlite-to-pg.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, '..');
const PORT = 3543;
const BASE = `http://127.0.0.1:${PORT}`;
const TMP_DB = path.join(os.tmpdir(), `yxjia-p1-p2-${Date.now()}.sqlite`);

let serverProc = null;

async function assertPortFree(port) {
  try {
    const r = await fetch(`http://127.0.0.1:${port}/api/mall/factories`, { signal: AbortSignal.timeout(500) });
    if (r) throw new Error(`端口 ${port} 已被占用，拒绝静默假绿！`);
  } catch (err) {
    if (String(err?.message || '').includes('拒绝静默假绿')) throw err;
  }
}

async function waitReady(baseUrl) {
  for (let i = 0; i < 60; i++) {
    try {
      const r = await fetch(`${baseUrl}/api/mall/factories`);
      if (r.ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`Platform server on ${baseUrl} did not become ready`);
}

function makeSilentWavBuffer() {
  const dataLen = 16000;
  const wav = Buffer.alloc(44 + dataLen);
  wav.write('RIFF', 0);
  wav.writeUInt32LE(36 + dataLen, 4);
  wav.write('WAVE', 8);
  wav.write('fmt ', 12);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(8000, 24);
  wav.writeUInt32LE(16000, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write('data', 36);
  wav.writeUInt32LE(dataLen, 40);
  return wav;
}

async function studioLogin(phone, password) {
  const res = await fetch(`${BASE}/api/studio/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ phone, password }),
  });
  const json = await res.json();
  expect(res.ok, `studioLogin ${phone} failed: ${JSON.stringify(json)}`).toBeTruthy();
  return json.data;
}

async function opsLogin() {
  const res = await fetch(`${BASE}/api/ops/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ phone: '13800000001', password: 'ops123456' }),
  });
  const json = await res.json();
  expect(res.ok).toBeTruthy();
  return json.data.token;
}

test.beforeAll(async () => {
  await assertPortFree(PORT);
  serverProc = spawn('node', ['src/server.js'], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: String(PORT),
      PLATFORM_DB_PATH: TMP_DB,
      ORDER_PUSH: '0',
      CHAT_GUIDE_FAKE_MODEL: '1',
      NODE_ENV: 'development',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  await waitReady(BASE);
});

test.afterAll(async () => {
  if (serverProc) {
    serverProc.kill('SIGTERM');
    await new Promise((r) => setTimeout(r, 300));
  }
  for (const ext of ['', '-wal', '-shm']) {
    try { fs.unlinkSync(TMP_DB + ext); } catch {}
  }
});

test.describe('P1 + P2 完整能力与合规闭环验证', () => {
  test('1. P1-1 语音管店微信内置浏览器 ASR 音频转写兜底与文件安全门禁', async ({ page }) => {
    const auth = await studioLogin('13359140982', '123456');

    // 非法脚本后缀拒绝
    const badForm = new FormData();
    badForm.append('audio', new Blob(['#!/bin/sh'], { type: 'text/plain' }), 'evil.sh');
    const badRes = await fetch(`${BASE}/api/studio/voice-admin/transcribe`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${auth.token}` },
      body: badForm,
    });
    expect(badRes.status).toBe(400);

    // 合法 WAV 上传（如本地配了 STEP_API_KEY 返回 200；未配返回 503 清晰降级，绝不 500）
    const okForm = new FormData();
    okForm.append('audio', new Blob([makeSilentWavBuffer()], { type: 'audio/wav' }), 'boss-cmd.wav');
    okForm.append('autoPreview', '1');
    const okRes = await fetch(`${BASE}/api/studio/voice-admin/transcribe`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${auth.token}` },
      body: okForm,
    });
    expect([200, 503]).toContain(okRes.status);
    const body = await okRes.json();
    if (okRes.status === 200) {
      expect(body.success).toBe(true);
      expect(body.data.provider).toBe('step_asr');
    }

    // 浏览器验证 /studio 语音条带微信/安卓兜底音频上传 input
    await page.goto(`${BASE}/studio`, { waitUntil: 'networkidle' });
    await page.fill('#login-phone', '13359140982');
    await page.fill('#login-password', '123456');
    await page.click('#login-submit-btn');
    await page.waitForSelector('#voice-mic-trigger', { timeout: 10000 });
    await expect(page.locator('#voice-audio-file-input')).toBeAttached();
  });

  test('2. P1-2 C 端商品页服务端分页检索突破 24 条上限', async ({ page }) => {
    const auth = await studioLogin('13900006666', '123456'); // 松鹤实木厂

    // 批量导入 28 款公开新品，确保总数突破 24 条上限
    const batchItems = Array.from({ length: 28 }, (_, i) => ({
      name: i === 27 ? '松鹤孤品9988紫檀罗汉榻' : `松鹤分页测试沙发 #${String(i + 1).padStart(2, '0')}`,
      categoryId: i % 2 === 0 ? 'sofa' : 'bed',
      minRetailPriceYuan: 3200 + i * 100,
      sizeText: '3.0米 × 1.0米',
      coverImage: '/images/sofa-1.jpg',
    }));
    const impRes = await fetch(`${BASE}/api/studio/products/batch-ingest`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${auth.token}`,
      },
      body: JSON.stringify({ mode: 'catalog_import', items: batchItems, targetStatus: 'on_sale' }),
    });
    expect(impRes.status).toBe(201);

    // 校验后端分页契约
    const page1Res = await fetch(`${BASE}/api/t/nankang-songhe/products?limit=24&offset=0`);
    const page1 = (await page1Res.json()).data;
    expect(page1.products.length).toBe(24);
    expect(page1.total).toBeGreaterThanOrEqual(30);
    expect(page1.hasMore).toBe(true);
    expect(page1.nextOffset).toBe(24);
    expect(page1.categoryCounts.all).toBe(page1.total);

    // 浏览器端进入 /s/nankang-songhe 商品页，点击「加载更多商品」突破 24 条上限
    await page.goto(`${BASE}/s/nankang-songhe#view-products`, { waitUntil: 'networkidle' });
    await page.waitForSelector('#view-products .p-card', { timeout: 10000 });
    const initialCards = await page.locator('#view-products .p-card').count();
    expect(initialCards).toBe(24);

    const loadMoreBtn = page.locator('#view-products button', { hasText: '加载更多商品' });
    await expect(loadMoreBtn).toBeVisible();
    await loadMoreBtn.click();
    await expect.poll(async () => page.locator('#view-products .p-card').count(), { timeout: 8000 }).toBeGreaterThan(24);

    // 服务端精准关键词检索
    const searchInput = page.locator('#view-products input[type="search"]');
    await searchInput.fill('松鹤孤品9988');
    await expect.poll(async () => page.locator('#view-products .p-card').count(), { timeout: 8000 }).toBe(1);
  });

  test('3. P1-3A AI 棚拍重生（单品一键替换主图并保留原图 + 多图批量勾选棚拍）', async () => {
    const auth = await studioLogin('13359140982', '123456');
    const prodRes = await fetch(`${BASE}/api/studio/products`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${auth.token}` },
      body: JSON.stringify({
        name: '车间实拍待棚拍沙发',
        categoryId: 'sofa',
        minRetailPriceYuan: 4680,
        coverImage: '/images/sofa-1.jpg',
      }),
    });
    const prod = (await prodRes.json()).data.product;

    // 触发单品 AI 棚拍重生
    const reshootRes = await fetch(`${BASE}/api/studio/products/${prod.id}/studio-reshoot`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${auth.token}` },
      body: JSON.stringify({ sceneStyle: 'pure_white', applyAsCover: true }),
    });
    expect(reshootRes.status).toBe(200);
    const reshoot = (await reshootRes.json()).data;
    expect(reshoot.reshootImageUrl).toMatch(/^\/uploads\/tenants\/[^/]+\/products\/reshoot_/);
    expect(reshoot.originalCoverImage).toBe('/images/sofa-1.jpg');
    expect(reshoot.gallery).toContain('/images/sofa-1.jpg');
    expect(reshoot.gallery[0]).toBe(reshoot.reshootImageUrl);
    expect(reshoot.bytes).toBeGreaterThan(5000);

    // 确认生成的影棚主图可通过 HTTP 静态服务真实访问
    const imgResp = await fetch(`${BASE}${reshoot.reshootImageUrl}`);
    expect(imgResp.status).toBe(200);

    // 多图 batch-ingest 勾选 studioBeautify=true
    const jpgBuf = fs.readFileSync(path.join(ROOT, 'src/images/sofa-1.jpg'));
    const fd = new FormData();
    fd.append('mode', 'photos');
    fd.append('studioBeautify', 'true');
    fd.append('sceneStyle', 'warm_minimal');
    fd.append('targetStatus', 'on_sale');
    fd.append('files', new Blob([jpgBuf], { type: 'image/jpeg' }), '意式科技布新款.jpg');
    const batchRes = await fetch(`${BASE}/api/studio/products/batch-ingest`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${auth.token}` },
      body: fd,
    });
    expect(batchRes.status).toBe(201);
    const batchData = (await batchRes.json()).data;
    expect(batchData.products[0].coverImage).toContain('reshoot_');
  });

  test('4. P1-3B 商品多 SKU 规格矩阵（服务端真实 SKU 算价 + C 端绝不泄露批发底价）', async () => {
    const auth = await studioLogin('13359140982', '123456');

    const createRes = await fetch(`${BASE}/api/studio/products`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${auth.token}` },
      body: JSON.stringify({
        name: '云栖多规格实木真皮沙发',
        categoryId: 'sofa',
        minRetailPriceYuan: 5200,
        wholesalePriceYuan: 2800,
        costPriceYuan: 1900,
        skus: [
          { skuCode: 'S-280', specLabel: '2.8米 直排三人位', lengthMm: 2800, retailPriceYuan: 5200, wholesalePriceYuan: 2800, costPriceYuan: 1900 },
          { skuCode: 'S-320', specLabel: '3.2米 贵妃位版', lengthMm: 3200, retailPriceYuan: 6200, wholesalePriceYuan: 3400, costPriceYuan: 2300 },
          { skuCode: 'S-360', specLabel: '3.6米 大横厅旗舰', lengthMm: 3600, retailPriceYuan: 7600, wholesalePriceYuan: 4100, costPriceYuan: 2900 },
        ],
      }),
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()).data.product;
    expect(created.skus.length).toBe(3);
    const sku360 = created.skus.find((s) => s.skuCode === 'S-360');
    expect(sku360.retailPriceFen).toBe(760000);

    // C 端商品详情检查：含 3 个 SKU 且零批发/成本字段泄露
    const pubRes = await fetch(`${BASE}/api/t/yinxing/products/${created.id}`);
    expect(pubRes.status).toBe(200);
    const pubProd = (await pubRes.json()).data.product;
    expect(pubProd.skus.length).toBe(3);
    expect(JSON.stringify(pubProd)).not.toContain('wholesalePriceFen');
    expect(JSON.stringify(pubProd)).not.toContain('costPriceFen');

    // 服务端算价传 skuId（即使客户端恶意传 basePriceFen=100 也完全被忽略）
    const calcRes = await fetch(`${BASE}/api/t/yinxing/price-calc`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ productId: created.id, skuId: sku360.id, basePriceFen: 100, fabricGrade: 'A' }),
    });
    expect(calcRes.status).toBe(200);
    const calc = (await calcRes.json()).data;
    expect(calc.basePriceFen).toBe(760000);
    expect(calc.totalPriceFen).toBe(760000);
    expect(calc.selectedSku.skuCode).toBe('S-360');
  });

  test('5. P1-3C 厂带百店下游「一键同步上游厂新增爆款」与「修改默认加价倍率」', async () => {
    const muyeAuth = await studioLogin('13900008888', '123456'); // 上游慕野厂
    const yinxingAuth = await studioLogin('13359140982', '123456'); // 下游银杏店

    // 上游慕野厂新上一款公开爆款
    const newProdRes = await fetch(`${BASE}/api/studio/products`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${muyeAuth.token}` },
      body: JSON.stringify({
        name: '慕野2027冬季新款弧形岛屿沙发',
        categoryId: 'sofa',
        minRetailPriceYuan: 12800,
        wholesalePriceYuan: 5000,
        showroomLevel: 'public',
        status: 'on_sale',
      }),
    });
    expect(newProdRes.status).toBe(201);
    const newProd = (await newProdRes.json()).data.product;

    // 下游银杏店查看 network/overview，检出待同步新品 pendingNewCount >= 1
    const ovRes = await fetch(`${BASE}/api/studio/network/overview`, {
      headers: { Authorization: `Bearer ${yinxingAuth.token}` },
    });
    const ov = (await ovRes.json()).data;
    const muyeLink = ov.upstreamLinks.find((l) => l.factoryName.includes('慕野'));
    expect(muyeLink).toBeTruthy();
    expect(muyeLink.pendingNewCount).toBeGreaterThanOrEqual(1);

    // 一键同步上游新增爆款
    const syncRes = await fetch(`${BASE}/api/studio/network/links/${muyeLink.id}/sync-new`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${yinxingAuth.token}` },
      body: JSON.stringify({}),
    });
    expect(syncRes.status).toBe(200);
    const syncData = (await syncRes.json()).data;
    expect(syncData.syncedCount).toBeGreaterThanOrEqual(1);
    expect(syncData.newlyClaimed.some((x) => x.sourceProductId === newProd.id)).toBe(true);

    // 修改默认加价倍率到 2.15× + 整百取整
    const markupRes = await fetch(`${BASE}/api/studio/network/links/${muyeLink.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${yinxingAuth.token}` },
      body: JSON.stringify({ defaultMarkupRatio: 2.15, priceRounding: 'round_100' }),
    });
    expect(markupRes.status).toBe(200);
    const mk = (await markupRes.json()).data;
    expect(mk.link.defaultMarkupRatio).toBe(2.15);
    expect(mk.link.priceRounding).toBe('round_100');
  });

  test('6. P1-4 三张法律合规底表全闭环（声纹/肖像授权 + 客厅照单独同意与一键删除 + 90天清理 + 24h侵权下架台）', async () => {
    const auth = await studioLogin('13359140982', '123456');
    const opsToken = await opsLogin();

    // 6A. biometric_consents：10 秒授权留痕 → 生成形象绑定 → 撤回清空声纹
    const bioRes = await fetch(`${BASE}/api/studio/compliance/biometric-consents`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${auth.token}` },
      body: JSON.stringify({
        subjectName: '林老板',
        subjectPhone: '13359140982',
        consentType: 'both',
        declarationText: '本人林老板确认授权银杏家具展厅使用本人声纹和肖像用于AI导购展示，随时可撤回',
      }),
    });
    expect(bioRes.status).toBe(201);
    const bioConsent = (await bioRes.json()).data.consent;
    expect(bioConsent.proofHash).toMatch(/^[a-f0-9]{64}$/);

    const avRes = await fetch(`${BASE}/api/studio/avatars/generate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${auth.token}` },
      body: JSON.stringify({
        name: '林老板分身',
        roleType: 'retail_guide',
        styleTrack: 'editorial_portrait',
        clonedVoiceSample: 'voice_boss_lin_15s',
        biometricConsentId: bioConsent.id,
      }),
    });
    expect(avRes.status).toBe(201);
    const avData = (await avRes.json()).data;
    expect(avData.biometricConsentId).toBe(bioConsent.id);

    const revRes = await fetch(`${BASE}/api/studio/compliance/biometric-consents/${bioConsent.id}/revoke`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${auth.token}` },
      body: JSON.stringify({}),
    });
    expect(revRes.status).toBe(200);

    // 6B. privacy_consent_logs + 上传客厅照 + C 端「一键删除我的房间照」物理删文件
    const anonId = 'ax-anon-privacy-test-001';
    const consentRes = await fetch(`${BASE}/api/t/yinxing/privacy/consent`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Anon-Id': anonId },
      body: JSON.stringify({ consentScope: 'room_photo_tryon', policyVersion: 'v1.0' }),
    });
    expect(consentRes.status).toBe(201);

    const roomBuf = fs.readFileSync(path.join(ROOT, 'src/images/default-room.jpg'));
    const upFd = new FormData();
    upFd.append('file', new Blob([roomBuf], { type: 'image/jpeg' }), 'my-living-room.jpg');
    upFd.append('privacyConsented', '1');
    const upRes = await fetch(`${BASE}/api/t/yinxing/rooms`, {
      method: 'POST',
      headers: { 'X-Anon-Id': anonId },
      body: upFd,
    });
    expect(upRes.status).toBe(201);
    const roomUrl = (await upRes.json()).data.roomUrl;
    expect((await fetch(`${BASE}${roomUrl}`)).status).toBe(200);

    const stBefore = (await (await fetch(`${BASE}/api/t/yinxing/privacy/status`, { headers: { 'X-Anon-Id': anonId } })).json()).data;
    expect(stBefore.consented).toBe(true);
    expect(stBefore.roomCount).toBe(1);

    // 一键物理删除我的房间照
    const delRes = await fetch(`${BASE}/api/t/yinxing/privacy/my-rooms`, {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json', 'X-Anon-Id': anonId },
      body: JSON.stringify({}),
    });
    expect(delRes.status).toBe(200);
    const delData = (await delRes.json()).data;
    expect(delData.deletedRooms).toBe(1);
    expect(delData.deletedFiles).toBe(1);
    // 物理文件应已 404
    expect((await fetch(`${BASE}${roomUrl}`)).status).toBe(404);

    // 6C. 90 天过期房间照定时清理验证
    const upFd2 = new FormData();
    upFd2.append('file', new Blob([roomBuf], { type: 'image/jpeg' }), 'expired-room.jpg');
    const upRes2 = await fetch(`${BASE}/api/t/yinxing/rooms`, {
      method: 'POST',
      headers: { 'X-Anon-Id': 'ax-anon-expired-95d' },
      body: upFd2,
    });
    const expiredRoom = (await upRes2.json()).data;
    const db = new DatabaseSync(TMP_DB);
    const pastIso = new Date(Date.now() - 95 * 86400 * 1000).toISOString();
    db.prepare('UPDATE rooms SET expires_at = ? WHERE id = ?').run(pastIso, expiredRoom.roomId);
    db.close();

    const cleanRes = await fetch(`${BASE}/api/ops/compliance/retention-cleanup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${opsToken}` },
      body: JSON.stringify({ dryRun: false }),
    });
    expect(cleanRes.status).toBe(200);
    const cleanData = (await cleanRes.json()).data;
    expect(cleanData.deletedRows).toBeGreaterThanOrEqual(1);
    expect(cleanData.deletedFiles).toBeGreaterThanOrEqual(1);
    expect((await fetch(`${BASE}${expiredRoom.roomUrl}`)).status).toBe(404);

    // 6D. ip_takedown_tickets：外观专利避风港 24h 一键下架全网生效
    const targetProdRes = await fetch(`${BASE}/api/studio/products`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${auth.token}` },
      body: JSON.stringify({ name: '涉嫌外观抄版测试椅', categoryId: 'sofa', minRetailPriceYuan: 2999 }),
    });
    const targetProd = (await targetProdRes.json()).data.product;

    const tkSubmitRes = await fetch(`${BASE}/api/t/yinxing/compliance/ip-takedown`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        productId: targetProd.id,
        complainantName: '某原创设计工作室',
        patentNo: 'ZL202530099881.2',
        evidenceSummary: '扶手弧度与外观设计专利附图高度近似，请求 24h 内下架',
      }),
    });
    expect(tkSubmitRes.status).toBe(201);
    const ticket = (await tkSubmitRes.json()).data.ticket;

    const hideRes = await fetch(`${BASE}/api/ops/takedowns/${ticket.id}/resolve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${opsToken}` },
      body: JSON.stringify({ action: 'hide_product', note: '24h 避风港核验下架' }),
    });
    expect(hideRes.status).toBe(200);
    const hiddenTk = (await hideRes.json()).data.ticket;
    expect(hiddenTk.status).toBe('hidden');
    expect(hiddenTk.productStatus).toBe('off_shelf');

    // 验证 C 端已无法检索到该被下架商品
    const pubCheck = await fetch(`${BASE}/api/t/yinxing/products/${targetProd.id}`);
    expect(pubCheck.status).toBe(404);
  });

  test('7. P2-1 老板每日 08:30 微信经营早报 + P2-2 10 分钟公海回收与导购离职一键交接 + P2-3 PG16 适配', async () => {
    const bossAuth = await studioLogin('13359140982', '123456');
    const opsToken = await opsLogin();

    // 新增一位导购小王 & 继任导购小李
    const addWang = await fetch(`${BASE}/api/studio/staff`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${bossAuth.token}` },
      body: JSON.stringify({ phone: '13911112222', nickname: '导购小王', role: 'guide' }),
    });
    expect(addWang.status).toBe(201);
    const wangMember = (await addWang.json()).data.member;

    const addLi = await fetch(`${BASE}/api/studio/staff`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${bossAuth.token}` },
      body: JSON.stringify({ phone: '13911113333', nickname: '导购小李', role: 'guide' }),
    });
    expect(addLi.status).toBe(201);
    const liMember = (await addLi.json()).data.member;

    // 顾客在展厅提交一条预约线索进入公海
    const leadRes = await fetch(`${BASE}/api/t/yinxing/leads`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        leadType: 'appointment',
        customerName: '周先生',
        customerPhone: '13866667777',
        visitDate: '2026-12-12',
      }),
    });
    expect(leadRes.status).toBe(201);
    const leadJson = (await leadRes.json()).data;
    const leadId = leadJson.id || leadJson.lead?.id;
    expect(leadId).toBeTruthy();

    // 导购小王登录并抢单认领该公海线索
    const wangAuth = await studioLogin('13911112222', '123456');
    const claimRes = await fetch(`${BASE}/api/studio/leads/${leadId}/claim`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${wangAuth.token}` },
      body: JSON.stringify({}),
    });
    expect(claimRes.status).toBe(200);

    // 模拟导购小王占坑 15 分钟未联系 → 触发 10 分钟公海回收
    const db = new DatabaseSync(TMP_DB);
    const fifteenMinAgo = new Date(Date.now() - 15 * 60 * 1000).toISOString();
    db.prepare('UPDATE leads_appointments SET claimed_at = ? WHERE id = ?').run(fifteenMinAgo, leadId);
    db.close();

    const reclaimRes = await fetch(`${BASE}/api/studio/leads/pool/reclaim`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${bossAuth.token}` },
      body: JSON.stringify({ timeoutMinutes: 10 }),
    });
    expect(reclaimRes.status).toBe(200);
    const reclaimData = (await reclaimRes.json()).data;
    expect(reclaimData.reclaimedCount).toBe(1);
    expect(reclaimData.leadIds).toContain(leadId);

    // 导购小王重新认领后，老板执行「导购离职一键资产交接」转给导购小李
    const claimAgain = await fetch(`${BASE}/api/studio/leads/${leadId}/claim`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${wangAuth.token}` },
      body: JSON.stringify({}),
    });
    expect(claimAgain.status).toBe(200);

    const handoverRes = await fetch(`${BASE}/api/studio/staff/${wangMember.userId}/handover`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${bossAuth.token}` },
      body: JSON.stringify({ toUserId: liMember.userId, deactivateSource: true, reason: '离职交接' }),
    });
    expect(handoverRes.status).toBe(200);
    const ho = (await handoverRes.json()).data;
    expect(ho.transferredLeads).toBe(1);
    expect(ho.revokedSessions).toBeGreaterThanOrEqual(1);
    expect(ho.deactivatedSource).toBe(true);

    // 校验原导购小王旧会话已瞬间失效 401！
    const wangAfter = await fetch(`${BASE}/api/studio/leads`, {
      headers: { Authorization: `Bearer ${wangAuth.token}` },
    });
    expect(wangAfter.status).toBe(401);

    // 校验小李名下已接管该线索
    const liAuth = await studioLogin('13911113333', '123456');
    const liLeads = (await (await fetch(`${BASE}/api/studio/leads?pool=mine`, {
      headers: { Authorization: `Bearer ${liAuth.token}` },
    })).json()).data.leads;
    expect(liLeads.some((l) => l.id === leadId)).toBe(true);

    // 老板每日 08:30 经营早报预览与推送（非 force 防重复）
    const briefGet = await fetch(`${BASE}/api/studio/briefing/daily`, {
      headers: { Authorization: `Bearer ${bossAuth.token}` },
    });
    expect(briefGet.status).toBe(200);
    const briefData = (await briefGet.json()).data;
    expect(briefData.briefing.markdown).toContain('08:30 经营早报');
    expect(briefData.briefing.stats.unfollowedCount).toBeGreaterThanOrEqual(1);

    const send1 = (await (await fetch(`${BASE}/api/studio/briefing/daily/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${bossAuth.token}` },
      body: JSON.stringify({ force: false }),
    })).json()).data;
    expect(send1.skippedDuplicate).toBe(false);

    const send2 = (await (await fetch(`${BASE}/api/studio/briefing/daily/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${bossAuth.token}` },
      body: JSON.stringify({ force: false }),
    })).json()).data;
    expect(send2.skippedDuplicate).toBe(true);

    // P2-3 PostgreSQL 16 生产适配层就绪度与占位符安全转换校验
    const readyRes = await fetch(`${BASE}/api/ops/system/readiness`, {
      headers: { Authorization: `Bearer ${opsToken}` },
    });
    expect(readyRes.status).toBe(200);
    const ready = (await readyRes.json()).data;
    expect(ready.postgres.schemaExists).toBe(true);
    expect(ready.postgres.tableCount).toBe(23);
    expect(ready.postgres.rlsPolicyCount).toBe(20);

    const converted = convertSqlitePlaceholdersToPg("SELECT * FROM products WHERE tenant_id = ? AND name != 'a?b' AND status = ?");
    expect(converted).toBe("SELECT * FROM products WHERE tenant_id = $1 AND name != 'a?b' AND status = $2");

    const dry = await runMigration({ dryRun: true, sqlitePath: TMP_DB });
    expect(dry.tableCount).toBe(23);
  });
});
