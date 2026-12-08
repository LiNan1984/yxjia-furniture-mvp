/**
 * 常驻底部「语音管店 Agent 条 + 红色 Diff 确认卡 + 30 秒倒计时撤销 Toast」
 *
 * Human-in-the-Loop 安全闭环：
 * 1. 麦克风 Web Speech API / 演示芯片 / 手输口语 → POST /api/studio/voice-admin/preview
 * 2. 弹出醒目红色边界 Diff 确认弹窗（变更前 ──▶ 变更后 + 风险等级）
 * 3. 点击「确认执行」→ POST /api/studio/voice-admin/apply → 弹出 30 秒倒计时撤销浮条
 * 4. 30 秒内点击撤销 → POST /api/studio/voice-admin/undo → 原样回滚并刷新视图
 */

import {
  StudioApi,
  apiRequest,
  escHtml,
  formatTimeAgo,
  showToast,
  openModal,
  closeModal,
} from './studio-api.js';

const RISK_META = {
  high: { label: '⚠️ 高风险变更', badge: 'badge--danger' },
  medium: { label: '中风险变更', badge: 'badge--warn' },
  low: { label: '常规变更', badge: 'badge--info' },
};

const OP_STATUS_META = {
  applied: { label: '已执行生效', badge: 'badge--success' },
  undone: { label: '已原样撤销', badge: 'badge--warn' },
  preview: { label: '仅预演未执行', badge: 'badge--neutral' },
  failed: { label: '执行失败', badge: 'badge--danger' },
};

function computePriceDeltaMeta(d) {
  if (!d || typeof d !== 'object') {
    return { isPriceChange: false, isPriceAnomaly: false, dropPct: null, changePct: null };
  }
  const hasFenPair = d.before && d.after
    && d.before.minRetailPriceFen !== undefined
    && d.after.minRetailPriceFen !== undefined;
  const isPriceChange = d.action === 'update_price' || hasFenPair;
  if (!isPriceChange) {
    return {
      isPriceChange: false,
      isPriceAnomaly: Boolean(d.priceAnomaly),
      dropPct: null,
      changePct: null,
    };
  }
  const oldFen = Number(d.before?.minRetailPriceFen);
  const newFen = Number(d.after?.minRetailPriceFen);
  let dropPct = null;
  let changePct = null;

  if (typeof d.dropPct === 'number' && Number.isFinite(d.dropPct)) {
    dropPct = Math.round(d.dropPct);
  } else if (typeof d.priceDropPct === 'number' && Number.isFinite(d.priceDropPct)) {
    dropPct = Math.round(d.priceDropPct);
  } else if (typeof d.dropRatio === 'number' && Number.isFinite(d.dropRatio)) {
    dropPct = Math.round(d.dropRatio * 100);
  } else if (Number.isFinite(oldFen) && oldFen > 0 && Number.isFinite(newFen)) {
    dropPct = Math.round(((oldFen - newFen) / oldFen) * 100);
  }

  if (Number.isFinite(oldFen) && oldFen > 0 && Number.isFinite(newFen)) {
    changePct = Math.round(((newFen - oldFen) / oldFen) * 100);
  } else if (dropPct !== null) {
    changePct = -dropPct;
  }

  const isPriceAnomaly = Boolean(
    d.priceAnomaly
    || (dropPct !== null && dropPct >= 30)
    || (changePct !== null && Math.abs(changePct) >= 50),
  );

  return { isPriceChange, isPriceAnomaly, dropPct, changePct };
}

function formatClockTime(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

function formatDiffStateValue(obj) {
  if (!obj || typeof obj !== 'object') return String(obj ?? '—');
  if (obj.displayPriceText !== undefined) {
    return obj.displayPriceText || `¥${Math.round((Number(obj.minRetailPriceFen) || 0) / 100)}`;
  }
  if (obj.status !== undefined) {
    const map = { on_sale: '在售中', off_shelf: '已下架', draft: '草稿箱' };
    return map[obj.status] || obj.status;
  }
  if (obj.mode !== undefined) {
    const modeMap = {
      public_retail: '公开零售价',
      l1_unlock_retail: '留资解锁直享价',
      l0_blind: 'L0 盲态隐藏价',
    };
    return `${modeMap[obj.mode] || obj.mode}${obj.l0Text ? `（${obj.l0Text}）` : ''}`;
  }
  if (obj.tryonEnabled !== undefined) {
    return obj.tryonEnabled ? 'AI 试摆：已开启' : 'AI 试摆：已暂停关闭';
  }
  if (obj.watermarkEnabled !== undefined) {
    return obj.watermarkEnabled ? '实名防盗水印：已开启' : '实名防盗水印：已关闭';
  }
  if (obj.showroomPasscode !== undefined) {
    return `私密馆口令：${obj.showroomPasscode || '未设置'}`;
  }
  if (Array.isArray(obj.highlights)) {
    return obj.highlights.length ? obj.highlights.slice(-2).join('；') : '无卖点标签';
  }
  return Object.entries(obj)
    .map(([k, v]) => `${k}: ${typeof v === 'object' ? JSON.stringify(v) : v}`)
    .join(' / ');
}

export function createVoiceAdminBar({ mountEl, getContext, onMutated }) {
  const state = {
    chipsExpanded: true,
    listening: false,
    recordingMode: '', // 'speech' | 'media_recorder'
    recordSec: 0,
    busy: false,
    inputValue: '',
  };

  let recognition = null;
  let mediaRecorder = null;
  let mediaStream = null;
  let recordedChunks = [];
  let recordTimer = null;
  let activeUndoTimer = null;
  let activeUndoEl = null;

  function buildDemoChips() {
    const ctx = getContext ? getContext() : {};
    const slug = ctx?.tenant?.slug || '';
    const firstSofaHint = slug === 'longjiang-muye'
      ? '把云朵沙发改成 4980'
      : slug === 'nankang-songhe'
        ? '把黑胡桃沙发改成 9800'
        : '把沙发改成 4980';

    return [
      { label: firstSofaHint, cmd: firstSofaHint },
      { label: '下架一款双人床', cmd: '把一款床下架了' },
      { label: '全店价格改到店询价', cmd: '把全店价格隐藏改为到店询价' },
      { label: '先关闭 AI 试摆', cmd: '把 AI 试摆先关掉' },
      { label: '沙发加防猫抓卖点', cmd: '给沙发加卖点：耐磨五万次防猫抓' },
    ];
  }

  function clearUndoToast() {
    if (activeUndoTimer) {
      clearInterval(activeUndoTimer);
      activeUndoTimer = null;
    }
    if (activeUndoEl) {
      activeUndoEl.remove();
      activeUndoEl = null;
    }
  }

  function showUndoCountdownToast({ opId, appliedCount, undoWindowSec = 30 }) {
    clearUndoToast();
    const root = document.getElementById('toast-root');
    if (!root) return;

    const totalSec = Math.max(5, Number(undoWindowSec) || 30);
    let remainSec = totalSec;

    const el = document.createElement('div');
    el.className = 'undo-toast';
    el.innerHTML = `
      <div class="undo-toast__row">
        <div>
          <strong style="font-size:14.5px;">✅ 已生效 ${appliedCount} 项管店变更</strong>
          <div style="font-size:12px;opacity:0.76;">如发现改错，可在倒计时内一键原样回滚</div>
        </div>
        <button type="button" class="undo-toast__btn" id="voice-undo-now-btn">
          <svg class="ico" style="width:16px;height:16px;"><use href="#i-undo"/></svg>
          <span id="voice-undo-label">撤销刚才的改动 (${remainSec}s)</span>
        </button>
      </div>
      <div class="undo-toast__bar">
        <div class="undo-toast__progress" id="voice-undo-progress" style="width:100%;"></div>
      </div>
    `;
    root.appendChild(el);
    activeUndoEl = el;

    const labelEl = el.querySelector('#voice-undo-label');
    const progEl = el.querySelector('#voice-undo-progress');
    const undoBtn = el.querySelector('#voice-undo-now-btn');

    activeUndoTimer = setInterval(() => {
      remainSec -= 1;
      if (remainSec <= 0) {
        clearUndoToast();
        return;
      }
      if (labelEl) labelEl.textContent = `撤销刚才的改动 (${remainSec}s)`;
      if (progEl) progEl.style.width = `${Math.max(0, (remainSec / totalSec) * 100)}%`;
    }, 1000);

    undoBtn?.addEventListener('click', async () => {
      undoBtn.disabled = true;
      if (labelEl) labelEl.textContent = '正在原样回滚…';
      try {
        await StudioApi.undoVoiceAdmin(opId);
        clearUndoToast();
        showToast('↩️ 已原样撤销刚才的全部修改！', 'success', 3200);
        if (typeof onMutated === 'function') await onMutated();
      } catch (err) {
        undoBtn.disabled = false;
        showToast(err.message || '撤销失败或已超过 30 秒有效期', 'error');
      }
    });
  }

  function openRedDiffConfirmModal(preview) {
    const diffs = Array.isArray(preview.diffs) ? preview.diffs : [];
    const riskInfo = RISK_META[preview.riskLevel] || RISK_META.medium;
    const unmatched = Array.isArray(preview.unmatchedClauses) ? preview.unmatchedClauses : [];
    const enrichedDiffs = diffs.map((d) => ({ diff: d, delta: computePriceDeltaMeta(d) }));
    const hasPriceAnomaly = enrichedDiffs.some((x) => x.diff.priceAnomaly === true || x.delta.isPriceAnomaly);
    const hasHighRisk = preview.riskLevel === 'high' || enrichedDiffs.some((x) => x.diff.riskLevel === 'high');
    const maxDropPct = enrichedDiffs.reduce((max, x) => {
      if (x.delta.dropPct !== null && x.delta.dropPct > max) return x.delta.dropPct;
      return max;
    }, 0);
    const showHighRiskBanner = hasPriceAnomaly || hasHighRisk;

    const panel = openModal({
      title: '🛡️ 语音管店 · 红色边界 Diff 安全确认卡',
      variant: 'danger',
      bodyHtml: `
        ${showHighRiskBanner ? `
          <div class="voice-high-risk-banner" role="alert" style="margin-bottom:14px;padding:12px 14px;border-radius:12px;background:#FFF1F0;border:2px solid var(--danger,#B83A2D);color:var(--danger,#B83A2D);font-size:13.5px;line-height:1.55;">
            <div style="font-weight:800;font-size:14.5px;margin-bottom:4px;">
              🚨 检测到高危或超大幅度调价（疑似少听零），请务必逐项核对金额后再确认！
            </div>
            ${maxDropPct > 0 ? `
              <div style="font-size:12.5px;font-weight:700;">
                本次最高单品降幅达
                <span style="display:inline-block;padding:1px 8px;border-radius:999px;background:var(--danger,#B83A2D);color:#FFFFFF;font-weight:800;margin:0 3px;">↓ 降幅 ${maxDropPct}%</span>
                ，请确认是否为真实促销价而非语音漏听“零”。
              </div>
            ` : `
              <div style="font-size:12.5px;font-weight:600;opacity:0.92;">
                本次指令包含全店价格策略或大额/批量高危改动，请仔细复核下方变更明细后再点击确认执行。
              </div>
            `}
          </div>
        ` : ''}

        <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;margin-bottom:12px;">
          <span class="badge ${riskInfo.badge}">${riskInfo.label}</span>
          <span style="font-size:12.5px;color:var(--danger);font-weight:700;">尚未写入数据库 · 确认后支持 30 秒一键撤销</span>
        </div>

        <div style="padding:10px 12px;border-radius:11px;background:var(--cream);margin-bottom:14px;font-size:14px;">
          <strong>老板原话：</strong>“${escHtml(preview.rawCommand)}”
        </div>

        ${enrichedDiffs.length === 0
          ? `<div class="form-alert">
               未能匹配到可执行的商品或店铺配置项。请尝试包含具体款式名（如“把云朵沙发改成 4980”）或“把全店价格隐藏改为到店询价”、“把 AI 试摆先关掉”。
             </div>`
          : enrichedDiffs.map(({ diff: d, delta }) => {
              const isCardHighRisk = d.riskLevel === 'high' || d.priceAnomaly === true || delta.isPriceAnomaly;
              const dRisk = RISK_META[isCardHighRisk ? 'high' : (d.riskLevel || 'medium')] || RISK_META.medium;
              const dropBadgeHtml = delta.dropPct !== null && delta.dropPct > 0
                ? `<span class="badge badge--danger" style="font-weight:800;">↓ 降幅 ${delta.dropPct}%${(d.priceAnomaly || delta.isPriceAnomaly) ? ' · 疑似少听零' : ''}</span>`
                : (delta.changePct !== null && delta.changePct > 0
                  ? `<span class="badge ${delta.isPriceAnomaly ? 'badge--danger' : 'badge--warn'}" style="font-weight:700;">↑ 涨幅 +${delta.changePct}%</span>`
                  : '');
              const cardBorderStyle = isCardHighRisk
                ? 'border:2px solid var(--danger,#B83A2D);background:#FFFBFB;'
                : '';
              const anomalyNote = d.anomalyReason || d.warning || ((d.priceAnomaly || delta.isPriceAnomaly) && delta.dropPct > 0
                ? `⚠️ 价格骤降 ${delta.dropPct}%（疑似少听一位零），请重点复核最终金额！`
                : '');
              return `
                <div class="diff-card" style="${cardBorderStyle}">
                  <div class="diff-card__head" style="flex-wrap:wrap;">
                    <strong style="font-size:15px;">${escHtml(d.targetName)}</strong>
                    <div style="display:flex;gap:5px;align-items:center;flex-wrap:wrap;">
                      ${dropBadgeHtml}
                      <span class="badge badge--neutral">${escHtml(d.actionLabel || d.action)}</span>
                      <span class="badge ${dRisk.badge}">${isCardHighRisk ? '高风险' : (d.riskLevel === 'low' ? '低风险' : '中风险')}</span>
                    </div>
                  </div>
                  <div class="diff-compare">
                    <div class="diff-before">
                      <div style="font-size:11px;opacity:0.75;text-decoration:none;">变更前</div>
                      ${escHtml(formatDiffStateValue(d.before))}
                    </div>
                    <div class="diff-arrow">──▶</div>
                    <div class="diff-after">
                      <div style="font-size:11px;opacity:0.8;">变更后${delta.dropPct !== null && delta.dropPct > 0 ? `（降幅 -${delta.dropPct}%）` : ''}</div>
                      ${escHtml(formatDiffStateValue(d.after))}
                    </div>
                  </div>
                  ${anomalyNote ? `<div style="margin-top:8px;padding:6px 10px;border-radius:8px;background:var(--danger-bg,#FFF1F0);color:var(--danger,#B83A2D);font-size:12.5px;font-weight:700;">${escHtml(anomalyNote)}</div>` : ''}
                  ${d.summary ? `<div style="margin-top:8px;font-size:12.5px;color:var(--gray);">${escHtml(d.summary)}</div>` : ''}
                </div>
              `;
            }).join('')
        }

        ${unmatched.length > 0 ? `
          <div style="padding:9px 12px;border-radius:10px;background:var(--warn-bg);color:var(--warn);font-size:12.5px;">
            注：以下片段未匹配到对应商品或开关，已自动跳过：${escHtml(unmatched.join('；'))}
          </div>
        ` : ''}
      `,
      footerHtml: `
        <button type="button" class="btn btn--outline" data-modal-close>取消放弃</button>
        <button type="button" class="btn btn--danger" id="voice-diff-apply-btn" ${diffs.length === 0 ? 'disabled' : ''}>
          ${showHighRiskBanner ? `⚠️ 我已逐项核对金额 · 确认执行（${diffs.length} 项）` : `✅ 确认执行（${diffs.length} 项变更）`}
        </button>
      `,
    });

    if (!panel) return;
    const applyBtn = panel.querySelector('#voice-diff-apply-btn');
    applyBtn?.addEventListener('click', async () => {
      applyBtn.disabled = true;
      applyBtn.textContent = '正在原子落库…';
      try {
        const applied = await StudioApi.applyVoiceAdmin(preview.opId);
        closeModal();
        state.inputValue = '';
        render();
        showUndoCountdownToast({
          opId: applied.opId || preview.opId,
          appliedCount: applied.appliedCount || diffs.length,
          undoWindowSec: applied.undoWindowSec || 30,
        });
        if (typeof onMutated === 'function') await onMutated();
      } catch (err) {
        showToast(err.message || '执行变更失败', 'error');
        applyBtn.disabled = false;
        applyBtn.textContent = showHighRiskBanner
          ? `⚠️ 我已逐项核对金额 · 确认执行（${diffs.length} 项）`
          : `✅ 确认执行（${diffs.length} 项变更）`;
      }
    });
  }

  async function fetchVoiceHistory(limit = 20) {
    if (typeof StudioApi.getVoiceAdminHistory === 'function') {
      const res = await StudioApi.getVoiceAdminHistory(limit);
      return Array.isArray(res) ? res : (res?.ops || res?.history || res?.items || []);
    }
    const res = await apiRequest(`/api/studio/voice-admin/history?limit=${encodeURIComponent(limit)}`);
    const payload = res?.data || res || {};
    return Array.isArray(payload) ? payload : (payload.ops || payload.history || payload.items || []);
  }

  async function openVoiceHistoryModal() {
    const panel = openModal({
      title: '📜 语音管店 · 最近 20 条审计记录',
      bodyHtml: `<div style="padding:26px 12px;text-align:center;color:var(--gray);font-size:13.5px;">正在加载语音管店审计记录…</div>`,
      footerHtml: `
        <button type="button" class="btn btn--outline" id="voice-history-refresh-btn">刷新</button>
        <button type="button" class="btn btn--primary" data-modal-close>关闭</button>
      `,
    });
    if (!panel) return;

    const bodyEl = panel.querySelector('.modal-body');
    const refreshBtn = panel.querySelector('#voice-history-refresh-btn');

    const loadAndPaint = async () => {
      if (refreshBtn) refreshBtn.disabled = true;
      if (bodyEl) {
        bodyEl.innerHTML = `<div style="padding:26px 12px;text-align:center;color:var(--gray);font-size:13.5px;">正在拉取最近 20 条审计记录…</div>`;
      }
      try {
        const ops = (await fetchVoiceHistory(20)).slice(0, 20);
        if (!bodyEl) return;
        if (!ops.length) {
          bodyEl.innerHTML = `
            <div style="padding:28px 16px;text-align:center;color:var(--gray);font-size:13.5px;line-height:1.7;">
              暂无语音管店执行或撤销记录。<br/>
              说出或点击底部指令芯片后，每次预演、确认生效与 30 秒撤销都会自动记录在此。
            </div>
          `;
          return;
        }
        bodyEl.innerHTML = ops.map((op) => {
          const st = OP_STATUS_META[op.status] || { label: op.status || '未知', badge: 'badge--neutral' };
          const diffs = Array.isArray(op.diffs) ? op.diffs : [];
          const opId = op.opId || op.id || '';
          const timeRef = op.appliedAt || op.createdAt || '';
          const canUndoNow = op.status === 'applied'
            && op.undoDeadline
            && new Date(op.undoDeadline).getTime() > Date.now();
          const remainSec = canUndoNow
            ? Math.max(1, Math.ceil((new Date(op.undoDeadline).getTime() - Date.now()) / 1000))
            : 0;

          return `
            <div class="diff-card" style="border-color:rgba(44,44,44,0.12);margin-bottom:10px;">
              <div class="diff-card__head" style="flex-wrap:wrap;margin-bottom:6px;">
                <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
                  <span class="badge ${st.badge}">${escHtml(st.label)}</span>
                  <span style="font-size:12px;color:var(--gray);">${escHtml(formatTimeAgo(timeRef))} · ${escHtml(formatClockTime(timeRef))}</span>
                </div>
                <div style="display:flex;align-items:center;gap:6px;">
                  ${canUndoNow ? `<button type="button" class="btn btn--danger" data-history-undo="${escHtml(opId)}" style="min-height:30px;padding:3px 10px;font-size:12px;">撤销 (${remainSec}s)</button>` : ''}
                  <span style="font-size:11px;color:var(--gray);font-family:monospace;">#${escHtml(String(opId).slice(-6))}</span>
                </div>
              </div>
              <div style="font-size:13.5px;font-weight:600;color:var(--charcoal);margin-bottom:${diffs.length ? '8px' : '0'};">
                “${escHtml(op.rawCommand || '（无原话记录）')}”
              </div>
              ${diffs.length ? `
                <div style="display:flex;flex-direction:column;gap:6px;">
                  ${diffs.map((d) => {
                    const delta = computePriceDeltaMeta(d);
                    const pctTag = delta.dropPct !== null && delta.dropPct > 0
                      ? `<span class="badge badge--danger" style="font-size:11px;">↓${delta.dropPct}%</span>`
                      : '';
                    return `
                      <div style="padding:7px 9px;border-radius:9px;background:var(--cream,#F5F2EE);font-size:12.5px;line-height:1.5;">
                        <div style="display:flex;align-items:center;justify-content:space-between;gap:6px;flex-wrap:wrap;">
                          <strong>${escHtml(d.targetName || d.targetId || '店铺配置')}</strong>
                          <div style="display:flex;gap:4px;align-items:center;">
                            ${pctTag}
                            <span class="badge badge--neutral" style="font-size:11px;">${escHtml(d.actionLabel || d.action || '')}</span>
                          </div>
                        </div>
                        <div style="margin-top:3px;color:var(--gray);">
                          <span style="text-decoration:line-through;opacity:0.8;">${escHtml(formatDiffStateValue(d.before))}</span>
                          <span style="color:var(--danger);font-weight:700;margin:0 5px;">→</span>
                          <span style="color:var(--charcoal);font-weight:600;">${escHtml(formatDiffStateValue(d.after))}</span>
                        </div>
                      </div>
                    `;
                  }).join('')}
                </div>
              ` : `<div style="font-size:12px;color:var(--gray);">无可执行变更项</div>`}
            </div>
          `;
        }).join('');

        bodyEl.querySelectorAll('[data-history-undo]').forEach((btn) => {
          btn.addEventListener('click', async () => {
            const targetOpId = btn.dataset.historyUndo;
            if (!targetOpId) return;
            btn.disabled = true;
            btn.textContent = '撤销中…';
            try {
              await StudioApi.undoVoiceAdmin(targetOpId);
              clearUndoToast();
              showToast('↩️ 已原样撤销该条管店操作！', 'success', 3000);
              if (typeof onMutated === 'function') await onMutated();
              await loadAndPaint();
            } catch (err) {
              showToast(err.message || '撤销失败或已超过 30 秒有效期', 'error');
              await loadAndPaint();
            }
          });
        });
      } catch (err) {
        if (bodyEl) {
          bodyEl.innerHTML = `<div class="form-alert">历史审计记录加载失败：${escHtml(err.message || '网络异常')}</div>`;
        }
      } finally {
        if (refreshBtn) refreshBtn.disabled = false;
      }
    };

    refreshBtn?.addEventListener('click', loadAndPaint);
    await loadAndPaint();
  }

  async function submitPreview(rawCommand) {
    const cmd = String(rawCommand || state.inputValue || '').trim();
    if (!cmd) {
      showToast('请先说出或输入一条管店指令', 'error');
      return;
    }
    state.busy = true;
    state.inputValue = cmd;
    render();
    try {
      const preview = await StudioApi.previewVoiceAdmin(cmd);
      openRedDiffConfirmModal(preview);
    } catch (err) {
      showToast(err.message || '指令解析失败', 'error');
    } finally {
      state.busy = false;
      render();
    }
  }

  function cleanupMediaRecorder() {
    if (recordTimer) {
      clearInterval(recordTimer);
      recordTimer = null;
    }
    if (mediaStream) {
      try { mediaStream.getTracks().forEach((t) => t.stop()); } catch { /* ignore */ }
      mediaStream = null;
    }
    mediaRecorder = null;
    recordedChunks = [];
    state.recordSec = 0;
  }

  async function uploadAndTranscribeAudio(blob, filename = 'voice.webm') {
    if (!blob || blob.size === 0) {
      showToast('录音内容为空，请靠近麦克风重说一次', 'error');
      return;
    }
    state.busy = true;
    render();
    showToast('🔊 正在方言转写语音指令…', 'default', 2400);
    try {
      const res = await StudioApi.transcribeVoiceAdmin(blob, { filename, autoPreview: true });
      const transcript = String(res?.text || res?.transcript || '').trim();
      if (!transcript) {
        showToast(res?.hint || '没有听清人声，请靠近麦克风重试或直接输入文字', 'default', 3400);
        return;
      }
      state.inputValue = transcript;
      render();
      if (res.preview && res.preview.opId) {
        openRedDiffConfirmModal(res.preview);
      } else {
        await submitPreview(transcript);
      }
    } catch (err) {
      showToast(err.message || '语音转写失败，可直接手输文字指令', 'error', 3600);
    } finally {
      state.busy = false;
      render();
    }
  }

  function pickRecorderMimeType() {
    if (typeof MediaRecorder === 'undefined' || typeof MediaRecorder.isTypeSupported !== 'function') return '';
    const candidates = [
      'audio/webm;codecs=opus',
      'audio/webm',
      'audio/mp4',
      'audio/ogg;codecs=opus',
      'audio/wav',
    ];
    return candidates.find((t) => MediaRecorder.isTypeSupported(t)) || '';
  }

  async function startServerAsrRecording() {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia || typeof MediaRecorder === 'undefined') {
      // 极老安卓/无录音能力兜底：触发系统音频选择/录音文件上传并展开快捷芯片
      state.chipsExpanded = true;
      render();
      const fileInput = mountEl?.querySelector('#voice-audio-file-input');
      if (fileInput) {
        showToast('当前环境无麦克风录音权限，可直接选择语音文件或点演示指令', 'default', 3200);
        fileInput.click();
      } else {
        showToast('当前浏览器不支持录音，请点上方演示指令或直接打字', 'default', 3200);
      }
      return;
    }

    try {
      mediaStream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const mimeType = pickRecorderMimeType();
      recordedChunks = [];
      mediaRecorder = mimeType ? new MediaRecorder(mediaStream, { mimeType }) : new MediaRecorder(mediaStream);

      mediaRecorder.ondataavailable = (ev) => {
        if (ev.data && ev.data.size > 0) recordedChunks.push(ev.data);
      };
      mediaRecorder.onstop = () => {
        const type = mediaRecorder?.mimeType || mimeType || 'audio/webm';
        const ext = type.includes('mp4') ? 'm4a' : (type.includes('ogg') ? 'ogg' : (type.includes('wav') ? 'wav' : 'webm'));
        const blob = new Blob(recordedChunks, { type });
        state.listening = false;
        state.recordingMode = '';
        cleanupMediaRecorder();
        render();
        uploadAndTranscribeAudio(blob, `voice-${Date.now()}.${ext}`);
      };

      mediaRecorder.start();
      state.listening = true;
      state.recordingMode = 'media_recorder';
      state.recordSec = 0;
      render();
      showToast('🎙 微信方言录音中…说完再点一次麦克风即可识别', 'default', 2800);

      recordTimer = setInterval(() => {
        state.recordSec += 1;
        const micBtn = mountEl?.querySelector('#voice-mic-trigger');
        if (micBtn) micBtn.setAttribute('data-record-sec', String(state.recordSec));
        if (state.recordSec >= 25 && mediaRecorder && mediaRecorder.state === 'recording') {
          try { mediaRecorder.stop(); } catch { /* ignore */ }
        }
      }, 1000);
    } catch {
      cleanupMediaRecorder();
      state.listening = false;
      state.recordingMode = '';
      state.chipsExpanded = true;
      render();
      showToast('未获得麦克风权限，可直接点演示指令芯片或输入文字', 'default', 3200);
    }
  }

  function toggleVoiceRecognition() {
    if (state.listening) {
      if (state.recordingMode === 'media_recorder' && mediaRecorder && mediaRecorder.state === 'recording') {
        try { mediaRecorder.stop(); } catch { cleanupMediaRecorder(); state.listening = false; render(); }
        return;
      }
      if (recognition) {
        try { recognition.stop(); } catch { /* ignore */ }
      }
      state.listening = false;
      state.recordingMode = '';
      render();
      return;
    }

    const ua = String(navigator.userAgent || '');
    const isWeChatOrMobileWebView = /MicroMessenger|MQQBrowser|UCBrowser/i.test(ua);
    const SpeechRec = window.SpeechRecognition || window.webkitSpeechRecognition;

    // 微信内置浏览器或不支持原生 Web Speech API 时，优先走服务端 StepAudio 方言 ASR 录音上传链路
    if (isWeChatOrMobileWebView || !SpeechRec) {
      startServerAsrRecording();
      return;
    }

    recognition = new SpeechRec();
    recognition.lang = 'zh-CN';
    recognition.interimResults = false;
    recognition.maxAlternatives = 1;

    recognition.onstart = () => {
      state.listening = true;
      state.recordingMode = 'speech';
      render();
      showToast('🎙 正在聆听老板指令，说完自动解析…');
    };
    recognition.onresult = (event) => {
      const transcript = event.results?.[0]?.[0]?.transcript || '';
      state.listening = false;
      state.recordingMode = '';
      if (transcript) {
        state.inputValue = transcript;
        render();
        submitPreview(transcript);
      } else {
        render();
      }
    };
    recognition.onerror = () => {
      state.listening = false;
      state.recordingMode = '';
      // 原生 Web Speech 失败（如国产安卓内核假支持）自动回退到服务端 ASR 录音
      startServerAsrRecording();
    };
    recognition.onend = () => {
      if (state.recordingMode === 'speech') {
        state.listening = false;
        state.recordingMode = '';
        render();
      }
    };

    try {
      recognition.start();
    } catch {
      state.listening = false;
      state.recordingMode = '';
      startServerAsrRecording();
    }
  }

  function render() {
    if (!mountEl) return;
    const chips = buildDemoChips();

    mountEl.innerHTML = `
      <div class="voice-bar-shell">
        ${state.chipsExpanded ? `
          <div class="voice-bar-chips" aria-label="高频语音管店演示指令">
            ${chips.map((c) => `
              <button type="button" class="voice-demo-chip" data-voice-chip="${escHtml(c.cmd)}">💬 ${escHtml(c.label)}</button>
            `).join('')}
          </div>
        ` : ''}
        <div class="voice-bar-row">
          <input type="file" id="voice-audio-file-input" accept="audio/*,.wav,.mp3,.m4a,.ogg,.webm" style="display:none;" />
          <button type="button" class="voice-mic-btn${state.listening ? ' listening' : ''}" id="voice-mic-trigger"
            title="${state.listening ? '点击结束录音并转写' : '按住或点击说管店指令（微信内置浏览器支持方言录音转写）'}"
            aria-label="语音管店麦克风">
            ${state.listening && state.recordingMode === 'media_recorder'
              ? `<span style="font-size:11px;font-weight:800;">停</span>`
              : `<svg class="ico"><use href="#i-mic"/></svg>`}
          </button>
          <input type="text" class="voice-input" id="voice-cmd-input"
            value="${escHtml(state.inputValue)}"
            placeholder="一句话管店：如“把云朵沙发改成 4980”或“把全店价格改到店询价”" />
          <button type="button" class="voice-chips-toggle" id="voice-toggle-chips-btn" title="展开/收起演示指令">
            ${state.chipsExpanded ? '收起' : '示例'}
          </button>
          <button type="button" class="voice-chips-toggle" id="voice-history-btn" title="查看最近 20 条语音管店历史审计记录" aria-label="语音管店历史记录">
            历史
          </button>
          <button type="button" class="voice-send-btn" id="voice-preview-btn" ${state.busy ? 'disabled' : ''}>
            ${state.busy ? '解析…' : '核对改店'}
          </button>
        </div>
      </div>
    `;

    bindEvents();
  }

  function bindEvents() {
    mountEl.querySelector('#voice-mic-trigger')?.addEventListener('click', toggleVoiceRecognition);
    mountEl.querySelector('#voice-audio-file-input')?.addEventListener('change', (e) => {
      const f = e.target?.files?.[0];
      if (f) uploadAndTranscribeAudio(f, f.name || 'voice.wav');
      if (e.target) e.target.value = '';
    });
    mountEl.querySelector('#voice-toggle-chips-btn')?.addEventListener('click', () => {
      state.chipsExpanded = !state.chipsExpanded;
      render();
    });
    mountEl.querySelector('#voice-history-btn')?.addEventListener('click', openVoiceHistoryModal);

    const inp = mountEl.querySelector('#voice-cmd-input');
    inp?.addEventListener('input', (e) => {
      state.inputValue = e.target.value;
    });
    inp?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        submitPreview(inp.value);
      }
    });

    mountEl.querySelector('#voice-preview-btn')?.addEventListener('click', () => {
      submitPreview(inp?.value || state.inputValue);
    });

    mountEl.querySelectorAll('[data-voice-chip]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const cmd = btn.dataset.voiceChip;
        state.inputValue = cmd;
        render();
        submitPreview(cmd);
      });
    });
  }

  return {
    render,
    submitPreview,
    openVoiceHistoryModal,
    clearUndoToast,
  };
}
