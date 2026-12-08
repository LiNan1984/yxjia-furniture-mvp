/**
 * 统一多协议语言模型与方言 ASR 服务层
 *
 * 支持：
 * 1. StepFun Step Plan OpenAI 兼容 Chat Completions API:
 *    POST https://api.stepfun.com/step_plan/v1/chat/completions (Authorization: Bearer <STEP_API_KEY>)
 * 2. StepFun Step Plan Anthropic 兼容 Messages API:
 *    POST https://api.stepfun.com/step_plan/v1/messages (x-api-key + anthropic-version: 2023-06-01)
 * 3. 火山方舟 OpenAI 兼容兜底（当仅配置 ARK_API_KEY 时）
 * 4. StepFun StepAudio 2.5 方言 ASR（供微信内置浏览器语音管店录音上传兜底）
 *
 * 安全纪律：绝不硬编码任何密钥，绝不将密钥打印到日志或响应体。
 */

const DEFAULT_STEP_BASE_URL = 'https://api.stepfun.com/step_plan/v1';
const DEFAULT_STEP_MODEL = 'step-5';
const DEFAULT_ASR_MODEL = 'stepaudio-2.5-asr';

const DEFAULT_FURNITURE_HOTWORDS = [
  '沙发', '科技布', '猫抓布', '头层牛皮', '纳帕皮', '实木', '黑胡桃', '岩板', '雪尼尔',
  '贵妃位', '直排', '转角', '三人位', '双人床', '茶几', '电视柜', '餐桌', '衣柜',
  '下架', '上架', '改价', '改成', '降价', '涨价', '打折', '打八五折', '打九折',
  '批发价', '出厂价', '零售价', '原价', '包邮', '送装', '保密价', '私密馆', '口令',
  '雾霾蓝', '奶油白', '大象灰', '浅灰', '焦糖色', '新中式', '意式极简', '轻奢',
];

export function getLlmConfig() {
  const stepKey = String(process.env.STEP_API_KEY || '').trim();
  const arkKey = String(process.env.ARK_API_KEY || '').trim();
  const openaiKey = String(process.env.OPENAI_API_KEY || '').trim();

  if (stepKey) {
    return {
      provider: 'step_plan',
      apiKey: stepKey,
      baseUrl: String(process.env.STEP_BASE_URL || DEFAULT_STEP_BASE_URL).replace(/\/+$/, ''),
      model: String(process.env.STEP_CHAT_MODEL || process.env.CHAT_GUIDE_MODEL || DEFAULT_STEP_MODEL).trim(),
      protocol: String(process.env.STEP_API_PROTOCOL || 'openai').toLowerCase() === 'anthropic' ? 'anthropic' : 'openai',
    };
  }
  if (openaiKey) {
    return {
      provider: 'openai',
      apiKey: openaiKey,
      baseUrl: String(process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1').replace(/\/+$/, ''),
      model: String(process.env.OPENAI_CHAT_MODEL || process.env.CHAT_GUIDE_MODEL || 'gpt-4o-mini').trim(),
      protocol: 'openai',
    };
  }
  if (arkKey) {
    return {
      provider: 'ark_doubao',
      apiKey: arkKey,
      baseUrl: String(process.env.ARK_BASE_URL || 'https://ark.cn-beijing.volces.com/api/v3').replace(/\/+$/, ''),
      model: String(process.env.ARK_CHAT_MODEL || process.env.ARK_VISION_MODEL || 'doubao-seed-2-1-pro-260628').trim(),
      protocol: 'openai',
    };
  }
  return {
    provider: 'none',
    apiKey: '',
    baseUrl: '',
    model: '',
    protocol: 'openai',
  };
}

export function getLlmStatus() {
  const cfg = getLlmConfig();
  return {
    ready: Boolean(cfg.apiKey),
    provider: cfg.provider,
    model: cfg.model || null,
    protocol: cfg.protocol,
    asrReady: Boolean(String(process.env.STEP_API_KEY || '').trim()),
    asrModel: process.env.STEP_ASR_MODEL || DEFAULT_ASR_MODEL,
  };
}

async function callOpenAIChat({ baseUrl, apiKey, model, system, messages, maxTokens, temperature, timeoutMs }) {
  const fullMessages = [];
  if (system) fullMessages.push({ role: 'system', content: String(system) });
  for (const m of messages || []) {
    if (!m || !m.content) continue;
    fullMessages.push({
      role: m.role === 'assistant' ? 'assistant' : 'user',
      content: String(m.content),
    });
  }

  // step-5 等思考型模型需预留充足思考 token 预算，避免 content 被截断为空
  const safeMaxTokens = Math.max(Number(maxTokens) || 1024, /step-5|reason|think/i.test(model) ? 1024 : 512);

  const resp = await fetch(`${baseUrl}/chat/completions`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model,
      messages: fullMessages,
      max_tokens: safeMaxTokens,
      ...(typeof temperature === 'number' ? { temperature } : {}),
    }),
    signal: AbortSignal.timeout(timeoutMs || 25000),
  });

  if (!resp.ok) {
    const errText = await resp.text().catch(() => '');
    throw new Error(`LLM HTTP ${resp.status}: ${errText.slice(0, 200)}`);
  }

  const data = await resp.json();
  const choice = data?.choices?.[0]?.message || {};
  const text = String(choice.content || '').trim();
  return {
    text,
    reasoning: String(choice.reasoning_content || '').trim(),
    usage: data?.usage || null,
    model: data?.model || model,
    protocol: 'openai',
  };
}

async function callAnthropicMessages({ baseUrl, apiKey, model, system, messages, maxTokens, temperature, timeoutMs }) {
  const cleanMessages = (messages || [])
    .filter((m) => m && m.content)
    .map((m) => ({
      role: m.role === 'assistant' ? 'assistant' : 'user',
      content: String(m.content),
    }));

  const safeMaxTokens = Math.max(Number(maxTokens) || 1024, /step-5|reason|think/i.test(model) ? 1024 : 512);

  const resp = await fetch(`${baseUrl}/messages`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': apiKey,
      'anthropic-version': '2023-06-01',
    },
    body: JSON.stringify({
      model,
      max_tokens: safeMaxTokens,
      ...(system ? { system: String(system) } : {}),
      messages: cleanMessages,
      ...(typeof temperature === 'number' ? { temperature } : {}),
    }),
    signal: AbortSignal.timeout(timeoutMs || 25000),
  });

  if (!resp.ok) {
    const errText = await resp.text().catch(() => '');
    throw new Error(`Anthropic Messages HTTP ${resp.status}: ${errText.slice(0, 200)}`);
  }

  const data = await resp.json();
  const blocks = Array.isArray(data?.content) ? data.content : [];
  const text = blocks
    .filter((b) => b && b.type === 'text' && b.text)
    .map((b) => String(b.text))
    .join('\n')
    .trim();
  const reasoning = blocks
    .filter((b) => b && b.type === 'thinking' && b.thinking)
    .map((b) => String(b.thinking))
    .join('\n')
    .trim();

  return {
    text,
    reasoning,
    usage: data?.usage || null,
    model: data?.model || model,
    protocol: 'anthropic',
  };
}

/**
 * 统一调用语言模型完成文本对话（自动支持 OpenAI / Anthropic 双协议与思考型模型重试）
 */
export async function chatComplete({
  system = '',
  messages = [],
  maxTokens = 1024,
  temperature,
  protocol,
  timeoutMs = 25000,
} = {}) {
  const cfg = getLlmConfig();
  if (!cfg.apiKey) {
    return { ok: false, reason: 'NO_API_KEY', text: '', provider: 'none', model: '' };
  }

  const activeProtocol = protocol || cfg.protocol;
  const invoke = (budget) => (
    activeProtocol === 'anthropic' && cfg.provider === 'step_plan'
      ? callAnthropicMessages({
          baseUrl: cfg.baseUrl,
          apiKey: cfg.apiKey,
          model: cfg.model,
          system,
          messages,
          maxTokens: budget,
          temperature,
          timeoutMs,
        })
      : callOpenAIChat({
          baseUrl: cfg.baseUrl,
          apiKey: cfg.apiKey,
          model: cfg.model,
          system,
          messages,
          maxTokens: budget,
          temperature,
          timeoutMs,
        })
  );

  try {
    let result = await invoke(maxTokens);
    // 思考型模型偶发 content 为空（思考用光 token）：提升预算重试一次
    if (!result.text) {
      result = await invoke(Math.max(2048, (Number(maxTokens) || 1024) * 2));
    }
    return {
      ok: Boolean(result.text),
      provider: cfg.provider,
      model: result.model,
      protocol: result.protocol,
      text: result.text,
      reasoning: result.reasoning,
      usage: result.usage,
      ...(result.text ? {} : { reason: 'EMPTY_CONTENT' }),
    };
  } catch (err) {
    return {
      ok: false,
      provider: cfg.provider,
      model: cfg.model,
      protocol: activeProtocol,
      text: '',
      reason: 'UPSTREAM_ERROR',
      error: err?.message || '模型调用失败',
    };
  }
}

/**
 * 解析 StepFun /audio/asr/sse 返回的 SSE 文本流
 */
export function parseStepAsrSse(rawText) {
  let finalText = '';
  const deltas = [];
  for (const line of String(rawText || '').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('data:')) continue;
    const payloadStr = trimmed.slice(5).trim();
    if (!payloadStr || payloadStr === '[DONE]') continue;
    try {
      const obj = JSON.parse(payloadStr);
      if (obj.type === 'transcript.text.done' && typeof obj.text === 'string') {
        finalText = obj.text;
      } else if (obj.type === 'transcript.text.delta' && typeof obj.delta === 'string') {
        deltas.push(obj.delta);
      } else if (typeof obj.text === 'string' && !finalText) {
        finalText = obj.text;
      }
    } catch {
      // ignore non-json SSE lines
    }
  }
  return String(finalText || deltas.join('') || '').trim();
}

function detectAudioFormat(mimetype = '', filename = '') {
  const s = `${mimetype || ''} ${filename || ''}`.toLowerCase();
  if (s.includes('mp3') || s.includes('mpeg')) return 'mp3';
  if (s.includes('m4a') || s.includes('mp4') || s.includes('aac')) return 'm4a';
  if (s.includes('ogg') || s.includes('opus')) return 'ogg';
  if (s.includes('webm')) return 'ogg'; // webm/opus 走 ogg 容器解析
  if (s.includes('flac')) return 'flac';
  return 'wav';
}

/**
 * 语音转文字（方言友好 ASR）：供微信内置浏览器与国产安卓手机录音上传兜底
 * 走国内合规阶跃星辰 StepAudio 2.5 ASR 接口（https://api.stepfun.com/step_plan/v1/audio/asr/sse）
 */
export async function transcribeAudioBuffer(audioBuffer, {
  mimetype = 'audio/wav',
  filename = 'voice.wav',
  hotwords = [],
  language = 'zh',
  timeoutMs = 30000,
} = {}) {
  if (!Buffer.isBuffer(audioBuffer) || audioBuffer.length === 0) {
    return { ok: false, reason: 'EMPTY_AUDIO', text: '', error: '录音文件为空，请重新按住说话' };
  }

  const stepKey = String(process.env.STEP_API_KEY || '').trim();
  if (!stepKey) {
    return {
      ok: false,
      reason: 'ASR_NOT_CONFIGURED',
      text: '',
      error: '服务端尚未配置 STEP_API_KEY 语音识别服务，请直接输入文字指令',
    };
  }

  const baseUrl = String(process.env.STEP_BASE_URL || DEFAULT_STEP_BASE_URL).replace(/\/+$/, '');
  const model = process.env.STEP_ASR_MODEL || DEFAULT_ASR_MODEL;
  const formatType = detectAudioFormat(mimetype, filename);
  const mergedHotwords = [...new Set([...DEFAULT_FURNITURE_HOTWORDS, ...(Array.isArray(hotwords) ? hotwords : [])])].slice(0, 60);

  const body = {
    audio: {
      data: audioBuffer.toString('base64'),
      input: {
        transcription: {
          model,
          language,
          enable_itn: true,
          hotwords: mergedHotwords,
        },
        format: { type: formatType },
      },
    },
  };

  try {
    const resp = await fetch(`${baseUrl}/audio/asr/sse`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'text/event-stream',
        Authorization: `Bearer ${stepKey}`,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });

    if (!resp.ok) {
      const errText = await resp.text().catch(() => '');
      return {
        ok: false,
        reason: 'UPSTREAM_ERROR',
        text: '',
        provider: 'step_asr',
        model,
        error: `语音转写服务返回 ${resp.status}：${errText.slice(0, 120)}`,
      };
    }

    const raw = await resp.text();
    const text = parseStepAsrSse(raw);
    return {
      ok: true,
      text,
      provider: 'step_asr',
      model,
      format: formatType,
    };
  } catch (err) {
    return {
      ok: false,
      reason: 'NETWORK_ERROR',
      text: '',
      provider: 'step_asr',
      model,
      error: `语音识别网络超时或异常：${err?.message || '未知错误'}`,
    };
  }
}

export default {
  getLlmConfig,
  getLlmStatus,
  chatComplete,
  parseStepAsrSse,
  transcribeAudioBuffer,
};
