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
  escHtml,
  showToast,
  openModal,
  closeModal,
} from './studio-api.js';

const RISK_META = {
  high: { label: '⚠️ 高风险变更', badge: 'badge--danger' },
  medium: { label: '中风险变更', badge: 'badge--warn' },
  low: { label: '常规变更', badge: 'badge--info' },
};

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
    busy: false,
    inputValue: '',
  };

  let recognition = null;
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

    const panel = openModal({
      title: '🛡️ 语音管店 · 红色边界 Diff 安全确认卡',
      variant: 'danger',
      bodyHtml: `
        <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;margin-bottom:12px;">
          <span class="badge ${riskInfo.badge}">${riskInfo.label}</span>
          <span style="font-size:12.5px;color:var(--danger);font-weight:700;">尚未写入数据库 · 确认后支持 30 秒一键撤销</span>
        </div>

        <div style="padding:10px 12px;border-radius:11px;background:var(--cream);margin-bottom:14px;font-size:14px;">
          <strong>老板原话：</strong>“${escHtml(preview.rawCommand)}”
        </div>

        ${diffs.length === 0
          ? `<div class="form-alert">
               未能匹配到可执行的商品或店铺配置项。请尝试包含具体款式名（如“把云朵沙发改成 4980”）或“把全店价格隐藏改为到店询价”、“把 AI 试摆先关掉”。
             </div>`
          : diffs.map((d) => {
              const dRisk = RISK_META[d.riskLevel] || RISK_META.medium;
              return `
                <div class="diff-card">
                  <div class="diff-card__head">
                    <strong style="font-size:15px;">${escHtml(d.targetName)}</strong>
                    <div style="display:flex;gap:5px;align-items:center;">
                      <span class="badge badge--neutral">${escHtml(d.actionLabel || d.action)}</span>
                      <span class="badge ${dRisk.badge}">${d.riskLevel === 'high' ? '高风险' : (d.riskLevel === 'low' ? '低风险' : '中风险')}</span>
                    </div>
                  </div>
                  <div class="diff-compare">
                    <div class="diff-before">
                      <div style="font-size:11px;opacity:0.75;text-decoration:none;">变更前</div>
                      ${escHtml(formatDiffStateValue(d.before))}
                    </div>
                    <div class="diff-arrow">──▶</div>
                    <div class="diff-after">
                      <div style="font-size:11px;opacity:0.8;">变更后</div>
                      ${escHtml(formatDiffStateValue(d.after))}
                    </div>
                  </div>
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
          ✅ 确认执行（${diffs.length} 项变更）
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
        applyBtn.textContent = `✅ 确认执行（${diffs.length} 项变更）`;
      }
    });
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

  function toggleVoiceRecognition() {
    const SpeechRec = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SpeechRec) {
      state.chipsExpanded = true;
      render();
      showToast('当前浏览器不支持原生麦克风转写，请直接点上方演示指令芯片或手输口语！', 'default', 3400);
      return;
    }

    if (state.listening && recognition) {
      try { recognition.stop(); } catch { /* ignore */ }
      state.listening = false;
      render();
      return;
    }

    recognition = new SpeechRec();
    recognition.lang = 'zh-CN';
    recognition.interimResults = false;
    recognition.maxAlternatives = 1;

    recognition.onstart = () => {
      state.listening = true;
      render();
      showToast('🎙 正在聆听老板指令，说完自动解析…');
    };
    recognition.onresult = (event) => {
      const transcript = event.results?.[0]?.[0]?.transcript || '';
      state.listening = false;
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
      state.chipsExpanded = true;
      render();
      showToast('语音识别未获取声音，可直接点演示芯片或手输', 'default');
    };
    recognition.onend = () => {
      state.listening = false;
      render();
    };

    try {
      recognition.start();
    } catch {
      state.listening = false;
      render();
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
          <button type="button" class="voice-mic-btn${state.listening ? ' listening' : ''}" id="voice-mic-trigger"
            title="按住或点击说管店指令" aria-label="语音管店麦克风">
            <svg class="ico"><use href="#i-mic"/></svg>
          </button>
          <input type="text" class="voice-input" id="voice-cmd-input"
            value="${escHtml(state.inputValue)}"
            placeholder="一句话管店：如“把云朵沙发改成 4980”或“把全店价格改到店询价”" />
          <button type="button" class="voice-chips-toggle" id="voice-toggle-chips-btn" title="展开/收起演示指令">
            ${state.chipsExpanded ? '收起' : '示例'}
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
    mountEl.querySelector('#voice-toggle-chips-btn')?.addEventListener('click', () => {
      state.chipsExpanded = !state.chipsExpanded;
      render();
    });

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
    clearUndoToast,
  };
}
