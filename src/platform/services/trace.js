/**
 * trace.js — 统一请求 ID / trace 传播 + 分阶段 Span 瀑布追踪（零依赖）
 *
 * 目的：任何一次 C 端请求、SSE 对话、试摆任务、端云推理任务、日志行都能用同一个
 * requestId/traceId 串起来，并按 span_name 拆解耗时瀑布图，便于运营排障与 TTFT 剖析。
 *
 * 约定：
 *   - 请求头 X-Request-Id（或 X-Trace-Id）合法时透传，否则生成 `req_<16hex>`；
 *   - 响应头一律回写 X-Request-Id，SSE 事件的 status/delta/done 也带 traceId；
 *   - Span 同时写入 SQLite trace_spans（受控非阻塞）与有界内存缓冲；
 *   - 绝不把 requestId 当作鉴权凭证，仅用于观测关联。
 */
import crypto from 'node:crypto';
import { getDb } from '../db/sqlite.js';

export const REQUEST_ID_HEADER = 'X-Request-Id';
const REQUEST_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{7,63}$/;
const MAX_SPAN_BUFFER = 600;
const recentSpans = [];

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
 * 记录一条阶段 Span（非阻塞，写 DB 失败自动兜底到内存缓冲）
 */
export function recordSpan(traceId, spanName, durationMs = 0, {
  tenantId = '',
  status = 'ok',
  meta = {},
} = {}) {
  const tid = String(traceId || '').trim();
  if (!tid || !spanName) return null;
  const rawDur = Number(durationMs);
  const entry = {
    traceId: tid,
    tenantId: String(tenantId || ''),
    spanName: String(spanName).slice(0, 64),
    status: String(status || 'ok').slice(0, 24),
    durationMs: Number.isFinite(rawDur) ? Math.max(0, Math.round(rawDur * 10) / 10) : 0,
    meta: meta && typeof meta === 'object' ? meta : {},
    createdAt: new Date().toISOString(),
  };

  recentSpans.push(entry);
  if (recentSpans.length > MAX_SPAN_BUFFER) recentSpans.splice(0, recentSpans.length - MAX_SPAN_BUFFER);

  try {
    const db = getDb();
    let metaJson = '{}';
    try {
      const serialized = JSON.stringify(entry.meta);
      if (typeof serialized !== 'string') {
        metaJson = '{}';
      } else if (serialized.length <= 2000) {
        metaJson = serialized;
      } else {
        const wrapped = JSON.stringify({ _truncated: true, originalLength: serialized.length, preview: serialized.slice(0, 1500) });
        metaJson = wrapped.length <= 2000 ? wrapped : JSON.stringify({ _truncated: true, originalLength: serialized.length });
      }
    } catch { metaJson = '{}'; }
    db.prepare(`
      INSERT INTO trace_spans (trace_id, tenant_id, span_name, status, duration_ms, meta_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(entry.traceId, entry.tenantId, entry.spanName, entry.status, entry.durationMs, metaJson, entry.createdAt);
  } catch {
    /* 观测写入永不阻断业务 */
  }
  return entry;
}

/** 快捷计时器：const end = startSpan(req, 'catalog_search'); ... end({ status: 'ok' }); */
export function startSpan(req, spanName, baseMeta = {}) {
  const startedAt = performance.now();
  const traceId = (req && (req.requestId || req.traceId)) || '';
  const tenantId = (req && (req.tenantId || req.tenant?.id)) || '';
  return function finishSpan({ status = 'ok', meta = {} } = {}) {
    const durationMs = performance.now() - startedAt;
    return recordSpan(traceId, spanName, durationMs, {
      tenantId,
      status,
      meta: { ...baseMeta, ...meta },
    });
  };
}

/** 按 traceId 读取瀑布图 Span 列表（支持租户隔离校验） */
export function getTraceWaterfall(traceId, { tenantId = null } = {}) {
  const tid = String(traceId || '').trim();
  if (!tid) return { traceId: '', spans: [], totalMs: 0, sumMs: 0 };
  try {
    const db = getDb();
    const rows = tenantId
      ? db.prepare(`
          SELECT * FROM trace_spans WHERE trace_id = ? AND tenant_id = ?
          ORDER BY id ASC
        `).all(tid, tenantId)
      : db.prepare(`
          SELECT * FROM trace_spans WHERE trace_id = ?
          ORDER BY id ASC
        `).all(tid);

    const spans = rows.map((r) => {
      let meta = {};
      try { meta = JSON.parse(r.meta_json || '{}'); } catch { meta = {}; }
      return {
        id: r.id,
        traceId: r.trace_id,
        tenantId: r.tenant_id || '',
        spanName: r.span_name,
        status: r.status,
        durationMs: Number(r.duration_ms) || 0,
        meta,
        createdAt: r.created_at,
      };
    });
    const totalMs = Math.round(spans.reduce((acc, s) => Math.max(acc, s.durationMs), 0) * 10) / 10;
    const sumMs = Math.round(spans.reduce((acc, s) => acc + s.durationMs, 0) * 10) / 10;
    return { traceId: tid, spans, totalMs, sumMs };
  } catch {
    const spans = recentSpans.filter((s) => s.traceId === tid && (!tenantId || s.tenantId === tenantId));
    const totalMs = Math.round(spans.reduce((acc, s) => Math.max(acc, s.durationMs), 0) * 10) / 10;
    const sumMs = Math.round(spans.reduce((acc, s) => acc + s.durationMs, 0) * 10) / 10;
    return { traceId: tid, spans, totalMs, sumMs };
  }
}

/** 列出近期链路摘要（供运维 Trace 排查台） */
export function listRecentTraces({ tenantId = null, limit = 40, onlySlow = false } = {}) {
  const safeLimit = Math.min(200, Math.max(1, parseInt(limit, 10) || 40));
  try {
    const db = getDb();
    const where = tenantId ? 'WHERE tenant_id = ?' : '';
    const params = tenantId ? [tenantId] : [];
    const having = onlySlow ? 'HAVING maxDurationMs >= 200' : '';
    const rows = db.prepare(`
      SELECT
        trace_id AS traceId,
        MAX(tenant_id) AS tenantId,
        COUNT(*) AS spanCount,
        ROUND(MAX(duration_ms), 1) AS maxDurationMs,
        ROUND(SUM(duration_ms), 1) AS sumDurationMs,
        MAX(CASE WHEN status = 'error' THEN 1 ELSE 0 END) AS hasError,
        MAX(CASE WHEN status = 'hit' THEN 1 ELSE 0 END) AS cacheHit,
        MIN(created_at) AS startedAt,
        MAX(created_at) AS endedAt
      FROM trace_spans
      ${where}
      GROUP BY trace_id
      ${having}
      ORDER BY MAX(id) DESC
      LIMIT ?
    `).all(...params, safeLimit);

    return rows.map((r) => ({
      traceId: r.traceId,
      tenantId: r.tenantId || '',
      spanCount: Number(r.spanCount) || 0,
      maxDurationMs: Number(r.maxDurationMs) || 0,
      sumDurationMs: Number(r.sumDurationMs) || 0,
      hasError: Boolean(r.hasError),
      cacheHit: Boolean(r.cacheHit),
      startedAt: r.startedAt,
      endedAt: r.endedAt,
    }));
  } catch {
    return [];
  }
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

export default {
  REQUEST_ID_HEADER,
  normalizeRequestId,
  newRequestId,
  resolveRequestId,
  recordSpan,
  startSpan,
  getTraceWaterfall,
  listRecentTraces,
  traceMiddleware,
  traceFields,
};
