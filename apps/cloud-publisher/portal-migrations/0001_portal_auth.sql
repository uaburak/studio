-- Müşteri paneli, Faz 1: kullanıcılar, oturumlar, davetler, marka bağları, hız sınırı.
-- Bu veritabanı (studio-portal) yayıncının Durable Object'inden tamamen ayrıdır.
-- Tüm zamanlar Unix milisaniye (INTEGER).

-- role: admin (Burak, Kamil) | customer (marka sahibi).
-- email küçük harfe çevrilmiş olarak saklanır.
-- password_hash davet kabul edilene kadar NULL'dur (o kullanıcı giriş yapamaz).
CREATE TABLE portal_users (
  id            TEXT PRIMARY KEY,
  role          TEXT NOT NULL CHECK (role IN ('admin', 'customer')),
  email         TEXT NOT NULL UNIQUE,
  name          TEXT NOT NULL,
  password_hash TEXT,
  disabled_at   INTEGER,
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL
);

-- Yalnızca oturum token'ının SHA-256'sı tutulur; token'ın kendisi yalnızca çerezde.
CREATE TABLE portal_sessions (
  id            TEXT PRIMARY KEY,
  user_id       TEXT NOT NULL REFERENCES portal_users (id) ON DELETE CASCADE,
  token_hash    TEXT NOT NULL UNIQUE,
  created_at    INTEGER NOT NULL,
  last_seen_at  INTEGER NOT NULL,
  expires_at    INTEGER NOT NULL,
  ip            TEXT,
  ua            TEXT
);
CREATE INDEX portal_sessions_user ON portal_sessions (user_id);
CREATE INDEX portal_sessions_expiry ON portal_sessions (expires_at);

-- Tek kullanımlık davet (ve şifre yenileme) bağlantıları; 72 saat geçerli.
CREATE TABLE portal_invites (
  id          TEXT PRIMARY KEY,
  user_id     TEXT NOT NULL REFERENCES portal_users (id) ON DELETE CASCADE,
  token_hash  TEXT NOT NULL UNIQUE,
  created_by  TEXT REFERENCES portal_users (id) ON DELETE SET NULL,
  created_at  INTEGER NOT NULL,
  expires_at  INTEGER NOT NULL,
  used_at     INTEGER
);
CREATE INDEX portal_invites_user ON portal_invites (user_id);

-- Yansıtılan markalar. Faz 1'de yalnızca kimlik ve ad; profil alanları Faz 2'de eklenir.
-- id, Mac'teki marka kimliğidir.
CREATE TABLE portal_brands (
  id          TEXT PRIMARY KEY,
  name        TEXT NOT NULL,
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL
);

-- Müşteri ↔ marka. Müşteri sorguları HER ZAMAN buradan süzülür.
CREATE TABLE portal_customers (
  user_id     TEXT NOT NULL REFERENCES portal_users (id) ON DELETE CASCADE,
  brand_id    TEXT NOT NULL REFERENCES portal_brands (id) ON DELETE CASCADE,
  created_at  INTEGER NOT NULL,
  PRIMARY KEY (user_id, brand_id)
);
CREATE INDEX portal_customers_brand ON portal_customers (brand_id);

-- Sabit pencereli sayaç (giriş denemesi vb.). key, ham e-posta / IP içermez (SHA-256).
CREATE TABLE portal_rate_limits (
  key           TEXT PRIMARY KEY,
  window_start  INTEGER NOT NULL,
  count         INTEGER NOT NULL
);
