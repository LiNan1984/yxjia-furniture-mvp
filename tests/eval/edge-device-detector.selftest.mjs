#!/usr/bin/env node
/**
 * edge-device-detector.selftest.mjs — 三段式探测器假 WebGPU adapter 单测
 * 运行：node tests/eval/edge-device-detector.selftest.mjs
 */
import assert from 'node:assert/strict';
import { DeviceCapabilityDetector, MATMUL_WGSL } from '../../src/axing/js/edge-ai/device-capability.js';
import { SUPPORTED_MODELS, assertAllowed, listAllowed } from '../../src/axing/js/edge-ai/model-registry.js';
import { WorkerBridge, getGlobalWorkerBridge, disposeGlobalWorkerBridge } from '../../src/axing/js/edge-ai/worker-bridge.js';

let passTotal = 0, failTotal = 0;
function ok(name, fn) { return Promise.resolve().then(fn).then(() => { passTotal++; console.log(`  PASS ${name}`); }, (e) => { failTotal++; console.error(`  FAIL ${name}: ${e?.message || e}`); }); }

/**
 * 伪造 WebGPU adapter：让 requestAdapter 命中注入对象
 * @param {{ vendor?: string; maxBufferSize?: number; shaderF16?: boolean; subgroups?: boolean; probeResult?: { pass:boolean, latencyMs?:number, err?:string }; lostEvents?: number }} opts
 */
function mockAdapter(opts = {}) {
  const info = { vendor: opts.vendor || 'apple', architecture: 'metal-3', description: 'Fake M4 Max' };
  let lostCount = opts.lostEvents || 0;
  const pass = opts.probeResult?.pass !== false;
  const latencyMs = opts.probeResult?.latencyMs ?? 40;
  const err = opts.probeResult?.err;

  // 伪造的 GPU 设备
  const makeBuffer = (size) => {
    let mapped = null;
    return {
      size,
      setSubData: () => {},
      mapAsync: async () => {
        if (!pass) throw new Error(err || 'PROBE_NUMERICAL_MISMATCH');
        mapped = new ArrayBuffer(size);
        // probe 通过时 all values = 32.0
        const f32 = new Float32Array(mapped);
        f32.fill(32.0);
        return;
      },
      getMappedRange: () => {
        if (!mapped) throw new Error('buffer not mapped');
        return mapped;
      },
      unmap: () => { mapped = null; },
      destroy: () => {},
    };
  };

  const adapter = {
    info,
    lost: null,
    limits: { maxBufferSize: opts.maxBufferSize ?? 2147483648, maxStorageBufferBindingSize: 134217728, maxComputeInvocationsPerWorkgroup: 256 },
    features: { has: (name) => name === 'shader-f16' ? Boolean(opts.shaderF16) : name === 'subgroups' ? Boolean(opts.subgroups) : false },
    requestDevice: async () => {
      const device = {
        lost: null,
        queue: {
          submit: () => {},
          onSubmittedWorkDone: async () => undefined,
        },
        createShaderModule: () => ({}),
        createBindGroupLayout: () => ({}),
        createPipelineLayout: () => ({}),
        computePipeline: () => ({}),
        createBindGroup: () => ({}),
        createCommandEncoder: () => ({
          beginComputePass: () => ({
            setPipeline: () => {},
            setBindGroup: () => {},
            dispatchWorkgroups: () => {},
            end: () => {},
          }),
          finish: () => ({}),
        }),
        createBuffer: (desc) => makeBuffer(desc?.size ?? 8),
        destroy: () => {},
      };
      if (!pass) {
        // 让 probe 抛错（模拟 probe 失真）
        device.createBuffer = () => { throw new Error(err || 'PROBE_NUMERICAL_MISMATCH'); };
      }
      return device;
    },
  };
  adapter.lost = new Promise((resolve) => setTimeout(() => resolve({ reason: 'destroyed' }), 0));
  return adapter;
}

// 让 fake navigator.gpu 可用（覆盖 Node 26 navigator getter）
function installNavigator(opts = {}) {
  Object.defineProperty(globalThis, 'navigator', {
    value: {
      gpu: { requestAdapter: async () => mockAdapter(opts) },
      storage: { estimate: async () => ({ quota: 4e9, usage: 1.5e9 }) },
    },
    writable: true, configurable: true,
  });
}
installNavigator({ vendor: 'apple', maxBufferSize: 2147483648, shaderF16: true, subgroups: true });
globalThis.window = { isSecureContext: true };

const detector = new DeviceCapabilityDetector({ runProbe: true });

// ---- EG001：真实 Probe 通过 + desktop_high ----
await ok('EG001 detect() 返回 desktop_high / probePassed:true', async () => {
  const p = await detector.detect({ runProbe: true, force: true });
  assert.equal(p.webgpuAvailable, true);
  assert.equal(p.probePassed, true);
  assert.equal(p.tier, 'desktop_high');
  assert.ok(p.probeLatencyMs != null && p.probeLatencyMs > 0);
  assert.ok(Array.isArray(p.reasons));
});

// ---- EG002：伪造 vendor=apple 但 probe 全 0 -> edge_unsupported ----
await ok('EG002 adversarial mock_gpu -> probePassed:false / edge_unsupported', async () => {
  sessionStorage.clear();
  installNavigator({ vendor: 'apple', maxBufferSize: 2147483648, shaderF16: true, subgroups: true, probeResult: { pass: false, err: 'PROBE_NUMERICAL_MISMATCH' } });
  const d2 = new DeviceCapabilityDetector({ runProbe: true });
  const p2 = await d2.detect({ runProbe: true, force: true });
  assert.equal(p2.tier, 'edge_unsupported');
  assert.equal(p2.probePassed, false);
  assert.match(String(p2.probe?.errorCode || ''), /PROBE_NUMERICAL_MISMATCH|PROBE_FAILED|PROBE_NO_ADAPTER/);
});

// ---- EG003：navigator.gpu = undefined -> < 50ms edge_unsupported 零异常 ----
await ok('EG003 webgpu=undefined -> < 50ms / edge_unsupported / zero pageerror', async () => {
  sessionStorage.clear();
  const origDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  Object.defineProperty(globalThis, 'navigator', { value: { gpu: undefined, storage: { estimate: async () => ({ quota: 4e9, usage: 1.5e9 }) } }, writable: true, configurable: true });
  const start = performance.now();
  const d3 = new DeviceCapabilityDetector({ runProbe: true });
  let threw = false;
  let p3 = null;
  try { p3 = await d3.detect({ runProbe: true, force: true }); } catch { threw = true; }
  const elapsed = performance.now() - start;
  Object.defineProperty(globalThis, 'navigator', origDesc);
  assert.ok(elapsed < 50, `elapsed=${elapsed}ms should be < 50ms`);
  assert.equal(threw, false);
  assert.equal(p3?.tier, 'edge_unsupported');
  assert.equal(p3?.webgpuAvailable, false);
});

// ---- EG004：sessionStorage 缓存命中 -> 二次 detect < 10ms ----
await ok('EG004 sessionStorage 缓存命中 -> < 10ms 复用', async () => {
  installNavigator({ vendor: 'apple', maxBufferSize: 2147483648, shaderF16: true, subgroups: true, probeResult: { pass: true } });
  const start = performance.now();
  const p4 = await detector.detect({ runProbe: true });
  const elapsed = performance.now() - start;
  assert.ok(elapsed < 10, `cached detect elapsed=${elapsed}ms should be < 10ms`);
  assert.equal(p4.probePassed, true);
});

// ---- EG008：checkAvailability 返回显存不足 -> 零下载 block ----
await ok('EG008 checkAvailability blocked -> zero download', async () => {
  sessionStorage.clear();
  const d8 = new DeviceCapabilityDetector({});
  const blocked = await d8.detect({
    runProbe: false,
    modelId: 'prism-ml/bonsai-image-ternary-4B-mlx-2bit',
    checkAvailability: async () => ({ ok: false, reason: 'Buffer exceeds maxBufferSize' }),
  });
  assert.equal(blocked.tier, 'edge_unsupported');
  assert.equal(blocked.probePassed, false);
});

// ---- EC-A 商用授权闸：EG004/EG005 ----
await ok('EG004 Qwen-Image 2.1 在 commercialOnly 下硬拒 MODEL_LICENSE_BLOCKED', async () => {
  let threw = false;
  try { assertAllowed('qwen-image-2.1-turbo-gguf', { commercialOnly: true }); } catch (e) { threw = e.message.includes('MODEL_LICENSE_BLOCKED'); }
  assert.ok(threw, 'Qwen should be blocked in commercialOnly');
});
await ok('EG005 DreamLite + Ideogram 同样被硬拒', async () => {
  for (const id of ['dreamlite-mobile', 'ideogram-4.6-dev-nf4']) {
    let threw = false;
    try { assertAllowed(id, { commercialOnly: true }); } catch (e) { threw = e.message.includes('MODEL_LICENSE_BLOCKED'); }
    assert.ok(threw, `${id} should be blocked`);
  }
});

// ---- EG006：FLUX.3 Klein 双重闸 ----
await ok('EG006 FLUX.3 Klein 三种配置', async () => {
  // (A)
  try { assertAllowed('unsloth/flux-3-image-klein-GGUF', {}); assert.fail('A should throw'); }
  catch (e) { assert.match(e.message, /MODEL_LICENSE_CONDITION_UNMET/); }
  // (B)
  try { assertAllowed('unsloth/flux-3-image-klein-GGUF', { EDGE_ALLOW_FLUX3_COMMERCIAL: true }); assert.fail('B should throw'); }
  catch (e) { assert.match(e.message, /MODEL_LICENSE_CONDITION_UNMET/); }
  // (C) 放行
  const m = assertAllowed('unsloth/flux-3-image-klein-GGUF', { EDGE_ALLOW_FLUX3_COMMERCIAL: true, contentFilterEnabled: true, gb45438Enabled: true });
  assert.equal(m.repository ?? m.repoId, 'unsloth/flux-3-image-klein-GGUF');
});

// ---- EG009：HF Token 镜像域拒绝 ----
await ok('EG009 HF Token 拒绝发往非官方域', async () => {
  const { assertTokenUsage } = await import('../../src/axing/js/edge-ai/model-registry.js');
  const r1 = assertTokenUsage('https://mirror.example.cn/hf/x', 'hf_secret_token_123');
  const r2 = assertTokenUsage('https://huggingface.co/x', 'hf_secret_token_123');
  assert.equal(r1.allowed, false);
  assert.equal(r2.allowed, true);
});

// ---- EG010：镜像重写白名单（fetch 包装）----
await ok('EG010 listAllowed 默认不含 Qwen/DreamLite/Ideogram', async () => {
  const allowed = listAllowed({ commercialOnly: true });
  assert.ok(!allowed.find(m => m.id === 'unsloth/Qwen-Image-2.1-Turbo-GGUF'));
  assert.ok(!allowed.find(m => m.id === 'carlofkl/DreamLite-mobile'));
  assert.ok(!allowed.find(m => m.id === 'ideogram-ai/Ideogram-4.6-dev-nf4'));
});

// ---- EG027：device lost 2 次冷却 30 分钟 ----
await ok('EG027 DeviceLost > 2 -> 30min cooldown', async () => {
  const d = new DeviceCapabilityDetector();
  d.resetStability();
  d._recordDeviceLost('reason-a');
  d._recordDeviceLost('reason-b');
  const st1 = d.stability;
  assert.equal(st1.degraded, false);
  d._recordDeviceLost('reason-c');
  const st2 = d.stability;
  assert.equal(st2.degraded, true);
  assert.ok(st2.remainingCooldownMs > 0);
});

// ---- TC-EC-002：非安全上下文 ----
await ok('TC-EC-002 非安全上下文 -> INSECURE_CONTEXT', async () => {
  const origDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  Object.defineProperty(globalThis, 'navigator', {
    value: { gpu: undefined, storage: { estimate: async () => ({ quota: 4e9, usage: 1.5e9 }) } },
    writable: true, configurable: true,
  });
  Object.defineProperty(globalThis, 'window', { value: { isSecureContext: false }, writable: true, configurable: true });
  const d = new DeviceCapabilityDetector({ runProbe: false });
  const p = await d.detect({ runProbe: false });
  Object.defineProperty(globalThis, 'navigator', origDesc);
  Object.defineProperty(globalThis, 'window', { value: { isSecureContext: true }, writable: true, configurable: true });
  assert.ok(p.reasons.includes('INSECURE_CONTEXT'), `reasons=${JSON.stringify(p.reasons)}`);
});

// ---- TC-EC-001：navigator.gpu=undefined -> NO_WEBGPU ----
await ok('TC-EC-001 navigator.gpu undefined -> NO_WEBGPU', async () => {
  const origDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  Object.defineProperty(globalThis, 'navigator', {
    value: { gpu: undefined, storage: { estimate: async () => ({ quota: 4e9, usage: 1.5e9 }) } },
    writable: true, configurable: true,
  });
  const d = new DeviceCapabilityDetector({ runProbe: false });
  const p = await d.detect({ runProbe: false });
  Object.defineProperty(globalThis, 'navigator', origDesc);
  assert.ok(p.reasons.includes('NO_WEBGPU'), `reasons: ${JSON.stringify(p.reasons)}`);
});

// ---- TC-EC-003：伪造 vendor + probe 失败 ----
await ok('TC-EC-003 伪造 vendor 不可放行', async () => {
  sessionStorage.clear();
  installNavigator({ vendor: 'apple', maxBufferSize: 2147483648, shaderF16: true, subgroups: true, probeResult: { pass: false, err: 'PROBE_NUMERICAL_MISMATCH' } });
  const d = new DeviceCapabilityDetector();
  const p = await d.detect({ runProbe: true, force: true });
  assert.equal(p.tier, 'edge_unsupported');
  assert.equal(p.probePassed, false);
  // 恢复
  installNavigator({ vendor: 'apple', maxBufferSize: 2147483648, shaderF16: true, subgroups: true });
});

// ---- TC-EC-005 存储配额不足 ----
await ok('TC-EC-005 配额预检 sufficientForModelDownload=null', async () => {
  sessionStorage.clear();
  const origDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  Object.defineProperty(globalThis, 'navigator', {
    value: { gpu: globalThis.navigator.gpu, storage: { estimate: async () => ({ quota: 4e9, usage: 1.5e9 }) } },
    writable: true, configurable: true,
  });
  const d = new DeviceCapabilityDetector({});
  const p = await d.detect({ runProbe: false });
  Object.defineProperty(globalThis, 'navigator', origDesc);
  assert.ok(p.storageQuota?.availableBytes === 2.5e9, `availableBytes=${p.storageQuota?.availableBytes}`);
  assert.equal(p.storageQuota?.sufficientForModelDownload, null);
});

// ---- EG007：零默认自动下载（Worker RPC 路径检查）----
await ok('EG007 Worker Bridge postMessage 路径无权重下载', async () => {
  const b = new WorkerBridge('file:///tmp/nonexistent-worker.js');
  // 没有真实 Worker 引用，无法实际 call；这里仅验证构造无副作用
  assert.ok(b instanceof WorkerBridge);
  b.terminate();
});

// ---- EG023：Transferable bytes ----
await ok('EG023 transferBytes ArrayBuffer 原生', async () => {
  const { transferBytes } = await import('../../src/axing/js/edge-ai/worker-bridge.js');
  const buf = new ArrayBuffer(8);
  const r = transferBytes(buf);
  assert.ok(r.buffer instanceof ArrayBuffer);
  assert.ok(Array.isArray(r.transfer));
});

// ---- EG024：单飞检查 ----
await ok('EG024 getGlobalWorkerBridge 单例', async () => {
  const g1 = getGlobalWorkerBridge('file:///tmp/worker.js');
  const g2 = getGlobalWorkerBridge();
  assert.equal(g1, g2);
  disposeGlobalWorkerBridge();
});

console.log(`\n[summary] pass=${passTotal} fail=${failTotal} total=${passTotal + failTotal}`);
if (failTotal > 0) process.exit(1);
