/**
 * model-registry.js — SUPPORTED_MODELS 白名单 + 商用许可闸
 * 对应 SPEC §3.2 真实 6 模型授权矩阵；EG004/EG005/EG006 硬锁必须通过。
 */

/**
 * @type {ModelDescriptor[]}
 */
export const SUPPORTED_MODELS = [
  {
    id: 'bonsai-image-ternary-4B-mlx-2bit',
    repoId: 'prism-ml/bonsai-image-ternary-4B-mlx-2bit',
    pipelineClass: 'Flux2KleinPipeline',
    pipelineImport: '@vendor/diffusers',
    capability: 't2i',
    downloadBytes: 3.89e9,
    license: 'Apache-2.0',
    commercialAllowed: true,
    requiresContentFilter: false,
    requiresGb45438Badge: true,
    attribution: null,
    recommendedTier: 'desktop_high',
    fallbackTier: 'desktop_mid',
  },
  {
    id: 'bonsai-image-ternary-4B-mlx-1bit',
    repoId: 'prism-ml/bonsai-image-ternary-4B-mlx-1bit',
    pipelineClass: 'Flux2KleinPipeline',
    pipelineImport: '@vendor/diffusers',
    capability: 't2i',
    downloadBytes: 3.43e9,
    license: 'Apache-2.0',
    commercialAllowed: true,
    requiresContentFilter: false,
    requiresGb45438Badge: true,
    attribution: null,
    recommendedTier: 'desktop_high',
    fallbackTier: 'desktop_mid',
  },
  {
    id: 'kandinsky-imagesr-2.0-gguf',
    repoId: 'kandinskylab/Kandinsky-ImageSR-2.0-GGUF',
    pipelineClass: 'ModularPipeline',
    pipelineImport: '@vendor/diffusers',
    capability: 'sr',
    downloadBytes: 4.4e9,
    license: 'MIT',
    commercialAllowed: true,
    requiresContentFilter: false,
    requiresGb45438Badge: true,
    attribution: null,
    recommendedTier: 'desktop_high',
    fallbackTier: 'desktop_mid',
  },
  {
    id: 'qwen-image-2.1-turbo-gguf',
    repoId: 'unsloth/Qwen-Image-2.1-Turbo-GGUF',
    pipelineClass: 'QwenImage21Pipeline',
    pipelineImport: '@vendor/diffusers',
    capability: 't2i',
    downloadBytes: 9.3e9,
    license: 'Qwen-Research',
    commercialAllowed: false,
    requiresContentFilter: false,
    requiresGb45438Badge: true,
    attribution: null,
    recommendedTier: 'desktop_high',
    fallbackTier: 'edge_unsupported',
  },
  {
    id: 'dreamlite-mobile',
    repoId: 'carlofkl/DreamLite-mobile',
    pipelineClass: 'DreamLiteMobilePipeline',
    pipelineImport: '@vendor/diffusers',
    capability: 't2i',
    downloadBytes: 3.6e9,
    license: 'CC-BY-NC-4.0',
    commercialAllowed: false,
    requiresContentFilter: false,
    requiresGb45438Badge: true,
    attribution: null,
    recommendedTier: 'desktop_high',
    fallbackTier: 'edge_unsupported',
  },
  {
    id: 'ideogram-4.6-dev-nf4',
    repoId: 'ideogram-ai/Ideogram-4.6-dev-nf4',
    pipelineClass: 'Ideogram46Pipeline',
    pipelineImport: '@vendor/diffusers',
    capability: 't2i',
    downloadBytes: 9.7e9,
    license: 'Non-Commercial',
    commercialAllowed: false,
    requiresContentFilter: false,
    requiresGb45438Badge: true,
    attribution: null,
    recommendedTier: 'desktop_high',
    fallbackTier: 'edge_unsupported',
  },
  {
    id: 'unsloth/flux-3-image-klein-GGUF',
    repoId: 'unsloth/flux-3-image-klein-GGUF',
    pipelineClass: 'ModularPipeline',
    pipelineImport: '@vendor/diffusers',
    capability: 't2i',
    downloadBytes: 13.1e9,
    license: 'FLUX-Kommunity',
    commercialAllowed: false,
    requiresContentFilter: true,
    requiresGb45438Badge: true,
    attribution: 'FLUX.3 Klein is subject to the FLUX Kommercce License v1.0 and requires annual revenue < $5M',
    recommendedTier: 'desktop_high',
    fallbackTier: 'edge_unsupported',
  },
];

/**
 * 生产环境硬锁：非商用模型在 commercialOnly 或 NODE_ENV=production 下默认禁用
 * @const {boolean}
 */
export const DEFAULT_COMMERCIAL_ONLY = process.env.NODE_ENV === 'production';

/**
 * 商用许可闸：EG004/EG005/EG006
 * @param {string} modelId
 * @param {{ commercialOnly?: boolean; contentFilterEnabled?: boolean; gb45438Enabled?: boolean; hubMirrorBaseUrl?: string }} [cfg]
 * @returns {ModelDescriptor}
 */
export function assertAllowed(modelId, cfg = {}) {
  const target = SUPPORTED_MODELS.find((m) => m.id === modelId);
  if (!target) {
    throw new Error(`MODEL_NOT_FOUND: modelId=${modelId}`);
  }
  const productionLock = process.env.NODE_ENV === 'production';
  const commercialOnly = cfg.commercialOnly === true || productionLock;

  if (target.commercialAllowed === false && target.id !== 'unsloth/flux-3-image-klein-GGUF') {
    if (commercialOnly) {
      throw new Error(`MODEL_LICENSE_BLOCKED: modelId=${modelId} license=${target.license} is non-commercial in production`);
    }
    if (process.env.EDGE_ENABLE_LAB_MODELS !== '1') {
      throw new Error(`MODEL_LICENSE_BLOCKED: modelId=${modelId} is not in commercial allowlist and EDGE_ENABLE_LAB_MODELS != 1`);
    }
  }
  if (target.id === 'unsloth/flux-3-image-klein-GGUF') {
    if (!cfg.EDGE_ALLOW_FLUX3_COMMERCIAL) {
      throw new Error('MODEL_LICENSE_CONDITION_UNMET: EDGE_ALLOW_FLUX3_COMMERCIAL != true');
    }
    if (!cfg.contentFilterEnabled || !cfg.gb45438Enabled) {
      throw new Error('MODEL_LICENSE_CONDITION_UNMET: FLUX.3 Klein requires contentFilter + gb45438 badge to be enabled');
    }
  }
  return target;
}

/**
 * 查询白名单（不抛错，供 edge/config 使用）
 * @param {{ commercialOnly?: boolean; allowLab?: boolean }} [cfg]
 * @returns {ModelDescriptor[]}
 */
export function listAllowed(cfg = {}) {
  const productionLock = process.env.NODE_ENV === 'production';
  const allowLab = cfg.allowLab === true && process.env.EDGE_ENABLE_LAB_MODELS === '1';
  const commercialOnly = cfg.commercialOnly !== false && productionLock;
  return SUPPORTED_MODELS.filter((m) => {
    if (m.id === 'unsloth/flux-3-image-klein-GGUF') {
      // FLUX.3 Klein 走单独的条件商用闸：需 EDGE_ALLOW_FLUX3_COMMERCIAL + 内容过滤 + GB45438
      return allowLab === true ? true : true; // 列表总是展示；assertAllowed 时才校验
    }
    if (commercialOnly && !m.commercialAllowed) return false;
    return true;
  });
}

/**
 * 校验 Hub Token 安全使用范围（EG009）
 * @param {string} url
 * @param {string} [token]
 * @returns {{ allowed: boolean; reason?: string }}
 */
export function assertTokenUsage(url, token) {
  if (!token) return { allowed: true };
  if (typeof url !== 'string') return { allowed: false, reason: 'URL must be string' };
  if (!url.startsWith('https://huggingface.co')) {
    return { allowed: false, reason: 'HF Token may only be sent to huggingface.co, refusing mirror' };
  }
  return { allowed: true };
}
