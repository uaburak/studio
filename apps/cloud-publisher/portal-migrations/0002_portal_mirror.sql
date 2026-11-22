-- Müşteri paneli, Faz 2: Mac'ten yansıtılan plan / post / görseller.
-- Buluta yalnızca packages/contract/src/portal.ts'teki alanlar çıkar (plan §4).
-- Tüm zamanlar Unix milisaniye (INTEGER); planlı / yayın tarihleri ISO metin.

-- Marka başlığı: logo (PortalMedia JSON) ve son senkron hash'i.
ALTER TABLE portal_brands ADD COLUMN logo_json TEXT;
ALTER TABLE portal_brands ADD COLUMN sync_hash TEXT;

-- Kabul edilmiş planlar.
CREATE TABLE portal_plans (
  id            TEXT PRIMARY KEY,
  brand_id      TEXT NOT NULL REFERENCES portal_brands (id) ON DELETE CASCADE,
  title         TEXT NOT NULL,
  period_start  TEXT NOT NULL,
  period_end    TEXT NOT NULL,
  sync_hash     TEXT NOT NULL,
  updated_at    INTEGER NOT NULL
);
CREATE INDEX portal_plans_brand ON portal_plans (brand_id, period_start);

CREATE TABLE portal_plan_items (
  id            TEXT NOT NULL,
  plan_id       TEXT NOT NULL REFERENCES portal_plans (id) ON DELETE CASCADE,
  position      INTEGER NOT NULL,
  date          TEXT,
  platforms     TEXT NOT NULL,  -- JSON dizi
  content_type  TEXT NOT NULL,
  title         TEXT NOT NULL,
  summary       TEXT,
  post_id       TEXT,
  PRIMARY KEY (plan_id, id)
);

-- Müşteriye gösterilen postlar (taslaklar Mac'ten çıkmaz).
CREATE TABLE portal_posts (
  id            TEXT PRIMARY KEY,
  brand_id      TEXT NOT NULL REFERENCES portal_brands (id) ON DELETE CASCADE,
  type          TEXT NOT NULL,
  title         TEXT NOT NULL,
  caption       TEXT NOT NULL,
  status        TEXT NOT NULL,
  platforms     TEXT NOT NULL,  -- JSON dizi
  scheduled_at  TEXT,
  published_at  TEXT,
  permalink     TEXT,
  plan_item_id  TEXT,
  media_json    TEXT NOT NULL,  -- PortalMedia[] JSON
  sync_hash     TEXT NOT NULL,
  updated_at    INTEGER NOT NULL
);
CREATE INDEX portal_posts_brand ON portal_posts (brand_id, scheduled_at);

-- Yüklenmiş görseller, marka içinde SHA-256 ile adreslenir. R2 anahtarı: portal/{brand_id}/{sha256}.
CREATE TABLE portal_media (
  brand_id    TEXT NOT NULL REFERENCES portal_brands (id) ON DELETE CASCADE,
  sha256      TEXT NOT NULL,
  mime_type   TEXT NOT NULL,
  bytes       INTEGER NOT NULL,
  created_at  INTEGER NOT NULL,
  PRIMARY KEY (brand_id, sha256)
);
