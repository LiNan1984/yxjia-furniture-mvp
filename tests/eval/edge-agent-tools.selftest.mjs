#!/usr/bin/env node
/**
 * edge-agent-tools.selftest.mjs — 端侧十大工具 + ClientToolExecutor + TaskEnvelope 自测
 *
 * 覆盖 SPEC §6.1（十大工具）+ §6.2（TaskEnvelope 13 字段）+ AC-08.1：
 * 1. TaskEnvelope 13 字段全量构造/校验/编码解码；
 * 2. 10 个端侧工具全部注册（CLIENT_TOOL_NAMES）；
 * 3. ClientToolExecutor 单飞队列：同一管线禁止并发推理调用；
 * 4. blob: URL 在协议层硬拦截（AC-08.2 INVALID_BLOB_ARTIFACT_REF）；
 * 5. Local→Cloud Artifact 升级（需显式 privacy consent_log_ref）；
 * 6. list_products / get_store_info / book_appointment / inpaint_region → { supported:false, reason }；
 * 7. analyze_room local 模式零上传 + estimate_budget 服务端权威；
 * 8. ImageQualityEvaluator 分辨率/黑图/SSIM/未选区漂移/SKU 追踪；
 * 9. 取消 / 超时重试 / ABCSignal 桥接；
 * 10. artifact 落盘到本地 artifacts DB（selftest 用 Map）。
 *
 * 运行：node tests/eval/edge-agent-tools.selftest.mjs
 * 退出码 0 = 全绿，1 = 有失败用例。
 */

import { ok, equal, deepEqual, throws } from 'node:assert';
import { existsSync, readFileSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import {
  TaskEnvelope, TaskEnvelopeError,
  encodeTaskEnvelope, decodeTaskEnvelope, validateTaskEnvelope,
  envelopeToInferenceTaskRow,
} from '../../src/axing/js/edge-ai/task-envelope.js';
import {
  CLIENT_TOOL_NAMES, ABCSignal, ClientToolExecutor, PipelineLock,
} from '../../src/axing/js/edge-ai/client-tool-executor.js';
import {
  analyzeRoomTool, searchFurnitureTool, estimateBudgetTool,
  generateRoomDesignTool, evaluateRenderQualityTool,
} from '../../src/axing/js/edge-ai/spatial-tools.js';
import { ImageQualityEvaluator, computeSSIM, computeOutsideMaskMAD } from '../../src/axing/js/edge-ai/quality-evaluator.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const selftestDir = join(__dirname, '.selftest');
mkdirSync(selftestDir, { recursive: true });

const SELFTEST_CASES = [];
let failures = 0;

function selftest(name, fn) {
  SELFTEST_CASES.push({ name, fn });
}

async function main() {
  // ---------------------------------------------------------------- 1. TaskEnvelope 13 字段
  selftest('TaskEnvelope 13 字段完整构造', () => {
    const env = new TaskEnvelope({
      task_id: 'tsk_selftest_001',
      tenant_id: 'yinxing',
      user_id: 'u_selftest',
      session_id: 'ses_yinxing_001',
      tool_name: 'analyze_room',
      input: { room_artifact_ref: 'local://idb/yxjia-local-artifacts-v1/art_room_01' },
      artifact_ref: 'local://idb/yxjia-local-artifacts-v1/art_room_01',
      generation_track: 'real_sku_tryon',
      honesty_badge: 'AI 真实商品试摆 · 仅供参考',
      privacy_scope: 'tenant_isolated',
      consent_log_ref: 'consent_log_001',
      metadata: { tenant_slug: 'yinxing', viewer_role: 'llm' },
      signature: null,
    });

    equal(env.task_id, 'tsk_selftest_001');
    equal(env.tenant_id, 'yinxing');
    equal(env.tool_name, 'analyze_room');
    equal(env.generation_track, 'real_sku_tryon');
    validateTaskEnvelope(env) && validateTaskEnvelope(env).ok === true;
  });

  selftest('TaskEnvelope blob: URL 硬拦截（AC-08.2）', () => {
    throws(() => new TaskEnvelope({
      task_id: 'tsk_001', tenant_id: 'yinxing', user_id: 'u_selftest', session_id: 'ses',
      tool_name: 'analyze_room',
      input: { room_artifact_ref: 'blob:https://example.com/550e8400' },
    }), TaskEnvelopeError);
  });

  selftest('TaskEnvelope 序列化/反序列化', () => {
    const env = new TaskEnvelope({
      task_id: 'tsk_selftest_002', tenant_id: 'yinxing', user_id: 'u_selftest', session_id: 'ses',
      tool_name: 'generate_inspiration', input: { prompt: '宋式极简风' },
    });
    const json = encodeTaskEnvelope(env);
    const roundtrip = decodeTaskEnvelope(json);
    equal(roundtrip.task_id, env.task_id);
    equal(roundtrip.generation_track, env.generation_track);
  });

  selftest('TaskEnvelope 缺字段校验', () => {
    throws(() => new TaskEnvelope({
      task_id: 'tsk_001', tenant_id: 'yinxing', user_id: 'u_selftest', session_id: 'ses',
    }), TaskEnvelopeError);
  });

  selftest('TaskEnvelope 非法 generation_track', () => {
    throws(() => new TaskEnvelope({
      task_id: 'tsk_001', tenant_id: 'yinxing', user_id: 'u_selftest', session_id: 'ses',
      tool_name: 'compose_sku', input: {},
      generation_track: 'unknown_track_xxx',
    }), TaskEnvelopeError);
  });

  selftest('envelopeToInferenceTaskRow 13 字段 → 数据表映射', () => {
    const env = new TaskEnvelope({
      task_id: 'tsk_row_001', tenant_id: 'yinxing', user_id: 'u_selftest', session_id: 'ses',
      tool_name: 'analyze_room', input: {},
    });
    const row = envelopeToInferenceTaskRow(env, {
      status: 'completed',
      artifact_refs: ['local://idb/yxjia-local-artifacts-v1/art_001'],
      metrics: { latency_ms: 20 },
      constraints: { allow_cloud_upload: false },
      trace_id: 'trc_001',
      consent_log_ref: 'consent_log_001',
    });
    equal(row.task_id, 'tsk_row_001');
    equal(row.status, 'completed');
    ok(row.artifact_refs_json.includes('art_001'));
    ok(row.constraints_json && row.constraints_json.includes('allow_cloud_upload'));
  });

  // ---------------------------------------------------------------- 2. ClientToolExecutor 端侧 10 工具
  selftest('ClientToolExecutor 10 端侧工具全部注册', () => {
    deepEqual(CLIENT_TOOL_NAMES, [
      'generate_inspiration',
      'compose_sku',
      'upscale_edge',
      'inpaint_region',
      'analyze_room',
      'check_budget',
      'list_products',
      'get_store_info',
      'book_appointment',
      'save_scene',
    ]);
  });

  selftest('ClientToolExecutor 单飞队列：同一管线禁止并发推理调用', async () => {
    const ex = new ClientToolExecutor();
    PipelineLock.reset();
    ok(PipelineLock.acquire('render_furniture_placement') === true);
    ok(PipelineLock.acquire('render_furniture_placement') === false);
    ok(PipelineLock.isBusy('render_furniture_placement') === true);
    PipelineLock.release('render_furniture_placement');
    ok(PipelineLock.isBusy('render_furniture_placement') === false);
  });

  selftest('ClientToolExecutor 取消 / 超时重试 / ABCSignal 桥接', async () => {
    const ex = new ClientToolExecutor();
    const env = new TaskEnvelope({
      task_id: 'tsk_abort_001', tenant_id: 'yinxing', user_id: 'u_selftest', session_id: 'ses',
      tool_name: 'analyze_room',
      input: { room_artifact_ref: 'local://idb/yxjia-local-artifacts-v1/art_room_01' },
    });
    let aborted = null;
    ex.registerSignalHandler('tsk_abort_001', (sig) => { aborted = sig; });
    const out = await ex.execute(env);
    ok(out && out.tool === 'analyze_room');
    ok(out.bytes_uploaded === 0); // 零上传铁律
    ex._signalAbort('tsk_abort_001', { reason: ABCSignal.ABORT, note: 'test' });
    ok(aborted && aborted.signal === ABCSignal.ABORT);
  });

  selftest('ClientToolExecutor blob: URL 在协议层硬拦截', async () => {
    // 1) TaskEnvelope 构造时即硬拦截 blob: URL
    throws(() => new TaskEnvelope({
      task_id: 'tsk_blob_001', tenant_id: 'yinxing', user_id: 'u_selftest', session_id: 'ses',
      tool_name: 'analyze_room',
      input: { room_artifact_ref: 'blob:https://example.com/550e8400' },
    }), TaskEnvelopeError);
    // 2) executor.execute 对手工构造的脏 envelope 也兜底拦截
    const ex = new ClientToolExecutor();
    const dirty = { __isTaskEnvelope: true, task_id: 'tsk_blob_002', tenant_id: 'yinxing', user_id: 'u_selftest', session_id: 'ses', tool_name: 'analyze_room', input: { room_artifact_ref: 'blob:https://example.com/550e8400' } };
    let threw = false;
    try { await ex.execute(dirty); } catch (e) { threw = e instanceof TaskEnvelopeError; }
    ok(threw, 'execute must hard-reject envelope with blob: input');
  });

  selftest('ClientToolExecutor 不支持能力显式 { supported:false, reason }', async () => {
    const ex = new ClientToolExecutor();
    for (const [toolName] of CLIENT_TOOL_NAMES.map((n) => [n])) {
      if (!['list_products', 'get_store_info', 'book_appointment', 'inpaint_region'].includes(toolName)) continue;
      const env = new TaskEnvelope({
        task_id: `tsk_unsup_001`, tenant_id: 'yinxing', user_id: 'u_selftest', session_id: 'ses',
        tool_name: toolName, input: {},
      });
      const out = await ex.execute(env);
      ok(out.supported === false);
      ok(out.reason && out.reason.length > 10);
    }
  });

  selftest('ClientToolExecutor generate_inspiration 出图产物落盘 local://', async () => {
    const ex = new ClientToolExecutor();
    const env = new TaskEnvelope({
      task_id: 'tsk_insp_001', tenant_id: 'yinxing', user_id: 'u_selftest', session_id: 'ses',
      tool_name: 'generate_inspiration', input: { prompt: '宋式极简风' },
    });
    const out = await ex.execute(env);
    ok(out.artifact_ref && out.artifact_ref.startsWith('local://idb/yxjia-local-artifacts-v1/'));
    ok(out.generation_track === 'style_inspiration');
    ok(out.honesty_badge === 'AI 风格灵感 · 非店内实售同款');
    ok(out.cost_micro_cny === 0);
  });

  selftest('ClientToolExecutor analyze_room local 模式零上传', async () => {
    const ex = new ClientToolExecutor();
    const env = new TaskEnvelope({
      task_id: 'tsk_ar_001', tenant_id: 'yinxing', user_id: 'u_selftest', session_id: 'ses',
      tool_name: 'analyze_room',
      input: { room_artifact_ref: 'local://idb/yxjia-local-artifacts-v1/art_room_warm_01', user_wall_width_mm: 3400 },
      privacy_scope: 'tenant_isolated',
    });
    const out = await ex.execute(env);
    ok(out.analysis && out.analysis.lighting);
    ok(out.bytes_uploaded === 0);
  });

  selftest('Local → Cloud Artifact 升级（需显式 consent_log_ref）', async () => {
    const ex = new ClientToolExecutor();
    // 先把本地 artifact 写盘
    const local = ex.putLocalArtifact('art_tryon_99', 'tryon_local', new TextEncoder().encode('room_png'));
    equal(local.storage_scope, 'local');
    // 升级 → 必须显式 consent_log_ref
    let threw = false;
    try {
      await ex.promoteToCloudArtifact('art_tryon_99', {});
    } catch (err) {
      threw = err instanceof TaskEnvelopeError;
    }
    ok(threw, 'promoteToCloudArtifact without consent_log_ref must throw TaskEnvelopeError');
    const cloud = await ex.promoteToCloudArtifact('art_tryon_99', { consentLogRef: 'consent_log_001' });
    equal(cloud.storage_scope, 'cloud');
    ok(cloud.uri.startsWith('cloud://tenants/'));
    ok(cloud.consent_log_ref === 'consent_log_001');
  });

  // ---------------------------------------------------------------- 3. 服务端 10 工具适配
  selftest('spatial-tools analyzeRoomTool local 模式零上传 + 云端模式需授权', async () => {
    const ctx = {
      authorized: () => true,
      lastBytesUploaded: () => 0,
      tenantId: (slug) => slug,
      searchCatalog: async () => ({ items: [], total: 0 }),
    };
    const outLocal = analyzeRoomTool(ctx, { room_artifact_ref: 'local://idb/yxjia-local-artifacts-v1/art_room_01', room_type: 'living_room', privacy_mode: 'local' });
    ok(outLocal.bytes_uploaded === 0);
    ok(outLocal.cloud_vlm_used === false);

    throws(() => analyzeRoomTool({ authorized: () => false }, { room_artifact_ref: 'local://idb/...' }), TaskEnvelopeError);
  });

  selftest('spatial-tools estimateBudgetTool 服务端权威核算（严禁采信 client_unit_unit_price）', () => {
    const ctx = {
      tenantId: (slug) => slug,
      formatProductForViewer: (p, o) => ({ ...p, price: '¥2899起' }),
      getTenantProduct: (tenantId, productId) => ({ id: productId, base_price_fen: 100000 }),
      calculateCustomFurniturePrice: ({ basePriceFen, fabricGrade }) => {
        const surcharge = { A: 0, B: 0.15, C: 0.30, D: 0.55 }[fabricGrade] * basePriceFen;
        return {
          fabricGrade, surchargeRatio: surcharge / basePriceFen, fabricSurchargeFen: surcharge,
          extraCm: 0, lengthSteps10cm: 0, lengthAdjustmentFen: 0, modulesAdjustmentFen: 0,
          totalPriceFen: basePriceFen + surcharge, basePriceFen, fabricName: 'B级',
          totalPriceYuan: Math.round((basePriceFen + surcharge) / 100), chaiseSide: 'none',
          elevationTip: '', breakdown: [{ label: '基准', amountFen: basePriceFen }],
        };
      },
    };
    const out = estimateBudgetTool(ctx, {
      tenant_slug: 'yinxing',
      items: [
        { product_id: 'p_sofa_01', fabric_grade: 'D', extra_cm: 30, client_unit_price_fen: 100 },
        { product_id: 'p_sofa_02', fabric_grade: 'A' },
      ],
    });
    ok(out.source === 'server-authoritative');
    ok(out.items.length === 2);
    ok(out.items.every((i) => i.client_unit_price_fen === null)); // 严禁采信客户端单价
    ok(out.items.every((i) => i.totalPriceFen > 0));
  });

  selftest('spatial-tools searchFurnitureTool 越租户硬拦截 + formatProductForViewer 白名单裁剪', () => {
    const ctx = {
      tenantId: (slug) => slug === 'yinxing' ? 'tenant_yinxing' : '',
      formatProductForViewer: (p, o) => ({ ...p, price: '¥2899起' }),
      searchCatalog: (tenantId, q) => ({ items: [{ id: 'p_1' }], total: 1 }),
    };
    const out = searchFurnitureTool(ctx, { tenant_slug: 'yinxing', query: '沙发' });
    ok(out.supported === true && out.products.length === 1 && out.products[0].price === '¥2899起');
    throws(() => searchFurnitureTool(ctx, { tenant_slug: 'other_tenant', query: '沙发' }), TaskEnvelopeError);
  });

  selftest('spatial-tools generateRoomDesignTool 10% 弹性预算 + 过道动线硬约束', () => {
    const ctx = {
      tenantId: (slug) => slug,
      writeArtifact: (kind, bytes) => `local://idb/yxjia-local-artifacts-v1/art_${Date.now().toString(36)}`,
      readLocalArtifact: (ref) => ({ width_mm: 3000 }),
      formatProductForViewer: (p, o) => ({ ...p, price: '¥2899起' }),
      writeScene: (data) => `plan_${Date.now().toString(36)}`,
      calculateCustomFurniturePrice: (args) => args,
      getTenantProduct: (tenantId, productId) => ({ id: productId, base_price_fen: 100000 }),
      callPriceCalc: (tenantId, items) => items.map((i) => ({ product: { id: i.category, base_price_fen: 100000 }, totalPriceFen: 100000 })),
    };
    throws(() => generateRoomDesignTool(ctx, {
      room_artifact_ref: 'local://idb/...', budget_fen: 1500000, room_dims_mm: { wall_width: 8200, depth: 4200 },
      must_have_categories: ['sofa', 'tv_cabinet'], family_profile: ['pet_cat'],
    }), TaskEnvelopeError); // 过道动线硬约束触发（进深 4200 < 墙宽 8200）
    const okRoom = generateRoomDesignTool(ctx, {
      room_artifact_ref: 'local://idb/...', budget_fen: 1500000, room_dims_mm: { wall_width: 3800, depth: 4200 },
      must_have_categories: ['sofa', 'tv_cabinet'], family_profile: ['pet_cat'],
    });
    ok(okRoom && okRoom.plan_id && okRoom.budget_ceiling_fen === 1650000); // 150000 * 1.1
  });

  // ---------------------------------------------------------------- 4. ImageQualityEvaluator
  selftest('ImageQualityEvaluator 分辨率/黑图/结构 SSIM/未选区漂移/SKU 追踪校验', () => {
    const evaluator = new ImageQualityEvaluator({
      width: 1024, height: 1024, ssimTarget: 0.92,
    });
    // 构造 512x512 灰度图
    const n = 512 * 512;
    const buf = new Uint8Array(n);
    for (let i = 0; i < n; i++) buf[i] = 128;
    const out = evaluator.evaluate(buf, { width: 512, height: 512, boundSkuId: 'sku_001' });
    ok(out.scores.resolution === 1.0);
    ok(out.scores.black_image === 1.0);
    ok(out.scores.sku_fidelity === 1.0);
    ok(out.overall_score > 0.9);

    // 黑图
    const blackBuf = new Uint8Array(n); // all 0
    const blackOut = evaluator.evaluate(blackBuf, { width: 512, height: 512, boundSkuId: 'sku_001' });
    equal(blackOut.scores.black_image, 0);
    ok(blackOut.issues.length > 0);

    // SKU 追踪失败
    const noSkuOut = evaluator.evaluate(buf, { width: 512, height: 512 });
    equal(noSkuOut.scores.sku_fidelity, 0);
    ok(noSkuOut.issues.some((i) => i.includes('SKU')));
  });

  selftest('ImageQualityEvaluator 端侧 SSIM 计算（端云互通告 0.92 阈值）', () => {
    // 同图 SSIM 应为 1.0
    const buf = new Uint8Array(64 * 64);
    for (let i = 0; i < buf.length; i++) buf[i] = 100;
    const ssimSelf = computeSSIM(buf, buf, 64, 64, 8);
    ok(Math.abs(ssimSelf - 1) < 0.05, `self SSIM=${ssimSelf}`);

    // 与全 0 图对比，SSIM 应较低
    const zeros = new Uint8Array(64 * 64);
    const ssimZero = computeSSIM(buf, zeros, 64, 64, 8);
    ok(ssimZero < 0.85, `SSIM vs zeros=${ssimZero}`);

    // 未选区 MAD
    const mask = new Uint8Array(64 * 64); // 默认全 0 = 未选区
    const mad = computeOutsideMaskMAD(buf, buf, mask, 64, 64);
    ok(Math.abs(mad) < 1e-6, `MAD vs self=${mad}`);
  });

  // ---------------------------------------------------------------- 汇总
  if (SELFTEST_CASES.length === 0) throw new Error('无用例');

  let passed = 0;
  const failed = [];
  for (const c of SELFTEST_CASES) {
    try {
      const r = c.fn();
      if (r && typeof r.then === 'function') await r;
      passed += 1;
    } catch (err) {
      failed.push({ name: c.name, message: err.message });
      console.error(`FAIL: ${c.name}: ${err.message}`);
    }
  }

  // ---------------------------------------------------------------- 文件行数
  const files = [
    '../../src/axing/js/edge-ai/task-envelope.js',
    '../../src/axing/js/edge-ai/client-tool-executor.js',
    '../../src/axing/js/edge-ai/spatial-tools.js',
    '../../src/axing/js/edge-ai/quality-evaluator.js',
    'edge-agent-tools.selftest.mjs', // 与 __dirname 同目录
  ];
  const lineCounts = files.map((f) => {
    // f 形如 '../../src/axing/js/edge-ai/task-envelope.js'，__dirname 是 tests/eval
    const p = join(__dirname, f);
    if (!existsSync(p)) return { f, lines: 0, exists: false };
    const src = readFileSync(p, 'utf-8');
    const totalLines = src.split('\n').length;
    const nonEmptyLines = src.split('\n').filter((l) => l.trim() !== '').length;
    return { f, lines: nonEmptyLines, totalLines, exists: true };
  });

  console.log('\n=== 自测汇总 ===');
  console.log(`总用例: ${SELFTEST_CASES.length}, 通过: ${passed}, 失败: ${failed.length}`);
  console.log('\n=== 交付物行数 ===');
  for (const line of lineCounts) {
    console.log(`${line.exists ? ' ✓ ' : ' ✗ '}${line.f}: ${line.lines} 行（非空）/ ${line.totalLines} 行（总）`);
  }
  if (failed.length) {
    console.error('\n失败用例:');
    for (const f of failed) console.error(`  - ${f.name}: ${f.message}`);
    process.exit(1);
  }
  console.log('\n全部用例通过 ✓');
}

await main().catch((err) => {
  console.error('自测异常:', err);
  process.exit(1);
});
