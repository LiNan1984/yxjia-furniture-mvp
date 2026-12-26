/**
 * model-router.js — 4 级智能路由引擎（降 TTFT 首 Token + 降 Token 成本）
 *
 * 分层：
 *   - SAFETY_GUARD : 前置安全护栏拦截（0 Token，TTFT < 20ms）
 *   - L0_CACHE     : 语义化问答缓存直出（0 Token，TTFT < 50ms）
 *   - L1_RULE      : 确定性门店/FAQ/目录/预约/算价规则引擎（0 Token，TTFT < 120ms）
 *   - L2_FAST      : 常规多轮导购对话（轻量快模型流式）
 *   - L3_REASONING : 复杂全屋规划/多约束选型/非标尺寸组合（高阶推理模型）
 */
import { buildSemanticCacheKey, normalizeQueryForCache } from './semantic-cache.js';

export const ROUTE_TIERS = Object.freeze({
  SAFETY_GUARD: 'SAFETY_GUARD',
  L0_CACHE: 'L0_CACHE',
  L1_RULE: 'L1_RULE',
  L2_FAST: 'L2_FAST',
  L3_REASONING: 'L3_REASONING',
});

const L3_COMPLEX_RE = /(全屋|整屋|两居|三居|四居|大平层|预算.{0,8}\d|方案|清单|搭配.{0,8}(客厅|卧室|餐厅)|对比.{0,8}(哪|哪款|两款|区别)|改尺|非标|定制.{0,8}(尺寸|宽度|长度|贵妃))/;
const L1_DIRECT_RE = /(营业时间|几点关门|几点开门|地址|在哪|怎么走|电话|联系|微信|预约|到店|看厂|色卡|小样|售后|投诉|质保|退换|怎么买|怎么下单|运费|送装|电梯)/;

/** 固定人设系统前缀语义键（供 Prompt Prefix Cache 统计与追踪） */
export function buildPromptPrefixKey(tenantSlug, avatarId = 'default', version = 'sys_v2') {
  const safeTenant = String(tenantSlug || '').trim() || 'global';
  const safeAvatar = String(avatarId || '').trim() || 'default';
  const safeVersion = String(version || '').trim() || 'sys_v2';
  return buildSemanticCacheKey({
    domain: 'prompt_prefix',
    tenantSlug: safeTenant,
    entity: safeAvatar,
    variant: safeVersion,
    discriminator: `${safeTenant}|${safeAvatar}|${safeVersion}`,
  });
}

/** 构造语义化对话问答缓存键（强制绑定租户 + 价格权限 + 口令状态，零权限串缓存） */
export function buildChatCacheKey({
  tenantSlug,
  category = 'general',
  priceMode = 'public_retail',
  isLeadUnlocked = false,
  passcodeUnlocked = false,
  message = '',
} = {}) {
  const modeCode = priceMode === 'l0_blind'
    ? 'l0b'
    : priceMode === 'public_retail'
      ? 'l0p'
      : priceMode === 'l1_unlock_retail'
        ? 'l1r'
        : String(priceMode || 'l0p').toLowerCase().replace(/[^a-z0-9]+/g, '').slice(0, 12) || 'l0p';
  const tierVariant = `${isLeadUnlocked ? 'l1u_' : ''}${modeCode}_${passcodeUnlocked ? 'vip' : 'pub'}`;
  const normalized = normalizeQueryForCache(message);
  return buildSemanticCacheKey({
    domain: 'chat_faq',
    tenantSlug,
    entity: category || 'general',
    variant: tierVariant,
    discriminator: normalized,
  });
}

/**
 * 决策当前对话回合应走的路由层级
 */
export function routeChatTurn({
  message = '',
  history = [],
  tenant = {},
  avatar = null,
  safetyGuard = null,
  pricingPolicy = {},
  isLeadUnlocked = false,
  passcodeUnlocked = false,
  matchedProducts = [],
  budgetStatus = null,
  realLlmAvailable = false,
} = {}) {
  const tenantSlug = tenant?.slug || 'global';
  const promptPrefixKey = buildPromptPrefixKey(tenantSlug, avatar?.id || 'default');

  if (safetyGuard?.blocked) {
    return {
      tier: ROUTE_TIERS.SAFETY_GUARD,
      modelId: safetyGuard.reason || 'safety_guardrail',
      reason: 'SAFETY_BLOCKED',
      cacheEligible: false,
      cacheKey: '',
      promptPrefixKey,
      budgetDowngraded: false,
    };
  }

  const text = String(message || '').trim();
  const hasHistory = Array.isArray(history) && history.length > 0;
  const priceMode = pricingPolicy?.mode || 'public_retail';
  const primaryCat = matchedProducts?.[0]?.category || matchedProducts?.[0]?.categoryId || 'general';
  // 仅单轮/短问句允许进 L0 语义问答缓存，避免多轮指代误命中
  const cacheEligible = !hasHistory && text.length > 0 && text.length <= 80;
  const cacheKey = cacheEligible
    ? buildChatCacheKey({
        tenantSlug,
        category: primaryCat,
        priceMode,
        isLeadUnlocked,
        passcodeUnlocked,
        message: text,
      })
    : '';

  const isComplex = L3_COMPLEX_RE.test(text);
  const isDirectRule = L1_DIRECT_RE.test(text);
  const budgetExceeded = budgetStatus?.status === 'exceeded' && budgetStatus?.downgradeOnExceed !== false;

  if (budgetExceeded) {
    return {
      tier: ROUTE_TIERS.L1_RULE,
      modelId: 'tenant-guide-engine-v2',
      reason: 'BUDGET_EXCEEDED_DOWNGRADE',
      cacheEligible,
      cacheKey,
      promptPrefixKey,
      budgetDowngraded: true,
    };
  }

  if (!realLlmAvailable) {
    return {
      tier: ROUTE_TIERS.L1_RULE,
      modelId: 'tenant-guide-engine-v2',
      reason: isComplex ? 'OFFLINE_COMPLEX_RULE' : (isDirectRule ? 'DIRECT_FAQ_RULE' : 'OFFLINE_GUIDE_ENGINE'),
      cacheEligible,
      cacheKey,
      promptPrefixKey,
      budgetDowngraded: false,
    };
  }

  if (isDirectRule && !isComplex) {
    return {
      tier: ROUTE_TIERS.L1_RULE,
      modelId: 'tenant-guide-engine-v2',
      reason: 'DIRECT_FAQ_FASTPATH',
      cacheEligible,
      cacheKey,
      promptPrefixKey,
      budgetDowngraded: false,
    };
  }

  if (isComplex) {
    return {
      tier: ROUTE_TIERS.L3_REASONING,
      modelId: process.env.STEP_CHAT_MODEL || process.env.CHAT_GUIDE_MODEL || 'step-5',
      reason: 'COMPLEX_MULTI_CONSTRAINT',
      cacheEligible: false,
      cacheKey: '',
      promptPrefixKey,
      budgetDowngraded: false,
    };
  }

  return {
    tier: ROUTE_TIERS.L2_FAST,
    modelId: process.env.FAST_CHAT_MODEL || 'step-3.7-flash',
    reason: 'STANDARD_DIALOG_FAST',
    cacheEligible,
    cacheKey,
    promptPrefixKey,
    budgetDowngraded: false,
  };
}

export default {
  ROUTE_TIERS,
  buildPromptPrefixKey,
  buildChatCacheKey,
  routeChatTurn,
};
