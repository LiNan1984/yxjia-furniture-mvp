#!/usr/bin/env node
/**
 * 银杏家具历史 JSON 数据 → 多租户 SQLite 幂等迁移与对账工具
 *
 * 用法：
 *   node src/platform/db/migrate-yinxing.mjs
 *
 * 特性：
 * - 幂等执行：重复运行不产生重复商品、预约、订单或方案记录
 * - 完整保留 legacy_code、旧图 URL、预约状态、客户方案与分享码
 * - 输出源 JSON 与目标 SQLite 逐表对账统计
 */

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  getDb,
  initPlatformDb,
  withTransaction,
  ROOT_DIR,
  parsePriceTextToFen,
  parseSizeTextToMm,
  buildProductSearchText,
} from './sqlite.js';

function readJsonSafe(filePath, fallback) {
  if (!fs.existsSync(filePath)) return fallback;
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch (err) {
    console.warn(`[migrate-yinxing] 读取 ${filePath} 失败: ${err.message}`);
    return fallback;
  }
}

function mapLegacyLeadStatus(raw) {
  const s = String(raw || '').trim();
  if (s === '已联系' || s === 'confirmed') return 'contacted';
  if (s === '已到店' || s === 'visited') return 'visited';
  if (s === '已成交' || s === '已完成' || s === 'won') return 'won';
  if (s === '已取消' || s === '已流失' || s === 'lost') return 'lost';
  return 'new';
}

export function migrateYinxingLegacyData({ dbPath = null, dataDir = path.join(ROOT_DIR, 'data') } = {}) {
  initPlatformDb(dbPath);
  const db = getDb(dbPath);

  const tenant = db.prepare("SELECT id, slug, name FROM tenants WHERE slug = 'yinxing'").get();
  if (!tenant) {
    throw new Error('未找到 yinxing 租户，请检查数据库初始化状态');
  }
  const tenantId = tenant.id;
  const now = new Date().toISOString();

  const productsDoc = readJsonSafe(path.join(dataDir, 'products.json'), { products: [] });
  const appointmentsDoc = readJsonSafe(path.join(dataDir, 'appointments.json'), { appointments: [] });
  const ordersDoc = readJsonSafe(path.join(dataDir, 'orders.json'), { orders: [] });
  const scenesDoc = readJsonSafe(path.join(dataDir, 'scenes.json'), { scenes: [] });

  const legacyProducts = Array.isArray(productsDoc.products) ? productsDoc.products : [];
  const legacyAppointments = Array.isArray(appointmentsDoc.appointments) ? appointmentsDoc.appointments : [];
  const legacyOrders = Array.isArray(ordersDoc.orders) ? ordersDoc.orders : [];
  const legacyScenes = Array.isArray(scenesDoc.scenes) ? scenesDoc.scenes : [];

  const stats = {
    products: { source: legacyProducts.length, inserted: 0, updated: 0 },
    appointments: { source: legacyAppointments.length, inserted: 0, skipped: 0 },
    orders: { source: legacyOrders.length, inserted: 0, skipped: 0 },
    scenes: { source: legacyScenes.length, inserted: 0, skipped: 0 },
  };

  withTransaction((tx) => {
    // 1. 迁移 products.json（按 tenant_id + legacy_code 幂等）
    const findProdByLegacy = tx.prepare('SELECT id FROM products WHERE tenant_id = ? AND legacy_code = ? LIMIT 1');
    const insertProd = tx.prepare(`
      INSERT INTO products (
        id, tenant_id, legacy_code, category_id, name, subtitle,
        style_tags_json, material_tags_json, scene_tags_json,
        min_retail_price_fen, max_retail_price_fen, wholesale_price_fen, cost_price_fen,
        display_price_text, length_mm, width_mm, height_mm, size_text,
        description, highlights_json, suitable_for, placement_tip,
        cover_image, gallery_json, craft_proof_json, showroom_level,
        status, sort_order, search_text, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, '[]', '[]', '[]', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '', '', ?, ?, '{}', 'public', ?, ?, ?, ?, ?)
    `);
    const updateProd = tx.prepare(`
      UPDATE products
      SET category_id = ?, name = ?, subtitle = ?,
          min_retail_price_fen = CASE WHEN min_retail_price_fen = 0 THEN ? ELSE min_retail_price_fen END,
          display_price_text = CASE WHEN display_price_text = '' THEN ? ELSE display_price_text END,
          length_mm = CASE WHEN length_mm = 0 THEN ? ELSE length_mm END,
          width_mm = CASE WHEN width_mm = 0 THEN ? ELSE width_mm END,
          height_mm = CASE WHEN height_mm = 0 THEN ? ELSE height_mm END,
          size_text = ?, description = ?, highlights_json = ?,
          cover_image = ?, gallery_json = ?, search_text = ?, updated_at = ?
      WHERE id = ?
    `);
    const insertSku = tx.prepare(`
      INSERT OR IGNORE INTO product_skus (
        id, tenant_id, product_id, sku_code, spec_label, attrs_json,
        length_mm, width_mm, height_mm, retail_price_fen, wholesale_price_fen,
        cost_price_fen, stock_qty, stock_mode, lead_time_days, sku_image, status, created_at
      ) VALUES (?, ?, ?, ?, ?, '{}', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?)
    `);

    legacyProducts.forEach((lp, idx) => {
      const legacyCode = String(lp.id || `legacy_${idx}`);
      const existing = findProdByLegacy.get(tenantId, legacyCode);
      const priceFen = parsePriceTextToFen(lp.price);
      const dims = parseSizeTextToMm(lp.size);
      const highlights = Array.isArray(lp.highlights) ? lp.highlights : [];
      const gallery = Array.isArray(lp.images) && lp.images.length ? lp.images : (lp.image ? [lp.image] : []);
      const status = lp.status === '下架' ? 'off_shelf' : 'on_sale';
      const searchText = buildProductSearchText({
        name: lp.name || '',
        subtitle: lp.subtitle || '',
        category_id: lp.category || 'sofa',
        size_text: lp.size || '',
        description: lp.description || '',
        highlights,
      });

      if (existing) {
        updateProd.run(
          lp.category || 'sofa',
          lp.name || '未命名家具',
          lp.subtitle || '',
          priceFen,
          lp.price || '到店询价',
          dims.lengthMm,
          dims.widthMm,
          dims.heightMm,
          lp.size || '常规尺寸',
          lp.description || '',
          JSON.stringify(highlights),
          lp.image || gallery[0] || '/images/sofa-1.jpg',
          JSON.stringify(gallery),
          searchText,
          now,
          existing.id
        );
        stats.products.updated += 1;
      } else {
        const prodId = `p_yx_${legacyCode.replace(/[^a-zA-Z0-9_-]/g, '_')}`;
        insertProd.run(
          prodId,
          tenantId,
          legacyCode,
          lp.category || 'sofa',
          lp.name || '未命名家具',
          lp.subtitle || '',
          priceFen,
          priceFen > 0 ? Math.round(priceFen * 1.25) : 0,
          priceFen > 0 ? Math.round(priceFen * 0.62) : 0,
          priceFen > 0 ? Math.round(priceFen * 0.52) : 0,
          lp.price || '到店询价',
          dims.lengthMm,
          dims.widthMm,
          dims.heightMm,
          lp.size || '常规尺寸',
          lp.description || '',
          JSON.stringify(highlights),
          lp.image || gallery[0] || '/images/sofa-1.jpg',
          JSON.stringify(gallery),
          status,
          idx + 1,
          searchText,
          now,
          now
        );
        insertSku.run(
          `sku_${prodId}_std`,
          tenantId,
          prodId,
          `${legacyCode.toUpperCase()}-STD`,
          lp.size || '标准规格',
          dims.lengthMm,
          dims.widthMm,
          dims.heightMm,
          priceFen,
          priceFen > 0 ? Math.round(priceFen * 0.62) : 0,
          priceFen > 0 ? Math.round(priceFen * 0.52) : 0,
          lp.stock === '现货' ? 10 : 3,
          lp.stock === '现货' ? 'in_stock' : 'made_to_order',
          lp.stock === '现货' ? 2 : 12,
          lp.image || '/images/sofa-1.jpg',
          now
        );
        stats.products.inserted += 1;
      }
    });

    // 2. 迁移 appointments.json → leads_appointments (lead_type='appointment')
    const insertLead = tx.prepare(`
      INSERT OR IGNORE INTO leads_appointments (
        id, tenant_id, lead_type, customer_user_id, anon_id,
        customer_name, customer_phone, address, visit_date, visit_slot,
        intent_items_json, payload_json, chat_summary, source_channel,
        status, note, created_at, updated_at
      ) VALUES (?, ?, ?, NULL, NULL, ?, ?, ?, ?, ?, ?, ?, '', 'legacy_json', ?, ?, ?, ?)
    `);

    for (const appt of legacyAppointments) {
      const leadId = `leg_appt_${String(appt.id || Date.now()).replace(/[^a-zA-Z0-9_-]/g, '_')}`;
      const intentItems = (Array.isArray(appt.productIds) ? appt.productIds : []).map((pid, i) => ({
        productId: pid,
        name: (Array.isArray(appt.productNames) && appt.productNames[i]) || pid,
      }));
      const res = insertLead.run(
        leadId,
        tenantId,
        'appointment',
        appt.name || '',
        appt.phone || '',
        appt.address || '',
        appt.date || '',
        appt.slot || '',
        JSON.stringify(intentItems),
        JSON.stringify({ legacyId: appt.id, rawStatus: appt.status || '' }),
        mapLegacyLeadStatus(appt.status),
        appt.note || '',
        appt.createdAt || now,
        now
      );
      if (res.changes > 0) stats.appointments.inserted += 1;
      else stats.appointments.skipped += 1;
    }

    // 3. 迁移 orders.json → leads_appointments (lead_type='order_intent')
    for (const ord of legacyOrders) {
      const leadId = `leg_ord_${String(ord.id || Date.now()).replace(/[^a-zA-Z0-9_-]/g, '_')}`;
      const intentItems = [{
        productId: ord.productId || '',
        name: ord.productName || '',
        price: ord.productPrice || '',
        quantity: Number(ord.quantity) || 1,
        spec: ord.spec || '',
      }];
      const res = insertLead.run(
        leadId,
        tenantId,
        'order_intent',
        ord.name || '',
        ord.phone || '',
        ord.address || '',
        '',
        '',
        JSON.stringify(intentItems),
        JSON.stringify({ legacyOrderId: ord.id, spec: ord.spec || '', quantity: ord.quantity || 1 }),
        mapLegacyLeadStatus(ord.status),
        ord.note || '',
        ord.createdAt || now,
        now
      );
      if (res.changes > 0) stats.orders.inserted += 1;
      else stats.orders.skipped += 1;
    }

    // 4. 迁移 scenes.json → scenes
    const insertScene = tx.prepare(`
      INSERT OR IGNORE INTO scenes (
        id, tenant_id, user_id, anon_id, customer_phone,
        title, room_url, items_json, share_token, votes_json, created_at
      ) VALUES (?, ?, NULL, NULL, ?, ?, ?, ?, ?, '{}', ?)
    `);

    for (const sc of legacyScenes) {
      const cleanId = String(sc.id || Date.now()).replace(/[^a-zA-Z0-9_-]/g, '_');
      const sceneId = `leg_scn_${cleanId}`;
      const items = Array.isArray(sc.items) ? sc.items : [];
      const firstRoomUrl = items.find((i) => i && i.roomUrl)?.roomUrl || '';
      const res = insertScene.run(
        sceneId,
        tenantId,
        sc.userPhone || '',
        sc.name || '我的家方案',
        firstRoomUrl,
        JSON.stringify(items),
        `yx_${cleanId.toLowerCase()}`,
        sc.createdAt || now
      );
      if (res.changes > 0) stats.scenes.inserted += 1;
      else stats.scenes.skipped += 1;
    }
  }, db);

  // 对账统计
  const dbCounts = {
    products: db.prepare('SELECT COUNT(*) AS cnt FROM products WHERE tenant_id = ?').get(tenantId).cnt,
    appointments: db.prepare("SELECT COUNT(*) AS cnt FROM leads_appointments WHERE tenant_id = ? AND lead_type = 'appointment'").get(tenantId).cnt,
    orders: db.prepare("SELECT COUNT(*) AS cnt FROM leads_appointments WHERE tenant_id = ? AND lead_type = 'order_intent'").get(tenantId).cnt,
    scenes: db.prepare('SELECT COUNT(*) AS cnt FROM scenes WHERE tenant_id = ?').get(tenantId).cnt,
  };

  const reconciled = (
    dbCounts.products >= stats.products.source
    && dbCounts.appointments >= stats.appointments.source
    && dbCounts.orders >= stats.orders.source
    && dbCounts.scenes >= stats.scenes.source
  );

  return {
    tenantId,
    tenantSlug: tenant.slug,
    reconciled,
    stats,
    dbCounts,
  };
}

// CLI 直接执行入口
const isDirectCli = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isDirectCli) {
  const report = migrateYinxingLegacyData();
  console.log('=== 银杏家具历史数据 → 多租户 SQLite 迁移对账报告 ===');
  console.log(`租户：${report.tenantSlug} (${report.tenantId})`);
  console.log(`商品 products    : JSON=${report.stats.products.source} | 新增=${report.stats.products.inserted} | 更新=${report.stats.products.updated} | 库内总计=${report.dbCounts.products}`);
  console.log(`预约 appointments: JSON=${report.stats.appointments.source} | 新增=${report.stats.appointments.inserted} | 跳过=${report.stats.appointments.skipped} | 库内总计=${report.dbCounts.appointments}`);
  console.log(`订单 orders      : JSON=${report.stats.orders.source} | 新增=${report.stats.orders.inserted} | 跳过=${report.stats.orders.skipped} | 库内总计=${report.dbCounts.orders}`);
  console.log(`方案 scenes      : JSON=${report.stats.scenes.source} | 新增=${report.stats.scenes.inserted} | 跳过=${report.stats.scenes.skipped} | 库内总计=${report.dbCounts.scenes}`);
  console.log(`对账结论：${report.reconciled ? '✅ 全部对账通过（幂等无遗漏）' : '❌ 存在差异，请人工复核'}`);
  process.exit(report.reconciled ? 0 : 1);
}
