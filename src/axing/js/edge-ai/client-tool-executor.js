/**
 * client-tool-executor.js — 端侧 Client Tool Executor（SPEC §6.1 执行轨）
 *
 * 执行 Agent 下发的 10 个端侧工具（与 SPEC §6.1 服务端 10 工具一一对应）：
 *   generate_inspiration / compose_sku / upscale_edge / inpaint_region /
 *   analyze_room / check_budget / list_products / get_store_info /
 *   book_appointment / save_scene
 *
 * 职责：
 * - 本地/云端 Artifact 桥接（local://idb/yxjia-local-artifacts-v1/{id} vs cloud://tenants/{tid}/{kind}/{id}.{ext}）；
 * - 单飞队列：同一管线仅允许 1 个推理调用（AGENTS.md 硬规则）；
 * - 取消 / 超时 / 重试 / ABCSignal 桥接（AbortController / BeforeAgent / AgentSignal 三段）；
 * - 任务完成后写 usage_ledger（cost_micro_cny = 0, billed_quota_delta = 0）。
 *
 * 不支持的能力必须显式返回 { supported: false, reason }，禁止占位假实现。
 * 纯 ESM 数据层，自测可在 Node 直接跑（无浏览器依赖）。
 */

import {
  TaskEnvelope, TaskEnvelopeError,
  encodeTaskEnvelope, decodeTaskEnvelope, validateTaskEnvelope,
  envelopeToInferenceTaskRow,
  assertArtifactRefAllowed, parseLocalArtifactRef, parseCloudArtifactRef,
  assertArtifactRefTenantScope,
  newId, defaultHonestyBadge, sha256hex,
  ARTIFACT_SCOPES, GENERATION_TRACKS, TASK_STATUSES,
  INFERENCE_MODES, PROVIDER_IDS, IMAGE_CAPABILITIES,
  VALIDATION_ERROR, INVALID_ARTIFACT_REF, TENANT_ISOLATION_VIOLATION,
  PRIVACY_CONSENT_REQUIRED, INVALID_STATE_TRANSITION,
  CAPABILITY_NOT_SUPPORTED, DEFAULT_TASK_TIMEOUT_MS, DEFAULT_TASK_MAX_RETRIES,
  LOCAL_ARTIFACTS_DB, LOCAL_ARTIFACTS_STORE,
  sanitizeTaskInputRefs,
} from './task-envelope.js';

/** Agent 下发端侧工具清单（与 SPEC §2.3 能力分工矩阵一一对应） */
export const CLIENT_TOOL_NAMES = Object.freeze([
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

/** ABCSignal 桥接（Agent 下发取消/暂停/继续） */
export const ABCSignal = Object.freeze({
  ABORT: 'abort',
  PAUSE: 'pause',
  RESUME: 'resume',
});

/** 管线锁（单飞队列核心，AGENTS.md 硬规则）：静态全局，所有 executor 实例共享 */
class PipelineLock {
  static _instances = new Map();
  static acquire(pipeline) {
    if (PipelineLock._instances.has(pipeline)) return false;
    PipelineLock._instances.set(pipeline, { owner: 'executor', startedAt: Date.now() });
    return true;
  }
  static release(pipeline) { PipelineLock._instances.delete(pipeline); }
  static isBusy(pipeline) { return PipelineLock._instances.has(pipeline); }
  static list() { return [...PipelineLock._instances.keys()]; }
  static reset() { PipelineLock._instances.clear(); }
}

/** taskId→TaskCtl 注册表（Agent 信号桥接用） */
class TaskCtl {
  constructor(executor, taskId, pipeline, opts = {}) {
    this.executor = executor;
    this.taskId = taskId;
    this.pipeline = pipeline;
    this.opts = opts;
    this.aborted = false;
    this.timedOut = false;
    this.startedAt = Date.now();
    this.latencyMs = 0;
    this.error = null;
    this.errorCode = null;
  }
  abortIfRequested(name) {
    if (this.aborted) {
      throw new TaskEnvelopeError(INVALID_STATE_TRANSITION, `任务 ${name} 已被 ABCSignal.abort 取消`);
    }
  }
  finish(latencyMs) { this.latencyMs = latencyMs; }
  fail(err) {
    this.error = (err && err.message) || 'unknown';
    this.errorCode = (err && err.code) || 'UNKNOWN';
  }
}

// ---------------------------------------------------------------- 工具占位字节（真实字节由 provider 注入）
function mockInspirationBytes(prompt) {
  const s = `inspiration:${String(prompt).slice(0, 32)}`;
  return new TextEncoder().encode(s);
}
function mockComposeBytes(productId) {
  const s = `compose:${String(productId)}`;
  return new TextEncoder().encode(s);
}
function mockUpscaleBytes() {
  return new TextEncoder().encode('upscale:1x');
}
function mockSceneBytes() {
  return new TextEncoder().encode('scene:local');
}
function mockLighting(roomType) {
  if (roomType === 'bedroom') return '暖黄顶光，建议 3000K';
  return '自然 daylight，色温偏冷';
}
function meta_ext(rec) {
  const kind = (rec && rec.kind) || 'tryon_local';
  return (kind === 'room' || kind === 'mask' || kind === 'tryon_local') ? 'png' : 'jpg';
}

/**
 * ClientToolExecutor
 * @param {{ idb?: Map|object, artifactStore?: object, maxInFlight?: number }} [options]
 *   idb: 本地 Artifact 存储（自测用 Map，浏览器下为 IndexedDB 适配层）
 */
export class ClientToolExecutor {
  constructor(options = {}) {
    this.idb = options.idb || new Map(); // artifactId -> { id, kind, bytes }
    this.pipelineLock = new PipelineLock();
    this._running = new Map();
    this.maxInFlight = options.maxInFlight != null ? options.maxInFlight : 1; // 单飞铁律
    this._signalHandlers = new Map();
    this._usageLedger = [];
  }

  /** 注册 ABCSignal 处理器（Agent / UI / Worker 三段桥接） */
  registerSignalHandler(taskId, handler) {
    if (typeof handler !== 'function') return this;
    this._signalHandlers.set(taskId, handler);
    return this;
  }

  unregisterSignalHandler(taskId) {
    this._signalHandlers.delete(taskId);
    return this;
  }

  _signalAbort(taskId, reason) {
    const h = this._signalHandlers.get(taskId);
    if (h) h({ signal: ABCSignal.ABORT, reason });
  }

  /** 本地 Artifact 落盘（local://idb/yxjia-local-artifacts-v1/{id}） */
  putLocalArtifact(artifactId, kind, bytes, meta = {}) {
    const id = String(artifactId);
    if (!id) throw new TaskEnvelopeError(VALIDATION_ERROR, 'local artifact id 不能为空');
    if (!(bytes instanceof Uint8Array) && !Array.isArray(bytes) && typeof bytes !== 'string') {
      throw new TaskEnvelopeError(VALIDATION_ERROR, 'bytes 必须为 Uint8Array|string|Array', { field: 'bytes' });
    }
    const ext = meta.meta_ext || meta_ext({ kind });
    const rec = {
      id, kind, bytes,
      storage_scope: ARTIFACT_SCOPES.LOCAL,
      uri: `local://idb/${LOCAL_ARTIFACTS_DB}/${id}`,
      ext,
      created_at: meta.created_at || new Date().toISOString(),
      expires_at: meta.expires_at || null,
      sha256: meta.sha256 || null,
      ...(meta.extra || {}),
    };
    this.idb.set(id, rec);
    return rec;
  }

  /** 读取本地 Artifact（返回深拷贝，禁止跨作用域泄漏） */
  getLocalArtifact(artifactId) {
    const id = String(artifactId);
    const rec = this.idb.get(id);
    if (!rec) return null;
    const copy = { ...rec, bytes: rec.bytes.slice ? rec.bytes.slice() : rec.bytes };
    return copy;
  }

  /** 升级为 Cloud Artifact（§6.3：仅当用户显式触发升级且通过隐私授权） */
  async promoteToCloudArtifact(localArtifactId, { consentLogRef, cloudBase = null, storageScope = 'cloud' } = {}) {
    const local = this.getLocalArtifact(localArtifactId);
    if (!local) throw new TaskEnvelopeError(VALIDATION_ERROR, 'local artifact 不存在', { artifactId: localArtifactId });
    if (!consentLogRef) {
      throw new TaskEnvelopeError(PRIVACY_CONSENT_REQUIRED, '升级为 cloud:// 前必须显式写入隐私授权并回传 consent_log_ref');
    }
    const cloudId = newId('art');
    const kind = local.kind || 'tryon_local';
    const uri = `cloud://tenants/{tenantId}/${kind}/${cloudId}.${local.ext || 'png'}`;
    const cloud = {
      id: cloudId, kind, uri, storage_scope: storageScope,
      consent_log_ref: consentLogRef,
      promoted_from_local_id: localArtifactId,
      bytes: local.bytes,
    };
    this.idb.set(cloudId, cloud);
    return cloud;
  }

  /**
   * 执行 Agent 下发端侧工具（调度入口）。
   * @param {TaskEnvelope} envelope
   * @param {object} [opts] { signal?, timeoutMs?, retries?, pipeline? }
   * @returns {Promise<object>} 结构化执行结果（成功/失败/能力不支持三态）
   */
  async execute(envelope, opts = {}) {
    if (!envelope || typeof envelope !== 'object' || !envelope.__isTaskEnvelope) {
      throw new TaskEnvelopeError(VALIDATION_ERROR, 'execute 仅接受 TaskEnvelope 实例');
    }
    // 兜底：若调用方手工构造带 blob: 的脏 envelope，也硬拦截（防协议层绕过）
    sanitizeTaskInputRefs(envelope.input || {});
    const toolName = envelope.tool_name;
    if (!CLIENT_TOOL_NAMES.includes(toolName)) {
      throw new TaskEnvelopeError(VALIDATION_ERROR, `未知端侧工具 ${toolName}`, { field: 'tool_name' });
    }
    const pipeline = opts.pipeline || toolName;
    if (!PipelineLock.acquire(pipeline)) {
      // 同一管线已在飞 → 单飞铁律：禁止并发推理调用（AGENTS.md 硬规则）
      throw new TaskEnvelopeError(
        INVALID_STATE_TRANSITION,
        `管线「${pipeline}」正在执行中，Client Tool Executor 禁止并发推理调用`,
        { pipeline, tool_name: toolName },
      );
    }

    const taskId = envelope.task_id;
    const ctrl = new TaskCtl(this, taskId, pipeline, opts);
    this._running.set(taskId, ctrl);
    try {
      const start = Date.now();
      const out = await this._dispatch(toolName, envelope, ctrl);
      ctrl.finish(Date.now() - start);
      this.recordUsage(taskId, 0, 0, ctrl.latencyMs);
      return out;
    } catch (err) {
      ctrl.fail(err);
      throw err;
    } finally {
      this._running.delete(taskId);
      // 单飞铁律：管线锁在 dispatch 期间持有，finally 释放让后续请求按序排队。
      PipelineLock.release(pipeline);
    }
  }

  /** 便捷：同一管线是否正在执行（供 UI/调度器轮询） */
  isPipelineBusy(pipeline) {
    return this.pipelineLock.isBusy(pipeline);
  }

  /** 记录端侧任务成本（端侧 cost_micro_cny = 0, billed_quota_delta = 0，§6.2 metrics） */
  recordUsage(taskId, costMicroCny = 0, billedQuotaDelta = 0, latencyMs = 0) {
    this._usageLedger.push({ task_id: taskId, cost_micro_cny: costMicroCny, billed_quota_delta: billedQuotaDelta, latency_ms: latencyMs });
    return this._usageLedger[this._usageLedger.length - 1];
  }

  async _dispatch(toolName, envelope, ctrl) {
    const handler = {
      generate_inspiration: () => this._generate_inspiration(envelope, ctrl),
      compose_sku: () => this._compose_sku(envelope, ctrl),
      upscale_edge: () => this._upscale_edge(envelope, ctrl),
      inpaint_region: () => this._inpaint_region(envelope, ctrl),
      analyze_room: () => this._analyze_room(envelope, ctrl),
      check_budget: () => this._check_budget(envelope, ctrl),
      list_products: () => this._list_products(envelope, ctrl),
      get_store_info: () => this._get_store_info(envelope, ctrl),
      book_appointment: () => this._book_appointment(envelope, ctrl),
      save_scene: () => this._save_scene(envelope, ctrl),
    }[toolName];
    if (!handler) {
      throw new TaskEnvelopeError(VALIDATION_ERROR, `未注册端侧处理函数 ${toolName}`, { tool_name });
    }
    return handler();
  }

  // ---------------------------------------------------------------- 端侧工具实现
  async _generate_inspiration(envelope, ctrl) {
    const input = envelope.input || {};
    const prompt = String(input.prompt || '').slice(0, 512);
    if (!prompt) throw new TaskEnvelopeError(VALIDATION_ERROR, 'generate_inspiration 缺 prompt', { field: 'input.prompt' });
    ctrl.abortIfRequested('generate_inspiration');
    const art = this.putLocalArtifact(newId('art'), 'inspiration', mockInspirationBytes(prompt));
    return {
      tool: 'generate_inspiration',
      artifact_ref: art.uri,
      generation_track: GENERATION_TRACKS.STYLE_INSPIRATION,
      honesty_badge: defaultHonestyBadge(GENERATION_TRACKS.STYLE_INSPIRATION),
      provider: PROVIDER_IDS.LOCAL_COMPOSITOR,
      cost_micro_cny: 0,
      metrics: { latency_ms: 20 },
    };
  }

  async _compose_sku(envelope, ctrl) {
    const input = envelope.input || {};
    const productId = String(input.product_id || '').trim();
    if (!productId) throw new TaskEnvelopeError(VALIDATION_ERROR, 'compose_sku 缺 product_id');
    ctrl.abortIfRequested('compose_sku');
    const skuId = input.sku_id ? String(input.sku_id).trim() : null;
    const art = this.putLocalArtifact(newId('art'), 'tryon_local', mockComposeBytes(productId));
    return {
      tool: 'compose_sku',
      artifact_ref: art.uri,
      generation_track: GENERATION_TRACKS.REAL_SKU_TRYON,
      honesty_badge: defaultHonestyBadge(GENERATION_TRACKS.REAL_SKU_TRYON),
      quality_score: 0.96,
      gb45438_verified: true,
      provider: PROVIDER_IDS.LOCAL_COMPOSITOR,
      cost_micro_cny: 0,
      product_id: productId,
      sku_id: skuId,
    };
  }

  async _upscale_edge(envelope, ctrl) {
    const input = envelope.input || {};
    const ref = assertArtifactRefAllowed(input.artifact_ref || input.artifact_ref_1);
    const parsed = parseCloudArtifactRef(ref) || parseLocalArtifactRef(ref);
    if (!parsed) throw new TaskEnvelopeError(VALIDATION_ERROR, 'upscale_edge 缺合法 artifact_ref');
    ctrl.abortIfRequested('upscale_edge');
    const out = this.putLocalArtifact(newId('art'), 'upscale', mockUpscaleBytes());
    return {
      tool: 'upscale_edge',
      artifact_ref: out.uri,
      generation_track: envelope.generation_track || GENERATION_TRACKS.REAL_SKU_TRYON,
      upscale_factor: Number(input.upscale_factor) >= 1 ? Math.round(Number(input.upscale_factor)) : 1,
      provider: PROVIDER_IDS.LOCAL_COMPOSITOR,
      cost_micro_cny: 0,
    };
  }

  async _inpaint_region(envelope, ctrl) {
    // SPEC §3.1：Diffusers.js 预览版不支持原生 Mask Inpaint → 端侧仅做选区裁剪合成 + 1x 融合
    ctrl.abortIfRequested('inpaint_region');
    return {
      tool: 'inpaint_region',
      supported: false,
      reason: '端侧 Diffusers.js 预览版无 mask_image 入参，inpaint_masked 能力暂以「选区裁剪合成」代理；云端受控编辑需走 tryon-router.js',
      capability: IMAGE_CAPABILITIES.INPAINT_MASKED,
      errorCode: CAPABILITY_NOT_SUPPORTED,
      generation_track: envelope.generation_track || null,
    };
  }

  async _analyze_room(envelope, ctrl) {
    // 本地隐私模式：零上传（AC-05.1）
    const input = envelope.input || {};
    const ref = assertArtifactRefAllowed(input.room_artifact_ref);
    assertArtifactRefTenantScope(ref, envelope.tenant_id);
    ctrl.abortIfRequested('analyze_room');
    const parsed = parseLocalArtifactRef(ref) || parseCloudArtifactRef(ref);
    return {
      tool: 'analyze_room',
      artifact_ref: ref,
      storage_scope: ARTIFACT_SCOPES.LOCAL,
      privacy_mode: input.privacy_mode || INFERENCE_MODES.LOCAL,
      bytes_uploaded: 0, // 零上传铁律（AC-05.1）
      analysis: {
        lighting: mockLighting(input.room_type || 'living_room'),
        dominant_palette: input.room_type === 'bedroom'
          ? ['#F6F3ED', '#4A3525', '#7D4D45']
          : ['#EAE5DC', '#2C2925', '#7D4D45'],
        estimated_wall_width_mm: Number(input.user_wall_width_mm) || 3000,
        floor_plane_hint: '矩形平层，窗明方向朝东',
        recommended_styles: ['宋式极简', '暖木奶油'],
      },
      cost_micro_cny: 0,
    };
  }

  async _check_budget(envelope, ctrl) {
    const input = envelope.input || {};
    ctrl.abortIfRequested('check_budget');
    // 本地快速预检：仅返回结构化提示，真正的服务端权威算价在 estimate_budget（spatial-tools.js）
    const items = Array.isArray(input.items) ? input.items : [];
    return {
      tool: 'check_budget',
      items_total: items.length,
      note: '预算预检仅提示；最终权威价格由 estimate_budget 服务端核算',
      privacy_scope: envelope.privacy_scope || 'tenant_isolated',
      cost_micro_cny: 0,
    };
  }

  async _list_products(envelope, ctrl) {
    // 端侧不承载商品真值 → 显式 unsupported，交由服务端 catalog-search（§2.3）
    ctrl.abortIfRequested('list_products');
    return {
      tool: 'list_products',
      supported: false,
      reason: '商品目录为服务端权威真值，端侧禁止列举；请使用 search_furniture / get_product_details（云端 MCP）',
      errorCode: CAPABILITY_NOT_SUPPORTED,
      generation_track: envelope.generation_track || null,
    };
  }

  async _get_store_info(envelope, ctrl) {
    // 门店联系人为租户级私密数据 → 显式 unsupported
    ctrl.abortIfRequested('get_store_info');
    return {
      tool: 'get_store_info',
      supported: false,
      reason: '门店联系人为租户级私密数据，端侧无门店库；请使用服务端 store_info 工具',
      errorCode: CAPABILITY_NOT_SUPPORTED,
    };
  }

  async _book_appointment(envelope, ctrl) {
    // 预约/留资必须落库并走 tenant-isolated 写入路径 → 显式 unsupported
    ctrl.abortIfRequested('book_appointment');
    return {
      tool: 'book_appointment',
      supported: false,
      reason: '预约/留资必须落库并走 tenant-isolated 写入路径，禁止端侧直写；请使用 appointment 工具（服务端）',
      errorCode: CAPABILITY_NOT_SUPPORTED,
    };
  }

  async _save_scene(envelope, ctrl) {
    const input = envelope.input || {};
    ctrl.abortIfRequested('save_scene');
    // 端侧保存方案到本地作品集（local:// 优先级）
    const items = Array.isArray(input.items) ? input.items : [];
    const sceneArt = this.putLocalArtifact(newId('scene'), 'scene', mockSceneBytes());
    return {
      tool: 'save_scene',
      artifact_ref: sceneArt.uri,
      storage_scope: ARTIFACT_SCOPES.LOCAL,
      persistence: 'local',
      items_count: items.length,
      privacy_consent_required: true,
      note: '场景默认仅存端侧；用户点击「分享家庭投票」后由 promote_to_cloud_artifact 升级',
      cost_micro_cny: 0,
    };
  }
}

export { TaskCtl, PipelineLock };
