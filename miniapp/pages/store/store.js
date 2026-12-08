// miniapp/pages/store/store.js
// 单租户锁定展厅页：支持 WebView 嵌入与原生能力壳（录音/拍客厅/延迟手机号授权/订阅召回/锁店分享）

const app = getApp();

const PHONE_GATE_COPY = {
  tryon_quota: {
    title: '解锁更多高清客厅试摆',
    desc: '您的免费试摆次数已用完。一键授权手机号后即可获赠更多高清试摆额度，并永久云端保存所有客厅方案。',
  },
  swatch_sample: {
    title: '申领同款材质实物小样',
    desc: '授权手机号后，我们将为您登记同款皮料/布艺/木色小样寄送，方便您在家中自然光下对照颜色与手感。',
  },
  store_booking: {
    title: '预约到店 / 视频看厂实物',
    desc: '授权手机号后，专属导购将连同您的客厅试摆图一起接待，免去重复沟通，到店或视频直奔对应款式。',
  },
};

const TRYON_STAGES = [
  { min: 0, text: '正在解析客厅光线与空间透视...' },
  { min: 30, text: '正在锁定本店家具原貌与材质纹理...' },
  { min: 65, text: '正在将家具自然融入您家客厅...' },
  { min: 90, text: '正在生成高清对比图与合规水印...' },
];

function stageTextForProgress(progress) {
  let label = TRYON_STAGES[0].text;
  for (let i = 0; i < TRYON_STAGES.length; i += 1) {
    if (progress >= TRYON_STAGES[i].min) {
      label = TRYON_STAGES[i].text;
    }
  }
  return label;
}

function normalizeUrl(raw, origin) {
  if (!raw || typeof raw !== 'string') return '';
  if (/^https?:\/\//i.test(raw) || /^wxfile:\/\//i.test(raw)) return raw;
  return origin.replace(/\/+$/, '') + (raw.charAt(0) === '/' ? raw : '/' + raw);
}

function defaultBrandForSlug(slug) {
  const isYinxing = slug === 'yinxing';
  return {
    name: isYinxing ? '银杏家具' : '专属家具云展厅',
    monogram: isYinxing ? '杏' : '家',
    avatarName: isYinxing ? '阿杏' : '专属导购',
    avatarTitle: 'AI 家居搭配顾问',
    avatarImage: '',
    greeting: isYinxing
      ? '您好！我是银杏家具导购阿杏，拍张家里客厅照片，我帮您把心仪的沙发直接摆进去看看效果。'
      : '您好！欢迎来到本厂专属云展厅，您可以直接按住说话咨询尺寸材质，或拍客厅照体验实景试摆。',
    phone: isYinxing ? '13359140982' : '',
    address: isYinxing ? '陕西省商洛市柞水县乾佑街道农机路河西' : '',
    accentHex: '#A66A3E',
  };
}

Page({
  data: {
    slug: 'yinxing',
    avatar: '',
    mode: 'webview',
    webviewUrl: '',
    webviewError: '',
    largeFontMode: false,

    brand: defaultBrandForSlug('yinxing'),
    products: [],
    selectedProductId: '',
    freeTryonRemaining: null,

    // 原生语音录音状态
    isRecording: false,
    recordingSeconds: 0,
    voiceUploading: false,
    voiceMessages: [],
    playingMessageId: '',

    // 原生拍客厅照与异步试摆状态
    roomUploading: false,
    roomPreviewUrl: '',
    roomId: '',
    roomUrl: '',
    tryonBusy: false,
    tryonJobId: '',
    tryonStatus: '',
    tryonProgress: 0,
    tryonStageText: '',
    tryonResultUrl: '',
    subscribedTryon: false,
    subscribeTemplateId: '',

    // 延迟手机号授权状态（默认隐藏，仅高意向节点触发）
    phoneVerified: false,
    userPhoneMasked: '',
    phoneModalVisible: false,
    phoneModalTrigger: '',
    phoneModalTitle: '',
    phoneModalDesc: '',
    phoneAuthorizing: false,

    // 转发分享载体（永远锁定当前 slug，绝不带竞品参数）
    sharePayload: {
      title: '',
      imageUrl: '',
      productId: '',
      jobId: '',
    },
  },

  // 内部非视图实例状态
  _recorder: null,
  _recordStartAt: 0,
  _recordTimer: null,
  _audioCtx: null,
  _pollTimer: null,
  _pollCount: 0,
  _pendingIntent: '',

  onLoad(options) {
    const resolved = app.lockTenantFromOptions(options || {});
    const slug = resolved.slug;
    const avatar = resolved.avatar;
    const mode = resolved.mode === 'native' ? 'native' : 'webview';

    const defaultBrand = defaultBrandForSlug(slug);
    const webviewUrl = app.buildWebViewUrl({
      slug,
      avatar,
      productId: resolved.productId,
    });

    this.setData({
      slug,
      avatar,
      mode,
      webviewUrl,
      brand: defaultBrand,
      selectedProductId: resolved.productId || '',
      phoneVerified: Boolean(app.globalData.phoneVerified),
      userPhoneMasked: app.globalData.userPhoneMasked || '',
      subscribeTemplateId:
        (app.globalData.subscribeTemplateIds && app.globalData.subscribeTemplateIds.tryonComplete) || '',
    });

    wx.setNavigationBarTitle({ title: defaultBrand.name });
    wx.showShareMenu({ menus: ['shareAppMessage', 'shareTimeline'] });

    this._initRecorder();
    this._initAudioContext();
    this._loadTenantBootstrap(resolved.action);
  },

  onUnload() {
    this._clearRecordTimer();
    this._clearPollTimer();
    if (this.data.isRecording && this._recorder) {
      try {
        this._recorder.stop();
      } catch (_) {
        // 忽略停止异常
      }
    }
    if (this._audioCtx) {
      try {
        this._audioCtx.stop();
        this._audioCtx.destroy();
      } catch (_) {
        // 忽略销毁异常
      }
      this._audioCtx = null;
    }
  },

  // ==================== 租户初始化 ====================

  async _loadTenantBootstrap(initialAction) {
    const { slug, avatar } = this.data;
    const query = avatar ? '?avatar=' + encodeURIComponent(avatar) + '&channel=miniapp' : '?channel=miniapp';
    const res = await app.requestApi({
      path: '/api/t/' + encodeURIComponent(slug) + '/bootstrap' + query,
      method: 'GET',
    });

    if (!res.ok || !res.data) {
      return;
    }

    const payload = res.data;
    const tenant = payload.tenant || payload.store || {};
    const activeAvatar = payload.avatar || payload.persona || {};
    const theme = payload.theme || tenant.theme || {};
    const origin = app.globalData.apiBase;

    const brandName = tenant.name || this.data.brand.name;
    const accentHex =
      typeof theme.accentHex === 'string' && /^#[0-9a-fA-F]{6}$/.test(theme.accentHex)
        ? theme.accentHex
        : this.data.brand.accentHex;

    const rawProducts = Array.isArray(payload.products)
      ? payload.products
      : Array.isArray(payload.featuredProducts)
        ? payload.featuredProducts
        : [];

    const products = rawProducts.slice(0, 12).map((item) => ({
      id: String(item.id || item.code || ''),
      name: item.name || '家具款式',
      priceText:
        item.priceDisplay ||
        (typeof item.price === 'number' && item.price > 0 ? '¥' + item.price + ' 起' : '询价解锁'),
      imageUrl: normalizeUrl(item.imageUrl || item.image || item.coverUrl || '', origin),
    }));

    const selectedProductId =
      this.data.selectedProductId || (products.length > 0 ? products[0].id : '');

    const quota = payload.quota || {};
    const freeRemaining =
      typeof quota.freeTryonRemaining === 'number'
        ? quota.freeTryonRemaining
        : typeof payload.freeTryonRemaining === 'number'
          ? payload.freeTryonRemaining
          : null;

    const templateId =
      (payload.wechat &&
        payload.wechat.subscribeTemplateIds &&
        payload.wechat.subscribeTemplateIds.tryonComplete) ||
      this.data.subscribeTemplateId;

    this.setData({
      brand: {
        name: brandName,
        monogram: brandName.slice(0, 1) || '家',
        avatarName: activeAvatar.name || this.data.brand.avatarName,
        avatarTitle: activeAvatar.title || this.data.brand.avatarTitle,
        avatarImage: normalizeUrl(activeAvatar.avatarUrl || activeAvatar.imageUrl || '', origin),
        greeting: activeAvatar.greeting || tenant.greeting || this.data.brand.greeting,
        phone: tenant.phone || tenant.hotline || this.data.brand.phone,
        address: tenant.address || this.data.brand.address,
        accentHex,
      },
      products,
      selectedProductId,
      freeTryonRemaining: freeRemaining,
      subscribeTemplateId: templateId,
    });

    wx.setNavigationBarTitle({ title: brandName });

    if (this.data.mode === 'native' && initialAction === 'camera') {
      this.onChooseRoomPhoto({ currentTarget: { dataset: { source: 'camera' } } });
    } else if (this.data.mode === 'native' && initialAction === 'phone') {
      this._openPhoneGate('store_booking');
    }
  },

  // ==================== WebView 桥接 ====================

  onWebViewLoad() {
    if (this.data.webviewError) {
      this.setData({ webviewError: '' });
    }
  },

  onWebViewError(e) {
    const detail = (e && e.detail) || {};
    this.setData({
      webviewError: detail.errMsg || '展厅页面暂时无法加载，请稍后重试或切换原生模式。',
    });
  },

  onRetryWebView() {
    this.setData({
      webviewError: '',
      webviewUrl: app.buildWebViewUrl({
        slug: this.data.slug,
        avatar: this.data.avatar,
        productId: this.data.selectedProductId,
      }),
    });
  },

  onSwitchToNative() {
    this.setData({
      mode: 'native',
      webviewError: '',
    });
  },

  onOpenWebStore() {
    this.setData({
      mode: 'webview',
      webviewError: '',
      webviewUrl: app.buildWebViewUrl({
        slug: this.data.slug,
        avatar: this.data.avatar,
        productId: this.data.selectedProductId,
      }),
    });
  },

  /**
   * 接收 H5 通过 wx.miniProgram.postMessage 回传的分享海报与状态信息。
   * 安全铁律：完全忽略任何企图篡改 slug 的字段，确保单店私域不串台。
   */
  onWebViewMessage(e) {
    const list = (e && e.detail && Array.isArray(e.detail.data)) ? e.detail.data : [];
    for (let i = 0; i < list.length; i += 1) {
      const msg = list[i];
      if (!msg || typeof msg !== 'object') continue;

      if (msg.type === 'share_poster' || msg.type === 'share_meta') {
        const origin = app.globalData.apiBase;
        this.setData({
          sharePayload: {
            title: typeof msg.title === 'string' ? msg.title.slice(0, 60) : '',
            imageUrl: normalizeUrl(msg.imageUrl || msg.posterUrl || '', origin),
            productId: typeof msg.productId === 'string' ? msg.productId.slice(0, 64) : '',
            jobId: typeof msg.jobId === 'string' ? msg.jobId.slice(0, 64) : '',
          },
        });
      } else if (msg.type === 'brand_meta' && typeof msg.brandName === 'string' && msg.brandName.trim()) {
        const name = msg.brandName.trim().slice(0, 24);
        this.setData({ 'brand.name': name });
        wx.setNavigationBarTitle({ title: name });
      } else if (msg.type === 'phone_verified' && msg.verified) {
        app.globalData.phoneVerified = true;
        if (typeof msg.phoneMasked === 'string') {
          app.globalData.userPhoneMasked = msg.phoneMasked;
        }
        this.setData({
          phoneVerified: true,
          userPhoneMasked: app.globalData.userPhoneMasked,
        });
      }
    }
  },

  // ==================== 顶栏与基础交互 ====================

  onToggleLargeFont() {
    this.setData({ largeFontMode: !this.data.largeFontMode });
  },

  onCallStore() {
    const phone = this.data.brand.phone;
    if (!phone) {
      wx.showToast({ title: '门店暂未设置联系电话', icon: 'none' });
      return;
    }
    wx.makePhoneCall({ phoneNumber: String(phone) });
  },

  onSelectProduct(e) {
    const id = e.currentTarget && e.currentTarget.dataset && e.currentTarget.dataset.id;
    if (id) {
      this.setData({ selectedProductId: String(id) });
    }
  },

  onPreviewImage(e) {
    const url = e.currentTarget && e.currentTarget.dataset && e.currentTarget.dataset.url;
    if (!url) return;
    const urls = [url];
    if (this.data.roomPreviewUrl && urls.indexOf(this.data.roomPreviewUrl) === -1) {
      urls.push(this.data.roomPreviewUrl);
    }
    if (this.data.tryonResultUrl && urls.indexOf(this.data.tryonResultUrl) === -1) {
      urls.push(this.data.tryonResultUrl);
    }
    wx.previewImage({ current: url, urls });
  },

  // ==================== 原生录音（wx.getRecorderManager） ====================

  _initRecorder() {
    if (typeof wx.getRecorderManager !== 'function') return;
    const recorder = wx.getRecorderManager();

    recorder.onStart(() => {
      this._recordStartAt = Date.now();
      this._clearRecordTimer();
      this.setData({ isRecording: true, recordingSeconds: 0 });
      this._recordTimer = setInterval(() => {
        const secs = Math.min(30, Math.floor((Date.now() - this._recordStartAt) / 1000));
        this.setData({ recordingSeconds: secs });
      }, 500);
    });

    recorder.onStop((res) => {
      const durationMs = (res && res.duration) || (Date.now() - this._recordStartAt);
      this._clearRecordTimer();
      this.setData({ isRecording: false, recordingSeconds: 0 });

      if (!res || !res.tempFilePath) return;
      if (durationMs < 600) {
        wx.showToast({ title: '说话时间太短，请按住说完整需求', icon: 'none' });
        return;
      }
      this._uploadVoiceQuestion(res.tempFilePath);
    });

    recorder.onError((err) => {
      this._clearRecordTimer();
      this.setData({ isRecording: false, recordingSeconds: 0 });
      wx.showToast({
        title: (err && err.errMsg && err.errMsg.indexOf('auth') !== -1)
          ? '请先开启麦克风权限'
          : '录音启动失败，请重试',
        icon: 'none',
      });
    });

    this._recorder = recorder;
  },

  _clearRecordTimer() {
    if (this._recordTimer) {
      clearInterval(this._recordTimer);
      this._recordTimer = null;
    }
  },

  _initAudioContext() {
    if (typeof wx.createInnerAudioContext !== 'function') return;
    const ctx = wx.createInnerAudioContext();
    ctx.obeyMuteSwitch = false;
    ctx.onEnded(() => {
      this.setData({ playingMessageId: '' });
    });
    ctx.onError(() => {
      this.setData({ playingMessageId: '' });
    });
    this._audioCtx = ctx;
  },

  _ensureRecordPermission(onGranted) {
    wx.getSetting({
      success: (res) => {
        const granted = res.authSetting && res.authSetting['scope.record'];
        if (granted) {
          onGranted();
          return;
        }
        if (granted === false) {
          wx.showModal({
            title: '需要麦克风权限',
            content: '请允许使用麦克风，以便通过原生语音向导购咨询尺寸、材质与搭配建议。',
            confirmText: '去开启',
            success: (modalRes) => {
              if (modalRes.confirm) {
                wx.openSetting();
              }
            },
          });
          return;
        }
        wx.authorize({
          scope: 'scope.record',
          success: () => onGranted(),
          fail: () => {
            wx.showToast({ title: '未获得麦克风权限', icon: 'none' });
          },
        });
      },
    });
  },

  _startRecording() {
    if (!this._recorder || this.data.isRecording || this.data.voiceUploading) return;
    if (this._audioCtx) {
      try {
        this._audioCtx.stop();
      } catch (_) {
        // 忽略停止异常
      }
    }
    this._ensureRecordPermission(() => {
      this._recorder.start({
        duration: 30000,
        sampleRate: 16000,
        numberOfChannels: 1,
        encodeBitRate: 48000,
        format: 'mp3',
      });
    });
  },

  _stopRecording() {
    if (!this._recorder || !this.data.isRecording) return;
    try {
      this._recorder.stop();
    } catch (_) {
      this._clearRecordTimer();
      this.setData({ isRecording: false });
    }
  },

  onVoiceTouchStart() {
    this._startRecording();
  },

  onVoiceTouchEnd() {
    this._stopRecording();
  },

  onVoiceTouchCancel() {
    this._stopRecording();
  },

  onVoiceTapToggle() {
    if (this.data.isRecording) {
      this._stopRecording();
    } else {
      this._startRecording();
    }
  },

  async _uploadVoiceQuestion(tempFilePath) {
    const { slug, avatar } = this.data;
    this.setData({ voiceUploading: true });

    const res = await app.uploadToApi({
      path: '/api/t/' + encodeURIComponent(slug) + '/voice/ask',
      filePath: tempFilePath,
      name: 'audio',
      formData: {
        avatar,
      },
    });

    this.setData({ voiceUploading: false });

    if (!res.ok) {
      wx.showToast({ title: res.error || '语音识别失败，请重试', icon: 'none' });
      return;
    }

    const body = res.data || {};
    const userText = body.transcript || body.userText || '（语音咨询）';
    const replyText = body.reply || body.text || '收到您的需求了，您可以拍张客厅照片试试搭配效果。';
    const origin = app.globalData.apiBase;
    const audioUrl = normalizeUrl(body.audioUrl || '', origin);
    const aiMsgId = 'ai_' + Date.now();

    let audioFilePath = '';
    if (!audioUrl && typeof body.audioBase64 === 'string' && body.audioBase64.length > 32) {
      audioFilePath = this._saveBase64Audio(body.audioBase64, aiMsgId);
    }

    const nextMessages = this.data.voiceMessages.concat([
      { id: 'u_' + Date.now(), role: 'user', text: userText },
      { id: aiMsgId, role: 'ai', text: replyText, audioUrl, audioFilePath },
    ]).slice(-10);

    this.setData({ voiceMessages: nextMessages });

    const playableSrc = audioUrl || audioFilePath;
    if (playableSrc) {
      this._playAudio(aiMsgId, playableSrc);
    }
  },

  _saveBase64Audio(base64, msgId) {
    try {
      const clean = base64.replace(/^data:audio\/[^;]+;base64,/, '');
      const filePath = wx.env.USER_DATA_PATH + '/tts_' + msgId + '.mp3';
      const fs = wx.getFileSystemManager();
      fs.writeFileSync(filePath, wx.base64ToArrayBuffer(clean), 'binary');
      return filePath;
    } catch (_) {
      return '';
    }
  },

  _playAudio(msgId, src) {
    if (!this._audioCtx || !src) return;
    try {
      this._audioCtx.stop();
      this._audioCtx.src = src;
      this._audioCtx.play();
      this.setData({ playingMessageId: msgId });
    } catch (_) {
      this.setData({ playingMessageId: '' });
    }
  },

  onReplayVoice(e) {
    const idx = e.currentTarget && e.currentTarget.dataset && e.currentTarget.dataset.index;
    const msg = this.data.voiceMessages[idx];
    if (!msg) return;
    const src = msg.audioUrl || msg.audioFilePath;
    if (src) {
      this._playAudio(msg.id, src);
    }
  },

  // ==================== 原生拍客厅照（wx.chooseMedia） ====================

  onChooseRoomPhoto(e) {
    const source = e && e.currentTarget && e.currentTarget.dataset && e.currentTarget.dataset.source;
    const sourceType = source === 'camera' ? ['camera'] : source === 'album' ? ['album'] : ['camera', 'album'];

    wx.chooseMedia({
      count: 1,
      mediaType: ['image'],
      sourceType,
      sizeType: ['compressed'],
      success: (res) => {
        const file = res && res.tempFiles && res.tempFiles[0];
        if (!file || !file.tempFilePath) return;
        this.setData({
          roomPreviewUrl: file.tempFilePath,
          roomUploading: true,
        });
        this._uploadRoomPhoto(file.tempFilePath);
      },
      fail: (err) => {
        if (err && err.errMsg && err.errMsg.indexOf('cancel') !== -1) return;
        wx.showToast({ title: '未能获取照片，请检查相机或相册权限', icon: 'none' });
      },
    });
  },

  async _uploadRoomPhoto(tempFilePath) {
    const { slug } = this.data;
    const res = await app.uploadToApi({
      path: '/api/t/' + encodeURIComponent(slug) + '/rooms',
      filePath: tempFilePath,
      name: 'file',
      formData: {},
    });

    this.setData({ roomUploading: false });

    if (!res.ok) {
      wx.showToast({ title: res.error || '客厅照片上传失败，请重试', icon: 'none' });
      return;
    }

    const data = res.data || {};
    const room = data.room || data;
    const origin = app.globalData.apiBase;

    this.setData({
      roomId: String(room.id || room.roomId || ''),
      roomUrl: normalizeUrl(room.url || room.imageUrl || room.signedUrl || '', origin),
    });

    wx.showToast({ title: '客厅照已上传，点击立即试摆', icon: 'success' });
  },

  // ==================== 异步实景试摆 + 订阅召回 ====================

  async onStartTryon() {
    if (!this.data.roomId && !this.data.roomUrl) {
      wx.showToast({ title: '请先拍一张家里客厅照片', icon: 'none' });
      return;
    }
    if (!this.data.selectedProductId) {
      wx.showToast({ title: '请先选择一款家具', icon: 'none' });
      return;
    }

    const { slug, avatar, roomId, roomUrl, selectedProductId } = this.data;
    this.setData({
      tryonBusy: true,
      tryonStatus: 'queued',
      tryonProgress: 12,
      tryonStageText: stageTextForProgress(12),
      subscribedTryon: false,
    });

    const res = await app.requestApi({
      path: '/api/t/' + encodeURIComponent(slug) + '/tryon/jobs',
      method: 'POST',
      data: {
        roomId,
        roomUrl,
        productId: selectedProductId,
        avatar,
        channel: 'miniapp',
      },
    });

    // 超出免费试摆额度时，触发延迟微信手机号授权（而非一进店就弹窗）
    if (
      res.statusCode === 429 ||
      (res.data && (res.data.code === 'QUOTA_EXCEEDED' || res.data.requirePhoneAuth))
    ) {
      this.setData({ tryonBusy: false, tryonStatus: '' });
      this._openPhoneGate('tryon_quota');
      return;
    }

    if (!res.ok) {
      this.setData({ tryonBusy: false, tryonStatus: 'failed' });
      wx.showToast({ title: res.error || '发起试摆失败，请稍后重试', icon: 'none' });
      return;
    }

    const data = res.data || {};
    const job = data.job || data;
    const origin = app.globalData.apiBase;

    if (typeof data.freeTryonRemaining === 'number') {
      this.setData({ freeTryonRemaining: data.freeTryonRemaining });
    }

    // 命中内容寻址缓存时秒级直接返回结果
    if (job.status === 'completed' && (job.resultUrl || job.compositionUrl)) {
      this._finishTryon(normalizeUrl(job.resultUrl || job.compositionUrl, origin), job.id || '');
      return;
    }

    const jobId = String(job.id || job.jobId || '');
    if (!jobId) {
      this.setData({ tryonBusy: false, tryonStatus: 'failed' });
      wx.showToast({ title: '试摆任务创建异常', icon: 'none' });
      return;
    }

    this.setData({
      tryonJobId: jobId,
      tryonStatus: job.status || 'processing',
      tryonProgress: 25,
      tryonStageText: stageTextForProgress(25),
    });
    this._startPollingTryonJob(jobId);
  },

  _startPollingTryonJob(jobId) {
    this._clearPollTimer();
    this._pollCount = 0;

    const pollOnce = async () => {
      this._pollCount += 1;
      if (this._pollCount > 45) {
        this._clearPollTimer();
        this.setData({ tryonBusy: false, tryonStatus: 'failed' });
        wx.showToast({ title: '生成耗时较长，稍后可从提醒通知查看', icon: 'none' });
        return;
      }

      const res = await app.requestApi({
        path: '/api/t/' + encodeURIComponent(this.data.slug) + '/tryon/jobs/' + encodeURIComponent(jobId),
        method: 'GET',
      });

      if (!res.ok) return;

      const job = (res.data && (res.data.job || res.data)) || {};
      const status = job.status || 'processing';
      const progress =
        typeof job.progress === 'number'
          ? Math.min(98, Math.max(this.data.tryonProgress, job.progress))
          : Math.min(92, this.data.tryonProgress + 12);

      if (status === 'completed' && (job.resultUrl || job.compositionUrl)) {
        this._clearPollTimer();
        const url = normalizeUrl(job.resultUrl || job.compositionUrl, app.globalData.apiBase);
        this._finishTryon(url, jobId);
        return;
      }

      if (status === 'failed') {
        this._clearPollTimer();
        this.setData({ tryonBusy: false, tryonStatus: 'failed' });
        wx.showToast({ title: job.error || '试摆生成失败，未扣除额度', icon: 'none' });
        return;
      }

      this.setData({
        tryonStatus: status,
        tryonProgress: progress,
        tryonStageText: stageTextForProgress(progress),
      });
    };

    this._pollTimer = setInterval(pollOnce, 2000);
  },

  _clearPollTimer() {
    if (this._pollTimer) {
      clearInterval(this._pollTimer);
      this._pollTimer = null;
    }
  },

  _finishTryon(resultUrl, jobId) {
    const currentProduct = this.data.products.find((p) => p.id === this.data.selectedProductId);
    const productName = currentProduct ? currentProduct.name : '心仪家具';

    this.setData({
      tryonBusy: false,
      tryonStatus: 'completed',
      tryonProgress: 100,
      tryonStageText: '试摆完成',
      tryonResultUrl: resultUrl,
      sharePayload: {
        title: '看看「' + this.data.brand.name + '」的' + productName + '摆在我家客厅合适吗？',
        imageUrl: resultUrl,
        productId: this.data.selectedProductId,
        jobId: String(jobId || ''),
      },
    });
    wx.showToast({ title: '试摆效果图已生成', icon: 'success' });
  },

  /**
   * 异步试摆完成订阅消息召回（wx.requestSubscribeMessage）
   */
  onRequestSubscribe() {
    const templateId = this.data.subscribeTemplateId;
    if (!templateId || templateId.indexOf('REPLACE_WITH_') === 0) {
      wx.showToast({ title: '暂未配置微信订阅消息模板 ID', icon: 'none' });
      return;
    }

    wx.requestSubscribeMessage({
      tmplIds: [templateId],
      success: async (res) => {
        if (res && res[templateId] === 'accept') {
          this.setData({ subscribedTryon: true });
          await app.requestApi({
            path: '/api/t/' + encodeURIComponent(this.data.slug) + '/miniapp/subscribe',
            method: 'POST',
            data: {
              templateId,
              jobId: this.data.tryonJobId,
              scene: 'tryon_complete',
            },
          });
          wx.showToast({ title: '已开启完成通知', icon: 'success' });
        } else {
          wx.showToast({ title: '您已取消消息提醒', icon: 'none' });
        }
      },
      fail: () => {
        wx.showToast({ title: '订阅消息调用失败', icon: 'none' });
      },
    });
  },

  // ==================== 延迟微信手机号授权（省 70% 验证费） ====================

  onOpenConversionAction(e) {
    const trigger = (e.currentTarget && e.currentTarget.dataset && e.currentTarget.dataset.trigger) || 'store_booking';
    if (this.data.phoneVerified) {
      this._executeConversionIntent(trigger);
      return;
    }
    this._openPhoneGate(trigger);
  },

  _openPhoneGate(trigger) {
    const copy = PHONE_GATE_COPY[trigger] || PHONE_GATE_COPY.store_booking;
    this._pendingIntent = trigger;
    this.setData({
      phoneModalVisible: true,
      phoneModalTrigger: trigger,
      phoneModalTitle: copy.title,
      phoneModalDesc: copy.desc,
    });
  },

  onClosePhoneModal() {
    this.setData({ phoneModalVisible: false });
  },

  onStopPropagation() {
    // 阻止点击底部抽屉内部时穿透关闭遮罩
  },

  async onGetPhoneNumber(e) {
    const detail = (e && e.detail) || {};
    if (!detail.code) {
      this.setData({ phoneModalVisible: false });
      wx.showToast({ title: '您已取消手机号授权，可继续免费浏览', icon: 'none' });
      return;
    }

    const { slug, phoneModalTrigger, selectedProductId, roomId } = this.data;
    this.setData({ phoneAuthorizing: true });

    const res = await app.requestApi({
      path: '/api/t/' + encodeURIComponent(slug) + '/auth/wechat-phone',
      method: 'POST',
      data: {
        code: detail.code,
        intent: phoneModalTrigger || this._pendingIntent || 'store_booking',
        productId: selectedProductId,
        roomId,
      },
    });

    this.setData({ phoneAuthorizing: false });

    if (!res.ok) {
      wx.showToast({ title: res.error || '手机号验证失败，请稍后重试', icon: 'none' });
      return;
    }

    const data = res.data || {};
    const masked = data.phoneMasked || '已认证';
    app.globalData.phoneVerified = true;
    app.globalData.userPhoneMasked = masked;

    const patch = {
      phoneVerified: true,
      userPhoneMasked: masked,
      phoneModalVisible: false,
    };
    if (typeof data.freeTryonRemaining === 'number') {
      patch.freeTryonRemaining = data.freeTryonRemaining;
    }
    this.setData(patch);

    const intent = this._pendingIntent || phoneModalTrigger;
    this._pendingIntent = '';
    this._executeConversionIntent(intent);
  },

  async _executeConversionIntent(intent) {
    if (intent === 'tryon_quota') {
      wx.showToast({ title: '已解锁高清试摆额度', icon: 'success' });
      this.onStartTryon();
      return;
    }

    const currentProduct = this.data.products.find((p) => p.id === this.data.selectedProductId);
    const productName = currentProduct ? currentProduct.name : '';
    const isSwatch = intent === 'swatch_sample';

    const res = await app.requestApi({
      path: '/api/t/' + encodeURIComponent(this.data.slug) + '/leads',
      method: 'POST',
      data: {
        type: isSwatch ? 'swatch_sample' : 'store_booking',
        productId: this.data.selectedProductId,
        productName,
        roomId: this.data.roomId,
        tryonResultUrl: this.data.tryonResultUrl,
        avatar: this.data.avatar,
        channel: 'miniapp',
        note: isSwatch ? '小程序申领材质实物小样' : '小程序预约到店/视频看实物',
      },
    });

    if (!res.ok) {
      wx.showToast({ title: res.error || '提交失败，请直接拨打门店电话', icon: 'none' });
      return;
    }

    wx.showModal({
      title: isSwatch ? '小样申领已登记' : '预约信息已发给门店',
      content: isSwatch
        ? '「' + this.data.brand.name + '」已收到您的皮布/木色小样申领，导购将尽快与您核对收件地址。'
        : '「' + this.data.brand.name + '」已收到您的预约与试摆效果，到店或视频连线时将直接为您展示对应实物。',
      showCancel: false,
      confirmText: '知道了',
    });
  },

  // ==================== 严格锁店原生转发（绝不带跨店/竞品参数） ====================

  _buildLockedShareQuery() {
    const parts = ['slug=' + encodeURIComponent(this.data.slug)];
    if (this.data.avatar) {
      parts.push('avatar=' + encodeURIComponent(this.data.avatar));
    }
    if (this.data.mode === 'native') {
      parts.push('mode=native');
    }
    if (this.data.sharePayload.productId) {
      parts.push('productId=' + encodeURIComponent(this.data.sharePayload.productId));
    }
    return parts.join('&');
  },

  onShareAppMessage() {
    const share = this.data.sharePayload || {};
    const title =
      share.title ||
      '来「' + this.data.brand.name + '」云展厅，拍客厅照 5 秒看家具摆在家里的真实效果';
    const imageUrl = share.imageUrl || this.data.tryonResultUrl || this.data.brand.avatarImage || '';
    const path = '/pages/store/store?' + this._buildLockedShareQuery();

    return {
      title,
      path,
      imageUrl: imageUrl || undefined,
    };
  },

  onShareTimeline() {
    const share = this.data.sharePayload || {};
    return {
      title: share.title || this.data.brand.name + ' · AI 实景试摆云展厅',
      query: this._buildLockedShareQuery(),
      imageUrl: share.imageUrl || this.data.tryonResultUrl || undefined,
    };
  },
});
