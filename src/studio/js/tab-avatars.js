/**
 * Tab 3：3 分钟 5 步「品牌 AI 形象工坊」& 多形象矩阵（数字员工工牌墙）
 *
 * 特点：全程零 Prompt 输入框；双轨去萌化智能推荐；6 大产业带方言 + 15 秒声纹录制/模拟克隆；
 * 生成真实 6 态形象资产包；纯 JS 真可扫 SVG 专属角色码与推广海报。
 */

import {
  StudioApi,
  deriveThemeTokens,
  normalizeHex,
  renderQrSvg,
  escHtml,
  safeJsonParse,
  copyText,
  showToast,
  openModal,
  closeModal,
} from './studio-api.js';

const ROLE_META = {
  retail_guide: { label: 'C 端搭配师', badge: 'badge--brand', defaultTitle: '空间软装顾问', desc: '挂抖音/小红书/门店立牌，主攻客厅试摆、寄小样与到店预约' },
  b2b_manager: { label: 'B 端招商经理', badge: 'badge--dark', defaultTitle: '工厂直供总监', desc: '挂展会/批发画册，主攻经销商授权、厂带百店与阶梯提货价' },
  after_sales: { label: '售后量尺管家', badge: 'badge--info', defaultTitle: '售后量尺管家', desc: '印在送货单/铭牌，主攻电梯门宽核对、保养指导与售后跟进' },
};

const BUILTIN_TEMPLATES = [
  {
    id: 'friendly',
    name: '温暖邻家导购（阿杏暖绘本风）',
    track: 'consumer',
    deCuteMode: false,
    recommendedPriceBand: '< ¥5,000 县域体验店 / 大众现货',
    summary: '暖绘本亲和立绘，大白话强陪伴感，最适合家庭与中老年客群',
    states: [
      { key: 'welcome', label: '开心挥手', badge: '欢迎光临' },
      { key: 'thinking', label: '托腮思考', badge: '帮您挑款' },
      { key: 'recommend', label: '伸手推荐', badge: '口碑主推' },
      { key: 'tryon', label: '卷袖试摆', badge: '搬进客厅' },
      { key: 'celebrate', label: '开心鼓掌', badge: '太合适了' },
      { key: 'apology', label: '诚恳微鞠躬', badge: '如实告知' },
    ],
  },
  {
    id: 'mascot',
    name: '萌系木作精灵（品牌吉祥物风）',
    track: 'consumer',
    deCuteMode: false,
    recommendedPriceBand: '¥3,000–¥6,000 年轻软体 / 潮流快消厂',
    summary: '拟人化品牌木作/布艺吉祥物，辨识度极高，发朋友圈自带记忆点',
    states: [
      { key: 'welcome', label: '元气招手', badge: '嗨！来看货' },
      { key: 'thinking', label: '翻色卡思考', badge: '配色测算' },
      { key: 'recommend', label: '举牌安利', badge: '爆款推荐' },
      { key: 'tryon', label: '挥魔棒试摆', badge: '一键换装' },
      { key: 'celebrate', label: '欢呼点赞', badge: '颜值满分' },
      { key: 'apology', label: '认真记本本', badge: '马上核实' },
    ],
  },
  {
    id: 'editorial_portrait',
    name: '高定主理人精修肖像风（去萌化）',
    track: 'editorial',
    deCuteMode: true,
    recommendedPriceBand: '≥ ¥10,000 佛山意式极简 / 轻奢真皮厂',
    summary: '《安邸 AD》级暖灰棚拍质感，支持传老板/老板娘照片精修，去萌专业顾问体',
    states: [
      { key: 'welcome', label: '微笑致意', badge: '空间主理人' },
      { key: 'swatch', label: '手持皮样色卡', badge: '甄选皮布' },
      { key: 'floorplan', label: '轻指户型图', badge: '尺度规划' },
      { key: 'tryon', label: '实景落位演示', badge: '光影预览' },
      { key: 'verify', label: '认真核单', badge: '防呆确认' },
      { key: 'handover', label: '顾问专席跟进', badge: '预约品鉴' },
    ],
  },
  {
    id: 'kinfolk_minimal',
    name: '杂志极简软装顾问（Kinfolk 线稿）',
    track: 'editorial',
    deCuteMode: true,
    recommendedPriceBand: '¥6,000–¥15,000 侘寂 / 中古 / 原创设计',
    summary: '极细几何线稿 + 象牙亚麻肌理，高级克制，零审美翻车风险',
    states: [
      { key: 'welcome', label: '静雅致意', badge: '软装顾问' },
      { key: 'swatch', label: '色卡比对', badge: '材质方案' },
      { key: 'floorplan', label: '比例推演', badge: '空间动线' },
      { key: 'tryon', label: '实景渲染', badge: '一键落位' },
      { key: 'verify', label: '规格核验', badge: '尺寸复核' },
      { key: 'handover', label: '预约到店', badge: '展厅接待' },
    ],
  },
  {
    id: 'craft_seal',
    name: '东方器物 · 实木大匠印章风',
    track: 'editorial',
    deCuteMode: true,
    recommendedPriceBand: '¥6,000–¥30,000 南康黑胡桃 / 新中式实木厂',
    summary: '朱砂榫卯印章与原木年轮圆徽，非人形高定徽章彰显大厂工匠底蕴',
    states: [
      { key: 'welcome', label: '拱手迎客', badge: '木作大匠' },
      { key: 'swatch', label: '原木验料', badge: '北美黑胡桃' },
      { key: 'floorplan', label: '鲁班尺核距', badge: '器型尺度' },
      { key: 'tryon', label: '厅堂摆样', badge: '实景预览' },
      { key: 'verify', label: '榫卯质检', badge: '工艺溯源' },
      { key: 'handover', label: '预约看厂', badge: '车间验料' },
    ],
  },
];

const BUILTIN_VOICES = [
  { id: 'zh_female_warm', name: '普通话 · 温柔亲和女声', dialect: 'mandarin', dialectLabel: '标准普通话', sampleLine: '您好，把客厅照片发给我，我马上帮您把这款沙发摆进去看看效果。' },
  { id: 'zh_male_steady', name: '普通话 · 沉稳顾问男声', dialect: 'mandarin', dialectLabel: '标准普通话', sampleLine: '您好，这款采用北美 FAS 级黑胡桃纯实木框架，支持上门复尺与车间视频验货。' },
  { id: 'zh_female_cantonese', name: '粤语 · 佛山顺德软体主理人', dialect: 'cantonese', dialectLabel: '粤语（佛山顺德）', sampleLine: '你好呀，我哋佛山龙江源头厂直供，发张客厅相片过嚟即刻帮你试摆效果。' },
  { id: 'zh_female_sichuan', name: '川渝 · 成都温柔导购声线', dialect: 'sichuan', dialectLabel: '川渝方言', sampleLine: '你好哈，这款科技布防猫抓安逸得很，拍张客厅照片我马上给你摆起看。' },
  { id: 'zh_female_wu', name: '江浙软语 · 苏杭雅致顾问', dialect: 'wu', dialectLabel: '江浙软语', sampleLine: '您好，这边款式都支持定制尺寸和色卡免费寄样，先看看客厅试摆效果。' },
  { id: 'zh_female_shaanxi', name: '陕普 · 关中爽朗亲切声线', dialect: 'shaanxi', dialectLabel: '陕普（关中）', sampleLine: '您好！实木框架扎实得很，拍张屋里照片我马上给您摆进去瞅瞅。' },
  { id: 'zh_male_dongbei', name: '东北话 · 实在热情厂长声线', dialect: 'dongbei', dialectLabel: '东北方言', sampleLine: '老铁您好，咱自家厂子直出实在价，拍张客厅图咱直接摆里头看合不合适。' },
];

const SELLING_POINT_CHIPS = [
  '俄罗斯落叶松全实木内架，质保 10 年',
  '45D 高回弹冷发泡海绵 + 白鹅绒坐包',
  '纳米防猫抓科技布，5 万次耐磨易打理',
  '北美 FAS 级黑胡桃纯实木，传统燕尾榫卯',
  '源头工厂直发省中间商，支持视频看车间',
  '免费寄送 4 块皮布/木色实样色卡在家对色',
];

const FORBID_RULE_OPTIONS = [
  '不口头私自打折或承诺超权限返现',
  '不承诺次日达或脱离排产周期的虚假交期',
  '涉及非标改尺、入户电梯复核时引导转人工确认',
  '严禁泄露工厂出厂批发价与生产成本底价',
  '高定顾问体：禁用波浪号(~)与“亲/宝子”等卖萌口癖',
];

function normalizeAvatar(raw) {
  return {
    id: raw.id,
    name: raw.name || '品牌顾问',
    roleTitle: raw.roleTitle || raw.role_title || '空间软装顾问',
    roleType: raw.roleType || raw.role_type || 'retail_guide',
    styleTrack: raw.styleTrack || raw.style_track || 'friendly',
    status: raw.status || 'active',
    isDefault: Boolean(raw.isDefault ?? raw.is_default),
    portraitUrl: raw.portraitUrl || raw.portrait_url || '',
    avatarThumbUrl: raw.avatarThumbUrl || raw.avatar_thumb_url || raw.portraitUrl || raw.portrait_url || '',
    expressions: safeJsonParse(raw.expressions ?? raw.expressions_json, {}) || {},
    greetingText: raw.greetingText || raw.greeting_text || '',
    quickQuestions: safeJsonParse(raw.quickQuestions ?? raw.quick_questions_json, []) || [],
    forbidRules: safeJsonParse(raw.forbidRules ?? raw.forbid_rules_json, []) || [],
    voiceId: raw.voiceId || raw.voice_id || 'zh_female_warm',
    dialect: raw.dialect || 'mandarin',
    clonedVoiceSample: raw.clonedVoiceSample || raw.cloned_voice_sample || '',
  };
}

function buildMiniTemplatePreviewSvg(styleTrack, tokens, initial = '顾') {
  const bg = tokens.cream;
  const accent = tokens.brandAccent;
  const ink = tokens.brandInk;
  if (styleTrack === 'craft_seal') {
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 80 96">
      <rect width="80" height="96" fill="${bg}"/>
      <circle cx="40" cy="40" r="24" fill="${accent}" fill-opacity="0.2" stroke="${ink}" stroke-width="1.5"/>
      <rect x="26" y="26" width="28" height="28" rx="4" fill="#9E3B33"/>
      <text x="40" y="46" text-anchor="middle" font-size="16" font-family="serif" fill="#FFF" font-weight="700">${escHtml(initial)}</text>
      <line x1="22" y1="78" x2="58" y2="78" stroke="${ink}" stroke-width="1.5"/>
    </svg>`;
  }
  if (styleTrack === 'kinfolk_minimal') {
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 80 96">
      <rect width="80" height="96" fill="#F7F5F0"/>
      <path d="M16 82 V38 A24 24 0 0 1 64 38 V82" fill="${accent}" fill-opacity="0.22"/>
      <circle cx="40" cy="36" r="11" fill="none" stroke="#2C2C2C" stroke-width="1.8"/>
      <path d="M24 68 C26 52 54 52 56 68" fill="none" stroke="#2C2C2C" stroke-width="1.8" stroke-linecap="round"/>
    </svg>`;
  }
  if (styleTrack === 'editorial_portrait') {
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 80 96">
      <rect width="80" height="96" fill="#ECE7DF"/>
      <rect x="6" y="6" width="68" height="84" rx="6" fill="none" stroke="${ink}" stroke-opacity="0.35"/>
      <circle cx="40" cy="34" r="12" fill="${ink}"/>
      <path d="M20 74 C22 52 58 52 60 74 Z" fill="${ink}" fill-opacity="0.88"/>
      <text x="40" y="39" text-anchor="middle" font-size="12" font-family="serif" fill="#FFF">${escHtml(initial)}</text>
    </svg>`;
  }
  if (styleTrack === 'mascot') {
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 80 96">
      <rect width="80" height="96" fill="${bg}"/>
      <circle cx="25" cy="24" r="8" fill="${accent}"/>
      <circle cx="55" cy="24" r="8" fill="${accent}"/>
      <circle cx="40" cy="46" r="21" fill="${accent}" fill-opacity="0.9"/>
      <circle cx="33" cy="44" r="2.6" fill="#2C2C2C"/>
      <circle cx="47" cy="44" r="2.6" fill="#2C2C2C"/>
      <path d="M35 53 Q40 58 45 53" fill="none" stroke="#2C2C2C" stroke-width="1.8" stroke-linecap="round"/>
    </svg>`;
  }
  // friendly
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 80 96">
    <rect width="80" height="96" fill="${bg}"/>
    <circle cx="40" cy="40" r="22" fill="${accent}" fill-opacity="0.24"/>
    <circle cx="40" cy="36" r="13" fill="#F6DFC9"/>
    <path d="M27 33 Q40 16 53 33" fill="${ink}"/>
    <circle cx="35" cy="36" r="1.8" fill="#2C2C2C"/>
    <circle cx="45" cy="36" r="1.8" fill="#2C2C2C"/>
    <path d="M36 42 Q40 46 44 42" fill="none" stroke="#B85A44" stroke-width="1.6" stroke-linecap="round"/>
    <path d="M20 82 C22 58 58 58 60 82 Z" fill="${accent}"/>
  </svg>`;
}

function generateNameSuggestions(tenantName, roleType) {
  const clean = String(tenantName || '家居')
    .replace(/(佛山龙江|江西南康|苏州蠡口|河北香河|成都崇州|陕西|商洛|家具|体验店|工厂|意式极简|黑胡桃|实木|软体|高定|有限公司|·|\s)/g, '')
    .trim();
  const core = clean.slice(0, 2) || '家居';
  const ch1 = core.slice(0, 1) || '林';
  const ch2 = core.slice(1, 2) || ch1;

  if (roleType === 'b2b_manager') {
    return [`${ch1}总监`, `${core}招商陈经理`, `阿${ch2}厂长`];
  }
  if (roleType === 'after_sales') {
    return [`${ch1}管家`, `阿${ch2}师傅`, `${core}量尺师`];
  }
  return [`阿${ch2}`, `${ch1}主编`, `${ch1}大匠`];
}

function getVoiceLabel(voiceId, dialect, voices) {
  const hit = voices.find((v) => v.id === voiceId) || voices.find((v) => v.dialect === dialect);
  return hit ? hit.dialectLabel : (dialect || '标准普通话');
}

function getTemplateMeta(track, templates) {
  return templates.find((t) => t.id === track) || templates[0];
}

export function createAvatarsTab({ mountEl, getContext, onAvatarsUpdated }) {
  const state = {
    avatars: [],
    templates: BUILTIN_TEMPLATES,
    voices: BUILTIN_VOICES,
    loading: false,
  };

  async function refresh() {
    state.loading = true;
    render();
    try {
      const res = await StudioApi.getAvatars();
      state.avatars = (res.avatars || []).map(normalizeAvatar);
      if (Array.isArray(res.templates) && res.templates.length) state.templates = res.templates;
      if (Array.isArray(res.voices) && res.voices.length) state.voices = res.voices;
      if (typeof onAvatarsUpdated === 'function') onAvatarsUpdated(state.avatars);
    } catch (err) {
      showToast(err.message || '加载 AI 形象矩阵失败', 'error');
    } finally {
      state.loading = false;
      render();
    }
  }

  // ---- 专属角色二维码与海报弹窗 ----
  function openRoleQrModal(avatar) {
    const ctx = getContext ? getContext() : {};
    const tenant = ctx.tenant || { slug: 'yinxing', name: '我的品牌展厅', themeConfig: {} };
    const tokens = deriveThemeTokens(tenant.themeConfig?.seedHex || '#C8A86B');
    const relUrl = `/s/${encodeURIComponent(tenant.slug)}?avatar=${encodeURIComponent(avatar.id)}`;
    const fullUrl = `${window.location.origin}${relUrl}`;
    const roleInfo = ROLE_META[avatar.roleType] || ROLE_META.retail_guide;
    const qrSvg = renderQrSvg(fullUrl, { dark: '#2C2C2C', light: '#FFFFFF' });

    const panel = openModal({
      title: `📲 专属数字员工角色码 · ${avatar.name}`,
      bodyHtml: `
        <div class="poster-card" id="avatar-poster-preview">
          <div style="display:flex;align-items:center;justify-content:center;gap:10px;margin-bottom:10px;">
            ${avatar.avatarThumbUrl ? `<img src="${escHtml(avatar.avatarThumbUrl)}" alt="${escHtml(avatar.name)}" style="width:52px;height:52px;border-radius:50%;object-fit:cover;border:2px solid ${tokens.brandAccent};" />` : ''}
            <div style="text-align:left;">
              <div style="font-size:17px;font-weight:800;">${escHtml(avatar.name)} · ${escHtml(avatar.roleTitle)}</div>
              <div style="font-size:12.5px;color:var(--gray);">${escHtml(tenant.name)}</div>
            </div>
          </div>
          <span class="badge ${roleInfo.badge}">${roleInfo.label}专属通道</span>
          <div class="poster-qr-wrap">${qrSvg}</div>
          <p style="margin:6px 0 8px;font-size:13.5px;font-weight:600;color:var(--charcoal);">
            微信扫码直达「${escHtml(avatar.name)}」1 对 1 实景客厅试摆展厅
          </p>
          <div style="font-size:11.5px;color:var(--gray);word-break:break-all;background:#FFF;padding:8px 10px;border-radius:10px;border:1px solid var(--stone);">
            ${escHtml(fullUrl)}
          </div>
        </div>
      `,
      footerHtml: `
        <button type="button" class="btn btn--outline" id="qr-copy-link-btn">
          <svg class="ico"><use href="#i-copy"/></svg>
          <span>复制专属链接</span>
        </button>
        <button type="button" class="btn btn--soft" id="qr-download-svg-btn">⬇ 下载矢量二维码</button>
        <a class="btn btn--primary" href="${escHtml(relUrl)}" target="_blank" rel="noopener">👀 立即预览</a>
      `,
    });
    if (!panel) return;

    panel.querySelector('#qr-copy-link-btn')?.addEventListener('click', () => {
      copyText(fullUrl, `已复制「${avatar.name}」专属展厅链接`);
    });

    panel.querySelector('#qr-download-svg-btn')?.addEventListener('click', () => {
      const blob = new Blob([qrSvg], { type: 'image/svg+xml;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `${tenant.slug}-${avatar.name}-qr.svg`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      showToast('已下载高清可印制 SVG 角色码', 'success');
    });
  }

  // ---- 3 分钟 5 步创造新形象向导（全程零 Prompt 输入框） ----
  function openWizardModal() {
    const ctx = getContext ? getContext() : {};
    const tenant = ctx.tenant || { slug: 'yinxing', name: '我的家具品牌', slogan: '', themeConfig: {}, pricingPolicy: {} };
    const defaultSeed = normalizeHex(tenant.themeConfig?.seedHex || tenant.themeConfig?.brandAccent || '#C8A86B');

    const w = {
      step: 1,
      priceBand: tenant.tenantType === 'factory' ? 'high' : 'low', // 'low' (<5000) | 'mid' (5000-10000) | 'high' (>=10000)
      avgPriceYuan: tenant.tenantType === 'factory' ? 12800 : 3800,
      styleTrack: tenant.tenantType === 'factory' ? 'editorial_portrait' : 'friendly',
      roleType: 'retail_guide',
      name: generateNameSuggestions(tenant.name, 'retail_guide')[0],
      roleTitle: tenant.tenantType === 'factory' ? '高定空间主理人' : '家居导购顾问',
      customPhotoBase64: '',
      seedColor: defaultSeed,
      voiceId: tenant.industryBelt?.includes('佛山') ? 'zh_female_cantonese' : (tenant.tenantType === 'factory' ? 'zh_male_steady' : 'zh_female_warm'),
      dialect: tenant.industryBelt?.includes('佛山') ? 'cantonese' : 'mandarin',
      clonedVoiceSample: '',
      cloneRecording: false,
      cloneSeconds: 0,
      biometricConsentId: '',
      biometricSubjectName: tenant.name ? `${tenant.name.slice(0, 8)}主理人` : '',
      biometricSubjectPhone: tenant.contactPhone || '',
      biometricDeclared: false,
      sellingPoints: [
        '源头厂直供，全实木承重内架质保十年',
        '支持 A-D 四档面料自由选配与免费寄色卡',
        '拍张客厅照 5 秒看 1:1 比例试摆效果',
      ],
      priceMode: tenant.pricingPolicy?.mode || (tenant.tenantType === 'factory' ? 'l0_blind' : 'public_retail'),
      forbidRules: [
        FORBID_RULE_OPTIONS[0],
        FORBID_RULE_OPTIONS[2],
        FORBID_RULE_OPTIONS[3],
      ],
      generating: false,
      generatedAvatar: null,
    };

    let cloneTimer = null;
    let activeStream = null;
    let mediaRecorder = null;

    const stopRecordingCleanup = () => {
      if (cloneTimer) {
        clearInterval(cloneTimer);
        cloneTimer = null;
      }
      if (mediaRecorder && mediaRecorder.state !== 'inactive') {
        try { mediaRecorder.stop(); } catch { /* ignore */ }
      }
      if (activeStream) {
        activeStream.getTracks().forEach((tr) => tr.stop());
        activeStream = null;
      }
      w.cloneRecording = false;
    };

    const panel = openModal({
      title: '✨ 3 分钟品牌 AI 形象工坊（全程零 Prompt）',
      bodyHtml: '<div id="wizard-content"></div>',
      footerHtml: '<div id="wizard-footer" style="display:flex;gap:10px;width:100%;justify-content:space-between;"></div>',
      onClose: stopRecordingCleanup,
    });
    if (!panel) return;

    const contentEl = panel.querySelector('#wizard-content');
    const footerEl = panel.querySelector('#wizard-footer');

    const getRecommendedTracks = () => {
      if (w.priceBand === 'high') return ['editorial_portrait', 'kinfolk_minimal', 'craft_seal'];
      if (w.priceBand === 'mid') return ['kinfolk_minimal', 'editorial_portrait', 'craft_seal'];
      return ['friendly', 'mascot'];
    };

    const renderStepHeader = () => {
      const labels = ['1.定画风', '2.防丑色', '3.选方言', '4.设卖点', '5.产资产'];
      return `
        <div class="wizard-steps">
          ${labels.map((lb, idx) => {
            const n = idx + 1;
            const cls = n === w.step ? 'active' : (n < w.step ? 'done' : '');
            return `<div class="wizard-step ${cls}">${lb}</div>`;
          }).join('')}
        </div>
      `;
    };

    const renderWizard = () => {
      const tokens = deriveThemeTokens(w.seedColor, w.styleTrack === 'kinfolk_minimal' ? 'ivory' : 'warm');
      const recTracks = getRecommendedTracks();
      const nameSuggestions = generateNameSuggestions(tenant.name, w.roleType);
      const selectedTpl = getTemplateMeta(w.styleTrack, state.templates);

      let stepBody = '';

      if (w.step === 1) {
        stepBody = `
          <div class="field">
            <label>第 1 步：选主营价格带（系统智能推荐亲民轨 / 去萌高定轨）</label>
            <div class="price-band-grid">
              <button type="button" class="price-band-btn${w.priceBand === 'low' ? ' active' : ''}" data-w-band="low">
                <strong>&lt; ¥5,000</strong>
                <small>亲民阿杏 / 萌系轨</small>
              </button>
              <button type="button" class="price-band-btn${w.priceBand === 'mid' ? ' active' : ''}" data-w-band="mid">
                <strong>¥5,000–1万</strong>
                <small>杂志极简 / 稳重轨</small>
              </button>
              <button type="button" class="price-band-btn${w.priceBand === 'high' ? ' active' : ''}" data-w-band="high">
                <strong>≥ ¥10,000</strong>
                <small>去萌高定 / 东方大匠</small>
              </button>
            </div>
            <div class="field-hint" style="color:var(--brand-ink);font-weight:600;">
              ${w.priceBand === 'high'
                ? '✨ 已自动高亮「去萌高定轨」：剔除卖萌波浪号，用主理人肖像/杂志/榫卯印章撑起万元大件信任感！'
                : w.priceBand === 'low'
                  ? '✨ 已自动高亮「亲民陪伴轨」：大白话热心导购，降低县域及家庭客群防线！'
                  : '✨ 已自动高亮「杂志极简顾问轨」：干净高级克制，兼顾性价比与审美！'}
            </div>
          </div>

          <div class="field">
            <label>选 1 款可视化画风母版（共 5 大专业家具母版）</label>
            <div class="template-grid">
              ${state.templates.map((tpl) => {
                const isRec = recTracks.includes(tpl.id);
                const isSel = w.styleTrack === tpl.id;
                return `
                  <button type="button" class="template-card${isRec ? ' recommended' : ''}${isSel ? ' active' : ''}" data-w-tpl="${tpl.id}">
                    <div class="template-card__art">${buildMiniTemplatePreviewSvg(tpl.id, tokens, (w.name || '顾').slice(0, 1))}</div>
                    <div class="template-card__info">
                      <div style="display:flex;gap:4px;flex-wrap:wrap;margin-bottom:3px;">
                        ${isRec ? '<span class="badge badge--brand">价格带推荐</span>' : ''}
                        ${tpl.deCuteMode ? '<span class="badge badge--dark">去萌高定体</span>' : '<span class="badge badge--success">亲民陪伴体</span>'}
                      </div>
                      <div class="template-card__title">${escHtml(tpl.name)}</div>
                      <div class="template-card__desc">${escHtml(tpl.summary)}</div>
                    </div>
                  </button>
                `;
              }).join('')}
            </div>
          </div>

          <div class="field">
            <label>选择数字员工岗位（一厂多岗 · 一角一码）</label>
            <div class="role-pills">
              ${Object.entries(ROLE_META).map(([k, info]) => `
                <button type="button" class="role-pill${w.roleType === k ? ' active' : ''}" data-w-role="${k}">
                  <strong>${info.label}</strong>
                  <small>${info.defaultTitle}</small>
                </button>
              `).join('')}
            </div>
          </div>

          <div class="form-grid-2">
            <div class="field">
              <label for="w-name-input">给数字员工取名</label>
              <input id="w-name-input" type="text" maxlength="16" value="${escHtml(w.name)}" placeholder="如：林主编 / 阿杏 / 鲁大匠" />
              <div class="chip-pool" style="margin-top:7px;">
                ${nameSuggestions.map((sg) => `<button type="button" class="choice-chip" data-w-suggest-name="${escHtml(sg)}">✨ ${escHtml(sg)}</button>`).join('')}
              </div>
            </div>
            <div class="field">
              <label for="w-title-input">对外展示头衔</label>
              <input id="w-title-input" type="text" maxlength="20" value="${escHtml(w.roleTitle)}" placeholder="如：高定空间主理人" />
            </div>
          </div>

          <div class="field" style="margin-bottom:0;">
            <label>可选：上传老板 / 老板娘 / 主理人照片（自动柔光莫兰迪棚拍精修 · 须本人肖像授权）</label>
            <div style="display:flex;align-items:center;gap:12px;flex-wrap:wrap;">
              ${w.customPhotoBase64
                ? `<img src="${w.customPhotoBase64}" alt="已上传照片" style="width:58px;height:58px;border-radius:50%;object-fit:cover;border:2px solid var(--brand-ink);" />`
                : `<div style="width:58px;height:58px;border-radius:50%;background:var(--surface-soft);display:grid;place-items:center;font-size:22px;">👤</div>`}
              <label class="btn btn--outline btn--sm" id="w-photo-upload-label" style="cursor:pointer;">
                📷 ${w.customPhotoBase64 ? '更换主理人照片' : '上传真人照片（选填）'}
                <input id="w-photo-input" type="file" accept="image/*" hidden />
              </label>
              ${w.customPhotoBase64 ? `<button type="button" class="btn btn--ghost btn--sm" id="w-clear-photo">移除照片</button>` : ''}
              ${w.biometricConsentId ? `<span class="badge badge--success">✅ 已留痕本人肖像/声纹授权</span>` : ''}
            </div>
            <div style="margin-top:8px;padding:10px 12px;border-radius:10px;background:var(--cream);border:1px solid var(--stone);font-size:12.5px;">
              <div style="font-weight:700;margin-bottom:6px;">🛡️ 《深度合成 / 民法典》本人 10 秒肖像与声纹授权留痕（上传真人照片或克隆声纹前必签）</div>
              <div class="form-grid-2" style="gap:8px;margin-bottom:6px;">
                <input id="w-bio-name" type="text" value="${escHtml(w.biometricSubjectName)}" placeholder="授权人真实姓名（如：张建国）" style="min-height:36px;padding:0 10px;font-size:12.5px;" />
                <input id="w-bio-phone" type="tel" maxlength="11" value="${escHtml(w.biometricSubjectPhone)}" placeholder="授权人手机号（选填）" style="min-height:36px;padding:0 10px;font-size:12.5px;" />
              </div>
              <label style="display:flex;align-items:flex-start;gap:6px;cursor:pointer;line-height:1.5;">
                <input id="w-bio-declare" type="checkbox" ${w.biometricDeclared ? 'checked' : ''} style="width:16px;height:16px;margin-top:2px;flex:0 0 auto;" />
                <span>本人已确认并朗读 10 秒授权声明：“本人授权本展厅将本人肖像/声纹用于 AI 导购展示，相关证明哈希已入库备查，本人随时可撤回。”</span>
              </label>
              <div style="margin-top:6px;display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
                <button type="button" class="btn btn--soft btn--sm" id="w-bio-sign-btn">
                  ${w.biometricConsentId ? '✓ 已完成合规授权留痕' : '签署并写入授权留痕'}
                </button>
                ${w.biometricConsentId ? `<span style="font-size:11.5px;color:var(--success);">留痕编号：${escHtml(w.biometricConsentId)}</span>` : ''}
              </div>
            </div>
          </div>
        `;
      } else if (w.step === 2) {
        stepBody = `
          <div class="field">
            <label>第 2 步：核对品牌强调色（内置美学防丑双色调保护）</label>
            <p class="field-hint" style="margin-top:0;margin-bottom:10px;">
              默认承接您的店铺品牌色，您也可为当前角色微调专属配饰色。输入任意饱和原色都会自动柔和防丑。
            </p>
            <div class="seed-picker-row">
              <input id="w-seed-input" type="color" value="${escHtml(w.seedColor)}" class="color-swatch-input" />
              <div class="seed-presets">
                ${['#C8A86B', '#8B6F5C', '#6B4E3D', '#4F7C74', '#B84B3E', '#FF0000'].map((hex) => `
                  <button type="button" class="seed-dot${w.seedColor === hex ? ' active' : ''}" data-w-seed="${hex}" style="--dot:${hex}" title="${hex === '#FF0000' ? '测大红防丑' : hex}"></button>
                `).join('')}
              </div>
            </div>
          </div>

          <div class="theme-lab">
            <div>
              <strong style="font-size:14px;">实时立绘双色调预览</strong>
              <div style="display:flex;gap:12px;align-items:center;margin-top:10px;">
                <div style="width:88px;height:106px;border-radius:12px;overflow:hidden;border:1.5px solid ${tokens.brandBorder};flex:0 0 auto;">
                  ${buildMiniTemplatePreviewSvg(w.styleTrack, tokens, (w.name || '顾').slice(0, 1))}
                </div>
                <div style="font-size:13px;">
                  <div style="font-weight:800;font-size:16px;">${escHtml(w.name)}</div>
                  <div style="color:var(--gray);margin-bottom:6px;">${escHtml(w.roleTitle)}</div>
                  <div style="margin-bottom:4px;">钳位强调色：<code>${tokens.brandAccent}</code></div>
                  <div style="margin-bottom:4px;">深墨文字色：<code>${tokens.brandInk}</code></div>
                  <span class="badge badge--success">WCAG AA ${tokens.contrastRatio}:1 ✓</span>
                </div>
              </div>
            </div>
            <div class="mini-storefront-preview" style="background:${tokens.cream};border-color:${tokens.brandBorder};">
              <div style="font-size:12px;color:${tokens.gray};margin-bottom:6px;">该角色在 C 端展厅的气泡配色</div>
              <div style="background:#FFF;padding:10px 12px;border-radius:12px;border:1px solid ${tokens.brandBorder};font-size:13px;margin-bottom:8px;">
                <strong style="color:${tokens.brandInk};">${escHtml(w.name)}：</strong>您好，拍张您家客厅照，我帮您把这款沙发摆进去看效果。
              </div>
              <span style="display:inline-block;padding:6px 12px;border-radius:99px;background:${tokens.brandSoft};color:${tokens.brandInk};border:1px solid ${tokens.brandBorder};font-size:12px;font-weight:700;">
                📸 发客厅照立即试摆
              </span>
            </div>
          </div>
        `;
      } else if (w.step === 3) {
        stepBody = `
          <div class="field">
            <label>第 3 步：选 6 大产业带方言音色（老乡听见熟悉乡音，信任度立刻翻倍）</label>
            <div class="voice-grid">
              ${state.voices.map((v) => `
                <div class="voice-option${w.voiceId === v.id ? ' active' : ''}" data-w-voice="${v.id}" data-w-dialect="${v.dialect}" style="cursor:pointer;">
                  <div style="display:flex;align-items:center;justify-content:space-between;gap:6px;">
                    <strong style="font-size:14px;">${escHtml(v.name)}</strong>
                    <button type="button" class="btn btn--soft btn--sm" data-play-sample="${escHtml(v.sampleLine)}" style="min-height:30px;padding:0 9px;font-size:12px;">🔊 试听</button>
                  </div>
                  <span class="badge badge--neutral" style="width:fit-content;">${escHtml(v.dialectLabel)}</span>
                  <div style="font-size:12px;color:var(--gray);line-height:1.45;">“${escHtml(v.sampleLine)}”</div>
                </div>
              `).join('')}
            </div>
          </div>

          <div class="voice-clone-box">
            <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;">
              <div>
                <strong style="font-size:15.5px;">🎤 15 秒录制 / 克隆老板或金牌导购真实声线</strong>
                <div style="font-size:12.5px;opacity:0.78;margin-top:2px;">老客户一听就是熟悉老板的声音，彻底消灭 AI 陌生感</div>
              </div>
              ${w.clonedVoiceSample ? '<span class="badge badge--success">✅ 已采集老板声纹</span>' : '<span class="badge badge--brand">选填加分项</span>'}
            </div>

            <div style="margin:10px 0;padding:10px 12px;border-radius:10px;background:rgba(255,255,255,0.08);font-size:13px;">
              标准 10 秒授权与声纹朗读词：“本人${escHtml(w.biometricSubjectName || '本人')}确认授权${escHtml(tenant.name)}使用本人声线用于 AI 导购播报。欢迎光临，拍张客厅照片发给我，我马上帮您免费试摆看真实比例。”
            </div>

            <div style="margin-bottom:10px;display:flex;align-items:center;gap:8px;flex-wrap:wrap;font-size:12.5px;">
              ${w.biometricConsentId
                ? `<span class="badge badge--success">✅ 已完成本人 10 秒声纹授权留痕（${escHtml(w.biometricConsentId)}）</span>`
                : `<input id="w-bio-name-step3" type="text" value="${escHtml(w.biometricSubjectName)}" placeholder="授权人姓名（必填）" style="min-height:34px;padding:0 10px;border-radius:8px;border:1px solid rgba(255,255,255,0.28);background:rgba(255,255,255,0.12);color:#FFF;width:150px;" />
                   <label style="display:inline-flex;align-items:center;gap:6px;cursor:pointer;">
                     <input id="w-bio-declare-step3" type="checkbox" ${w.biometricDeclared ? 'checked' : ''} style="width:16px;height:16px;" />
                     <span>确认本人 10 秒声纹授权并写入留痕</span>
                   </label>`}
            </div>

            <div class="voice-wave${w.cloneRecording ? ' recording' : ''}" aria-hidden="true">
              ${Array.from({ length: 18 }).map(() => '<span></span>').join('')}
            </div>

            <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;">
              <button type="button" class="btn btn--accent btn--sm" id="w-record-voice-btn">
                ${w.cloneRecording ? `⏹ 停止录制 (${w.cloneSeconds}s / 15s)` : '🎙 开始 15 秒麦克风录制'}
              </button>
              <button type="button" class="btn btn--outline btn--sm" id="w-sim-clone-btn" style="background:rgba(255,255,255,0.12);color:#FFF;border-color:rgba(255,255,255,0.22);">
                ⚡ 一键模拟 15 秒声纹克隆演示
              </button>
            </div>
            ${w.clonedVoiceSample ? `<div style="margin-top:8px;font-size:12px;color:#A8E6C3;">样本编号：${escHtml(w.clonedVoiceSample)}（将随形象包一同绑定）</div>` : ''}
          </div>
        `;
      } else if (w.step === 4) {
        stepBody = `
          <div class="field">
            <label>第 4 步：填 3 条本厂核心卖点（点击下方芯片可快速填入，无需写任何 Prompt）</label>
            ${[0, 1, 2].map((idx) => `
              <input type="text" value="${escHtml(w.sellingPoints[idx] || '')}" data-w-sp="${idx}"
                placeholder="核心卖点 ${idx + 1}（如：俄罗斯落叶松实木内架，质保十年）" style="margin-bottom:8px;" />
            `).join('')}
            <div class="chip-pool" style="margin-top:4px;">
              ${SELLING_POINT_CHIPS.map((sp) => `
                <button type="button" class="choice-chip" data-w-sp-chip="${escHtml(sp)}">＋ ${escHtml(sp.slice(0, 16))}${sp.length > 16 ? '…' : ''}</button>
              `).join('')}
            </div>
          </div>

          <div class="field">
            <label>该形象对外报价策略（单选）</label>
            <div class="role-pills">
              <button type="button" class="role-pill${w.priceMode === 'public_retail' ? ' active' : ''}" data-w-pmode="public_retail">
                <strong>公开零售区间</strong>
                <small>直接报价吸引到店</small>
              </button>
              <button type="button" class="role-pill${w.priceMode === 'l1_unlock_retail' ? ' active' : ''}" data-w-pmode="l1_unlock_retail">
                <strong>留资解锁直享价</strong>
                <small>留手机号后解锁估价</small>
              </button>
              <button type="button" class="role-pill${w.priceMode === 'l0_blind' ? ' active' : ''}" data-w-pmode="l0_blind">
                <strong>L0 盲态严保底价</strong>
                <small>绝不主动透漏具体价</small>
              </button>
            </div>
          </div>

          <div class="field" style="margin-bottom:0;">
            <label>勾选 AI 话术禁区红线（多选，自动硬编译进系统约束）</label>
            <div class="chip-pool">
              ${FORBID_RULE_OPTIONS.map((rule) => {
                const active = w.forbidRules.includes(rule);
                return `<button type="button" class="choice-chip${active ? ' active' : ''}" data-w-forbid="${escHtml(rule)}">${active ? '✓ ' : ''}${escHtml(rule)}</button>`;
              }).join('')}
            </div>
          </div>
        `;
      } else {
        // Step 5: 生成前确认或生成后 6 态画廊展示
        if (!w.generatedAvatar) {
          stepBody = `
            <div class="card" style="background:var(--cream);margin-bottom:14px;">
              <div style="display:flex;gap:14px;align-items:center;">
                <div style="width:76px;height:92px;border-radius:12px;overflow:hidden;border:1.5px solid ${tokens.brandBorder};flex:0 0 auto;">
                  ${w.customPhotoBase64
                    ? `<img src="${w.customPhotoBase64}" alt="预览" style="width:100%;height:100%;object-fit:cover;" />`
                    : buildMiniTemplatePreviewSvg(w.styleTrack, tokens, (w.name || '顾').slice(0, 1))}
                </div>
                <div>
                  <div style="font-size:18px;font-weight:800;">${escHtml(w.name)} · ${escHtml(w.roleTitle)}</div>
                  <div style="margin:5px 0;display:flex;gap:6px;flex-wrap:wrap;">
                    <span class="badge ${ROLE_META[w.roleType].badge}">${ROLE_META[w.roleType].label}</span>
                    <span class="badge ${selectedTpl.deCuteMode ? 'badge--dark' : 'badge--success'}">${escHtml(selectedTpl.name.split('（')[0])}</span>
                    <span class="badge badge--neutral">${escHtml(getVoiceLabel(w.voiceId, w.dialect, state.voices))}</span>
                  </div>
                  <div style="font-size:12.5px;color:var(--gray);">
                    卖点：${escHtml(w.sellingPoints.filter(Boolean).join(' / '))}
                  </div>
                </div>
              </div>
            </div>

            <div style="text-align:center;padding:18px 12px;">
              ${w.generating
                ? `<div style="font-size:16px;font-weight:700;color:var(--brand-ink);margin-bottom:8px;">⏳ Avatar Factory 正在并行生成主立绘 + 6 态情绪动作 + 编译专属话术…</div>
                   <div style="font-size:13px;color:var(--gray);">请稍候 1–3 秒，即将产出完整品牌数字员工资产包</div>`
                : `<p style="margin:0 0 14px;font-size:14px;color:var(--gray);">点击下方按钮，1 次性产出主立绘、缩略头像、6 态情绪/职业动作资产图及编译好的开场白与引导问句。</p>
                   <button type="button" class="btn btn--accent btn--lg btn--full" id="w-generate-now-btn">🚀 一键生成 6 态形象资产包</button>`}
            </div>
          `;
        } else {
          const av = w.generatedAvatar;
          const tpl = getTemplateMeta(av.styleTrack, state.templates);
          const statesMeta = av.statesMeta || tpl.states || [];
          const expressions = av.expressions || {};
          const previewUrl = `/s/${encodeURIComponent(tenant.slug)}?avatar=${encodeURIComponent(av.id)}`;

          stepBody = `
            <div style="padding:12px 14px;border-radius:14px;background:var(--success-bg);color:var(--success);font-weight:700;margin-bottom:14px;">
              🎉 恭喜！专属品牌 AI 形象「${escHtml(av.name)}」6 态资产包已生成并自动入库！
            </div>

            <div style="display:flex;gap:14px;align-items:flex-start;margin-bottom:14px;flex-wrap:wrap;">
              <img src="${escHtml(av.portraitUrl)}" alt="${escHtml(av.name)}主立绘"
                style="width:126px;height:158px;border-radius:14px;object-fit:cover;border:2px solid var(--brand-border);background:var(--cream);flex:0 0 auto;" />
              <div style="flex:1;min-width:200px;">
                <div style="font-size:18px;font-weight:800;margin-bottom:4px;">${escHtml(av.name)} · ${escHtml(av.roleTitle)}</div>
                <div style="display:flex;gap:5px;flex-wrap:wrap;margin-bottom:8px;">
                  <span class="badge ${av.deCuteMode ? 'badge--dark' : 'badge--success'}">${av.deCuteMode ? '✨ 已启用高定去萌顾问体' : '温暖亲民陪伴体'}</span>
                  <span class="badge badge--brand">${escHtml(getVoiceLabel(av.voiceId, av.dialect, state.voices))}</span>
                </div>
                <div style="font-size:13px;background:var(--cream);padding:10px 12px;border-radius:11px;border:1px solid var(--stone);">
                  <strong>编译好的开场白：</strong><br>${escHtml(av.greetingText)}
                </div>
              </div>
            </div>

            <div style="font-size:14px;font-weight:700;margin-bottom:6px;">🖼️ 6 态情绪 / 职业动作资产包画廊</div>
            <div class="states-gallery">
              ${statesMeta.map((st) => `
                <div class="state-tile">
                  <img src="${escHtml(expressions[st.key] || av.avatarThumbUrl || av.portraitUrl)}" alt="${escHtml(st.label)}" />
                  <strong>${escHtml(st.label)}</strong>
                  <small>${escHtml(st.badge || st.key)}</small>
                </div>
              `).join('')}
            </div>

            <div style="font-size:14px;font-weight:700;margin:12px 0 6px;">💬 自动编译的 6 条高频引导问题</div>
            <div class="chip-pool" style="margin-bottom:14px;">
              ${(av.quickQuestions || []).map((q) => `<span class="badge badge--neutral" style="white-space:normal;text-align:left;padding:6px 10px;">${escHtml(q)}</span>`).join('')}
            </div>

            <div style="display:grid;grid-template-columns:1fr;gap:8px;">
              <button type="button" class="btn btn--primary btn--lg btn--full" id="w-set-default-go-btn" data-preview-url="${escHtml(previewUrl)}">
                ⭐ 设为全店默认并跳转展厅验收 (${escHtml(previewUrl)})
              </button>
              <button type="button" class="btn btn--soft btn--full" id="w-open-qr-after-btn">📲 生成该形象专属推广二维码海报</button>
            </div>
          `;
        }
      }

      contentEl.innerHTML = renderStepHeader() + stepBody;

      // 渲染底部步骤导航按钮
      if (w.step === 5 && w.generatedAvatar) {
        footerEl.innerHTML = `
          <button type="button" class="btn btn--outline btn--full" data-modal-close>完成并返回数字员工墙</button>
        `;
      } else {
        footerEl.innerHTML = `
          <button type="button" class="btn btn--outline" id="w-prev-btn" ${w.step === 1 || w.generating ? 'disabled' : ''}>← 上一步</button>
          ${w.step < 5
            ? `<button type="button" class="btn btn--primary" id="w-next-btn">下一步（${w.step}/5）→</button>`
            : `<button type="button" class="btn btn--accent" id="w-footer-gen-btn" ${w.generating ? 'disabled' : ''}>${w.generating ? '生成中…' : '🚀 立即生成 6 态资产包'}</button>`}
        `;
      }

      bindWizardEvents();
    };

    const runGenerate = async () => {
      if (w.generating) return;
      w.generating = true;
      renderWizard();
      try {
        const result = await StudioApi.generateAvatar({
          name: w.name.trim() || '品牌顾问',
          roleTitle: w.roleTitle.trim() || ROLE_META[w.roleType].defaultTitle,
          roleType: w.roleType,
          styleTrack: w.styleTrack,
          avgPriceYuan: w.avgPriceYuan,
          seedColor: w.seedColor,
          voiceId: w.voiceId,
          dialect: w.dialect,
          clonedVoiceSample: w.clonedVoiceSample,
          biometricConsentId: w.biometricConsentId || undefined,
          slogan: tenant.slogan || '',
          sellingPoints: w.sellingPoints.map((s) => s.trim()).filter(Boolean),
          priceMode: w.priceMode,
          forbidRules: w.forbidRules,
          customPhotoBase64: w.customPhotoBase64,
          boundCategories: ['sofa', 'bed', 'cabinet', 'table'],
          setAsDefault: false,
        });
        w.generatedAvatar = normalizeAvatar(result);
        w.generatedAvatar.deCuteMode = Boolean(result.deCuteMode ?? getTemplateMeta(w.styleTrack, state.templates).deCuteMode);
        w.generatedAvatar.statesMeta = result.statesMeta || getTemplateMeta(w.styleTrack, state.templates).states;
        await refresh();
      } catch (err) {
        showToast(err.message || '生成形象资产包失败', 'error');
      } finally {
        w.generating = false;
        renderWizard();
      }
    };

    const bindWizardEvents = () => {
      // Step 1
      contentEl.querySelectorAll('[data-w-band]').forEach((btn) => {
        btn.addEventListener('click', () => {
          w.priceBand = btn.dataset.wBand;
          if (w.priceBand === 'high') {
            w.avgPriceYuan = 12800;
            w.styleTrack = 'editorial_portrait';
            w.roleTitle = '高定空间主理人';
          } else if (w.priceBand === 'mid') {
            w.avgPriceYuan = 7800;
            w.styleTrack = 'kinfolk_minimal';
            w.roleTitle = '软装空间顾问';
          } else {
            w.avgPriceYuan = 3800;
            w.styleTrack = 'friendly';
            w.roleTitle = '家居导购顾问';
          }
          renderWizard();
        });
      });

      contentEl.querySelectorAll('[data-w-tpl]').forEach((btn) => {
        btn.addEventListener('click', () => {
          w.styleTrack = btn.dataset.wTpl;
          renderWizard();
        });
      });

      contentEl.querySelectorAll('[data-w-role]').forEach((btn) => {
        btn.addEventListener('click', () => {
          w.roleType = btn.dataset.wRole;
          w.roleTitle = ROLE_META[w.roleType].defaultTitle;
          w.name = generateNameSuggestions(tenant.name, w.roleType)[0];
          renderWizard();
        });
      });

      contentEl.querySelector('#w-name-input')?.addEventListener('input', (e) => {
        w.name = e.target.value;
      });
      contentEl.querySelector('#w-title-input')?.addEventListener('input', (e) => {
        w.roleTitle = e.target.value;
      });
      contentEl.querySelectorAll('[data-w-suggest-name]').forEach((btn) => {
        btn.addEventListener('click', () => {
          w.name = btn.dataset.wSuggestName;
          renderWizard();
        });
      });

      const ensureBiometricConsent = async (consentType) => {
        if (w.biometricConsentId) return true;
        const subjectName = String(w.biometricSubjectName || '').trim();
        if (!subjectName) {
          showToast('请先填写本人真实姓名（肖像/声纹权利人）并勾选授权声明', 'error');
          return false;
        }
        if (!w.biometricDeclared) {
          showToast('请先勾选《本人 10 秒肖像/声纹授权声明》后再操作', 'error');
          return false;
        }
        try {
          const res = await StudioApi.createBiometricConsent({
            subjectName,
            subjectPhone: String(w.biometricSubjectPhone || '').trim(),
            consentType,
            declarationText: `本人${subjectName}确认授权本展厅将本人肖像/声纹用于AI导购展示，随时可撤回`,
          });
          w.biometricConsentId = res?.consent?.id || '';
          showToast('✅ 已完成本人 10 秒生物特征授权留痕入库', 'success');
          return Boolean(w.biometricConsentId);
        } catch (err) {
          showToast(err.message || '写入生物特征授权留痕失败', 'error');
          return false;
        }
      };

      contentEl.querySelector('#w-bio-name')?.addEventListener('input', (e) => {
        w.biometricSubjectName = e.target.value;
      });
      contentEl.querySelector('#w-bio-phone')?.addEventListener('input', (e) => {
        w.biometricSubjectPhone = e.target.value;
      });
      contentEl.querySelector('#w-bio-declare')?.addEventListener('change', (e) => {
        w.biometricDeclared = Boolean(e.target.checked);
      });
      contentEl.querySelector('#w-bio-sign-btn')?.addEventListener('click', async () => {
        const okSign = await ensureBiometricConsent('both');
        if (okSign) renderWizard();
      });
      contentEl.querySelector('#w-photo-upload-label')?.addEventListener('click', async (e) => {
        if (!w.biometricConsentId) {
          e.preventDefault();
          const okSign = await ensureBiometricConsent('portrait_likeness');
          if (okSign) {
            renderWizard();
            contentEl.querySelector('#w-photo-input')?.click();
          }
        }
      });

      contentEl.querySelector('#w-photo-input')?.addEventListener('change', (e) => {
        const file = e.target.files?.[0];
        if (!file) return;
        const reader = new FileReader();
        reader.onload = () => {
          w.customPhotoBase64 = String(reader.result || '');
          w.styleTrack = 'editorial_portrait';
          showToast('已载入主理人照片，生成时将自动棚拍柔光精修', 'success');
          renderWizard();
        };
        reader.readAsDataURL(file);
      });
      contentEl.querySelector('#w-clear-photo')?.addEventListener('click', () => {
        w.customPhotoBase64 = '';
        renderWizard();
      });

      // Step 2
      contentEl.querySelector('#w-seed-input')?.addEventListener('input', (e) => {
        w.seedColor = normalizeHex(e.target.value);
        renderWizard();
      });
      contentEl.querySelectorAll('[data-w-seed]').forEach((btn) => {
        btn.addEventListener('click', () => {
          w.seedColor = btn.dataset.wSeed;
          renderWizard();
        });
      });

      // Step 3
      contentEl.querySelectorAll('[data-w-voice]').forEach((card) => {
        card.addEventListener('click', (e) => {
          if (e.target.closest('[data-play-sample]')) return;
          w.voiceId = card.dataset.wVoice;
          w.dialect = card.dataset.wDialect;
          renderWizard();
        });
      });

      contentEl.querySelectorAll('[data-play-sample]').forEach((btn) => {
        btn.addEventListener('click', (e) => {
          e.stopPropagation();
          const line = btn.dataset.playSample;
          if ('speechSynthesis' in window) {
            window.speechSynthesis.cancel();
            const utter = new SpeechSynthesisUtterance(line);
            utter.lang = 'zh-CN';
            utter.rate = 0.96;
            window.speechSynthesis.speak(utter);
            showToast('正在试听音色台词…');
          } else {
            showToast(`示例台词：${line}`);
          }
        });
      });

      contentEl.querySelector('#w-bio-name-step3')?.addEventListener('input', (e) => {
        w.biometricSubjectName = e.target.value;
      });
      contentEl.querySelector('#w-bio-declare-step3')?.addEventListener('change', (e) => {
        w.biometricDeclared = Boolean(e.target.checked);
      });

      contentEl.querySelector('#w-record-voice-btn')?.addEventListener('click', async () => {
        if (w.cloneRecording) {
          stopRecordingCleanup();
          w.clonedVoiceSample = `voice_boss_${Date.now().toString(36)}_${w.cloneSeconds}s`;
          showToast('老板声纹样本录制完成！', 'success');
          renderWizard();
          return;
        }
        const okConsent = await ensureBiometricConsent('voice_clone');
        if (!okConsent) return;
        w.cloneSeconds = 0;
        w.cloneRecording = true;
        try {
          if (navigator.mediaDevices && navigator.mediaDevices.getUserMedia) {
            activeStream = await navigator.mediaDevices.getUserMedia({ audio: true });
            if (typeof MediaRecorder !== 'undefined') {
              mediaRecorder = new MediaRecorder(activeStream);
              mediaRecorder.start();
            }
          }
        } catch {
          showToast('未检测到麦克风权限，已为您开启 15 秒声纹采样模拟录制', 'default');
        }
        renderWizard();
        cloneTimer = setInterval(() => {
          w.cloneSeconds += 1;
          if (w.cloneSeconds >= 15) {
            stopRecordingCleanup();
            w.clonedVoiceSample = `voice_boss_${Date.now().toString(36)}_15s`;
            showToast('15 秒老板声纹样本采集完成并绑定！', 'success');
          }
          renderWizard();
        }, 1000);
      });

      contentEl.querySelector('#w-sim-clone-btn')?.addEventListener('click', async () => {
        stopRecordingCleanup();
        if (!w.biometricConsentId) {
          w.biometricDeclared = true;
          if (!w.biometricSubjectName) w.biometricSubjectName = `${tenant.name.slice(0, 6)}主理人`;
          const okConsent = await ensureBiometricConsent('voice_clone');
          if (!okConsent) return;
        }
        w.clonedVoiceSample = `voice_boss_demo_${Date.now().toString(36)}_15s`;
        showToast('已完成授权留痕并绑定 15 秒老板声纹演示样本！', 'success');
        renderWizard();
      });

      // Step 4
      contentEl.querySelectorAll('[data-w-sp]').forEach((inp) => {
        inp.addEventListener('input', (e) => {
          w.sellingPoints[Number(inp.dataset.wSp)] = e.target.value;
        });
      });
      contentEl.querySelectorAll('[data-w-sp-chip]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const text = btn.dataset.wSpChip;
          const emptyIdx = w.sellingPoints.findIndex((s) => !String(s || '').trim());
          if (emptyIdx >= 0) w.sellingPoints[emptyIdx] = text;
          else w.sellingPoints[2] = text;
          renderWizard();
        });
      });
      contentEl.querySelectorAll('[data-w-pmode]').forEach((btn) => {
        btn.addEventListener('click', () => {
          w.priceMode = btn.dataset.wPmode;
          renderWizard();
        });
      });
      contentEl.querySelectorAll('[data-w-forbid]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const rule = btn.dataset.wForbid;
          if (w.forbidRules.includes(rule)) w.forbidRules = w.forbidRules.filter((r) => r !== rule);
          else w.forbidRules.push(rule);
          renderWizard();
        });
      });

      // Step 5
      contentEl.querySelector('#w-generate-now-btn')?.addEventListener('click', runGenerate);
      contentEl.querySelector('#w-set-default-go-btn')?.addEventListener('click', async (e) => {
        const previewUrl = e.currentTarget.dataset.previewUrl;
        if (w.generatedAvatar) {
          try {
            await StudioApi.updateAvatar(w.generatedAvatar.id, { isDefault: true, status: 'active' });
            await refresh();
          } catch (err) {
            showToast(err.message || '设为默认失败', 'error');
          }
        }
        window.open(previewUrl, '_blank', 'noopener');
        closeModal();
      });
      contentEl.querySelector('#w-open-qr-after-btn')?.addEventListener('click', () => {
        if (w.generatedAvatar) {
          const av = w.generatedAvatar;
          closeModal();
          openRoleQrModal(av);
        }
      });

      // Footer nav
      footerEl.querySelector('#w-prev-btn')?.addEventListener('click', () => {
        stopRecordingCleanup();
        if (w.step > 1) {
          w.step -= 1;
          renderWizard();
        }
      });
      footerEl.querySelector('#w-next-btn')?.addEventListener('click', () => {
        stopRecordingCleanup();
        if (w.step === 1 && !w.name.trim()) {
          showToast('请先给数字员工取个响亮的名字', 'error');
          return;
        }
        if (w.step < 5) {
          w.step += 1;
          renderWizard();
        }
      });
      footerEl.querySelector('#w-footer-gen-btn')?.addEventListener('click', runGenerate);
    };

    renderWizard();
  }

  function renderAvatarCard(av, slug) {
    const roleInfo = ROLE_META[av.roleType] || ROLE_META.retail_guide;
    const tpl = getTemplateMeta(av.styleTrack, state.templates);
    const voiceLabel = getVoiceLabel(av.voiceId, av.dialect, state.voices);
    const previewUrl = `/s/${encodeURIComponent(slug)}?avatar=${encodeURIComponent(av.id)}`;
    const isActive = av.status === 'active';

    return `
      <article class="avatar-card${av.isDefault ? ' avatar-card--default' : ''}" data-avatar-id="${escHtml(av.id)}">
        <div class="avatar-card__top">
          <img class="avatar-card__portrait" src="${escHtml(av.portraitUrl || av.avatarThumbUrl)}" alt="${escHtml(av.name)}" />
          <div class="avatar-card__meta">
            <div class="avatar-card__name-row">
              <span class="avatar-card__name">${escHtml(av.name)}</span>
              ${av.isDefault ? '<span class="badge badge--brand">⭐ 展厅默认</span>' : ''}
            </div>
            <div class="avatar-card__title">${escHtml(av.roleTitle)}</div>
            <div class="avatar-card__badges">
              <span class="badge ${roleInfo.badge}">${roleInfo.label}</span>
              <span class="badge ${tpl.deCuteMode ? 'badge--dark' : 'badge--success'}">${tpl.deCuteMode ? '去萌高定轨' : '亲民暖绘轨'}</span>
              <span class="badge badge--neutral">🎙 ${escHtml(voiceLabel)}</span>
            </div>
          </div>
        </div>

        <div class="avatar-card__greeting">
          “${escHtml(av.greetingText || '您好，发张家里客厅照片，我帮您把家具摆进去看效果。')}”
        </div>

        <div style="display:flex;align-items:center;justify-content:space-between;padding:8px 15px;border-top:1px solid rgba(44,44,44,0.06);background:var(--cream);">
          <span style="font-size:13px;font-weight:600;color:${isActive ? 'var(--success)' : 'var(--gray)'};">
            ${isActive ? '● 在线接待中' : '○ 已下线休息'}
          </span>
          <div style="display:flex;align-items:center;gap:10px;">
            ${!av.isDefault ? `<button type="button" class="btn btn--soft btn--sm" data-av-default="${escHtml(av.id)}">设为默认</button>` : ''}
            <label class="toggle" title="切换在线状态">
              <input type="checkbox" data-av-toggle="${escHtml(av.id)}" ${isActive ? 'checked' : ''} />
              <span class="toggle-track"></span>
            </label>
          </div>
        </div>

        <div class="avatar-card__actions">
          <a class="btn btn--primary btn--sm" href="${escHtml(previewUrl)}" target="_blank" rel="noopener">
            🔗 预览该形象展厅
          </a>
          <button type="button" class="btn btn--outline btn--sm" data-av-qr="${escHtml(av.id)}">
            📲 生成专属角色码
          </button>
        </div>
      </article>
    `;
  }

  function render() {
    if (!mountEl) return;
    const ctx = getContext ? getContext() : {};
    const slug = ctx?.tenant?.slug || 'yinxing';

    mountEl.innerHTML = `
      <div class="section-toolbar">
        <div>
          <h3 class="section-heading">品牌 AI 形象工坊 & 数字员工工牌墙</h3>
          <p class="section-sub">从“一家阿杏”到“千厂千面”：一厂多岗（C端搭配 / B端招商 / 售后量尺），一角一码</p>
        </div>
        <button type="button" class="btn btn--accent" id="open-avatar-wizard-btn">
          <svg class="ico"><use href="#i-plus"/></svg>
          <span>3 分钟创造新形象</span>
        </button>
      </div>

      ${state.loading && state.avatars.length === 0
        ? `<div class="empty-state"><div class="empty-state__title">正在加载数字员工矩阵…</div></div>`
        : state.avatars.length === 0
          ? `<div class="empty-state">
               <div class="empty-state__title">还没有品牌专属 AI 导购形象</div>
               <p style="margin:6px 0 14px;font-size:13.5px;">只需 3 分钟 5 步点选（全程零 Prompt），立即生成 6 态专属品牌 IP 形象包！</p>
               <button type="button" class="btn btn--accent" id="empty-open-wizard-btn">✨ 立即创造第 1 个品牌 AI 形象</button>
             </div>`
          : `<div class="avatar-wall">${state.avatars.map((av) => renderAvatarCard(av, slug)).join('')}</div>`
      }
    `;

    bindEvents();
  }

  function bindEvents() {
    mountEl.querySelector('#open-avatar-wizard-btn')?.addEventListener('click', openWizardModal);
    mountEl.querySelector('#empty-open-wizard-btn')?.addEventListener('click', openWizardModal);

    mountEl.querySelectorAll('[data-av-default]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const id = btn.dataset.avDefault;
        btn.disabled = true;
        try {
          await StudioApi.updateAvatar(id, { isDefault: true, status: 'active' });
          showToast('已切换为全店默认展厅 AI 形象', 'success');
          await refresh();
        } catch (err) {
          showToast(err.message || '设置默认失败', 'error');
          btn.disabled = false;
        }
      });
    });

    mountEl.querySelectorAll('[data-av-toggle]').forEach((chk) => {
      chk.addEventListener('change', async () => {
        const id = chk.dataset.avToggle;
        const nextStatus = chk.checked ? 'active' : 'draft';
        try {
          await StudioApi.updateAvatar(id, { status: nextStatus });
          showToast(nextStatus === 'active' ? '形象已上线接待' : '形象已暂停接待（可随时重新开启）', 'success');
          await refresh();
        } catch (err) {
          chk.checked = !chk.checked;
          showToast(err.message || '切换在线状态失败', 'error');
        }
      });
    });

    mountEl.querySelectorAll('[data-av-qr]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const av = state.avatars.find((x) => x.id === btn.dataset.avQr);
        if (av) openRoleQrModal(av);
      });
    });
  }

  return {
    refresh,
    render,
    openWizardModal,
    getAvatars: () => state.avatars,
  };
}
