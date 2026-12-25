/**
 * trace.js — 统一请求 ID / trace 传播（零依赖）
 *
 * 目的：任何一次 C 端请求、SSE 对话、试摆任务、端云推理任务、日志行都能用同一个
 * requestId/traceId 串起来，便于运营排障与跨端链路追踪。
 *
 * 约定：
 *   - 请求头 X-Request-Id（或 X-Trace-Id）合法时透传，否则生成 `req_<16hex>`；
 *   - 响应头一律回写 X-Request-Id，SSE 事件的 status/done 也带 traceId；
 *   - 不依赖 AsyncLocalStorage（Express 4 同步链足够传 req.requestId）；
 *   - 绝不把 requestId 当作鉴权凭证，仅用于观测关联。
 */
import crypto from 'node:crypto';

export const REQUEST_ID_HEADER = 'X-Request-Id';
const REQUEST_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{7,63}$/;

/** 合法 requestId：8–64 位，字母数字开头，允许 . _ - */
export function normalizeRequestId(raw) {
  const s = String(raw == null ? '' : raw).trim();
  if (!REQUEST_ID_RE.test(s)) return null;
  return s;
}

/** 生成新的 requestId（req_ + 16 hex） */
export function newRequestId() {
  return `req_${crypto.randomBytes(8).toString('hex')}`;
}

/** 从请求头解析或生成 requestId（优先 X-Request-Id，其次 X-Trace-Id） */
export function resolveRequestId(req) {
  const headers = req && req.headers ? req.headers : {};
  return normalizeRequestId(headers['x-request-id'])
    || normalizeRequestId(headers['x-trace-id'])
    || newRequestId();
}

/**
 * Express 中间件：给每个请求挂 req.requestId / req.traceId / res.locals.requestId，
 * 并在响应头回写 X-Request-Id（含错误响应）。
 */
export function traceMiddleware() {
  return function platformTraceMiddleware(req, res, next) {
    const requestId = resolveRequestId(req);
    req.requestId = requestId;
    req.traceId = requestId;
    res.locals.requestId = requestId;
    try { res.setHeader(REQUEST_ID_HEADER, requestId); } catch { /* headers sent */ }
    next();
  };
}

/** 取请求的 trace 字段（给日志/SSE 用） */
export function traceFields(req) {
  const requestId = (req && (req.requestId || req.traceId)) || '';
  return requestId ? { requestId, traceId: requestId } : {};
}

export default { REQUEST_ID_HEADER, normalizeRequestId, newRequestId, resolveRequestId, traceMiddleware, traceFields };
