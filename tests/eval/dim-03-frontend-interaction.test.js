// D03 · 前端交互与适老可访问性（20 条）
// 覆盖：移动端零横向溢出 / 44px 触控 / 浮窗（把手命中区·Esc·蒙版·pointer 拖拽）/
//       键盘 Tab / 对话滚动 / 加载防连点 / 错误态人话 / 大字模式持久化 / 两色调 /
//       HTML 体积 / 零外部 CDN / 表单校验 / 商品图 alt / viewport meta / hash 路由状态保留 /
//       空状态 / 阿杏与 /s/yinxing 首屏。
// 端口 3562（独占），自带临时 SQLite + 假模型，全离线确定性。
import { test, expect } from '@playwright/test';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const PORT = 3562;
const BASE = `http://127.0.0.1:${PORT}`;
const VIEWPORT = { width: 390, height: 844 };
const DB_PATH = path.join(os.tmpdir(), `yxjia-dim03-${Date.now()}.sqlite`);

let serverProc = null;

async function assertPortFree(port) {
  try {
    const r = await fetch(`http://127.0.0.1:${port}/api/products`, { signal: AbortSignal.timeout(600) });
    if (r) throw new Error(`端口 ${port} 已被占用，拒绝静默假绿！`);
  } catch (err) {
    if (String(err && err.message || '').includes('拒绝静默假绿')) throw err;
  }
}

async function waitReady(timeoutMs = 30000) {
  const started = Date.now();
  for (;;) {
    try {
      const r = await fetch(`${BASE}/api/products`);
      if (r.ok) return;
    } catch { /* 还没起来 */ }
    if (Date.now() - started > timeoutMs) throw new Error(`D03 测试服务器启动超时（端口 ${PORT}）`);
    await new Promise((r) => setTimeout(r, 250));
  }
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

// ---------------------------------------------------------------- 公共工具
function collectPageErrors(page) {
  const errors = [];
  page.on('pageerror', (e) => errors.push(String((e && e.message) || e)));
  return errors;
}

async function openApp(page, route = '/axing', { clearStorage = true } = {}) {
  await page.setViewportSize(VIEWPORT);
  if (clearStorage) {
    // 只在本页首次加载清一次；用 sessionStorage 标记，避免 reload 时把刚写入的
    // 大字模式 / 商品状态也清掉（addInitScript 每次导航都会重跑）。
    await page.addInitScript(() => {
      try {
        if (!sessionStorage.getItem('__dim03_cleared')) {
          localStorage.clear();
          sessionStorage.setItem('__dim03_cleared', '1');
        }
      } catch { /* 隐私模式 */ }
    });
  }
  await page.goto(`${BASE}${route}`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => Boolean(window.AXING && typeof window.AXING.go === 'function'), null, { timeout: 15000 });
}

async function waitHome(page) {
  await page.waitForFunction(
    () => document.querySelector('#view-home.active') && document.querySelector('#view-home .ax-ucard'),
    null, { timeout: 15000 },
  );
}

async function goView(page, viewId) {
  await page.evaluate((v) => window.AXING.go(v), viewId);
  await page.waitForFunction(
    (v) => document.querySelector(`#${v}.active`) && document.getElementById(v).children.length > 0,
    viewId, { timeout: 15000 },
  );
}

async function openUploadSheet(page) {
  // 等 app.js 的异步 import 完成，ctx.openUpload 才会切到真正的浮窗实现
  await page.evaluate(async () => { await import('/axing/js/sheet-upload.js'); });
  await page.evaluate(() => window.AXING.openUpload());
  await page.waitForFunction(() => document.getElementById('sheetRoot')?.classList.contains('is-open'), null, { timeout: 8000 });
  // 等 0.15s 推入动画收敛，避免量到滑行途中的坐标
  await page.waitForFunction(() => {
    const pn = document.getElementById('sheetPanel');
    if (!pn) return false;
    const tr = getComputedStyle(pn).transform;
    return tr === 'none' || tr === 'matrix(1, 0, 0, 1, 0, 0)';
  }, null, { timeout: 5000 });
}

async function waitSheetClosed(page) {
  await page.waitForFunction(() => !document.getElementById('sheetRoot')?.classList.contains('is-open'), null, { timeout: 5000 });
}

// ============================================================================
// 1. 首页 390×844 无横向溢出
// ============================================================================
test('D03-01 主站首页 390×844 无横向溢出（scrollWidth <= clientWidth+1）', async ({ page }) => {
  const errors = collectPageErrors(page);
  await page.setViewportSize(VIEWPORT);
  await page.goto(`${BASE}/`, { waitUntil: 'networkidle' });
  await page.waitForFunction(() => document.querySelectorAll('#furnGrid .furn-card').length > 0, null, { timeout: 15000 });

  const res = await page.evaluate(() => {
    const de = document.documentElement;
    const offenders = [];
    document.querySelectorAll('body *').forEach((el) => {
      const r = el.getBoundingClientRect();
      const cs = getComputedStyle(el);
      if (r.width <= 0 || r.height <= 0) return;
      if (cs.display === 'none' || cs.visibility === 'hidden') return;
      if (cs.position === 'fixed') return;
      if (el.closest('.tabbar')) return;
      if (r.right > window.innerWidth + 1) {
        offenders.push(`${el.tagName}.${String(el.className || '').slice(0, 32)} right=${Math.round(r.right)}`);
      }
    });
    return {
      scrollWidth: de.scrollWidth,
      clientWidth: de.clientWidth,
      bodyScrollWidth: document.body.scrollWidth,
      innerWidth: window.innerWidth,
      offenders: [...new Set(offenders)].slice(0, 10),
    };
  });

  expect(res.clientWidth, '390 视口下 clientWidth 应为 390').toBe(390);
  expect(res.scrollWidth, `横向溢出：scrollWidth=${res.scrollWidth} > clientWidth=${res.clientWidth}`).toBeLessThanOrEqual(res.clientWidth + 1);
  expect(res.bodyScrollWidth).toBeLessThanOrEqual(res.clientWidth + 1);
  expect(res.offenders, `有元素越出视口右边界：${res.offenders.join(' | ')}`).toEqual([]);
  expect(errors, `首页不该有 pageerror：${errors.join(' | ')}`).toEqual([]);
});

// ============================================================================
// 2. 首页主 CTA 触控高度 >=44px
// ============================================================================
test('D03-02 主站首页主 CTA 与导航入口触控高度 >=44px', async ({ page }) => {
  await page.setViewportSize(VIEWPORT);
  await page.goto(`${BASE}/`, { waitUntil: 'networkidle' });
  await page.waitForFunction(() => document.querySelectorAll('#furnGrid .furn-card').length > 0, null, { timeout: 15000 });

  const measured = await page.evaluate(() => {
    const sels = ['.btn-primary', '.btn-secondary', '.nav-actions a', '.tabbar a', '.voice-fab', '#submitBtn', '#useDefaultBtn', '.cat-tab', '.furn-card'];
    const out = [];
    sels.forEach((s) => {
      document.querySelectorAll(s).forEach((el) => {
        const r = el.getBoundingClientRect();
        if (r.width === 0 && r.height === 0) return;
        out.push({ sel: s, h: Math.round(r.height * 10) / 10, text: (el.textContent || '').trim().slice(0, 14) });
      });
    });
    return out;
  });

  expect(measured.length, '应量到首页主要 CTA').toBeGreaterThan(8);
  const tooSmall = measured.filter((x) => x.h < 44);
  expect(tooSmall, `以下可点元素高度不足 44px：${JSON.stringify(tooSmall)}`).toEqual([]);
  const primary = page.locator('.hero .btn-primary').first();
  await expect(primary).toContainText('把家具摆进我家');
  expect(await primary.getAttribute('href')).toBe('#tryon');
  expect(measured.some((x) => x.sel === '.btn-primary' && x.h >= 44)).toBe(true);
});

// ============================================================================
// 3. 阿杏首页可加载且 pageerror=0
// ============================================================================
test('D03-03 阿杏首页 /axing 可加载：问候/上传 CTA/Composer 齐备且 pageerror=0', async ({ page }) => {
  const errors = collectPageErrors(page);
  await openApp(page, '/axing');
  await waitHome(page);

  const st = await page.evaluate(() => {
    const composer = document.getElementById('composer');
    const cr = composer.getBoundingClientRect();
    return {
      active: document.querySelector('.view.active')?.id,
      title: document.title,
      hero: document.querySelector('.ax-hero__title')?.textContent || '',
      intro: document.querySelector('.ax-hero__intro')?.textContent || '',
      ucardTitle: document.querySelector('.ax-ucard__title')?.textContent || '',
      timelineCount: document.querySelectorAll('#chatHost .ax-msg').length,
      greeting: document.querySelector('#chatHost .ax-msg--ai')?.innerText || '',
      composerOn: document.getElementById('phone')?.dataset.composer,
      composerVisible: cr.height > 0 && getComputedStyle(composer).display !== 'none',
      greetingRole: document.querySelector('#chatHost .ax-msg--user') ? 'has-user' : 'ai-only',
    };
  });

  expect(st.active).toBe('view-home');
  expect(st.title).toContain('阿杏');
  expect(st.hero).toContain('阿杏');
  expect(st.intro.length).toBeGreaterThan(10);
  expect(st.ucardTitle).toContain('上传客厅照片');
  expect(st.timelineCount, '首页初始应只有一条阿杏问候').toBe(1);
  expect(st.greetingRole).toBe('ai-only');
  expect(st.greeting).toContain('阿杏');
  expect(st.composerOn).toBe('on');
  expect(st.composerVisible, '聊天输入栏必须常驻可见').toBe(true);
  expect(errors, `阿杏首页出现 pageerror：${errors.join(' | ')}`).toEqual([]);
});

// ============================================================================
// 4. 上传浮窗把手命中区 >=44px + Esc 可关
// ============================================================================
test('D03-04 上传浮窗把手命中区 >=44×44px 且 Esc 可关闭', async ({ page }) => {
  const errors = collectPageErrors(page);
  await openApp(page, '/s/yinxing');
  await waitHome(page);
  await openUploadSheet(page);

  const grip = await page.evaluate(() => {
    const g = document.querySelector('#sheetPanel .ax-sheet__grip');
    if (!g) return null;
    const r = g.getBoundingClientRect();
    return {
      w: Math.round(r.width),
      h: Math.round(r.height),
      touchAction: getComputedStyle(g).touchAction,
      visibleBarH: getComputedStyle(g, '::after').height,
    };
  });
  expect(grip, '浮窗把手必须存在').not.toBeNull();
  expect(grip.h, `把手命中高度 ${grip.h}px 不足 44px`).toBeGreaterThanOrEqual(44);
  expect(grip.w, `把手命中宽度 ${grip.w}px 不足 44px`).toBeGreaterThanOrEqual(44);
  expect(grip.touchAction, '把手需声明 touch-action:none 防拖动时误滚').toBe('none');
  expect(grip.visibleBarH, '可见横条仍应保持 4px 细条').toBe('4px');

  await page.keyboard.press('Escape');
  await waitSheetClosed(page);
  await page.waitForFunction(() => document.getElementById('sheetRoot').hidden === true, null, { timeout: 3000 });
  expect(await page.evaluate(() => document.getElementById('phone').dataset.sheet)).toBeUndefined();
  expect(await page.evaluate(() => document.querySelector('.view.active')?.id), '关浮窗后应留在原页面').toBe('view-home');
  expect(errors, `浮窗交互不该有 pageerror：${errors.join(' | ')}`).toEqual([]);
});

// ============================================================================
// 5. 浮窗蒙版点击可关
// ============================================================================
test('D03-05 点击浮窗蒙版可关闭且不跳离原页面', async ({ page }) => {
  await openApp(page, '/axing');
  await waitHome(page);
  await openUploadSheet(page);

  const geo = await page.evaluate(() => {
    const mask = document.getElementById('sheetMask').getBoundingClientRect();
    const panel = document.getElementById('sheetPanel').getBoundingClientRect();
    return { maskW: mask.width, maskH: mask.height, panelTop: panel.top };
  });
  expect(geo.maskW).toBe(VIEWPORT.width);
  expect(geo.panelTop, '面板顶部应露出蒙版可点区域').toBeGreaterThan(20);

  // 点蒙版露出的顶部区域
  await page.mouse.click(20, 20);
  await waitSheetClosed(page);
  await page.waitForFunction(() => document.getElementById('sheetRoot').hidden === true, null, { timeout: 3000 });
  expect(await page.evaluate(() => document.querySelector('.view.active')?.id)).toBe('view-home');
  expect(await page.evaluate(() => document.getElementById('phone').dataset.sheet)).toBeUndefined();
});

// ============================================================================
// 6. 键盘 Tab 可聚焦主要按钮
// ============================================================================
test('D03-06 键盘 Tab 可依次聚焦主要按钮，Enter 可打开上传浮窗', async ({ page }) => {
  await openApp(page, '/axing');
  await waitHome(page);

  const seen = [];
  for (let i = 0; i < 18; i += 1) {
    await page.keyboard.press('Tab');
    seen.push(await page.evaluate(() => {
      const a = document.activeElement;
      if (!a) return '';
      return [a.id, String(a.className || ''), (a.textContent || '').trim().slice(0, 12)].join('|');
    }));
  }
  const joined = seen.join('\n');
  expect(joined, 'Tab 应能聚焦大字模式切换键').toContain('elderlyToggle');
  expect(joined, 'Tab 应能聚焦顶部拨号入口').toContain('topCall');
  expect(joined, 'Tab 应能聚焦首页第一 CTA（上传客厅照片卡）').toContain('ax-card-ava__card--tap');
  expect(joined, 'Tab 应能聚焦样板客厅按钮').toContain('ax-quick-room');
  expect(joined, 'Tab 应能聚焦快捷问句 chip').toContain('chip|');
  expect(joined, 'Tab 应能聚焦聊天输入框').toContain('composerInput');
  expect(joined, 'Tab 应能聚焦底部 Tab').toContain('tab');

  // 键盘聚焦上传卡 → Enter 打开浮窗（.ax-ucard 是外层包裹，可聚焦的是内层 .card[role=button]）
  await page.evaluate(() => {
    const btn = document.querySelector('#view-home .ax-ucard [role="button"]');
    if (btn) btn.focus();
  });
  expect(await page.evaluate(() => document.activeElement?.getAttribute('role'))).toBe('button');
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => document.getElementById('sheetRoot')?.classList.contains('is-open'), null, { timeout: 5000 });
  await page.keyboard.press('Escape');
  await waitSheetClosed(page);
});

// ============================================================================
// 7. 对话时间线最新消息在屏内（滚到底）
// ============================================================================
test('D03-07 对话发送后时间线自动滚到底，最新回复底边在屏内', async ({ page }) => {
  const errors = collectPageErrors(page);
  await openApp(page, '/axing');
  await waitHome(page);

  const ask = '现代简约沙发';
  await page.fill('#composerInput', ask);
  await page.click('#composerSend');
  await page.waitForFunction((q) => {
    const hasUser = [...document.querySelectorAll('#chatHost .ax-msg--user')].some((n) => n.innerText.includes(q));
    return hasUser && document.querySelectorAll('#chatHost .ax-msg--ai').length > 1;
  }, ask, { timeout: 25000 });
  await page.waitForTimeout(400);

  const st = await page.evaluate(() => {
    const views = document.getElementById('views');
    const msgs = [...document.querySelectorAll('#chatHost .ax-msg')];
    const last = msgs[msgs.length - 1];
    const lr = last.getBoundingClientRect();
    const vr = views.getBoundingClientRect();
    return {
      count: msgs.length,
      lastClass: last.className,
      lastText: last.innerText.slice(0, 60),
      scrollTop: views.scrollTop,
      maxScroll: views.scrollHeight - views.clientHeight,
      lastBottom: lr.bottom,
      vrTop: vr.top,
      vrBottom: vr.bottom,
    };
  });

  expect(st.count).toBeGreaterThanOrEqual(3);
  expect(st.lastClass).toContain('ax-msg--ai');
  expect(st.lastText.length).toBeGreaterThan(4);
  expect(st.lastBottom, '最新消息底边应落在滚动可视区底部').toBeLessThanOrEqual(st.vrBottom + 2);
  expect(st.lastBottom, '最新消息底边不应跑出可视区上方').toBeGreaterThan(st.vrTop);
  expect(st.scrollTop, `未滚到底：scrollTop=${st.scrollTop}，maxScroll=${st.maxScroll}`).toBeGreaterThanOrEqual(st.maxScroll - 2);
  expect(errors, `对话过程不该有 pageerror：${errors.join(' | ')}`).toEqual([]);
});

// ============================================================================
// 8. 加载中按钮禁用防连点
// ============================================================================
test('D03-08 预约提交加载中按钮禁用，连点 3 次只发 1 个请求', async ({ page }) => {
  await openApp(page, '/axing');
  await waitHome(page);
  await goView(page, 'view-booking');
  await page.waitForSelector('#ax-bk-form');

  let calls = 0;
  await page.route('**/api/appointments', async (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    calls += 1;
    await new Promise((r) => setTimeout(r, 600));
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ success: true, appointment: { id: 'dim03-test-appt' } }),
    });
  });

  await page.fill('#ax-bk-name', '王阿姨');
  await page.fill('#ax-bk-phone', '13800138000');
  await page.evaluate(() => {
    const f = document.getElementById('ax-bk-form');
    f.requestSubmit();
    f.requestSubmit();
    f.requestSubmit();
  });
  await page.waitForTimeout(120);

  const loading = await page.evaluate(() => {
    const b = document.getElementById('ax-bk-submit');
    return {
      disabled: Boolean(b && b.disabled),
      text: b ? b.textContent : '',
      line: document.querySelector('#ax-bk-form .loading-line')?.textContent || '',
    };
  });
  expect(loading.disabled, '加载中提交按钮必须 disabled').toBe(true);
  expect(loading.text).toContain('正在提交');
  expect(loading.line).toContain('正在登记');

  await page.waitForFunction(() => document.getElementById('view-booking').innerText.includes('预约已收到'), null, { timeout: 5000 });
  expect(calls, `连点 3 次只应发出 1 个预约请求，实际 ${calls}`).toBe(1);
});

// ============================================================================
// 9. 错误态展示人话不白屏
// ============================================================================
test('D03-09 对话网络失败时展示人话兜底，输入栏恢复且不白屏', async ({ page }) => {
  const errors = collectPageErrors(page);
  await page.route('**/api/chat/guide/stream', (route) => route.abort());
  await openApp(page, '/axing');
  await waitHome(page);

  await page.fill('#composerInput', '现代简约沙发');
  await page.click('#composerSend');
  await page.waitForFunction(() => document.querySelectorAll('#chatHost .ax-msg--ai').length > 1, null, { timeout: 15000 });
  await page.waitForTimeout(300);

  const st = await page.evaluate(() => {
    const ai = [...document.querySelectorAll('#chatHost .ax-msg--ai')];
    const last = ai[ai.length - 1];
    const input = document.getElementById('composerInput');
    const hero = document.querySelector('.ax-hero');
    return {
      lastText: last ? last.innerText : '',
      toast: document.getElementById('toast').textContent,
      readOnly: input.readOnly,
      composerVisible: input.getBoundingClientRect().height > 0,
      heroVisible: Boolean(hero && hero.getBoundingClientRect().height > 0),
    };
  });

  expect(st.lastText, '失败兜底应是可读的人话').toContain('原因：网络不给力');
  expect(st.lastText, '不能把技术栈错误直接甩给顾客').not.toMatch(/TypeError|undefined|Failed to fetch|at\s+\w+\s+\(/i);
  expect(st.toast).toContain('网络不给力');
  expect(st.readOnly, '失败后输入框应恢复可输入').toBe(false);
  expect(st.composerVisible, '失败后输入栏不能消失').toBe(true);
  expect(st.heroVisible, '失败后页面不能白屏').toBe(true);
  expect(errors, `网络失败不应产生未捕获 pageerror：${errors.join(' | ')}`).toEqual([]);
});

// ============================================================================
// 10. 大字模式切换后字号变化且持久化
// ============================================================================
test('D03-10 大字长辈模式字号变大、localStorage 持久化，刷新后仍生效', async ({ page }) => {
  const errors = collectPageErrors(page);
  await openApp(page, '/s/yinxing');
  await waitHome(page);

  const before = await page.evaluate(() => ({
    fs: parseFloat(getComputedStyle(document.querySelector('.ax-hero__intro')).fontSize),
    cls: document.documentElement.classList.contains('ax-elderly'),
    pressed: document.getElementById('elderlyToggle').getAttribute('aria-pressed'),
  }));
  expect(before.cls).toBe(false);
  expect(before.pressed).toBe('false');

  await page.click('#elderlyToggle');
  await page.waitForFunction(() => document.documentElement.classList.contains('ax-elderly'));
  const after = await page.evaluate(() => ({
    fs: parseFloat(getComputedStyle(document.querySelector('.ax-hero__intro')).fontSize),
    cls: document.documentElement.classList.contains('ax-elderly'),
    pressed: document.getElementById('elderlyToggle').getAttribute('aria-pressed'),
    btn: document.getElementById('elderlyToggle').textContent.trim(),
    ls: localStorage.getItem('tenant:yinxing:elderly'),
  }));
  expect(after.cls).toBe(true);
  expect(after.pressed).toBe('true');
  expect(after.btn).toContain('标准');
  expect(after.ls, '大字模式应写入租户隔离的 localStorage').toBe('1');
  expect(after.fs, `大字模式字号应变大：${before.fs}px → ${after.fs}px`).toBeGreaterThan(before.fs * 1.2);

  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => Boolean(window.AXING), null, { timeout: 15000 });
  await waitHome(page);
  const reloaded = await page.evaluate(() => ({
    cls: document.documentElement.classList.contains('ax-elderly'),
    fs: parseFloat(getComputedStyle(document.querySelector('.ax-hero__intro')).fontSize),
    pressed: document.getElementById('elderlyToggle').getAttribute('aria-pressed'),
    ls: localStorage.getItem('tenant:yinxing:elderly'),
  }));
  expect(reloaded.cls, '刷新后大字模式应保持').toBe(true);
  expect(reloaded.pressed).toBe('true');
  expect(reloaded.fs).toBe(after.fs);
  expect(reloaded.ls).toBe('1');

  await page.click('#elderlyToggle');
  await page.waitForFunction(() => !document.documentElement.classList.contains('ax-elderly'));
  expect(await page.evaluate(() => localStorage.getItem('tenant:yinxing:elderly'))).toBe('0');
  expect(errors, `大字模式切换不该有 pageerror：${errors.join(' | ')}`).toEqual([]);
});

// ============================================================================
// 11. 两色调（校验关键 CSS 颜色）
// ============================================================================
test('D03-11 两色调：主站深咖+奶白，阿杏关键面低饱和且无红绿蓝原色', async ({ page }) => {
  await page.setViewportSize(VIEWPORT);
  await page.goto(`${BASE}/`, { waitUntil: 'networkidle' });
  await page.waitForFunction(() => document.querySelectorAll('#furnGrid .furn-card').length > 0, null, { timeout: 15000 });

  const main = await page.evaluate(() => {
    const cs = getComputedStyle(document.documentElement);
    const body = getComputedStyle(document.body);
    const primary = document.querySelector('.hero .btn-primary');
    const pcs = getComputedStyle(primary);
    const isPrimary = (c) => {
      const m = String(c || '').match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/);
      if (!m) return false;
      const [r, g, b] = [+m[1], +m[2], +m[3]];
      const max = Math.max(r, g, b);
      const min = Math.min(r, g, b);
      if (max - min < 60) return false;
      return (r === max && r - g > 60 && r - b > 60)
        || (g === max && g - r > 60 && g - b > 60)
        || (b === max && b - r > 60 && b - g > 60);
    };
    const bad = [];
    document.querySelectorAll('*').forEach((el) => {
      const s = getComputedStyle(el);
      for (const prop of ['color', 'backgroundColor', 'borderTopColor', 'borderBottomColor']) {
        if (isPrimary(s[prop])) bad.push(`${el.tagName}.${String(el.className || '').slice(0, 24)} ${prop}=${s[prop]}`);
      }
    });
    return {
      x: cs.getPropertyValue('--x').trim().toLowerCase(),
      w: cs.getPropertyValue('--w').trim().toLowerCase(),
      bodyBg: body.backgroundColor,
      bodyColor: body.color,
      primaryBg: pcs.backgroundColor,
      primaryColor: pcs.color,
      bad: [...new Set(bad)].slice(0, 10),
    };
  });
  expect(main.x).toBe('#faf6ef');
  expect(main.w).toBe('#3a2818');
  expect(main.bodyBg, '主站底色应为奶白 #faf6ef').toBe('rgb(250, 246, 239)');
  expect(main.primaryBg, '主 CTA 底色应为深咖 #3a2818').toBe('rgb(58, 40, 24)');
  expect(main.primaryColor, '主 CTA 文字应为奶白').toBe('rgb(250, 246, 239)');
  expect(main.bad, `主站出现高饱和原色：${main.bad.join(' | ')}`).toEqual([]);

  await openApp(page, '/s/yinxing');
  await waitHome(page);
  const ax = await page.evaluate(() => {
    const cs = getComputedStyle(document.documentElement);
    const toRgb = (v) => {
      const s = String(v || '').trim();
      if (s.startsWith('#')) {
        const h = s.slice(1);
        if (h.length === 3) return h.split('').map((c) => parseInt(c + c, 16));
        if (h.length >= 6) return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
        return null;
      }
      const m = s.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/);
      return m ? [+m[1], +m[2], +m[3]] : null;
    };
    const hsl = (rgb) => {
      if (!rgb) return { h: 0, s: 0, l: 0 };
      let [r, g, b] = rgb.map((n) => n / 255);
      const max = Math.max(r, g, b);
      const min = Math.min(r, g, b);
      const l = (max + min) / 2;
      const d = max - min;
      if (!d) return { h: 0, s: 0, l };
      const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
      let h;
      if (max === r) h = ((g - b) / d + (g < b ? 6 : 0)) * 60;
      else if (max === g) h = ((b - r) / d + 2) * 60;
      else h = ((r - g) / d + 4) * 60;
      return { h, s, l };
    };
    const isPrimary = (c) => {
      const rgb = toRgb(c);
      if (!rgb) return false;
      const [r, g, b] = rgb;
      const max = Math.max(r, g, b);
      const min = Math.min(r, g, b);
      if (max - min < 60) return false;
      return (r === max && r - g > 60 && r - b > 60)
        || (g === max && g - r > 60 && g - b > 60)
        || (b === max && b - r > 60 && b - g > 60);
    };
    const sels = ['body', '#phone', '.topbar', '.ax-ucard .card', '.btn--apricot', '.ax-quick-room', '.ax-ask__chips .chip', '.tabbar', '.ax-composer'];
    const bad = [];
    sels.forEach((s) => {
      const el = document.querySelector(s);
      if (!el) return;
      const st = getComputedStyle(el);
      for (const prop of ['color', 'backgroundColor', 'borderTopColor']) {
        if (isPrimary(st[prop])) bad.push(`${s} ${prop}=${st[prop]}`);
      }
    });
    return {
      charcoal: cs.getPropertyValue('--c-charcoal').trim().toUpperCase(),
      cream: cs.getPropertyValue('--c-cream').trim().toUpperCase(),
      phoneBg: getComputedStyle(document.getElementById('phone')).backgroundColor,
      apricot: hsl(toRgb(cs.getPropertyValue('--c-apricot'))),
      ink: hsl(toRgb(cs.getPropertyValue('--c-apricot-ink'))),
      bad,
    };
  });
  expect(ax.charcoal).toBe('#2C2C2C');
  expect(ax.cream).toBe('#F7F4EF');
  expect(ax.phoneBg, '阿杏主底应为奶白').toBe('rgb(247, 244, 239)');
  expect(ax.apricot.s, '品牌杏色饱和度应克制（<80%）').toBeLessThan(0.8);
  expect(ax.apricot.h, '杏色应属暖色相（0-60°）').toBeGreaterThanOrEqual(0);
  expect(ax.apricot.h).toBeLessThanOrEqual(60);
  expect(ax.ink.s).toBeLessThan(0.8);
  expect(ax.ink.h).toBeGreaterThanOrEqual(0);
  expect(ax.ink.h).toBeLessThanOrEqual(60);
  expect(ax.bad, `阿杏关键面出现红绿蓝原色：${ax.bad.join(' | ')}`).toEqual([]);
});

// ============================================================================
// 12. 首页 HTML 体积 <=65KB
// ============================================================================
test('D03-12 主站首页 HTML 体积 <=65KB，且不靠外链脚本/样式', async () => {
  const res = await fetch(`${BASE}/`);
  expect(res.status).toBe(200);
  const html = await res.text();
  const bytes = Buffer.byteLength(html, 'utf8');
  expect(bytes, `首页 HTML ${bytes} 字节，超过 65KB（${65 * 1024}）`).toBeLessThanOrEqual(65 * 1024);
  expect(bytes).toBeGreaterThan(1024);
  expect(html).toContain('<!DOCTYPE html>');
  expect(html).toContain('未入其室');
  expect(html, '不得外链脚本').not.toMatch(/<script[^>]+src=["']https?:\/\//i);
  expect(html, '不得外链样式').not.toMatch(/<link[^>]+href=["']https?:\/\//i);

  const axRes = await fetch(`${BASE}/axing`);
  expect(axRes.status).toBe(200);
  const axBytes = Buffer.byteLength(await axRes.text(), 'utf8');
  expect(axBytes, `阿杏壳 HTML ${axBytes} 字节，超过 65KB`).toBeLessThanOrEqual(65 * 1024);
});

// ============================================================================
// 13. 无外部 CDN 请求
// ============================================================================
test('D03-13 主站与 /s/yinxing 加载全程零外部 CDN 请求', async ({ page }) => {
  const external = [];
  const all = [];
  page.on('request', (req) => {
    const url = req.url();
    all.push(url);
    if (/^(data|blob|about):/i.test(url)) return;
    try {
      const u = new URL(url);
      if (u.host !== `127.0.0.1:${PORT}` && u.host !== `localhost:${PORT}`) external.push(url);
    } catch { external.push(url); }
  });

  await page.setViewportSize(VIEWPORT);
  await page.goto(`${BASE}/`, { waitUntil: 'networkidle' });
  await page.waitForFunction(() => document.querySelectorAll('#furnGrid .furn-card').length > 0, null, { timeout: 15000 });
  const mainExtAttrs = await page.evaluate(() => [...document.querySelectorAll('[src],[href]')]
    .map((el) => el.getAttribute('src') || el.getAttribute('href') || '')
    .filter((u) => /^https?:\/\//i.test(u)));

  await page.goto(`${BASE}/s/yinxing`, { waitUntil: 'networkidle' });
  await page.waitForFunction(() => window.AXING && document.querySelector('#view-home .ax-ucard'), null, { timeout: 15000 });
  const axExtAttrs = await page.evaluate(() => [...document.querySelectorAll('[src],[href]')]
    .map((el) => el.getAttribute('src') || el.getAttribute('href') || '')
    .filter((u) => /^https?:\/\//i.test(u)));

  expect(all.length, '应实际发起本地资源请求').toBeGreaterThan(8);
  expect(external, `出现外部 CDN/域名请求：${external.join(' | ')}`).toEqual([]);
  expect(mainExtAttrs, `主站仍有外链资源属性：${mainExtAttrs.join(' | ')}`).toEqual([]);
  expect(axExtAttrs, `展厅仍有外链资源属性：${axExtAttrs.join(' | ')}`).toEqual([]);
});

// ============================================================================
// 14. 表单校验（空手机号/错手机号人话提示）
// ============================================================================
test('D03-14 预约表单空手机号/错手机号给出人话提示且不提交', async ({ page }) => {
  await openApp(page, '/axing');
  await waitHome(page);
  await goView(page, 'view-booking');
  await page.waitForSelector('#ax-bk-form');

  let calls = 0;
  await page.route('**/api/appointments', (route) => {
    if (route.request().method() === 'POST') calls += 1;
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ success: true, appointment: { id: 'dim03-valid-appt' } }),
    });
  });
  const toastText = () => page.evaluate(() => document.getElementById('toast').textContent);

  // 1) 空称呼
  await page.click('#ax-bk-submit');
  await page.waitForTimeout(80);
  expect(await toastText()).toContain('先填一下怎么称呼您');
  expect(await page.evaluate(() => document.activeElement?.id)).toBe('ax-bk-name');

  // 2) 有称呼但空手机号
  await page.fill('#ax-bk-name', '王阿姨');
  await page.click('#ax-bk-submit');
  await page.waitForTimeout(80);
  expect(await toastText()).toMatch(/手机号.*11 位/);
  expect(await page.evaluate(() => document.activeElement?.id)).toBe('ax-bk-phone');

  // 3) 错手机号：太短 / 非 1 开头 / 含字母
  for (const bad of ['12345', '23800138000', '1380013800a']) {
    await page.fill('#ax-bk-phone', bad);
    await page.click('#ax-bk-submit');
    await page.waitForTimeout(80);
    expect(await toastText(), `错手机号 ${bad} 应提示人话`).toMatch(/手机号.*11 位/);
  }
  expect(calls, '校验未通过时不应发出预约请求').toBe(0);

  // 4) 填对后才放行
  await page.fill('#ax-bk-phone', '13800138000');
  await page.click('#ax-bk-submit');
  await page.waitForFunction(() => document.getElementById('view-booking').innerText.includes('预约已收到'), null, { timeout: 5000 });
  expect(calls, '合法表单应只提交 1 次').toBe(1);
});

// ============================================================================
// 15. 商品卡片图片有 alt 文本
// ============================================================================
test('D03-15 商品卡片图片均有非空 alt（阿杏商品页 + 主站家具格）', async ({ page }) => {
  await openApp(page, '/axing');
  await waitHome(page);
  await goView(page, 'view-products');
  await page.waitForFunction(() => document.querySelectorAll('#view-products .p-card__img img').length >= 6, null, { timeout: 15000 });

  const ax = await page.evaluate(() => [...document.querySelectorAll('#view-products .p-card')].map((c) => {
    const img = c.querySelector('.p-card__img img');
    const name = (c.querySelector('.p-card__name')?.textContent || '').trim();
    return { hasImg: Boolean(img), alt: img ? (img.getAttribute('alt') || '').trim() : '', name };
  }));
  expect(ax.length).toBeGreaterThanOrEqual(6);
  const missingAx = ax.filter((c) => !c.hasImg || !c.alt);
  expect(missingAx, `阿杏商品卡缺 alt：${JSON.stringify(missingAx)}`).toEqual([]);
  const mismatch = ax.filter((c) => c.alt !== c.name);
  expect(mismatch, `商品图 alt 应与商品名一致：${JSON.stringify(mismatch)}`).toEqual([]);

  await page.goto(`${BASE}/`, { waitUntil: 'networkidle' });
  await page.waitForFunction(() => document.querySelectorAll('#furnGrid .furn-card img').length >= 6, null, { timeout: 15000 });
  const main = await page.evaluate(() => [...document.querySelectorAll('#furnGrid .furn-card img')]
    .map((img) => (img.getAttribute('alt') || '').trim()));
  expect(main.length).toBeGreaterThanOrEqual(6);
  expect(main.filter((a) => !a), '主站家具卡图片 alt 不能为空').toEqual([]);
});

// ============================================================================
// 16. 移动端 viewport meta 存在
// ============================================================================
test('D03-16 移动端 viewport meta 存在且生效（主站/阿杏/工作台/运维/广场）', async ({ page }) => {
  const routes = ['/', '/axing', '/s/yinxing', '/studio/', '/ops/', '/mall/'];
  for (const route of routes) {
    const res = await fetch(`${BASE}${route}`, { redirect: 'follow' });
    expect(res.status, `${route} 应可访问`).toBe(200);
    const html = await res.text();
    const m = html.match(/<meta[^>]+name=["']viewport["'][^>]*>/i);
    expect(m, `${route} 缺少 viewport meta`).not.toBeNull();
    expect(m[0], `${route} viewport 未声明 width=device-width`).toMatch(/width=device-width/i);
    expect(m[0], `${route} viewport 未声明 initial-scale=1`).toMatch(/initial-scale=1(\.0)?/i);
  }

  await page.setViewportSize(VIEWPORT);
  await page.goto(`${BASE}/s/yinxing`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => Boolean(window.AXING), null, { timeout: 15000 });
  const vp = await page.evaluate(() => ({
    meta: document.querySelector('meta[name="viewport"]')?.content || '',
    innerWidth: window.innerWidth,
    clientWidth: document.documentElement.clientWidth,
  }));
  expect(vp.meta).toContain('width=device-width');
  expect(vp.innerWidth).toBe(VIEWPORT.width);
  expect(vp.clientWidth).toBe(VIEWPORT.width);
});

// ============================================================================
// 17. hash 路由切换后状态保留
// ============================================================================
test('D03-17 hash 路由切换 view 且商品状态在切换与刷新后保留', async ({ page }) => {
  const errors = collectPageErrors(page);
  await openApp(page, '/axing#view-products');
  await page.waitForFunction(
    () => document.querySelector('#view-products.active') && document.querySelectorAll('#view-products .p-card').length > 0,
    null, { timeout: 15000 },
  );

  // 点「选它」选中第一款商品
  await page.locator('#view-products .p-card__ops .btn', { hasText: '选它' }).first().click();
  await page.waitForFunction(() => Boolean(window.AXING.state.productId));
  const picked = await page.evaluate(() => ({
    id: window.AXING.state.productId,
    name: window.AXING.state.productName,
    stored: JSON.parse(localStorage.getItem('axing-state-v1') || '{}').productName,
  }));
  expect(picked.id).toBeTruthy();
  expect(picked.name).toBeTruthy();
  expect(picked.stored).toBe(picked.name);

  // 改 hash 切到方案页：视图切换、状态保留
  await page.evaluate(() => { location.hash = '#view-plans'; });
  await page.waitForFunction(() => document.querySelector('#view-plans.active'), null, { timeout: 8000 });
  const onPlans = await page.evaluate(() => ({
    active: document.querySelector('.view.active')?.id,
    hash: location.hash,
    stateId: window.AXING.state.productId,
    stateName: window.AXING.state.productName,
    stored: JSON.parse(localStorage.getItem('axing-state-v1') || '{}').productName,
  }));
  expect(onPlans.active).toBe('view-plans');
  expect(onPlans.hash).toBe('#view-plans');
  expect(onPlans.stateId).toBe(picked.id);
  expect(onPlans.stateName).toBe(picked.name);
  expect(onPlans.stored).toBe(picked.name);

  // 再切回首页：状态仍在
  await page.evaluate(() => { location.hash = '#view-home'; });
  await page.waitForFunction(() => document.querySelector('#view-home.active') && document.querySelector('#view-home .ax-ucard'), null, { timeout: 8000 });
  expect(await page.evaluate(() => window.AXING.state.productName)).toBe(picked.name);

  // 切到「我的」后刷新：hash 直达 view-me，商品状态从 localStorage 恢复
  await page.evaluate(() => { location.hash = '#view-me'; });
  await page.waitForFunction(() => document.querySelector('#view-me.active') && document.getElementById('view-me').children.length > 0, null, { timeout: 8000 });
  expect(await page.evaluate(() => location.hash)).toBe('#view-me');

  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => document.querySelector('#view-me.active') && document.getElementById('view-me').children.length > 0, null, { timeout: 15000 });
  const afterReload = await page.evaluate(() => ({ hash: location.hash, name: window.AXING.state.productName }));
  expect(afterReload).toEqual({ hash: '#view-me', name: picked.name });
  expect(errors, `hash 路由切换不该有 pageerror：${errors.join(' | ')}`).toEqual([]);
});

// ============================================================================
// 18. 空状态提示（无订单/无方案）
// ============================================================================
test('D03-18 无方案 / 无留资记录 / 无试摆记录均有明确空状态提示', async ({ page }) => {
  await openApp(page, '/axing');
  await waitHome(page);
  await goView(page, 'view-plans');
  await page.waitForSelector('#view-plans .empty', { state: 'visible', timeout: 8000 });
  const planEmpty = await page.evaluate(() => {
    const e = document.querySelector('#view-plans .empty');
    const r = e.getBoundingClientRect();
    return { text: e.textContent.trim(), visible: r.height > 0 && r.width > 0 };
  });
  expect(planEmpty.visible, '无方案空状态应可见').toBe(true);
  expect(planEmpty.text).toContain('还没有方案');
  expect(planEmpty.text).toContain('保存当前方案');

  await openApp(page, '/s/yinxing');
  await waitHome(page);
  await goView(page, 'view-me');
  await page.waitForSelector('#view-me .empty', { state: 'visible', timeout: 12000 });
  const leadEmpty = await page.evaluate(() => document.querySelector('#view-me .empty')?.textContent || '');
  expect(leadEmpty, '无留资记录应给出人话空状态').toContain('暂无');

  await page.locator('#view-me .ax-record-tabs button', { hasText: '我的试摆记录' }).click();
  await page.waitForFunction(
    () => [...document.querySelectorAll('#view-me .empty')].some((e) => e.textContent.includes('还没有试摆记录')),
    null, { timeout: 8000 },
  );
  const tryonEmpty = await page.evaluate(() => [...document.querySelectorAll('#view-me .empty')].map((e) => e.textContent).join('|'));
  expect(tryonEmpty).toContain('还没有试摆记录');
});

// ============================================================================
// 19. /s/yinxing 无 pageerror 且首屏可见
// ============================================================================
test('D03-19 /s/yinxing 首屏可见（品牌问候+上传 CTA+样板间）且零 pageerror', async ({ page }) => {
  const errors = collectPageErrors(page);
  await openApp(page, '/s/yinxing');
  await waitHome(page);
  await page.waitForLoadState('networkidle');

  const st = await page.evaluate(() => {
    const rect = (sel) => {
      const el = document.querySelector(sel);
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { top: Math.round(r.top), bottom: Math.round(r.bottom), left: Math.round(r.left), right: Math.round(r.right), w: Math.round(r.width), h: Math.round(r.height) };
    };
    return {
      active: document.querySelector('.view.active')?.id,
      title: document.title,
      hero: document.querySelector('.ax-hero__title')?.textContent || '',
      heroRect: rect('.ax-hero'),
      ucardRect: rect('.ax-ucard'),
      quickRooms: document.querySelectorAll('.ax-quick-room').length,
      callHref: document.getElementById('topCall')?.getAttribute('href'),
      addr: document.getElementById('topAddr')?.textContent || '',
      scrollWidth: document.documentElement.scrollWidth,
      clientWidth: document.documentElement.clientWidth,
    };
  });

  expect(st.active).toBe('view-home');
  expect(st.title).toContain('银杏家具');
  expect(st.title).toContain('阿杏');
  expect(st.hero).toContain('阿杏');
  expect(st.heroRect, 'hero 应存在').not.toBeNull();
  expect(st.heroRect.top, '首屏 hero 应在视口内').toBeGreaterThanOrEqual(0);
  expect(st.heroRect.top).toBeLessThan(VIEWPORT.height);
  expect(st.ucardRect, '上传客厅照 CTA 应存在').not.toBeNull();
  expect(st.ucardRect.top).toBeLessThan(VIEWPORT.height);
  expect(st.ucardRect.bottom).toBeGreaterThan(0);
  expect(st.quickRooms, '应展示 3 套 0 秒样板客厅').toBe(3);
  expect(st.callHref).toBe('tel:13359140982');
  expect(st.addr).toContain('柞水');
  expect(st.scrollWidth).toBeLessThanOrEqual(st.clientWidth + 1);
  expect(errors, `/s/yinxing 出现 pageerror：${errors.join(' | ')}`).toEqual([]);
});

// ============================================================================
// 20. 触摸拖拽浮窗把手（pointer 事件）可用
// ============================================================================
test('D03-20 拖拽浮窗把手（pointer 事件）：小幅下拉不关，下拉 >60px 关闭', async ({ page }) => {
  const errors = collectPageErrors(page);
  await openApp(page, '/axing');
  await waitHome(page);
  await openUploadSheet(page);

  const grip = await page.locator('.ax-sheet__grip').boundingBox();
  expect(grip, '应能量到把手').not.toBeNull();
  expect(await page.evaluate(() => getComputedStyle(document.querySelector('.ax-sheet__grip')).touchAction)).toBe('none');

  // 小幅下拉 30px（< 60px 阈值）：不关闭，防误触
  await page.mouse.move(grip.x + grip.width / 2, grip.y + 12);
  await page.mouse.down();
  await page.mouse.move(grip.x + grip.width / 2, grip.y + 42, { steps: 4 });
  await page.mouse.up();
  await page.waitForTimeout(200);
  expect(
    await page.evaluate(() => document.getElementById('sheetRoot').classList.contains('is-open')),
    '30px 小拖不应关闭浮窗',
  ).toBe(true);

  // 下拉 90px（> 60px 阈值）：关闭
  const grip2 = await page.locator('.ax-sheet__grip').boundingBox();
  await page.mouse.move(grip2.x + grip2.width / 2, grip2.y + 12);
  await page.mouse.down();
  await page.mouse.move(grip2.x + grip2.width / 2, grip2.y + 102, { steps: 8 });
  await page.mouse.up();
  await waitSheetClosed(page);
  expect(await page.evaluate(() => document.querySelector('.view.active')?.id)).toBe('view-home');
  expect(errors, `拖拽把手不该有 pageerror：${errors.join(' | ')}`).toEqual([]);
});
