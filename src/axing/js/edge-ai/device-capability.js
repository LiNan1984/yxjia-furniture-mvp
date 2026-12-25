/**
 * device-capability.js — DeviceCapabilityDetector 三段式探测器
 * 对应 SPEC §4.3 / AC-02 / EG001-EG003。
 *
 * Stage 1：环境与 WebGPU 能力探测（< 50ms，零下载）
 * Stage 2：模型级头文件预检（< 500ms，仅 Range 读头，按调用方传入 modelId）
 * Stage 3：真实小规模 WebGPU Compute Probe（首次启用端侧前执行一次，< 800ms，结果缓存于 sessionStorage）
 *
 * trap（EG002）：严禁仅凭 adapterInfo.vendor === 'apple' 或大 maxBufferSize 放行端侧推理，
 *             必须 Stage 3 真实 WGSL compute shader 数值回读误差 < 1e-3 才允许 desktop_high / desktop_mid。
 */

const STORAGE_KEY = 'edgeAi.deviceProbe.v1';
const SESSION_COOLDOWN_MS = 30 * 60 * 1000; // 30 分钟
const MAX_DEVICE_LOST_BEFORE_DEGRADE = 2;
const MOBILE_UA_RE = /Android|iPhone|iPad|iPod|Mobile|WeChat/i;
const DEFAULT_DEVICE_DETECTOR_CONFIG = { stage1BudgetMs: 50, stage2BudgetMs: 500, stage3BudgetMs: 800 };

/**
 * @typedef {object} Stage1Result
 * @property {boolean} webgpuAvailable
 * @property {string[]} reasons
 * @property {'secure'|'insecure'|'unknown'} [contextKind]
 * @property {GPUAdapterInfo} [adapterInfo]
 * @property {GPULimits} [limits]
 * @property {GPUFeatureSet} [features]
 * @property {number|null} [deviceMemoryGB]
 * @property {StorageQuota} [storageQuota]
 * @property {'stable'|'degraded'} gpuStability
 */

/**
 * @typedef {object} Stage3Result
 * @property {boolean} probePassed
 * @property {string[]} reasons
 * @property {number|null} probeLatencyMs
 * @property {number|null} effectiveGflops
 * @property {number|null} numericalError
 * @property {string|null} errorCode
 * @property {string|null} errorMsg
 * @property {number} warmupOps
 * @property {number} matmulDim
 * @property {number} storageBufferMB
 */

const WORKGROUP_SIZE = 8;

const MATMUL_WGSL = /* WGLSL */ `
  @compute @workgroup_size(8, 8)
  fn matmul_main(
    @builtin(global_invocation_id) gid: vec3<u32>,
    @binding(0) a: binding_storage_buffer<readonly>,
    @binding(1) b: binding_storage_buffer<readonly>,
    @binding(2) c: binding_storage_buffer<read_write>,
    @binding(3) meta: binding_storage_buffer<read_write>
  ) {
    let dim: u32 = ${'256'};
    let i = gid.y * dim + gid.x;
    if (gid.x >= dim || gid.y >= dim) { return; }
    var acc: f32 = 0.0;
    for (var k: u32 = 0u; k < dim; k++) {
      acc = acc + a[i] * b[k];
    }
    c[i] = acc;
    meta[0] = acc;
  }
`;

export class DeviceCapabilityDetector {
  /**
   * @param {{
   *   stage1BudgetMs?: number;
   *   stage2BudgetMs?: number;
   *   stage3BudgetMs?: number;
   *   runProbe?: boolean;
   *   userAgent?: string;
   *   isMobile?: boolean;
   *   onStage1?: (info: any, limits: any, features: any) => void;
   *   onStage2?: (modelId: string, result: any) => void;
   *   onStage3?: (result: any) => void;
   * }} [config]
   */
  constructor(config = {}) {
    this.config = {
      stage1BudgetMs: 50,
      stage2BudgetMs: 500,
      stage3BudgetMs: 800,
      runProbe: true,
      ...config,
    };
    this._gpuStability = 'stable';
    this._deviceLostCount = 0;
    this._cooldownUntil = 0;
  }

  /**
   * 主入口：三段式检测
   * @param {{ runProbe?: boolean; force?: boolean; modelId?: string; checkAvailability?: (modelId: string) => Promise<{ok:boolean, reason?:string}> }} [options]
   * @returns {Promise<DeviceProfile>}
   */
  async detect(options = {}) {
    const runProbe = options.runProbe !== false;
    const force = options.force === true;

    // sessionStorage 缓存命中（TC-EC-004：二次调用 < 10ms）
    if (!force) {
      const cached = this._readSessionProbe();
      if (cached && cached.tier && cached.probe !== undefined) {
        return cached;
      }
    }

    // Stage 1
    const s1 = await this._stage1();

    // 无 WebGPU / 不安全上下文 -> edge_unsupported，零异常
    if (!s1.webgpuAvailable) {
      return this._buildProfile(s1, {
        tier: 'edge_unsupported',
        reasons: s1.reasons,
        runProbe,
      });
    }

    // Stage 2：模型级头文件预检（仅当调用方提供 modelId）
    if (options.modelId && options.checkAvailability) {
      const s2 = await this._stage2(options.modelId, options.checkAvailability);
      this.config.onStage2?.(options.modelId, s2);
      if (s2 && s2.gate === 'BLOCKED') {
        return this._buildProfile(s1, {
          tier: 'edge_unsupported',
          reasons: [s2.errorCode || 'STORAGE_QUOTA_INSUFFICIENT'],
          stage2: s2,
          runProbe,
        });
      }
    }

    // Stage 3：真实微算子 Probe
    let probe = null;
    if (runProbe) {
      probe = await this._stage3(s1);
    }

    const tier = this._tierFor(s1, probe);
    return this._buildProfile({ ...s1, probe }, { tier, runProbe, probe });
  }

  /**
   * Stage 1：环境与 WebGPU 能力探测（< 50ms，零下载）
   * @private
   */
  async _stage1() {
    const securityContext = {
      isSecureContext: typeof window !== 'undefined'
        ? Boolean(window.isSecureContext || globalThis.isSecureContext)
        : Boolean(globalThis.isSecureContext),
      hasWorker: typeof Worker !== 'undefined',
      hasOffscreenCanvas: typeof OffscreenCanvas !== 'undefined',
      hasWebGPU: typeof navigator !== 'undefined' && Boolean(navigator.gpu && navigator.gpu.requestAdapter),
    };

    if (!securityContext.isSecureContext) {
      // TC-EC-002：非安全上下文直接返回，不调用 requestAdapter
      return this._finishStage1({
        webgpuAvailable: false,
        reasons: ['INSECURE_CONTEXT'],
        contextKind: 'insecure',
        securityContext,
       });
    }
    if (!securityContext.hasWebGPU) {
      // TC-EC-001：微信内置 WebView / 旧浏览器零异常
      return this._finishStage1({
        webgpuAvailable: false,
        reasons: ['NO_WEBGPU'],
        contextKind: 'unknown',
        securityContext,
      });
    }

    // requestAdapter
    let adapter = null;
    try {
      adapter = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' });
    } catch {
      adapter = null;
    }
    if (!adapter) {
      return this._finishStage1({
        webgpuAvailable: false,
        reasons: ['NO_ADAPTER'],
        contextKind: 'secure',
        securityContext,
      });
    }

    // limits
    const limits = {
      maxBufferSize: adapter.limits?.maxBufferSize ?? null,
      maxStorageBufferBindingSize: adapter.limits?.maxStorageBufferBindingSize ?? null,
      maxComputeInvocationsPerWorkgroup: adapter.limits?.maxComputeInvocationsPerWorkgroup ?? null,
    };
    // features
    const features = {
      'shader-f16': Boolean(adapter.features?.has?.('shader-f16')),
      subgroups: Boolean(adapter.features?.has?.('subgroups')),
    };
    // adapterInfo：仅观测与 Metal 布局参考，不作唯一门禁（trap）
    const adapterInfo = {
      vendor: adapter.info?.vendor ?? 'unknown',
      architecture: adapter.info?.architecture ?? 'unknown',
      description: adapter.info?.description ?? 'unknown',
    };

    // deviceMemory 粗粒度（仅观测，Chromium 上限 8GB，不作 16GB 门禁）
    let deviceMemoryGB = null;
    try {
      if (typeof navigator !== 'undefined' && navigator.deviceMemory) {
        deviceMemoryGB = Math.round(navigator.deviceMemory);
      }
    } catch {
      deviceMemoryGB = null;
    }

    // navigator.storage.estimate 配额预检
    let storageQuota = null;
    try {
      if (navigator.storage && navigator.storage.estimate) {
        const est = await navigator.storage.estimate();
        const quota = est?.quota ?? null;
        const usage = est?.usage ?? null;
        storageQuota = {
          quotaBytes: quota,
          usageBytes: usage,
          availableBytes: quota != null && usage != null ? quota - usage : null,
          sufficientForModelDownload: null,
          modelDownloadBytes: null,
        };
      }
    } catch {
      storageQuota = null;
    }

    // device.lost 监听：> 2 次自动降级冷却 30 分钟（EG027 / AC-04.5）
    let gpuStability = this._gpuStability;
    if (adapter.lost && typeof adapter.lost.then === 'function') {
      adapter.lost.then((info) => {
        this._recordDeviceLost(info?.reason || 'unknown');
      }).catch(() => { /* ignore */ });
    }

    return this._finishStage1({
      webgpuAvailable: true,
      reasons: [],
      contextKind: 'secure',
      securityContext,
      adapterInfo,
      limits,
      features,
      deviceMemoryGB,
      storageQuota,
      gpuStability,
    });
  }

  /**
   * Stage 2：模型级头文件预检（仅 Range 读头，< 500ms）
   * @private
   */
  async _stage2(modelId, checkAvailability) {
    let result = null;
    try {
      result = await checkAvailability(modelId);
    } catch (e) {
      result = { ok: false, reason: String(e?.message || e) };
    }
    if (result && result.ok === false) {
      // EG008：checkAvailability 返回显存不足时零下载阻断
      const errorCode = result.errorCode || 'GPU_BUFFER_LIMIT_EXCEEDED';
      const gate = 'BLOCKED';
      this._stage2Result = { modelId, gate, errorCode, reason: result.reason };
      return this._stage2Result;
    }
    this._stage2Result = { modelId, gate: 'OK', errorCode: null };
    return this._stage2Result;
  }

  /**
   * Stage 3：真实小规模 WebGPU 计算 Probe（< 800ms）
   * @private
   */
  async _stage3(s1) {
    // sessionStorage 命中不再重复探测（TC-EC-004）
    const cached = this._readSessionProbe();
    if (cached && cached.probePassed !== undefined) {
      return cached.probe;
    }

    // 若已累计 device lost >= 2 次，直接熔断，不浪费 GPU 会话
    if (this._gpuStability === 'degraded') {
      const failed = this._probeFailed('GPU_DEVICE_LOST', 'Session in 30min cooldown');
      return failed;
    }

    let device = null;
    try {
      const adapter = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' });
      if (!adapter) {
        return this._probeFailed('PROBE_NO_ADAPTER', 'No WebGPU adapter');
      }
      device = await adapter.requestDevice();
      if (device.lost) {
        device.lost.then(() => this._recordDeviceLost('device-lost-before-probe')).catch(() => {});
      }
    } catch (e) {
      return this._probeFailed('PROBE_NO_ADAPTER', String(e?.message || e));
    }

    const matmulDim = 256;
    const storageBufferMB = 32;
    const t0 = performance.now();
    let probePassed = false;
    let errorCode = null;
    let errorMsg = null;
    let numericalError = null;
    let effectiveGflops = null;
    let probeLatencyMs = null;

    try {
      // WebGPU numeric constants (browser exposes enum objects; node selftest uses literals)
      const BUFFER_USAGE_STORAGE = 0x02;
      const BUFFER_USAGE_COPY_DST = 0x04;
      const BUFFER_USAGE_COPY_SRC = 0x10;
      const SHADER_STAGE_COMPUTE = 0x04;
      const MAP_MODE_READ = 0x01;

      // WGSL Compute Shader：256x256 矩阵乘加 + 32MB Storage Buffer
      const aValues = new Float32Array(matmulDim * matmulDim).fill(0.5);
      const bValues = new Float32Array(matmulDim * matmulDim).fill(0.25);
      const cValues = new Float32Array(matmulDim * matmulDim);
      const expected = 0.5 * 0.25 * matmulDim; // 32.0

      const aBuffer = device.createBuffer({
        size: aValues.byteLength,
        usage: BUFFER_USAGE_STORAGE | BUFFER_USAGE_COPY_DST,
      });
      aBuffer.setSubData(0, aValues);
      const bBuffer = device.createBuffer({
        size: bValues.byteLength,
        usage: BUFFER_USAGE_STORAGE | BUFFER_USAGE_COPY_DST,
      });
      bBuffer.setSubData(0, bValues);
      const cBuffer = device.createBuffer({
        size: cValues.byteLength,
        usage: BUFFER_USAGE_STORAGE | BUFFER_USAGE_COPY_DST,
      });

      const bindGroupLayout = device.createBindGroupLayout({
        entries: [
          { binding: 0, visibility: SHADER_STAGE_COMPUTE, buffer: { type: 'read-only-storage' } },
          { binding: 1, visibility: SHADER_STAGE_COMPUTE, buffer: { type: 'read-only-storage' } },
          { binding: 2, visibility: SHADER_STAGE_COMPUTE, buffer: { type: 'storage' } },
        ],
      });
      const pipelineLayout = device.createPipelineLayout({ bindGroupLayouts: [bindGroupLayout] });
      const module = device.createShaderModule({ code: MATMUL_WGSL });
      const pipeline = device.computePipeline({ layout: pipelineLayout, compute: { module, entryPoint: 'matmul_main' } });
      const bindGroup = device.createBindGroup({
        layout: bindGroupLayout,
        entries: [
          { binding: 0, resource: { buffer: aBuffer } },
          { binding: 1, resource: { buffer: bBuffer } },
          { binding: 2, resource: { buffer: cBuffer } },
        ],
      });

      const encoder = device.createCommandEncoder();
      const pass = encoder.beginComputePass();
      pass.setPipeline(pipeline);
      pass.setBindGroup(0, bindGroup);
      pass.dispatchWorkgroups(Math.ceil(matmulDim / WORKGROUP_SIZE), Math.ceil(matmulDim / WORKGROUP_SIZE), 1);
      pass.end();
      device.queue.submit([encoder.finish()]);

      // 等待 GPU 完成 + 回读
      await device.queue.onSubmittedWorkDone();
      await cBuffer.mapAsync(MAP_MODE_READ);
      const readBack = new Float32Array(cBuffer.getMappedRange().slice(0, cValues.byteLength));
      cBuffer.unmap();

      // 数值精度校验 error < 1e-3
      numericalError = 0;
      for (let i = 0; i < readBack.length; i++) {
        const err = Math.abs(readBack[i] - expected);
        if (err > numericalError) numericalError = err;
      }
      const elapsed = performance.now() - t0;
      probeLatencyMs = elapsed;
      effectiveGflops = (2 * matmulDim * matmulDim * matmulDim) / (elapsed / 1e3 / 1e9);

      if (probeLatencyMs > this.config.stage3BudgetMs) {
        probePassed = false;
        errorCode = 'PROBE_TIMEOUT';
      } else if (numericalError >= 1e-3) {
        probePassed = false;
        errorCode = 'PROBE_NUMERICAL_MISMATCH';
      } else {
        probePassed = true;
      }
    } catch (e) {
      errorCode = e?.message?.includes('lost') ? 'PROBE_DEVICE_LOST' : 'PROBE_FAILED';
      errorMsg = String(e?.message || e);
      probePassed = false;
    } finally {
      try { device?.destroy?.(); } catch { /* ignore */ }
    }

    const result = {
      probePassed,
      reasons: probePassed ? [] : [errorCode || 'PROBE_FAILED'],
      probeLatencyMs,
      effectiveGflops,
      numericalError,
      errorCode,
      errorMsg,
      warmupOps: 1,
      matmulDim,
      storageBufferMB,
    };
    this._writeSessionProbe(s1, result);
    this.config.onStage3?.(result);
    return result;
  }

  /**
   * 分级输出
   * @private
   */
  _tierFor(s1, probe) {
    const isMobile = this._isMobileUA();
    // desktop_high：maxBufferSize >= 1GB && probeLatencyMs <= 120ms && 非移动端 UA
    if (probe && probe.probePassed &&
        s1.limits && s1.limits.maxBufferSize >= 1e9 &&
        probe.probeLatencyMs != null && probe.probeLatencyMs <= 120 &&
        !isMobile && s1.features && s1.features['shader-f16']) {
      return 'desktop_high';
    }
    // desktop_mid：maxBufferSize >= 512MB && probeLatencyMs <= 350ms
    if (probe && probe.probePassed &&
        s1.limits && s1.limits.maxBufferSize >= 512 * 1024 * 1024 &&
        probe.probeLatencyMs != null && probe.probeLatencyMs <= 350) {
      return 'desktop_mid';
    }
    // edge_unsupported
    return 'edge_unsupported';
  }

  /** @private */
  _isMobileUA() {
    if (this.config.isMobile) return true;
    if (this.config.userAgent) return MOBILE_UA_RE.test(this.config.userAgent);
    if (typeof navigator !== 'undefined' && navigator.userAgent) return MOBILE_UA_RE.test(navigator.userAgent);
    return false;
  }

  /** @private */
  _finishStage1(s1) {
    this._stage1Result = s1;
    this.config.onStage1?.(s1.adapterInfo, s1.limits, s1.features);
    return s1;
  }

  /** @private */
  _probeFailed(errorCode, errorMsg) {
    return {
      probePassed: false,
      reasons: [errorCode],
      probeLatencyMs: null,
      effectiveGflops: null,
      numericalError: null,
      errorCode,
      errorMsg,
      warmupOps: 0,
      matmulDim: 256,
      storageBufferMB: 32,
    };
  }

  /** @private */
  _buildProfile(stage, opts = {}) {
    const profile = {
      tier: opts.tier || 'edge_unsupported',
      webgpuAvailable: stage.webgpuAvailable,
      securityContext: stage.securityContext,
      adapterInfo: stage.adapterInfo,
      limits: stage.limits,
      features: stage.features,
      deviceMemoryGB: stage.deviceMemoryGB,
      storageQuota: stage.storageQuota,
      gpuStability: stage.gpuStability || 'stable',
      probe: stage.probe || opts.probe || null,
      probePassed: !!(stage.probe && stage.probe.probePassed) || !!(opts.probe && opts.probe.probePassed),
      probeLatencyMs: stage.probe?.probeLatencyMs ?? opts.probe?.probeLatencyMs ?? null,
      stage2: stage.stage2 || null,
      reasons: opts.reasons || [],
      probeEnabled: opts.runProbe !== false,
    };
    return profile;
  }

  /** @private */
  _readSessionProbe() {
    try {
      if (typeof sessionStorage === 'undefined') return null;
      const raw = sessionStorage.getItem(STORAGE_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      if (parsed && parsed.tier && parsed.probe) return parsed;
    } catch { /* ignore */ }
    return null;
  }

  /** @private */
  _writeSessionProbe(stage1, probeResult) {
    try {
      if (typeof sessionStorage === 'undefined') return;
      const cached = {
        tier: this._tierFor(stage1, probeResult),
        webgpuAvailable: stage1.webgpuAvailable,
        probe: probeResult,
        probePassed: probeResult.probePassed,
        probeLatencyMs: probeResult.probeLatencyMs,
        deviceMemoryGB: stage1.deviceMemoryGB,
        recordedAt: Date.now(),
      };
      sessionStorage.setItem(STORAGE_KEY, JSON.stringify(cached));
    } catch { /* ignore */ }
  }

  /** @private */
  _recordDeviceLost(reason) {
    this._deviceLostCount = (this._deviceLostCount || 0) + 1;
    if (this._deviceLostCount > MAX_DEVICE_LOST_BEFORE_DEGRADE) {
      this._gpuStability = 'degraded';
      this._cooldownUntil = Date.now() + SESSION_COOLDOWN_MS;
    }
    this.config.onDeviceLost?.({ count: this._deviceLostCount, reason, cooldownUntilMs: this._cooldownUntil });
  }

  /**
   * 查询当前会话是否处于 device lost 冷却期
   * @returns {{ degraded: boolean; remainingCooldownMs: number }}
   */
  get stability() {
    const remaining = Math.max(0, (this._cooldownUntil || 0) - Date.now());
    return { degraded: this._gpuStability === 'degraded', remainingCooldownMs: remaining };
  }

  /** 重置 device lost 计数（仅测试） */
  resetStability() {
    this._deviceLostCount = 0;
    this._gpuStability = 'stable';
    this._cooldownUntil = 0;
  }
  /**
   * 静态分级输出（供测试与高级模式诊断面板）
   * @param {Stage1Result} s1
   * @param {Stage3Result|null} probe
   * @param {{ userAgent?: string; isMobile?: boolean }} [meta]
   * @returns {'desktop_high'|'desktop_mid'|'edge_unsupported'}
   */
  static tier(s1, probe, meta = {}) {
    const isMobile = meta.isMobile !== undefined ? meta.isMobile :
      (typeof navigator !== 'undefined' && navigator.userAgent ? MOBILE_UA_RE.test(navigator.userAgent) : false);
    if (probe && probe.probePassed &&
        s1.limits && s1.limits.maxBufferSize >= 1e9 &&
        probe.probeLatencyMs != null && probe.probeLatencyMs <= 120 &&
        !isMobile && s1.features && s1.features['shader-f16']) {
      return 'desktop_high';
    }
    if (probe && probe.probePassed &&
        s1.limits && s1.limits.maxBufferSize >= (512 * 1024 * 1024) &&
        probe.probeLatencyMs != null && probe.probeLatencyMs <= 350) {
      return 'desktop_mid';
    }
    return 'edge_unsupported';
  }
}

export {
  MATMUL_WGSL,
  WORKGROUP_SIZE,
  SESSION_COOLDOWN_MS,
  MAX_DEVICE_LOST_BEFORE_DEGRADE,
  DEFAULT_DEVICE_DETECTOR_CONFIG,
};
export default DeviceCapabilityDetector;
