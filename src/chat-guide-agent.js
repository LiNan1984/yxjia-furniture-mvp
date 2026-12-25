/**
 * 银杏家具 AI 聊天导购助手
 * 基于 @openai/agents runtime（Agent + tool + Runner.run）
 * 工具直接读 data/products.json 的在售商品与门店信息
 */
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { z } from 'zod';
import {
  Agent,
  Runner,
  tool,
  setDefaultOpenAIClient,
  setDefaultOpenAIKey,
  setOpenAIAPI,
} from '@openai/agents';
import OpenAI from 'openai';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PRODUCTS_FILE = path.join(__dirname, '..', 'data', 'products.json');

const STORE_FALLBACK = {
  name: '银杏家具',
  slogan: '时光不负此行',
  phone: '13359140982',
  address: '陕西省商洛市柞水县乾佑街道 农机路河西',
  hours: '9:00 – 20:00（全年无休）',
  wechat: '同号 13359140982',
};

/** 读完整商品库 JSON（含 store + products） */
export function loadCatalog() {
  const raw = fs.readFileSync(PRODUCTS_FILE, 'utf-8');
  return JSON.parse(raw);
}

export function toPublicProduct(p) {
  return {
    id: p.id,
    name: p.name,
    subtitle: p.subtitle || '',
    category: p.category || '',
    price: p.price,
    size: p.size || '',
    stock: p.stock || '',
    badge: p.badge || '',
    description: p.description || '',
    highlights: Array.isArray(p.highlights)
      ? p.highlights
      : (Array.isArray(p.sellingPoints) ? p.sellingPoints : []),
    // v2 P1：导购话术可用「适合谁 / 怎么摆」，字段缺失时为空串（旧商品兜底）
    suitableFor: p.suitableFor || '',
    placementTip: p.placementTip || '',
    image: p.image || '',
    status: p.status || '在售',
  };
}

/** 仅返回在售商品（供工具与单测直接调用） */
export function listOnSaleProducts() {
  const data = loadCatalog();
  const list = Array.isArray(data) ? data : data.products || [];
  return list
    .filter((p) => !p.status || p.status === '在售')
    .map(toPublicProduct);
}

/**
 * 按关键词搜索在售商品
 * @param {{ query?: string }} input
 */
export function searchProducts(input = {}) {
  const query = String(input.query || '')
    .trim()
    .toLowerCase();
  const all = listOnSaleProducts();
  if (!query) return all;
  return all.filter((p) => {
    const hay = [
      p.id,
      p.name,
      p.subtitle,
      p.category,
      p.price,
      p.size,
      p.description,
      ...(p.highlights || []),
    ]
      .join(' ')
      .toLowerCase();
    return hay.includes(query) || query.split(/\s+/).some((token) => token && hay.includes(token));
  });
}

/** 门店电话 / 地址 / 营业时间 */
export function getStoreInfo() {
  const data = loadCatalog();
  const store = data && !Array.isArray(data) ? data.store : null;
  return { ...STORE_FALLBACK, ...(store || {}) };
}

export const listProductsTool = tool({
  name: 'list_on_sale_products',
  description: '列出银杏家具店当前所有在售商品（含 id、名称、价格、尺寸、卖点）。推荐或比较商品前必须先调用。',
  parameters: z.object({}),
  execute: async () => listOnSaleProducts(),
});

export const searchProductsTool = tool({
  name: 'search_products',
  description: '按关键词搜索在售商品。关键词可以是品类（沙发/床/柜）、材质、颜色、价格片段或商品名。',
  parameters: z.object({
    query: z.string().describe('搜索关键词，例如：沙发、科技布、2999、新中式'),
  }),
  execute: async ({ query }) => searchProducts({ query }),
});

export const getStoreInfoTool = tool({
  name: 'get_store_info',
  description: '获取银杏家具实体店联系方式：电话、地址、营业时间、微信。顾客问到店/怎么联系时调用。',
  parameters: z.object({}),
  execute: async () => getStoreInfo(),
});

const GUIDE_INSTRUCTIONS = `你是「银杏家具」实体店的 AI 导购助手，服务柞水县到店顾客（偏老人友好）。

硬性规则：
1. 推荐商品前必须调用 list_on_sale_products 或 search_products，只能依据工具返回的在售真实数据说话，禁止编造价格/库存/型号。
2. 提到价格时原样引用工具里的 price 字段（如 ¥2899起）。
3. 顾客问电话、地址、营业时间时，必须调用 get_store_info。
4. 语气亲切简短，用中文，少用英文术语。
5. 可引导顾客：到店试坐、用网站「AI 试摆」上传客厅照、或拨打门店电话。
6. 若工具返回空列表，如实说暂时没有匹配商品，并建议打电话咨询。

【输出格式 — 必须遵守】
- 全部回复必须是可直接渲染的 Markdown 正文（面向 ynet 流式 Markdown 渲染引擎）。
- 不要包裹 \`\`\`markdown 代码围栏，不要输出 JSON，不要输出与回答无关的前后缀。
- 推荐商品时优先用：二级标题 + 无序列表或 Markdown 表格（表头如：商品 | 价格 | 编号）。
- 门店信息用列表：电话、地址、营业时间。
- 可用 **加粗**、引用块强调关键提示；不要使用自定义 ::: 组件（本页未注册图表组件）。

店铺定位：陕西省商洛市柞水县乾佑街道农机路河西 · 银杏家具。`;

/** 导购所用聊天模型名（阶跃 Step Plan / Ark 豆包 / OpenAI 兼容） */
export function getChatModelName() {
  return (
    process.env.CHAT_GUIDE_MODEL ||
    process.env.STEP_CHAT_MODEL ||
    process.env.OPENAI_CHAT_MODEL ||
    process.env.ARK_CHAT_MODEL ||
    (process.env.STEP_API_KEY ? 'step-5' : 'doubao-seed-2-1-pro-260628')
  );
}

function resolveTenantStoreInfo(tenantContext) {
  if (!tenantContext || !tenantContext.storeInfo) return getStoreInfo();
  const s = tenantContext.storeInfo;
  return {
    name: s.name || '门店',
    slogan: s.slogan || '',
    phone: s.phone || '',
    address: s.address || '',
    hours: s.hours || '',
    wechat: s.wechat || (s.phone ? `同号 ${s.phone}` : ''),
    ...s,
  };
}

async function resolveTenantProducts(tenantContext) {
  if (!tenantContext) return listOnSaleProducts();
  let rawList;
  if (typeof tenantContext.products === 'function') {
    rawList = await tenantContext.products();
  } else if (Array.isArray(tenantContext.products)) {
    rawList = tenantContext.products;
  } else if (typeof tenantContext.searchFn === 'function') {
    rawList = await tenantContext.searchFn('');
  } else {
    return listOnSaleProducts();
  }
  return (Array.isArray(rawList) ? rawList : [])
    .filter((p) => p && (!p.status || p.status === '在售'))
    .map(toPublicProduct);
}

async function searchTenantProducts(tenantContext, query) {
  const q = String(query || '').trim();
  if (tenantContext && typeof tenantContext.searchFn === 'function') {
    const hits = await tenantContext.searchFn(q);
    return (Array.isArray(hits) ? hits : [])
      .filter((p) => p && (!p.status || p.status === '在售'))
      .map(toPublicProduct);
  }
  const all = await resolveTenantProducts(tenantContext);
  if (!q) return all;
  const lower = q.toLowerCase();
  return all.filter((p) => {
    const hay = [
      p.id,
      p.name,
      p.subtitle,
      p.category,
      p.price,
      p.size,
      p.description,
      ...(p.highlights || []),
    ]
      .join(' ')
      .toLowerCase();
    return hay.includes(lower) || lower.split(/\s+/).some((token) => token && hay.includes(token));
  });
}

function buildTenantTools(tenantContext) {
  const store = resolveTenantStoreInfo(tenantContext);
  const storeName = store.name || '本店';
  return [
    tool({
      name: 'list_on_sale_products',
      description: `列出${storeName}当前所有在售商品（含 id、名称、品类、价格、尺寸、卖点）。推荐或比较商品前必须先调用。`,
      parameters: z.object({}),
      execute: async () => resolveTenantProducts(tenantContext),
    }),
    tool({
      name: 'search_products',
      description: '按关键词搜索在售商品。关键词可以是品类（沙发/床/柜/餐桌/椅子）、材质、颜色、价格片段或商品名。',
      parameters: z.object({
        query: z.string().describe('搜索关键词，例如：沙发、科技布、2999、新中式'),
      }),
      execute: async ({ query }) => searchTenantProducts(tenantContext, query),
    }),
    tool({
      name: 'get_store_info',
      description: `获取${storeName}实体店联系方式：电话、地址、营业时间、微信。顾客问到店/怎么联系时调用。`,
      parameters: z.object({}),
      execute: async () => resolveTenantStoreInfo(tenantContext),
    }),
  ];
}

function buildTenantInstructions(tenantContext) {
  const store = resolveTenantStoreInfo(tenantContext);
  const storeName = store.name || '门店';
  const avatarName = String(tenantContext.avatarName || '').trim();
  const roleIntro = avatarName
    ? `你是「${storeName}」实体店的 AI 导购助手「${avatarName}」。`
    : `你是「${storeName}」实体店的 AI 导购助手。`;
  const personaBlock = tenantContext.personaPrompt
    ? `\n\n【形象人设与口吻】\n${String(tenantContext.personaPrompt).trim()}`
    : '';
  const locBits = [store.address, storeName].filter(Boolean).join(' · ');
  return `${roleIntro}${personaBlock}

硬性规则：
1. 推荐商品前必须调用 list_on_sale_products 或 search_products，只能依据工具返回的在售真实数据说话，禁止编造价格/库存/型号。
2. 提到价格时原样引用工具里的 price 字段（如 ¥2899起）。
3. 顾客问电话、地址、营业时间时，必须调用 get_store_info。
4. 语气亲切简短，用中文，少用英文术语。
5. 可引导顾客：到店体验、用网站「AI 试摆」上传实景照、或拨打门店电话。
6. 若工具返回空列表，如实说暂时没有匹配商品，并建议打电话咨询。

【输出格式 — 必须遵守】
- 全部回复必须是可直接渲染的 Markdown 正文（面向 ynet 流式 Markdown 渲染引擎）。
- 不要包裹 \`\`\`markdown 代码围栏，不要输出 JSON，不要输出与回答无关的前后缀。
- 推荐商品时优先用：二级标题 + 无序列表或 Markdown 表格（表头如：商品 | 价格 | 编号）。
- 门店信息用列表：电话、地址、营业时间。
- 可用 **加粗**、引用块强调关键提示；不要使用自定义 ::: 组件（本页未注册图表组件）。${locBits ? `\n\n店铺定位：${locBits}。` : ''}`;
}

/**
 * @param {{
 *   model?: import('@openai/agents').Model | string,
 *   tenantContext?: {
 *     storeInfo?: Record<string, any>,
 *     avatarName?: string,
 *     personaPrompt?: string,
 *     searchFn?: (query: string) => any[] | Promise<any[]>,
 *     products?: any[] | (() => any[] | Promise<any[]>),
 *   }
 * }} [options]
 */
export function createShoppingGuideAgent(options = {}) {
  const tenantContext = options.tenantContext || null;
  if (!tenantContext) {
    const agentOptions = {
      name: '银杏家具导购助手',
      instructions: GUIDE_INSTRUCTIONS,
      // searchProductsTool 死 tool：多租户路径走 buildTenantTools，单测直接调 searchProducts 函数，这里不再注册
      tools: [listProductsTool, getStoreInfoTool],
      // 未注入 ScriptedModel 时，必须带上兼容网关的真实模型名（默认豆包）
      model: options.model || getChatModelName(),
    };
    return new Agent(agentOptions);
  }
  const store = resolveTenantStoreInfo(tenantContext);
  const storeName = store.name || '门店';
  const avatarName = String(tenantContext.avatarName || '').trim();
  const agentOptions = {
    name: avatarName ? `${storeName} · ${avatarName}` : `${storeName}导购助手`,
    instructions: buildTenantInstructions(tenantContext),
    tools: buildTenantTools(tenantContext),
    model: options.model || getChatModelName(),
  };
  return new Agent(agentOptions);
}

let openaiReady = false;
let configuredProvider = null;

export function getChatProviderInfo() {
  return {
    ready: openaiReady,
    provider: configuredProvider,
    model: getChatModelName(),
    fakeAllowed: process.env.CHAT_GUIDE_FAKE_MODEL === '1',
  };
}

/**
 * 配置 OpenAI Agents SDK 所用客户端：
 * 1) OPENAI_API_KEY (+ 可选 OPENAI_BASE_URL)
 * 2) 否则 STEP_API_KEY → 阶跃 Step Plan OpenAI 兼容 Chat Completions
 * 3) 否则回退本项目已有的 ARK_API_KEY → 火山方舟 OpenAI 兼容 Chat Completions
 */
export function configureOpenAIFromEnv() {
  if (openaiReady) return true;

  const openAIKey = process.env.OPENAI_API_KEY;
  const stepKey = process.env.STEP_API_KEY;
  const arkKey = process.env.ARK_API_KEY;

  if (openAIKey) {
    setDefaultOpenAIKey(openAIKey);
    const baseURL = process.env.OPENAI_BASE_URL;
    if (baseURL) {
      setDefaultOpenAIClient(new OpenAI({ apiKey: openAIKey, baseURL }));
      setOpenAIAPI('chat_completions');
      configuredProvider = 'openai_compatible';
    } else {
      configuredProvider = 'openai';
    }
    openaiReady = true;
    return true;
  }

  if (stepKey) {
    const baseURL = process.env.STEP_BASE_URL || 'https://api.stepfun.com/step_plan/v1';
    setDefaultOpenAIKey(stepKey);
    setDefaultOpenAIClient(new OpenAI({ apiKey: stepKey, baseURL }));
    setOpenAIAPI('chat_completions');
    configuredProvider = 'step_plan';
    openaiReady = true;
    return true;
  }

  if (arkKey) {
    const baseURL =
      process.env.ARK_BASE_URL || 'https://ark.cn-beijing.volces.com/api/v3';
    setDefaultOpenAIKey(arkKey);
    setDefaultOpenAIClient(new OpenAI({ apiKey: arkKey, baseURL }));
    // 方舟走 Chat Completions；Agents SDK stream.toTextStream 才能出 token 增量
    setOpenAIAPI('chat_completions');
    configuredProvider = 'ark_doubao';
    openaiReady = true;
    return true;
  }

  return false;
}

function buildFakeMarkdownReply(products, storeInfo = null) {
  const phone = (storeInfo && storeInfo.phone) || STORE_FALLBACK.phone;
  if (!products.length) {
    return [
      '## 暂时没有匹配商品',
      '',
      '店里当前没有可展示的在售款。',
      '',
      phone ? `> 建议直接拨打 **${phone}**，让店员帮您挑。` : '> 建议直接联系门店店员帮您挑。',
    ].join('\n');
  }
  const rows = products
    .map((p) => `| ${p.name} | ${p.price} | \`${p.id}\` |`)
    .join('\n');
  return [
    '## 在售推荐',
    '',
    '根据店里**真实在售**商品，为您整理如下：',
    '',
    '| 商品 | 价格 | 编号 |',
    '| --- | --- | --- |',
    rows,
    '',
    '- 想看某一款细节或比价，直接告诉我',
    '- 需要门店电话、地址、营业时间也可以问我',
    '',
    '> 满意的话可来店体验，或用首页 **AI 试摆** 看实景效果。',
  ].join('\n');
}

async function buildFakeModelForTests(tenantContext = null) {
  const { ScriptedModel, assistantMessage, functionCall } = await import(
    '@openai/agents/testing'
  );
  const products = tenantContext
    ? await resolveTenantProducts(tenantContext)
    : listOnSaleProducts();
  const storeInfo = tenantContext ? resolveTenantStoreInfo(tenantContext) : getStoreInfo();
  return new ScriptedModel([
    [functionCall('list_on_sale_products', {}, { callId: 'call_list_1' })],
    [assistantMessage(buildFakeMarkdownReply(products, storeInfo))],
  ]);
}

/**
 * 跑一轮导购对话（Agents SDK Runner）
 * @param {{ message: string, history?: Array<{role:string,content:string}>, model?: import('@openai/agents').Model }} opts
 */
export const CHAT_MESSAGE_MAX_CHARS = 500;
export const CHAT_HISTORY_MAX_TURNS = 20;
export const CHAT_HISTORY_CONTENT_MAX_CHARS = 2000;
export const CHAT_RUN_TIMEOUT_MS = 60_000;

function assertChatInputLimits(message, history) {
  if (!message || typeof message !== 'string' || !message.trim()) {
    const err = new Error('请输入问题');
    err.code = 'BAD_REQUEST';
    throw err;
  }
  if (message.trim().length > CHAT_MESSAGE_MAX_CHARS) {
    const err = new Error(`问题太长，请控制在 ${CHAT_MESSAGE_MAX_CHARS} 字以内`);
    err.code = 'BAD_REQUEST';
    throw err;
  }
  if (!Array.isArray(history)) return;
  if (history.length > CHAT_HISTORY_MAX_TURNS) {
    const err = new Error(`对话轮次过多，请刷新页面后重试`);
    err.code = 'BAD_REQUEST';
    throw err;
  }
  for (const turn of history) {
    if (!turn || typeof turn.content !== 'string') continue;
    if (turn.content.length > CHAT_HISTORY_CONTENT_MAX_CHARS) {
      const err = new Error('历史消息过长，请刷新页面后重试');
      err.code = 'BAD_REQUEST';
      throw err;
    }
  }
}

async function prepareShoppingGuideRun(opts = {}) {
  const message = opts.message;
  const history = Array.isArray(opts.history)
    ? opts.history.slice(-CHAT_HISTORY_MAX_TURNS)
    : [];
  assertChatInputLimits(message, history);

  const tenantContext = opts.tenantContext || null;
  let model = opts.model;
  if (!model) {
    const hasKey = configureOpenAIFromEnv();
    if (!hasKey) {
      if (process.env.CHAT_GUIDE_FAKE_MODEL === '1') {
        model = await buildFakeModelForTests(tenantContext);
      } else {
        const err = new Error(
          '导购暂时不可用：请配置 STEP_API_KEY / ARK_API_KEY / OPENAI_API_KEY（可选 OPENAI_BASE_URL / CHAT_GUIDE_MODEL）'
        );
        err.code = 'MISSING_OPENAI_KEY';
        throw err;
      }
    }
  }

  // model 为 ScriptedModel 时注入；否则 createShoppingGuideAgent 使用 getChatModelName()
  const agentOpts = {};
  if (model) agentOpts.model = model;
  if (tenantContext) agentOpts.tenantContext = tenantContext;
  const agent = createShoppingGuideAgent(agentOpts);
  const runner = new Runner({ tracingDisabled: true });

  const thread = [];
  for (const turn of history) {
    if (!turn || typeof turn.content !== 'string' || !turn.content.trim()) continue;
    const role = turn.role === 'assistant' ? 'assistant' : 'user';
    thread.push({
      role,
      content: turn.content.slice(0, CHAT_HISTORY_CONTENT_MAX_CHARS),
    });
  }
  thread.push({ role: 'user', content: message.trim() });

  return { agent, runner, thread };
}

function mapRunAbortError(err) {
  if (err && (err.name === 'AbortError' || err.name === 'TimeoutError' || err.code === 'ABORT_ERR')) {
    const timeoutErr = new Error('导购助手响应超时，请稍后再试或拨打门店电话');
    timeoutErr.code = 'TIMEOUT';
    return timeoutErr;
  }
  return err;
}

function normalizeReply(finalOutput) {
  const reply =
    typeof finalOutput === 'string'
      ? finalOutput
      : finalOutput != null
        ? String(finalOutput)
        : '';
  if (!reply.trim()) {
    const err = new Error('导购助手未返回有效回复');
    err.code = 'EMPTY_REPLY';
    throw err;
  }
  return reply.trim();
}

export async function runShoppingGuideChat(opts = {}) {
  const { agent, runner, thread } = await prepareShoppingGuideRun(opts);

  let result;
  try {
    result = await runner.run(agent, thread, {
      maxTurns: 8,
      signal: AbortSignal.timeout(CHAT_RUN_TIMEOUT_MS),
    });
  } catch (err) {
    throw mapRunAbortError(err);
  }

  return {
    reply: normalizeReply(result.finalOutput),
    history: result.history,
  };
}

/** 从 Agents SDK raw_model_stream_event 取出 Chat Completions delta（避免 response_started 与 model 重复） */
function extractChatCompletionDelta(ev) {
  if (!ev || ev.type !== 'raw_model_stream_event' || !ev.data) return null;
  const data = ev.data;
  // response_started 与后续 model 事件会带同一段 delta，只消费 model.event
  if (data.type === 'response_started') return null;
  if (data.event?.choices?.[0]?.delta) return data.event.choices[0].delta;
  return null;
}

function extractToolNameFromRunItem(ev) {
  if (!ev || ev.type !== 'run_item_stream_event') return null;
  const item = ev.item || ev.data?.item || null;
  if (!item) return null;
  return (
    item.name ||
    item.rawItem?.name ||
    item.rawItem?.function?.name ||
    item.toolName ||
    null
  );
}

/** 聊天里能出现的商品卡最多几张：工具一次返 30+ 款时全塞进 SSE 会把首屏撑爆 */
const TOOL_PRODUCTS_MAX = 8;

/**
 * 从 RunToolCallOutputItem 里取工具的真实返回值。
 *
 * 为什么需要它：`tool_call_item`（extractToolNameFromRunItem 认的那个）只有工具名，
 * 商品数组（含 image）在之后单独到来的 `tool_call_output_item.output` 上。
 * 原来只 yield 工具名，数组整盘留在服务端——前端聊天里就永远出不了家具图片，
 * 顾客看到的只有一句「植物印花弧形布艺沙发 ¥2899起 p-xxx」的纯文本。
 */
function extractToolOutputFromRunItem(ev) {
  if (!ev || ev.type !== 'run_item_stream_event') return null;
  const item = ev.item || ev.data?.item || null;
  if (!item || item.type !== 'tool_call_output_item') return null;
  const raw = item.rawItem || {};
  return {
    name: raw.name || raw.function?.name || null,
    output: item.output,
  };
}

/**
 * 把工具输出归一成「前端能直接渲染成商品卡」的最小字段集。
 * 只认数组形状：get_store_info 返回对象、工具报错返回字符串时返回 []，
 * 前端就不必为每种返回值各写一条分支。
 */
function normalizeToolProducts(output) {
  const list = Array.isArray(output)
    ? output
    : (output && typeof output === 'object' && Array.isArray(output.products) ? output.products : []);
  return list
    .filter((p) => p && typeof p === 'object' && p.id)
    .slice(0, TOOL_PRODUCTS_MAX)
    .map((p) => ({
      id: String(p.id),
      name: String(p.name || ''),
      price: String(p.price || ''),
      image: String(p.image || ''),
      subtitle: String(p.subtitle || ''),
      size: String(p.size || ''),
      badge: String(p.badge || ''),
      // category 不是给前端看的，是 view-3d 的 kindFromProduct 靠它分辨床/柜/桌，
      // 缺了就只能全按三人沙发摆
      category: String(p.category || ''),
    }));
}

/**
 * 流式跑导购对话：
 * - thinking: 豆包 reasoning_content（思考过程）
 * - tool: 工具调用提示
 * - delta: 最终回答 Markdown 增量（供 ynet parseStream）
 * - done: 完整回复
 * @param {{ message: string, history?: Array<{role:string,content:string}>, model?: import('@openai/agents').Model }} opts
 */
export async function* streamShoppingGuideChat(opts = {}) {
  const { agent, runner, thread } = await prepareShoppingGuideRun(opts);

  let stream;
  try {
    stream = await runner.run(agent, thread, {
      stream: true,
      maxTurns: 8,
      signal: AbortSignal.timeout(CHAT_RUN_TIMEOUT_MS),
    });
  } catch (err) {
    throw mapRunAbortError(err);
  }

  let assembled = '';
  const seenTools = new Set();

  try {
    // 遍历完整事件流，才能拿到 reasoning_content；toTextStream() 只有正文
    for await (const ev of stream) {
      const toolName = extractToolNameFromRunItem(ev);
      if (toolName && !seenTools.has(toolName)) {
        seenTools.add(toolName);
        yield { type: 'tool', name: String(toolName) };
      }

      // 工具输出单独走一遍：call item 只有名字，output item 才带商品数组。
      // 不走这一遍，前端聊天里就出不了家具图片（只有纯文本编号）。
      const toolOut = extractToolOutputFromRunItem(ev);
      if (toolOut && toolOut.name) {
        const products = normalizeToolProducts(toolOut.output);
        if (products.length) {
          yield { type: 'tool', name: String(toolOut.name), products };
        }
      }

      const delta = extractChatCompletionDelta(ev);
      if (!delta) continue;

      if (typeof delta.reasoning_content === 'string' && delta.reasoning_content) {
        yield { type: 'thinking', text: delta.reasoning_content };
      }

      if (typeof delta.content === 'string' && delta.content) {
        assembled += delta.content;
        yield { type: 'delta', text: delta.content };
      }

      if (Array.isArray(delta.tool_calls)) {
        for (const tc of delta.tool_calls) {
          const name = tc?.function?.name;
          if (name && !seenTools.has(name)) {
            seenTools.add(name);
            yield { type: 'tool', name: String(name) };
          }
        }
      }
    }
    await stream.completed;
  } catch (err) {
    throw mapRunAbortError(err);
  }

  const reply = normalizeReply(
    stream.finalOutput != null && String(stream.finalOutput).trim()
      ? stream.finalOutput
      : assembled
  );
  // 假模型（ScriptedModel）一次性返回整段 finalOutput，不会产出增量 delta 事件；
  // 补发分块 delta，让离线/测试模式与真流式契约一致（前端与 SSE 消费方均依赖 delta）。
  if (!assembled && reply) {
    const chunkSize = 48;
    for (let i = 0; i < reply.length; i += chunkSize) {
      yield { type: 'delta', text: reply.slice(i, i + chunkSize) };
    }
  }
  yield { type: 'done', reply };
}
