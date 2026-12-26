// view-home.js — 首页「聊天优先」单屏（兼容 /axing 视觉与全部测试 + /s/:slug 多租户动态 IP 与 0 秒样板间预体验）
// 结构：hero → 上传客厅照卡（含 0 秒样板间直达）→ 上次试摆 → 你可以这样问 → 聊天时间线（最底）

import { MODEL_ROOMS, fileFromUrl } from './sheet-upload.js';

const GREETING = '你好呀！我是阿杏～\n你可以上传一张你家的客厅照片，我会帮你把喜欢的家具搬进你家看看哦！';

const DEFAULT_ASKS = [
  '现代简约沙发', '三千左右的沙发', '北欧风格', '小户型沙发',
  '奶油风的床有推荐吗', '客厅三米五，转角沙发放得下吗',
  '家有小孩和猫，什么面料好打理', '一千五左右的电视柜',
  '布艺和真皮哪个更耐猫抓', '两人座还是三人座适合我家',
  '茶几和沙发怎么搭配', '实木家具会不会太老气',
];
const ASK_BATCH = 4;
const ROOM_FALLBACK = '/images/default-room.jpg';

function roomImg(ctx, url, alt, fallbackText) {
  const { el } = ctx.ui;
  const img = el('img', { src: url || ROOM_FALLBACK, alt, loading: 'lazy' });
  img.addEventListener('error', () => {
    if (img.getAttribute('src') !== ROOM_FALLBACK) {
      img.src = ROOM_FALLBACK;
      return;
    }
    img.replaceWith(el('div.ax-samples__label', {
      text: fallbackText,
      style: 'display:flex;align-items:center;justify-content:center;height:100%;padding:6px;text-align:center;',
    }));
  });
  return img;
}

function probeImage(url) {
  return new Promise((resolve) => {
    if (!url) return resolve(false);
    const im = new Image();
    im.onload = () => resolve(true);
    im.onerror = () => resolve(false);
    im.src = url;
  });
}

/** 上传客厅照卡（首页第一 CTA + 0 秒闪电样板客厅直达试摆） */
function uploadCard(ctx, openUpload) {
  const { el, icon } = ctx.ui;
  const brand = ctx.brand || ctx.ui.getBrandConfig();
  const avName = (brand && brand.avatar && brand.avatar.name) || '阿杏';

  const mainImg = roomImg(ctx, ROOM_FALLBACK, '示例客厅', '示例客厅');
  const main = el('figure.ax-ucard__main', {}, [
    mainImg,
    el('figcaption', { text: '示例客厅' }),
  ]);

  const grid = el('div.ax-samples__grid');
  const samples = el('div.ax-samples', { hidden: true }, [
    el('div.ax-samples__label', { text: '或者试试示例客厅' }),
    grid,
  ]);

  // 0 秒闪电样板间预览（3 套常见中国户型，一键绑定进试摆；严禁 raw emoji，用 #i-spark SVG）
  const quickRoomsList = el('div.ax-quick-rooms__list', {}, MODEL_ROOMS.map((m) => el('button.ax-quick-room', {
    type: 'button',
    'aria-label': `3 秒试用${m.name}样板客厅`,
    onclick: async (e) => {
      e.stopPropagation();
      try {
        ctx.roomFile = await fileFromUrl(m.url, `${m.id}.jpg`).catch(() => null);
      } catch { /* ignore */ }
      ctx.setState({ roomUrl: m.url, roomName: `样板客厅 · ${m.name}` });
      ctx.toast(`已选样板客厅：${m.name}`);
      ctx.go('view-tryon');
    },
  }, [el('span', { text: m.name })])));

  const quickRooms = el('div.ax-quick-rooms', {}, [
    el('div.ax-quick-rooms__title', {}, [
      icon('spark'),
      el('span', { text: '没照片？3 秒看样板客厅试摆' }),
    ]),
    quickRoomsList,
  ]);

  const chev = icon('chev');
  chev.style.cssText = 'width:20px;height:20px;display:block;';
  const inner = el('div.ax-ucard__inner', {}, [
    el('div.ax-ucard__body', {}, [main, samples]),
    el('div.ax-ucard__hint', { text: '尽量拍到完整的墙面、地面和主要空间，试摆效果会更准确。' }),
    quickRooms,
  ]);

  const fill = async () => {
    let cats = [];
    let products = [];
    try {
      const [catData, prodData] = await Promise.all([
        ctx.api.categories(),
        ctx.api.products().catch(() => []),
      ]);
      const list = (catData && catData.categories) || (Array.isArray(catData) ? catData : []);
      products = (prodData && prodData.products) || (Array.isArray(prodData) ? prodData : []);
      cats = list.filter((c) => c && c.enabled !== false).slice(0, 4);
    } catch { /* 接口挂就维持兜底图 */ }

    const chainOf = (c) => {
      const hit = products.find((p) => p && (p.category === c.id || p.categoryId === c.id) && (p.image || p.coverImage));
      return [c && c.defaultRoom, hit && (hit.image || hit.coverImage), ROOM_FALLBACK].filter(Boolean);
    };
    const pickFirstOk = async (chain) => {
      for (const u of chain) if (await probeImage(u)) return u;
      return null;
    };

    const finalMain = (await pickFirstOk(cats.length ? chainOf(cats[0]) : [ROOM_FALLBACK])) || ROOM_FALLBACK;
    if (mainImg.getAttribute('src') !== finalMain) mainImg.src = finalMain;

    const found = await Promise.all(cats.slice(1, 4).map(async (c) => ({
      c,
      url: await pickFirstOk(chainOf(c)),
    })));
    const btns = found
      .filter((x) => x.url && x.url !== finalMain)
      .map(({ c, url }) => el('button.ax-sample', {
        type: 'button',
        'aria-label': `用${c.room || ''}示例：${c.name || c.id}`,
        onclick: (e) => {
          e.stopPropagation();
          ctx.setState({ sampleRoom: url, sampleCategoryId: c.id });
          openUpload();
        },
      }, [roomImg(ctx, url, c.name || c.id, c.name || c.id)]));
    grid.replaceChildren(...btns);
    samples.hidden = btns.length === 0;
  };

  const descCopy = ctx.isMultiTenant
    ? `让${avName}提前把喜欢的家具为您搬回家`
    : '让阿杏提前把喜欢的家具为您搬回家～';

  const card = ctx.ui.axingCard({
    icon: 'camera',
    tone: 'apricot',
    title: '上传客厅照片',
    desc: descCopy,
    trailing: el('div.ax-ucard__go', {}, [chev]),
    body: [inner],
    onClick: () => openUpload(),
  });
  card.classList.add('ax-ucard');
  const titleEl = card.querySelector('.ax-card-ava__title');
  if (titleEl) titleEl.classList.add('ax-ucard__title');

  const updateBrand = (nextBrand) => {
    const name = (nextBrand && nextBrand.avatar && nextBrand.avatar.name) || '阿杏';
    const descEl = card.querySelector('.ax-card-ava__desc');
    if (descEl && nextBrand && nextBrand.isMultiTenant) {
      descEl.textContent = `让${name}提前把喜欢的家具为您搬回家`;
    }
    const avaImg = card.querySelector('.ax-avatar img');
    if (avaImg && nextBrand && nextBrand.avatar && nextBrand.avatar.avatarThumbUrl) {
      avaImg.src = nextBrand.avatar.avatarThumbUrl;
      avaImg.alt = name;
    }
  };

  return { card, fill, updateBrand };
}

/** 「你可以这样问」：支持多租户 bootstrap 自定义引导问句池 */
function askBlock(ctx) {
  const { el, icon } = ctx.ui;
  const ask = (text) => (ctx.chat ? ctx.chat.send(text) : ctx.appendChat('user', text));
  const chip = (text) => el('button.chip', { type: 'button', text, onclick: () => ask(text) });
  const chips = el('div.ax-ask__chips');
  let pool = DEFAULT_ASKS.slice();
  let idx = 0;

  const refreshPool = (brand) => {
    const custom = brand && brand.avatar && Array.isArray(brand.avatar.quickQuestions)
      ? brand.avatar.quickQuestions.filter(Boolean)
      : [];
    if (brand && brand.isMultiTenant && custom.length) {
      pool = [...new Set([...custom, ...DEFAULT_ASKS])];
    } else {
      pool = DEFAULT_ASKS.slice();
    }
    idx = 0;
    paint();
  };

  const paint = () => {
    chips.replaceChildren(...pool.slice(idx, idx + ASK_BATCH).map(chip));
  };
  refreshPool(ctx.brand);

  const more = el('button.ax-ask__more', { type: 'button', style: 'min-height:44px;' }, [
    icon('refresh'),
    el('span', { text: '换一换' }),
  ]);
  more.addEventListener('click', () => {
    idx = (idx + ASK_BATCH) % pool.length;
    paint();
  });

  const node = el('div.ax-ask--bottom', {}, [
    el('div.ax-ask__head', {}, [el('div.ax-ask__title', { text: '你可以这样问：' }), more]),
    chips,
  ]);
  return { node, refreshPool };
}

function lastTryonCard(ctx, url) {
  const { el } = ctx.ui;
  const hint = el('div.tiny.muted', { text: '点一下看大图' });
  const img = el('img', {
    src: url,
    alt: '上次 AI 试摆结果',
    style: 'display:block;width:100%;height:132px;object-fit:cover;transition:height .3s;cursor:pointer;',
  });
  let big = false;
  img.addEventListener('click', () => {
    big = !big;
    img.style.height = big ? 'auto' : '132px';
    hint.textContent = big ? '再点一下收起' : '点一下看大图';
  });
  return ctx.ui.axingCard({
    title: '上次的试摆结果',
    body: [hint, img],
  });
}

function buildHero(ctx) {
  const { el, axingHero } = ctx.ui;
  const brand = ctx.brand || ctx.ui.getBrandConfig();
  const av = (brand && brand.avatar) || {};
  const name = av.name || '阿杏';
  const isTenant = Boolean(brand && brand.isMultiTenant);
  const sub = av.roleTitle || '银杏家具 · AI 家居导购助手';
  const intro = av.introText || '我是提前把家具搬到你家的 AI 助手。把家具先搬进你家看看，再决定要不要。';
  const titleKids = av.deCuteMode
    ? ['您好，我是', el('em', { text: name })]
    : ['你好，我是', el('em', { text: name }), isTenant ? '' : '～'];

  return el('div.ax-hero', {}, [
    axingHero('welcome'),
    el('div.ax-hero__text', {}, [
      el('h1.ax-hero__title', {}, titleKids),
      el('div.ax-hero__sub', { text: sub }),
      el('p.ax-hero__intro', { text: intro }),
    ]),
  ]);
}

export async function mount(root, ctx) {
  const { el } = ctx.ui;
  const cleanups = [];
  const addCleanup = (fn) => cleanups.push(fn);

  const goView = (id) => {
    try { history.replaceState(null, '', `#${id}`); } catch { /* ignore */ }
    ctx.go(id);
  };

  const stack = el('div.stack');
  root.appendChild(stack);

  // ---------- hero：品牌 IP 半身立绘 + 问候 ----------
  const heroWrap = el('div', {}, [buildHero(ctx)]);
  stack.appendChild(heroWrap);

  // 首次访问 vs 回访引导（visit 标记由 app.js 按租户写入 localStorage）
  const visit = ctx.visit || {};
  if (visit.firstVisit) {
    stack.appendChild(el('div', {
      id: 'ax-first-visit-hint',
      class: 'card',
      'data-visit': 'first',
      style: 'margin-top:10px;',
    }, [
      el('div.card__body.tiny.muted', {
        text: '第一次来？先拍一张客厅照，或点下面样板客厅，30 秒看看家具摆进您家的效果。',
        style: 'line-height:1.7;',
      }),
    ]));
  } else if (Number(visit.visitCount) > 1) {
    stack.appendChild(el('div', {
      id: 'ax-revisit-hint',
      class: 'card',
      'data-visit': 'revisit',
      style: 'margin-top:10px;',
    }, [
      el('div.card__body.tiny.muted', {
        text: `欢迎回来，这是您第 ${visit.visitCount} 次来访，之前的方案和试摆记录都还留着。`,
        style: 'line-height:1.7;',
      }),
    ]));
  }

  // 上次挑选一键续接卡（长期体验连续性）
  if (ctx.state && ctx.state.productName) {
    const resumeBtn = el('button', {
      type: 'button',
      id: 'ax-resume-last-btn',
      class: 'btn btn--ghost',
      style: 'min-height:44px;margin-top:6px;',
      text: `继续看「${ctx.state.productName}」`,
      onclick: () => {
        if (ctx.state.productId) {
          ctx.setState({ inspectProductId: ctx.state.productId });
          ctx.go('view-products');
        } else {
          ctx.go('view-tryon');
        }
      },
    });
    stack.appendChild(el('div', {
      id: 'ax-resume-card',
      class: 'card',
      style: 'margin-top:10px;',
    }, [
      el('div.card__body', {}, [
        el('div.tiny.muted', { text: '上次挑选记录' }),
        resumeBtn,
      ]),
    ]));
  }

  // ---------- 上传客厅照卡（第一 CTA）----------
  const openUpload = () => {
    if (typeof ctx.openUpload === 'function') ctx.openUpload();
    else goView('view-upload');
  };
  const { card: ucard, fill: fillUcard, updateBrand: updateUcardBrand } = uploadCard(ctx, openUpload);
  stack.appendChild(ucard);
  fillUcard().catch(() => {});

  // ---------- 上次试摆结果 ----------
  const tryonSlot = el('div');
  stack.appendChild(tryonSlot);
  const renderTryon = (url) => {
    tryonSlot.textContent = '';
    if (url) tryonSlot.appendChild(lastTryonCard(ctx, url));
  };
  renderTryon(ctx.state.lastTryonUrl);
  addCleanup(ctx.on('state:changed', (s) => {
    if (s.lastTryonUrl && !tryonSlot.firstChild) renderTryon(s.lastTryonUrl);
  }));

  // ---------- 你可以这样问（沉底）----------
  const asks = askBlock(ctx);
  stack.appendChild(asks.node);

  // ---------- 聊天时间线（必须在 stack 最末尾）----------
  const chatHost = el('div.ax-timeline');
  chatHost.id = 'chatHost';
  stack.appendChild(chatHost);

  if (ctx.chat && typeof ctx.chat.attachTimeline === 'function') {
    ctx.chat.attachTimeline(chatHost);
    addCleanup(() => ctx.chat.detachTimeline());
  } else {
    chatHost.appendChild(ctx.ui.axingSay(GREETING, { small: true }));
  }

  // 多租户 bootstrap 更新时刷新 hero、上传卡 IP 与快捷问句
  addCleanup(ctx.on('brand:updated', (brand) => {
    heroWrap.replaceChildren(buildHero(ctx));
    updateUcardBrand(brand);
    asks.refreshPool(brand);
  }));

  return () => cleanups.forEach((fn) => {
    try { fn(); } catch { /* ignore */ }
  });
}
