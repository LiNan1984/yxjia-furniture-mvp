/**
 * 「10 分钟试摆线索公海回收 + 导购离职一键资产交接」防客户流失引擎
 *
 * 核心机制：
 * 1. 认领抢单（claimLead）：导购/老板认领公海线索，写入 assigned_user_id + claimed_at；
 * 2. 10 分钟未跟进自动回收（reclaimStaleLeads）：凡 status='new' 且已认领但超过 10 分钟仍未首次联系（first_contacted_at IS NULL）的线索，
 *    自动退回公海（assigned_user_id=NULL, reclaimed_count+=1），避免导购占坑不跟进白白丢单；
 * 3. 导购离职一键资产交接（handoverStaffAssets）：老板一键把离职导购名下全部未完结线索转交给继任者，
 *    原子吊销原导购所有 studio 会话并停用其成员权限（严禁停用租户最后一位 owner），全过程留痕至 staff_handover_logs。
 */

import { getDb, newId, withTransaction } from '../db/sqlite.js';

let poolTimer = null;

export function claimLead({ tenantId, leadId, userId, forceAssign = false } = {}) {
  const db = getDb();
  const now = new Date().toISOString();

  return withTransaction((tx) => {
    const lead = tx.prepare('SELECT * FROM leads_appointments WHERE id = ? AND tenant_id = ?').get(leadId, tenantId);
    if (!lead) {
      const err = new Error('未找到该客户线索');
      err.status = 404;
      throw err;
    }
    if (lead.status === 'won' || lead.status === 'lost') {
      const err = new Error('该线索已完结，无需再认领');
      err.status = 400;
      throw err;
    }
    if (lead.assigned_user_id && lead.assigned_user_id !== userId && !forceAssign) {
      const holder = tx.prepare('SELECT nickname, phone FROM users WHERE id = ?').get(lead.assigned_user_id);
      const err = new Error(`该线索已被「${holder?.nickname || holder?.phone || '同事'}」抢单跟进中`);
      err.status = 409;
      throw err;
    }

    const member = tx.prepare(`
      SELECT tm.role, u.nickname, u.phone
      FROM tenant_members tm
      JOIN users u ON u.id = tm.user_id
      WHERE tm.tenant_id = ? AND tm.user_id = ? AND tm.status = 'active'
    `).get(tenantId, userId);
    if (!member) {
      const err = new Error('目标负责人不是本店在职成员');
      err.status = 400;
      throw err;
    }

    tx.prepare(`
      UPDATE leads_appointments
      SET assigned_user_id = ?, claimed_at = ?, updated_at = ?
      WHERE id = ? AND tenant_id = ?
    `).run(userId, now, now, leadId, tenantId);

    return {
      leadId,
      assignedUserId: userId,
      assignedUserName: member.nickname || member.phone,
      claimedAt: now,
    };
  }, db);
}

/**
 * 扫描并回收超过 timeoutMinutes（默认 10 分钟）认领后仍未首次跟进的线索至公海池
 */
export function reclaimStaleLeads({
  tenantId = null,
  timeoutMinutes = 10,
  now = new Date(),
} = {}) {
  const db = getDb();
  const mins = Math.max(0, Number(timeoutMinutes) || 0);
  const nowDate = now instanceof Date ? now : new Date(now);
  const cutoffIso = new Date(nowDate.getTime() - mins * 60 * 1000).toISOString();
  const nowIso = nowDate.toISOString();

  return withTransaction((tx) => {
    const staleRows = tenantId
      ? tx.prepare(`
          SELECT id, tenant_id, assigned_user_id, claimed_at, note, reclaimed_count
          FROM leads_appointments
          WHERE tenant_id = ?
            AND status = 'new'
            AND assigned_user_id IS NOT NULL
            AND (first_contacted_at IS NULL OR first_contacted_at = '')
            AND claimed_at IS NOT NULL
            AND claimed_at <= ?
        `).all(tenantId, cutoffIso)
      : tx.prepare(`
          SELECT id, tenant_id, assigned_user_id, claimed_at, note, reclaimed_count
          FROM leads_appointments
          WHERE status = 'new'
            AND assigned_user_id IS NOT NULL
            AND (first_contacted_at IS NULL OR first_contacted_at = '')
            AND claimed_at IS NOT NULL
            AND claimed_at <= ?
          LIMIT 500
        `).all(cutoffIso);

    if (staleRows.length === 0) {
      return { reclaimedCount: 0, leadIds: [], timeoutMinutes: mins, checkedAt: nowIso };
    }

    const upd = tx.prepare(`
      UPDATE leads_appointments
      SET assigned_user_id = NULL,
          claimed_at = NULL,
          reclaimed_count = COALESCE(reclaimed_count, 0) + 1,
          note = ?,
          updated_at = ?
      WHERE id = ? AND tenant_id = ?
    `);

    const leadIds = [];
    for (const r of staleRows) {
      const tag = `[公海自动回收 ${nowIso.slice(11, 16)}] 超 ${mins} 分钟未跟进已回公海`;
      const nextNote = r.note ? `${r.note}；${tag}` : tag;
      upd.run(nextNote.slice(0, 500), nowIso, r.id, r.tenant_id);
      leadIds.push(r.id);
    }

    return {
      reclaimedCount: leadIds.length,
      leadIds,
      timeoutMinutes: mins,
      checkedAt: nowIso,
    };
  }, db);
}

export function listTenantStaff(tenantId) {
  const db = getDb();
  const rows = db.prepare(`
    SELECT
      tm.id AS memberId,
      tm.user_id AS userId,
      tm.role,
      tm.status,
      tm.created_at AS joinedAt,
      u.phone,
      u.nickname,
      (SELECT COUNT(*) FROM leads_appointments l
       WHERE l.tenant_id = tm.tenant_id AND l.assigned_user_id = tm.user_id
         AND l.status IN ('new', 'contacted', 'visited')) AS activeLeadCount,
      (SELECT COUNT(*) FROM leads_appointments l
       WHERE l.tenant_id = tm.tenant_id AND l.assigned_user_id = tm.user_id
         AND l.status = 'won') AS wonLeadCount
    FROM tenant_members tm
    JOIN users u ON u.id = tm.user_id
    WHERE tm.tenant_id = ? AND tm.role IN ('owner', 'operator', 'guide')
    ORDER BY CASE tm.status WHEN 'active' THEN 0 ELSE 1 END,
             CASE tm.role WHEN 'owner' THEN 0 WHEN 'operator' THEN 1 ELSE 2 END,
             tm.created_at ASC
  `).all(tenantId);

  return rows.map((r) => ({
    memberId: r.memberId,
    userId: r.userId,
    role: r.role,
    status: r.status,
    phone: r.phone,
    nickname: r.nickname || r.phone,
    activeLeadCount: Number(r.activeLeadCount || 0),
    wonLeadCount: Number(r.wonLeadCount || 0),
    joinedAt: r.joinedAt,
  }));
}

/**
 * 导购离职一键资产交接：
 * 1. 原子把 fromUserId 名下未完结线索全部交接给 toUserId；
 * 2. 强制吊销 fromUserId 在该租户的全部工作台登录会话；
 * 3. 可选停用 fromUserId 成员资格（严禁停用租户唯一 owner）；
 * 4. 写入 staff_handover_logs 不可变交接审计。
 */
export function handoverStaffAssets({
  tenantId,
  fromUserId,
  toUserId,
  actorUserId,
  deactivateSource = true,
  reason = '导购离职资产交接',
} = {}) {
  if (!fromUserId || !toUserId) {
    const err = new Error('请指定原导购与继任接收人');
    err.status = 400;
    throw err;
  }
  if (fromUserId === toUserId) {
    const err = new Error('继任接收人不能与原导购相同');
    err.status = 400;
    throw err;
  }

  const db = getDb();
  const now = new Date().toISOString();

  return withTransaction((tx) => {
    const fromMember = tx.prepare(`
      SELECT tm.*, u.nickname, u.phone
      FROM tenant_members tm
      JOIN users u ON u.id = tm.user_id
      WHERE tm.tenant_id = ? AND tm.user_id = ?
    `).get(tenantId, fromUserId);
    if (!fromMember) {
      const err = new Error('未找到该原成员记录');
      err.status = 404;
      throw err;
    }

    const toMember = tx.prepare(`
      SELECT tm.*, u.nickname, u.phone
      FROM tenant_members tm
      JOIN users u ON u.id = tm.user_id
      WHERE tm.tenant_id = ? AND tm.user_id = ? AND tm.status = 'active'
    `).get(tenantId, toUserId);
    if (!toMember) {
      const err = new Error('继任接收人必须为本店在职成员');
      err.status = 400;
      throw err;
    }

    if (deactivateSource && fromMember.role === 'owner') {
      const ownerCount = tx.prepare(`
        SELECT COUNT(*) AS cnt FROM tenant_members
        WHERE tenant_id = ? AND role = 'owner' AND status = 'active'
      `).get(tenantId);
      if (Number(ownerCount?.cnt || 0) <= 1) {
        const err = new Error('不能停用店铺唯一主理人（owner），可先转移线索但不停用账号');
        err.status = 400;
        throw err;
      }
    }

    const fromName = fromMember.nickname || fromMember.phone;
    const toName = toMember.nickname || toMember.phone;
    const tag = `[离职交接 ${now.slice(0, 10)}] 由 ${fromName} 移交至 ${toName}`;

    const activeLeads = tx.prepare(`
      SELECT id, note FROM leads_appointments
      WHERE tenant_id = ? AND assigned_user_id = ? AND status IN ('new', 'contacted', 'visited')
    `).all(tenantId, fromUserId);

    const updLead = tx.prepare(`
      UPDATE leads_appointments
      SET assigned_user_id = ?, claimed_at = ?, note = ?, updated_at = ?
      WHERE id = ? AND tenant_id = ?
    `);
    for (const l of activeLeads) {
      const nextNote = l.note ? `${l.note}；${tag}` : tag;
      updLead.run(toUserId, now, nextNote.slice(0, 500), now, l.id, tenantId);
    }

    // 吊销离职导购在本租户的所有工作台会话
    const delSess = tx.prepare(`
      DELETE FROM sessions
      WHERE user_id = ? AND tenant_id = ? AND scope = 'studio'
    `).run(fromUserId, tenantId);

    let deactivated = false;
    if (deactivateSource) {
      tx.prepare(`
        UPDATE tenant_members SET status = 'inactive'
        WHERE tenant_id = ? AND user_id = ?
      `).run(tenantId, fromUserId);
      deactivated = true;
    }

    const logId = newId('hnd');
    tx.prepare(`
      INSERT INTO staff_handover_logs (
        id, tenant_id, from_user_id, to_user_id, actor_user_id,
        transferred_leads, revoked_sessions, deactivated_source, reason, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      logId,
      tenantId,
      fromUserId,
      toUserId,
      actorUserId || null,
      activeLeads.length,
      Number(delSess.changes || 0),
      deactivated ? 1 : 0,
      String(reason || '导购离职资产交接').slice(0, 200),
      now
    );

    return {
      handoverId: logId,
      fromUserId,
      fromName,
      toUserId,
      toName,
      transferredLeads: activeLeads.length,
      revokedSessions: Number(delSess.changes || 0),
      deactivatedSource: deactivated,
      createdAt: now,
    };
  }, db);
}

export function listHandoverLogs(tenantId, limit = 20) {
  const db = getDb();
  const rows = db.prepare(`
    SELECT h.*, fu.nickname AS from_name, fu.phone AS from_phone,
           tu.nickname AS to_name, tu.phone AS to_phone
    FROM staff_handover_logs h
    LEFT JOIN users fu ON fu.id = h.from_user_id
    LEFT JOIN users tu ON tu.id = h.to_user_id
    WHERE h.tenant_id = ?
    ORDER BY h.created_at DESC
    LIMIT ?
  `).all(tenantId, Math.min(50, Math.max(1, Number(limit) || 20)));

  return rows.map((r) => ({
    id: r.id,
    fromName: r.from_name || r.from_phone || r.from_user_id,
    toName: r.to_name || r.to_phone || r.to_user_id,
    transferredLeads: Number(r.transferred_leads || 0),
    revokedSessions: Number(r.revoked_sessions || 0),
    deactivatedSource: Boolean(r.deactivated_source),
    reason: r.reason || '',
    createdAt: r.created_at,
  }));
}

export function startLeadPoolScheduler({ intervalMs = 2 * 60 * 1000 } = {}) {
  if (poolTimer) return poolTimer;
  poolTimer = setInterval(() => {
    try {
      const res = reclaimStaleLeads({ timeoutMinutes: 10 });
      if (res.reclaimedCount > 0 && process.env.NODE_ENV !== 'test') {
        console.info(`[lead-pool] 10 分钟超时公海自动回收：${res.reclaimedCount} 条线索已回归公海`);
      }
    } catch {
      // ignore scheduler error
    }
  }, Math.max(30_000, intervalMs));
  poolTimer.unref?.();
  return poolTimer;
}

export function stopLeadPoolScheduler() {
  if (poolTimer) {
    clearInterval(poolTimer);
    poolTimer = null;
  }
}

export default {
  claimLead,
  reclaimStaleLeads,
  listTenantStaff,
  handoverStaffAssets,
  listHandoverLogs,
  startLeadPoolScheduler,
  stopLeadPoolScheduler,
};
