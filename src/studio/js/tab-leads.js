/**
 * Tab 1：实时客户意向雷达（到店预约 / 申领小样 / 视频看车间 / 防呆确认单 / 试摆雷达）
 */

import {
  StudioApi,
  escHtml,
  safeJsonParse,
  formatTimeAgo,
  showToast,
  openModal,
} from './studio-api.js';

const LEAD_FILTERS = [
  { key: '', label: '全部' },
  { key: 'appointment', label: '到店预约' },
  { key: 'swatch_sample', label: '申领小样' },
  { key: 'live_walk', label: '视频看车间' },
  { key: 'spec_confirm', label: '防呆确认单' },
  { key: 'tryon_radar', label: '试摆雷达' },
];

const LEAD_TYPE_META = {
  appointment: { label: '到店预约', badgeClass: 'badge--brand' },
  swatch_sample: { label: '申领小样', badgeClass: 'badge--info' },
  live_walk: { label: '视频看车间', badgeClass: 'badge--warn' },
  spec_confirm: { label: '防呆确认单', badgeClass: 'badge--dark' },
  tryon_radar: { label: '试摆雷达', badgeClass: 'badge--success' },
  order_intent: { label: '订购意向', badgeClass: 'badge--danger' },
};

const STATUS_STEPS = [
  { key: 'new', label: '新线索' },
  { key: 'contacted', label: '已联系' },
  { key: 'visited', label: '已到店' },
  { key: 'won', label: '已成交' },
];

function normalizeLead(raw) {
  const intentItems = safeJsonParse(raw.intentItems ?? raw.intent_items_json, []);
  const payload = safeJsonParse(raw.payload ?? raw.payload_json, {}) || {};
  return {
    id: raw.id,
    leadType: raw.leadType || raw.lead_type || 'appointment',
    customerName: raw.customerName || raw.customer_name || '展厅访客',
    customerPhone: raw.customerPhone || raw.customer_phone || '',
    address: raw.address || '',
    visitDate: raw.visitDate || raw.visit_date || '',
    visitSlot: raw.visitSlot || raw.visit_slot || '',
    intentItems: Array.isArray(intentItems) ? intentItems : [],
    payload,
    chatSummary: raw.chatSummary || raw.chat_summary || '',
    sourceChannel: raw.sourceChannel || raw.source_channel || 'h5',
    status: raw.status || 'new',
    note: raw.note || '',
    createdAt: raw.createdAt || raw.created_at || '',
  };
}

function getLeadThumbnail(lead) {
  if (lead.payload?.resultImageUrl) return lead.payload.resultImageUrl;
  if (lead.payload?.roomUrl) return lead.payload.roomUrl;
  if (lead.payload?.productImage) return lead.payload.productImage;
  const firstItem = lead.intentItems[0];
  if (firstItem && (firstItem.image || firstItem.coverImage || firstItem.resultImageUrl)) {
    return firstItem.resultImageUrl || firstItem.image || firstItem.coverImage;
  }
  return '';
}

function buildLeadAiDigest(lead) {
  const parts = [];
  if (lead.chatSummary) parts.push(lead.chatSummary);
  if (lead.payload?.chaiseGuardText) parts.push(lead.payload.chaiseGuardText);
  if (Array.isArray(lead.payload?.swatches) && lead.payload.swatches.length) {
    parts.push(`申领色卡：${lead.payload.swatches.join('、')}`);
  }
  if (Array.isArray(lead.payload?.focusPoints) && lead.payload.focusPoints.length) {
    parts.push(`想看细节：${lead.payload.focusPoints.join('、')}`);
  }
  if (lead.payload?.budget) parts.push(`预算参考：${lead.payload.budget}`);
  if (lead.payload?.sizeCheckText) parts.push(lead.payload.sizeCheckText);
  if (parts.length === 0 && lead.leadType === 'tryon_radar') {
    parts.push('客户刚刚把这款家具试摆进自家实景房间，属于高意向决策窗口，建议主动跟进。');
  }
  return parts.join(' · ');
}

export function createLeadsTab({ mountEl, getContext, onLeadsUpdated }) {
  const state = {
    activeType: '',
    leads: [],
    loading: false,
  };

  async function refresh() {
    state.loading = true;
    render();
    try {
      const res = await StudioApi.getLeads();
      state.leads = (res.leads || []).map(normalizeLead);
      if (typeof onLeadsUpdated === 'function') {
        onLeadsUpdated(state.leads);
      }
    } catch (err) {
      showToast(err.message || '加载客户雷达失败', 'error');
    } finally {
      state.loading = false;
      render();
    }
  }

  function countByType(typeKey) {
    if (!typeKey) return state.leads.length;
    return state.leads.filter((l) => l.leadType === typeKey).length;
  }

  function renderLeadCard(lead) {
    const typeMeta = LEAD_TYPE_META[lead.leadType] || { label: lead.leadType, badgeClass: 'badge--neutral' };
    const thumb = getLeadThumbnail(lead);
    const digest = buildLeadAiDigest(lead);
    const itemNames = lead.intentItems
      .map((it) => (typeof it === 'string' ? it : (it.name || it.productName || it.productId)))
      .filter(Boolean);
    const cleanPhone = String(lead.customerPhone || '').replace(/[^\d+]/g, '');
    const hasPhone = cleanPhone.length >= 7;

    return `
      <article class="lead-card${lead.status === 'new' ? ' lead-card--new' : ''}" data-lead-id="${escHtml(lead.id)}">
        <div class="lead-card__top">
          <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
            <span class="badge ${typeMeta.badgeClass}">${escHtml(typeMeta.label)}</span>
            ${lead.status === 'new' ? '<span class="badge badge--danger">待跟进</span>' : ''}
            ${lead.payload?.resultGrade ? `<span class="badge badge--neutral">${escHtml(lead.payload.resultGrade === 'true_ai' ? 'AI 真合成' : '试摆预览')}</span>` : ''}
          </div>
          <span class="lead-card__time">${escHtml(formatTimeAgo(lead.createdAt))}</span>
        </div>

        <div class="lead-customer-bar">
          <div style="min-width:0;">
            <div class="lead-customer-name">${escHtml(lead.customerName || '展厅访客')}</div>
            <div class="lead-customer-phone">${hasPhone ? escHtml(lead.customerPhone) : '未留号（试摆即时触发）'}</div>
          </div>
          ${hasPhone
            ? `<a class="lead-call-btn" href="tel:${escHtml(cleanPhone)}" aria-label="一键拨打 ${escHtml(lead.customerPhone)}">
                 <svg class="ico"><use href="#i-phone"/></svg>
                 <span>一键直拨</span>
               </a>`
            : `<span class="badge badge--neutral">展厅访客</span>`}
        </div>

        <div class="lead-body">
          ${thumb
            ? `<img class="lead-thumb" src="${escHtml(thumb)}" alt="意向款式或客厅试摆图" data-zoom-img="${escHtml(thumb)}" style="cursor:zoom-in;" />`
            : ''}
          <div class="lead-info">
            <div class="lead-items">
              ${itemNames.length ? `意向款式：${escHtml(itemNames.join('、'))}` : '展厅综合咨询 / 全屋搭配'}
            </div>
            ${lead.visitDate ? `<div class="lead-meta-line">📅 预约时间：${escHtml(lead.visitDate)} ${escHtml(lead.visitSlot || '')}</div>` : ''}
            ${lead.address ? `<div class="lead-meta-line">📍 地址/区域：${escHtml(lead.address)}</div>` : ''}
            ${digest ? `<div class="lead-ai-summary">🤖 AI 摘要：${escHtml(digest)}</div>` : ''}
          </div>
        </div>

        <div class="lead-status-flow" role="group" aria-label="跟进状态流转">
          ${STATUS_STEPS.map((st) => `
            <button type="button" class="status-step-btn${lead.status === st.key ? ' active' : ''}"
              data-lead-status="${st.key}" data-id="${escHtml(lead.id)}">${st.label}</button>
          `).join('')}
        </div>

        <div class="lead-note-row">
          <input type="text" value="${escHtml(lead.note)}" placeholder="填写老板跟进备注（如：已约周六下午来看皮样）" data-lead-note-input="${escHtml(lead.id)}" />
          <button type="button" class="btn btn--outline btn--sm" data-save-lead-note="${escHtml(lead.id)}">存备注</button>
        </div>
      </article>
    `;
  }

  function render() {
    if (!mountEl) return;
    const filtered = state.activeType
      ? state.leads.filter((l) => l.leadType === state.activeType)
      : state.leads;

    const ctx = getContext ? getContext() : {};
    const slug = ctx?.tenant?.slug || 'yinxing';

    mountEl.innerHTML = `
      <div class="section-toolbar">
        <div>
          <h3 class="section-heading">实时客户意向雷达</h3>
          <p class="section-sub">预约到店、小样申领、视频看车间、防呆单与客厅试摆实时汇总，支持一键直拨</p>
        </div>
        <button type="button" class="btn btn--outline btn--sm" id="leads-refresh-btn" ${state.loading ? 'disabled' : ''}>
          ${state.loading ? '刷新中…' : '🔄 刷新雷达'}
        </button>
      </div>

      <div class="filter-pills" role="tablist" aria-label="商机类型筛选">
        ${LEAD_FILTERS.map((f) => `
          <button type="button" class="filter-pill${state.activeType === f.key ? ' active' : ''}" data-lead-filter="${f.key}">
            <span>${f.label}</span>
            <span class="filter-pill__count">${countByType(f.key)}</span>
          </button>
        `).join('')}
      </div>

      ${state.loading && state.leads.length === 0
        ? `<div class="empty-state"><div class="empty-state__title">正在同步商机雷达…</div></div>`
        : filtered.length === 0
          ? `<div class="empty-state">
               <div class="empty-state__title">当前分类暂无客户线索</div>
               <p style="margin:6px 0 14px;font-size:13.5px;">把专属独立展厅发给微信客户，对方一试摆或留资，这里会立刻秒级弹出！</p>
               <a class="btn btn--soft btn--sm" href="/s/${escHtml(slug)}" target="_blank" rel="noopener">👀 去我的展厅试一笔预约/试摆</a>
             </div>`
          : `<div class="lead-list">${filtered.map(renderLeadCard).join('')}</div>`
      }
    `;

    bindEvents();
  }

  function bindEvents() {
    mountEl.querySelector('#leads-refresh-btn')?.addEventListener('click', () => refresh());

    mountEl.querySelectorAll('[data-lead-filter]').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.activeType = btn.dataset.leadFilter || '';
        render();
      });
    });

    mountEl.querySelectorAll('[data-lead-status]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const id = btn.dataset.id;
        const nextStatus = btn.dataset.leadStatus;
        const lead = state.leads.find((l) => l.id === id);
        if (!lead || lead.status === nextStatus) return;
        const prevStatus = lead.status;
        lead.status = nextStatus;
        render();
        try {
          await StudioApi.updateLead(id, { status: nextStatus });
          const stepLabel = STATUS_STEPS.find((s) => s.key === nextStatus)?.label || nextStatus;
          showToast(`已更新为「${stepLabel}」`, 'success');
          if (typeof onLeadsUpdated === 'function') onLeadsUpdated(state.leads);
        } catch (err) {
          lead.status = prevStatus;
          render();
          showToast(err.message || '状态更新失败', 'error');
        }
      });
    });

    mountEl.querySelectorAll('[data-save-lead-note]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const id = btn.dataset.saveLeadNote;
        const input = mountEl.querySelector(`[data-lead-note-input="${CSS.escape(id)}"]`);
        const note = input ? input.value.trim() : '';
        btn.disabled = true;
        try {
          await StudioApi.updateLead(id, { note });
          const lead = state.leads.find((l) => l.id === id);
          if (lead) lead.note = note;
          showToast('跟进备注已保存', 'success');
        } catch (err) {
          showToast(err.message || '备注保存失败', 'error');
        } finally {
          btn.disabled = false;
        }
      });
    });

    mountEl.querySelectorAll('[data-zoom-img]').forEach((img) => {
      img.addEventListener('click', () => {
        const url = img.dataset.zoomImg;
        openModal({
          title: '客户试摆 / 意向商品大图',
          bodyHtml: `<img src="${escHtml(url)}" alt="试摆大图" style="width:100%;border-radius:14px;" />`,
        });
      });
    });
  }

  return {
    refresh,
    render,
    getLeads: () => state.leads,
  };
}
