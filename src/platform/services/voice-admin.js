/**
 * 老板语音/自然语言管店 Agent（Human-in-the-Loop 红色 Diff 确认卡 + 30 秒原子撤销）
 *
 * 铁律：
 * 1. previewVoiceCommand() 只解析与生成结构化 Diff + 回滚快照，写入 voice_admin_ops(status='preview')，绝不直接落库修改业务表！
 * 2. applyVoiceOp() 在 SQLite 事务中原子落库变更，生成 30 秒撤销窗口 undoDeadline。
 * 3. undoVoiceOp() 在 30 秒有效期内按 rollback_snapshot_json 原样回滚并标记 undone。
 */

import { getDb, newId, withTransaction, safeJsonParse, buildProductSearchText } from '../db/sqlite.js';

const UNDO_WINDOW_SEC = 30;

const CN_NUM_MAP = {
  一: 1, 两: 2, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10,
};

function parseChineseCount(text, fallback = 1) {
  const digitMatch = text.match(/(\d+)\s*(?:款|个|件|张|套)/);
  if (digitMatch) return Math.min(20, Math.max(1, parseInt(digitMatch[1], 10)));
  const cnMatch = text.match(/([一两二三四五六七八九十])\s*(?:款|个|件|张|套)/);
  if (cnMatch && CN_NUM_MAP[cnMatch[1]]) return CN_NUM_MAP[cnMatch[1]];
  return fallback;
}

function splitCompoundCommand(commandText) {
  const raw = String(commandText || '').trim();
  if (!raw) return [];
  return raw
    .split(/(?:[，,。；;！!\n]+|(?:\s*(?:然后|并且|顺便|另外|再把|还有)\s*))+/)
    .map((s) => s.trim())
    .filter((s) => s.length >= 2);
}

function cleanTargetQuery(text) {
  return String(text || '')
    .replace(/^(?:请|帮我|麻烦|把|将|给|对|让)/, '')
    .replace(/(?:上周|上个月|之前|原来|那几款|那两款|这两款|一款|两款|三款|四款|五款|几款|那个|这个|这款|那款|旧的|老的|老款|旧款|的价格|价格|售价|零售价|报价|先|都|全|一下|了)/g, '')
    .replace(/[\s：:]+/g, '')
    .trim();
}

function inferCategoryHint(query) {
  if (/(沙发|贵妃|转角)/.test(query)) return 'sofa';
  if (/(双人床|软床|大床|实木床|床)/.test(query)) return 'bed';
  if (/(电视柜|衣柜|柜子|柜)/.test(query)) return 'cabinet';
  if (/(餐桌|茶几|桌子|桌)/.test(query)) return 'table';
  return '';
}

/**
 * 在租户自有商品库中按口语关键词做高容错匹配
 */
function matchTenantProducts(products, rawTarget, { statusFilter = null, limit = 1 } = {}) {
  const query = cleanTargetQuery(rawTarget);
  const catHint = inferCategoryHint(query || rawTarget);

  let pool = products;
  if (statusFilter) {
    pool = pool.filter((p) => p.status === statusFilter);
  }
  // 当老板指令明确提到品类（如“实木床”“沙发”“电视柜”）时，严格限定在对应品类内，防止误伤跨品类商品
  if (catHint) {
    const catPool = pool.filter((p) => p.category_id === catHint);
    if (catPool.length > 0) {
      pool = catPool;
    } else {
      return [];
    }
  }
  if (pool.length === 0) return [];

  // 拆出有效业务特征词（2-4字窗口 + 颜色/材质/品类关键词）
  const keywords = [];
  const dict = [
    '雾霾蓝', '浅灰', '米白', '大象灰', '焦糖', '原木', '黑胡桃', '实木', '真皮', '纳帕',
    '科技布', '雪尼尔', '亚麻', '天鹅绒', '布艺', '岩板', '新中式', '意式', '轻奢',
    '云朵', '豆腐块', '转角', '弧形', '岛屿', '悬浮', '竹节', '提花', '宋韵', '燕尾榫',
    '沙发', '双人床', '软床', '大床', '床', '电视柜', '餐桌', '柜',
  ];
  for (const kw of dict) {
    if (query.includes(kw) || rawTarget.includes(kw)) {
      keywords.push(kw);
    }
  }
  if (query && !keywords.includes(query)) {
    keywords.unshift(query);
  }

  const scored = pool.map((p) => {
    const name = String(p.name || '');
    const subtitle = String(p.subtitle || '');
    const search = `${name} ${subtitle} ${p.search_text || ''}`;
    let score = 0;

    if (query && name.includes(query)) score += 30;
    else if (query && subtitle.includes(query)) score += 22;
    else if (query && search.includes(query)) score += 14;

    for (const kw of keywords) {
      if (name.includes(kw)) score += 12;
      else if (subtitle.includes(kw)) score += 9;
      else if (search.includes(kw)) score += 5;
    }

    if (catHint && p.category_id === catHint) {
      score += 8;
    }

    // 处理“实木床”匹配“原木双人床”等口语同义表达
    if (rawTarget.includes('实木') && (search.includes('原木') || search.includes('黑胡桃') || search.includes('实木'))) {
      score += 10;
    }

    return { product: p, score };
  });

  scored.sort((a, b) => b.score - a.score || (a.product.sort_order - b.product.sort_order));

  // 至少命中正向相关性或同类品类兜底
  const matched = scored.filter((s) => s.score >= 8);
  if (matched.length > 0) {
    return matched.slice(0, limit).map((s) => s.product);
  }

  if (catHint) {
    const sameCat = pool.filter((p) => p.category_id === catHint);
    return sameCat.slice(0, limit);
  }

  return [];
}

function parseSingleClause(clause, { tenant, products }) {
  // 1) 全店价格策略切换（例如："把全店价格隐藏改为到店询价" / "隐藏全店价格" / "公开全店零售价"）
  if (/(全店|全部|所有|门店|展厅).*(隐藏|询价|盲态|留资|公开|展示|显示).*(价|价格)|(隐藏|关闭).*(全店)?价格|改为到店询价/.test(clause)) {
    const currentPolicy = safeJsonParse(tenant.pricing_policy_json, {}) || {};
    const wantPublic = /(公开|显示|恢复).*(零售价|价格|标价)/.test(clause) && !/(隐藏|询价|盲态)/.test(clause);
    const nextPolicy = wantPublic
      ? { ...currentPolicy, mode: 'public_retail', l0Display: 'retail_range' }
      : {
          ...currentPolicy,
          mode: 'l0_blind',
          l0Display: 'inquiry_only',
          l0Text: clause.includes('到店询价') ? '到店询价' : '留资解锁工厂直享价',
        };

    return [{
      entityType: 'tenant_pricing_policy',
      targetId: tenant.id,
      targetName: `${tenant.name} · 全店价格策略`,
      action: wantPublic ? 'show_store_prices' : 'hide_store_prices',
      actionLabel: wantPublic ? '公开全店零售价' : '隐藏全店价格（改为询价/盲态）',
      before: { mode: currentPolicy.mode || 'public_retail', l0Text: currentPolicy.l0Text || '公开区间价' },
      after: { mode: nextPolicy.mode, l0Text: nextPolicy.l0Text || '公开区间价' },
      patch: { pricing_policy_json: JSON.stringify(nextPolicy) },
      riskLevel: 'high',
      summary: wantPublic
        ? '全店价格策略将切换为「公开零售价」'
        : `全店价格将隐藏并统一显示为「${nextPolicy.l0Text}」`,
    }];
  }

  // 2) AI 试摆 / 防盗水印 / 私密馆口令开关（例如："把 AI 试摆先关掉" / "开启防盗水印" / "把私密馆口令改成 9988"）
  if (/(试摆|ai\s*试摆|防盗水印|水印|私密馆口令|展厅口令)/i.test(clause)) {
    const currentPrivacy = safeJsonParse(tenant.privacy_config_json, {}) || {};

    if (/(口令|密码)/.test(clause)) {
      const codeMatch = clause.match(/(?:改成|改为|设为|换成)\s*([0-9a-zA-Z]{4,12})/);
      if (codeMatch) {
        const nextCode = codeMatch[1];
        const nextPrivacy = { ...currentPrivacy, showroomPasscode: nextCode };
        return [{
          entityType: 'tenant_privacy_config',
          targetId: tenant.id,
          targetName: `${tenant.name} · 私密新品馆口令`,
          action: 'update_passcode',
          actionLabel: '修改私密馆口令',
          before: { showroomPasscode: currentPrivacy.showroomPasscode || '未设置' },
          after: { showroomPasscode: nextCode },
          patch: { privacy_config_json: JSON.stringify(nextPrivacy) },
          riskLevel: 'medium',
          summary: `私密新品馆访问口令将由「${currentPrivacy.showroomPasscode || '未设置'}」改为「${nextCode}」`,
        }];
      }
    }

    if (/水印/.test(clause)) {
      const enable = /(开启|打开|启用)/.test(clause) && !/(关闭|关掉|停用)/.test(clause);
      const nextPrivacy = { ...currentPrivacy, watermarkEnabled: enable };
      return [{
        entityType: 'tenant_privacy_config',
        targetId: tenant.id,
        targetName: `${tenant.name} · 实名防盗图水印`,
        action: enable ? 'enable_watermark' : 'disable_watermark',
        actionLabel: enable ? '开启防盗图水印' : '关闭防盗图水印',
        before: { watermarkEnabled: Boolean(currentPrivacy.watermarkEnabled) },
        after: { watermarkEnabled: enable },
        patch: { privacy_config_json: JSON.stringify(nextPrivacy) },
        riskLevel: 'medium',
        summary: `展厅动态实名防盗水印将切换为「${enable ? '开启' : '关闭'}」`,
      }];
    }

    if (/试摆/i.test(clause)) {
      const enable = /(开启|打开|恢复|启用)/.test(clause) && !/(关闭|关掉|停用|暂停)/.test(clause);
      const nextPrivacy = { ...currentPrivacy, tryonEnabled: enable };
      return [{
        entityType: 'tenant_privacy_config',
        targetId: tenant.id,
        targetName: `${tenant.name} · AI 客厅试摆功能`,
        action: enable ? 'enable_tryon' : 'disable_tryon',
        actionLabel: enable ? '开启 AI 试摆' : '暂停 AI 试摆',
        before: { tryonEnabled: currentPrivacy.tryonEnabled !== false },
        after: { tryonEnabled: enable },
        patch: { privacy_config_json: JSON.stringify(nextPrivacy) },
        riskLevel: 'medium',
        summary: `顾客端 AI 试摆功能将切换为「${enable ? '开启' : '暂停关闭'}」`,
      }];
    }
  }

  // 3) 追加商品卖点/亮点（例如："给云朵沙发加卖点：耐磨五万次防猫抓"）
  const spMatch = clause.match(/^(.*?)(?:加卖点|增加卖点|补充卖点|加亮点|增加亮点|添加卖点)[：:\s]*(.+)$/);
  if (spMatch) {
    const targetText = spMatch[1];
    const newPoint = spMatch[2].trim();
    const matched = matchTenantProducts(products, targetText, { limit: 1 });
    if (matched.length > 0 && newPoint) {
      const p = matched[0];
      const prevHighlights = safeJsonParse(p.highlights_json, []);
      const nextHighlights = prevHighlights.includes(newPoint) ? prevHighlights : [...prevHighlights, newPoint];
      const nextSearchText = buildProductSearchText({ ...p, highlights: nextHighlights });

      return [{
        entityType: 'product',
        targetId: p.id,
        targetName: p.name,
        action: 'add_highlight',
        actionLabel: '追加商品卖点',
        before: { highlights: prevHighlights },
        after: { highlights: nextHighlights },
        patch: {
          highlights_json: JSON.stringify(nextHighlights),
          search_text: nextSearchText,
        },
        riskLevel: 'low',
        summary: `「${p.name}」将新增卖点：「${newPoint}」`,
      }];
    }
  }

  // 4) 改价指令（绝对改价："把雾霾蓝沙发改成 4980" 或 相对调价："云朵沙发涨价300 / 降价500"）
  const absPriceMatch = clause.match(/^(.*?)(?:改成|改为|调成|调价到|调到|改价为|定为|卖)\s*[¥￥]?\s*(\d{3,6})(?:\s*元|\s*块)?$/);
  const relPriceMatch = clause.match(/^(.*?)(涨价|加价|上调|降价|减价|优惠|便宜)\s*[¥￥]?\s*(\d{2,5})(?:\s*元|\s*块)?$/);
  if (absPriceMatch || relPriceMatch) {
    const isAbs = Boolean(absPriceMatch);
    const targetText = isAbs ? absPriceMatch[1] : relPriceMatch[1];
    const matched = matchTenantProducts(products, targetText, { limit: 1 });

    if (matched.length > 0) {
      const p = matched[0];
      const oldFen = Number(p.min_retail_price_fen) || 0;
      let newYuan;
      if (isAbs) {
        newYuan = parseInt(absPriceMatch[2], 10);
      } else {
        const delta = parseInt(relPriceMatch[3], 10);
        const isUp = /(涨价|加价|上调)/.test(relPriceMatch[2]);
        newYuan = Math.max(100, Math.round(oldFen / 100) + (isUp ? delta : -delta));
      }
      const newFen = newYuan * 100;
      const newDisplay = `¥${newYuan.toLocaleString('zh-CN')} 起`;
      const dropRatio = oldFen > 0 ? (oldFen - newFen) / oldFen : 0;
      const riskLevel = (dropRatio >= 0.3 || Math.abs(newFen - oldFen) >= 300000) ? 'high' : 'medium';

      return [{
        entityType: 'product',
        targetId: p.id,
        targetName: p.name,
        action: 'update_price',
        actionLabel: '调整商品零售价',
        before: {
          minRetailPriceFen: oldFen,
          displayPriceText: p.display_price_text,
        },
        after: {
          minRetailPriceFen: newFen,
          displayPriceText: newDisplay,
        },
        patch: {
          min_retail_price_fen: newFen,
          max_retail_price_fen: Math.max(newFen, Number(p.max_retail_price_fen) || newFen),
          display_price_text: newDisplay,
        },
        riskLevel,
        summary: `「${p.name}」售价将由 ${p.display_price_text || `¥${Math.round(oldFen / 100)}`} 调整为 ${newDisplay}`,
      }];
    }
  }

  // 5) 上架 / 下架指令（例如："下架两款实木床" / "把上周那两款旧实木床下架了" / "上架新中式三人沙发"）
  if (/(下架|停售|撤下|上架|恢复售卖|重新开卖)/.test(clause)) {
    const isOff = /(下架|停售|撤下)/.test(clause);
    const count = parseChineseCount(clause, 1);
    const targetText = clause
      .replace(/(下架了?|停售了?|撤下了?|上架了?|恢复售卖|重新开卖)/g, '')
      .trim();

    const matched = matchTenantProducts(products, targetText, {
      statusFilter: isOff ? 'on_sale' : 'off_shelf',
      limit: count,
    });

    if (matched.length > 0) {
      return matched.map((p) => ({
        entityType: 'product',
        targetId: p.id,
        targetName: p.name,
        action: isOff ? 'off_shelf' : 'on_sale',
        actionLabel: isOff ? '商品下架' : '商品重新上架',
        before: { status: p.status },
        after: { status: isOff ? 'off_shelf' : 'on_sale' },
        patch: { status: isOff ? 'off_shelf' : 'on_sale' },
        riskLevel: (isOff && matched.length >= 2) ? 'high' : 'medium',
        summary: `「${p.name}」状态将由 ${p.status === 'on_sale' ? '在售' : '下架'} 改为 ${isOff ? '下架' : '在售'}`,
      }));
    }
  }

  return [];
}

function captureRollbackSnapshot(db, tenantId, diffs) {
  const snapshot = {
    tenant: null,
    products: {},
  };

  const needsTenant = diffs.some((d) => d.entityType === 'tenant_pricing_policy' || d.entityType === 'tenant_privacy_config');
  if (needsTenant) {
    const t = db.prepare('SELECT id, pricing_policy_json, privacy_config_json FROM tenants WHERE id = ?').get(tenantId);
    if (t) {
      snapshot.tenant = {
        id: t.id,
        pricing_policy_json: t.pricing_policy_json,
        privacy_config_json: t.privacy_config_json,
      };
    }
  }

  for (const d of diffs) {
    if (d.entityType === 'product' && !snapshot.products[d.targetId]) {
      const p = db.prepare(`
        SELECT id, min_retail_price_fen, max_retail_price_fen, display_price_text,
               highlights_json, search_text, status
        FROM products
        WHERE id = ? AND tenant_id = ?
      `).get(d.targetId, tenantId);
      if (p) {
        snapshot.products[d.targetId] = p;
      }
    }
  }

  return snapshot;
}

/**
 * 第一步：解析老板自然语言指令，生成红色 Diff 确认卡与回滚快照（绝不直接改业务表！）
 */
export function previewVoiceCommand({ tenantId, actorUserId = null, commandText }) {
  if (!tenantId) {
    const err = new Error('缺少 tenantId');
    err.status = 400;
    throw err;
  }
  const rawCommand = String(commandText || '').trim();
  if (!rawCommand) {
    const err = new Error('请说出或输入您想执行的管店指令');
    err.status = 400;
    throw err;
  }

  const db = getDb();
  const tenant = db.prepare('SELECT * FROM tenants WHERE id = ?').get(tenantId);
  if (!tenant) {
    const err = new Error('未找到对应租户');
    err.status = 404;
    throw err;
  }

  const products = db.prepare('SELECT * FROM products WHERE tenant_id = ? ORDER BY sort_order ASC, created_at ASC').all(tenantId);
  const clauses = splitCompoundCommand(rawCommand);

  const diffs = [];
  const unmatchedClauses = [];

  for (const clause of clauses) {
    const clauseDiffs = parseSingleClause(clause, { tenant, products });
    if (clauseDiffs.length > 0) {
      diffs.push(...clauseDiffs);
    } else {
      unmatchedClauses.push(clause);
    }
  }

  const rollbackSnapshot = captureRollbackSnapshot(db, tenantId, diffs);
  const opId = newId('vop');
  const now = new Date().toISOString();

  db.prepare(`
    INSERT INTO voice_admin_ops (
      id, tenant_id, actor_user_id, raw_command, diff_json, rollback_snapshot_json,
      status, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, 'preview', ?)
  `).run(
    opId,
    tenantId,
    actorUserId || null,
    rawCommand,
    JSON.stringify(diffs),
    JSON.stringify(rollbackSnapshot),
    now
  );

  const maxRisk = diffs.some((d) => d.riskLevel === 'high')
    ? 'high'
    : (diffs.some((d) => d.riskLevel === 'medium') ? 'medium' : 'low');

  const summary = diffs.length > 0
    ? `共解析出 ${diffs.length} 项待确认变更，请核对红色对比卡片后点击确认生效（生效后支持 30 秒一键撤销）。`
    : '未能匹配到可执行的商品或店铺配置项，请补充更清晰的产品名称或操作关键词。';

  return {
    opId,
    tenantId,
    status: 'preview',
    rawCommand,
    summary,
    riskLevel: maxRisk,
    requiresConfirmation: true,
    diffs: diffs.map(({ patch, ...pub }) => pub),
    unmatchedClauses,
    createdAt: now,
  };
}

/**
 * 第二步：老板确认 Diff 后在事务中执行变更，返回 30 秒可撤销截止时间
 */
export function applyVoiceOp({ tenantId, opId }) {
  if (!tenantId || !opId) {
    const err = new Error('缺少 tenantId 或 opId');
    err.status = 400;
    throw err;
  }

  const db = getDb();
  const op = db.prepare('SELECT * FROM voice_admin_ops WHERE id = ? AND tenant_id = ?').get(opId, tenantId);
  if (!op) {
    const err = new Error('未找到对应的语音管店操作单');
    err.status = 404;
    throw err;
  }
  if (op.status !== 'preview') {
    const err = new Error(`该操作单当前状态为 ${op.status}，不可重复执行`);
    err.status = 409;
    err.code = 'INVALID_OP_STATUS';
    throw err;
  }

  const diffs = safeJsonParse(op.diff_json, []);
  if (!Array.isArray(diffs) || diffs.length === 0) {
    const err = new Error('该指令没有可执行变更项');
    err.status = 400;
    throw err;
  }

  const appliedAt = new Date();
  const undoDeadline = new Date(appliedAt.getTime() + UNDO_WINDOW_SEC * 1000).toISOString();
  const appliedAtIso = appliedAt.toISOString();

  withTransaction((tx) => {
    // 落库前刷新最新快照，确保回滚 100% 精确
    const freshSnapshot = captureRollbackSnapshot(tx, tenantId, diffs);

    for (const d of diffs) {
      const patch = d.patch || {};
      if (d.entityType === 'tenant_pricing_policy' && patch.pricing_policy_json) {
        tx.prepare('UPDATE tenants SET pricing_policy_json = ?, updated_at = ? WHERE id = ?')
          .run(patch.pricing_policy_json, appliedAtIso, tenantId);
      } else if (d.entityType === 'tenant_privacy_config' && patch.privacy_config_json) {
        tx.prepare('UPDATE tenants SET privacy_config_json = ?, updated_at = ? WHERE id = ?')
          .run(patch.privacy_config_json, appliedAtIso, tenantId);
      } else if (d.entityType === 'product') {
        const sets = [];
        const params = [];
        for (const [col, val] of Object.entries(patch)) {
          if (['min_retail_price_fen', 'max_retail_price_fen', 'display_price_text', 'highlights_json', 'search_text', 'status'].includes(col)) {
            sets.push(`${col} = ?`);
            params.push(val);
          }
        }
        if (sets.length > 0) {
          sets.push('updated_at = ?');
          params.push(appliedAtIso, d.targetId, tenantId);
          tx.prepare(`UPDATE products SET ${sets.join(', ')} WHERE id = ? AND tenant_id = ?`).run(...params);
        }
      }
    }

    tx.prepare(`
      UPDATE voice_admin_ops
      SET status = 'applied',
          rollback_snapshot_json = ?,
          applied_at = ?,
          expires_at = ?
      WHERE id = ? AND tenant_id = ?
    `).run(JSON.stringify(freshSnapshot), appliedAtIso, undoDeadline, opId, tenantId);
  }, db);

  return {
    opId,
    tenantId,
    status: 'applied',
    appliedCount: diffs.length,
    diffs: diffs.map(({ patch, ...pub }) => pub),
    appliedAt: appliedAtIso,
    undoDeadline,
    undoWindowSec: UNDO_WINDOW_SEC,
  };
}

/**
 * 第三步：30 秒内一键撤销，按 rollbackSnapshot 原样恢复数据库
 */
export function undoVoiceOp({ tenantId, opId }) {
  if (!tenantId || !opId) {
    const err = new Error('缺少 tenantId 或 opId');
    err.status = 400;
    throw err;
  }

  const db = getDb();
  const op = db.prepare('SELECT * FROM voice_admin_ops WHERE id = ? AND tenant_id = ?').get(opId, tenantId);
  if (!op) {
    const err = new Error('未找到对应的语音管店操作单');
    err.status = 404;
    throw err;
  }
  if (op.status !== 'applied') {
    const err = new Error(`该操作单当前状态为 ${op.status}，无法撤销`);
    err.status = 409;
    err.code = 'INVALID_OP_STATUS';
    throw err;
  }

  if (op.expires_at && new Date(op.expires_at).getTime() < Date.now()) {
    const err = new Error('已超过 30 秒撤销窗口，请重新发起语音指令修改');
    err.status = 409;
    err.code = 'UNDO_EXPIRED';
    throw err;
  }

  const snapshot = safeJsonParse(op.rollback_snapshot_json, {}) || {};
  const undoneAt = new Date().toISOString();
  let restoredCount = 0;

  withTransaction((tx) => {
    if (snapshot.tenant && snapshot.tenant.id === tenantId) {
      tx.prepare(`
        UPDATE tenants
        SET pricing_policy_json = ?, privacy_config_json = ?, updated_at = ?
        WHERE id = ?
      `).run(
        snapshot.tenant.pricing_policy_json,
        snapshot.tenant.privacy_config_json,
        undoneAt,
        tenantId
      );
      restoredCount += 1;
    }

    const prodMap = snapshot.products || {};
    for (const [prodId, orig] of Object.entries(prodMap)) {
      tx.prepare(`
        UPDATE products
        SET min_retail_price_fen = ?,
            max_retail_price_fen = ?,
            display_price_text = ?,
            highlights_json = ?,
            search_text = ?,
            status = ?,
            updated_at = ?
        WHERE id = ? AND tenant_id = ?
      `).run(
        orig.min_retail_price_fen,
        orig.max_retail_price_fen,
        orig.display_price_text,
        orig.highlights_json,
        orig.search_text,
        orig.status,
        undoneAt,
        prodId,
        tenantId
      );
      restoredCount += 1;
    }

    tx.prepare(`
      UPDATE voice_admin_ops
      SET status = 'undone'
      WHERE id = ? AND tenant_id = ?
    `).run(opId, tenantId);
  }, db);

  return {
    opId,
    tenantId,
    status: 'undone',
    restoredCount,
    undoneAt,
  };
}

export function listVoiceOps(tenantId, { limit = 20 } = {}) {
  if (!tenantId) return [];
  const db = getDb();
  const rows = db.prepare(`
    SELECT id, tenant_id, actor_user_id, raw_command, diff_json, status, created_at, applied_at, expires_at
    FROM voice_admin_ops
    WHERE tenant_id = ?
    ORDER BY created_at DESC
    LIMIT ?
  `).all(tenantId, Math.min(Math.max(1, Number(limit) || 20), 100));

  return rows.map((r) => ({
    opId: r.id,
    tenantId: r.tenant_id,
    actorUserId: r.actor_user_id,
    rawCommand: r.raw_command,
    diffs: safeJsonParse(r.diff_json, []).map(({ patch, ...pub }) => pub),
    status: r.status,
    createdAt: r.created_at,
    appliedAt: r.applied_at,
    undoDeadline: r.expires_at,
  }));
}
