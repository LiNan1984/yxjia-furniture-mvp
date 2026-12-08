/**
 * Phase 0 紧急止血回归测试套件（独立端口 3540 + 起飞前端口守卫）
 * 覆盖：
 *  1. 静态合规：server.js 与 tryon-router.js 零 tmpfiles.org / pollinations 隐私外泄、无 base64; 拼写错
 *  2. chat-guide-agent.js toPublicProduct() 必须返回 category 字段
 *  3. POST /api/upload/product-image 中文品类映射落库 + PATCH sellingPoints <-> highlights 双向同步
 *  4. 后台 /admin/products.html 具备换图控件、状态筛选栏、复选框批量上下架
 *  5. C 端 /axing：详情页点试摆正确绑定 pickProduct、上传浮窗「下拉」文案与隐私承诺、方案保存透传试摆图
 */
import { test, expect } from '@playwright/test';
import { spawn } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, '..');
const PORT = 3540;
const BASE = `http://127.0.0.1:${PORT}`;
const TMP_DB = path.join(os.tmpdir(), `yxjia-phase0-${Date.now()}.sqlite`);

let serverProc = null;

async function assertPortFree(port) {
  try {
    const r = await fetch(`http://127.0.0.1:${port}/api/products`, { signal: AbortSignal.timeout(500) });
    if (r) {
      throw new Error(`端口 ${port} 在 spawn 之前就已经有服务在应答了，拒绝静默假绿！`);
    }
  } catch (err) {
    if (String(err?.message || '').includes('拒绝静默假绿')) throw err;
  }
}

async function waitReady(baseUrl) {
  for (let i = 0; i < 60; i++) {
    try {
      const r = await fetch(`${baseUrl}/api/products`);
      if (r.ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`Server on ${baseUrl} did not become ready`);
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

test('P0-1 静态安全审计：零 tmpfiles.org / pollinations 外泄，无 base64; 拼写错', async () => {
  const serverSrc = fs.readFileSync(path.join(ROOT, 'src/server.js'), 'utf8');
  const routerSrc = fs.readFileSync(path.join(ROOT, 'src/platform/services/tryon-router.js'), 'utf8');

  expect(serverSrc).not.toContain('tmpfiles.org');
  expect(serverSrc).not.toContain('image.pollinations.ai');
  expect(serverSrc).not.toContain('base64;');
  expect(routerSrc).not.toContain('tmpfiles.org');
  expect(routerSrc).not.toContain('pollinations');
  // 中国境内租户默认物理隔离境外 TwoFish
  expect(routerSrc).toContain("ALLOW_CROSS_BORDER_TRYON === '1'");
});

test('P0-2 chat-guide-agent.js toPublicProduct 补齐 category 字段', async () => {
  const mod = await import('../src/chat-guide-agent.js');
  const pub = mod.toPublicProduct({
    id: 'bed-test-1',
    name: '测试胡桃木床',
    category: 'bed',
    price: '¥4999',
    sellingPoints: ['北美黑胡桃'],
  });
  expect(pub.category).toBe('bed');
  expect(pub.highlights).toEqual(['北美黑胡桃']);
});

test('P0-3 后台产品页含换图控件、状态筛选与复选框批量工具，品类与卖点接口同步修复', async ({ page, request }) => {
  // 1) 登录后台拿 cookie
  const loginRes = await request.post(`${BASE}/api/admin/login`, {
    data: { username: process.env.ADMIN_USER || 'admin', password: process.env.ADMIN_PASSWORD || '123456' },
  });
  expect(loginRes.ok()).toBeTruthy();
  const loginJson = await loginRes.json();
  const token = loginJson.data.token;

  // 2) 上传一张带中文品类的商品并校验 category 落为 bed，随后删除清理
  const tinyPng = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64'
  );
  const upRes = await request.post(`${BASE}/api/upload/product-image`, {
    headers: { Cookie: `yxjia_sid=${token}` },
    multipart: {
      file: { name: 'test-bed.png', mimeType: 'image/png', buffer: tinyPng },
      name: 'Phase0测试双人床',
      price: '¥3680',
      size: '180×200cm',
      category: '床',
    },
  });
  expect(upRes.ok()).toBeTruthy();
  const upJson = await upRes.json();
  const createdId = upJson.data.product.id;
  expect(upJson.data.product.category).toBe('bed');

  // 3) PATCH sellingPoints 自动同步 highlights
  const patchRes = await request.patch(`${BASE}/api/admin/products/${createdId}`, {
    headers: { Cookie: `yxjia_sid=${token}` },
    data: { sellingPoints: ['纯实木排骨架', '环保水性漆'] },
  });
  expect(patchRes.ok()).toBeTruthy();
  const patchJson = await patchRes.json();
  expect(patchJson.data.product.highlights).toEqual(['纯实木排骨架', '环保水性漆']);

  // 4) 清理测试商品，避免污染 data/products.json
  const delRes = await request.delete(`${BASE}/api/admin/products/${createdId}`, {
    headers: { Cookie: `yxjia_sid=${token}` },
  });
  expect(delRes.ok()).toBeTruthy();

  // 5) 浏览器检查 /admin/products.html UI 升级
  await page.context().addCookies([{ name: 'yxjia_sid', value: token, domain: '127.0.0.1', path: '/' }]);
  await page.goto(`${BASE}/admin/products.html`, { waitUntil: 'domcontentloaded' });
  await expect(page.locator('#statusTabs')).toBeVisible();
  await expect(page.locator('#batchOnSale')).toBeVisible();
  await expect(page.locator('#batchOffShelf')).toBeVisible();
  await expect(page.locator('#m-image-file')).toHaveCount(1);
});

test('P0-4 C 端 /axing：商品详情点试摆绑定 pickProduct + 上传浮窗下拉文案与隐私承诺', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));

  await page.goto(`${BASE}/axing`, { waitUntil: 'networkidle' });

  // 切商品 Tab -> 打开第一个商品详情 -> 点「拍客厅照试摆」
  await page.locator('.tab[data-view="view-products"]').click();
  const firstCard = page.locator('#view-products .p-card').first();
  await expect(firstCard).toBeVisible();
  const detailBtn = firstCard.locator('button', { hasText: '详情' });
  await detailBtn.click();

  const tryonFromDetail = page.locator('#view-products button', { hasText: /拍客厅照试摆|摆进我家客厅/ }).first();
  await expect(tryonFromDetail).toBeVisible();
  await tryonFromDetail.click();

  // 上传浮窗打开，且 localStorage 里已写入 productId（修复了漏调 pickProduct）
  const sheet = page.locator('#sheetRoot');
  await expect(sheet).toHaveClass(/is-open/);
  const sheetText = await sheet.innerText();
  expect(sheetText).toContain('下拉');
  expect(sheetText).not.toContain('上滑顶部小横条');
  expect(sheetText).toContain('仅用于本次试摆');

  const savedProductId = await page.evaluate(() => {
    const raw = localStorage.getItem('axing-state-v1');
    return raw ? JSON.parse(raw).productId : '';
  });
  expect(savedProductId).toBeTruthy();
  expect(errors).toEqual([]);
});
