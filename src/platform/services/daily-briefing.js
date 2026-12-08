/**
 * 「老板每日 08:30 微信经营早报」服务
 *
 * 汇总维度：
 * 1. 昨日（过去 24h）高意向 AI 试摆次数、新增商机线索数；
 * 2. 当前未跟进线索明细（status='new'，含客户称呼、手机号、线索类型、等待时长）；
 * 3. 本周（近 7 天）试摆最火 Top 3 款式（含自有款与下游门店试摆源头款聚合）；
 * 4. 若为源头工厂/厂店一体：本周最活跃下游合作门店 Top 3（严格脱敏，只含试摆聚合数，绝不暴露门店顾客 PII）。
 *
 * 推送渠道：复用 notify.js 防 SSRF 校验，支持企业微信机器人 / Server酱 / 公网 HTTPS Webhook；
 * 未配置外部 Webhook 时生成本地早报并写入 briefing_dispatches 留痕，绝不阻塞业务。
 */

import { getDb, newId, safeJsonParse } from '../db/sqlite.js';
import { isSafeWebhookUrl } from './notify.js';

let briefingTimer = null;

function formatBeijingDate(date = new Date()) {
  const bj = new Date(date.getTime() + 8 * 3600 * 1000);
  return bj.toISOString().slice(0, 10);
}

function getBeijingHourMin(date = new Date()) {
  const bj = new Date(date.getTime() + 8 * 3600 * 1000);
  return { hour: bj.getUTCHours(), minute: bj.getUTCMinutes(), dateStr: bj.toISOString().slice(0, 10) };
}

export function buildDailyBriefing(tenantId, { now = new Date() } = {}) {
  const db = getDb();
  const tenant = db.prepare('SELECT * FROM tenants WHERE id = ?').get(tenantId);
  if (!tenant) throw new Error('未找到对应租户');

  const nowDate = now instanceof Date ? now : new Date(now);
  const since24h = new Date(nowDate.getTime() - 24 * 3600 * 1000).toISOString();
  const since7d = new Date(nowDate.getTime() - 7 * 86400 * 1000).toISOString();
  const briefingDate = formatBeijingDate(nowDate);

  const yesterdayTryonRow = db.prepare(`
    SELECT COUNT(*) AS cnt FROM tryon_jobs
    WHERE tenant_id = ? AND created_at >= ?
  `).get(tenantId, since24h);

  const yesterdayLeadsRow = db.prepare(`
    SELECT COUNT(*) AS cnt FROM leads_appointments
    WHERE tenant_id = ? AND created_at >= ?
  `).get(tenantId, since24h);

  const unfollowedRows = db.prepare(`
    SELECT id, lead_type, customer_name, customer_phone, assigned_user_id, created_at
    FROM leads_appointments
    WHERE tenant_id = ? AND status = 'new'
    ORDER BY created_at DESC
    LIMIT 10
  `).all(tenantId);

  const unfollowedTotalRow = db.prepare(`
    SELECT COUNT(*) AS cnt FROM leads_appointments
    WHERE tenant_id = ? AND status = 'new'
  `).get(tenantId);

  // 本周试摆最火 Top 3 款式（本展厅试摆 + 若为源头厂则含下游门店试摆源头款）
  const topProducts = db.prepare(`
    SELECT
      p.id AS productId,
      p.name AS productName,
      p.category_id AS categoryId,
      COUNT(tj.id) AS tryonCount
    FROM products p
    JOIN tryon_jobs tj
      ON (tj.source_product_id = p.id OR (tj.tenant_id = p.tenant_id AND tj.product_id = p.id))
    WHERE p.tenant_id = ? AND tj.created_at >= ?
    GROUP BY p.id
    ORDER BY tryonCount DESC, p.sort_order ASC
    LIMIT 3
  `).all(tenantId, since7d);

  // 若是工厂或厂店一体：统计本周最活跃下游合作门店 Top 3（严格脱敏聚合，不含任何顾客信息）
  let topDownstreamStores = [];
  if (tenant.tenant_type === 'factory' || tenant.tenant_type === 'hybrid') {
    topDownstreamStores = db.prepare(`
      SELECT
        t.id AS retailerTenantId,
        t.name AS retailerName,
        t.city AS city,
        COUNT(tj.id) AS tryonCount
      FROM tenant_supply_links s
      JOIN tenants t ON t.id = s.retailer_tenant_id
      LEFT JOIN tryon_jobs tj
        ON tj.tenant_id = s.retailer_tenant_id
       AND tj.created_at >= ?
       AND tj.source_product_id IN (SELECT id FROM products WHERE tenant_id = s.factory_tenant_id)
      WHERE s.factory_tenant_id = ? AND s.status = 'active'
      GROUP BY t.id
      ORDER BY tryonCount DESC, s.created_at DESC
      LIMIT 3
    `).all(since7d, tenantId);
  }

  const unfollowedLeads = unfollowedRows.map((r) => ({
    id: r.id,
    leadType: r.lead_type,
    customerName: r.customer_name || '展厅访客',
    customerPhone: r.customer_phone || '',
    inPublicPool: !r.assigned_user_id,
    waitMinutes: Math.max(0, Math.round((nowDate.getTime() - (Date.parse(r.created_at) || nowDate.getTime())) / 60000)),
    createdAt: r.created_at,
  }));

  const stats = {
    briefingDate,
    yesterdayTryonCount: Number(yesterdayTryonRow?.cnt || 0),
    yesterdayLeadCount: Number(yesterdayLeadsRow?.cnt || 0),
    unfollowedCount: Number(unfollowedTotalRow?.cnt || 0),
    unfollowedInPoolCount: unfollowedLeads.filter((l) => l.inPublicPool).length,
    topProducts: topProducts.map((p) => ({
      productId: p.productId,
      productName: p.productName,
      categoryId: p.categoryId,
      tryonCount: Number(p.tryonCount || 0),
    })),
    topDownstreamStores: topDownstreamStores.map((s) => ({
      retailerTenantId: s.retailerTenantId,
      retailerName: s.retailerName,
      city: s.city || '',
      tryonCount: Number(s.tryonCount || 0),
    })),
    unfollowedLeads,
  };

  const title = `🌅 [${tenant.name}] ${briefingDate} 08:30 经营早报`;
  const lines = [
    `### ${title}`,
    `- **昨日高意向 AI 试摆**：**${stats.yesterdayTryonCount}** 次 · **新增商机线索**：**${stats.yesterdayLeadCount}** 条`,
    `- **当前待跟进线索**：**${stats.unfollowedCount}** 条（其中公海待抢单 ${stats.unfollowedInPoolCount} 条）`,
  ];

  if (stats.unfollowedLeads.length > 0) {
    lines.push('**⏰ 优先跟进提醒（最新待联系）：**');
    stats.unfollowedLeads.slice(0, 5).forEach((l, idx) => {
      lines.push(`${idx + 1}. ${l.customerName}（${l.customerPhone || '试摆雷达'}）· ${l.inPublicPool ? '在公海待认领' : '已指派未联系'} · 已等 ${l.waitMinutes} 分钟`);
    });
  } else {
    lines.push('✅ 全部客户线索均已及时跟进，响应非常棒！');
  }

  if (stats.topProducts.length > 0) {
    lines.push('**🔥 本周试摆最火 Top 3 款式：**');
    stats.topProducts.forEach((p, idx) => {
      lines.push(`${idx + 1}. ${p.productName}（近 7 日试摆 ${p.tryonCount} 次）`);
    });
  } else {
    lines.push('💡 本周暂无试摆热度排行，建议把展厅链接发进老客户群或小红书引导试摆。');
  }

  if (stats.topDownstreamStores.length > 0) {
    lines.push('**🏬 本周最活跃下游合作门店 Top 3（脱敏聚合）：**');
    stats.topDownstreamStores.forEach((s, idx) => {
      lines.push(`${idx + 1}. ${s.retailerName}${s.city ? `（${s.city}）` : ''} · 试摆 ${s.tryonCount} 次`);
    });
  }

  return {
    tenantId,
    tenantName: tenant.name,
    briefingDate,
    scheduledTime: '08:30',
    title,
    markdown: lines.join('\n'),
    stats,
    generatedAt: nowDate.toISOString(),
  };
}

export async function dispatchDailyBriefing(tenantId, { force = false, now = new Date() } = {}) {
  const db = getDb();
  const tenant = db.prepare('SELECT * FROM tenants WHERE id = ?').get(tenantId);
  if (!tenant) throw new Error('未找到对应租户');

  const briefing = buildDailyBriefing(tenantId, { now });

  if (!force) {
    const existed = db.prepare(`
      SELECT id, channel, status, sent_at FROM briefing_dispatches
      WHERE tenant_id = ? AND briefing_date = ?
      ORDER BY sent_at DESC LIMIT 1
    `).get(tenantId, briefing.briefingDate);
    if (existed) {
      return {
        skippedDuplicate: true,
        dispatchId: existed.id,
        channel: existed.channel,
        status: existed.status,
        sentAt: existed.sent_at,
        briefing,
      };
    }
  }

  const notifyCfg = safeJsonParse(tenant.notify_config_json, {}) || {};
  let channel = 'local_preview';
  let deliveryStatus = 'sent';
  let deliveryError = '';

  const wecomUrl = String(notifyCfg.wecomWebhook || '').trim();
  const webhookUrl = String(notifyCfg.webhookUrl || '').trim();
  const serverChanKey = String(notifyCfg.serverChanKey || '').trim();

  if (wecomUrl && isSafeWebhookUrl(wecomUrl)) {
    channel = 'wecom_webhook';
    try {
      const r = await fetch(wecomUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ msgtype: 'markdown', markdown: { content: briefing.markdown } }),
        signal: AbortSignal.timeout(8000),
      });
      if (!r.ok) {
        deliveryStatus = 'failed';
        deliveryError = `企微 Webhook HTTP ${r.status}`;
      }
    } catch (err) {
      deliveryStatus = 'failed';
      deliveryError = err?.message || '企微推送超时';
    }
  } else if (serverChanKey && /^[A-Za-z0-9_-]{8,128}$/.test(serverChanKey)) {
    channel = 'serverchan';
    const base = (process.env.SERVERCHAN_API_BASE || 'https://sctapi.ftqq.com').replace(/\/+$/, '');
    try {
      const r = await fetch(`${base}/${encodeURIComponent(serverChanKey)}.send`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: briefing.title, desp: briefing.markdown }),
        signal: AbortSignal.timeout(8000),
      });
      if (!r.ok) {
        deliveryStatus = 'failed';
        deliveryError = `Server酱 HTTP ${r.status}`;
      }
    } catch (err) {
      deliveryStatus = 'failed';
      deliveryError = err?.message || 'Server酱推送超时';
    }
  } else if (webhookUrl && isSafeWebhookUrl(webhookUrl)) {
    channel = 'generic_webhook';
    try {
      const r = await fetch(webhookUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ event: 'daily_briefing', ...briefing }),
        signal: AbortSignal.timeout(8000),
      });
      if (!r.ok) {
        deliveryStatus = 'failed';
        deliveryError = `Webhook HTTP ${r.status}`;
      }
    } catch (err) {
      deliveryStatus = 'failed';
      deliveryError = err?.message || 'Webhook 推送超时';
    }
  }

  const dispatchId = newId('brief');
  const sentAt = new Date().toISOString();
  db.prepare(`
    INSERT INTO briefing_dispatches (id, tenant_id, briefing_date, channel, status, summary_json, sent_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(dispatchId, tenantId, briefing.briefingDate, channel, deliveryStatus, JSON.stringify(briefing.stats), sentAt);

  return {
    skippedDuplicate: false,
    dispatchId,
    channel,
    status: deliveryStatus,
    error: deliveryError || undefined,
    sentAt,
    briefing,
  };
}

export function listRecentBriefings(tenantId, limit = 10) {
  const db = getDb();
  const rows = db.prepare(`
    SELECT id, briefing_date, channel, status, summary_json, sent_at
    FROM briefing_dispatches
    WHERE tenant_id = ?
    ORDER BY sent_at DESC
    LIMIT ?
  `).all(tenantId, Math.min(30, Math.max(1, Number(limit) || 10)));

  return rows.map((r) => ({
    id: r.id,
    briefingDate: r.briefing_date,
    channel: r.channel,
    status: r.status,
    summary: safeJsonParse(r.summary_json, {}),
    sentAt: r.sent_at,
  }));
}

export function startDailyBriefingScheduler() {
  if (briefingTimer) return briefingTimer;
  briefingTimer = setInterval(async () => {
    try {
      const { hour, minute } = getBeijingHourMin(new Date());
      // 每日北京时间 08:30–08:34 触发一次（内部有 briefing_date 幂等去重）
      if (hour !== 8 || minute < 30 || minute > 34) return;
      const db = getDb();
      const tenants = db.prepare("SELECT id, notify_config_json FROM tenants WHERE status = 'active'").all();
      for (const t of tenants) {
        const cfg = safeJsonParse(t.notify_config_json, {}) || {};
        if (cfg.dailyBriefingEnabled === false) continue;
        await dispatchDailyBriefing(t.id, { force: false }).catch(() => {});
      }
    } catch {
      // ignore scheduler error
    }
  }, 60 * 1000);
  briefingTimer.unref?.();
  return briefingTimer;
}

export function stopDailyBriefingScheduler() {
  if (briefingTimer) {
    clearInterval(briefingTimer);
    briefingTimer = null;
  }
}

export default {
  buildDailyBriefing,
  dispatchDailyBriefing,
  listRecentBriefings,
  startDailyBriefingScheduler,
  stopDailyBriefingScheduler,
};
