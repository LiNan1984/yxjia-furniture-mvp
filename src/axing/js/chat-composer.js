// chat-composer.js — 底部语音优先输入栏 + ＋ 快捷服务抽屉。
// 分工：本文件管用户意图入口（打字/发送/相册/语音/快捷成交工具）；
// 消息上屏、流式渲染、成交三卡全部由 chat-core.js 承接。

export function initComposer(ctx) {
  const input = document.getElementById('composerInput');
  const sendBtn = document.getElementById('composerSend');
  const imgBtn = document.getElementById('composerImage');
  const voiceBtn = document.getElementById('composerVoice');
  const plusBtn = document.getElementById('composerPlus');
  const menuEl = document.getElementById('composerMenu');
  if (!input || !sendBtn || !imgBtn) return;

  const { el, icon } = ctx.ui;
  const DEFAULT_PLACEHOLDER = input.placeholder || '发消息或按住说话…';
  input.dataset.basePh = DEFAULT_PLACEHOLDER;
  const cleanups = [];
  const on = (node, evt, fn) => {
    node.addEventListener(evt, fn);
    cleanups.push(() => node.removeEventListener(evt, fn));
  };

  const setHidden = (node, hidden) => {
    node.hidden = hidden;
    node.style.display = hidden ? 'none' : '';
  };
  const syncSendVisibility = () => {
    const hasText = !!input.value.trim();
    setHidden(sendBtn, !hasText);
    setHidden(imgBtn, hasText);
  };

  const closeMenu = () => {
    if (menuEl) menuEl.hidden = true;
  };

  const buildMenu = () => {
    if (!menuEl) return;
    const items = [
      {
        ico: 'camera',
        label: '拍客厅照试摆',
        run: () => { closeMenu(); ctx.openUpload(); },
      },
      {
        ico: 'swatch',
        label: '免费领皮布小样',
        run: () => {
          closeMenu();
          if (ctx.chat && ctx.chat.openConversionCard) ctx.chat.openConversionCard('swatch_sample');
        },
      },
      {
        ico: 'video',
        label: '预约视频看车间',
        run: () => {
          closeMenu();
          if (ctx.chat && ctx.chat.openConversionCard) ctx.chat.openConversionCard('factory_live_walk');
        },
      },
      {
        ico: 'sliders',
        label: '贵妃位防呆确认单',
        run: () => {
          closeMenu();
          if (ctx.chat && ctx.chat.openConversionCard) ctx.chat.openConversionCard('spec_confirm_sheet');
        },
      },
      {
        ico: 'mic',
        label: '语音直接问',
        run: () => { closeMenu(); ctx.go('view-voice'); },
      },
      {
        ico: 'font',
        label: ctx.isElderlyMode && ctx.isElderlyMode() ? '恢复标准字号' : '大字长辈模式',
        run: () => {
          closeMenu();
          if (ctx.toggleElderlyMode) {
            ctx.toggleElderlyMode();
            ctx.toast(ctx.isElderlyMode() ? '已开启大字长辈模式' : '已切换回标准字号');
          }
        },
      },
    ];
    menuEl.replaceChildren(...items.map((it) => el('button.ax-plus-item', {
      type: 'button',
      role: 'menuitem',
      onclick: it.run,
    }, [icon(it.ico), el('span', { text: it.label })])));
  };

  // ---------- 发送：统一走 chat-core ----------
  const submit = () => {
    closeMenu();
    const text = input.value.trim();
    if (!text) return;
    input.value = '';
    syncSendVisibility();
    input.focus();
    ctx.chat.send(text);
  };

  on(input, 'input', syncSendVisibility);
  on(input, 'focus', closeMenu);
  on(input, 'keydown', (e) => {
    if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); submit(); }
  });
  on(sendBtn, 'click', submit);

  // ---------- 声波：跳语音导购 ----------
  if (voiceBtn) on(voiceBtn, 'click', () => { closeMenu(); ctx.go('view-voice'); });

  // ---------- 图片：统一开上传底部浮窗 ----------
  if (imgBtn) on(imgBtn, 'click', () => { closeMenu(); ctx.openUpload(); });

  // ---------- ＋：展开快捷成交与适老服务抽屉 ----------
  if (plusBtn) {
    on(plusBtn, 'click', (e) => {
      e.stopPropagation();
      if (!menuEl) { ctx.openUpload(); return; }
      const willOpen = menuEl.hidden;
      if (willOpen) buildMenu();
      menuEl.hidden = !willOpen;
    });
  }

  on(document, 'click', (e) => {
    if (!menuEl || menuEl.hidden) return;
    if (menuEl.contains(e.target) || (plusBtn && plusBtn.contains(e.target))) return;
    closeMenu();
  });

  // 切换页面或品牌更新时同步状态
  cleanups.push(ctx.on('view:changed', closeMenu));
  cleanups.push(ctx.on('brand:updated', (brand) => {
    const avName = (brand && brand.avatar && brand.avatar.name) || '阿杏';
    input.setAttribute('aria-label', `跟${avName}说话`);
    if (brand && brand.isMultiTenant) {
      const ph = `问${avName}款式、尺寸，或点左侧语音…`;
      input.dataset.basePh = ph;
      if (!input.readOnly) input.placeholder = ph;
    }
  }));

  // ---------- Composer 隐藏时收起软键盘 ----------
  const phone = document.getElementById('phone');
  if (phone && typeof MutationObserver === 'function') {
    const mo = new MutationObserver(() => {
      if (phone.dataset.composer !== 'on' && document.activeElement === input) input.blur();
      if (phone.dataset.composer !== 'on') closeMenu();
    });
    mo.observe(phone, { attributes: true, attributeFilter: ['data-composer'] });
    cleanups.push(() => mo.disconnect());
  }

  syncSendVisibility();

  return function cleanup() {
    cleanups.forEach((fn) => { try { fn(); } catch { /* ignore */ } });
  };
}
