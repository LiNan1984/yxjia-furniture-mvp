/**
 * 3 分钟品牌 AI 形象工坊生成器（Persona & Avatar Factory）
 *
 * 核心设计：
 * - 双轨「去萌化」5 大画风母版：亲民线（friendly 阿杏暖绘本 / mascot 木作精灵）+ 高定去萌线（editorial_portrait 主理人精修肖像 / kinfolk_minimal 杂志极简 / craft_seal 东方器物木作大匠）
 * - 6 大产业带方言音色池（普通话男女 / 粤语佛山顺德 / 川渝成都 / 江浙软语 / 陕普 / 东北话）
 * - 生成真实可渲染的主立绘 + 缩略头像 + 6 态情绪/职业动作资产包（sharp 可用时自动输出 WebP 并对真人照做莫兰迪棚拍精修）
 * - 自动人设与话术编译器：高定线强制过滤波浪号/亲/宝子等卖萌口癖；按 C 端搭配/B 端招商/售后量尺 3 岗生成专属开场白与 6 条高频引导问句
 */

import fs from 'node:fs';
import path from 'node:path';
import { getDb, newId, withTransaction, ROOT_DIR } from '../db/sqlite.js';
import { deriveThemeTokens } from './theme.js';

let cachedSharpPromise = null;

async function getSharp() {
  if (!cachedSharpPromise) {
    cachedSharpPromise = import('sharp')
      .then((m) => m.default || m)
      .catch(() => null);
  }
  return cachedSharpPromise;
}

function escapeXml(text) {
  return String(text || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

export const AVATAR_TEMPLATES = [
  {
    id: 'friendly',
    name: '温暖邻家导购（阿杏暖绘本风）',
    track: 'consumer',
    deCuteMode: false,
    recommendedPriceBand: '¥5,000 以下大众现货/县域体验店',
    summary: '暖绘本插画立绘 + 品牌主题配饰，大白话强陪伴感，最适合中老年与家庭客群',
    states: [
      { key: 'welcome', label: '开心挥手', badge: '欢迎光临' },
      { key: 'thinking', label: '托腮思考', badge: '帮您挑款' },
      { key: 'recommend', label: '伸手推荐', badge: '口碑主推' },
      { key: 'tryon', label: '卷袖试摆', badge: '搬进客厅' },
      { key: 'celebrate', label: '开心鼓掌', badge: '太合适了' },
      { key: 'apology', label: '诚恳微鞠躬', badge: '如实告知' },
    ],
  },
  {
    id: 'mascot',
    name: '萌系木作精灵（品牌吉祥物风）',
    track: 'consumer',
    deCuteMode: false,
    recommendedPriceBand: '¥3,000–¥6,000 年轻潮流软体与电商快消厂',
    summary: '品牌拟人化木作/布艺吉祥物，辨识度高、转发朋友圈自带记忆点',
    states: [
      { key: 'welcome', label: '元气招手', badge: '嗨！来看货' },
      { key: 'thinking', label: '翻色卡思考', badge: '配色测算' },
      { key: 'recommend', label: '举牌安利', badge: '爆款推荐' },
      { key: 'tryon', label: '挥魔棒试摆', badge: '一键换装' },
      { key: 'celebrate', label: '欢呼点赞', badge: '颜值满分' },
      { key: 'apology', label: '认真记本本', badge: '马上核实' },
    ],
  },
  {
    id: 'editorial_portrait',
    name: '高定主理人精修肖像风（去萌化）',
    track: 'editorial',
    deCuteMode: true,
    recommendedPriceBand: '¥10,000+ 佛山意式极简 / 轻奢真皮源头厂',
    summary: '《安邸 AD》级低饱和暖灰棚拍质感 + 手写体主理人签名，支持上传老板/老板娘真人照片自动柔光精修，以职业道具替代卖萌动作',
    states: [
      { key: 'welcome', label: '微笑致意', badge: '空间主理人' },
      { key: 'swatch', label: '手持皮样色卡', badge: '甄选皮布' },
      { key: 'floorplan', label: '轻指户型图', badge: '尺度规划' },
      { key: 'tryon', label: '实景落位演示', badge: '光影预览' },
      { key: 'verify', label: '认真核单', badge: '防呆确认' },
      { key: 'handover', label: '顾问专席跟进', badge: '预约品鉴' },
    ],
  },
  {
    id: 'kinfolk_minimal',
    name: '杂志极简软装顾问（Kinfolk 线稿风）',
    track: 'editorial',
    deCuteMode: true,
    recommendedPriceBand: '¥6,000–¥15,000 侘寂 / 中古 / 原创设计品牌',
    summary: '极细几何线条人物 + 象牙亚麻肌理画布，高级克制、零审美翻车风险',
    states: [
      { key: 'welcome', label: '静雅致意', badge: '软装顾问' },
      { key: 'swatch', label: '色卡比对', badge: '材质方案' },
      { key: 'floorplan', label: '比例推演', badge: '空间动线' },
      { key: 'tryon', label: '实景渲染', badge: '一键落位' },
      { key: 'verify', label: '规格核验', badge: '尺寸复核' },
      { key: 'handover', label: '预约到店', badge: '展厅接待' },
    ],
  },
  {
    id: 'craft_seal',
    name: '东方器物 · 实木大匠印章风',
    track: 'editorial',
    deCuteMode: true,
    recommendedPriceBand: '¥6,000–¥30,000 南康黑胡桃 / 红木 / 新中式实木大厂',
    summary: '以朱砂榫卯印章与原木年轮圆徽构建非人形高定徽章，彻底消除人物审丑风险，彰显大厂工匠底蕴',
    states: [
      { key: 'welcome', label: '拱手迎客', badge: '木作大匠' },
      { key: 'swatch', label: '原木验料', badge: '北美黑胡桃' },
      { key: 'floorplan', label: '鲁班尺核距', badge: '器型尺度' },
      { key: 'tryon', label: '厅堂摆样', badge: '实景预览' },
      { key: 'verify', label: '榫卯质检', badge: '工艺溯源' },
      { key: 'handover', label: '预约看厂', badge: '车间验料' },
    ],
  },
];

export const VOICE_PRESETS = [
  {
    id: 'zh_female_warm',
    name: '普通话 · 温柔亲和女声',
    dialect: 'mandarin',
    dialectLabel: '标准普通话',
    provider: 'doubao',
    gender: 'female',
    suitableBelt: '全国通用门店与线上展厅',
    sampleLine: '您好，把客厅照片发给我，我马上帮您把这款沙发摆进去看看效果。',
  },
  {
    id: 'zh_male_steady',
    name: '普通话 · 沉稳顾问男声',
    dialect: 'mandarin',
    dialectLabel: '标准普通话',
    provider: 'doubao',
    gender: 'male',
    suitableBelt: '高定主理人 / 实木厂 / B 端招商经理',
    sampleLine: '您好，这款采用北美 FAS 级黑胡桃纯实木框架，支持上门复尺与车间视频验货。',
  },
  {
    id: 'zh_female_cantonese',
    name: '粤语 · 佛山顺德软体主理人',
    dialect: 'cantonese',
    dialectLabel: '粤语（佛山顺德）',
    provider: 'doubao',
    gender: 'female',
    suitableBelt: '佛山龙江 / 乐从 / 大湾区源头软体厂',
    sampleLine: '你好呀，我哋佛山龙江源头厂直供，发张客厅相片过嚟即刻帮你试摆效果。',
  },
  {
    id: 'zh_female_sichuan',
    name: '川渝 · 成都温柔导购声线',
    dialect: 'sichuan',
    dialectLabel: '川渝方言（成都）',
    provider: 'doubao',
    gender: 'female',
    suitableBelt: '成都崇州 / 西南家居产业带',
    sampleLine: '你好哈，这款科技布防猫抓安逸得很，你拍张客厅照片我马上给你摆起看。',
  },
  {
    id: 'zh_female_wu',
    name: '江浙软语 · 苏杭雅致顾问',
    dialect: 'wu',
    dialectLabel: '江浙软语',
    provider: 'doubao',
    gender: 'female',
    suitableBelt: '浙江安吉 / 苏州蠡口 / 东阳木作',
    sampleLine: '您好，这边款式都支持定制尺寸和色卡免费寄样，您可以先看下客厅试摆效果。',
  },
  {
    id: 'zh_female_shaanxi',
    name: '陕普 · 关中爽朗亲切声线',
    dialect: 'shaanxi',
    dialectLabel: '陕普（关中）',
    provider: 'doubao',
    gender: 'female',
    suitableBelt: '陕西及西北县域体验店（银杏同款）',
    sampleLine: '您好！我是店里导购，实木框架扎实得很，拍张屋里照片我马上给您摆进去瞅瞅。',
  },
  {
    id: 'zh_male_dongbei',
    name: '东北话 · 实在热情厂长声线',
    dialect: 'dongbei',
    dialectLabel: '东北方言',
    provider: 'doubao',
    gender: 'male',
    suitableBelt: '北方软体/实木直供厂与门店',
    sampleLine: '老铁您好，咱自家厂子直出实在价，拍张客厅图咱直接摆里头看合不合适。',
  },
];

/**
 * 按平均客单价与品类关键词智能推荐画风母版
 */
export function recommendTemplateByPrice(avgPriceYuan = 4000, categoryHint = '') {
  const price = Number(avgPriceYuan) || 0;
  const hint = String(categoryHint || '');

  if (/(黑胡桃|红木|实木|新中式|原木|榫卯|宋式|禅意)/.test(hint)) {
    return {
      styleTrack: 'craft_seal',
      reason: '检测到实木/新中式品类定位，推荐「东方器物 · 实木大匠印章风」，沉稳厚重且零人物审丑风险。',
      alternatives: ['editorial_portrait', 'kinfolk_minimal'],
    };
  }
  if (price >= 10000) {
    return {
      styleTrack: 'editorial_portrait',
      reason: '客单价 ≥ ¥10,000，强烈建议启用去萌化「高定主理人精修肖像风」，匹配高净值买家审美预期。',
      alternatives: ['kinfolk_minimal', 'craft_seal'],
    };
  }
  if (price >= 5000) {
    return {
      styleTrack: 'kinfolk_minimal',
      reason: '中高端改善价格带（¥5,000–¥10,000），推荐「杂志极简软装顾问」，干净高级且亲和克制。',
      alternatives: ['editorial_portrait', 'friendly'],
    };
  }
  return {
    styleTrack: 'friendly',
    reason: '大众高性价比与县域门店价格带，推荐阿杏同款「温暖邻家导购风」，降低中老年顾客心理防线。',
    alternatives: ['mascot', 'kinfolk_minimal'],
  };
}

/**
 * 高定去萌话术清洗器：自动剔除波浪号、卖萌称呼和多余感叹号
 */
function sanitizeEditorialCopy(text) {
  return String(text || '')
    .replace(/[~～]+/g, '。')
    .replace(/(亲爱的|宝子们|宝子|亲们|亲，|亲!|亲！)/g, '')
    .replace(/(哦|哟|呀|哒|呐|啦)([。，！？,.!?])/g, '$2')
    .replace(/[！!]{2,}/g, '。')
    .replace(/！/g, '。')
    .replace(/。{2,}/g, '。')
    .trim();
}

function compilePersonaAndScripts({
  tenantName,
  name,
  roleTitle,
  roleType,
  styleTrack,
  slogan,
  sellingPoints = [],
  priceMode = 'public_retail',
  forbidRules = [],
}) {
  const template = AVATAR_TEMPLATES.find((t) => t.id === styleTrack) || AVATAR_TEMPLATES[0];
  const isEditorial = template.deCuteMode;
  const pointsList = (Array.isArray(sellingPoints) ? sellingPoints : String(sellingPoints || '').split(/[，,、;\n]+/))
    .map((s) => String(s).trim())
    .filter(Boolean);
  const pointsText = pointsList.length ? pointsList.join('、') : '精选实木内架、耐磨环保面料、尺寸灵活定制';

  const pricePolicyInstruction = priceMode === 'l0_blind'
    ? '当前店铺启用 L0 盲态底价保护：未留资访客严禁透出具体提货价或底价，应自然引导留手机号或体验 AI 客厅试摆解锁直享估价。'
    : '仅报价数据库工具返回的标准零售区间，严禁凭空编造价格或私自承诺超权限折扣。';

  const defaultForbids = [
    '严禁编造商品库中不存在的款式、价格与交期',
    '严禁泄露任何出厂成本价与上游原厂货号',
    ...(isEditorial ? ['严禁使用波浪号(~)、叠字及“亲/宝子”等低端卖萌口癖'] : []),
  ];
  const mergedForbids = [...new Set([...defaultForbids, ...(Array.isArray(forbidRules) ? forbidRules : []).filter(Boolean)])];

  let greeting = '';
  let quickQuestions = [];

  if (roleType === 'b2b_manager') {
    greeting = `您好，我是${tenantName}的${roleTitle || '工厂直供总监'}${name}。我们专注${pointsText}，欢迎全国各地家具门店主理人、买手及全案设计师对接供货目录，支持一键同步展厅与按门店倍率对外报价。`;
    quickQuestions = [
      '如何用邀请码一键认领工厂全系商品并加价换肤？',
      '工厂是否支持经销商分级提货价与一件代发？',
      '常规款排产周期和物流直发路线怎么安排？',
      '如何申请开通 24 小时私密新品馆口令？',
      '能否提供中性无厂标包装与实样皮布册？',
      '预约来工厂展厅实地验厂与洽谈合作',
    ];
  } else if (roleType === 'after_sales') {
    greeting = `您好，我是${tenantName}的${roleTitle || '售后量尺管家'}${name}。下单前可帮您核对电梯门洞与入户通道尺寸，收货后为您提供材质保养与售后支持。`;
    quickQuestions = [
      '帮我核对家里的电梯和门宽能不能进大件家具',
      '真皮/科技布/黑胡桃实木日常怎么清洁保养？',
      '贵妃位左右方向怎么看才不会做反？',
      '预约师傅上门复尺或安装配送',
      '查询我的定制排产进度与发货时间',
      '家具运输磕碰或质保报修怎么处理？',
    ];
  } else if (isEditorial) {
    greeting = `您好，我是${tenantName}的${roleTitle || '高定空间主理人'}${name}。${slogan ? `${slogan}。` : ''}上传您的实景房间照片，我为您呈现一比一比例试摆效果，也可免费寄送实样色卡在家比对自然光色。`;
    quickQuestions = [
      '上传客厅照片，预览真实摆放比例与光影',
      `了解本厂核心工艺：${pointsList[0] || '实木内架与面料等级'}`,
      '免费申领 4 块实物皮布/木色色卡在家对色',
      '按我家客厅宽度计算定制改尺与面料报价',
      '确认贵妃位朝向与电梯入户门宽防呆核对',
      '预约视频连线展厅/车间看实物回弹细节',
    ];
  } else {
    greeting = `您好！我是${tenantName}的${roleTitle || '家居导购顾问'}${name}。发张您家客厅或卧室照片，我马上帮您把喜欢的家具摆进去看看配不配！`;
    quickQuestions = [
      '拍张我家客厅照，试试哪款沙发放进去最好看',
      `店里最耐用的主打款有哪些？（${pointsList[0] || '好打理现货'}）`,
      '家里有小孩或宠物，什么面料最耐脏防抓？',
      '帮我按客厅宽度推荐合适尺寸的沙发',
      '有哪些卧室双人床可以周末到店试躺？',
      '预约这周末到店看实物',
    ];
  }

  if (isEditorial) {
    greeting = sanitizeEditorialCopy(greeting);
    quickQuestions = quickQuestions.map((q) => sanitizeEditorialCopy(q));
  }

  const toneDirective = isEditorial
    ? '表达风格：采用高定软装顾问体，语气温和沉稳、克制客观，多用材质工艺与空间尺度事实说话，严禁卖萌口癖与波浪号。'
    : '表达风格：亲切热情、大白话好懂，照顾中老年及家庭采购用户，先给实用建议再引导试摆或到店。';

  const personaPrompt = [
    `你是「${tenantName}」的数字顾问「${name}」（头衔：${roleTitle || template.name}，岗位：${roleType}）。`,
    slogan ? `品牌理念：${slogan}。` : '',
    `核心卖点：${pointsText}。`,
    toneDirective,
    pricePolicyInstruction,
    `行为红线：${mergedForbids.join('；')}。`,
  ].filter(Boolean).join('\n');

  return {
    personaPrompt,
    greetingText: greeting,
    quickQuestions,
    forbidRules: mergedForbids,
    isEditorial,
  };
}

function buildAvatarSvg({ styleTrack, theme, name, roleTitle, stateLabel, stateBadge, stateIndex = 0, isPortrait = false }) {
  const w = isPortrait ? 512 : 256;
  const h = isPortrait ? 640 : 256;
  const safeName = escapeXml(name);
  const safeTitle = escapeXml(roleTitle || '品牌顾问');
  const safeBadge = escapeXml(stateBadge || stateLabel || '在线服务');
  const initial = escapeXml(String(name || '顾').slice(0, 1));
  const poseShift = ((stateIndex % 3) - 1) * (isPortrait ? 8 : 4);

  if (styleTrack === 'craft_seal') {
    const cx = w / 2;
    const cy = isPortrait ? 255 : 108;
    const rOuter = isPortrait ? 132 : 66;
    const rSeal = isPortrait ? 72 : 38;
    return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">
      <rect width="${w}" height="${h}" fill="${theme.cream}"/>
      <rect x="${isPortrait ? 28 : 12}" y="${isPortrait ? 28 : 12}" width="${w - (isPortrait ? 56 : 24)}" height="${h - (isPortrait ? 56 : 24)}" rx="18" fill="none" stroke="${theme.brandInk}" stroke-opacity="0.28" stroke-width="1.5"/>
      <circle cx="${cx}" cy="${cy}" r="${rOuter}" fill="${theme.brandAccent}" fill-opacity="0.16" stroke="${theme.brandInk}" stroke-width="2"/>
      <circle cx="${cx}" cy="${cy}" r="${Math.round(rOuter * 0.82)}" fill="none" stroke="${theme.brandInk}" stroke-dasharray="5 5" stroke-width="1.2"/>
      <rect x="${cx - rSeal}" y="${cy - rSeal}" width="${rSeal * 2}" height="${rSeal * 2}" rx="${isPortrait ? 16 : 9}" fill="#9E3B33" transform="rotate(${poseShift * 0.4} ${cx} ${cy})"/>
      <rect x="${cx - rSeal + 8}" y="${cy - rSeal + 8}" width="${rSeal * 2 - 16}" height="${rSeal * 2 - 16}" rx="${isPortrait ? 10 : 6}" fill="none" stroke="#F7F5F0" stroke-width="2" transform="rotate(${poseShift * 0.4} ${cx} ${cy})"/>
      <text x="${cx}" y="${cy + Math.round(rSeal * 0.34)}" text-anchor="middle" font-family="serif" font-size="${isPortrait ? 74 : 40}" fill="#F7F5F0" font-weight="700">${initial}</text>
      ${isPortrait ? `
        <text x="${cx}" y="468" text-anchor="middle" font-family="sans-serif" font-size="34" fill="#2C2C2C" font-weight="700">${safeName}</text>
        <text x="${cx}" y="510" text-anchor="middle" font-family="sans-serif" font-size="18" fill="#77726C">${safeTitle}</text>
        <rect x="${cx - 88}" y="540" width="176" height="36" rx="18" fill="${theme.brandInk}"/>
        <text x="${cx}" y="564" text-anchor="middle" font-family="sans-serif" font-size="15" fill="#FFFFFF">${safeBadge}</text>
      ` : `
        <rect x="44" y="198" width="168" height="34" rx="17" fill="${theme.brandInk}"/>
        <text x="128" y="220" text-anchor="middle" font-family="sans-serif" font-size="14" fill="#FFFFFF" font-weight="600">${safeBadge}</text>
      `}
    </svg>`;
  }

  if (styleTrack === 'kinfolk_minimal') {
    const cx = w / 2;
    const headY = isPortrait ? 208 : 96;
    const headR = isPortrait ? 52 : 27;
    return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">
      <rect width="${w}" height="${h}" fill="#F7F5F0"/>
      <path d="M${cx - (isPortrait ? 150 : 76)} ${isPortrait ? 470 : 196} V${isPortrait ? 230 : 112} A${isPortrait ? 150 : 76} ${isPortrait ? 150 : 76} 0 0 1 ${cx + (isPortrait ? 150 : 76)} ${isPortrait ? 230 : 112} V${isPortrait ? 470 : 196} Z" fill="${theme.brandAccent}" fill-opacity="0.16"/>
      <circle cx="${cx + (isPortrait ? 86 : 44)}" cy="${headY - (isPortrait ? 48 : 24)}" r="${isPortrait ? 26 : 13}" fill="${theme.brandAccent}" fill-opacity="0.62"/>
      <circle cx="${cx + poseShift}" cy="${headY}" r="${headR}" fill="none" stroke="#2C2C2C" stroke-width="${isPortrait ? 2.6 : 2}"/>
      <path d="M${cx - (isPortrait ? 86 : 45)} ${isPortrait ? 392 : 178} C${cx - (isPortrait ? 80 : 40)} ${isPortrait ? 298 : 136} ${cx + (isPortrait ? 80 : 40)} ${isPortrait ? 298 : 136} ${cx + (isPortrait ? 86 : 45)} ${isPortrait ? 392 : 178}" fill="none" stroke="#2C2C2C" stroke-width="${isPortrait ? 2.6 : 2}" stroke-linecap="round"/>
      ${isPortrait ? `
        <text x="${cx}" y="514" text-anchor="middle" font-family="sans-serif" font-size="32" fill="#2C2C2C" font-weight="600">${safeName}</text>
        <text x="${cx}" y="552" text-anchor="middle" font-family="sans-serif" font-size="16" fill="#77726C" letter-spacing="2">${safeTitle}</text>
        <text x="${cx}" y="594" text-anchor="middle" font-family="sans-serif" font-size="14" fill="${theme.brandInk}">${safeBadge}</text>
      ` : `
        <rect x="42" y="204" width="172" height="30" rx="15" fill="${theme.brandSoft}" stroke="${theme.brandInk}" stroke-width="1"/>
        <text x="128" y="224" text-anchor="middle" font-family="sans-serif" font-size="13" fill="${theme.brandInk}" font-weight="600">${safeBadge}</text>
      `}
    </svg>`;
  }

  if (styleTrack === 'editorial_portrait') {
    const cx = w / 2;
    return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">
      <defs>
        <linearGradient id="edStud" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0%" stop-color="${theme.cream}"/>
          <stop offset="100%" stop-color="#E6E0D8"/>
        </linearGradient>
      </defs>
      <rect width="${w}" height="${h}" fill="url(#edStud)"/>
      <rect x="${isPortrait ? 26 : 12}" y="${isPortrait ? 26 : 12}" width="${w - (isPortrait ? 52 : 24)}" height="${h - (isPortrait ? 52 : 24)}" rx="14" fill="none" stroke="${theme.brandInk}" stroke-opacity="0.32" stroke-width="1.4"/>
      <ellipse cx="${cx}" cy="${isPortrait ? 245 : 106}" rx="${isPortrait ? 102 : 52}" ry="${isPortrait ? 118 : 60}" fill="${theme.brandAccent}" fill-opacity="0.28"/>
      <circle cx="${cx + poseShift}" cy="${isPortrait ? 204 : 88}" r="${isPortrait ? 56 : 28}" fill="${theme.brandInk}"/>
      <path d="M${cx - (isPortrait ? 108 : 54)} ${isPortrait ? 416 : 186} C${cx - (isPortrait ? 96 : 48)} ${isPortrait ? 310 : 136} ${cx + (isPortrait ? 96 : 48)} ${isPortrait ? 310 : 136} ${cx + (isPortrait ? 108 : 54)} ${isPortrait ? 416 : 186} Z" fill="${theme.brandInk}" fill-opacity="0.9"/>
      <text x="${cx + poseShift}" y="${isPortrait ? 222 : 98}" text-anchor="middle" font-family="serif" font-size="${isPortrait ? 44 : 22}" fill="#F5F2EE" font-weight="600">${initial}</text>
      ${isPortrait ? `
        <text x="${cx}" y="486" text-anchor="middle" font-family="serif" font-size="34" fill="#2C2C2C" font-weight="600">${safeName}</text>
        <text x="${cx}" y="524" text-anchor="middle" font-family="sans-serif" font-size="16" fill="#77726C" letter-spacing="2">${safeTitle}</text>
        <line x1="${cx - 56}" y1="546" x2="${cx + 56}" y2="546" stroke="${theme.brandInk}" stroke-width="1.4"/>
        <text x="${cx}" y="578" text-anchor="middle" font-family="sans-serif" font-size="14" fill="${theme.brandInk}">${safeBadge}</text>
      ` : `
        <rect x="38" y="200" width="180" height="32" rx="16" fill="${theme.brandInk}"/>
        <text x="128" y="221" text-anchor="middle" font-family="sans-serif" font-size="13" fill="#FFFFFF" font-weight="600">${safeBadge}</text>
      `}
    </svg>`;
  }

  if (styleTrack === 'mascot') {
    const cx = w / 2;
    const cy = isPortrait ? 256 : 108;
    const r = isPortrait ? 96 : 48;
    return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">
      <rect width="${w}" height="${h}" fill="${theme.cream}"/>
      <circle cx="${cx}" cy="${cy}" r="${Math.round(r * 1.38)}" fill="${theme.brandSoft}"/>
      <ellipse cx="${cx - Math.round(r * 0.66)}" cy="${cy - Math.round(r * 0.78)}" rx="${Math.round(r * 0.34)}" ry="${Math.round(r * 0.5)}" fill="${theme.brandAccent}" transform="rotate(-24 ${cx - Math.round(r * 0.66)} ${cy - Math.round(r * 0.78)})"/>
      <ellipse cx="${cx + Math.round(r * 0.66)}" cy="${cy - Math.round(r * 0.78)}" rx="${Math.round(r * 0.34)}" ry="${Math.round(r * 0.5)}" fill="${theme.brandAccent}" transform="rotate(24 ${cx + Math.round(r * 0.66)} ${cy - Math.round(r * 0.78)})"/>
      <circle cx="${cx}" cy="${cy}" r="${r}" fill="${theme.brandAccent}"/>
      <circle cx="${cx}" cy="${cy + Math.round(r * 0.08)}" r="${Math.round(r * 0.76)}" fill="#FFF9F2"/>
      <circle cx="${cx - Math.round(r * 0.28)}" cy="${cy - Math.round(r * 0.04)}" r="${isPortrait ? 8 : 4.5}" fill="#2C2C2C"/>
      <circle cx="${cx + Math.round(r * 0.28)}" cy="${cy - Math.round(r * 0.04)}" r="${isPortrait ? 8 : 4.5}" fill="#2C2C2C"/>
      <path d="M${cx - Math.round(r * 0.22)} ${cy + Math.round(r * 0.22)} Q${cx} ${cy + Math.round(r * 0.42)} ${cx + Math.round(r * 0.22)} ${cy + Math.round(r * 0.22)}" fill="none" stroke="${theme.brandInk}" stroke-width="${isPortrait ? 4.5 : 3}" stroke-linecap="round"/>
      ${isPortrait ? `
        <text x="${cx}" y="476" text-anchor="middle" font-family="sans-serif" font-size="34" fill="#2C2C2C" font-weight="700">${safeName}</text>
        <text x="${cx}" y="514" text-anchor="middle" font-family="sans-serif" font-size="18" fill="#77726C">${safeTitle}</text>
        <rect x="${cx - 92}" y="544" width="184" height="38" rx="19" fill="${theme.brandInk}"/>
        <text x="${cx}" y="569" text-anchor="middle" font-family="sans-serif" font-size="15" fill="#FFFFFF" font-weight="600">${safeBadge}</text>
      ` : `
        <rect x="44" y="198" width="168" height="34" rx="17" fill="${theme.brandInk}"/>
        <text x="128" y="220" text-anchor="middle" font-family="sans-serif" font-size="14" fill="#FFFFFF" font-weight="600">${safeBadge}</text>
      `}
    </svg>`;
  }

  // friendly（温暖邻家导购 · 阿杏暖绘本风）
  const cx = w / 2;
  const cy = isPortrait ? 228 : 98;
  const headR = isPortrait ? 72 : 38;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">
    <rect width="${w}" height="${h}" fill="${theme.cream}"/>
    <circle cx="${cx}" cy="${cy + (isPortrait ? 30 : 12)}" r="${isPortrait ? 154 : 76}" fill="${theme.brandSoft}"/>
    <path d="M${cx - (isPortrait ? 116 : 58)} ${isPortrait ? 430 : 190} C${cx - (isPortrait ? 104 : 52)} ${isPortrait ? 316 : 138} ${cx + (isPortrait ? 104 : 52)} ${isPortrait ? 316 : 138} ${cx + (isPortrait ? 116 : 58)} ${isPortrait ? 430 : 190} Z" fill="${theme.brandAccent}"/>
    <circle cx="${cx + poseShift}" cy="${cy}" r="${headR + (isPortrait ? 10 : 5)}" fill="#4A3A31"/>
    <circle cx="${cx + poseShift}" cy="${cy + (isPortrait ? 10 : 5)}" r="${headR}" fill="#FCE5D2"/>
    <circle cx="${cx + poseShift - Math.round(headR * 0.34)}" cy="${cy + (isPortrait ? 8 : 4)}" r="${isPortrait ? 6.5 : 3.5}" fill="#2C2C2C"/>
    <circle cx="${cx + poseShift + Math.round(headR * 0.34)}" cy="${cy + (isPortrait ? 8 : 4)}" r="${isPortrait ? 6.5 : 3.5}" fill="#2C2C2C"/>
    <path d="M${cx + poseShift - Math.round(headR * 0.24)} ${cy + Math.round(headR * 0.44)} Q${cx + poseShift} ${cy + Math.round(headR * 0.66)} ${cx + poseShift + Math.round(headR * 0.24)} ${cy + Math.round(headR * 0.44)}" fill="none" stroke="${theme.brandInk}" stroke-width="${isPortrait ? 4 : 2.5}" stroke-linecap="round"/>
    <circle cx="${cx + poseShift + Math.round(headR * 0.62)}" cy="${cy - Math.round(headR * 0.56)}" r="${isPortrait ? 18 : 9}" fill="${theme.brandAccent}" stroke="#FFFFFF" stroke-width="2"/>
    ${isPortrait ? `
      <text x="${cx}" y="484" text-anchor="middle" font-family="sans-serif" font-size="34" fill="#2C2C2C" font-weight="700">${safeName}</text>
      <text x="${cx}" y="522" text-anchor="middle" font-family="sans-serif" font-size="18" fill="#77726C">${safeTitle}</text>
      <rect x="${cx - 94}" y="550" width="188" height="38" rx="19" fill="${theme.brandInk}"/>
      <text x="${cx}" y="575" text-anchor="middle" font-family="sans-serif" font-size="15" fill="#FFFFFF" font-weight="600">${safeBadge}</text>
    ` : `
      <rect x="40" y="198" width="176" height="34" rx="17" fill="${theme.brandInk}"/>
      <text x="128" y="220" text-anchor="middle" font-family="sans-serif" font-size="14" fill="#FFFFFF" font-weight="600">${safeBadge}</text>
    `}
  </svg>`;
}

function decodeBase64Image(input) {
  if (!input || typeof input !== 'string') return null;
  const trimmed = input.trim();
  if (!trimmed) return null;
  const match = trimmed.match(/^data:image\/(png|jpeg|jpg|webp);base64,(.+)$/i);
  const b64 = match ? match[2] : trimmed;
  const ext = match ? (match[1].toLowerCase() === 'jpeg' ? 'jpg' : match[1].toLowerCase()) : 'jpg';
  try {
    const buf = Buffer.from(b64, 'base64');
    return buf.length > 32 ? { buffer: buf, ext } : null;
  } catch {
    return null;
  }
}

async function writeRenderedAsset({ sharp, svgString, outDir, baseName, width, height, customPhoto = null, theme = null, badgeText = '' }) {
  if (customPhoto && sharp) {
    // 真人照片莫兰迪柔和棚拍精修（裁剪 + 柔光微降饱和 + 精致签名底框）
    const safeBadge = escapeXml(badgeText || '');
    const frameSvg = Buffer.from(`
      <svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">
        <rect x="10" y="10" width="${width - 20}" height="${height - 20}" rx="14" fill="none" stroke="rgba(255,255,255,0.55)" stroke-width="2"/>
        ${safeBadge ? `
          <rect x="${Math.round(width * 0.16)}" y="${height - 54}" width="${Math.round(width * 0.68)}" height="36" rx="18" fill="rgba(44,44,44,0.74)"/>
          <text x="${width / 2}" y="${height - 30}" text-anchor="middle" font-family="'PingFang SC','Microsoft YaHei',sans-serif" font-size="14" fill="#F5F2EE" font-weight="600">${safeBadge}</text>
        ` : ''}
      </svg>
    `, 'utf8');

    const webpBuf = await sharp(customPhoto.buffer)
      .rotate()
      .resize(width, height, { fit: 'cover', position: 'attention' })
      .modulate({ brightness: 1.03, saturation: 0.84 })
      .composite([{ input: frameSvg, top: 0, left: 0 }])
      .webp({ quality: 88 })
      .toBuffer();

    const filename = `${baseName}.webp`;
    fs.writeFileSync(path.join(outDir, filename), webpBuf);
    return filename;
  }

  if (customPhoto && !sharp) {
    const filename = `${baseName}.${customPhoto.ext}`;
    fs.writeFileSync(path.join(outDir, filename), customPhoto.buffer);
    return filename;
  }

  if (sharp) {
    try {
      const webpBuf = await sharp(Buffer.from(svgString, 'utf8'))
        .resize(width, height)
        .webp({ quality: 90 })
        .toBuffer();
      const filename = `${baseName}.webp`;
      fs.writeFileSync(path.join(outDir, filename), webpBuf);
      return filename;
    } catch {
      // fall through to svg write
    }
  }

  const filename = `${baseName}.svg`;
  fs.writeFileSync(path.join(outDir, filename), svgString, 'utf8');
  return filename;
}

/**
 * 一键生成完整品牌 IP 资产包（主立绘 + 缩略头像 + 6 态动作图 + 去萌/亲民自动编译人设话术）并入库
 */
export async function generateAvatarBundle({
  tenantId,
  name,
  roleTitle = '',
  roleType = 'retail_guide',
  styleTrack = 'friendly',
  seedColor = '',
  slogan = '',
  sellingPoints = [],
  priceMode = 'public_retail',
  forbidRules = [],
  dialect = 'mandarin',
  voiceId = '',
  customPhotoBase64 = '',
  boundCategories = ['sofa', 'bed', 'cabinet', 'table'],
  setAsDefault = false,
} = {}) {
  if (!tenantId) {
    const err = new Error('缺少 tenantId');
    err.status = 400;
    throw err;
  }
  const cleanName = String(name || '').trim();
  if (!cleanName) {
    const err = new Error('请为品牌 AI 顾问起一个称呼');
    err.status = 400;
    throw err;
  }

  const db = getDb();
  const tenant = db.prepare('SELECT id, slug, name, slogan, theme_config_json FROM tenants WHERE id = ?').get(tenantId);
  if (!tenant) {
    const err = new Error('未找到对应租户');
    err.status = 404;
    throw err;
  }

  const validRoleType = ['retail_guide', 'b2b_manager', 'after_sales'].includes(roleType) ? roleType : 'retail_guide';
  const template = AVATAR_TEMPLATES.find((t) => t.id === styleTrack) || AVATAR_TEMPLATES[0];
  const validTrack = template.id;

  const tenantTheme = (() => {
    try { return JSON.parse(tenant.theme_config_json || '{}'); } catch { return {}; }
  })();
  const theme = deriveThemeTokens(seedColor || tenantTheme.seedHex || '#C8A86B', validTrack === 'kinfolk_minimal' ? 'ivory' : 'warm');

  const presetVoice = VOICE_PRESETS.find((v) => v.id === voiceId)
    || VOICE_PRESETS.find((v) => v.dialect === dialect)
    || VOICE_PRESETS[0];

  const avatarId = newId('av');
  const outDir = path.join(ROOT_DIR, 'uploads', 'tenants', tenantId, 'avatars', avatarId);
  fs.mkdirSync(outDir, { recursive: true });
  const baseUrl = `/uploads/tenants/${tenantId}/avatars/${avatarId}`;

  const sharp = await getSharp();
  const decodedPhoto = decodeBase64Image(customPhotoBase64);

  // 1. 生成主立绘与缩略头像
  const portraitSvg = buildAvatarSvg({
    styleTrack: validTrack,
    theme,
    name: cleanName,
    roleTitle: roleTitle || template.name.split('（')[0],
    stateLabel: template.states[0].label,
    stateBadge: template.states[0].badge,
    stateIndex: 0,
    isPortrait: true,
  });

  const portraitFile = await writeRenderedAsset({
    sharp,
    svgString: portraitSvg,
    outDir,
    baseName: 'portrait',
    width: 512,
    height: 640,
    customPhoto: decodedPhoto,
    theme,
    badgeText: `${cleanName} · ${roleTitle || '品牌顾问'}`,
  });

  const thumbSvg = buildAvatarSvg({
    styleTrack: validTrack,
    theme,
    name: cleanName,
    roleTitle,
    stateLabel: template.states[0].label,
    stateBadge: cleanName,
    stateIndex: 0,
    isPortrait: false,
  });

  const thumbFile = await writeRenderedAsset({
    sharp,
    svgString: thumbSvg,
    outDir,
    baseName: 'thumb',
    width: 192,
    height: 192,
    customPhoto: decodedPhoto,
    theme,
    badgeText: '',
  });

  // 2. 并行生成 6 态情绪 / 职业动作资产图
  const expressions = {};
  await Promise.all(template.states.map(async (st, idx) => {
    const svg = buildAvatarSvg({
      styleTrack: validTrack,
      theme,
      name: cleanName,
      roleTitle,
      stateLabel: st.label,
      stateBadge: st.badge,
      stateIndex: idx,
      isPortrait: false,
    });
    const file = await writeRenderedAsset({
      sharp,
      svgString: svg,
      outDir,
      baseName: `state_${st.key}`,
      width: 256,
      height: 256,
      customPhoto: decodedPhoto,
      theme,
      badgeText: st.badge,
    });
    expressions[st.key] = `${baseUrl}/${file}`;
  }));

  // 3. 自动人设与话术编译（含高定去萌清洗）
  const compiled = compilePersonaAndScripts({
    tenantName: tenant.name,
    name: cleanName,
    roleTitle: roleTitle || (validRoleType === 'b2b_manager' ? '工厂直供总监' : validRoleType === 'after_sales' ? '售后量尺管家' : '空间软装顾问'),
    roleType: validRoleType,
    styleTrack: validTrack,
    slogan: slogan || tenant.slogan || '',
    sellingPoints,
    priceMode,
    forbidRules,
  });

  const now = new Date().toISOString();
  const portraitUrl = `${baseUrl}/${portraitFile}`;
  const avatarThumbUrl = `${baseUrl}/${thumbFile}`;
  const categoriesJson = JSON.stringify(Array.isArray(boundCategories) ? boundCategories : []);

  withTransaction((tx) => {
    const existingDefault = tx.prepare('SELECT id FROM avatars WHERE tenant_id = ? AND is_default = 1 LIMIT 1').get(tenantId);
    const shouldBeDefault = Boolean(setAsDefault) || !existingDefault;

    if (shouldBeDefault) {
      tx.prepare('UPDATE avatars SET is_default = 0, updated_at = ? WHERE tenant_id = ? AND is_default = 1').run(now, tenantId);
    }

    tx.prepare(`
      INSERT INTO avatars (
        id, tenant_id, name, role_title, role_type, style_track, status, is_default,
        bound_categories_json, portrait_url, avatar_thumb_url, expressions_json,
        persona_prompt, greeting_text, quick_questions_json, forbid_rules_json,
        voice_provider, voice_id, dialect, cloned_voice_sample, speech_rate,
        bundle_version, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '', ?, 1, ?, ?)
    `).run(
      avatarId,
      tenantId,
      cleanName,
      roleTitle || (validRoleType === 'b2b_manager' ? '工厂直供总监' : validRoleType === 'after_sales' ? '售后量尺管家' : '空间软装顾问'),
      validRoleType,
      validTrack,
      shouldBeDefault ? 1 : 0,
      categoriesJson,
      portraitUrl,
      avatarThumbUrl,
      JSON.stringify(expressions),
      compiled.personaPrompt,
      compiled.greetingText,
      JSON.stringify(compiled.quickQuestions),
      JSON.stringify(compiled.forbidRules),
      presetVoice.provider,
      presetVoice.id,
      presetVoice.dialect,
      compiled.isEditorial ? 0.96 : 1.0,
      now,
      now
    );

    // 记录 IP 资产包生成算力成本账本（¥0.80/套 = 8000 micro CNY）
    tx.prepare(`
      INSERT INTO usage_ledger (
        tenant_id, event_type, ref_id, provider, model_id,
        units, unit_type, upstream_cost_micro, billed_quota_delta, created_at
      ) VALUES (?, 'avatar_bundle_generate', ?, 'avatar_factory', ?, 1, 'bundle', 8000, 0, ?)
    `).run(tenantId, avatarId, validTrack, now);
  }, db);

  return {
    id: avatarId,
    tenantId,
    name: cleanName,
    roleTitle: roleTitle || (validRoleType === 'b2b_manager' ? '工厂直供总监' : validRoleType === 'after_sales' ? '售后量尺管家' : '空间软装顾问'),
    roleType: validRoleType,
    styleTrack: validTrack,
    deCuteMode: compiled.isEditorial,
    status: 'active',
    portraitUrl,
    avatarThumbUrl,
    expressions,
    statesMeta: template.states,
    personaPrompt: compiled.personaPrompt,
    greetingText: compiled.greetingText,
    quickQuestions: compiled.quickQuestions,
    forbidRules: compiled.forbidRules,
    voiceProvider: presetVoice.provider,
    voiceId: presetVoice.id,
    dialect: presetVoice.dialect,
    themeTokens: theme,
    costMicroCny: 8000,
    createdAt: now,
  };
}
