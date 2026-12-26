/**
 * rbac.js — 声明式细粒度用户权限（RBAC）、C 端 4 级权益分层与不可变审计日志服务
 *
 * 设计原则：
 *   - 最小权限默认拒绝（deny-by-default）：未列入角色权限集合的操作一律 403；
 *   - B 端四角色明确分权：owner（老板）/ operator（店长运营）/ guide（导购）/ dealer（授权经销商）；
 *   - 平台运维两角色分权：ops_admin（超管读写）/ ops_auditor（只读合规审计员）；
 *   - 所有高危写操作统一调用 writeAuditLog 写入 audit_logs（手机号自动脱敏，可按 traceId 回溯）。
 */
import { getDb, newId } from '../db/sqlite.js';
import { maskPhone } from './logger.js';

export const ROLE_LABELS = Object.freeze({
  owner: '店铺主理人',
  operator: '运营管理员',
  guide: '导购顾问',
  dealer: '授权经销商',
  ops_admin: '平台超管',
  ops_auditor: '合规审计员',
  customer: '注册会员',
  guest: '匿名访客',
});

export const ALL_PERMISSIONS = Object.freeze([
  'dashboard.read',
  'products.read',
  'products.read_cost',
  'products.create',
  'products.update',
  'products.delete',
  'products.skus',
  'avatars.read',
  'avatars.generate',
  'avatars.update',
  'avatars.delete',
  'leads.read',
  'leads.claim',
  'leads.update',
  'leads.reclaim',
  'quotes.read',
  'quotes.create',
  'quotes.redeem',
  'briefing.read',
  'briefing.send',
  'staff.read',
  'staff.manage',
  'staff.handover',
  'settings.brand',
  'settings.security',
  'network.read',
  'network.invite',
  'network.claim',
  'network.listings_update',
  'network.links_manage',
  'voice.preview',
  'voice.apply',
  'roi.read',
  'audit.read',
  'b2b.catalog_read',
  'b2b.orders_read',
  'ops.read',
  'ops.write',
]);

export const ROLE_PERMISSIONS = Object.freeze({
  owner: new Set([
    'dashboard.read',
    'products.read', 'products.read_cost', 'products.create', 'products.update', 'products.delete', 'products.skus',
    'avatars.read', 'avatars.generate', 'avatars.update', 'avatars.delete',
    'leads.read', 'leads.claim', 'leads.update', 'leads.reclaim',
    'quotes.read', 'quotes.create', 'quotes.redeem',
    'briefing.read', 'briefing.send',
    'staff.read', 'staff.manage', 'staff.handover',
    'settings.brand', 'settings.security',
    'network.read', 'network.invite', 'network.claim', 'network.listings_update', 'network.links_manage',
    'voice.preview', 'voice.apply',
    'roi.read', 'audit.read',
  ]),
  operator: new Set([
    'dashboard.read',
    'products.read', 'products.read_cost', 'products.create', 'products.update', 'products.delete', 'products.skus',
    'avatars.read', 'avatars.generate', 'avatars.update', 'avatars.delete',
    'leads.read', 'leads.claim', 'leads.update', 'leads.reclaim',
    'quotes.read', 'quotes.create', 'quotes.redeem',
    'briefing.read', 'briefing.send',
    'staff.read',
    'settings.brand',
    'network.read', 'network.claim', 'network.listings_update', 'network.links_manage',
    'voice.preview', 'voice.apply',
    'roi.read', 'audit.read',
  ]),
  guide: new Set([
    'dashboard.read',
    'products.read',
    'avatars.read',
    'leads.read', 'leads.claim', 'leads.update',
    'quotes.read', 'quotes.create', 'quotes.redeem',
    'briefing.read',
    'staff.read',
    'network.read',
  ]),
  dealer: new Set([
    'b2b.catalog_read',
    'b2b.orders_read',
  ]),
  ops_admin: new Set(['ops.read', 'ops.write', 'audit.read']),
  ops_auditor: new Set(['ops.read', 'audit.read']),
  customer: new Set([]),
  guest: new Set([]),
});

export function hasPermission(role, permission) {
  const key = String(role || '').trim();
  if (!Object.prototype.hasOwnProperty.call(ROLE_PERMISSIONS, key)) return false;
  const perms = ROLE_PERMISSIONS[key];
  if (!perms || typeof perms.has !== 'function') return false;
  return perms.has(permission);
}

export function getPermissionMap(role) {
  const out = {};
  for (const p of ALL_PERMISSIONS) {
    out[p] = hasPermission(role, p);
  }
  return out;
}

export function listRoleMatrix() {
  return ['owner', 'operator', 'guide', 'dealer', 'ops_admin', 'ops_auditor'].map((role) => ({
    role,
    label: ROLE_LABELS[role] || role,
    permissions: Array.from(ROLE_PERMISSIONS[role] || []),
  }));
}

/** C 端 4 级权益与可见性分层（供 /bootstrap 与前端权益徽章使用） */
export function resolveConsumerTier({ customerSession = null, leadUnlocked = false, passcodeUnlocked = false } = {}) {
  const loggedIn = Boolean(customerSession && customerSession.userId);
  if (passcodeUnlocked) {
    return {
      tier: 'L3_VIP_PASSCODE',
      level: 3,
      label: '私密新品馆 VIP',
      capabilities: {
        canViewPublicCatalog: true,
        canViewUnlockedPrice: true,
        canViewPrivateShowroom: true,
        canSyncProfileCloud: loggedIn,
        canCreateQuote: true,
      },
    };
  }
  if (leadUnlocked) {
    return {
      tier: 'L2_LEAD_UNLOCKED',
      level: 2,
      label: '留资解锁客户',
      capabilities: {
        canViewPublicCatalog: true,
        canViewUnlockedPrice: true,
        canViewPrivateShowroom: false,
        canSyncProfileCloud: loggedIn,
        canCreateQuote: true,
      },
    };
  }
  if (loggedIn) {
    return {
      tier: 'L1_MEMBER',
      level: 1,
      label: '已登录会员',
      capabilities: {
        canViewPublicCatalog: true,
        canViewUnlockedPrice: false,
        canViewPrivateShowroom: false,
        canSyncProfileCloud: true,
        canCreateQuote: true,
      },
    };
  }
  return {
    tier: 'L0_GUEST',
    level: 0,
    label: '匿名访客',
    capabilities: {
      canViewPublicCatalog: true,
      canViewUnlockedPrice: false,
      canViewPrivateShowroom: false,
      canSyncProfileCloud: false,
      canCreateQuote: true,
    },
  };
}

/** 写入不可变 RBAC 审计日志（绝不抛出异常阻断主流程） */
export function writeAuditLog({
  tenantId = null,
  actorUserId = '',
  actorPhone = '',
  actorRole = '',
  action,
  targetType = '',
  targetId = '',
  diff = {},
  traceId = '',
  ip = '',
} = {}) {
  if (!action) return null;
  try {
    const db = getDb();
    const id = newId('aud');
    const now = new Date().toISOString();
    const masked = actorPhone ? maskPhone(actorPhone) : '';
    let safeDiff = '{}';
    try {
      safeDiff = JSON.stringify(diff || {}).slice(0, 4000);
    } catch {
      safeDiff = '{}';
    }
    db.prepare(`
      INSERT INTO audit_logs (
        id, tenant_id, actor_user_id, actor_phone_masked, actor_role,
        action, target_type, target_id, diff_json, trace_id, ip, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id,
      tenantId || null,
      String(actorUserId || ''),
      masked,
      String(actorRole || ''),
      String(action).slice(0, 80),
      String(targetType || '').slice(0, 48),
      String(targetId || '').slice(0, 80),
      safeDiff,
      String(traceId || '').slice(0, 64),
      String(ip || '').slice(0, 64),
      now
    );
    return id;
  } catch {
    return null;
  }
}

export function queryAuditLogs({ tenantId = null, action = '', actorRole = '', limit = 50, offset = 0 } = {}) {
  const db = getDb();
  const safeLimit = Math.min(200, Math.max(1, parseInt(limit, 10) || 50));
  const safeOffset = Math.max(0, parseInt(offset, 10) || 0);
  const where = [];
  const params = [];
  if (tenantId) {
    where.push('tenant_id = ?');
    params.push(tenantId);
  }
  if (action) {
    where.push('action LIKE ?');
    params.push(`%${String(action).trim()}%`);
  }
  if (actorRole) {
    where.push('actor_role = ?');
    params.push(String(actorRole).trim());
  }
  const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const rows = db.prepare(`
    SELECT * FROM audit_logs
    ${clause}
    ORDER BY created_at DESC, rowid DESC
    LIMIT ? OFFSET ?
  `).all(...params, safeLimit, safeOffset);

  const totalRow = db.prepare(`SELECT COUNT(*) AS cnt FROM audit_logs ${clause}`).get(...params);

  return {
    logs: rows.map((r) => {
      let diff = {};
      try { diff = JSON.parse(r.diff_json || '{}'); } catch { diff = {}; }
      return {
        id: r.id,
        tenantId: r.tenant_id || null,
        actorUserId: r.actor_user_id || '',
        actorPhoneMasked: r.actor_phone_masked || '',
        actorRole: r.actor_role || '',
        action: r.action,
        targetType: r.target_type || '',
        targetId: r.target_id || '',
        diff,
        traceId: r.trace_id || '',
        ip: r.ip || '',
        createdAt: r.created_at,
      };
    }),
    total: Number(totalRow?.cnt) || 0,
    limit: safeLimit,
    offset: safeOffset,
  };
}

export default {
  ROLE_LABELS,
  ALL_PERMISSIONS,
  ROLE_PERMISSIONS,
  hasPermission,
  getPermissionMap,
  listRoleMatrix,
  resolveConsumerTier,
  writeAuditLog,
  queryAuditLogs,
};
