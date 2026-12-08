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
    assignedUserId: raw.assignedUserId || raw.assigned_user_id || null,
    assignedUserName: raw.assignedUserName || raw.assigned_user_name || '',
    claimedAt: raw.claimedAt || raw.claimed_at || null,
    reclaimedCount: Number(raw.reclaimedCount ?? raw.reclaimed_count ?? 0),
    poolState: raw.poolState || (raw.assignedUserId || raw.assigned_user_id ? 'claimed' : 'pool'),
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
    poolFilter: 'all', // 'all' | 'pool' | 'mine'
    leads: [],
    briefing: null,
    staff: [],
    handovers: [],
    loading: false,
  };

  async function refresh() {
    state.loading = true;
    render();
    try {
      const [leadsRes, briefRes, staffRes] = await Promise.all([
        StudioApi.getLeads(),
        StudioApi.getDailyBriefing().catch(() => null),
        StudioApi.getStaff().catch(() => null),
      ]);
      state.leads = (leadsRes.leads || []).map(normalizeLead);
      state.briefing = briefRes?.briefing || null;
      state.staff = staffRes?.staff || [];
      state.handovers = staffRes?.handovers || [];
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
            ${lead.assignedUserId
              ? `<span class="badge badge--info">👤 ${escHtml(lead.assignedUserName || '已认领')}跟进</span>`
              : (lead.status !== 'won' && lead.status !== 'lost' ? '<span class="badge badge--warn">🏊 公海待抢单</span>' : '')}
            ${lead.reclaimedCount > 0 ? `<span class="badge badge--danger">超时回流 ×${lead.reclaimedCount}</span>` : ''}
            ${lead.payload?.resultGrade ? `<span class="badge badge--neutral">${escHtml(lead.payload.resultGrade === 'true_ai' ? 'AI 真合成' : '试摆预览')}</span>` : ''}
          </div>
          <div style="display:flex;align-items:center;gap:6px;">
            ${!lead.assignedUserId && lead.status !== 'won' && lead.status !== 'lost'
              ? `<button type="button" class="btn btn--soft btn--sm" data-claim-lead="${escHtml(lead.id)}" style="min-height:30px;padding:0 10px;font-size:12px;">⚡ 抢单认领</button>`
              : ''}
            <span class="lead-card__time">${escHtml(formatTimeAgo(lead.createdAt))}</span>
          </div>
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

  function openStaffHandoverModal() {
    const activeStaff = state.staff.filter((s) => s.status === 'active');
    const panel = openModal({
      title: '👥 导购团队与离职一键资产交接',
      bodyHtml: `
        <p style="margin:0 0 12px;font-size:13px;color:var(--gray);">
          导购离职时，一键将其名下全部未完结试摆线索、跟进记录完整移交给继任者，同时瞬时吊销原导购登录态，彻底防止“人走客丢”。
        </p>

        <div class="card" style="background:var(--cream);margin-bottom:12px;">
          <div style="font-size:13.5px;font-weight:700;margin-bottom:8px;">📋 当前门店成员（${state.staff.length} 人）</div>
          ${state.staff.map((m) => `
            <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;padding:7px 0;border-bottom:1px solid rgba(44,44,44,0.06);font-size:13px;">
              <div>
                <strong>${escHtml(m.nickname)}</strong>
                <span class="badge ${m.status === 'active' ? 'badge--success' : 'badge--neutral'}" style="margin-left:4px;">${m.status === 'active' ? '在职' : '已离职停用'}</span>
                <span class="badge badge--neutral" style="margin-left:4px;">${escHtml(m.role)}</span>
                <div style="font-size:12px;color:var(--gray);">${escHtml(m.phone)}</div>
              </div>
              <div style="text-align:right;font-size:12.5px;">
                <div>跟进中 <strong>${m.activeLeadCount}</strong> 条</div>
                <div style="color:var(--gray);">已成交 ${m.wonLeadCount} 单</div>
              </div>
            </div>
          `).join('')}
        </div>

        <div class="card" style="margin-bottom:12px;">
          <div style="font-size:13.5px;font-weight:700;margin-bottom:8px;">🔄 导购离职一键资产交接</div>
          <div class="form-grid-2">
            <div class="field" style="margin-bottom:8px;">
              <label for="ho-from-user">离职 / 转出导购</label>
              <select id="ho-from-user">
                ${activeStaff.map((s) => `<option value="${escHtml(s.userId)}">${escHtml(s.nickname)} (${s.role} · ${s.activeLeadCount}条线索)</option>`).join('')}
              </select>
            </div>
            <div class="field" style="margin-bottom:8px;">
              <label for="ho-to-user">继任接收同事</label>
              <select id="ho-to-user">
                ${activeStaff.map((s) => `<option value="${escHtml(s.userId)}">${escHtml(s.nickname)} (${s.role})</option>`).join('')}
              </select>
            </div>
          </div>
          <div class="field" style="margin-bottom:8px;">
            <label for="ho-reason">交接说明</label>
            <input id="ho-reason" type="text" value="导购离职资产交接" />
          </div>
          <label style="display:flex;align-items:center;gap:6px;font-size:12.5px;margin-bottom:10px;cursor:pointer;">
            <input id="ho-deactivate" type="checkbox" checked style="width:16px;height:16px;" />
            <span>交接同时立即吊销原导购登录会话并停用其成员权限</span>
          </label>
          <button type="button" class="btn btn--danger btn--sm btn--full" id="ho-submit-btn">🔒 执行一键资产交接并吊销原会话</button>
        </div>

        <div class="card" style="background:var(--cream);margin-bottom:0;">
          <div style="font-size:13.5px;font-weight:700;margin-bottom:8px;">➕ 快速新增导购子账号</div>
          <div class="form-grid-3" style="gap:8px;">
            <input id="staff-add-phone" type="tel" maxlength="11" placeholder="11位手机号 *" />
            <input id="staff-add-name" type="text" placeholder="导购姓名 *" />
            <select id="staff-add-role">
              <option value="guide">导购 (无成本价权限)</option>
              <option value="operator">店长/运营</option>
            </select>
          </div>
          <button type="button" class="btn btn--soft btn--sm btn--full" id="staff-add-btn" style="margin-top:8px;">新增门店成员（默认初始密码 123456）</button>
        </div>
      `,
      footerHtml: `<button type="button" class="btn btn--outline" data-modal-close>关闭</button>`,
    });
    if (!panel) return;

    panel.querySelector('#staff-add-btn')?.addEventListener('click', async (ev) => {
      const btn = ev.currentTarget;
      const phone = (panel.querySelector('#staff-add-phone')?.value || '').trim();
      const nickname = (panel.querySelector('#staff-add-name')?.value || '').trim();
      const role = panel.querySelector('#staff-add-role')?.value || 'guide';
      if (!/^1[3-9]\d{9}$/.test(phone)) { showToast('请输入 11 位手机号', 'error'); return; }
      btn.disabled = true;
      try {
        await StudioApi.addStaffMember({ phone, nickname: nickname || `导购${phone.slice(-4)}`, role });
        showToast('新成员已加入团队！', 'success');
        await refresh();
        openStaffHandoverModal();
      } catch (err) {
        showToast(err.message || '新增成员失败', 'error');
        btn.disabled = false;
      }
    });

    panel.querySelector('#ho-submit-btn')?.addEventListener('click', async (ev) => {
      const btn = ev.currentTarget;
      const fromUserId = panel.querySelector('#ho-from-user')?.value || '';
      const toUserId = panel.querySelector('#ho-to-user')?.value || '';
      const reason = (panel.querySelector('#ho-reason')?.value || '').trim();
      const deactivateSource = Boolean(panel.querySelector('#ho-deactivate')?.checked);
      if (!fromUserId || !toUserId || fromUserId === toUserId) {
        showToast('请选择两位不同的成员进行交接', 'error');
        return;
      }
      btn.disabled = true;
      btn.textContent = '正在原子交接线索与权限…';
      try {
        const res = await StudioApi.handoverStaff(fromUserId, { toUserId, deactivateSource, reason });
        showToast(`✅ 交接完成：移交 ${res.transferredLeads} 条线索，吊销 ${res.revokedSessions} 个会话`, 'success', 4000);
        await refresh();
        openStaffHandoverModal();
      } catch (err) {
        showToast(err.message || '资产交接失败', 'error');
        btn.disabled = false;
        btn.textContent = '🔒 执行一键资产交接并吊销原会话';
      }
    });
  }

  function render() {
    if (!mountEl) return;
    const ctx = getContext ? getContext() : {};
    const currentUserId = ctx?.user?.id || '';
    const slug = ctx?.tenant?.slug || 'yinxing';

    let filtered = state.activeType
      ? state.leads.filter((l) => l.leadType === state.activeType)
      : state.leads;

    if (state.poolFilter === 'pool') {
      filtered = filtered.filter((l) => !l.assignedUserId && l.status !== 'won' && l.status !== 'lost');
    } else if (state.poolFilter === 'mine' && currentUserId) {
      filtered = filtered.filter((l) => l.assignedUserId === currentUserId);
    }

    const poolCount = state.leads.filter((l) => !l.assignedUserId && l.status !== 'won' && l.status !== 'lost').length;
    const bStats = state.briefing?.stats || null;

    mountEl.innerHTML = `
      <div class="section-toolbar">
        <div>
          <h3 class="section-heading">实时客户意向雷达</h3>
          <p class="section-sub">预约到店、小样申领、视频看车间、防呆单与客厅试摆实时汇总，支持 10 分钟公海回收与离职一键交接</p>
        </div>
        <div style="display:flex;gap:6px;flex-wrap:wrap;">
          <button type="button" class="btn btn--soft btn--sm" id="leads-staff-handover-btn">👥 导购交接</button>
          <button type="button" class="btn btn--outline btn--sm" id="leads-reclaim-pool-btn">⏱ 回收超时线索</button>
          <button type="button" class="btn btn--outline btn--sm" id="leads-refresh-btn" ${state.loading ? 'disabled' : ''}>
            ${state.loading ? '刷新中…' : '🔄 刷新雷达'}
          </button>
        </div>
      </div>

      ${bStats ? `
        <div class="card" style="background:var(--brand-soft);border-color:var(--brand-border);margin-bottom:14px;">
          <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;">
            <div>
              <div style="font-size:14px;font-weight:800;color:var(--brand-ink);">🌅 老板每日 08:30 微信经营早报（${escHtml(bStats.briefingDate)}）</div>
              <div style="font-size:12.5px;color:var(--charcoal);margin-top:4px;">
                昨日试摆 <strong>${bStats.yesterdayTryonCount}</strong> 次 · 新增线索 <strong>${bStats.yesterdayLeadCount}</strong> 条 ·
                待跟进 <strong style="color:var(--danger);">${bStats.unfollowedCount}</strong> 条（公海 ${poolCount} 条）
                ${bStats.topProducts?.length ? ` · 本周最火：<strong>${escHtml(bStats.topProducts[0].productName)}</strong>` : ''}
              </div>
            </div>
            <button type="button" class="btn btn--primary btn--sm" id="leads-send-briefing-btn">📤 立即推送经营早报</button>
          </div>
        </div>
      ` : ''}

      <div class="filter-pills" style="margin-bottom:8px;">
        <button type="button" class="filter-pill${state.poolFilter === 'all' ? ' active' : ''}" data-pool-filter="all">
          <span>全部跟进</span><span class="filter-pill__count">${state.leads.length}</span>
        </button>
        <button type="button" class="filter-pill${state.poolFilter === 'pool' ? ' active' : ''}" data-pool-filter="pool">
          <span>🏊 公海待抢单</span><span class="filter-pill__count">${poolCount}</span>
        </button>
        <button type="button" class="filter-pill${state.poolFilter === 'mine' ? ' active' : ''}" data-pool-filter="mine">
          <span>👤 我认领的</span>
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
    mountEl.querySelector('#leads-staff-handover-btn')?.addEventListener('click', openStaffHandoverModal);

    mountEl.querySelector('#leads-send-briefing-btn')?.addEventListener('click', async (ev) => {
      const btn = ev.currentTarget;
      btn.disabled = true;
      btn.textContent = '推送中…';
      try {
        const res = await StudioApi.sendDailyBriefing(true);
        const ch = res.channel === 'local_preview' ? '已生成站内早报留痕（可在店铺设置配置企微/Server酱自动推微信）' : `已通过 ${res.channel} 推送到老板微信`;
        showToast(`🌅 ${ch}`, 'success', 3800);
      } catch (err) {
        showToast(err.message || '推送经营早报失败', 'error');
      } finally {
        btn.disabled = false;
        btn.textContent = '📤 立即推送经营早报';
      }
    });

    mountEl.querySelector('#leads-reclaim-pool-btn')?.addEventListener('click', async (ev) => {
      const btn = ev.currentTarget;
      btn.disabled = true;
      try {
        const res = await StudioApi.reclaimStaleLeads(10);
        showToast(
          res.reclaimedCount > 0
            ? `⏱ 已将 ${res.reclaimedCount} 条超 10 分钟未跟进线索回收至公海池！`
            : '当前无超 10 分钟未跟进的超时线索',
          'success',
        );
        await refresh();
      } catch (err) {
        showToast(err.message || '公海回收巡检失败', 'error');
      } finally {
        btn.disabled = false;
      }
    });

    mountEl.querySelectorAll('[data-pool-filter]').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.poolFilter = btn.dataset.poolFilter || 'all';
        render();
      });
    });

    mountEl.querySelectorAll('[data-claim-lead]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const id = btn.dataset.claimLead;
        btn.disabled = true;
        try {
          await StudioApi.claimLead(id);
          showToast('⚡ 抢单成功！请于 10 分钟内联系跟进（超时将自动回流公海）', 'success', 3400);
          await refresh();
        } catch (err) {
          showToast(err.message || '抢单失败', 'error');
          btn.disabled = false;
        }
      });
    });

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
