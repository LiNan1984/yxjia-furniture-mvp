// view-plans.js — 我的方案：
// 修复保存方案漏传 compositionUrl/roomUrl + 支持多商品组合清单算总价 + 家庭群对比长图 + 分享链接页内家人投票点赞。
import { COLOR_SWATCHES } from './furniture.js';

const MATERIAL_LABELS = {
  fabric: '布艺', tech: '科技布', leather: '真皮', wood: '实木', mdf: '密度板',
};

function todayLabel() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}.${p(d.getMonth() + 1)}.${p(d.getDate())}`;
}

function resolveColor(raw) {
  const v = typeof raw === 'string' ? raw.trim() : '';
  if (!v) return null;
  const byHex = COLOR_SWATCHES.find((c) => c.hex.toLowerCase() === v.toLowerCase());
  if (byHex) return { label: byHex.name, hex: byHex.hex };
  const byName = COLOR_SWATCHES.find((c) => c.name === v);
  if (byName) return { label: byName.name, hex: byName.hex };
  const byId = COLOR_SWATCHES.find((c) => c.id === v);
  if (byId) return { label: byId.name, hex: byId.hex };
  return { label: v, hex: null };
}

function colorDot(ctx, color) {
  const { el } = ctx.ui;
  const isHex = typeof color === 'string' && /^#[0-9a-fA-F]{3,8}$/.test(color.trim());
  if (!isHex) return null;
  return el('span', {
    style: 'width:14px;height:14px;border-radius:50%;flex:0 0 auto;display:inline-block;' +
      `border:1px solid rgba(44,44,44,.18);background:${color.trim()};`,
  });
}

function tag(ctx, text, color) {
  const { el } = ctx.ui;
  const dot = colorDot(ctx, color);
  return el('span.chip', {
    style: 'font-size:11px;padding:5px 11px;display:inline-flex;align-items:center;gap:6px;' +
      'border-color:rgba(217,212,205,.9);color:var(--c-charcoal);cursor:default;',
  }, dot ? [dot, el('span', { text })] : [text]);
}

function shareLinkForToken(token) {
  if (!token) return `${window.location.origin}${window.location.pathname}`;
  const url = new URL(window.location.href);
  url.searchParams.set('share', token);
  url.hash = '';
  return url.toString();
}

export async function mount(root, ctx) {
  const { el, icon, parsePrice, priceText } = ctx.ui;
  const api = (ctx.api && ctx.api.api) || ctx.api || {};
  const cleanups = [];
  const stack = el('div.stack');
  root.appendChild(stack);

  let style = {};
  cleanups.push(ctx.on('scene:style', (payload) => {
    if (payload && typeof payload === 'object') style = { ...style, ...payload };
  }));

  // ---------- 顶部说明 ----------
  stack.appendChild(el('div', {}, [
    el('p.sec-eyebrow', { text: 'MY PLANS' }),
    el('h2.sec-title', { text: '我的方案' }),
    el('p.sec-desc', { text: '把试摆效果图和看中的多件家具收成整屋方案，可算组合总价、发家庭群投票或预约到店。' }),
  ]));

  // ---------- 分享方案家庭投票卡（URL 带 ?share=<token> 时展示） ----------
  const sharedSlot = el('div');
  stack.appendChild(sharedSlot);

  async function loadSharedVoteCard(token) {
    if (!token || !ctx.isMultiTenant) return;
    sharedSlot.replaceChildren(el('div.loading-line', { text: '正在加载家人分享的搭配方案…' }));
    try {
      const data = await api.getSharedScene(token);
      const scene = (data && (data.scene || data)) || null;
      if (!scene) { sharedSlot.textContent = ''; return; }
      const items = Array.isArray(scene.items) ? scene.items : [];
      const votes = scene.votes || { like: 0, pass: 0 };
      let likeCount = Number(votes.like || votes.likes || 0);
      let passCount = Number(votes.pass || votes.maybe || 0);
      let voted = false;

      const likeLabel = el('span', { text: `喜欢这套 (${likeCount})` });
      const passLabel = el('span', { text: `再看看 (${passCount})` });

      const doVote = async (choice) => {
        if (voted) { ctx.toast('您已经投过票啦'); return; }
        try {
          const res = await api.voteSharedScene(token, { choice, vote: choice });
          const nextVotes = (res && (res.votes || (res.scene && res.scene.votes))) || null;
          if (nextVotes) {
            likeCount = Number(nextVotes.like || nextVotes.likes || likeCount);
            passCount = Number(nextVotes.pass || nextVotes.maybe || passCount);
          } else if (choice === 'like') likeCount += 1;
          else passCount += 1;
          voted = true;
          likeLabel.textContent = `喜欢这套 (${likeCount})`;
          passLabel.textContent = `再看看 (${passCount})`;
          ctx.toast('投票已记录，家人立刻能看到！');
        } catch (err) {
          ctx.toast(ctx.humanError(err));
        }
      };

      const compUrl = scene.compositionUrl || (items.find((i) => i.compositionUrl) || {}).compositionUrl || '';
      const rUrl = scene.roomUrl || (items.find((i) => i.roomUrl) || {}).roomUrl || '';

      sharedSlot.replaceChildren(el('div.ax-vote-card', {}, [
        el('p.sec-eyebrow', { text: 'FAMILY VOTE · 家庭群投票方案', style: 'margin:0;color:var(--c-apricot-ink);' }),
        el('strong', { text: scene.title || scene.name || '我家搭配方案', style: 'font-size:17px;font-weight:500;' }),
        (compUrl || rUrl) ? el('div.ax-plan-thumbs', {}, [
          compUrl ? el('div.ax-plan-thumb', {}, [el('img', { src: compUrl, alt: '试摆效果' }), el('span', { text: '试摆效果' })]) : null,
          rUrl ? el('div.ax-plan-thumb', {}, [el('img', { src: rUrl, alt: '客厅实拍' }), el('span', { text: '客厅原图' })]) : null,
        ].filter(Boolean)) : null,
        items.length ? el('div.stack.stack--sm', {}, items.map((it) => el('div.spec-row', { style: 'padding:6px 0;' }, [
          el('span', { text: it.productName || it.name || it.productId }),
          el('span', { text: priceText(it.productPrice || it.price) }),
        ]))) : null,
        el('div.row', { style: 'gap:8px;' }, [
          el('button.btn.btn--apricot.grow', { type: 'button', style: 'min-height:44px;', onclick: () => doVote('like') }, [icon('thumb'), likeLabel]),
          el('button.btn.btn--ghost.grow', { type: 'button', style: 'min-height:44px;', onclick: () => doVote('pass') }, [passLabel]),
        ]),
      ].filter(Boolean)));
    } catch {
      sharedSlot.textContent = '';
    }
  }

  if (ctx.tenant && ctx.tenant.shareToken) {
    loadSharedVoteCard(ctx.tenant.shareToken);
  }

  // ---------- 保存当前方案（支持多商品组合清单 + 试摆前后图） ----------
  const nameInput = el('input', { id: 'ax-pl-name', type: 'text', maxlength: '40', value: `我的家 · ${todayLabel()}` });
  const phoneInput = el('input', { id: 'ax-pl-phone', type: 'tel', placeholder: '11 位手机号（填了才好找回）', maxlength: '11', inputmode: 'numeric', value: ctx.state.phone || '' });
  const saveBtn = el('button.btn.btn--apricot.btn--block.btn--lg', { type: 'button', id: 'ax-pl-save', text: '保存当前方案' });
  const saveLine = el('div.loading-line');

  const currentBox = el('div.card');

  function getActiveBundleItems() {
    const list = Array.isArray(ctx.state.planItems) ? ctx.state.planItems.slice() : [];
    const s = ctx.state;
    if (s.productId && !list.some((x) => x.productId === s.productId)) {
      list.unshift({
        productId: s.productId,
        productName: s.productName || s.productId,
        productPrice: s.productPrice || '',
        productImage: s.productImage || '',
      });
    }
    return list;
  }

  function renderCurrent() {
    const s = ctx.state;
    const bundle = getActiveBundleItems();
    currentBox.textContent = '';
    const body = el('div.card__body.stack.stack--sm');

    // 预览已附带的客厅原图 & 最新试摆图
    if (s.lastTryonUrl || s.roomUrl) {
      body.appendChild(el('div.ax-plan-thumbs', {}, [
        s.lastTryonUrl ? el('div.ax-plan-thumb', {}, [
          el('img', { src: s.lastTryonUrl, alt: '最新试摆图' }),
          el('span', { text: '已附带试摆图' }),
        ]) : null,
        s.roomUrl ? el('div.ax-plan-thumb', {}, [
          el('img', { src: s.roomUrl, alt: '我的客厅' }),
          el('span', { text: '已附带客厅照' }),
        ]) : null,
      ].filter(Boolean)));
    }

    if (!bundle.length) {
      body.appendChild(el('div.row', { style: 'align-items:center;gap:12px;' }, [
        el('div', {
          style: 'width:56px;height:56px;border-radius:var(--radius-sm);flex:0 0 auto;background:var(--c-stone);display:flex;align-items:center;justify-content:center;',
        }, ['—']),
        el('div.grow', {}, [
          el('div', { text: '还没选家具', style: 'font-size:14px;letter-spacing:.06em;' }),
          el('div.tiny.muted', { text: '先在商品页或 3D 里挑一件，支持多件组合算总价', style: 'margin-top:2px;' }),
        ]),
      ]));
    } else {
      let totalYuan = 0;
      let pricedCount = 0;
      bundle.forEach((it) => {
        const pNum = parsePrice(it.productPrice);
        if (pNum != null) { totalYuan += pNum; pricedCount += 1; }
        body.appendChild(el('div.row', { style: 'align-items:center;gap:10px;' }, [
          el('div', {
            style: 'width:48px;height:48px;border-radius:var(--radius-sm);flex:0 0 auto;overflow:hidden;' +
              'background:var(--c-stone);display:flex;align-items:center;justify-content:center;',
          }, it.productImage ? [el('img', { src: it.productImage, alt: '', style: 'width:100%;height:100%;object-fit:cover;' })] : ['—']),
          el('div.grow', { style: 'min-width:0;' }, [
            el('div', { text: it.productName || it.productId, style: 'font-size:13.5px;line-height:1.45;' }),
            el('div.tiny.muted', { text: priceText(it.productPrice) }),
          ]),
          bundle.length > 1 ? el('button.btn.btn--ghost', {
            type: 'button',
            text: '移除',
            style: 'min-height:36px;padding:4px 10px;font-size:11px;',
            onclick: () => {
              const next = bundle.filter((x) => x.productId !== it.productId);
              ctx.setState({ planItems: next });
              if (ctx.state.productId === it.productId) {
                const head = next[0] || null;
                ctx.setState({
                  productId: head ? head.productId : null,
                  productName: head ? head.productName : null,
                  productPrice: head ? head.productPrice : null,
                  productImage: head ? head.productImage : null,
                });
              }
              renderCurrent();
            },
          }) : null,
        ].filter(Boolean)));
      });

      if (pricedCount > 0) {
        body.appendChild(el('div.row.row--between', {
          style: 'padding-top:8px;border-top:1px dashed rgba(217,212,205,.85);font-size:13px;',
        }, [
          el('span.muted', { text: `组合共 ${bundle.length} 件 · 预估总价` }),
          el('strong', { text: `¥${totalYuan.toLocaleString('zh-CN')} 起`, style: 'color:var(--c-apricot-ink);font-weight:500;' }),
        ]));
      }
    }

    body.appendChild(el('button.btn.btn--ghost.btn--block', {
      type: 'button',
      style: 'min-height:40px;padding:8px 12px;',
      onclick: () => ctx.go('view-products'),
    }, [icon('plus'), '再去商品页加一件凑组合']));

    currentBox.appendChild(body);
  }
  renderCurrent();
  cleanups.push(ctx.on('product:selected', renderCurrent));
  cleanups.push(ctx.on('state:changed', renderCurrent));

  async function save() {
    const bundle = getActiveBundleItems();
    if (!bundle.length) {
      ctx.toast('先挑一件家具再保存——去「商品」或「3D」看看');
      return;
    }
    const phone = phoneInput.value.trim();
    if (phone && !/^1[3-9]\d{9}$/.test(phone)) {
      ctx.toast('手机号填 11 位数字，不填也行');
      phoneInput.focus();
      return;
    }

    const items = bundle.map((it, idx) => {
      const entry = {
        productId: it.productId,
        productName: it.productName || undefined,
        productPrice: it.productPrice || undefined,
        productImage: it.productImage || undefined,
      };
      if (idx === 0) {
        if (style.color) entry.color = String(style.color).slice(0, 20);
        if (style.materialId) entry.materialId = String(style.materialId).slice(0, 20);
        // P0-5 核心修复：完整保存试摆合成图 + 顾客客厅原图！
        if (ctx.state.lastTryonUrl) entry.compositionUrl = ctx.state.lastTryonUrl;
        if (ctx.state.roomUrl) entry.roomUrl = ctx.state.roomUrl;
      }
      return entry;
    });

    saveBtn.disabled = true;
    saveBtn.textContent = '正在保存…';
    saveLine.textContent = '正在把方案和试摆图一起收好…';
    try {
      const data = await api.saveScene({
        name: nameInput.value.trim(),
        phone,
        roomUrl: ctx.state.roomUrl || '',
        items,
      });
      if (phone) ctx.setState({ phone });
      const saved = (data && data.scene) || null;
      ctx.toast(saved ? `已保存：${saved.name || saved.title || '我的方案'}` : '方案已保存');
      loadMine(phone || myPhoneForQuery());
    } catch (err) {
      ctx.toast(ctx.humanError(err));
    } finally {
      saveBtn.disabled = false;
      saveBtn.textContent = '保存当前方案';
      saveLine.textContent = '';
    }
  }
  saveBtn.addEventListener('click', save);

  stack.appendChild(el('div.card', {}, [
    el('div.card__body.stack', {}, [
      el('div.tiny.muted', { text: 'SAVE', style: 'letter-spacing:.24em;' }),
      currentBox,
      el('div.field', { style: 'margin-bottom:12px;' }, [el('span', { text: '方案名字' }), nameInput]),
      el('div.field', { style: 'margin-bottom:12px;' }, [el('span', { text: '手机号' }), phoneInput]),
      saveBtn,
      saveLine,
    ]),
  ]));

  // ---------- 我的方案列表 ----------
  const listSlot = el('div.stack.stack--sm');
  const listLoading = el('div.loading-line');
  let myListPhone = ctx.state.phone || '';

  function myPhoneForQuery() { return myListPhone; }

  async function loadMine(phoneArg) {
    const phone = (phoneArg || myListPhone || phoneInput.value || '').trim();
    if (!ctx.isMultiTenant && !/^1[3-9]\d{9}$/.test(phone)) {
      listSlot.textContent = '';
      listSlot.appendChild(el('div.empty', { text: '填一下手机号，把你保存的方案找出来' }));
      return;
    }
    if (phone && !/^1[3-9]\d{9}$/.test(phone)) {
      listSlot.textContent = '';
      listSlot.appendChild(el('div.empty', { text: '填一下 11 位手机号，把你保存的方案找出来' }));
      return;
    }
    myListPhone = phone;
    if (phone) phoneInput.value = phone;
    listLoading.textContent = '正在找你的方案…';
    listSlot.textContent = '';
    try {
      const data = await api.scenesByPhone(phone);
      const scenes = (data && data.scenes) || [];
      if (!scenes.length) {
        listSlot.appendChild(el('div.empty', { text: '还没有方案。上面选一件家具，点「保存当前方案」就有了。' }));
        return;
      }
      scenes.forEach((s) => listSlot.appendChild(sceneCard(s)));
    } catch (err) {
      listSlot.appendChild(el('div.empty', { text: ctx.humanError(err) }));
    } finally {
      listLoading.textContent = '';
    }
  }

  function sceneCard(scene) {
    const items = Array.isArray(scene.items) ? scene.items : [];
    const date = (scene.createdAt || scene.created_at || '').slice(0, 10);
    const shareToken = scene.shareToken || scene.share_token || '';
    const compUrl = scene.compositionUrl || (items.find((i) => i.compositionUrl) || {}).compositionUrl || '';
    const rUrl = scene.roomUrl || scene.room_url || (items.find((i) => i.roomUrl) || {}).roomUrl || '';
    const card = el('div.card');

    let totalYuan = 0;
    let pricedCount = 0;
    items.forEach((it) => {
      const n = parsePrice(it.productPrice || it.price);
      if (n != null) { totalYuan += n; pricedCount += 1; }
    });

    const head = el('div.card__body.row.row--between', { style: 'align-items:flex-start;gap:10px;' }, [
      el('div.grow', {}, [
        el('div', { text: scene.name || scene.title || '我的家', style: 'font-size:15px;letter-spacing:.06em;' }),
        el('div.tiny.muted', { text: [date, pricedCount ? `预估合计 ¥${totalYuan.toLocaleString('zh-CN')} 起` : ''].filter(Boolean).join(' · '), style: 'margin-top:2px;' }),
      ]),
      el('div.tiny.muted', { text: `${items.length} 件`, style: 'flex:0 0 auto;' }),
    ]);
    card.appendChild(head);

    const body = el('div', { style: 'padding:0 16px 16px;display:flex;flex-direction:column;gap:12px;' });

    // 渲染试摆效果图 + 原客厅图（支持点击放大）
    if (compUrl || rUrl) {
      const thumbPair = el('div.ax-plan-thumbs', {}, [
        compUrl ? el('div.ax-plan-thumb', {
          onclick: () => ctx.ui.showImageModal({ title: `${scene.name || '我的方案'} · 试摆效果图`, dataUrl: compUrl, filename: 'tryon-plan.png' }),
        }, [el('img', { src: compUrl, alt: '试摆效果图' }), el('span', { text: '试摆效果图' })]) : null,
        rUrl ? el('div.ax-plan-thumb', {
          onclick: () => ctx.ui.showImageModal({ title: `${scene.name || '我的方案'} · 原客厅实拍`, dataUrl: rUrl, filename: 'room-plan.png' }),
        }, [el('img', { src: rUrl, alt: '原客厅实拍' }), el('span', { text: '客厅原图' })]) : null,
      ].filter(Boolean));
      body.appendChild(thumbPair);
    }

    items.forEach((it) => {
      const tags = [];
      const c = resolveColor(it.color);
      if (c) tags.push(tag(ctx, `颜色 ${c.label}`, c.hex));
      if (it.materialId) tags.push(tag(ctx, MATERIAL_LABELS[it.materialId] || it.materialId));
      body.appendChild(el('div.row', { style: 'align-items:center;gap:10px;' }, [
        el('div', {
          style: 'width:44px;height:44px;border-radius:var(--radius-sm);flex:0 0 auto;overflow:hidden;' +
            'background:var(--c-stone);display:flex;align-items:center;justify-content:center;',
        }, it.productImage ? [el('img', { src: it.productImage, alt: '', style: 'width:100%;height:100%;object-fit:cover;' })] : ['—']),
        el('div.grow', { style: 'min-width:0;' }, [
          el('div', { text: it.productName || it.name || it.productId, style: 'font-size:13px;line-height:1.5;' }),
          tags.length ? el('div.row', { style: 'gap:6px;margin-top:4px;flex-wrap:wrap;' }, tags) : null,
        ].filter(Boolean)),
      ]));
    });
    card.appendChild(body);

    const ops = el('div', { style: 'padding:0 16px 16px;display:flex;gap:8px;flex-wrap:wrap;' }, [
      el('button.btn', {
        type: 'button',
        text: '接着看',
        style: 'flex:1;min-height:44px;',
        onclick: async () => {
          const first = items[0];
          if (!first) return;
          ctx.setState({
            productId: first.productId,
            productName: first.productName || null,
            productImage: first.productImage || null,
            productPrice: first.productPrice || null,
            roomUrl: rUrl || ctx.state.roomUrl,
            lastTryonUrl: compUrl || ctx.state.lastTryonUrl,
          });
          try {
            const data = await api.product(first.productId);
            if (data && data.product) ctx.pickProduct(data.product);
          } catch { /* ignore */ }
          ctx.go(compUrl ? 'view-tryon' : 'view-3d');
        },
      }),
      el('button.btn.btn--apricot', {
        type: 'button',
        style: 'flex:1;min-height:44px;',
        onclick: async () => {
          const first = items[0] || {};
          const link = shareLinkForToken(shareToken);
          const dataUrl = await ctx.ui.generateComparePoster({
            productName: items.map((i) => i.productName || i.productId).join(' + ') || scene.name || '整屋方案',
            productPrice: pricedCount ? `组合预估 ¥${totalYuan.toLocaleString('zh-CN')} 起` : (first.productPrice || '到店询价'),
            roomUrl: rUrl,
            resultUrl: compUrl || first.productImage || '',
            shareUrl: link,
            summaryNote: `家庭群投票方案：${scene.name || '我的家'}（共 ${items.length} 件）`,
          });
          ctx.ui.showImageModal({
            title: '家庭群对比投票长图',
            subtitle: shareToken ? '可下载长图或复制投票链接发到微信群让家人点赞！' : '可长按保存长图发到微信家庭群',
            dataUrl,
            filename: `家庭方案-${scene.id || 'plan'}.png`,
            shareUrl: link,
          });
        },
      }, [icon('share'), '发家庭群投票']),
      el('button.btn.btn--ghost', {
        type: 'button',
        text: '预约到店',
        style: 'flex:1;min-height:44px;',
        onclick: () => {
          const ids = items.map((it) => it.productId).filter(Boolean);
          if (ids.length) ctx.setState({ productIds: ids, productId: ids[0] });
          ctx.go('view-booking');
        },
      }),
    ]);
    card.appendChild(ops);
    return card;
  }

  stack.appendChild(el('div', {}, [
    el('p.sec-eyebrow', { text: 'SAVED' }),
    el('div.chip-row', { style: 'margin-bottom:12px;' }, [
      el('button.btn.btn--block', { type: 'button', text: '刷新我的方案', onclick: () => loadMine() }),
    ]),
    listLoading,
    listSlot,
  ]));

  if (/^1[3-9]\d{9}$/.test(ctx.state.phone || '') || ctx.isMultiTenant) {
    loadMine(ctx.state.phone || '');
  } else {
    listSlot.appendChild(el('div.empty', {
      text: '还没有方案。上面选一件家具，点「保存当前方案」，这儿就能翻到了。',
    }));
  }

  return () => cleanups.forEach((fn) => { try { fn(); } catch { /* ignore */ } });
}
