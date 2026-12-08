-- =============================================================================
-- 家具 AI 导购多租户平台 — 生产级 PostgreSQL 16 DDL
-- 包含：pgvector + pg_trgm 混合检索索引、上下游授权换肤模型、RLS 行级多租户强隔离
-- =============================================================================

BEGIN;

CREATE EXTENSION IF NOT EXISTS pgcrypto;
CREATE EXTENSION IF NOT EXISTS vector;
CREATE EXTENSION IF NOT EXISTS pg_trgm;

-- 统一 updated_at 自动触发器
CREATE OR REPLACE FUNCTION platform_set_updated_at()
RETURNS TRIGGER AS $$
BEGIN
  NEW.updated_at = NOW();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

-- 辅助函数：读取当前事务上下文绑定的租户与平台超管标识
CREATE OR REPLACE FUNCTION app_current_tenant_id()
RETURNS TEXT AS $$
  SELECT NULLIF(current_setting('app.current_tenant_id', true), '');
$$ LANGUAGE sql STABLE;

CREATE OR REPLACE FUNCTION app_is_platform_admin()
RETURNS BOOLEAN AS $$
  SELECT COALESCE(current_setting('app.is_platform_admin', true), 'false') = 'true';
$$ LANGUAGE sql STABLE;

-- -----------------------------------------------------------------------------
-- 1. 租户主表（工厂 / 零售门店 / 混合展厅）
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS tenants (
  id                  TEXT PRIMARY KEY,
  slug                TEXT NOT NULL UNIQUE,
  custom_domain       TEXT UNIQUE,
  name                TEXT NOT NULL,
  slogan              TEXT NOT NULL DEFAULT '',
  tenant_type         TEXT NOT NULL DEFAULT 'retailer' CHECK (tenant_type IN ('factory', 'retailer', 'hybrid')),
  industry_belt       TEXT NOT NULL DEFAULT '',
  city                TEXT NOT NULL DEFAULT '',
  status              TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('pending_review', 'active', 'suspended')),
  verify_status       TEXT NOT NULL DEFAULT 'verified',
  contact_phone       TEXT NOT NULL DEFAULT '',
  contact_wechat      TEXT NOT NULL DEFAULT '',
  address             TEXT NOT NULL DEFAULT '',
  business_hours      TEXT NOT NULL DEFAULT '09:00 - 20:00',
  theme_config_json   JSONB NOT NULL DEFAULT '{}'::jsonb,
  pricing_policy_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  privacy_config_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  notify_config_json  JSONB NOT NULL DEFAULT '{}'::jsonb,
  fabric_palette_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_pg_tenants_status ON tenants (status, tenant_type);
DROP TRIGGER IF EXISTS trg_tenants_updated_at ON tenants;
CREATE TRIGGER trg_tenants_updated_at BEFORE UPDATE ON tenants
FOR EACH ROW EXECUTE FUNCTION platform_set_updated_at();

-- -----------------------------------------------------------------------------
-- 2. 全局用户表与 3. 租户成员 RBAC 表
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS users (
  id                TEXT PRIMARY KEY,
  phone             TEXT NOT NULL UNIQUE,
  password_hash     TEXT NOT NULL,
  nickname          TEXT NOT NULL DEFAULT '',
  avatar_url        TEXT NOT NULL DEFAULT '',
  is_platform_admin BOOLEAN NOT NULL DEFAULT FALSE,
  status            TEXT NOT NULL DEFAULT 'active',
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS tenant_members (
  id              TEXT PRIMARY KEY,
  tenant_id       TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  user_id         TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role            TEXT NOT NULL CHECK (role IN ('owner', 'operator', 'guide', 'dealer')),
  dealer_tier     TEXT NOT NULL DEFAULT '',
  dealer_company  TEXT NOT NULL DEFAULT '',
  status          TEXT NOT NULL DEFAULT 'active',
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (tenant_id, user_id)
);

CREATE INDEX IF NOT EXISTS idx_pg_members_user ON tenant_members (user_id, status);
CREATE INDEX IF NOT EXISTS idx_pg_members_tenant_role ON tenant_members (tenant_id, role, status);

-- -----------------------------------------------------------------------------
-- 4. 多岗品牌 AI 形象资产包表
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS avatars (
  id                    TEXT PRIMARY KEY,
  tenant_id             TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  name                  TEXT NOT NULL,
  role_title            TEXT NOT NULL DEFAULT '',
  role_type             TEXT NOT NULL DEFAULT 'retail_guide' CHECK (role_type IN ('retail_guide', 'b2b_manager', 'after_sales')),
  style_track           TEXT NOT NULL DEFAULT 'friendly' CHECK (style_track IN ('friendly', 'editorial_portrait', 'kinfolk_minimal', 'craft_seal', 'mascot')),
  status                TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('draft', 'active', 'archived')),
  is_default            BOOLEAN NOT NULL DEFAULT FALSE,
  bound_categories_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  portrait_url          TEXT NOT NULL DEFAULT '',
  avatar_thumb_url      TEXT NOT NULL DEFAULT '',
  expressions_json      JSONB NOT NULL DEFAULT '{}'::jsonb,
  persona_prompt        TEXT NOT NULL DEFAULT '',
  greeting_text         TEXT NOT NULL DEFAULT '',
  quick_questions_json  JSONB NOT NULL DEFAULT '[]'::jsonb,
  forbid_rules_json     JSONB NOT NULL DEFAULT '[]'::jsonb,
  voice_provider        TEXT NOT NULL DEFAULT 'doubao',
  voice_id              TEXT NOT NULL DEFAULT 'zh_female_warm',
  dialect               TEXT NOT NULL DEFAULT 'mandarin',
  cloned_voice_sample   TEXT NOT NULL DEFAULT '',
  speech_rate           REAL NOT NULL DEFAULT 1.0,
  bundle_version        INTEGER NOT NULL DEFAULT 1,
  created_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at            TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_pg_avatars_tenant_status ON avatars (tenant_id, status, is_default);
DROP TRIGGER IF EXISTS trg_avatars_updated_at ON avatars;
CREATE TRIGGER trg_avatars_updated_at BEFORE UPDATE ON avatars
FOR EACH ROW EXECUTE FUNCTION platform_set_updated_at();

-- -----------------------------------------------------------------------------
-- 5. 商品 SPU 表（支持 pgvector 语义向量 + pg_trgm 词法混合检索）
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS products (
  id                   TEXT PRIMARY KEY,
  tenant_id            TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  legacy_code          TEXT,
  category_id          TEXT NOT NULL DEFAULT 'sofa',
  name                 TEXT NOT NULL,
  subtitle             TEXT NOT NULL DEFAULT '',
  style_tags_json      JSONB NOT NULL DEFAULT '[]'::jsonb,
  material_tags_json   JSONB NOT NULL DEFAULT '[]'::jsonb,
  scene_tags_json      JSONB NOT NULL DEFAULT '[]'::jsonb,
  min_retail_price_fen BIGINT NOT NULL DEFAULT 0,
  max_retail_price_fen BIGINT NOT NULL DEFAULT 0,
  wholesale_price_fen  BIGINT NOT NULL DEFAULT 0,
  cost_price_fen       BIGINT NOT NULL DEFAULT 0,
  display_price_text   TEXT NOT NULL DEFAULT '',
  length_mm            INTEGER NOT NULL DEFAULT 0,
  width_mm             INTEGER NOT NULL DEFAULT 0,
  height_mm            INTEGER NOT NULL DEFAULT 0,
  size_text            TEXT NOT NULL DEFAULT '',
  description          TEXT NOT NULL DEFAULT '',
  highlights_json      JSONB NOT NULL DEFAULT '[]'::jsonb,
  suitable_for         TEXT NOT NULL DEFAULT '',
  placement_tip        TEXT NOT NULL DEFAULT '',
  cover_image          TEXT NOT NULL DEFAULT '',
  gallery_json         JSONB NOT NULL DEFAULT '[]'::jsonb,
  craft_proof_json     JSONB NOT NULL DEFAULT '{}'::jsonb,
  showroom_level       TEXT NOT NULL DEFAULT 'public' CHECK (showroom_level IN ('public', 'passcode', 'vip_dealer')),
  status               TEXT NOT NULL DEFAULT 'on_sale' CHECK (status IN ('draft', 'on_sale', 'off_shelf')),
  sort_order           INTEGER NOT NULL DEFAULT 100,
  search_text          TEXT NOT NULL DEFAULT '',
  embedding            vector(1024),
  created_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at           TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_pg_products_tenant_cat ON products (tenant_id, category_id, status, sort_order);
CREATE INDEX IF NOT EXISTS idx_pg_products_tenant_legacy ON products (tenant_id, legacy_code);
CREATE INDEX IF NOT EXISTS idx_pg_products_tenant_price ON products (tenant_id, min_retail_price_fen, length_mm);
CREATE INDEX IF NOT EXISTS idx_pg_products_search_trgm ON products USING gin (search_text gin_trgm_ops);
CREATE INDEX IF NOT EXISTS idx_pg_products_embedding_hnsw ON products USING hnsw (embedding vector_cosine_ops);

DROP TRIGGER IF EXISTS trg_products_updated_at ON products;
CREATE TRIGGER trg_products_updated_at BEFORE UPDATE ON products
FOR EACH ROW EXECUTE FUNCTION platform_set_updated_at();

-- -----------------------------------------------------------------------------
-- 6. 商品 SKU 规格表
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS product_skus (
  id                  TEXT PRIMARY KEY,
  tenant_id           TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  product_id          TEXT NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  sku_code            TEXT NOT NULL,
  spec_label          TEXT NOT NULL DEFAULT '',
  attrs_json          JSONB NOT NULL DEFAULT '{}'::jsonb,
  length_mm           INTEGER NOT NULL DEFAULT 0,
  width_mm            INTEGER NOT NULL DEFAULT 0,
  height_mm           INTEGER NOT NULL DEFAULT 0,
  retail_price_fen    BIGINT NOT NULL DEFAULT 0,
  wholesale_price_fen BIGINT NOT NULL DEFAULT 0,
  cost_price_fen      BIGINT NOT NULL DEFAULT 0,
  stock_qty           INTEGER NOT NULL DEFAULT 0,
  stock_mode          TEXT NOT NULL DEFAULT 'in_stock',
  lead_time_days      INTEGER NOT NULL DEFAULT 7,
  sku_image           TEXT NOT NULL DEFAULT '',
  status              TEXT NOT NULL DEFAULT 'active',
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_pg_skus_tenant_product ON product_skus (tenant_id, product_id, status);

-- -----------------------------------------------------------------------------
-- 7. 上下游供货授权表 & 8. 下游门店认领选品加价覆写表
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS tenant_supply_links (
  id                      TEXT PRIMARY KEY,
  factory_tenant_id       TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  retailer_tenant_id      TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  invite_code             TEXT NOT NULL DEFAULT '',
  status                  TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('pending', 'active', 'revoked')),
  default_markup_ratio    NUMERIC(6,3) NOT NULL DEFAULT 1.800,
  price_rounding          TEXT NOT NULL DEFAULT 'end_99' CHECK (price_rounding IN ('none', 'round_100', 'end_99')),
  allowed_categories_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  ai_cost_payer           TEXT NOT NULL DEFAULT 'retailer' CHECK (ai_cost_payer IN ('retailer', 'factory_subsidy')),
  created_at              TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (factory_tenant_id, retailer_tenant_id)
);

CREATE INDEX IF NOT EXISTS idx_pg_supply_retailer ON tenant_supply_links (retailer_tenant_id, status);
CREATE INDEX IF NOT EXISTS idx_pg_supply_factory ON tenant_supply_links (factory_tenant_id, status);

CREATE TABLE IF NOT EXISTS store_catalog_listings (
  id                 TEXT PRIMARY KEY,
  retailer_tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  factory_tenant_id  TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  source_product_id  TEXT NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  is_visible         BOOLEAN NOT NULL DEFAULT TRUE,
  custom_name        TEXT NOT NULL DEFAULT '',
  custom_retail_fen  BIGINT,
  custom_price_text  TEXT NOT NULL DEFAULT '',
  sort_order         INTEGER NOT NULL DEFAULT 100,
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (retailer_tenant_id, source_product_id)
);

CREATE INDEX IF NOT EXISTS idx_pg_listings_retailer ON store_catalog_listings (retailer_tenant_id, is_visible, sort_order);
CREATE INDEX IF NOT EXISTS idx_pg_listings_source ON store_catalog_listings (source_product_id);
DROP TRIGGER IF EXISTS trg_listings_updated_at ON store_catalog_listings;
CREATE TRIGGER trg_listings_updated_at BEFORE UPDATE ON store_catalog_listings
FOR EACH ROW EXECUTE FUNCTION platform_set_updated_at();

-- -----------------------------------------------------------------------------
-- 9. 客户私有房间图 & 10. 异步试摆任务与缓存表
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS rooms (
  id               TEXT PRIMARY KEY,
  tenant_id        TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  user_id          TEXT,
  anon_id          TEXT,
  room_type        TEXT NOT NULL DEFAULT 'living_room',
  image_url        TEXT NOT NULL,
  image_sha256     TEXT NOT NULL,
  width            INTEGER NOT NULL DEFAULT 0,
  height           INTEGER NOT NULL DEFAULT 0,
  ai_analysis_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  expires_at       TIMESTAMPTZ,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_pg_rooms_tenant_sha ON rooms (tenant_id, image_sha256);

CREATE TABLE IF NOT EXISTS tryon_jobs (
  id                TEXT PRIMARY KEY,
  tenant_id         TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  user_id           TEXT,
  anon_id           TEXT,
  source_product_id TEXT,
  product_id        TEXT,
  sku_id            TEXT,
  room_id           TEXT,
  room_url          TEXT NOT NULL DEFAULT '',
  product_image_url TEXT NOT NULL DEFAULT '',
  preset_id         TEXT NOT NULL DEFAULT '',
  custom_prompt     TEXT NOT NULL DEFAULT '',
  cache_key         TEXT NOT NULL,
  cache_hit         BOOLEAN NOT NULL DEFAULT FALSE,
  quality_tier      TEXT NOT NULL DEFAULT 'standard',
  status            TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running', 'completed', 'failed')),
  progress_pct      INTEGER NOT NULL DEFAULT 0,
  stage_text        TEXT NOT NULL DEFAULT '',
  provider          TEXT NOT NULL DEFAULT '',
  model_id          TEXT NOT NULL DEFAULT '',
  result_image_url  TEXT NOT NULL DEFAULT '',
  result_grade      TEXT NOT NULL DEFAULT '',
  size_check_text   TEXT NOT NULL DEFAULT '',
  error_message     TEXT NOT NULL DEFAULT '',
  cost_micro_cny    BIGINT NOT NULL DEFAULT 0,
  latency_ms        INTEGER NOT NULL DEFAULT 0,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  finished_at       TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_pg_tryon_cache ON tryon_jobs (tenant_id, cache_key, status);
CREATE INDEX IF NOT EXISTS idx_pg_tryon_tenant_created ON tryon_jobs (tenant_id, created_at DESC);

-- -----------------------------------------------------------------------------
-- 11. CRM 线索与预约表 & 12. 家庭方案与投票表
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS leads_appointments (
  id                TEXT PRIMARY KEY,
  tenant_id         TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  lead_type         TEXT NOT NULL DEFAULT 'appointment' CHECK (lead_type IN ('appointment', 'swatch_sample', 'live_walk', 'spec_confirm', 'order_intent', 'tryon_radar')),
  customer_user_id  TEXT,
  anon_id           TEXT,
  customer_name     TEXT NOT NULL DEFAULT '',
  customer_phone    TEXT NOT NULL DEFAULT '',
  address           TEXT NOT NULL DEFAULT '',
  visit_date        TEXT NOT NULL DEFAULT '',
  visit_slot        TEXT NOT NULL DEFAULT '',
  intent_items_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  payload_json      JSONB NOT NULL DEFAULT '{}'::jsonb,
  chat_summary      TEXT NOT NULL DEFAULT '',
  source_channel    TEXT NOT NULL DEFAULT 'h5',
  status            TEXT NOT NULL DEFAULT 'new' CHECK (status IN ('new', 'contacted', 'visited', 'won', 'lost')),
  note              TEXT NOT NULL DEFAULT '',
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_pg_leads_tenant_status ON leads_appointments (tenant_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_pg_leads_tenant_type ON leads_appointments (tenant_id, lead_type, created_at DESC);
DROP TRIGGER IF EXISTS trg_leads_updated_at ON leads_appointments;
CREATE TRIGGER trg_leads_updated_at BEFORE UPDATE ON leads_appointments
FOR EACH ROW EXECUTE FUNCTION platform_set_updated_at();

CREATE TABLE IF NOT EXISTS scenes (
  id             TEXT PRIMARY KEY,
  tenant_id      TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  user_id        TEXT,
  anon_id        TEXT,
  customer_phone TEXT NOT NULL DEFAULT '',
  title          TEXT NOT NULL DEFAULT '',
  room_url       TEXT NOT NULL DEFAULT '',
  items_json     JSONB NOT NULL DEFAULT '[]'::jsonb,
  share_token    TEXT UNIQUE,
  votes_json     JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_pg_scenes_tenant_created ON scenes (tenant_id, created_at DESC);

-- -----------------------------------------------------------------------------
-- 13. 订阅套餐与配额池 & 14. 不可变算力计费账本 & 15. 语音管店审计回滚表
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS subscriptions (
  id                  TEXT PRIMARY KEY,
  tenant_id           TEXT NOT NULL UNIQUE REFERENCES tenants(id) ON DELETE CASCADE,
  plan_code           TEXT NOT NULL DEFAULT 'trial' CHECK (plan_code IN ('trial', 'store_398', 'standard_2480', 'factory_6800', 'flagship_19800')),
  status              TEXT NOT NULL DEFAULT 'active',
  annual_price_fen    BIGINT NOT NULL DEFAULT 0,
  quota_tryon_total   INTEGER NOT NULL DEFAULT 50,
  quota_tryon_used    INTEGER NOT NULL DEFAULT 0,
  quota_chat_total    INTEGER NOT NULL DEFAULT 2000,
  quota_chat_used     INTEGER NOT NULL DEFAULT 0,
  quota_sku_limit     INTEGER NOT NULL DEFAULT 30,
  quota_avatar_limit  INTEGER NOT NULL DEFAULT 1,
  addon_tryon_balance INTEGER NOT NULL DEFAULT 0,
  period_start        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  period_end          TIMESTAMPTZ NOT NULL,
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

DROP TRIGGER IF EXISTS trg_subscriptions_updated_at ON subscriptions;
CREATE TRIGGER trg_subscriptions_updated_at BEFORE UPDATE ON subscriptions
FOR EACH ROW EXECUTE FUNCTION platform_set_updated_at();

CREATE TABLE IF NOT EXISTS usage_ledger (
  id                  BIGSERIAL PRIMARY KEY,
  tenant_id           TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  event_type          TEXT NOT NULL,
  ref_id              TEXT NOT NULL DEFAULT '',
  provider            TEXT NOT NULL DEFAULT '',
  model_id            TEXT NOT NULL DEFAULT '',
  units               NUMERIC(10,3) NOT NULL DEFAULT 1,
  unit_type           TEXT NOT NULL DEFAULT 'call',
  upstream_cost_micro BIGINT NOT NULL DEFAULT 0,
  billed_quota_delta  INTEGER NOT NULL DEFAULT 0,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_pg_usage_tenant_created ON usage_ledger (tenant_id, created_at DESC);

CREATE TABLE IF NOT EXISTS voice_admin_ops (
  id                     TEXT PRIMARY KEY,
  tenant_id              TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  actor_user_id          TEXT,
  raw_command            TEXT NOT NULL,
  diff_json              JSONB NOT NULL DEFAULT '[]'::jsonb,
  rollback_snapshot_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  status                 TEXT NOT NULL DEFAULT 'preview' CHECK (status IN ('preview', 'applied', 'undone')),
  created_at             TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  applied_at             TIMESTAMPTZ,
  expires_at             TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_pg_voice_ops_tenant ON voice_admin_ops (tenant_id, status, created_at DESC);

-- -----------------------------------------------------------------------------
-- 16. 鉴权会话 / 短信验证码 / 经销商授权邀请码
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS sessions (
  token      TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  tenant_id  TEXT,
  scope      TEXT NOT NULL CHECK (scope IN ('customer', 'studio', 'ops')),
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_pg_sessions_user ON sessions (user_id, scope);

CREATE TABLE IF NOT EXISTS sms_codes (
  id         BIGSERIAL PRIMARY KEY,
  phone      TEXT NOT NULL,
  code       TEXT NOT NULL,
  purpose    TEXT NOT NULL DEFAULT 'login',
  expires_at TIMESTAMPTZ NOT NULL,
  used       BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_pg_sms_phone_purpose ON sms_codes (phone, purpose, created_at DESC);

CREATE TABLE IF NOT EXISTS dealer_invites (
  code                 TEXT PRIMARY KEY,
  factory_tenant_id    TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  default_markup_ratio NUMERIC(6,3) NOT NULL DEFAULT 1.800,
  ai_cost_payer        TEXT NOT NULL DEFAULT 'retailer' CHECK (ai_cost_payer IN ('retailer', 'factory_subsidy')),
  max_uses             INTEGER NOT NULL DEFAULT 50,
  used_count           INTEGER NOT NULL DEFAULT 0,
  expires_at           TIMESTAMPTZ,
  created_at           TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- =============================================================================
-- 行级安全策略（RLS）：数据库内核级强制多租户隔离（防代码漏写 WHERE 越权）
-- =============================================================================
ALTER TABLE tenant_members         ENABLE ROW LEVEL SECURITY;
ALTER TABLE avatars                ENABLE ROW LEVEL SECURITY;
ALTER TABLE products               ENABLE ROW LEVEL SECURITY;
ALTER TABLE product_skus           ENABLE ROW LEVEL SECURITY;
ALTER TABLE tenant_supply_links    ENABLE ROW LEVEL SECURITY;
ALTER TABLE store_catalog_listings ENABLE ROW LEVEL SECURITY;
ALTER TABLE rooms                  ENABLE ROW LEVEL SECURITY;
ALTER TABLE tryon_jobs             ENABLE ROW LEVEL SECURITY;
ALTER TABLE leads_appointments     ENABLE ROW LEVEL SECURITY;
ALTER TABLE scenes                 ENABLE ROW LEVEL SECURITY;
ALTER TABLE subscriptions          ENABLE ROW LEVEL SECURITY;
ALTER TABLE usage_ledger           ENABLE ROW LEVEL SECURITY;
ALTER TABLE voice_admin_ops        ENABLE ROW LEVEL SECURITY;
ALTER TABLE dealer_invites         ENABLE ROW LEVEL SECURITY;

-- 私有租户强隔离表（严格 tenant_id = app_current_tenant_id()，上游工厂永远看不到下游线索/房间图/试摆）
CREATE POLICY rls_tenant_members ON tenant_members
  USING (app_is_platform_admin() OR tenant_id = app_current_tenant_id())
  WITH CHECK (app_is_platform_admin() OR tenant_id = app_current_tenant_id());

CREATE POLICY rls_avatars ON avatars
  USING (app_is_platform_admin() OR tenant_id = app_current_tenant_id())
  WITH CHECK (app_is_platform_admin() OR tenant_id = app_current_tenant_id());

CREATE POLICY rls_rooms ON rooms
  USING (app_is_platform_admin() OR tenant_id = app_current_tenant_id())
  WITH CHECK (app_is_platform_admin() OR tenant_id = app_current_tenant_id());

CREATE POLICY rls_tryon_jobs ON tryon_jobs
  USING (app_is_platform_admin() OR tenant_id = app_current_tenant_id())
  WITH CHECK (app_is_platform_admin() OR tenant_id = app_current_tenant_id());

CREATE POLICY rls_leads_appointments ON leads_appointments
  USING (app_is_platform_admin() OR tenant_id = app_current_tenant_id())
  WITH CHECK (app_is_platform_admin() OR tenant_id = app_current_tenant_id());

CREATE POLICY rls_scenes ON scenes
  USING (app_is_platform_admin() OR tenant_id = app_current_tenant_id())
  WITH CHECK (app_is_platform_admin() OR tenant_id = app_current_tenant_id());

CREATE POLICY rls_subscriptions ON subscriptions
  USING (app_is_platform_admin() OR tenant_id = app_current_tenant_id())
  WITH CHECK (app_is_platform_admin() OR tenant_id = app_current_tenant_id());

CREATE POLICY rls_usage_ledger ON usage_ledger
  USING (app_is_platform_admin() OR tenant_id = app_current_tenant_id())
  WITH CHECK (app_is_platform_admin() OR tenant_id = app_current_tenant_id());

CREATE POLICY rls_voice_admin_ops ON voice_admin_ops
  USING (app_is_platform_admin() OR tenant_id = app_current_tenant_id())
  WITH CHECK (app_is_platform_admin() OR tenant_id = app_current_tenant_id());

CREATE POLICY rls_dealer_invites ON dealer_invites
  USING (app_is_platform_admin() OR factory_tenant_id = app_current_tenant_id())
  WITH CHECK (app_is_platform_admin() OR factory_tenant_id = app_current_tenant_id());

-- 商品表：自有可读写 + 已授权下游门店只读认领源商品（写入仍锁死归属租户）
CREATE POLICY rls_products_select ON products FOR SELECT
  USING (
    app_is_platform_admin()
    OR tenant_id = app_current_tenant_id()
    OR EXISTS (
      SELECT 1
      FROM store_catalog_listings l
      JOIN tenant_supply_links s
        ON s.factory_tenant_id = l.factory_tenant_id
       AND s.retailer_tenant_id = l.retailer_tenant_id
       AND s.status = 'active'
      WHERE l.source_product_id = products.id
        AND l.retailer_tenant_id = app_current_tenant_id()
        AND l.is_visible = TRUE
        AND products.status = 'on_sale'
    )
  );

CREATE POLICY rls_products_write ON products FOR ALL
  USING (app_is_platform_admin() OR tenant_id = app_current_tenant_id())
  WITH CHECK (app_is_platform_admin() OR tenant_id = app_current_tenant_id());

CREATE POLICY rls_product_skus ON product_skus
  USING (app_is_platform_admin() OR tenant_id = app_current_tenant_id())
  WITH CHECK (app_is_platform_admin() OR tenant_id = app_current_tenant_id());

-- 供货链接与选品表：工厂与对应门店双侧可见，选品改价仅归属门店可写
CREATE POLICY rls_supply_links ON tenant_supply_links
  USING (
    app_is_platform_admin()
    OR factory_tenant_id = app_current_tenant_id()
    OR retailer_tenant_id = app_current_tenant_id()
  )
  WITH CHECK (
    app_is_platform_admin()
    OR factory_tenant_id = app_current_tenant_id()
    OR retailer_tenant_id = app_current_tenant_id()
  );

CREATE POLICY rls_store_listings ON store_catalog_listings
  USING (
    app_is_platform_admin()
    OR retailer_tenant_id = app_current_tenant_id()
    OR factory_tenant_id = app_current_tenant_id()
  )
  WITH CHECK (
    app_is_platform_admin()
    OR retailer_tenant_id = app_current_tenant_id()
  );

-- ============================================================================
-- 合规审计底表：声音/肖像授权留痕、外观专利避风港工单、个保法单独同意日志
-- ============================================================================
CREATE TABLE IF NOT EXISTS biometric_consents (
  id             TEXT PRIMARY KEY,
  tenant_id      TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  avatar_id      TEXT REFERENCES avatars(id) ON DELETE SET NULL,
  subject_name   TEXT NOT NULL,
  subject_phone  TEXT NOT NULL DEFAULT '',
  consent_type   TEXT NOT NULL CHECK (consent_type IN ('voice_clone', 'portrait_likeness', 'both')),
  proof_hash     TEXT NOT NULL,
  status         TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked')),
  consented_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  revoked_at     TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS ip_takedown_tickets (
  id                TEXT PRIMARY KEY,
  tenant_id         TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  product_id        TEXT REFERENCES products(id) ON DELETE SET NULL,
  complainant_name  TEXT NOT NULL,
  patent_no         TEXT NOT NULL DEFAULT '',
  evidence_summary  TEXT NOT NULL DEFAULT '',
  status            TEXT NOT NULL DEFAULT 'received' CHECK (status IN ('received', 'hidden', 'counter_notified', 'resolved', 'restored')),
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS privacy_consent_logs (
  id             TEXT PRIMARY KEY,
  tenant_id      TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  user_id        TEXT REFERENCES users(id) ON DELETE SET NULL,
  anon_id        TEXT NOT NULL DEFAULT '',
  consent_scope  TEXT NOT NULL DEFAULT 'room_photo_tryon',
  policy_version TEXT NOT NULL DEFAULT 'v1.0',
  consented_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE biometric_consents ENABLE ROW LEVEL SECURITY;
ALTER TABLE ip_takedown_tickets ENABLE ROW LEVEL SECURITY;
ALTER TABLE privacy_consent_logs ENABLE ROW LEVEL SECURITY;

CREATE POLICY rls_biometric_consents ON biometric_consents
  USING (app_is_platform_admin() OR tenant_id = app_current_tenant_id())
  WITH CHECK (app_is_platform_admin() OR tenant_id = app_current_tenant_id());

CREATE POLICY rls_ip_takedown_tickets ON ip_takedown_tickets
  USING (app_is_platform_admin() OR tenant_id = app_current_tenant_id())
  WITH CHECK (app_is_platform_admin() OR tenant_id = app_current_tenant_id());

CREATE POLICY rls_privacy_consent_logs ON privacy_consent_logs
  USING (app_is_platform_admin() OR tenant_id = app_current_tenant_id())
  WITH CHECK (app_is_platform_admin() OR tenant_id = app_current_tenant_id());

-- ============================================================================
-- P2 留存增效扩展：10 分钟试摆线索公海回收、导购离职交接审计与每日 08:30 经营早报
-- ============================================================================
ALTER TABLE leads_appointments
  ADD COLUMN IF NOT EXISTS assigned_user_id   TEXT REFERENCES users(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS claimed_at         TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS first_contacted_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS reclaimed_count    INTEGER NOT NULL DEFAULT 0;

CREATE INDEX IF NOT EXISTS idx_leads_pool_claim
  ON leads_appointments(tenant_id, status, assigned_user_id, claimed_at);

CREATE TABLE IF NOT EXISTS staff_handover_logs (
  id                 TEXT PRIMARY KEY,
  tenant_id          TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  from_user_id       TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  to_user_id         TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  actor_user_id      TEXT REFERENCES users(id) ON DELETE SET NULL,
  transferred_leads  INTEGER NOT NULL DEFAULT 0,
  revoked_sessions   INTEGER NOT NULL DEFAULT 0,
  deactivated_source BOOLEAN NOT NULL DEFAULT TRUE,
  reason             TEXT NOT NULL DEFAULT '',
  created_at         TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS briefing_dispatches (
  id            TEXT PRIMARY KEY,
  tenant_id     TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  briefing_date TEXT NOT NULL,
  channel       TEXT NOT NULL DEFAULT 'local_preview',
  status        TEXT NOT NULL DEFAULT 'sent',
  summary_json  JSONB NOT NULL DEFAULT '{}'::jsonb,
  sent_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_handover_tenant ON staff_handover_logs(tenant_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_briefing_tenant_date ON briefing_dispatches(tenant_id, briefing_date);

ALTER TABLE staff_handover_logs ENABLE ROW LEVEL SECURITY;
ALTER TABLE briefing_dispatches ENABLE ROW LEVEL SECURITY;

CREATE POLICY rls_staff_handover_logs ON staff_handover_logs
  USING (app_is_platform_admin() OR tenant_id = app_current_tenant_id())
  WITH CHECK (app_is_platform_admin() OR tenant_id = app_current_tenant_id());

CREATE POLICY rls_briefing_dispatches ON briefing_dispatches
  USING (app_is_platform_admin() OR tenant_id = app_current_tenant_id())
  WITH CHECK (app_is_platform_admin() OR tenant_id = app_current_tenant_id());

COMMIT;
