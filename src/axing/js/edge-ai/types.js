/**
 * edge-ai/types.js — 统一 Provider / Capability / Capability / TaskEnvelope / Artifact JSDoc 类型契约
 * 对应 SPEC §4.1-4.4（仅类型定义，不含运行时逻辑）。
 */

/**
 * @typedef {object} DeviceProfile
 * @property {'desktop_high'|'desktop_mid'|'edge_unsupported'} tier
 * @property {boolean} webgpuAvailable
 * @property {SecurityContext} securityContext
 * @property {GPUAdapterInfo} [adapterInfo]
 * @property {GPULimits} [limits]
 * @property {GPUFeatureSet} [features]
 * @property {number} [deviceMemoryGB]   // 仅观测，不作门禁
 * @property {StorageQuota} [storageQuota]
 * @property {ProbeResult} [probe]
 * @property {number} [probeLatencyMs]
 * @property {'stable'|'degraded'} [gpuStability]
 * @property {'desktop'|'mobile'|'tablet'|['unknown']} [formFactor]
 */

/**
 * @typedef {object} SecurityContext
 * @property {boolean} isSecureContext
 * @property {boolean} hasWorker
 * @property {boolean} hasOffscreenCanvas
 * @property {boolean} hasWebGPU
 */

/**
 * @typedef {object} GPUAdapterInfo
 * @property {'amd'|'arm'|'intel'|'nvidia'|'apple'|'unknown'} [vendor]
 * @property {string} [architecture]
 * @property {string} [description]
 */

/**
 * @typedef {object} GPULimits
 * @property {number|null} maxBufferSize
 * @property {number|null} maxStorageBufferBindingSize
 * @property {number|null} maxComputeInvocationsPerWorkgroup
 */

/**
 * @typedef {object} GPUFeatureSet
 * @property {boolean} shader-f16
 * @property {boolean} subgroups
 */

/**
 * @typedef {object} StorageQuota
 * @property {number|null} quotaBytes
 * @property {number|null} usageBytes
 * @property {number|null} availableBytes
 * @property {boolean|null} sufficientForModelDownload
 * @property {number|null} modelDownloadBytes
 */

/**
 * Stage 3 真实微算子 Probe 结果
 * @typedef {object} ProbeResult
 * @property {boolean} probePassed
 * @property {string[]} reasons
 * @property {number|null} probeLatencyMs
 * @property {number|null} effectiveGflops
 * @property {number|null} numericalError
 * @property {string|null} errorCode   // PROBE_NUMERICAL_MISMATCH / PROBE_TIMEOUT / PROBE_BUFFER_ERROR
 * @property {string|null} errorMsg
 * @property {number} warmupOps
 * @property {number} matmulDim
 * @property {number} storageBufferMB
 */

/**
 * @typedef {object} GpuTier
 * @property {'desktop_high'|'desktop_mid'|'edge_unsupported'} tier
 * @property {string} rationale
 * @property {string[]} allowedModelIds
 * @property {Record<'device_map'|'enable_model_cpu_offload'|'dtype', string>} [recommendedConfig]
 * @property {boolean} requiresUserConfirmDownload
 * @property {string} communicateText
 */

/**
 * @typedef {object} CheckAvailabilityResult
 * @property {boolean} ok
 * @property {string} [reason]
 * @property {string} [errorCode]
 */

/**
 * @typedef {object} ModelDescriptor
 * @property {string} id
 * @property {string} repoId
 * @property {'DiffusionPipeline'|'ModularPipeline'} pipelineClass
 * @property {'t2i'|'i2i'|'sr'} capability
 * @property {number} downloadBytes
 * @property {'Apache-2.0'|'MIT'|'CC-BY-NC-4.0'|'Qwen-Research'|'FLUX-Kommunity'|'Non-Commercial'} license
 * @property {boolean} commercialAllowed
 * @property {boolean} requiresContentFilter
 * @property {boolean} requiresGb45438Badge
 * @property {string} [attribution]
 */

/**
 * @typedef {object} ImageCapabilityFlags
 * @property {boolean} text_to_image
 * @property {boolean} image_to_image
 * @property {boolean} image_edit
 * @property {boolean} inpaint_masked
 * @property {boolean} upscale
 * @property {boolean} deterministic_compose
 */

/**
 * @typedef {object} ProviderCapabilities
 * @property {'browser_diffusion'|'local_compositor'|'cloud_image'} providerId
 * @property {'webgpu_worker'|'browser_canvas'|'cloud_api'} runtime
 * @property {boolean} requiresNetworkForInference
 * @property {boolean} uploadsUserRoomPhoto
 * @property {Record<string, boolean>} supported
 * @property {ModelDescriptor[]} models
 */

/**
 * @typedef {object} InferenceResult
 * @property {string} taskId
 * @property {'completed'|'failed'|'cancelled'|'timed_out'|'awaiting_download_confirm'|'awaiting_cloud_consent'} status
 * @property {ArrayBuffer|Blob} [bytes]
 * @property {string} [artifactRef]
 * @property {object} [metrics]
 * @property {string|null} [errorCode]
 * @property {string|null} [errorMessage]
 */

/**
 * @typedef {object} InitModelOptions
 * @property {'webgpu'|'cpu'} [device]
 * @property {'webgpu'|'cpu'} [deviceMap]
 * @property {string} [ggufFile]
 * @property {string} [textEncoderGgufFile]
 * @property {'fp16'|'fp32'|'int8'|'int4'|'q8'} [dtype]
 * @property {string} [token]           // 仅内存态，严禁持久化
 * @property {(p:number, s:number)=>void} [progressCallback]
 * @property {AbortSignal} [signal]
 */

/**
 * @typedef {object} RunCallbacks
 * @property {(p:number, step:number, total:number, message:string)=>void} [onProgress]
 * @property {(err:Error)=>void} [onError]
 */

export {};
