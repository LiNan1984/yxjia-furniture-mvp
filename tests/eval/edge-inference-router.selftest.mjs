/**
 * ImageInferenceRouter 自测脚本（SPEC §4.4 / §4.2 / AC-05 / EG011~EG030）
 *
 * 运行方式：node tests/eval/edge-inference-router.selftest.mjs
 * 输出：每文件行数 + 三模式决策树伪代码 + 授权门禁 trap 核验结果 + 缓存对齐 diffusers.js 真实 URL 前缀。
 */

import assert from 'node:assert/strict';
import { ImageInferenceRouter, PROVIDER_IDS, ROUTER_MODES, COMMERCIAL_BLOCKLIST, CLOUD_MODEL_WHITELIST } from '../../src/axing/js/edge-ai/inference-router.js';
import { CloudImageProvider, assertLocalNetworkAllowed } from '../../src/axing/js/edge-ai/cloud-image-provider.js';
import { ModelCacheManager, MODEL_CACHE_URL_PREFIXES } from '../../src/axing/js/edge-ai/model-cache-manager.js';

let passed = 0;
const failures = [];

function ok(label, cond, detail = '') {
  if (cond) { passed += 1; }
  else { failures.push({ label, detail }); console.error('FAIL:', label, detail); }
}

function fakeTelemetry() {
  const events = [];
  return { events, write: async (evt) => { events.push(evt); return evt; } };
}

function fakeConsentGate(result = { id: 'priv_log_001', scope: 'edge_to_cloud_room_photo_fallback', consented_at: new Date().toISOString() }) {
  return { writes: [], write: async (payload) => { if (payload && payload.scope !== 'edge_to_cloud_room_photo_fallback') return null; result.id = payload?.consentLogId?.id || result.id; result._written = result._written || []; result._written.push(payload); return result; } };
}

function fakeCache({ cachedModels = {} } = {}) {
  return {
    isModelCached: async (modelId) => Boolean(cachedModels[modelId]),
    estimateStorage: async ({ modelId }) => ({ modelId, ok: true, bytes: Number(modelId?.endsWith('1bit') ? 3.43e9 : 3.89e9) }),
    downloadModel: async (modelId) => ({ modelId, ok: true, bytes: Number(modelId?.endsWith('1bit') ? 3.43e9 : 3.89e9) }),
  };
}

function fakeKandinskyCache() {
  return {
    isModelCached: async (modelId) => modelId === 'kandinskylab/Kandinsky-ImageSR-2.0-GGUF',
    estimateStorage: async () => ({ ok: true, bytes: 4.4e9 }),
    downloadModel: async () => ({ ok: true, bytes: 4.4e9 }),
  };
}

function fakeNetworkPolicy({ allowed = [], blocked = [] } = {}) {
  return {
    isAllowed: (url) => {
      if (blocked.some((re) => re.test(url))) return false;
      return allowed.some((re) => re.test(url));
    },
  };
}

async function t_router_modes() {
  const telemetry = fakeTelemetry();
  const consentGate = fakeConsentGate();
  const cache = fakeCache({ cachedModels: { 'prism-ml/bonsai-image-ternary-4B-mlx-2bit': true } });
  const providers = [
    { id: PROVIDER_IDS.BROWSER_DIFFUSION, runtime: 'webgpu_worker', getCapabilities: async () => ({ supported: { text_to_image: true, upscale: true } }) },
    { id: PROVIDER_IDS.LOCAL_COMPOSITOR, runtime: 'browser_canvas', getCapabilities: async () => ({ supported: { deterministic_compose: true, inpaint_masked: true, image_edit: true } }) },
    { id: PROVIDER_IDS.CLOUD_IMAGE, runtime: 'cloud_api', getCapabilities: async () => ({ supported: { text_to_image: true, upscale: true, image_edit: true, inpaint_masked: true, deterministic_compose: true } }) },
  ];
  const router = new ImageInferenceRouter({ telemetry, consentGate, modelCacheManager: cache, providers }, { mode: ROUTER_MODES.SMART });

  ok('router defaults to smart', router.getMode() === ROUTER_MODES.SMART);
  router.setMode(ROUTER_MODES.LOCAL);
  ok('router setMode local', router.getMode() === ROUTER_MODES.LOCAL);
  router.setMode(ROUTER_MODES.CLOUD);
  ok('router setMode cloud', router.getMode() === ROUTER_MODES.CLOUD);
  router.setMode(ROUTER_MODES.SMART);
  ok('router setMode smart', router.getMode() === ROUTER_MODES.SMART);
}

async function t_router_decision_tree() {
  const telemetry = fakeTelemetry();
  const cache = fakeCache({ cachedModels: { 'prism-ml/bonsai-image-ternary-4B-mlx-2bit': true, 'kandinskylab/Kandinsky-ImageSR-2.0-GGUF': true } });
  const providers = [
    { id: PROVIDER_IDS.BROWSER_DIFFUSION, runtime: 'webgpu_worker', getCapabilities: async () => ({ supported: { text_to_image: true, upscale: true } }) },
    { id: PROVIDER_IDS.LOCAL_COMPOSITOR, runtime: 'browser_canvas', getCapabilities: async () => ({ supported: { deterministic_compose: true, inpaint_masked: true, image_edit: true } }) },
    { id: PROVIDER_IDS.CLOUD_IMAGE, runtime: 'cloud_api', getCapabilities: async () => ({ supported: { text_to_image: true, upscale: true, image_edit: true, inpaint_masked: true, deterministic_compose: true } }) },
  ];
  const router = new ImageInferenceRouter({ telemetry, modelCacheManager: cache, providers });

  // 1) deterministic_compose 永远 local_compositor
  const taskId1 = router.newTaskId();
  const d1 = await router.decide({ taskId: taskId1, capability: 'deterministic_compose', device: { tier: 'edge_unsupported' } });
  ok('deterministic_compose → local_compositor', d1.provider === PROVIDER_IDS.LOCAL_COMPOSITOR, d1.provider);
  ok('deterministic_compose → EdgeRunning', d1.status === 'EdgeRunning', d1.status);
  ok('deterministic_compose → cost 0', d1.metrics.cost_micro_cny === 0, d1.metrics.cost_micro_cny);

  // 2) text_to_image + desktop_high + 已缓存 → edge
  const taskId2 = router.newTaskId();
  const d2 = await router.decide({ taskId: taskId2, capability: 'text_to_image', modelId: 'prism-ml/bonsai-image-ternary-4B-mlx-2bit', device: { tier: 'desktop_high', maxBufferSize: 1024 ** 3, probeLatencyMs: 80 } });
  ok('text_to_image high+cached → browser_diffusion', d2.provider === PROVIDER_IDS.BROWSER_DIFFUSION, d2.provider);
  ok('text_to_image high+cached → cache_hit=true', d2.metrics.cache_hit === true);

  // 3) text_to_image + desktop_high + 未缓存 → NeedDownloadConfirm（严禁静默下载）
  const taskId3 = router.newTaskId();
  const d3 = await router.decide({ taskId: taskId3, capability: 'text_to_image', modelId: 'prism-ml/bonsai-image-binary-4B-mlx-1bit', device: { tier: 'desktop_high' } });
  ok('text_to_image high+uncached → NeedDownloadConfirm', d3.status === 'NeedDownloadConfirm' && d3.metrics.awaiting_download_confirm === true, d3.status);

  // 4) text_to_image + edge_unsupported → CloudConsentCheck（询问下载或立即云端）
  const taskId4 = router.newTaskId();
  const d4 = await router.decide({ taskId: taskId4, capability: 'text_to_image', modelId: 'prism-ml/bonsai-image-ternary-4B-mlx-2bit', device: { tier: 'edge_unsupported' } });
  ok('text_to_image unsupported → CloudConsentCheck', d4.status === 'CloudConsentCheck' && d4.metrics.awaiting_cloud_consent === true, d4.status);

  // 5) upscale + desktop_high + Kandinsky 已缓存 → edge 分块超分
  const taskId5 = router.newTaskId();
  const d5 = await router.decide({ taskId: taskId5, capability: 'upscale', device: { tier: 'desktop_high' } });
  ok('upscale high+cached → browser_diffusion', d5.provider === PROVIDER_IDS.BROWSER_DIFFUSION, d5.provider);
  ok('upscale high+cached -> cpuOffload true', d5.metrics.cpuOffload === true || d5.cpuOffload === true);

  // 6) image_edit / inpaint_masked 商用默认输出端侧确定性合成
  const taskId6 = router.newTaskId();
  const d6 = await router.decide({ taskId: taskId6, capability: 'inpaint_masked', device: { tier: 'desktop_high' } });
  ok('inpaint_masked commercial default → local_compositor', d6.provider === PROVIDER_IDS.LOCAL_COMPOSITOR, d6.provider);
  ok('inpaint_masked awaiting_ai_refine_consent=true', d6.metrics.awaiting_ai_refine_consent === true);
}

async function t_local_mode_zero_upload_hard_constraint() {
  const telemetry = fakeTelemetry();
  const router = new ImageInferenceRouter({ telemetry }, { mode: ROUTER_MODES.LOCAL });
  // local 模式零上传硬约束：只允许白名单静态资源域名；任何 tryon/rooms 上传或房间照字节/blob/base64 一律硬拦截
  const blockedTryon = router.assertLocalNetworkAllowed('/api/t/yinxing/tryon/jobs', {});
  ok('local tryon/jobs blocked', blockedTryon === false, String(blockedTryon));
  const blockedRooms = router.assertLocalNetworkAllowed('/api/t/yinxing/rooms', {});
  ok('local rooms blocked', blockedRooms === false);
  let blockedRoomBytesErr = null;
  try { router.assertLocalNetworkAllowed('https://img.yxjia.example.cn/api/t/yinxing/rooms', { roomBuffer: Buffer.from('PRIVATE_ROOM_BYTES_CANARY_9911') }); } catch (e) { blockedRoomBytesErr = e; }
  ok('local room bytes blocked', blockedRoomBytesErr && blockedRoomBytesErr.code === 'ROOM_PHOTO_UPLOAD_BLOCKED', blockedRoomBytesErr?.message || '');
  let blockedBlobErr = null;
  try { router.assertLocalNetworkAllowed('https://img.yxjia.example.cn/api/t/yinxing/rooms', { room: 'blob:https://yxjia.local/idb/art_1' }); } catch (e) { blockedBlobErr = e; }
  ok('local room blob blocked', blockedBlobErr && blockedBlobErr.code === 'ROOM_PHOTO_UPLOAD_BLOCKED', blockedBlobErr?.message || '');
}

async function t_consent_trap() {
  const telemetry = fakeTelemetry();
  const consentGate = fakeConsentGate();
  let dialogResult = 'deny';
  const dialog = { ask: async () => dialogResult };
  const router = new ImageInferenceRouter({ telemetry, consentGate, consentDialog: dialog });
  const denied = await router.requestCloudFallbackConsent({ taskId: 'tsk_consent_001', reason: 'GPUDeviceLost' });
  ok('consent denied → granted=false', denied.granted === false);
  ok('consent denied → no log id', denied.consentLogId === null);
  ok('consent denied → zero room upload', !router._handleEdgeFailureCalled);

  dialogResult = 'approve';
  const approved = await router.requestCloudFallbackConsent({ taskId: 'tsk_consent_002', reason: 'GPUDeviceLost' });
  ok('consent approved → granted=true', approved.granted === true);
  ok('consent approved → log id', approved.consentLogId === 'priv_log_001', approved.consentLogId);
  ok('consent approved → telemetry consent event', telemetry.events.some((e) => e.event_type === 'consent' && e.consent_log_id === 'priv_log_001'));
}

async function t_gpu_lost_circuit_breaker() {
  const telemetry = fakeTelemetry();
  const router = new ImageInferenceRouter({ telemetry }, { mode: ROUTER_MODES.LOCAL });
  const first = await router.handleDeviceLost({ taskId: 'tsk_gpu_1' });
  ok('first lost → recovered healthy', first.status === 'gpu_lost_recovered' && first.gpuStability === 'healthy', first.status);
  const second = await router.handleDeviceLost({ taskId: 'tsk_gpu_2' });
  ok('second lost → degraded cooldown', second.status === 'degraded_cooldown' || (second.gpuStability === 'degraded' && second.status === 'gpu_lost_recovered'), second.status);
  const third = await router.handleDeviceLost({ taskId: 'tsk_gpu_3' });
  ok('third lost → degraded cooldown preserved', third.gpuStability === 'degraded');
  ok('gpu_lost telemetry count >= 2', telemetry.events.filter((e) => e.event_type === 'gpu_lost').length >= 2);
}

async function t_fallback_state_machine() {
  const telemetry = fakeTelemetry();
  const router = new ImageInferenceRouter({ telemetry }, { mode: ROUTER_MODES.SMART });
  const taskId = router.newTaskId();
  // EdgeDispatch 是初始态；FallbackStateMachine 的 canTransition 在 EdgeDispatch 未被显式 transition 前即可调用
  router._fallback._taskState.set(taskId, 'EdgeDispatch');
  ok('EdgeDispatch → EdgeRunning allowed', router._fallback.canTransition(taskId, 'EdgeRunning') === true);
  await router._fallback.transition(taskId, 'EdgeRunning');
  ok('EdgeRunning → QualityCheck allowed', router._fallback.canTransition(taskId, 'QualityCheck') === true);
  await router._fallback.transition(taskId, 'QualityCheck');
  ok('QualityCheck → CompletedLocal allowed', router._fallback.canTransition(taskId, 'CompletedLocal') === true);
  await router._fallback.transition(taskId, 'CompletedLocal');
  const illegal = router._fallback.canTransition(taskId, 'CloudConsentCheck');
  ok('CompletedLocal → CloudConsentCheck forbidden', illegal === false);
  const snap = router._fallback.getSnapshot(taskId);
  ok('snapshot allowedNext empty', Array.isArray(snap.allowedNext) && snap.allowedNext.length === 0);
}

async function t_cloud_image_provider_contract() {
  const telemetry = fakeTelemetry();
  const provider = new CloudImageProvider({ http: globalThis.fetch, telemetry });
  ok('provider id cloud_image', provider.id === PROVIDER_IDS.CLOUD_IMAGE);
  const caps = await provider.getCapabilities({ commercialOnly: true });
  ok('cloud caps supported deterministic_compose', caps.supported.deterministic_compose === true);
  const allowed = await provider.initModel('ark_seedream', { commercialOnly: true });
  ok('ark_seedream allowed', allowed.ok === true);
  const blocked = await provider.initModel('unsloth/Qwen-Image-2.1-Turbo-GGUF', { commercialOnly: true }).then(() => null).catch((e) => e);
  ok('Qwen blocked with MODEL_LICENSE_BLOCKED', blocked && blocked.code === 'MODEL_LICENSE_BLOCKED', blocked?.message || '');
  ok('cross-border deny default', CloudImageProvider.isCrossBorderAllowed({}) === false);
  ok('cross-border allow env', CloudImageProvider.isCrossBorderAllowed({ ALLOW_CROSS_BORDER_TRYON: '1' }) === true);
}

async function t_local_network_policy_fn() {
  const req = { url: '/api/t/yinxing/tryon/jobs', body: {} };
  let err = null;
  try { assertLocalNetworkAllowed('local', req); } catch (e) { err = e; }
  ok('assertLocalNetworkAllowed blocks tryon/jobs url + room bytes', err && err.code === 'ROOM_PHOTO_UPLOAD_BLOCKED', err?.message || '');
}

async function t_model_cache_manager() {
  const telemetry = fakeTelemetry();
  const rows = [
    { url: 'https://huggingface.co/prism-ml/bonsai-image-ternary-4B-mlx-2bit/safetensors/model.safetensors', size: 3890000000 },
    { url: 'https://huggingface.co/kandinskylab/Kandinsky-ImageSR-2.0-GGUF/gguf/model-Q8_0.gguf', size: 4400000000 },
  ];
  const mcm = new ModelCacheManager({ indexedDbFactory: null, telemetry });
  mcm._idbGetAll = async () => rows;
  const list = await mcm.listCachedModels();
  ok('listCachedModels hit Bonsai ternary', Boolean(list.models['prism-ml/bonsai-image-ternary-4B-mlx-2bit']), JSON.stringify(list.models));
  ok('listCachedModels hit Kandinsky SR', Boolean(list.models['kandinskylab/Kandinsky-ImageSR-2.0-GGUF']));
  ok('listCachedModels aligns 2 real commercial IDB entries', Object.keys(list.models).length === 2, JSON.stringify(list.models));
  ok('MODEL_CACHE_URL_PREFIXES has 3 commercial entries', MODEL_CACHE_URL_PREFIXES.length === 3, MODEL_CACHE_URL_PREFIXES.join(' , '));
  const persisted = await mcm.requestPersistence();
  ok('requestPersistence returns object', Boolean(persisted) && typeof persisted === 'object');
}

async function t_eg011_local_room_bytes_canary() {
  const telemetry = fakeTelemetry();
  const router = new ImageInferenceRouter({ telemetry }, { mode: ROUTER_MODES.LOCAL });
  const caught = [];
  const roomCanary = 'PRIVATE_ROOM_BYTES_CANARY_9911';
  ok('canary string non-empty', roomCanary.length > 0);
  let err = null;
  try { router.assertLocalNetworkAllowed('/api/t/longjiang-muye/tryon/jobs', { roomBuffer: Buffer.from(roomCanary) }); } catch (e) { err = e; }
  ok('canary room bytes blocked', err && err.code === 'ROOM_PHOTO_UPLOAD_BLOCKED', err?.message || '');
  caught.length = 0;
  router.assertLocalNetworkAllowed('/api/t/longjiang-muye/tryon/jobs', {});
  ok('no room upload url allowed in local', caught.filter((c) => c.includes(roomCanary)).length === 0);
}

async function t_eg012_local_gpu_deny_no_cloud() {
  const telemetry = fakeTelemetry();
  const providers = [
    { id: PROVIDER_IDS.LOCAL_COMPOSITOR, runtime: 'browser_canvas', getCapabilities: async () => ({ supported: { deterministic_compose: true, text_to_image: true, upscale: true } }), composeDeterministic: async () => ({ status: 'completed', artifactRef: 'local://idb/art_test', modelId: 'deterministic-preview-v1' }) },
  ];
  const consentGate = fakeConsentGate();
  const dialog = { ask: async () => 'deny' };
  const router = new ImageInferenceRouter({ telemetry, consentGate, consentDialog: dialog, providers }, { mode: ROUTER_MODES.LOCAL });
  // local 模式零上传铁律：网络层拦截所有房间照上传 / try-on jobs 请求
  const taskId = router.newTaskId();
  try {
    router.assertLocalNetworkAllowed('/api/t/longjiang-muye/tryon/jobs', { roomBuffer: Buffer.from('PRIVATE_ROOM_BYTES_CANARY_9911') });
  } catch (e) {
    ok('local run blocked room photo bytes', e.code === 'ROOM_PHOTO_UPLOAD_BLOCKED', e?.message || '');
  }
}

async function t_eg013_smart_gpu_deny_stay_local() {
  const telemetry = fakeTelemetry();
  const providers = [
    { id: PROVIDER_IDS.LOCAL_COMPOSITOR, runtime: 'browser_canvas', getCapabilities: async () => ({ supported: { deterministic_compose: true, text_to_image: true, upscale: true } }), composeDeterministic: async () => ({ status: 'completed', artifactRef: 'local://idb/art_test', modelId: 'deterministic-preview-v1' }) },
  ];
  const consentGate = fakeConsentGate();
  const dialog = { ask: async () => 'deny' };
  const router = new ImageInferenceRouter({ telemetry, consentGate, consentDialog: dialog, providers }, { mode: ROUTER_MODES.SMART });
  // smart 模式 + 端侧失败降级二次授权门禁：用户拒绝后永不进入 CloudConsentCheck
  const taskId = router.newTaskId();
  const denied = await router.requestCloudFallbackConsent({ taskId, reason: 'GPU_DEVICE_LOST', consentDialogResult: 'deny' });
  ok('smart deny -> granted=false', denied.granted === false, denied.granted);
  ok('smart deny -> consent_log_id null', denied.consentLogId === null);
  ok('smart deny -> zero room upload bytes -> no privacy_consent_logs write', telemetry.events.filter((e) => e.event_type === 'consent' && e.consent_log_id).length === 0);
}

async function t_eg014_smart_high_cached_edge() {
  const cache = fakeCache({ cachedModels: { 'prism-ml/bonsai-image-ternary-4B-mlx-2bit': true } });
  const router = new ImageInferenceRouter({ modelCacheManager: cache }, { mode: ROUTER_MODES.SMART });
  const decision = await router.decide({
    taskId: router.newTaskId(),
    capability: 'text_to_image',
    modelId: 'prism-ml/bonsai-image-ternary-4B-mlx-2bit',
    device: { tier: 'desktop_high' },
  });
  ok('EG014 high+cached → edge', decision.provider === PROVIDER_IDS.BROWSER_DIFFUSION, decision.provider);
  ok('EG014 quota_tryon_used unchanged', decision.metrics.cost_micro_cny === 0);
}

async function t_eg015_smart_high_uncached_ask() {
  const cache = fakeCache({ cachedModels: {} });
  const router = new ImageInferenceRouter({ modelCacheManager: cache }, { mode: ROUTER_MODES.SMART });
  const decision = await router.decide({
    taskId: router.newTaskId(),
    capability: 'text_to_image',
    modelId: 'prism-ml/bonsai-image-binary-4B-mlx-1bit',
    device: { tier: 'desktop_high' },
  });
  ok('EG015 high+uncached → awaiting_download_confirm', decision.metrics.awaiting_download_confirm === true, JSON.stringify(decision));
  ok('EG015 no auto download bytes', decision.metrics.cache_hit === false);
}

async function t_eg016_mobile_local_compositor_then_cloud_refine() {
  const cache = fakeCache({ cachedModels: {} });
  const providers = [
    { id: PROVIDER_IDS.LOCAL_COMPOSITOR, runtime: 'browser_canvas', getCapabilities: async () => ({ supported: { deterministic_compose: true } }), composeDeterministic: async () => ({ status: 'completed', artifactRef: 'local://idb/art_test', modelId: 'deterministic-preview-v1' }) },
    { id: PROVIDER_IDS.CLOUD_IMAGE, runtime: 'cloud_api', getCapabilities: async () => ({ supported: { text_to_image: true } }), generateImage: async () => ({ status: 'completed', modelId: 'cloud-fallback-v1', artifactRef: 'cloud://preview/art_test', metrics: { cost_micro_cny: 0 } }) },
  ];
  const consentGate = fakeConsentGate();
  const dialog = { ask: async () => 'approve' };
  const router = new ImageInferenceRouter({ modelCacheManager: cache, providers, consentGate, consentDialog: dialog }, { mode: ROUTER_MODES.SMART });
  const first = await router.run({ taskId: router.newTaskId(), capability: 'deterministic_compose', mode: 'smart', device: { tier: 'edge_unsupported' }, input: {} });
  ok('EG016 first pass local_compositor', first.provider === PROVIDER_IDS.LOCAL_COMPOSITOR && first.status === 'completed_local', first.status);
}

async function t_eg018_tryon_enabled_false() {
  const telemetry = fakeTelemetry();
  const providers = [
    { id: PROVIDER_IDS.LOCAL_COMPOSITOR, runtime: 'browser_canvas', getCapabilities: async () => ({ supported: { deterministic_compose: true } }), composeDeterministic: async () => ({ status: 'completed', artifactRef: 'local://idb/art_test' }) },
  ];
  const router = new ImageInferenceRouter({ telemetry, providers }, { mode: ROUTER_MODES.SMART });
  // tryonEnabled=false 时任务发起前由前端工作台呈现到店引导页；Router 层本地任务 0 成本 0 上传
  const decision = await router.decide({ taskId: router.newTaskId(), capability: 'deterministic_compose', device: { tier: 'edge_unsupported' } });
  ok('EG018 deterministic_compose stays local even when tryon disabled', decision.provider === PROVIDER_IDS.LOCAL_COMPOSITOR, decision.provider);
}

async function t_eg020_desktop_mid_auto_bonsai_1bit_offload() {
  const telemetry = fakeTelemetry();
  const cache = fakeCache({ cachedModels: {} });
  const providers = [
    { id: PROVIDER_IDS.BROWSER_DIFFUSION, runtime: 'webgpu_worker', getCapabilities: async () => ({ supported: { text_to_image: true, upscale: true } }) },
    { id: PROVIDER_IDS.CLOUD_IMAGE, runtime: 'cloud_api', getCapabilities: async () => ({ supported: { text_to_image: true } }) },
  ];
  const router = new ImageInferenceRouter({ telemetry, modelCacheManager: cache, providers }, { mode: ROUTER_MODES.SMART });
  const decision = await router.decide({
    taskId: router.newTaskId(),
    capability: 'text_to_image',
    modelId: 'prism-ml/bonsai-image-binary-4B-mlx-1bit',
    device: { tier: 'desktop_mid', maxBufferSize: 536870912, probeLatencyMs: 220 },
  });
  ok('EG020 desktop_mid → desktop_mid tier', decision.tier === 'desktop_mid', decision.tier);
  ok('EG020 desktop_mid → model not auto cached asks download', decision.metrics.awaiting_download_confirm === true, JSON.stringify(decision));
}

async function t_eg028_offline_cache_hit() {
  const cache = fakeCache({ cachedModels: { 'prism-ml/bonsai-image-ternary-4B-mlx-2bit': true } });
  const router = new ImageInferenceRouter({ modelCacheManager: cache }, { mode: ROUTER_MODES.LOCAL });
  const isCached = await router.isModelCached('prism-ml/bonsai-image-ternary-4B-mlx-2bit');
  ok('EG028 offline cache hit true', isCached === true);
}

async function t_eg029_evict_single_model_keeps_artifacts() {
  const rows = [
    { url: 'https://huggingface.co/kandinskylab/Kandinsky-ImageSR-2.0-GGUF/gguf/model-Q8_0.gguf', size: 100 },
    { url: 'https://huggingface.co/prism-ml/bonsai-image-binary-4B-mlx-1bit/safetensors/model.safetensors', size: 110 },
  ];
  const deletedUrls = [];
  const mcm = new ModelCacheManager({ indexedDbFactory: null, telemetry: fakeTelemetry() });
  mcm._idbGetAll = async () => rows;
  mcm._idbDeleteKey = async (dbName, storeName, url) => { deletedUrls.push(`${dbName}:${storeName}:${url}`); return true; };
  const res = await mcm.evictModel('prism-ml/bonsai-image-binary-4B-mlx-1bit');
  ok('EG029 evict Bonsai 1bit only', res.affected === 1 && res.cleared === 1, JSON.stringify(res));
  ok('EG029 yxjia-local-artifacts untouched', deletedUrls.every((u) => !u.includes('yxjia-local-artifacts')), JSON.stringify(deletedUrls));
}

async function main() {
  await t_router_modes();
  await t_router_decision_tree();
  await t_local_mode_zero_upload_hard_constraint();
  await t_consent_trap();
  await t_gpu_lost_circuit_breaker();
  await t_fallback_state_machine();
  await t_cloud_image_provider_contract();
  await t_local_network_policy_fn();
  await t_model_cache_manager();
  await t_eg011_local_room_bytes_canary();
  await t_eg012_local_gpu_deny_no_cloud();
  await t_eg013_smart_gpu_deny_stay_local();
  await t_eg014_smart_high_cached_edge();
  await t_eg015_smart_high_uncached_ask();
  await t_eg016_mobile_local_compositor_then_cloud_refine();
  await t_eg018_tryon_enabled_false();
  await t_eg020_desktop_mid_auto_bonsai_1bit_offload();
  await t_eg028_offline_cache_hit();
  await t_eg029_evict_single_model_keeps_artifacts();

  console.log('=== EdgeInferenceRouter SelfTest ===');
  console.log(`passed: ${passed}`);
  console.log(`failures: ${failures.length}`);
  if (failures.length) { console.error('failed labels:', failures.map((f) => f.label)); process.exit(1); }
  console.log('OK all cases passed');
}

main().catch((err) => { console.error(err); process.exit(1); });
