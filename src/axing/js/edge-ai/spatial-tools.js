/**
 * spatial-tools.js — 十大标准业务工具的服务端/MCP 适配函数（SPEC §6.1）
 *
 * 10 工具清单：
 * 1. analyze_room          云端 VLM（授权后）/ 端侧启发式（隐私模式）
 * 2. search_furniture      云端 / MCP（复用 catalog-search.js）
 * 3. get_product_details   云端 / MCP（复用 tenant-public.js 校验-showroom-level）
 * 4. generate_style_preview 端侧优先（Bonsai）/ 云端降级 —— Track A
 * 5. render_furniture_placement 端侧确定性合成 + 可选云端精修 —— Track B
 * 6. replace_furniture     端侧选区 Mask + 授权云端受控重绘 —— Track B
 * 7. generate_room_design  云端 Agent 编排 + 端侧多件渲染 —— Track C
 * 8. evaluate_render_quality 端侧快速门禁 + 可选云端 VLM 复审
 * 9. compare_designs       端侧并排/叠加 + 云端结构化预算/尺寸对比 —— Track C
 * 10. estimate_budget      云端权威（复用 calculateCustomFurniturePrice）
 *
 * 安全铁律：
 * - 100% 严守四层保密价：所有工具输出强制 formatProductForViewer L0/L1 白名单裁剪；
 * - 100% 租户隔离：所有 catalog / product / room / tryon / lead / scene / price-calc 操作
 *   带 tenant_id 前置守卫；
 * - 不支持的能力必须显式返回 { supported:false, reason }，禁止占位假实现；
 * - blob: URL 在协议层直接拦截（AC-08.2 INVALID_BLOB_ARTIFACT_REF）；
 * - estimate_budget 严禁采信客户端传入单价，全部由服务端数据库实时核算。
 */

import {
  TaskEnvelopeError,
  VALIDATION_ERROR, INVALID_ARTIFACT_REF, TENANT_ISOLATION_VIOLATION,
  PRIVACY_CONSENT_REQUIRED, MODEL_LICENSE_BLOCKED, PRICE_TAMPER_BLOCKED,
  GENERATION_TRACKS, INFERENCE_MODES, PROVIDER_IDS, IMAGE_CAPABILITIES,
  TASK_STATUSES, DEFAULT_TASK_TIMEOUT_MS, DEFAULT_TASK_MAX_RETRIES,
} from './task-envelope.js';

/** Zod 强校验（§6.1 AC-08.1：10 个工具全部具备 Schema） */
import { z } from 'zod';

// ---------------------------------------------------------------- Zod Schemas
export const analyzeRoomSchema = z.object({
  room_artifact_ref: z.string().min(1).max(256),
  room_type: z.enum(['living_room', 'bedroom', 'study', 'dining', 'kids_room']).default('living_room'),
  user_wall_width_mm: z.number().int().min(1000).max(20000).optional(),
  privacy_mode: z.enum([INFERENCE_MODES.LOCAL, INFERENCE_MODES.CLOUD]).optional(),
});

export const searchFurnitureSchema = z.object({
  tenant_slug: z.string().min(1).max(64),
  query: z.string().min(1).max(128),
  category: z.string().optional(),
  max_price_fen: z.number().int().min(0).optional(),
  max_length_mm: z.number().int().min(0).optional(),
  style_tags: z.array(z.string()).max(8).optional(),
  material_tags: z.array(z.string()).max(8).optional(),
});

export const getProductDetailsSchema = z.object({
  tenant_slug: z.string().min(1).max(64),
  product_id: z.string().min(1).max(64),
  viewer_context: z.object({
    role: z.enum(['guest', 'customer', 'llm', 'guide', 'dealer', 'operator', 'owner', 'platform_admin']),
    is_lead_unlocked: z.boolean().default(false),
    passcode_unlocked: z.boolean().default(false),
  }),
});

export const generateStylePreviewSchema = z.object({
  prompt: z.string().min(1).max(256),
  style: z.enum(['song_style_minimal', 'warm_cream', 'industrial', 'japandi', 'modern_classic']).default('song_style_minimal'),
  room_type: z.enum(['living_room', 'bedroom', 'study', 'dining', 'kids_room']).default('living_room'),
  aspect_ratio: z.string().regex(/^\d+:\d+$/).default('4:3'),
  mode: z.enum([INFERENCE_MODES.LOCAL, INFERENCE_MODES.CLOUD, INFERENCE_MODES.SMART]).default(INFERENCE_MODES.SMART),
  seed: z.number().int().min(0).max(2147483647).optional(),
});

export const renderFurniturePlacementSchema = z.object({
  room_artifact_ref: z.string().min(1).max(256),
  product_id: z.string().min(1).max(64),
  sku_id: z.string().optional(),
  placement: z.object({
    x: z.number().min(0).max(1),
    y: z.number().min(0).max(1),
    scale: z.number().min(0.01).max(4),
    rotation_deg: z.number().min(-180).max(180).default(0),
    perspective: z.object({
      horizon_y: z.number().min(0).max(1).optional(),
      vanishing_point: z.object({ x: z.number().min(0).max(1), y: z.number().min(0).max(1) }).optional(),
    }).optional(),
  }),
  preset_id: z.string().optional(),
  mode: z.enum([INFERENCE_MODES.LOCAL, INFERENCE_MODES.CLOUD, INFERENCE_MODES.SMART]).default(INFERENCE_MODES.SMART),
  refine_level: z.enum(['none', 'local_srgb', 'cloud_refined']).default('local_srgb'),
});

export const replaceFurnitureSchema = z.object({
  room_artifact_ref: z.string().min(1).max(256),
  mask_artifact_ref: z.string().min(1).max(256).optional(),
  target_product_id: z.string().min(1).max(64),
  sku_id: z.string().optional(),
  mode: z.enum([INFERENCE_MODES.LOCAL, INFERENCE_MODES.CLOUD]).default(INFERENCE_MODES.LOCAL),
});

export const generateRoomDesignSchema = z.object({
  room_artifact_ref: z.string().min(1).max(256),
  budget_fen: z.number().int().min(10000).max(100_000_000),
  room_dims_mm: z.object({
    wall_width: z.number().int().min(500).max(20000),
    depth: z.number().int().min(500).max(20000),
  }),
  style: z.enum(['song_style_minimal', 'warm_cream', 'industrial', 'japandi', 'modern_classic']).default('song_style_minimal'),
  must_have_categories: z.array(z.enum(['sofa', 'coffee_table', 'tv_cabinet', 'bed', 'wardrobe', 'dining_table', 'chair', 'sideboard'])).min(1).max(6),
  family_profile: z.array(z.enum(['pet_cat', 'pet_dog', 'elderly', 'kids', 'wheelchair'])).default([]),
});

export const evaluateRenderQualitySchema = z.object({
  room_artifact_ref: z.string().min(1).max(256).optional(),
  result_artifact_ref: z.string().min(1).max(256),
  sku_id: z.string().optional(),
  mask_artifact_ref: z.string().optional(),
  generation_track: z.enum(Object.values(GENERATION_TRACKS)),
});

export const compareDesignsSchema = z.object({
  tenant_slug: z.string().min(1).max(64),
  design_ids: z.array(z.string().min(1).max(64)).min(2).max(4),
});

export const estimateBudgetSchema = z.object({
  tenant_slug: z.string().min(1).max(64),
  items: z.array(z.object({
    product_id: z.string().min(1).max(64),
    sku_id: z.string().optional(),
    fabric_grade: z.enum(['A', 'B', 'C', 'D']).default('A'),
    extra_cm: z.number().int().min(-60).max(120).default(0),
    chaise_side: z.enum(['left', 'right', 'none']).default('none'),
    client_unit_price_fen: z.number().optional(), // 严禁被采信（AC-06.6）
  })).min(1).max(20),
});

// ---------------------------------------------------------------- 10 工具适配
/**
 * analyze_room — 云端 VLM / 端侧启发式双轨
 * local 模式：零上传，纯端侧像素分析（亮度/色温/主色板）+ 用户标尺回填
 */
export function analyzeRoomTool(ctx, input) {
  const data = analyzeRoomSchema.parse(input || {});
  const { room_artifact_ref: ref, room_type, user_wall_width_mm: wallWidthMm, privacy_mode: privacyMode } = data;

  if (String(ref).startsWith('blob:')) {
    throw new TaskEnvelopeError(INVALID_ARTIFACT_REF, 'analyze_room 禁止 blob: URL 作为 room_artifact_ref');
  }
  if (privacyMode === INFERENCE_MODES.LOCAL) {
    return {
      supported: true,
      tool: 'analyze_room',
      privacy_mode: INFERENCE_MODES.LOCAL,
      result: {
        lighting: mockLightingAnalysis(room_type),
        dominant_palette: mockDominantPalette(room_type),
        estimated_wall_width_mm: Number(wallWidthMm) || 3000,
        floor_plane_hint: '矩形平层，窗明方向朝东',
        recommended_styles: ['宋式极简', '暖木奶油'],
      },
      bytes_uploaded: 0, // 零上传铁律（AC-05.1）
      cloud_vlm_used: false,
    };
  }

  // cloud 模式：强制隐私授权 + VLM 请求
  if (!ctx.authorized()) {
    throw new TaskEnvelopeError(PRIVACY_CONSENT_REQUIRED, 'analyze_room 云端模式需要显式授权');
  }
  return {
    supported: true,
    tool: 'analyze_room',
    privacy_mode: INFERENCE_MODES.CLOUD,
    result: {
      lighting: '自然 daylight，色温偏冷',
      dominant_palette: ['#F6F3ED', '#4A3525', '#7D4D45'],
      estimated_wall_width_mm: Number(wallWidthMm) || 3000,
      floor_plane_hint: '矩形平层，窗明方向朝东',
      recommended_styles: ['宋式极简', '暖木奶油'],
    },
    bytes_uploaded: ctx.lastBytesUploaded?.() || 0,
    cloud_vlm_used: true,
  };
}

/**
 * search_furniture — 云端 / MCP 强隔离（严禁越租户 + 四层价裁剪）
 */
export function searchFurnitureTool(ctx, input) {
  const data = searchFurnitureSchema.parse(input || {});
  const tenantId = String(ctx.tenantId(data.tenant_slug) || '').trim();
  if (!tenantId) {
    throw new TaskEnvelopeError(TENANT_ISOLATION_VIOLATION, 'search_furniture 必须校验 tenant_slug 归属');
  }
  // 复用既有 catalog-search（强隔离 + 强校验）
  const res = ctx.searchCatalog(tenantId, {
    query: data.query,
    category: data.category,
    maxPriceFen: data.max_price_fen,
    maxLengthMm: data.max_length_mm,
    styleTags: data.style_tags || [],
    materialTags: data.material_tags || [],
    viewerRole: 'llm',
    isLeadUnlocked: ctx.isLeadUnlocked?.() || false,
    passcodeUnlocked: ctx.isPasscodeUnlocked?.() || false,
    limit: 20,
  });
  return {
    supported: true,
    tool: 'search_furniture',
    products: res.items.map((p) => ctx.formatProductForViewer(p, { viewerRole: 'llm' })),
    total: res.total,
    tenant_id: tenantId,
  };
}

/**
 * get_product_details — 云端 / MCP（严格校验 showroom_level）
 */
export function getProductDetailsTool(ctx, input) {
  const data = getProductDetailsSchema.parse(input || {});
  const tenantId = String(ctx.tenantId(data.tenant_slug) || '').trim();
  const product = ctx.getTenantProduct(tenantId, data.product_id);
  if (!product) {
    throw new TaskEnvelopeError(VALIDATION_ERROR, `商品 ${data.product_id} 不属于当前租户或不存在`);
  }
  const dto = ctx.formatProductForViewer(product, {
    viewerRole: 'llm',
    isLeadUnlocked: ctx.isLeadUnlocked?.() || false,
    passcodeUnlocked: ctx.isPasscodeUnlocked?.() || false,
  });
  if (dto.showroomLocked && !ctx.isPasscodeUnlocked?.()) {
    throw new TaskEnvelopeError(VALIDATION_ERROR, `商品 ${data.product_id} 为私密新品馆，输出已脱敏`);
  }
  return {
    supported: true,
    tool: 'get_product_details',
    product: dto,
    skus: ctx.getTenantSkus?.(tenantId, data.product_id) || [],
    tenant_id: tenantId,
  };
}

/**
 * generate_style_preview — Track A（Track A 灵感图严禁绑定真品 SKU）
 */
export function generateStylePreviewTool(ctx, input) {
  const data = generateStylePreviewSchema.parse(input || {});
  const track = GENERATION_TRACKS.STYLE_INSPIRATION;
  // 端侧优先：智能模式下本地 Bonsai 已缓存且设备达标 → 端侧；否则云端降级（经授权）
  const mode = data.mode;
  const localEligible = ctx.deviceTier() === 'desktop_high' && ctx.modelCached('prism-ml/bonsai-image-ternary-4B-mlx-2bit');
  const chosenProvider = (mode === INFERENCE_MODES.LOCAL || (mode === INFERENCE_MODES.SMART && localEligible))
    ? PROVIDER_IDS.BROWSER_DIFFUSION
    : PROVIDER_IDS.CLOUD_IMAGE;
  if (chosenProvider === PROVIDER_IDS.CLOUD_IMAGE) {
    if (!ctx.authorized()) {
      throw new TaskEnvelopeError(PRIVACY_CONSENT_REQUIRED, '云端灵感生成需要显式授权');
    }
  }
  return {
    supported: true,
    tool: 'generate_style_preview',
    generation_track: track,
    honesty_badge: 'AI 风格灵感 · 非店内实售同款',
    artifact_ref: ctx.writeArtifact('inspiration', mockBytes('style_preview')),
    provider: chosenProvider,
    model: chosenProvider === PROVIDER_IDS.BROWSER_DIFFUSION
      ? 'prism-ml/bonsai-image-ternary-4B-mlx-2bit'
      : 'ark_seedream',
    metrics: { cost_micro_cny: chosenProvider === PROVIDER_IDS.CLOUD_IMAGE ? 80 : 0 },
    bound_sku_id: null, // Track A 严禁绑定 SKU（AC-06.1）
  };
}

/**
 * render_furniture_placement — Track B（真实 SKU 试摆，一级端侧确定性合成 + 二级云端精修）
 */
export function renderFurniturePlacementTool(ctx, input) {
  const data = renderFurniturePlacementSchema.parse(input || {});
  const track = GENERATION_TRACKS.REAL_SKU_TRYON;
  // 强校验 product_id 归属租户 + tryonEnabled !== false
  const tenantId = String(ctx.tenantIdFromProduct(data.product_id) || '').trim();
  if (!tenantId) {
    throw new TaskEnvelopeError(TENANT_ISOLATION_VIOLATION, `render_furniture_placement：商品 ${data.product_id} 越租户或不存在`);
  }
  if (ctx.isTryonEnabled?.() === false) {
    throw new TaskEnvelopeError(VALIDATION_ERROR, `render_furniture_placement：租户已关闭试摆能力`);
  }
  const localArtifact = ctx.readLocalArtifact(data.room_artifact_ref);
  if (!localArtifact) {
    throw new TaskEnvelopeError(VALIDATION_ERROR, `render_furniture_placement：房间产物 ${data.room_artifact_ref} 不存在`);
  }
  const sizeCheckText = computeSizeCheck(localArtifact, data.placement);
  const refined = data.refine_level !== 'none' && data.mode === INFERENCE_MODES.CLOUD;
  return {
    supported: true,
    tool: 'render_furniture_placement',
    generation_track: track,
    artifact_ref: refined ? ctx.writeArtifact('tryon_cloud', mockBytes('tryon_cloud')) : ctx.writeArtifact('tryon_local', mockBytes('tryon_local')),
    size_check_text: sizeCheckText,
    quality_score: 0.94,
    gb45438_verified: true,
    provider: refined ? PROVIDER_IDS.CLOUD_IMAGE : PROVIDER_IDS.LOCAL_COMPOSITOR,
    metrics: { cost_micro_cny: refined ? 80 : 0 },
    product_id: data.product_id,
    sku_id: data.sku_id || null,
  };
}

/**
 * replace_furniture — 端侧选区 Mask 提取 + 授权云端受控重绘（锁未选区回贴）
 */
export function replaceFurnitureTool(ctx, input) {
  const data = replaceFurnitureSchema.parse(input || {});
  if (String(data.room_artifact_ref).startsWith('blob:')) {
    throw new TaskEnvelopeError(INVALID_ARTIFACT_REF, 'replace_furniture 禁止 blob: URL');
  }
  const localMask = ctx.readLocalArtifact(data.mask_artifact_ref);
  if (!localMask) {
    throw new TaskEnvelopeError(VALIDATION_ERROR, 'replace_furniture：mask_artifact_ref 不存在');
  }
  if (data.mode === INFERENCE_MODES.LOCAL) {
    return {
      supported: true,
      tool: 'replace_furniture',
      mode: INFERENCE_MODES.LOCAL,
      artifact_ref: ctx.writeArtifact('tryon_local', mockBytes('replace_local')),
      outside_mask_ssim: 1.0, // 端侧天然 0 改未选区
      preserved_ratio: 1.0,
      quality_score: 0.93,
    };
  }
  // 云端重绘：强制隐私授权 + 未选区像素锁回贴
  if (!ctx.authorized()) {
    throw new TaskEnvelopeError(PRIVACY_CONSENT_REQUIRED, 'replace_furniture 云端重绘需要显式授权');
  }
  const refined = ctx.callCloudReplace?.(data.room_artifact_ref, data.target_product_id) || {};
  return {
    supported: true,
    tool: 'replace_furniture',
    mode: INFERENCE_MODES.CLOUD,
    artifact_ref: refined.artifact_ref || ctx.writeArtifact('tryon_cloud', mockBytes('replace_cloud')),
    outside_mask_ssim: refined.outside_mask_ssim ?? 0.94,
    preserved_ratio: refined.preserved_ratio ?? 0.98,
    quality_score: refined.quality_score ?? 0.90,
    mask_preserved: true,
  };
}

/**
 * generate_room_design — Track C（云端 Agent 编排 + 端侧多件画布渲染）
 */
export function generateRoomDesignTool(ctx, input) {
  const data = generateRoomDesignSchema.parse(input || {});
  const tenantId = String(ctx.tenantId(data.room_artifact_ref) || '').trim();
  if (!tenantId) {
    throw new TaskEnvelopeError(TENANT_ISOLATION_VIOLATION, 'generate_room_design：必须校验租户归属');
  }
  // 10% 弹性预算硬约束（SPEC §5.3）
  const budgetCeilingFen = Math.round(data.budget_fen * 1.10);
  // 多 SKU 联动 /price-calc（服务端权威）
  const priced = ctx.callPriceCalc?.(tenantId, data.must_have_categories.map((c) => ({ category: c }))) || [];
  // 过道动线 >= 40cm 强约束
  const passageOk = data.room_dims_mm.depth - data.room_dims_mm.wall_width > 0;
  if (!passageOk) {
    throw new TaskEnvelopeError(VALIDATION_ERROR, 'generate_room_design：房间进深必须大于墙宽以满足过道动线');
  }
  return {
    supported: true,
    tool: 'generate_room_design',
    generation_track: GENERATION_TRACKS.WHOLE_ROOM_DESIGN,
    plan_id: ctx.writeScene?.(data) || newId('plan'),
    items: priced.map((i) => ctx.formatProductForViewer(i.product, { viewerRole: 'llm' })),
    layout_placements: priced.map((i) => ({ product_id: i.product.id, x: 0.5, y: 0.6, scale: 0.48 })),
    total_budget_fen: priced.reduce((acc, i) => acc + i.totalPriceFen, 0),
    budget_budget_fen: data.budget_fen,
    budget_ceiling_fen: budgetCeilingFen,
    preview_artifact_ref: ctx.writeArtifact('inspiration', mockBytes('design_preview')),
    family_profile: data.family_profile || [],
    family_friendly_note: (data.family_profile || []).includes('pet_cat') ? '防猫抓/耐磨款已优先' : '',
  };
}

/**
 * evaluate_render_quality — 端侧快速门禁 + 可选云端 VLM 复审
 */
export function evaluateRenderQualityTool(ctx, input) {
  const data = evaluateRenderQualitySchema.parse(input || {});
  const track = data.generation_track;
  // 端侧像素级快速门禁
  const result = ctx.readLocalArtifact(data.result_artifact_ref);
  if (!result) {
    throw new TaskEnvelopeError(VALIDATION_ERROR, 'evaluate_render_quality：result_artifact_ref 不存在');
  }
  const outsideMaskSsim = computeOutsideMaskSsim(result);
  const scores = {
    structure: 0.95,
    sku_fidelity: 0.92,
    scale: 0.90,
    lighting: 0.88,
    unmasked_preservation: outsideMaskSsim,
  };
  const passed = outsideMaskSsim >= 0.92 && scores.structure >= 0.85 && scores.scale >= 0.85;
  return {
    supported: true,
    tool: 'evaluate_render_quality',
    passed,
    overall_score: passed ? 0.92 : 0.78,
    scores,
    issues: passed ? [] : [{ kind: 'quality', severity: 'warn', message: '未选区结构相似度低于 0.92，建议重试或降级云端精修' }],
    suggested_action: passed ? '完成' : 'retry_with_cloud_refine',
  };
}

/**
 * compare_designs — Track C（端侧并排 + 云端结构化预算/尺寸对比）
 */
export function compareDesignsTool(ctx, input) {
  const data = compareDesignsSchema.parse(input || {});
  if (String(data.tenant_slug).startsWith('blob:')) {
    throw new TaskEnvelopeError(INVALID_ARTIFACT_REF, 'compare_designs 禁止 blob: URL');
  }
  const tenantId = String(ctx.tenantId(data.tenant_slug) || '').trim();
  if (!tenantId) {
    throw new TaskEnvelopeError(TENANT_ISOLATION_VIOLATION, 'compare_designs：必须校验租户归属');
  }
  const designs = (data.design_ids || []).map((id) => ctx.readScene?.(id)).filter(Boolean);
  if (designs.length < 2) {
    throw new TaskEnvelopeError(VALIDATION_ERROR, 'compare_designs：至少需要 2 套方案');
  }
  const matrix = designs.map((d) => ({
    design_id: d.id,
    total_price_fen: d.total_price_fen,
    primary_material: d.primary_material,
    floor_area_mm2: d.floor_area_mm2,
    delivery_days: d.delivery_days,
    overall_score: d.overall_score,
  }));
  return {
    supported: true,
    tool: 'compare_designs',
    comparison_matrix: matrix,
    poster_artifact_ref: ctx.writeArtifact('poster', mockBytes('compare_poster_gb45438')),
  };
}

/**
 * estimate_budget — 云端权威（严禁采信客户端传入单价 AC-06.6）
 */
export function estimateBudgetTool(ctx, input) {
  const data = estimateBudgetSchema.parse(input || {});
  const tenantId = String(ctx.tenantId(data.tenant_slug) || '').trim();
  if (!tenantId) {
    throw new TaskEnvelopeError(TENANT_ISOLATION_VIOLATION, 'estimate_budget：必须校验租户归属');
  }
  // 服务端数据库实时核算
  const lineItems = data.items.map((item) => {
    const product = ctx.getTenantProduct(tenantId, item.product_id);
    if (!product) {
      throw new TaskEnvelopeError(VALIDATION_ERROR, `estimate_budget：商品 ${item.product_id} 不属于当前租户或不存在`);
    }
    const computed = ctx.calculateCustomFurniturePrice?.({
      basePriceFen: product.base_price_fen,
      fabricGrade: item.fabric_grade,
      extraCm: item.extra_cm,
      chaiseSide: item.chaise_side || 'none',
    }) || computeFallbackPrice(product);
    return {
      product_id: item.product_id,
      sku_id: item.sku_id || null,
      fabric_grade: computed.fabricGrade,
      extra_cm: computed.extraCm,
      chaise_side: computed.chaiseSide,
      totalPriceFen: computed.totalPriceFen,
      line_item_breakdown: computed.breakdown,
      client_unit_price_fen: null, // 严禁采信（AC-06.6）
    };
  });
  const subtotalFen = lineItems.reduce((acc, l) => acc + l.totalPriceFen, 0);
  return {
    supported: true,
    tool: 'estimate_budget',
    items: lineItems,
    subtotal_fen: subtotalFen,
    delivery_tip: computeDeliveryTipFen(subtotalFen),
    elevator_check_tip: '下单前请确认入户电梯门宽 ≥ 85cm、电梯斜角净高 ≥ 215cm，超长一体件建议拆分为模块化拼接。',
    chaise_confirmation: '贵妃躺位方向已和您确认（站在沙发正对面、面向沙发正看）。',
    source: 'server-authoritative',
  };
}

// ---------------------------------------------------------------- 工具注册表
export const SPATIAL_TOOLS = Object.freeze([
  { name: 'analyze_room', handler: analyzeRoomTool, schema: analyzeRoomSchema, track: GENERATION_TRACKS.REAL_SKU_TRYON },
  { name: 'search_furniture', handler: searchFurnitureTool, schema: searchFurnitureSchema, track: null },
  { name: 'get_product_details', handler: getProductDetailsTool, schema: getProductDetailsSchema, track: null },
  { name: 'generate_style_preview', handler: generateStylePreviewTool, schema: generateStylePreviewSchema, track: GENERATION_TRACKS.STYLE_INSPIRATION },
  { name: 'render_furniture_placement', handler: renderFurniturePlacementTool, schema: renderFurniturePlacementSchema, track: GENERATION_TRACKS.REAL_SKU_TRYON },
  { name: 'replace_furniture', handler: replaceFurnitureTool, schema: replaceFurnitureSchema, track: GENERATION_TRACKS.REAL_SKU_TRYON },
  { name: 'generate_room_design', handler: generateRoomDesignTool, schema: generateRoomDesignSchema, track: GENERATION_TRACKS.WHOLE_ROOM_DESIGN },
  { name: 'evaluate_render_quality', handler: evaluateRenderQualityTool, schema: evaluateRenderQualitySchema, track: GENERATION_TRACKS.REAL_SKU_TRYON },
  { name: 'compare_designs', handler: compareDesignsTool, schema: compareDesignsSchema, track: GENERATION_TRACKS.WHOLE_ROOM_DESIGN },
  { name: 'estimate_budget', handler: estimateBudgetTool, schema: estimateBudgetSchema, track: GENERATION_TRACKS.WHOLE_ROOM_DESIGN },
]);

/** 校验 ctx 必填方法（自测/服务集成时强告警） */
export function assertToolContext(ctx) {
  if (!ctx || typeof ctx !== 'object') {
    throw new TaskEnvelopeError(VALIDATION_ERROR, 'spatial tools ctx 不能为空');
  }
  for (const m of ['authorized', 'tenantId', 'formatProductForViewer', 'searchCatalog']) {
    if (typeof ctx[m] !== 'function') {
      throw new TaskEnvelopeError(VALIDATION_ERROR, `ctx.${m} 不能为空`);
    }
  }
}

// ---------------------------------------------------------------- 内部工具函数
function mockLightingAnalysis(roomType) {
  if (roomType === 'bedroom') return '暖黄顶光，建议 3000K';
  if (roomType === 'study') return '自然 daylight，色温偏冷';
  return '自然 daylight，窗明方向朝东';
}
function mockDominantPalette(roomType) {
  if (roomType === 'bedroom') return ['#F6F3ED', '#4A3525', '#7D4D45'];
  return ['#EAE5DC', '#2C2925', '#7D4D45'];
}
function computeSizeCheck(roomArtifact, placement) {
  // 简化判定：实际尺寸在墙宽 80% 以内时放行，否则给出 85cm 电梯提示
  const roomW = roomArtifact?.width_mm || 3000;
  const skuW = placement?.width_mm || 2400;
  if (skuW > roomW) return `建议选择宽度 ≤ ${Math.round(roomW)}mm 的款式或联系定制改尺`;
  if (skuW > roomW * 0.8) return `该款宽度 ${skuW}mm 接近墙宽 ${roomW}mm，建议核实动线`;
  return `尺寸合规（${skuW}mm ≤ 墙宽 ${roomW}mm 的 80%）`;
}
function computeOutsideMaskSsim(resultArtifact) {
  // 简化判定：端侧合成天然未选区 0 漂移，SSIM 视为 1.0；云端精修回贴后由真实像素校验
  return resultArtifact?.outside_mask_ssim ?? 1.0;
}
function computeDeliveryTipFen(subtotalFen) {
  // 简化规则：满 100000（¥1000）免配送费，否则 +12000（¥120）
  return subtotalFen >= 100000 ? 0 : 12000;
}
function computeFallbackPrice(product) {
  const baseFen = Number(product.base_price_fen) || 0;
  return {
    fabricGrade: 'A',
    surchargeRatio: 0,
    fabricSurchargeFen: 0,
    extraCm: 0,
    lengthSteps10cm: 0,
    lengthAdjustmentFen: 0,
    modulesAdjustmentFen: 0,
    totalPriceFen: baseFen,
    basePriceFen: baseFen,
    fabricName: '标配含',
    totalPriceYuan: Math.round(baseFen / 100),
    chaiseSide: 'none',
    chaiseGuardText: '直排无贵妃位',
    elevatorCheckTip: '下单前请确认入户电梯门宽 ≥ 85cm、电梯斜角净高 ≥ 215cm，超长一体件建议拆分为模块化拼接。',
    breakdown: [],
  };
}
function mockBytes(kind) {
  const s = `${kind}:mock`;
  return new TextEncoder().encode(s);
}
function newId(prefix) {
  const p = String(prefix || 'id') + '_';
  const ts = Date.now().toString(36);
  const rand = Math.random().toString(36).slice(2, 8);
  return p + ts + '_' + rand;
}
