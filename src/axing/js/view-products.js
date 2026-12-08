// view-products.js — 挑选家具（P0 详情 pickProduct 修复 + 四层保密价解锁 + 动态防盗水印 + 私密新品馆口令解锁）

const CAT_LABEL = { sofa: '沙发', bed: '床', cabinet: '柜子', table: '桌几' };
const CAT_ORDER = ['sofa', 'bed', 'cabinet', 'table'];

function resolveApi(ctx) {
  const a = (ctx && ctx.api) || {};
  const wrapped = a.api;
  if (wrapped && typeof wrapped === 'object' && typeof wrapped.products === 'function') return wrapped;
  return typeof a.products === 'function' ? a : wrapped || a;
}

export async function mount(root, ctx) {
  const { icon, el, skeleton, productCard, parsePrice, priceText, makeWatermarkOverlay } = ctx.ui;
  const api = resolveApi(ctx);

  const PAGE_SIZE = 24;
  let all = [];
  let totalCount = 0;
  let categoryCounts = null;
  let hasMore = false;
  let nextOffset = 0;
  let loadingMore = false;
  let kwDebounceTimer = null;
  let fetchSeq = 0;
  let openId = ctx.state.inspectProductId || null;
  let cat = 'all';
  let maxPrice = null;
  let activePasscode = '';
  const selectedSkuByProduct = new Map();

  const bumpTouch = (node) => node.querySelectorAll('button').forEach((b) => {
    b.style.minHeight = '44px';
  });

  const specRow = (label, value) =>
    el('div.spec-row', {}, [el('span', { text: label }), el('span', { text: value })]);

  const skeletonCard = () => el('div.p-card', {}, [
    el('div.p-card__img', {}, [skeleton('position:absolute;inset:0;')]),
    el('div.p-card__body', {}, [
      skeleton('height:14px;width:82%;border-radius:4px;'),
      skeleton('height:11px;width:56%;border-radius:4px;'),
      skeleton('height:18px;width:42%;border-radius:4px;'),
    ]),
  ]);

  // ---------- 页面骨架 ----------
  root.appendChild(el('p.sec-eyebrow', { text: 'STEP 01 · 先看看店里的' }));
  root.appendChild(el('h2.sec-title', { text: '挑一件搬进你家' }));
  root.appendChild(el('p.sec-desc', {
    text: '看中了点「选它」或「详情」，再拍张客厅照，我帮你摆进去看看。',
  }));

  // 私密新品馆口令解锁条（仅多租户且存在私密款时展示）
  const passcodeSlot = el('div');
  root.appendChild(passcodeSlot);

  const kwInput = el('input', {
    type: 'search', placeholder: '搜一下：布艺沙发、黑胡桃、电视柜…', autocomplete: 'off',
  });
  kwInput.setAttribute('aria-label', '搜索家具');
  root.appendChild(el('label.field', {}, [el('span', { text: '找一找' }), kwInput]));

  const catRow = el('div.chip-row');
  root.appendChild(catRow);

  const priceLabel = el('span.tiny.muted', { text: '价格上限：不限' });
  const priceRange = el('input', { type: 'range', min: '0', max: '10000', step: '500', value: '10000' });
  priceRange.setAttribute('aria-label', '价格上限');
  priceRange.style.cssText = 'width:100%;min-height:44px;';
  root.appendChild(el('div.field', {}, [priceLabel, priceRange]));

  const statusLine = el('p.tiny.muted', { text: '' });
  const grid = el('div.p-grid');
  const loadingBox = el('div.p-grid');
  for (let i = 0; i < 6; i += 1) loadingBox.appendChild(skeletonCard());
  const emptyBox = el('div.empty', { text: '没有符合条件的家具，换个条件试试。', hidden: true });
  const loadMoreWrap = el('div', { style: 'margin-top:16px;text-align:center;', hidden: true });
  const loadMoreBtn = el('button.btn.btn--ghost.btn--block', {
    type: 'button',
    style: 'min-height:46px;',
    text: '加载更多商品',
  });
  loadMoreWrap.appendChild(loadMoreBtn);

  root.appendChild(statusLine);
  root.appendChild(loadingBox);
  root.appendChild(grid);
  root.appendChild(loadMoreWrap);
  root.appendChild(emptyBox);

  // 选中商品后浮出的大入口
  const actionBar = el('div.card', { hidden: true, style: 'margin-top:16px;' });
  const actionBody = el('div.card__body');
  actionBar.appendChild(actionBody);
  root.appendChild(actionBar);

  // ---------- 私密新品馆口令解锁条 ----------
  function renderPasscodeBar() {
    passcodeSlot.textContent = '';
    const hasLocked = Boolean(
      ctx.isMultiTenant
      && !ctx.state.passcodeUnlocked
      && ((ctx.brand && ctx.brand.hasLockedShowroom) || all.some((p) => p.showroomLocked)),
    );
    if (!hasLocked) return;

    const codeInput = el('input', {
      type: 'text',
      placeholder: '输入展厅口令看当季闭门新品（如 8899）',
      maxlength: '20',
      autocomplete: 'off',
    });
    const unlockBtn = el('button.btn.btn--apricot', {
      type: 'button',
      style: 'min-height:44px;padding:10px 16px;flex:0 0 auto;',
    }, [icon('key'), '解锁新品']);

    const doUnlock = async () => {
      const code = codeInput.value.trim();
      if (!code) { ctx.toast('请输入主理人提供的展厅口令'); codeInput.focus(); return; }
      unlockBtn.disabled = true;
      unlockBtn.textContent = '验证中…';
      try {
        await api.unlockPasscode(code);
        activePasscode = code;
        ctx.setState({ passcodeUnlocked: true });
        ctx.toast('私密新品馆已解锁（24 小时有效）');
        await reloadProducts();
      } catch (err) {
        ctx.toast(ctx.humanError(err));
      } finally {
        unlockBtn.disabled = false;
        unlockBtn.replaceChildren(icon('key'), document.createTextNode('解锁新品'));
      }
    };

    unlockBtn.addEventListener('click', doUnlock);
    codeInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') doUnlock(); });

    passcodeSlot.appendChild(el('div.ax-passcode-bar', {}, [
      el('div.row', { style: 'gap:6px;' }, [
        icon('key'),
        el('strong', { text: '输入展厅口令看当季新品', style: 'font-size:13px;font-weight:500;' }),
      ]),
      el('div.tiny.muted', { text: '原创闭门版型仅向授权访客开放，输入口令即可解锁高清实拍与规格。' }),
      el('div.ax-passcode-bar__row', {}, [codeInput, unlockBtn]),
    ]));
  }

  // ---------- L0 保密价快速留资解锁弹窗 ----------
  function openPriceUnlockModal(product) {
    const existing = document.getElementById('axModalRoot');
    if (existing) existing.remove();
    const close = () => modalRoot.remove();

    const nameInput = el('input', { type: 'text', placeholder: '怎么称呼您（选填）', maxlength: '20' });
    const phoneInput = el('input', {
      type: 'tel',
      placeholder: '请输入 11 位手机号立即解锁',
      maxlength: '11',
      inputmode: 'numeric',
      value: ctx.state.phone || '',
    });
    const submitBtn = el('button.btn.btn--apricot.btn--lg.btn--block', { type: 'button' }, [icon('lock'), '立即解锁厂价 / 指导价']);

    submitBtn.addEventListener('click', async () => {
      const phone = phoneInput.value.trim();
      const name = nameInput.value.trim() || '意向访客';
      if (!/^1[3-9]\d{9}$/.test(phone)) { ctx.toast('请输入 11 位手机号'); phoneInput.focus(); return; }
      submitBtn.disabled = true;
      submitBtn.textContent = '正在解锁…';
      try {
        await api.createLead({
          leadType: 'order_intent',
          customerName: name,
          customerPhone: phone,
          intentItems: product ? [{ productId: product.id, name: product.name }] : [],
          note: `留资解锁保密价：${(product && product.name) || '全店款式'}`,
        });
        ctx.setState({ phone, isLeadUnlocked: true });
        close();
        ctx.toast('已解锁工厂直享估价');
        await reloadProducts();
      } catch (err) {
        ctx.toast(ctx.humanError(err));
        submitBtn.disabled = false;
        submitBtn.replaceChildren(icon('lock'), document.createTextNode('立即解锁厂价 / 指导价'));
      }
    });

    const modal = el('div.ax-modal', {}, [
      el('div.row.row--between', {}, [
        el('strong', { text: '留资解锁工厂直享价', style: 'font-size:16px;font-weight:500;' }),
        el('button.btn.btn--ghost', { type: 'button', text: '关闭', style: 'padding:6px 12px;min-height:36px;', onclick: close }),
      ]),
      el('p.tiny.muted', {
        text: (product && product.unlockHint) || '为防同行恶意爬价，本厂直享估价向实名意向买家开放，留手机号立即查看全店参考价。',
        style: 'line-height:1.7;',
      }),
      el('div.field', { style: 'margin-bottom:4px;' }, [el('span', { text: '称呼' }), nameInput]),
      el('div.field', { style: 'margin-bottom:8px;' }, [el('span', { text: '手机号' }), phoneInput]),
      submitBtn,
      el('button.btn.btn--ghost.btn--block', {
        type: 'button',
        text: '去「我的」账号登录',
        onclick: () => { close(); ctx.go('view-me'); },
      }),
    ]);

    const modalRoot = el('div.ax-modal-root', {
      id: 'axModalRoot',
      role: 'dialog',
      'aria-modal': 'true',
      onclick: (e) => { if (e.target === modalRoot) close(); },
    }, [modal]);
    document.body.appendChild(modalRoot);
  }

  // ---------- 筛选逻辑 ----------
  function visible() {
    // 多租户模式下检索与筛选由服务端精确分页完成，直接展示已加载分页结果
    if (ctx.isMultiTenant) return all;
    const kw = (kwInput.value || '').trim().toLowerCase();
    return all.filter((p) => {
      const pCat = p.category || p.categoryId;
      if (cat !== 'all' && pCat !== cat) return false;
      const price = parsePrice(p.price || p.displayPriceText);
      if (price != null && maxPrice != null && price > maxPrice) return false;
      if (kw) {
        const hay = [p.name, p.subtitle, p.description, ...(p.styleTags || []), ...(p.materialTags || [])]
          .filter(Boolean).join(' ').toLowerCase();
        if (!hay.includes(kw)) return false;
      }
      return true;
    });
  }

  function buildCats() {
    let present;
    let allCount;
    if (ctx.isMultiTenant && categoryCounts && typeof categoryCounts === 'object') {
      present = CAT_ORDER.filter((c) => Number(categoryCounts[c]) > 0);
      allCount = Number(categoryCounts.all) || totalCount || all.length;
    } else {
      present = CAT_ORDER.filter((c) => all.some((p) => (p.category || p.categoryId) === c));
      allCount = all.length;
    }
    catRow.replaceChildren(...[
      { id: 'all', name: `全部 ${allCount}` },
      ...present.map((c) => ({
        id: c,
        name: (ctx.isMultiTenant && categoryCounts && categoryCounts[c])
          ? `${CAT_LABEL[c] || c} ${categoryCounts[c]}`
          : (CAT_LABEL[c] || c),
      })),
    ].map((c) => {
      const b = el('button.chip', { type: 'button', text: c.name });
      b.style.minHeight = '40px';
      b.addEventListener('click', () => {
        cat = c.id;
        paintCats();
        if (ctx.isMultiTenant) reloadProducts({ reset: true });
        else render();
      });
      b.dataset.cat = c.id;
      return b;
    }));
    paintCats();
  }

  function paintCats() {
    catRow.querySelectorAll('button').forEach((b) => {
      b.className = `chip${b.dataset.cat === cat ? ' active' : ''}`;
    });
  }

  function paintPrice() {
    priceLabel.textContent = maxPrice == null ? '价格上限：不限' : `价格上限：¥${maxPrice} 以下`;
  }

  function addToPlanBundle(p) {
    const existing = Array.isArray(ctx.state.planItems) ? ctx.state.planItems.slice() : [];
    if (!existing.some((x) => x.productId === p.id)) {
      existing.push({
        productId: p.id,
        productName: p.name,
        productPrice: p.price || p.displayPriceText || '',
        productImage: p.image || p.coverImage || '',
      });
      ctx.setState({ planItems: existing });
    }
    ctx.pickProduct(p);
    ctx.toast(`已加入组合方案（共 ${existing.length} 件）`);
  }

  function detailPanel(p) {
    const box = el('div.card', { style: 'grid-column:1/-1;' });
    const body = el('div.card__body');
    const wm = (ctx.brand && ctx.brand.watermark) || null;
    const imgSrc = p.image || p.coverImage || '';

    if (imgSrc) {
      const heroWrap = el('div', {
        style: 'position:relative;border-radius:var(--radius-sm);overflow:hidden;margin-bottom:12px;aspect-ratio:16/10;background:var(--c-stone);',
      });
      const heroImg = el('img', {
        src: imgSrc,
        alt: p.name || '',
        style: 'width:100%;height:100%;object-fit:cover;',
      });
      if (wm && wm.enabled) {
        heroImg.setAttribute('draggable', 'false');
        heroImg.addEventListener('contextmenu', (e) => e.preventDefault());
      }
      heroWrap.appendChild(heroImg);
      if (wm && wm.enabled) {
        const overlay = makeWatermarkOverlay(wm, ctx.state.phone || '');
        if (overlay) heroWrap.appendChild(overlay);
      }
      body.appendChild(heroWrap);
    }

    body.appendChild(el('h3', { text: p.name, style: 'font-size:18px;font-weight:400;margin:0 0 4px;' }));
    if (p.subtitle) body.appendChild(el('p.tiny.muted', { text: p.subtitle, style: 'margin:0 0 10px;' }));

    const pCat = p.category || p.categoryId;
    const skus = Array.isArray(p.skus) ? p.skus : [];
    const activeSku = skus.find((s) => s.id === selectedSkuByProduct.get(p.id)) || skus[0] || null;
    const effectivePriceText = p.priceLocked
      ? '留资解锁直享价'
      : priceText((activeSku && activeSku.displayPriceText) || p.price || p.displayPriceText);
    const effectiveSizeText = (activeSku && activeSku.lengthMm)
      ? `${(activeSku.lengthMm / 1000).toFixed(2).replace(/\.?0+$/, '')}m${activeSku.widthMm ? ` × ${(activeSku.widthMm / 1000).toFixed(2).replace(/\.?0+$/, '')}m` : ''}`
      : (p.size || p.sizeText || '到店量尺');

    body.appendChild(el('div', {}, [
      specRow('品类', CAT_LABEL[pCat] || pCat || '家具'),
      specRow('材质 / 面料', p.material || (p.materialTags && p.materialTags.join(' · ')) || p.subtitle || '到店看实物更准'),
      specRow('尺寸', effectiveSizeText),
      specRow('库存', p.stock === 'on_sale' ? '在售/可定制' : (p.stock || '现货')),
      specRow('价格', effectivePriceText),
    ]));

    // 多 SKU 规格矩阵选择器（如 2.8m / 3.2m / 3.6m 不同价与尺寸）
    if (skus.length > 0 && !p.showroomLocked) {
      body.appendChild(el('p.tiny.muted', { text: '可选规格 / 尺寸矩阵', style: 'margin:12px 0 6px;letter-spacing:.12em;' }));
      const skuRow = el('div.chip-row', { style: 'margin-bottom:6px;' });
      skus.forEach((sku) => {
        const isSel = activeSku && activeSku.id === sku.id;
        const label = p.priceLocked
          ? (sku.specLabel || sku.skuCode)
          : `${sku.specLabel || sku.skuCode}${sku.displayPriceText ? ` · ${sku.displayPriceText}` : ''}`;
        const chip = el('button.chip' + (isSel ? '.active' : ''), {
          type: 'button',
          text: label,
          style: 'min-height:40px;',
          onclick: () => {
            selectedSkuByProduct.set(p.id, sku.id);
            render();
          },
        });
        chip.dataset.skuId = sku.id;
        skuRow.appendChild(chip);
      });
      body.appendChild(skuRow);
    }

    if (p.priceLocked && !p.showroomLocked) {
      body.appendChild(el('button.btn.btn--apricot.btn--block', {
        type: 'button',
        style: 'margin-top:10px;min-height:44px;',
        onclick: () => openPriceUnlockModal(p),
      }, [icon('lock'), '留资解锁厂价 / 指导价']));
    }

    if (p.description) {
      body.appendChild(el('p', { text: p.description, style: 'font-size:13px;color:var(--c-gray);margin:12px 0 0;' }));
    }

    const hl = (p.highlights || []).filter(Boolean);
    if (hl.length) {
      body.appendChild(el('p.tiny.muted', { text: '亮点', style: 'margin:14px 0 6px;letter-spacing:.24em;' }));
      body.appendChild(el('div.stack--sm', {}, hl.map((h) => el('div', { text: `· ${h}` }))));
    }

    // 车间工艺溯源（如有）
    const cp = p.craftProof || {};
    const cpRows = [
      cp.frame ? ['内架结构', cp.frame] : null,
      cp.sponge ? ['填充回弹', cp.sponge] : null,
      cp.warranty ? ['售后质保', cp.warranty] : null,
    ].filter(Boolean);
    if (cpRows.length) {
      body.appendChild(el('p.tiny.muted', { text: '真材实料工艺', style: 'margin:14px 0 4px;letter-spacing:.2em;' }));
      cpRows.forEach(([k, v]) => body.appendChild(specRow(k, v)));
    }

    // P0-2 核心修复：点「拍客厅照试摆」「3D 看看」前必须先 ctx.pickProduct(p)！
    const actionNodes = [
      el('button.btn.btn--apricot.btn--lg.btn--block', {
        type: 'button',
        onclick: () => {
          ctx.pickProduct(p);
          if (ctx.openUpload) ctx.openUpload();
          else ctx.go('view-upload');
        },
      }, [icon('camera'), '拍客厅照试摆']),
      el('div.row', { style: 'gap:8px;' }, [
        el('button.btn.btn--ghost.grow', {
          type: 'button',
          style: 'min-height:44px;',
          onclick: () => {
            ctx.pickProduct(p);
            ctx.go('view-3d');
          },
        }, [icon('cube'), '3D 看看']),
        el('button.btn.btn--ghost.grow', {
          type: 'button',
          style: 'min-height:44px;',
          onclick: () => addToPlanBundle(p),
        }, [icon('spark'), '加入方案组合']),
      ]),
    ];

    if (ctx.isMultiTenant && ctx.chat && ctx.chat.openConversionCard) {
      actionNodes.push(el('div.row', { style: 'gap:8px;flex-wrap:wrap;' }, [
        el('button.btn.btn--ghost.grow', {
          type: 'button',
          style: 'min-height:44px;padding:8px 10px;',
          onclick: () => {
            ctx.pickProduct(p);
            ctx.chat.openConversionCard('swatch_sample', { productId: p.id, productName: p.name });
          },
        }, [icon('swatch'), '领小样']),
        el('button.btn.btn--ghost.grow', {
          type: 'button',
          style: 'min-height:44px;padding:8px 10px;',
          onclick: () => {
            ctx.pickProduct(p);
            ctx.chat.openConversionCard('spec_confirm_sheet', {
              productId: p.id,
              skuId: activeSku ? activeSku.id : undefined,
              productName: activeSku ? `${p.name}（${activeSku.specLabel}）` : p.name,
              productPrice: effectivePriceText,
              basePriceFen: (activeSku && activeSku.retailPriceFen) || p.retailPriceFen || undefined,
            });
          },
        }, [icon('sliders'), '选配算价']),
      ]));
    }

    body.appendChild(el('div.stack--sm', { style: 'margin-top:16px;' }, actionNodes));
    box.appendChild(body);
    return box;
  }

  function render() {
    const list = visible();
    const displayTotal = ctx.isMultiTenant ? Math.max(totalCount, list.length) : list.length;
    statusLine.textContent = list.length
      ? (ctx.isMultiTenant && displayTotal > list.length
        ? `共找到 ${displayTotal} 件（已加载 ${list.length} 件），点「选它」就能试摆`
        : `找到 ${displayTotal} 件，点「选它」就能试摆`)
      : '';
    emptyBox.hidden = list.length > 0;
    emptyBox.textContent = (all.length || kwInput.value.trim() || cat !== 'all')
      ? '没有符合条件的家具，换个条件试试。'
      : '商品还没读出来，稍等一下再试。';

    if (ctx.isMultiTenant && hasMore) {
      loadMoreWrap.hidden = false;
      loadMoreBtn.disabled = loadingMore;
      loadMoreBtn.textContent = loadingMore
        ? '正在加载更多商品…'
        : `加载更多商品（已显示 ${list.length} / 共 ${displayTotal} 件）`;
    } else {
      loadMoreWrap.hidden = true;
    }

    const wm = (ctx.brand && ctx.brand.watermark) || null;
    const cards = new Map();
    const nodes = list.map((p) => {
      const card = productCard(p, {
        speaker: true,
        watermark: wm,
        viewerPhone: ctx.state.phone || '',
        onUnlockPrice: (prod) => openPriceUnlockModal(prod),
        onDetail: () => {
          openId = openId === p.id ? null : p.id;
          render();
        },
        onPick: () => pick(p),
      });
      bumpTouch(card);
      cards.set(p.id, card);
      return card;
    });
    grid.replaceChildren(...nodes);

    const open = openId ? all.find((p) => p.id === openId || p.legacyCode === openId) : null;
    if (open && list.includes(open)) {
      const panel = detailPanel(open);
      const anchor = cards.get(open.id);
      if (anchor) anchor.after(panel); else grid.appendChild(panel);
      panel.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    }
  }

  function pick(p) {
    ctx.pickProduct(p);
    ctx.toast(`已选：${p.name}`);
    updateActionBar();
    actionBar.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }

  function updateActionBar() {
    const s = ctx.state;
    if (!s.productId) {
      actionBar.hidden = true;
      return;
    }
    actionBar.hidden = false;
    actionBody.replaceChildren(
      el('p.tiny.muted', { text: '已选好了', style: 'margin:0 0 6px;letter-spacing:.24em;' }),
      el('div.row--between', {}, [
        el('strong', { text: s.productName || '已选商品', style: 'font-weight:400;' }),
        el('span', { text: priceText(s.productPrice), style: 'color:var(--c-apricot-deep);' }),
      ]),
      el('div.stack--sm', { style: 'margin-top:12px;' }, [
        el('button.btn.btn--apricot.btn--lg.btn--block', {
          type: 'button',
          onclick: () => (ctx.openUpload ? ctx.openUpload() : ctx.go('view-upload')),
        }, [icon('camera'), '拍客厅照试摆']),
        el('button.btn.btn--lg.btn--block', {
          type: 'button',
          onclick: () => ctx.go('view-3d'),
        }, [icon('cube'), '3D 看看']),
      ]),
    );
  }

  async function reloadProducts({ reset = true, initPriceSlider = false } = {}) {
    const mySeq = ++fetchSeq;
    const isAppend = !reset && ctx.isMultiTenant;
    if (isAppend) {
      loadingMore = true;
      render();
    }

    try {
      const params = {};
      if (activePasscode) params.passcode = activePasscode;
      if (ctx.isMultiTenant) {
        const kw = (kwInput.value || '').trim();
        if (kw) params.q = kw;
        if (cat && cat !== 'all') params.category = cat;
        if (maxPrice != null) params.maxPrice = maxPrice;
        params.limit = PAGE_SIZE;
        params.offset = isAppend ? nextOffset : 0;
      }
      const data = await api.products(params);
      if (mySeq !== fetchSeq) return;

      const batch = ((data && data.products) || []).filter((p) => {
        const st = p.status || '在售';
        return st !== '下架' && st !== 'off_shelf' && st !== 'draft';
      });

      if (isAppend) {
        const seen = new Set(all.map((x) => x.id));
        batch.forEach((p) => { if (!seen.has(p.id)) all.push(p); });
      } else {
        all = batch;
      }

      if (ctx.isMultiTenant) {
        totalCount = Number(data?.total ?? all.length);
        if (data && data.categoryCounts) categoryCounts = data.categoryCounts;
        hasMore = Boolean(data?.hasMore) || (all.length < totalCount && batch.length > 0);
        nextOffset = data?.nextOffset != null ? Number(data.nextOffset) : all.length;
      } else {
        totalCount = all.length;
        hasMore = false;
        nextOffset = all.length;
      }
    } catch (err) {
      if (mySeq !== fetchSeq) return;
      if (!isAppend) all = [];
      hasMore = false;
      ctx.toast(ctx.humanError(err));
    } finally {
      loadingMore = false;
    }

    if (initPriceSlider || !ctx.isMultiTenant) {
      const prices = all.map((p) => parsePrice(p.price || p.displayPriceText)).filter((n) => n != null);
      if (prices.length) {
        if (!ctx.isMultiTenant) maxPrice = null;
        const top = Math.max(10000, Math.ceil(Math.max(...prices) / 1000) * 1000);
        priceRange.setAttribute('max', String(top));
        if (maxPrice == null) priceRange.value = String(top);
        priceRange.setAttribute('step', String(top > 6000 ? 1000 : 500));
        priceRange.closest('.field').hidden = false;
      } else if (!ctx.isMultiTenant) {
        priceRange.closest('.field').hidden = true;
      }
    }
    paintPrice();
    renderPasscodeBar();
    buildCats();
    render();
    updateActionBar();
  }

  // ---------- 事件 ----------
  loadMoreBtn.addEventListener('click', () => {
    if (!loadingMore && hasMore) reloadProducts({ reset: false });
  });

  const onKeywordChanged = () => {
    if (!ctx.isMultiTenant) {
      render();
      return;
    }
    if (kwDebounceTimer) clearTimeout(kwDebounceTimer);
    kwDebounceTimer = setTimeout(() => {
      reloadProducts({ reset: true });
    }, 240);
  };
  kwInput.addEventListener('input', onKeywordChanged);
  kwInput.addEventListener('search', () => {
    if (ctx.isMultiTenant) reloadProducts({ reset: true });
    else render();
  });
  priceRange.addEventListener('input', () => {
    const v = Number(priceRange.value);
    maxPrice = v >= Number(priceRange.max) ? null : v;
    paintPrice();
    if (!ctx.isMultiTenant) render();
  });
  priceRange.addEventListener('change', () => {
    if (ctx.isMultiTenant) reloadProducts({ reset: true });
  });
  const offSelected = ctx.on('product:selected', updateActionBar);
  const offState = ctx.on('state:changed', (s) => {
    updateActionBar();
    if (s.inspectProductId && s.inspectProductId !== openId) {
      openId = s.inspectProductId;
      ctx.state.inspectProductId = null;
      render();
    }
  });
  const offBrand = ctx.on('brand:updated', () => {
    renderPasscodeBar();
    render();
  });

  await reloadProducts({ reset: true, initPriceSlider: true });
  loadingBox.remove();
  if (ctx.state.inspectProductId) {
    openId = ctx.state.inspectProductId;
    ctx.state.inspectProductId = null;
    render();
  }

  return () => {
    if (kwDebounceTimer) clearTimeout(kwDebounceTimer);
    offSelected();
    offState();
    offBrand();
  };
}
