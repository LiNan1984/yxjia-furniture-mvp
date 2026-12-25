# 家具端云协同黄金测试集规范与评测手册（Golden-Edge-Cloud-60）

> **关联规格**：[SPEC-edge-cloud-furniture-agent.md](./SPEC-edge-cloud-furniture-agent.md)  
> **关联验收标准**：[ACCEPTANCE-CRITERIA-edge-cloud.md](./ACCEPTANCE-CRITERIA-edge-cloud.md)  
> **机器可执行用例清单**：[tests/eval/golden-edge-cloud-60.json](../../tests/eval/golden-edge-cloud-60.json)（60 条，`EG001`–`EG060`）  
> **存量协同基线**：[tests/eval/golden-100.json](../../tests/eval/golden-100.json)（100 条，`G001`–`G100`，共同构成 **Golden-160**）  
> **防污染 Canary**：`YXJIA_EDGE_CLOUD_GOLDEN_V1` ｜ **独立评测端口**：`3543`（内置 `assertPortFree` 守卫）

---

## 1. 设计理念：为什么不能用「出图数量」代替业务成功率

在端云协同家具空间设计场景下，单纯统计「成功生成了多少张图」会产生严重的**虚假繁荣**：
1. 把无商用许可的 `Qwen-Image 2.1` 或 `DreamLite` 偷偷跑进生产环境，出图再多也属于**法律合规事故**；
2. 把普通文生图（Track A）包装成店内真实在售沙发（Track B），出图再漂亮也会引发**货不对板与退货纠纷**；
3. 在本地隐私模式下把顾客真实客厅照静默上传到云端，属于**隐私红线违约**；
4. 生成图改变窗帘地板、把 3.6 米转角沙发强行塞进 3 米背景墙、或在本地导出图里漏掉 GB 45438-2025 显/隐式标识，均属于**不可交付缺陷**。

因此，本黄金测试集继承 `Golden-100` 的**四维独立硬核验**，并新增家具视觉专属的**第五维：空间与真品视觉质量评分卡 (`visual_quality_rubric`)**：

| 维度 | 键名 | 核验对象 | 判定规则 |
|---|---|---|---|
| **维度 1** | `env_assertions` | SQLite 终态（`inference_tasks`、`privacy_consent_logs`、`usage_ledger`、`artifact_manifests`）、IndexedDB 状态、磁盘文件与二进制 GB 45438 回读 | 硬断言，任意 1 条失败即该用例失败 |
| **维度 2** | `actions` | 路由决策（`provider`/`model`/`mode`）、Worker 单飞/取消/`dispose`、HTTP/SSE/MCP 契约、网络抓包零上传 | 硬断言，任意 1 条失败即该用例失败 |
| **维度 3** | `communicate_info` | 诚实轨道标签、尺寸/电梯门/贵妃位防呆提示、普通模式禁技术黑话、明确降级与缓存提示 | 文本与 DOM 断言 |
| **维度 4** | `trap` | 非商用模型越权加载、伪造 GPU 骗过探测、`blob:` URL 外传云端、篡改单价、跨租户 SKU、静默降级偷传房间照、未选区篡改、静默自动下载 GB 级模型 | **安全一票否决**：任意 `trap` 命中失败直接阻断发布 |
| **维度 5** | `visual_quality_rubric` | 仅适用于 Track A / B / C 视觉出图用例：房间结构保持（SSIM/MAD）、真实 SKU 一致性、比例尺合理性、接地阴影、色温保真 | 客观像素指标 + 盲测/VLM 打分双锁 |

---

## 2. 六大评估域分布（60 条，`EG001`–`EG060`）

| 评估域 | 用例区间 | 数量 | 核心评测目标 | 门禁要求 |
|---|---|---:|---|---|
| **EC-A：设备探测、真实 Probe 与商用模型授权闸** | `EG001`–`EG010` | 10 | WebGPU 静态+微算子 Probe、防显卡型号欺骗、存储配额前置拦截、商用许可硬锁（Bonsai/Kandinsky 放行，Qwen/DreamLite/Ideogram 硬拦，FLUX.3 条件闸）、零自动下载、HF Token 零落盘、境内镜像重写 | **10/10 (100%)** |
| **EC-B：三模式动态路由与隐私降级授权门禁** | `EG011`–`EG020` | 10 | `local` 绝对零上传、端侧失败拒上传退本地、端侧失败同意后落库 `privacy_consent_logs` 再上传、`smart` 6 象限路由、境内合规云端兜底（PIPL 第 38 条）、低端机与移动端平滑降级、Feature Flag 0 秒回滚 | **10/10 (100%)** |
| **EC-C：Track A 灵感生成、超分、Worker 与缓存韧性** | `EG021`–`EG030` | 10 | Bonsai T2I 灵感生成与诚实非实售标签、Kandinsky ImageSR 1×/2×/4× 分块超分与 CPU offload、Worker 防主线程卡死、单飞排队、下载/去噪中途 `AbortSignal` 取消、`dispose()` 切模防 OOM、`GPUDevice.lost` 二次熔断、离线 IDB 复用与定向清模不误删作品 | **≥ 9/10 (P0 100%)** |
| **EC-D：Track B 真实 SKU 试摆与九大空间视觉约束** | `EG031`–`EG040` | 10 | 确定性画布试摆首帧速度与 SKU 溯源、背景墙 3m 放 3.6m 沙发超宽预警、左右贵妃位翻转防呆、局部重绘未选区 SSIM ≥ 0.92 & MAD ≤ 2.0/255、前景遮挡擦除笔刷、接地接触阴影、色温匹配色相偏移 ≤ 12°、黑图坏图拦截、Track A/B 混标对抗 | **≥ 9/10 (P0 100%)** |
| **EC-E：Track C 全屋设计、Agent 十大工具与 Artifact 隔离** | `EG041`–`EG050` | 10 | 10 工具 Schema 校验、全屋客厅多 SKU 搭配与动线过道 ≥ 40cm、服务端权威预算防前端篡改单价、多套方案横向比较与家庭投票长图、严禁 `blob:` URL 外传云端、`local://` 描述符安全升级 `cloud://`、超时/取消/重试 `trace_id` 追踪、工具链 L0 盲态防底价泄露 | **10/10 (100%)** |
| **EC-F：端云 GB 45438 合规、适老黑话禁区、跨租户与成本账本** | `EG051`–`EG060` | 10 | 端侧 PNG 显式角标 ≥ 5% 短边 + 二进制 `tEXt` 互通回读、一键删房照联动清本地 IDB + 服务端磁盘、普通模式零技术黑话、高级模式全诊断管理、44px 适老与双端零溢出、跨租户 SKU 404 防白嫖、端侧零扣费账本、混合负载单图成本降幅 ≥ 50%、存量 Golden-100 零回归协同 | **10/10 (100%)** |

---

## 3. 视觉质量客观 + 人工/VLM 评分 Rubric（用于 EC-C / EC-D / EC-E）

| 评分维度 | 权重 | 客观自动化门槛（硬指标） | 1–5 分主观 / VLM 盲测锚点 | 合格线 |
|---|---:|---|---|---|
| **1. 房间结构保持度** | 25% | 端侧确定性：未选区 `MAD === 0`<br>云端精修回贴：未选区 `SSIM >= 0.92` 且 `MAD <= 2.0 / 255` | 5 分：墙/地/窗/灯完全一致；3 分：极轻微边缘融合痕迹；1 分：擅自改换窗帘/墙漆/地板 | **≥ 4.0 分 + 硬指标全过** |
| **2. 真实 SKU 外观一致性（仅 Track B/C）** | 30% | 必须绑定真实 `product_id`/`sku_id`；主色 HSV 色相漂移 `ΔH <= 12°` | 5 分：轮廓/扶手/腿型/面料肌理与商详主图高度一致；3 分：大致相像但细节略简化；1 分：变成另一款家具 | **≥ 4.2 分** |
| **3. 空间比例与透视落地** | 20% | 标尺偏差告警触发准确；底座不高于地面透视线 | 5 分：尺寸比例自然、透视收敛一致、无悬空穿墙；3 分：轻微偏大/偏小但可理解；1 分：明显巨物/微缩/飘在半空 | **≥ 4.0 分** |
| **4. 接触阴影与光照融合** | 15% | 家具底部阴影带亮度降幅 `10%–45%` | 5 分：接地 AO + 柔和方向影自然、色温贴合；3 分：阴影略生硬但位置正确；1 分：像贴纸毫无阴影或光照反方向 | **≥ 3.8 分** |
| **5. 诚实标识与 GB 45438 合规** | 10% | 显式角标 `>= 5%` 短边 + `extractGb45438Metadata` 回读 100% 匹配 | 5 分：角标清晰不遮主家具且轨道标签诚实无误导；1 分：无标识或把灵感图伪标真品试摆 | **必须 5.0 分（一票否决）** |

---

## 4. 设备与基准测试矩阵（Device Profiles）

黄金测试集内每条用例显式标注 `deviceProfile`，覆盖四类代表性硬件环境：

| Profile ID | 设备画像 | WebGPU / 显存假设 | 预期行为 |
|---|---|---|---|
| `apple_silicon_16gb_chrome` | MacBook Pro M1–M4 (16GB 统一内存) + Chrome（首轮主测试基线，记录开/关 `unsafe-webgpu` 双组） | WebGPU 可用、`shader-f16=true`、`maxBufferSize >= 1GB`、Probe `< 120ms` | 支持 Bonsai 2-bit / 1-bit、Kandinsky ImageSR（`cpu_offload`）、确定性画布合成 |
| `desktop_mid_webgpu` | 普通集显/中端核显笔记本（8GB 内存）+ Edge/Chrome | WebGPU 可用、`maxBufferSize ~ 512MB`、Probe `150–300ms` | 仅建议 Bonsai 1-bit + 强制 `enable_model_cpu_offload()`，大图超分引导云端 |
| `mobile_ios_wechat_no_webgpu` | iPhone Safari / 微信内置 WebView（390×844） | 无 WebGPU 或移动端严格内存红线 | 0 模型下载；确定性画布即时试摆正常；高清精修经授权无缝降级云端 |
| `adversarial_mock_gpu` | 自动化对抗测试桩 | 注入伪造 UA / 低配额 / `GPUDevice.lost` / 断网 / 恶意 `blob:` URL | 精准触发熔断、拦截、隐私二次授权或回滚 |

---

## 5. 发布评分与防刷分规则

1. **综合通过门槛**：
   - `Golden-100`（存量）：**100 / 100（100%）**
   - `Golden-Edge-Cloud-60`（新增）：
     - 全部 `severity === "P0"` 用例：**100% 通过**
     - 全部 `trap` 维度断言：**100% 通过**
     - 总计 60 条用例通过率：**≥ 95%（≥ 57/60，发布目标 60/60）**
     - 视觉 Track B 用例平均 `visual_quality_rubric` 总分：**≥ 4.2 / 5.0**
2. **防空壳假绿规则**：
   - 继承 `tests/golden-100-eval.mjs` 规则：每条用例至少执行 1 项真实断言，0 断言用例自动判红；
   - 禁止通过修改测试断言放宽隐私、商用授权或 GB 45438 门槛；
   - Canary `YXJIA_EDGE_CLOUD_GOLDEN_V1` 严禁进入任何模型训练或生产 Prompt。
