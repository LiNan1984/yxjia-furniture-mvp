/**
 * 租户级实时商机雷达通知服务
 *
 * 能力：
 * - 将试摆雷达、到店预约、材质小样申领、视频看车间、防呆确认单与下单意向统一写入 leads_appointments
 * - 按租户 notify_config_json 异步推送至 Server酱 / 企业微信群机器人 / 通用 Webhook
 * - 无配置密钥时安全静默记录结构化日志，绝不阻塞主业务请求、绝不抛出未捕获异常
 */

import net from 'node:net';
import { getDb, newId, safeJsonParse } from '../db/sqlite.js';

const DEFAULT_SERVERCHAN_BASE = process.env.SERVERCHAN_API_BASE || 'https://sctapi.ftqq.com';

function isPrivateIpv4(ip) {
  const parts = ip.split('.').map((n) => Number(n));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b] = parts;
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 127) return true; // 127.0.0.0/8
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local & cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
  if (a === 198 && (b === 18 || b === 19)) return true; // benchmark reserved
  if (a >= 224) return true; // multicast / reserved / broadcast
  return false;
}

function isPrivateIpv6(rawHost) {
  const host = String(rawHost || '').toLowerCase();
  // 含 IPv4 尾段（如 ::ffff:127.0.0.1 或 ::127.0.0.1）
  const v4TailMatch = host.match(/(\d{1,3}(?:\.\d{1,3}){3})$/);
  if (v4TailMatch && isPrivateIpv4(v4TailMatch[1])) {
    return true;
  }
  // 展开省略的 :: 到 8 组 16-bit hex，彻底拦截 ::1、0:0:...:1、::ffff:7f00:1、fc00::/7、fe80::/10 等
  if (host.includes(':')) {
    const clean = host.replace(/%.*$/, ''); // strip zone id
    if (clean === '::' || clean === '::1') return true;
    const halves = clean.split('::');
    if (halves.length > 2) return true;
    const left = halves[0] ? halves[0].split(':').filter(Boolean) : [];
    const right = halves[1] ? halves[1].split(':').filter(Boolean) : [];
    const missing = 8 - (left.length + right.length);
    if (missing < 0) return true;
    const full = [...left, ...Array(halves.length === 2 ? missing : 0).fill('0'), ...right];
    if (full.length === 8 && full.every((g) => /^[0-9a-f]{1,4}$/.test(g))) {
      const nums = full.map((g) => parseInt(g, 16));
      const allZeroFirst7 = nums.slice(0, 7).every((n) => n === 0);
      if (allZeroFirst7 && (nums[7] === 0 || nums[7] === 1)) return true; // :: or ::1
      // IPv4-mapped ::ffff:a.b.c.d (hex form ::ffff:7f00:1)
      if (nums.slice(0, 5).every((n) => n === 0) && (nums[5] === 0xffff || nums[5] === 0)) {
        const mappedV4 = `${(nums[6] >> 8) & 0xff}.${nums[6] & 0xff}.${(nums[7] >> 8) & 0xff}.${nums[7] & 0xff}`;
        if (isPrivateIpv4(mappedV4)) return true;
      }
      if ((nums[0] & 0xfe00) === 0xfc00) return true; // fc00::/7 ULA
      if ((nums[0] & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
      if ((nums[0] & 0xff00) === 0xff00) return true; // ff00::/8 multicast
      if (nums[0] === 0x2001 && nums[1] === 0x0db8) return true; // documentation
    } else {
      return true;
    }
  }
  return false;
}

/**
 * 校验租户 Webhook / 外部通知地址是否安全（防 SSRF）：
 * 仅允许公网 https://，严禁 localhost、环回、私网 IPv4/IPv6 与云元数据地址。
 */
export function isSafeWebhookUrl(urlStr) {
  if (typeof urlStr !== 'string') return false;
  const trimmed = urlStr.trim();
  if (!trimmed || trimmed.length > 2048 || /[\s\r\n\0]/.test(trimmed)) return false;

  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return false;
  }

  if (parsed.protocol !== 'https:') return false;
  if (parsed.username || parsed.password) return false;

  const rawHost = String(parsed.hostname || '').toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  if (!rawHost) return false;

  if (
    rawHost === 'localhost'
    || rawHost.endsWith('.localhost')
    || rawHost.endsWith('.local')
    || rawHost.endsWith('.internal')
    || rawHost.endsWith('.localdomain')
    || rawHost.endsWith('.lan')
    || rawHost.endsWith('.home.arpa')
  ) {
    return false;
  }

  const ipVersion = net.isIP(rawHost);
  if (ipVersion === 4) {
    return !isPrivateIpv4(rawHost);
  }
  if (ipVersion === 6) {
    return !isPrivateIpv6(rawHost);
  }

  // 非 IP 主机名必须包含点号（排除单标签内网服务名如 http://redis / metadata）
  if (!rawHost.includes('.')) return false;
  if (!/^[a-z0-9.-]+$/.test(rawHost)) return false;

  return true;
}

const LEAD_TYPE_LABELS = {
  appointment: '到店看货预约',
  swatch_sample: '实物皮布/木色小样申领',
  live_walk: '视频看车间实物预约',
  spec_confirm: '非标选配防呆确认单',
  order_intent: '高意向订购单',
  tryon_radar: '客户客厅 AI 试摆雷达',
};

function maskPhoneSafe(phone) {
  const s = String(phone || '').trim();
  if (s.length === 11) return `${s.slice(0, 3)}****${s.slice(7)}`;
  return s || '未留号访客';
}

export function formatLeadNotification({ tenantName, leadType, customerName, customerPhone, address, visitDate, visitSlot, intentItems = [], payload = {}, chatSummary = '', note = '' }) {
  const typeLabel = LEAD_TYPE_LABELS[leadType] || '新商机动态';
  const itemNames = (Array.isArray(intentItems) ? intentItems : [])
    .map((it) => (typeof it === 'string' ? it : (it.name || it.productName || it.productId)))
    .filter(Boolean);

  const title = `[${tenantName || '展厅'}] ${typeLabel}`.slice(0, 32);
  const lines = [
    `**事件类型**：${typeLabel}`,
    `**客户称呼**：${customerName || '展厅访客'}　**电话**：${customerPhone || '未留电话（试摆雷达）'}`,
    itemNames.length ? `**意向款式**：${itemNames.join('、')}` : null,
    visitDate ? `**预约时间**：${visitDate} ${visitSlot || ''}`.trim() : null,
    address ? `**地址/城市**：${address}` : null,
    payload?.resultImageUrl ? `**试摆效果图**：${payload.resultImageUrl}` : null,
    payload?.chaiseGuardText ? `**规格防呆**：${payload.chaiseGuardText}` : null,
    chatSummary ? `**AI 提炼需求**：${chatSummary}` : null,
    note ? `**备注**：${note}` : null,
    `**触发时间**：${new Date().toLocaleString('zh-CN', { hour12: false })}`,
  ].filter(Boolean);

  return {
    title,
    markdown: lines.join('\n\n'),
  };
}

async function sendToServerChan(sendKey, { title, markdown }) {
  const url = `${DEFAULT_SERVERCHAN_BASE}/${encodeURIComponent(sendKey)}.send`;
  const resp = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ title, desp: markdown }).toString(),
    signal: AbortSignal.timeout(8000),
  });
  const body = await resp.json().catch(() => null);
  return { ok: resp.ok && body?.code === 0, status: resp.status, channel: 'serverchan' };
}

async function sendToWecomWebhook(webhookUrl, { title, markdown }) {
  if (!isSafeWebhookUrl(webhookUrl)) {
    return { ok: false, status: 0, channel: 'wecom', error: 'UNSAFE_WEBHOOK_URL' };
  }
  const resp = await fetch(webhookUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      msgtype: 'markdown',
      markdown: { content: `### ${title}\n${markdown}` },
    }),
    redirect: 'error',
    signal: AbortSignal.timeout(8000),
  });
  const body = await resp.json().catch(() => null);
  return { ok: resp.ok && (body?.errcode === 0 || body?.errcode === undefined), status: resp.status, channel: 'wecom' };
}

async function sendToGenericWebhook(webhookUrl, envelope) {
  if (!isSafeWebhookUrl(webhookUrl)) {
    return { ok: false, status: 0, channel: 'webhook', error: 'UNSAFE_WEBHOOK_URL' };
  }
  const resp = await fetch(webhookUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(envelope),
    redirect: 'error',
    signal: AbortSignal.timeout(8000),
  });
  return { ok: resp.ok, status: resp.status, channel: 'webhook' };
}

/**
 * 按租户配置异步推送通知（不阻塞调用方，异常全部安全捕获）
 */
export function dispatchTenantNotification(tenantId, { title, markdown, eventType = 'radar', payload = {} } = {}) {
  const db = getDb();
  const tenant = db.prepare('SELECT id, slug, name, notify_config_json FROM tenants WHERE id = ?').get(tenantId);
  if (!tenant) {
    return { ok: false, skipped: true, reason: 'TENANT_NOT_FOUND', channels: [] };
  }

  const cfg = safeJsonParse(tenant.notify_config_json, {}) || {};
  const isTryon = eventType === 'tryon_radar';
  if (isTryon && cfg.radarOnTryon === false) {
    return { ok: true, skipped: true, reason: 'TRYON_RADAR_DISABLED', channels: [] };
  }

  // 兼容银杏默认环境变量 SERVERCHAN_SENDKEY（仅在租户未单独配置且非关闭状态时生效）
  const effectiveServerChanKey = cfg.serverchanSendKey
    || (tenant.slug === 'yinxing' && process.env.ORDER_PUSH !== '0' ? (process.env.SERVERCHAN_SENDKEY || '') : '');
  const wecomUrl = cfg.wecomWebhookUrl || '';
  const genericUrl = cfg.webhookUrl || '';

  const channels = [];
  const tasks = [];

  if (effectiveServerChanKey) {
    channels.push('serverchan');
    tasks.push(sendToServerChan(effectiveServerChanKey, { title, markdown }).catch((err) => ({ ok: false, channel: 'serverchan', error: err.message })));
  }
  if (wecomUrl) {
    if (isSafeWebhookUrl(wecomUrl)) {
      channels.push('wecom');
      tasks.push(sendToWecomWebhook(wecomUrl, { title, markdown }).catch((err) => ({ ok: false, channel: 'wecom', error: err.message })));
    } else {
      console.warn(`[platform.notify] tenant=${tenant.slug} blocked unsafe wecomWebhookUrl`);
    }
  }
  if (genericUrl) {
    if (isSafeWebhookUrl(genericUrl)) {
      channels.push('webhook');
      tasks.push(sendToGenericWebhook(genericUrl, { tenantId, tenantSlug: tenant.slug, eventType, title, markdown, payload }).catch((err) => ({ ok: false, channel: 'webhook', error: err.message })));
    } else {
      console.warn(`[platform.notify] tenant=${tenant.slug} blocked unsafe webhookUrl`);
    }
  }

  if (tasks.length === 0) {
    console.info(JSON.stringify({
      scope: 'platform.notify',
      mode: 'silent_log',
      tenantId,
      tenantSlug: tenant.slug,
      eventType,
      title,
      customerPhone: maskPhoneSafe(payload?.customerPhone),
      ts: new Date().toISOString(),
    }));
    return { ok: true, skipped: true, channels: [], mode: 'silent_log' };
  }

  // Fire-and-forget 异步推送，绝不阻塞主请求
  Promise.allSettled(tasks).then((results) => {
    const failed = results
      .map((r) => (r.status === 'fulfilled' ? r.value : { ok: false, error: r.reason?.message }))
      .filter((r) => !r.ok);
    if (failed.length > 0) {
      console.warn(`[platform.notify] tenant=${tenant.slug} partial delivery warning:`, JSON.stringify(failed));
    }
  });

  return { ok: true, skipped: false, channels, mode: 'async_dispatched' };
}

/**
 * 写入线索/试摆雷达记录并异步推送给商家
 */
export function emitRadarEvent({
  tenantId,
  leadType = 'tryon_radar',
  customerUserId = null,
  anonId = null,
  customerName = '',
  customerPhone = '',
  address = '',
  visitDate = '',
  visitSlot = '',
  intentItems = [],
  payload = {},
  chatSummary = '',
  sourceChannel = 'h5',
  note = '',
  persistLead = true,
} = {}) {
  if (!tenantId) {
    return { ok: false, error: 'MISSING_TENANT_ID' };
  }

  const validTypes = ['appointment', 'swatch_sample', 'live_walk', 'spec_confirm', 'order_intent', 'tryon_radar'];
  const normalizedType = validTypes.includes(leadType) ? leadType : 'tryon_radar';
  const db = getDb();
  const tenant = db.prepare('SELECT id, slug, name FROM tenants WHERE id = ?').get(tenantId);
  if (!tenant) {
    return { ok: false, error: 'TENANT_NOT_FOUND' };
  }

  let leadId = null;
  const now = new Date().toISOString();

  if (persistLead) {
    leadId = newId('lead');
    db.prepare(`
      INSERT INTO leads_appointments (
        id, tenant_id, lead_type, customer_user_id, anon_id,
        customer_name, customer_phone, address, visit_date, visit_slot,
        intent_items_json, payload_json, chat_summary, source_channel,
        status, note, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'new', ?, ?, ?)
    `).run(
      leadId,
      tenantId,
      normalizedType,
      customerUserId || null,
      anonId || null,
      String(customerName || ''),
      String(customerPhone || ''),
      String(address || ''),
      String(visitDate || ''),
      String(visitSlot || ''),
      JSON.stringify(Array.isArray(intentItems) ? intentItems : []),
      JSON.stringify(payload && typeof payload === 'object' ? payload : {}),
      String(chatSummary || ''),
      String(sourceChannel || 'h5'),
      String(note || ''),
      now,
      now
    );
  }

  const formatted = formatLeadNotification({
    tenantName: tenant.name,
    leadType: normalizedType,
    customerName,
    customerPhone,
    address,
    visitDate,
    visitSlot,
    intentItems,
    payload,
    chatSummary,
    note,
  });

  const dispatch = dispatchTenantNotification(tenantId, {
    title: formatted.title,
    markdown: formatted.markdown,
    eventType: normalizedType,
    payload: { ...payload, leadId, customerPhone },
  });

  return {
    ok: true,
    leadId,
    leadType: normalizedType,
    dispatch,
  };
}
