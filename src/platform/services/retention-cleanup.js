/**
 * 《个人信息保护法》房间照 90 天留存清理 + C 端「一键删除我的房间照」物理清理服务
 *
 * 安全红线：
 * 1. 仅物理删除 {uploadsDir}/tenants/{tenantId}/... 下的私有客户文件，严禁删除 src/images 或 public/images 公开样板图！
 * 2. 严格路径规范化 + realpath 越狱校验，绝不发生目录穿越误删。
 * 3. 删除房间记录后，同步脱敏关联 tryon_jobs.room_url，防止前端继续加载残留链接。
 */

import fs from 'node:fs';
import path from 'node:path';
import { getDb, withTransaction, ROOT_DIR } from '../db/sqlite.js';

let retentionTimer = null;

function isSafeSegment(s) {
  return typeof s === 'string' && /^[a-zA-Z0-9_-]{1,80}$/.test(s);
}

function isInsideDir(targetPath, baseDir) {
  const rel = path.relative(path.resolve(baseDir), path.resolve(targetPath));
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

/**
 * 安全物理删除租户私有上传文件（绝不触碰公开样板图 /images/*）
 */
export function safeDeleteTenantUploadFile(imageUrl, tenantId, uploadsDir = '') {
  if (!imageUrl || typeof imageUrl !== 'string' || !isSafeSegment(tenantId)) return false;
  const cleaned = imageUrl.trim().split('?')[0].split('#')[0];
  if (!cleaned.startsWith(`/uploads/tenants/${tenantId}/`)) {
    return false;
  }

  const effectiveUploadsDir = uploadsDir ? path.resolve(uploadsDir) : path.resolve(ROOT_DIR, 'uploads');
  const tenantBaseDir = path.resolve(effectiveUploadsDir, 'tenants', tenantId);
  const relParts = cleaned.replace(/^\/uploads\/tenants\/[^/]+\//, '').split('/').filter(Boolean);
  if (relParts.length === 0 || relParts.some((p) => p === '..' || p === '.')) return false;

  const candidate = path.resolve(tenantBaseDir, ...relParts);
  if (!isInsideDir(candidate, tenantBaseDir)) return false;
  if (!fs.existsSync(candidate)) return false;

  try {
    const stat = fs.lstatSync(candidate);
    if (!stat.isFile()) return false;
    const realTarget = fs.realpathSync(candidate);
    const realBase = fs.realpathSync(tenantBaseDir);
    if (!isInsideDir(realTarget, realBase)) return false;
    fs.unlinkSync(realTarget);
    return true;
  } catch {
    return false;
  }
}

/**
 * 定时物理清理已超过留存期（默认 90 天，由 rooms.expires_at 控制）的客厅原图
 * + 端云协同增量表（inference_tasks / edge_telemetry_events / artifact_manifests）
 *   按 created_at > retentionDays 自动清理（与既有 rooms 同一 90 天策略，引用 SPEC §6.3）。
 */
export function cleanupExpiredRooms({
  uploadsDir = '',
  now = new Date(),
  defaultRetentionDays = 90,
  dryRun = false,
} = {}) {
  const db = getDb();
  const nowDate = now instanceof Date ? now : new Date(now);
  const nowIso = nowDate.toISOString();
  const cutoffIso = new Date(nowDate.getTime() - defaultRetentionDays * 86400 * 1000).toISOString();

  const expiredRows = db.prepare(`
    SELECT id, tenant_id, image_url, expires_at, created_at
    FROM rooms
    WHERE (expires_at IS NOT NULL AND expires_at != '' AND expires_at <= ?)
       OR ((expires_at IS NULL OR expires_at = '') AND created_at <= ?)
    ORDER BY created_at ASC
    LIMIT 1000
  `).all(nowIso, cutoffIso);

  let deletedFiles = 0;
  let skippedStatic = 0;
  let deletedRows = 0;

  if (!dryRun && expiredRows.length > 0) {
    for (const row of expiredRows) {
      if (row.image_url && row.image_url.startsWith(`/uploads/tenants/${row.tenant_id}/`)) {
        if (safeDeleteTenantUploadFile(row.image_url, row.tenant_id, uploadsDir)) {
          deletedFiles += 1;
        }
      } else {
        skippedStatic += 1;
      }
    }

    withTransaction((tx) => {
      const delRoom = tx.prepare('DELETE FROM rooms WHERE id = ? AND tenant_id = ?');
      const scrubTryon = tx.prepare(`
        UPDATE tryon_jobs
        SET room_url = '', room_id = NULL
        WHERE tenant_id = ? AND (room_id = ? OR (room_url != '' AND room_url = ?))
      `);
      for (const row of expiredRows) {
        scrubTryon.run(row.tenant_id, row.id, row.image_url || '');
        const r = delRoom.run(row.id, row.tenant_id);
        deletedRows += Number(r.changes || 0);
      }
    }, db);
  }

  // 端云协同增量表 90 天留存清理（引用 SPEC §6.3 本地 Artifact 默认保留 30 天 + 端侧失败降级 90 天策略）
  let edgeDeletedRows = 0;
  let edgeScanned = 0;
  try {
    const edgeCutoff = new Date(nowDate.getTime() - Math.max(30, defaultRetentionDays) * 86400 * 1000).toISOString();
    const edgeTaskRows = db.prepare(`
      SELECT id, tenant_id FROM inference_tasks
      WHERE (created_at IS NOT NULL AND created_at <= ?)
      ORDER BY created_at ASC LIMIT 1000
    `).all(edgeCutoff);
    edgeScanned = edgeTaskRows.length;
    const edgeEventRows = db.prepare(`
      SELECT id, tenant_id FROM edge_telemetry_events
      WHERE (created_at IS NOT NULL AND created_at <= ?)
      ORDER BY created_at ASC LIMIT 1000
    `).all(edgeCutoff);
    const edgeArtifactRows = db.prepare(`
      SELECT id, tenant_id FROM artifact_manifests
      WHERE (expires_at IS NOT NULL AND expires_at != '' AND expires_at <= ?)
         OR ((expires_at IS NULL OR expires_at = '') AND created_at <= ?)
      ORDER BY created_at ASC LIMIT 1000
    `).all(edgeCutoff, edgeCutoff);

    if (!dryRun) {
      withTransaction((tx) => {
        const delTask = tx.prepare('DELETE FROM inference_tasks WHERE id = ? AND tenant_id = ?');
        for (const row of edgeTaskRows) {
          const r = delTask.run(row.id, row.tenant_id);
          edgeDeletedRows += Number(r.changes || 0);
        }
        const delEvt = tx.prepare('DELETE FROM edge_telemetry_events WHERE id = ? AND tenant_id = ?');
        for (const row of edgeEventRows) {
          const r = delEvt.run(row.id, row.tenant_id);
          edgeDeletedRows += Number(r.changes || 0);
        }
        const delArt = tx.prepare('DELETE FROM artifact_manifests WHERE id = ? AND tenant_id = ?');
        for (const row of edgeArtifactRows) {
          const r = delArt.run(row.id, row.tenant_id);
          edgeDeletedRows += Number(r.changes || 0);
        }
      }, db);
    }
  } catch (err) {
    console.warn(`[compliance] edge tables cleanup warning: ${err.message}`);
  }

  return {
    scanned: expiredRows.length,
    deletedRows,
    deletedFiles,
    skippedStatic,
    edgeDeletedRows,
    edgeScanned,
    dryRun: Boolean(dryRun),
    cleanedAt: nowIso,
  };
}

/**
 * C 端「一键删除我的房间照」：严格按租户 + 本人 userId/anonId 物理删除个人客厅照并脱敏历史试摆引用
 */
export function deleteCustomerRooms({
  tenantId,
  userId = null,
  anonId = '',
  uploadsDir = '',
} = {}) {
  if (!isSafeSegment(tenantId)) {
    throw new Error('无效的租户标识');
  }
  const cleanAnon = String(anonId || '').trim();
  if (!userId && !cleanAnon) {
    throw new Error('缺少访客身份标识，无法定位个人房间照');
  }

  const db = getDb();
  const conds = ['tenant_id = ?'];
  const params = [tenantId];

  if (userId && cleanAnon) {
    conds.push('(user_id = ? OR anon_id = ?)');
    params.push(userId, cleanAnon);
  } else if (userId) {
    conds.push('user_id = ?');
    params.push(userId);
  } else {
    conds.push('anon_id = ?');
    params.push(cleanAnon);
  }

  const rows = db.prepare(`
    SELECT id, tenant_id, image_url
    FROM rooms
    WHERE ${conds.join(' AND ')}
  `).all(...params);

  let deletedFiles = 0;
  for (const row of rows) {
    if (row.image_url && row.image_url.startsWith(`/uploads/tenants/${tenantId}/`)) {
      if (safeDeleteTenantUploadFile(row.image_url, tenantId, uploadsDir)) {
        deletedFiles += 1;
      }
    }
  }

  let deletedRows = 0;
  withTransaction((tx) => {
    const delRoom = tx.prepare('DELETE FROM rooms WHERE id = ? AND tenant_id = ?');
    const scrubTryon = tx.prepare(`
      UPDATE tryon_jobs
      SET room_url = '', room_id = NULL
      WHERE tenant_id = ? AND (room_id = ? OR (room_url != '' AND room_url = ?))
    `);
    for (const row of rows) {
      scrubTryon.run(tenantId, row.id, row.image_url || '');
      const r = delRoom.run(row.id, tenantId);
      deletedRows += Number(r.changes || 0);
    }
  }, db);

  return {
    deletedRooms: deletedRows,
    deletedFiles,
    cleanedAt: new Date().toISOString(),
  };
}

export function startRetentionScheduler({ uploadsDir = '', intervalMs = 6 * 60 * 60 * 1000 } = {}) {
  if (retentionTimer) return retentionTimer;
  const runSafe = () => {
    try {
      const res = cleanupExpiredRooms({ uploadsDir });
      if (res.deletedRows > 0 && process.env.NODE_ENV !== 'test') {
        console.info(`[compliance] 90 天过期房间照定时清理完成：rows=${res.deletedRows}, files=${res.deletedFiles}`);
      }
    } catch (err) {
      console.warn(`[compliance] retention cleanup warning: ${err.message}`);
    }
  };
  retentionTimer = setInterval(runSafe, Math.max(60_000, intervalMs));
  retentionTimer.unref?.();
  return retentionTimer;
}

export function stopRetentionScheduler() {
  if (retentionTimer) {
    clearInterval(retentionTimer);
    retentionTimer = null;
  }
}

export default {
  safeDeleteTenantUploadFile,
  cleanupExpiredRooms,
  deleteCustomerRooms,
  startRetentionScheduler,
  stopRetentionScheduler,
};
