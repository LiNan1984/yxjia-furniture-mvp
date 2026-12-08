/**
 * Tab 2：极致降门槛商品上新（4 通道极速上新 + 商品库管理）
 * Tab 5：店铺设置、美学防丑实验室、四层价格保密、防盗水印与全局面料色卡库
 */

import {
  StudioApi,
  CATEGORY_LABELS,
  DEFAULT_FABRIC_PALETTE,
  deriveThemeTokens,
  applyThemeToDocument,
  normalizeHex,
  escHtml,
  safeJsonParse,
  formatFen,
  fenToYuanInput,
  yuanInputToFen,
  showToast,
  openModal,
  closeModal,
} from './studio-api.js';

const SHOWROOM_LEVEL_META = {
  public: { label: '公开引流馆', badge: 'badge--success' },
  passcode: { label: '口令私密馆', badge: 'badge--warn' },
  vip_dealer: { label: '核心大商馆', badge: 'badge--dark' },
};

const PRODUCT_STATUS_META = {
  on_sale: { label: '在售', badge: 'badge--success' },
  draft: { label: '草稿', badge: 'badge--warn' },
  off_shelf: { label: '已下架', badge: 'badge--neutral' },
};

const SAMPLE_COVER_IMAGES = [
  { label: '意式云朵沙发', url: '/images/sofa-tihua-hero.jpg' },
  { label: '真皮转角沙发', url: '/images/sofa-corner-real.png' },
  { label: '实木直排沙发', url: '/images/sofa-1.jpg' },
  { label: '现代双人软床', url: '/images/bed-double.jpg' },
  { label: '悬浮岩板电视柜', url: '/images/cabinet-tv.jpg' },
  { label: '原木大板餐桌', url: '/images/cabinet-wardrobe.jpg' },
];

function normalizeProduct(raw) {
  const highlights = safeJsonParse(raw.highlights ?? raw.highlights_json, []);
  const craftProof = safeJsonParse(raw.craftProof ?? raw.craft_proof_json, {}) || {};
  const gallery = safeJsonParse(raw.gallery ?? raw.gallery_json, []);
  return {
    id: raw.id,
    legacyCode: raw.legacyCode || raw.legacy_code || '',
    categoryId: raw.categoryId || raw.category_id || raw.category || 'sofa',
    name: raw.name || '未命名商品',
    subtitle: raw.subtitle || '',
    minRetailPriceFen: Number(raw.minRetailPriceFen ?? raw.min_retail_price_fen ?? raw.retailPriceFen ?? 0) || 0,
    maxRetailPriceFen: Number(raw.maxRetailPriceFen ?? raw.max_retail_price_fen ?? 0) || 0,
    wholesalePriceFen: Number(raw.wholesalePriceFen ?? raw.wholesale_price_fen ?? 0) || 0,
    costPriceFen: Number(raw.costPriceFen ?? raw.cost_price_fen ?? 0) || 0,
    displayPriceText: raw.displayPriceText || raw.display_price_text || raw.price || '',
    lengthMm: Number(raw.lengthMm ?? raw.length_mm ?? 0) || 0,
    widthMm: Number(raw.widthMm ?? raw.width_mm ?? 0) || 0,
    heightMm: Number(raw.heightMm ?? raw.height_mm ?? 0) || 0,
    sizeText: raw.sizeText || raw.size_text || raw.size || '',
    description: raw.description || '',
    highlights: Array.isArray(highlights) ? highlights : [],
    coverImage: raw.coverImage || raw.cover_image || raw.image || '/images/sofa-1.jpg',
    gallery: Array.isArray(gallery) ? gallery : [],
    craftProof,
    showroomLevel: raw.showroomLevel || raw.showroom_level || 'public',
    status: raw.status || 'on_sale',
    isSourced: Boolean(raw.isSourced),
    skus: Array.isArray(raw.skus) ? raw.skus : [],
  };
}

function inferCategoryFromText(text) {
  const s = String(text || '');
  if (/(双人床|软床|大床|实木床|床)/.test(s)) return 'bed';
  if (/(电视柜|衣柜|斗柜|餐边柜|柜)/.test(s)) return 'cabinet';
  if (/(餐桌|茶几|长桌|圆桌|桌)/.test(s)) return 'table';
  if (/(单椅|休闲椅|餐椅|椅)/.test(s)) return 'chair';
  return 'sofa';
}

function defaultCoverByCat(cat) {
  if (cat === 'bed') return '/images/bed-double.jpg';
  if (cat === 'cabinet') return '/images/cabinet-tv.jpg';
  if (cat === 'table') return '/images/cabinet-wardrobe.jpg';
  return '/images/sofa-tihua-hero.jpg';
}

/**
 * 本地高精度微信合并转发文案拆解器（后端 parse-wechat 不可用或即时预览时使用）
 */
function parseWechatTextLocal(rawText) {
  const lines = String(rawText || '')
    .split(/\n+/)
    .map((l) => l.trim())
    .filter((l) => l.length >= 3);

  const items = [];
  for (const line of lines) {
    const cleanLine = line.replace(/^[\d一二三四五六七八九十]+[、.．)\s]+/, '').trim();
    const parts = cleanLine.split(/[，,；;]+/).map((p) => p.trim()).filter(Boolean);
    const name = parts[0] || cleanLine.slice(0, 20);
    const categoryId = inferCategoryFromText(cleanLine);

    const sizeMatch = cleanLine.match(/(\d+(?:\.\d+)?)\s*(?:米|m|M)(?:\s*[×xX*]\s*(\d+(?:\.\d+)?)\s*(?:米|m|M)?)?/);
    const lengthMm = sizeMatch ? Math.round(parseFloat(sizeMatch[1]) * 1000) : 0;
    const widthMm = sizeMatch && sizeMatch[2] ? Math.round(parseFloat(sizeMatch[2]) * 1000) : 0;
    const sizeText = sizeMatch ? sizeMatch[0] : '常规定制尺寸';

    const wholesaleMatch = cleanLine.match(/(?:出厂|批发|拿货|提货|厂价|底价)\s*[¥￥]?\s*(\d{3,6})/);
    const retailMatch = cleanLine.match(/(?:零售|标价|售价|门店|建议|卖)\s*[¥￥]?\s*(\d{3,6})/);
    const anyNumMatch = cleanLine.match(/[¥￥]\s*(\d{3,6})/);

    const wholesaleYuan = wholesaleMatch ? parseInt(wholesaleMatch[1], 10) : 0;
    let retailYuan = retailMatch ? parseInt(retailMatch[1], 10) : (anyNumMatch ? parseInt(anyNumMatch[1], 10) : 0);
    if (!retailYuan && wholesaleYuan > 0) {
      retailYuan = Math.round((wholesaleYuan * 1.9) / 100) * 100 - 20;
    }

    const materialTags = ['头层牛皮', '纳帕皮', '科技布', '雪尼尔', '棉麻', '北美黑胡桃', '黑胡桃', '实木', '岩板', '鹅绒', '落叶松']
      .filter((kw) => cleanLine.includes(kw));

    items.push({
      name,
      subtitle: materialTags.length ? `${materialTags.join(' · ')} · 微信极速建档` : '微信合并转发极速建档',
      categoryId,
      sizeText,
      lengthMm,
      widthMm,
      heightMm: categoryId === 'sofa' ? 780 : 900,
      wholesalePriceFen: wholesaleYuan * 100,
      minRetailPriceFen: retailYuan * 100,
      displayPriceText: retailYuan > 0 ? `¥${retailYuan.toLocaleString('zh-CN')} 起` : '到店询价',
      highlights: materialTags.length ? materialTags.map((m) => `甄选${m}工艺`) : ['支持按客厅尺寸微调定制'],
      coverImage: defaultCoverByCat(categoryId),
      showroomLevel: 'public',
      status: 'draft',
    });
  }
  return items;
}

/**
 * 解析报价表 CSV / Excel 制表符粘贴文本
 */
function parseSpreadsheetText(rawText, { hidePrices = true } = {}) {
  const lines = String(rawText || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length === 0) return [];

  const splitRow = (line) => (line.includes('\t') ? line.split('\t') : line.split(/[,，]/))
    .map((c) => c.trim().replace(/^"|"$/g, ''));

  const firstCells = splitRow(lines[0]);
  const looksLikeHeader = firstCells.some((c) => /(名称|款名|型号|品类|出厂|批发|零售|尺寸)/.test(c));
  const dataLines = looksLikeHeader ? lines.slice(1) : lines;

  return dataLines.map((line) => {
    const cols = splitRow(line);
    const name = cols[0] || '批量导入款';
    const rawCat = cols[1] || name;
    const categoryId = ['sofa', 'bed', 'cabinet', 'table', 'chair'].includes(rawCat)
      ? rawCat
      : inferCategoryFromText(rawCat);
    const sizeText = cols[2] || '标准规格';
    const wholesaleYuan = parseInt(String(cols[3] || '').replace(/[^\d]/g, ''), 10) || 0;
    const retailYuan = parseInt(String(cols[4] || '').replace(/[^\d]/g, ''), 10) || (wholesaleYuan ? wholesaleYuan * 2 : 0);
    const coverImage = (cols[5] && (/^(https?:\/\/|\/)/.test(cols[5]))) ? cols[5] : defaultCoverByCat(categoryId);
    const showroomLevel = ['public', 'passcode', 'vip_dealer'].includes(cols[6]) ? cols[6] : 'public';

    return {
      name,
      subtitle: '报价表批量导入',
      categoryId,
      sizeText,
      wholesalePriceFen: wholesaleYuan * 100,
      minRetailPriceFen: retailYuan * 100,
      displayPriceText: hidePrices ? '留资解锁工厂直享价' : (retailYuan > 0 ? `¥${retailYuan.toLocaleString('zh-CN')} 起` : '到店询价'),
      coverImage,
      showroomLevel,
      status: hidePrices ? 'draft' : 'on_sale',
    };
  }).filter((it) => it.name);
}

function readFileAsDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(new Error('读取图片失败'));
    reader.readAsDataURL(file);
  });
}

async function importDraftItems(items, { hidePrices = false } = {}) {
  const targetStatus = hidePrices ? 'draft' : 'on_sale';
  const res = await StudioApi.batchIngestProducts({
    mode: 'catalog_import',
    items,
    targetStatus,
  });
  return Number(res.importedCount ?? res.products?.length ?? items.length);
}

// =====================================================================
// Tab 2：商品上新与商品库
// =====================================================================
export function createProductsTab({ mountEl, getContext, onProductsUpdated, onGoNetwork }) {
  const state = {
    statusFilter: '',
    searchQuery: '',
    ownProducts: [],
    sourcedProducts: [],
    products: [],
    loading: false,
  };

  async function refresh() {
    state.loading = true;
    render();
    try {
      const res = await StudioApi.getProducts();
      state.ownProducts = (res.ownProducts || []).map(normalizeProduct);
      state.sourcedProducts = (res.sourcedProducts || []).map((r) => ({ ...normalizeProduct(r), isSourced: true }));
      state.products = [...state.ownProducts, ...state.sourcedProducts];
      if (typeof onProductsUpdated === 'function') {
        onProductsUpdated(state.products);
      }
    } catch (err) {
      showToast(err.message || '加载商品库失败', 'error');
    } finally {
      state.loading = false;
      render();
    }
  }

  // ---- 通道 1：像发朋友圈连选多图上新 ----
  function openMomentsUploadModal() {
    let selectedFiles = [];

    const renderBody = () => `
      <p style="margin:0 0 12px;font-size:13.5px;color:var(--gray);">
        像发微信朋友圈一样一次连选 1–9 张车间或展厅实拍图，勾选 AI 棚拍重生后将自动去除杂乱背景。
      </p>
      <label class="upload-dropzone" for="moments-file-input">
        <div style="font-size:28px;margin-bottom:6px;">📸</div>
        <strong style="display:block;font-size:15.5px;">点击连选多张实拍家具图</strong>
        <small style="color:var(--gray);">支持 JPG / PNG / WebP，可一次多选</small>
        <input id="moments-file-input" type="file" accept="image/*" multiple hidden />
      </label>

      <div id="moments-preview-area"></div>

      <div class="switch-row" style="padding:10px 12px;background:var(--brand-soft);border-radius:12px;border:1px solid var(--brand-border);margin-bottom:10px;">
        <div>
          <div class="switch-row__title">✨ 自动 AI 去除车间杂乱背景变棚拍图</div>
          <div class="switch-row__desc">自动抠除车间纸箱/塑料膜，生成干净棚拍白底图与高质感主图（原图自动保留进相册）</div>
        </div>
        <label class="toggle">
          <input type="checkbox" id="moments-beautify" checked />
          <span class="toggle-track"></span>
        </label>
      </div>

      <div class="field" style="margin-bottom:12px;">
        <label for="moments-scene-style">棚拍重生影棚风格</label>
        <select id="moments-scene-style">
          <option value="warm_minimal">暖调奶油极简影棚（家具通用最耐看）</option>
          <option value="pure_white">纯净白底电商棚拍（突出轮廓与面料）</option>
          <option value="luxury_gallery">意式高定艺术馆微水泥（高客单真皮/实木）</option>
        </select>
      </div>

      <div class="form-grid-2">
        <div class="field">
          <label for="moments-cat">默认归属品类</label>
          <select id="moments-cat">
            <option value="sofa">沙发</option>
            <option value="bed">双人床 / 软床</option>
            <option value="cabinet">电视柜 / 柜类</option>
            <option value="table">餐桌 / 茶几</option>
          </select>
        </div>
        <div class="field">
          <label for="moments-status">入库初始状态</label>
          <select id="moments-status">
            <option value="on_sale">立即上架在售</option>
            <option value="draft">先存草稿箱再改价</option>
          </select>
        </div>
      </div>
    `;

    const panel = openModal({
      title: '📸 像发朋友圈一样连选多图上新',
      bodyHtml: renderBody(),
      footerHtml: `
        <button type="button" class="btn btn--outline" data-modal-close>取消</button>
        <button type="button" class="btn btn--primary" id="moments-submit-btn" disabled>🚀 开始批量生成商品</button>
      `,
    });
    if (!panel) return;

    const fileInput = panel.querySelector('#moments-file-input');
    const previewArea = panel.querySelector('#moments-preview-area');
    const submitBtn = panel.querySelector('#moments-submit-btn');

    fileInput.addEventListener('change', async () => {
      const files = Array.from(fileInput.files || []).slice(0, 9);
      selectedFiles = [];
      for (const f of files) {
        const dataUrl = await readFileAsDataUrl(f);
        const cleanName = f.name.replace(/\.[^.]+$/, '').replace(/[_-]+/g, ' ').trim() || '展厅实拍新款';
        selectedFiles.push({ file: f, dataUrl, name: cleanName });
      }
      if (selectedFiles.length === 0) {
        previewArea.innerHTML = '';
        submitBtn.disabled = true;
        return;
      }
      previewArea.innerHTML = `
        <div class="upload-thumb-grid">
          ${selectedFiles.map((item, idx) => `
            <div class="upload-thumb-item">
              <img src="${item.dataUrl}" alt="预览图" />
              <input type="text" value="${escHtml(item.name)}" data-moment-name="${idx}" placeholder="款式名称" />
            </div>
          `).join('')}
        </div>
      `;
      submitBtn.disabled = false;
      submitBtn.textContent = `🚀 一键生成 ${selectedFiles.length} 款商品`;
    });

    submitBtn.addEventListener('click', async () => {
      if (selectedFiles.length === 0) return;
      submitBtn.disabled = true;
      submitBtn.textContent = 'AI 棚拍处理入库中…';

      const beautify = panel.querySelector('#moments-beautify').checked;
      const categoryId = panel.querySelector('#moments-cat').value;
      const status = panel.querySelector('#moments-status').value;

      selectedFiles.forEach((item, idx) => {
        const inp = panel.querySelector(`[data-moment-name="${idx}"]`);
        if (inp && inp.value.trim()) item.name = inp.value.trim();
      });

      try {
        const fd = new FormData();
        fd.append('mode', 'photos');
        fd.append('targetStatus', status);
        fd.append('studioBeautify', beautify ? 'true' : 'false');
        fd.append('sceneStyle', panel.querySelector('#moments-scene-style')?.value || 'warm_minimal');
        fd.append('categoryId', categoryId);
        selectedFiles.forEach((it) => fd.append('files', it.file));

        const res = await StudioApi.batchIngestProducts(fd);
        const created = Array.isArray(res.products) ? res.products : [];
        // 将用户自定义微调后的名称同步到对应新建商品
        await Promise.allSettled(
          created.map((prod, idx) => {
            const custom = selectedFiles[idx]?.name;
            if (custom && custom !== prod.name) {
              return StudioApi.updateProduct(prod.id, {
                name: custom,
                subtitle: beautify ? 'AI 棚拍去杂乱背景处理 · 支持客厅试摆' : prod.subtitle,
              });
            }
            return Promise.resolve();
          })
        );
        closeModal();
        showToast(`已成功入库 ${created.length || selectedFiles.length} 款商品${beautify ? '（已完成棚拍去杂背景）' : ''}`, 'success');
        await refresh();
      } catch (err) {
        showToast(err.message || '批量上传失败', 'error');
        submitBtn.disabled = false;
        submitBtn.textContent = `🚀 一键生成 ${selectedFiles.length} 款商品`;
      }
    });
  }

  // ---- 通道 2：微信合并转发一键建档 ----
  function openWechatForwardModal() {
    let parsedDrafts = [];

    const panel = openModal({
      title: '💬 微信合并转发一键建档',
      bodyHtml: `
        <p style="margin:0 0 10px;font-size:13.5px;color:var(--gray);">
          直接粘贴平时发给客户的微信报价/图文描述，系统自动拆解出型号、尺寸、材质、出厂价与零售价！
        </p>
        <div style="display:flex;gap:8px;flex-wrap:wrap;margin-bottom:10px;">
          <button type="button" class="btn btn--soft btn--sm" id="wx-fill-demo-1">填入佛山沙发示例</button>
          <button type="button" class="btn btn--soft btn--sm" id="wx-fill-demo-2">填入南康实木示例</button>
        </div>
        <div class="field">
          <label for="wx-raw-text">粘贴微信聊天转发文案（每行一款）</label>
          <textarea id="wx-raw-text" rows="5" placeholder="例：802云朵沙发，3.2米科技布，出厂3800零售7980"></textarea>
        </div>
        <button type="button" class="btn btn--primary btn--full" id="wx-parse-btn">✨ AI 智能拆解成结构化商品草稿</button>
        <div id="wx-drafts-mount" class="draft-parse-list"></div>
      `,
      footerHtml: `
        <button type="button" class="btn btn--outline" data-modal-close>取消</button>
        <button type="button" class="btn btn--accent" id="wx-commit-btn" disabled>确认批量入库</button>
      `,
    });
    if (!panel) return;

    const rawInput = panel.querySelector('#wx-raw-text');
    const parseBtn = panel.querySelector('#wx-parse-btn');
    const draftsMount = panel.querySelector('#wx-drafts-mount');
    const commitBtn = panel.querySelector('#wx-commit-btn');

    panel.querySelector('#wx-fill-demo-1').addEventListener('click', () => {
      rawInput.value = [
        '802云朵沙发，3.2米纳米防猫抓科技布，俄罗斯落叶松内架，出厂3800零售7980',
        '809意式大象灰真皮转角沙发，3.6米意大利头层纳帕皮，出厂6200零售13800',
        '605米兰悬浮软床，1.8米头层牛皮齐边款，出厂3100零售6880',
      ].join('\n');
    });

    panel.querySelector('#wx-fill-demo-2').addEventListener('click', () => {
      rawInput.value = [
        'SH-08宋韵黑胡桃实木三人沙发，2.4米北美FAS黑胡桃燕尾榫，出厂5200零售10800',
        'SH-12整板大板黑胡桃餐桌，1.8米德国木蜡油一桌四椅，出厂3300零售6880',
      ].join('\n');
    });

    const renderDrafts = () => {
      if (parsedDrafts.length === 0) {
        draftsMount.innerHTML = '';
        commitBtn.disabled = true;
        return;
      }
      draftsMount.innerHTML = `
        <div style="font-size:13.5px;font-weight:700;color:var(--brand-ink);">已拆解出 ${parsedDrafts.length} 款商品草稿（可直接微调后入库）：</div>
        ${parsedDrafts.map((d, idx) => `
          <div class="draft-parse-item">
            <div class="form-grid-2">
              <div class="field" style="margin-bottom:8px;">
                <label>款式名称</label>
                <input type="text" value="${escHtml(d.name)}" data-wx-field="${idx}:name" />
              </div>
              <div class="field" style="margin-bottom:8px;">
                <label>尺寸说明</label>
                <input type="text" value="${escHtml(d.sizeText)}" data-wx-field="${idx}:sizeText" />
              </div>
            </div>
            <div class="form-grid-3">
              <div class="field" style="margin-bottom:0;">
                <label>品类</label>
                <select data-wx-field="${idx}:categoryId">
                  ${Object.entries(CATEGORY_LABELS).map(([k, v]) => `<option value="${k}" ${d.categoryId === k ? 'selected' : ''}>${v}</option>`).join('')}
                </select>
              </div>
              <div class="field" style="margin-bottom:0;">
                <label>🔒 出厂价(元)</label>
                <input type="number" value="${escHtml(fenToYuanInput(d.wholesalePriceFen))}" data-wx-field="${idx}:wholesaleYuan" />
              </div>
              <div class="field" style="margin-bottom:0;">
                <label>零售价(元)</label>
                <input type="number" value="${escHtml(fenToYuanInput(d.minRetailPriceFen))}" data-wx-field="${idx}:retailYuan" />
              </div>
            </div>
          </div>
        `).join('')}
      `;
      commitBtn.disabled = false;
      commitBtn.textContent = `确认批量入库（${parsedDrafts.length} 款）`;
    };

    parseBtn.addEventListener('click', async () => {
      const text = rawInput.value.trim();
      if (!text) {
        showToast('请先粘贴微信转发文案', 'error');
        return;
      }
      parseBtn.disabled = true;
      parseBtn.textContent = '正在智能拆解…';
      try {
        parsedDrafts = parseWechatTextLocal(text);
        renderDrafts();
        showToast(`已拆解出 ${parsedDrafts.length} 款商品草稿，可微调后批量入库`, 'success');
      } finally {
        parseBtn.disabled = false;
        parseBtn.textContent = '✨ AI 智能拆解成结构化商品草稿';
      }
    });

    commitBtn.addEventListener('click', async () => {
      if (parsedDrafts.length === 0) return;
      panel.querySelectorAll('[data-wx-field]').forEach((el) => {
        const [idxStr, field] = el.dataset.wxField.split(':');
        const idx = Number(idxStr);
        const item = parsedDrafts[idx];
        if (!item) return;
        if (field === 'wholesaleYuan') item.wholesalePriceFen = yuanInputToFen(el.value);
        else if (field === 'retailYuan') {
          item.minRetailPriceFen = yuanInputToFen(el.value);
          item.displayPriceText = item.minRetailPriceFen > 0 ? `${formatFen(item.minRetailPriceFen)} 起` : '到店询价';
        } else {
          item[field] = el.value.trim();
        }
      });

      commitBtn.disabled = true;
      commitBtn.textContent = '正在入库…';
      try {
        const count = await importDraftItems(parsedDrafts, { hidePrices: false });
        closeModal();
        showToast(`成功建档 ${count} 款商品！`, 'success');
        await refresh();
      } catch (err) {
        showToast(err.message || '入库失败', 'error');
        commitBtn.disabled = false;
        commitBtn.textContent = `确认批量入库（${parsedDrafts.length} 款）`;
      }
    });
  }

  // ---- 通道 3：报价表 / 微购相册批量导入 ----
  function openBatchCsvModal() {
    const panel = openModal({
      title: '📊 报价表 / 微购相册批量导入',
      bodyHtml: `
        <p style="margin:0 0 10px;font-size:13.5px;color:var(--gray);">
          直接从 Excel / WPS 报价单或微购相册导出清单复制粘贴，支持逗号或 Tab 分隔：<code>款式名,品类,尺寸,出厂价,零售价</code>。
        </p>
        <div style="margin-bottom:10px;">
          <button type="button" class="btn btn--soft btn--sm" id="csv-fill-sample">📋 填入 3 款家具报价单模板</button>
        </div>
        <div class="field">
          <label for="csv-raw-input">粘贴多行 CSV / 表格清单</label>
          <textarea id="csv-raw-input" rows="6" placeholder="款名,品类,尺寸,出厂价,零售价&#10;极简大象灰直排沙发,sofa,3.0米×1.0米,3600,7680"></textarea>
        </div>
        <div class="switch-row" style="padding:10px 12px;background:var(--cream);border-radius:12px;border:1px solid var(--stone);">
          <div>
            <div class="switch-row__title">🔒 批量入库默认隐藏价格（存草稿 + 询价展示）</div>
            <div class="switch-row__desc">防止同行抓取报价表底价，核对无误后再一键公开上架</div>
          </div>
          <label class="toggle">
            <input type="checkbox" id="csv-hide-price" checked />
            <span class="toggle-track"></span>
          </label>
        </div>
        <div id="csv-preview-count" class="field-hint" style="margin-top:10px;"></div>
      `,
      footerHtml: `
        <button type="button" class="btn btn--outline" data-modal-close>取消</button>
        <button type="button" class="btn btn--primary" id="csv-import-btn">⚡ 一键批量入库</button>
      `,
    });
    if (!panel) return;

    const rawEl = panel.querySelector('#csv-raw-input');
    const hideEl = panel.querySelector('#csv-hide-price');
    const previewEl = panel.querySelector('#csv-preview-count');
    const importBtn = panel.querySelector('#csv-import-btn');

    const updateCount = () => {
      const items = parseSpreadsheetText(rawEl.value, { hidePrices: hideEl.checked });
      previewEl.textContent = items.length ? `已识别 ${items.length} 条有效商品记录，随时可入库。` : '';
    };

    rawEl.addEventListener('input', updateCount);
    hideEl.addEventListener('change', updateCount);

    panel.querySelector('#csv-fill-sample').addEventListener('click', () => {
      rawEl.value = [
        '款式名称,品类,尺寸,出厂价,零售价',
        '2026意式大象灰直排科技布沙发,sofa,3.0米×1.02米,3400,7280',
        '轻奢头层纳帕皮齐边大床,bed,1.8米×2.0米,3100,6680',
        '雪山白岩板悬浮电视柜,cabinet,2.4米×0.42米,1850,3980',
      ].join('\n');
      updateCount();
    });

    importBtn.addEventListener('click', async () => {
      const items = parseSpreadsheetText(rawEl.value, { hidePrices: hideEl.checked });
      if (items.length === 0) {
        showToast('请先粘贴有效的报价表内容', 'error');
        return;
      }
      importBtn.disabled = true;
      importBtn.textContent = '批量入库中…';
      try {
        const count = await importDraftItems(items, { hidePrices: hideEl.checked });
        closeModal();
        showToast(`已批量入库 ${count} 款商品${hideEl.checked ? '（已默认隐藏价格防泄密）' : ''}`, 'success');
        await refresh();
      } catch (err) {
        showToast(err.message || '批量导入失败', 'error');
        importBtn.disabled = false;
        importBtn.textContent = '⚡ 一键批量入库';
      }
    });
  }

  // ---- 通道 4：单款精细录入 / 编辑 ----
  function openProductEditorModal(existing = null) {
    const p = existing ? normalizeProduct(existing) : {
      id: '',
      name: '',
      subtitle: '',
      categoryId: 'sofa',
      minRetailPriceFen: 0,
      maxRetailPriceFen: 0,
      wholesalePriceFen: 0,
      costPriceFen: 0,
      displayPriceText: '',
      lengthMm: 3000,
      widthMm: 1000,
      heightMm: 780,
      sizeText: '3.0 米 × 1.0 米',
      description: '',
      highlights: [],
      coverImage: '/images/sofa-tihua-hero.jpg',
      craftProof: { frame: '', sponge: '', fabric: '', inspection: '' },
      showroomLevel: 'public',
      status: 'on_sale',
      skus: [],
    };
    const draftSkus = Array.isArray(p.skus) ? p.skus.map((s) => ({ ...s })) : [];

    const panel = openModal({
      title: existing ? `编辑商品 · ${p.name}` : '✍️ 单款精细录入商品',
      bodyHtml: `
        <form id="product-editor-form">
          <div class="field">
            <label for="pe-name">商品名称 *</label>
            <input id="pe-name" type="text" value="${escHtml(p.name)}" placeholder="如：慕野·意式云朵豆腐块沙发" required />
          </div>
          <div class="form-grid-2">
            <div class="field">
              <label for="pe-cat">家具品类</label>
              <select id="pe-cat">
                ${Object.entries(CATEGORY_LABELS).map(([k, v]) => `<option value="${k}" ${p.categoryId === k ? 'selected' : ''}>${v}</option>`).join('')}
              </select>
            </div>
            <div class="field">
              <label for="pe-status">售卖状态</label>
              <select id="pe-status">
                <option value="on_sale" ${p.status === 'on_sale' ? 'selected' : ''}>在售（展厅展示）</option>
                <option value="draft" ${p.status === 'draft' ? 'selected' : ''}>草稿（仅后台可见）</option>
                <option value="off_shelf" ${p.status === 'off_shelf' ? 'selected' : ''}>下架停售</option>
              </select>
            </div>
          </div>

          <div class="field">
            <label for="pe-subtitle">一句话核心卖点副标题</label>
            <input id="pe-subtitle" type="text" value="${escHtml(p.subtitle)}" placeholder="如：俄罗斯落叶松内架 · 45D高回弹冷发泡 · 防猫抓" />
          </div>

          <div class="field">
            <label>封面主图（支持直接选图或上传本地图）</label>
            <div style="display:flex;gap:10px;align-items:center;margin-bottom:8px;">
              <img id="pe-cover-preview" src="${escHtml(p.coverImage)}" alt="封面预览" style="width:68px;height:68px;border-radius:10px;object-fit:cover;border:1px solid var(--stone);" />
              <div style="flex:1;min-width:0;">
                <input id="pe-cover-url" type="text" value="${escHtml(p.coverImage)}" placeholder="/images/sofa-1.jpg" style="margin-bottom:6px;" />
                <label class="btn btn--outline btn--sm" style="cursor:pointer;">
                  上传本地实拍图
                  <input id="pe-cover-file" type="file" accept="image/*" hidden />
                </label>
              </div>
            </div>
            <div class="chip-pool">
              ${SAMPLE_COVER_IMAGES.map((img) => `
                <button type="button" class="choice-chip" data-pick-sample-img="${escHtml(img.url)}">${img.label}</button>
              `).join('')}
            </div>
          </div>

          <div class="card" style="background:var(--cream);margin-bottom:14px;">
            <div style="font-size:14px;font-weight:700;margin-bottom:10px;">💰 四层分级价格设置（单位：元）</div>
            <div class="form-grid-3">
              <div class="field" style="margin-bottom:8px;">
                <label for="pe-retail">对外零售起价(元)</label>
                <input id="pe-retail" type="number" min="0" value="${escHtml(fenToYuanInput(p.minRetailPriceFen))}" placeholder="如 7980" />
              </div>
              <div class="field" style="margin-bottom:8px;">
                <label for="pe-wholesale">🔒 出厂批发价(元)</label>
                <input id="pe-wholesale" type="number" min="0" value="${escHtml(fenToYuanInput(p.wholesalePriceFen))}" placeholder="仅经销商/老板可见" />
              </div>
              <div class="field" style="margin-bottom:8px;">
                <label for="pe-cost">🔒 生产成本底价(元)</label>
                <input id="pe-cost" type="number" min="0" value="${escHtml(fenToYuanInput(p.costPriceFen))}" placeholder="仅老板本人可见" />
              </div>
            </div>
            <div class="form-grid-2">
              <div class="field" style="margin-bottom:0;">
                <label for="pe-display-price">C 端展示价文案（留空自动生成）</label>
                <input id="pe-display-price" type="text" value="${escHtml(p.displayPriceText)}" placeholder="如 ¥7,980 起 或 到店询价" />
              </div>
              <div class="field" style="margin-bottom:0;">
                <label for="pe-showroom">展厅可见防抄版级别</label>
                <select id="pe-showroom">
                  <option value="public" ${p.showroomLevel === 'public' ? 'selected' : ''}>公开引流馆（所有扫码客户可见）</option>
                  <option value="passcode" ${p.showroomLevel === 'passcode' ? 'selected' : ''}>口令私密馆（输入展厅口令解锁）</option>
                  <option value="vip_dealer" ${p.showroomLevel === 'vip_dealer' ? 'selected' : ''}>核心大商馆（仅认证合作商可见）</option>
                </select>
              </div>
            </div>
          </div>

          <div class="form-grid-3">
            <div class="field">
              <label for="pe-len">长度 (mm)</label>
              <input id="pe-len" type="number" min="0" value="${escHtml(p.lengthMm || '')}" placeholder="3200" />
            </div>
            <div class="field">
              <label for="pe-wid">深度/宽 (mm)</label>
              <input id="pe-wid" type="number" min="0" value="${escHtml(p.widthMm || '')}" placeholder="1050" />
            </div>
            <div class="field">
              <label for="pe-hei">高度 (mm)</label>
              <input id="pe-hei" type="number" min="0" value="${escHtml(p.heightMm || '')}" placeholder="780" />
            </div>
          </div>

          <div class="field">
            <label for="pe-size-text">尺寸文案（AI 导购与卡片展示用）</label>
            <input id="pe-size-text" type="text" value="${escHtml(p.sizeText)}" placeholder="如：3.2 米 × 1.05 米（支持每 10cm 改尺）" />
          </div>

          <div class="card" style="background:var(--cream);margin-bottom:14px;">
            <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;margin-bottom:8px;">
              <div>
                <div style="font-size:14px;font-weight:700;">📐 多 SKU 规格矩阵（如 2.8m / 3.2m / 3.6m 不同价）</div>
                <div style="font-size:12px;color:var(--gray);">配置后顾客在展厅详情与算价单可直接点选规格联动售价</div>
              </div>
              <div style="display:flex;gap:6px;flex-wrap:wrap;">
                <button type="button" class="btn btn--soft btn--sm" id="pe-sku-preset-btn">⚡ 一键生成 2.8/3.2/3.6m</button>
                <button type="button" class="btn btn--outline btn--sm" id="pe-sku-add-btn">+ 新增规格</button>
              </div>
            </div>
            <div id="pe-sku-matrix-rows" style="display:flex;flex-direction:column;gap:8px;"></div>
          </div>

          <div class="card" style="background:var(--brand-soft);border-color:var(--brand-border);margin-bottom:14px;">
            <div style="font-size:14px;font-weight:700;color:var(--brand-ink);margin-bottom:8px;">🪵 内架工艺证据链标签（提升高客单成交信任）</div>
            <div class="form-grid-2">
              <div class="field" style="margin-bottom:8px;">
                <label for="pe-craft-frame">实木内架 / 结构框架</label>
                <input id="pe-craft-frame" type="text" value="${escHtml(p.craftProof?.frame || '')}" placeholder="如：俄罗斯落叶松全实木内架质保10年" />
              </div>
              <div class="field" style="margin-bottom:8px;">
                <label for="pe-craft-sponge">填充海绵 / 坐感参数</label>
                <input id="pe-craft-sponge" type="text" value="${escHtml(p.craftProof?.sponge || '')}" placeholder="如：45D高回弹冷发泡+70%白鹅绒" />
              </div>
              <div class="field" style="margin-bottom:0;">
                <label for="pe-craft-fabric">面料 / 涂装环保标准</label>
                <input id="pe-craft-fabric" type="text" value="${escHtml(p.craftProof?.fabric || p.craftProof?.finish || '')}" placeholder="如：意大利进口头层纳帕牛皮/德国木蜡油" />
              </div>
              <div class="field" style="margin-bottom:0;">
                <label for="pe-craft-inspect">验货与质保承诺</label>
                <input id="pe-craft-inspect" type="text" value="${escHtml(p.craftProof?.inspection || p.craftProof?.warranty || '')}" placeholder="如：底布拉链可拉开检视、发货前视频验货" />
              </div>
            </div>
          </div>

          <div class="field">
            <label for="pe-highlights">亮点卖点标签（用逗号或换行分隔）</label>
            <textarea id="pe-highlights" rows="2" placeholder="防猫抓耐磨五万次，可拆洗外套，电梯直入">${escHtml((p.highlights || []).join('\n'))}</textarea>
          </div>

          <div class="field" style="margin-bottom:0;">
            <label for="pe-desc">详细介绍</label>
            <textarea id="pe-desc" rows="3" placeholder="介绍版型、坐感、适用户型等">${escHtml(p.description)}</textarea>
          </div>
        </form>
      `,
      footerHtml: `
        <button type="button" class="btn btn--outline" data-modal-close>取消</button>
        <button type="button" class="btn btn--primary" id="pe-save-btn">${existing ? '保存修改' : '发布入库'}</button>
      `,
    });
    if (!panel) return;

    const coverUrlInput = panel.querySelector('#pe-cover-url');
    const coverPreview = panel.querySelector('#pe-cover-preview');
    const coverFile = panel.querySelector('#pe-cover-file');

    coverUrlInput.addEventListener('input', () => {
      if (coverUrlInput.value.trim()) coverPreview.src = coverUrlInput.value.trim();
    });
    coverFile.addEventListener('change', async () => {
      const f = coverFile.files?.[0];
      if (!f) return;
      const dataUrl = await readFileAsDataUrl(f);
      coverUrlInput.value = dataUrl;
      coverPreview.src = dataUrl;
    });
    panel.querySelectorAll('[data-pick-sample-img]').forEach((btn) => {
      btn.addEventListener('click', () => {
        coverUrlInput.value = btn.dataset.pickSampleImg;
        coverPreview.src = btn.dataset.pickSampleImg;
      });
    });

    // 多 SKU 规格矩阵可视化编辑
    const skuRowsEl = panel.querySelector('#pe-sku-matrix-rows');
    const renderSkuRows = () => {
      if (!skuRowsEl) return;
      if (draftSkus.length === 0) {
        skuRowsEl.innerHTML = `<div style="font-size:12.5px;color:var(--gray);padding:6px 2px;">暂未配置多规格（可点右上角「一键生成 2.8/3.2/3.6m」或「+ 新增规格」）</div>`;
        return;
      }
      skuRowsEl.innerHTML = draftSkus.map((s, idx) => `
        <div class="sku-matrix-row" data-sku-row="${idx}" style="display:grid;grid-template-columns:1.4fr 0.85fr 0.85fr 0.85fr auto;gap:6px;align-items:center;padding:8px;border-radius:10px;background:#FFF;border:1px solid var(--stone);">
          <input type="text" data-sku-field="specLabel" value="${escHtml(s.specLabel || '')}" placeholder="规格名 如 3.2m贵妃位" style="min-height:36px;padding:0 8px;font-size:13px;" />
          <input type="number" data-sku-field="lengthMm" min="0" value="${escHtml(s.lengthMm || '')}" placeholder="长mm" style="min-height:36px;padding:0 8px;font-size:13px;" />
          <input type="number" data-sku-field="retailYuan" min="0" value="${escHtml(fenToYuanInput(s.retailPriceFen))}" placeholder="零售(元)" style="min-height:36px;padding:0 8px;font-size:13px;" />
          <input type="number" data-sku-field="wholesaleYuan" min="0" value="${escHtml(fenToYuanInput(s.wholesalePriceFen))}" placeholder="批发(元)" style="min-height:36px;padding:0 8px;font-size:13px;" />
          <button type="button" class="btn btn--danger-outline btn--sm" data-sku-del="${idx}" style="min-height:34px;padding:0 8px;">删</button>
        </div>
      `).join('');

      skuRowsEl.querySelectorAll('.sku-matrix-row').forEach((row) => {
        const idx = parseInt(row.dataset.skuRow, 10);
        row.querySelectorAll('[data-sku-field]').forEach((inp) => {
          inp.addEventListener('input', () => {
            const field = inp.dataset.skuField;
            if (!draftSkus[idx]) return;
            if (field === 'specLabel') draftSkus[idx].specLabel = inp.value;
            else if (field === 'lengthMm') draftSkus[idx].lengthMm = parseInt(inp.value, 10) || 0;
            else if (field === 'retailYuan') draftSkus[idx].retailPriceFen = yuanInputToFen(inp.value);
            else if (field === 'wholesaleYuan') draftSkus[idx].wholesalePriceFen = yuanInputToFen(inp.value);
          });
        });
      });
      skuRowsEl.querySelectorAll('[data-sku-del]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const idx = parseInt(btn.dataset.skuDel, 10);
          draftSkus.splice(idx, 1);
          renderSkuRows();
        });
      });
    };

    panel.querySelector('#pe-sku-add-btn')?.addEventListener('click', () => {
      draftSkus.push({
        skuCode: `SKU-${draftSkus.length + 1}`,
        specLabel: '',
        lengthMm: 3000,
        retailPriceFen: yuanInputToFen(panel.querySelector('#pe-retail')?.value) || 498000,
        wholesalePriceFen: yuanInputToFen(panel.querySelector('#pe-wholesale')?.value) || 0,
      });
      renderSkuRows();
    });

    panel.querySelector('#pe-sku-preset-btn')?.addEventListener('click', () => {
      const baseRetail = yuanInputToFen(panel.querySelector('#pe-retail')?.value) || 498000;
      const baseWholesale = yuanInputToFen(panel.querySelector('#pe-wholesale')?.value) || Math.round(baseRetail * 0.55);
      draftSkus.splice(
        0,
        draftSkus.length,
        { skuCode: 'S-280', specLabel: '2.8米 直排三人位', lengthMm: 2800, retailPriceFen: baseRetail, wholesalePriceFen: baseWholesale },
        { skuCode: 'S-320', specLabel: '3.2米 贵妃位/大三人', lengthMm: 3200, retailPriceFen: baseRetail + 80000, wholesalePriceFen: baseWholesale + 45000 },
        { skuCode: 'S-360', specLabel: '3.6米 大横厅尊享版', lengthMm: 3600, retailPriceFen: baseRetail + 160000, wholesalePriceFen: baseWholesale + 90000 },
      );
      renderSkuRows();
      showToast('已生成 2.8m / 3.2m / 3.6m 三档规格矩阵，可按需微调价格');
    });

    renderSkuRows();

    const saveBtn = panel.querySelector('#pe-save-btn');
    saveBtn.addEventListener('click', async () => {
      const name = panel.querySelector('#pe-name').value.trim();
      if (!name) {
        showToast('请填写商品名称', 'error');
        return;
      }

      const minRetailPriceFen = yuanInputToFen(panel.querySelector('#pe-retail').value);
      const wholesalePriceFen = yuanInputToFen(panel.querySelector('#pe-wholesale').value);
      const costPriceFen = yuanInputToFen(panel.querySelector('#pe-cost').value);
      const rawDisplay = panel.querySelector('#pe-display-price').value.trim();
      const displayPriceText = rawDisplay || (minRetailPriceFen > 0 ? `${formatFen(minRetailPriceFen)} 起` : '到店询价');

      const highlights = panel.querySelector('#pe-highlights').value
        .split(/[\n,，]+/)
        .map((s) => s.trim())
        .filter(Boolean);

      const craftProof = {
        frame: panel.querySelector('#pe-craft-frame').value.trim(),
        sponge: panel.querySelector('#pe-craft-sponge').value.trim(),
        fabric: panel.querySelector('#pe-craft-fabric').value.trim(),
        inspection: panel.querySelector('#pe-craft-inspect').value.trim(),
      };

      const cleanedSkus = draftSkus
        .filter((s) => String(s.specLabel || '').trim())
        .map((s, idx) => ({
          id: s.id || undefined,
          skuCode: s.skuCode || `SKU-${idx + 1}`,
          specLabel: String(s.specLabel).trim(),
          lengthMm: Number(s.lengthMm) || 0,
          retailPriceFen: Number(s.retailPriceFen) || 0,
          wholesalePriceFen: Number(s.wholesalePriceFen) || 0,
        }));

      const payload = {
        name,
        subtitle: panel.querySelector('#pe-subtitle').value.trim(),
        categoryId: panel.querySelector('#pe-cat').value,
        status: panel.querySelector('#pe-status').value,
        coverImage: coverUrlInput.value.trim() || defaultCoverByCat(panel.querySelector('#pe-cat').value),
        minRetailPriceFen,
        maxRetailPriceFen: minRetailPriceFen > 0 ? Math.round(minRetailPriceFen * 1.25) : 0,
        wholesalePriceFen,
        costPriceFen,
        displayPriceText,
        lengthMm: parseInt(panel.querySelector('#pe-len').value, 10) || 0,
        widthMm: parseInt(panel.querySelector('#pe-wid').value, 10) || 0,
        heightMm: parseInt(panel.querySelector('#pe-hei').value, 10) || 0,
        sizeText: panel.querySelector('#pe-size-text').value.trim(),
        showroomLevel: panel.querySelector('#pe-showroom').value,
        craftProof,
        highlights,
        description: panel.querySelector('#pe-desc').value.trim(),
        skus: cleanedSkus,
      };

      saveBtn.disabled = true;
      saveBtn.textContent = '保存中…';
      try {
        const rawCover = payload.coverImage;
        const isDataUrlCover = typeof rawCover === 'string' && rawCover.startsWith('data:image/');
        if (isDataUrlCover) {
          payload.coverImage = existing?.coverImage || defaultCoverByCat(payload.categoryId);
        }

        let targetId = existing?.id || '';
        if (existing) {
          await StudioApi.updateProduct(existing.id, payload);
        } else {
          const created = await StudioApi.createProduct(payload);
          targetId = created.product?.id || created.id || '';
        }

        if (isDataUrlCover && targetId) {
          await StudioApi.uploadProductImage(targetId, rawCover);
        }

        showToast(existing ? '商品已更新' : '新商品已成功入库！', 'success');
        closeModal();
        await refresh();
      } catch (err) {
        showToast(err.message || '保存失败', 'error');
        saveBtn.disabled = false;
        saveBtn.textContent = existing ? '保存修改' : '发布入库';
      }
    });
  }

  function renderProductCard(p) {
    const statusMeta = PRODUCT_STATUS_META[p.status] || { label: p.status, badge: 'badge--neutral' };
    const levelMeta = SHOWROOM_LEVEL_META[p.showroomLevel] || SHOWROOM_LEVEL_META.public;
    const craftKeys = Object.values(p.craftProof || {}).filter(Boolean);

    return `
      <article class="product-card" data-product-id="${escHtml(p.id)}">
        <div class="product-card__main">
          <img class="product-card__img" src="${escHtml(p.coverImage)}" alt="${escHtml(p.name)}" />
          <div class="product-card__body">
            <div style="display:flex;align-items:center;gap:5px;flex-wrap:wrap;margin-bottom:4px;">
              ${p.isSourced ? '<span class="badge badge--info">🤝 厂库认领换肤款</span>' : ''}
              <span class="badge ${statusMeta.badge}">${statusMeta.label}</span>
              <span class="badge ${levelMeta.badge}">${levelMeta.label}</span>
              <span class="badge badge--neutral">${escHtml(CATEGORY_LABELS[p.categoryId] || p.categoryId)}</span>
            </div>
            <h4 class="product-card__title">${escHtml(p.name)}</h4>
            <div class="product-card__prices">
              <span class="price-retail">${escHtml(p.displayPriceText || formatFen(p.minRetailPriceFen))}</span>
              ${p.wholesalePriceFen > 0 ? `<span class="price-secret">🔒批发 ${formatFen(p.wholesalePriceFen)}</span>` : ''}
              ${p.costPriceFen > 0 ? `<span class="price-secret">🔒成本 ${formatFen(p.costPriceFen)}</span>` : ''}
            </div>
            <div class="product-card__tags">
              ${p.sizeText ? `<span class="badge badge--neutral">📐 ${escHtml(p.sizeText)}</span>` : ''}
              ${Array.isArray(p.skus) && p.skus.length > 0 ? `<span class="badge badge--info">🏷️ 多规格 ×${p.skus.length}</span>` : ''}
              ${craftKeys.length ? `<span class="badge badge--brand">🪵 工艺证据 ×${craftKeys.length}</span>` : ''}
            </div>
          </div>
        </div>
        <div class="product-card__actions">
          ${p.isSourced
            ? `<button type="button" class="btn btn--soft btn--sm" data-prod-go-network>去「厂带百店」改名 / 调零售价</button>`
            : `<button type="button" class="btn btn--outline btn--sm" data-prod-toggle="${escHtml(p.id)}">
                 ${p.status === 'on_sale' ? '一键下架' : '一键上架'}
               </button>
               <button type="button" class="btn btn--soft btn--sm" data-prod-reshoot="${escHtml(p.id)}">✨ 棚拍重生</button>
               <button type="button" class="btn btn--soft btn--sm" data-prod-edit="${escHtml(p.id)}">编辑改价</button>
               <button type="button" class="btn btn--danger-outline btn--sm" data-prod-del="${escHtml(p.id)}" style="flex:0 0 auto;">删除</button>`}
        </div>
      </article>
    `;
  }

  function render() {
    if (!mountEl) return;
    const q = state.searchQuery.trim().toLowerCase();
    const filtered = state.products.filter((p) => {
      if (state.statusFilter && p.status !== state.statusFilter) return false;
      if (q && !`${p.name} ${p.subtitle} ${p.sizeText}`.toLowerCase().includes(q)) return false;
      return true;
    });

    const countStatus = (st) => (st ? state.products.filter((p) => p.status === st).length : state.products.length);

    mountEl.innerHTML = `
      <div class="section-toolbar">
        <div>
          <h3 class="section-heading">4 通道极速上新</h3>
          <p class="section-sub">让 50 岁老板像发微信朋友圈一样 3 分钟上完一整批家具</p>
        </div>
      </div>

      <div class="channel-grid">
        <button type="button" class="channel-card" id="ch-moments-btn">
          <span class="channel-card__icon">📸</span>
          <span class="channel-card__title">连选多图上新</span>
          <span class="channel-card__desc">像发朋友圈传实拍图 + AI 去车间杂乱背景变棚拍</span>
        </button>
        <button type="button" class="channel-card" id="ch-wechat-btn">
          <span class="channel-card__icon">💬</span>
          <span class="channel-card__title">微信转发一键建档</span>
          <span class="channel-card__desc">贴入发给客户的报价文字，自动拆解多款草稿</span>
        </button>
        <button type="button" class="channel-card" id="ch-csv-btn">
          <span class="channel-card__icon">📊</span>
          <span class="channel-card__title">报价表批量导入</span>
          <span class="channel-card__desc">CSV/Excel/微购清单粘贴入库，默认隐藏底价</span>
        </button>
        <button type="button" class="channel-card" id="ch-single-btn">
          <span class="channel-card__icon">✍️</span>
          <span class="channel-card__title">单款精细录入</span>
          <span class="channel-card__desc">精设零售/批发/成本价、私密馆级别与工艺证据链</span>
        </button>
      </div>

      <div class="section-toolbar" style="margin-top:8px;">
        <h3 class="section-heading">本店自有商品库（${state.products.length}）</h3>
        <input id="products-search-input" type="text" value="${escHtml(state.searchQuery)}" placeholder="搜索款名 / 材质 / 尺寸…"
          style="min-height:40px;padding:0 12px;border-radius:10px;border:1px solid var(--stone);background:#FFF;width:min(240px,100%);" />
      </div>

      <div class="filter-pills">
        ${[
          { k: '', label: '全部' },
          { k: 'on_sale', label: '在售' },
          { k: 'draft', label: '草稿' },
          { k: 'off_shelf', label: '已下架' },
        ].map((f) => `
          <button type="button" class="filter-pill${state.statusFilter === f.k ? ' active' : ''}" data-prod-status-filter="${f.k}">
            <span>${f.label}</span>
            <span class="filter-pill__count">${countStatus(f.k)}</span>
          </button>
        `).join('')}
      </div>

      ${state.loading && state.products.length === 0
        ? `<div class="empty-state"><div class="empty-state__title">正在加载商品库…</div></div>`
        : filtered.length === 0
          ? `<div class="empty-state">
               <div class="empty-state__title">暂无符合条件的商品</div>
               <p style="margin:6px 0 0;font-size:13.5px;">点击上方任意上新通道，30 秒建好第一批展厅爆款。</p>
             </div>`
          : `<div class="product-grid">${filtered.map(renderProductCard).join('')}</div>`
      }
    `;

    bindEvents();
  }

  function bindEvents() {
    mountEl.querySelector('#ch-moments-btn')?.addEventListener('click', openMomentsUploadModal);
    mountEl.querySelector('#ch-wechat-btn')?.addEventListener('click', openWechatForwardModal);
    mountEl.querySelector('#ch-csv-btn')?.addEventListener('click', openBatchCsvModal);
    mountEl.querySelector('#ch-single-btn')?.addEventListener('click', () => openProductEditorModal(null));

    mountEl.querySelector('#products-search-input')?.addEventListener('input', (e) => {
      state.searchQuery = e.target.value;
      render();
    });

    mountEl.querySelectorAll('[data-prod-status-filter]').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.statusFilter = btn.dataset.prodStatusFilter || '';
        render();
      });
    });

    mountEl.querySelectorAll('[data-prod-toggle]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const id = btn.dataset.prodToggle;
        const prod = state.products.find((x) => x.id === id);
        if (!prod) return;
        const nextStatus = prod.status === 'on_sale' ? 'off_shelf' : 'on_sale';
        btn.disabled = true;
        try {
          await StudioApi.updateProduct(id, { status: nextStatus });
          prod.status = nextStatus;
          showToast(nextStatus === 'on_sale' ? '已上架开售' : '已下架停售', 'success');
          if (typeof onProductsUpdated === 'function') onProductsUpdated(state.products);
          render();
        } catch (err) {
          showToast(err.message || '操作失败', 'error');
          btn.disabled = false;
        }
      });
    });

    mountEl.querySelectorAll('[data-prod-edit]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const prod = state.products.find((x) => x.id === btn.dataset.prodEdit);
        if (prod) openProductEditorModal(prod);
      });
    });

    mountEl.querySelectorAll('[data-prod-reshoot]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const prod = state.products.find((x) => x.id === btn.dataset.prodReshoot);
        if (!prod) return;
        const panel = openModal({
          title: `✨ AI 棚拍重生 · ${prod.name}`,
          bodyHtml: `
            <p style="margin:0 0 12px;font-size:13.5px;color:var(--gray);">
              去除车间/展厅杂物背景，换成干净杂志级影棚主图（原图自动保留在商品相册中，不丢失）。
            </p>
            <div style="display:flex;gap:12px;align-items:center;margin-bottom:14px;">
              <img src="${escHtml(prod.coverImage)}" alt="${escHtml(prod.name)}" style="width:92px;height:72px;border-radius:10px;object-fit:cover;border:1px solid var(--stone);" />
              <div class="field" style="flex:1;margin:0;">
                <label for="reshoot-style-select">选择影棚重生风格</label>
                <select id="reshoot-style-select">
                  <option value="warm_minimal">暖调奶油极简影棚</option>
                  <option value="pure_white">纯净白底电商棚拍</option>
                  <option value="luxury_gallery">意式高定艺术馆微水泥</option>
                </select>
              </div>
            </div>
            <div id="reshoot-result-box"></div>
          `,
          footerHtml: `
            <button type="button" class="btn btn--outline" data-modal-close>关闭</button>
            <button type="button" class="btn btn--primary" id="reshoot-run-btn">✨ 立即棚拍重生并替换主图</button>
          `,
        });
        if (!panel) return;
        const runBtn = panel.querySelector('#reshoot-run-btn');
        const resBox = panel.querySelector('#reshoot-result-box');
        runBtn?.addEventListener('click', async () => {
          const sceneStyle = panel.querySelector('#reshoot-style-select')?.value || 'warm_minimal';
          runBtn.disabled = true;
          runBtn.textContent = '正在棚拍重绘主图…';
          try {
            const res = await StudioApi.studioReshootProduct(prod.id, { sceneStyle, applyAsCover: true });
            const gradeTag = res.resultGrade === 'ai_reshoot' ? 'AI 真棚拍重绘' : '影棚柔光增强版';
            if (resBox) {
              resBox.innerHTML = `
                <div style="padding:10px;border-radius:12px;background:var(--cream);text-align:center;">
                  <div style="font-size:12.5px;font-weight:700;color:var(--brand-ink);margin-bottom:8px;">✅ 已生成并替换主图（${escHtml(gradeTag)} · ${res.latencyMs || 0}ms）</div>
                  <img src="${escHtml(res.reshootImageUrl || res.coverImage)}" alt="棚拍重生结果" style="max-width:100%;max-height:220px;border-radius:10px;object-fit:contain;" />
                </div>
              `;
            }
            showToast(`「${prod.name}」棚拍主图已更新！`, 'success');
            await refresh();
          } catch (err) {
            showToast(err.message || '棚拍重生失败', 'error');
          } finally {
            runBtn.disabled = false;
            runBtn.textContent = '✨ 换个风格重新棚拍';
          }
        });
      });
    });

    mountEl.querySelectorAll('[data-prod-go-network]').forEach((btn) => {
      btn.addEventListener('click', () => {
        if (typeof onGoNetwork === 'function') onGoNetwork();
      });
    });

    mountEl.querySelectorAll('[data-prod-del]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const id = btn.dataset.prodDel;
        const prod = state.products.find((x) => x.id === id);
        if (!prod) return;
        if (!window.confirm(`确认删除商品「${prod.name}」吗？删除后无法恢复。`)) return;
        try {
          await StudioApi.deleteProduct(id);
          showToast('商品已删除', 'success');
          await refresh();
        } catch (err) {
          showToast(err.message || '删除失败', 'error');
        }
      });
    });
  }

  return {
    refresh,
    render,
    getProducts: () => state.products,
  };
}

// =====================================================================
// Tab 5：店铺设置、美学防丑实验室、四层价格保密、防盗水印与全局面料色卡库
// =====================================================================
export function createSettingsTab({ mountEl, getContext, onTenantUpdated }) {
  const state = {
    tenant: null,
    fabricPalette: [],
    loading: false,
  };

  async function refresh() {
    state.loading = true;
    try {
      const latest = await StudioApi.getSettings();
      state.tenant = latest;
      state.fabricPalette = Array.isArray(latest.fabricPalette) && latest.fabricPalette.length
        ? JSON.parse(JSON.stringify(latest.fabricPalette))
        : JSON.parse(JSON.stringify(DEFAULT_FABRIC_PALETTE));
    } catch {
      const ctx = getContext ? getContext() : {};
      if (ctx.tenant) {
        state.tenant = ctx.tenant;
        state.fabricPalette = JSON.parse(JSON.stringify(ctx.tenant.fabricPalette || DEFAULT_FABRIC_PALETTE));
      }
    } finally {
      state.loading = false;
      render();
    }
  }

  function renderThemeLabHtml(seedHex, surfaceTone, shopName) {
    const rawHex = normalizeHex(seedHex, '#C8A86B');
    const tokens = deriveThemeTokens(rawHex, surfaceTone);
    const wasClamped = rawHex !== tokens.brandAccent;

    return `
      <div>
        <div style="font-size:13px;font-weight:700;margin-bottom:4px;">
          🛡️ 美学防丑算法实时演示 ${wasClamped ? '<span class="badge badge--brand">已自动压制刺眼高饱和色</span>' : '<span class="badge badge--success">雅致莫兰迪合规色</span>'}
        </div>
        <div style="font-size:12px;color:var(--gray);">
          输入种子 <code>${rawHex}</code> → 钳位强调色 <code>${tokens.brandAccent}</code> + 深墨文字 <code>${tokens.brandInk}</code>（WCAG AA 对比度 <strong>${tokens.contrastRatio}:1 ✓</strong>）
        </div>
        <div class="theme-compare-swatches">
          <div class="swatch-tile">
            <div class="swatch-tile__color" style="background:${rawHex}"></div>
            <div class="swatch-tile__label">原始输入<br>${rawHex}</div>
          </div>
          <div class="swatch-tile">
            <div class="swatch-tile__color" style="background:${tokens.brandAccent}"></div>
            <div class="swatch-tile__label">防丑强调色<br>${tokens.brandAccent}</div>
          </div>
          <div class="swatch-tile">
            <div class="swatch-tile__color" style="background:${tokens.brandInk}"></div>
            <div class="swatch-tile__label">WCAG深墨<br>${tokens.brandInk}</div>
          </div>
        </div>
      </div>
      <div class="mini-storefront-preview" style="background:${tokens.cream};color:${tokens.charcoal};border-color:${tokens.brandBorder};">
        <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:8px;">
          <strong style="font-size:14px;">${escHtml(shopName || '我的品牌展厅')}</strong>
          <span style="font-size:11px;padding:2px 8px;border-radius:99px;background:${tokens.brandSoft};color:${tokens.brandInk};border:1px solid ${tokens.brandBorder};">AI 展厅预览</span>
        </div>
        <div style="background:#FFF;border-radius:10px;padding:10px;border:1px solid ${tokens.stone};">
          <div style="font-size:13px;font-weight:700;margin-bottom:4px;">意式云朵豆腐块沙发</div>
          <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;">
            <span style="font-size:15px;font-weight:800;color:${tokens.brandInk};">¥8,980 起</span>
            <span style="padding:5px 10px;border-radius:8px;background:${tokens.charcoal};color:#FFF;font-size:11.5px;font-weight:600;">拍客厅试摆</span>
          </div>
        </div>
      </div>
    `;
  }

  function render() {
    if (!mountEl) return;
    const t = state.tenant || getContext?.()?.tenant;
    if (!t) {
      mountEl.innerHTML = `<div class="empty-state"><div class="empty-state__title">正在加载店铺设置…</div></div>`;
      return;
    }

    const themeCfg = t.themeConfig || {};
    const seedHex = normalizeHex(themeCfg.seedHex || themeCfg.brandAccent || '#C8A86B');
    const surfaceTone = themeCfg.surfaceTone || 'warm';
    const pricing = t.pricingPolicy || {};
    const privacy = t.privacyConfig || {};
    const notify = t.notifyConfig || {};
    const pricingMode = pricing.mode || 'public_retail';

    mountEl.innerHTML = `
      <div class="section-toolbar">
        <div>
          <h3 class="section-heading">店铺名片、美学防丑与保密防盗设置</h3>
          <p class="section-sub">管好价格防线、原版防盗水印、私密展厅口令与非标面料色卡库</p>
        </div>
        <button type="button" class="btn btn--primary" id="settings-save-all-btn">💾 保存全部设置</button>
      </div>

      <!-- 1. 店铺基础信息 -->
      <div class="card">
        <div class="card-head">
          <div>
            <h4 class="card-title">🏪 门店 / 工厂基础信息</h4>
            <p class="card-sub">将实时呈现在专属独立展厅 <code>/s/${escHtml(t.slug)}</code> 顶栏与拨号入口</p>
          </div>
        </div>
        <div class="form-grid-2">
          <div class="field">
            <label for="st-name">厂家 / 门店名称</label>
            <input id="st-name" type="text" value="${escHtml(t.name)}" />
          </div>
          <div class="field">
            <label for="st-slogan">品牌口号（Slogan）</label>
            <input id="st-slogan" type="text" value="${escHtml(t.slogan)}" placeholder="如：意式极简源头厂 · 头层纳帕直供" />
          </div>
          <div class="field">
            <label for="st-phone">客服 / 老板直拨电话</label>
            <input id="st-phone" type="tel" value="${escHtml(t.contactPhone)}" />
          </div>
          <div class="field">
            <label for="st-hours">营业 / 展厅接待时间</label>
            <input id="st-hours" type="text" value="${escHtml(t.businessHours)}" />
          </div>
        </div>
        <div class="field" style="margin-bottom:0;">
          <label for="st-addr">工厂展厅 / 门店地址</label>
          <input id="st-addr" type="text" value="${escHtml(t.address)}" />
        </div>
      </div>

      <!-- 2. 品牌主题种子色（美学防丑实验室） -->
      <div class="card">
        <div class="card-head">
          <div>
            <h4 class="card-title">🎨 品牌主题种子色（内置美学防丑算法）</h4>
            <p class="card-sub">哪怕挑最刺眼的大红色 <code>#FF0000</code> 或荧光绿，平台也会自动钳位为高级莫兰迪/朱砂陶土色</p>
          </div>
        </div>
        <div class="seed-picker-row" style="margin-bottom:10px;">
          <input id="st-seed-color" type="color" value="${escHtml(seedHex)}" class="color-swatch-input" />
          <div class="seed-presets">
            ${[
              { hex: '#C8A86B', name: '银杏暖金' },
              { hex: '#8B6F5C', name: '慕野陶褐' },
              { hex: '#6B4E3D', name: '松鹤胡桃' },
              { hex: '#4F7C74', name: '青瓷莫兰迪' },
              { hex: '#FF0000', name: '测防丑·大红' },
              { hex: '#00FF00', name: '测防丑·荧光绿' },
            ].map((p) => `
              <button type="button" class="choice-chip${seedHex === p.hex ? ' active' : ''}" data-st-seed="${p.hex}">
                <span style="display:inline-block;width:12px;height:12px;border-radius:50%;background:${p.hex};vertical-align:-1px;margin-right:5px;border:1px solid rgba(0,0,0,.15);"></span>${p.name}
              </button>
            `).join('')}
          </div>
        </div>
        <div class="field" style="max-width:260px;">
          <label for="st-surface-tone">展厅画布底色基调</label>
          <select id="st-surface-tone">
            <option value="warm" ${surfaceTone === 'warm' ? 'selected' : ''}>暖奶白（温润居家感）</option>
            <option value="ivory" ${surfaceTone === 'ivory' ? 'selected' : ''}>象牙亚麻（杂志极简风）</option>
            <option value="cool" ${surfaceTone === 'cool' ? 'selected' : ''}>静雅浅灰（现代建筑感）</option>
          </select>
        </div>
        <div id="st-theme-lab" class="theme-lab">
          ${renderThemeLabHtml(seedHex, surfaceTone, t.name)}
        </div>
      </div>

      <!-- 3. 四层价格保密策略 -->
      <div class="card">
        <div class="card-head">
          <div>
            <h4 class="card-title">🔐 四层动态价格保密策略（防同行比价 / 防底价泄密）</h4>
            <p class="card-sub">批发价与生产成本在服务端 DTO 物理剥离，AI 与普通访客绝对无法套出底价</p>
          </div>
        </div>
        <div class="role-pills" id="st-pricing-mode-pills" style="margin-bottom:14px;">
          <label class="role-pill${pricingMode === 'public_retail' ? ' active' : ''}">
            <input type="radio" name="stPricingMode" value="public_retail" ${pricingMode === 'public_retail' ? 'checked' : ''} />
            <strong>公开零售区间</strong>
            <small>直接展示门店起价，适合县城现货引流</small>
          </label>
          <label class="role-pill${pricingMode === 'l1_unlock_retail' ? ' active' : ''}">
            <input type="radio" name="stPricingMode" value="l1_unlock_retail" ${pricingMode === 'l1_unlock_retail' ? 'checked' : ''} />
            <strong>留资解锁直享价</strong>
            <small>默认区间价，留号/试摆后解锁直享估价</small>
          </label>
          <label class="role-pill${pricingMode === 'l0_blind' ? ' active' : ''}">
            <input type="radio" name="stPricingMode" value="l0_blind" ${pricingMode === 'l0_blind' ? 'checked' : ''} />
            <strong>L0 盲态隐藏价</strong>
            <small>未留资一律显示询价，佛山高定厂首选</small>
          </label>
        </div>
        <div class="form-grid-2">
          <div class="field">
            <label for="st-l0-text">L0 盲态隐藏价提示文案</label>
            <input id="st-l0-text" type="text" value="${escHtml(pricing.l0Text || '留资解锁工厂直享价')}" placeholder="到店询价 / 留资解锁工厂直享价" />
          </div>
          <div class="field">
            <label for="st-guide-floor">导购员谈单底线系数（如 0.88 = 88 折）</label>
            <input id="st-guide-floor" type="number" step="0.01" min="0.5" max="1" value="${escHtml(pricing.guideFloorRatio ?? 0.88)}" />
          </div>
        </div>
        <div class="switch-row">
          <div>
            <div class="switch-row__title">仅认证经销商可见阶梯批发价</div>
            <div class="switch-row__desc">开启后，仅登录的 B 端合作经销商可按 A/B/C 分级系数查看提货价</div>
          </div>
          <label class="toggle">
            <input type="checkbox" id="st-allow-dealer" ${pricing.allowDealer !== false ? 'checked' : ''} />
            <span class="toggle-track"></span>
          </label>
        </div>
      </div>

      <!-- 4. 原版防盗水印与私密新品馆 -->
      <div class="card">
        <div class="card-head">
          <div>
            <h4 class="card-title">🛡️ 动态实名防盗水印与私密新品馆口令</h4>
            <p class="card-sub">保护原创首发版型不被同行偷图抄版，访客截屏自带脱敏手机号溯源水印</p>
          </div>
        </div>
        <div class="switch-row">
          <div>
            <div class="switch-row__title">开启全展厅动态实名防盗水印</div>
            <div class="switch-row__desc">在商品实拍大图叠加低干扰斜向水印（品牌名 + 访客尾号 + 时间）</div>
          </div>
          <label class="toggle">
            <input type="checkbox" id="st-watermark" ${privacy.watermarkEnabled ? 'checked' : ''} />
            <span class="toggle-track"></span>
          </label>
        </div>
        <div id="st-watermark-preview" class="watermark-preview-box" ${privacy.watermarkEnabled ? '' : 'style="opacity:0.45;"'}>
          <div class="watermark-preview-pattern">
            ${Array.from({ length: 9 }).map(() => `<span>${escHtml(t.name.slice(0, 8))} · 尾号8899</span>`).join('')}
          </div>
          <span class="badge badge--dark" style="position:relative;z-index:2;">
            ${privacy.watermarkEnabled ? '已启用防盗水印效果示意' : '水印当前已关闭'}
          </span>
        </div>

        <div class="switch-row" style="margin-top:8px;">
          <div>
            <div class="switch-row__title">禁止微信内长按保存原图</div>
            <div class="switch-row__desc">进一步降低移动端随手盗图概率</div>
          </div>
          <label class="toggle">
            <input type="checkbox" id="st-no-save" ${privacy.disableLongPressSave ? 'checked' : ''} />
            <span class="toggle-track"></span>
          </label>
        </div>

        <div class="switch-row">
          <div>
            <div class="switch-row__title">开启顾客端 AI 客厅试摆功能</div>
            <div class="switch-row__desc">也可通过底部语音管店条随时口头暂停或恢复</div>
          </div>
          <label class="toggle">
            <input type="checkbox" id="st-tryon-enabled" ${privacy.tryonEnabled !== false ? 'checked' : ''} />
            <span class="toggle-track"></span>
          </label>
        </div>

        <div class="field" style="margin-top:12px;margin-bottom:0;">
          <label for="st-passcode">私密新品馆访问口令（如 8899，留空不启用）</label>
          <div style="display:flex;gap:8px;">
            <input id="st-passcode" type="text" maxlength="12" value="${escHtml(privacy.showroomPasscode || '')}" placeholder="例如 8899" />
            <button type="button" class="btn btn--outline" id="st-gen-passcode">随机口令</button>
          </div>
        </div>
      </div>

      <!-- 5. 商机秒推通知配置 -->
      <div class="card">
        <div class="card-head">
          <div>
            <h4 class="card-title">🔔 微信商机雷达秒推通道</h4>
            <p class="card-sub">客户一试摆或留资预约，立刻把手机号和客厅效果图推送到老板微信/企微群</p>
          </div>
        </div>
        <div class="form-grid-2">
          <div class="field">
            <label for="st-serverchan">Server酱 SendKey（个人微信推送）</label>
            <input id="st-serverchan" type="text" value="${escHtml(notify.serverchanSendKey || '')}" placeholder="可选，SCTxxxx" />
          </div>
          <div class="field">
            <label for="st-wecom">企业微信群机器人 Webhook URL</label>
            <input id="st-wecom" type="url" value="${escHtml(notify.wecomWebhookUrl || '')}" placeholder="可选，https://qyapi.weixin.qq.com/..." />
          </div>
        </div>
      </div>

      <!-- 6. 全局面料分级色卡库编辑器 -->
      <div class="card">
        <div class="card-head">
          <div>
            <h4 class="card-title">🧵 全局面料分级色卡库（A/B/C/D 四档加价规则）</h4>
            <p class="card-sub">顾客在展厅升级面料或每加长 10cm 改尺时，AI 导购自动按此表精准报价</p>
          </div>
          <button type="button" class="btn btn--soft btn--sm" id="st-add-fabric-btn">＋ 加一档</button>
        </div>
        <div id="st-fabric-list">
          ${state.fabricPalette.map((f, idx) => {
            const pct = Math.round((Number(f.surchargeRatio) || 0) * 100);
            const sampleTotal = Math.round(6000 * (1 + pct / 100));
            return `
              <div class="fabric-row-card" data-fabric-idx="${idx}">
                <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:8px;">
                  <strong>档位 ${escHtml(f.code || String.fromCharCode(65 + idx))} · 基准 ¥6,000 试算 = <span style="color:var(--brand-ink);">¥${sampleTotal.toLocaleString('zh-CN')}</span></strong>
                  ${state.fabricPalette.length > 1 ? `<button type="button" class="btn btn--ghost btn--sm" data-del-fabric="${idx}" style="color:var(--danger);">移除</button>` : ''}
                </div>
                <div class="form-grid-3">
                  <div class="field" style="margin-bottom:6px;">
                    <label>档位代号</label>
                    <input type="text" maxlength="4" value="${escHtml(f.code || '')}" data-fab-field="${idx}:code" />
                  </div>
                  <div class="field" style="margin-bottom:6px;">
                    <label>面料名称</label>
                    <input type="text" value="${escHtml(f.name || '')}" data-fab-field="${idx}:name" />
                  </div>
                  <div class="field" style="margin-bottom:6px;">
                    <label>加价百分比 (%)</label>
                    <input type="number" min="0" max="200" value="${pct}" data-fab-field="${idx}:pct" />
                  </div>
                </div>
                <div class="form-grid-2">
                  <div class="field" style="margin-bottom:0;">
                    <label>每加长 10cm 增价（元）</label>
                    <input type="number" min="0" value="${escHtml(fenToYuanInput(f.extraPer10cmFen || 30000))}" data-fab-field="${idx}:per10cm" />
                  </div>
                  <div class="field" style="margin-bottom:0;">
                    <label>常见可选花色（逗号分隔）</label>
                    <input type="text" value="${escHtml((f.colors || []).join('，'))}" data-fab-field="${idx}:colors" />
                  </div>
                </div>
              </div>
            `;
          }).join('')}
        </div>
      </div>

      <div style="margin-top:16px;">
        <button type="button" class="btn btn--primary btn--full btn--lg" id="settings-save-bottom-btn">💾 保存全部店铺与保密设置</button>
      </div>
    `;

    bindEvents();
  }

  function collectFabricFromDom() {
    const next = state.fabricPalette.map((f) => ({ ...f }));
    mountEl.querySelectorAll('[data-fab-field]').forEach((el) => {
      const [idxStr, field] = el.dataset.fabField.split(':');
      const idx = Number(idxStr);
      if (!next[idx]) return;
      if (field === 'pct') next[idx].surchargeRatio = Math.max(0, (parseFloat(el.value) || 0) / 100);
      else if (field === 'per10cm') next[idx].extraPer10cmFen = yuanInputToFen(el.value);
      else if (field === 'colors') {
        next[idx].colors = el.value.split(/[,，、]+/).map((s) => s.trim()).filter(Boolean);
      } else {
        next[idx][field] = el.value.trim();
      }
    });
    return next;
  }

  async function saveAllSettings() {
    const seedHex = normalizeHex(mountEl.querySelector('#st-seed-color')?.value || '#C8A86B');
    const surfaceTone = mountEl.querySelector('#st-surface-tone')?.value || 'warm';
    const themeTokens = deriveThemeTokens(seedHex, surfaceTone);
    const pricingMode = mountEl.querySelector('input[name="stPricingMode"]:checked')?.value || 'public_retail';
    const fabricPalette = collectFabricFromDom();

    const patch = {
      name: mountEl.querySelector('#st-name')?.value.trim() || state.tenant?.name,
      slogan: mountEl.querySelector('#st-slogan')?.value.trim() || '',
      contactPhone: mountEl.querySelector('#st-phone')?.value.trim() || '',
      businessHours: mountEl.querySelector('#st-hours')?.value.trim() || '',
      address: mountEl.querySelector('#st-addr')?.value.trim() || '',
      seedHex,
      surfaceTone,
      themeConfig: themeTokens,
      pricingPolicy: {
        ...(state.tenant?.pricingPolicy || {}),
        mode: pricingMode,
        l0Display: pricingMode === 'l0_blind' ? 'inquiry_only' : 'retail_range',
        l0Text: mountEl.querySelector('#st-l0-text')?.value.trim() || '留资解锁工厂直享价',
        guideFloorRatio: parseFloat(mountEl.querySelector('#st-guide-floor')?.value) || 0.88,
        allowDealer: Boolean(mountEl.querySelector('#st-allow-dealer')?.checked),
      },
      privacyConfig: {
        ...(state.tenant?.privacyConfig || {}),
        watermarkEnabled: Boolean(mountEl.querySelector('#st-watermark')?.checked),
        disableLongPressSave: Boolean(mountEl.querySelector('#st-no-save')?.checked),
        tryonEnabled: Boolean(mountEl.querySelector('#st-tryon-enabled')?.checked),
        showroomPasscode: mountEl.querySelector('#st-passcode')?.value.trim() || '',
      },
      notifyConfig: {
        ...(state.tenant?.notifyConfig || {}),
        serverchanSendKey: mountEl.querySelector('#st-serverchan')?.value.trim() || '',
        wecomWebhookUrl: mountEl.querySelector('#st-wecom')?.value.trim() || '',
      },
      fabricPalette,
    };

    const topBtn = mountEl.querySelector('#settings-save-all-btn');
    const botBtn = mountEl.querySelector('#settings-save-bottom-btn');
    if (topBtn) topBtn.disabled = true;
    if (botBtn) botBtn.disabled = true;

    try {
      const updated = await StudioApi.updateSettings(patch);
      state.tenant = updated;
      state.fabricPalette = updated.fabricPalette || fabricPalette;
      applyThemeToDocument(updated.themeConfig);
      if (typeof onTenantUpdated === 'function') onTenantUpdated(updated);
      showToast('店铺设置与防盗安全策略已保存生效！', 'success');
      render();
    } catch (err) {
      showToast(err.message || '保存设置失败', 'error');
    } finally {
      if (topBtn) topBtn.disabled = false;
      if (botBtn) botBtn.disabled = false;
    }
  }

  function bindEvents() {
    const seedInput = mountEl.querySelector('#st-seed-color');
    const toneSelect = mountEl.querySelector('#st-surface-tone');
    const labEl = mountEl.querySelector('#st-theme-lab');
    const nameInput = mountEl.querySelector('#st-name');

    const updateThemePreview = () => {
      if (!seedInput || !labEl) return;
      const hex = normalizeHex(seedInput.value);
      const tone = toneSelect?.value || 'warm';
      labEl.innerHTML = renderThemeLabHtml(hex, tone, nameInput?.value || state.tenant?.name);
      applyThemeToDocument({ seedHex: hex, surfaceTone: tone });
    };

    seedInput?.addEventListener('input', updateThemePreview);
    toneSelect?.addEventListener('change', updateThemePreview);

    mountEl.querySelectorAll('[data-st-seed]').forEach((btn) => {
      btn.addEventListener('click', () => {
        if (seedInput) seedInput.value = btn.dataset.stSeed;
        mountEl.querySelectorAll('[data-st-seed]').forEach((b) => b.classList.toggle('active', b === btn));
        updateThemePreview();
      });
    });

    mountEl.querySelectorAll('#st-pricing-mode-pills .role-pill').forEach((pill) => {
      pill.addEventListener('click', () => {
        mountEl.querySelectorAll('#st-pricing-mode-pills .role-pill').forEach((el) => el.classList.remove('active'));
        pill.classList.add('active');
      });
    });

    mountEl.querySelector('#st-watermark')?.addEventListener('change', (e) => {
      const box = mountEl.querySelector('#st-watermark-preview');
      if (box) {
        box.style.opacity = e.target.checked ? '1' : '0.45';
        const badge = box.querySelector('.badge');
        if (badge) badge.textContent = e.target.checked ? '已启用防盗水印效果示意' : '水印当前已关闭';
      }
    });

    mountEl.querySelector('#st-gen-passcode')?.addEventListener('click', () => {
      const code = String(Math.floor(1000 + Math.random() * 9000));
      const inp = mountEl.querySelector('#st-passcode');
      if (inp) inp.value = code;
      showToast(`已生成私密展厅口令：${code}（记得点击保存）`, 'success');
    });

    mountEl.querySelector('#st-add-fabric-btn')?.addEventListener('click', () => {
      state.fabricPalette = collectFabricFromDom();
      const nextCode = String.fromCharCode(65 + state.fabricPalette.length);
      state.fabricPalette.push({
        code: nextCode,
        name: `${nextCode}级高定定制面料`,
        surchargeRatio: 0.4,
        extraPer10cmFen: 48000,
        colors: ['定制色号1', '定制色号2'],
      });
      render();
    });

    mountEl.querySelectorAll('[data-del-fabric]').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.fabricPalette = collectFabricFromDom();
        const idx = Number(btn.dataset.delFabric);
        state.fabricPalette.splice(idx, 1);
        render();
      });
    });

    mountEl.querySelector('#settings-save-all-btn')?.addEventListener('click', saveAllSettings);
    mountEl.querySelector('#settings-save-bottom-btn')?.addEventListener('click', saveAllSettings);
  }

  return {
    refresh,
    render,
  };
}
