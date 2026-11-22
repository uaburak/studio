-- Müşteri paneli, Faz 5: müşteri sohbeti (Gemini, araçsız) ve yapılandırması.

-- Ad → değer. 'gemini_key': AES-256-GCM ile mühürlü anahtar (TOKEN_ENCRYPTION_KEY, AAD
-- "portal:gemini-key"), hiçbir yanıtta dönmez. 'gemini_key_fingerprint', 'chat_model'.
CREATE TABLE portal_config (
  name        TEXT PRIMARY KEY,
  value       TEXT NOT NULL,
  updated_at  INTEGER NOT NULL,
  updated_by  TEXT NOT NULL  -- 'mac' ya da admin kullanıcı kimliği
);

-- Bir müşteri + marka = bir konuşma.
CREATE TABLE portal_chats (
  id          TEXT PRIMARY KEY,
  brand_id    TEXT NOT NULL REFERENCES portal_brands (id) ON DELETE CASCADE,
  user_id     TEXT NOT NULL REFERENCES portal_users (id) ON DELETE CASCADE,
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL,
  UNIQUE (brand_id, user_id)
);

-- blocked: neden modele gidilmedi / yanıt atıldı ('prefilter' | 'leak' | 'error' | 'limit' | 'no_key').
CREATE TABLE portal_chat_messages (
  id             TEXT PRIMARY KEY,
  chat_id        TEXT NOT NULL REFERENCES portal_chats (id) ON DELETE CASCADE,
  role           TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
  body           TEXT NOT NULL,
  escalate       INTEGER NOT NULL DEFAULT 0,
  blocked        TEXT,
  model          TEXT,
  input_tokens   INTEGER NOT NULL DEFAULT 0,
  output_tokens  INTEGER NOT NULL DEFAULT 0,
  created_at     INTEGER NOT NULL
);
CREATE INDEX portal_chat_messages_chat ON portal_chat_messages (chat_id, created_at);
CREATE INDEX portal_chat_messages_usage ON portal_chat_messages (created_at, id) WHERE input_tokens > 0;
