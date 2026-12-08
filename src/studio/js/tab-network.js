/**
 * Tab 4：上游厂带下游百店「一键加价换肤网络」
 *
 * 上游工厂视角：生成经销商授权邀请码 + 查看已授权下游门店 + 全网爆款试摆热度榜（严格脱敏保护门店私域）
 * 下游门店视角：输入邀请码（演示 MUYE2026 / SONGHE2026）一键认领换肤 + 单款改名/覆写零售价/隐显 + 预览展厅验收
 */

import {
  StudioApi,
  escHtml,
  formatFen,
  fenToYuanInput,
  yuanInputToFen,
  copyText,
  showToast,
} from './studio-api.js';

function previewRoundedPrice(wholesaleYuan, ratio, rounding) {
  const raw = Math.max(0, Math.round(wholesaleYuan * ratio));
  if (raw <= 0) return 0;
  if (rounding === 'round_100') return Math.max(100, Math.round(raw / 100) * 100);
  if (rounding === 'end_99') {
    const hundreds = Math.floor(raw / 100);
    return hundreds <= 0 ? 99 : hundreds * 100 + 99;
  }
  return raw;
}

export function createNetworkTab({ mountEl, getContext, onNetworkChanged }) {
  const state = {
    viewMode: '', // 'factory' | 'retailer'
    data: null,
    loading: false,
    claimForm: {
      inviteCode: '',
      markupRatio: 2.0,
      priceRounding: 'end_99',
    },
  };

  function resolveDefaultMode() {
    const t = getContext?.()?.tenant;
    if (t?.tenantType === 'factory') return 'factory';
    return 'retailer';
  }

  async function refresh() {
    if (!state.viewMode) state.viewMode = resolveDefaultMode();
    state.loading = true;
    render();
    try {
      const res = await StudioApi.getNetworkOverview();
      state.data = res || {};
    } catch (err) {
      showToast(err.message || '加载厂带百店数据失败', 'error');
      state.data = state.data || {};
    } finally {
      state.loading = false;
      render();
    }
  }

  function resetViewModeForTenant() {
    state.viewMode = resolveDefaultMode();
  }

  function renderFactoryView() {
    const d = state.data || {};
    const invites = d.invites || d.dealerInvites || [];
    const dealers = d.dealers || d.authorizedDealers || d.downstreamLinks || [];
    const hotProducts = d.hotProducts || d.tryonHeatmap || d.popularProducts || [];
    const maxTryons = Math.max(1, ...hotProducts.map((h) => Number(h.tryonCount ?? h.count ?? 0)));

    return `
      <!-- 1. 一键生成经销商授权邀请码 -->
      <div class="card">
        <div class="card-head">
          <div>
            <h4 class="card-title">🔑 生成经销商授权邀请码（上游建库 → 下游百店一键换肤）</h4>
            <p class="card-sub">下游门店输入您的邀请码，3 秒同步全系商品并自动按倍率换算零售价，彻底告别逐个发图报价</p>
          </div>
        </div>

        <form id="net-create-invite-form">
          <div class="form-grid-3">
            <div class="field">
              <label for="net-inv-ratio">建议默认加价倍率</label>
              <input id="net-inv-ratio" type="number" step="0.05" min="1.1" max="5" value="1.85" required />
            </div>
            <div class="field">
              <label for="net-inv-payer">AI 试摆算力谁出钱</label>
              <select id="net-inv-payer">
                <option value="factory_subsidy">🎁 厂家补贴（激励门店疯狂试摆出单）</option>
                <option value="retailer">门店自付（消耗门店自身额度）</option>
              </select>
            </div>
            <div class="field">
              <label for="net-inv-max">最多授权门店数</label>
              <input id="net-inv-max" type="number" min="1" max="500" value="50" />
            </div>
          </div>
          <button type="submit" class="btn btn--primary btn--full" id="net-inv-submit-btn">⚡ 一键生成新的授权邀请码</button>
        </form>

        ${invites.length > 0 ? `
          <div style="margin-top:16px;">
            <div style="font-size:13.5px;font-weight:700;margin-bottom:8px;">当前有效邀请码（发给下游合作门店老板即可）：</div>
            ${invites.map((inv) => {
              const payer = inv.aiCostPayer || inv.ai_cost_payer || 'retailer';
              const ratio = inv.defaultMarkupRatio ?? inv.default_markup_ratio ?? 1.85;
              const used = inv.usedCount ?? inv.used_count ?? 0;
              const maxUses = inv.maxUses ?? inv.max_uses ?? 50;
              return `
                <div class="invite-code-pill">
                  <div>
                    <div class="invite-code-text">${escHtml(inv.code)}</div>
                    <div style="font-size:12px;color:var(--gray);margin-top:2px;">
                      默认倍率 <strong>${ratio}×</strong> ·
                      ${payer === 'factory_subsidy' ? '<span class="badge badge--success">厂家补贴 AI 算力</span>' : '<span class="badge badge--neutral">门店自付算力</span>'}
                      · 已认领 ${used}/${maxUses} 家
                    </div>
                  </div>
                  <button type="button" class="btn btn--soft btn--sm" data-copy-invite="${escHtml(inv.code)}">复制邀请码</button>
                </div>
              `;
            }).join('')}
          </div>
        ` : ''}
      </div>

      <!-- 2. 已授权下游门店列表 -->
      <div class="card">
        <div class="card-head">
          <div>
            <h4 class="card-title">🏬 已授权下游门店列表（${dealers.length} 家）</h4>
            <p class="card-sub">工厂仅管理供货授权与算力补贴，下游门店客户私域 100% 归门店独享</p>
          </div>
        </div>
        ${dealers.length === 0
          ? `<div class="empty-state" style="padding:24px 16px;">
               <div class="empty-state__title">暂无已认领的下游门店</div>
               <p style="margin:4px 0 0;font-size:13px;">复制上方邀请码发给经销门店，或在演示切换中切到「银杏·县城体验店」体验下游认领！</p>
             </div>`
          : dealers.map((dl) => {
              const active = dl.status === 'active';
              const payer = dl.aiCostPayer || dl.ai_cost_payer || 'retailer';
              const ratio = dl.defaultMarkupRatio ?? dl.default_markup_ratio ?? 1.85;
              return `
                <div class="listing-edit-card" style="display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;">
                  <div>
                    <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
                      <strong style="font-size:15.5px;">${escHtml(dl.retailerName || dl.retailer_name || dl.name || '合作门店')}</strong>
                      <span class="badge ${active ? 'badge--success' : 'badge--neutral'}">${active ? '供货中' : '已暂停'}</span>
                      ${payer === 'factory_subsidy' ? '<span class="badge badge--brand">厂家补贴算力</span>' : ''}
                    </div>
                    <div style="font-size:12.5px;color:var(--gray);margin-top:3px;">
                      邀请码 <code>${escHtml(dl.inviteCode || dl.invite_code || '-')}</code> · 门店倍率 <strong>${ratio}×</strong>
                      ${(dl.activeListingCount ?? dl.listingCount) !== undefined ? ` · 已上架 ${dl.activeListingCount ?? dl.listingCount} 款` : ''}
                      ${dl.aggregateTryonCount !== undefined ? ` · 脱敏试摆 ${dl.aggregateTryonCount} 次` : ''}
                      ${(dl.retailerCity || dl.city) ? ` · ${escHtml(dl.retailerCity || dl.city)}` : ''}
                    </div>
                  </div>
                  <button type="button" class="btn ${active ? 'btn--danger-outline' : 'btn--soft'} btn--sm"
                    data-toggle-link="${escHtml(dl.id)}" data-next-status="${active ? 'revoked' : 'active'}">
                    ${active ? '暂停授权' : '恢复授权'}
                  </button>
                </div>
              `;
            }).join('')
        }
      </div>

      <!-- 3. 全网爆款试摆热度榜（严格脱敏保护门店私域） -->
      <div class="card">
        <div class="card-head">
          <div>
            <h4 class="card-title">🔥 全网爆款试摆热度榜（按原厂 SKU 聚合）</h4>
            <p class="card-sub">实时洞察全国门店终端顾客最爱试摆哪款新品，精准指导车间备料与扩产</p>
          </div>
        </div>
        <div class="privacy-shield-note">
          🔒 隐私铁律护城河：此处仅聚合脱敏试摆频次与热度占比，绝不向源头工厂暴露任何下游门店顾客手机号、客厅原图或成交线索，彻底打消经销商防跳单顾虑！
        </div>
        ${hotProducts.length === 0
          ? `<div class="empty-state" style="padding:24px 16px;">
               <div class="empty-state__title">暂无终端试摆热度数据</div>
               <p style="margin:4px 0 0;font-size:13px;">当顾客在任意授权门店展厅试摆您家款式后，这里将实时生成脱敏爆款热度榜。</p>
             </div>`
          : `<div class="hot-bar-list">
               ${hotProducts.map((item, idx) => {
                 const cnt = Number(item.tryonCount ?? item.count ?? 0);
                 const pct = Math.max(8, Math.round((cnt / maxTryons) * 100));
                 const stores = item.activeStoreCount ?? item.storeCount ?? item.retailerCount ?? 0;
                 return `
                   <div>
                     <div class="hot-bar-item__head">
                       <span><strong>#${idx + 1}</strong> ${escHtml(item.productName || item.name || '源头款式')}</span>
                       <span style="font-weight:700;color:var(--brand-ink);">${cnt} 次试摆${stores > 0 ? ` · ${stores} 家店热推` : ''}</span>
                     </div>
                     <div class="hot-bar-track">
                       <div class="hot-bar-fill" style="width:${pct}%"></div>
                     </div>
                   </div>
                 `;
               }).join('')}
             </div>`
        }
      </div>
    `;
  }

  function renderRetailerView() {
    const ctx = getContext ? getContext() : {};
    const slug = ctx?.tenant?.slug || 'yinxing';
    const d = state.data || {};
    const upstreamLinks = d.upstreamLinks || d.supplyLinks || [];
    const listings = d.claimedListings || d.listings || [];

    const simPrice = previewRoundedPrice(4200, state.claimForm.markupRatio, state.claimForm.priceRounding);

    return `
      <!-- 1. 输入上游邀请码一键认领换肤 -->
      <div class="card">
        <div class="card-head">
          <div>
            <h4 class="card-title">⚡ 一键认领上游源头厂库，秒变自家品牌展厅</h4>
            <p class="card-sub">认领后自动抹除原厂名称与批发底价，按您设定的加价倍率直接对外报价</p>
          </div>
          <a class="btn btn--soft btn--sm" href="/s/${escHtml(slug)}" target="_blank" rel="noopener">👀 预览自家展厅验收</a>
        </div>

        <div style="margin-bottom:12px;">
          <div style="font-size:12.5px;color:var(--gray);margin-bottom:6px;">⚡ 点击一键填入示范源头厂邀请码体验：</div>
          <div class="chip-pool">
            <button type="button" class="choice-chip" data-fill-invite="MUYE2026">MUYE2026 · 佛山龙江慕野高定厂</button>
            <button type="button" class="choice-chip" data-fill-invite="SONGHE2026">SONGHE2026 · 江西南康松鹤实木厂</button>
          </div>
        </div>

        <form id="net-claim-form">
          <div class="form-grid-3">
            <div class="field">
              <label for="claim-code">上游工厂授权邀请码 *</label>
              <input id="claim-code" type="text" value="${escHtml(state.claimForm.inviteCode)}" placeholder="例如 MUYE2026" required style="text-transform:uppercase;font-weight:700;" />
            </div>
            <div class="field">
              <label for="claim-ratio">自家门店加价倍率 *</label>
              <input id="claim-ratio" type="number" step="0.05" min="1.05" max="5" value="${escHtml(state.claimForm.markupRatio)}" required />
            </div>
            <div class="field">
              <label for="claim-rounding">零售价取整方式</label>
              <select id="claim-rounding">
                <option value="end_99" ${state.claimForm.priceRounding === 'end_99' ? 'selected' : ''}>尾数 99（如 ¥8,399）</option>
                <option value="round_100" ${state.claimForm.priceRounding === 'round_100' ? 'selected' : ''}>整百取整（如 ¥8,400）</option>
                <option value="none" ${state.claimForm.priceRounding === 'none' ? 'selected' : ''}>保留原算值</option>
              </select>
            </div>
          </div>

          <div class="claim-preview-box" id="claim-sim-box">
            🧮 换肤报价实时预览：假设工厂提货价 <strong>¥4,200</strong> × <strong>${state.claimForm.markupRatio} 倍</strong> → 展厅对顾客自动标价 <strong style="color:var(--brand-ink);font-size:16px;">¥${simPrice.toLocaleString('zh-CN')} 起</strong>（顾客端 0 痕迹，绝对看不到原厂名与底价！）
          </div>

          <button type="submit" class="btn btn--accent btn--lg btn--full" id="claim-submit-btn">
            ⚡ 一键认领上游厂库并换上自家品牌
          </button>
        </form>
      </div>

      ${upstreamLinks.length > 0 ? `
        <div class="card">
          <div class="card-head">
            <div>
              <h4 class="card-title">🤝 已对接的上游源头工厂（${upstreamLinks.length} 家）</h4>
            </div>
          </div>
          <div style="display:flex;flex-direction:column;gap:10px;">
            ${upstreamLinks.map((lk) => {
              const payer = lk.aiCostPayer || lk.ai_cost_payer || 'retailer';
              const ratio = lk.defaultMarkupRatio ?? lk.default_markup_ratio ?? 1.85;
              const rounding = lk.priceRounding || lk.price_rounding || 'end_99';
              const pendingNew = Number(lk.pendingNewCount || 0);
              const active = lk.status === 'active';
              return `
                <div class="listing-edit-card" data-upstream-link="${escHtml(lk.id)}" style="background:var(--cream);">
                  <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;margin-bottom:10px;">
                    <div>
                      <strong>${escHtml(lk.factoryName || lk.factory_name || '合作源头工厂')}</strong>
                      <span class="badge ${active ? 'badge--success' : 'badge--neutral'}" style="margin-left:6px;">${active ? '供货有效' : '已暂停'}</span>
                      <span class="badge badge--neutral" style="margin-left:4px;">码 ${escHtml(lk.inviteCode || lk.invite_code || '-')}</span>
                      ${payer === 'factory_subsidy' ? '<span class="badge badge--brand" style="margin-left:4px;">🎁 厂家补贴算力</span>' : ''}
                    </div>
                    <button type="button" class="btn btn--primary btn--sm" data-sync-link-new="${escHtml(lk.id)}" ${!active ? 'disabled' : ''}>
                      ⚡ 一键同步上游厂新增爆款${pendingNew > 0 ? ` (+${pendingNew})` : ''}
                    </button>
                  </div>
                  <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
                    <label style="font-size:12.5px;color:var(--gray);">默认加价倍率：</label>
                    <input type="number" step="0.05" min="1.05" max="10" value="${escHtml(ratio)}" data-link-ratio="${escHtml(lk.id)}" style="width:92px;min-height:36px;padding:0 8px;border-radius:8px;border:1px solid var(--stone);background:#FFF;font-weight:700;" />
                    <select data-link-rounding="${escHtml(lk.id)}" style="min-height:36px;padding:0 8px;border-radius:8px;border:1px solid var(--stone);background:#FFF;font-size:12.5px;">
                      <option value="end_99" ${rounding === 'end_99' ? 'selected' : ''}>尾数 99</option>
                      <option value="round_100" ${rounding === 'round_100' ? 'selected' : ''}>整百取整</option>
                      <option value="none" ${rounding === 'none' ? 'selected' : ''}>不取整</option>
                    </select>
                    <button type="button" class="btn btn--soft btn--sm" data-save-link-markup="${escHtml(lk.id)}" ${!active ? 'disabled' : ''}>
                      保存默认倍率
                    </button>
                  </div>
                </div>
              `;
            }).join('')}
          </div>
        </div>
      ` : ''}

      <!-- 2. 已认领商品清单（单款自由改名 / 改零售价 / 隐显） -->
      <div class="card">
        <div class="card-head">
          <div>
            <h4 class="card-title">🏷️ 已认领换肤商品清单（${listings.length} 款）</h4>
            <p class="card-sub">可自由改成自家门店专属款名、手动覆写零售价或单独隐藏</p>
          </div>
          <a class="btn btn--primary btn--sm" href="/s/${escHtml(slug)}" target="_blank" rel="noopener">👀 进自家展厅验证换肤</a>
        </div>

        ${listings.length === 0
          ? `<div class="empty-state" style="padding:26px 16px;">
               <div class="empty-state__title">还没有认领任何上游工厂商品</div>
               <p style="margin:4px 0 0;font-size:13px;">点击上方 <code>MUYE2026</code> 或 <code>SONGHE2026</code> 一键体验 3 秒认领整座源头工厂展厅！</p>
             </div>`
          : listings.map((item) => {
              const id = item.id || item.listingId;
              const isVisible = item.isVisible !== undefined ? Boolean(item.isVisible) : Boolean(item.is_visible ?? 1);
              const customName = item.customName ?? item.custom_name ?? '';
              const sourceName = item.sourceName || item.source_product_name || item.name || '上游源头款';
              const wholesaleFen = Number(item.wholesalePriceFen ?? item.wholesale_price_fen ?? item.supplyWholesaleFen ?? 0);
              const computedRetailFen = Number(item.computedRetailFen ?? item.effectiveRetailFen ?? item.retailPriceFen ?? 0);
              const customRetailFen = item.customRetailFen ?? item.custom_retail_fen ?? null;
              const cover = item.coverImage || item.cover_image || '/images/sofa-1.jpg';

              return `
                <div class="listing-edit-card" data-listing-id="${escHtml(id)}">
                  <div style="display:flex;gap:12px;align-items:flex-start;margin-bottom:10px;">
                    <img src="${escHtml(cover)}" alt="${escHtml(customName || sourceName)}" style="width:66px;height:66px;border-radius:10px;object-fit:cover;flex:0 0 auto;" />
                    <div style="flex:1;min-width:0;">
                      <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;">
                        <span class="badge ${isVisible ? 'badge--success' : 'badge--neutral'}">${isVisible ? '展厅展示中' : '已隐藏'}</span>
                        <span class="price-secret">🔒 进货提货价 ${formatFen(wholesaleFen)}</span>
                      </div>
                      <div style="font-size:12px;color:var(--gray);margin-top:4px;">原厂参考名（仅店主可见）：${escHtml(sourceName)}</div>
                      <div style="font-size:13px;font-weight:700;color:var(--brand-ink);margin-top:2px;">
                        当前对外零售价：${formatFen(customRetailFen || computedRetailFen)}
                      </div>
                    </div>
                  </div>

                  <div class="form-grid-2">
                    <div class="field" style="margin-bottom:8px;">
                      <label>自家展厅专属款名（彻底隐藏原厂名）</label>
                      <input type="text" value="${escHtml(customName || sourceName)}" data-lst-name="${escHtml(id)}" />
                    </div>
                    <div class="field" style="margin-bottom:8px;">
                      <label>手动覆写零售价（元，留空按倍率自动算）</label>
                      <input type="number" min="0" value="${customRetailFen ? escHtml(fenToYuanInput(customRetailFen)) : ''}" placeholder="自动：${escHtml(fenToYuanInput(computedRetailFen))}" data-lst-price="${escHtml(id)}" />
                    </div>
                  </div>

                  <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;">
                    <label style="display:inline-flex;align-items:center;gap:8px;font-size:13.5px;font-weight:600;cursor:pointer;">
                      <input type="checkbox" data-lst-visible="${escHtml(id)}" ${isVisible ? 'checked' : ''} style="width:18px;height:18px;" />
                      <span>在自家展厅公开展示</span>
                    </label>
                    <button type="button" class="btn btn--primary btn--sm" data-save-listing="${escHtml(id)}">保存换肤设置</button>
                  </div>
                </div>
              `;
            }).join('')
        }
      </div>
    `;
  }

  function render() {
    if (!mountEl) return;
    if (!state.viewMode) state.viewMode = resolveDefaultMode();

    mountEl.innerHTML = `
      <div class="section-toolbar">
        <div>
          <h3 class="section-heading">厂带百店 · 一键加价换肤供应链网络</h3>
          <p class="section-sub">上游源头厂建一次库，全国百家合作门店凭邀请码 3 秒认领换肤对外卖货</p>
        </div>
        <button type="button" class="btn btn--outline btn--sm" id="net-refresh-btn" ${state.loading ? 'disabled' : ''}>
          ${state.loading ? '同步中…' : '🔄 刷新网络'}
        </button>
      </div>

      <div class="seg-tabs" role="tablist" aria-label="切换上游工厂与下游门店视角">
        <button type="button" class="seg-tab${state.viewMode === 'factory' ? ' active' : ''}" data-net-mode="factory">🏭 上游源头厂视角</button>
        <button type="button" class="seg-tab${state.viewMode === 'retailer' ? ' active' : ''}" data-net-mode="retailer">🏬 下游合作门店视角</button>
      </div>

      ${state.viewMode === 'factory' ? renderFactoryView() : renderRetailerView()}
    `;

    bindEvents();
  }

  function bindEvents() {
    mountEl.querySelector('#net-refresh-btn')?.addEventListener('click', () => refresh());

    mountEl.querySelectorAll('[data-net-mode]').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.viewMode = btn.dataset.netMode;
        render();
      });
    });

    // 上游：生成邀请码
    mountEl.querySelector('#net-create-invite-form')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const btn = mountEl.querySelector('#net-inv-submit-btn');
      const defaultMarkupRatio = parseFloat(mountEl.querySelector('#net-inv-ratio')?.value) || 1.85;
      const aiCostPayer = mountEl.querySelector('#net-inv-payer')?.value || 'factory_subsidy';
      const maxUses = parseInt(mountEl.querySelector('#net-inv-max')?.value, 10) || 50;

      if (btn) btn.disabled = true;
      try {
        const res = await StudioApi.createInvite({ defaultMarkupRatio, aiCostPayer, maxUses });
        const code = res.code || res.invite?.code || '';
        showToast(code ? `已生成新邀请码：${code}` : '授权邀请码已生成', 'success');
        await refresh();
      } catch (err) {
        showToast(err.message || '生成邀请码失败', 'error');
      } finally {
        if (btn) btn.disabled = false;
      }
    });

    mountEl.querySelectorAll('[data-copy-invite]').forEach((btn) => {
      btn.addEventListener('click', () => {
        copyText(btn.dataset.copyInvite, `已复制邀请码 ${btn.dataset.copyInvite}`);
      });
    });

    mountEl.querySelectorAll('[data-toggle-link]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const id = btn.dataset.toggleLink;
        const nextStatus = btn.dataset.nextStatus;
        btn.disabled = true;
        try {
          await StudioApi.updateSupplyLink(id, { status: nextStatus });
          showToast(nextStatus === 'active' ? '已恢复该门店供货授权' : '已暂停该门店授权', 'success');
          await refresh();
        } catch (err) {
          showToast(err.message || '更新授权状态失败', 'error');
          btn.disabled = false;
        }
      });
    });

    // 下游：快捷填入演示码 & 实时试算
    const updateClaimSim = () => {
      const ratio = parseFloat(mountEl.querySelector('#claim-ratio')?.value) || 2.0;
      const rounding = mountEl.querySelector('#claim-rounding')?.value || 'end_99';
      state.claimForm.markupRatio = ratio;
      state.claimForm.priceRounding = rounding;
      const sim = previewRoundedPrice(4200, ratio, rounding);
      const box = mountEl.querySelector('#claim-sim-box');
      if (box) {
        box.innerHTML = `🧮 换肤报价实时预览：假设工厂提货价 <strong>¥4,200</strong> × <strong>${ratio} 倍</strong> → 展厅对顾客自动标价 <strong style="color:var(--brand-ink);font-size:16px;">¥${sim.toLocaleString('zh-CN')} 起</strong>（顾客端 0 痕迹，绝对看不到原厂名与底价！）`;
      }
    };

    mountEl.querySelectorAll('[data-fill-invite]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const code = btn.dataset.fillInvite;
        state.claimForm.inviteCode = code;
        const inp = mountEl.querySelector('#claim-code');
        if (inp) inp.value = code;
        showToast(`已填入邀请码 ${code}，点击下方按钮一键认领换肤`);
      });
    });

    mountEl.querySelector('#claim-code')?.addEventListener('input', (e) => {
      state.claimForm.inviteCode = e.target.value.trim().toUpperCase();
    });
    mountEl.querySelector('#claim-ratio')?.addEventListener('input', updateClaimSim);
    mountEl.querySelector('#claim-rounding')?.addEventListener('change', updateClaimSim);

    mountEl.querySelector('#net-claim-form')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const inviteCode = (mountEl.querySelector('#claim-code')?.value || '').trim().toUpperCase();
      const markupRatio = parseFloat(mountEl.querySelector('#claim-ratio')?.value) || 2.0;
      const priceRounding = mountEl.querySelector('#claim-rounding')?.value || 'end_99';
      if (!inviteCode) {
        showToast('请输入上游工厂授权邀请码', 'error');
        return;
      }

      const btn = mountEl.querySelector('#claim-submit-btn');
      if (btn) {
        btn.disabled = true;
        btn.textContent = '正在同步源头厂库并换上自家品牌…';
      }
      try {
        const res = await StudioApi.claimFactory({
          inviteCode,
          markupRatio,
          defaultMarkupRatio: markupRatio,
          priceRounding,
        });
        const cnt = res.claimedCount ?? res.listings?.length ?? '';
        showToast(`认领成功！已同步${cnt ? ` ${cnt} 款` : ''}上游厂库商品并换上自家品牌！`, 'success', 4000);
        await refresh();
        if (typeof onNetworkChanged === 'function') onNetworkChanged();
      } catch (err) {
        showToast(err.message || '认领厂库失败', 'error');
      } finally {
        if (btn) {
          btn.disabled = false;
          btn.textContent = '⚡ 一键认领上游厂库并换上自家品牌';
        }
      }
    });

    // 下游：一键同步上游厂新增爆款
    mountEl.querySelectorAll('[data-sync-link-new]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const linkId = btn.dataset.syncLinkNew;
        btn.disabled = true;
        btn.textContent = '正在拉取上游新品…';
        try {
          const res = await StudioApi.syncSupplyLinkNew(linkId);
          const cnt = Number(res?.syncedCount || 0);
          showToast(
            cnt > 0
              ? `✅ 已一键同步 ${cnt} 款上游新增爆款并自动换算零售价！`
              : '上游厂当前暂无新的未认领爆款，展厅已是最新！',
            'success',
            3600,
          );
          await refresh();
          if (typeof onNetworkChanged === 'function') onNetworkChanged();
        } catch (err) {
          showToast(err.message || '同步上游新品失败', 'error');
          btn.disabled = false;
        }
      });
    });

    // 下游：修改默认加价倍率与取整策略
    mountEl.querySelectorAll('[data-save-link-markup]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const linkId = btn.dataset.saveLinkMarkup;
        const ratioVal = parseFloat(mountEl.querySelector(`[data-link-ratio="${CSS.escape(linkId)}"]`)?.value);
        const roundingVal = mountEl.querySelector(`[data-link-rounding="${CSS.escape(linkId)}"]`)?.value || 'end_99';
        if (!Number.isFinite(ratioVal) || ratioVal < 1.0) {
          showToast('加价倍率不能小于 1.0', 'error');
          return;
        }
        btn.disabled = true;
        try {
          const res = await StudioApi.updateSupplyLink(linkId, {
            defaultMarkupRatio: ratioVal,
            priceRounding: roundingVal,
          });
          showToast(`已将默认加价倍率更新为 ${ratioVal}×（自动按新倍率计算 ${res.recomputedCount ?? 0} 款）`, 'success', 3400);
          await refresh();
          if (typeof onNetworkChanged === 'function') onNetworkChanged();
        } catch (err) {
          showToast(err.message || '修改加价倍率失败', 'error');
          btn.disabled = false;
        }
      });
    });

    // 下游：单款换肤覆写保存
    mountEl.querySelectorAll('[data-save-listing]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const id = btn.dataset.saveListing;
        const customName = mountEl.querySelector(`[data-lst-name="${CSS.escape(id)}"]`)?.value.trim() || '';
        const priceStr = mountEl.querySelector(`[data-lst-price="${CSS.escape(id)}"]`)?.value.trim() || '';
        const isVisible = Boolean(mountEl.querySelector(`[data-lst-visible="${CSS.escape(id)}"]`)?.checked);
        const customRetailFen = priceStr ? yuanInputToFen(priceStr) : null;

        btn.disabled = true;
        try {
          await StudioApi.updateListing(id, {
            customName,
            customRetailFen,
            isVisible,
          });
          showToast('单款换肤定价与显隐设置已生效！', 'success');
          await refresh();
        } catch (err) {
          showToast(err.message || '保存失败', 'error');
          btn.disabled = false;
        }
      });
    });
  }

  return {
    refresh,
    render,
    resetViewModeForTenant,
  };
}
