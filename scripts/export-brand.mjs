#!/usr/bin/env node
// Exports one brand of this Mac's Studio into a readable backup folder. Read-only: Studio's
// files are never written. The D1 and R2 SQLite stores are first copied to a temporary snapshot
// (SQLite's online backup through a read-only connection while the app has them open, or a
// plain copy while they are closed and fully checkpointed), every query runs on that snapshot,
// and media bytes are read from the R2 blob files (the local API is only the fallback).
//
//   node scripts/export-brand.mjs <brandId> <full|brand> <target folder> [options]
//
//   full   everything of the brand: record, kit, profiles, products, skills, templates,
//          settings, publish locations, every asset with its file (trashed ones too), every
//          content with all versions, slides, renders, checks, client feedback, schedules,
//          publish logs, performance, comments, plans, conversations with messages and runs,
//          social accounts (no tokens), music, approvals, jobs, AI usage, audit log.
//   brand  brand information only: record, kit (logo, font and sample files), profiles,
//          products with their photos, skills, templates, planning/check/series settings,
//          publish locations. No generated posts, conversations or plans.
//
// Options:
//   --data <folder>     Studio's state folder (default ~/Library/Application Support/Studio)
//   --api <url>         local API for the cross-check (default 127.0.0.1:<host.json apiPort>)
//   --no-api            skip the API cross-check and the API fallback for missing media
//   --no-system-fonts   do not copy kit fonts that are installed on this Mac (source "system")
//
// Writes <target folder>/<brand name>/ (it must not exist yet): marka.json and one JSON per topic,
// veritabani/<table>.json (exact rows, for an import), medya/ (files named after their use + the
// asset id), r2/ (other raw R2 objects such as kit.json), r2-nesneleri.json, dogrulama.json and
// OKU.md. Secrets are never written: token ciphertexts, password/token hashes and anything that
// looks like an access token or API key are left out (see OKU.md). Exit code 0 = verified,
// 3 = exported with problems (listed in dogrulama.json), 1 = failed.
//
// Needs Node >= 24 (node:sqlite) and no packages.

import { createHash } from "node:crypto";
import {
  copyFileSync,
  createReadStream,
  existsSync,
  readdirSync,
  readFileSync,
  statSync,
} from "node:fs";
import { mkdir, mkdtemp, open, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, extname, join } from "node:path";

// node:sqlite still prints an ExperimentalWarning on load; keep the output clean.
const printWarning = process.listeners("warning");
process.removeAllListeners("warning");
process.on("warning", (w) => {
  if (w.name !== "ExperimentalWarning") for (const l of printWarning) l(w);
});
const { DatabaseSync, backup } = await import("node:sqlite");

const FORMAT_VERSION = 1;
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;

// Columns that hold secrets or secret-derived values: never written.
const SECRET_COLUMN =
  /(^|_)(ciphertext|iv)$|(^|_)key_version$|password_hash|token_hash|code_hash|secret_hash|state_hash|google_verifier/;

// Values that look like credentials inside text/JSON columns: replaced before writing.
const REDACTED = "[GIZLI-CIKARILDI]";
const SECRET_VALUE_PATTERNS = [
  { name: "meta-erisim-belirteci", re: /\bEAA[A-Za-z0-9]{40,}/g },
  { name: "google-api-anahtari", re: /\bAIza[0-9A-Za-z_-]{35}/g },
  { name: "anthropic-anahtari", re: /\bsk-ant-[A-Za-z0-9_-]{20,}/g },
  { name: "openai-anahtari", re: /\bsk-(?:proj-)?[A-Za-z0-9_-]{32,}/g },
  { name: "studio-oturumu", re: /\bsus_[A-Za-z0-9_-]{16,}/g },
  { name: "bearer", re: /\bBearer\s+[A-Za-z0-9._~+/=-]{20,}/g },
  {
    name: "url-belirteci",
    re: /\b(access_token|refresh_token|client_secret|fb_exchange_token)=([^&"'\s]{8,})/g,
    keep: 1,
  },
  {
    name: "json-gizli-alan",
    re: /("(?:access_?token|refresh_?token|client_?secret|app_?secret|api_?key|accessToken|refreshToken|clientSecret|appSecret|apiKey|password|ownerSecret)"\s*:\s*)"[^"]{6,}"/gi,
    keep: 1,
    quote: true,
  },
];

// Import order (foreign keys; contents <-> content_versions and messages <-> agent_runs point at
// each other, so an import needs `PRAGMA defer_foreign_keys = ON` inside one transaction).
const IMPORT_ORDER = [
  "tenants",
  "users",
  "brands",
  "user_brands",
  "brand_profiles",
  "brand_products",
  "brand_skills",
  "brand_skill_versions",
  "brand_check_settings",
  "brand_planning_settings",
  "brand_series_profiles",
  "publish_locations",
  "music_notices",
  "assets",
  "asset_analyses",
  "music_tracks",
  "jobs",
  "conversations",
  "messages",
  "agent_runs",
  "conversation_events",
  "conversation_aliases",
  "conversation_alias_names",
  "contents",
  "content_versions",
  "content_version_slides",
  "content_version_documents",
  "content_templates",
  "content_template_slides",
  "content_check_runs",
  "client_shares",
  "client_feedback",
  "client_uploads",
  "social_accounts",
  "social_account_tokens",
  "account_insights",
  "engagement_sync",
  "schedules",
  "publish_logs",
  "insight_snapshots",
  "post_insights",
  "post_comments",
  "comment_actions",
  "instagram_imports",
  "content_plans",
  "plan_items",
  "approval_requests",
  "mac_requests",
  "ai_usage",
  "audit_log",
];

const BRAND_TABLES = [
  "brand_profiles",
  "brand_products",
  "brand_skills",
  "brand_skill_versions",
  "content_templates",
  "brand_check_settings",
  "brand_planning_settings",
  "brand_series_profiles",
  "publish_locations",
];

const MIME_EXT = {
  "image/jpeg": ".jpg",
  "image/png": ".png",
  "image/webp": ".webp",
  "image/gif": ".gif",
  "image/heic": ".heic",
  "image/svg+xml": ".svg",
  "video/mp4": ".mp4",
  "video/quicktime": ".mov",
  "video/webm": ".webm",
  "audio/mpeg": ".mp3",
  "audio/mp4": ".m4a",
  "audio/aac": ".aac",
  "audio/wav": ".wav",
  "audio/x-wav": ".wav",
  "font/woff2": ".woff2",
  "font/woff": ".woff",
  "font/ttf": ".ttf",
  "font/otf": ".otf",
  "application/pdf": ".pdf",
  "application/json": ".json",
  "application/zip": ".zip",
  "application/vnd.wecra.document+zip": ".wecra",
};

const KIND_FOLDER = {
  image: "gorseller",
  video: "videolar",
  audio: "sesler",
  document: "belgeler",
  font: "yazi-tipleri",
  logo: "logolar",
  other: "diger",
};

// Primary place of a file when it has several uses (first wins).
const USE_PRIORITY = [
  "kit-logo",
  "kit-yazi-tipi",
  "kit-ornek",
  "urun-fotografi",
  "sablon-belgesi",
  "sablon-render",
  "muzik",
  "icerik-render",
  "icerik-belgesi",
  "musteri-yuklemesi",
  "onay-istegi",
  "instagram-aktarimi",
  "sohbet-takma-adi",
  "referans",
];

// --- small helpers ---------------------------------------------------------------------------

function log(message) {
  process.stdout.write(`${message}\n`);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function safeName(text, max = 80) {
  let t = String(text ?? "")
    .normalize("NFC")
    .replace(/[/\\:*?"<>|\p{Cc}]/gu, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^\.+/, "");
  if (t.length > max) t = t.slice(0, max).trim();
  return t || "adsiz";
}

function pad(n, width = 2) {
  return String(n).padStart(width, "0");
}

function groupBy(list, key) {
  const map = new Map();
  for (const item of list) {
    const k = item[key];
    if (k == null) continue;
    if (!map.has(k)) map.set(k, []);
    map.get(k).push(item);
  }
  return map;
}

function indexBy(list, key) {
  const map = new Map();
  for (const item of list) if (item[key] != null) map.set(item[key], item);
  return map;
}

function byNumber(key) {
  return (a, b) => (a[key] ?? 0) - (b[key] ?? 0) || String(a.id ?? "").localeCompare(b.id ?? "");
}

function parseJsonArray(text) {
  if (typeof text !== "string") return [];
  try {
    const v = JSON.parse(text);
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
}

/** A row for people: JSON columns parsed, `*_at` milliseconds as ISO dates. */
function readable(row) {
  if (!row) return row;
  const out = {};
  for (const [k, v] of Object.entries(row)) {
    if (typeof v === "string" && (v.startsWith("{") || v.startsWith("["))) {
      try {
        out[k] = JSON.parse(v);
        continue;
      } catch {
        // not JSON: keep the text
      }
    }
    if (typeof v === "number" && (k === "at" || k.endsWith("_at")) && v > 1e11 && v < 1e14) {
      out[k] = new Date(v).toISOString();
      continue;
    }
    out[k] = v;
  }
  return out;
}

async function sha256File(path) {
  const hash = createHash("sha256");
  let size = 0;
  for await (const chunk of createReadStream(path)) {
    hash.update(chunk);
    size += chunk.length;
  }
  return { size, sha256: hash.digest("hex") };
}

/** Copies the sources one after the other into a new file (never over an existing one). */
async function copyConcat(sources, target) {
  await mkdir(dirname(target), { recursive: true });
  const hash = createHash("sha256");
  let size = 0;
  const out = await open(target, "wx");
  try {
    for (const src of sources) {
      for await (const chunk of createReadStream(src)) {
        hash.update(chunk);
        size += chunk.length;
        await out.write(chunk);
      }
    }
  } finally {
    await out.close();
  }
  return { size, sha256: hash.digest("hex") };
}

async function writeNew(target, data) {
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, data, { flag: "wx" });
}

async function writeJson(target, value) {
  await writeNew(target, `${JSON.stringify(value, null, 2)}\n`);
}

async function walk(dir) {
  const out = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const p = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await walk(p)));
    else out.push(p);
  }
  return out;
}

function humanBytes(n) {
  if (n < 1024) return `${n} B`;
  const units = ["KB", "MB", "GB"];
  let v = n;
  let u = -1;
  do {
    v /= 1024;
    u++;
  } while (v >= 1024 && u < units.length - 1);
  return `${v.toFixed(1)} ${units[u]}`;
}

// --- arguments ---------------------------------------------------------------------------------

const USAGE = `Kullanım: node scripts/export-brand.mjs <markaKimliği> <full|brand> <hedefKlasör> [seçenekler]

  full    markanın tamamı (kayıtlar, tüm medya, içerikler, sohbetler, planlar, yayınlar ...)
  brand   yalnız marka bilgisi (kayıt, kit, profiller, ürünler, skill'ler, şablonlar, ayarlar)

Seçenekler:
  --data <klasör>      Studio veri klasörü (varsayılan ~/Library/Application Support/Studio)
  --api <url>          çapraz kontrol için yerel API (varsayılan host.json'daki port)
  --no-api             API kontrolünü ve eksik medya için API yedeğini kapatır
  --no-system-fonts    Mac'te kurulu kit yazı tiplerini kopyalamaz

<hedefKlasör>/<Marka adı>/ oluşturulur; klasör zaten varsa betik durur.`;

function parseArgs(argv) {
  const positional = [];
  const opt = { api: true, systemFonts: true };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--data") opt.data = argv[++i];
    else if (a === "--api") opt.apiUrl = argv[++i];
    else if (a === "--no-api") opt.api = false;
    else if (a === "--no-system-fonts") opt.systemFonts = false;
    else if (a === "-h" || a === "--help") opt.help = true;
    else if (a.startsWith("--")) throw new Error(`Bilinmeyen seçenek: ${a}`);
    else positional.push(a);
  }
  if (opt.help) return opt;
  const [brandId, scope, target] = positional;
  if (!brandId || !scope || !target || positional.length > 3) throw new Error(USAGE);
  if (!/^[0-9a-f-]{36}$/.test(brandId)) throw new Error(`Geçersiz marka kimliği: ${brandId}`);
  if (scope !== "full" && scope !== "brand") throw new Error(`Kapsam full ya da brand olmalı.`);
  return { ...opt, brandId, scope, target };
}

// --- Studio's stores ---------------------------------------------------------------------------

function sqliteFiles(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((n) => n.endsWith(".sqlite") && n !== "metadata.sqlite")
    .map((n) => join(dir, n));
}

function locateStudio(dataOption) {
  const dataDir = dataOption ?? join(homedir(), "Library", "Application Support", "Studio");
  const stateDir = join(dataDir, "api", "state", "v3");
  const d1 = sqliteFiles(join(stateDir, "d1", "miniflare-D1DatabaseObject"));
  if (d1.length !== 1) {
    throw new Error(`D1 veritabanı bulunamadı ya da birden fazla (${d1.length}): ${stateDir}`);
  }
  const r2 = sqliteFiles(join(stateDir, "r2", "miniflare-R2BucketObject"));
  if (r2.length === 0) throw new Error(`R2 meta veritabanı bulunamadı: ${stateDir}`);
  const r2Root = join(stateDir, "r2");
  const blobDirs = readdirSync(r2Root)
    .filter((n) => n !== "miniflare-R2BucketObject")
    .map((n) => join(r2Root, n, "blobs"))
    .filter((p) => existsSync(p));
  return { dataDir, stateDir, d1: d1[0], r2, blobDirs };
}

/**
 * A consistent copy of a live SQLite file without writing to it: while the app has it open (a
 * `-wal` file exists) SQLite's online backup through a read-only connection; while it is closed
 * (fully checkpointed, no `-wal`) a plain copy, kept only if the file did not change meanwhile.
 */
async function snapshotSqlite(source, target) {
  let lastError = null;
  for (let attempt = 1; attempt <= 40; attempt++) {
    await rm(target, { force: true });
    if (!existsSync(`${source}-wal`)) {
      const before = statSync(source);
      copyFileSync(source, target);
      const after = statSync(source);
      if (
        !existsSync(`${source}-wal`) &&
        before.mtimeMs === after.mtimeMs &&
        before.size === after.size
      ) {
        return "kopya (WAL yokken)";
      }
    } else {
      try {
        const live = new DatabaseSync(source, { readOnly: true });
        try {
          await backup(live, target);
        } finally {
          live.close();
        }
        return "sqlite çevrimiçi yedek (salt-okunur bağlantı)";
      } catch (error) {
        lastError = error;
      }
    }
    await sleep(250);
  }
  throw new Error(`Anlık görüntü alınamadı: ${source} (${lastError?.message ?? "değişip durdu"})`);
}

// --- local API ---------------------------------------------------------------------------------

async function connectApi(opt, paths, brandId) {
  if (!opt.api) return { off: "--no-api verildi" };
  let secret;
  try {
    secret = readFileSync(join(paths.dataDir, "owner-secret"), "utf8").trim();
  } catch {
    return { off: "owner-secret okunamadı" };
  }
  let base = opt.apiUrl;
  if (!base) {
    let port = 8790;
    try {
      port = JSON.parse(readFileSync(join(paths.dataDir, "host.json"), "utf8")).apiPort ?? port;
    } catch {
      // default port
    }
    base = `http://127.0.0.1:${port}`;
  }
  base = base.replace(/\/+$/, "");
  async function request(path, raw = false) {
    const res = await fetch(base + path, {
      headers: { "X-Studio-Owner": secret },
      signal: AbortSignal.timeout(120_000),
    });
    if (!res.ok) {
      const error = new Error(`HTTP ${res.status} ${path}`);
      error.status = res.status;
      throw error;
    }
    return raw ? new Uint8Array(await res.arrayBuffer()) : res.json();
  }
  async function list(path) {
    const items = [];
    let cursor = null;
    for (let page = 0; page < 5000; page++) {
      const sep = path.includes("?") ? "&" : "?";
      const q = `limit=100${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`;
      const body = await request(`${path}${sep}${q}`);
      items.push(...(body.items ?? []));
      cursor = body.nextCursor ?? null;
      if (!cursor) break;
    }
    return items;
  }
  try {
    const health = await request("/api/health");
    const brand = await request(`/api/brands/${brandId}`);
    return { base, secret, request, list, health, brand };
  } catch (error) {
    return { off: `API'ye ulaşılamadı (${base}): ${error.message}` };
  }
}

// --- export ------------------------------------------------------------------------------------

async function run(opt, tmp) {
  const startedAt = new Date();
  const paths = locateStudio(opt.data);
  log(`Studio verisi: ${paths.dataDir}`);

  // 1. snapshots
  const d1Snap = join(tmp, "d1.sqlite");
  const snapshots = { d1: await snapshotSqlite(paths.d1, d1Snap), r2: [] };
  const r2Dbs = [];
  for (const [i, file] of paths.r2.entries()) {
    const snap = join(tmp, `r2-${i}.sqlite`);
    snapshots.r2.push(await snapshotSqlite(file, snap));
    r2Dbs.push(new DatabaseSync(snap));
  }
  const db = new DatabaseSync(d1Snap);
  log(`Anlık görüntü: D1 ${snapshots.d1}; R2 ${snapshots.r2.join(", ")}`);

  const B = opt.brandId;
  const full = opt.scope === "full";
  const brand = db.prepare("select * from brands where id = ?").get(B);
  if (!brand) throw new Error(`Marka bulunamadı: ${B}`);
  const brandFolderName = safeName(brand.name, 60);
  const root = join(opt.target, brandFolderName);
  if (existsSync(root)) throw new Error(`Hedef klasör zaten var, üzerine yazılmaz: ${root}`);
  log(`Marka: ${brand.name} (${B}), kapsam: ${opt.scope}`);
  log(`Hedef: ${root}`);

  const api = await connectApi(opt, paths, B);
  log(api.off ? `API kontrolü yok: ${api.off}` : `API: ${api.base} (sürüm ${api.health?.version})`);

  // 2. rows
  const tableNames = new Set(
    db
      .prepare("select name from sqlite_master where type = 'table'")
      .all()
      .map((r) => r.name),
  );
  const pkCache = new Map();
  function pkCols(table) {
    if (!pkCache.has(table)) {
      const cols = db
        .prepare(`pragma table_info("${table}")`)
        .all()
        .filter((c) => c.pk > 0)
        .sort((a, b) => a.pk - b.pk)
        .map((c) => c.name);
      pkCache.set(table, cols);
    }
    return pkCache.get(table);
  }
  function pkKey(table, row) {
    const cols = pkCols(table);
    return cols.length ? cols.map((c) => row[c]).join("|") : JSON.stringify(row);
  }
  const rows = new Map();
  const missingTables = new Set();
  function add(table, list) {
    if (!rows.has(table)) rows.set(table, new Map());
    const m = rows.get(table);
    for (const r of list) m.set(pkKey(table, r), { ...r });
    return list;
  }
  function sel(table, where, ...params) {
    if (!tableNames.has(table)) {
      missingTables.add(table);
      return [];
    }
    return add(table, db.prepare(`select * from "${table}" where ${where}`).all(...params));
  }
  function selIn(table, column, ids) {
    const list = [...new Set([...ids].filter((v) => v != null))];
    if (!list.length) {
      if (!rows.has(table) && tableNames.has(table)) rows.set(table, new Map());
      return [];
    }
    return sel(table, `"${column}" in (select value from json_each(?))`, JSON.stringify(list));
  }
  function get(table) {
    return [...(rows.get(table)?.values() ?? [])];
  }
  function col(table, column) {
    return get(table).map((r) => r[column]);
  }

  sel("brands", "id = ?", B);
  sel("tenants", "id = ?", brand.tenant_id);
  for (const t of BRAND_TABLES) sel(t, "brand_id = ?", B);
  selIn("content_template_slides", "template_id", col("content_templates", "id"));

  if (full) {
    sel("assets", "brand_id = ?", B);
    sel("contents", "brand_id = ?", B);
    selIn("content_versions", "content_id", col("contents", "id"));
    selIn("content_version_slides", "version_id", col("content_versions", "id"));
    selIn("content_version_documents", "version_id", col("content_versions", "id"));
    sel("content_check_runs", "brand_id = ?", B);
    selIn("content_check_runs", "content_id", col("contents", "id"));
    sel("client_feedback", "brand_id = ?", B);
    selIn("client_feedback", "content_id", col("contents", "id"));
    sel("client_shares", "brand_id = ?", B);
    sel("client_uploads", "brand_id = ?", B);
    sel("social_accounts", "brand_id = ?", B);
    const accounts = col("social_accounts", "id");
    selIn("social_account_tokens", "social_account_id", accounts);
    selIn("account_insights", "social_account_id", accounts);
    selIn("engagement_sync", "social_account_id", accounts);
    sel("instagram_imports", "brand_id = ?", B);
    sel("schedules", "brand_id = ?", B);
    selIn("schedules", "content_id", col("contents", "id"));
    selIn("publish_logs", "schedule_id", col("schedules", "id"));
    selIn("insight_snapshots", "schedule_id", col("schedules", "id"));
    sel("post_insights", "brand_id = ?", B);
    sel("post_comments", "brand_id = ?", B);
    selIn("comment_actions", "comment_id", col("post_comments", "id"));
    sel("content_plans", "brand_id = ?", B);
    selIn("plan_items", "plan_id", col("content_plans", "id"));
    sel("conversations", "brand_id = ?", B);
    const convs = col("conversations", "id");
    for (const t of [
      "messages",
      "conversation_events",
      "agent_runs",
      "conversation_aliases",
      "conversation_alias_names",
    ]) {
      selIn(t, "conversation_id", convs);
    }
    for (const t of [
      "approval_requests",
      "mac_requests",
      "music_tracks",
      "music_notices",
      "ai_usage",
      "audit_log",
      "user_brands",
      "jobs",
    ]) {
      sel(t, "brand_id = ?", B);
    }
    selIn("jobs", "id", [
      ...col("content_versions", "job_id"),
      ...col("plan_items", "generation_job_id"),
      ...col("agent_runs", "job_id"),
      ...col("brand_skill_versions", "job_id"),
      ...col("approval_requests", "source_job_id"),
      ...col("approval_requests", "regenerate_job_id"),
      ...col("content_check_runs", "job_id"),
      ...col("instagram_imports", "job_id"),
      ...col("mac_requests", "job_id"),
    ]);
    selIn("users", "id", [
      ...col("user_brands", "user_id"),
      ...col("conversations", "client_user_id"),
      ...col("messages", "author_user_id"),
      ...col("client_feedback", "user_id"),
      ...col("client_uploads", "user_id"),
      ...col("client_shares", "decided_by"),
      ...col("client_shares", "shared_by"),
      ...col("mac_requests", "requested_by"),
    ]);
  }

  // 3. kit (R2 JSON document, not a D1 table)
  function r2Object(key) {
    for (const r2 of r2Dbs) {
      const o = r2.prepare("select * from _mf_objects where key = ?").get(key);
      if (o) return { ...o, _db: r2 };
    }
    return null;
  }
  function blobPath(blobId) {
    for (const dir of paths.blobDirs) {
      const p = join(dir, blobId);
      if (existsSync(p)) return p;
    }
    return null;
  }
  function blobSources(object) {
    if (object.blob_id) {
      const p = blobPath(object.blob_id);
      return p ? [p] : null;
    }
    const parts = object._db
      .prepare(
        "select blob_id, size from _mf_multipart_parts where object_key = ? order by part_number",
      )
      .all(object.key);
    if (!parts.length) return null;
    const sources = parts.map((p) => blobPath(p.blob_id));
    return sources.every(Boolean) ? sources : null;
  }

  const kitKey = `brands/${B}/kit.json`;
  const kitObject = r2Object(kitKey);
  let kitRaw = null;
  let kitText = null;
  let kitProblem = null;
  if (kitObject) {
    const sources = blobSources(kitObject);
    if (sources) {
      kitText = Buffer.concat(sources.map((s) => readFileSync(s))).toString("utf8");
    } else if (!api.off) {
      try {
        kitRaw = await api.request(`/api/brands/${B}/kit`);
        kitText = JSON.stringify(kitRaw);
        kitProblem = "kit.json blob dosyası yok; API'den alındı";
      } catch (error) {
        kitProblem = `kit.json okunamadı: ${error.message}`;
      }
    } else {
      kitProblem = "kit.json blob dosyası yok";
    }
    if (kitText && !kitRaw) {
      try {
        kitRaw = JSON.parse(kitText);
      } catch (error) {
        kitProblem = `kit.json çözümlenemedi: ${error.message}`;
      }
    }
  }
  const kit = kitRaw ?? { brandId: B, logos: [], fonts: [], palette: [], samples: [], notes: "" };

  // 4. assets and their uses
  const allAssetIds = new Set(
    db
      .prepare("select id from assets")
      .all()
      .map((r) => r.id),
  );
  const uses = new Map();
  function use(assetId, u) {
    if (!assetId) return;
    if (!uses.has(assetId)) uses.set(assetId, []);
    const list = uses.get(assetId);
    if (list.some((x) => x.tablo === u.tablo && x.kimlik === u.kimlik && x.sutun === u.sutun)) {
      return;
    }
    list.push(u);
  }

  (kit.logos ?? []).forEach((l, i) => {
    use(l.assetId, {
      tur: "kit-logo",
      tablo: "kit.json",
      kimlik: "logos",
      sutun: String(i),
      sira: i,
      etiket: l.label,
      zemin: l.background,
    });
  });
  (kit.fonts ?? []).forEach((f, i) => {
    if (f.assetId) {
      use(f.assetId, {
        tur: "kit-yazi-tipi",
        tablo: "kit.json",
        kimlik: "fonts",
        sutun: String(i),
        sira: i,
        aile: f.family,
        rol: f.role,
      });
    }
  });
  (kit.samples ?? []).forEach((s, i) => {
    use(s.assetId, {
      tur: "kit-ornek",
      tablo: "kit.json",
      kimlik: "samples",
      sutun: String(i),
      sira: i,
    });
  });
  for (const p of get("brand_products")) {
    parseJsonArray(p.image_asset_ids).forEach((id, i) => {
      use(id, {
        tur: "urun-fotografi",
        tablo: "brand_products",
        kimlik: p.id,
        sutun: "image_asset_ids",
        sira: i,
        urunId: p.id,
        urunAdi: p.name,
      });
    });
  }
  const templates = indexBy(get("content_templates"), "id");
  for (const t of get("content_templates")) {
    use(t.document_asset_id, {
      tur: "sablon-belgesi",
      tablo: "content_templates",
      kimlik: t.id,
      sutun: "document_asset_id",
      sablonId: t.id,
      sablonAdi: t.name,
    });
  }
  for (const s of get("content_template_slides")) {
    use(s.rendered_asset_id, {
      tur: "sablon-render",
      tablo: "content_template_slides",
      kimlik: `${s.template_id}|${s.position}`,
      sutun: "rendered_asset_id",
      sablonId: s.template_id,
      sablonAdi: templates.get(s.template_id)?.name,
      slayt: s.position,
    });
  }
  const contentsById = indexBy(get("contents"), "id");
  const versionsById = indexBy(get("content_versions"), "id");
  for (const s of get("content_version_slides")) {
    const v = versionsById.get(s.version_id);
    use(s.rendered_asset_id, {
      tur: "icerik-render",
      tablo: "content_version_slides",
      kimlik: `${s.version_id}|${s.position}`,
      sutun: "rendered_asset_id",
      icerikId: v?.content_id,
      surum: v?.version,
      slayt: s.position,
    });
  }
  for (const d of get("content_version_documents")) {
    const v = versionsById.get(d.version_id);
    use(d.asset_id, {
      tur: "icerik-belgesi",
      tablo: "content_version_documents",
      kimlik: d.version_id,
      sutun: "asset_id",
      icerikId: v?.content_id,
      surum: v?.version,
    });
  }
  for (const m of get("music_tracks")) {
    use(m.asset_id, {
      tur: "muzik",
      tablo: "music_tracks",
      kimlik: m.id,
      sutun: "asset_id",
      baslik: m.title,
    });
  }
  for (const u of get("client_uploads")) {
    use(u.asset_id, {
      tur: "musteri-yuklemesi",
      tablo: "client_uploads",
      kimlik: u.asset_id,
      sutun: "asset_id",
    });
  }
  for (const a of get("conversation_aliases")) {
    use(a.asset_id, {
      tur: "sohbet-takma-adi",
      tablo: "conversation_aliases",
      kimlik: a.id,
      sutun: "asset_id",
      takmaAd: a.alias,
    });
  }
  for (const a of get("approval_requests")) {
    for (const id of parseJsonArray(a.asset_ids)) {
      use(id, { tur: "onay-istegi", tablo: "approval_requests", kimlik: a.id, sutun: "asset_ids" });
    }
    for (const c of ["approved_asset_id", "replaces_asset_id"]) {
      use(a[c], { tur: "onay-istegi", tablo: "approval_requests", kimlik: a.id, sutun: c });
    }
  }
  for (const imp of get("instagram_imports")) {
    for (const id of parseJsonArray(imp.asset_ids)) {
      use(id, {
        tur: "instagram-aktarimi",
        tablo: "instagram_imports",
        kimlik: pkKey("instagram_imports", imp),
        sutun: "asset_ids",
      });
    }
  }

  // Any other mention of an asset id in the exported rows (HTML, JSON, chat parts, jobs ...).
  const scanTables = full
    ? [...rows.keys()].filter((t) => t !== "assets" && t !== "asset_analyses")
    : [...rows.keys()].filter((t) => t !== "brand_series_profiles");
  const outOfScopeRefs = new Map();
  function scanRow(row, sink) {
    for (const [column, value] of Object.entries(row)) {
      if (typeof value !== "string" || value.length < 36) continue;
      for (const m of value.matchAll(UUID)) {
        if (allAssetIds.has(m[0])) sink(m[0], column);
      }
    }
  }
  for (const t of scanTables) {
    for (const row of get(t)) {
      scanRow(row, (id, column) =>
        use(id, { tur: "referans", tablo: t, kimlik: pkKey(t, row), sutun: column }),
      );
    }
  }
  if (!full) {
    for (const row of get("brand_series_profiles")) {
      scanRow(row, (id) => outOfScopeRefs.set(id, "brand_series_profiles"));
    }
  }

  // Which assets go in: full = every asset of the brand + anything referenced; brand = referenced.
  selIn("assets", "id", [...uses.keys()]);
  for (const id of outOfScopeRefs.keys())
    if (rows.get("assets")?.has(id)) outOfScopeRefs.delete(id);
  selIn("asset_analyses", "asset_id", col("assets", "id"));
  const assets = get("assets").sort((a, b) => a.id.localeCompare(b.id));
  const assetsById = indexBy(assets, "id");
  const referencedMissing = [...uses.keys()].filter((id) => !assetsById.has(id));

  // 5. sanitise every row (secret columns dropped, secret-looking values replaced)
  const droppedColumns = new Map();
  const redactions = [];
  const literalSecrets = [];
  if (api.secret) literalSecrets.push(api.secret);
  function redactText(text, where) {
    let out = text;
    for (const secret of literalSecrets) {
      if (secret && out.includes(secret)) {
        out = out.split(secret).join(REDACTED);
        redactions.push({ ...where, tur: "studio-sahip-anahtari" });
      }
    }
    for (const p of SECRET_VALUE_PATTERNS) {
      p.re.lastIndex = 0;
      if (!p.re.test(out)) continue;
      p.re.lastIndex = 0;
      out = out.replace(p.re, (...m) => {
        redactions.push({ ...where, tur: p.name });
        if (!p.keep) return REDACTED;
        return p.quote ? `${m[1]}"${REDACTED}"` : `${m[1]}=${REDACTED}`;
      });
    }
    return out;
  }
  for (const [table, map] of rows) {
    for (const [key, row] of map) {
      for (const column of Object.keys(row)) {
        if (SECRET_COLUMN.test(column)) {
          delete row[column];
          if (!droppedColumns.has(table)) droppedColumns.set(table, new Set());
          droppedColumns.get(table).add(column);
        } else if (typeof row[column] === "string") {
          row[column] = redactText(row[column], { tablo: table, kimlik: key, sutun: column });
        }
      }
    }
  }
  if (kitText) {
    const cleaned = redactText(kitText, { tablo: "kit.json", kimlik: kitKey, sutun: "-" });
    if (cleaned !== kitText) {
      kitText = cleaned;
      kitRaw = JSON.parse(cleaned);
    }
  }

  // 6. media files
  await mkdir(root, { recursive: true });
  const contentFolder = (contentId) => {
    const c = contentsById.get(contentId);
    const base = c?.deleted_at ? "medya/icerikler-silinen" : "medya/icerikler";
    return `${base}/${safeName(c?.title ?? "icerik", 60)}__${contentId}`;
  };
  function assetExt(a) {
    const fromName = extname(a.original_filename ?? "").toLowerCase();
    if (/^\.[a-z0-9]{1,8}$/.test(fromName)) return fromName;
    const fromKey = extname(a.object_key ?? "").toLowerCase();
    if (/^\.[a-z0-9]{1,8}$/.test(fromKey)) return fromKey;
    return MIME_EXT[a.mime_type] ?? ".bin";
  }
  function assetStem(a) {
    const n = a.original_filename ?? "";
    return n ? basename(n, extname(n)) : a.kind;
  }
  function primaryUse(id) {
    const list = uses.get(id) ?? [];
    for (const tur of USE_PRIORITY) {
      const candidates = list.filter((u) => u.tur === tur);
      if (candidates.length) {
        return candidates.sort((a, b) => (a.surum ?? 0) - (b.surum ?? 0))[0];
      }
    }
    return null;
  }
  function assetRelPath(a) {
    const ext = assetExt(a);
    const id = a.id;
    const stem = safeName(assetStem(a));
    const u = primaryUse(id);
    switch (u?.tur) {
      case "kit-logo":
        return `medya/kit/logolar/${safeName(u.etiket || stem)}__${id}${ext}`;
      case "kit-yazi-tipi":
        return `medya/kit/yazi-tipleri/${stem}__${id}${ext}`;
      case "kit-ornek":
        return `medya/kit/ornek-postlar/${pad(u.sira + 1)} ${stem}__${id}${ext}`;
      case "urun-fotografi":
        return `medya/urunler/${safeName(u.urunAdi, 60)}__${u.urunId}/${pad(u.sira + 1)} ${stem}__${id}${ext}`;
      case "sablon-belgesi":
        return `medya/sablonlar/${safeName(u.sablonAdi, 60)}__${u.sablonId}/belge__${id}${ext}`;
      case "sablon-render":
        return `medya/sablonlar/${safeName(u.sablonAdi, 60)}__${u.sablonId}/slayt-${pad(u.slayt + 1)}__${id}${ext}`;
      case "muzik":
        return `medya/muzik/${safeName(u.baslik)}__${id}${ext}`;
      case "icerik-render":
        return `${contentFolder(u.icerikId)}/v${u.surum}-slayt-${pad(u.slayt + 1)}__${id}${ext}`;
      case "icerik-belgesi":
        return `${contentFolder(u.icerikId)}/v${u.surum}-wecra-belgesi__${id}${ext}`;
      case "musteri-yuklemesi":
        return `medya/musteri-yuklemeleri/${stem}__${id}${ext}`;
      default: {
        const base = a.deleted_at ? "medya/silinenler" : "medya/kutuphane";
        return `${base}/${KIND_FOLDER[a.kind] ?? "diger"}/${stem}__${id}${ext}`;
      }
    }
  }

  const files = new Map();
  const r2Exported = [];
  let done = 0;
  for (const a of assets) {
    const relPath = assetRelPath(a);
    const target = join(root, relPath);
    const object = r2Object(a.object_key);
    const entry = {
      dosya: relPath,
      kaynak: null,
      r2Boyut: object?.size ?? null,
      r2Etag: object?.etag ?? null,
      yazilanBoyut: null,
      yazilanSha256: null,
      sorun: null,
    };
    try {
      const sources = object ? blobSources(object) : null;
      if (sources) {
        const r = await copyConcat(sources, target);
        entry.kaynak = "r2-blob";
        entry.yazilanBoyut = r.size;
        entry.yazilanSha256 = r.sha256;
      } else if (!api.off) {
        const bytes = await api.request(`/api/assets/${a.id}/content`, true);
        await writeNew(target, bytes);
        entry.kaynak = "api";
        entry.yazilanBoyut = bytes.length;
        entry.yazilanSha256 = createHash("sha256").update(bytes).digest("hex");
      } else {
        entry.sorun = object ? "R2 blob dosyası yok" : "R2'de nesne yok";
      }
    } catch (error) {
      entry.sorun = `${object ? "R2 blob" : "API"} okunamadı: ${error.message}`;
    }
    if (entry.kaynak) {
      r2Exported.push({
        key: a.object_key,
        dosya: relPath,
        assetId: a.id,
        size: object?.size ?? null,
        etag: object?.etag ?? null,
        version: object?.version ?? null,
        uploaded: object?.uploaded ?? null,
        checksums: object ? readable({ c: object.checksums }).c : null,
        http_metadata: object ? readable({ h: object.http_metadata }).h : null,
        custom_metadata: object ? readable({ m: object.custom_metadata }).m : null,
        kaynak: entry.kaynak,
      });
    }
    files.set(a.id, entry);
    done++;
    if (done % 50 === 0) log(`  medya: ${done}/${assets.length}`);
  }
  log(`Medya: ${done} varlık işlendi.`);

  // Kit document and any other raw R2 object of the brand (full: orphans too).
  const extraR2 = [];
  if (kitObject && kitText) {
    const relPath = "r2/kit.json";
    await writeNew(join(root, relPath), kitText);
    extraR2.push({ key: kitKey, dosya: relPath, object: kitObject, beklenen: kitObject.size });
  }
  const assetKeys = new Set(assets.map((a) => a.object_key));
  const prefixObjects = [];
  for (const r2 of r2Dbs) {
    prefixObjects.push(
      ...r2
        .prepare("select * from _mf_objects where key like ? escape '\\'")
        .all(`brands/${B}/%`)
        .map((o) => ({ ...o, _db: r2 })),
    );
  }
  const brandAssetKeys = new Set(
    db
      .prepare("select object_key from assets where brand_id = ?")
      .all(B)
      .map((r) => r.object_key),
  );
  const orphanObjects = prefixObjects.filter(
    (o) => o.key !== kitKey && !assetKeys.has(o.key) && !brandAssetKeys.has(o.key),
  );
  const notExportedR2 = [];
  for (const o of orphanObjects) {
    if (!full) {
      notExportedR2.push({ key: o.key, size: o.size, neden: "kapsam dışı (brand)" });
      continue;
    }
    const isAssetPath = o.key.startsWith(`brands/${B}/assets/`);
    const relPath = isAssetPath
      ? `medya/sahipsiz/${basename(o.key)}`
      : `r2/${o.key.slice(`brands/${B}/`.length)}`;
    const sources = blobSources(o);
    if (!sources) {
      notExportedR2.push({ key: o.key, size: o.size, neden: "blob dosyası yok" });
      continue;
    }
    await copyConcat(sources, join(root, relPath));
    extraR2.push({ key: o.key, dosya: relPath, object: o, beklenen: o.size, sahipsiz: true });
  }
  for (const x of extraR2) {
    r2Exported.push({
      key: x.key,
      dosya: x.dosya,
      assetId: null,
      size: x.object.size,
      etag: x.object.etag,
      version: x.object.version,
      uploaded: x.object.uploaded,
      checksums: readable({ c: x.object.checksums }).c,
      http_metadata: readable({ h: x.object.http_metadata }).h,
      custom_metadata: readable({ m: x.object.custom_metadata }).m,
      kaynak: "r2-blob",
      sahipsiz: x.sahipsiz ?? false,
    });
  }
  // Thumbnails are a derived cache (regenerated on demand): counted, not exported.
  let thumbCount = 0;
  let thumbBytes = 0;
  for (const r2 of r2Dbs) {
    const stmt = r2.prepare(
      "select count(*) n, coalesce(sum(size), 0) b from _mf_objects where key like ?",
    );
    for (const a of assets) {
      const t = stmt.get(`thumbs/${a.id}/%`);
      thumbCount += t.n;
      thumbBytes += t.b;
    }
  }

  // Kit fonts installed on this Mac (not Studio files): copied next to the kit when found.
  const systemFonts = [];
  if (opt.systemFonts) {
    const fontDirs = [join(homedir(), "Library", "Fonts"), "/Library/Fonts"].filter(existsSync);
    const installed = fontDirs.flatMap((d) => readdirSync(d).map((n) => ({ dir: d, name: n })));
    const norm = (s) =>
      String(s ?? "")
        .toLowerCase()
        .replace(/[\s_-]+/g, "");
    for (const f of kit.fonts ?? []) {
      if (f.source !== "system") continue;
      const styles = f.styles?.length ? f.styles : [{ name: "Regular" }];
      for (const s of styles) {
        const wanted = norm(`${f.family}${s.name}`);
        const hit = installed.find((x) => {
          const ext = extname(x.name).toLowerCase();
          return (
            [".ttf", ".otf", ".woff", ".woff2", ".ttc"].includes(ext) &&
            norm(basename(x.name, ext)) === wanted
          );
        });
        const item = { aile: f.family, stil: s.name, rol: f.role, kaynak: null, dosya: null };
        if (hit) {
          const src = join(hit.dir, hit.name);
          const relPath = `medya/kit/yazi-tipleri/sistem/${hit.name}`;
          const r = await copyConcat([src], join(root, relPath));
          item.kaynak = src;
          item.dosya = relPath;
          item.boyut = r.size;
          item.sha256 = r.sha256;
          item.kaynakBoyut = statSync(src).size;
        } else {
          item.sorun = "Bu Mac'te kurulu dosya bulunamadı";
        }
        systemFonts.push(item);
      }
    }
  }

  // 7. veritabani/ (exact rows)
  const file = (id) => (id ? (files.get(id)?.dosya ?? null) : null);
  const tableOrder = [
    ...IMPORT_ORDER.filter((t) => rows.has(t)),
    ...[...rows.keys()].filter((t) => !IMPORT_ORDER.includes(t)).sort(),
  ];
  const schemaSql = {};
  for (const t of tableOrder) {
    const sorted = get(t).sort((a, b) => pkKey(t, a).localeCompare(pkKey(t, b)));
    const columns = db
      .prepare(`pragma table_info("${t}")`)
      .all()
      .map((c) => c.name)
      .filter((c) => !SECRET_COLUMN.test(c));
    schemaSql[t] = db
      .prepare("select sql from sqlite_master where type = 'table' and name = ?")
      .get(t)?.sql;
    await writeJson(join(root, "veritabani", `${t}.json`), {
      tablo: t,
      birincilAnahtar: pkCols(t),
      sutunlar: columns,
      cikarilanSutunlar: [...(droppedColumns.get(t) ?? [])],
      satirSayisi: sorted.length,
      satirlar: sorted,
    });
  }
  const migrations = tableNames.has("d1_migrations")
    ? db.prepare("select id, name, applied_at from d1_migrations order by id").all()
    : [];
  const indexSql = db
    .prepare(
      "select name, tbl_name, sql from sqlite_master where type = 'index' and sql is not null order by tbl_name, name",
    )
    .all()
    .filter((i) => rows.has(i.tbl_name));
  await writeNew(
    join(root, "veritabani", "_sema.sql"),
    `-- Studio D1 şeması (yalnız bu yedekteki tablolar). Son göç: ${migrations.at(-1)?.name ?? "?"}\n\n${tableOrder
      .map((t) => `${schemaSql[t]};`)
      .join("\n\n")}\n\n${indexSql.map((i) => `${i.sql};`).join("\n")}\n`,
  );
  await writeJson(join(root, "veritabani", "_gocler.json"), migrations);

  // 8. topic files
  const topicFiles = {};
  async function topic(name, description, value) {
    topicFiles[name] = description;
    await writeJson(join(root, name), value);
  }

  const assetUses = (id) => uses.get(id) ?? [];
  const analyses = indexBy(get("asset_analyses"), "asset_id");
  const kitWithFiles = {
    ham: kitRaw,
    r2Anahtari: kitObject ? kitKey : null,
    hamDosya: kitObject && kitText ? "r2/kit.json" : null,
    sorun: kitObject ? kitProblem : "Bu markanın kayıtlı bir kiti yok (R2'de kit.json yok).",
    logolar: (kit.logos ?? []).map((l) => ({ ...l, dosya: file(l.assetId) })),
    yaziTipleri: (kit.fonts ?? []).map((f) => ({ ...f, dosya: file(f.assetId) })),
    sistemYaziTipiDosyalari: systemFonts,
    renkler: kit.palette ?? [],
    ornekPostlar: (kit.samples ?? []).map((s) => ({ ...s, dosya: file(s.assetId) })),
    notlar: kit.notes ?? "",
    guncellenme: kit.updatedAt ?? null,
  };

  const skillVersions = groupBy(get("brand_skill_versions"), "skill_id");
  const templateSlides = groupBy(get("content_template_slides"), "template_id");
  const settings = {
    planlama: readable(get("brand_planning_settings")[0] ?? null),
    denetim: readable(get("brand_check_settings")[0] ?? null),
    seri: readable(get("brand_series_profiles")[0] ?? null),
  };

  const counts = {};
  for (const t of tableOrder) counts[t] = rows.get(t)?.size ?? 0;

  await topic(
    "kit.json",
    "Marka kiti: logolar, yazı tipleri, renkler, örnek postlar, notlar",
    kitWithFiles,
  );
  await topic(
    "profiller.json",
    "Marka profili sürümleri (brand_profiles; tokens/design_rules/voice)",
    get("brand_profiles").sort(byNumber("version")).map(readable),
  );
  await topic(
    "urunler.json",
    "Ürünler ve fotoğrafları (brand_products)",
    get("brand_products")
      .sort((a, b) => a.name.localeCompare(b.name, "tr"))
      .map((p) => ({
        ...readable(p),
        fotograflar: parseJsonArray(p.image_asset_ids).map((id) => ({
          assetId: id,
          dosya: file(id),
        })),
      })),
  );
  await topic(
    "skiller.json",
    "Marka skill'leri ve tüm sürümleri (brand_skills + brand_skill_versions)",
    get("brand_skills").map((s) => ({
      ...readable(s),
      surumler: (skillVersions.get(s.id) ?? []).sort(byNumber("version")).map(readable),
    })),
  );
  await topic(
    "sablonlar.json",
    "İçerik şablonları ve slaytları (content_templates + content_template_slides)",
    get("content_templates").map((t) => ({
      ...readable(t),
      document_asset_dosya: file(t.document_asset_id),
      slaytlar: (templateSlides.get(t.id) ?? [])
        .sort(byNumber("position"))
        .map((s) => ({ ...readable(s), rendered_asset_dosya: file(s.rendered_asset_id) })),
    })),
  );
  await topic("ayarlar.json", "Planlama, denetim (kontrol) ve seri ayarları/profili", settings);
  await topic(
    "yayin-konumlari.json",
    "Yayın konumları (publish_locations)",
    get("publish_locations").map(readable),
  );

  if (full) {
    // Every file a content's rows point at (renders, documents, pictures/videos in the HTML ...).
    const versionContent = new Map(get("content_versions").map((v) => [v.id, v.content_id]));
    const scheduleContent = new Map(get("schedules").map((s) => [s.id, s.content_id]));
    const checkContent = new Map(get("content_check_runs").map((c) => [c.id, c.content_id]));
    const contentOfUse = (u) => {
      const head = String(u.kimlik ?? "").split("|")[0];
      if (u.tablo === "contents") return head;
      if (
        ["content_versions", "content_version_slides", "content_version_documents"].includes(
          u.tablo,
        )
      ) {
        return versionContent.get(head);
      }
      if (u.tablo === "schedules") return scheduleContent.get(head);
      if (u.tablo === "content_check_runs") return checkContent.get(head);
      return null;
    };
    const filesByContent = new Map();
    for (const [assetId, list] of uses) {
      for (const u of list) {
        const contentId = contentOfUse(u);
        if (!contentId) continue;
        if (!filesByContent.has(contentId)) filesByContent.set(contentId, new Map());
        const m = filesByContent.get(contentId);
        if (!m.has(assetId)) {
          const a = assetsById.get(assetId);
          m.set(assetId, {
            assetId,
            dosya: file(assetId),
            tur: a?.kind ?? null,
            mime: a?.mime_type ?? null,
            nerede: [],
          });
        }
        m.get(assetId).nerede.push(`${u.tablo}.${u.sutun}${u.surum ? ` (v${u.surum})` : ""}`);
      }
    }
    const versionsByContent = groupBy(get("content_versions"), "content_id");
    const slidesByVersion = groupBy(get("content_version_slides"), "version_id");
    const docByVersion = indexBy(get("content_version_documents"), "version_id");
    const checksByContent = groupBy(get("content_check_runs"), "content_id");
    const feedbackByContent = groupBy(get("client_feedback"), "content_id");
    const shareByContent = indexBy(get("client_shares"), "content_id");
    const schedulesByContent = groupBy(get("schedules"), "content_id");
    const planItemsByContent = groupBy(get("plan_items"), "content_id");
    await topic(
      "icerikler.json",
      "Tüm içerikler (post, carousel, story, reel; silinenler dahil) + tüm sürümler, slayt HTML'leri, render dosyaları, Wecra belgeleri, kontroller, müşteri geri bildirimi",
      get("contents")
        .sort(byNumber("created_at"))
        .map((c) => ({
          ...readable(c),
          silindi: c.deleted_at != null,
          medyaKlasoru: contentFolder(c.id),
          ilgiliDosyalar: [...(filesByContent.get(c.id)?.values() ?? [])].map((f) => ({
            ...f,
            nerede: [...new Set(f.nerede)],
          })),
          surumler: (versionsByContent.get(c.id) ?? []).sort(byNumber("version")).map((v) => ({
            ...readable(v),
            slaytlar: (slidesByVersion.get(v.id) ?? [])
              .sort(byNumber("position"))
              .map((s) => ({ ...readable(s), rendered_asset_dosya: file(s.rendered_asset_id) })),
            wecraBelgesi: docByVersion.get(v.id)
              ? {
                  ...readable(docByVersion.get(v.id)),
                  asset_dosya: file(docByVersion.get(v.id).asset_id),
                }
              : null,
          })),
          kontroller: (checksByContent.get(c.id) ?? []).sort(byNumber("created_at")).map(readable),
          musteriGeriBildirimleri: (feedbackByContent.get(c.id) ?? [])
            .sort(byNumber("created_at"))
            .map(readable),
          musteriPaylasimi: readable(shareByContent.get(c.id) ?? null),
          zamanlamaKimlikleri: (schedulesByContent.get(c.id) ?? []).map((s) => s.id),
          planMaddesiKimlikleri: (planItemsByContent.get(c.id) ?? []).map((p) => p.id),
        })),
    );
    const logsBySchedule = groupBy(get("publish_logs"), "schedule_id");
    const snapsBySchedule = groupBy(get("insight_snapshots"), "schedule_id");
    await topic(
      "zamanlamalar.json",
      "Zamanlamalar/yayınlar (schedules) + yayın günlükleri (publish_logs)",
      get("schedules")
        .sort(byNumber("scheduled_at"))
        .map((s) => ({
          ...readable(s),
          icerikBasligi: contentsById.get(s.content_id)?.title ?? null,
          yayinGunlukleri: (logsBySchedule.get(s.id) ?? []).sort(byNumber("attempt")).map(readable),
        })),
    );
    await topic(
      "performans.json",
      "Performans verisi: gönderi metrikleri (post_insights), ölçüm geçmişi (insight_snapshots), takipçi geçmişi (account_insights)",
      {
        gonderiler: get("post_insights").map((p) => ({
          ...readable(p),
          olcumGecmisi: (snapsBySchedule.get(p.schedule_id) ?? [])
            .sort(byNumber("at"))
            .map(readable),
        })),
        olcumGecmisiTumu: get("insight_snapshots").sort(byNumber("at")).map(readable),
        hesapTakipcileri: get("account_insights").map(readable),
      },
    );
    const actionsByComment = groupBy(get("comment_actions"), "comment_id");
    await topic(
      "yorumlar.json",
      "Gönderi yorumları ve yorum eylemleri (post_comments + comment_actions)",
      get("post_comments")
        .sort(byNumber("created_at"))
        .map((c) => ({
          ...readable(c),
          eylemler: (actionsByComment.get(c.id) ?? []).map(readable),
        })),
    );
    const itemsByPlan = groupBy(get("plan_items"), "plan_id");
    await topic(
      "planlar.json",
      "İçerik planları ve maddeleri (content_plans + plan_items)",
      get("content_plans")
        .sort(byNumber("created_at"))
        .map((p) => ({
          ...readable(p),
          maddeler: (itemsByPlan.get(p.id) ?? []).sort(byNumber("position")).map(readable),
        })),
    );
    const messagesByConv = groupBy(get("messages"), "conversation_id");
    const runsByConv = groupBy(get("agent_runs"), "conversation_id");
    const aliasesByConv = groupBy(get("conversation_aliases"), "conversation_id");
    const aliasNamesByConv = groupBy(get("conversation_alias_names"), "conversation_id");
    const eventsByConv = groupBy(get("conversation_events"), "conversation_id");
    await topic(
      "sohbetler.json",
      "Sohbetler + mesajlar + ajan çalışmaları + takma adlar (ham olay akışı: veritabani/conversation_events.json)",
      get("conversations")
        .sort(byNumber("created_at"))
        .map((c) => ({
          ...readable(c),
          mesajlar: (messagesByConv.get(c.id) ?? [])
            .sort((a, b) => a.created_at - b.created_at || a.id.localeCompare(b.id))
            .map(readable),
          calismalar: (runsByConv.get(c.id) ?? []).sort(byNumber("created_at")).map(readable),
          takmaAdlar: (aliasesByConv.get(c.id) ?? []).map((a) => ({
            ...readable(a),
            asset_dosya: file(a.asset_id),
          })),
          takmaAdIsimleri: (aliasNamesByConv.get(c.id) ?? []).map(readable),
          olaySayisi: (eventsByConv.get(c.id) ?? []).length,
        })),
    );
    const tokenByAccount = indexBy(get("social_account_tokens"), "social_account_id");
    const followersByAccount = groupBy(get("account_insights"), "social_account_id");
    const syncByAccount = indexBy(get("engagement_sync"), "social_account_id");
    const importsByAccount = groupBy(get("instagram_imports"), "social_account_id");
    await topic(
      "sosyal-hesaplar.json",
      "Sosyal hesaplar (belirteç/şifreli anahtar YOK; yalnız kapsam, süre, sağlık bilgisi)",
      get("social_accounts").map((a) => ({
        ...readable(a),
        belirtecBilgisi: readable(tokenByAccount.get(a.id) ?? null),
        takipciGecmisi: (followersByAccount.get(a.id) ?? []).map(readable),
        etkilesimSenkronu: readable(syncByAccount.get(a.id) ?? null),
        instagramAktarimlari: (importsByAccount.get(a.id) ?? []).map(readable),
      })),
    );
    await topic(
      "muzik.json",
      "Markanın müzik parçaları (music_tracks)",
      get("music_tracks").map((m) => ({ ...readable(m), asset_dosya: file(m.asset_id) })),
    );
    await topic(
      "onaylar.json",
      "Onay istekleri (approval_requests: ürün görseli, varyant, ürün fotoğrafı iyileştirme)",
      get("approval_requests")
        .sort(byNumber("created_at"))
        .map((a) => ({
          ...readable(a),
          asset_dosyalari: parseJsonArray(a.asset_ids).map((id) => ({
            assetId: id,
            dosya: file(id),
          })),
        })),
    );
    await topic(
      "musteri.json",
      "Müşteri tarafı: markaya bağlı kullanıcılar (parola özeti YOK), müşteri yüklemeleri, Mac istekleri",
      {
        kullanicilar: get("users").map(readable),
        markaKullanicilari: get("user_brands").map(readable),
        yuklemeler: get("client_uploads").map((u) => ({
          ...readable(u),
          asset_dosya: file(u.asset_id),
        })),
        macIstekleri: get("mac_requests").map(readable),
      },
    );
  }

  await topic(
    "varliklar.json",
    "Bu yedekteki tüm medya varlıkları: kayıt + Vision analizi + dosya yolu + doğrulama + kullanım yerleri",
    assets.map((a) => ({
      ...readable(a),
      silindi: a.deleted_at != null,
      baskaMarkanin: a.brand_id !== B,
      dosya: files.get(a.id)?.dosya ?? null,
      aktarim: files.get(a.id) ?? null,
      analiz: readable(analyses.get(a.id) ?? null),
      kullanimlar: assetUses(a.id),
    })),
  );
  await topic(
    "r2-nesneleri.json",
    "R2 nesnesi → dosya eşlemesi (içe aktarmada aynı anahtar ve meta veriyle geri yazmak için)",
    r2Exported,
  );

  // 9. verification
  const problems = [];
  const mediaChecks = [];
  for (const a of assets) {
    const e = files.get(a.id);
    const check = {
      assetId: a.id,
      dosya: e?.dosya ?? null,
      beklenenBoyut: a.bytes,
      sonuc: "tamam",
    };
    if (!e || e.sorun || !e.dosya) {
      check.sonuc = `eksik: ${e?.sorun ?? "yazılmadı"}`;
    } else {
      try {
        const disk = await sha256File(join(root, e.dosya));
        check.diskBoyut = disk.size;
        const issues = [];
        if (disk.size <= 0) issues.push("boyut 0");
        if (disk.size !== a.bytes) issues.push(`boyut ${disk.size} ≠ kayıt ${a.bytes}`);
        if (e.r2Boyut != null && disk.size !== e.r2Boyut) issues.push(`boyut ≠ R2 ${e.r2Boyut}`);
        if (disk.sha256 !== String(a.sha256).toLowerCase()) issues.push("sha256 uyuşmuyor");
        if (issues.length) check.sonuc = issues.join("; ");
      } catch (error) {
        check.sonuc = `okunamadı: ${error.message}`;
      }
    }
    if (check.sonuc !== "tamam") problems.push({ tur: "medya", ...check });
    mediaChecks.push(check);
  }
  for (const x of extraR2) {
    const disk = statSync(join(root, x.dosya)).size;
    if (disk !== x.beklenen || disk <= 0) {
      problems.push({ tur: "r2-nesnesi", key: x.key, dosya: x.dosya, beklenen: x.beklenen, disk });
    }
  }
  for (const f of systemFonts) {
    if (f.sorun)
      problems.push({ tur: "sistem-yazi-tipi", aile: f.aile, stil: f.stil, sorun: f.sorun });
    else if (f.boyut !== f.kaynakBoyut || f.boyut <= 0) {
      problems.push({ tur: "sistem-yazi-tipi", aile: f.aile, stil: f.stil, sorun: "boyut farklı" });
    }
  }
  for (const id of referencedMissing) {
    problems.push({
      tur: "kayip-varlik",
      assetId: id,
      sorun: "Kayıtlarda geçiyor ama assets tablosunda yok",
      kullanimlar: uses.get(id),
    });
  }
  for (const n of notExportedR2) problems.push({ tur: "r2-disarida", ...n });
  if (kitObject && !kitText) problems.push({ tur: "kit", sorun: kitProblem });

  // Independent counts on the snapshot (joins) vs. rows read back from disk.
  const countSql = {
    brands: "select count(*) n from brands where id = ?",
    tenants:
      "select count(*) n from tenants where id = (select tenant_id from brands where id = ?)",
    brand_profiles: "select count(*) n from brand_profiles where brand_id = ?",
    brand_products: "select count(*) n from brand_products where brand_id = ?",
    brand_skills: "select count(*) n from brand_skills where brand_id = ?",
    brand_skill_versions:
      "select count(*) n from brand_skill_versions v join brand_skills s on s.id = v.skill_id where s.brand_id = ?",
    content_templates: "select count(*) n from content_templates where brand_id = ?",
    content_template_slides:
      "select count(*) n from content_template_slides s join content_templates t on t.id = s.template_id where t.brand_id = ?",
    brand_check_settings: "select count(*) n from brand_check_settings where brand_id = ?",
    brand_planning_settings: "select count(*) n from brand_planning_settings where brand_id = ?",
    brand_series_profiles: "select count(*) n from brand_series_profiles where brand_id = ?",
    publish_locations: "select count(*) n from publish_locations where brand_id = ?",
  };
  if (full) {
    Object.assign(countSql, {
      assets: "select count(*) n from assets where brand_id = ?",
      asset_analyses:
        "select count(*) n from asset_analyses x join assets a on a.id = x.asset_id where a.brand_id = ?",
      contents: "select count(*) n from contents where brand_id = ?",
      content_versions:
        "select count(*) n from content_versions v join contents c on c.id = v.content_id where c.brand_id = ?",
      content_version_slides:
        "select count(*) n from content_version_slides s join content_versions v on v.id = s.version_id join contents c on c.id = v.content_id where c.brand_id = ?",
      content_version_documents:
        "select count(*) n from content_version_documents d join content_versions v on v.id = d.version_id join contents c on c.id = v.content_id where c.brand_id = ?",
      content_check_runs:
        "select count(*) n from content_check_runs where brand_id = ?1 or content_id in (select id from contents where brand_id = ?1)",
      client_feedback:
        "select count(*) n from client_feedback where brand_id = ?1 or content_id in (select id from contents where brand_id = ?1)",
      client_shares: "select count(*) n from client_shares where brand_id = ?",
      client_uploads: "select count(*) n from client_uploads where brand_id = ?",
      social_accounts: "select count(*) n from social_accounts where brand_id = ?",
      social_account_tokens:
        "select count(*) n from social_account_tokens t join social_accounts a on a.id = t.social_account_id where a.brand_id = ?",
      account_insights:
        "select count(*) n from account_insights t join social_accounts a on a.id = t.social_account_id where a.brand_id = ?",
      engagement_sync:
        "select count(*) n from engagement_sync t join social_accounts a on a.id = t.social_account_id where a.brand_id = ?",
      instagram_imports: "select count(*) n from instagram_imports where brand_id = ?",
      schedules:
        "select count(*) n from schedules where brand_id = ?1 or content_id in (select id from contents where brand_id = ?1)",
      publish_logs:
        "select count(*) n from publish_logs l join schedules s on s.id = l.schedule_id where s.brand_id = ?1 or s.content_id in (select id from contents where brand_id = ?1)",
      insight_snapshots:
        "select count(*) n from insight_snapshots l join schedules s on s.id = l.schedule_id where s.brand_id = ?1 or s.content_id in (select id from contents where brand_id = ?1)",
      post_insights: "select count(*) n from post_insights where brand_id = ?",
      post_comments: "select count(*) n from post_comments where brand_id = ?",
      comment_actions:
        "select count(*) n from comment_actions x join post_comments c on c.id = x.comment_id where c.brand_id = ?",
      content_plans: "select count(*) n from content_plans where brand_id = ?",
      plan_items:
        "select count(*) n from plan_items i join content_plans p on p.id = i.plan_id where p.brand_id = ?",
      conversations: "select count(*) n from conversations where brand_id = ?",
      messages:
        "select count(*) n from messages m join conversations c on c.id = m.conversation_id where c.brand_id = ?",
      conversation_events:
        "select count(*) n from conversation_events m join conversations c on c.id = m.conversation_id where c.brand_id = ?",
      agent_runs:
        "select count(*) n from agent_runs m join conversations c on c.id = m.conversation_id where c.brand_id = ?",
      conversation_aliases:
        "select count(*) n from conversation_aliases m join conversations c on c.id = m.conversation_id where c.brand_id = ?",
      conversation_alias_names:
        "select count(*) n from conversation_alias_names m join conversations c on c.id = m.conversation_id where c.brand_id = ?",
      approval_requests: "select count(*) n from approval_requests where brand_id = ?",
      mac_requests: "select count(*) n from mac_requests where brand_id = ?",
      music_tracks: "select count(*) n from music_tracks where brand_id = ?",
      music_notices: "select count(*) n from music_notices where brand_id = ?",
      ai_usage: "select count(*) n from ai_usage where brand_id = ?",
      audit_log: "select count(*) n from audit_log where brand_id = ?",
      user_brands: "select count(*) n from user_brands where brand_id = ?",
      jobs: "select count(*) n from jobs where brand_id = ?",
    });
  }
  const tableChecks = {};
  for (const t of tableOrder) {
    const onDisk = JSON.parse(
      await readFile(join(root, "veritabani", `${t}.json`), "utf8"),
    ).satirlar;
    const check = { disk: onDisk.length };
    if (countSql[t] && tableNames.has(t)) {
      const subset =
        t === "assets" || t === "jobs"
          ? onDisk.filter((r) => r.brand_id === B).length
          : onDisk.length;
      check.veritabani = db.prepare(countSql[t]).get(B).n;
      check.diskMarkaya = subset;
      check.esit = check.veritabani === subset;
      if (!check.esit) {
        problems.push({ tur: "sayi", tablo: t, veritabani: check.veritabani, disk: subset });
      }
    }
    tableChecks[t] = check;
  }
  if (!full) {
    // brand scope: every asset the kit, products, templates and profiles point at must be here
    const wanted = [...uses.keys()].filter((id) => allAssetIds.has(id));
    tableChecks.assets = {
      ...tableChecks.assets,
      beklenenReferans: wanted.length,
      esit: wanted.every((id) => assetsById.has(id)),
    };
  }

  // Topic files read back.
  const readBack = async (name) => JSON.parse(await readFile(join(root, name), "utf8"));
  const topicChecks = {};
  const urunler = await readBack("urunler.json");
  topicChecks["urunler.json"] = { kayit: urunler.length, beklenen: counts.brand_products ?? 0 };
  topicChecks["profiller.json"] = {
    kayit: (await readBack("profiller.json")).length,
    beklenen: counts.brand_profiles ?? 0,
  };
  const skiller = await readBack("skiller.json");
  topicChecks["skiller.json"] = {
    kayit: skiller.length,
    surum: skiller.reduce((n, s) => n + s.surumler.length, 0),
    beklenen: counts.brand_skills ?? 0,
    beklenenSurum: counts.brand_skill_versions ?? 0,
  };
  topicChecks["sablonlar.json"] = {
    kayit: (await readBack("sablonlar.json")).length,
    beklenen: counts.content_templates ?? 0,
  };
  topicChecks["varliklar.json"] = {
    kayit: (await readBack("varliklar.json")).length,
    beklenen: assets.length,
  };
  if (full) {
    const icerikler = await readBack("icerikler.json");
    topicChecks["icerikler.json"] = {
      kayit: icerikler.length,
      surum: icerikler.reduce((n, c) => n + c.surumler.length, 0),
      slayt: icerikler.reduce(
        (n, c) => n + c.surumler.reduce((m, v) => m + v.slaytlar.length, 0),
        0,
      ),
      beklenen: counts.contents ?? 0,
      beklenenSurum: counts.content_versions ?? 0,
      beklenenSlayt: counts.content_version_slides ?? 0,
    };
    const sohbetler = await readBack("sohbetler.json");
    topicChecks["sohbetler.json"] = {
      kayit: sohbetler.length,
      mesaj: sohbetler.reduce((n, c) => n + c.mesajlar.length, 0),
      beklenen: counts.conversations ?? 0,
      beklenenMesaj: counts.messages ?? 0,
    };
    const planlar = await readBack("planlar.json");
    topicChecks["planlar.json"] = {
      kayit: planlar.length,
      madde: planlar.reduce((n, p) => n + p.maddeler.length, 0),
      beklenen: counts.content_plans ?? 0,
      beklenenMadde: counts.plan_items ?? 0,
    };
    const zaman = await readBack("zamanlamalar.json");
    topicChecks["zamanlamalar.json"] = {
      kayit: zaman.length,
      gunluk: zaman.reduce((n, s) => n + s.yayinGunlukleri.length, 0),
      beklenen: counts.schedules ?? 0,
      beklenenGunluk: counts.publish_logs ?? 0,
    };
  }
  for (const [name, c] of Object.entries(topicChecks)) {
    const pairs = Object.keys(c)
      .filter((k) => k.startsWith("beklenen"))
      .map((k) => {
        const actualKey = k === "beklenen" ? "kayit" : k.replace("beklenen", "").toLowerCase();
        return [c[actualKey], c[k]];
      });
    c.esit = pairs.every(([a, b]) => a === b);
    if (!c.esit) problems.push({ tur: "konu-dosyasi", dosya: name, ...c });
  }

  // API cross-check (live API; Studio may have changed since the snapshot).
  const apiChecks = {};
  if (!api.off) {
    const cmp = (name, apiValue, diskValue, note) => {
      apiChecks[name] = { api: apiValue, disk: diskValue, esit: apiValue === diskValue };
      if (note) apiChecks[name].not = note;
      if (!apiChecks[name].esit)
        problems.push({ tur: "api", kontrol: name, api: apiValue, disk: diskValue });
    };
    const safe = async (name, fn) => {
      try {
        await fn();
      } catch (error) {
        apiChecks[name] = { hata: error.message };
        problems.push({ tur: "api-hatasi", kontrol: name, hata: error.message });
      }
    };
    await safe("marka", async () => cmp("marka.adi", api.brand?.name, brand.name));
    await safe("urunler", async () => {
      cmp(
        "urunler",
        (await api.list(`/api/brands/${B}/products`)).length,
        counts.brand_products ?? 0,
      );
    });
    await safe("profiller", async () => {
      cmp(
        "profiller",
        (await api.list(`/api/brands/${B}/profiles`)).length,
        counts.brand_profiles ?? 0,
      );
    });
    await safe("skiller", async () => {
      const skills = await api.list(`/api/brands/${B}/skills`);
      cmp("skiller", skills.length, counts.brand_skills ?? 0);
      let versions = 0;
      for (const s of skills)
        versions += (await api.list(`/api/brands/${B}/skills/${s.id}/versions`)).length;
      cmp("skill-surumleri", versions, counts.brand_skill_versions ?? 0);
    });
    await safe("sablonlar", async () => {
      cmp(
        "sablonlar",
        (await api.list(`/api/brands/${B}/templates`)).length,
        counts.content_templates ?? 0,
      );
    });
    await safe("yayin-konumlari", async () => {
      cmp(
        "yayin-konumlari",
        (await api.list(`/api/brands/${B}/publish-locations`)).length,
        counts.publish_locations ?? 0,
      );
    });
    await safe("kit", async () => {
      const k = await api.request(`/api/brands/${B}/kit`);
      const ids = (x) =>
        JSON.stringify([
          ...(x.logos ?? []).map((l) => l.assetId),
          ...(x.fonts ?? []).map((f) => f.assetId ?? `${f.family}/${f.source}`),
          ...(x.samples ?? []).map((s) => s.assetId),
          ...(x.palette ?? []).map((p) => p.hex),
        ]);
      cmp("kit.referanslari", ids(k), ids(kit));
    });
    await safe("varliklar", async () => {
      const listed = await api.list(`/api/assets?brandId=${B}&deleted=include`);
      const byId = indexBy(listed, "id");
      if (full) cmp("varliklar", listed.length, assets.filter((a) => a.brand_id === B).length);
      let ok = 0;
      const bad = [];
      for (const check of mediaChecks) {
        let info = byId.get(check.assetId);
        if (!info) {
          try {
            info = await api.request(`/api/assets/${check.assetId}`);
          } catch {
            info = null;
          }
        }
        const a = assetsById.get(check.assetId);
        if (!info) bad.push({ assetId: check.assetId, sorun: "API'de yok" });
        else if (info.bytes !== check.diskBoyut) {
          bad.push({
            assetId: check.assetId,
            sorun: `API bayt ${info.bytes} ≠ disk ${check.diskBoyut}`,
          });
        } else if (info.sha256 !== a.sha256)
          bad.push({ assetId: check.assetId, sorun: "API sha256 farklı" });
        else ok++;
      }
      apiChecks["varlik-baytlari"] = { tamam: ok, sorunlu: bad.length, ayrinti: bad };
      for (const b of bad) problems.push({ tur: "api-varlik", ...b });
    });
    if (full) {
      await safe("icerikler", async () => {
        const list = await api.list(`/api/contents?brandId=${B}&deleted=include`);
        cmp("icerikler", list.length, counts.contents ?? 0);
        let versions = 0;
        const failed = [];
        for (const c of list) {
          try {
            versions += (await api.list(`/api/contents/${c.id}/versions`)).length;
          } catch (error) {
            failed.push({ icerikId: c.id, hata: error.message });
          }
        }
        cmp(
          "icerik-surumleri",
          versions,
          failed.length
            ? get("content_versions").filter(
                (v) => !failed.some((f) => f.icerikId === v.content_id),
              ).length
            : (counts.content_versions ?? 0),
          failed.length ? `${failed.length} içeriğin sürümleri API'den okunamadı` : undefined,
        );
        if (failed.length) apiChecks["icerik-surumleri"].okunamayan = failed;
      });
      await safe("sohbetler", async () => {
        const list = await api.list(`/api/conversations?brandId=${B}&audience=all`);
        cmp("sohbetler", list.length, counts.conversations ?? 0);
        let messages = 0;
        for (const c of list)
          messages += (await api.list(`/api/conversations/${c.id}/messages`)).length;
        cmp("mesajlar", messages, counts.messages ?? 0);
      });
      await safe("planlar", async () => {
        const list = await api.list(`/api/plans?brandId=${B}`);
        cmp("planlar", list.length, counts.content_plans ?? 0);
        cmp(
          "plan-maddeleri",
          list.reduce((n, p) => n + (p.items?.length ?? 0), 0),
          counts.plan_items ?? 0,
        );
      });
      await safe("zamanlamalar", async () => {
        const list = await api.list(`/api/schedules?brandId=${B}`);
        cmp("zamanlamalar", list.length, counts.schedules ?? 0);
        let logs = 0;
        for (const s of list) logs += (await api.list(`/api/schedules/${s.id}/logs`)).length;
        cmp("yayin-gunlukleri", logs, counts.publish_logs ?? 0);
      });
      await safe("sosyal-hesaplar", async () => {
        cmp(
          "sosyal-hesaplar",
          (await api.list(`/api/social-accounts?brandId=${B}`)).length,
          counts.social_accounts ?? 0,
        );
      });
      await safe("muzik", async () => {
        cmp(
          "muzik",
          (await api.list(`/api/music/tracks?brandId=${B}&scope=brand`)).length,
          counts.music_tracks ?? 0,
        );
      });
    }
  }

  const mediaBytes = mediaChecks.reduce((n, c) => n + (c.diskBoyut ?? 0), 0);
  const folderStats = new Map();
  for (const c of mediaChecks) {
    if (!c.dosya) continue;
    const parts = c.dosya.split("/");
    const key = ["kit", "kutuphane", "silinenler"].includes(parts[1])
      ? `medya/${parts[1]}/${parts[2]}/`
      : `medya/${parts[1]}/`;
    const s = folderStats.get(key) ?? { dosya: 0, bayt: 0 };
    s.dosya++;
    s.bayt += c.diskBoyut ?? 0;
    folderStats.set(key, s);
  }
  for (const f of systemFonts) {
    if (!f.dosya) continue;
    const key = "medya/kit/yazi-tipleri/sistem/ (Mac'ten, Studio varlığı değil)";
    const s = folderStats.get(key) ?? { dosya: 0, bayt: 0 };
    s.dosya++;
    s.bayt += f.boyut ?? 0;
    folderStats.set(key, s);
  }
  const mediaOk = mediaChecks.filter((c) => c.sonuc === "tamam").length;

  const verification = {
    tarih: new Date().toISOString(),
    ozet: {
      sorunSayisi: problems.length,
      medya: { toplam: mediaChecks.length, tamam: mediaOk, sorunlu: mediaChecks.length - mediaOk },
      apiKontrolu: api.off ? `yapılmadı: ${api.off}` : api.base,
    },
    sorunlar: problems,
    tablolar: tableChecks,
    konuDosyalari: topicChecks,
    api: apiChecks,
    medya: mediaChecks,
    gizliAyiklama: {
      cikarilanSutunlar: Object.fromEntries([...droppedColumns].map(([t, s]) => [t, [...s]])),
      degistirilenDegerler: redactions,
    },
    kapsamDisiReferanslar: [...outOfScopeRefs.entries()].map(([assetId, tablo]) => ({
      assetId,
      tablo,
    })),
    disaridaBirakilanR2: notExportedR2,
    kucukResimOnbellegi: {
      nesne: thumbCount,
      bayt: thumbBytes,
      not: "thumbs/ türetilmiş önbellek, yazılmadı",
    },
  };
  await writeJson(join(root, "dogrulama.json"), verification);

  // 10. marka.json and OKU.md
  const summaryCounts = {
    urun: counts.brand_products ?? 0,
    profilSurumu: counts.brand_profiles ?? 0,
    skill: counts.brand_skills ?? 0,
    skillSurumu: counts.brand_skill_versions ?? 0,
    sablon: counts.content_templates ?? 0,
    yayinKonumu: counts.publish_locations ?? 0,
    varlik: assets.length,
    varlikSilinmis: assets.filter((a) => a.deleted_at != null).length,
    medyaBayt: mediaBytes,
    ...(full
      ? {
          icerik: counts.contents ?? 0,
          icerikSilinmis: get("contents").filter((c) => c.deleted_at != null).length,
          icerikTurleri: Object.fromEntries(
            [...groupBy(get("contents"), "type")].map(([k, v]) => [k, v.length]),
          ),
          surum: counts.content_versions ?? 0,
          slayt: counts.content_version_slides ?? 0,
          wecraBelgesi: counts.content_version_documents ?? 0,
          kontrol: counts.content_check_runs ?? 0,
          zamanlama: counts.schedules ?? 0,
          yayinGunlugu: counts.publish_logs ?? 0,
          plan: counts.content_plans ?? 0,
          planMaddesi: counts.plan_items ?? 0,
          sohbet: counts.conversations ?? 0,
          mesaj: counts.messages ?? 0,
          sohbetOlayi: counts.conversation_events ?? 0,
          ajanCalismasi: counts.agent_runs ?? 0,
          sosyalHesap: counts.social_accounts ?? 0,
          gonderiPerformansi: counts.post_insights ?? 0,
          olcum: counts.insight_snapshots ?? 0,
          yorum: counts.post_comments ?? 0,
          muzik: counts.music_tracks ?? 0,
          onayIstegi: counts.approval_requests ?? 0,
          is: counts.jobs ?? 0,
          aiKullanim: counts.ai_usage ?? 0,
          denetimGunlugu: counts.audit_log ?? 0,
        }
      : {}),
  };
  await writeJson(join(root, "marka.json"), {
    _yedek: {
      bicimSurumu: FORMAT_VERSION,
      olusturan: "scripts/export-brand.mjs",
      baslangic: startedAt.toISOString(),
      bitis: new Date().toISOString(),
      kapsam: opt.scope,
      studioVeriKlasoru: paths.dataDir,
      studioSurumu: api.health?.version ?? null,
      semaSonGoc: migrations.at(-1)?.name ?? null,
      anlikGoruntu: snapshots,
      apiKontrolu: api.off ? null : api.base,
      iceAktarmaSirasi: tableOrder,
    },
    marka: readable(brand),
    kiraci: readable(get("tenants")[0] ?? null),
    sayilar: summaryCounts,
    tabloSatirlari: counts,
    dosyalar: {
      "marka.json": "Bu dosya: marka kaydı, sayılar, yedek bilgisi",
      ...topicFiles,
      "dogrulama.json": "Sayı, dosya boyutu/sha256 ve API karşılaştırmaları; sorun listesi",
      "veritabani/":
        "Her tablonun satırları birebir (içe aktarma kaynağı) + _sema.sql + _gocler.json",
      "medya/": "Varlık dosyaları (ad__assetId.uzantı)",
      "r2/": "Varlık olmayan ham R2 nesneleri (kit.json)",
    },
  });

  const allFiles = await walk(root);
  let totalBytes = 0;
  for (const f of allFiles) totalBytes += (await stat(f)).size;
  const md = buildReadme({
    brand,
    opt,
    full,
    summaryCounts,
    counts,
    tableChecks,
    topicChecks,
    apiChecks,
    api,
    problems,
    mediaOk,
    mediaChecks,
    totalBytes,
    fileCount: allFiles.length + 1,
    mediaBytes,
    snapshots,
    migrations,
    droppedColumns,
    redactions,
    thumbCount,
    thumbBytes,
    systemFonts,
    outOfScopeRefs,
    kitObject,
    topicFiles,
    folderStats,
  });
  await writeNew(join(root, "OKU.md"), md);

  // console summary
  const finalFiles = await walk(root);
  let finalBytes = 0;
  for (const f of finalFiles) finalBytes += (await stat(f)).size;
  log("");
  log(`Yazıldı: ${root}`);
  log(`  dosya: ${finalFiles.length}, toplam: ${humanBytes(finalBytes)} (${finalBytes} bayt)`);
  log(`  medya: ${mediaOk}/${mediaChecks.length} doğrulandı (${humanBytes(mediaBytes)})`);
  for (const [k, v] of Object.entries(summaryCounts)) {
    if (typeof v !== "object") log(`  ${k}: ${v}`);
  }
  log(
    problems.length
      ? `SORUN: ${problems.length} (dogrulama.json → sorunlar)`
      : "Doğrulama: sorun yok.",
  );
  for (const p of problems.slice(0, 30)) log(`  - ${JSON.stringify(p)}`);
  db.close();
  for (const r2 of r2Dbs) r2.close();
  return problems.length ? 3 : 0;
}

function buildReadme(x) {
  const { brand, opt, full, summaryCounts: s } = x;
  const row = (a, b) => `| ${a} | ${b} |`;
  const lines = [];
  lines.push(`# ${brand.name} · Studio yedeği`);
  lines.push("");
  lines.push(
    `Oluşturulma: ${new Date().toISOString()} · Kapsam: **${full ? "KOMPLE (full)" : "YALNIZ MARKA BİLGİSİ (brand)"}** · Marka kimliği: \`${brand.id}\``,
  );
  lines.push("");
  lines.push(
    `Kaynak: bu Mac'teki Studio (${x.api.health?.version ? `sürüm ${x.api.health.version}, ` : ""}şema göçü \`${x.migrations.at(-1)?.name ?? "?"}\`). Veri, Studio'nun D1 ve R2 depolarının salt-okunur anlık görüntüsünden okundu (D1: ${x.snapshots.d1}; R2: ${x.snapshots.r2.join(", ")}). Medya baytları R2 blob dosyalarından kopyalandı. Studio verisinde hiçbir şey değiştirilmedi.`,
  );
  lines.push("");
  lines.push("## Sayılar");
  lines.push("");
  lines.push("| Ne | Sayı |");
  lines.push("|---|---|");
  lines.push(row("Ürün", s.urun));
  lines.push(row("Profil sürümü", s.profilSurumu));
  lines.push(row("Skill / skill sürümü", `${s.skill} / ${s.skillSurumu}`));
  lines.push(row("Şablon", s.sablon));
  lines.push(row("Yayın konumu", s.yayinKonumu));
  lines.push(
    row("Medya varlığı (dosya)", `${s.varlik} (çöp kutusundaki ${s.varlikSilinmis} dahil)`),
  );
  lines.push(row("Medya toplamı", `${humanBytes(s.medyaBayt)} (${s.medyaBayt} bayt)`));
  if (full) {
    lines.push(
      row(
        "İçerik",
        `${s.icerik} (silinmiş ${s.icerikSilinmis}; ${Object.entries(s.icerikTurleri)
          .map(([k, v]) => `${k} ${v}`)
          .join(", ")})`,
      ),
    );
    lines.push(
      row("İçerik sürümü / slayt / Wecra belgesi", `${s.surum} / ${s.slayt} / ${s.wecraBelgesi}`),
    );
    lines.push(row("Kontrol çalıştırması", s.kontrol));
    lines.push(row("Zamanlama / yayın günlüğü", `${s.zamanlama} / ${s.yayinGunlugu}`));
    lines.push(row("Plan / plan maddesi", `${s.plan} / ${s.planMaddesi}`));
    lines.push(
      row(
        "Sohbet / mesaj / olay / ajan çalışması",
        `${s.sohbet} / ${s.mesaj} / ${s.sohbetOlayi} / ${s.ajanCalismasi}`,
      ),
    );
    lines.push(row("Sosyal hesap", s.sosyalHesap));
    lines.push(
      row(
        "Gönderi performansı / ölçüm / yorum",
        `${s.gonderiPerformansi} / ${s.olcum} / ${s.yorum}`,
      ),
    );
    lines.push(row("Müzik parçası", s.muzik));
    lines.push(row("Onay isteği", s.onayIstegi));
    lines.push(
      row(
        "İş (jobs) / AI kullanım / denetim günlüğü",
        `${s.is} / ${s.aiKullanim} / ${s.denetimGunlugu}`,
      ),
    );
  }
  lines.push(row("Bu klasördeki dosya", x.fileCount));
  lines.push(row("Bu klasörün toplam boyutu", `${humanBytes(x.totalBytes)} (OKU.md hariç)`));
  lines.push("");
  lines.push("## Doğrulama");
  lines.push("");
  lines.push(
    `- Medya: ${x.mediaOk}/${x.mediaChecks.length} dosya diskte var, boyutu > 0, bayt sayısı varlık kaydıyla ve R2 nesnesiyle aynı, SHA-256 kayıttakiyle aynı.`,
  );
  const tableBad = Object.entries(x.tableChecks).filter(([, c]) => c.esit === false);
  lines.push(
    `- Tablo sayıları (anlık görüntüde bağımsız sayım ↔ diske yazılan satır): ${tableBad.length ? `${tableBad.length} tabloda fark var` : "hepsi eşit"}.`,
  );
  const topicBad = Object.entries(x.topicChecks).filter(([, c]) => !c.esit);
  lines.push(
    `- Konu dosyaları geri okundu: ${topicBad.length ? `${topicBad.length} dosyada fark var` : "sayılar tablolarla eşit"}.`,
  );
  if (x.api.off) lines.push(`- API karşılaştırması yapılmadı: ${x.api.off}.`);
  else {
    const apiBad = Object.entries(x.apiChecks).filter(
      ([, c]) => c.esit === false || c.hata || c.sorunlu,
    );
    lines.push(
      `- Canlı API (${x.api.base}) ile karşılaştırma: ${apiBad.length ? `${apiBad.length} kontrolde fark/hata` : "tüm kontroller eşit"} (API canlıdır; yedek sırasında Studio kullanıldıysa küçük farklar olabilir).`,
    );
  }
  lines.push(
    `- Toplam sorun: **${x.problems.length}** (ayrıntı: \`dogrulama.json\` → \`sorunlar\`).`,
  );
  for (const p of x.problems.slice(0, 40)) lines.push(`  - \`${JSON.stringify(p)}\``);
  lines.push("");
  lines.push("## Dosyalar");
  lines.push("");
  lines.push("| Dosya | İçerik |");
  lines.push("|---|---|");
  lines.push(
    row(
      "`marka.json`",
      "Marka kaydı (brands), kiracı, özet sayılar, yedek bilgisi, içe aktarma sırası",
    ),
  );
  for (const [name, desc] of Object.entries(x.topicFiles)) lines.push(row(`\`${name}\``, desc));
  lines.push(row("`dogrulama.json`", "Tüm kontroller ve sorun listesi"));
  lines.push(
    row(
      "`veritabani/<tablo>.json`",
      "Tablo satırları BİREBİR (sütun adları ve değerleri veritabanındaki gibi; JSON sütunları metin olarak) → içe aktarmanın kaynağı",
    ),
  );
  lines.push(
    row(
      "`veritabani/_sema.sql`, `_gocler.json`",
      "Bu tabloların CREATE/INDEX tanımları ve uygulanmış göçler",
    ),
  );
  lines.push(row("`r2/kit.json`", "Marka kitinin R2'deki ham hali (bayt bayt)"));
  lines.push("");
  lines.push(
    "Konu dosyalarında satırlar okunabilir haldedir: JSON sütunları çözülmüş, `*_at` zamanları ISO tarih. Kimlikler ve sütun adları veritabanıyla aynıdır; `*_dosya` alanları ilgili medya dosyasının bu klasöre göre yoludur.",
  );
  lines.push("");
  lines.push("### medya/ düzeni");
  lines.push("");
  lines.push(
    "Her dosya bir kez yazılır, adı `<anlamlı ad>__<assetId>.<uzantı>`. Birden fazla yerde kullanılan dosya ilk uygun klasöre konur; tüm kullanım yerleri `varliklar.json` → `kullanimlar` alanındadır.",
  );
  lines.push("");
  lines.push("| Klasör | Dosya | Boyut |");
  lines.push("|---|---|---|");
  for (const [k, v] of [...x.folderStats].sort((a, b) => a[0].localeCompare(b[0]))) {
    lines.push(`| \`${k}\` | ${v.dosya} | ${humanBytes(v.bayt)} |`);
  }
  lines.push("");
  lines.push(
    "- `medya/kit/logolar/`, `medya/kit/yazi-tipleri/`, `medya/kit/ornek-postlar/`: kitte geçen dosyalar (`kit.json`).",
  );
  if (x.systemFonts.length) {
    lines.push(
      '- `medya/kit/yazi-tipleri/sistem/`: kitte "bu Mac\'te kurulu" diye geçen yazı tiplerinin `~/Library/Fonts` kopyası (Studio varlığı değil).',
    );
  }
  lines.push(
    "- `medya/urunler/<ürün adı>__<ürünId>/`: ürün fotoğrafları (`urunler.json` → `fotograflar`).",
  );
  if (full) {
    lines.push(
      "- `medya/icerikler/<başlık>__<içerikId>/`: `v<sürüm>-slayt-<n>` render edilmiş görsel/video, `v<sürüm>-wecra-belgesi` düzenlenebilir tuval belgesi. Çöp kutusundaki içerikler `medya/icerikler-silinen/` altında.",
    );
    lines.push(
      "- `medya/kutuphane/<tür>/`: kitaplıktaki diğer dosyalar (yüklemeler, AI görselleri, cihaz çerçeveleri, dışa aktarımlar ...).",
    );
    lines.push(
      "- `medya/silinenler/<tür>/`: çöp kutusundaki ve hiçbir kayıtta kullanılmayan dosyalar.",
    );
    lines.push("- `medya/musteri-yuklemeleri/`, `medya/muzik/`, `medya/sablonlar/`: varsa.");
  }
  lines.push("");
  lines.push("## Dışarıda bırakılanlar");
  lines.push("");
  const dropped = [...x.droppedColumns].map(([t, cols]) => `\`${t}\`: ${[...cols].join(", ")}`);
  lines.push(
    `- Gizli alanlar (yazılmadı): ${dropped.length ? dropped.join("; ") : "bu kapsamda yok"}. Sosyal hesapların erişim belirteçleri dahil değildir; içe aktarılırsa hesaplar yeniden bağlanmalıdır.`,
  );
  lines.push(
    `- Değeri gizli anahtar/belirteç gibi görünen metinler \`${REDACTED}\` ile değiştirildi: ${x.redactions.length} yer (liste: \`dogrulama.json\` → \`gizliAyiklama\`).`,
  );
  lines.push(
    `- \`thumbs/\` küçük resimleri (${x.thumbCount} nesne, ${humanBytes(x.thumbBytes)}): asıl dosyalardan yeniden üretilen önbellek.`,
  );
  if (!full) {
    lines.push(
      "- Kapsam gereği: üretilmiş içerikler (postlar, sürümler, renderlar), sohbetler, planlar, zamanlamalar, sosyal hesaplar, işler.",
    );
    if (x.outOfScopeRefs.size) {
      lines.push(
        `- \`ayarlar.json\` → \`seri\` (seri profili) üretilmiş postlara ve onların ${x.outOfScopeRefs.size} küçük resim/render varlığına kimlikle başvurur; bunlar kapsam dışı olduğu için dosyaları yok.`,
      );
    }
  } else {
    lines.push(
      "- Markasız (global) kayıtlar: markaya bağlı olmayan sohbetler, işler, AI kullanımı; global müzik parçaları; cihazlar, oturumlar, eşleştirme, dizin hesapları, yayın/ayna ayarları, AI anahtarları.",
    );
  }
  if (!x.kitObject) lines.push("- Bu markanın kayıtlı kiti yok.");
  lines.push(
    "- Studio'nun çalışma klasörleri (`worker/` önbellekleri, `drafts/` kaydedilmemiş düzenleyici taslakları, `desktop/` tarayıcı verisi).",
  );
  lines.push("");
  lines.push("## İçe aktarma notları");
  lines.push("");
  lines.push(
    "1. `veritabani/_gocler.json`'daki son göçle aynı şemaya sahip bir Studio'ya aktarın (`_sema.sql`).",
  );
  lines.push(
    "2. Satırları `marka.json` → `_yedek.iceAktarmaSirasi` sırasıyla, tek işlem içinde ve `PRAGMA defer_foreign_keys = ON` ile ekleyin (`contents` ↔ `content_versions`, `messages` ↔ `agent_runs` birbirine başvurur). `veritabani/` değerleri birebirdir; konu dosyalarındaki çözülmüş halleri kullanmayın.",
  );
  lines.push(
    "3. `r2-nesneleri.json`'daki her `dosya`yı aynı `key` ile, `http_metadata`/`custom_metadata` ile R2'ye geri yazın (kit dahil). Varlık satırındaki `bytes` ve `sha256` dosyayla doğrulanmıştır.",
  );
  if (full) {
    lines.push(
      "4. `social_account_tokens` satırlarında şifreli belirteç yoktur; `ciphertext`/`iv` NOT NULL olduğundan bu tabloyu atlayıp hesapları Studio'dan yeniden bağlayın. `users` satırlarında parola özeti yoktur.",
    );
    lines.push(
      "5. `jobs` tablosu markanın iş geçmişidir; içe aktarmak zorunlu değildir (başvuran sütunlar `ON DELETE SET NULL`).",
    );
  } else {
    lines.push(
      "4. Şablonların `source_content_id` alanı ve seri profilindeki içerik/varlık kimlikleri bu yedekte olmayan postlara başvurabilir; içe aktarırken boşaltın.",
    );
  }
  lines.push("");
  lines.push(`Betik: \`node scripts/export-brand.mjs ${brand.id} ${opt.scope} "<hedef klasör>"\``);
  lines.push("");
  return `${lines.join("\n")}\n`;
}

async function main() {
  let opt;
  try {
    opt = parseArgs(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    return 1;
  }
  if (opt.help) {
    log(USAGE);
    return 0;
  }
  const tmp = await mkdtemp(join(tmpdir(), "studio-yedek-"));
  try {
    return await run(opt, tmp);
  } catch (error) {
    process.stderr.write(`HATA: ${error.stack ?? error.message}\n`);
    return 1;
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}

process.exitCode = await main();
