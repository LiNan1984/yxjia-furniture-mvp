// ============================================================================
// 阿杏 AI 家居助手 · v2.1 首页视觉还原 —— Playwright 验收测试
// ============================================================================
// 覆盖什么：
//   A 首页视觉结构        —— Spec §70 首页最终布局 + §5.1 + 视觉基准
//                            docs/阿杏AI家居导购界面.png
//   B 核心不变式          —— Spec §70.1（聊天窗口始终在场 / 功能按钮在 Chat 后 Input 前 /
//                            上传客厅照是第一 CTA / 头像与 AI 消息绑定）
//   C App shell 布局      —— §70（顶栏 + 唯一滚动区 + Composer + Tab 固定不跑）
//   D Composer 交互       —— §70 / §11.3（发消息、发送态、AI 回复或诚实兜底）
//   E 降级路径            —— §55 失败降级 + §74「无论 WebGL 是否成功都能继续购买决策」
//   F 老人友好            —— 项目铁律（爸妈能直接用的界面）：≥44px 可点高度 + 无障碍标签
// 断言目标选择器全部来自已定稿契约：
//   src/axing/css/axing.css（.ax-hero* / .ax-msg* / .ax-ucard* / .ax-samples* /
//                            .ax-sample / .ax-ask* / .ax-composer*）、
//   src/axing/index.html（#composer / #composerInput / #composerSend / #composerImage /
//                         #composerVoice / #composerPlus / #phone[data-composer]）、
//   src/axing/js/app.js（window.AXING.go / state / appendChat / emit / on）。
//
// 端口：3412（独立 spawn，不复用 playwright.config.js 的 3000，也不碰 3100 的 axing.test.js）
// 单独跑：
//   ./node_modules/.bin/playwright test tests/axing-ui.test.js --reporter=line
// 回归（旧阿杏接口/挂载冒烟，3100 端口）：
//   ./node_modules/.bin/playwright test tests/axing.test.js --reporter=line
//
// 说明：src/axing/js/view-home.js 的 v2.1 视觉版由另一位同学实现中。本文件只做验收，
//       不修改任何 src/ 文件；若失败源于实现未落地，报告里单独列「等实现落地后应通过」。
// ============================================================================
import { test, expect } from '@playwright/test';
import fs from 'fs';
import path from 'path';
import http from 'http';
import { spawn } from 'child_process';

const PORT = 3412;                       // ⚠️ 被占用时改 3413 并在报告里说明
const BASE_URL = `http://127.0.0.1:${PORT}`;
const VIEWPORT = { width: 390, height: 844 };   // iPhone 12/13 mini 逻辑分辨率
const APPOINTMENTS_FILE = path.join(process.cwd(), 'data', 'appointments.json');
const SCENES_FILE = path.join(process.cwd(), 'data', 'scenes.json');

// §77 P0「首页 Chat 永远存在」的唯一例外：view-voice。
// 语音本身就是另一种聊天输入模态（全屏收音），此时让位给独立语音页，避免误触。
const VOICE_VIEW = 'view-voice';
const COMPOSER_ALWAYS_VIEWS = [
  'view-home', 'view-upload', 'view-products', 'view-tryon', 'view-3d',
  'view-material', 'view-booking', 'view-plans', 'view-me',
];
// §70 布局顺序：「你可以这样问」必须落在 Chat（时间线）之后、Input（Composer）之前
// （四宫格快捷入口已于 2026-10 按顾客实测反馈删除，四个功能改由底部 Tab / Composer 话筒与相册键 /
//   首页第一 CTA 上传卡承接，不再需要独立入口。）
const ORDER_SELECTORS = ['.ax-ask--bottom', '.ax-timeline', '#composer'];

let serverProc = null;

function get(pathname) {
  return new Promise((resolve, reject) => {
    const req = http.get(`${BASE_URL}${pathname}`, (res) => {
      let data = '';
      res.on('data', (c) => data += c);
      res.on('end', () => {
        try { resolve({ status: res.statusCode, body: data ? JSON.parse(data) : null }); }
        catch { resolve({ status: res.statusCode, body: data }); }
      });
    });
    req.on('error', reject);
  });
}

async function waitServerReady(timeoutMs = 30000) {
  const started = Date.now();
  for (;;) {
    try {
      const r = await get('/api/products');
      if (r.status === 200) return;
    } catch { /* 还没起来 */ }
    if (Date.now() - started > timeoutMs) throw new Error(`阿杏 v2.1 测试服务器启动超时（端口 ${PORT}）`);
    await new Promise((r) => setTimeout(r, 300));
  }
}

test.beforeAll(async () => {
  // ⚠️ 不能传 NODE_ENV=test：server.js 的 listen() 被 `if (process.env.NODE_ENV !== 'test')` 包着，
  //    传了它服务器根本不监听、进程直接 exit(0)，beforeAll 只会等到「启动超时」。
  // 与 playwright.config.js 同一套判定：没有真 key 时启用假模型，
  // 让「AI 回复」用例在无 ARK_API_KEY 的机器上也能确定性地走到成功分支。
  const hasLiveLlm = Boolean(process.env.OPENAI_API_KEY || process.env.ARK_API_KEY);
  serverProc = spawn('node', ['src/server.js'], {
    env: {
      ...process.env,
      PORT: String(PORT),
      ...(hasLiveLlm ? {} : { CHAT_GUIDE_FAKE_MODEL: '1' }),
    },
    stdio: 'ignore',
  });
  await waitServerReady();
});

test.afterAll(() => {
  if (serverProc) serverProc.kill();
  for (const f of [APPOINTMENTS_FILE, SCENES_FILE]) {
    try { fs.writeFileSync(f, JSON.stringify(f.includes('scenes') ? { scenes: [] } : { appointments: [] }, null, 2), 'utf-8'); } catch { /* 忽略 */ }
  }
});

/** 统一入口：清干净 localStorage 再进首页（每组测试互不污染） */
async function openHome(page) {
  await page.setViewportSize(VIEWPORT);
  // addInitScript 在首屏脚本之前跑，保证 app.js 读 localStorage 时就是空状态
  await page.addInitScript(() => { try { localStorage.clear(); } catch { /* 隐私模式 */ } });
  await page.goto(BASE_URL + '/axing', { waitUntil: 'domcontentloaded' });
  // 壳就绪：app.js 已把 ctx 挂到 window.AXING，并把 view-home 设为 active
  await page.waitForFunction(() => Boolean(window.AXING && typeof window.AXING.go === 'function'), null, { timeout: 10000 });
}

/** 等首页 view 渲染完毕（有子节点），实现未落地时给出可定位的提示 */
async function waitHomeMounted(page) {
  await page.waitForFunction(() => {
    const el = document.getElementById('view-home');
    return el && el.classList.contains('active') && el.children.length > 0;
  }, null, { timeout: 10000 });
}

/** 切到某个 view 并等它挂载完成（go() 返回 mount 的 Promise，evaluate 会 await 它） */
async function go(page, viewId) {
  await page.evaluate((v) => window.AXING.go(v), viewId);
  await page.waitForFunction((v) => {
    const el = document.getElementById(v);
    return el && el.classList.contains('active');
  }, viewId, { timeout: 15000 });
}

/** 取若干元素在 v2.1 手机视口里的上下边界，用于断言 §70 布局顺序 */
async function rectsOf(page, selectors) {
  return page.evaluate((sels) => {
    const out = {};
    sels.forEach((s) => {
      const el = document.querySelector(s);
      out[s] = el ? el.getBoundingClientRect().toJSON() : null;
    });
    return out;
  }, selectors);
}

// ============================================================================
// A. 首页视觉结构（Spec §70 / §5.1 / 视觉基准 docs/阿杏AI家居导购界面.png）
// ============================================================================
test.describe('A · 首页视觉结构（§70 / 视觉基准）', () => {
  test.beforeEach(async ({ page }) => { await openHome(page); await waitHomeMounted(page); });

  test('A1 阿杏 hero 用真图加载（不是文字圆回退），src 指向 axing-hero', async ({ page }) => {
    const girl = page.locator('.ax-hero__girl img');
    await expect(girl, '首页应有 .ax-hero__girl img（阿杏半身像，见 ui.js axingHero()）').toHaveCount(1);
    const info = await girl.evaluate((img) => ({ src: img.getAttribute('src') || '', w: img.naturalWidth, h: img.naturalHeight }));
    expect(info.src, 'hero 图应指向 /axing/images/axing-hero.png').toContain('axing-hero');
    expect(info.w, `阿杏 IP 图应真实加载出来（naturalWidth=${info.w}），不能回退成「杏」字圆`).toBeGreaterThan(0);
    expect(info.h).toBeGreaterThan(0);
  });

  test('A2 时间线只放一条 AI 问候，不摆预置的假对话；真实发言后用户+AI 消息成对出现且 AI 带头像真图', async ({ page }) => {
    test.slow();
    // 意图：commit 438d831 删的是「预置的多轮假对话」（让顾客以为已经有人在聊）；
    // 但 docs/最新首页图.png 的视觉基准里，09:41 那条**单句 AI 问候**是在的，
    // 老人也需要这一句才知道该干什么。所以铁律是：恰好 1 条 AI、0 条 user。
    await expect(page.locator('#view-home .ax-timeline')).toHaveCount(1);
    expect(await page.locator('.ax-msg--user').count(), '不允许预置任何用户消息').toBe(0);
    expect(await page.locator('.ax-msg--ai').count(), '应恰好有 1 条阿杏问候').toBe(1);
    expect(await page.locator('.ax-msg').count(), '初始时间线只应有那一句问候').toBe(1);

    const ask = '现代简约沙发有吗';
    await page.fill('#composerInput', ask);
    await page.click('#composerSend');

    await expect(page.locator('.ax-msg--user', { hasText: ask }), '发送后应立即出现用户消息').toHaveCount(1);
    await page.waitForFunction(() => document.querySelectorAll('#view-home .ax-msg--ai').length > 1, null, { timeout: 45000 });

    // §70.1「阿杏头像必须与 AI 消息绑定」
    const avas = page.locator('.ax-msg--ai .ax-msg__ava img');
    const n = await avas.count();
    expect(n, '每条 AI 消息都应带头像 img（.ax-msg__ava img）').toBeGreaterThan(0);
    const broken = await avas.evaluateAll((els) => els
      .map((i) => ({ src: i.getAttribute('src'), w: i.naturalWidth }))
      .filter((x) => x.w === 0));
    expect(broken, `AI 消息头像破图了：${JSON.stringify(broken)}，应回退成文字圆而不是留破图`).toEqual([]);
  });

  test('A3 「上传客厅照片」是首页第一业务 CTA，文案与 Spec §70 一致', async ({ page }) => {
    const card = page.locator('.ax-ucard');
    await expect(card, '首页应有 .ax-ucard（上传客厅照卡，class 见 axing.css）').toHaveCount(1);
    const text = (await card.innerText()).replace(/\s+/g, '');
    expect(text, '第一 CTA 标题应为「上传客厅照片」').toContain('上传客厅照片');
    expect(text, '第一 CTA 描述应为「让阿杏提前把喜欢的家具为您搬回家～」')
      .toContain('让阿杏提前把喜欢的家具为您搬回家');
  });

  test('A4 「你可以这样问」chips ≥3，点「换一换」文案会变', async ({ page }) => {
    const chips = page.locator('.ax-ask__chips .chip');
    const count = await chips.count();
    expect(count, '「你可以这样问」至少 3 个建议问题 chip（视觉基准里有 4 个）').toBeGreaterThanOrEqual(3);

    const before = await chips.allInnerTexts();
    const refresh = page.locator('.ax-ask__more').first();
    await expect(refresh, '应有「换一换」按钮（.ax-ask__more）').toBeVisible();
    let changed = false;
    for (let i = 0; i < 5 && !changed; i++) {           // 最多试 5 次，容忍随机重回
      await refresh.click();
      const after = await chips.allInnerTexts();
      changed = after.join('|') !== before.join('|');
    }
    expect(changed, `点「换一换」后建议问题应变化（点之前是：${before.join(' / ')}）`).toBe(true);
  });

  test('A5 hero 介绍语收在标题栏里，不飘成全宽孤段', async ({ page }) => {
    // 顾客实测反馈：介绍语原先放在 .ax-hero 外面当全宽段落，而头像 98px 比右栏
    // （标题 30 + 副标题 25 ≈ 56px）高一截，右栏下沿空出约 42px，紧跟一条通栏段落——
    // 那句话看着是"飘"在旁边的、和头像脱节，顾客原话「排版好乱」。
    // 现在它必须是 .ax-hero__text 里紧跟副标题的那一段，宽度等于右栏而不是通栏。
    const r = await page.evaluate(() => {
      const col = document.querySelector('.ax-hero__text');
      const sub = document.querySelector('.ax-hero__sub');
      const intro = document.querySelector('.ax-hero__intro');
      if (!intro) return { missing: true };
      return {
        missing: false,
        insideCol: col ? col.contains(intro) : false,
        width: Math.round(intro.getBoundingClientRect().width),
        colWidth: col ? Math.round(col.getBoundingClientRect().width) : null,
        afterSub: Boolean(sub && sub.compareDocumentPosition(intro) & Node.DOCUMENT_POSITION_FOLLOWING),
        text: (intro.textContent || '').trim(),
      };
    });
    expect(r.missing, '首页应有 hero 介绍语（.ax-hero__intro）').toBe(false);
    expect(r.insideCol, '介绍语应待在 hero 右栏 .ax-hero__text 里，而不是 hero 外的通栏孤段').toBe(true);
    expect(r.afterSub, '介绍语应排在「银杏家具 · AI 家居导购助手」下面').toBe(true);
    expect(r.width, `介绍语宽度应等于右栏宽（${r.colWidth}px）而不是通栏`).toBe(r.colWidth);
    expect(r.text, '介绍语应讲清「提前把家具搬到你家的」这个定位').toContain('提前把家具搬到你家的');
  });

  test('A5b 首页没有四宫格快捷入口（2026-10 按顾客反馈删除）', async ({ page }) => {
    // 四宫格四个功能全部有替代入口：拍照试摆=首页第一 CTA 上传卡 + Composer 相册键、
    // 语音导购=Composer 话筒键、浏览家具=底部 Tab「商品」、我的方案=底部 Tab「方案」。
    // 删掉是因为四宫格把上传卡和「你可以这样问」隔开、且 9px 的副标题对老人没有信息量。
    const count = await page.locator('.ax-quick__tile').count();
    expect(count, '首页不应再有 .ax-quick__tile（四宫格已删，入口走 Tab / Composer / 上传卡）').toBe(0);
  });

  test('A6 首页无 emoji 占位（铁律：真实图标，不用 emoji）', async ({ page }) => {
    const text = await page.evaluate(() => document.getElementById('view-home').textContent || '');
    const hit = text.match(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}]/u);
    expect(hit, `首页仍含 emoji 占位「${hit ? hit[0] : ''}」，应改用 #i-* symbol 图标（icon()）`).toBeNull();
  });
});

// ============================================================================
// B. 核心不变式（Spec §70.1）
// ============================================================================
test.describe('B · 核心不变式（§70.1）', () => {
  test.beforeEach(async ({ page }) => { await openHome(page); await waitHomeMounted(page); });

  test('B1 聊天窗口始终在页面上：除了 view-voice（全屏收音，唯一例外）都能看到 Composer', async ({ page }) => {
    test.slow();
    const missing = [];
    for (const v of COMPOSER_ALWAYS_VIEWS) {
      await go(page, v);
      const display = await page.evaluate(() => {
        const c = document.getElementById('composer');
        return c ? getComputedStyle(c).display : 'MISSING';
      });
      if (display !== 'flex') missing.push(`${v} → display:${display}`);
    }
    expect(missing, `以下 view 看不到 Composer：${missing.join('；')}。§77 P0 要求「首页 Chat 永远存在」`).toEqual([]);
  });

  test('B1b 唯一例外 view-voice：语音是另一种聊天模态，Composer 让位', async ({ page }) => {
    await go(page, VOICE_VIEW);
    const state = await page.evaluate(() => {
      const c = document.getElementById('composer');
      return { display: c ? getComputedStyle(c).display : 'MISSING', attr: document.getElementById('phone').dataset.composer };
    });
    expect(state.attr, 'app.js 应把 #phone[data-composer] 置成 off（见 COMPOSER_HIDDEN_VIEWS）').toBe('off');
    expect(state.display, '语音页是全屏收音，Composer 应收起（不是 flex）').not.toBe('flex');
  });

  test('B2 对话流贴在输入框上方（ask → timeline → composer），滚到底最新消息必须在屏内', async ({ page }) => {
    const r = await rectsOf(page, ORDER_SELECTORS);
    for (const s of ORDER_SELECTORS) {
      expect(r[s], `布局顺序断言需要 ${s} 存在（axing.css 已定义该类）`).not.toBeNull();
    }
    // (1) 文档顺序：上传卡 → 「你可以这样问」→ **对话时间线** → Composer。
    // 依据 docs/最新首页图.png：对话气泡沉在底部、贴着输入框。
    // 为什么时间线必须是**最后一项**（连「你可以这样问」之后）：chat-core 每次新消息都执行
    // views.scrollTop = views.scrollHeight，滚到的是文档底。早前时间线排在 chips 上面，
    // 后面还跟着 chips(约117px) + 拨打按钮(约88px)，于是滚到底看见的全是它们，
    // 最新那条气泡被顶到折叠线以上 96~127px——顾客亲口问的那句，他自己看不见。
    // （C 组 10 条测试全红、100% 复现。交互规范 §1-6 说「时间线贴在 Composer 上方」，
    //   那就只能是最后一项，不能是倒数第三项。）
    const domOrder = await page.evaluate(() => {
      const t = document.querySelector('.ax-timeline');
      const a = document.querySelector('.ax-ask--bottom');
      const c = document.getElementById('composer');
      const before = (x, y) => Boolean(x.compareDocumentPosition(y) & Node.DOCUMENT_POSITION_FOLLOWING);
      return {
        askBeforeTimeline: !!(a && before(a, t)),
        timelineBeforeComposer: !!(t && before(t, c)),
      };
    });
    expect(domOrder.askBeforeTimeline, '「你可以这样问」应排在对话时间线之前（时间线必须沉到最底）').toBe(true);
    expect(domOrder.timelineBeforeComposer, '对话时间线应是最后一项、紧贴 Composer').toBe(true);

    // (2) 几何：时间线整体落在「你可以这样问」**下方**（与上一版正好反过来）。
    const askRect = await rectsOf(page, ['.ax-ask--bottom']);
    expect(r['.ax-timeline'].top, '对话时间线应整体落在「你可以这样问」下方')
      .toBeGreaterThanOrEqual(askRect['.ax-ask--bottom'].bottom - 1);


    // (3) 发一条真消息、滚到底后，最新气泡必须落在 #views 视口内（P2 的验收点）。
    await page.fill('#composerInput', '小户型沙发');
    await page.click('#composerSend');
    await page.waitForFunction(
      () => document.querySelectorAll('#view-home .ax-msg--user').length >= 1,
      null, { timeout: 15000 },
    );
    await page.evaluate(() => { const v = document.getElementById('views'); v.scrollTop = v.scrollHeight; });
    await page.waitForTimeout(200);
    const vis = await page.evaluate(() => {
      const v = document.getElementById('views');
      const vb = v.getBoundingClientRect();
      const rows = [...document.querySelectorAll('#view-home .ax-msg')];
      const last = rows[rows.length - 1];
      const b = last.getBoundingClientRect();
      return {
        lastTop: b.top, lastBottom: b.bottom, viewTop: vb.top, viewBottom: vb.bottom,
        // 最新消息可能比视口还高（带多张商品卡时）：滚到底后它的底边必须在视口内，
        // 顶部允许在视口外——用 top 判会误伤这种「一条长回复」的正常形态。
        inView: b.bottom <= vb.bottom + 1 && b.bottom > vb.top && b.top < vb.bottom,
      };
    });
    expect(vis.inView, `滚到底后最新气泡应在 #views 视口内（last.top=${vis.lastTop.toFixed(0)} last.bottom=${vis.lastBottom.toFixed(0)} / views=${vis.viewTop.toFixed(0)}..${vis.viewBottom.toFixed(0)}）`).toBe(true);

    // (4) 滚到底后「你可以这样问」仍整体落在 Composer 上方、不被盖住。
    const bottom = await rectsOf(page, ORDER_SELECTORS);
    expect(bottom['.ax-ask--bottom'].bottom, `滚到底后「你可以这样问」仍被输入框压住/落在其下（ask.bottom=${bottom['.ax-ask--bottom'].bottom.toFixed(0)} / composer.top=${bottom['#composer'].top.toFixed(0)}）`)
      .toBeLessThanOrEqual(bottom['#composer'].top + 1);
  });

  test('B3 「上传客厅照片」卡排在「你可以这样问」之前（第一业务 CTA）', async ({ page }) => {
    const r = await rectsOf(page, ['.ax-ucard', '.ax-ask--bottom']);
    expect(r['.ax-ucard'], '需要 .ax-ucard 存在').not.toBeNull();
    expect(r['.ax-ask--bottom'], '需要 .ax-ask--bottom 存在').not.toBeNull();
    expect(r['.ax-ucard'].bottom, '上传客厅照卡应在「你可以这样问」上方（§70.1 第一业务 CTA）')
      .toBeLessThanOrEqual(r['.ax-ask--bottom'].top + 1);
  });
});

// ============================================================================
// C. App shell 布局（§70：顶栏 / 唯一滚动区 / Composer / Tab 固定不跑）
// ============================================================================
test.describe('C · App shell 布局（390×844）', () => {
  test.beforeEach(async ({ page }) => { await openHome(page); await waitHomeMounted(page); });

  test('C1 #views 是唯一滚动区，Tab 贴屏幕底，Composer 完整可见', async ({ page }) => {
    const m = await page.evaluate(() => {
      const views = document.getElementById('views');
      const tab = document.getElementById('tabbar');
      const composer = document.getElementById('composer');
      return {
        scrollH: views.scrollHeight, clientH: views.clientHeight,
        tabBottom: tab.getBoundingClientRect().bottom,
        composerTop: composer.getBoundingClientRect().top,
        composerBottom: composer.getBoundingClientRect().bottom,
      };
    });
    expect(m.scrollH, `首页内容应比一屏高（scrollHeight=${m.scrollH} / clientHeight=${m.clientH}）`)
      .toBeGreaterThanOrEqual(m.clientH);
    expect(Math.abs(m.tabBottom - VIEWPORT.height), `Tab 栏底边应贴在视口底部 ${VIEWPORT.height}（实测 ${m.tabBottom}）`)
      .toBeLessThanOrEqual(2);
    expect(m.composerTop, `Composer 顶部不能超出屏幕（实测 top=${m.composerTop}）`).toBeGreaterThanOrEqual(0);
    expect(m.composerBottom, `Composer 底部不能超出屏幕（实测 bottom=${m.composerBottom} / 视口 ${VIEWPORT.height}）`)
      .toBeLessThanOrEqual(VIEWPORT.height);
  });

  test('C2 滚动内容后顶栏仍固定在顶部', async ({ page }) => {
    const before = await page.evaluate(() => document.querySelector('.topbar').getBoundingClientRect().top);
    await page.evaluate(() => { document.getElementById('views').scrollTop = 99999; });
    await page.waitForTimeout(150);
    const after = await page.evaluate(() => ({
      top: document.querySelector('.topbar').getBoundingClientRect().top,
      scrollTop: document.getElementById('views').scrollTop,
      position: getComputedStyle(document.querySelector('.topbar')).position,
    }));
    expect(after.scrollTop, '#views 应真的滚下去了（首页内容不够长？）').toBeGreaterThan(0);
    expect(after.position, '顶栏应为 sticky/fixed').toMatch(/sticky|fixed/);
    expect(Math.abs(after.top - before), `滚动后顶栏应仍固定在 top≈${before}（实测 ${after.top}）`).toBeLessThanOrEqual(2);
  });

  test('C3 切 view 时 #views.scrollTop 归零', async ({ page }) => {
    await page.evaluate(() => { document.getElementById('views').scrollTop = 99999; });
    const scrolled = await page.evaluate(() => document.getElementById('views').scrollTop);
    expect(scrolled, '首页内容应足够长以产生滚动（v2.1 首页信息量：hero + 时间线 + CTA + chips）').toBeGreaterThan(0);
    await go(page, 'view-products');
    const top = await page.evaluate(() => document.getElementById('views').scrollTop);
    expect(top, '切 view 后滚动位置应归零（app.js setActive 里 views.scrollTop = 0）').toBe(0);
  });
});

// ============================================================================
// D. Composer 交互（§70 / §11.3）
// ============================================================================
test.describe('D · Composer 交互', () => {
  test.beforeEach(async ({ page }) => { await openHome(page); await waitHomeMounted(page); });

  test('D1 有字显示发送、收起图片钮；清空反过来', async ({ page }) => {
    const send = page.locator('#composerSend');
    const img = page.locator('#composerImage');
    await expect(send, '初始（空输入）应看不到发送钮').toBeHidden();
    await expect(img, '初始（空输入）应看得到图片钮').toBeVisible();

    await page.fill('#composerInput', '三千左右的布艺沙发');
    await expect(send, '输入文字后应出现发送钮（chat-composer.js syncSendVisibility）').toBeVisible();
    await expect(img, '输入文字后应收起图片钮，避免误触发图').toBeHidden();

    await page.fill('#composerInput', '');
    await expect(send, '清空后发送钮应重新收起').toBeHidden();
    await expect(img, '清空后图片钮应重新出现').toBeVisible();
  });

  test('D2 点发送：用户消息立刻上屏、输入框清空、无页面报错', async ({ page }) => {
    test.slow();
    const errors = [];
    page.on('pageerror', (e) => errors.push(String(e)));

    const ask = '帮我找个三千左右的布艺沙发';
    await page.fill('#composerInput', ask);
    await page.click('#composerSend');

    const userMsg = page.locator('.ax-msg--user', { hasText: ask });
    await expect(userMsg, `发送后时间线应立即出现用户消息「${ask}」（view-home 监听 ctx.on('chat:message')）`).toHaveCount(1);
    const inputValue = await page.inputValue('#composerInput');
    expect(inputValue, '发送后输入框应被清空').toBe('');
    await page.waitForTimeout(500);
    expect(errors, `页面报错：${errors.join(' | ')}`).toEqual([]);
  });

  test('D3 发送后阿杏必须有回音：回复/兜底消息至少一种，缺 key 不算失败', async ({ page }) => {
    test.slow();
    const before = await page.locator('#view-home .ax-msg--ai').count();
    await page.fill('#composerInput', '客厅三米五，摆得下转角沙发吗？');
    await page.click('#composerSend');

    // (a) AI 回复条数增加，或 (b) 弹 toast 并追加兜底话术——两种都算「没有问了没答的空洞」
    // 有真 ARK_API_KEY 时走真实豆包，45s 是宽容上限；没有 key 时后端是假模型，秒回。
    const outcome = await page.waitForFunction((n) => {
      const ai = document.querySelectorAll('#view-home .ax-msg--ai').length;
      const toast = document.getElementById('toast');
      const toastShown = Boolean(toast && toast.classList.contains('show') && (toast.textContent || '').trim());
      return (ai > n || toastShown) ? { ai, toastShown } : null;
    }, before, { timeout: 45000 }).then((h) => h.jsonValue()).catch(() => null);

    expect(outcome, '30s 内既没有阿杏回复、也没有 toast+兜底消息：用户会看到「问了没人答」的空洞')
      .not.toBeNull();
    const aiNow = await page.locator('#view-home .ax-msg--ai').count();
    const hasFallback = /走神|没听清|再说一遍/.test(await page.evaluate(() => document.getElementById('view-home').textContent || ''));
    expect(aiNow > before || hasFallback, '要么多一条 AI 消息，要么有阿杏的兜底话术，时间线不能出现空洞').toBe(true);
  });
});

// ============================================================================
// E. 降级路径（§55 失败降级 / §74 WebGL 不可用仍可继续购物）
// ============================================================================
test.describe('E · 降级路径（§55 / §74）', () => {
  test('E1 示例客厅图 404 时不留破图，首页其他功能全部仍可点', async ({ page }) => {
    test.slow();
    await page.route('**/default-room*.jpg', (r) => r.abort());
    await openHome(page);
    await waitHomeMounted(page);
    await page.waitForTimeout(800);

    await expect(page.locator('.ax-ucard'), '示例图挂了也要保留上传客厅照卡').toHaveCount(1);
    const cardText = (await page.locator('.ax-ucard').innerText()).replace(/\s+/g, '');
    expect(cardText, '上传卡仍应有可读文字（不能只剩一张破图）').toContain('上传客厅照片');

    // 等图片错误事件都发完，再查有没有「裸奔」的破图
    await page.waitForFunction(() => {
      const imgs = Array.from(document.querySelectorAll('#view-home img'));
      return imgs.length > 0 && imgs.every((i) => i.complete);
    }, null, { timeout: 6000 }).catch(() => { /* 查不到就让下面的断言去报 */ });

    const broken = await page.evaluate(() => {
      const out = [];
      document.querySelectorAll('#view-home img').forEach((img) => {
        if (!img.complete || img.naturalWidth !== 0) return;
        // 破图的宿主（示例缩略图优先取 .ax-sample，其它取父元素）必须带可读文字或 alt
        const host = img.closest('.ax-sample') || img.parentElement;
        out.push({
          src: img.getAttribute('src') || '',
          alt: (img.getAttribute('alt') || '').trim(),
          hostText: (host && host.textContent || '').trim(),
        });
      });
      return out;
    });
    const naked = broken.filter((b) => !b.alt && !b.hostText);
    expect(naked, `以下是既没有文字也没有 alt 的裸破图：${JSON.stringify(naked)}。应像 ui.js 那样回退成文字说明`)
      .toEqual([]);

    // §74「无论 WebGL 是否成功，用户都必须可以继续完成购买决策」：首页主要入口必须仍可点
    // 四宫格已删，现在守的是上传卡 + 底部 Tab + chips 这三类承接入口。
    const entries = page.locator('#view-home .ax-ucard, #view-home .ax-ask__chips .chip, #tabbar .tab');
    await expect(entries.first(), '示例图挂掉后首页主要入口仍应在场').toBeVisible();
    const disabled = await entries.evaluateAll((els) => els.filter((e) => e.disabled).length);
    expect(disabled, '示例图挂掉后首页主要入口不应被禁用').toBe(0);
  });

  test('E2 3D 页：WebGL 可用出 canvas，不可用给图片兜底文案', async ({ page }) => {
    test.slow();
    await openHome(page);
    await go(page, 'view-3d');
    await page.waitForTimeout(1500);
    const stage = await page.evaluate(() => {
      const s = document.querySelector('#view-3d .stage');
      const canvas = s && s.querySelector('canvas');
      return { hasCanvas: Boolean(canvas), w: canvas ? canvas.width : 0, text: s ? s.textContent : '' };
    });
    expect(stage.hasCanvas || /看不了|到店/.test(stage.text),
      `3D 页既没有 canvas 也没有降级文案（现有文案：${JSON.stringify(stage.text.slice(0, 40))}）`).toBe(true);
    if (stage.hasCanvas) expect(stage.w, 'canvas 宽度应 > 0').toBeGreaterThan(0);
  });
});

// ============================================================================
// F. 老人友好（项目铁律：爸妈能直接用的界面）
// ============================================================================
test.describe('F · 老人友好（≥44px 可点高度 + 无障碍标签）', () => {
  test.beforeEach(async ({ page }) => { await openHome(page); await waitHomeMounted(page); });

  test('F1 可点元素高度 ≥ 44px（Apple HIG 最小可点区域）', async ({ page }) => {
    const groups = await page.evaluate(() => {
      const sels = ['.ax-ucard', '#view-home .chip', '.tab'];
      const out = [];
      sels.forEach((s) => {
        document.querySelectorAll(s).forEach((el, i) => {
          const r = el.getBoundingClientRect();
          out.push({ sel: s, i, h: Math.round(r.height * 10) / 10, text: (el.textContent || '').trim().slice(0, 10) });
        });
      });
      return out;
    });
    expect(groups.length, '一个都没量到：.ax-ucard / #view-home .chip / .tab 应至少各有一个').toBeGreaterThan(0);
    const tooSmall = groups.filter((g) => g.h < 44);
    expect(tooSmall, `以下可点元素高度不足 44px（老人手指粗）：${JSON.stringify(tooSmall)}`).toEqual([]);
  });

  test('F2 输入框与 Composer 按钮都有无障碍标签', async ({ page }) => {
    const input = page.locator('#composerInput');
    const labelled = await input.evaluate((el) =>
      Boolean((el.getAttribute('aria-label') || '').trim() || (el.labels && el.labels.length)));
    expect(labelled, '#composerInput 应有 aria-label 或关联 label（读屏软件要用）').toBe(true);

    for (const id of ['composerVoice', 'composerImage', 'composerPlus', 'composerSend']) {
      const label = await page.evaluate((i) => (document.getElementById(i).getAttribute('aria-label') || '').trim(), id);
      expect(label, `#${id} 应有 aria-label（index.html 契约里已定义）`).not.toBe('');
    }
  });
});

// ============================================================================
// G. 首屏不排队等 API（生产回归守门员）
// ============================================================================
test.describe('G · 首屏不阻塞', () => {
  test('G1 两个 API 被拖慢时，上传卡 / chips 仍与 hero 同帧出现', async ({ page }) => {
    test.slow();
    // 复现生产的真实情形：/api/categories + /api/products 慢几秒。
    // 上传卡要等这两个请求填图，但 chips 不依赖任何数据——
    // 曾经 await 上传卡，把这一块一起堵到首屏外，生产首屏缺一两秒。
    const DELAY = 4000;
    for (const path of ['**/api/categories', '**/api/products']) {
      await page.route(path, async (route) => {
        await new Promise((r) => setTimeout(r, DELAY));
        await route.continue();
      });
    }
    await openHome(page);
    // hero 一出现就抓快照：这一刻后面的块必须已经在场
    await page.waitForSelector('#view-home.active .ax-hero', { timeout: 15000 });
    const paint = await page.evaluate(() => ({
      ucard: document.querySelectorAll('#view-home .ax-ucard').length,
      ucardTitle: (document.querySelector('.ax-ucard__title') || {}).textContent || '',
      chips: document.querySelectorAll('#view-home .ax-ask__chips .chip').length,
      callBtn: document.querySelectorAll('.topbar__call[href^="tel:"]').length,
    }));
    expect(paint.ucard, '上传客厅照卡（第一 CTA）必须与 hero 同帧，不等 API').toBe(1);
    expect(paint.ucardTitle).toContain('上传客厅照片');
    expect(paint.chips, '「你可以这样问」chips 不依赖任何数据，应立即渲染').toBeGreaterThanOrEqual(3);
    // 「打给店里」按 §6 R6 只留在右上角极小字，首页正文不再重复一遍（两个都在会显得多余）
    expect(paint.callBtn, '右上角「打给店里」应立即渲染（静态 HTML，不等 API）').toBe(1);
  });

  test('G2 上传卡立即可点：API 还没回来时点它能打开上传', async ({ page }) => {
    test.slow();
    await page.route('**/api/categories', async (route) => {
      await new Promise((r) => setTimeout(r, 6000));
      await route.continue();
    });
    await openHome(page);
    await page.waitForSelector('#view-home.active .ax-ucard', { timeout: 15000 });
    // API 仍在飞的窗口内点击（不等 fill 回来）。
    // §2-4 起这张卡住进 axingCard 的头像卡里，标题行改由 axingCard 画，
    // 可点元素是外层 .card[role=button]；点 .ax-ucard 靠事件冒泡同样命中。
    await page.locator('#view-home .ax-ucard').click({ timeout: 5000 });
    // 阿杏交互规范 §1-2：上传不再是独立全屏页，改从底部浮窗进。
    // 断言浮窗进入 is-open 态，且首页仍在场（上传不该把人带离对话流）。
    await page.waitForFunction(() => document.getElementById('sheetRoot')?.classList.contains('is-open'), null, { timeout: 10000 });
    await expect(page.locator('#sheetRoot.is-open')).toHaveCount(1);
    await expect(page.locator('#view-home.active')).toHaveCount(1);
  });

  test('G3 示例缩略图探测后才建格：不出现先渲染再换 src 的破图瞬态', async ({ page }) => {
    test.slow();
    await openHome(page);
    await waitHomeMounted(page);
    // 等 fill() 定局（bed 的 defaultRoom 是必然 404 的数据债，要靠探测绕开）
    await page.waitForFunction(() => {
      const w = document.querySelector('.ax-samples');
      return w && (w.hidden || document.querySelector('.ax-sample img'));
    }, null, { timeout: 15000 });
    await page.waitForTimeout(500);
    const samples = await page.evaluate(() => Array.from(document.querySelectorAll('.ax-sample')).map((b) => {
      const img = b.querySelector('img');
      return { src: (img && img.getAttribute('src')) || '', broken: img ? img.naturalWidth === 0 : true };
    }));
    for (const s of samples) {
      expect(s.broken, `示例缩略图不应是破图：${s.src}`).toBe(false);
      expect(s.src, '示例缩略图必须有 src').not.toBe('');
      expect(s.src, '示例缩略图不应指向必然 404 的 default-room-bed.jpg').not.toContain('default-room-bed.jpg');
    }
  });
});
