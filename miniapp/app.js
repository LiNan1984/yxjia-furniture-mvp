// miniapp/app.js — 家具 AI 导购多租户平台「一码多店」小程序入口
// 核心原则：
// 1. 平台单主体小程序，通过太阳码 scene=t_{slug} 或页面参数动态锁定单个厂家私域展厅；
// 2. 全程不提供任何跨厂/跨店切换入口，彻底打消家具厂私域防截流顾虑；
// 3. 匿名 anonId 先聊先试摆，手机号授权延迟至高意向节点触发以节省约 70% 验证成本。

const DEFAULT_SLUG = 'yinxing';
const DEFAULT_ORIGIN = 'https://furniture-ai.example.com';
const STORAGE_ANON_ID = 'fai_miniapp_anon_id_v1';
const STORAGE_LOCKED_TENANT = 'fai_miniapp_locked_tenant_v1';
const STORAGE_DEV_ORIGIN = 'fai_miniapp_dev_origin';

const SLUG_PATTERN = /^[a-z0-9][a-z0-9_-]{0,47}$/;
const AVATAR_PATTERN = /^[a-z0-9][a-z0-9_-]{0,31}$/i;

function sanitizeSlug(raw) {
  if (typeof raw !== 'string') return '';
  const cleaned = raw.trim().toLowerCase();
  return SLUG_PATTERN.test(cleaned) ? cleaned : '';
}

function sanitizeAvatar(raw) {
  if (typeof raw !== 'string') return '';
  const cleaned = raw.trim();
  return AVATAR_PATTERN.test(cleaned) ? cleaned : '';
}

function safeDecodeURIComponent(str) {
  try {
    return decodeURIComponent(str);
  } catch (_) {
    return str;
  }
}

/**
 * 解析小程序太阳码 scene 或页面启动 query：
 * 支持格式：
 *  - scene=t_yinxing
 *  - scene=t_foshan_sofa~dealer  （同时指定 slug 与 avatar 角色码）
 *  - scene=t=yinxing&a=stylist
 *  - options.slug=yinxing&options.avatar=stylist&options.mode=native
 */
function parseLaunchParams(options) {
  const opts = options || {};
  let slug = '';
  let avatar = '';
  let mode = '';
  let productId = '';
  let action = '';

  if (typeof opts.scene === 'string' && opts.scene.trim()) {
    const decoded = safeDecodeURIComponent(opts.scene.trim());
    if (decoded.indexOf('=') !== -1) {
      const pairs = decoded.split('&');
      for (let i = 0; i < pairs.length; i += 1) {
        const kv = pairs[i].split('=');
        const k = (kv[0] || '').trim();
        const v = (kv[1] || '').trim();
        if (k === 't' || k === 'slug') slug = sanitizeSlug(v.replace(/^t_/, ''));
        if (k === 'a' || k === 'avatar') avatar = sanitizeAvatar(v);
        if (k === 'm' || k === 'mode') mode = v === 'native' ? 'native' : 'webview';
        if (k === 'p' || k === 'productId') productId = v;
      }
    } else {
      const parts = decoded.split('~');
      const head = parts[0] || '';
      if (head.indexOf('t_') === 0) {
        slug = sanitizeSlug(head.slice(2));
      } else {
        slug = sanitizeSlug(head);
      }
      if (parts[1]) {
        avatar = sanitizeAvatar(parts[1]);
      }
    }
  }

  if (!slug && typeof opts.slug === 'string') {
    slug = sanitizeSlug(opts.slug);
  }
  if (!avatar && typeof opts.avatar === 'string') {
    avatar = sanitizeAvatar(opts.avatar);
  }
  if (opts.mode === 'native' || opts.mode === 'webview') {
    mode = opts.mode;
  }
  if (!productId && typeof opts.productId === 'string') {
    productId = opts.productId.trim().slice(0, 64);
  }
  if (typeof opts.action === 'string') {
    action = opts.action.trim().slice(0, 32);
  }

  return {
    slug,
    avatar,
    mode: mode || 'webview',
    productId,
    action,
    hasExplicitTenant: Boolean(slug),
  };
}

function readExtConfig() {
  try {
    if (typeof wx !== 'undefined' && typeof wx.getExtConfigSync === 'function') {
      const ext = wx.getExtConfigSync();
      if (ext && typeof ext === 'object') return ext;
    }
  } catch (_) {
    // 非第三方代开发模式忽略
  }
  return {};
}

function resolveRuntimeOrigin(extConfig) {
  let envVersion = 'release';
  try {
    if (typeof wx !== 'undefined' && typeof wx.getAccountInfoSync === 'function') {
      const info = wx.getAccountInfoSync();
      envVersion = (info && info.miniProgram && info.miniProgram.envVersion) || 'release';
    }
  } catch (_) {
    envVersion = 'release';
  }

  // 仅开发版 / 体验版允许从本地缓存覆盖联调域名，正式版强锁 HTTPS 生产域名
  if (envVersion !== 'release') {
    try {
      const override = wx.getStorageSync(STORAGE_DEV_ORIGIN);
      if (typeof override === 'string' && /^https?:\/\/[^/\s]+/i.test(override.trim())) {
        return override.trim().replace(/\/+$/, '');
      }
    } catch (_) {
      // 忽略存储读取异常
    }
  }

  if (extConfig && typeof extConfig.apiBase === 'string' && /^https:\/\/[^/\s]+/i.test(extConfig.apiBase.trim())) {
    return extConfig.apiBase.trim().replace(/\/+$/, '');
  }

  return DEFAULT_ORIGIN;
}

function getOrCreateAnonId() {
  try {
    const existing = wx.getStorageSync(STORAGE_ANON_ID);
    if (typeof existing === 'string' && existing.length >= 12) {
      return existing;
    }
  } catch (_) {
    // 忽略读取异常
  }

  const rand = Math.random().toString(36).slice(2, 10) + Math.random().toString(36).slice(2, 6);
  const generated = 'mp_' + Date.now().toString(36) + '_' + rand;
  try {
    wx.setStorageSync(STORAGE_ANON_ID, generated);
  } catch (_) {
    // 忽略写入异常
  }
  return generated;
}

App({
  globalData: {
    apiBase: DEFAULT_ORIGIN,
    webBase: DEFAULT_ORIGIN,
    defaultSlug: DEFAULT_SLUG,
    lockedSlug: DEFAULT_SLUG,
    lockedAvatar: '',
    anonId: '',
    phoneVerified: false,
    userPhoneMasked: '',
    // 订阅消息默认模板 ID（可在租户 bootstrap 中按平台/独立主体下发覆盖）
    subscribeTemplateIds: {
      tryonComplete: 'REPLACE_WITH_TRYON_COMPLETE_TEMPLATE_ID',
    },
  },

  onLaunch(options) {
    const ext = readExtConfig();
    const origin = resolveRuntimeOrigin(ext);
    this.globalData.apiBase = origin;
    this.globalData.webBase = origin;
    this.globalData.anonId = getOrCreateAnonId();

    // Phase 3 微信开放平台第三方代开发独立小程序：优先读取 ext.json 永久锁定单一厂家
    const extSlug = sanitizeSlug(ext.lockedSlug || '');
    if (extSlug) {
      this.globalData.defaultSlug = extSlug;
      this.globalData.extLockedSlug = extSlug;
    }
    if (ext.subscribeTemplateIds && typeof ext.subscribeTemplateIds === 'object') {
      this.globalData.subscribeTemplateIds = Object.assign(
        {},
        this.globalData.subscribeTemplateIds,
        ext.subscribeTemplateIds
      );
    }

    const query = (options && options.query) || {};
    this.lockTenantFromOptions(query);
  },

  onShow(options) {
    const query = (options && options.query) || {};
    const parsed = parseLaunchParams(query);
    if (parsed.hasExplicitTenant && !this.globalData.extLockedSlug) {
      this.lockTenantFromOptions(query);
    }
  },

  /**
   * 根据本次扫码或分享参数锁定唯一门店展厅。
   * 若为 Phase 3 独立小程序（extLockedSlug），强制永不切换租户；
   * 若启动未携带新参数，保留当前会话已锁门店或默认降级 yinxing。
   */
  lockTenantFromOptions(options) {
    const parsed = parseLaunchParams(options);
    let finalSlug = this.globalData.extLockedSlug || parsed.slug;
    let finalAvatar = parsed.avatar;

    if (!finalSlug) {
      try {
        const cached = wx.getStorageSync(STORAGE_LOCKED_TENANT);
        if (cached && sanitizeSlug(cached.slug)) {
          finalSlug = sanitizeSlug(cached.slug);
          if (!finalAvatar && cached.avatar) {
            finalAvatar = sanitizeAvatar(cached.avatar);
          }
        }
      } catch (_) {
        // 忽略缓存异常
      }
    }

    if (!finalSlug) {
      finalSlug = this.globalData.defaultSlug || DEFAULT_SLUG;
    }

    this.globalData.lockedSlug = finalSlug;
    this.globalData.lockedAvatar = finalAvatar;

    try {
      wx.setStorageSync(STORAGE_LOCKED_TENANT, {
        slug: finalSlug,
        avatar: finalAvatar,
        lockedAt: Date.now(),
      });
    } catch (_) {
      // 忽略缓存异常
    }

    return {
      slug: finalSlug,
      avatar: finalAvatar,
      mode: parsed.mode,
      productId: parsed.productId,
      action: parsed.action,
    };
  },

  buildWebViewUrl({ slug, avatar, productId }) {
    const safeSlug = sanitizeSlug(slug) || this.globalData.lockedSlug || DEFAULT_SLUG;
    const params = [
      'channel=miniapp',
      'anonId=' + encodeURIComponent(this.globalData.anonId || getOrCreateAnonId()),
    ];
    if (avatar) {
      params.push('avatar=' + encodeURIComponent(avatar));
    }
    if (productId) {
      params.push('productId=' + encodeURIComponent(productId));
    }
    if (this.globalData.phoneVerified) {
      params.push('phoneVerified=1');
    }
    return this.globalData.webBase + '/s/' + encodeURIComponent(safeSlug) + '?' + params.join('&');
  },

  requestApi({ path, method = 'GET', data = undefined, header = {}, timeout = 30000 }) {
    const url = /^https?:\/\//i.test(path) ? path : this.globalData.apiBase + path;
    const mergedHeaders = Object.assign(
      {
        'Content-Type': 'application/json',
        'X-Client-Channel': 'miniapp',
        'X-Tenant-Slug': this.globalData.lockedSlug || DEFAULT_SLUG,
        'X-Anon-Id': this.globalData.anonId || '',
      },
      header
    );

    return new Promise((resolve) => {
      wx.request({
        url,
        method,
        data,
        header: mergedHeaders,
        timeout,
        success(res) {
          const ok = res.statusCode >= 200 && res.statusCode < 300;
          resolve({
            ok,
            statusCode: res.statusCode,
            data: res.data || {},
            error: ok ? '' : (res.data && (res.data.error || res.data.message)) || ('请求失败(' + res.statusCode + ')'),
          });
        },
        fail(err) {
          resolve({
            ok: false,
            statusCode: 0,
            data: {},
            error: (err && err.errMsg) || '网络连接异常，请稍后重试',
          });
        },
      });
    });
  },

  uploadToApi({ path, filePath, name = 'file', formData = {}, timeout = 60000 }) {
    const url = /^https?:\/\//i.test(path) ? path : this.globalData.apiBase + path;
    const mergedFormData = Object.assign(
      {
        channel: 'miniapp',
        anonId: this.globalData.anonId || '',
      },
      formData
    );

    return new Promise((resolve) => {
      wx.uploadFile({
        url,
        filePath,
        name,
        formData: mergedFormData,
        timeout,
        header: {
          'X-Client-Channel': 'miniapp',
          'X-Tenant-Slug': this.globalData.lockedSlug || DEFAULT_SLUG,
          'X-Anon-Id': this.globalData.anonId || '',
        },
        success(res) {
          let parsed = {};
          try {
            parsed = typeof res.data === 'string' ? JSON.parse(res.data) : (res.data || {});
          } catch (_) {
            parsed = { raw: res.data };
          }
          const ok = res.statusCode >= 200 && res.statusCode < 300;
          resolve({
            ok,
            statusCode: res.statusCode,
            data: parsed,
            error: ok ? '' : parsed.error || parsed.message || ('上传失败(' + res.statusCode + ')'),
          });
        },
        fail(err) {
          resolve({
            ok: false,
            statusCode: 0,
            data: {},
            error: (err && err.errMsg) || '文件上传失败，请检查网络',
          });
        },
      });
    });
  },
});
