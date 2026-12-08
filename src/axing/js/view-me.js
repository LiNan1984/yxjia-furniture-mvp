// view-me.js — 我的：
// 1) 修复登录状态监听写反 Bug；
// 2) 去掉暴露「体验版 123456」的减信任文案，改为真实「获取验证码」倒计时流程；
// 3) 去掉老旧硬跳 /my-orders 导致掉出展厅的断裂体验，在多租户下页内展示本租户的预约/小样/视频看厂/选配单/试摆记录（严格私域物理隔离）；
// 4) 内置「大字长辈模式」开关与动态品牌门店卡。

const LEAD_TYPE_LABEL = {
  appointment: '到店预约',
  swatch_sample: '实物小样申领',
  live_walk: '视频看厂预约',
  spec_confirm: '防呆选配确认单',
  order_intent: '价格解锁/意向咨询',
  tryon_radar: '客厅试摆记录',
};

function currentStore(ctx) {
  const b = ctx.brand || (ctx.ui && ctx.ui.getBrandConfig && ctx.ui.getBrandConfig()) || {};
  return {
    name: b.tenantName || '银杏家具体验店',
    address: b.address || '陕西省商洛市柞水县乾佑街道农机路河西',
    phone: b.phone || '13359140982',
    hours: b.hours || '9:00 – 20:00 全年无休',
    ipName: (b.avatar && b.avatar.name) || '阿杏',
  };
}

function entryRow(ctx, { icon, title, desc, onclick }) {
  const { el, icon: iconOf } = ctx.ui;
  const node = el('button.card', {
    type: 'button',
    onclick,
    style: 'display:flex;align-items:center;gap:12px;width:100%;min-height:60px;padding:14px 16px;text-align:left;' +
      'text-decoration:none;color:var(--c-charcoal);',
  }, [
    el('div', {
      style: 'width:38px;height:38px;border-radius:50%;flex:0 0 auto;display:flex;align-items:center;' +
        'justify-content:center;background:var(--c-brand-soft);color:var(--c-apricot-ink);',
    }, [iconOf(icon)]),
    el('div.grow', {}, [
      el('div', { text: title, style: 'font-size:14px;letter-spacing:.06em;' }),
      desc ? el('div.tiny.muted', { text: desc, style: 'margin-top:1px;line-height:1.6;' }) : null,
    ].filter(Boolean)),
    el('div.muted', { text: '›', style: 'font-size:20px;font-weight:200;line-height:1;' }),
  ]);
  return node;
}

function storeCard(ctx) {
  const { el, icon } = ctx.ui;
  const s = currentStore(ctx);
  return el('div.card', {}, [
    el('div.card__body.stack.stack--sm', {}, [
      el('div', { text: s.name, style: 'font-size:15px;letter-spacing:.08em;' }),
      el('div.tiny.muted', { text: s.address, style: 'line-height:1.8;' }),
      el('div.tiny.muted', { text: `营业 ${s.hours}` }),
      s.phone ? el('a.btn.btn--block', { href: `tel:${s.phone}` }, [icon('phone'), `打给店里 ${s.phone}`]) : null,
    ].filter(Boolean)),
  ]);
}

export async function mount(root, ctx) {
  const { el, icon, axingSay, avatar } = ctx.ui;
  const api = (ctx.api && ctx.api.api) || ctx.api || {};
  const cleanups = [];
  const stack = el('div.stack');
  root.appendChild(stack);

  // ---------- 顶部头像与说明 ----------
  const headerSlot = el('div');
  function paintHeader() {
    headerSlot.replaceChildren(el('div.row', {}, [
      avatar('lg'),
      el('div.grow', {}, [
        el('h2.sec-title', { text: '我的', style: 'font-size:21px;margin:2px 0 4px;' }),
        el('p.tiny.muted', { text: '登录后，方案、试摆图和预约记录都记在你手机号下' }),
      ]),
    ]));
  }
  paintHeader();
  stack.appendChild(headerSlot);

  // ---------- 登录 / 已登录 ----------
  const authSlot = el('div');
  stack.appendChild(authSlot);
  let smsTimer = null;
  let serverLoggedIn = false;

  const isDeCute = () => Boolean(
    ctx.brand && (ctx.brand.deCuteMode || (ctx.brand.avatar && ctx.brand.avatar.deCuteMode)),
  );

  function renderLoggedIn(phone) {
    const s = currentStore(ctx);
    authSlot.textContent = '';
    authSlot.appendChild(el('div.card', {}, [
      el('div.card__body.stack.stack--sm', {}, [
        el('div.row.row--between', {}, [
          el('div', {}, [
            el('div.tiny.muted', { text: '已登录', style: 'letter-spacing:.24em;' }),
            el('div', { text: phone, style: 'font-size:17px;letter-spacing:.08em;margin-top:2px;' }),
          ]),
          avatar('sm'),
        ]),
        axingSay(
          isDeCute()
            ? `已登录成功。您在本展厅的试摆方案、小样申领与预约记录均已同步至当前手机号。`
            : `登录好啦。您在本店的试摆方案、小样申领和预约记录，${s.ipName}都记在这个手机号下。`,
          { small: true },
        ),
        el('button.btn.btn--ghost.btn--block', {
          type: 'button',
          text: '退出登录',
          onclick: async () => {
            try { await api.logout(); } catch { /* ignore */ }
            serverLoggedIn = false;
            ctx.setState({ phone: '' });
            ctx.toast('已退出，本机不保留手机号了');
            renderLoggedOut();
            if (ctx.isMultiTenant) refreshTenantRecords();
          },
        }),
      ]),
    ]));
    if (ctx.isMultiTenant) refreshTenantRecords();
  }

  function renderLoggedOut() {
    authSlot.textContent = '';
    if (smsTimer) { clearInterval(smsTimer); smsTimer = null; }
    const phoneInput = el('input', { id: 'ax-me-phone', type: 'tel', placeholder: '11 位手机号', maxlength: '11', inputmode: 'numeric', autocomplete: 'tel' });
    const codeInput = el('input', { id: 'ax-me-code', type: 'text', placeholder: '6 位短信验证码', maxlength: '6', inputmode: 'numeric', style: 'flex:1;min-width:0;' });
    const sendCodeBtn = el('button.btn.btn--ghost', {
      type: 'button',
      text: '获取验证码',
      style: 'flex:0 0 auto;min-height:44px;padding:8px 14px;white-space:nowrap;',
    });
    const btn = el('button.btn.btn--apricot.btn--block.btn--lg', { type: 'button', id: 'ax-me-login', text: '登录' });
    const line = el('div.loading-line');
    let busy = false;

    sendCodeBtn.addEventListener('click', async () => {
      const phone = phoneInput.value.trim();
      if (!/^1[3-9]\d{9}$/.test(phone)) { ctx.toast('请先填写 11 位手机号'); phoneInput.focus(); return; }
      sendCodeBtn.disabled = true;
      try {
        const res = await api.sendCode(phone);
        const hintCode = res && (res.devCode || res.debugCode || res.code);
        ctx.toast(hintCode ? `短信验证码已发送（调试码：${hintCode}）` : '短信验证码已发送，请注意查收');
        let sec = 60;
        sendCodeBtn.textContent = `${sec}s 后重发`;
        smsTimer = setInterval(() => {
          sec -= 1;
          if (sec <= 0) {
            clearInterval(smsTimer);
            smsTimer = null;
            sendCodeBtn.disabled = false;
            sendCodeBtn.textContent = '获取验证码';
          } else {
            sendCodeBtn.textContent = `${sec}s 后重发`;
          }
        }, 1000);
      } catch (err) {
        sendCodeBtn.disabled = false;
        ctx.toast(ctx.humanError(err));
      }
    });

    async function submit() {
      if (busy) return;
      const phone = phoneInput.value.trim();
      const code = codeInput.value.trim();
      if (!/^1[3-9]\d{9}$/.test(phone)) { ctx.toast('手机号填 11 位数字'); phoneInput.focus(); return; }
      if (!code) { ctx.toast('请先获取并填写短信验证码'); codeInput.focus(); return; }
      busy = true;
      btn.disabled = true;
      btn.textContent = '正在登录…';
      line.textContent = '正在核对短信验证码…';
      try {
        const data = await api.login(phone, code);
        const realPhone = (data && data.user && data.user.phone) || phone;
        serverLoggedIn = true;
        ctx.setState({ phone: realPhone, isLeadUnlocked: true });
        ctx.toast(`登录成功，${realPhone}`);
        renderLoggedIn(realPhone);
      } catch (err) {
        ctx.toast(ctx.humanError(err));
        codeInput.focus();
      } finally {
        busy = false;
        btn.disabled = false;
        btn.textContent = '登录';
        line.textContent = '';
      }
    }

    btn.addEventListener('click', submit);
    codeInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') submit(); });

    authSlot.appendChild(el('div.card', {}, [
      el('div.card__body', {}, [
        el('div.field', {}, [el('span', { text: '手机号' }), phoneInput]),
        el('div.field', {}, [
          el('span', { text: '短信验证码' }),
          el('div.row', { style: 'gap:8px;' }, [codeInput, sendCodeBtn]),
        ]),
        btn,
        line,
        el('p.tiny.muted.center', {
          text: '不登录也能看家具、试摆、存方案；登录可解锁直享价并同步您的专属记录。',
          style: 'margin-top:12px;line-height:1.8;',
        }),
      ]),
    ]));
  }

  if (ctx.state.phone) renderLoggedIn(ctx.state.phone);
  else renderLoggedOut();

  const meReady = api.me().then((data) => {
    const p = data && data.user && data.user.phone;
    serverLoggedIn = Boolean(p);
    if (p && !ctx.state.phone) {
      ctx.setState({ phone: p, isLeadUnlocked: true });
      renderLoggedIn(p);
    }
    return serverLoggedIn;
  }).catch(() => {
    serverLoggedIn = false;
    return false;
  });

  // 修复原登录状态监听写反的 Bug：#ax-me-phone 存在意味着当前正显示「未登录表单」！
  cleanups.push(ctx.on('state:changed', (s) => {
    const showingLoginForm = Boolean(authSlot.querySelector('#ax-me-phone'));
    if (s.phone && showingLoginForm) renderLoggedIn(s.phone);
    if (!s.phone && !showingLoginForm) renderLoggedOut();
  }));

  // ---------- 长辈大字语音模式开关 ----------
  const elderlyBtn = el('button.btn.btn--ghost', {
    type: 'button',
    style: 'min-height:44px;padding:8px 16px;flex:0 0 auto;',
    onclick: () => {
      if (ctx.toggleElderlyMode) ctx.toggleElderlyMode();
      ctx.toast(ctx.isElderlyMode && ctx.isElderlyMode() ? '已开启大字长辈模式' : '已切换回标准字号');
    },
  });
  const syncElderlyBtn = () => {
    const on = Boolean(ctx.isElderlyMode && ctx.isElderlyMode());
    elderlyBtn.textContent = on ? '已开启 · 点此恢复' : '开启大字模式';
    elderlyBtn.className = on ? 'btn btn--apricot' : 'btn btn--ghost';
  };
  syncElderlyBtn();
  cleanups.push(ctx.on('elderly:changed', syncElderlyBtn));

  stack.appendChild(el('div.card', {}, [
    el('div.card__body.row.row--between', { style: 'gap:12px;' }, [
      el('div.grow', {}, [
        el('div', { text: '大字长辈模式', style: 'font-size:15px;font-weight:400;' }),
        el('div.tiny.muted', { text: '放大正文字号至 1.25 倍，增大按钮与电话显示，爸妈看图问价更轻松', style: 'margin-top:2px;' }),
      ]),
      elderlyBtn,
    ]),
  ]));

  // ---------- 多租户页内「本厂记录」（预约 / 小样 / 视频看厂 / 选配单 / 试摆记录） ----------
  const recordsSlot = el('div.stack.stack--sm');
  let activeRecordTab = 'leads';
  let refreshSeq = 0;

  async function loadGuestReceiptLeads() {
    const slug = (ctx.tenant && ctx.tenant.tenantSlug) || (ctx.brand && ctx.brand.tenantSlug) || '';
    const saved = typeof api.getSavedLeadReceipts === 'function'
      ? api.getSavedLeadReceipts(slug)
      : [];
    if (!saved.length || typeof api.getLeadByReceipt !== 'function') {
      return { leads: [], fromReceipts: true, savedCount: 0 };
    }
    const settled = await Promise.allSettled(
      saved.map((item) => {
        const token = typeof item === 'string' ? item : item.receiptToken;
        return api.getLeadByReceipt(token, slug);
      }),
    );
    const leads = [];
    const seenIds = new Set();
    settled.forEach((res, idx) => {
      if (res.status !== 'fulfilled' || !res.value) return;
      const lead = res.value.lead || res.value;
      if (!lead || typeof lead !== 'object') return;
      const id = lead.id || `rcpt-${idx}`;
      if (seenIds.has(id)) return;
      seenIds.add(id);
      const token = typeof saved[idx] === 'string' ? saved[idx] : saved[idx].receiptToken;
      leads.push({ ...lead, receiptToken: token, _fromReceipt: true });
    });
    return { leads, fromReceipts: true, savedCount: saved.length };
  }

  function renderLeadCard(l) {
    const typeKey = l.leadType || l.lead_type || 'appointment';
    const createdStr = (l.createdAt || l.created_at || '').slice(0, 10);
    const when = [l.visitDate || l.visit_date || createdStr, l.visitSlot || l.visit_slot]
      .filter(Boolean)
      .join(' ');
    const items = Array.isArray(l.intentItems) ? l.intentItems : [];
    const itemNames = items
      .map((x) => (typeof x === 'string' ? x : (x && (x.name || x.productName || x.productId))))
      .filter(Boolean);
    const whoLine = [l.customerName || l.customer_name, l.customerPhone || l.customer_phone]
      .filter(Boolean)
      .join(' · ');
    const statusText = l.status || '已收到';

    return el('div.card', {
      'data-lead-id': l.id || '',
      'data-lead-type': typeKey,
      'data-lead-source': l._fromReceipt ? 'receipt' : 'account',
    }, [
      el('div.card__body.stack.stack--sm', { style: 'gap:6px;' }, [
        el('div.row.row--between', { style: 'gap:8px;' }, [
          el('strong', { text: LEAD_TYPE_LABEL[typeKey] || '服务登记', style: 'font-size:14px;font-weight:500;' }),
          el('div.row', { style: 'gap:6px;align-items:center;' }, [
            l._fromReceipt
              ? el('span.tiny', {
                text: '游客回执',
                style: 'padding:2px 7px;border-radius:999px;background:var(--c-brand-soft);color:var(--c-apricot-ink);font-size:11px;',
              })
              : null,
            el('span.tiny.muted', { text: statusText }),
          ].filter(Boolean)),
        ]),
        el('div.tiny.muted', { text: `编号 ${l.id || '—'}${when ? ` · ${when}` : ''}` }),
        whoLine ? el('div.tiny.muted', { text: `留资信息：${whoLine}` }) : null,
        itemNames.length
          ? el('div.tiny.muted', { text: `意向款式：${itemNames.join('、')}` })
          : null,
        l.address ? el('div.tiny.muted', { text: `寄样/收件地址：${l.address}` }) : null,
        l.note ? el('div', { text: l.note, style: 'font-size:12.5px;color:var(--c-gray);line-height:1.5;' }) : null,
      ].filter(Boolean)),
    ]);
  }

  async function refreshTenantRecords() {
    if (!ctx.isMultiTenant) return;
    const seq = ++refreshSeq;
    recordsSlot.replaceChildren(el('div.loading-line', { text: '正在加载本展厅记录…' }));

    const tabs = el('div.ax-record-tabs', {}, [
      el('button.chip', {
        type: 'button',
        text: '预约 / 小样 / 看厂 / 选配',
        class: activeRecordTab === 'leads' ? 'active' : '',
        onclick: () => { activeRecordTab = 'leads'; refreshTenantRecords(); },
      }),
      el('button.chip', {
        type: 'button',
        text: '我的试摆记录',
        class: activeRecordTab === 'tryons' ? 'active' : '',
        onclick: () => { activeRecordTab = 'tryons'; refreshTenantRecords(); },
      }),
    ]);

    const body = el('div.stack.stack--sm');
    if (activeRecordTab === 'leads') {
      await meReady;
      if (seq !== refreshSeq) return;

      let visibleLeads = [];
      let loadedFromReceipts = false;

      if (serverLoggedIn) {
        try {
          const data = await api.myLeads(ctx.state.phone || '');
          const serverLeads = ((data && (data.leads || data.appointments)) || [])
            .filter((l) => (l.leadType || l.lead_type) !== 'tryon_radar');
          visibleLeads = serverLeads;
          // 同时合并本机刚提交但尚未关联手机号的游客回执，避免漏显
          const guestRes = await loadGuestReceiptLeads();
          const existingIds = new Set(visibleLeads.map((l) => l.id).filter(Boolean));
          guestRes.leads
            .filter((l) => (l.leadType || l.lead_type) !== 'tryon_radar' && (!l.id || !existingIds.has(l.id)))
            .forEach((l) => visibleLeads.push(l));
        } catch {
          const guestRes = await loadGuestReceiptLeads();
          visibleLeads = guestRes.leads.filter((l) => (l.leadType || l.lead_type) !== 'tryon_radar');
          loadedFromReceipts = true;
        }
      } else {
        // 未登录游客态：跳过会 401 的 /leads/mine，直接并发校验本机保存的 receiptTokens
        const guestRes = await loadGuestReceiptLeads();
        visibleLeads = guestRes.leads.filter((l) => (l.leadType || l.lead_type) !== 'tryon_radar');
        loadedFromReceipts = true;
      }

      if (seq !== refreshSeq) return;

      if (!visibleLeads.length) {
        body.appendChild(el('div.empty', {
          text: serverLoggedIn
            ? '在本展厅暂无预约、小样、视频看厂或选配确认记录'
            : '在本展厅暂无留资回执；提交预约/小样/看厂/选配单后可免登录直接在此查看回执，登录手机号可跨设备同步',
        }));
      } else {
        if (loadedFromReceipts) {
          body.appendChild(el('div.tiny.muted', {
            text: `已通过本机回执凭证为您拉取 ${visibleLeads.length} 条服务单（免登录可查，登录手机号可跨设备同步）`,
            style: 'line-height:1.6;',
          }));
        }
        visibleLeads.forEach((l) => body.appendChild(renderLeadCard(l)));
      }
    } else {
      try {
        const data = await api.listTryonJobs();
        if (seq !== refreshSeq) return;
        const jobs = (data && (data.jobs || data.tryons || (Array.isArray(data) ? data : []))) || [];
        if (!jobs.length) {
          body.appendChild(el('div.empty', { text: '还没有试摆记录，传一张客厅照马上试摆！' }));
        } else {
          jobs.slice(0, 10).forEach((j) => {
            const resUrl = j.resultImageUrl || j.result_image_url || '';
            const rUrl = j.roomUrl || j.room_url || '';
            body.appendChild(el('div.card', {}, [
              el('div.card__body.stack.stack--sm', { style: 'gap:8px;' }, [
                el('div.row.row--between', {}, [
                  el('span', { text: (j.createdAt || j.created_at || '').slice(0, 16).replace('T', ' '), style: 'font-size:12px;' }),
                  el('span.tiny.muted', { text: j.status === 'completed' ? '已完成' : (j.status || '处理中') }),
                ]),
                (resUrl || rUrl) ? el('div.ax-plan-thumbs', {}, [
                  resUrl ? el('div.ax-plan-thumb', {
                    onclick: () => ctx.ui.showImageModal({ title: '历史 AI 试摆图', dataUrl: resUrl, filename: `tryon-${j.id}.png` }),
                  }, [el('img', { src: resUrl, alt: '试摆图' }), el('span', { text: '试摆图' })]) : null,
                  rUrl ? el('div.ax-plan-thumb', {}, [el('img', { src: rUrl, alt: '原客厅' }), el('span', { text: '客厅原图' })]) : null,
                ].filter(Boolean)) : null,
                j.sizeCheckText ? el('div.tiny.muted', { text: j.sizeCheckText }) : null,
              ].filter(Boolean)),
            ]));
          });
        }
      } catch {
        body.appendChild(el('div.empty', { text: '暂未获取到试摆记录，快去试摆一张吧' }));
      }
    }

    if (seq !== refreshSeq) return;
    recordsSlot.replaceChildren(
      el('p.sec-eyebrow', { text: 'MY SHOWROOM RECORDS · 本展厅记录' }),
      tabs,
      body,
    );
  }

  if (ctx.isMultiTenant) {
    stack.appendChild(recordsSlot);
    refreshTenantRecords();

    // 《个保法》房间照留存与「一键删除我的房间照」卡片
    const privacyDescEl = el('div.tiny.muted', {
      text: '您上传的客厅照片仅用于本展厅试摆，90 天自动物理销毁，亦可随时一键彻底清除。',
      style: 'margin-top:2px;line-height:1.6;',
    });
    const delRoomsBtn = el('button.btn.btn--ghost', {
      type: 'button',
      id: 'ax-delete-my-rooms-btn',
      text: '一键删除我的房间照',
      style: 'min-height:44px;padding:8px 14px;flex:0 0 auto;color:#B83A2D;border-color:rgba(184,58,45,0.35);',
    });
    const refreshPrivacyStatus = async () => {
      if (typeof api.getPrivacyStatus !== 'function') return;
      try {
        const st = await api.getPrivacyStatus();
        const cnt = Number(st?.roomCount || 0);
        const days = Number(st?.retentionDays || 90);
        privacyDescEl.textContent = cnt > 0
          ? `当前已存 ${cnt} 张私人客厅照（超 ${days} 天自动物理销毁，点击右侧立即彻底清除）。`
          : `当前无存留私人客厅照（上传前需单独同意，超 ${days} 天自动物理销毁）。`;
      } catch { /* ignore */ }
    };
    delRoomsBtn.addEventListener('click', async () => {
      if (typeof api.deleteMyRooms !== 'function') return;
      delRoomsBtn.disabled = true;
      delRoomsBtn.textContent = '正在物理删除…';
      try {
        const res = await api.deleteMyRooms();
        ctx.roomFile = null;
        ctx.setState({ roomUrl: '', roomName: '' });
        ctx.toast(`已彻底删除 ${Number(res?.deletedRooms || 0)} 条房间记录与 ${Number(res?.deletedFiles || 0)} 个原图文件`);
        await refreshPrivacyStatus();
        await refreshTenantRecords();
      } catch (err) {
        ctx.toast(ctx.humanError(err));
      } finally {
        delRoomsBtn.disabled = false;
        delRoomsBtn.textContent = '一键删除我的房间照';
      }
    });
    stack.appendChild(el('div.card', {}, [
      el('div.card__body.row.row--between', { style: 'gap:12px;align-items:center;' }, [
        el('div.grow', {}, [
          el('div', { text: '隐私与客厅原图管理', style: 'font-size:15px;font-weight:400;' }),
          privacyDescEl,
        ]),
        delRoomsBtn,
      ]),
    ]));
    refreshPrivacyStatus();

    cleanups.push(ctx.on('lead:created', () => refreshTenantRecords()));
    cleanups.push(ctx.on('view:changed', (viewId) => {
      if (viewId === 'view-me') {
        refreshTenantRecords();
        refreshPrivacyStatus();
      }
    }));
  }

  // ---------- 页内快捷入口（彻底去除硬跳 /my-orders 导致跳出新界面的断裂体验，严格私域隔离） ----------
  const quickRows = [
    entryRow(ctx, { icon: 'spark', title: '我的搭配方案', desc: '查看已保存的试摆效果图、整屋组合总价与家庭投票', onclick: () => ctx.go('view-plans') }),
    entryRow(ctx, { icon: 'camera', title: 'AI 客厅试摆', desc: '传客厅照或用 3 秒样板间，实时卷帘对比效果', onclick: () => ctx.go('view-tryon') }),
    entryRow(ctx, { icon: 'calendar', title: '预约到店 / 查预约', desc: '约好哪天到店坐一坐，或查已有预约单', onclick: () => ctx.go('view-booking') }),
    entryRow(ctx, {
      icon: 'swatch',
      title: '申领皮布 / 木色实物小样',
      desc: '顺丰寄小样回家对自然光，零色差更放心',
      onclick: () => ctx.chat && ctx.chat.openConversionCard && ctx.chat.openConversionCard('swatch_sample'),
    }),
    entryRow(ctx, {
      icon: 'video',
      title: '预约视频看车间实物',
      desc: '连线展厅实拍按压回弹与实木内架',
      onclick: () => ctx.chat && ctx.chat.openConversionCard && ctx.chat.openConversionCard('factory_live_walk'),
    }),
  ];

  stack.appendChild(el('div', {}, [
    el('p.sec-eyebrow', { text: 'MY STUFF' }),
    el('div.stack.stack--sm', {}, quickRows),
  ]));

  // ---------- 动态门店信息 ----------
  const storeSlot = el('div');
  const paintStore = () => {
    storeSlot.replaceChildren(
      el('p.sec-eyebrow', { text: 'STORE' }),
      storeCard(ctx),
    );
  };
  paintStore();
  stack.appendChild(storeSlot);

  cleanups.push(ctx.on('brand:updated', () => {
    paintHeader();
    paintStore();
    if (ctx.state.phone) renderLoggedIn(ctx.state.phone);
  }));

  return () => {
    if (smsTimer) clearInterval(smsTimer);
    cleanups.forEach((fn) => { try { fn(); } catch { /* ignore */ } });
  };
}
