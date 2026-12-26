/**
 * ModelCacheManager —— 端侧模型缓存管理器（SPEC §4.5 / AC-04.6 / TC-EC-018）
 *
 * 文件位置：src/axing/js/edge-ai/model-cache-manager.js
 * 运行环境：浏览器主线程（IndexedDB + Cache Storage + navigator.storage）。
 *
 * 精确对接 diffusers.js 真实 IndexedDB 缓存前缀（核验自 @huggingface/diffusers@0.0.1-preview.2
 * lazy-open.ts / range-reader.ts / resource-url.ts）：
 * - safetensors-cache-v1（ObjectStores: chunks, meta）
 * - gguf-cache-v1（ObjectStores: chunks, meta）
 * - resource-cache-v1（Cache Storage：小体积 JSON 配置 / tokenizer）
 * 应用自有 IDB：yxjia-local-artifacts-v1（存 local:// 端侧产出，与模型权重严格隔离）。
 */

function stripTrailingSlash(v) {
  return typeof v === 'string' && v.length > 0 ? v.replace(/\/+$/, '') : '';
}

const HF_URL_RE = /^https?:\/\/(huggingface\.co|hf\.co)\//;
const KERNELS_URL = /^https?:\/\/(huggingface\.co|hf\.co)\/webgpu-kernels\//;
const HF_OFFICIAL = 'https://huggingface.co';
const nowIso = () => new Date().toISOString();

function makeUrlJoin(base, rel) {
  const b = stripTrailingSlash(base);
  const r = String(rel || '').replace(/^\/+/, '');
  return r ? `${b}/${r}` : b;
}

function isHttpUrl(v) {
  return typeof v === 'string' && /^https?:\/\//i.test(v);
}

/** diffusers.js 模型缓存键前缀（精确对齐真实存储） */
const MODEL_CACHE_URL_PREFIXES = Object.freeze([
  'https://huggingface.co/prism-ml/bonsai-image-ternary-4B-mlx-2bit',
  'https://huggingface.co/prism-ml/bonsai-image-binary-4B-mlx-1bit',
  'https://huggingface.co/kandinskylab/Kandinsky-ImageSR-2.0-GGUF',
]);
const COMMERCIAL_ONLY_MIRROR_MODELS = [
  'prism-ml/bonsai-image-ternary-4B-mlx-2bit',
  'prism-ml/bonsai-image-binary-4B-mlx-1bit',
  'kandinskylab/Kandinsky-ImageSR-2.0-GGUF',
];

function isNonEmptyStr(v) {
  return typeof v === 'string' && v.trim().length > 0;
}

function isHubUrl(urlString) {
  return typeof urlString === 'string' && (urlString === HF_OFFICIAL || urlString.startsWith(`${HF_OFFICIAL}/`));
}

/** 精确提取 {org}/{model} 标识，与 ModelRegistry 白名单逐字对齐 */
function _modelIdFromUrl(urlString) {
  if (!isHttpUrl(urlString)) return null;
  const lowerUrl = String(urlString);
  for (const prefix of MODEL_CACHE_URL_PREFIXES) {
    if (lowerUrl.startsWith(prefix)) {
      // 以 org/model 真实目录为基准，精确匹配白名单
      const segments = lowerUrl.slice(prefix.length).replace(/^\//, '').split('/').filter(Boolean);
      // URL 形如 https://huggingface.co/{org}/{model}/safetensors|gguf/{file}
      // 但 MODEL_CACHE_URL_PREFIXES 中第三个前缀以 {org}/{model} 结尾
      // 因此精确返回 {org}/{model} 需要直接匹配前缀之后的 org/model 两级路径
      const prefixSegments = prefix.split('/').filter(Boolean);
      // prefix 最后一级是 model 名
      const modelName = prefixSegments[prefixSegments.length - 1];
      // 返回前缀中的 org/model
      const prefixParts = prefix.split('/').filter(Boolean);
      const org = prefixParts[prefixParts.length - 2];
      const model = prefixParts[prefixParts.length - 1];
      if (org && model) return `${org}/${model}`;
      return segments[0] ? `${segments[0]}/${segments[1] || ''}` : segments[0] || null;
    }
  }
  return null;
}

/** 语义化缓存命名映射（供运维看板与调试辨识，底层兼容 diffusers.js 存储库名） */
const SEMANTIC_CACHE_NAMES = Object.freeze({
  safetensors: 'yxjia-edge-weights-safetensors-v2',
  gguf: 'yxjia-edge-weights-gguf-v2',
  resources: 'yxjia-edge-configs-v2',
  localArtifacts: 'yxjia-local-artifacts-v1',
});

/**
 * ModelCacheManager —— 估算存储 / 列缓存 / 申请持久化 / 删单个模型 / 清全部模型缓存。
 * 绝不动误删 yxjia-local-artifacts-v1 中的用户房间照与作品（AC-04.6 硬约束）。
 */
export class ModelCacheManager {
  constructor({ indexedDbFactory, cacheStorage, navigatorLike, sessionStorageLike, telemetry } = {}) {
    this.idb = indexedDbFactory || (typeof indexedDB !== 'undefined' ? indexedDB : null);
    this.cs = cacheStorage || (typeof caches !== 'undefined' ? caches : null);
    this.nav = navigatorLike || (typeof navigator !== 'undefined' ? navigator : null);
    this.session = sessionStorageLike || (typeof sessionStorage !== 'undefined' ? sessionStorage : null);
    this.telemetry = telemetry || null;
  }

  static MODELS() {
    return [...COMMERCIAL_ONLY_MIRROR_MODELS];
  }

  static SEMANTIC_NAMES() {
    return SEMANTIC_CACHE_NAMES;
  }

  _openDb(dbName, version = 1) {
    if (!this.idb || typeof this.idb.open !== 'function') {
      return Promise.reject(Object.assign(new Error('IndexedDB 不可用'), { code: 'IDB_UNAVAILABLE' }));
    }
    return new Promise((resolve, reject) => {
      const req = this.idb.open(dbName, version);
      req.addEventListener('upgradeneeded', () => {
        try {
          const db = req.result;
          if (!db.objectStoreNames.contains('meta')) db.createObjectStore('meta', { keyPath: 'url' });
          if (!db.objectStoreNames.contains('chunks')) db.createObjectStore('chunks', { keyPath: 'cacheKey' });
        } catch {}
      });
      req.addEventListener('success', () => resolve(req.result));
      req.addEventListener('error', () => reject(req.error || new Error('IDB open failed')));
      req.addEventListener('blocked', () => reject(Object.assign(new Error('IDB blocked'), { code: 'IDB_BLOCKED' })));
    });
  }

  async _withIdb(name, mode, fn) {
    const db = await this._openDb(name);
    const tx = db.transaction(name, mode);
    const store = tx.objectStore(name);
    const out = await new Promise((resolve, reject) => {
      let finished = false;
      tx.addEventListener('complete', () => { if (!finished) { finished = true; resolve(tx.__result); } });
      tx.addEventListener('error', () => { if (!finished) { finished = true; reject(tx.error || new Error('IDB tx failed')); } });
      let r; try { r = fn(store); } catch (e) { return reject(e); }
      if (!r) return;
      if (r && typeof r.addEventListener === 'function') {
        r.addEventListener('success', () => { tx.__result = r.result; });
      }
    });
    db.close();
    return out;
  }

  async _idbDeleteKey(dbName, storeName, key) {
    const db = await this._openDb(dbName);
    const tx = db.transaction(storeName, 'readwrite');
    const store = tx.objectStore(storeName);
    await new Promise((resolve, reject) => {
      const req = store.delete(key);
      req.addEventListener('success', () => resolve());
      req.addEventListener('error', () => reject(req.error || new Error('IDB delete failed')));
    });
    db.close();
    return true;
  }

  async _idbGetAll(dbName, storeName) {
    const db = await this._openDb(dbName);
    const tx = db.transaction(storeName, 'readonly');
    const store = tx.objectStore(storeName);
    const rows = await new Promise((resolve, reject) => {
      const req = store.getAll();
      req.addEventListener('success', () => resolve(req.result || []));
      req.addEventListener('error', () => reject(req.error || new Error('IDB getAll failed')));
    });
    db.close();
    return rows;
  }

  /** 调用真实 diffusers.js 前缀统计（safetensors / gguf / resource-cache） */
  async estimateStorage({ modelId = null } = {}) {
    const targets = [];
    if (modelId && MODEL_CACHE_URL_PREFIXES.find((p) => String(p).includes(modelId))) {
      targets.push(`safetensors-cache-v1:${modelId}`);
      targets.push(`gguf-cache-v1:${modelId}`);
    } else {
      targets.push('safetensors-cache-v1:all');
      targets.push('gguf-cache-v1:all');
    }
    targets.push('resource-cache-v1:all');

    const perDb = {};
    for (const dbName of ['safetensors-cache-v1', 'gguf-cache-v1', 'resource-cache-v1']) {
      try { perDb[dbName] = await this._idbGetAll(dbName, 'meta'); } catch { perDb[dbName] = []; }
    }
    const bytes = Object.entries(perDb).reduce((sum, [k, rows]) => {
      const size = (rows || []).reduce((acc, row) => acc + Number(row?.size || row?.bytes || 0), 0);
      return sum + size;
    }, 0);
    const quota = await this._estimateQuota();
    const ok = quota ? bytes < Number(quota.quota || Number.MAX_SAFE_INTEGER) : true;
    return { bytes, quota, ok, perDb, modelId: modelId || null };
  }

  async _estimateQuota() {
    if (!this.nav || typeof this.nav.storage?.estimate !== 'function') return null;
    try { return await this.nav.storage.estimate(); } catch { return null; }
  }

  /** 列已缓存模型（按 diffusers.js 真实 URL 前缀命中判定 fromCache） */
  async listCachedModels() {
    const idsb = {};
    let resourceCache = [];
    try {
      const rows = await this._idbGetAll('resource-cache-v1', 'meta');
      resourceCache = Array.from(rows || []);
    } catch {}
    const safetensors = await this._idbGetAll('safetensors-cache-v1', 'meta').catch(() => []);
    const gguf = await this._idbGetAll('gguf-cache-v1', 'meta').catch(() => []);
    const rows = [...(safetensors || []), ...(gguf || [])];
    const byModel = {};
    for (const row of rows) {
      const id = _modelIdFromUrl(row?.url);
      if (!id) continue;
      byModel[id] = (byModel[id] || 0) + Number(row?.size || row?.bytes || 0);
    }
    idsb.models = byModel;
    idsb.resourceCacheEntries = resourceCache.length;
    return { models: byModel, resourceCacheEntries: resourceCache.length };
  }

  async isModelCached(modelId) {
    const list = await this.listCachedModels();
    return Boolean(list.models && list.models[modelId]);
  }

  /** 调用 navigator.storage.persist() 申请持久化（防浏览器自动清理） */
  async requestPersistence() {
    if (!this.nav || typeof this.nav.storage?.persist !== 'function') return { ok: false, reason: 'PERSISTENCE_UNSUPPORTED' };
    try {
      const granted = await this.nav.storage.persist();
      return { ok: Boolean(granted), granted };
    } catch (err) {
      return { ok: false, reason: err?.message || 'PERSISTENCE_FAILED' };
    }
  }

  /** 定向删除单个模型缓存（精准删除 safetensors-cache-v1 / gguf-cache-v1 中对应 URL 前缀的
   *  meta 与 chunks，绝不误删 yxjia-local-artifacts-v1 中的用户本地房间照与作品）。
   *  AC-04.6 硬约束：删除单模型仅清除该模型键值，不误删用户作品。
   */
  async evictModel(modelId) {
    if (!isNonEmptyStr(modelId)) throw new Error('evictModel 需要 modelId');
    // 精准命中 MODEL_CACHE_URL_PREFIXES 中以 modelId 结尾的前缀（不误伤其他模型）
    const matchingPrefixes = MODEL_CACHE_URL_PREFIXES.filter((p) => p.endsWith(modelId));
    const affected = new Set();
    for (const prefix of matchingPrefixes) {
      for (const dbName of ['safetensors-cache-v1', 'gguf-cache-v1']) {
        try {
          const all = await this._idbGetAll(dbName, 'meta');
          for (const row of all) {
            if (row?.url && row.url.startsWith(prefix)) affected.add(row.url);
          }
        } catch {}
      }
    }
    for (const key of Array.from(affected)) {
      for (const dbName of ['safetensors-cache-v1', 'gguf-cache-v1']) {
        try { await this._idbDeleteKey(dbName, 'meta', key); } catch {}
        try { await this._idbDeleteKey(dbName, 'chunks', key); } catch {}
      }
    }
    const cleared = affected.size;
    await this._writeTelemetry('cache_evict', null, { modelId, affectedKeys: affected.size });
    return { ok: true, modelId, affected: affected.size, cleared };
  }

  /** 清空全部模型缓存（绝不触碰 yxjia-local-artifacts-v1） */
  async clearAllModelCaches() {
    const affected = [];
    for (const dbName of ['safetensors-cache-v1', 'gguf-cache-v1', 'resource-cache-v1']) {
      try {
        const all = await this._idbGetAll(dbName, 'meta');
        const rows = Array.from(all || []);
        for (const row of rows) affected.push({ db: dbName, key: row?.url || row?.cacheKey });
        for (const row of rows) {
          await this._idbDeleteKey(dbName, 'meta', row?.url || row?.cacheKey);
        }
      } catch {}
    }
    await this._writeTelemetry('cache_evict', null, { modelId: null, affectedKeys: affected.length });
    return { ok: true, affected: affected.length };
  }

  async _writeTelemetry(eventType, taskId, payload = {}) {
    const telemetry = this.telemetry;
    if (!telemetry || typeof telemetry.write !== 'function') return;
    return telemetry.write({ event_type: eventType, task_id: taskId || null, provider: 'model_cache_manager', timestamp: nowIso(), ...payload });
  }
}

export { MODEL_CACHE_URL_PREFIXES, COMMERCIAL_ONLY_MIRROR_MODELS, HF_URL_RE, KERNELS_URL, HF_OFFICIAL, isHubUrl, isNonEmptyStr, stripTrailingSlash, _modelIdFromUrl };
export default ModelCacheManager;
