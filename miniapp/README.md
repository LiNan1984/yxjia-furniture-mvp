# 家具 AI 导购多租户平台 — Phase 2「一码多店」微信小程序工程

本目录为平台 **Phase 2 单主体「一码多店」微信小程序** 完整工程骨架，兼顾 **0 备案极速入驻**、**100% 私域防截流**、**iOS 原生录音与拍照兼容** 以及 **延迟微信手机号授权省费机制**。

---

## 一、核心设计原则（私域防截流 + 双模式承载）

1. **一码锁死单店（绝无跨厂切换入口）**：
   - 每个厂家/门店在后台生成的太阳码均携带参数 `scene=t_{slug}`（支持多岗角色码 `scene=t_{slug}~{avatar}`，例如 `t_yinxing`、`t_foshan_sofa~dealer`）；
   - 未带参数打开时默认降级为示范样板店 `yinxing`；
   - 页面、顶栏、底部动作栏及 `onShareAppMessage` / `onShareTimeline` **全程严禁出现“逛其他厂/切换门店”入口**，转发到家庭群的卡片强制锁定当前 `slug`，彻底打消家具厂担心截流的顾虑。

2. **双模式协同**：
   - **默认 `<web-view>` 模式（`mode=webview`）**：直接嵌入 `https://your-domain/s/{slug}?channel=miniapp&avatar={avatar}`，复用 Web 端全部动态品牌色、AI 导购流式卡片与热更新迭代能力；通过 `wx.miniProgram.postMessage` 将试摆海报/标题同步回小程序原生转发卡片。
   - **原生能力壳模式（`mode=native`）**：
     - `wx.getRecorderManager()` 原生 16kHz 单声道 MP3 录音直传 `/api/t/:slug/voice/ask`，根治 iOS 微信 H5 录音中断与权限兼容顽疾；
     - `wx.chooseMedia` 原生调用高清相机/相册拍客厅照直传 `/api/t/:slug/rooms`；
     - **延迟微信手机号授权**：`<button open-type="getPhoneNumber">` 绝不在进店首屏弹出，仅在「突破免费试摆额度」「申领皮布/木色小样」「预约到店/视频看厂」3 类高意向转化节点弹出，相比入场即弹窗可节省约 **70%** 微信手机号验证费（¥0.03/次）；
     - `wx.requestSubscribeMessage` 订阅消息召回：顾客发起异步试摆后切出微信，Worker 完成后通过服务通知直达原客厅结果卡。

3. **H5 → 小程序 `postMessage` 协议**：
   ```js
   // 在 /s/:slug 页面中（微信环境引入 jweixin-1.6.0.js 后）调用：
   wx.miniProgram.postMessage({
     data: {
       type: 'share_poster',
       title: '看看这款真皮沙发摆在我家客厅合适吗？',
       imageUrl: 'https://your-domain/public-media/.../poster.jpg',
       productId: 'prod_001',
       jobId: 'job_123456',
     },
   });
   ```

---

## 二、微信开发者工具导入与联调步骤

1. **准备配置**：
   - 打开 `miniapp/project.config.json`，将 `"appid"` 中的 `wx_REPLACE_WITH_PLATFORM_APPID` 替换为平台正式小程序 AppID（本地联调也可暂用微信开发者工具测试号）；
   - 打开 `miniapp/app.js`，将 `DEFAULT_ORIGIN` 改为您的线上 HTTPS 域名（如 `https://furniture-ai.example.com`），并将 `subscribeTemplateIds.tryonComplete` 替换为微信公众平台申请通过的订阅消息模板 ID。
2. **导入项目**：
   - 打开微信开发者工具 → **导入项目** → 项目目录选择本仓库下的 `miniapp/` 文件夹。
3. **本地/内网联调域名覆盖（仅限开发版与体验版）**：
   - 在开发者工具 Console 中执行以下代码可临时指向本地后端（正式发布版 `envVersion === 'release'` 会自动忽略该覆盖，强制走生产 HTTPS）：
     ```js
     wx.setStorageSync('fai_miniapp_dev_origin', 'http://127.0.0.1:3000');
     ```
   - 同时在开发者工具右上角 **详情 → 本地设置** 勾选「不校验合法域名、web-view（业务域名）、TLS 版本以及 HTTPS 证书」。
4. **使用预置编译模式测试一码多店**：
   - `project.config.json` 已内置 4 个编译条件（银杏太阳码 WebView、银杏原生语音拍照壳、佛山示范厂锁店、多岗招商角色码），直接在工具栏下拉切换即可验证单店隔离与转发锁店逻辑。

---

## 三、微信公众平台（mp.weixin.qq.com）上线配置清单

| 配置项 | 后台位置 | 必填内容 / 说明 |
|---|---|---|
| **ICP 小程序备案** | 设置 → 小程序备案 | 单主体平台统一备案一次，所有入驻家具厂无需重复备案 |
| **request 合法域名** | 开发管理 → 开发设置 → 服务器域名 | `https://furniture-ai.example.com` |
| **uploadFile 合法域名** | 开发管理 → 开发设置 → 服务器域名 | `https://furniture-ai.example.com`（用于原生语音与客厅照直传） |
| **downloadFile 合法域名** | 开发管理 → 开发设置 → 服务器域名 | `https://furniture-ai.example.com` 及公开 CDN 域名（如 `https://cdn.furniture-ai.example.com`） |
| **socket 合法域名** | 开发管理 → 开发设置 → 服务器域名 | `wss://furniture-ai.example.com`（若后续在原生壳接入实时语音） |
| **业务域名（web-view）** | 开发管理 → 开发设置 → 业务域名 | 下载微信校验文件 `MP_verify_xxxx.txt` 挂载到 Nginx 根目录后绑定 `https://furniture-ai.example.com`（**注意：个人主体不支持 web-view，需企业主体认证小程序**） |
| **手机号快速验证组件** | 付费管理 → 手机号快速验证 | 预充额度（¥0.03/次）；后端接口 `POST /api/t/:slug/auth/wechat-phone` 用 `code` 换取手机号并落库 |
| **订阅消息模板** | 功能 → 订阅消息 | 选用「方案生成完成通知 / 服务进度提醒」类目模板，回填模板 ID 至 `app.js` 或租户 `bootstrap` 下发 |
| **用户隐私保护指引** | 设置 → 服务内容声明 → 用户隐私保护指引 | 必须声明并审核通过：① **麦克风**（语音问导购）、② **相机/相册**（拍客厅照试摆）、③ **手机号**（解锁试摆额度/寄小样/约到店） |

---

## 四、Phase 3 扩展：微信开放平台「第三方平台代开发」独立小程序

针对年费 **¥16,800–24,000/年** 的品牌旗舰版大型家具厂（要求小程序主体、名称、Logo 100% 归属本厂独立 AppID），本工程已为 Phase 3 第三方平台代开发做好无痛演进准备：

1. **代码模板库统一维护**：
   - 将本 `miniapp/` 工程上传至微信开放平台第三方平台「草稿箱 → 模板库」，全平台数百家品牌旗舰店共用同一套版本代码，修复 Bug 与升级能力可批量推送发版。
2. **`ext.json` 租户编译期注入**：
   - 调用微信接口 `POST /wxa/commit` 为某大厂提审代码时，通过 `ext_json` 注入该厂唯一标识与专属配置：
     ```json
     {
       "extEnable": true,
       "extAppid": "wx_FACTORY_OWN_APPID",
       "ext": {
         "lockedSlug": "foshan_milano_sofa",
         "apiBase": "https://milano.furniture-ai.example.com",
         "subscribeTemplateIds": {
           "tryonComplete": "FACTORY_OWN_TEMPLATE_ID"
         }
       }
     }
     ```
   - 在 `app.js` 的 `onLaunch` 中通过 `wx.getExtConfigSync()` 优先读取 `ext.lockedSlug` 与 `ext.apiBase` 即可无缝切换为单厂永久锁定独立小程序，无需维护多份源码分支。
3. **复用企业认证与独立支付**：
   - 独立小程序可直接绑定厂家自有微信商户号收小样邮费或定金，并支持独立子域名（配合 `deploy/nginx-multi-tenant.conf` 泛域名路由 `*.furniture-ai.example.com`）。
