/**
 * logger.js — 结构化 JSON 日志（可 grep、可脱敏、不阻塞主流程）
 *
 * 设计：
 *   - 输出一行一条 JSON：{ ts, level, msg, ...fields }，字段名稳定便于采集；
 *   - 敏感字段自动脱敏（手机号 / 密码 / 验证码 / token / api key / cookie）；
 *   - LOG_LEVEL=debug|info|warn|error（默认 info）控制输出；LOG_JSON=0 时回退为可读文本；
 *   - 日志写入失败绝不抛错（try/catch 包住 console），不影响业务请求；
 *   - 访问日志由 accessLogMiddleware 在 res finish 时输出，仅覆盖 /api 前缀避免噪音。
 */
const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };

const SENSITIVE_KEY_RE = /(phone|mobile|passcode|password|secret|token|api[_-]?key|authorization|cookie|idcard|id_card|openid|verifycode|verify_code|code)/i;
const PHONE_RE = /(?<!\d)(1[3-9]\d)(\d{4})(\d{4})(?!\d)/g;

/** 手机号脱敏：13800138000 → 138****8000 */
export function maskPhone(value) {
  return String(value == null ? '' : value).replace(PHONE_RE, (_, a, _b, c) => `${a}****${c}`);
}

/** 递归脱敏对象（depth 上限 4，防循环引用） */
export function redact(value, depth = 0, seen = new WeakSet()) {
  if (value == null) return value;
  if (depth > 4) return '[deep]';
  if (typeof value === 'string') return maskPhone(value);
  if (typeof value !== 'object') return value;
  if (seen.has(value)) return '[circular]';
  seen.add(value);
  if (Array.isArray(value)) return value.slice(0, 50).map((v) => redact(v, depth + 1, seen));
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    if (SENSITIVE_KEY_RE.test(k)) {
      out[k] = v == null || v === '' ? v : '[REDACTED]';
    } else {
      out[k] = redact(v, depth + 1, seen);
    }
  }
  return out;
}

function currentMinLevel() {
  const raw = String(process.env.LOG_LEVEL || 'info').toLowerCase();
  return LEVELS[raw] || LEVELS.info;
}

export function shouldLog(level) {
  return (LEVELS[String(level || 'info').toLowerCase()] || LEVELS.info) >= currentMinLevel();
}

function write(level, msg, fields) {
  try {
    if (!shouldLog(level)) return;
    const safeFields = fields && typeof fields === 'object' ? redact(fields) : {};
    if (String(process.env.LOG_JSON || '1') === '0') {
      const tail = Object.keys(safeFields).length ? ` ${JSON.stringify(safeFields)}` : '';
      const fn = level === 'error' ? console.error : (level === 'warn' ? console.warn : console.log);
      fn(`[${level}] ${maskPhone(msg)}${tail}`);
      return;
    }
    const line = JSON.stringify({ ts: new Date().toISOString(), level, msg: String(msg), ...safeFields });
    const fn = level === 'error' ? console.error : (level === 'warn' ? console.warn : console.log);
    fn(line);
  } catch {
    /* 日志永不影响业务 */
  }
}

export const logDebug = (msg, fields) => write('debug', msg, fields);
export const logInfo = (msg, fields) => write('info', msg, fields);
export const logWarn = (msg, fields) => write('warn', msg, fields);
export const logError = (msg, fields) => write('error', msg, fields);

/**
 * 访问日志中间件：/api 前缀请求在响应 finish 时输出
 * { method, path, status, durationMs, requestId }
 */
export function accessLogMiddleware() {
  return function platformAccessLogMiddleware(req, res, next) {
    const startedAt = Date.now();
    res.on('finish', () => {
      try {
        const p = String(req.originalUrl || req.url || '');
        if (!p.startsWith('/api/')) return;
        logInfo('http.access', {
          method: req.method,
          path: p.split('?')[0],
          status: res.statusCode,
          durationMs: Date.now() - startedAt,
          requestId: req.requestId || '',
        });
      } catch { /* ignore */ }
    });
    next();
  };
}

export default { maskPhone, redact, shouldLog, logDebug, logInfo, logWarn, logError, accessLogMiddleware };
