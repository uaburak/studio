// What moves to the cloud and what stays on the Mac. One place, read by plan / export / verify.

/** The tenant row migration 0031 inserts on every database (local and cloud). */
export const DEFAULT_TENANT_ID = "00000000-0000-7000-8000-000000000001";

/** Bookkeeping tables of SQLite, D1 and Miniflare: never data. */
export function isInternalTable(name) {
  return name.startsWith("sqlite_") || name.startsWith("_cf_") || name === "d1_migrations";
}

/** Tables that stay on the Mac (or are rebuilt in the cloud), with the reason shown in the plan. */
export const SKIPPED_TABLES = {
  devices:
    "Mac'e eşlenen telefonlar; bulut kipinde cihaz eşleştirme yok (hesap oturumu kullanılır).",
  pairing_codes: "Mac eşleştirme kodları (2 dakikalık); bulutta yok.",
  pairing_failures: "Eşleştirme hız sınırı kayıtları; geçici.",
  host_settings_changes:
    "iPhone → Mac ayar köprüsü; Mac'e özgü, içindeki anahtarlar zaten iş bitince silinir.",
  rate_limits: "Hız sınırı sayaçları; geçici, bulutta kendiliğinden oluşur.",
  user_sessions: "Oturum token'ları (hash); bulutta yeniden giriş yapılır.",
  worker_tokens: "Worker token'ları; bulutta her worker için yeni swt_ token'ı alınır.",
  sync_tombstones:
    "Telefonların delta eşitlemesi için kalıcı silinen kimlikler; bulutta kendi günlüğü tutulur.",
  oauth_flows: "Bulut hesap bağlama akışları (30 dakikalık, mühürlü sırlarla); geçici, taşınmaz.",
  mirror_tokens: "Aynalama anahtarları (smt_, hash); bulutta sahip yenisini üretir.",
  mirror_marks: "Aynalama kaynak etiketleri; her taraf kendisininkini tutar.",
  pairing_ticket_uses: "Kullanılmış eşleşme biletleri (2 dakikalık); Mac'in kendisi.",
  directory_accounts: "Google hesap dizini; yalnızca bulutta yaşar, Mac'te boştur.",
  directory_computers: "Hesap dizininin bilgisayarları; yalnızca bulutta.",
  directory_sessions: "Hesap dizini oturumları (hash); yalnızca bulutta.",
  directory_login_flows: "Masaüstü Google girişleri (10 dakikalık); geçici, yalnızca bulutta.",
};

/** Account tables: rebuilt in the cloud by bootstrap; migrated only with --include-users. */
export const USER_TABLES = {
  users: "Hesaplar; bulutta ilk sahip bootstrap ile kurulur (--include-users ile taşınabilir).",
  user_brands: "Hesap ↔ marka kapsamı; hesaplarla birlikte (--include-users).",
  user_invites: "Davet kodları (hash, 72 saat); hesaplarla birlikte (--include-users).",
};

export const TERMINAL_JOB_STATUSES = ["succeeded", "failed", "cancelled"];
export const ACTIVE_RUN_STATUSES = ["queued", "running"];

/**
 * `app_meta` keys, one by one. Unknown keys move (the safe side) and are flagged in the plan.
 */
export const APP_META_KEYS = {
  "special_days.overrides": {
    migrate: true,
    reason: "Özel gün düzenlemeleri (planlama); kullanıcı verisi.",
  },
  mac_routes: {
    migrate: false,
    reason: "Telefonların Mac'e ulaştığı adresler (LAN / tünel); bulutta anlamsız.",
  },
  host_settings_state: {
    migrate: false,
    reason: "Mac'in ayar durumu (iPhone ayar köprüsü); Mac'e özgü.",
  },
  directory_link: {
    migrate: false,
    reason: "Bu bilgisayarın Google hesabı bağı ve bilet anahtarları; Mac'e özgü.",
  },
};

/** Tables reviewed for this tool (the rest are new since and are migrated, flagged "bilinmiyor"). */
export const KNOWN_MIGRATED_TABLES = new Set([
  "account_insights",
  "agent_runs",
  "ai_keys",
  "ai_settings",
  "ai_usage",
  "app_meta",
  "approval_requests",
  "asset_analyses",
  "assets",
  "audit_log",
  "brand_check_settings",
  "brand_planning_settings",
  "brand_products",
  "brand_profiles",
  "brand_series_profiles",
  "brand_skill_versions",
  "brand_skills",
  "brands",
  "comment_actions",
  "content_check_runs",
  "content_plans",
  "content_template_slides",
  "content_templates",
  "content_version_documents",
  "content_version_slides",
  "content_versions",
  "contents",
  "conversation_alias_names",
  "conversation_aliases",
  "conversation_events",
  "conversations",
  "engagement_sync",
  "insight_snapshots",
  "instagram_imports",
  "jobs",
  "mac_requests",
  "messages",
  "plan_items",
  "post_comments",
  "post_insights",
  "publish_locations",
  "publish_logs",
  "publishing_settings",
  "schedules",
  "social_account_tokens",
  "social_accounts",
  "tenants",
]);

/** Columns sealed with TOKEN_ENCRYPTION_KEY: moved byte for byte, never decrypted. */
export const ENCRYPTED_COLUMNS = {
  social_account_tokens: ["ciphertext", "iv"],
  ai_keys: ["ciphertext", "iv"],
  publishing_settings: [
    "cloud_token_ciphertext",
    "cloud_token_iv",
    "mirror_token_ciphertext",
    "mirror_token_iv",
  ],
};

/**
 * The decision for one table. `where` keeps only the matching rows (an SQL condition on the
 * table); `null` decision means internal (not shown at all).
 */
export function tableDecision(name, options = {}) {
  if (isInternalTable(name)) return null;
  if (SKIPPED_TABLES[name]) return { migrate: false, reason: SKIPPED_TABLES[name] };
  if (USER_TABLES[name]) {
    return options.includeUsers
      ? { migrate: true, reason: "Hesaplar --include-users ile taşınıyor.", flagged: false }
      : { migrate: false, reason: USER_TABLES[name] };
  }
  if (name === "jobs") {
    return {
      migrate: true,
      where: `"status" IN (${TERMINAL_JOB_STATUSES.map((s) => `'${s}'`).join(", ")})`,
      reason:
        "Yalnızca biten işler (geçmiş ve içerik bağlantıları); kuyruktaki / çalışan işler taşınmaz.",
    };
  }
  if (name === "app_meta") {
    const skip = Object.entries(APP_META_KEYS)
      .filter(([, v]) => !v.migrate)
      .map(([k]) => `'${k}'`);
    return {
      migrate: true,
      where: `"key" NOT IN (${skip.join(", ")})`,
      reason: "Anahtar anahtar karar (aşağıdaki app_meta tablosu).",
    };
  }
  if (KNOWN_MIGRATED_TABLES.has(name)) {
    const encrypted = ENCRYPTED_COLUMNS[name];
    return {
      migrate: true,
      reason: encrypted ? "Şifreli alanlar olduğu gibi (aynı TOKEN_ENCRYPTION_KEY gerekir)." : "",
    };
  }
  return {
    migrate: true,
    flagged: true,
    reason: "Bu araç yazılırken bilinmeyen tablo: güvenli taraf olarak taşınıyor, kontrol edin.",
  };
}

// --- Reverse direction (migrate:local): cloud → Mac ------------------------------------------

/**
 * Tables the Mac keeps as they are (cloud rows are not taken, local rows are not touched): cloud
 * sessions and tokens mean nothing on the Mac, and the Mac's own pairing records stay its own.
 */
export const LOCAL_KEEP_TABLES = {
  user_sessions:
    "Bulut oturumları (hash); Mac'te yeniden giriş yapılır, Mac'in kendi oturumları kalır.",
  worker_tokens: "Bulut worker token'ları; Mac'in worker'ı kendi token'ını kullanır.",
  oauth_flows: "Bulut hesap bağlama akışları (30 dakikalık); geçici.",
  rate_limits: "Hız sınırı sayaçları; geçici.",
  devices: "Mac'e eşlenmiş telefonlar; Mac'in kendi kaydı korunur.",
  pairing_codes: "Mac eşleştirme kodları (2 dakikalık); Mac'in kendisi.",
  pairing_failures: "Eşleştirme hız sınırı kayıtları; Mac'in kendisi.",
  host_settings_changes: "iPhone → Mac ayar köprüsü; Mac'e özgü.",
  pairing_ticket_uses: "Kullanılmış eşleşme biletleri; Mac'in kendisi.",
  directory_accounts: "Google hesap dizini; bulutun kendisi, Mac'e gelmez.",
  directory_computers: "Hesap dizininin bilgisayarları; bulutun kendisi.",
  directory_sessions: "Hesap dizini oturumları; bulutun kendisi.",
  directory_login_flows: "Masaüstü Google girişleri; geçici.",
};

/** Tables reviewed for the reverse direction beyond KNOWN_MIGRATED_TABLES. */
export const LOCAL_KNOWN_TABLES = new Set([
  ...KNOWN_MIGRATED_TABLES,
  "users",
  "user_brands",
  "user_invites",
  "client_feedback",
  "client_shares",
  "client_uploads",
  "music_notices",
  "music_tracks",
  "sync_tombstones",
]);

/**
 * The reverse decision for one table. Every taken table is MIRRORED: the local rows in scope are
 * replaced by the cloud's. `where`: which cloud rows are taken (SQL on the table); `keepLocal`:
 * local rows left alone (outside the mirror). `null` means internal.
 */
export function localTableDecision(name) {
  if (isInternalTable(name)) return null;
  if (LOCAL_KEEP_TABLES[name]) return { migrate: false, reason: LOCAL_KEEP_TABLES[name] };
  if (name === "jobs") {
    return {
      migrate: true,
      where: `"status" IN (${TERMINAL_JOB_STATUSES.map((s) => `'${s}'`).join(", ")})`,
      keepLocal: null,
      reason:
        "Yalnızca biten işler alınır; Mac'teki eski kuyruk da silinir (bir iş iki kez çalışmasın).",
    };
  }
  if (name === "app_meta") {
    const macOnly = Object.entries(APP_META_KEYS)
      .filter(([, v]) => !v.migrate)
      .map(([k]) => `'${k}'`)
      .join(", ");
    return {
      migrate: true,
      where: `"key" NOT IN (${macOnly})`,
      keepLocal: `"key" IN (${macOnly})`,
      reason: "Mac'e özgü anahtarlar (mac_routes, host_settings_state) Mac'te kalır.",
    };
  }
  if (name === "users" || name === "user_brands") {
    return { migrate: true, reason: "Hesaplar alınır (bulutta da kalır)." };
  }
  if (LOCAL_KNOWN_TABLES.has(name)) {
    return {
      migrate: true,
      reason: ENCRYPTED_COLUMNS[name]
        ? "Şifreli alanlar bayt bayt (Mac'in kasa anahtarı buluttakiyle aynı olmalı)."
        : "",
    };
  }
  return {
    migrate: true,
    flagged: true,
    reason: "Bu araç yazılırken bilinmeyen tablo: güvenli taraf olarak alınıyor, kontrol edin.",
  };
}
