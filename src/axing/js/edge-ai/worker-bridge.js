/**
 * worker-bridge.js — Worker 创建与 RPC 基类（postMessage + AbortSignal 桥接）
 * 对应 SPEC §4.1 / AC-04.1；Worker 内可用 navigator.gpu + OffscreenCanvas，但不允许依赖 document。
 */

/**
 * @typedef {object} WorkerBridgeOptions
 * @property {string} url - Worker 脚本 URL
 * @property {WorkerOptions} [workerOptions]
 * @property {number} [timeoutMs=30000] - 单次 RPC 超时
 */

/**
 * @typedef {object} AbortSignalBridge
 * @property {AbortSignal} signal
 * @property {()=>void} abort
 */

export class WorkerBridge {
  /**
   * @param {string} url
   * @param {WorkerOptions} [workerOptions]
   */
  constructor(url, workerOptions = {}) {
    this._url = url;
    this._workerOptions = workerOptions;
    this._worker = null;
    this._seq = 0;
    /** @type {Map<number, {resolve:(v:any)=>void, reject:(e:any)=>void, timer:ReturnType<typeof setTimeout>}>} */
    this._pending = new Map();
    this._rpcHandlers = new Map();
    this._connected = false;
    this._onerrorBound = this._onerror.bind(this);
    this._onmessagebound = this._onmessage.bind(this);
  }

  /**
   * 建立连接
   * @returns {Promise<void>}
   */
  async connect() {
    if (this._connected) return;
    this._worker = new Worker(this._url, this._workerOptions);
    this._worker.onerror = this._onerrorBound;
    this._worker.onmessage = this._onmessagebound;
    this._connected = true;
  }

  /**
   * 销毁 Worker
   */
  terminate() {
    for (const { timer } of this._pending.values()) clearTimeout(timer);
    this._pending.clear();
    if (this._worker) {
      this._worker.onerror = null;
      this._worker.onmessage = null;
      this._worker.terminate();
      this._worker = null;
    }
    this._connected = false;
  }

  /**
   * 发起一次 RPC（自动等待 Worker 就绪）
   * @param {string} method
   * @param {any} [payload]
   * @param {{ signal?: AbortSignal; timeoutMs?: number }} [opts]
   * @returns {Promise<any>}
   */
  async call(method, payload, opts = {}) {
    if (!this._connected) {
      await this._connectOnce();
    }
    return this._enqueue(method, payload, opts);
  }

  async _connectOnce() {
    if (this._connectPromise) return this._connectPromise;
    this._connectPromise = (async () => {
      this._worker = new Worker(this._url, this._workerOptions);
      this._worker.onerror = this._onerrorBound;
      this._worker.onmessage = this._onmessagebound;
      this._connected = true;
    })();
    try {
      await this._connectPromise;
    } catch (e) {
      this._connectPromise = null;
      throw e;
    }
  }

  /**
   * 注册 Worker 主动上报消息 handler
   * @param {string} topic
   * @param {(payload:any)=>void} handler
   */
  on(topic, handler) {
    this._rpcHandlers.set(topic, handler);
  }

  _enqueue(method, payload, opts = {}) {
    const signal = opts.signal;
    const timeoutMs = opts.timeoutMs || 30000;
    const id = ++this._seq;
    return new Promise((resolve, reject) => {
      const entry = { resolve, reject };
      const timer = setTimeout(() => {
        this._pending.delete(id);
        reject(new Error(`WorkerBridge timeout after ${timeoutMs}ms method=${method}`));
      }, timeoutMs);
      entry.timer = timer;
      this._pending.set(id, entry);

      const message = { id, method, payload };
      if (signal) {
        if (signal.aborted) {
          this._pending.delete(id);
          clearTimeout(timer);
          reject(new DOMException('The operation was aborted', 'AbortError'));
          return;
        }
        const onAbort = () => {
          this._pending.delete(id);
          clearTimeout(timer);
          reject(new DOMException('The operation was aborted', 'AbortError'));
        };
        signal.addEventListener('abort', onAbort, { once: true });
        entry._onAbort = onAbort;
      }

      this._worker.postMessage(message);
    });
  }

  _onmessage(event) {
    const msg = event.data;
    if (!msg || typeof msg !== 'object') return;
    if (typeof msg.method === 'string' && typeof msg.topic === 'string') {
      const handler = this._rpcHandlers.get(msg.topic);
      if (handler) handler(msg.payload);
      return;
    }
    if (typeof msg.id === 'number') {
      const entry = this._pending.get(msg.id);
      if (!entry) return;
      this._pending.delete(msg.id);
      clearTimeout(entry.timer);
      if (entry._onAbort) entry._onAbort();
      if (msg.error) {
        const err = new Error(msg.error.message || 'Unknown worker error');
        err.code = msg.error.code;
        entry.reject(err);
      } else {
        entry.resolve(msg.result);
      }
    }
  }

  _onerror(err) {
    for (const { reject } of this._pending.values()) {
      reject(err.error || err);
    }
    this._pending.clear();
  }

  /** @returns {Worker|null} */
  get worker() {
    return this._worker;
  }
}

/** 转 Transferable ArrayBuffer 回传主线程（EG023） */
export function transferBytes(buffer) {
  return { buffer, transfer: [buffer] };
}

/** @type {WorkerBridge} */
let __instance = null;

/**
 * 获取全局单例（Worker 单飞约束，TC-EC-014）
 * @param {string} url
 * @param {WorkerOptions} [opts]
 * @returns {WorkerBridge}
 */
export function getGlobalWorkerBridge(url, opts) {
  if (!__instance) __instance = new WorkerBridge(url, opts);
  return __instance;
}

/** 清理单例 */
export function disposeGlobalWorkerBridge() {
  if (__instance) {
    __instance.terminate();
    __instance = null;
  }
}
