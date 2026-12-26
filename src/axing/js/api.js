// 阿杏 / 多租户白标展厅前端 API 封装：
// - /axing 路径保持 100% 既有 /api/* 请求与 ax-anon-id 兼容
// - /s/:slug 路径自动切换 /api/t/:slug/* 与 tenant:<slug>:anon-id 隔离
// 统一 {success,data} / {success,error} 解析，失败抛 ApiError。

export class ApiError extends Error {
  constructor(message, status, code = '') {
    super(message || '网络开小差了，请再试一次');
    this.name = 'ApiError';
    this.status = status || 0;
    this.code = code || '';
  }
}

export function getTenantContext() {
  const pathname = (typeof window !== 'undefined' && window.location && window.location.pathname) || '';
  const search = (typeof window !== 'undefined' && window.location && window.location.search) || '';
  const match = pathname.match(/^\/s\/([a-zA-Z0-9_-]+)(?:\/|$)/);
  const params = new URLSearchParams(search);
  const tenantSlug = match ? match[1] : null;
  return {
    isMultiTenant: Boolean(tenantSlug),
    tenantSlug,
    avatarId: (params.get('avatar') || '').trim(),
    shareToken: (params.get('share') || params.get('scene') || '').trim(),
  };
}

function apiPrefix() {
  const { isMultiTenant, tenantSlug } = getTenantContext();
  return isMultiTenant ? `/api/t/${encodeURIComponent(tenantSlug)}` : '/api';
}

async function parse(res) {
  let body = null;
  try { body = await res.json(); } catch { /* 非 JSON */ }
  if (!res.ok || !body || body.success === false) {
    throw new ApiError(body && body.error, res.status, body && body.code);
  }
  // 多数端点走 ok() 包 { success, data }；少数公开端点直接返回业务对象
  return body.data !== undefined ? body.data : body;
}

// 匿名浏览器随机串：
// - /axing 保持原键 ax-anon-id
// - /s/:slug 按租户命名空间隔离 tenant:<slug>:anon-id
export function getAnonId() {
  const { isMultiTenant, tenantSlug } = getTenantContext();
  const key = isMultiTenant ? `tenant:${tenantSlug}:anon-id` : 'ax-anon-id';
  try {
    let v = localStorage.getItem(key);
    if (!v) {
      const buf = new Uint8Array(12);
      if (typeof window !== 'undefined' && window.crypto && crypto.getRandomValues) {
        crypto.getRandomValues(buf);
      } else {
        buf.forEach((_, i) => { buf[i] = Math.floor(Math.random() * 256); });
      }
      v = `ax-anon-${Array.from(buf, (b) => b.toString(16).padStart(2, '0')).join('')}`;
      localStorage.setItem(key, v);
    }
    return v;
  } catch {
    return '';
  }
}

// 游客本地留资回执票据（按 tenant:<slug>:receipts-v1 隔离，保留最近 20 条）
const MAX_SAVED_RECEIPTS = 20;

function receiptStorageKey(slug) {
  const s = String(slug || getTenantContext().tenantSlug || '').trim();
  return s ? `tenant:${s}:receipts-v1` : '';
}

export function getSavedLeadReceipts(slug = '') {
  const key = receiptStorageKey(slug);
  if (!key || typeof localStorage === 'undefined') return [];
  try {
    const raw = JSON.parse(localStorage.getItem(key) || '[]');
    if (!Array.isArray(raw)) return [];
    const seen = new Set();
    const list = [];
    for (const item of raw) {
      const token = typeof item === 'string'
        ? item.trim()
        : String((item && (item.receiptToken || item.token)) || '').trim();
      if (!token || seen.has(token)) continue;
      seen.add(token);
      if (typeof item === 'string') {
        list.push({ receiptToken: token, leadId: '', leadType: '', createdAt: '' });
      } else {
        list.push({
          ...item,
          receiptToken: token,
          leadId: item.leadId || item.id || '',
          leadType: item.leadType || '',
          createdAt: item.createdAt || '',
        });
      }
      if (list.length >= MAX_SAVED_RECEIPTS) break;
    }
    return list;
  } catch {
    return [];
  }
}

export function saveLeadReceipt(slug, receipt) {
  const key = receiptStorageKey(slug);
  if (!key || typeof localStorage === 'undefined') return [];
  const token = typeof receipt === 'string'
    ? receipt.trim()
    : String((receipt && (receipt.receiptToken || receipt.token)) || '').trim();
  if (!token) return getSavedLeadReceipts(slug);
  const entry = typeof receipt === 'string'
    ? { receiptToken: token, leadId: '', leadType: '', createdAt: new Date().toISOString() }
    : {
        receiptToken: token,
        leadId: receipt.leadId || receipt.id || '',
        leadType: receipt.leadType || '',
        createdAt: receipt.createdAt || new Date().toISOString(),
      };
  const prev = getSavedLeadReceipts(slug).filter((x) => x.receiptToken !== token);
  const next = [entry, ...prev].slice(0, MAX_SAVED_RECEIPTS);
  try {
    localStorage.setItem(key, JSON.stringify(next));
  } catch { /* 隐私模式 */ }
  return next;
}

export function getLeadByReceipt(token, slug = '') {
  const cleanToken = String(token || '').trim();
  if (!cleanToken) return Promise.reject(new ApiError('缺少回执凭证', 400));
  const targetSlug = String(slug || getTenantContext().tenantSlug || '').trim();
  const prefix = targetSlug ? `/api/t/${encodeURIComponent(targetSlug)}` : apiPrefix();
  return req(`${prefix}/leads/receipt/${encodeURIComponent(cleanToken)}`);
}

function withTenantHeaders(options = {}) {
  const { isMultiTenant } = getTenantContext();
  if (!isMultiTenant) return options;
  const headers = new Headers(options.headers || {});
  const anonId = getAnonId();
  if (anonId && !headers.has('X-Anon-Id')) headers.set('X-Anon-Id', anonId);
  return { ...options, credentials: options.credentials || 'same-origin', headers };
}

async function req(path, options = {}) {
  let res;
  try {
    res = await fetch(path, withTenantHeaders(options));
  } catch {
    throw new ApiError('网络不给力，检查一下网络再试', 0);
  }
  return parse(res);
}

function json(body) {
  return {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body || {}),
  };
}

// ---------------------------------------------------------------- SSE 流式问答
function splitSseFrames(buffer) {
  const frames = [];
  let rest = buffer;
  for (;;) {
    const idx = rest.indexOf('\n\n');
    if (idx === -1) break;
    frames.push(rest.slice(0, idx));
    rest = rest.slice(idx + 2);
  }
  if (frames.length === 0) {
    const idx = rest.indexOf('\r\n\r\n');
    if (idx !== -1) {
      frames.push(rest.slice(0, idx));
      rest = rest.slice(idx + 4);
    }
  }
  return [frames, rest];
}

function parseSseFrame(frame) {
  let payload = null;
  for (const rawLine of frame.split('\n')) {
    const line = rawLine.replace(/\r$/, '');
    if (line.startsWith('data:')) payload = line.slice(5).trim();
  }
  if (!payload) return null;
  try { return JSON.parse(payload); } catch { return null; }
}

function chatGuideStreamImpl(input, handlers = {}) {
  const ac = new AbortController();
  const decoder = new TextDecoder();
  const { isMultiTenant, avatarId } = getTenantContext();
  const streamUrl = isMultiTenant
    ? `${apiPrefix()}/chat/stream`
    : '/api/chat/guide/stream';
  const payload = isMultiTenant
    ? { ...input, avatarId: input.avatarId || avatarId || undefined, anonId: getAnonId() || undefined }
    : input;

  const run = async () => {
    let res;
    try {
      res = await fetch(streamUrl, withTenantHeaders({
        ...json(payload),
        signal: ac.signal,
      }));
    } catch {
      if (ac.signal.aborted) return;
      (handlers.onError || (() => {}))('网络不给力，检查一下网络再试');
      return;
    }

    if (!res.ok || !res.body) {
      let msg = `服务暂时不可用（${res.status}）`;
      try {
        const body = await res.json();
        if (body && body.error) msg = body.error;
      } catch { /* 非 JSON */ }
      (handlers.onError || (() => {}))(msg);
      return;
    }

    const reader = res.body.getReader();
    let buffer = '';
    let gotDone = false;
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const [frames, rest] = splitSseFrames(buffer);
        buffer = rest;
        for (const frame of frames) {
          const ev = parseSseFrame(frame);
          if (!ev) continue;
          switch (ev.type) {
            case 'status':
              handlers.onStatus && handlers.onStatus(ev);
              break;
            case 'thinking':
              handlers.onThinking && handlers.onThinking(ev.text);
              break;
            case 'tool':
              handlers.onTool && handlers.onTool(ev.name, ev.products);
              break;
            case 'card':
              handlers.onCard && handlers.onCard(ev.card || ev);
              break;
            case 'delta':
              handlers.onDelta && handlers.onDelta(ev.text);
              break;
            case 'done':
              gotDone = true;
              handlers.onDone && handlers.onDone(ev.reply, ev);
              break;
            case 'error':
              handlers.onError && handlers.onError(ev.error);
              break;
            default:
              break;
          }
        }
      }
      if (!gotDone) (handlers.onDone || (() => {}))('');
    } catch {
      if (!ac.signal.aborted) {
        (handlers.onError || (() => {}))(
          isMultiTenant ? '对话连接已中断，请您再说明一次您的需求' : '对话连接断了，再说一次好不好？',
        );
      }
    }
  };

  run();

  return {
    abort() {
      ac.abort();
    },
  };
}

// ---------------------------------------------------------------- 本地非标家具算价镜像（兜底/离线）
const DEFAULT_FABRIC_PALETTE = [
  { code: 'A', name: 'A级纳米防猫抓科技布', surchargeRatio: 0, extraPer10cmFen: 28000 },
  { code: 'B', name: 'B级高克重雪尼尔提花', surchargeRatio: 0.15, extraPer10cmFen: 35000 },
  { code: 'C', name: 'C级超纤生态纳帕皮', surchargeRatio: 0.30, extraPer10cmFen: 42000 },
  { code: 'D', name: 'D级意大利进口头层纳帕牛皮', surchargeRatio: 0.55, extraPer10cmFen: 58000 },
];

function fmtFen(fen) {
  const n = Math.max(0, Math.round(Number(fen) || 0));
  if (n <= 0) return '¥0';
  return `¥${Math.round(n / 100).toLocaleString('zh-CN')}`;
}

export function localCalculateCustomPrice({
  basePriceFen = 498000,
  fabricGrade = 'A',
  extraCm = 0,
  chaiseSide = 'none',
  fabricPalette = [],
} = {}) {
  const baseFen = Math.max(100000, Math.round(Number(basePriceFen) || 498000));
  const palette = Array.isArray(fabricPalette) && fabricPalette.length ? fabricPalette : DEFAULT_FABRIC_PALETTE;
  const code = String(fabricGrade || 'A').toUpperCase();
  const fabric = palette.find((f) => String(f.code).toUpperCase() === code) || palette[0];
  const surchargeRatio = Number(fabric.surchargeRatio) || 0;
  const fabricSurchargeFen = Math.round(baseFen * surchargeRatio);
  const steps10cm = Math.round((Number(extraCm) || 0) / 10);
  const per10cmFen = Number(fabric.extraPer10cmFen) || 30000;
  const lengthAdjustmentFen = Math.max(-Math.round(baseFen * 0.35), steps10cm * per10cmFen);
  const totalPriceFen = Math.max(0, baseFen + fabricSurchargeFen + lengthAdjustmentFen);
  const side = ['left', 'right', 'none'].includes(String(chaiseSide).toLowerCase())
    ? String(chaiseSide).toLowerCase()
    : 'none';
  const guardMap = {
    left: '【方向防呆确认】人站在沙发正对面、面向沙发正看：贵妃躺位在您的左侧（左手边）',
    right: '【方向防呆确认】人站在沙发正对面、面向沙发正看：贵妃躺位在您的右侧（右手边）',
    none: '直排无贵妃位（人站沙发正对面看左右对称）',
  };
  const breakdown = [
    { label: '标准母版基准价', amountFen: baseFen, formatted: fmtFen(baseFen) },
    {
      label: `面料升级：${fabric.name}${surchargeRatio > 0 ? ` (+${Math.round(surchargeRatio * 100)}%)` : '（标配含）'}`,
      amountFen: fabricSurchargeFen,
      formatted: fabricSurchargeFen > 0 ? `+${fmtFen(fabricSurchargeFen)}` : '¥0',
    },
  ];
  if (steps10cm !== 0) {
    breakdown.push({
      label: `非标改尺：${steps10cm > 0 ? '加长' : '缩短'} ${Math.abs(steps10cm * 10)}cm（${fmtFen(per10cmFen)}/10cm）`,
      amountFen: lengthAdjustmentFen,
      formatted: `${lengthAdjustmentFen >= 0 ? '+' : '-'}${fmtFen(Math.abs(lengthAdjustmentFen))}`,
    });
  }
  return {
    basePriceFen: baseFen,
    fabricGrade: fabric.code,
    fabricName: fabric.name,
    extraCm: steps10cm * 10,
    totalPriceFen,
    totalPriceYuan: Math.round(totalPriceFen / 100),
    formattedTotal: fmtFen(totalPriceFen),
    chaiseSide: side,
    chaiseGuardText: guardMap[side],
    elevatorCheckTip: '下单前请确认入户电梯门宽 ≥ 85cm、通道转角可进场。',
    breakdown,
  };
}

export const api = {
  // 多租户展厅初始化（仅 /s/:slug 调用）
  bootstrap: (avatarId = '') => {
    const q = avatarId ? `?avatar=${encodeURIComponent(avatarId)}` : '';
    return req(`${apiPrefix()}/bootstrap${q}`);
  },

  // 商品
  products: (params = {}) => {
    const qs = new URLSearchParams();
    Object.entries(params || {}).forEach(([k, v]) => {
      if (v !== undefined && v !== null && v !== '') qs.set(k, String(v));
    });
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    return req(`${apiPrefix()}/products${suffix}`);
  },
  product: (id) => req(`${apiPrefix()}/products/${encodeURIComponent(id)}`),

  // 试摆预设 prompt（自然/暖光/…）
  presets: async () => {
    try {
      return await req(`${apiPrefix()}/tryon/presets`);
    } catch (err) {
      if (getTenantContext().isMultiTenant) return req('/api/tryon/presets');
      throw err;
    }
  },

  // 文字对话（非流式）
  chatGuide: (message, history = []) => {
    const { isMultiTenant, avatarId } = getTenantContext();
    const url = isMultiTenant ? `${apiPrefix()}/chat` : '/api/chat/guide';
    return req(url, json(
      isMultiTenant ? { message, history, avatarId: avatarId || undefined, anonId: getAnonId() || undefined } : { message, history },
    ));
  },

  // 文字对话（SSE 流式）。保留三参签名供 chat-core 静态识别。
  chatGuideStream: (message, history = [], handlers = {}) =>
    chatGuideStreamImpl({ message, history }, handlers),

  // 语音导购
  voiceAsk: (audioBlob) => {
    const fd = new FormData();
    fd.append('audio', audioBlob, 'voice.wav');
    const { isMultiTenant, avatarId } = getTenantContext();
    if (isMultiTenant && avatarId) fd.append('avatarId', avatarId);
    return req(`${apiPrefix()}/voice/ask`, { method: 'POST', body: fd });
  },
  voiceStatus: async () => {
    try {
      return await req(`${apiPrefix()}/voice/status`);
    } catch (err) {
      if (getTenantContext().isMultiTenant) return req('/api/voice/status');
      throw err;
    }
  },

  // 客厅照上传（/s/:slug 对齐 POST /api/t/:slug/rooms 并归一化 url/roomId/roomUrl）
  uploadRoom: async (file, extra = {}) => {
    const { isMultiTenant } = getTenantContext();
    const fd = new FormData();
    fd.append('file', file);
    if (extra.phone) fd.append('phone', extra.phone);
    if (extra.productId) fd.append('productId', extra.productId);
    if (extra.roomType) fd.append('roomType', extra.roomType);
    if (extra.privacyConsented) fd.append('privacyConsented', '1');
    const anonId = getAnonId();
    if (anonId) fd.append('anonId', anonId);
    const uploadUrl = isMultiTenant ? `${apiPrefix()}/rooms` : '/api/upload/room';
    const d = (await req(uploadUrl, { method: 'POST', body: fd })) || {};
    const normalizedUrl = d.roomUrl || d.url || '';
    return {
      ...d,
      url: normalizedUrl,
      roomId: d.roomId || d.id || '',
      roomUrl: normalizedUrl,
    };
  },

  // 旧版匿名 AI 试摆（/axing 兼容）
  tryonAnon: ({ room, productId, prompt = '', preset = '' }) => {
    const fd = new FormData();
    fd.append('room', room);
    fd.append('productId', productId);
    if (prompt) fd.append('prompt', prompt);
    if (preset) fd.append('preset', preset);
    const anonId = getAnonId();
    if (anonId) fd.append('anonId', anonId);
    return req('/api/tryon/ai-anon', { method: 'POST', body: fd });
  },

  // 旧版已登录 AI 试摆（/axing 登录后绕开匿名 3 次/IP 限流）
  tryonAuth: ({ room, sofa, productId, prompt = '', preset = '' }) => {
    const fd = new FormData();
    fd.append('room', room);
    if (sofa) fd.append('sofa', sofa);
    fd.append('productId', productId);
    if (prompt) fd.append('prompt', prompt);
    if (preset) fd.append('preset', preset);
    return req('/api/tryon/ai-custom', { method: 'POST', body: fd });
  },

  // 多租户异步试摆任务（POST /api/t/:slug/tryon/jobs）
  createTryonJob: ({
    room = null,
    roomUrl = '',
    productId,
    productName = '',
    productImageUrl = '',
    preset = '',
    prompt = '',
    qualityTier = 'standard',
    phone = '',
  }) => {
    const anonId = getAnonId();
    if (room instanceof Blob) {
      const fd = new FormData();
      fd.append('room', room, room.name || 'room.jpg');
      if (roomUrl) fd.append('roomUrl', roomUrl);
      if (productId) fd.append('productId', productId);
      if (productName) fd.append('productName', productName);
      if (productImageUrl) fd.append('productImageUrl', productImageUrl);
      if (preset) fd.append('presetId', preset);
      if (preset) fd.append('preset', preset);
      if (prompt) fd.append('customPrompt', prompt);
      if (prompt) fd.append('prompt', prompt);
      if (qualityTier) fd.append('qualityTier', qualityTier);
      if (anonId) fd.append('anonId', anonId);
      if (phone) fd.append('phone', phone);
      return req(`${apiPrefix()}/tryon/jobs`, { method: 'POST', body: fd });
    }
    return req(`${apiPrefix()}/tryon/jobs`, json({
      roomUrl,
      productId,
      productName,
      productImageUrl,
      presetId: preset || 'default',
      preset: preset || 'default',
      customPrompt: prompt || '',
      prompt: prompt || '',
      qualityTier,
      anonId,
      phone: phone || undefined,
    }));
  },
  getTryonJob: (jobId) => req(`${apiPrefix()}/tryon/jobs/${encodeURIComponent(jobId)}`),
  tryonJobEventsUrl: (jobId) => {
    const anonId = getAnonId();
    const q = anonId ? `?anonId=${encodeURIComponent(anonId)}` : '';
    return `${apiPrefix()}/tryon/jobs/${encodeURIComponent(jobId)}/events${q}`;
  },
  listTryonJobs: () => {
    const anonId = getAnonId();
    const q = anonId ? `?anonId=${encodeURIComponent(anonId)}` : '';
    return req(`${apiPrefix()}/tryon/jobs${q}`);
  },
  tryonHistory: (phone, limit = 20) => {
    const qs = new URLSearchParams();
    if (phone) qs.set('phone', phone);
    qs.set('limit', String(limit));
    return req(`${apiPrefix()}/tryon/history?${qs.toString()}`);
  },

  // 线索 / 预约 / 小样申领 / 视频看厂 / 选配确认单
  createLead: async (payload) => {
    const anonId = getAnonId();
    const { isMultiTenant, tenantSlug } = getTenantContext();
    const body = { ...payload, anonId: payload.anonId || anonId || undefined };
    if (isMultiTenant) {
      const res = await req(`${apiPrefix()}/leads`, json(body));
      if (res && res.receiptToken && tenantSlug) {
        saveLeadReceipt(tenantSlug, {
          receiptToken: res.receiptToken,
          leadId: res.id || (res.lead && res.lead.id) || '',
          leadType: (res.lead && (res.lead.leadType || res.lead.lead_type)) || payload.leadType || 'appointment',
          createdAt: (res.lead && (res.lead.createdAt || res.lead.created_at)) || new Date().toISOString(),
        });
      }
      return res;
    }
    // /axing 降级落到预约接口，保证任何场景都能真实提交成功
    return req('/api/appointments', json({
      name: payload.customerName || payload.name || '意向顾客',
      phone: payload.customerPhone || payload.phone || '',
      date: payload.visitDate || new Date().toISOString().slice(0, 10),
      slot: payload.visitSlot || '下午 12:00-18:00',
      productIds: (payload.intentItems || []).map((i) => i.productId || i.id).filter(Boolean),
      note: `[${payload.leadType || 'lead'}] ${payload.note || payload.address || ''}`.trim().slice(0, 480),
    }));
  },
  saveLeadReceipt,
  getSavedLeadReceipts,
  getLeadByReceipt,
  myLeads: async (phone = '') => {
    const qs = new URLSearchParams();
    if (phone) qs.set('phone', phone);
    const anonId = getAnonId();
    if (anonId) qs.set('anonId', anonId);
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    try {
      return await req(`${apiPrefix()}/leads/mine${suffix}`);
    } catch (err) {
      if (phone) return req(`${apiPrefix()}/appointments/by-phone/${encodeURIComponent(phone)}`);
      throw err;
    }
  },

  // 下单（保留向后兼容）
  createOrder: (payload) => req(`${apiPrefix()}/orders`, json(payload)),
  ordersByPhone: (phone) => req(`${apiPrefix()}/orders/by-phone/${encodeURIComponent(phone)}`),

  // 到店预约
  createAppointment: (payload) => {
    if (!getTenantContext().isMultiTenant) {
      return req('/api/appointments', json(payload));
    }
    const intentItems = (payload.productIds || []).map((id) => ({ productId: id }));
    return api.createLead({
      leadType: 'appointment',
      name: payload.name,
      customerName: payload.name,
      phone: payload.phone,
      customerPhone: payload.phone,
      date: payload.date,
      visitDate: payload.date,
      slot: payload.slot,
      visitSlot: payload.slot,
      productIds: payload.productIds || [],
      intentItems,
      note: payload.note || '',
      anonId: getAnonId() || undefined,
    });
  },
  appointmentsByPhone: async (phone) => {
    if (!getTenantContext().isMultiTenant) {
      return req(`/api/appointments/by-phone/${encodeURIComponent(phone)}`);
    }
    try {
      const data = await api.myLeads(phone);
      const raw = data.leads || data.appointments || [];
      return {
        appointments: raw.map((l) => ({
          id: l.id,
          date: l.visitDate || l.visit_date || l.date || (l.createdAt || l.created_at || '').slice(0, 10),
          slot: l.visitSlot || l.visit_slot || l.slot || '',
          status: l.status || '待到店',
          leadType: l.leadType || l.lead_type || 'appointment',
          productNames: l.productNames || (l.intentItems || []).map((x) => x.name || x.productName || x.productId).filter(Boolean),
          note: l.note || '',
        })),
      };
    } catch {
      return req(`${apiPrefix()}/appointments/by-phone/${encodeURIComponent(phone)}`);
    }
  },

  // 方案保存 & 家庭群分享投票
  saveScene: (payload) => {
    if (!getTenantContext().isMultiTenant) {
      return req('/api/scenes', json(payload));
    }
    return req(`${apiPrefix()}/scenes`, json({
      ...payload,
      title: payload.title || payload.name || '',
      customerPhone: payload.customerPhone || payload.phone || '',
      anonId: getAnonId() || undefined,
    }));
  },
  scenesByPhone: async (phone) => {
    if (!getTenantContext().isMultiTenant) {
      return req(`/api/scenes/by-phone/${encodeURIComponent(phone)}`);
    }
    const qs = new URLSearchParams();
    if (phone) qs.set('phone', phone);
    const anonId = getAnonId();
    if (anonId) qs.set('anonId', anonId);
    try {
      return await req(`${apiPrefix()}/scenes?${qs.toString()}`);
    } catch {
      return req(`${apiPrefix()}/scenes/by-phone/${encodeURIComponent(phone)}`);
    }
  },
  getSharedScene: (token) => req(`${apiPrefix()}/scenes/shared/${encodeURIComponent(token)}`),
  voteSharedScene: (token, payload) =>
    req(`${apiPrefix()}/scenes/shared/${encodeURIComponent(token)}/vote`, json({
      ...payload,
      anonId: getAnonId() || undefined,
    })),
  updateScene: (sceneId, payload) => req(`${apiPrefix()}/scenes/${encodeURIComponent(sceneId)}`, {
    ...json({ ...payload, anonId: getAnonId() || undefined }),
    method: 'PATCH',
  }),
  deleteScene: (sceneId) => req(`${apiPrefix()}/scenes/${encodeURIComponent(sceneId)}`, {
    method: 'DELETE',
  }),

  // 非标家具规则算价
  priceCalc: async (payload) => {
    if (!getTenantContext().isMultiTenant) {
      return localCalculateCustomPrice(payload);
    }
    try {
      return await req(`${apiPrefix()}/price-calc`, json(payload));
    } catch {
      return localCalculateCustomPrice(payload);
    }
  },

  // 私密新品馆口令解锁
  unlockPasscode: (passcode) =>
    req(`${apiPrefix()}/unlock-passcode`, json({ passcode, anonId: getAnonId() || undefined })),

  // 全屋搭配风格 & 品类
  wholeHomeStyles: () => req(`${apiPrefix()}/whole-home/styles`),
  categories: async () => {
    try {
      return await req(`${apiPrefix()}/categories`);
    } catch (err) {
      if (getTenantContext().isMultiTenant) return req('/api/categories');
      throw err;
    }
  },

  // 顾客短信验证码 & 登录会话
  sendCode: async (phone) => {
    try {
      return await req(`${apiPrefix()}/auth/send-code`, json({ phone }));
    } catch (err) {
      if (getTenantContext().isMultiTenant && err.status === 404) {
        return req('/api/auth/send-code', json({ phone }));
      }
      throw err;
    }
  },
  login: async (phone, code) => {
    try {
      return await req(`${apiPrefix()}/auth/login`, json({ phone, code, anonId: getAnonId() || undefined }));
    } catch (err) {
      if (getTenantContext().isMultiTenant && err.status === 404) {
        return req('/api/auth/login', json({ phone, code }));
      }
      throw err;
    }
  },
  logout: async () => {
    const { isMultiTenant } = getTenantContext();
    if (isMultiTenant) {
      try {
        return await req(`${apiPrefix()}/auth/logout`, json({}));
      } catch (err) {
        if (err && err.status === 404) {
          return req('/api/auth/logout', json({})).catch(() => ({}));
        }
        return {};
      }
    }
    return req('/api/auth/logout', json({})).catch(() => ({}));
  },
  me: async () => {
    try {
      return await req(`${apiPrefix()}/auth/me`);
    } catch (err) {
      if (getTenantContext().isMultiTenant && err.status === 404) {
        return req('/api/auth/me');
      }
      throw err;
    }
  },

  // 合规闭环：《个保法》客厅照单独同意 + 查询/一键删除我的房间照 + 外观专利避风港举报
  recordPrivacyConsent: (consentScope = 'room_photo_tryon', policyVersion = 'v1.0') =>
    req(`${apiPrefix()}/privacy/consent`, json({ consentScope, policyVersion, anonId: getAnonId() || undefined })),
  getPrivacyStatus: () => {
    const anonId = getAnonId();
    const qs = anonId ? `?anonId=${encodeURIComponent(anonId)}` : '';
    return req(`${apiPrefix()}/privacy/status${qs}`);
  },
  deleteMyRooms: () =>
    req(`${apiPrefix()}/privacy/my-rooms`, {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ anonId: getAnonId() || undefined }),
    }),
  submitIpTakedown: (payload) =>
    req(`${apiPrefix()}/compliance/ip-takedown`, json(payload)),

  // 长期体验：跨设备客户偏好档案 + 可分享定制报价单与到店核销券
  getProfile: () => req(`${apiPrefix()}/profile`),
  updateProfile: (patch) => req(`${apiPrefix()}/profile`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(patch || {}),
  }),
  createQuote: (payload) =>
    req(`${apiPrefix()}/quotes`, json({ ...(payload || {}), anonId: getAnonId() || undefined })),
  getQuote: (shareToken) =>
    req(`${apiPrefix()}/quotes/${encodeURIComponent(shareToken)}`),
  listQuotes: (phone = '') => {
    const qs = new URLSearchParams();
    if (phone) qs.set('phone', phone);
    const anonId = getAnonId();
    if (anonId) qs.set('anonId', anonId);
    return req(`${apiPrefix()}/quotes${qs.toString() ? `?${qs.toString()}` : ''}`);
  },
};
