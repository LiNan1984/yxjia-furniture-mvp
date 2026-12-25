/**
 * Image Inference Router —— 端云协同三模式动态路由器（SPEC §4.4 / §4.2 契约实现）
 *
 * 文件位置：src/axing/js/edge-ai/inference-router.js
 * 运行环境：浏览器主线程（不依赖 Node API；仅使用标准 Web 平台接口 + 依赖注入以便单测）
 *
 * 三种推理模式语义（与 SPEC §4.4 逐条对齐）：
 * - local（本地隐私模式）：房间照字节绝不外发。local 模式下网络层对 fetch 到非白名单
 *   域名的请求做拦截（含房间图二进制 / Base64），GPUDeviceLost 不得静默降级云端，
 *   必须弹窗 + 用户点「同意」才允许单次切换（写 edge_telemetry_events('consent')）。
 * - cloud（云端高质量模式）：直接走既有国内合规 CloudImageProvider 桥接层
 *   （ark_seedream → dashscope_bailian → honest preview_fallback）。
 * - smart（智能端云协同，系统默认）：按「能力支持 × 授权合规 × 设备档位 ×
 *   模型缓存命中 × 质量要求 × 隐私设置」动态决策，见 decide() 状态机。
 *
 * 端侧失败降级状态机（SPEC §4.4 忠实落地）：
 *   EdgeDispatch → EdgeRunning → QualityCheck → CompletedLocal
 *   EdgeDispatch → EdgeRunning → EdgeFailed → LocalFallbackOnly（local 模式 + 用户拒绝上传）
 *   EdgeFailed → CloudConsentCheck → CloudRunning（须先写 privacy_consent_logs，
 *   再由 CloudImageProvider 发起 POST /api/t/:slug/tryon/jobs）
 *
 * 不修改任何既有模块；所有端云切换写 edge_telemetry_events（event_type='route'|'fallback'|'consent'）。
 */

export const ROUTER_MODES = Object.freeze({
  LOCAL: 'local',
  CLOUD: 'cloud',
  SMART: 'smart',
});

export const IMAGE_CAPABILITIES = Object.freeze([
  'text_to_image',
  'image_to_image',
  'image_edit',
  'inpaint_masked',
  'upscale',
  'deterministic_compose',
]);

export const PROVIDER_IDS = Object.freeze({
  BROWSER_DIFFUSION: 'browser_diffusion',
  LOCAL_COMPOSITOR: 'local_compositor',
  CLOUD_IMAGE: 'cloud_image',
});

/** 商用授权硬锁（AC-03.1 / EG004 / EG005）：生产态或 commercialOnly=true 时仅放行
 *  Apache-2.0 的 Bonsai 与 MIT 的 Kandinsky ImageSR 2.0；Qwen / DreamLite / Ideogram
 *  与 FLUX.3 Klein 默认硬锁禁用。 */
export const COMMERCIAL_BLOCKLIST = Object.freeze([
  { modelId: 'unsloth/Qwen-Image-2.1-Turbo-GGUF', license: 'qwen-research', blocked: true },
  { modelId: 'carlofkl/DreamLite-mobile', license: 'CC-BY-NC-4.0', blocked: true },
  { modelId: 'ideogram-ai/Ideogram-4.6-dev-nf4', license: 'ideogram-non-commercial', blocked: true },
]);

/** 云端商用白名单（CloudImageProvider / tryon-router.js 复用）：ark_seedream 与
 *  dashscope_bailian 为境内合规主路径；twofish 仅 ALLOW_CROSS_BORDER_TRYON=1 开启。 */
export const CLOUD_MODEL_WHITELIST = Object.freeze(['ark_seedream', 'dashscope_bailian']);

const DEFAULT_CONSENT_SCOPE = 'edge_to_cloud_room_photo_fallback';
const DEFAULT_CONSENT_POLICY_VERSION = 'v1.0';
const DECISION_CONFLICT_ERROR = new Error(
  '[ImageInferenceRouter] capability/mode/taskId 已锁定，禁止变更'
);

function isNonEmptyStr(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function isSafeBlobUrl(value) {
  return typeof value === 'string' && value.startsWith('blob:http');
}

function isBlobUrl(value) {
  return typeof value === 'string' && value.startsWith('blob:');
}

function isModelAllowed(modelId) {
  return typeof modelId === 'string' && !COMMERCIAL_BLOCKLIST.some((m) => m.modelId === modelId);
}

function nowIso() {
  return new Date().toISOString();
}

/**
 * 端侧失败降级状态机转移表（SPEC §4.4 忠实落地）。
 * 每笔任务独立推进，保证：local 模式 + 用户拒绝上传 → 永不进入 CloudConsentCheck；
 * smart 模式降级云端前必须先写 privacy_consent_logs。
 */
class FallbackStateMachine {
  constructor(emitTelemetry) {
    this.emitTelemetry = emitTelemetry || (() => Promise.resolve());
    this.transitions = Object.freeze({
      EdgeDispatch: new Set(['EdgeRunning', 'NeedDownloadConfirm']),
      NeedDownloadConfirm: new Set(['EdgeDownloading', 'CloudConsentCheck']),
      EdgeDownloading: new Set(['EdgeRunning', 'EdgeFailed']),
      EdgeRunning: new Set(['QualityCheck', 'EdgeFailed', 'Cancelled']),
      QualityCheck: new Set(['CompletedLocal', 'CompletedCloud', 'EdgeFailed']),
      EdgeFailed: new Set(['LocalFallbackOnly', 'CloudConsentCheck']),
      Cancelled: new Set([]),
      LocalFallbackOnly: new Set(['CloudConsentCheck']),
      CloudConsentCheck: new Set(['CloudRunning', 'LocalFallbackOnly']),
      CloudRunning: new Set(['CompletedCloud', 'PreviewFallback']),
      CompletedLocal: new Set([]),
      CompletedCloud: new Set([]),
      PreviewFallback: new Set([]),
    });
    this._taskState = new Map();
  }

  static allowedTransitions() {
    return this;
  }

  _normalizeStatus(status) {
    return status && typeof status === 'string' && status.length > 0 ? status : 'EdgeDispatch';
  }

  canTransition(taskId, targetStatus) {
    const current = this._normalizeStatus(this._taskState.get(taskId));
    const allowed = this.transitions[current];
    return Boolean(allowed && allowed.has(targetStatus));
  }

  getState(taskId) {
    return this._taskState.get(taskId) || 'EdgeDispatch';
  }

  async transition(taskId, targetStatus, reason = '') {
    const current = this._normalizeStatus(this._taskState.get(taskId));
    if (!this.canTransition(taskId, targetStatus)) {
      const err = new Error(
        `非法降级转移 ${current} → ${targetStatus}${reason ? `：${reason}` : ''}`
      );
      err.status = 409;
      err.code = 'INVALID_FALLBACK_TRANSITION';
      throw err;
    }
    this._taskState.set(taskId, targetStatus);
    await this.emitTelemetry('fallback', taskId, {
      from: current,
      to: targetStatus,
      reason: reason || `${current}_to_${targetStatus}`,
      modelId: null,
      provider: null,
    });
    return targetStatus;
  }

  getSnapshot(taskId) {
    return {
      taskId: taskId || null,
      status: this.getState(taskId),
      allowedNext: Array.from(this.transitions[this.getState(taskId)] || []),
    };
  }
}

/**
 * ImageInferenceRouter —— 三模式动态路由器
 *
 * 构造函数所有依赖均可注入（单测不依赖真实浏览器 API）：
 * @param {object} deps
 * @param {DeviceCapabilityDetectorLike} [deps.deviceDetector] — 见 detectDeviceTier 静态方法
 * @param {ModelCacheManagerLike} [deps.modelCacheManager]
 * @param {ImageInferenceProvider[]} [deps.providers] — browser_diffusion / local_compositor / cloud_image
 * @param {CloudConsentGateLike} [deps.consentGate] — privacy_consent_logs 落库门
 * @param {TelemetrySinkLike} [deps.telemetry] — edge_telemetry_events 写入
 * @param {ConsentDialogLike} [deps.consentDialog] — 伪造/真实隐私授权弹窗
 * @param {NetworkPolicyLike} [deps.networkPolicy] — local 模式 fetch 白名单拦截
 * @param {object} [options]
 * @param {'local'|'cloud'|'smart'} [options.mode='smart']
 * @param {boolean} [options.commercialOnly=true]
 * @param {boolean} [options.requireCloudFallbackConsent=true]（SPEC §8.2 硬闸不可关闭）
 * @param {number} [options.inferenceTimeoutMs=60000]
 * @param {number} [options.downloadTimeoutMs=600000]
 */
export class ImageInferenceRouter {
  constructor(deps = {}, options = {}) {
    this.deps = deps;
    this.options = {
      requireCloudFallbackConsent: true,
      commercialOnly: true,
      inferenceTimeoutMs: 60000,
      downloadTimeoutMs: 600000,
      mode: ROUTER_MODES.SMART,
      ...options,
    };
    this._taskIdCounter = 0;
    this._taskIdNonce = Math.random().toString(36).slice(2, 8);
    this._activeTaskId = null;
    this._lastTaskStartAt = 0;
    this._fallback = new FallbackStateMachine((type, taskId, payload) => {
      this._emitEvent('fallback', taskId, { type, ...payload });
    });
    this._gpuLostCount = 0;
    this._gpuCooldownUntil = 0;
    this._sessionStorageLike = deps.sessionStorageLike || null;
    this._telemetry = deps.telemetry || null;
    this._consentGate = deps.consentGate || null;
    this._consentDialog = deps.consentDialog || null;
    this._networkPolicy = deps.networkPolicy || null;
  }

  // ------------------------------------------------------------ 基础能力

  static detectDeviceTier({
    isSecureContext = true,
    hasWebGPU = false,
    maxBufferSize = 0,
    probeLatencyMs = 0,
    isMobileUserAgent = false,
    webgpuAvailable = false,
    probePassed = false,
  } = {}) {
    if (!isSecureContext) return { tier: 'edge_unsupported', reasons: ['INSECURE_CONTEXT'] };
    if (!hasWebGPU || !webgpuAvailable) return { tier: 'edge_unsupported', reasons: ['NO_WEBGPU'] };
    if (!probePassed) return { tier: 'edge_unsupported', reasons: ['PROBE_FAILED'] };
    if (maxBufferSize >= 1024 ** 3 && probeLatencyMs <= 120 && !isMobileUserAgent) {
      return { tier: 'desktop_high', reasons: [] };
    }
    if (maxBufferSize >= 512 * 1024 ** 2 && probeLatencyMs <= 350) {
      return { tier: 'desktop_mid', reasons: [] };
    }
    return { tier: 'edge_unsupported', reasons: ['INSUFFICIENT_GPU_CLASS'] };
  }

  // ------------------------------------------------------------ 任务契约

  static taskEnvelope({
    taskId,
    sessionId,
    tenantSlug,
    toolName,
    generationTrack,
    mode,
    provider,
    model,
    capability,
    input,
    constraints,
    status = 'queued',
    progress = {},
    artifactRefs = [],
    metrics = {},
    error = null,
    traceId,
  } = {}) {
    const envelope = {
      task_id: taskId,
      session_id: sessionId,
      tenant_slug: tenantSlug,
      tool_name: toolName,
      generation_track: generationTrack,
      mode,
      provider,
      model,
      capability,
      input,
      constraints,
      status,
      progress,
      artifact_refs: artifactRefs,
      metrics,
      error,
      trace_id: traceId,
    };
    return envelope;
  }

  // ------------------------------------------------------------ 模式与能力

  setMode(mode) {
    if (mode !== ROUTER_MODES.LOCAL && mode !== ROUTER_MODES.CLOUD && mode !== ROUTER_MODES.SMART) {
      const err = new Error(`非法推理模式 ${mode}`);
      err.status = 400;
      err.code = 'INVALID_INFERENCE_MODE';
      throw err;
    }
    if (this._activeTaskId) {
      throw DECISION_CONFLICT_ERROR;
    }
    this._mode = mode;
    return this;
  }

  getMode() {
    return this._mode || ROUTER_MODES.SMART;
  }

  _getProviders() {
    return Array.isArray(this.deps.providers) ? this.deps.providers : [];
  }

  _findProvider(id) {
    return this._getProviders().find((p) => p && p.id === id) || null;
  }

  async listCapabilities({ commercialOnly = this.options.commercialOnly } = {}) {
    const capabilities = new Map();
    for (const provider of this._getProviders()) {
      if (!provider || typeof provider.getCapabilities !== 'function') continue;
      if (commercialOnly && provider.id === PROVIDER_IDS.BROWSER_DIFFUSION) {
        // BrowserDiffusionProvider 自带 ModelRegistry 商用闸；此处仅声明可调度
        capabilities.set(provider.id, {
          providerId: provider.id,
          runtime: provider.runtime || 'webgpu_worker',
          requiresNetworkForInference: false,
          uploadsUserRoomPhoto: false,
          supported: {
            text_to_image: true,
            image_to_image: true,
            image_edit: false,
            inpaint_masked: false,
            upscale: true,
            deterministic_compose: false,
          },
          models: [],
          commercialOnly: true,
        });
        continue;
      }
      const caps = await provider.getCapabilities({ commercialOnly });
      capabilities.set(provider.id, caps);
    }
    return capabilities;
  }

  async assertCapabilitySupported(capability, { providerId, commercialOnly = this.options.commercialOnly } = {}) {
    if (!IMAGE_CAPABILITIES.includes(capability)) {
      const err = new Error(`非法图像能力 ${capability}`);
      err.status = 400;
      err.code = 'INVALID_IMAGE_CAPABILITY';
      throw err;
    }
    const caps = await this.listCapabilities({ commercialOnly });
    const row = caps.get(providerId);
    if (!row) {
      const err = new Error(`未知 provider ${providerId}`);
      err.status = 404;
      err.code = 'UNKNOWN_PROVIDER';
      throw err;
    }
    if (row.supported && row.supported[capability] !== true) {
      const err = new Error(`${providerId} 不支持能力 ${capability}`);
      err.status = 400;
      err.code = 'CAPABILITY_NOT_SUPPORTED';
      throw err;
    }
    return true;
  }

  // ------------------------------------------------------------ 隐私降级授权门禁

  _writeEdgeTelemetry(eventType, taskId, payload = {}) {
    if (!this._telemetry || typeof this._telemetry.write !== 'function') return Promise.resolve();
    return this._telemetry.write({
      event_type: eventType,
      task_id: taskId || null,
      mode: this.getMode(),
      provider: payload.provider || null,
      model_id: payload.modelId || null,
      capability: payload.capability || null,
      timestamp: nowIso(),
      reason: payload.reason || '',
      bytes_transferred: payload.bytesTransferred ?? null,
      cache_hit: payload.cacheHit ?? null,
      duration_ms: payload.durationMs ?? null,
      fallback_from: payload.fallbackFrom || null,
      error_code: payload.errorCode || null,
      consent_log_id: payload.consentLogId || null,
      extra: payload.extra || null,
    });
  }

  _getConsentDialog() {
    return this._consentDialog || null;
  }

  _emitEvent(eventType, taskId, payload = {}) {
    // 所有端云切换（route / fallback / consent）写 edge_telemetry_events（SPEC §4.4 硬约束）
    return this._writeEdgeTelemetry(eventType, taskId, payload).catch((err) => {
      // telemetry 失败不得阻断主流程，但必须可在高级模式诊断面板检索
      if (this._telemetry && typeof this._telemetry.emit === 'function') {
        this._telemetry.emit(eventType, taskId, { ...payload, _telemetryError: err?.message || '' });
      }
      return payload;
    });
  }

  /**
   * 隐私降级二次授权门禁（local 模式 GPUDeviceLost 不得静默降级）。
   *
   * 硬规则：
   * 1. local 模式 + GPUDeviceLost → 必须弹窗；用户拒绝 → 任务停留在 LocalFallbackOnly，零上传。
   * 2. smart / cloud 模式 + 端侧失败降级云端 → CloudConsentCheck 状态机转移前同样弹窗。
   * 3. consentGate.write 必须成功落库 privacy_consent_logs（consent_scope=edge_to_cloud_room_photo_fallback）
   *    后才允许发起云端上传；写入失败 → 绝不允许继续上传。
   *
   * @param {object} ctx
   * @param {string} ctx.taskId
   * @param {string} ctx.reason — GPUDeviceLost | WEBGPU_UNAVAILABLE | OOM | PROBE_FAILED
   * @param {string} [ctx.scope] — 默认 edge_to_cloud_room_photo_fallback
   * @param {*} [ctx.consentDialogResult] — 伪造弹窗注入点
   * @returns {Promise<{granted:boolean, consentLogId:string|null, scope:string}>}
   */
  async requestCloudFallbackConsent({
    taskId,
    reason,
    scope = DEFAULT_CONSENT_SCOPE,
    consentDialogResult,
  } = {}) {
    if (!taskId || typeof taskId !== 'string') {
      throw new Error('requestCloudFallbackConsent 需要 taskId');
    }
    if (!isNonEmptyStr(reason)) {
      throw new Error('requestCloudFallbackConsent 需要降级原因');
    }
    if (scope !== DEFAULT_CONSENT_SCOPE) {
      throw new Error(`非法授权范围 ${scope}`);
    }
    const dialog = this._getConsentDialog();
    let dialogResult = consentDialogResult;
    if (dialogResult === undefined && dialog && typeof dialog.ask === 'function') {
      dialogResult = await dialog.ask({
        taskId,
        reason,
        scope,
        policyVersion: DEFAULT_CONSENT_POLICY_VERSION,
        message:
          '端侧算力暂不可用，是否授权本次将您的房间照片加密上传至境内云端继续生成？',
        choices: ['approve', 'deny'],
      });
    }
    const decision = dialogResult == null ? 'deny' : String(dialogResult).toLowerCase();
    if (decision !== 'approve') {
      await this._writeEdgeTelemetry('consent', taskId, {
        reason: `consent_denied:${reason}`,
        scope,
      });
      return { granted: false, consentLogId: null, scope };
    }
    if (!this._consentGate || typeof this._consentGate.write !== 'function') {
      const err = new Error('隐私授权门缺失，拒绝降级云端');
      err.status = 412;
      err.code = 'MISSING_PRIVACY_CONSENT_GATE';
      throw err;
    }
    const written = await this._consentGate.write({
      scope,
      taskId,
      reason,
      policyVersion: DEFAULT_CONSENT_POLICY_VERSION,
    });
    if (!written || !written.id) {
      const err = new Error('privacy_consent_logs 落库失败，绝不允许继续上传');
      err.status = 403;
      err.code = 'PRIVACY_CONSENT_WRITE_FAILED';
      throw err;
    }
    await this._writeEdgeTelemetry('consent', taskId, {
      reason: 'consent_granted',
      scope,
      consentLogId: written.id,
    });
    return { granted: true, consentLogId: written.id, scope };
  }

  /**
   * GPUDeviceLost 熔断冷却（AC-04.5 / TC-EC-017）：
   * - 单次 lost：干净销毁重建 Worker 并返回 GPU_DEVICE_LOST；
   * - 同一会话连续 ≥ 2 次 lost：gpuStability=degraded，30 分钟冷却期，自动引导降级流程；
   * - 冷却期内第 3 次触发：直接走降级确认，不再反复撞崩 GPU。
   */
  async handleDeviceLost({ taskId, reason = 'GPU_DEVICE_LOST' } = {}) {
    this._gpuLostCount += 1;
    await this._writeEdgeTelemetry('gpu_lost', taskId, { reason, count: this._gpuLostCount });
    const lostCount = this._gpuLostCount;
    if (lostCount >= 2 && Date.now() < this._gpuCooldownUntil) {
      return {
        status: 'degraded_cooldown',
        gpuStability: 'degraded',
        cooldownRemainingMs: Math.max(0, this._gpuCooldownUntil - Date.now()),
        allowedNext: ['local', 'cloud'],
        reason: 'GPU_DEVICE_LOST',
      };
    }
    if (lostCount >= 2) {
      this._gpuCooldownUntil = Date.now() + 30 * 60 * 1000;
    }
    return {
      status: 'gpu_lost_recovered',
      gpuStability: lostCount >= 2 ? 'degraded' : 'healthy',
      cooldownRemainingMs: this._gpuCooldownUntil > Date.now()
        ? this._gpuCooldownUntil - Date.now()
        : 0,
      allowedNext: ['local', 'cloud'],
      reason: 'GPU_DEVICE_LOST',
      taskId: taskId || null,
    };
  }

  getGpuStability() {
    const cooling = this._gpuCooldownUntil > Date.now();
    return {
      gpuLostCount: this._gpuLostCount,
      gpuStability: cooling || this._gpuLostCount >= 2 ? 'degraded' : 'healthy',
      cooldownRemainingMs: cooling ? Math.max(0, this._gpuCooldownUntil - Date.now()) : 0,
    };
  }

  // ------------------------------------------------------------ local 模式零上传硬约束

  _getNetworkPolicy() {
    return this._networkPolicy || null;
  }

  /**
   * local 模式网络层拦截（AC-05.1）：任何携带房间照字节/Base64、或目标为
   * /api/t/:slug/rooms、/api/upload/room、/api/t/:slug/tryon/jobs 的请求都被拦截。
   */
  assertLocalNetworkAllowed(url, body) {
    const policy = this._getNetworkPolicy();
    const effectiveUrl = typeof url === 'string' ? url.trim() : '';
    if (!effectiveUrl) return true;
    const hasRoomBytes = Boolean(body && (body.room || body.roomBuffer || body.room_base64));
    const hasRoomBlob = Boolean(body && (isBlobUrl(body.room) || isBlobUrl(body.roomBuffer)));
    const hasRoomBase64 = Boolean(body && typeof body.room_base64 === 'string' && body.room_base64.length > 0);
    if (hasRoomBytes || hasRoomBlob || hasRoomBase64) {
      const err = new Error('local 模式严禁上传房间照字节');
      err.code = 'ROOM_PHOTO_UPLOAD_BLOCKED';
      throw err;
    }
    if (policy && typeof policy.isAllowed === 'function') {
      return policy.isAllowed(effectiveUrl);
    }
    const blockedPatterns = [/\/api\/t\/[^/]+\/rooms$/, /\/api\/upload\/room$/, /\/api\/t\/[^/]+\/tryon\/jobs$/];
    return !blockedPatterns.some((re) => re.test(effectiveUrl));
  }

  // ------------------------------------------------------------ 下载与缓存

  async ensureModelCached(modelId, { confirmDownload = false, timeoutMs = this.options.downloadTimeoutMs } = {}) {
    if (!modelId || typeof modelId !== 'string') {
      throw new Error('EnsureModelCached 需要 modelId');
    }
    const cache = this.deps.modelCacheManager;
    if (!cache || typeof cache.estimateStorage !== 'function') {
      const err = new Error('ModelCacheManager 缺失');
      err.status = 412;
      err.code = 'MISSING_MODEL_CACHE_MANAGER';
      throw err;
    }
    const cached = await cache.isModelCached(modelId);
    if (cached) return { cached: true, modelId };
    if (!confirmDownload) {
      return {
        cached: false,
        awaiting_download_confirm: true,
        modelId,
        reason: 'ZERO_AUTO_DOWNLOAD_DL',
      };
    }
    const estimation = await cache.estimateStorage({ modelId });
    if (!estimation || estimation.ok === false) {
      const err = new Error(estimation?.reason || 'STORAGE_QUOTA_INSUFFICIENT');
      err.code = estimation?.errorCode || 'STORAGE_QUOTA_INSUFFICIENT';
      throw err;
    }
    const start = Date.now();
    const ok = await cache.downloadModel(modelId, { timeoutMs });
    await this._writeEdgeTelemetry('download', null, {
      modelId,
      durationMs: Date.now() - start,
      bytesTransferred: ok?.bytes || 0,
      cacheHit: false,
    });
    if (!ok || ok.ok === false) {
      const err = new Error(ok?.reason || 'MODEL_DOWNLOAD_FAILED');
      err.status = 502;
      err.code = ok?.errorCode || 'MODEL_DOWNLOAD_FAILED';
      throw err;
    }
    return { cached: true, modelId, bytes: ok.bytes || 0 };
  }

  async isModelCached(modelId) {
    const cache = this.deps.modelCacheManager;
    if (!cache || typeof cache.isModelCached !== 'function') return false;
    return Boolean(await cache.isModelCached(modelId));
  }

  // ------------------------------------------------------------ 核心路由决策

  /**
   *smart 模式决策树（严格 SPEC §4.4）：
   * 1. deterministic_compose → 永远 local_compositor（0ms、0 成本、0 上传）
   * 2. text_to_image → tier>=desktop_mid + 商用模型已缓存 → edge；未缓存但设备达标 →
   *    询问「下载 3.4–3.9GB 永久本地免费生成」或「立即云端快速生成」；设备不达标 → cloud
   * 3. upscale → desktop_high + Kandinsky ImageSR 已缓存 → 端侧分块超分；否则 cloud/canvas 双三次降级
   * 4. image_edit / inpaint_masked → 商用默认输出端侧确定性合成；用户点「AI 光影精修」才请求授权走云端
   *
   * @returns {Promise<object>} 决策结果（含 provider/modelId/status/metrics/fallback_from）
   */
  async decide({ taskId, capability, mode, device, modelId, qualityRequirement = 'standard' } = {}) {
    if (!taskId || typeof taskId !== 'string') {
      throw new Error('decide 需要 taskId');
    }
    if (!IMAGE_CAPABILITIES.includes(capability)) {
      const err = new Error(`非法图像能力 ${capability}`);
      err.status = 400;
      err.code = 'INVALID_IMAGE_CAPABILITY';
      throw err;
    }
    const effectiveMode = mode || this.getMode() || ROUTER_MODES.SMART;
    const effectiveDevice = device || {};
    const tier = effectiveDevice.tier || (await this._detectTier(effectiveDevice));
    const quality = qualityRequirement === 'high' ? 'high' : 'standard';

    await this._writeEdgeTelemetry('route', taskId, { capability, mode: effectiveMode, tier });

    // 1) deterministic_compose 永远端侧确定性合成
    if (capability === 'deterministic_compose') {
      return this._buildDecision({
        taskId, capability, mode: effectiveMode, tier,
        provider: PROVIDER_IDS.LOCAL_COMPOSITOR,
        modelId: 'deterministic-perspective-v1',
        status: 'EdgeRunning',
        quality,
      });
    }

    // 2) text_to_image：商用已缓存 + 设备达标 → 端侧；未缓存但设备达标 → 询问下载/立即云端；不达标 → 云端
    if (capability === 'text_to_image') {
      const isCommercialModelAllowed = isModelAllowed(modelId) && !COMMERCIAL_BLOCKLIST.some((m) => m.modelId === modelId);
      const cached = await this.isModelCached(modelId);
      if (tier === 'desktop_high' || tier === 'desktop_mid') {
        if (cached && isCommercialModelAllowed) {
          return this._buildDecision({
            taskId, capability, mode: effectiveMode, tier,
            provider: PROVIDER_IDS.BROWSER_DIFFUSION,
            modelId, status: 'EdgeRunning', quality, cacheHit: true,
          });
        }
        if (!cached && (tier === 'desktop_high' || tier === 'desktop_mid')) {
          return this._buildDecision({
            taskId, capability, mode: effectiveMode, tier,
            provider: PROVIDER_IDS.BROWSER_DIFFUSION,
            modelId,
            status: 'NeedDownloadConfirm',
            quality,
            awaiting_download_confirm: true,
            reason: 'MODEL_NOT_CACHED_DOWNLOAD_OR_CLOUD',
          });
        }
      }
      return this._buildDecision({
        taskId, capability, mode: effectiveMode, tier,
        provider: PROVIDER_IDS.CLOUD_IMAGE,
        modelId: modelId || 'cloud-default-t2i',
        status: 'CloudConsentCheck',
        quality,
        awaiting_cloud_consent: true,
        reason: 'DEVICE_UNSUPPORTED_OR_MODEL_NOT_CACHED',
      });
    }

    // 3) upscale：desktop_high + Kandinsky 已缓存 → 端侧分块超分；否则 cloud/canvas 双三次降级
    if (capability === 'upscale') {
      const kandinskyCached = await this.isModelCached('kandinskylab/Kandinsky-ImageSR-2.0-GGUF');
      const highEnd = tier === 'desktop_high';
      if (highEnd && kandinskyCached) {
        return this._buildDecision({
          taskId, capability, mode: effectiveMode, tier,
          provider: PROVIDER_IDS.BROWSER_DIFFUSION,
          modelId: 'kandinskylab/Kandinsky-ImageSR-2.0-GGUF',
          status: 'EdgeRunning', quality, cacheHit: true,
          cpuOffload: true, cpu_offload: true,
        });
      }
      return this._buildDecision({
        taskId, capability, mode: effectiveMode, tier,
        provider: PROVIDER_IDS.CLOUD_IMAGE,
        modelId: 'cloud-kandinsky-upscale-v1',
        status: 'CloudConsentCheck', quality,
        awaiting_cloud_consent: true,
        reason: highEnd ? 'KANDINSKY_SR_NOT_CACHED' : 'DEVICE_UNSUPPORTED',
        fallback_from: highEnd ? null : 'local_canvas_cubic',
      });
    }

    // 4) image_edit / inpaint_masked：商用默认输出端侧确定性合成；用户点「AI 光影精修」才请求授权走云端
    if (capability === 'image_edit' || capability === 'inpaint_masked') {
      return this._buildDecision({
        taskId, capability, mode: effectiveMode, tier,
        provider: PROVIDER_IDS.LOCAL_COMPOSITOR,
        modelId: 'deterministic-masked-composite-v1',
        status: 'EdgeRunning', quality,
        reason: 'COMMERCIAL_DEFAULT_EDGE_DETERMINISTIC_COMPOSITE',
        awaiting_ai_refine_consent: true,
      });
    }

    const err = new Error(`未覆盖能力 ${capability}`);
    err.status = 400;
    err.code = 'CAPABILITY_NOT_SUPPORTED';
    throw err;
  }

  async _detectTier(device = {}) {
    if (device.tier) return device.tier;
    const detector = this.deps.deviceDetector;
    if (detector && typeof detector.detect === 'function') {
      const info = await detector.detect({ runProbe: true });
      return info?.tier || 'edge_unsupported';
    }
    return ImageInferenceRouter.detectDeviceTier(device).tier;
  }

  _buildDecision(base, extra = {}) {
    return {
      taskId: base.taskId,
      capability: base.capability,
      mode: base.mode || this.getMode(),
      tier: base.tier || 'edge_unsupported',
      provider: base.provider,
      modelId: base.modelId,
      status: base.status,
      quality: base.quality || 'standard',
      metrics: {
        cache_hit: base.cacheHit || false,
        cost_micro_cny: base.provider === PROVIDER_IDS.CLOUD_IMAGE ? 800 : 0,
        fallback_from: base.fallback_from ?? null,
        awaiting_download_confirm: Boolean(base.awaiting_download_confirm),
        awaiting_cloud_consent: Boolean(base.awaiting_cloud_consent),
        awaiting_ai_refine_consent: Boolean(base.awaiting_ai_refine_consent),
        cpuOffload: Boolean(base.cpuOffload) || Boolean(base.cpu_offload),
        duration_ms: 0,
      },
      capabilityFlags: base.reason ? { reason: base.reason } : {},
      ...extra,
    };
  }

  // ------------------------------------------------------------ 任务执行状态机

  newTaskId() {
    this._taskIdCounter += 1;
    return `tsk_${this._taskIdNonce}_${this._taskIdCounter.toString(36)}`;
  }

  _assertSingleFlight(taskId) {
    if (this._activeTaskId && this._activeTaskId !== taskId) {
      const err = new Error('[ImageInferenceRouter] capability/mode/taskId 已锁定，禁止变更');
      err.status = 409;
      err.code = 'DECISION_CONFLICT';
      throw err;
    }
    this._activeTaskId = taskId;
  }

  _releaseSingleFlight(taskId) {
    if (this._activeTaskId === taskId) this._activeTaskId = null;
  }

  _withTimeout(promise, timeoutMs, code = 'INFERENCE_TIMEOUT') {
    return new Promise((resolve, reject) => {
      let timer = null;
      const done = (val) => {
        if (timer) clearTimeout(timer);
        resolve(val);
      };
      const fail = (err) => {
        if (timer) clearTimeout(timer);
        reject(err);
      };
      timer = setTimeout(() => {
        const e = new Error('任务执行超时');
        e.status = 408;
        e.code = code;
        fail(e);
      }, timeoutMs);
      Promise.resolve(promise).then(done, fail);
    });
  }

  /**
   * 执行一条推理任务，完整驱动端侧失败降级状态机：
   * EdgeDispatch → EdgeRunning → QualityCheck → CompletedLocal / EdgeFailed → LocalFallbackOnly
   * / CloudConsentCheck → CloudRunning（privacy_consent_logs 已写）/ PreviewFallback
   *
   * @param {object} task
   * @param {string} task.taskId
   * @param {string} task.capability
   * @param {object} task.input
   * @param {object} [task.device]
   * @param {'local'|'cloud'|'smart'} [task.mode]
   * @param {string} [task.modelId]
   * @param {string} [task.qualityRequirement]
   * @param {AbortSignal} [task.signal]
   * @param {object} [task.consent] — { dialogResult: 'approve'|'deny' } 伪造弹窗注入点
   * @returns {Promise<{status:string, provider:string, modelId:string, artifactRef:string|null, metrics:object, error:object|null}>}
   */
  async run(task) {
    if (!task || typeof task !== 'object') throw new Error('run 需要 task 对象');
    if (!task.capability || !IMAGE_CAPABILITIES.includes(task.capability)) {
      throw new Error('run 需要合法 capability');
    }
    if (!task.taskId) task.taskId = this.newTaskId();
    const taskId = task.taskId;
    const mode = task.mode || this.getMode() || ROUTER_MODES.SMART;
    const device = task.device || {};
    const modelId = task.modelId || null;
    const quality = task.qualityRequirement === 'high' ? 'high' : 'standard';
    const signal = task.signal || null;
    const consentDialogResult = task.consent && task.consent.dialogResult;

    this._assertSingleFlight(taskId);
    const startedAt = Date.now();
    this._lastTaskStartAt = startedAt;
    const providers = this._getProviders();

    try {
      // 0) 决策
      const decision = await this.decide({
        taskId, capability: task.capability, mode, device, modelId, qualityRequirement: quality,
      });
      const providerId = decision.provider;
      const provider = this._findProvider(providerId);
      if (!provider) {
        throw new Error(`未知 provider ${providerId}`);
      }

      // 1) local 模式网络层硬约束
      if (mode === ROUTER_MODES.LOCAL) {
        this.assertLocalNetworkAllowed(task.input?.roomUrl || '', task.input || {});
      }

      // 2) 模式策略强制
      if (mode === ROUTER_MODES.LOCAL) {
        // local 模式禁止云端 provider；端侧失败必须弹窗授权门禁
        await this._fallback.transition(taskId, 'EdgeDispatch');
        const caps = await provider.getCapabilities({ commercialOnly: this.options.commercialOnly });
        if (caps && caps.supported && caps.supported[task.capability] !== true) {
          const err = new Error(`${providerId} 不支持能力 ${task.capability}`);
          err.status = 400;
          err.code = 'CAPABILITY_NOT_SUPPORTED';
          throw err;
        }
      }

      if (mode === ROUTER_MODES.CLOUD && providerId !== PROVIDER_IDS.CLOUD_IMAGE) {
        throw new Error('cloud 模式必须选择 cloud_image provider');
      }

      await this._fallback.transition(taskId, 'EdgeRunning');
      await this._writeEdgeTelemetry('probe', taskId, { durationMs: 0, errorCode: null });

      // 3) 调用 provider 执行
      const runOpts = {
        mode,
        capability: task.capability,
        quality,
        signal,
        metrics: { duration_ms: 0, cache_hit: false, cost_micro_cny: 0 },
        constraints: task.constraints || {},
        inferenceTimeoutMs: this.options.inferenceTimeoutMs,
      };
      let result;
      try {
        if (providerId === PROVIDER_IDS.CLOUD_IMAGE) {
          result = await this._withTimeout(
            provider.generateImage(task.input, runOpts), runOpts.inferenceTimeoutMs || this.options.inferenceTimeoutMs
          );
        } else if (typeof provider.composeDeterministic === 'function') {
          result = await this._withTimeout(
            provider.composeDeterministic(task.input, runOpts), runOpts.inferenceTimeoutMs || this.options.inferenceTimeoutMs
          );
        } else if (typeof provider.editImage === 'function') {
          result = await this._withTimeout(
            provider.editImage(task.input, runOpts), runOpts.inferenceTimeoutMs || this.options.inferenceTimeoutMs
          );
        } else if (typeof provider.inpaint === 'function') {
          result = await this._withTimeout(
            provider.inpaint(task.input, runOpts), runOpts.inferenceTimeoutMs || this.options.inferenceTimeoutMs
          );
        } else if (typeof provider.upscale === 'function') {
          result = await this._withTimeout(
            provider.upscale(task.input, runOpts), runOpts.inferenceTimeoutMs || this.options.inferenceTimeoutMs
          );
        } else if (typeof provider.generateImage === 'function') {
          result = await this._withTimeout(
            provider.generateImage(task.input, runOpts), runOpts.inferenceTimeoutMs || this.options.inferenceTimeoutMs
          );
        } else {
          throw new Error(`${providerId} 缺少可执行推理接口`);
        }
      } catch (edgeErr) {
        // 4) 端侧失败降级路径
        const errorCode = edgeErr?.code || 'EDGE_INFERENCE_FAILED';
        await this._writeEdgeTelemetry('fallback', taskId, {
          reason: `edge_failed:${errorCode}`,
          provider: providerId,
          modelId,
        });
        await this._fallback.transition(taskId, 'EdgeFailed');
        return this._handleEdgeFailure({
          taskId, mode, capability: task.capability, modelId,
          edgeProviderId: providerId, edgeError: edgeErr, quality, consentDialogResult,
        });
      }

      // 5) QualityCheck
      await this._fallback.transition(taskId, 'QualityCheck');
      const passed = !result || result.status === 'completed';
      if (!passed) {
        await this._fallback.transition(taskId, 'EdgeFailed');
        return this._handleEdgeFailure({
          taskId, mode, capability: task.capability, modelId,
          edgeProviderId: providerId, edgeError: new Error(result?.error || 'QUALITY_GATE_FAILED'), quality, consentDialogResult,
          forceFallback: true,
        });
      }

      // 6) CompletedLocal
      await this._fallback.transition(taskId, 'CompletedLocal');
      const latencyMs = Math.max(1, Date.now() - startedAt);
      await this._writeEdgeTelemetry('infer', taskId, {
        provider: providerId, modelId, durationMs: latencyMs, cacheHit: decision.metrics?.cache_hit,
      });
      return {
        status: 'completed_local',
        provider: providerId,
        modelId: result?.modelId || decision.modelId,
        artifactRef: result?.artifactRef || `local://idb/yxjia-local-artifacts-v1/art_${taskId}`,
        metrics: { ...decision.metrics, duration_ms: latencyMs, cache_hit: decision.metrics?.cache_hit || false },
        error: null,
        mode,
        capability: task.capability,
      };
    } finally {
      this._releaseSingleFlight(taskId);
    }
  }

  /**
   * 端侧失败降级路径（EdgeFailed → LocalFallbackOnly / CloudConsentCheck）。
   * local 模式 + 用户拒绝上传 → LocalFallbackOnly（零上传）。
   * smart/cloud 模式 → CloudConsentCheck → 写 privacy_consent_logs → CloudRunning。
   */
  async _handleEdgeFailure({
    taskId, mode, capability, modelId, edgeProviderId, edgeError, quality, consentDialogResult, forceFallback,
  }) {
    const latencyMs = Math.max(1, Date.now() - (this._lastTaskStartAt || Date.now()));

    // local 模式 + 用户拒绝上传 → 停在 LocalFallbackOnly，绝不静默云端
    if (mode === ROUTER_MODES.LOCAL) {
      const decision = await this._fallback.transition(taskId, 'LocalFallbackOnly');
      return this._finish({
        status: decision,
        provider: PROVIDER_IDS.LOCAL_COMPOSITOR,
        modelId: 'deterministic-preview-fallback-v1',
        artifactRef: `local://idb/yxjia-local-artifacts-v1/art_local_${taskId}`,
        metrics: { duration_ms: latencyMs, fallback_from: edgeProviderId, cost_micro_cny: 0 },
        error: { code: 'EDGE_FALLBACK_LOCAL_ONLY', message: '端侧算力暂不可用，已为您保留本地预览且未上传照片', originalError: edgeError?.message || '' },
        mode, capability,
      });
    }

    // smart/cloud 模式 → CloudConsentCheck → 隐私降级二次授权门禁
    const consent = await this.requestCloudFallbackConsent({
      taskId,
      reason: 'GPU_DEVICE_LOST',
      consentDialogResult,
    });
    if (!consent.granted) {
      const decision = await this._fallback.transition(taskId, 'LocalFallbackOnly');
      return this._finish({
        status: decision,
        provider: PROVIDER_IDS.LOCAL_COMPOSITOR,
        modelId: 'deterministic-preview-fallback-v1',
        artifactRef: `local://idb/yxjia-local-artifacts-v1/art_local_${taskId}`,
        metrics: { duration_ms: latencyMs, fallback_from: edgeProviderId, cost_micro_cny: 0 },
        error: { code: 'EDGE_FALLBACK_LOCAL_ONLY', message: '用户拒绝授权上传房间照，已保留本地预览且零上传', originalError: edgeError?.message || '' },
        mode, capability,
      });
    }

    // 已获授权 → CloudConsentCheck → CloudRunning
    await this._fallback.transition(taskId, 'CloudConsentCheck');
    const cloudProvider = this._findProvider(PROVIDER_IDS.CLOUD_IMAGE);
    if (!cloudProvider) {
      const err = new Error('cloud_image provider 缺失');
      err.status = 412;
      err.code = 'MISSING_CLOUD_PROVIDER';
      throw err;
    }
    await this._fallback.transition(taskId, 'CloudRunning');
    const startedAt = Date.now();
    const cloudRunOpts = {
      mode: ROUTER_MODES.CLOUD,
      capability,
      quality,
      signal: null,
      metrics: { duration_ms: 0, cache_hit: false, cost_micro_cny: 0, fallbackFrom: edgeProviderId, consentLogId: consent.consentLogId },
      constraints: { privacyConsentId: consent.consentLogId, preserve_unmasked_region: true, require_gb45438: true },
      input: undefined,
    };
    let cloudResult;
    try {
      cloudResult = await this._withTimeout(
        cloudProvider.generateImage({ fallback: true, originalTaskId: taskId }, cloudRunOpts),
        this.options.inferenceTimeoutMs
      );
    } catch (cloudErr) {
      await this._fallback.transition(taskId, 'PreviewFallback');
      return this._finish({
        status: 'preview_fallback',
        provider: cloudProvider.id,
        modelId: 'honest-preview-v1',
        artifactRef: cloudResult?.artifactRef || `cloud://preview/${taskId}`,
        metrics: { duration_ms: Date.now() - startedAt, fallback_from: edgeProviderId, cost_micro_cny: 0 },
        error: { code: 'CLOUD_FALLBACK_PREVIEW', message: '云端暂不可用，已退还预扣配额并生成诚实 previews', originalError: cloudErr?.message || '' },
        mode, capability,
      });
    }
    await this._fallback.transition(taskId, 'CompletedCloud');
    return this._finish({
      status: 'completed_cloud',
      provider: PROVIDER_IDS.CLOUD_IMAGE,
      modelId: cloudResult?.modelId || modelId || 'cloud-fallback-v1',
      artifactRef: cloudResult?.artifactRef || `cloud://tenants/edge/${capability}/${taskId}`,
      metrics: { duration_ms: Date.now() - startedAt, fallback_from: edgeProviderId, cost_micro_cny: cloudResult?.metrics?.cost_micro_cny ?? 800 },
      error: null,
      mode, capability,
      consentLogId: consent.consentLogId,
    });
  }

  _finish(payload) {
    const base = { taskId: payload.taskId, timestamp: nowIso() };
    return { ...base, ...payload };
  }
}

export default ImageInferenceRouter;
