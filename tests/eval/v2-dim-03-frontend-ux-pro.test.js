// V2-D03 · 三端前端交互与视觉体验升档（20 条）
// 覆盖：C 端 /s/yinxing 与 /axing（移动无溢出 / 零外链 CDN / 首次与回访提示 /
//       上次挑选一键续接卡 >=44px / 流式回复与停止按钮可聚焦 / 弱网 500 人话兜底 /
//       大字长辈模式切换与持久化 / 键盘 Tab & Esc 无障碍 / 触控与非空 alt）、
//       B 端 /studio（owner 角色徽章 + #studio-roi-strip 漏斗 + 核销券表单 toast /
//       guide 导购角色感知 UI：隐藏 settings/roi/voice-bar + 导购顾问徽章）、
//       Ops 端 /ops（新增 4 菜单可切换 + Token 经济 KPI + Trace 瀑布条 + 脱敏 JSON 日志 +
//       yxjia:v2 语义缓存与 audit_logs）、桌面 1440×900 与主站 / 回归。
// 端口 3572（独占），自带临时 SQLite + 假模型，全离线确定性。
import { test, expect } from '@playwright/test';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertPortFree } from './helpers/assert-port-free.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const PORT = 3572;
const BASE = `http://127.0.0.1:${PORT}`;
const MOBILE_VP = { width: 390, height: 844 };
const DESKTOP_VP = { width: 1440, height: 900 };
const DB_PATH = path.join(os.tmpdir(), `yxjia-v2-dim03-${Date.now()}.sqlite`);

const OWNER_PHONE = '13359140982';
const OWNER_PASS = '123456';
const GUIDE_PHONE = '13900007713';
const GUIDE_PASS = 'guide123';
const OPS_PHONE = '13800000001';
const OPS_PASS = 'ops123456';

let serverProc = null;
let seededTraceId = '';

async function waitReady(timeoutMs = 30000) {
  const started = Date.now();
  for (;;) {
    try {
      const r = await fetch(`${BASE}/api/products`);
      if (r.ok) return;
    } catch { /* 等待启动 */ }
    if (Date.now() - started > timeoutMs) {
      throw new Error(`V2-D03 测试服务器启动超时（端口 ${PORT}）`);
    }
    await new Promise((r) => setTimeout(r, 250));
  }
}

function isExternalHttp(urlStr) {
  try {
    const u = new URL(urlStr);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
    return u.origin !== BASE;
  } catch {
    return false;
  }
}

function collectRuntimeGuards(page) {
  const pageErrors = [];
  const externalRequests = [];
  page.on('pageerror', (e) => pageErrors.push(String((e && e.message) || e)));
  page.on('request', (req) => {
    const u = req.url();
    if (isExternalHttp(u)) externalRequests.push(u);
  });
  return { pageErrors, externalRequests };
}

async function openShowroom(page, route = '/s/yinxing', { clearStorage = true, viewport = MOBILE_VP } = {}) {
  await page.setViewportSize(viewport);
  if (clearStorage) {
    await page.addInitScript(() => {
      try {
        if (!sessionStorage.getItem('__v2_d03_cleared')) {
          localStorage.clear();
          sessionStorage.setItem('__v2_d03_cleared', '1');
        }
      } catch { /* ignore */ }
    });
  }
  await page.goto(`${BASE}${route}`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => Boolean(window.AXING && typeof window.AXING.go === 'function'), null, { timeout: 15000 });
  await page.waitForFunction(
    () => document.querySelector('#view-home.active') && document.querySelector('#view-home .ax-ucard'),
    null,
    { timeout: 15000 },
  );
}

async function loginStudioUI(page, phone, password, viewport = DESKTOP_VP) {
  await page.setViewportSize(viewport);
  await page.goto(`${BASE}/studio`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#auth-shell:not([hidden])', { timeout: 15000 });
  await page.fill('#login-phone', phone);
  await page.fill('#login-password', password);
  await page.click('#login-submit-btn');
  await page.waitForSelector('#studio-shell:not([hidden])', { timeout: 15000 });
  await page.waitForFunction(
    () => (document.querySelector('#top-tenant-name')?.textContent || '').trim() !== '商家工作台',
    null,
    { timeout: 15000 },
  );
  // 等待 permissions / dashboard / roi 请求落盘
  await page.waitForLoadState('networkidle');
}

async function loginOpsUI(page, viewport = DESKTOP_VP) {
  await page.setViewportSize(viewport);
  await page.goto(`${BASE}/ops`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#ops-login-gate:not([hidden])', { timeout: 15000 });
  await page.fill('#ops-phone', OPS_PHONE);
  await page.fill('#ops-password', OPS_PASS);
  await page.click('#ops-login-submit');
  await page.waitForSelector('#ops-app-shell:not([hidden])', { timeout: 15000 });
  await page.waitForLoadState('networkidle');
}

async function apiLoginStudio(phone, password) {
  const res = await fetch(`${BASE}/api/studio/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ phone, password }),
  });
  const json = await res.json();
  if (!res.ok) throw new Error(`Studio API 登录失败: ${res.status} ${JSON.stringify(json)}`);
  const setCookie = res.headers.get('set-cookie') || '';
  const token = json.data?.token || json.token || '';
  return { token, cookie: setCookie.split(';')[0] || '', user: json.data?.user || json.user };
}

async function ensureTrafficSeeded() {
  // 真实请求商品列表与对话接口，预热语义缓存 (yxjia:v2:...)、Trace Span、Token 经济与脱敏日志
  await fetch(`${BASE}/api/t/yinxing/products`);
  const chatRes = await fetch(`${BASE}/api/t/yinxing/chat`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Request-Id': 'tr_v2_d03_seed_01',
    },
    body: JSON.stringify({ message: '推荐一款三千左右的现代简约沙发', history: [] }),
  });
  seededTraceId = chatRes.headers.get('x-request-id') || 'tr_v2_d03_seed_01';
  await chatRes.text().catch(() => '');

  // 再发一次相同问句，制造缓存命中样本
  await fetch(`${BASE}/api/t/yinxing/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ message: '推荐一款三千左右的现代简约沙发', history: [] }),
  }).then((r) => r.text()).catch(() => '');
}

async function checkHorizontalOverflow(page, { ignoreSelectors = ['.tabbar', '.voice-admin-bar', '.ax-ask__chips'] } = {}) {
  return page.evaluate((ignores) => {
    const de = document.documentElement;
    const offenders = [];
    document.querySelectorAll('body *').forEach((el) => {
      const r = el.getBoundingClientRect();
      const cs = getComputedStyle(el);
      if (r.width <= 0 || r.height <= 0) return;
      if (cs.display === 'none' || cs.visibility === 'hidden') return;
      if (cs.position === 'fixed') return;
      if (ignores.some((sel) => el.closest(sel))) return;
      if (r.right > window.innerWidth + 1) {
        offenders.push(`${el.tagName}.${String(el.className || '').slice(0, 30)} right=${Math.round(r.right)}`);
      }
    });
    return {
      scrollWidth: de.scrollWidth,
      clientWidth: de.clientWidth,
      bodyScrollWidth: document.body.scrollWidth,
      offenders: [...new Set(offenders)].slice(0, 10),
    };
  }, ignoreSelectors);
}

test.beforeAll(async () => {
  await assertPortFree(PORT);
  serverProc = spawn('node', ['src/server.js'], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: String(PORT),
      PLATFORM_DB_PATH: DB_PATH,
      CHAT_GUIDE_FAKE_MODEL: '1',
      OPENAI_API_KEY: '',
      STEP_API_KEY: '',
      ARK_API_KEY: '',
      DASHSCOPE_API_KEY: '',
      TWO_FISH_API_KEY: '',
    },
    stdio: 'ignore',
  });
  await waitReady();
  await ensureTrafficSeeded();
});

test.afterAll(async () => {
  if (serverProc) {
    serverProc.kill('SIGTERM');
    await new Promise((r) => setTimeout(r, 300));
  }
  for (const suffix of ['', '-wal', '-shm']) {
    try { fs.rmSync(DB_PATH + suffix, { force: true }); } catch { /* ignore */ }
  }
});

// ============================================================================
// 1. /s/yinxing 移动端 390×844 无横向溢出、零外部 CDN、零 pageerror
// ============================================================================
test('V2-D03-01 /s/yinxing 移动端 390×844 无横向溢出、零外部 CDN、零 pageerror', async ({ page }) => {
  const { pageErrors, externalRequests } = collectRuntimeGuards(page);
  await openShowroom(page, '/s/yinxing', { clearStorage: true, viewport: MOBILE_VP });
  await page.waitForLoadState('networkidle');

  const ov = await checkHorizontalOverflow(page);
  expect(ov.clientWidth).toBe(390);
  expect(ov.scrollWidth, `横向溢出: ${ov.scrollWidth} > ${ov.clientWidth}`).toBeLessThanOrEqual(ov.clientWidth + 1);
  expect(ov.bodyScrollWidth).toBeLessThanOrEqual(ov.clientWidth + 1);
  expect(ov.offenders, `越出右边界元素: ${ov.offenders.join(' | ')}`).toEqual([]);
  expect(externalRequests, `存在外部 CDN 请求: ${externalRequests.join(' | ')}`).toEqual([]);
  expect(pageErrors, `pageerror: ${pageErrors.join(' | ')}`).toEqual([]);
});

// ============================================================================
// 2. 首次访问出现 #ax-first-visit-hint
// ============================================================================
test('V2-D03-02 /s/yinxing 首次访问正确出现 #ax-first-visit-hint 且不出现回访卡', async ({ page }) => {
  const { pageErrors } = collectRuntimeGuards(page);
  await openShowroom(page, '/s/yinxing', { clearStorage: true });

  const firstCard = page.locator('#ax-first-visit-hint');
  await expect(firstCard).toBeVisible();
  expect(await firstCard.getAttribute('data-visit')).toBe('first');
  await expect(firstCard).toContainText('第一次来');
  await expect(page.locator('#ax-revisit-hint')).toHaveCount(0);
  expect(pageErrors).toEqual([]);
});

// ============================================================================
// 3. 二次访问正确出现回访提示卡 #ax-revisit-hint
// ============================================================================
test('V2-D03-03 /s/yinxing 二次访问正确出现回访提示卡 #ax-revisit-hint', async ({ page }) => {
  const { pageErrors } = collectRuntimeGuards(page);
  await openShowroom(page, '/s/yinxing', { clearStorage: true });
  await expect(page.locator('#ax-first-visit-hint')).toBeVisible();

  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForFunction(
    () => document.querySelector('#view-home.active') && document.querySelector('#ax-revisit-hint'),
    null,
    { timeout: 15000 },
  );

  const revisitCard = page.locator('#ax-revisit-hint');
  await expect(revisitCard).toBeVisible();
  expect(await revisitCard.getAttribute('data-visit')).toBe('revisit');
  await expect(revisitCard).toContainText('欢迎回来');
  await expect(revisitCard).toContainText('第 2 次来访');
  await expect(page.locator('#ax-first-visit-hint')).toHaveCount(0);
  expect(pageErrors).toEqual([]);
});

// ============================================================================
// 4. 上次挑选一键续接卡（含 productId）→ 跳回商品页，高度 >= 44px
// ============================================================================
test('V2-D03-04 #ax-resume-card 有 productName+productId 时渲染且点击跳商品页，高度 >=44px', async ({ page }) => {
  const prodRes = await fetch(`${BASE}/api/t/yinxing/products`);
  const prodJson = await prodRes.json();
  const list = prodJson.data?.products || prodJson.products || [];
  expect(list.length, 'yinxing 应有 seeded 商品').toBeGreaterThan(0);
  const sample = list[0];

  await page.setViewportSize(MOBILE_VP);
  await page.goto(`${BASE}/s/yinxing`, { waitUntil: 'domcontentloaded' });
  await page.evaluate((p) => {
    localStorage.setItem('tenant:yinxing:state-v2', JSON.stringify({
      productId: p.id,
      productName: p.name,
      productCategory: p.category || p.categoryId || null,
    }));
  }, sample);

  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#ax-resume-card', { timeout: 15000 });
  const btn = page.locator('#ax-resume-last-btn');
  await expect(btn).toBeVisible();
  await expect(btn).toContainText(sample.name);

  const box = await btn.boundingBox();
  expect(box && box.height, `续接按钮高度应 >=44px，实测 ${box?.height}`).toBeGreaterThanOrEqual(44);

  await btn.click();
  await page.waitForFunction(() => document.querySelector('#view-products.active'), null, { timeout: 15000 });
  const activeId = await page.evaluate(() => document.querySelector('.view.active')?.id);
  expect(activeId).toBe('view-products');
});

// ============================================================================
// 5. 上次挑选一键续接卡（无 productId）→ 跳回试摆页，高度 >= 44px
// ============================================================================
test('V2-D03-05 #ax-resume-card 仅含 productName 无 productId 时点击跳试摆页，高度 >=44px', async ({ page }) => {
  await page.setViewportSize(MOBILE_VP);
  await page.goto(`${BASE}/s/yinxing`, { waitUntil: 'domcontentloaded' });
  await page.evaluate(() => {
    localStorage.setItem('tenant:yinxing:state-v2', JSON.stringify({
      productId: null,
      productName: '北欧棉麻三人沙发',
    }));
  });

  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#ax-resume-card', { timeout: 15000 });
  const btn = page.locator('#ax-resume-last-btn');
  await expect(btn).toContainText('北欧棉麻三人沙发');

  const box = await btn.boundingBox();
  expect(box && box.height, `续接按钮高度应 >=44px，实测 ${box?.height}`).toBeGreaterThanOrEqual(44);

  await btn.click();
  await page.waitForFunction(() => document.querySelector('#view-tryon.active'), null, { timeout: 15000 });
  const activeId = await page.evaluate(() => document.querySelector('.view.active')?.id);
  expect(activeId).toBe('view-tryon');
});

// ============================================================================
// 6. 对话发送后流式渲染回复、停止按钮可聚焦/存在
// ============================================================================
test('V2-D03-06 对话发送后流式渲染回复且生成中 #composerStop 可见可聚焦', async ({ page }) => {
  const { pageErrors } = collectRuntimeGuards(page);
  await openShowroom(page, '/s/yinxing', { clearStorage: true });

  // 延迟放行真实后端 SSE 响应，确保无竞态验证生成中 #composerStop 可见与可聚焦
  let releaseStream = null;
  const gatePromise = new Promise((resolve) => { releaseStream = resolve; });
  await page.route('**/api/t/yinxing/chat/stream', async (route) => {
    const resp = await route.fetch();
    const body = await resp.text();
    await gatePromise;
    await route.fulfill({
      status: resp.status(),
      headers: { ...resp.headers(), 'content-type': resp.headers()['content-type'] || 'text/event-stream; charset=utf-8' },
      body,
    });
  });

  const beforeAiCount = await page.locator('#chatHost .ax-msg--ai').count();
  await page.fill('#composerInput', '三千左右的现代简约沙发推荐哪款');
  await page.click('#composerSend');

  const stopBtn = page.locator('#composerStop');
  await expect(stopBtn).toBeVisible({ timeout: 8000 });
  await expect(page.locator('#composerSend')).toBeHidden();
  await stopBtn.focus();
  const isFocused = await page.evaluate(() => document.activeElement?.id === 'composerStop');
  expect(isFocused, '#composerStop 生成中必须可聚焦').toBe(true);

  releaseStream();

  await page.waitForFunction(
    (prev) => document.querySelectorAll('#chatHost .ax-msg--ai').length > prev,
    beforeAiCount,
    { timeout: 15000 },
  );
  await expect(stopBtn).toBeHidden({ timeout: 8000 });

  const lastAiText = await page.locator('#chatHost .ax-msg--ai .ax-msg__bubble').last().innerText();
  expect(lastAiText.trim().length).toBeGreaterThan(8);
  expect(pageErrors).toEqual([]);
});

// ============================================================================
// 7. 弱网/服务端 500 优雅人话兜底不白屏
// ============================================================================
test('V2-D03-07 弱网对话接口 500 时优雅人话兜底、不白屏、无 pageerror', async ({ page }) => {
  const { pageErrors } = collectRuntimeGuards(page);
  await openShowroom(page, '/s/yinxing', { clearStorage: true });

  await page.route('**/api/t/yinxing/chat/stream', (route) =>
    route.fulfill({
      status: 500,
      contentType: 'application/json',
      body: JSON.stringify({ success: false, error: '服务器繁忙，请稍后再试' }),
    }),
  );
  await page.route('**/api/t/yinxing/chat', (route) =>
    route.fulfill({
      status: 500,
      contentType: 'application/json',
      body: JSON.stringify({ success: false, error: '服务器繁忙，请稍后再试' }),
    }),
  );

  const beforeAiCount = await page.locator('#chatHost .ax-msg--ai').count();
  await page.fill('#composerInput', '帮我推荐一张实木餐桌');
  await page.click('#composerSend');

  await page.waitForFunction(
    (prev) => {
      const nodes = document.querySelectorAll('#chatHost .ax-msg--ai .ax-msg__bubble');
      return nodes.length > prev && (nodes[nodes.length - 1].innerText || '').trim().length > 0;
    },
    beforeAiCount,
    { timeout: 12000 },
  );

  const lastReply = await page.locator('#chatHost .ax-msg--ai .ax-msg__bubble').last().innerText();
  expect(lastReply.trim().length).toBeGreaterThan(5);
  expect(lastReply).toMatch(/走神|波动|繁忙|重试|再说|再试|原因/);
  // 页面不白屏，核心壳与输入栏均仍在场
  await expect(page.locator('#view-home.active .ax-ucard')).toBeVisible();
  await expect(page.locator('#composer')).toBeVisible();
  expect(lastReply).not.toMatch(/TypeError|ReferenceError|undefined|\[object Object\]/);
  expect(pageErrors).toEqual([]);
});

// ============================================================================
// 8. 大字长辈模式切换 + 持久化
// ============================================================================
test('V2-D03-08 /s/yinxing 大字长辈模式切换、字号放大且刷新持久化', async ({ page }) => {
  await openShowroom(page, '/s/yinxing', { clearStorage: true });

  const toggle = page.locator('#elderlyToggle');
  await expect(toggle).toBeVisible();
  expect(await toggle.getAttribute('aria-pressed')).toBe('false');

  const sizeBefore = await page.evaluate(() => parseFloat(getComputedStyle(document.body).fontSize));
  await toggle.click();

  await expect(toggle).toHaveAttribute('aria-pressed', 'true');
  const after = await page.evaluate(() => ({
    hasClass: document.documentElement.classList.contains('ax-elderly'),
    fontSize: parseFloat(getComputedStyle(document.body).fontSize),
    stored: localStorage.getItem('tenant:yinxing:elderly'),
    label: document.getElementById('elderlyToggle')?.textContent?.trim(),
  }));
  expect(after.hasClass).toBe(true);
  expect(after.fontSize).toBeGreaterThan(sizeBefore);
  expect(after.stored).toBe('1');
  expect(after.label).toContain('标准');

  // 刷新后持久化验证
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => Boolean(window.AXING), null, { timeout: 15000 });
  const persisted = await page.evaluate(() => ({
    hasClass: document.documentElement.classList.contains('ax-elderly'),
    pressed: document.getElementById('elderlyToggle')?.getAttribute('aria-pressed'),
  }));
  expect(persisted.hasClass).toBe(true);
  expect(persisted.pressed).toBe('true');
});

// ============================================================================
// 9. 键盘 Tab 焦点导航与 Esc 关闭上传浮窗无障碍
// ============================================================================
test('V2-D03-09 /s/yinxing 键盘 Tab 可遍历聚焦交互元素且 Esc 可关闭上传浮窗', async ({ page }) => {
  await openShowroom(page, '/s/yinxing', { clearStorage: true });

  const focusedIds = [];
  for (let i = 0; i < 10; i++) {
    await page.keyboard.press('Tab');
    const id = await page.evaluate(() => {
      const el = document.activeElement;
      return el ? (el.id || el.tagName + ':' + (el.getAttribute('aria-label') || el.textContent || '').trim().slice(0, 10)) : '';
    });
    if (id && !focusedIds.includes(id)) focusedIds.push(id);
  }
  expect(focusedIds.length, `键盘 Tab 应至少聚焦 3 个不同交互元素，实际: ${focusedIds.join(', ')}`).toBeGreaterThanOrEqual(3);

  // 打开上传浮窗，按 Esc 关闭
  await page.evaluate(async () => { await import('/axing/js/sheet-upload.js'); });
  await page.evaluate(() => window.AXING.openUpload());
  await page.waitForFunction(() => document.getElementById('sheetRoot')?.classList.contains('is-open'), null, { timeout: 8000 });

  await page.keyboard.press('Escape');
  await page.waitForFunction(() => !document.getElementById('sheetRoot')?.classList.contains('is-open'), null, { timeout: 5000 });
  const isOpen = await page.evaluate(() => Boolean(document.getElementById('sheetRoot')?.classList.contains('is-open')));
  expect(isOpen, '按 Esc 应关闭上传浮窗').toBe(false);
});

// ============================================================================
// 10. B 端 /studio owner 登录：角色徽章 + #studio-roi-strip 漏斗条可见
// ============================================================================
test('V2-D03-10 /studio owner 登录显示角色徽章「店铺主理人」且 #studio-roi-strip 漏斗条可见', async ({ page }) => {
  const { pageErrors, externalRequests } = collectRuntimeGuards(page);
  await loginStudioUI(page, OWNER_PHONE, OWNER_PASS, DESKTOP_VP);

  const roiStrip = page.locator('#studio-roi-strip');
  await expect(roiStrip).toBeVisible();
  await expect(roiStrip).toContainText('商业转化漏斗');
  await expect(roiStrip).toContainText('试摆');
  await expect(roiStrip).toContainText('线索');
  await expect(roiStrip).toContainText('报价');
  await expect(roiStrip).toContainText('到店核销');
  await expect(roiStrip).toContainText('成交');

  const topRoleText = (await page.locator('#top-tenant-type').innerText()).trim();
  const sideUserText = (await page.locator('#side-user-info').innerText()).trim();
  expect(
    topRoleText.includes('店铺主理人') || sideUserText.includes('店铺主理人'),
    `owner 顶部/侧边角色徽章应显示「店铺主理人」，实测 #top-tenant-type="${topRoleText}", #side-user-info="${sideUserText}"`,
  ).toBe(true);
  expect(externalRequests).toEqual([]);
  expect(pageErrors).toEqual([]);
});

// ============================================================================
// 11. B 端 /studio owner 核销券表单：错误与成功 toast
// ============================================================================
test('V2-D03-11 /studio owner 核销券表单提交无效券显示错误 toast、合法券显示成功 toast', async ({ page }) => {
  // 先在 C 端创建一张真实合法报价单获取 couponCode
  const prodRes = await fetch(`${BASE}/api/t/yinxing/products`);
  const prodJson = await prodRes.json();
  const prod = (prodJson.data?.products || prodJson.products || [])[0];
  expect(prod && prod.id).toBeTruthy();

  const quoteRes = await fetch(`${BASE}/api/t/yinxing/quotes`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      productId: prod.id,
      customerName: '体验客户',
      customerPhone: '13811112222',
    }),
  });
  const quoteJson = await quoteRes.json();
  expect(quoteRes.ok, `创建报价单失败: ${JSON.stringify(quoteJson)}`).toBe(true);
  const validCoupon = quoteJson.data?.quote?.couponCode;
  expect(validCoupon).toMatch(/^YX-/);

  await loginStudioUI(page, OWNER_PHONE, OWNER_PASS, DESKTOP_VP);
  await expect(page.locator('#studio-coupon-form')).toBeVisible();

  // 1) 无效券码 → 人话错误 toast
  await page.fill('#studio-coupon-input', 'YX-NOPE00');
  await page.click('#studio-coupon-form button[type="submit"]');
  const errToast = page.locator('#toast-root').locator('text=/未找到|不存在|核销失败/').first();
  await expect(errToast).toBeVisible({ timeout: 8000 });

  // 2) 合法券码 → 成功 toast
  await page.fill('#studio-coupon-input', validCoupon);
  await page.click('#studio-coupon-form button[type="submit"]');
  const okToast = page.locator('#toast-root').locator(`text=/${validCoupon}.*核销成功/`).first();
  await expect(okToast).toBeVisible({ timeout: 8000 });
});

// ============================================================================
// 12. B 端 /studio 创建并登录 guide 导购 → 角色感知 UI
// ============================================================================
test('V2-D03-12 /studio guide 导购登录隐藏 settings/roi/voice-bar 并显示「导购顾问」徽章', async ({ browser }) => {
  // 通过 owner API 创建 guide 导购账号
  const ownerAuth = await apiLoginStudio(OWNER_PHONE, OWNER_PASS);
  const createRes = await fetch(`${BASE}/api/studio/staff`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(ownerAuth.token ? { Authorization: `Bearer ${ownerAuth.token}` } : {}),
      ...(ownerAuth.cookie ? { Cookie: ownerAuth.cookie } : {}),
    },
    body: JSON.stringify({
      phone: GUIDE_PHONE,
      nickname: '小林导购',
      password: GUIDE_PASS,
      role: 'guide',
    }),
  });
  expect([200, 201]).toContain(createRes.status);

  const guideCtx = await browser.newContext({ viewport: DESKTOP_VP });
  const page = await guideCtx.newPage();
  const { pageErrors } = collectRuntimeGuards(page);
  try {
    await loginStudioUI(page, GUIDE_PHONE, GUIDE_PASS, DESKTOP_VP);

    // settings 导航按钮隐藏
    const settingsHidden = await page.evaluate(() =>
      Array.from(document.querySelectorAll('[data-tab="settings"]')).every((el) => el.hidden || getComputedStyle(el).display === 'none'),
    );
    expect(settingsHidden, 'guide 登录应隐藏所有 settings 导航按钮').toBe(true);

    // #studio-roi-strip 隐藏
    await expect(page.locator('#studio-roi-strip')).toBeHidden();

    // #voice-admin-bar 隐藏
    await expect(page.locator('#voice-admin-bar')).toBeHidden();

    // 显示「导购顾问」角色徽章
    const topRoleText = (await page.locator('#top-tenant-type').innerText()).trim();
    const sideUserText = (await page.locator('#side-user-info').innerText()).trim();
    expect(
      topRoleText.includes('导购顾问') || sideUserText.includes('导购顾问'),
      `guide 顶部/侧边角色徽章应显示「导购顾问」，实测 #top-tenant-type="${topRoleText}", #side-user-info="${sideUserText}"`,
    ).toBe(true);

    expect(pageErrors).toEqual([]);
  } finally {
    await guideCtx.close();
  }
});

// ============================================================================
// 13. Ops 端 /ops 新增 4 个侧栏菜单全部可点击切换、无 pageerror、零外链
// ============================================================================
test('V2-D03-13 /ops 侧栏新增 4 个菜单全部可点击切换、零 pageerror、零外部 CDN', async ({ page }) => {
  const { pageErrors, externalRequests } = collectRuntimeGuards(page);
  await loginOpsUI(page, DESKTOP_VP);

  const tabs = [
    { label: 'Token 经济与预算', view: 'tokens', sec: '#sec-tokens' },
    { label: 'Trace 链路瀑布', view: 'traces', sec: '#sec-traces' },
    { label: '结构化日志检索', view: 'logs', sec: '#sec-logs' },
    { label: '语义缓存与审计', view: 'caches', sec: '#sec-caches' },
  ];

  for (const t of tabs) {
    const navBtn = page.locator(`.sidebar-nav .nav-item[data-view="${t.view}"]`);
    await expect(navBtn).toBeVisible();
    await expect(navBtn).toContainText(t.label);
    await navBtn.click();
    await expect(page.locator(t.sec)).toBeVisible();
    await expect(navBtn).toHaveClass(/active/);
  }

  expect(externalRequests).toEqual([]);
  expect(pageErrors).toEqual([]);
});

// ============================================================================
// 14. Ops 端 Token 经济与预算渲染 KPI
// ============================================================================
test('V2-D03-14 /ops Token 经济与预算面板渲染 KPI、路由层级表与预算表', async ({ page }) => {
  const { pageErrors } = collectRuntimeGuards(page);
  await loginOpsUI(page, DESKTOP_VP);
  await page.click('.sidebar-nav .nav-item[data-view="tokens"]');

  await page.waitForFunction(
    () => document.querySelectorAll('#ops-token-kpis .kpi-card').length === 4,
    null,
    { timeout: 10000 },
  );

  const kpiText = await page.locator('#ops-token-kpis').innerText();
  expect(kpiText).toContain('总对话轮数');
  expect(kpiText).toContain('累计 Token 用量');
  expect(kpiText).toContain('真实成本');
  expect(kpiText).toContain('TTFT');
  await expect(page.locator('#ops-tier-tbody')).toBeVisible();
  await expect(page.locator('#ops-budget-tbody')).toBeVisible();
  expect(pageErrors).toEqual([]);
});

// ============================================================================
// 15. Ops 端 Trace 链路瀑布点击某 traceId 展开瀑布条
// ============================================================================
test('V2-D03-15 /ops Trace 链路瀑布点击某 traceId 展开瀑布条', async ({ page }) => {
  const { pageErrors } = collectRuntimeGuards(page);
  await loginOpsUI(page, DESKTOP_VP);
  await page.click('.sidebar-nav .nav-item[data-view="traces"]');

  await page.waitForSelector('#ops-traces-tbody button[data-trace-id]', { timeout: 10000 });
  const targetBtn = seededTraceId
    ? page.locator(`#ops-traces-tbody button[data-trace-id="${seededTraceId}"]`).first()
    : page.locator('#ops-traces-tbody button[data-trace-id]').first();
  const btnToClick = (await targetBtn.count()) > 0
    ? targetBtn
    : page.locator('#ops-traces-tbody button[data-trace-id]').first();

  const clickedTraceId = await btnToClick.getAttribute('data-trace-id');
  await btnToClick.click();

  const wf = page.locator('#ops-trace-waterfall');
  await expect(wf).toBeVisible({ timeout: 8000 });
  await expect(wf).toContainText(clickedTraceId);
  const rowCount = await wf.locator('.wf-row').count();
  const barCount = await wf.locator('.wf-bar-fill').count();
  expect(rowCount).toBeGreaterThan(0);
  expect(barCount).toBe(rowCount);
  expect(pageErrors).toEqual([]);
});

// ============================================================================
// 16. Ops 端结构化日志检索渲染脱敏 JSON 行
// ============================================================================
test('V2-D03-16 /ops 结构化日志检索渲染脱敏 JSON 行且不泄露明文敏感凭据', async ({ page }) => {
  const { pageErrors } = collectRuntimeGuards(page);
  await loginOpsUI(page, DESKTOP_VP);
  await page.click('.sidebar-nav .nav-item[data-view="logs"]');

  await page.waitForSelector('#ops-logs-list .log-line', { timeout: 10000 });
  const lines = await page.locator('#ops-logs-list .log-line').allInnerTexts();
  expect(lines.length).toBeGreaterThan(0);

  let parsedCount = 0;
  for (const line of lines.slice(0, 20)) {
    const obj = JSON.parse(line);
    expect(typeof obj).toBe('object');
    expect(obj).toBeTruthy();
    parsedCount += 1;
  }
  expect(parsedCount).toBeGreaterThan(0);

  const joined = lines.join('\n');
  expect(joined).not.toContain(OWNER_PASS);
  expect(joined).not.toContain(OPS_PASS);
  expect(joined).not.toContain(OWNER_PHONE);
  expect(pageErrors).toEqual([]);
});

// ============================================================================
// 17. Ops 端语义缓存与审计显示 yxjia:v2:... 键与 audit_logs 记录
// ============================================================================
test('V2-D03-17 /ops 语义缓存与审计显示 yxjia:v2:... 键与 audit_logs 记录', async ({ page }) => {
  const { pageErrors } = collectRuntimeGuards(page);
  await loginOpsUI(page, DESKTOP_VP);
  await page.click('.sidebar-nav .nav-item[data-view="caches"]');

  await page.waitForSelector('#ops-caches-tbody .ops-cache-key', { timeout: 10000 });
  const keys = await page.locator('#ops-caches-tbody .ops-cache-key').allInnerTexts();
  expect(keys.length).toBeGreaterThan(0);
  expect(keys.some((k) => k.trim().startsWith('yxjia:v2:')), `应含 yxjia:v2: 键，实测: ${keys.join(' | ')}`).toBe(true);

  await page.waitForFunction(
    () => {
      const tb = document.getElementById('ops-audit-tbody');
      return tb && tb.querySelectorAll('tr').length > 0 && !tb.innerText.includes('暂无审计记录');
    },
    null,
    { timeout: 10000 },
  );
  const auditText = await page.locator('#ops-audit-tbody').innerText();
  expect(auditText.trim().length).toBeGreaterThan(10);
  expect(pageErrors).toEqual([]);
});

// ============================================================================
// 18. 桌面 1440×900 下 /studio 与 /ops 关键按钮可用性与无横向溢出
// ============================================================================
test('V2-D03-18 桌面 1440×900 下 /studio 与 /ops 关键按钮可用且无横向溢出', async ({ browser }) => {
  const ctxStudio = await browser.newContext({ viewport: DESKTOP_VP });
  const pStudio = await ctxStudio.newPage();
  const studioGuards = collectRuntimeGuards(pStudio);
  try {
    await loginStudioUI(pStudio, OWNER_PHONE, OWNER_PASS, DESKTOP_VP);
    const sOv = await checkHorizontalOverflow(pStudio);
    expect(sOv.scrollWidth).toBeLessThanOrEqual(sOv.clientWidth + 1);
    for (const sel of ['#side-preview-link', '.sidebar-nav [data-tab="products"]', '.sidebar-nav [data-tab="avatars"]', '#side-logout-btn']) {
      const loc = pStudio.locator(sel);
      await expect(loc).toBeVisible();
      await expect(loc).toBeEnabled();
    }
    expect(studioGuards.pageErrors).toEqual([]);
  } finally {
    await ctxStudio.close();
  }

  const ctxOps = await browser.newContext({ viewport: DESKTOP_VP });
  const pOps = await ctxOps.newPage();
  const opsGuards = collectRuntimeGuards(pOps);
  try {
    await loginOpsUI(pOps, DESKTOP_VP);
    const oOv = await checkHorizontalOverflow(pOps);
    expect(oOv.scrollWidth).toBeLessThanOrEqual(oOv.clientWidth + 1);
    for (const sel of ['#ops-refresh-all', '#ledger-export-csv', '#ops-logout-btn']) {
      const loc = pOps.locator(sel);
      await expect(loc).toBeVisible();
      await expect(loc).toBeEnabled();
    }
    expect(opsGuards.pageErrors).toEqual([]);
  } finally {
    await ctxOps.close();
  }
});

// ============================================================================
// 19. 移动 390×844 下 /s/yinxing 与 /axing 关键按钮 >=44px 且图片非空 alt
// ============================================================================
test('V2-D03-19 移动 390×844 下 /s/yinxing 与 /axing 关键触控按钮 >=44px 且可见图片具备非空 alt', async ({ page }) => {
  for (const route of ['/s/yinxing', '/axing']) {
    const { pageErrors } = collectRuntimeGuards(page);
    await openShowroom(page, route, { clearStorage: true, viewport: MOBILE_VP });
    await page.waitForLoadState('networkidle');

    const audit = await page.evaluate(() => {
      const smallBtns = [];
      ['#elderlyToggle', '#composerVoice', '#composerPlus', '#composerImage', '.tabbar .tab', '.ax-ask__more', '.ax-ask__chips .chip'].forEach((sel) => {
        document.querySelectorAll(sel).forEach((el) => {
          const r = el.getBoundingClientRect();
          if (r.width <= 0 || r.height <= 0) return;
          if (r.height < 44) smallBtns.push(`${sel} h=${Math.round(r.height)}`);
        });
      });
      const badImgs = [];
      document.querySelectorAll('img').forEach((img) => {
        const r = img.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) return;
        const alt = (img.getAttribute('alt') || '').trim();
        if (!alt) badImgs.push(img.getAttribute('src') || 'no-src');
      });
      return { smallBtns, badImgs };
    });

    expect(audit.smallBtns, `${route} 存在小于 44px 触控按钮: ${audit.smallBtns.join(' | ')}`).toEqual([]);
    expect(audit.badImgs, `${route} 存在空 alt 图片: ${audit.badImgs.join(' | ')}`).toEqual([]);
    expect(pageErrors).toEqual([]);
  }
});

// ============================================================================
// 20. 主站 / 零外链 CDN、零 pageerror、桌面与移动均无横向溢出且商品图非空 alt
// ============================================================================
test('V2-D03-20 主站 / 零外链 CDN、零 pageerror、桌面/移动无横向溢出且图片非空 alt', async ({ page }) => {
  for (const vp of [MOBILE_VP, DESKTOP_VP]) {
    const { pageErrors, externalRequests } = collectRuntimeGuards(page);
    await page.setViewportSize(vp);
    await page.goto(`${BASE}/`, { waitUntil: 'networkidle' });
    await page.waitForFunction(() => document.querySelectorAll('#furnGrid .furn-card').length > 0, null, { timeout: 15000 });

    const ov = await checkHorizontalOverflow(page);
    expect(ov.scrollWidth, `${vp.width}×${vp.height} 横向溢出`).toBeLessThanOrEqual(ov.clientWidth + 1);

    const badImgs = await page.evaluate(() => {
      const out = [];
      document.querySelectorAll('#furnGrid img').forEach((img) => {
        if (!(img.getAttribute('alt') || '').trim()) out.push(img.getAttribute('src') || 'no-src');
      });
      return out;
    });
    expect(badImgs, `主站商品图存在空 alt: ${badImgs.join(' | ')}`).toEqual([]);
    expect(externalRequests, `${vp.width}×${vp.height} 存在外部 CDN: ${externalRequests.join(' | ')}`).toEqual([]);
    expect(pageErrors, `${vp.width}×${vp.height} pageerror: ${pageErrors.join(' | ')}`).toEqual([]);
  }
});
