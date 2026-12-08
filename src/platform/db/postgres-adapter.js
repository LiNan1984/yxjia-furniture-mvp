/**
 * PostgreSQL 16 生产级多租户适配层（RLS 行级安全隔离 + pgvector + 连接池）
 *
 * 定位：
 * - 单机冷启与离线测试继续零依赖使用 Node 22 原生 SQLite WAL（src/platform/db/sqlite.js）；
 * - 当生产环境设置 DB_DRIVER=postgres 且配置 DATABASE_URL（并安装 `pg` 驱动）时，
 *   本模块提供连接池管理、事务级租户 RLS 上下文注入（SET LOCAL app.current_tenant_id）、
 *   以及 SQLite `?` 占位符向 PostgreSQL `$1..$n` 的安全转换工具。
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const PG_SCHEMA_PATH = path.join(__dirname, 'schema.postgres.sql');

let pgPool = null;
let cachedPgModule = null;

/**
 * 将 SQLite 风格 `?` 占位符安全转换为 PostgreSQL `$1, $2, ...`（忽略单引号字符串常量中的问号）
 */
export function convertSqlitePlaceholdersToPg(sql) {
  let out = '';
  let idx = 0;
  let inSingleQuote = false;
  const s = String(sql || '');
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (ch === "'") {
      if (inSingleQuote && s[i + 1] === "'") {
        out += "''";
        i += 1;
        continue;
      }
      inSingleQuote = !inSingleQuote;
      out += ch;
      continue;
    }
    if (!inSingleQuote && ch === '?') {
      idx += 1;
      out += `$${idx}`;
      continue;
    }
    out += ch;
  }
  return out;
}

export function getDbDriverMode() {
  const explicit = String(process.env.DB_DRIVER || '').trim().toLowerCase();
  if (explicit === 'postgres' || explicit === 'postgresql' || explicit === 'pg') return 'postgres';
  return 'sqlite';
}

async function loadPgModule() {
  if (cachedPgModule) return cachedPgModule;
  try {
    const mod = await import('pg');
    cachedPgModule = mod.default || mod;
    return cachedPgModule;
  } catch {
    return null;
  }
}

export async function getPgPool() {
  if (pgPool) return pgPool;
  const connStr = String(process.env.DATABASE_URL || '').trim();
  if (!connStr) {
    throw new Error('未配置 DATABASE_URL，无法初始化 PostgreSQL 16 连接池');
  }
  const pg = await loadPgModule();
  if (!pg || !pg.Pool) {
    throw new Error('尚未安装 pg 驱动，请在生产环境执行 `npm install pg`');
  }
  pgPool = new pg.Pool({
    connectionString: connStr,
    max: Math.max(4, Number(process.env.PG_POOL_MAX) || 20),
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 8_000,
  });
  return pgPool;
}

/**
 * 在强制租户 RLS 事务中执行查询/写入（数据库内核级防越权）
 */
export async function withTenantPg(tenantId, fn, { isPlatformAdmin = false } = {}) {
  const pool = await getPgPool();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query("SELECT set_config('app.current_tenant_id', $1, true)", [String(tenantId || '')]);
    await client.query("SELECT set_config('app.is_platform_admin', $1, true)", [isPlatformAdmin ? 'true' : 'false']);

    const wrappedClient = {
      raw: client,
      query: (sql, params = []) => client.query(convertSqlitePlaceholdersToPg(sql), params),
      get: async (sql, params = []) => {
        const res = await client.query(convertSqlitePlaceholdersToPg(sql), params);
        return res.rows[0] || null;
      },
      all: async (sql, params = []) => {
        const res = await client.query(convertSqlitePlaceholdersToPg(sql), params);
        return res.rows;
      },
    };

    const result = await fn(wrappedClient);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch { /* ignore */ }
    throw err;
  } finally {
    client.release();
  }
}

/**
 * 检查 PostgreSQL 16 生产切换就绪度（DDL 完整性 + 驱动 + 连通性）
 */
export async function checkPostgresReadiness() {
  const schemaExists = fs.existsSync(PG_SCHEMA_PATH);
  const schemaSql = schemaExists ? fs.readFileSync(PG_SCHEMA_PATH, 'utf8') : '';
  const rlsPolicyCount = (schemaSql.match(/CREATE POLICY\s+/gi) || []).length;
  const tableCount = (schemaSql.match(/CREATE TABLE IF NOT EXISTS\s+/gi) || []).length;
  const hasPgDriver = Boolean(await loadPgModule());
  const hasDatabaseUrl = Boolean(String(process.env.DATABASE_URL || '').trim());

  let connected = false;
  let serverVersion = '';
  let error = '';

  if (hasPgDriver && hasDatabaseUrl) {
    try {
      const pool = await getPgPool();
      const res = await pool.query('SELECT version() AS v');
      connected = true;
      serverVersion = String(res.rows?.[0]?.v || '').slice(0, 80);
    } catch (err) {
      error = err?.message || '连接 PostgreSQL 失败';
    }
  }

  return {
    activeDriver: getDbDriverMode(),
    schemaExists,
    tableCount,
    rlsPolicyCount,
    hasPgDriver,
    hasDatabaseUrl,
    connected,
    serverVersion,
    error: error || undefined,
  };
}

export async function closePgPool() {
  if (pgPool) {
    await pgPool.end().catch(() => {});
    pgPool = null;
  }
}

export default {
  PG_SCHEMA_PATH,
  convertSqlitePlaceholdersToPg,
  getDbDriverMode,
  getPgPool,
  withTenantPg,
  checkPostgresReadiness,
  closePgPool,
};
