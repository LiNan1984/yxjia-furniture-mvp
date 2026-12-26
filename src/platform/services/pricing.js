/**
 * 4 层动态权限价格引擎 + DTO 白名单裁剪 + 非标家具规则算价器
 *
 * 铁律：
 * - 对 C 端（guest / customer）与 LLM Tool 返回体物理剥离 wholesale_price_fen / cost_price_fen / factory_tenant_id
 * - 支持上游厂授权下游门店动态加价与取整（none / round_100 / end_99）
 * - 支持非标沙发/床具「基准母版 + 全局面料分级色卡 + 每 10cm 增减规则 + 贵妃位防呆方向确认」
 */

function parseJsonSafe(value, fallback) {
  if (value === null || value === undefined) return fallback;
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}

export const DEFAULT_FABRIC_PALETTE = [
  { code: 'A', name: 'A级纳米防猫抓科技布', surchargeRatio: 0, extraPer10cmFen: 28000 },
  { code: 'B', name: 'B级高克重雪尼尔提花', surchargeRatio: 0.15, extraPer10cmFen: 35000 },
  { code: 'C', name: 'C级超纤生态纳帕皮', surchargeRatio: 0.30, extraPer10cmFen: 42000 },
  { code: 'D', name: 'D级意大利进口头层纳帕牛皮', surchargeRatio: 0.55, extraPer10cmFen: 58000 },
];

/**
 * 零售价取整规则（输入输出均为分）
 */
export function roundPriceFen(rawFen, rounding = 'none') {
  const fen = Math.max(0, Math.round(Number(rawFen) || 0));
  if (fen === 0) return 0;

  const yuan = fen / 100;
  if (rounding === 'round_100') {
    return Math.max(100, Math.round(yuan / 100) * 100) * 100;
  }
  if (rounding === 'end_99') {
    const hundreds = Math.floor(yuan / 100);
    const targetYuan = hundreds <= 0 ? 99 : hundreds * 100 + 99;
    return targetYuan * 100;
  }
  return fen;
}

export function formatFenToYuanText(fen, { suffix = '' } = {}) {
  const n = Number(fen) || 0;
  if (n <= 0) return '到店询价';
  const yuan = Math.round(n / 100);
  return `¥${yuan.toLocaleString('zh-CN')}${suffix}`;
}

/**
 * 4 层动态权限价格引擎 + 严格白名单 DTO 裁剪
 *
 * @param {object} product - products 表行对象
 * @param {object} options
 * @param {'guest'|'customer'|'llm'|'guide'|'dealer'|'operator'|'owner'|'platform_admin'} [options.viewerRole='guest']
 * @param {boolean} [options.isLeadUnlocked=false]
 * @param {object|string} [options.tenantPricingPolicy={}]
 * @param {object|null} [options.supplyLink=null] - 上下游授权链接行（若该商品为下游门店认领）
 * @param {object|null} [options.listing=null] - store_catalog_listings 覆写行
 * @param {string} [options.dealerTier='B'] - 经销商等级（A/B/C）
 * @param {boolean} [options.passcodeUnlocked=false] - 是否已输入私密新品馆口令
 * @param {object} [options.privacyConfig={}] - 租户隐私配置（用于剥离 showroomPasscode 明文）
 */
export function formatProductForViewer(product, options = {}) {
  if (!product) return null;

  const {
    viewerRole = 'guest',
    isLeadUnlocked = false,
    tenantPricingPolicy = {},
    supplyLink = null,
    listing = null,
    dealerTier = 'B',
    passcodeUnlocked = false,
    privacyConfig = {},
  } = options;

  const policy = parseJsonSafe(tenantPricingPolicy, {}) || {};
  const isSourced = Boolean(supplyLink || listing);

  // 1. 解析基础商品零售价（若为上游认领款，优先用门店自定义价，其次用 批发价 × 倍率 + 取整）
  const baseWholesaleFen = Math.max(0, Number(product.wholesale_price_fen) || 0);
  const baseCostFen = Math.max(0, Number(product.cost_price_fen) || 0);
  const baseMinRetailFen = Math.max(0, Number(product.min_retail_price_fen) || 0);
  const baseMaxRetailFen = Math.max(0, Number(product.max_retail_price_fen) || 0);

  let effectiveRetailFen = baseMinRetailFen;
  let effectiveDisplayText = product.display_price_text || '';

  if (isSourced) {
    const customRetail = listing && listing.custom_retail_fen !== null && listing.custom_retail_fen !== undefined
      ? Number(listing.custom_retail_fen)
      : 0;
    if (customRetail > 0) {
      effectiveRetailFen = customRetail;
    } else if (baseWholesaleFen > 0) {
      const ratio = Number(supplyLink?.default_markup_ratio) > 0 ? Number(supplyLink.default_markup_ratio) : 1.8;
      const rounding = supplyLink?.price_rounding || 'end_99';
      effectiveRetailFen = roundPriceFen(baseWholesaleFen * ratio, rounding);
    } else if (baseMinRetailFen > 0) {
      effectiveRetailFen = baseMinRetailFen;
    }
    effectiveDisplayText = (listing && listing.custom_price_text)
      ? listing.custom_price_text
      : (effectiveRetailFen > 0 ? formatFenToYuanText(effectiveRetailFen, { suffix: ' 起' }) : '到店询价');
  } else if (!effectiveDisplayText) {
    effectiveDisplayText = effectiveRetailFen > 0 ? formatFenToYuanText(effectiveRetailFen, { suffix: ' 起' }) : '到店询价';
  }

  // 2. 判定 4 层价格可见权限
  const mode = policy.mode || 'public_retail'; // 'l0_blind' | 'l1_unlock_retail' | 'public_retail'
  const isEndConsumer = viewerRole === 'guest' || viewerRole === 'customer' || viewerRole === 'llm';
  const isGuide = viewerRole === 'guide';
  const isDealer = viewerRole === 'dealer';
  const isAdmin = viewerRole === 'owner' || viewerRole === 'operator' || viewerRole === 'platform_admin';

  let priceTier = 'L0_PUBLIC';
  let priceLocked = false;
  let unlockHint = '';
  let exposedRetailFen = effectiveRetailFen > 0 ? effectiveRetailFen : null;
  let exposedDisplayText = effectiveDisplayText;

  if (isEndConsumer) {
    if (mode === 'l0_blind' && !isLeadUnlocked) {
      priceTier = 'L0_BLIND';
      priceLocked = true;
      exposedRetailFen = null;
      exposedDisplayText = policy.l0Text || '留资解锁工厂直享价';
      unlockHint = policy.l1UnlockLabel || '留下手机号或完成客厅 AI 试摆，立即解锁直供估价';
    } else if (isLeadUnlocked) {
      priceTier = 'L1_UNLOCKED';
      priceLocked = false;
      if (effectiveRetailFen > 0 && (mode === 'l0_blind' || mode === 'l1_unlock_retail')) {
        exposedDisplayText = formatFenToYuanText(effectiveRetailFen, { suffix: ' 起（直享估价）' });
      }
    } else {
      priceTier = 'L0_PUBLIC';
      priceLocked = false;
    }
  } else if (isGuide) {
    priceTier = 'L2_GUIDE';
  } else if (isDealer) {
    priceTier = 'L3_DEALER';
  } else if (isAdmin) {
    priceTier = 'L4_ADMIN';
  }

  // 3. 私密展厅隔离判断
  const showroomLevel = product.showroom_level || 'public';
  const showroomLocked = isEndConsumer
    && ((showroomLevel === 'passcode' && !passcodeUnlocked) || showroomLevel === 'vip_dealer');

  // 4. 严格白名单构造输出 DTO（对 C 端和 LLM 绝对不出现 wholesale_price_fen / cost_price_fen / factory_tenant_id）
  const effectiveName = (listing && listing.custom_name) ? listing.custom_name : product.name;
  const highlights = parseJsonSafe(product.highlights_json, []);
  const styleTags = parseJsonSafe(product.style_tags_json, []);
  const materialTags = parseJsonSafe(product.material_tags_json, []);
  const sceneTags = parseJsonSafe(product.scene_tags_json, []);
  const gallery = parseJsonSafe(product.gallery_json, []);
  const craftProof = parseJsonSafe(product.craft_proof_json, {});

  const dto = {
    id: isSourced && listing?.id ? listing.id : product.id,
    productId: product.id,
    legacyCode: isSourced ? null : (product.legacy_code || null),
    categoryId: product.category_id || 'sofa',
    category: product.category_id || 'sofa',
    name: showroomLocked ? `${effectiveName.slice(0, 6)}…（私密新品馆）` : effectiveName,
    subtitle: showroomLocked ? '该款为工厂闭门新品，输入展厅口令后可查阅完整实拍与规格' : (product.subtitle || ''),
    displayPriceText: showroomLocked ? '口令解锁后查看' : exposedDisplayText,
    price: showroomLocked ? '口令解锁后查看' : exposedDisplayText,
    retailPriceFen: showroomLocked ? null : exposedRetailFen,
    maxRetailPriceFen: (!showroomLocked && !priceLocked && baseMaxRetailFen > 0 && !isSourced) ? baseMaxRetailFen : null,
    priceTier,
    priceLocked,
    showroomLocked,
    unlockHint,
    lengthMm: Number(product.length_mm) || 0,
    widthMm: Number(product.width_mm) || 0,
    heightMm: Number(product.height_mm) || 0,
    sizeText: product.size_text || '',
    size: product.size_text || '',
    description: showroomLocked ? '请向门店主理人获取 24 小时展厅口令解锁完整详情。' : (product.description || ''),
    highlights: showroomLocked ? ['原创闭门版型 · 仅对授权访客展示'] : highlights,
    styleTags,
    materialTags,
    sceneTags,
    suitableFor: product.suitable_for || '',
    placementTip: product.placement_tip || '',
    coverImage: product.cover_image || (gallery[0] || ''),
    image: product.cover_image || (gallery[0] || ''),
    gallery: showroomLocked ? [] : gallery,
    craftProof: showroomLocked ? {} : craftProof,
    showroomLevel,
    showroomLocked,
    status: product.status || 'on_sale',
    sortOrder: Number(listing?.sort_order ?? product.sort_order) || 100,
  };

  // 5. 按角色增量附加内部价格字段（绝不对 guest / customer / llm 附加）
  if (isGuide) {
    const floorRatio = Number(policy.guideFloorRatio) > 0 ? Number(policy.guideFloorRatio) : 0.85;
    dto.guideFloorPriceFen = effectiveRetailFen > 0 ? Math.round(effectiveRetailFen * floorRatio) : null;
    dto.guideFloorPriceText = dto.guideFloorPriceFen ? formatFenToYuanText(dto.guideFloorPriceFen) : '需老板特批';
  } else if (isDealer) {
    if (!isSourced && policy.allowDealer !== false && baseWholesaleFen > 0) {
      const tiers = policy.dealerTiers || { A: 0.92, B: 1.0, C: 1.08 };
      const tierMult = Number(tiers[dealerTier]) || 1.0;
      dto.dealerWholesaleFen = Math.round(baseWholesaleFen * tierMult);
      dto.dealerWholesaleText = formatFenToYuanText(dto.dealerWholesaleFen);
      dto.dealerTier = dealerTier || 'B';
    }
  } else if (isAdmin) {
    dto.isSourced = isSourced;
    if (isSourced) {
      // 下游门店老板只能看自己的进货提货价与自己设定的零售价，绝不能看上游工厂生产成本
      dto.supplyWholesaleFen = baseWholesaleFen;
      dto.supplyWholesaleText = formatFenToYuanText(baseWholesaleFen);
      dto.markupRatio = Number(supplyLink?.default_markup_ratio) || 1.8;
      dto.listingId = listing?.id || null;
      dto.sourceProductId = product.id;
    } else {
      dto.wholesalePriceFen = baseWholesaleFen;
      dto.costPriceFen = baseCostFen;
    }
  }

  // 展厅口令明文绝不允许随商品文案外泄（如副标题「展厅口令 8899 专享」）
  const exactPasscode = String(privacyConfig?.showroomPasscode || '').trim();
  if (exactPasscode && exactPasscode.length >= 3) {
    const scrub = (v) => {
      if (typeof v === 'string') return v.split(exactPasscode).join('****');
      if (Array.isArray(v)) return v.map(scrub);
      if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, val]) => [k, scrub(val)]));
      return v;
    };
    return scrub(dto);
  }

  return dto;
}

const MODULE_PRICES_FEN = {
  chaise: 120000,    // 加配贵妃躺位 +¥1,200
  ottoman: 68000,    // 配套大脚踏 +¥680
  single: 98000,     // 独立单人位模块 +¥980
  headrest: 26000,   // 可调头枕 +¥260
  armrest_tray: 32000, // 实木扶手托盘 +¥320
};

const MODULE_LABELS = {
  chaise: '贵妃躺位模块',
  ottoman: '配套独立脚踏',
  single: '独立单人位模块',
  headrest: '可调功能头枕',
  armrest_tray: '黑胡桃实木扶手托盘',
};

/**
 * 非标家具规则算价器（母版基准价 + 面料分级色卡 + 长度增减 10cm 规则 + 贵妃位防呆方向确认）
 */
export function calculateCustomFurniturePrice({
  basePriceFen,
  fabricGrade = 'A',
  extraCm = 0,
  chaiseSide = 'none',
  modules = [],
  fabricPalette = [],
} = {}) {
  const baseFen = Math.max(0, Math.round(Number(basePriceFen) || 0));
  const palette = (Array.isArray(fabricPalette) && fabricPalette.length > 0)
    ? fabricPalette
    : DEFAULT_FABRIC_PALETTE;

  const gradeCode = String(fabricGrade || 'A').trim().toUpperCase();
  const fabric = palette.find((f) => String(f.code).toUpperCase() === gradeCode) || palette[0];

  const surchargeRatio = Number(fabric?.surchargeRatio) || 0;
  const fabricSurchargeFen = Math.round(baseFen * surchargeRatio);

  const rawExtraCm = Number(extraCm) || 0;
  const clampedExtraCm = Math.max(-60, Math.min(120, Number.isFinite(rawExtraCm) ? rawExtraCm : 0));
  const steps10cm = Math.round(clampedExtraCm / 10) || 0;
  const per10cmFen = Number(fabric?.extraPer10cmFen) || 30000;
  const rawLengthDeltaFen = steps10cm * per10cmFen;
  // 减尺最多折让不超过基准价的 35%，防止异常负价（并消除 baseFen=0 时的 -0）
  const minLengthDeltaFen = -Math.round(baseFen * 0.35) || 0;
  const lengthAdjustmentFen = Math.max(minLengthDeltaFen, rawLengthDeltaFen) || 0;

  let modulesAdjustmentFen = 0;
  const moduleBreakdown = [];
  if (Array.isArray(modules)) {
    for (const item of modules) {
      const rawKey = typeof item === 'string' ? item : item?.type;
      const key = typeof rawKey === 'string' ? rawKey.trim() : '';
      // 仅认服务端白名单自有属性，阻断 constructor / toString / __proto__ 等原型链查找导致 NaN 污染总价
      if (!key || !Object.prototype.hasOwnProperty.call(MODULE_PRICES_FEN, key)) continue;
      const qty = Math.min(20, Math.max(1, Math.round(Number(item?.qty) || 1)));
      // 严禁采信客户端传入的 unitPriceFen，仅认服务端 MODULE_PRICES_FEN
      const unitFen = MODULE_PRICES_FEN[key];
      if (!Number.isFinite(unitFen) || unitFen <= 0) continue;
      const subFen = unitFen * qty;
      modulesAdjustmentFen += subFen;
      moduleBreakdown.push({
        label: `${MODULE_LABELS[key] || key} ×${qty}`,
        amountFen: subFen,
        formatted: `+${formatFenToYuanText(subFen)}`,
      });
    }
  }

  const normalizedSide = ['left', 'right', 'none'].includes(String(chaiseSide).toLowerCase())
    ? String(chaiseSide).toLowerCase()
    : 'none';

  const chaiseGuardMap = {
    left: '【方向防呆确认】人站在沙发正对面、面向沙发正看：贵妃躺位在您的左侧（左手边）',
    right: '【方向防呆确认】人站在沙发正对面、面向沙发正看：贵妃躺位在您的右侧（右手边）',
    none: '直排无贵妃位（人站沙发正对面看左右对称）',
  };

  const totalPriceFen = Math.max(0, baseFen + fabricSurchargeFen + lengthAdjustmentFen + modulesAdjustmentFen);
  const totalPriceYuan = Math.round(totalPriceFen / 100);

  const breakdown = [
    {
      label: '标准母版基准价',
      amountFen: baseFen,
      formatted: formatFenToYuanText(baseFen),
    },
    {
      label: `面料升级：${fabric.name}${surchargeRatio > 0 ? ` (+${Math.round(surchargeRatio * 100)}%)` : '（标配含）'}`,
      amountFen: fabricSurchargeFen,
      formatted: fabricSurchargeFen > 0 ? `+${formatFenToYuanText(fabricSurchargeFen)}` : '¥0',
    },
  ];

  if (steps10cm !== 0) {
    const sign = lengthAdjustmentFen >= 0 ? '+' : '-';
    breakdown.push({
      label: `非标改尺：${steps10cm > 0 ? '加长' : '缩短'} ${Math.abs(steps10cm * 10)}cm（${formatFenToYuanText(per10cmFen)}/10cm）`,
      amountFen: lengthAdjustmentFen,
      formatted: `${sign}${formatFenToYuanText(Math.abs(lengthAdjustmentFen))}`,
    });
  }

  breakdown.push(...moduleBreakdown);

  return {
    basePriceFen: baseFen,
    fabricGrade: fabric.code,
    fabricName: fabric.name,
    surchargeRatio,
    fabricSurchargeFen,
    extraCm: steps10cm * 10,
    lengthSteps10cm: steps10cm,
    lengthAdjustmentFen,
    modulesAdjustmentFen,
    totalPriceFen,
    totalPriceYuan,
    formattedTotal: formatFenToYuanText(totalPriceFen),
    chaiseSide: normalizedSide,
    chaiseGuardText: chaiseGuardMap[normalizedSide],
    elevatorCheckTip: '下单前请确认入户电梯门宽 ≥ 85cm、电梯斜角净高 ≥ 215cm，超长一体件建议拆分为模块化拼接。',
    breakdown,
  };
}
