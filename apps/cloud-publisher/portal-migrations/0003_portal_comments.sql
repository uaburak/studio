-- Müşteri paneli, Faz 4: müşteri yorumları ve revize istekleri.
-- Yanıtlar tek seviye (parent_id her zaman üst düzey bir yorum). Mac yorumları kendisi çeker
-- (updated_at imleci) ve pulled_at'i işaretler; bulut Mac'e hiçbir şey göndermez.

CREATE TABLE portal_comments (
  id              TEXT PRIMARY KEY,
  brand_id        TEXT NOT NULL REFERENCES portal_brands (id) ON DELETE CASCADE,
  post_id         TEXT NOT NULL,
  parent_id       TEXT REFERENCES portal_comments (id) ON DELETE CASCADE,
  author_kind     TEXT NOT NULL CHECK (author_kind IN ('customer', 'admin', 'studio')),
  author_user_id  TEXT REFERENCES portal_users (id) ON DELETE SET NULL,
  author_name     TEXT NOT NULL,
  body            TEXT NOT NULL,
  kind            TEXT NOT NULL CHECK (kind IN ('comment', 'revision')),
  status          TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'seen', 'resolved')),
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL,
  deleted_at      INTEGER,
  pulled_at       INTEGER
);
CREATE INDEX portal_comments_post ON portal_comments (brand_id, post_id, created_at);
CREATE INDEX portal_comments_changes ON portal_comments (updated_at, id);
CREATE INDEX portal_comments_inbox ON portal_comments (status, created_at) WHERE parent_id IS NULL;
