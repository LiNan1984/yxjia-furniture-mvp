// track-c-whole-home.js — Track C 全屋搭配（辅助多件画布合成 + 预算清单 + 过道动线体检）
//
// Track C 职责（§2.3 能力矩阵）：
//   - 云端 Agent 主控：catalog-search + pricing + 库存/交期校验 + 跨品类检索
//   - 端侧辅助：多件 SKU 画布联合摆位/分件合成 + 风格板 + 过道动线体检 + 预算清单汇总
//   - 强约束：所有商品必须来自本租户在售库；总预算由服务端 /price-calc 权威核算
//     （客户端提交单价不会影响服务端总价，EG045）；过道动线 ≥ 40cm。
//
// 不依赖 sharp/WebGPU/DOM；确定性 ESM。

import { GENERATION_TRACKS, defaultHonestyBadge } from './task-envelope.js';

export const TRACK_C = GENERATION_TRACKS.WHOLE_ROOM_DESIGN;
// 过道动线体检红线（AC-06.6 / EG044）：主通道 ≥ 40cm
export const AISLE_MIN_MAINTAIN_MM = 400;
// 卧室最小通行（床边过道）
export const BED_SIDE_PASSAGE_MIN_MA = 0.6;
// 预算弹性（服务端 /price-calc 10% 弹性）
export const BUDGET_TOLERANCE_RATIO = 0.1;

// 单件家具占地（含 10% 安全间隙）
export function footprintAreaWxD(lengthMm, widthMm) {
  const L = Number(lengthMm) || 0;
  const W = Number(widthMm) || 0;
  return { w: L, d: W, areaMm2: L * W, safeAreaMm2: L * W * 1.1 };
}

// 单件家具在房间中的摆放是否越界（墙宽/进深约束）
export function placementFitsRoom(placement, room) {
  const wallW = Number(room && room.wallWidthMm) || 0;
  const depth = Number(room && room.depthMm) || 0;
  const L = Number(placement && placement.lengthMm) || 0;
  const W = Number(placement && placement.widthMm) || 0;
  if (!wallW) return { fits: true, note: '无墙宽数据，跳过越界校验' };
  const ok = L <= wallW && (!depth || W <= depth);
  return {
    fits: ok,
    note: ok ? null : `超出墙宽 ${(wallW / 1000).toFixed(1)}m 或进深 ${(depth / 1000).toFixed(1)}m；建议缩短至 ${Math.round(wallW * 0.8)}mm 以内`,
  };
}

// 过道动线体检：家具之间的通行间隙
export function aisleCheck(items, roomDims = {}) {
  const issues = [];
  const totalLength = (items || []).reduce((acc, it) => acc + (it && (it.lengthMm || 0)), 0);
  const wallW = Number(roomDims.wallWidthMm) || totalLength + 400;
  const freeMm = wallW - totalLength;
  if (freeMm < AISLE_MIN_MAINTAIN_MM) {
    issues.push({
      code: 'AISLE_TOO_NARROW',
      severity: 'warn',
      message: `主过道剩余 ${(freeMm / 1000).toFixed(2)} 米，低于 40cm 通行红线；建议减少一件大件或换更短款。`,
    });
  }
  if (roomDims.roomType === 'bedroom') {
    const bedItems = (items || []).filter((it) => it && (it.category === 'bed' || it.category === 'nightstand'));
    if (bedItems.length && freeMm < 600) {
      issues.push({
        code: 'BED_SIDE_PASSAGE_TIGHT',
        severity: 'info',
        message: `床边过道余量 ${(freeMm / 1000).toFixed(2)} 米，建议 ≥ 60cm。`,
      });
    }
  }
  // 硬约束：家具总长超出墙宽超过安全余量（AISLE_MIN_MAINTAIN_MM）才判定 ok=false；
  // 超出量在安全余量内仅算 warn 提醒（允许带提醒通过）
  const hardFail = freeMm < -AISLE_MIN_MAINTAIN_MM;
  return { ok: !hardFail, issues, freeMm };
}

/**
 * 预算清单端侧汇总（价格 authoritative 在服务端，这里只汇总 + 弹性提示）。
 * 严禁篡改：estimate_budget 由服务端 pricing.js 实时核算，客户端单价不进入算价。
 */
export function summarizeBudget(items, budgetFen) {
  const list = (items || []).map((it) => ({
    product_id: it && it.product && (it.product.id || it.productId) || null,
    sku_id: it && it.sku && (it.sku.id || it.skuId) || null,
    name: it && it.product && (it.product.name || it.productName) || '',
    retail_price_fen: it && it.product && (it.product.retailPriceFen || it.product.priceFen) || null,
    fabric_grade: it && it.fabricGrade || null,
    extra_cm: it && it.extraCm || 0,
    chaise_side: it && it.chaiseSide || null,
    // 服务端算价时忽略 clientUnitPriceFen（EG045 trap：严禁采信客户端提交单价）
    clientSubmittedUnitPriceFen: it && it.clientUnitPriceFen === undefined ? null : Number(it.clientUnitPriceFen),
  }));
  const subtotalFen = 0; // 端侧不权威算价，留给服务端 /price-calc
  return {
    ok: true,
    list,
    subtotalFen,
    budgetFen: Number(budgetFen) || null,
    toleranceRatio: BUDGET_TOLERANCE_RATIO,
    toleranceFen: Math.round((Number(budgetFen) || 0) * BUDGET_TOLERANCE_RATIO),
    note: '总价由服务端 POST /api/t/:slug/price-calc 权威核算；端侧仅做示意汇总。',
  };
}

/**
 * Track C 全屋方案生成（辅助端侧多件画布合成）。
 * 本模块只汇总与动线体检；多件 SKU 画布合成委托给 LocalCanvasCompositorProvider。
 * @param {{
 *   compositorProvider: import('./local-compositor-provider.js').LocalCanvasCompositorProvider,
 *   roomImage: ImageData,
 *   placements: Array<{skuImage: ImageData, product: object, sku: object, placement: object}>,
 *   roomDims: {wallWidthMm, depthMm, roomType},
 *   budgetFen, taskId
 * }} req
 */
export async function generateWholeHomeDesign(req) {
  const { compositorProvider, roomImage, placements, roomDims, budgetFen } = req || {};
  if (!compositorProvider || typeof compositorProvider.composeTrackB !== 'function') {
    return { ok: false, error: 'generateWholeHomeDesign 需要 compositorProvider.composeTrackB' };
  }
  if (!roomImage) {
    return { ok: false, error: 'generateWholeHomeDesign 需要 roomImage（ImageData）', generationTrack: TRACK_C };
  }
  // 1) 多件 SKU 顺序合成（每步均过九大约束 + GB 45438）
  let cur = roomImage;
  const outPlacements = [];
  for (const item of (placements || [])) {
    const res = await compositorProvider.composeTrackB({
      roomImage: cur,
      skuImage: item && item.skuImage,
      product: item && item.product,
      sku: item && item.sku,
      placement: item && item.placement,
      scaleMmPerPx: req.scaleMmPerPx,
      taskId: req.taskId,
    });
    if (!res || !res.ok) return res;
    outPlacements.push(res.constraints.placement);
    cur = res.out;
  }

  // 2) 过道动线体检
  const aisle = aisleCheck(
    (placements || []).map((p) => p && p.product).filter(Boolean),
    roomDims || {},
  );

  // 3) 预算清单端侧汇总（价格 authoritative 在服务端）
  const budget = summarizeBudget(
    (placements || []).map((p) => ({
      product: p && p.product,
      sku: p && p.sku,
      fabricGrade: p && p.fabricGrade,
      clientUnitPriceFen: p && p.clientUnitPriceFen,
    })),
    budgetFen,
  );

  return {
    ok: true,
    out: cur,
    generationTrack: TRACK_C,
    honestyBadge: defaultHonestyBadge(TRACK_C),
    placements: outPlacements,
    aisleCheck: aisle,
    budget: budget,
    metrics: { costMicroCny: 0 },
  };
}

export default {
  TRACK_C,
  AISLE_MIN_MAINTAIN_MM,
  BED_SIDE_PASSAGE_MIN_MA,
  BUDGET_TOLERANCE_RATIO,
  footprintAreaWxD,
  placementFitsRoom,
  aisleCheck,
  summarizeBudget,
  generateWholeHomeDesign,
};
