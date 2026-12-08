/**
 * 老板语音/自然语言管店 Agent（Human-in-the-Loop 红色 Diff 确认卡 + 30 秒原子撤销）
 *
 * 铁律：
 * 1. previewVoiceCommand() 只解析与生成结构化 Diff + 回滚快照，写入 voice_admin_ops(status='preview')，绝不直接落库修改业务表！
 * 2. 严禁跨租户或零命中盲兜底：无真实核心特征词命中或存在单品同分歧义时，拒绝盲改并返回 unmatchedClauses / ambiguousCandidates。
 * 3. 高危丢零改价（跌幅 ≥ 50% 或目标价 < ¥200）强制标 high 风险 + priceAnomaly + 明确警告；相对超额降价（减幅 ≥ 原价或结果 ≤ ¥100）直接拦截。
 * 4. applyVoiceOp() 与 undoVoiceOp() 将状态/过期校验与条件更新全部收口在同一 SQLite 原子事务内，彻底防止并发双执行/双撤销。
 */

import { getDb, newId, withTransaction, safeJsonParse, buildProductSearchText } from '../db/sqlite.js';

const UNDO_WINDOW_SEC = 30;

const CN_DIGIT_MAP = {
  零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9,
};

const CN_COUNT_MAP = {
  一: 1, 两: 2, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10,
};

const GENERIC_CATEGORY_WORDS = [
  '双人床', '软床', '大床', '实木床', '悬浮床', '储物床', '电视柜', '餐边柜', '床头柜',
  '衣柜', '柜子', '餐桌椅', '餐桌', '茶几', '桌子', '沙发', '床', '柜', '桌',
];

const SPECIFIC_FEATURE_DICT = [
  '雾霾蓝', '浅灰色', '浅灰', '米白', '奶油白', '大象灰', '杏色', '焦糖色', '焦糖', '藏蓝', '深色',
  '原木', '北美黑胡桃', '黑胡桃', '实木', '落叶松', '头层牛皮', '真皮', '纳帕', '生态皮', '磨砂皮',
  '科技布', '猫抓布', '雪尼尔', '亚麻', '天鹅绒', '冰花绒', '绒布', '麻布', '布艺', '岩板',
  '新中式', '意式', '轻奢', '极简', '现代简约', '奶油风', '奶油', '美式', '宋韵', '中古', '侘寂',
  '云朵', '豆腐块', '转角', '弧形', '岛屿', '悬浮', '竹节', '提花', '燕尾榫', '榫卯', 'Baxter', 'baxter',
  '高箱', '储物', '整板', '大板', '直排', '软包', '全拆洗', '植物印花', '印花', '贵妃',
];

const VAGUE_OBJECT_RE = /^(?:东西|商品|产品|家具|货|货物|款|款式|宝贝|全部东西|所有东西|全部商品|所有商品|全部|所有|统统|全店|整类|一律|那个|这个|这款|那款|它|它们)?$/;

const BATCH_ALL_RE = /(所有|全部|统统|全店|整类|一律|全都)/;

const QUERY_SENTENCE_RE = /(?:怎么开|怎么关|怎么用|怎么设|如何开|如何关|如何设|什么状态|现在是什么|是不是开着|是不是关着|有没有开|有没有关|开了吗|关了吗|开着吗|关着吗|是多少|是什么|查看|查一下|查询|能否|能不能|可不可以|[?？]\s*$)/;

const DIMENSION_GUARD_RE = /(?:长度|宽度|高度|进深|座深|尺寸|规格|厘米|毫米|\bcm\b|\bmm\b|\d+(?:\.\d+)?\s*(?:cm|mm|厘米|毫米))/i;

const WHOLESALE_TARGET_RE = /(?:批发价|出厂价|拿货价|供货价|提货价)/;

const TRAILING_PARTICLE_RE = /(?:块钱|块|元|rmb|人民币|大洋)?\s*(?:吧|呀|啊|哦|了|哈|呗|嘛|呢|哦)?$/i;

function parseExplicitCount(text) {
  const digitMatch = String(text || '').match(/(\d+)\s*(?:款|个|件|张|套)/);
  if (digitMatch) return Math.min(50, Math.max(1, parseInt(digitMatch[1], 10)));
  const cnMatch = String(text || '').match(/([一两二三四五六七八九十])\s*(?:款|个|件|张|套)/);
  if (cnMatch && CN_COUNT_MAP[cnMatch[1]]) return CN_COUNT_MAP[cnMatch[1]];
  return null;
}

/**
 * 解析阿拉伯数字 / 千分位 / X.X万 / 中文口语金额（支持“四千九百八”=4980、“一万二”=12000、“六千八”=6800、“98块”=98）
 */
export function parseSpokenYuan(rawText) {
  const cleaned = String(rawText || '')
    .trim()
    .replace(/^[¥￥]\s*/, '')
    .replace(TRAILING_PARTICLE_RE, '')
    .replace(/\s+/g, '')
    .trim();
  if (!cleaned) return null;

  // 1) 阿拉伯数字 + 万（如 1.2万 / 2万）
  const wanArabic = cleaned.match(/^(\d+(?:\.\d{1,2})?)万$/);
  if (wanArabic) {
    const val = Math.round(parseFloat(wanArabic[1]) * 10000);
    return Number.isFinite(val) && val >= 0 ? val : null;
  }

  // 2) 纯阿拉伯数字（1-6 位，允许千分位逗号如 5,980）
  if (/^(?:\d{1,3}(?:,\d{3})+|\d{1,6})$/.test(cleaned)) {
    const val = parseInt(cleaned.replace(/,/g, ''), 10);
    return Number.isFinite(val) && val >= 0 ? val : null;
  }

  // 3) 中文口语数字（仅由中文数字字符与十百千万组成）
  if (!/^[零〇一二两三四五六七八九十百千万]+$/.test(cleaned)) {
    return null;
  }

  const unitMap = { 十: 10, 百: 100, 千: 1000, 万: 10000 };
  let total = 0;
  let section = 0;
  let num = 0;
  let hasNum = false;
  let lastUnit = 0;
  let sawZero = false;

  for (const ch of cleaned) {
    if (ch in CN_DIGIT_MAP) {
      const d = CN_DIGIT_MAP[ch];
      if (d === 0) {
        sawZero = true;
        hasNum = false;
        num = 0;
      } else {
        num = d;
        hasNum = true;
      }
      continue;
    }

    const unit = unitMap[ch];
    if (!unit) return null;

    if (unit === 10000) {
      const seg = section + (hasNum ? num : (section === 0 ? 1 : 0));
      total += seg * 10000;
      section = 0;
      num = 0;
      hasNum = false;
      lastUnit = 10000;
      sawZero = false;
    } else {
      const factor = hasNum ? num : (unit === 10 ? 1 : 0);
      if (factor === 0 && unit !== 10) return null;
      section += factor * unit;
      num = 0;
      hasNum = false;
      lastUnit = unit;
      sawZero = false;
    }
  }

  if (hasNum) {
    // 中文口语末尾省略单位补位：如“四千九百八”=4980、“一万二”=12000、“六千八”=6800、“八百五”=850
    // 若出现显式“零”（如“四千九百零八”=4908、“一万零八”=10008）则按个位相加
    if (!sawZero && lastUnit >= 100) {
      section += num * (lastUnit / 10);
    } else {
      section += num;
    }
  }

  const finalVal = total + section;
  return Number.isFinite(finalVal) && finalVal >= 0 ? finalVal : null;
}

/**
 * 解析折扣表达（打八五折 / 打8.5折 / 打85折 / 打九折 / 按7.8折）
 */
function parseDiscountRatio(rawText) {
  const s = String(rawText || '').trim();
  const m = s.match(/(?:打|按)?\s*(\d(?:\.\d)?|\d{2}|[一二两三四五六七八九]{1,2})\s*折(?:\s*(?:吧|呀|啊|哦|了|哈))?$/);
  if (!m) return null;
  const token = m[1];

  let ratio = null;
  if (/^\d(?:\.\d)?$/.test(token)) {
    ratio = parseFloat(token) / 10;
  } else if (/^\d{2}$/.test(token)) {
    ratio = parseInt(token, 10) / 100;
  } else if (token.length === 1 && CN_DIGIT_MAP[token]) {
    ratio = CN_DIGIT_MAP[token] / 10;
  } else if (token.length === 2 && CN_DIGIT_MAP[token[0]] && CN_DIGIT_MAP[token[1]]) {
    ratio = (CN_DIGIT_MAP[token[0]] * 10 + CN_DIGIT_MAP[token[1]]) / 100;
  }

  if (ratio === null || !Number.isFinite(ratio) || ratio <= 0 || ratio >= 1) return null;
  return { ratio, label: `${token}折` };
}

/**
 * 拆分复合指令：
 * - 保护「卖点：A，B，C」冒号后的完整内容不被逗号切碎
 * - 保护数字千分位逗号（如 5,980）不被切碎
 */
function splitCompoundCommand(commandText) {
  const raw = String(commandText || '').trim();
  if (!raw) return [];

  const sentences = raw
    .split(/[。；;！!\n]+/)
    .map((s) => s.trim())
    .filter((s) => s.length >= 2);

  const result = [];
  const connectorRe = /(?:[，,]\s*)?(?:然后|并且|顺便|另外|再把|还有|同时)\s*/;
  const sellPointColonRe = /(?:加卖点|增加卖点|补充卖点|加亮点|增加亮点|添加卖点)[：:]/;

  for (const sentence of sentences) {
    // 先按显式连词切分（如 "给云朵沙发加卖点：耐磨，可拆洗，顺便关闭 AI 试摆"）
    const byConnector = sentence
      .split(connectorRe)
      .map((s) => s.replace(/^[，,\s]+|[，,\s]+$/g, '').trim())
      .filter((s) => s.length >= 2);

    for (const part of byConnector) {
      if (sellPointColonRe.test(part)) {
        // 冒号后卖点完整保留，不被逗号切碎
        result.push(part);
      } else {
        // 按中文逗号或非千分位英文逗号切分
        const subParts = part
          .split(/(?:(?<!\d),(?!\d)|，)+/)
          .map((s) => s.trim())
          .filter((s) => s.length >= 2);
        result.push(...subParts);
      }
    }
  }

  return result;
}

function cleanTargetQuery(text) {
  return String(text || '')
    .replace(/^(?:请|帮我|麻烦|把|将|给|对|让|帮|替)+/, '')
    .replace(/(?:批发价|出厂价|拿货价|供货价|提货价|零售价|指导价|售价|报价|的价格|价格|标价)/g, '')
    .replace(/(?:上周|上个月|之前|原来|那几款|那两款|这两款|一款|两款|三款|四款|五款|几款|所有|全部|统统|全店|整类|一律|全都|那个|这个|这款|那款|旧的|老的|老款|旧款|先|都|全|一下|了)/g, '')
    .replace(/[\s：:]+/g, '')
    .trim();
}

function inferCategoryHint(query) {
  if (/(沙发|贵妃|转角)/.test(query)) return 'sofa';
  if (/(双人床|软床|大床|实木床|悬浮床|储物床|床)/.test(query)) return 'bed';
  if (/(电视柜|餐边柜|床头柜|衣柜|柜子|柜)/.test(query)) return 'cabinet';
  if (/(餐桌|茶几|桌子|桌)/.test(query)) return 'table';
  return '';
}

function extractBrandPrefix(rawTarget) {
  const cleaned = String(rawTarget || '')
    .replace(/^(?:请|帮我|麻烦|把|将|给|对|让|所有|全部)+/, '')
    .trim();
  const dotMatch = cleaned.match(/^([\u4e00-\u9fa5A-Za-z0-9]{2,8})[·•]/);
  if (dotMatch) return dotMatch[1];

  // 常见已知品牌专名检测（若当前租户和商品均不含该品牌词，视作他厂品牌）
  const knownBrands = ['松鹤', '慕野', '银杏', '南康松鹤', '龙江慕野'];
  for (const b of knownBrands) {
    if (cleaned.includes(b)) return b;
  }
  return '';
}

function extractSpecificTokens(rawTarget, cleanedQuery) {
  const tokens = [];
  const source = `${rawTarget || ''} ${cleanedQuery || ''}`;

  // 按长到短匹配业务特征词典，避免短词重复覆盖长词
  const sortedDict = [...SPECIFIC_FEATURE_DICT].sort((a, b) => b.length - a.length);
  let remainder = cleanedQuery || '';

  for (const kw of sortedDict) {
    if (source.toLowerCase().includes(kw.toLowerCase())) {
      if (!tokens.some((t) => t.toLowerCase().includes(kw.toLowerCase()))) {
        tokens.push(kw);
      }
      remainder = remainder.replace(new RegExp(kw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi'), ' ');
    }
  }

  // 去除品类泛词和常见停用词，提取剩余自定义款名核心词（如“云栖”、“星河”、“兰庭”）
  for (const catWord of GENERIC_CATEGORY_WORDS) {
    remainder = remainder.replace(new RegExp(catWord, 'g'), ' ');
  }
  remainder = remainder
    .replace(/(?:三人位|双人位|单人位|三人|双人|单人|全|的|款|型|形|风|色|套|张|个|件|[·•\-_/()（）])/g, ' ')
    .trim();

  const extraChunks = remainder
    .split(/\s+/)
    .map((s) => s.trim())
    .filter((s) => s.length >= 2 && !VAGUE_OBJECT_RE.test(s));

  for (const chunk of extraChunks) {
    if (!tokens.includes(chunk)) {
      tokens.push(chunk);
    }
  }

  return tokens;
}

/**
 * 在租户自有商品库中按口语关键词做严格防误伤匹配
 * - 彻底删除零命中盲兜底同品类第一款的灾难逻辑
 * - 显式支持外厂品牌排斥、核心词覆盖率门槛、单品多款同分歧义检测与批量全选
 */
function findCandidateProducts(products, rawTarget, {
  tenant = null,
  statusFilter = null,
  limit = 1,
  isBatchAll = false,
  explicitCount = null,
} = {}) {
  const rawStr = String(rawTarget || '').trim();
  const query = cleanTargetQuery(rawStr);
  const catHint = inferCategoryHint(query || rawStr);

  // 1) 泛指无目标安全拦截（如“下架全部东西”）
  if (!catHint && VAGUE_OBJECT_RE.test(query)) {
    return { matches: [], ambiguousCandidates: [], reason: 'vague_target' };
  }

  let pool = Array.isArray(products) ? products : [];
  if (statusFilter) {
    pool = pool.filter((p) => p.status === statusFilter);
  }

  // 2) 外厂品牌前缀排斥（防止 A 厂老板念到 B 厂品牌款名时误伤本厂爆款，彻底修复 G040）
  const mentionedBrand = extractBrandPrefix(rawStr);
  if (mentionedBrand) {
    const tenantName = String(tenant?.name || '');
    const brandExistsInTenant = tenantName.includes(mentionedBrand)
      || products.some((p) => String(p.name || '').includes(mentionedBrand));
    if (!brandExistsInTenant) {
      return { matches: [], ambiguousCandidates: [], reason: 'brand_not_found' };
    }
  }

  // 3) 货号精确命中（如 MY-SF-01 / MY-CB-01 / MT51#）
  const codeMatch = rawStr.match(/\b([A-Za-z]{2,4}-[A-Za-z]{2,4}-\d{1,4}|\d{2,4}#|[A-Za-z]{1,3}\d{2,4}#)\b/);
  if (codeMatch) {
    const codeUpper = codeMatch[1].toUpperCase();
    const byCode = pool.filter((p) =>
      String(p.legacy_code || '').toUpperCase() === codeUpper
      || String(p.name || '').toUpperCase().includes(codeUpper)
    );
    if (byCode.length > 0) {
      return {
        matches: byCode.slice(0, isBatchAll ? byCode.length : Math.max(1, limit)),
        ambiguousCandidates: [],
        reason: 'ok',
      };
    }
    return { matches: [], ambiguousCandidates: [], reason: 'code_not_found' };
  }

  // 4) 当指令明确提到品类（如“实木床”“沙发”“电视柜”）时严格限定在该品类内，防跨品类误伤
  if (catHint) {
    const catPool = pool.filter((p) => p.category_id === catHint);
    if (catPool.length === 0) {
      return { matches: [], ambiguousCandidates: [], reason: 'category_empty' };
    }
    pool = catPool;
  }
  if (pool.length === 0) {
    return { matches: [], ambiguousCandidates: [], reason: 'empty' };
  }

  const specificTokens = extractSpecificTokens(rawStr, query);

  // 5) 无具体区分特征词（仅说了品类，如“把所有沙发下架” vs “把那个沙发改成 3980”）
  if (specificTokens.length === 0) {
    if (!catHint) {
      return { matches: [], ambiguousCandidates: [], reason: 'no_keywords' };
    }
    if (isBatchAll) {
      return { matches: pool, ambiguousCandidates: [], reason: 'ok' };
    }
    if (explicitCount && explicitCount > 1) {
      return { matches: pool.slice(0, explicitCount), ambiguousCandidates: [], reason: 'ok' };
    }
    if (pool.length === 1) {
      return { matches: [pool[0]], ambiguousCandidates: [], reason: 'ok' };
    }
    // 单品操作但仅说泛品类且有多款在售：严禁盲改，返回歧义候选提示老板说清款名
    return {
      matches: [],
      ambiguousCandidates: pool.slice(0, 5),
      reason: 'ambiguous',
    };
  }

  // 6) 有具体识别特征词：按核心词覆盖率与名称/副标题相关度严格打分
  const queryWantsCorner = /(转角|贵妃|L形|L型)/i.test(rawStr);

  const scored = pool.map((p) => {
    const name = String(p.name || '');
    const subtitle = String(p.subtitle || '');
    const search = `${name} ${subtitle} ${p.search_text || ''}`;
    const nameLower = name.toLowerCase();
    const subtitleLower = subtitle.toLowerCase();
    const searchLower = search.toLowerCase();

    let score = 0;
    let matchedSpecific = 0;
    let strongFieldHits = 0;

    if (query && nameLower === query.toLowerCase()) {
      score += 60;
      strongFieldHits += 2;
    } else if (query && nameLower.includes(query.toLowerCase())) {
      score += 40;
      strongFieldHits += 1;
    } else if (query && query.length >= 4 && query.toLowerCase().includes(nameLower) && nameLower.length >= 4) {
      score += 36;
      strongFieldHits += 1;
    } else if (query && subtitleLower.includes(query.toLowerCase())) {
      score += 24;
      strongFieldHits += 1;
    }

    for (const tok of specificTokens) {
      const tokLower = tok.toLowerCase();
      if (nameLower.includes(tokLower)) {
        score += 18;
        matchedSpecific += 1;
        strongFieldHits += 1;
      } else if (subtitleLower.includes(tokLower)) {
        score += 14;
        matchedSpecific += 1;
        strongFieldHits += 1;
      } else if (tok === '实木' && (nameLower.includes('原木') || nameLower.includes('黑胡桃') || subtitleLower.includes('原木') || subtitleLower.includes('黑胡桃'))) {
        score += 14;
        matchedSpecific += 1;
        strongFieldHits += 1;
      } else if (searchLower.includes(tokLower)) {
        score += 4;
        matchedSpecific += 1;
      }
    }

    // 常规款微调：未指定“转角/L形/贵妃”时，主推常规直排沙发略优先于转角款
    if (catHint === 'sofa' && !queryWantsCorner && !/(转角|贵妃|L形|L型)/i.test(`${name} ${subtitle}`)) {
      score += 2;
    }

    return {
      product: p,
      score,
      matchedSpecific,
      strongFieldHits,
    };
  });

  const requiredSpecificHits = Math.max(1, Math.ceil(specificTokens.length * 0.5));
  const qualified = scored
    .filter((s) => {
      if (s.matchedSpecific < requiredSpecificHits) return false;
      // 至少需命中名称或副标题（除非全部具体特征词均命中于 search_text）
      if (s.strongFieldHits === 0 && s.matchedSpecific < specificTokens.length) return false;
      return s.score >= 12;
    })
    .sort((a, b) => b.score - a.score || (a.product.sort_order - b.product.sort_order));

  if (qualified.length === 0) {
    // 铁律：零命中绝不兜底同品类第一款！
    return { matches: [], ambiguousCandidates: [], reason: 'not_found' };
  }

  if (isBatchAll) {
    return { matches: qualified.map((s) => s.product), ambiguousCandidates: [], reason: 'ok' };
  }

  const effectiveLimit = Math.max(1, Number(limit) || 1);

  // 非批量单品操作遇到多款完全同分歧义：拒绝盲改，交给老板澄清
  if (effectiveLimit === 1 && qualified.length >= 2 && qualified[0].score === qualified[1].score) {
    const tied = qualified
      .filter((s) => s.score === qualified[0].score)
      .slice(0, 5)
      .map((s) => s.product);
    return { matches: [], ambiguousCandidates: tied, reason: 'ambiguous' };
  }

  return {
    matches: qualified.slice(0, effectiveLimit).map((s) => s.product),
    ambiguousCandidates: [],
    reason: 'ok',
  };
}

function buildPriceDiff({ product, newYuan, isWholesale = false, extraNote = '' }) {
  const oldFen = isWholesale
    ? (Number(product.wholesale_price_fen) || 0)
    : (Number(product.min_retail_price_fen) || 0);
  const oldYuan = Math.round(oldFen / 100);
  const newFen = newYuan * 100;
  const newDisplay = `¥${newYuan.toLocaleString('zh-CN')}${isWholesale ? '' : ' 起'}`;
  const dropRatio = oldFen > 0 ? (oldFen - newFen) / oldFen : 0;

  const isPriceAnomaly = dropRatio >= 0.5 || newYuan < 200;
  let riskLevel = 'medium';
  if (isWholesale || isPriceAnomaly || dropRatio >= 0.3 || Math.abs(newFen - oldFen) >= 300000) {
    riskLevel = 'high';
  }

  let warning = '';
  if (isPriceAnomaly) {
    const pctText = oldFen > 0 ? `${Math.round(dropRatio * 100)}%` : '极低';
    const zeroHint = newYuan < 200 ? '目标金额低于 ¥200，疑似语音识别少听零或口误' : `降幅达 ${pctText}（超过 50% 红线）`;
    warning = `高危大幅降价异常警告：「${product.name}」${isWholesale ? '批发价' : '售价'}拟由 ¥${oldYuan.toLocaleString('zh-CN')} 降至 ¥${newYuan.toLocaleString('zh-CN')}（${zeroHint}），请务必核对后再确认生效！`;
  } else if (isWholesale) {
    warning = `高风险提醒：正在修改「${product.name}」的工厂批发/出厂价（不影响对外零售标价），请确认无误。`;
  }

  if (isWholesale) {
    return {
      entityType: 'product',
      targetId: product.id,
      targetName: product.name,
      action: 'update_wholesale_price',
      actionLabel: '调整商品批发/出厂价',
      before: {
        wholesalePriceFen: oldFen,
        wholesalePriceText: oldFen > 0 ? `¥${oldYuan.toLocaleString('zh-CN')}` : '未设置',
      },
      after: {
        wholesalePriceFen: newFen,
        wholesalePriceText: newDisplay,
      },
      patch: {
        wholesale_price_fen: newFen,
      },
      riskLevel: 'high',
      priceAnomaly: isPriceAnomaly,
      ...(warning ? { warning } : {}),
      summary: `「${product.name}」批发/出厂价将由 ¥${oldYuan.toLocaleString('zh-CN')} 调整为 ${newDisplay}${extraNote ? `（${extraNote}）` : ''}${isPriceAnomaly ? '【高危大幅降价预警：疑似少听零】' : ''}`,
    };
  }

  return {
    entityType: 'product',
    targetId: product.id,
    targetName: product.name,
    action: 'update_price',
    actionLabel: '调整商品零售价',
    before: {
      minRetailPriceFen: oldFen,
      displayPriceText: product.display_price_text,
    },
    after: {
      minRetailPriceFen: newFen,
      displayPriceText: newDisplay,
    },
    patch: {
      min_retail_price_fen: newFen,
      max_retail_price_fen: Math.max(newFen, Number(product.max_retail_price_fen) || newFen),
      display_price_text: newDisplay,
    },
    riskLevel,
    priceAnomaly: isPriceAnomaly,
    ...(warning ? { warning } : {}),
    summary: `「${product.name}」售价将由 ${product.display_price_text || `¥${oldYuan.toLocaleString('zh-CN')}`} 调整为 ${newDisplay}${extraNote ? `（${extraNote}）` : ''}${isPriceAnomaly ? '【高危大幅降价预警：降幅异常/疑似少听零】' : ''}`,
  };
}

function parseSingleClause(clause, { tenant, workingState }) {
  const products = [...workingState.productMap.values()];
  const isQuery = QUERY_SENTENCE_RE.test(clause);

  // 1) 全店价格策略切换（例如："把全店价格隐藏改为到店询价" / "隐藏全店价格" / "公开全店零售价"）
  if (/(全店|全部|所有|门店|展厅).*(隐藏|询价|盲态|留资|公开|展示|显示).*(价|价格)|(隐藏|关闭).*(全店)?价格|改为到店询价/.test(clause)) {
    if (isQuery) {
      return { diffs: [], warnings: ['检测到价格策略状态查询句，未修改全店配置。'], ambiguousCandidates: [] };
    }
    const wantPublic = /(公开|显示|恢复|展示).*(零售价|价格|标价)/.test(clause) && !/(隐藏|询价|盲态|关闭)/.test(clause);
    const wantHide = /(隐藏|关闭|询价|盲态|留资)/.test(clause);
    if (!wantPublic && !wantHide) {
      return { diffs: [], warnings: [], ambiguousCandidates: [] };
    }

    const currentPolicy = { ...workingState.pricingPolicy };
    const nextPolicy = wantPublic
      ? { ...currentPolicy, mode: 'public_retail', l0Display: 'retail_range' }
      : {
          ...currentPolicy,
          mode: 'l0_blind',
          l0Display: 'inquiry_only',
          l0Text: clause.includes('到店询价') ? '到店询价' : '留资解锁工厂直享价',
        };
    workingState.pricingPolicy = nextPolicy;

    return {
      diffs: [{
        entityType: 'tenant_pricing_policy',
        targetId: tenant.id,
        targetName: `${tenant.name} · 全店价格策略`,
        action: wantPublic ? 'show_store_prices' : 'hide_store_prices',
        actionLabel: wantPublic ? '公开全店零售价' : '隐藏全店价格（改为询价/盲态）',
        before: { mode: currentPolicy.mode || 'public_retail', l0Text: currentPolicy.l0Text || '公开区间价' },
        after: { mode: nextPolicy.mode, l0Text: nextPolicy.l0Text || '公开区间价' },
        patch: { pricing_policy_json: JSON.stringify(nextPolicy) },
        riskLevel: 'high',
        summary: wantPublic
          ? '全店价格策略将切换为「公开零售价」'
          : `全店价格将隐藏并统一显示为「${nextPolicy.l0Text}」`,
      }],
      warnings: [],
      ambiguousCandidates: [],
    };
  }

  // 2) AI 试摆 / 防盗水印 / 私密馆口令开关（累积合并 workingState.privacyConfig，且严防查询句误关）
  if (/(试摆|ai\s*试摆|防盗水印|水印|私密馆口令|展厅口令)/i.test(clause)) {
    if (isQuery) {
      return { diffs: [], warnings: ['检测到功能状态查询句，未修改展厅隐私或试摆开关。'], ambiguousCandidates: [] };
    }
    const currentPrivacy = { ...workingState.privacyConfig };

    if (/(口令|密码)/.test(clause)) {
      const codeMatch = clause.match(/(?:改成|改为|设为|换成)\s*([0-9a-zA-Z]{4,12})/);
      if (codeMatch) {
        const nextCode = codeMatch[1];
        const nextPrivacy = { ...currentPrivacy, showroomPasscode: nextCode };
        workingState.privacyConfig = nextPrivacy;
        return {
          diffs: [{
            entityType: 'tenant_privacy_config',
            targetId: tenant.id,
            targetName: `${tenant.name} · 私密新品馆口令`,
            action: 'update_passcode',
            actionLabel: '修改私密馆口令',
            before: { showroomPasscode: currentPrivacy.showroomPasscode ? '已设置（已脱敏）' : '未设置' },
            after: { showroomPasscode: nextCode },
            patch: { privacy_config_json: JSON.stringify(nextPrivacy) },
            riskLevel: 'medium',
            summary: `私密新品馆访问口令将更新为「${nextCode}」`,
          }],
          warnings: [],
          ambiguousCandidates: [],
        };
      }
      return { diffs: [], warnings: [], ambiguousCandidates: [] };
    }

    const wantEnable = /(开启|打开|启用|恢复)/.test(clause);
    const wantDisable = /(关闭|关掉|停用|暂停|取消)/.test(clause);
    // 必须明确存在单向开/关意图，绝不默认 false 误关！
    if (wantEnable === wantDisable) {
      return { diffs: [], warnings: ['未能明确识别开启或关闭意图，未修改开关状态。'], ambiguousCandidates: [] };
    }

    if (/水印/.test(clause)) {
      const enable = wantEnable;
      const nextPrivacy = { ...currentPrivacy, watermarkEnabled: enable };
      workingState.privacyConfig = nextPrivacy;
      return {
        diffs: [{
          entityType: 'tenant_privacy_config',
          targetId: tenant.id,
          targetName: `${tenant.name} · 实名防盗图水印`,
          action: enable ? 'enable_watermark' : 'disable_watermark',
          actionLabel: enable ? '开启防盗图水印' : '关闭防盗图水印',
          before: { watermarkEnabled: Boolean(currentPrivacy.watermarkEnabled) },
          after: { watermarkEnabled: enable },
          patch: { privacy_config_json: JSON.stringify(nextPrivacy) },
          riskLevel: 'medium',
          summary: `展厅动态实名防盗水印将切换为「${enable ? '开启' : '关闭'}」`,
        }],
        warnings: [],
        ambiguousCandidates: [],
      };
    }

    if (/试摆/i.test(clause)) {
      const enable = wantEnable;
      const nextPrivacy = { ...currentPrivacy, tryonEnabled: enable };
      workingState.privacyConfig = nextPrivacy;
      return {
        diffs: [{
          entityType: 'tenant_privacy_config',
          targetId: tenant.id,
          targetName: `${tenant.name} · AI 客厅试摆功能`,
          action: enable ? 'enable_tryon' : 'disable_tryon',
          actionLabel: enable ? '开启 AI 试摆' : '暂停 AI 试摆',
          before: { tryonEnabled: currentPrivacy.tryonEnabled !== false },
          after: { tryonEnabled: enable },
          patch: { privacy_config_json: JSON.stringify(nextPrivacy) },
          riskLevel: 'medium',
          summary: `顾客端 AI 试摆功能将切换为「${enable ? '开启' : '暂停关闭'}」`,
        }],
        warnings: [],
        ambiguousCandidates: [],
      };
    }
  }

  // 3) 追加商品卖点/亮点（例如："给云朵沙发加卖点：耐磨五万次，可拆洗，防猫抓"）
  const spMatch = clause.match(/^(.*?)(?:加卖点|增加卖点|补充卖点|加亮点|增加亮点|添加卖点)[：:\s]*(.+)$/);
  if (spMatch) {
    const targetText = spMatch[1];
    const newPoint = spMatch[2].trim();
    const res = findCandidateProducts(products, targetText, { tenant, limit: 1 });
    if (res.matches.length > 0 && newPoint) {
      const p = res.matches[0];
      const prevHighlights = safeJsonParse(p.highlights_json, []);
      const nextHighlights = prevHighlights.includes(newPoint) ? prevHighlights : [...prevHighlights, newPoint];
      const nextSearchText = buildProductSearchText({ ...p, highlights: nextHighlights });

      workingState.productMap.set(p.id, {
        ...p,
        highlights_json: JSON.stringify(nextHighlights),
        search_text: nextSearchText,
      });

      return {
        diffs: [{
          entityType: 'product',
          targetId: p.id,
          targetName: p.name,
          action: 'add_highlight',
          actionLabel: '追加商品卖点',
          before: { highlights: prevHighlights },
          after: { highlights: nextHighlights },
          patch: {
            highlights_json: JSON.stringify(nextHighlights),
            search_text: nextSearchText,
          },
          riskLevel: 'low',
          summary: `「${p.name}」将新增卖点：「${newPoint}」`,
        }],
        warnings: [],
        ambiguousCandidates: [],
      };
    }
    return {
      diffs: [],
      warnings: res.reason === 'ambiguous'
        ? [`「${clause}」命中多款商品，请明确具体款名后再追加卖点。`]
        : [],
      ambiguousCandidates: res.ambiguousCandidates,
    };
  }

  // 4) 尺寸/规格修改隔离（严禁把“长度改成 320 厘米 / 尺寸改成 2800mm”误当成改零售价！）
  if (DIMENSION_GUARD_RE.test(clause)) {
    return {
      diffs: [],
      warnings: [`「${clause}」涉及商品尺寸/规格参数，语音管店已拦截以防误改售价，请在商品编辑页修改尺寸。`],
      ambiguousCandidates: [],
    };
  }

  // 5) 改价指令（支持：绝对改价 1-6位阿拉伯/中文口语/万、折扣调价、百分比调价、相对增减；严格区分批发价 vs 零售价）
  const isWholesale = WHOLESALE_TARGET_RE.test(clause);
  const isBatchAll = BATCH_ALL_RE.test(clause);

  // 5a) 折扣调价："所有沙发打八五折" / "云朵沙发打 8.5 折"
  const discountClauseMatch = clause.match(/^(.*?)\s*((?:打|按)\s*(?:\d(?:\.\d)?|\d{2}|[一二两三四五六七八九]{1,2})\s*折(?:\s*(?:吧|呀|啊|哦|了|哈))?)$/);
  // 5b) 百分比调价："云朵沙发降 10%" / "所有沙发上调 15%" / "云朵沙发降百分之十"
  const pctClauseMatch = clause.match(/^(.*?)(涨价?|加价|上调|提高|降价?|减价|下调|优惠|便宜)\s*(?:百分之\s*([零〇一二两三四五六七八九十百\d]+)|(\d+(?:\.\d+)?)\s*[%％])(?:\s*(?:吧|呀|啊|哦|了|哈))?$/);
  // 5c) 绝对改价："把云朵沙发改成 98 块" / "雾霾蓝沙发调成四千九百八吧" / "云朵沙发批发价改成 3800"
  const absClauseMatch = clause.match(/^(.*?)(?:改成|改为|调成|调价到|调价为|调到|改价为|改价到|定为|卖到?|标价为?|售价改为?)\s*[¥￥]?\s*((?:\d{1,3}(?:,\d{3})+|\d{1,6}(?:\.\d{1,2})?万?|[零〇一二两三四五六七八九十百千万]+))(?:\s*(?:块钱|块|元|rmb|人民币|大洋))?\s*(?:吧|呀|啊|哦|了|哈|呗|嘛|呢)?$/i);
  // 5d) 相对增减："云朵沙发涨价300" / "云朵沙发降价五百块钱吧"
  const relClauseMatch = !pctClauseMatch
    ? clause.match(/^(.*?)(涨价?|加价|上调|提高|降价?|减价|下调|优惠|便宜)\s*[¥￥]?\s*((?:\d{1,3}(?:,\d{3})+|\d{1,6}(?:\.\d{1,2})?万?|[零〇一二两三四五六七八九十百千万]+))(?:\s*(?:块钱|块|元|rmb|人民币|大洋))?\s*(?:吧|呀|啊|哦|了|哈|呗|嘛|呢)?$/i)
    : null;

  if (discountClauseMatch || pctClauseMatch || absClauseMatch || relClauseMatch) {
    let targetText = '';
    let priceMode = '';
    let parsedValue = null;
    let isUp = false;
    let extraNote = '';

    if (discountClauseMatch) {
      const disc = parseDiscountRatio(discountClauseMatch[2]);
      if (disc) {
        targetText = discountClauseMatch[1];
        priceMode = 'discount';
        parsedValue = disc.ratio;
        extraNote = `按${disc.label}折算`;
      }
    } else if (pctClauseMatch) {
      const pctRaw = pctClauseMatch[4] !== undefined
        ? parseFloat(pctClauseMatch[4])
        : parseSpokenYuan(pctClauseMatch[3]);
      if (Number.isFinite(pctRaw) && pctRaw > 0) {
        targetText = pctClauseMatch[1];
        priceMode = 'percent';
        parsedValue = pctRaw;
        isUp = /(涨|加|上调|提高)/.test(pctClauseMatch[2]);
        extraNote = `${isUp ? '上调' : '下调'} ${pctRaw}%`;
      }
    } else if (absClauseMatch) {
      const yuan = parseSpokenYuan(absClauseMatch[2]);
      if (yuan !== null) {
        targetText = absClauseMatch[1];
        priceMode = 'abs';
        parsedValue = yuan;
      }
    } else if (relClauseMatch) {
      const deltaYuan = parseSpokenYuan(relClauseMatch[3]);
      if (deltaYuan !== null && deltaYuan > 0) {
        targetText = relClauseMatch[1];
        priceMode = 'rel';
        parsedValue = deltaYuan;
        isUp = /(涨|加|上调|提高)/.test(relClauseMatch[2]);
      }
    }

    if (priceMode) {
      const found = findCandidateProducts(products, targetText, {
        tenant,
        statusFilter: isBatchAll ? 'on_sale' : null,
        limit: isBatchAll ? products.length : 1,
        isBatchAll,
      });

      if (found.matches.length === 0) {
        const warn = found.reason === 'ambiguous'
          ? `「${clause}」匹配到多款候选商品（${found.ambiguousCandidates.map((p) => p.name).join('、')}），请说清具体款名后再改价。`
          : '';
        return {
          diffs: [],
          warnings: warn ? [warn] : [],
          ambiguousCandidates: found.ambiguousCandidates,
        };
      }

      const outDiffs = [];
      const outWarnings = [];

      for (const p of found.matches) {
        const oldFen = isWholesale ? (Number(p.wholesale_price_fen) || 0) : (Number(p.min_retail_price_fen) || 0);
        const oldYuan = Math.round(oldFen / 100);
        let newYuan = null;

        if (priceMode === 'abs') {
          if (parsedValue <= 0) {
            outWarnings.push(`「${p.name}」目标价格必须大于 ¥0，已拒绝无效改价。`);
            continue;
          }
          newYuan = parsedValue;
        } else if (priceMode === 'rel') {
          if (!isUp) {
            // 超额降价拦截：减幅 >= 原价 或 计算结果 <= ¥100 直接拒绝，绝不静默压到 ¥100
            if (oldYuan <= 0 || parsedValue >= oldYuan || (oldYuan - parsedValue) <= 100) {
              outWarnings.push(`「${p.name}」原${isWholesale ? '批发价' : '售价'} ¥${oldYuan.toLocaleString('zh-CN')}，降价 ¥${parsedValue.toLocaleString('zh-CN')} 后 ≤ ¥100（超额降价），已拒绝执行，请核对金额！`);
              continue;
            }
          }
          newYuan = oldYuan + (isUp ? parsedValue : -parsedValue);
        } else if (priceMode === 'discount') {
          if (oldYuan <= 0) {
            outWarnings.push(`「${p.name}」暂无基准原价，无法按折扣计算，请直接指定具体金额。`);
            continue;
          }
          newYuan = Math.round(oldYuan * parsedValue);
          if (newYuan <= 100) {
            outWarnings.push(`「${p.name}」折后价 ¥${newYuan} ≤ ¥100，已安全拦截，请核对折扣比例！`);
            continue;
          }
        } else if (priceMode === 'percent') {
          if (oldYuan <= 0) {
            outWarnings.push(`「${p.name}」暂无基准原价，无法按百分比调价，请直接指定具体金额。`);
            continue;
          }
          if (!isUp && parsedValue >= 100) {
            outWarnings.push(`「${p.name}」降幅 ${parsedValue}% ≥ 100%，属于无效超额降价，已拒绝执行！`);
            continue;
          }
          newYuan = Math.round(oldYuan * (1 + (isUp ? parsedValue : -parsedValue) / 100));
          if (!isUp && newYuan <= 100) {
            outWarnings.push(`「${p.name}」按比例下调后为 ¥${newYuan} ≤ ¥100（超额降价），已拒绝执行，请核对降幅！`);
            continue;
          }
        }

        if (newYuan !== null && newYuan > 0) {
          const diff = buildPriceDiff({ product: p, newYuan, isWholesale, extraNote });
          outDiffs.push(diff);
          if (diff.warning) outWarnings.push(diff.warning);

          // 同步更新内存工作态，防止同商品后续复合指令互相覆盖
          workingState.productMap.set(p.id, {
            ...p,
            ...diff.patch,
          });
        }
      }

      return { diffs: outDiffs, warnings: outWarnings, ambiguousCandidates: [] };
    }
  }

  // 6) 上架 / 下架指令（例如："下架所有实木床" / "把上周那两款旧实木床下架了" / "上架新中式三人沙发"）
  if (/(下架|停售|撤下|上架|恢复售卖|重新开卖)/.test(clause)) {
    const isOff = /(下架|停售|撤下)/.test(clause);
    const explicitCount = parseExplicitCount(clause);
    const batchAll = BATCH_ALL_RE.test(clause);
    const targetText = clause
      .replace(/(下架了?|停售了?|撤下了?|上架了?|恢复售卖|重新开卖)/g, '')
      .trim();

    const found = findCandidateProducts(products, targetText, {
      tenant,
      statusFilter: isOff ? 'on_sale' : 'off_shelf',
      limit: batchAll ? products.length : (explicitCount || 1),
      isBatchAll: batchAll,
      explicitCount,
    });

    if (found.matches.length > 0) {
      const diffs = found.matches.map((p) => {
        const nextStatus = isOff ? 'off_shelf' : 'on_sale';
        workingState.productMap.set(p.id, { ...p, status: nextStatus });
        return {
          entityType: 'product',
          targetId: p.id,
          targetName: p.name,
          action: isOff ? 'off_shelf' : 'on_sale',
          actionLabel: isOff ? '商品下架' : '商品重新上架',
          before: { status: p.status },
          after: { status: nextStatus },
          patch: { status: nextStatus },
          riskLevel: (isOff && found.matches.length >= 2) ? 'high' : 'medium',
          summary: `「${p.name}」状态将由 ${p.status === 'on_sale' ? '在售' : '下架'} 改为 ${isOff ? '下架' : '在售'}`,
        };
      });
      return { diffs, warnings: [], ambiguousCandidates: [] };
    }

    const warn = found.reason === 'ambiguous'
      ? `「${clause}」匹配到多款候选商品（${found.ambiguousCandidates.map((p) => p.name).join('、')}），请说清具体款名或加上“所有/全部”执行批量操作。`
      : '';
    return {
      diffs: [],
      warnings: warn ? [warn] : [],
      ambiguousCandidates: found.ambiguousCandidates,
    };
  }

  // 7) 缺具体金额的模糊调价提示（如"把那个沙发便宜一点"）
  if (/(便宜|优惠|降价|涨价|调价|改价|打折)/.test(clause)) {
    return {
      diffs: [],
      warnings: [`「${clause}」未说明具体款名或明确金额/折扣，已安全忽略，请补充清晰商品名称与具体金额。`],
      ambiguousCandidates: [],
    };
  }

  return { diffs: [], warnings: [], ambiguousCandidates: [] };
}

function captureRollbackSnapshot(db, tenantId, diffs) {
  const snapshot = {
    tenant: null,
    products: {},
  };

  const needsTenant = diffs.some((d) => d.entityType === 'tenant_pricing_policy' || d.entityType === 'tenant_privacy_config');
  if (needsTenant) {
    const t = db.prepare('SELECT id, pricing_policy_json, privacy_config_json FROM tenants WHERE id = ?').get(tenantId);
    if (t) {
      snapshot.tenant = {
        id: t.id,
        pricing_policy_json: t.pricing_policy_json,
        privacy_config_json: t.privacy_config_json,
      };
    }
  }

  for (const d of diffs) {
    if (d.entityType === 'product' && !snapshot.products[d.targetId]) {
      const p = db.prepare(`
        SELECT id, min_retail_price_fen, max_retail_price_fen, wholesale_price_fen,
               display_price_text, highlights_json, search_text, status
        FROM products
        WHERE id = ? AND tenant_id = ?
      `).get(d.targetId, tenantId);
      if (p) {
        snapshot.products[d.targetId] = p;
      }
    }
  }

  return snapshot;
}

/**
 * 第一步：解析老板自然语言指令，生成红色 Diff 确认卡与回滚快照（绝不直接改业务表！）
 */
export function previewVoiceCommand({ tenantId, actorUserId = null, commandText }) {
  if (!tenantId) {
    const err = new Error('缺少 tenantId');
    err.status = 400;
    throw err;
  }
  const rawCommand = String(commandText || '').trim();
  if (!rawCommand) {
    const err = new Error('请说出或输入您想执行的管店指令');
    err.status = 400;
    throw err;
  }

  const db = getDb();
  const tenant = db.prepare('SELECT * FROM tenants WHERE id = ?').get(tenantId);
  if (!tenant) {
    const err = new Error('未找到对应租户');
    err.status = 404;
    throw err;
  }

  const products = db.prepare('SELECT * FROM products WHERE tenant_id = ? ORDER BY sort_order ASC, created_at ASC').all(tenantId);
  const clauses = splitCompoundCommand(rawCommand);

  const workingState = {
    pricingPolicy: { ...(safeJsonParse(tenant.pricing_policy_json, {}) || {}) },
    privacyConfig: { ...(safeJsonParse(tenant.privacy_config_json, {}) || {}) },
    productMap: new Map(products.map((p) => [p.id, { ...p }])),
  };

  const diffs = [];
  const unmatchedClauses = [];
  const warnings = [];
  const ambiguousMap = new Map();

  for (const clause of clauses) {
    const parsed = parseSingleClause(clause, { tenant, workingState });
    if (parsed.warnings && parsed.warnings.length > 0) {
      warnings.push(...parsed.warnings);
    }
    if (parsed.ambiguousCandidates && parsed.ambiguousCandidates.length > 0) {
      for (const c of parsed.ambiguousCandidates) {
        if (!ambiguousMap.has(c.id)) {
          ambiguousMap.set(c.id, {
            id: c.id,
            name: c.name,
            subtitle: c.subtitle || '',
            categoryId: c.category_id,
            displayPriceText: c.display_price_text || '',
            status: c.status,
          });
        }
      }
    }
    if (parsed.diffs.length > 0) {
      diffs.push(...parsed.diffs);
    } else {
      unmatchedClauses.push(clause);
    }
  }

  const ambiguousCandidates = [...ambiguousMap.values()];
  const rollbackSnapshot = captureRollbackSnapshot(db, tenantId, diffs);
  const opId = newId('vop');
  const now = new Date().toISOString();

  db.prepare(`
    INSERT INTO voice_admin_ops (
      id, tenant_id, actor_user_id, raw_command, diff_json, rollback_snapshot_json,
      status, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, 'preview', ?)
  `).run(
    opId,
    tenantId,
    actorUserId || null,
    rawCommand,
    JSON.stringify(diffs),
    JSON.stringify(rollbackSnapshot),
    now
  );

  const hasPriceAnomaly = diffs.some((d) => d.priceAnomaly === true);
  const maxRisk = diffs.some((d) => d.riskLevel === 'high')
    ? 'high'
    : (diffs.some((d) => d.riskLevel === 'medium') ? 'medium' : 'low');

  let summary;
  if (diffs.length > 0) {
    summary = hasPriceAnomaly
      ? `⚠️ 高危大幅降价警告（疑似语音少听零或异常低价）：共解析出 ${diffs.length} 项待确认变更，请务必仔细核对红色对比卡片金额后再点击确认生效（生效后支持 30 秒一键撤销）。`
      : `共解析出 ${diffs.length} 项待确认变更，请核对红色对比卡片后点击确认生效（生效后支持 30 秒一键撤销）。`;
  } else if (ambiguousCandidates.length > 0) {
    summary = `未能匹配唯一目标商品（存在 ${ambiguousCandidates.length} 款相似候选：${ambiguousCandidates.slice(0, 3).map((c) => c.name).join('、')}），请补充更清晰的款名与具体金额。`;
  } else if (warnings.length > 0) {
    summary = `未能匹配可执行变更：${warnings[0]} 请补充清晰商品名称、具体金额或操作关键词。`;
  } else {
    summary = '未能匹配到可执行的商品或店铺配置项，请补充更清晰的产品名称、具体金额或操作关键词。';
  }

  return {
    opId,
    tenantId,
    status: 'preview',
    rawCommand,
    summary,
    riskLevel: maxRisk,
    requiresConfirmation: true,
    diffs: diffs.map(({ patch, ...pub }) => pub),
    warnings,
    ambiguousCandidates,
    unmatchedClauses,
    createdAt: now,
  };
}

const ALLOWED_PRODUCT_PATCH_COLS = new Set([
  'min_retail_price_fen',
  'max_retail_price_fen',
  'wholesale_price_fen',
  'display_price_text',
  'highlights_json',
  'search_text',
  'status',
]);

/**
 * 第二步：老板确认 Diff 后在原子事务中校验状态、执行变更并标记 applied，返回 30 秒可撤销截止时间
 */
export function applyVoiceOp({ tenantId, opId }) {
  if (!tenantId || !opId) {
    const err = new Error('缺少 tenantId 或 opId');
    err.status = 400;
    throw err;
  }

  const db = getDb();
  const appliedAt = new Date();
  const undoDeadline = new Date(appliedAt.getTime() + UNDO_WINDOW_SEC * 1000).toISOString();
  const appliedAtIso = appliedAt.toISOString();

  const appliedDiffs = withTransaction((tx) => {
    const op = tx.prepare('SELECT * FROM voice_admin_ops WHERE id = ? AND tenant_id = ?').get(opId, tenantId);
    if (!op) {
      const err = new Error('未找到对应的语音管店操作单');
      err.status = 404;
      throw err;
    }
    if (op.status !== 'preview') {
      const err = new Error(`该操作单当前状态为 ${op.status}，不可重复执行`);
      err.status = 409;
      err.code = 'INVALID_OP_STATUS';
      throw err;
    }

    const diffs = safeJsonParse(op.diff_json, []);
    if (!Array.isArray(diffs) || diffs.length === 0) {
      const err = new Error('该指令没有可执行变更项');
      err.status = 400;
      throw err;
    }

    // 落库前在事务内刷新最新快照，确保回滚 100% 精确
    const freshSnapshot = captureRollbackSnapshot(tx, tenantId, diffs);

    // 先做条件状态流转并校验 changes === 1，彻底杜绝并发双执行
    const updOp = tx.prepare(`
      UPDATE voice_admin_ops
      SET status = 'applied',
          rollback_snapshot_json = ?,
          applied_at = ?,
          expires_at = ?
      WHERE id = ? AND tenant_id = ? AND status = 'preview'
    `).run(JSON.stringify(freshSnapshot), appliedAtIso, undoDeadline, opId, tenantId);

    if (updOp.changes !== 1) {
      const err = new Error('该操作单已被处理或状态已变更，不可重复执行');
      err.status = 409;
      err.code = 'INVALID_OP_STATUS';
      throw err;
    }

    for (const d of diffs) {
      const patch = d.patch || {};
      if (d.entityType === 'tenant_pricing_policy' && patch.pricing_policy_json) {
        tx.prepare('UPDATE tenants SET pricing_policy_json = ?, updated_at = ? WHERE id = ?')
          .run(patch.pricing_policy_json, appliedAtIso, tenantId);
      } else if (d.entityType === 'tenant_privacy_config' && patch.privacy_config_json) {
        tx.prepare('UPDATE tenants SET privacy_config_json = ?, updated_at = ? WHERE id = ?')
          .run(patch.privacy_config_json, appliedAtIso, tenantId);
      } else if (d.entityType === 'product') {
        const sets = [];
        const params = [];
        for (const [col, val] of Object.entries(patch)) {
          if (ALLOWED_PRODUCT_PATCH_COLS.has(col)) {
            sets.push(`${col} = ?`);
            params.push(val);
          }
        }
        if (sets.length > 0) {
          sets.push('updated_at = ?');
          params.push(appliedAtIso, d.targetId, tenantId);
          tx.prepare(`UPDATE products SET ${sets.join(', ')} WHERE id = ? AND tenant_id = ?`).run(...params);
        }
      }
    }

    return diffs;
  }, db);

  return {
    opId,
    tenantId,
    status: 'applied',
    appliedCount: appliedDiffs.length,
    diffs: appliedDiffs.map(({ patch, ...pub }) => pub),
    appliedAt: appliedAtIso,
    undoDeadline,
    undoWindowSec: UNDO_WINDOW_SEC,
  };
}

/**
 * 第三步：30 秒内一键撤销，在同一原子事务内校验状态与有效期并按 rollbackSnapshot 原样恢复数据库
 */
export function undoVoiceOp({ tenantId, opId }) {
  if (!tenantId || !opId) {
    const err = new Error('缺少 tenantId 或 opId');
    err.status = 400;
    throw err;
  }

  const db = getDb();
  const undoneAt = new Date().toISOString();

  const restoredCount = withTransaction((tx) => {
    const op = tx.prepare('SELECT * FROM voice_admin_ops WHERE id = ? AND tenant_id = ?').get(opId, tenantId);
    if (!op) {
      const err = new Error('未找到对应的语音管店操作单');
      err.status = 404;
      throw err;
    }
    if (op.status !== 'applied') {
      const err = new Error(`该操作单当前状态为 ${op.status}，无法撤销`);
      err.status = 409;
      err.code = 'INVALID_OP_STATUS';
      throw err;
    }

    if (op.expires_at && new Date(op.expires_at).getTime() < Date.now()) {
      const err = new Error('已超过 30 秒撤销窗口，请重新发起语音指令修改');
      err.status = 409;
      err.code = 'UNDO_EXPIRED';
      throw err;
    }

    const updOp = tx.prepare(`
      UPDATE voice_admin_ops
      SET status = 'undone'
      WHERE id = ? AND tenant_id = ? AND status = 'applied'
    `).run(opId, tenantId);

    if (updOp.changes !== 1) {
      const err = new Error('该操作单已撤销或状态已变更，不可重复撤销');
      err.status = 409;
      err.code = 'INVALID_OP_STATUS';
      throw err;
    }

    const snapshot = safeJsonParse(op.rollback_snapshot_json, {}) || {};
    let count = 0;

    if (snapshot.tenant && snapshot.tenant.id === tenantId) {
      tx.prepare(`
        UPDATE tenants
        SET pricing_policy_json = ?, privacy_config_json = ?, updated_at = ?
        WHERE id = ?
      `).run(
        snapshot.tenant.pricing_policy_json,
        snapshot.tenant.privacy_config_json,
        undoneAt,
        tenantId
      );
      count += 1;
    }

    const prodMap = snapshot.products || {};
    for (const [prodId, orig] of Object.entries(prodMap)) {
      const hasWholesale = Object.prototype.hasOwnProperty.call(orig, 'wholesale_price_fen');
      if (hasWholesale) {
        tx.prepare(`
          UPDATE products
          SET min_retail_price_fen = ?,
              max_retail_price_fen = ?,
              wholesale_price_fen = ?,
              display_price_text = ?,
              highlights_json = ?,
              search_text = ?,
              status = ?,
              updated_at = ?
          WHERE id = ? AND tenant_id = ?
        `).run(
          orig.min_retail_price_fen,
          orig.max_retail_price_fen,
          orig.wholesale_price_fen,
          orig.display_price_text,
          orig.highlights_json,
          orig.search_text,
          orig.status,
          undoneAt,
          prodId,
          tenantId
        );
      } else {
        tx.prepare(`
          UPDATE products
          SET min_retail_price_fen = ?,
              max_retail_price_fen = ?,
              display_price_text = ?,
              highlights_json = ?,
              search_text = ?,
              status = ?,
              updated_at = ?
          WHERE id = ? AND tenant_id = ?
        `).run(
          orig.min_retail_price_fen,
          orig.max_retail_price_fen,
          orig.display_price_text,
          orig.highlights_json,
          orig.search_text,
          orig.status,
          undoneAt,
          prodId,
          tenantId
        );
      }
      count += 1;
    }

    return count;
  }, db);

  return {
    opId,
    tenantId,
    status: 'undone',
    restoredCount,
    undoneAt,
  };
}

export function listVoiceOps(tenantId, { limit = 20 } = {}) {
  if (!tenantId) return [];
  const db = getDb();
  const rows = db.prepare(`
    SELECT id, tenant_id, actor_user_id, raw_command, diff_json, status, created_at, applied_at, expires_at
    FROM voice_admin_ops
    WHERE tenant_id = ?
    ORDER BY created_at DESC
    LIMIT ?
  `).all(tenantId, Math.min(Math.max(1, Number(limit) || 20), 100));

  return rows.map((r) => ({
    opId: r.id,
    tenantId: r.tenant_id,
    actorUserId: r.actor_user_id,
    rawCommand: r.raw_command,
    diffs: safeJsonParse(r.diff_json, []).map(({ patch, ...pub }) => pub),
    status: r.status,
    createdAt: r.created_at,
    appliedAt: r.applied_at,
    undoDeadline: r.expires_at,
  }));
}
