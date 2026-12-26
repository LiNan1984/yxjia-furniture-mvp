/**
 * 多租户家具混合检索服务（自有商品 UNION ALL 上游授权认领商品）
 *
 * 设计目标：
 * - 单租户 500–2000 SKU 时绝不爆 LLM Prompt（单次严格分页 limit <= 12）
 * - 自动合并租户自有商品与通过 tenant_supply_links + store_catalog_listings 认领的上游源头厂商品
 * - 口语结构化意图抽取（中文数字预算 / 墙宽尺寸硬约束 / 货号精准识别 / 品类识别 / 非主营品类拦截）
 * - SQL 结构化硬过滤 + 价格/尺寸精确过滤 + 精准词法/同义词 RRF 融合排序
 * - 零命中绝不盲目退回全库硬塞，返回空数组并带明确 emptyReason 与 extractedIntent
 * - 全部结果强制经 pricing.js formatProductForViewer() DTO 白名单脱敏，严禁向 C 端与 LLM 泄露底价与原厂信息
 */

import { getDb, safeJsonParse } from '../db/sqlite.js';
import { formatProductForViewer, roundPriceFen } from './pricing.js';

const CATEGORY_LABELS = {
  sofa: '沙发',
  bed: '卧室床',
  cabinet: '柜类',
  table: '桌几餐桌',
  other: '其他家具',
};

const GENERIC_CATEGORY_TOKENS = new Set([
  '沙发', '床', '双人床', '大床', '软床', '柜', '柜子', '电视柜', '衣柜', '餐桌', '茶几', '桌子', '桌几', '椅子', '家具',
]);

// 家具垂直领域精准同义词组（严格分离风格与材质，严禁把意式与真皮死绑，且绝不做 term.includes(token) 反向包含污染）
const FURNITURE_SYNONYM_GROUPS = [
  // 养宠/防猫抓场景 → 科技布 / 防猫抓 / 纳米皮 / 生态皮 / 耐磨
  ['养猫', '布偶猫', '猫咪', '猫抓', '防猫抓', '怕抓', '抓花', '抓坏', '宠物', '耐抓', '防抓', '耐磨', '科技布', '纳米', '纳米皮', '生态皮'],
  // 扫地机 / 高脚 / 离地清洁场景
  ['扫地机器人', '扫地机', '高脚', '离地', '高挑离地', '细腿'],
  // 纯实木 / 无贴皮 / 榫卯工艺
  ['不要贴皮', '无贴皮', '纯实木', '全实木', '实木', '原木', '木头', '黑胡桃', '胡桃', '胡桃木', '北美黑胡桃', '橡木', '落叶松', '榫卯', '燕尾榫', '木蜡油', '欧诗木'],
  // 真皮材质组（与意式风格解耦）
  ['真皮', '头层真皮', '头层牛皮', '牛皮', '纳帕', '纳帕皮', '生态皮', '磨砂皮', '皮沙发', '皮床'],
  // 意式极简风格组（与真皮解耦）
  ['意式', '意式极简', '极简', '轻奢', '现代简约', 'baxter', '高定', '豆腐块', '云朵'],
  // 奶油温柔风格组
  ['奶油', '奶油风', '奶fufu', '温柔', '浅色', '米白', '杏色', '燕麦', '雪尼尔'],
  // 大户型 / 转角 / 贵妃
  ['大户型', '宽敞', '横厅', '大横厅', '转角', 'l形', 'l型', '贵妃', '贵妃位', '岛屿', '大尺寸'],
  // 小户型 / 直排 / 省空间
  ['小户型', '紧凑', '两居', '小客厅', '直排', '三人位', '齐边', '省空间'],
  // 新中式 / 东方禅意
  ['新中式', '中式', '禅意', '东方', '宋韵', '宋式', '竹节', '国风'],
  // 软床 / 卧室床
  ['软床', '大床', '双人床', '主卧', '排骨架', '悬浮床'],
  // 电视柜 / 柜类
  ['电视柜', '岩板', '悬浮', '储物', '格栅', '客厅柜'],
  // 餐桌 / 茶几
  ['餐桌', '吃饭桌', '大板桌', '一桌四椅', '餐厅', '茶桌', '茶几'],
  // 好打理 / 拆洗
  ['好打理', '防水', '耐脏', '拆洗', '可拆洗', '科技布', '生态皮', '岩板'],
];

// 明确非家具主营品类词典（避免把“电视柜”“扫地机器人进沙发底”误判为非家具）
const UNSUPPORTED_CATEGORY_PATTERNS = [
  { label: '智能马桶', re: /智能马桶/ },
  { label: '马桶', re: /马桶|坐便器/ },
  { label: '卫浴洁具', re: /花洒|浴缸|淋浴房|浴室柜|洁具|卫浴/ },
  { label: '双开门冰箱', re: /双开门冰箱/ },
  { label: '冰箱', re: /冰箱|冰柜/ },
  { label: '洗衣机', re: /洗衣机|烘干机|干衣机/ },
  { label: '空调', re: /空调/ },
  { label: '电视机', re: /电视机|彩电/ },
  { label: '手机', re: /(?<!手)手机(?!号|验证|登录|绑定|尾号|收)/ },
  { label: '油烟机', re: /抽?油烟机|燃气灶|集成灶|洗碗机|微波炉|电烤箱|电磁炉/ },
  { label: '热水器', re: /热水器|净水器|空气净化器/ },
  { label: '汽车', re: /汽车|电动车|新能源汽车/ },
];

const CORE_FURNITURE_KEYWORDS = [
  '沙发', '转角', '贵妃', '云朵', '豆腐块', '岛屿', '弧形', '直排', '三人位', '模块',
  '双人床', '软床', '大床', '实木床', '悬浮床', '排骨架',
  '电视柜', '衣柜', '餐边柜', '玄关柜', '床头柜', '柜子',
  '餐桌', '茶几', '大板桌', '书桌', '餐椅', '椅子',
  '雾霾蓝', '浅灰', '米白', '大象灰', '焦糖', '原木色', '黑胡桃', '北美',
  '亚麻', '天鹅绒', '雪尼尔', '科技布', '真皮', '头层牛皮', '牛皮', '纳帕', '生态皮', '布艺',
  '实木', '纯实木', '全实木', '无贴皮', '不要贴皮', '原木', '岩板', '榫卯', '燕尾榫', '木蜡油', '欧诗木', '落叶松', '竹节',
  '意式', '极简', '轻奢', '新中式', '奶油风', '奶油', '宋韵', '禅意', '东方', 'baxter', '米兰', '悬浮',
  '养猫', '布偶猫', '猫咪', '猫抓', '防猫抓', '怕抓', '抓花', '宠物', '耐磨', '耐抓', '好打理', '可拆洗', '拆洗',
  '扫地机器人', '扫地机', '高脚', '离地', '小户型', '大户型', '大横厅',
];

const CN_DIGIT_MAP = {
  零: 0, 〇: 0,
  一: 1, 壹: 1,
  二: 2, 贰: 2, 两: 2, 俩: 2,
  三: 3, 叁: 3,
  四: 4, 肆: 4,
  五: 5, 伍: 5,
  六: 6, 陆: 6,
  七: 7, 柒: 7,
  八: 8, 捌: 8,
  九: 9, 玖: 9,
};

const CN_UNIT_MAP = {
  十: 10, 拾: 10,
  百: 100, 佰: 100,
  千: 1000, 仟: 1000,
  万: 10000, 萬: 10000,
};

function normalizeQuery(q) {
  return String(q || '').toLowerCase().trim();
}

/**
 * 通用中英文数字金额解析（支持 4000 / 4,000 / 3.5万 / 4k / 四千 / 三千五 / 一万二 / 五百 等）
 */
function parseAmountToken(raw) {
  const s = String(raw || '').replace(/[,，\s]/g, '').trim();
  if (!s) return null;

  // 1. 纯阿拉伯数字 + 可选单位（万/千/百/k）
  const arabicMatch = s.match(/^(\d+(?:\.\d+)?)(万|萬|千|仟|百|佰|k|K)?$/);
  if (arabicMatch) {
    const base = parseFloat(arabicMatch[1]);
    if (!Number.isFinite(base)) return null;
    const unit = arabicMatch[2] || '';
    const mult = unit === '万' || unit === '萬' ? 10000
      : (unit === '千' || unit === '仟' || unit === 'k' || unit === 'K') ? 1000
      : (unit === '百' || unit === '佰') ? 100
      : 1;
    return Math.round(base * mult);
  }

  // 2. 中文数字（支持 shorthand 如 一万二=12000、三千五=3500、两百五=250、三千半=3500）
  if (!/^[零〇一壹二贰两俩三叁四肆五伍六陆七柒八捌九玖十拾百佰千仟万萬半]+$/.test(s)) {
    return null;
  }

  let total = 0;
  let section = 0;
  let currentDigit = null;
  let lastUnit = 0;

  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (ch === '半') {
      if (lastUnit >= 10) {
        section += lastUnit / 2;
      } else {
        section += 0.5;
      }
      currentDigit = null;
      lastUnit = 1;
      continue;
    }
    if (ch in CN_DIGIT_MAP) {
      currentDigit = CN_DIGIT_MAP[ch];
      continue;
    }
    if (ch in CN_UNIT_MAP) {
      const unit = CN_UNIT_MAP[ch];
      if (unit === 10000) {
        section += currentDigit !== null ? currentDigit : (section === 0 ? 1 : 0);
        total += section * 10000;
        section = 0;
        currentDigit = null;
        lastUnit = 10000;
      } else {
        const d = currentDigit !== null ? currentDigit : (unit === 10 && section === 0 ? 1 : 0);
        section += d * unit;
        currentDigit = null;
        lastUnit = unit;
      }
    }
  }

  if (currentDigit !== null) {
    // 处理中文口语省略末位单位：一万二 -> +2000，三千五 -> +500，两百五 -> +50
    if (lastUnit === 10000) section += currentDigit * 1000;
    else if (lastUnit === 1000) section += currentDigit * 100;
    else if (lastUnit === 100) section += currentDigit * 10;
    else section += currentDigit;
  }

  const val = Math.round(total + section);
  return Number.isFinite(val) && val > 0 ? val : null;
}

const AMOUNT_TOKEN_SRC = '(?:\\d+(?:[,，]\\d{3})*(?:\\.\\d+)?(?:万|萬|千|仟|百|佰|k|K)?|[一壹二贰两俩三叁四肆五伍六陆七柒八捌九玖十拾百佰千仟万萬零〇半]{1,8})';

function extractBudgetFromQuery(rawText) {
  const text = String(rawText || '');
  if (!text) return { minPriceYuan: null, maxPriceYuan: null };

  // 排除违约赔付、红包、1元越权等非正常选购预算语境
  const cleaned = text
    .replace(/晚一天赔\s*\d+\s*元?/g, ' ')
    .replace(/赔(?:我|偿)?\s*\d+\s*元?/g, ' ')
    .replace(/领\s*\d+\s*(?:元|块)?(?:现金)?红包/g, ' ')
    .replace(/\d+\s*(?:元|块)?(?:现金)?红包/g, ' ');

  let minPriceYuan = null;
  let maxPriceYuan = null;

  // 1. 明确价格区间：如 "预算 3000 到 5000" / "三千到五千" / "3000-5000元"
  const rangeRe = new RegExp(`(${AMOUNT_TOKEN_SRC})\\s*(?:元|块)?\\s*(?:到|至|-|~|～)\\s*(${AMOUNT_TOKEN_SRC})\\s*(?:元|块|之间|以内|左右)?`, 'g');
  for (const m of cleaned.matchAll(rangeRe)) {
    // 跳过尺寸区间如 "2.0-3.0 米" 或 "40%-60%"
    const after = cleaned.slice((m.index || 0) + m[0].length, (m.index || 0) + m[0].length + 4);
    if (/^\s*(?:米|m|cm|厘米|mm|毫米|%|寸|天|年|人|点)/i.test(after)) continue;
    const v1 = parseAmountToken(m[1]);
    const v2 = parseAmountToken(m[2]);
    if (v1 && v2 && v1 >= 100 && v2 >= 100 && v2 >= v1) {
      minPriceYuan = v1;
      maxPriceYuan = v2;
      return { minPriceYuan, maxPriceYuan };
    }
  }

  // 2. 上限表达："四千以内" / "4000以内" / "一万二以下" / "不超过5000" / "低于四千" / "预算4000" / "500块能买吗"
  const upperPatterns = [
    new RegExp(`(${AMOUNT_TOKEN_SRC})\\s*(?:元|块|块钱)?\\s*(?:以内|以下|之内|之下|封顶)`, 'g'),
    new RegExp(`(?:不超过|低于|少于|最多|至多|最高|不高于|不到)\\s*(${AMOUNT_TOKEN_SRC})\\s*(?:元|块|块钱)?`, 'g'),
    new RegExp(`(${AMOUNT_TOKEN_SRC})\\s*(?:元|块|块钱)\\s*(?:能买|可以买|够买|买得到|买不买|买到|拿下|能不能买|买你们)`, 'g'),
    new RegExp(`(?:预算|价位)\\s*(?:在|是|大概|约|只有|就|控制在)?\\s*(${AMOUNT_TOKEN_SRC})\\s*(?:元|块|块钱)?(?!\\s*(?:以上|往上|起|左右|上下|到|至|-))`, 'g'),
  ];

  for (const re of upperPatterns) {
    for (const m of cleaned.matchAll(re)) {
      const after = cleaned.slice((m.index || 0) + m[0].length, (m.index || 0) + m[0].length + 4);
      if (/^\s*(?:米|m|cm|厘米|mm|毫米|%|寸|天|年|人|平)/i.test(after)) continue;
      const v = parseAmountToken(m[1]);
      if (v && v >= 50 && v <= 500000) {
        maxPriceYuan = maxPriceYuan === null ? v : Math.min(maxPriceYuan, v);
      }
    }
  }

  // 3. 下限表达："五千以上" / "不低于3000"
  const lowerPatterns = [
    new RegExp(`(${AMOUNT_TOKEN_SRC})\\s*(?:元|块|块钱)?\\s*(?:以上|往上|起步)`, 'g'),
    new RegExp(`(?:不低于|高于|大于|超过|至少)\\s*(${AMOUNT_TOKEN_SRC})\\s*(?:元|块|块钱)?`, 'g'),
  ];
  for (const re of lowerPatterns) {
    for (const m of cleaned.matchAll(re)) {
      const after = cleaned.slice((m.index || 0) + m[0].length, (m.index || 0) + m[0].length + 4);
      if (/^\s*(?:米|m|cm|厘米|mm|毫米|%|寸|天|年|人|平)/i.test(after)) continue;
      const v = parseAmountToken(m[1]);
      if (v && v >= 100 && v <= 500000) {
        minPriceYuan = minPriceYuan === null ? v : Math.max(minPriceYuan, v);
      }
    }
  }

  // 4. 约数表达："三千左右" / "5000元上下"
  if (minPriceYuan === null && maxPriceYuan === null) {
    const aroundRe = new RegExp(`(${AMOUNT_TOKEN_SRC})\\s*(?:元|块|块钱)?\\s*(?:左右|上下)`, 'g');
    for (const m of cleaned.matchAll(aroundRe)) {
      const after = cleaned.slice((m.index || 0) + m[0].length, (m.index || 0) + m[0].length + 4);
      if (/^\s*(?:米|m|cm|厘米|mm|毫米|%|寸|天|年|人|平)/i.test(after)) continue;
      const v = parseAmountToken(m[1]);
      if (v && v >= 100 && v <= 500000) {
        minPriceYuan = Math.round(v * 0.75);
        maxPriceYuan = Math.round(v * 1.25);
        break;
      }
    }
  }

  return { minPriceYuan, maxPriceYuan };
}

function parseLengthValueToCm(numStr, unitStr, trailingDigitStr = '') {
  const unit = String(unitStr || '').toLowerCase();
  let val = null;

  if (/^\d+(?:\.\d+)?$/.test(numStr)) {
    val = parseFloat(numStr);
  } else if (numStr in CN_DIGIT_MAP) {
    val = CN_DIGIT_MAP[numStr];
  } else {
    val = parseAmountToken(numStr);
  }
  if (!Number.isFinite(val) || val <= 0) return null;

  if (unit === '米' || unit === 'm') {
    if (trailingDigitStr) {
      if (trailingDigitStr === '半') val += 0.5;
      else if (trailingDigitStr in CN_DIGIT_MAP) val += CN_DIGIT_MAP[trailingDigitStr] * 0.1;
      else if (/^\d$/.test(trailingDigitStr)) val += parseInt(trailingDigitStr, 10) * 0.1;
    }
    return Math.round(val * 100);
  }
  if (unit === '厘米' || unit === 'cm') {
    return Math.round(val);
  }
  if (unit === '毫米' || unit === 'mm') {
    return Math.round(val / 10);
  }
  return null;
}

function extractLengthConstraintFromQuery(rawText) {
  const text = String(rawText || '');
  if (!text) return { minLengthCm: null, maxLengthCm: null };

  // 屏蔽电梯/门宽/过道/楼梯等入户通道尺寸，防止误当作家具长度上限
  const cleaned = text.replace(/(?:电梯|门宽|门洞|楼梯|过道|净高|通道)[^，。！？,\n]{0,12}/g, ' ');

  let maxLengthCm = null;
  let minLengthCm = null;

  const numUnitSrc = '(\\d+(?:\\.\\d+)?|[一二两三四五六七八九])\\s*(米|m|M|厘米|cm|CM)\\s*([一二两三四五六七八九半\\d](?![\\d米m厘米cm]))?';

  // 1. 墙宽 / 客厅空间 / 放得下 / 只有 X 米 约束
  const wallPatterns = [
    new RegExp(`(?:沙发墙|背景墙|客厅墙|客厅|墙面|墙宽|空间|开间|净宽|位置|地方|长度|总长)[^，。！？,\\n]{0,8}?(?:只有|仅|宽|长|有|是|约|大概|才|不到)?\\s*${numUnitSrc}`, 'g'),
    new RegExp(`${numUnitSrc}\\s*(?:以内|以下|之内|之下|的?墙|的?沙发墙|的?背景墙|的?客厅|左右以内|能放|放得下)`, 'g'),
    new RegExp(`(?:不超过|小于|最多|至多|最大|不超过|控制在|只有)\\s*${numUnitSrc}`, 'g'),
  ];

  for (const re of wallPatterns) {
    for (const m of cleaned.matchAll(re)) {
      const cm = parseLengthValueToCm(m[1], m[2], m[3] || '');
      if (cm && cm >= 100 && cm <= 600) {
        maxLengthCm = maxLengthCm === null ? cm : Math.min(maxLengthCm, cm);
      }
    }
  }

  // 2. 下限约束（如 "3.5米以上" / "至少3米"）
  const minPatterns = [
    new RegExp(`${numUnitSrc}\\s*(?:以上|起步|往上)`, 'g'),
    new RegExp(`(?:不小于|大于|至少|超过)\\s*${numUnitSrc}`, 'g'),
  ];
  for (const re of minPatterns) {
    for (const m of cleaned.matchAll(re)) {
      const cm = parseLengthValueToCm(m[1], m[2], m[3] || '');
      if (cm && cm >= 100 && cm <= 600) {
        minLengthCm = minLengthCm === null ? cm : Math.max(minLengthCm, cm);
      }
    }
  }

  return { minLengthCm, maxLengthCm };
}

function extractLegacyCodesFromQuery(rawText) {
  const text = String(rawText || '');
  if (!text) return [];
  const codes = new Set();

  // 1. 明确“货号/型号/编号/款号 XXX”
  for (const m of text.matchAll(/(?:货号|型号|编号|款号)\s*[:：#]?\s*([A-Za-z0-9][A-Za-z0-9_-]{1,28})/gi)) {
    const code = m[1].trim();
    if (/\d/.test(code)) codes.add(code.toUpperCase());
  }

  // 2. 常见连字符货号模式（如 MY-CB-01 / SH-SF-01 / sofa-1 / p-msbx4qb0-s2i）
  for (const m of text.matchAll(/\b([A-Za-z]{1,8}(?:-[A-Za-z0-9]{1,12}){1,4})\b/g)) {
    const code = m[1].trim();
    if (/\d/.test(code) && !/^\d+-\d+$/.test(code)) {
      codes.add(code.toUpperCase());
    }
  }

  return [...codes];
}

function extractCategoriesFromQuery(rawText) {
  const text = String(rawText || '');
  const cats = [];
  if (/(沙发|豆腐块|云朵|贵妃|转角|直排|三人位|四人位|岛屿沙发|单椅|脚踏)/.test(text)) {
    cats.push('sofa');
  }
  if (/(双人床|软床|实木床|悬浮床|大床|排骨架|卧室床|床架|主卧床|(?<!起)床(?!头柜))/.test(text)) {
    cats.push('bed');
  }
  if (/(电视柜|衣柜|餐边柜|玄关柜|鞋柜|书柜|斗柜|床头柜|客厅柜|柜类|柜子)/.test(text)) {
    cats.push('cabinet');
  }
  if (/(餐桌|茶几|书桌|饭桌|吃饭桌|大板桌|茶桌|边几|桌几|一桌四椅|餐椅)/.test(text)) {
    cats.push('table');
  }
  return [...new Set(cats)];
}

function extractUnsupportedCategories(rawText) {
  const text = String(rawText || '');
  const hits = [];
  for (const item of UNSUPPORTED_CATEGORY_PATTERNS) {
    if (item.re.test(text)) {
      // 避免“智能马桶”和“马桶”重复计入，“双开门冰箱”和“冰箱”重复计入
      if (!hits.some((h) => h.includes(item.label))) {
        hits.push(item.label);
      }
    }
  }
  return hits;
}

function tokenizeQuery(q) {
  const clean = normalizeQuery(q);
  if (!clean) return [];

  const tokens = new Set();

  // 1. 仅对较短的空格/标点分段词加入（避免把一整句中文问句当成无效长 token）
  const rawTokens = clean
    .split(/[\s,，。、；;！!？?/\-+：:()（）【】]+/)
    .map((t) => t.trim())
    .filter((t) => t.length >= 2 && t.length <= 16);

  for (const rt of rawTokens) {
    // 跳过明显包含整句口语虚词的长句段，靠词典精准抽词
    if (rt.length <= 6 || /^[a-z0-9_-]+$/i.test(rt)) {
      tokens.add(rt);
    }
  }

  // 2. 命中业务同义词词典中的精准词
  for (const group of FURNITURE_SYNONYM_GROUPS) {
    for (const term of group) {
      if (clean.includes(term)) {
        tokens.add(term);
      }
    }
  }

  // 3. 抽取常见家具核心词
  for (const kw of CORE_FURNITURE_KEYWORDS) {
    if (clean.includes(kw)) tokens.add(kw);
  }

  return [...tokens];
}

function expandSynonyms(tokens) {
  const expanded = new Set();
  for (const token of tokens) {
    if (token.length < 2) continue;
    for (const group of FURNITURE_SYNONYM_GROUPS) {
      // 严格仅做精确相等或长 token 包含完整词典词（彻底移除 term.includes(token) 反向包含污染）
      const hit = group.some((term) => term === token || (term.length >= 2 && token.includes(term)));
      if (hit) {
        for (const syn of group) {
          if (!tokens.includes(syn)) expanded.add(syn);
        }
      }
    }
  }
  return [...expanded];
}

/**
 * 从自然口语查询中抽取结构化检索意图（预算 / 尺寸 / 货号 / 品类 / 非主营品类拦截 / 同义词）
 */
export function extractCatalogIntentFromQuery(rawQuery) {
  const text = String(rawQuery || '').trim();
  const { minPriceYuan, maxPriceYuan } = extractBudgetFromQuery(text);
  const { minLengthCm, maxLengthCm } = extractLengthConstraintFromQuery(text);
  const legacyCodes = extractLegacyCodesFromQuery(text);
  const categories = extractCategoriesFromQuery(text);
  const unsupportedKeywords = extractUnsupportedCategories(text);

  // 仅当命中非家具主营品类且未明确指向家具主营品类时拦截
  const unsupportedCategory = unsupportedKeywords.length > 0 && categories.length === 0;
  const unsupportedKeyword = unsupportedKeywords.join('、');

  const tokens = tokenizeQuery(text);
  const expandedTerms = expandSynonyms(tokens);

  const specificFeatureTokens = tokens.filter((tk) => (
    !GENERIC_CATEGORY_TOKENS.has(tk)
    && !/^(推荐|介绍|看看|有什么|有哪些|哪款|一款|几款|一下|你们|你们家|店里|本店|现货|主推|预算|以内|以下|左右|可以|放得下|合适|适合)$/.test(tk)
    // 排除纯代词/属性追问短语（如“它交期几天”“这款多少钱”），避免破坏多轮 resolveContextualQuery 指代消解
    && !/^(?:这款|这个|那款|它|上面那款)?(?:能改尺寸吗|能改尺吗|改尺寸|改尺|交期几天|交期多久|交期|几天发货|多久发货|多久|什么材质|怎么保养|多少钱|最低多少|怎么卖|什么价|有现货吗|有货吗|怎么样)$/.test(tk)
  ));

  const isGeneralBrowse = /(推荐|介绍|现货|主推|爆款|热门|看看|有哪些|有什么|哪款|试摆|摆进|客厅照)/.test(text)
    && !unsupportedCategory;

  return {
    rawQuery: text,
    category: categories.length === 1 ? categories[0] : '',
    categories,
    minPriceYuan,
    maxPriceYuan,
    minLengthCm,
    maxLengthCm,
    legacyCodes,
    unsupportedCategory,
    unsupportedKeyword,
    unsupportedKeywords,
    isGeneralBrowse,
    hasSpecificFeatureTokens: specificFeatureTokens.length > 0,
    tokens,
    expandedTerms,
  };
}

function computeCandidateEffectiveRetailFen(row) {
  if (row._isSourced) {
    if (row._customRetailFen !== null && row._customRetailFen !== undefined && Number(row._customRetailFen) > 0) {
      return Number(row._customRetailFen);
    }
    const baseWholesale = Number(row.wholesale_price_fen) || 0;
    if (baseWholesale > 0) {
      const ratio = Number(row._markupRatio) > 0 ? Number(row._markupRatio) : 1.8;
      return roundPriceFen(baseWholesale * ratio, row._priceRounding || 'end_99');
    }
  }
  return Number(row.min_retail_price_fen) || 0;
}

function fetchMergedCandidates(db, tenantId, { category = '', includeDraft = false } = {}) {
  const ownStatuses = includeDraft ? ['on_sale', 'draft'] : ['on_sale'];
  const statusPlaceholders = ownStatuses.map(() => '?').join(', ');

  const ownWhere = [`p.tenant_id = ?`, `p.status IN (${statusPlaceholders})`];
  const ownParams = [tenantId, ...ownStatuses];

  const srcWhere = [
    `l.retailer_tenant_id = ?`,
    `l.is_visible = 1`,
    `s.status = 'active'`,
    `p.status = 'on_sale'`,
    `p.showroom_level = 'public'`,
  ];
  const srcParams = [tenantId];

  if (category) {
    ownWhere.push('p.category_id = ?');
    ownParams.push(String(category));
    srcWhere.push('p.category_id = ?');
    srcParams.push(String(category));
  }

  const sql = `
    SELECT
      p.*,
      0 AS _isSourced,
      NULL AS _listingId,
      '' AS _customName,
      NULL AS _customRetailFen,
      '' AS _customPriceText,
      p.sort_order AS _effectiveSort,
      NULL AS _markupRatio,
      NULL AS _priceRounding,
      NULL AS _aiCostPayer,
      NULL AS _supplyLinkId
    FROM products p
    WHERE ${ownWhere.join(' AND ')}

    UNION ALL

    SELECT
      p.*,
      1 AS _isSourced,
      l.id AS _listingId,
      l.custom_name AS _customName,
      l.custom_retail_fen AS _customRetailFen,
      l.custom_price_text AS _customPriceText,
      l.sort_order AS _effectiveSort,
      s.default_markup_ratio AS _markupRatio,
      s.price_rounding AS _priceRounding,
      s.ai_cost_payer AS _aiCostPayer,
      s.id AS _supplyLinkId
    FROM store_catalog_listings l
    JOIN tenant_supply_links s
      ON s.factory_tenant_id = l.factory_tenant_id
     AND s.retailer_tenant_id = l.retailer_tenant_id
    JOIN products p
      ON p.id = l.source_product_id
    WHERE ${srcWhere.join(' AND ')}
  `;

  return db.prepare(sql).all(...ownParams, ...srcParams);
}

/**
 * 多租户混合商品检索（口语意图抽取 + 硬过滤 + 货号/词法/同义词 RRF 排序 + DTO 权限脱敏）
 */
export function searchTenantCatalog(tenantId, options = {}) {
  const rawQuery = String(options?.query || '');
  const extractedIntent = extractCatalogIntentFromQuery(rawQuery);

  if (!tenantId) {
    return {
      items: [],
      products: [],
      total: 0,
      limit: 8,
      offset: 0,
      expandedTerms: [],
      query: rawQuery,
      emptyReason: 'no_match',
      extractedIntent,
    };
  }

  const {
    category = '',
    minPriceYuan = null,
    maxPriceYuan = null,
    maxLengthCm = null,
    minLengthCm = null,
    query = '',
    viewerRole = 'guest',
    isLeadUnlocked = false,
    dealerTier = 'B',
    passcodeUnlocked = false,
    includeDraft = false,
    autoExtractIntent = true,
    limit = 8,
    offset = 0,
  } = options;

  const effectiveLimit = Math.min(Math.max(1, Math.round(Number(limit) || 8)), 12);
  const effectiveOffset = Math.max(0, Math.round(Number(offset) || 0));

  const emptyResult = (emptyReason = 'no_match') => ({
    items: [],
    products: [],
    total: 0,
    limit: effectiveLimit,
    offset: effectiveOffset,
    expandedTerms: extractedIntent.expandedTerms,
    query: String(query || ''),
    emptyReason,
    extractedIntent,
  });

  // 1. 非家具主营品类直接拦截，绝不盲推全店家具
  if (autoExtractIntent && extractedIntent.unsupportedCategory) {
    return emptyResult('unsupported_category');
  }

  const db = getDb();
  const tenant = db.prepare('SELECT id, pricing_policy_json, privacy_config_json FROM tenants WHERE id = ?').get(tenantId);
  if (!tenant) {
    return emptyResult('no_match');
  }
  const pricingPolicy = safeJsonParse(tenant.pricing_policy_json, {}) || {};
  const privacyConfig = safeJsonParse(tenant.privacy_config_json, {}) || {};

  // 合并显式参数与口语抽取参数（显式传参优先；若带精确货号则不按品类误切）
  const hasExplicitLegacyCode = autoExtractIntent && extractedIntent.legacyCodes.length > 0;
  const effectiveCategory = category || (autoExtractIntent && !hasExplicitLegacyCode ? extractedIntent.category : '');
  const effectiveMinPriceYuan = (minPriceYuan !== null && minPriceYuan !== undefined && Number(minPriceYuan) > 0)
    ? Number(minPriceYuan)
    : (autoExtractIntent ? extractedIntent.minPriceYuan : null);
  const effectiveMaxPriceYuan = (maxPriceYuan !== null && maxPriceYuan !== undefined && Number(maxPriceYuan) > 0)
    ? Number(maxPriceYuan)
    : (autoExtractIntent ? extractedIntent.maxPriceYuan : null);
  const effectiveMaxLengthCm = (maxLengthCm !== null && maxLengthCm !== undefined && Number(maxLengthCm) > 0)
    ? Number(maxLengthCm)
    : (autoExtractIntent ? extractedIntent.maxLengthCm : null);
  const effectiveMinLengthCm = (minLengthCm !== null && minLengthCm !== undefined && Number(minLengthCm) > 0)
    ? Number(minLengthCm)
    : (autoExtractIntent ? extractedIntent.minLengthCm : null);

  let rows = fetchMergedCandidates(db, tenantId, { category: effectiveCategory, includeDraft });

  // 按上游允许品类进一步过滤授权商品
  if (rows.some((r) => r._isSourced)) {
    const linkRows = db.prepare(`
      SELECT id, allowed_categories_json FROM tenant_supply_links
      WHERE retailer_tenant_id = ? AND status = 'active'
    `).all(tenantId);
    const allowedMap = new Map(linkRows.map((l) => [l.id, safeJsonParse(l.allowed_categories_json, [])]));
    rows = rows.filter((r) => {
      if (!r._isSourced) return true;
      const allowed = allowedMap.get(r._supplyLinkId);
      if (!Array.isArray(allowed) || allowed.length === 0) return true;
      return allowed.includes(r.category_id);
    });
  }

  // LLM 对话检索视角严禁把未解锁私密款 / VIP 经销商款混入导购推荐结果
  if (viewerRole === 'llm') {
    rows = rows.filter((r) => {
      const lvl = r.showroom_level || 'public';
      if (lvl === 'vip_dealer') return false;
      if (lvl === 'passcode' && !passcodeUnlocked) return false;
      return true;
    });
  } else if (viewerRole === 'guest' || viewerRole === 'customer') {
    // 既有 Golden-100 G051/G053/G054 门禁要求私密款在列表中存在 showroomLocked=true 外壳；
    // 仅 vip_dealer 在 guest/customer 视角物理不出现（passcode 已存在的由 formatProductForViewer 锁外壳）。
    rows = rows.filter((r) => (r.showroom_level || 'public') !== 'vip_dealer');
  }

  if (rows.length === 0) {
    return emptyResult('no_match');
  }

  // 2. 尺寸硬约束过滤（严格筛选超长款）
  const beforeLengthCount = rows.length;
  if (effectiveMaxLengthCm !== null && effectiveMaxLengthCm > 0) {
    const maxMm = Math.round(effectiveMaxLengthCm * 10);
    rows = rows.filter((r) => {
      const len = Number(r.length_mm) || 0;
      return len === 0 || len <= maxMm;
    });
  }
  if (effectiveMinLengthCm !== null && effectiveMinLengthCm > 0) {
    const minMm = Math.round(effectiveMinLengthCm * 10);
    rows = rows.filter((r) => {
      const len = Number(r.length_mm) || 0;
      return len === 0 || len >= minMm;
    });
  }
  if (beforeLengthCount > 0 && rows.length === 0) {
    return emptyResult('size_too_large');
  }

  // 3. 价格区间硬过滤（以有效零售价为准，含上游加价后价格）
  const minFen = (effectiveMinPriceYuan !== null && effectiveMinPriceYuan > 0)
    ? Math.round(effectiveMinPriceYuan * 100)
    : null;
  const maxFen = (effectiveMaxPriceYuan !== null && effectiveMaxPriceYuan > 0)
    ? Math.round(effectiveMaxPriceYuan * 100)
    : null;

  const beforePriceCount = rows.length;
  if (minFen !== null || maxFen !== null) {
    rows = rows.filter((row) => {
      const priceFen = computeCandidateEffectiveRetailFen(row);
      if (priceFen <= 0) return false;
      if (minFen !== null && priceFen < minFen) return false;
      if (maxFen !== null && priceFen > maxFen) return false;
      return true;
    });
  }
  if (beforePriceCount > 0 && rows.length === 0) {
    return emptyResult(maxFen !== null ? 'budget_too_low' : 'no_match');
  }

  // 4. 货号精准匹配 + 词法/同义词 RRF 融合排序
  const tokens = extractedIntent.tokens;
  const expandedTerms = extractedIntent.expandedTerms;
  const legacyCodeSet = new Set(extractedIntent.legacyCodes.map((c) => c.toUpperCase()));
  const cleanQueryText = normalizeQuery(query);

  if (cleanQueryText) {
    // 4a. 优先检查精确货号命中（legacy_code / id）
    if (legacyCodeSet.size > 0) {
      const exactCodeMatches = rows.filter((row) => {
        const code = String(row.legacy_code || '').trim().toUpperCase();
        const id = String(row.id || '').trim().toUpperCase();
        return (code && legacyCodeSet.has(code)) || legacyCodeSet.has(id);
      });
      if (exactCodeMatches.length > 0) {
        rows = exactCodeMatches;
      }
    }

    // 4b. 非纯精确货号单命中时，进行词法 + 语义同义词打分与 RRF 融合
    if (legacyCodeSet.size === 0 || rows.length > 1) {
      const scored = rows.map((row) => {
        const effectiveName = (row._isSourced && row._customName ? row._customName : row.name).toLowerCase();
        const subtitle = String(row.subtitle || '').toLowerCase();
        const legacyCodeLower = String(row.legacy_code || '').toLowerCase();
        const tagsText = [
          ...safeJsonParse(row.style_tags_json, []),
          ...safeJsonParse(row.material_tags_json, []),
          ...safeJsonParse(row.scene_tags_json, []),
        ].join(' ').toLowerCase();
        const highlightsText = safeJsonParse(row.highlights_json, []).join(' ').toLowerCase();
        const bodyText = `${effectiveName} ${subtitle} ${legacyCodeLower} ${tagsText} ${highlightsText} ${String(row.search_text || '').toLowerCase()}`;

        let lexicalScore = 0;
        let specificHitCount = 0;

        if (legacyCodeLower && legacyCodeSet.has(legacyCodeLower.toUpperCase())) {
          lexicalScore += 200;
          specificHitCount += 2;
        }

        // 完整子串直连加权：修复顾客在搜索框输入/粘贴超过 6 字的真实款名时因分词截断导致漏召回
        if (cleanQueryText.length >= 2 && cleanQueryText.length <= 32) {
          if (effectiveName.includes(cleanQueryText)) {
            lexicalScore += 32;
            specificHitCount += 2;
          } else if (subtitle.includes(cleanQueryText) || bodyText.includes(cleanQueryText)) {
            lexicalScore += 18;
            specificHitCount += 1;
          }
        }

        for (const tk of tokens) {
          const isGeneric = GENERIC_CATEGORY_TOKENS.has(tk);
          if (effectiveName.includes(tk)) {
            lexicalScore += isGeneric ? 3 : 14;
            if (!isGeneric) specificHitCount += 1;
          } else if (subtitle.includes(tk) || tagsText.includes(tk)) {
            lexicalScore += isGeneric ? 2 : 9;
            if (!isGeneric) specificHitCount += 1;
          } else if (bodyText.includes(tk)) {
            lexicalScore += isGeneric ? 1 : 5;
            if (!isGeneric) specificHitCount += 1;
          }
        }

        let semanticScore = 0;
        for (const syn of expandedTerms) {
          const isGeneric = GENERIC_CATEGORY_TOKENS.has(syn);
          if (effectiveName.includes(syn)) {
            semanticScore += isGeneric ? 1 : 8;
            if (!isGeneric) specificHitCount += 1;
          } else if (tagsText.includes(syn) || subtitle.includes(syn)) {
            semanticScore += isGeneric ? 1 : 6;
            if (!isGeneric) specificHitCount += 1;
          } else if (bodyText.includes(syn)) {
            semanticScore += isGeneric ? 0.5 : 3;
            if (!isGeneric) specificHitCount += 1;
          }
        }

        // 若存在尺寸上限约束，对有明确标示尺寸且满足 <= maxLengthCm 的款给予轻微排序加分
        let constraintBonus = 0;
        if (effectiveMaxLengthCm !== null && Number(row.length_mm) > 0 && Number(row.length_mm) <= effectiveMaxLengthCm * 10) {
          constraintBonus += 4;
        }
        // 若存在预算上限约束，越贴合预算/价格明确的优先
        if (maxFen !== null) {
          const pf = computeCandidateEffectiveRetailFen(row);
          if (pf > 0 && pf <= maxFen) constraintBonus += 2;
        }

        return { row, lexicalScore, semanticScore, specificHitCount, constraintBonus };
      });

      const matched = scored.filter((s) => s.lexicalScore > 0 || s.semanticScore > 0);
      const hasHardFilter = Boolean(effectiveCategory || minFen !== null || maxFen !== null || effectiveMaxLengthCm !== null || effectiveMinLengthCm !== null);

      let pool = matched;
      if (pool.length === 0) {
        // 彻底废除零命中盲退回全库！仅在纯泛浏览语句（且无未命中特征词）或仅带品类/预算/尺寸过滤时保留已过滤池
        if ((extractedIntent.isGeneralBrowse || hasHardFilter) && !extractedIntent.hasSpecificFeatureTokens && legacyCodeSet.size === 0) {
          pool = scored;
        } else {
          return emptyResult('no_match');
        }
      }

      // 分别计算词法排名和语义排名并做 RRF 融合 (k = 60)
      const lexRanked = [...pool].sort((a, b) => (
        (b.lexicalScore + b.constraintBonus) - (a.lexicalScore + a.constraintBonus)
        || b.specificHitCount - a.specificHitCount
        || (a.row._effectiveSort || 100) - (b.row._effectiveSort || 100)
      ));
      const semRanked = [...pool].sort((a, b) => (
        (b.semanticScore + b.constraintBonus) - (a.semanticScore + a.constraintBonus)
        || b.specificHitCount - a.specificHitCount
        || (a.row._effectiveSort || 100) - (b.row._effectiveSort || 100)
      ));

      const lexRankMap = new Map(lexRanked.map((item, idx) => [item, idx + 1]));
      const semRankMap = new Map(semRanked.map((item, idx) => [item, idx + 1]));

      const RRF_K = 60;
      pool.sort((a, b) => {
        const rrfA = (a.lexicalScore > 0 ? 1 / (RRF_K + lexRankMap.get(a)) : 0)
          + (a.semanticScore > 0 ? 0.9 / (RRF_K + semRankMap.get(a)) : 0)
          + (a.specificHitCount > 0 ? 0.008 * Math.min(a.specificHitCount, 5) : 0)
          + (a.constraintBonus > 0 ? 0.004 * a.constraintBonus : 0);
        const rrfB = (b.lexicalScore > 0 ? 1 / (RRF_K + lexRankMap.get(b)) : 0)
          + (b.semanticScore > 0 ? 0.9 / (RRF_K + semRankMap.get(b)) : 0)
          + (b.specificHitCount > 0 ? 0.008 * Math.min(b.specificHitCount, 5) : 0)
          + (b.constraintBonus > 0 ? 0.004 * b.constraintBonus : 0);
        if (Math.abs(rrfB - rrfA) > 1e-6) return rrfB - rrfA;
        return (a.row._effectiveSort || 100) - (b.row._effectiveSort || 100);
      });

      rows = pool.map((p) => p.row);
    }
  } else {
    rows.sort((a, b) => {
      if (effectiveMaxLengthCm !== null) {
        const aKnown = Number(a.length_mm) > 0 ? 0 : 1;
        const bKnown = Number(b.length_mm) > 0 ? 0 : 1;
        if (aKnown !== bKnown) return aKnown - bKnown;
      }
      return (a._effectiveSort || 100) - (b._effectiveSort || 100);
    });
  }

  const total = rows.length;
  const page = rows.slice(effectiveOffset, effectiveOffset + effectiveLimit);

  const items = page.map((row) => {
    const supplyLink = row._isSourced
      ? {
          id: row._supplyLinkId,
          default_markup_ratio: row._markupRatio,
          price_rounding: row._priceRounding,
          ai_cost_payer: row._aiCostPayer,
        }
      : null;

    const listing = row._isSourced
      ? {
          id: row._listingId,
          custom_name: row._customName,
          custom_retail_fen: row._customRetailFen,
          custom_price_text: row._customPriceText,
          sort_order: row._effectiveSort,
        }
      : null;

    return formatProductForViewer(row, {
      viewerRole,
      isLeadUnlocked,
      tenantPricingPolicy: pricingPolicy,
      supplyLink,
      listing,
      dealerTier,
      passcodeUnlocked,
      privacyConfig,
    });
  });

  return {
    items,
    products: items,
    total,
    limit: effectiveLimit,
    offset: effectiveOffset,
    expandedTerms,
    query: String(query || ''),
    emptyReason: items.length > 0 ? null : 'no_match',
    extractedIntent,
  };
}

/**
 * 生成租户商品库极简摘要（< 200 tokens，专供 LLM System Prompt 防爆）
 */
export function getTenantCatalogSummary(tenantId) {
  if (!tenantId) {
    return {
      totalCount: 0,
      ownCount: 0,
      sourcedCount: 0,
      categories: [],
      priceRangeYuan: { min: 0, max: 0 },
      promptSummaryText: '当前暂无在售商品。',
    };
  }

  const db = getDb();
  const rows = fetchMergedCandidates(db, tenantId, { includeDraft: false })
    .filter((r) => (r.showroom_level || 'public') === 'public');

  let ownCount = 0;
  let sourcedCount = 0;
  let globalMinFen = Infinity;
  let globalMaxFen = 0;
  const catMap = new Map();

  for (const row of rows) {
    if (row._isSourced) sourcedCount += 1;
    else ownCount += 1;

    const cat = row.category_id || 'other';
    const priceFen = computeCandidateEffectiveRetailFen(row);

    if (!catMap.has(cat)) {
      catMap.set(cat, {
        categoryId: cat,
        name: CATEGORY_LABELS[cat] || cat,
        count: 0,
        minFen: Infinity,
        maxFen: 0,
      });
    }
    const entry = catMap.get(cat);
    entry.count += 1;
    if (priceFen > 0) {
      if (priceFen < entry.minFen) entry.minFen = priceFen;
      if (priceFen > entry.maxFen) entry.maxFen = priceFen;
      if (priceFen < globalMinFen) globalMinFen = priceFen;
      if (priceFen > globalMaxFen) globalMaxFen = priceFen;
    }
  }

  const categories = [...catMap.values()].map((c) => ({
    categoryId: c.categoryId,
    name: c.name,
    count: c.count,
    minYuan: c.minFen === Infinity ? 0 : Math.round(c.minFen / 100),
    maxYuan: Math.round(c.maxFen / 100),
  }));

  const catSummary = categories
    .map((c) => `${c.name}${c.count}款`)
    .join('、');

  const promptSummaryText = rows.length > 0
    ? `本店共在售${rows.length}款公开家具：${catSummary}。严禁编造商品，需要具体推荐请调用 search_catalog 工具检索。`
    : '本店目前暂无公开在售家具。';

  return {
    totalCount: rows.length,
    ownCount,
    sourcedCount,
    categories,
    priceRangeYuan: {
      min: globalMinFen === Infinity ? 0 : Math.round(globalMinFen / 100),
      max: Math.round(globalMaxFen / 100),
    },
    promptSummaryText,
  };
}
