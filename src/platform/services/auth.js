/**
 * 多租户平台认证、短信 OTP、RBAC 会话与防篡改回执票据服务
 *
 * 安全设计：
 * - 密码使用 Node 内置 crypto.scryptSync + 16 字节随机盐 + timingSafeEqual 校验
 * - 彻底废除无鉴权按手机号裸查：访客预约/方案查询强制使用 HMAC-SHA256 签名短回执票据
 * - 短信 OTP 使用 crypto.randomInt 生成 6 位随机码写入 sms_codes（5 分钟过期、一次性消费）
 * - 支持 Authorization: Bearer <token> 与分 Scope HttpOnly Cookie（pf_cust_session / pf_studio_session / pf_ops_session，兼容兜底 pf_session）双通道会话解析
 */

import crypto from 'node:crypto';
import { getDb } from '../db/sqlite.js';

const SCRYPT_KEYLEN = 64;
const OTP_TTL_MS = 5 * 60 * 1000;
const OTP_RATE_LIMIT_MS = 30 * 1000;
const DEFAULT_SCOPE_TTL_HOURS = {
  customer: 24 * 30,
  studio: 24 * 7,
  ops: 12,
};

export const SESSION_COOKIE_NAMES = Object.freeze({
  customer: 'pf_cust_session',
  studio: 'pf_studio_session',
  ops: 'pf_ops_session',
});

export function getSessionCookieName(scope) {
  return SESSION_COOKIE_NAMES[scope] || 'pf_session';
}

// 从环境变量获取签名密钥；未设置时在进程启动时生成一次性 256-bit 随机回退密钥（生产环境应配置持久化 PLATFORM_RECEIPT_SECRET）
const FALLBACK_RUNTIME_SECRET = crypto.randomBytes(32).toString('hex');

function getReceiptSecret() {
  return process.env.PLATFORM_RECEIPT_SECRET || process.env.SESSION_SECRET || FALLBACK_RUNTIME_SECRET;
}

export function isValidChinaPhone(phone) {
  return /^1[3-9]\d{9}$/.test(String(phone || '').trim());
}

export function maskPhone(phone) {
  const s = String(phone || '').trim();
  if (s.length === 11) {
    return `${s.slice(0, 3)}****${s.slice(7)}`;
  }
  if (s.length >= 4) {
    return `****${s.slice(-4)}`;
  }
  return '匿名访客';
}

export function hashPassword(pw) {
  const plain = String(pw || '');
  if (!plain) throw new Error('密码不能为空');
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(plain, salt, SCRYPT_KEYLEN).toString('hex');
  return `scrypt$${salt}$${derived}`;
}

export function verifyPassword(pw, stored) {
  if (!pw || !stored || typeof stored !== 'string') return false;
  const parts = stored.split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  const [, salt, expectedHex] = parts;
  if (!salt || !expectedHex) return false;
  try {
    const derived = crypto.scryptSync(String(pw), salt, SCRYPT_KEYLEN);
    const expected = Buffer.from(expectedHex, 'hex');
    if (derived.length !== expected.length) return false;
    return crypto.timingSafeEqual(derived, expected);
  } catch {
    return false;
  }
}

/**
 * 发送短信验证码（若配置了真实短信 Webhook 则调用；否则写入 sms_codes 并记日志）
 * 仅在 ALLOW_DEV_OTP_ECHO=1 或非生产环境回显 devCode，兼容联调与自动化测试。
 */
export async function sendOtpCode(phone, purpose = 'login') {
  const cleanPhone = String(phone || '').trim();
  if (!isValidChinaPhone(cleanPhone)) {
    const err = new Error('请输入有效的 11 位中国大陆手机号');
    err.status = 400;
    err.code = 'INVALID_PHONE';
    throw err;
  }

  const db = getDb();
  const now = new Date();

  // 生产环境防短信轰炸：同一手机号 30 秒内禁止重复发送
  if (process.env.NODE_ENV === 'production') {
    const recent = db.prepare(`
      SELECT created_at
      FROM sms_codes
      WHERE phone = ?
      ORDER BY id DESC
      LIMIT 1
    `).get(cleanPhone);
    if (recent && recent.created_at) {
      const elapsedMs = now.getTime() - new Date(recent.created_at).getTime();
      if (Number.isFinite(elapsedMs) && elapsedMs >= 0 && elapsedMs < OTP_RATE_LIMIT_MS) {
        const waitSec = Math.max(1, Math.ceil((OTP_RATE_LIMIT_MS - elapsedMs) / 1000));
        const err = new Error(`验证码发送过于频繁，请 ${waitSec} 秒后再试`);
        err.status = 429;
        err.code = 'OTP_RATE_LIMITED';
        err.retryAfterSec = waitSec;
        throw err;
      }
    }
  }

  const code = String(crypto.randomInt(100000, 1000000));
  const expiresAt = new Date(now.getTime() + OTP_TTL_MS).toISOString();

  db.prepare(`
    INSERT INTO sms_codes (phone, code, purpose, expires_at, used, created_at)
    VALUES (?, ?, ?, ?, 0, ?)
  `).run(cleanPhone, code, String(purpose || 'login'), expiresAt, now.toISOString());

  let provider = 'dev_console';
  const smsWebhook = process.env.SMS_WEBHOOK_URL || '';
  if (smsWebhook) {
    try {
      const resp = await fetch(smsWebhook, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(process.env.SMS_WEBHOOK_TOKEN ? { Authorization: `Bearer ${process.env.SMS_WEBHOOK_TOKEN}` } : {}),
        },
        body: JSON.stringify({ phone: cleanPhone, code, purpose, expiresInSec: 300 }),
        signal: AbortSignal.timeout(8000),
      });
      if (resp.ok) {
        provider = 'sms_webhook';
      } else {
        console.warn(`[auth.sms] webhook returned HTTP ${resp.status}, fallback to db code`);
      }
    } catch (err) {
      console.warn(`[auth.sms] webhook failed: ${err.message}`);
    }
  } else {
    console.info(`[auth.sms] OTP issued phone=${maskPhone(cleanPhone)} purpose=${purpose} expiresAt=${expiresAt}`);
  }

  const allowDevEcho = process.env.ALLOW_DEV_OTP_ECHO === '1' || process.env.NODE_ENV !== 'production';
  return {
    ok: true,
    phone: cleanPhone,
    maskedPhone: maskPhone(cleanPhone),
    purpose: String(purpose || 'login'),
    expiresInSec: Math.round(OTP_TTL_MS / 1000),
    provider,
    ...(allowDevEcho ? { devCode: code } : {}),
  };
}

/**
 * 核验并一次性消费短信 OTP 验证码
 */
export function verifyOtpCode(phone, code, purpose = 'login') {
  const cleanPhone = String(phone || '').trim();
  const cleanCode = String(code || '').trim();
  if (!isValidChinaPhone(cleanPhone) || !/^\d{6}$/.test(cleanCode)) {
    return { ok: false, reason: 'INVALID_INPUT' };
  }

  const db = getDb();
  const nowIso = new Date().toISOString();
  const row = db.prepare(`
    SELECT id, code, expires_at, used
    FROM sms_codes
    WHERE phone = ? AND purpose = ? AND used = 0
    ORDER BY id DESC
    LIMIT 1
  `).get(cleanPhone, String(purpose || 'login'));

  if (!row) {
    // 仅在显式开启老测试兼容开关时允许固定测试码，默认关闭
    if (process.env.ALLOW_LEGACY_TEST_OTP === '1' && cleanCode === '123456') {
      return { ok: true, legacyCompat: true };
    }
    return { ok: false, reason: 'CODE_NOT_FOUND' };
  }

  if (row.expires_at < nowIso) {
    return { ok: false, reason: 'CODE_EXPIRED' };
  }

  const a = Buffer.from(String(row.code), 'utf8');
  const b = Buffer.from(cleanCode, 'utf8');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return { ok: false, reason: 'CODE_MISMATCH' };
  }

  const upd = db.prepare('UPDATE sms_codes SET used = 1 WHERE id = ? AND used = 0').run(row.id);
  if (upd.changes !== 1) {
    return { ok: false, reason: 'CODE_ALREADY_USED' };
  }
  return { ok: true };
}

/**
 * 创建服务端持久化 Session（customer / studio / ops）
 */
export function createSession({ userId, tenantId = null, scope = 'customer', ttlHours } = {}) {
  if (!userId) throw new Error('createSession 需要 userId');
  const validScope = ['customer', 'studio', 'ops'].includes(scope) ? scope : 'customer';
  const hours = Number(ttlHours) > 0 ? Number(ttlHours) : DEFAULT_SCOPE_TTL_HOURS[validScope];

  const token = `pf_${crypto.randomBytes(28).toString('hex')}`;
  const now = new Date();
  const expiresAt = new Date(now.getTime() + hours * 3600 * 1000).toISOString();

  const db = getDb();
  db.prepare(`
    INSERT INTO sessions (token, user_id, tenant_id, scope, expires_at, created_at)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(token, userId, tenantId || null, validScope, expiresAt, now.toISOString());

  return {
    token,
    userId,
    tenantId: tenantId || null,
    scope: validScope,
    expiresAt,
  };
}

export function revokeSession(token) {
  if (!token) return false;
  const db = getDb();
  const res = db.prepare('DELETE FROM sessions WHERE token = ?').run(String(token));
  return res.changes > 0;
}

function parseCookieHeader(cookieHeader) {
  const result = {};
  if (!cookieHeader || typeof cookieHeader !== 'string') return result;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    try {
      result[key] = decodeURIComponent(val);
    } catch {
      result[key] = val;
    }
  }
  return result;
}

function normalizeScope(input) {
  if (!input) return null;
  const s = typeof input === 'string' ? input : (input.expectedScope || input.scope || '');
  return SESSION_COOKIE_NAMES[s] ? s : null;
}

function collectRequestCookies(req) {
  const headers = req.headers || {};
  const parsed = parseCookieHeader(headers.cookie || headers.Cookie || '');
  if (req.cookies && typeof req.cookies === 'object') {
    return { ...parsed, ...req.cookies };
  }
  return parsed;
}

export function extractSessionToken(req, options = {}) {
  if (!req) return '';
  if (typeof req === 'string') return req.trim();

  const headers = req.headers || {};
  const authHeader = headers.authorization || headers.Authorization || '';
  if (typeof authHeader === 'string' && authHeader.toLowerCase().startsWith('bearer ')) {
    return authHeader.slice(7).trim();
  }

  const cookies = collectRequestCookies(req);
  const expectedScope = normalizeScope(options);

  if (expectedScope) {
    const scopedCookieName = SESSION_COOKIE_NAMES[expectedScope];
    if (cookies[scopedCookieName]) {
      return String(cookies[scopedCookieName]).trim();
    }
    // 兼容旧版通用 pf_session 兜底，但绝不跨 scope 读取其他作用域 Cookie
    if (cookies.pf_session) {
      return String(cookies.pf_session).trim();
    }
    return '';
  }

  // 未显式指定 expectedScope 时，按 pf_session -> pf_cust_session -> pf_studio_session -> pf_ops_session 兜底
  for (const name of ['pf_session', 'pf_cust_session', 'pf_studio_session', 'pf_ops_session']) {
    if (cookies[name]) {
      return String(cookies[name]).trim();
    }
  }

  return '';
}

/**
 * 解析当前请求的登录会话与租户 RBAC 角色
 * 支持 Authorization: Bearer <token> 和按 scope 隔离的 HttpOnly Cookie（兼容兜底 pf_session）
 */
export function resolveSession(req, { tenantId: explicitTenantId = null, expectedScope = null, scope = null } = {}) {
  const targetScope = normalizeScope(expectedScope || scope);
  const token = extractSessionToken(req, { expectedScope: targetScope });
  if (!token) return null;

  const db = getDb();
  const nowIso = new Date().toISOString();
  const row = db.prepare(`
    SELECT
      s.token, s.user_id, s.tenant_id, s.scope, s.expires_at,
      u.phone, u.nickname, u.avatar_url, u.is_platform_admin, u.status AS user_status
    FROM sessions s
    JOIN users u ON u.id = s.user_id
    WHERE s.token = ?
  `).get(token);

  if (!row || row.user_status !== 'active') return null;
  if (row.expires_at < nowIso) {
    db.prepare('DELETE FROM sessions WHERE token = ?').run(token);
    return null;
  }

  const activeTenantId = explicitTenantId || (req && req.tenantId) || row.tenant_id || null;
  let membership = null;
  if (activeTenantId) {
    membership = db.prepare(`
      SELECT id, tenant_id, role, dealer_tier, dealer_company, status
      FROM tenant_members
      WHERE tenant_id = ? AND user_id = ? AND status = 'active'
      LIMIT 1
    `).get(activeTenantId, row.user_id);
  }

  // 加载用户关联的全部活跃租户列表（便于工作台切换店铺）
  const memberships = db.prepare(`
    SELECT m.tenant_id, m.role, m.dealer_tier, m.dealer_company, t.slug, t.name, t.tenant_type
    FROM tenant_members m
    JOIN tenants t ON t.id = m.tenant_id
    WHERE m.user_id = ? AND m.status = 'active' AND t.status != 'suspended'
    ORDER BY m.created_at ASC
  `).all(row.user_id);

  return {
    token: row.token,
    userId: row.user_id,
    phone: row.phone,
    maskedPhone: maskPhone(row.phone),
    nickname: row.nickname,
    avatarUrl: row.avatar_url,
    isPlatformAdmin: Boolean(row.is_platform_admin),
    isPlatformAdminLevel: Number(row.is_platform_admin) || 0,
    opsRole: Number(row.is_platform_admin) === 2 ? 'ops_auditor' : (Number(row.is_platform_admin) >= 1 ? 'ops_admin' : null),
    scope: row.scope,
    tenantId: activeTenantId,
    role: row.is_platform_admin ? 'platform_admin' : (membership ? membership.role : (row.scope === 'customer' ? 'customer' : null)),
    dealerTier: membership ? membership.dealer_tier : '',
    dealerCompany: membership ? membership.dealer_company : '',
    memberships,
    expiresAt: row.expires_at,
  };
}

function inferScopeFromToken(token) {
  if (!token || typeof token !== 'string') return null;
  try {
    const db = getDb();
    const row = db.prepare('SELECT scope FROM sessions WHERE token = ? LIMIT 1').get(token);
    return row && SESSION_COOKIE_NAMES[row.scope] ? row.scope : null;
  } catch {
    return null;
  }
}

export function buildSessionCookie(token, { scope = null, maxAgeSec = 7 * 86400, secure = process.env.NODE_ENV === 'production' } = {}) {
  const effectiveScope = normalizeScope(scope) || inferScopeFromToken(token);
  const cookieName = getSessionCookieName(effectiveScope);
  const parts = [
    `${cookieName}=${encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${Math.max(0, Math.round(maxAgeSec))}`,
  ];
  if (secure) parts.push('Secure');
  return parts.join('; ');
}

export function clearSessionCookie(scopeOrOpts = null) {
  const effectiveScope = normalizeScope(scopeOrOpts);
  const cookieName = getSessionCookieName(effectiveScope);
  return `${cookieName}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`;
}

/**
 * 签发 HMAC-SHA256 防篡改回执票据（用于替代未登录按手机号裸查预约/订单/试摆回执）
 */
export function signReceiptToken(payload, ttlSec = 30 * 86400) {
  const nowSec = Math.floor(Date.now() / 1000);
  const body = {
    ...(payload && typeof payload === 'object' ? payload : { ref: String(payload || '') }),
    iat: nowSec,
    exp: nowSec + Math.max(60, Math.round(Number(ttlSec) || 30 * 86400)),
  };
  const encodedPayload = Buffer.from(JSON.stringify(body), 'utf8').toString('base64url');
  const sig = crypto
    .createHmac('sha256', getReceiptSecret())
    .update(encodedPayload)
    .digest('base64url');
  return `${encodedPayload}.${sig}`;
}

/**
 * 核验防篡改回执票据，验证签名与有效期
 */
export function verifyReceiptToken(token) {
  if (!token || typeof token !== 'string') return { valid: false, reason: 'MISSING_TOKEN', payload: null };
  const dotIdx = token.indexOf('.');
  if (dotIdx <= 0 || dotIdx === token.length - 1) {
    return { valid: false, reason: 'MALFORMED_TOKEN', payload: null };
  }
  const encodedPayload = token.slice(0, dotIdx);
  const sig = token.slice(dotIdx + 1);
  const expectedSig = crypto
    .createHmac('sha256', getReceiptSecret())
    .update(encodedPayload)
    .digest('base64url');

  const sigBuf = Buffer.from(sig, 'utf8');
  const expectedBuf = Buffer.from(expectedSig, 'utf8');
  if (sigBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(sigBuf, expectedBuf)) {
    return { valid: false, reason: 'INVALID_SIGNATURE', payload: null };
  }

  try {
    const payload = JSON.parse(Buffer.from(encodedPayload, 'base64url').toString('utf8'));
    const nowSec = Math.floor(Date.now() / 1000);
    if (typeof payload.exp === 'number' && payload.exp < nowSec) {
      return { valid: false, reason: 'TOKEN_EXPIRED', payload: null };
    }
    return { valid: true, reason: 'OK', payload };
  } catch {
    return { valid: false, reason: 'INVALID_PAYLOAD', payload: null };
  }
}
