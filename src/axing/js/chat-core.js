// chat-core.js — 常驻对话中枢（支持多租户品牌 IP、高转化商品卡、异步试摆回推结果卡与家具高客单成交三卡）
//
// 兼容约定：
// - /axing 路径下保持首屏 1 条 AI 问候 + 0 条用户消息、无 emoji、聊天商品卡首键兼容既有测试；
// - /s/:slug 路径下自动跟随 bootstrap 品牌 IP，聊天商品卡主按钮为「摆进我家客厅」+「看详情」。

const TIMEOUT_MS = 20000;
const MAX_TURNS = 6;
const MAX_MSGS = MAX_TURNS * 2;
const CONTENT_MAX = 2000;
const PRODUCT_CARDS_MAX = 4;

const TOOL_HINT = {
  list_on_sale_products: '正在把店里的在售家具列一遍…',
  search_products: '正在翻店里的在售家具…',
  search_catalog: '正在检索本厂现货与热销款式…',
  get_product_detail: '正在核对材质、尺寸与工艺明细…',
  get_store_info: '正在查门店地址和电话…',
  get_store_service_info: '正在查展厅地址与售后服务…',
};

const now = () => {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}`;
};

const DEFAULT_GREETING = [
  '你好呀！我是阿杏～',
  '',
  '你可以上传一张你家的客厅照片，我会帮你把喜欢的家具搬进你家看看哦！',
].join('\n');

let mdModulePromise = null;
function loadMarkdown() {
  if (!mdModulePromise) mdModulePromise = import('./markdown.js').catch(() => null);
  return mdModulePromise;
}

let uiModulePromise = null;
const loadUi = () => {
  if (!uiModulePromise) uiModulePromise = import('./ui.js').catch(() => null);
  return uiModulePromise;
};

// ---------------------------------------------------------------- 「猜您还想问」
const GENERIC_ASK_POOL = [
  '有没有便宜点的',
  '这个怎么保养',
  '适合小户型吗',
  '能到店试坐吗',
  '尺寸能不能定制',
  '发货要多久',
  '和真皮比哪个划算',
  '放三米二的客厅够吗',
];

const TOPIC_ASK = [
  { re: /沙发/, asks: ['三人位还是两人座适合我家', '布艺和真皮哪个更耐猫抓'] },
  { re: /床/, asks: ['床架材质怎么选', '一米八的床配多大床垫'] },
  { re: /柜|电视柜/, asks: ['柜子要不要做到顶', '电视柜多长合适'] },
  { re: /桌|茶几/, asks: ['茶几选圆还是长方', '桌子多高坐着舒服'] },
  { re: /风格|北欧|现代|奶油|意式|实木/, asks: ['能寄一块皮布小样看看吗', '能不能预约视频看车间实物'] },
];

const NON_TERM = /^(商品|价格|编号|项目|详情|材质|库存|好处|要注意|适合谁|怎么保养|提示|建议|到店提示|常规尺寸|现货|推荐理由|卖点|主要卖点|结论|合计|小计|适合场景|保养方法|注意事项|门店信息|门店联系方式|联系方式|电话|地址|营业时间|微信|内容|类别|类型|名称|说明|服务|权益|优惠|活动)$/i;
const NOT_A_PRODUCT = /(试坐|推荐|提示|建议|结论|说明|注意|保养|优惠|活动|到店|来店|来电|拨打|咨询|免费|登录|网站|官网|点击|选择|看看|帮您|可以|需要|欢迎|拍打|清理|避免|别用|记得|长期|定期|实付|起售|库存|现货|尺寸|颜色|面料|日常|防污|妙招|实际|坐一坐|感受|体验|服务)/;
const IS_PRICE = /^[¥￥$]|\d/;

function usableTerm(raw, isTable) {
  const t = String(raw || '')
    .replace(/[*_`>]/g, '')
    .replace(/^[-+]\s*/, '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[：:，,。；;、!！?？]+$/, '');
  if (t.length < 2 || t.length > 16) return null;
  if (NON_TERM.test(t)) return null;
  if (IS_PRICE.test(t)) return null;
  if (t.includes('：') || t.includes(':')) return null;
  if (!isTable && NOT_A_PRODUCT.test(t)) return null;
  return t;
}

function extractTerms(reply) {
  const fromTable = [];
  const fromBold = [];
  const fromList = [];
  let inProductTable = false;

  for (const rawLine of String(reply || '').split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;

    if (line.startsWith('|')) {
      if (/^\|[\s\-:|]+\|?$/.test(line)) continue;
      const cells = line.split('|').map((c) => c.trim()).filter(Boolean);
      const head = cells.join(' ');
      if (/商品|款式|名称|货号/.test(head)) { inProductTable = true; continue; }
      if (/电话|地址|营业|联系|微信|门店/.test(head)) { inProductTable = false; continue; }
      if (!inProductTable) continue;
      const ok = usableTerm((cells[0] || '').replace(/[*`]/g, '').trim(), true);
      if (ok) fromTable.push(ok);
      continue;
    }

    inProductTable = false;
    const bullet = line.replace(/^[-*+]\s+/, '').replace(/^\d+[.、)]\s*/, '');
    if (bullet !== line) {
      const ok = usableTerm(bullet.split(/[：:，,。]/)[0], false);
      if (ok) fromList.push(ok);
    }
    for (const m of line.matchAll(/\*\*([^*]{2,16})\*\*/g)) {
      const ok = usableTerm(m[1], false);
      if (ok) fromBold.push(ok);
    }
  }
  if (fromTable.length) return [...new Set(fromTable)];
  return [...new Set([...fromBold, ...fromList])];
}

function askAround(term, used) {
  const variants = [`「${term}」多少钱`, `看看${term}的细节`, `${term}适合小户型吗`, `${term}怎么保养`];
  return variants.find((q) => !used.has(q)) || null;
}

// ---------------------------------------------------------------- 家具高客单成交三卡（对话流 & 试摆页复用）
const FALLBACK_FABRICS = [
  { code: 'A', name: 'A级纳米防猫抓科技布', surchargeRatio: 0, extraPer10cmFen: 28000, colors: ['月光米白', '云雾浅灰', '燕麦奶咖', '雾霾蓝'] },
  { code: 'B', name: 'B级高克重雪尼尔提花', surchargeRatio: 0.15, extraPer10cmFen: 35000, colors: ['奶油杏', '暖岩灰', '苔藓绿', '落日焦糖'] },
  { code: 'C', name: 'C级超纤生态纳帕皮', surchargeRatio: 0.30, extraPer10cmFen: 42000, colors: ['大象灰', '意式棕', '暖砂白', '雾蓝灰'] },
  { code: 'D', name: 'D级意大利进口头层纳帕牛皮', surchargeRatio: 0.55, extraPer10cmFen: 58000, colors: ['意式焦糖', '深邃炭咖', '象牙白', '复古马鞍棕'] },
];

const EXTRA_SWATCH_SAMPLES = [
  'A级纳米防猫抓科技布（米白/浅灰）',
  'B级高克重雪尼尔提花（奶油杏）',
  'C级超纤生态纳帕皮（大象灰）',
  'D级意大利头层牛皮（意式焦糖）',
  '北美 FAS 级黑胡桃原木色板',
  '温润樱桃木 / 白蜡木清漆色块',
];

function getPalette(ctx) {
  const fp = ctx.brand && Array.isArray(ctx.brand.fabricPalette) && ctx.brand.fabricPalette.length
    ? ctx.brand.fabricPalette
    : FALLBACK_FABRICS;
  return fp;
}

function normalizeCardType(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  return s.startsWith('card.') ? s.slice(5) : s;
}

/** 识别当前商品品类（sofa / bed / table / cabinet），用于选配防呆确认单自适应 */
function resolveSpecCategory(ctx, opts = {}) {
  const raw = String(
    opts.productCategory
    || opts.category
    || opts.categoryId
    || opts.category_id
    || (ctx.state && ctx.state.productCategory)
    || '',
  ).trim().toLowerCase();
  if (['bed', 'table', 'cabinet', 'sofa'].includes(raw)) return raw;
  if (/bed|床/.test(raw)) return 'bed';
  if (/table|桌|茶几/.test(raw)) return 'table';
  if (/cabinet|柜/.test(raw)) return 'cabinet';
  if (/sofa|沙发/.test(raw)) return 'sofa';
  const name = String(opts.productName || (ctx.state && ctx.state.productName) || '');
  if (/(双人床|软床|大床|实木床|悬浮床|床架|排骨架|床)/.test(name) && !/沙发床/.test(name)) return 'bed';
  if (/(餐桌|茶几|圆桌|岩板桌|实木桌|书桌|长桌|桌子|桌)/.test(name)) return 'table';
  if (/(电视柜|餐边柜|衣柜|鞋柜|斗柜|边柜|书柜|柜)/.test(name)) return 'cabinet';
  return 'sofa';
}

/** 构造防呆俯视方向 SVG（明确标注人站正对面看左贵妃/右贵妃/直排） */
function buildOrientationSvg(side) {
  const isLeft = side === 'left';
  const isRight = side === 'right';
  const leftFill = isLeft ? 'var(--c-apricot-ink,#C9712B)' : '#D9D4CD';
  const rightFill = isRight ? 'var(--c-apricot-ink,#C9712B)' : '#D9D4CD';
  const midFill = side === 'none' ? 'var(--c-apricot-ink,#C9712B)' : '#E5E0D8';
  const leftH = isLeft ? 104 : 58;
  const rightH = isRight ? 104 : 58;
  const svgNS = 'http://www.w3.org/2000/svg';
  const wrap = document.createElement('div');
  wrap.innerHTML = `<svg xmlns="${svgNS}" viewBox="0 0 280 176" role="img" aria-label="俯视方向防呆图">
    <rect x="20" y="14" width="240" height="16" rx="6" fill="#BDB7AE"/>
    <text x="140" y="25" text-anchor="middle" font-size="9" fill="#FFFFFF">沙发靠背（靠墙侧）</text>
    <rect x="20" y="34" width="76" height="${leftH}" rx="8" fill="${leftFill}" stroke="#FFFFFF" stroke-width="2"/>
    <rect x="98" y="34" width="84" height="58" rx="8" fill="${midFill}" stroke="#FFFFFF" stroke-width="2"/>
    <rect x="184" y="34" width="76" height="${rightH}" rx="8" fill="${rightFill}" stroke="#FFFFFF" stroke-width="2"/>
    <text x="58" y="${isLeft ? 90 : 66}" text-anchor="middle" font-size="11" font-weight="600" fill="${isLeft ? '#FFFFFF' : '#55514C'}">${isLeft ? '左贵妃' : '左侧位'}</text>
    <text x="140" y="66" text-anchor="middle" font-size="11" font-weight="600" fill="${side === 'none' ? '#FFFFFF' : '#55514C'}">${side === 'none' ? '直排座' : '中间座'}</text>
    <text x="222" y="${isRight ? 90 : 66}" text-anchor="middle" font-size="11" font-weight="600" fill="${isRight ? '#FFFFFF' : '#55514C'}">${isRight ? '右贵妃' : '右侧位'}</text>
    <path d="M140 144 L134 152 L146 152 Z" fill="var(--c-apricot-ink,#C9712B)"/>
    <circle cx="140" cy="161" r="7" fill="#2C2C2C"/>
    <text x="140" y="174" text-anchor="middle" font-size="10" fill="#2C2C2C" font-weight="600">您站在这里正面对沙发看（左手=左贵妃 / 右手=右贵妃）</text>
  </svg>`;
  return wrap.firstElementChild;
}

/**
 * 渲染三大高客单成交业务卡：
 * - swatch_sample      实物皮布/木色小样申领卡
 * - factory_live_walk  预约老板娘/导购视频看车间实物卡
 * - spec_confirm_sheet 防呆可视化选配确认单（含俯视防呆 SVG + 实时算价 + Canvas 防伪长图）
 */
export function buildConversionCard(cardType, ctx, opts = {}) {
  const { el, icon, parsePrice } = ctx.ui;
  const api = (ctx.api && ctx.api.api) || ctx.api;
  const productName = opts.productName || ctx.state.productName || '意向定制家具';
  const productId = opts.productId || ctx.state.productId || '';

  // 1) 实物皮布/木色小样申领卡
  if (cardType === 'swatch_sample' || cardType === 'card.swatch_sample') {
    const palette = getPalette(ctx);
    const swatchPool = palette.length
      ? [...palette.map((f) => `${f.name}（${(f.colors || []).slice(0, 2).join('/') || '热门色'}）`), '实木木纹色板']
      : EXTRA_SWATCH_SAMPLES;
    const selected = new Set([swatchPool[0]]);

    const chipRow = el('div.chip-row');
    const paintChips = () => {
      chipRow.replaceChildren(...swatchPool.map((label) => {
        const active = selected.has(label);
        const btn = el('button.chip', {
          type: 'button',
          text: label,
          style: 'min-height:40px;',
          onclick: () => {
            if (selected.has(label)) selected.delete(label);
            else if (selected.size >= 4) { ctx.toast('一次最多申领 4 块实物小样'); return; }
            else selected.add(label);
            paintChips();
          },
        });
        if (active) btn.classList.add('active');
        return btn;
      }));
    };
    paintChips();

    const nameInput = el('input', { type: 'text', placeholder: '怎么称呼您', maxlength: '20' });
    const phoneInput = el('input', { type: 'tel', placeholder: '11 位手机号', maxlength: '11', inputmode: 'numeric', value: ctx.state.phone || '' });
    const addrInput = el('input', { type: 'text', placeholder: '省市区 + 详细收件地址（顺丰寄样）', maxlength: '120' });
    const submitBtn = el('button.btn.btn--apricot.btn--lg.btn--block', { type: 'button' }, [icon('swatch'), '申领实物小样']);
    const bodyWrap = el('div.stack.stack--sm');

    submitBtn.addEventListener('click', async () => {
      const swatches = Array.from(selected);
      const name = nameInput.value.trim();
      const phone = phoneInput.value.trim();
      const address = addrInput.value.trim();
      if (!swatches.length) { ctx.toast('请至少选 1 块想看的材质小样'); return; }
      if (!name) { ctx.toast('请填写您的称呼'); nameInput.focus(); return; }
      if (!/^1[3-9]\d{9}$/.test(phone)) { ctx.toast('请填写 11 位手机号'); phoneInput.focus(); return; }
      if (address.length < 5) { ctx.toast('请填写详细收件地址'); addrInput.focus(); return; }

      submitBtn.disabled = true;
      submitBtn.textContent = '正在登记寄样…';
      try {
        const res = await api.createLead({
          leadType: 'swatch_sample',
          customerName: name,
          customerPhone: phone,
          address,
          intentItems: productId ? [{ productId, name: productName }] : [],
          payload: { swatches, productName },
          note: `申领材质小样：${swatches.join('、')}`,
        });
        ctx.setState({ phone, isLeadUnlocked: true });
        if (ctx.emit) ctx.emit('lead:created', res);
        const leadId = (res && (res.id || (res.lead && res.lead.id) || (res.appointment && res.appointment.id)))
          || `SW-${Date.now().toString().slice(-6)}`;
        bodyWrap.replaceChildren(el('div.ax-receipt', {}, [
          el('div.ax-receipt__code', { text: `小样申领回执 · 编号 ${leadId}` }),
          el('div', { text: `已登记寄送 ${swatches.length} 块实物小样：${swatches.join('、')}`, style: 'font-size:12.5px;line-height:1.6;' }),
          el('div.tiny.muted', { text: `收件人：${name}（${phone}）· ${address}` }),
          el('div.tiny.muted', { text: '小样贴有专属色号标，收到后请在客厅自然光下比对。' }),
        ]));
        ctx.toast('小样申领已登记');
      } catch (err) {
        ctx.toast(ctx.humanError(err));
        submitBtn.disabled = false;
        submitBtn.textContent = '申领实物小样';
      }
    });

    bodyWrap.append(
      el('div.tiny.muted', { text: '最多勾选 4 块试摆同款皮布/木色小样，回家对自然光最放心：' }),
      chipRow,
      el('div.field', { style: 'margin-bottom:4px;' }, [el('span', { text: '称呼' }), nameInput]),
      el('div.field', { style: 'margin-bottom:4px;' }, [el('span', { text: '手机号' }), phoneInput]),
      el('div.field', { style: 'margin-bottom:6px;' }, [el('span', { text: '收件地址' }), addrInput]),
      submitBtn,
    );

    return el('div.ax-biz-card', { 'data-card-type': 'swatch_sample' }, [
      el('div.ax-biz-card__head', {}, [
        el('div.ax-biz-card__ico', {}, [icon('swatch')]),
        el('div.grow', {}, [
          el('div.ax-biz-card__title', { text: '实物皮布 / 木色小样申领' }),
          el('div.ax-biz-card__sub', { text: `意向款式：${productName} · 在家对自然光零色差` }),
        ]),
      ]),
      bodyWrap,
    ]);
  }

  // 2) 预约老板娘/导购视频看车间实物卡
  if (cardType === 'factory_live_walk' || cardType === 'card.factory_live_walk') {
    const CHECKS = [
      '按压座包看海绵/羽绒真实回弹',
      '掀开沙发底布看实木承重内架',
      '推到窗边自然光下看皮布真实色差',
      '卷尺实测坐深、靠背与扶手高度',
    ];
    const TIMES = ['今天 15:00', '今天 19:30', '明天上午 10:30', '明天下午 15:00'];
    const pickedChecks = new Set([CHECKS[0], CHECKS[1]]);
    let pickedSlot = TIMES[0];

    const checkWrap = el('div.ax-biz-checks', {}, CHECKS.map((txt) => {
      const cb = el('input', { type: 'checkbox' });
      cb.checked = pickedChecks.has(txt);
      cb.addEventListener('change', () => {
        if (cb.checked) pickedChecks.add(txt);
        else pickedChecks.delete(txt);
      });
      return el('label.ax-biz-check', {}, [cb, el('span', { text: txt })]);
    }));

    const timeRow = el('div.chip-row');
    const paintTimes = () => {
      timeRow.replaceChildren(...TIMES.map((t) => {
        const b = el('button.chip', {
          type: 'button',
          text: t,
          style: 'min-height:40px;',
          onclick: () => { pickedSlot = t; paintTimes(); },
        });
        if (pickedSlot === t) b.classList.add('active');
        return b;
      }));
    };
    paintTimes();

    const nameInput = el('input', { type: 'text', placeholder: '怎么称呼您', maxlength: '20' });
    const phoneInput = el('input', { type: 'tel', placeholder: '11 位手机号（用于发视频连线通知）', maxlength: '11', inputmode: 'numeric', value: ctx.state.phone || '' });
    const submitBtn = el('button.btn.btn--apricot.btn--lg.btn--block', { type: 'button' }, [icon('video'), '预约 1 对 1 视频看实物']);
    const bodyWrap = el('div.stack.stack--sm');

    submitBtn.addEventListener('click', async () => {
      const name = nameInput.value.trim();
      const phone = phoneInput.value.trim();
      const details = Array.from(pickedChecks);
      if (!name) { ctx.toast('请填写您的称呼'); nameInput.focus(); return; }
      if (!/^1[3-9]\d{9}$/.test(phone)) { ctx.toast('请填写 11 位手机号'); phoneInput.focus(); return; }

      submitBtn.disabled = true;
      submitBtn.textContent = '正在预约视频验货…';
      try {
        const res = await api.createLead({
          leadType: 'live_walk',
          customerName: name,
          customerPhone: phone,
          visitDate: new Date().toISOString().slice(0, 10),
          visitSlot: pickedSlot,
          intentItems: productId ? [{ productId, name: productName }] : [],
          payload: { inspectPoints: details, productName, roomUrl: ctx.state.roomUrl || '', tryonUrl: ctx.state.lastTryonUrl || '' },
          note: `视频看车间(${pickedSlot})：${details.join('；')}`,
        });
        ctx.setState({ phone, isLeadUnlocked: true });
        if (ctx.emit) ctx.emit('lead:created', res);
        const leadId = (res && (res.id || (res.lead && res.lead.id) || (res.appointment && res.appointment.id)))
          || `LW-${Date.now().toString().slice(-6)}`;
        bodyWrap.replaceChildren(el('div.ax-receipt', {}, [
          el('div.ax-receipt__code', { text: `视频看厂预约成功 · 编号 ${leadId}` }),
          el('div', { text: `连线时段：${pickedSlot} · 已同步您的试摆图与重点验货清单`, style: 'font-size:12.5px;line-height:1.6;' }),
          el('div.tiny.muted', { text: `重点展示：${details.join(' / ') || '整件实拍验货'}` }),
          el('div.tiny.muted', { text: `顾问将通过微信/电话联系 ${phone} 接通视频。` }),
        ]));
        ctx.toast('视频看厂已预约');
      } catch (err) {
        ctx.toast(ctx.humanError(err));
        submitBtn.disabled = false;
        submitBtn.textContent = '预约 1 对 1 视频看实物';
      }
    });

    bodyWrap.append(
      el('div.ax-biz-status', { text: '展厅/车间主理人今日在线可连线' }),
      el('div.tiny.muted', { text: '勾选您视频里最想细看的工艺部位：' }),
      checkWrap,
      el('div.tiny.muted', { text: '选择方便接听视频的时段：' }),
      timeRow,
      el('div.field', { style: 'margin-bottom:4px;' }, [el('span', { text: '称呼' }), nameInput]),
      el('div.field', { style: 'margin-bottom:6px;' }, [el('span', { text: '手机号' }), phoneInput]),
      submitBtn,
    );

    return el('div.ax-biz-card', { 'data-card-type': 'factory_live_walk' }, [
      el('div.ax-biz-card__head', {}, [
        el('div.ax-biz-card__ico', {}, [icon('video')]),
        el('div.grow', {}, [
          el('div.ax-biz-card__title', { text: '预约主理人视频看车间实物' }),
          el('div.ax-biz-card__sub', { text: `直奔「${productName}」实物现货 · 眼见为实再拍板` }),
        ]),
      ]),
      bodyWrap,
    ]);
  }

  // 3) 防呆可视化选配确认单（按品类自适应：沙发俯视方向防呆 SVG；床/餐桌/柜类隐藏贵妃位俯视图，切换品类专属核对项）
  const palette = getPalette(ctx);
  const specCategory = resolveSpecCategory(ctx, opts);
  const isSofa = specCategory === 'sofa';
  const parsedBaseYuan = opts.basePriceYuan || parsePrice(opts.productPrice || ctx.state.productPrice) || 4980;
  const basePriceFen = opts.basePriceFen || ctx.state.productPriceFen || (parsedBaseYuan * 100);

  let chaiseSide = isSofa ? 'left' : 'none';
  let bedSize = '1.8m × 2.0m 常规主卧床';
  let mattressThickness = '23–26cm 舒适加厚床垫';
  let tableSize = '1.6m × 0.85m（4–6人位）';
  let chairCount = '配 6 把餐椅';
  let cabinetSize = '2.0m 宽景款';
  let cabinetConfig = '常规对开门 + 预留走线孔';

  let fabricGrade = (palette[0] && palette[0].code) || 'A';
  let colorName = (palette[0] && palette[0].colors && palette[0].colors[0]) || '燕麦米白';
  let extraCm = 0;
  let calcResult = null;
  let calcSeq = 0;

  const svgHost = el('div');
  const guardLine = el('div.ax-orient-guard');
  const sideRow = el('div.chip-row');
  const specPrimaryRow = el('div.chip-row');
  const specSecondaryRow = el('div.chip-row');
  const fabricRow = el('div.chip-row');
  const colorRow = el('div.chip-row');
  const lenRow = el('div.chip-row');
  const breakdownBox = el('div.ax-price-breakdown');

  const SIDE_OPTIONS = [
    { id: 'left', label: '左贵妃（面对左手边）' },
    { id: 'right', label: '右贵妃（面对右手边）' },
    { id: 'none', label: '直排无贵妃' },
  ];
  const BED_SIZES = ['1.5m × 2.0m 标准双人床', '1.8m × 2.0m 常规主卧床', '2.0m × 2.2m 宽景大床'];
  const MATTRESS_OPTIONS = ['18–22cm 常规弹簧/乳胶垫', '23–26cm 舒适加厚床垫', '27–30cm 酒店厚垫（需加高床屏）'];
  const TABLE_SIZES = ['1.4m × 0.8m（4人位）', '1.6m × 0.85m（4–6人位）', '1.8m × 0.9m（6–8人位）', '2.0m × 1.0m（8人位）', 'Ø1.35m 圆桌'];
  const CHAIR_OPTIONS = ['单配餐桌（不含椅）', '配 4 把餐椅', '配 6 把餐椅', '配 8 把餐椅'];
  const CABINET_SIZES = ['1.6m 紧凑款', '1.8m 常规款', '2.0m 宽景款', '2.2m–2.4m 大横厅款'];
  const CABINET_CONFIGS = ['常规对开门 + 预留走线孔', '抽屉静音滑轨 + 踢脚线避让', '悬浮壁挂（需确认承重实心墙）'];
  const LEN_OPTIONS = [-20, -10, 0, 10, 20, 30];

  function paintOrientation() {
    if (!isSofa) return;
    svgHost.replaceChildren(buildOrientationSvg(chaiseSide));
    const msg = chaiseSide === 'left'
      ? '【方向防呆确认】人站在沙发正对面、面向沙发正看：贵妃躺位在您的左侧（左手边）'
      : chaiseSide === 'right'
        ? '【方向防呆确认】人站在沙发正对面、面向沙发正看：贵妃躺位在您的右侧（右手边）'
        : '直排无贵妃位（人站沙发正对面看左右对称）';
    guardLine.textContent = msg;
    sideRow.replaceChildren(...SIDE_OPTIONS.map((s) => {
      const b = el('button.chip', {
        type: 'button',
        text: s.label,
        style: 'min-height:40px;',
        onclick: () => { chaiseSide = s.id; paintOrientation(); recalc(); },
      });
      if (chaiseSide === s.id) b.classList.add('active');
      return b;
    }));
  }

  function paintNonSofaCheck() {
    if (isSofa) return;
    if (specCategory === 'bed') {
      guardLine.textContent = `【床体尺寸与床垫厚度核对】已选 ${bedSize}，适配 ${mattressThickness}（请确认床头柜宽度与床屏净高预留充足）`;
      specPrimaryRow.replaceChildren(...BED_SIZES.map((sz) => {
        const b = el('button.chip', {
          type: 'button',
          text: sz,
          style: 'min-height:40px;',
          onclick: () => { bedSize = sz; paintNonSofaCheck(); },
        });
        if (bedSize === sz) b.classList.add('active');
        return b;
      }));
      specSecondaryRow.replaceChildren(...MATTRESS_OPTIONS.map((th) => {
        const b = el('button.chip', {
          type: 'button',
          text: th,
          style: 'min-height:40px;',
          onclick: () => { mattressThickness = th; paintNonSofaCheck(); },
        });
        if (mattressThickness === th) b.classList.add('active');
        return b;
      }));
    } else if (specCategory === 'table') {
      guardLine.textContent = `【餐桌长宽与椅数核对】桌面 ${tableSize} · ${chairCount}（建议餐桌四周预留 ≥ 75cm 拉椅通行空间）`;
      specPrimaryRow.replaceChildren(...TABLE_SIZES.map((sz) => {
        const b = el('button.chip', {
          type: 'button',
          text: sz,
          style: 'min-height:40px;',
          onclick: () => { tableSize = sz; paintNonSofaCheck(); },
        });
        if (tableSize === sz) b.classList.add('active');
        return b;
      }));
      specSecondaryRow.replaceChildren(...CHAIR_OPTIONS.map((ch) => {
        const b = el('button.chip', {
          type: 'button',
          text: ch,
          style: 'min-height:40px;',
          onclick: () => { chairCount = ch; paintNonSofaCheck(); },
        });
        if (chairCount === ch) b.classList.add('active');
        return b;
      }));
    } else {
      guardLine.textContent = `【柜体尺寸与结构核对】长度 ${cabinetSize} · ${cabinetConfig}（下单前请复核墙面插座位置与踢脚线高度）`;
      specPrimaryRow.replaceChildren(...CABINET_SIZES.map((sz) => {
        const b = el('button.chip', {
          type: 'button',
          text: sz,
          style: 'min-height:40px;',
          onclick: () => { cabinetSize = sz; paintNonSofaCheck(); },
        });
        if (cabinetSize === sz) b.classList.add('active');
        return b;
      }));
      specSecondaryRow.replaceChildren(...CABINET_CONFIGS.map((cfg) => {
        const b = el('button.chip', {
          type: 'button',
          text: cfg,
          style: 'min-height:40px;',
          onclick: () => { cabinetConfig = cfg; paintNonSofaCheck(); },
        });
        if (cabinetConfig === cfg) b.classList.add('active');
        return b;
      }));
    }
  }

  function paintColors() {
    const f = palette.find((x) => String(x.code).toUpperCase() === fabricGrade) || palette[0];
    const colors = (f && Array.isArray(f.colors) && f.colors.length)
      ? f.colors
      : ['月光米白', '云雾浅灰', '意式焦糖', '暖岩灰'];
    if (!colors.includes(colorName)) colorName = colors[0];
    colorRow.replaceChildren(...colors.map((cn) => {
      const b = el('button.chip', {
        type: 'button',
        text: cn,
        style: 'min-height:38px;',
        onclick: () => { colorName = cn; paintColors(); },
      });
      if (colorName === cn) b.classList.add('active');
      return b;
    }));
  }

  function paintFabrics() {
    fabricRow.replaceChildren(...palette.map((f) => {
      const code = String(f.code).toUpperCase();
      const label = f.surchargeRatio > 0
        ? `${code}级 ${f.name.replace(/^[A-D]级/, '')} (+${Math.round(f.surchargeRatio * 100)}%)`
        : `${code}级 ${f.name.replace(/^[A-D]级/, '')}`;
      const b = el('button.chip', {
        type: 'button',
        text: label,
        style: 'min-height:40px;',
        onclick: () => { fabricGrade = code; paintFabrics(); paintColors(); recalc(); },
      });
      if (fabricGrade === code) b.classList.add('active');
      return b;
    }));
  }

  function paintLengths() {
    lenRow.replaceChildren(...LEN_OPTIONS.map((cm) => {
      const text = cm === 0 ? '标准尺寸' : (cm > 0 ? `加长 +${cm}cm` : `缩短 ${cm}cm`);
      const b = el('button.chip', {
        type: 'button',
        text,
        style: 'min-height:38px;',
        onclick: () => { extraCm = cm; paintLengths(); recalc(); },
      });
      if (extraCm === cm) b.classList.add('active');
      return b;
    }));
  }

  async function recalc() {
    const mySeq = ++calcSeq;
    breakdownBox.replaceChildren(el('div.tiny.muted', { text: '正在按厂规实时算价…' }));
    try {
      const res = await api.priceCalc({
        productId: productId || undefined,
        basePriceFen,
        fabricGrade,
        extraCm,
        chaiseSide: isSofa ? chaiseSide : 'none',
        fabricPalette: palette,
      });
      if (mySeq !== calcSeq) return;
      calcResult = res;
      const rows = (res.breakdown || []).map((item) => el('div.ax-price-breakdown__row', {}, [
        el('span', { text: item.label }),
        el('span', { text: item.formatted }),
      ]));
      breakdownBox.replaceChildren(
        ...rows,
        el('div.ax-price-breakdown__total', {}, [
          el('span', { text: '预估定制总价' }),
          el('span', { text: res.formattedTotal || '到店核价' }),
        ]),
      );
    } catch {
      if (mySeq !== calcSeq) return;
      breakdownBox.replaceChildren(el('div.tiny.muted', { text: '价格核算暂不可用，提交后由主理人复核报价。' }));
    }
  }

  const elevatorCb = el('input', { type: 'checkbox' });
  const nameInput = el('input', { type: 'text', placeholder: '业主姓名 / 称呼', maxlength: '20' });
  const phoneInput = el('input', { type: 'tel', placeholder: '11 位手机号', maxlength: '11', inputmode: 'numeric', value: ctx.state.phone || '' });
  const submitBtn = el('button.btn.btn--apricot.btn--lg.btn--block', { type: 'button' }, [icon('check'), '锁定选配并生成防伪确认单']);
  const bodyWrap = el('div.stack.stack--sm');

  submitBtn.addEventListener('click', async () => {
    const name = nameInput.value.trim();
    const phone = phoneInput.value.trim();
    if (!elevatorCb.checked) {
      ctx.toast('请先勾选确认电梯/入户门宽 ≥ 85cm');
      return;
    }
    if (!name) { ctx.toast('请填写业主称呼'); nameInput.focus(); return; }
    if (!/^1[3-9]\d{9}$/.test(phone)) { ctx.toast('请填写 11 位手机号'); phoneInput.focus(); return; }

    submitBtn.disabled = true;
    submitBtn.textContent = '正在锁定选配确认单…';
    const fabricObj = palette.find((x) => String(x.code).toUpperCase() === fabricGrade) || palette[0];
    const specGuardText = isSofa
      ? ((calcResult && calcResult.chaiseGuardText) || guardLine.textContent)
      : guardLine.textContent;
    const categoryNoteSummary = specCategory === 'bed'
      ? `${bedSize}/${mattressThickness}`
      : specCategory === 'table'
        ? `${tableSize}/${chairCount}`
        : specCategory === 'cabinet'
          ? `${cabinetSize}/${cabinetConfig}`
          : chaiseSide;
    const specPayload = {
      productId,
      productName,
      productCategory: specCategory,
      chaiseSide: isSofa ? chaiseSide : 'none',
      chaiseGuardText: specGuardText,
      ...(specCategory === 'bed' ? { bedSize, mattressThickness } : {}),
      ...(specCategory === 'table' ? { tableSize, chairCount } : {}),
      ...(specCategory === 'cabinet' ? { cabinetSize, cabinetConfig } : {}),
      fabricGrade,
      fabricName: (fabricObj && fabricObj.name) || `${fabricGrade}级面料`,
      colorName,
      extraCm,
      elevatorChecked: true,
      totalPriceFen: calcResult ? calcResult.totalPriceFen : basePriceFen,
      formattedTotal: calcResult ? calcResult.formattedTotal : '到店核价',
      breakdown: (calcResult && calcResult.breakdown) || [],
    };
    try {
      const res = await api.createLead({
        leadType: 'spec_confirm',
        customerName: name,
        customerPhone: phone,
        intentItems: productId ? [{ productId, name: productName }] : [],
        payload: specPayload,
        note: `选配确认(${categoryNoteSummary}/${specPayload.fabricGrade}/${colorName}/${extraCm}cm) 估价 ${specPayload.formattedTotal}`,
      });
      ctx.setState({ phone, isLeadUnlocked: true });
      if (ctx.emit) ctx.emit('lead:created', res);
      const receiptCode = (res && (res.id || (res.lead && res.lead.id) || (res.appointment && res.appointment.id)))
        || `SC-${Date.now().toString().slice(-6)}`;

      const exportPoster = async () => {
        const dataUrl = await ctx.ui.generateSpecConfirmPoster({
          receiptCode,
          ...specPayload,
          customerName: name,
          customerPhone: phone,
        });
        ctx.ui.showImageModal({
          title: '防伪选配确认长图',
          subtitle: `编号 ${receiptCode} · 含规格防呆核对、色号锚定与时间戳，建议长按保存发微信留底`,
          dataUrl,
          filename: `选配确认单-${receiptCode}.png`,
        });
      };

      bodyWrap.replaceChildren(el('div.ax-receipt', {}, [
        el('div.ax-receipt__code', { text: `防呆选配已锁定 · 编号 ${receiptCode}` }),
        el('div', { text: `${productName} · ${specPayload.fabricName}（${colorName}）`, style: 'font-size:12.5px;' }),
        el('div.tiny.muted', { text: specPayload.chaiseGuardText }),
        el('div', { text: `核定估价：${specPayload.formattedTotal}`, style: 'font-size:14px;font-weight:500;color:var(--c-apricot-ink);' }),
        el('button.btn.btn--apricot.btn--block', {
          type: 'button',
          style: 'margin-top:6px;',
          onclick: exportPoster,
        }, [icon('download'), '导出不可篡改防伪确认长图']),
      ]));
      ctx.toast('选配确认单已锁定，可立即导出长图存证');
    } catch (err) {
      ctx.toast(ctx.humanError(err));
      submitBtn.disabled = false;
      submitBtn.textContent = '锁定选配并生成防伪确认单';
    }
  });

  if (isSofa) paintOrientation();
  else paintNonSofaCheck();
  paintFabrics();
  paintColors();
  paintLengths();
  recalc();

  const categoryHeaderText = specCategory === 'bed'
    ? `${productName} · 床体尺寸与床垫厚度核对`
    : specCategory === 'table'
      ? `${productName} · 餐桌长宽与椅数核对`
      : specCategory === 'cabinet'
        ? `${productName} · 柜体尺寸与进场空间核对`
        : `${productName} · 消灭贵妃位做反与色差扯皮`;

  const materialSectionLabel = specCategory === 'table'
    ? '2. 选择台面/饰面等级与色号锚定：'
    : specCategory === 'cabinet'
      ? '2. 选择板材/饰面等级与色号锚定：'
      : '2. 选择面料分级与色号锚定：';

  const elevatorCheckLabel = specCategory === 'bed'
    ? '我已核对入户电梯/楼梯转角门宽 ≥ 85cm（床架与排骨架可安全入户）'
    : specCategory === 'table'
      ? '我已核对电梯轿厢斜对角高度与餐厅通行门宽 ≥ 85cm（大板桌面可安全进场）'
      : specCategory === 'cabinet'
        ? '我已核对入户门宽 ≥ 85cm 及靠墙插座、踢脚线预留空间'
        : '我已核对入户电梯/入户门宽 ≥ 85cm、通道转角可进场';

  const categoryCheckNodes = isSofa
    ? [
        el('div.ax-orient-box', {}, [svgHost, guardLine]),
        el('div.tiny.muted', { text: '1. 选择贵妃位方向（实时高亮上方俯视图）：' }),
        sideRow,
      ]
    : specCategory === 'bed'
      ? [
          el('div.ax-orient-box', { 'data-spec-mode': 'bed' }, [guardLine]),
          el('div.tiny.muted', { text: '1. 核对床体尺寸与适配床垫厚度：' }),
          specPrimaryRow,
          specSecondaryRow,
        ]
      : specCategory === 'table'
        ? [
            el('div.ax-orient-box', { 'data-spec-mode': 'table' }, [guardLine]),
            el('div.tiny.muted', { text: '1. 核对餐桌长宽与配套餐椅数量：' }),
            specPrimaryRow,
            specSecondaryRow,
          ]
        : [
            el('div.ax-orient-box', { 'data-spec-mode': 'cabinet' }, [guardLine]),
            el('div.tiny.muted', { text: '1. 核对柜体尺寸与开门/走线结构：' }),
            specPrimaryRow,
            specSecondaryRow,
          ];

  bodyWrap.append(
    ...categoryCheckNodes,
    el('div.tiny.muted', { text: materialSectionLabel }),
    fabricRow,
    colorRow,
    el('div.tiny.muted', { text: '3. 非标改尺（按每 10cm 厂规阶梯算价）：' }),
    lenRow,
    breakdownBox,
    el('label.ax-biz-check', {}, [
      elevatorCb,
      el('span', { text: elevatorCheckLabel }),
    ]),
    el('div.field', { style: 'margin-bottom:4px;' }, [el('span', { text: '业主称呼' }), nameInput]),
    el('div.field', { style: 'margin-bottom:6px;' }, [el('span', { text: '手机号' }), phoneInput]),
    submitBtn,
  );

  return el('div.ax-biz-card', { 'data-card-type': 'spec_confirm_sheet', 'data-spec-category': specCategory }, [
    el('div.ax-biz-card__head', {}, [
      el('div.ax-biz-card__ico', {}, [icon('sliders')]),
      el('div.grow', {}, [
        el('div.ax-biz-card__title', { text: '防呆可视化选配确认单' }),
        el('div.ax-biz-card__sub', { text: categoryHeaderText }),
      ]),
    ]),
    bodyWrap,
  ]);
}

function detectIntentCards(userText) {
  const t = String(userText || '');
  const list = [];
  if (/(小样|寄样|皮样|布样|色卡|摸一摸材质)/.test(t)) list.push('swatch_sample');
  if (/(视频看厂|看车间|视频看实物|看工厂|连线看|实拍车间)/.test(t)) list.push('factory_live_walk');
  if (/(确认单|选配单|贵妃位|左贵妃|右贵妃|非标改尺|改尺寸算价|算一下定制价)/.test(t)) list.push('spec_confirm_sheet');
  return list;
}

// ---------------------------------------------------------------- initChat
export function initChat(ctx) {
  const { el, avatar, icon } = ctx.ui;

  const messages = [];
  const history = [];
  let host = null;
  let seq = 0;
  let busy = false;
  let typingEl = null;
  let pending = null;
  let job = null;
  let streamSettle = null;
  let timer = null;
  let stopped = false;
  let streamError = '';

  const ipName = () => (ctx.brand && ctx.brand.avatar && ctx.brand.avatar.name) || '阿杏';
  const isDeCute = () => Boolean(
    ctx.brand && (ctx.brand.deCuteMode || (ctx.brand.avatar && ctx.brand.avatar.deCuteMode)),
  );
  const fallbackText = () => (isDeCute()
    ? '连接出现波动，请您再说明一次您的需求。'
    : `${ipName()}刚刚走神了，没听清。你再说一遍好不好？`);

  function remember(role, content) {
    const text = String(content).slice(0, CONTENT_MAX);
    if (!text.trim()) return;
    history.push({ role, content: text });
    while (history.length > MAX_MSGS) history.shift();
  }
  const recentHistory = () => history.slice(-MAX_MSGS);

  // ---------------------------------------------------------------- DOM 基础件
  function aiAvatarNode(stateKey = '') {
    const node = avatar('sm', stateKey);
    node.classList.add('ax-msg__ava');
    return node;
  }
  function userAvatarNode() {
    return el('div.ax-msg__ava.ax-msg__ava--user', { text: '我', 'aria-hidden': 'true' });
  }

  async function paintMarkdown(target, markdownText) {
    const text = String(markdownText || '');
    const md = await loadMarkdown();
    if (md && typeof md.renderMarkdown === 'function') {
      target.textContent = '';
      target.appendChild(md.renderMarkdown(text));
      return;
    }
    target.textContent = '';
    text.split('\n').forEach((line, i) => {
      const t = line.trim();
      if (i) target.appendChild(el('br'));
      if (!t) return;
      target.appendChild(document.createTextNode(
        t.replace(/^#{1,6}\s*/, '').replace(/^\s*[-*]\s+/, '· ').replace(/\*\*/g, ''),
      ));
    });
  }

  function messageNode(m) {
    const ai = m.role !== 'user';
    const bubble = el('div.ax-msg__bubble');
    const col = el('div.ax-msg__col', {}, [bubble, el('div.ax-msg__time', { text: m.time })]);
    const row = el(`div.ax-msg.ax-msg--${ai ? 'ai' : 'user'}`, {}, [
      ai ? aiAvatarNode(m.stateKey || '') : userAvatarNode(),
      col,
    ]);
    if (ai) row.__mdReady = paintMarkdown(bubble, m.text);
    else bubble.textContent = m.text;
    if (m.customNode) col.insertBefore(m.customNode, col.lastElementChild);
    return row;
  }

  function shouldFollowTail() {
    const views = document.getElementById('views');
    if (!views || !host || !host.lastElementChild) return true;
    const vr = views.getBoundingClientRect();
    const lr = host.lastElementChild.getBoundingClientRect();
    // 只有最后一条消息在可视区内才跟随；首屏时时间线还在折叠线以下，
    // ResizeObserver 首次回调若只看 lr.bottom >= vr.top 会把首页直接顶到最底。
    return lr.top < vr.bottom && lr.bottom > vr.top;
  }

  function scrollToEnd() {
    const views = document.getElementById('views');
    if (views) views.scrollTop = views.scrollHeight;
  }

  function pinToBottom() {
    scrollToEnd();
  }

  let hostRO = null;
  function watchHostHeight() {
    if (typeof ResizeObserver !== 'function' || !host) return;
    if (hostRO) hostRO.disconnect();
    hostRO = new ResizeObserver(() => {
      const views = document.getElementById('views');
      if (!views) return;
      if (!shouldFollowTail()) return;
      views.scrollTop = views.scrollHeight;
    });
    hostRO.observe(host);
  }

  function revealFollowups(row) {
    const views = document.getElementById('views');
    const chipRow = row && row.querySelector('.ax-msg__followups');
    if (!views || !chipRow) return;
    const distance = views.scrollHeight - views.scrollTop - views.clientHeight;
    if (distance > 240) return;
    const vr = views.getBoundingClientRect();
    const cr = chipRow.getBoundingClientRect();
    const delta = cr.bottom - vr.bottom;
    if (delta > 0) views.scrollTop += delta;
  }

  function renderAll() {
    if (!host) return;
    host.textContent = '';
    messages.forEach((m) => host.appendChild(messageNode(m)));
    if (typingEl) host.appendChild(typingEl);
    if (messages.some((m) => m.role === 'user')) scrollToEnd();
    else {
      const views = document.getElementById('views');
      if (views) views.scrollTop = 0;
    }
    watchHostHeight();
  }

  function attachTimeline(nextHost) {
    const prev = host;
    host = nextHost;
    renderAll();
    if (prev && prev !== nextHost && prev.parentElement) prev.remove();
  }
  function detachTimeline() {
    host = null;
  }

  function ensureHost() {
    if (host && document.contains(host)) return host;
    const existing = document.getElementById('chatHost');
    if (existing) { attachTimeline(existing); return host; }
    const home = document.getElementById('view-home');
    if (!home) return null;
    const box = el('div.ax-timeline', { id: 'chatHost' });
    const stack = home.querySelector('.stack');
    const first = stack ? stack.firstElementChild : null;
    if (stack && first && first.nextSibling) stack.insertBefore(box, first.nextSibling);
    else if (stack) stack.appendChild(box);
    else home.appendChild(box);
    attachTimeline(box);
    return host;
  }

  function appendUser(text) {
    const t = String(text || '').trim();
    if (!t) return;
    const m = { id: ++seq, role: 'user', text: t, time: now() };
    messages.push(m);
    if (host) host.appendChild(messageNode(m));
    scrollToEnd();
  }

  // ---------------------------------------------------------------- 商品卡（升级直通客厅试摆）
  function dedupeProducts(list) {
    if (!Array.isArray(list)) return [];
    const seen = new Set();
    return list
      .filter((p) => p && p.id && !seen.has(p.id) && seen.add(p.id))
      .slice(0, PRODUCT_CARDS_MAX);
  }

  function startTryonForProduct(prod) {
    ctx.pickProduct(prod);
    if (ctx.state.roomUrl) {
      ctx.go('view-tryon');
    } else if (typeof ctx.openUpload === 'function') {
      ctx.openUpload();
    } else {
      ctx.go('view-upload');
    }
  }

  function inspectProductDetail(prod) {
    ctx.pickProduct(prod);
    ctx.setState({ inspectProductId: prod.id });
    ctx.go('view-products');
  }

  function appendProductCards(col, products) {
    const wrap = el('div.ax-chat-products');
    col.appendChild(wrap);
    loadUi().then((ui) => {
      if (!ui || typeof ui.productCard !== 'function') { wrap.remove(); return; }
      const wm = (ctx.brand && ctx.brand.watermark) || null;
      products.forEach((p) => {
        let card;
        try {
          if (ctx.isMultiTenant) {
            // 多租户高转化路径：主按钮直达「摆进我家客厅」+ 次按钮「看详情」，不把顾客推进假 3D
            card = ui.productCard(p, {
              onPickFirst: true,
              pickClass: 'btn--apricot',
              pickIcon: 'spark',
              pickLabel: '摆进我家客厅',
              onPick: (prod) => startTryonForProduct(prod),
              detailLabel: '看详情',
              onDetail: (prod) => inspectProductDetail(prod),
              watermark: wm,
              viewerPhone: ctx.state.phone || '',
              onUnlockPrice: (prod) => inspectProductDetail(prod),
            });
          } else {
            // /axing 兼容分支：保留首键「选它」→ 3D（守住 axing-chat-images.test.js），
            // 同时并列提供主推「摆进我家客厅」与「看详情」！
            card = ui.productCard(p, {
              onPickFirst: true,
              pickLabel: '选它 · 3D',
              onPick: (prod) => {
                ctx.pickProduct(prod);
                ctx.go('view-3d');
              },
              extraOps: [
                {
                  cls: 'btn--apricot',
                  icon: 'spark',
                  label: '摆进我家客厅',
                  onClick: (prod) => startTryonForProduct(prod),
                },
                {
                  cls: 'btn--ghost',
                  label: '看详情',
                  onClick: (prod) => inspectProductDetail(prod),
                },
              ],
            });
          }
        } catch { return; }
        wrap.appendChild(card);
      });
      if (!wrap.childElementCount) { wrap.remove(); return; }
      scrollToEnd();
    }).catch(() => wrap.remove());
  }

  function appendAi(markdown, opts = {}) {
    const t = String(markdown || '');
    const m = { id: ++seq, role: 'ai', text: t, time: now(), stateKey: opts.stateKey || '' };
    messages.push(m);
    if (!host) return null;
    const row = messageNode(m);
    const col = row.querySelector('.ax-msg__col');

    const products = dedupeProducts(opts.products);
    if (products.length) appendProductCards(col, products);

    const cardEntries = [];
    const seenCardTypes = new Set();
    const pushCardEntry = (entry) => {
      if (!entry) return;
      const type = normalizeCardType(typeof entry === 'string' ? entry : (entry.type || entry.cardType));
      if (!type || seenCardTypes.has(type)) return;
      seenCardTypes.add(type);
      const cardOpts = typeof entry === 'string'
        ? (opts.cardOpts || {})
        : { ...(opts.cardOpts || {}), ...(entry.cardOpts || {}) };
      cardEntries.push({ type, cardOpts });
    };
    if (Array.isArray(opts.cards)) opts.cards.forEach(pushCardEntry);
    if (opts.cardType) pushCardEntry(opts.cardType);

    if (cardEntries.length) {
      const bizWrap = el('div.ax-chat-biz', {}, cardEntries.map((c) => buildConversionCard(c.type, ctx, c.cardOpts)));
      col.appendChild(bizWrap);
    }

    const followups = (opts.followups || []).filter(Boolean).slice(0, 3);
    if (followups.length) {
      const chipRow = el('div.ax-msg__followups');
      followups.forEach((q) => chipRow.appendChild(el('button.chip', {
        type: 'button',
        text: q,
        onclick: () => send(q),
      })));
      col.appendChild(chipRow);
    }
    host.appendChild(row);
    scrollToEnd();
    if (followups.length) {
      const ready = row.__mdReady;
      if (ready && typeof ready.then === 'function') {
        ready.then(() => revealFollowups(row)).catch(() => {});
      } else revealFollowups(row);
    }
    return row;
  }

  /** 主动在对话流弹出一张高客单成交业务卡（供 Composer ＋ 菜单与试摆结果页调用） */
  async function openConversionCard(cardType, cardOpts = {}) {
    if (ctx.current !== 'view-home') {
      try { await ctx.go('view-home'); } catch { /* ignore */ }
    }
    ensureHost();
    const specCat = resolveSpecCategory(ctx, cardOpts);
    const specTitle = specCat === 'bed'
      ? '已为您打开床体选配确认单，请核对床体尺寸、床垫厚度与面料色号。'
      : specCat === 'table'
        ? '已为您打开餐桌选配确认单，请核对餐桌长宽、配椅数量与材质色号。'
        : specCat === 'cabinet'
          ? '已为您打开柜体选配确认单，请核对柜体尺寸、结构配置与饰面色号。'
          : (isDeCute()
            ? '已为您打开选配确认单，请核对贵妃位方向、面料色号与入户通道尺寸。'
            : '为您打开了防呆选配确认单，先把贵妃位方向和面料核对清楚，避免做反扯皮。');
    const titles = {
      swatch_sample: isDeCute()
        ? '已为您准备实物材质小样申领单，请选择色块并填写收件信息。'
        : '好的，帮您准备了实物材质小样申领单，选好色块留个地址就能寄出。',
      factory_live_walk: isDeCute()
        ? '请选择希望重点查验的工艺细节与方便时段，我们将安排一对一视频看厂。'
        : '没问题，勾选您最想看的工艺细节和方便时间，我们安排一对一视频看厂。',
      spec_confirm_sheet: specTitle,
    };
    appendAi(titles[cardType] || '为您打开了专属服务卡：', {
      cardType,
      cardOpts,
      stateKey: 'recommend',
    });
  }

  /** 异步试摆在后台完成后，自动向对话时间线追加一张带 IP 头像的试摆结果卡 */
  function appendTryonResultCard(data = {}) {
    const pname = data.productName || ctx.state.productName || '意向家具';
    const leadLine = isDeCute()
      ? `已为您生成「${pname}」客厅实景试摆效果。`
      : `「${pname}」已经为您摆进客厅啦！`;
    const text = `${leadLine}${data.sizeCheckText ? `\n\n> ${data.sizeCheckText}` : ''}`;
    const cardNode = el('div.ax-chat-tryon-card', {}, [
      el('div.ax-chat-tryon-card__imgs', {}, [
        data.roomUrl ? el('img', { src: data.roomUrl, alt: '原客厅' }) : null,
        data.resultUrl ? el('img', { src: data.resultUrl, alt: '试摆效果图' }) : null,
      ].filter(Boolean)),
      el('div.ax-chat-tryon-card__body', {}, [
        el('div.row', { style: 'gap:8px;flex-wrap:wrap;' }, [
          el('button.btn.btn--apricot.grow', {
            type: 'button',
            style: 'min-height:44px;padding:8px 10px;',
            onclick: () => ctx.go('view-tryon'),
          }, [icon('spark'), '去卷帘对比大图']),
          el('button.btn.btn--ghost.grow', {
            type: 'button',
            style: 'min-height:44px;padding:8px 10px;',
            onclick: () => ctx.go('view-plans'),
          }, [icon('share'), '存方案发家庭群']),
        ]),
      ]),
    ]);
    const m = { id: ++seq, role: 'ai', text, time: now(), stateKey: 'celebrate', customNode: cardNode };
    messages.push(m);
    if (host) {
      host.appendChild(messageNode(m));
      scrollToEnd();
    }
  }

  // ---------------------------------------------------------------- 「正在想」
  function showTyping(hint) {
    if (typingEl || !host) return;
    typingEl = el('div.ax-msg.ax-msg--typing.ax-msg--ai', {}, [
      aiAvatarNode('thinking'),
      el('div.ax-msg__col', {}, [
        el('div.ax-msg__bubble', {}, [
          el('span.ax-dots', {}, [el('i'), el('i'), el('i')]),
          el('span.ax-thinking-hint', { text: hint || '' }),
        ]),
      ]),
    ]);
    host.appendChild(typingEl);
    scrollToEnd();
  }
  function hideTyping() {
    if (typingEl) { typingEl.remove(); typingEl = null; }
  }
  function setTypingHint(hint) {
    if (!typingEl) return;
    const span = typingEl.querySelector('.ax-thinking-hint');
    if (span) span.textContent = hint || '';
  }

  // ---------------------------------------------------------------- 发送键 / 停止生成键
  const sendBtn = () => document.getElementById('composerSend');
  const stopBtn = () => document.getElementById('composerStop');
  const setBtnHidden = (node, hidden) => {
    if (!node) return;
    node.hidden = hidden;
    node.style.display = hidden ? 'none' : '';
  };
  function syncGenerateButtons() {
    setBtnHidden(stopBtn(), !busy);
    if (busy) {
      setBtnHidden(sendBtn(), true);
      return;
    }
    const input = document.getElementById('composerInput');
    if (input) input.dispatchEvent(new Event('input', { bubbles: true }));
  }

  function setThinking(onFlag, hint) {
    busy = onFlag;
    syncGenerateButtons();
    const input = document.getElementById('composerInput');
    if (input) {
      input.readOnly = onFlag;
      if (!input.dataset.basePh) input.dataset.basePh = input.placeholder;
      input.placeholder = onFlag
        ? (isDeCute() ? `${ipName()}正在为您整理建议…` : `${ipName()}正在想…`)
        : input.dataset.basePh;
    }
    if (onFlag) showTyping(hint);
    else hideTyping();
  }

  // ---------------------------------------------------------------- 流式气泡
  function openStreamBubble() {
    if (pending) return pending;
    hideTyping();
    const bubble = el('div.ax-msg__bubble');
    const row = el('div.ax-msg.ax-msg--ai.ax-msg--streaming', {}, [
      aiAvatarNode(),
      el('div.ax-msg__col', {}, [bubble, el('div.ax-msg__time', { text: now() })]),
    ]);
    pending = { bubble, row, assemble: '', stream: null, raf: 0 };
    if (host) { host.appendChild(row); pinToBottom(); }
    return pending;
  }

  async function streamPush(delta) {
    if (!pending) openStreamBubble();
    if (!pending) return;
    pending.assemble += delta;
    const md = await loadMarkdown();
    if (md && typeof md.createMarkdownStream === 'function') {
      if (!pending.stream) pending.stream = md.createMarkdownStream(pending.bubble);
      pending.stream.push(delta);
      return;
    }
    if (pending.raf) return;
    pending.raf = requestAnimationFrame(async () => {
      pending.raf = 0;
      if (!pending) return;
      await paintMarkdown(pending.bubble, pending.assemble);
      scrollToEnd();
    });
  }

  function closeStreamBubble() {
    if (!pending) return '';
    const text = pending.assemble;
    const row = pending.row;
    pending = null;
    if (row.parentElement) row.remove();
    return text;
  }

  // ---------------------------------------------------------------- 跑一轮流式
  const killJob = () => {
    clearTimeout(timer);
    timer = null;
    if (job && typeof job.abort === 'function') { try { job.abort(); } catch { /* ignore */ } }
    if (streamSettle) { const s = streamSettle; streamSettle = null; s.resolve(); }
  };
  const stopNow = () => {
    if (!busy) return;
    stopped = true;
    killJob();
  };
  const armTimeout = () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      stopped = true;
      killJob();
    }, TIMEOUT_MS);
  };

  function tryStream(callWith, handlers) {
    return new Promise((resolve, reject) => {
      let settled = false;
      const wrap = {
        onStatus: (i) => handlers.onStatus && handlers.onStatus(i),
        onThinking: (t) => handlers.onThinking && handlers.onThinking(t),
        onTool: (n, products) => handlers.onTool && handlers.onTool(n, products),
        onCard: (c) => handlers.onCard && handlers.onCard(c),
        onDelta: (d) => handlers.onDelta && handlers.onDelta(d),
        onDone: (r, ev) => {
          if (settled) return;
          settled = true;
          streamSettle = null;
          handlers.onDone && handlers.onDone(r, ev);
          resolve();
        },
        onError: (m) => {
          if (settled) return;
          settled = true;
          streamSettle = null;
          reject(new Error(m));
        },
      };
      streamSettle = { resolve, reject };
      job = callWith(wrap);
    });
  }

  const streamCalls = (() => {
    const fn = (ctx.api && ctx.api.chatGuideStream) || null;
    if (typeof fn !== 'function') return null;
    let src = '';
    try { src = String(fn); } catch { /* ignore */ }
    const isPositional = /history\s*=\s*\[\]/.test(src) && /,\s*handlers\s*=/.test(src);
    return {
      isPositional,
      contract: (m, h, handlers) => fn({ message: m, history: h }, handlers),
      positional: (m, h, handlers) => fn(m, h, handlers),
    };
  })();

  async function send(text) {
    const t = String(text || '').trim();
    if (!t || busy) return;

    if (ctx.current !== 'view-home') {
      try { await ctx.go('view-home'); } catch { /* ignore */ }
    }
    ensureHost();

    appendUser(t);
    remember('user', t);
    setThinking(true);
    stopped = false;
    streamError = '';
    const collected = { full: '' };
    const toolProducts = [];
    const streamedCards = [];
    const pushStreamedCard = (card) => {
      const rawType = typeof card === 'string' ? card : (card && (card.type || card.cardType));
      const normType = normalizeCardType(rawType);
      if (!normType) return;
      if (streamedCards.some((c) => c.type === normType)) return;
      const sp = card && card.suggestedProduct;
      const matchedProd = (sp && sp.id && toolProducts.find((p) => p.id === sp.id))
        || toolProducts[0]
        || null;
      const cardOpts = sp ? {
        productId: sp.id || undefined,
        productName: sp.name || undefined,
        productPrice: sp.price || undefined,
        productCategory: sp.category || (matchedProd && (matchedProd.category || matchedProd.categoryId)) || undefined,
      } : (matchedProd ? {
        productId: matchedProd.id || undefined,
        productName: matchedProd.name || undefined,
        productPrice: matchedProd.price || matchedProd.displayPriceText || undefined,
        productCategory: matchedProd.category || matchedProd.categoryId || undefined,
      } : {});
      streamedCards.push({ type: normType, cardOpts });
    };

    const handlers = {
      onStatus: () => {},
      onThinking: () => setTypingHint(''),
      onTool: (name, products) => {
        setTypingHint(TOOL_HINT[name] || (isDeCute() ? '正在为您检索信息…' : '正在想办法…'));
        if (Array.isArray(products) && products.length) toolProducts.push(...products);
      },
      onCard: (card) => {
        pushStreamedCard(card);
      },
      onDelta: async (delta) => { if (!stopped) { collected.full += delta; await streamPush(delta); } },
      onDone: (reply, ev) => {
        if (reply) collected.full = reply;
        if (ev && Array.isArray(ev.cards)) ev.cards.forEach(pushStreamedCard);
      },
      onError: (msg) => { if (msg) streamError = String(msg); },
    };

    const runStream = (call) => {
      const promise = tryStream((h) => call(t, recentHistory(), h), handlers);
      armTimeout();
      return promise;
    };

    try {
      if (streamCalls) {
        const form = streamCalls.isPositional ? 'positional' : 'contract';
        await runStream(streamCalls[form]);
      } else {
        job = null;
        armTimeout();
        const guard = new Promise((_, reject) => {
          clearTimeout(timer);
          timer = setTimeout(() => reject(new Error('等太久了，网络有点慢')), TIMEOUT_MS);
        });
        const data = await Promise.race([ctx.api.chatGuide(t, recentHistory()), guard]);
        collected.full = (data && data.reply) || '';
        if (data && Array.isArray(data.products) && data.products.length) {
          toolProducts.push(...data.products);
        }
        if (data && Array.isArray(data.cards)) {
          data.cards.forEach(pushStreamedCard);
        }
      }

      clearTimeout(timer);
      timer = null;
      job = null;

      if (stopped) {
        const streamed = closeStreamBubble();
        hideTyping();
        if (streamed.trim()) { remember('ai', streamed); appendAi(streamed, { products: toolProducts }); }
        else remember('ai', '（回答被打断）');
        ctx.toast(isDeCute() ? '已暂停当前回复' : `已经让${ipName()}停下了`);
        return;
      }

      const streamed = closeStreamBubble();
      const finalText = (collected.full.trim() ? collected.full : streamed).trim();
      if (!finalText) {
        throw new Error(isDeCute()
          ? '暂未收到有效回复，请您再说明一次您的需求。'
          : `${ipName()}没说出话来，再试一次`);
      }
      remember('ai', finalText);
      const cardsToRender = streamedCards.length
        ? streamedCards
        : detectIntentCards(t).map((type) => ({ type, cardOpts: {} }));
      appendAi(finalText, {
        followups: pickFollowups(t, finalText),
        products: toolProducts,
        cards: cardsToRender,
      });
    } catch (err) {
      clearTimeout(timer);
      timer = null;
      job = null;
      const streamed = closeStreamBubble();
      hideTyping();
      if (stopped) {
        if (streamed.trim()) { remember('ai', streamed); appendAi(streamed, { products: toolProducts }); }
        else {
          remember('ai', '（回答被打断）');
          appendAi(isDeCute()
            ? '（当前回复已暂停，您可继续说明需求）'
            : `（${ipName()}说到这里被打断了，你接着问就行）`);
        }
        if (!/等太久/.test((err && err.message) || '')) {
          ctx.toast(isDeCute() ? '已暂停当前回复' : `已经让${ipName()}停下了`);
        }
      } else {
        const reason = streamError || ctx.humanError(err);
        ctx.toast(reason);
        if (streamed.trim()) { remember('ai', streamed); appendAi(streamed, { products: toolProducts }); }
        else {
          const line = `${fallbackText()}\n\n> 原因：${reason}`;
          remember('ai', line);
          appendAi(line, { stateKey: 'apology' });
        }
      }
    } finally {
      clearTimeout(timer);
      timer = null;
      job = null;
      streamSettle = null;
      stopped = false;
      setThinking(false);
    }
  }

  function stop() { stopNow(); }

  const askedByUser = () => new Set(
    messages.filter((m) => m.role === 'user').map((m) => m.text.trim()).filter(Boolean),
  );
  let lastFollowups = [];
  let genericCursor = 0;

  function pickFollowups(userText, replyText) {
    const banned = askedByUser();
    lastFollowups.forEach((q) => banned.add(q));
    const picked = [];

    const add = (q) => {
      if (!q || picked.length >= 3) return;
      if (banned.has(q) || picked.includes(q)) return;
      picked.push(q);
      banned.add(q);
    };

    for (const term of extractTerms(replyText)) {
      if (picked.length >= 2) break;
      add(askAround(term, banned));
    }
    if (picked.length < 2) {
      for (const t of TOPIC_ASK) {
        if (!t.re.test(userText)) continue;
        t.asks.forEach(add);
        if (picked.length >= 2) break;
      }
    }
    for (let i = 0; i < GENERIC_ASK_POOL.length && picked.length < 2; i += 1) {
      const q = GENERIC_ASK_POOL[(genericCursor + i) % GENERIC_ASK_POOL.length];
      add(q);
    }
    genericCursor = (genericCursor + picked.length) % GENERIC_ASK_POOL.length;

    lastFollowups = picked;
    return picked;
  }

  // ---------------------------------------------------------------- 初始化
  const initialGreeting = (ctx.brand && ctx.brand.avatar && ctx.brand.avatar.greetingText) || DEFAULT_GREETING;
  messages.push({ id: ++seq, role: 'ai', text: initialGreeting, time: now(), stateKey: 'welcome' });

  // 租户 bootstrap 回来后，若顾客尚未发言则刷新首条问候语与 IP 头像
  ctx.on('brand:updated', (brand) => {
    if (messages.length === 1 && messages[0].role === 'ai' && brand && brand.avatar && brand.avatar.greetingText) {
      messages[0].text = brand.avatar.greetingText;
      if (host) renderAll();
    }
  });

  const stopEl = stopBtn();
  if (stopEl) stopEl.addEventListener('click', stop);

  return {
    send,
    stop,
    appendUser,
    appendAi,
    setThinking,
    openConversionCard,
    appendTryonResultCard,
    isBusy: () => busy,
    attachTimeline,
    detachTimeline,
    ensureHost,
    get host() { return host; },
    get messages() { return messages.slice(); },
  };
}
