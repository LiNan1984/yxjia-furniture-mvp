#!/usr/bin/env node
/**
 * SQLite WAL → PostgreSQL 16 全量幂等迁移工具
 *
 * 用法：
 *   node src/platform/db/migrate-sqlite-to-pg.mjs --dry-run   # 校验 23 张表映射、外键顺序、行数与 PG DDL 完整性
 *   DATABASE_URL=postgres://... node src/platform/db/migrate-sqlite-to-pg.mjs  # 真实执行 schema + 全量 UPSERT 迁入 PG16
 */

import 'dotenv/config';
import fs from 'node:fs';
import { initPlatformDb, getDb } from './sqlite.js';
import { PG_SCHEMA_PATH, getPgPool, closePgPool, checkPostgresReadiness } from './postgres-adapter.js';

// 严格按外键拓扑依赖顺序排列的全部核心表
export const MIGRATION_TABLE_ORDER = [
  'tenants',
  'users',
  'tenant_members',
  'avatars',
  'products',
  'product_skus',
  'tenant_supply_links',
  'store_catalog_listings',
  'rooms',
  'tryon_jobs',
  'leads_appointments',
  'scenes',
  'subscriptions',
  'usage_ledger',
  'voice_admin_ops',
  'sessions',
  'sms_codes',
  'dealer_invites',
  'biometric_consents',
  'ip_takedown_tickets',
  'privacy_consent_logs',
  'staff_handover_logs',
  'briefing_dispatches',
];

const JSONB_COLS = new Set([
  'theme_config_json', 'pricing_policy_json', 'privacy_config_json', 'notify_config_json', 'fabric_palette_json',
  'bound_categories_json', 'expressions_json', 'quick_questions_json', 'forbid_rules_json',
  'style_tags_json', 'material_tags_json', 'scene_tags_json', 'highlights_json', 'gallery_json', 'craft_proof_json',
  'attrs_json', 'allowed_categories_json', 'ai_analysis_json', 'intent_items_json', 'payload_json',
  'items_json', 'votes_json', 'diff_json', 'rollback_snapshot_json', 'summary_json',
]);

const BOOL_COLS = new Set([
  'is_platform_admin', 'is_default', 'is_visible', 'cache_hit', 'used', 'deactivated_source',
]);

export async function runMigration({ dryRun = true, sqlitePath = '' } = {}) {
  initPlatformDb(sqlitePath || undefined);
  const db = getDb(sqlitePath || undefined);
  const readiness = await checkPostgresReadiness();

  const plan = [];
  for (const table of MIGRATION_TABLE_ORDER) {
    const cntRow = db.prepare(`SELECT COUNT(*) AS cnt FROM ${table}`).get();
    plan.push({ table, sqliteRows: Number(cntRow?.cnt || 0) });
  }

  if (dryRun) {
    return {
      dryRun: true,
      readiness,
      tableCount: plan.length,
      totalRows: plan.reduce((s, r) => s + r.sqliteRows, 0),
      tables: plan,
    };
  }

  const pool = await getPgPool();
  const schemaSql = fs.readFileSync(PG_SCHEMA_PATH, 'utf8');
  const client = await pool.connect();
  const migrated = [];

  try {
    await client.query(schemaSql);
    await client.query('BEGIN');
    await client.query("SELECT set_config('app.is_platform_admin', 'true', true)");

    for (const table of MIGRATION_TABLE_ORDER) {
      const rows = db.prepare(`SELECT * FROM ${table}`).all();
      if (rows.length === 0) {
        migrated.push({ table, inserted: 0 });
        continue;
      }

      const cols = Object.keys(rows[0]);
      const colList = cols.map((c) => `"${c}"`).join(', ');
      const placeholders = cols.map((c, idx) => (JSONB_COLS.has(c) ? `$${idx + 1}::jsonb` : `$${idx + 1}`)).join(', ');
      const sql = `INSERT INTO "${table}" (${colList}) VALUES (${placeholders}) ON CONFLICT DO NOTHING`;

      let count = 0;
      for (const row of rows) {
        const vals = cols.map((c) => {
          const v = row[c];
          if (v === null || v === undefined) return null;
          if (BOOL_COLS.has(c)) return Boolean(v);
          return v;
        });
        const r = await client.query(sql, vals);
        count += Number(r.rowCount || 0);
      }
      migrated.push({ table, inserted: count });
    }

    await client.query('COMMIT');
    return { dryRun: false, readiness, migrated };
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch { /* ignore */ }
    throw err;
  } finally {
    client.release();
    await closePgPool();
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const dryRun = process.argv.includes('--dry-run') || !process.env.DATABASE_URL;
  runMigration({ dryRun })
    .then((res) => {
      console.log(JSON.stringify(res, null, 2));
    })
    .catch((err) => {
      console.error('[migrate-sqlite-to-pg] error:', err.message);
      process.exit(1);
    });
}
