#!/usr/bin/env node
// Imports one brand backup package (written by scripts/export-brand.mjs) into a new or empty
// Studio, keeping every id. Studio must be closed: the D1 database and the R2 store (miniflare's
// SQLite + blob files) are written directly.
//
//   node scripts/import-brand.mjs <package folder> [--data <state folder>] [--dry-run]
//   node scripts/import-brand.mjs --geri-al <backup folder> [--data <state folder>]
//
// What it does, in order:
//   1. Refuses while Studio runs (a live `host.lock` holder, or a process holding the D1 / R2
//      files open), or when the package is not a format-1 export.
//   2. Reads every media file of the package once: size, MD5 (= R2 etag) and SHA-256 must match
//      the package's records (asset rows, r2-nesneleri.json).
//   3. Checks the schema: the package's migrations must all be applied in the target; every table
//      and column of the package must exist there; a newer target may only add columns that are
//      nullable or have a default. Anything else stops the import (nothing is skipped silently).
//   4. Plans the rows (ids kept) and makes them safe for a new installation:
//      - social account tokens are not in the package (and never imported): accounts come in as
//        `needs_reauth`; users come in without a password (`invited`); no value sealed with the
//        old vault key is written (secret columns and secret-only tables are refused);
//      - pending schedules are cancelled (as the app's own cancel does), in-flight ones failed;
//        queued / running jobs, agent runs, streaming messages, Mac requests and pending comment
//        actions are cancelled or failed, so nothing starts again on its own;
//      - the brand's chat sessions of the old installation's AI CLI are dropped (a new session
//        starts from the stored messages);
//      - references to rows that are neither in the package nor in the target are cleared when
//        the column allows it (else the import stops); the series profile's cover thumbnails
//        that are not there are cleared.
//      It stops when the brand (id or slug), a row id, an asset object key, a social account or
//      a user e-mail / username already exists: nothing is overwritten.
//   5. Copies the target's D1 and R2 SQLite files to <state>/backups/ice-aktarma/<time>__<slug>/,
//      writes the media as new blob files, inserts every row in one D1 transaction (deferred
//      foreign keys) and the R2 object rows in one R2 transaction, and commits both.
//   6. Verifies: every written row read back equals the plan, every R2 object row and blob file
//      (size, SHA-256), `PRAGMA integrity_check` and `foreign_key_check`. Prints a JSON summary
//      (stdout; progress goes to stderr) and saves it in the backup folder.
//
// --dry-run does all of it on temporary copies of the target's databases (no blob files): the
// target is only read, and Studio may be open meanwhile.
// --geri-al <backup folder> undoes one import: puts the D1 / R2 files of that backup back and
// deletes the blob files the import wrote (anything done in Studio since is lost as well; the
// current files are kept aside first). Newest import first: it refuses while a later import of
// the same folder is still in place. There is no --replace: an existing brand is never touched.
//
// Exit codes: 0 imported and verified (dry-run: would import cleanly), 2 refused / stopped before
// anything was written, 3 written but the verification found problems, 1 failed (rolled back).
//
// Needs Node >= 24 (node:sqlite) and no packages.

import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  copyFileSync,
  createReadStream,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { mkdtemp, open, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, extname, join, resolve, sep } from "node:path";

// node:sqlite still prints an ExperimentalWarning on load; keep the output clean.
const printWarning = process.listeners("warning");
process.removeAllListeners("warning");
process.on("warning", (w) => {
  if (w.name !== "ExperimentalWarning") for (const l of printWarning) l(w);
});
const { DatabaseSync, backup } = await import("node:sqlite");

const FORMAT_VERSION = 1;
const REDACTED = "[GIZLI-CIKARILDI]";
const NOTE = "İçe aktarma: eski kurulumdan yarım kalmıştı, yeniden çalıştırılmadı.";

/** Tables an export may hold, in foreign-key order (scripts/export-brand.mjs IMPORT_ORDER). */
const TABLES = [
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

/** Never written, whatever the package holds (why, for the summary). */
const SKIPPED_TABLES = {
  social_account_tokens:
    "şifreli erişim belirteci pakette yok (ciphertext/iv NOT NULL); hesap yeniden bağlanmalı",
};

/** Columns that hold secrets or secret-derived values (scripts/export-brand.mjs). */
const SECRET_COLUMN =
  /(^|_)(ciphertext|iv)$|(^|_)key_version$|password_hash|token_hash|code_hash|secret_hash|state_hash|google_verifier/;

const R2_COLUMNS = [
  "key",
  "blob_id",
  "version",
  "size",
  "etag",
  "uploaded",
  "checksums",
  "http_metadata",
  "custom_metadata",
];

// --- small helpers ---------------------------------------------------------------------------

function log(message) {
  process.stderr.write(`${message}\n`);
}

/** A refusal: nothing was written. */
class Stop extends Error {}

function readJson(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

function q(name) {
  return `"${String(name).replaceAll('"', '""')}"`;
}

function stamp(now) {
  return now.toISOString().replace(/[:.]/g, "-");
}

function safeName(text) {
  return (
    String(text ?? "")
      .normalize("NFC")
      .replace(/[^\p{L}\p{N}._-]+/gu, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 60) || "marka"
  );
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

function bump(map, key, by = 1) {
  map[key] = (map[key] ?? 0) + by;
}

async function hashFile(path) {
  const md5 = createHash("md5");
  const sha256 = createHash("sha256");
  let size = 0;
  for await (const chunk of createReadStream(path)) {
    md5.update(chunk);
    sha256.update(chunk);
    size += chunk.length;
  }
  return { size, md5: md5.digest("hex"), sha256: sha256.digest("hex") };
}

function sqliteFiles(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((n) => n.endsWith(".sqlite") && n !== "metadata.sqlite")
    .map((n) => join(dir, n));
}

/** The database file and its WAL companions that exist. */
function sqliteSet(file) {
  return ["", "-wal", "-shm"].map((s) => `${file}${s}`).filter((p) => existsSync(p));
}

// --- arguments ---------------------------------------------------------------------------------

const USAGE = `Kullanım:
  node scripts/import-brand.mjs <paket klasörü> [--data <veri klasörü>] [--dry-run]
  node scripts/import-brand.mjs --geri-al <yedek klasörü> [--data <veri klasörü>]

  <paket klasörü>   export-brand.mjs çıktısı (ör. ".../markalar/Gituar")
  --data <klasör>   Studio veri klasörü (varsayılan ~/Library/Application Support/Studio)
  --dry-run         hedefin geçici kopyasında dener; hedefe hiçbir şey yazılmaz
  --geri-al <klasör>  bir içe aktarmayı geri alır (<veri>/backups/ice-aktarma/<zaman>__<marka>);
                    birden fazla içe aktarma varsa en yeniden başlayarak

Studio KAPALIYKEN çalıştırın. Marka zaten varsa betik durur, üzerine yazmaz.
Çıkış: 0 tamam, 2 reddedildi (hiçbir şey yazılmadı), 3 yazıldı ama doğrulamada sorun, 1 hata.`;

function parseArgs(argv) {
  const positional = [];
  const opt = { dryRun: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--data") opt.data = argv[++i];
    else if (a === "--dry-run") opt.dryRun = true;
    else if (a === "--geri-al") opt.undo = argv[++i];
    else if (a === "-h" || a === "--help") opt.help = true;
    else if (a.startsWith("--")) throw new Error(`Bilinmeyen seçenek: ${a}\n\n${USAGE}`);
    else positional.push(a);
  }
  if (opt.help) return opt;
  if (opt.undo) {
    if (positional.length || opt.dryRun) throw new Error(USAGE);
    return opt;
  }
  if (positional.length !== 1) throw new Error(USAGE);
  return { ...opt, packageDir: positional[0] };
}

// --- the package ---------------------------------------------------------------------------------

function loadPackage(dir) {
  const root = resolve(dir);
  if (!existsSync(join(root, "marka.json")) || !existsSync(join(root, "veritabani"))) {
    throw new Stop(`Bu klasör bir marka paketi değil (marka.json / veritabani yok): ${root}`);
  }
  const marka = readJson(join(root, "marka.json"));
  const meta = marka._yedek ?? {};
  if (meta.bicimSurumu !== FORMAT_VERSION || meta.olusturan !== "scripts/export-brand.mjs") {
    throw new Stop(
      `Desteklenmeyen paket biçimi (bicimSurumu ${meta.bicimSurumu}, ${meta.olusturan}).`,
    );
  }
  if (meta.kapsam !== "full" && meta.kapsam !== "brand") {
    throw new Stop(`Bilinmeyen paket kapsamı: ${meta.kapsam}`);
  }
  const order = meta.iceAktarmaSirasi ?? [];
  const tables = new Map();
  for (const name of readdirSync(join(root, "veritabani"))) {
    if (!name.endsWith(".json") || name.startsWith("_")) continue;
    const t = readJson(join(root, "veritabani", name));
    if (t.tablo !== basename(name, ".json")) throw new Stop(`${name}: tablo adı uyuşmuyor.`);
    if (!Array.isArray(t.satirlar) || t.satirlar.length !== t.satirSayisi) {
      throw new Stop(`${name}: satır sayısı (${t.satirSayisi}) satırlarla uyuşmuyor.`);
    }
    if ((marka.tabloSatirlari?.[t.tablo] ?? t.satirSayisi) !== t.satirSayisi) {
      throw new Stop(`${name}: marka.json'daki sayı (${marka.tabloSatirlari[t.tablo]}) farklı.`);
    }
    tables.set(t.tablo, t);
  }
  for (const t of order) if (!tables.has(t)) throw new Stop(`Pakette ${t}.json eksik.`);
  for (const t of tables.keys()) {
    if (!order.includes(t)) throw new Stop(`Pakette sırası bilinmeyen tablo: ${t}`);
  }
  const brands = tables.get("brands")?.satirlar ?? [];
  if (brands.length !== 1 || brands[0].id !== marka.marka?.id) {
    throw new Stop("Pakette tam olarak bir marka satırı olmalı (marka.json ile aynı).");
  }
  // Values the export replaced because they looked like secrets: imported as the marker text.
  const redactions = [];
  for (const [t, data] of tables) {
    for (const row of data.satirlar) {
      for (const [c, v] of Object.entries(row)) {
        if (typeof v === "string" && v.includes(REDACTED)) redactions.push(`${t}.${c}`);
      }
    }
  }
  const r2 = readJson(join(root, "r2-nesneleri.json"));
  const migrations = readJson(join(root, "veritabani", "_gocler.json"));
  let checks = null;
  try {
    checks = readJson(join(root, "dogrulama.json"));
  } catch {
    // optional
  }
  return {
    root,
    meta,
    brand: brands[0],
    scope: meta.kapsam,
    order,
    tables,
    r2,
    migrations,
    redactions,
    exportProblems: checks?.sorunlar ?? [],
  };
}

/** Reads every media file of the package: size, MD5 and SHA-256 against its records. */
async function checkPackageMedia(pkg) {
  const brandId = pkg.brand.id;
  const assets = new Map((pkg.tables.get("assets")?.satirlar ?? []).map((a) => [a.id, a]));
  const byKey = new Map();
  let bytes = 0;
  let done = 0;
  for (const o of pkg.r2) {
    const file = resolve(pkg.root, o.dosya ?? "");
    if (!file.startsWith(pkg.root + sep))
      throw new Stop(`R2 dosya yolu paketin dışında: ${o.dosya}`);
    if (typeof o.key !== "string" || !o.key.startsWith(`brands/${brandId}/`)) {
      throw new Stop(`R2 anahtarı bu markanın değil: ${o.key}`);
    }
    if (byKey.has(o.key)) throw new Stop(`R2 anahtarı iki kez geçiyor: ${o.key}`);
    if (!existsSync(file)) throw new Stop(`Pakette dosya yok: ${o.dosya}`);
    const h = await hashFile(file);
    const problems = [];
    if (h.size !== o.size) problems.push(`boyut ${h.size} ≠ kayıt ${o.size}`);
    if (/^[0-9a-f]{32}$/.test(o.etag ?? "") && h.md5 !== o.etag) problems.push("MD5 ≠ etag");
    if (o.checksums?.sha256 && o.checksums.sha256 !== h.sha256) problems.push("SHA-256 ≠ R2");
    if (o.assetId) {
      const a = assets.get(o.assetId);
      if (!a) problems.push("varlık satırı yok");
      else {
        if (a.object_key !== o.key) problems.push("anahtar ≠ varlığın object_key'i");
        if (a.bytes !== h.size) problems.push(`boyut ≠ varlık (${a.bytes})`);
        if (String(a.sha256).toLowerCase() !== h.sha256) problems.push("SHA-256 ≠ varlık");
      }
    }
    if (problems.length) throw new Stop(`Paket dosyası bozuk: ${o.dosya}: ${problems.join("; ")}`);
    byKey.set(o.key, { ...o, file, ...h });
    bytes += h.size;
    done++;
    if (done % 100 === 0) log(`  paket medyası: ${done}/${pkg.r2.length}`);
  }
  for (const a of assets.values()) {
    if (!byKey.has(a.object_key)) {
      throw new Stop(`Varlığın dosyası pakette yok: ${a.id} (${a.object_key})`);
    }
  }
  return { byKey, bytes };
}

// --- the target ----------------------------------------------------------------------------------

function locateTarget(dataOption) {
  const dataDir = resolve(
    dataOption ?? join(homedir(), "Library", "Application Support", "Studio"),
  );
  const stateDir = join(dataDir, "api", "state", "v3");
  const d1 = sqliteFiles(join(stateDir, "d1", "miniflare-D1DatabaseObject"));
  if (d1.length !== 1) {
    throw new Stop(
      `D1 veritabanı bulunamadı ya da birden fazla (${d1.length}): ${stateDir}. Studio bu klasörde en az bir kez açılmış olmalı.`,
    );
  }
  const r2 = sqliteFiles(join(stateDir, "r2", "miniflare-R2BucketObject"));
  if (r2.length !== 1) {
    throw new Stop(
      `R2 deposu bulunamadı ya da birden fazla (${r2.length}): ${stateDir}/r2. Studio'yu bir kez açıp kapatın.`,
    );
  }
  // The bucket's blob folder: wrangler config's bucket name (miniflare's namespace), else the
  // only existing one, else the app's bucket.
  let bucket = null;
  for (const config of [
    join(dataDir, "runtime", "api", "wrangler.json"),
    join(dataDir, "runtime", "api", "wrangler.jsonc"),
  ]) {
    try {
      bucket = JSON.parse(readFileSync(config, "utf8")).r2_buckets?.[0]?.bucket_name ?? null;
      if (bucket) break;
    } catch {
      // not there
    }
  }
  const existing = readdirSync(join(stateDir, "r2")).filter(
    (n) => n !== "miniflare-R2BucketObject" && existsSync(join(stateDir, "r2", n, "blobs")),
  );
  if (!bucket) {
    if (existing.length > 1) throw new Stop(`Birden fazla R2 blob klasörü: ${existing.join(", ")}`);
    bucket = existing[0] ?? "studio-media";
  } else if (existing.some((n) => n !== bucket)) {
    throw new Stop(
      `R2 blob klasörü (${existing.join(", ")}) kovanın adıyla (${bucket}) uyuşmuyor.`,
    );
  }
  return {
    dataDir,
    stateDir,
    d1: d1[0],
    r2: r2[0],
    bucket,
    blobDir: join(stateDir, "r2", bucket, "blobs"),
  };
}

function processAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}

function processStartedAt(pid) {
  try {
    const out = execFileSync("/bin/ps", ["-o", "lstart=", "-p", String(pid)], {
      encoding: "utf8",
      timeout: 2_000,
      stdio: ["ignore", "pipe", "ignore"],
      env: { ...process.env, LC_ALL: "C", LANG: "C" },
    });
    const ms = Date.parse(out.trim().replace(/\s+/g, " "));
    return Number.isFinite(ms) ? ms : null;
  } catch {
    return null;
  }
}

/** Why Studio looks open on this folder (empty: closed), plus notes. */
function studioOpen(target) {
  const reasons = [];
  const notes = [];
  const lockFile = join(target.dataDir, "host.lock");
  if (existsSync(lockFile)) {
    let lock = null;
    try {
      lock = readJson(lockFile);
    } catch {
      reasons.push("host.lock okunamadı (yazılıyor olabilir)");
    }
    if (lock && typeof lock.pid === "number") {
      const alive = processAlive(lock.pid);
      const started = alive && lock.startedAt ? processStartedAt(lock.pid) : null;
      const same =
        alive &&
        (!lock.startedAt || started === null || Math.abs(started - lock.startedAt) < 2_000);
      if (same) {
        reasons.push(
          `host.lock canlı bir sürecin: işlem ${lock.pid} (${lock.mode || "?"} ${lock.version || ""}, ${lock.acquiredAt || "?"})`,
        );
      } else notes.push(`host.lock eski (işlem ${lock.pid} yok); yok sayıldı`);
    }
  }
  const files = [target.d1, target.r2].flatMap((f) => sqliteSet(f));
  let checked = false;
  for (const lsof of ["/usr/sbin/lsof", "lsof"]) {
    let out = null;
    try {
      out = execFileSync(lsof, ["-t", "--", ...files], {
        encoding: "utf8",
        timeout: 15_000,
        stdio: ["ignore", "pipe", "ignore"],
      });
    } catch (error) {
      // lsof exits 1 when any one of the files is open nowhere; it still lists the others.
      if (error.status === 1) out = String(error.stdout ?? "");
    }
    if (out === null) continue;
    const pids = [...new Set(out.split(/\s+/).filter(Boolean))].filter(
      (p) => Number(p) !== process.pid,
    );
    if (pids.length) reasons.push(`D1/R2 dosyaları açık: işlem ${pids.join(", ")}`);
    checked = true;
    break;
  }
  if (!checked) notes.push("lsof çalıştırılamadı; yalnız host.lock denetlendi");
  return { reasons, notes };
}

/** A consistent copy of a SQLite file (online backup while open, plain copy while closed). */
async function snapshotSqlite(source, target) {
  if (existsSync(`${source}-wal`)) {
    const live = new DatabaseSync(source, { readOnly: true });
    try {
      await backup(live, target);
    } finally {
      live.close();
    }
    return;
  }
  for (let attempt = 0; attempt < 20; attempt++) {
    const before = statSync(source);
    copyFileSync(source, target);
    const after = statSync(source);
    if (!existsSync(`${source}-wal`) && before.mtimeMs === after.mtimeMs) return;
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`Kopya alınamadı (dosya değişip duruyor): ${source}`);
}

// --- the plan ------------------------------------------------------------------------------------

function tableInfo(db, table) {
  return new Map(
    db
      .prepare(`pragma table_info(${q(table)})`)
      .all()
      .map((c) => [c.name, c]),
  );
}

function pkOf(db, table) {
  return [...tableInfo(db, table).values()]
    .filter((c) => c.pk > 0)
    .sort((a, b) => a.pk - b.pk)
    .map((c) => c.name);
}

function keyOf(pk, row) {
  return pk.map((c) => String(row[c])).join("|");
}

function checkSchema(db, pkg, summary) {
  const names = new Set(
    db
      .prepare("select name from sqlite_master where type = 'table'")
      .all()
      .map((r) => r.name),
  );
  const applied = names.has("d1_migrations")
    ? db
        .prepare("select name from d1_migrations order by id")
        .all()
        .map((r) => r.name)
    : [];
  const appliedSet = new Set(applied);
  const pkgMigrations = pkg.migrations.map((m) => m.name);
  const missing = pkgMigrations.filter((n) => !appliedSet.has(n));
  if (missing.length) {
    throw new Stop(
      `Hedefin şeması paketten eski: ${missing.length} göç uygulanmamış (${missing.slice(0, 3).join(", ")}…). Önce Studio'yu güncelleyip bir kez açın.`,
    );
  }
  const newer = applied.filter((n) => !pkgMigrations.includes(n));
  const extraColumns = [];
  for (const [t, data] of pkg.tables) {
    if (!TABLES.includes(t)) throw new Stop(`Bilinmeyen tablo (içe aktarılmaz): ${t}`);
    if (SKIPPED_TABLES[t]) continue;
    if (!names.has(t)) throw new Stop(`Hedefte ${t} tablosu yok.`);
    const info = tableInfo(db, t);
    for (const c of data.sutunlar) {
      if (SECRET_COLUMN.test(c)) throw new Stop(`Gizli sütun içe aktarılmaz: ${t}.${c}`);
      if (!info.has(c)) throw new Stop(`Bilinmeyen sütun: ${t}.${c} hedefte yok.`);
    }
    const pk = pkOf(db, t);
    if (pk.join(",") !== data.birincilAnahtar.join(",")) {
      throw new Stop(`${t}: birincil anahtar farklı (${pk} ≠ ${data.birincilAnahtar}).`);
    }
    for (const [c, col] of info) {
      if (data.sutunlar.includes(c)) continue;
      const required = col.notnull && col.dflt_value === null;
      if (required) {
        throw new Stop(
          data.cikarilanSutunlar?.includes(c)
            ? `${t}.${c} pakette yok (gizli alan) ama hedefte zorunlu.`
            : `${t}.${c}: hedefte varsayılanı olmayan yeni zorunlu sütun; içe aktarılamaz.`,
        );
      }
      if (!data.cikarilanSutunlar?.includes(c)) extraColumns.push(`${t}.${c}`);
    }
    for (const row of data.satirlar) {
      for (const [c, v] of Object.entries(row)) {
        if (!data.sutunlar.includes(c)) throw new Stop(`${t}: satırda bilinmeyen sütun ${c}.`);
        if (v !== null && typeof v === "object")
          throw new Stop(`${t}.${c}: beklenmeyen değer türü.`);
      }
    }
  }
  summary.hedef.semaSonGoc = applied.at(-1) ?? null;
  summary.hedef.paketSonGoc = pkgMigrations.at(-1) ?? null;
  summary.hedef.yeniGocler = newer;
  summary.hedef.paketteOlmayanSutunlar = extraColumns;
  return names;
}

function now() {
  return Date.now();
}

/**
 * Rows to insert (ids kept), made safe for a new installation; stops on any conflict with the
 * target. Mutates nothing in the database.
 */
function buildPlan(db, pkg, summary) {
  const t0 = now();
  const decisions = summary.kararlar;
  const rows = new Map();
  const skipped = {};
  for (const t of pkg.order) {
    const data = pkg.tables.get(t);
    if (SKIPPED_TABLES[t]) {
      skipped[t] = { [SKIPPED_TABLES[t]]: data.satirlar.length };
      rows.set(t, []);
      continue;
    }
    rows.set(
      t,
      data.satirlar.map((r) => ({ ...r })),
    );
  }
  const skip = (t, reason, n = 1) => {
    skipped[t] ??= {};
    bump(skipped[t], reason, n);
  };
  const get = (t) => rows.get(t) ?? [];
  const has = (sql, ...params) => db.prepare(sql).get(...params) !== undefined;

  // Tenant: the target's own (the fixed id of every Studio); never overwritten.
  const targetTenants = db
    .prepare("select id from tenants")
    .all()
    .map((r) => r.id);
  const tenantMap = new Map();
  rows.set(
    "tenants",
    get("tenants").filter((r) => {
      if (targetTenants.includes(r.id)) {
        skip("tenants", "hedefte aynı kiracı zaten var");
        tenantMap.set(r.id, r.id);
        return false;
      }
      if (targetTenants.length === 1) {
        skip("tenants", "hedefin kiracısına eşlendi");
        tenantMap.set(r.id, targetTenants[0]);
        return false;
      }
      if (targetTenants.length > 1) throw new Stop("Hedefte birden fazla kiracı var.");
      return true;
    }),
  );
  for (const [t, list] of rows) {
    for (const r of list) {
      if (r.tenant_id != null && tenantMap.has(r.tenant_id)) {
        if (tenantMap.get(r.tenant_id) !== r.tenant_id) bump(decisions.kiraciEslendi, t);
        r.tenant_id = tenantMap.get(r.tenant_id);
      }
    }
  }

  // The brand itself: never over an existing one.
  const brand = get("brands")[0];
  if (has("select 1 from brands where id = ?", brand.id)) {
    throw new Stop(`Bu marka hedefte zaten var (${brand.name}, ${brand.id}); üzerine yazılmaz.`);
  }
  if (has("select 1 from brands where slug = ?", brand.slug)) {
    throw new Stop(`Hedefte "${brand.slug}" kısa adlı başka bir marka var; içe aktarılamaz.`);
  }

  // Users: no password (status "invited"); owners belong to the new installation.
  const ownerIds = new Set();
  rows.set(
    "users",
    get("users").filter((u) => {
      if (u.role === "owner") {
        ownerIds.add(u.id);
        skip("users", "sahip hesabı: yeni kurulumun sahibi geçerli");
        return false;
      }
      if (has("select 1 from users where id = ?", u.id)) {
        throw new Stop(`Kullanıcı hedefte zaten var: ${u.email} (${u.id})`);
      }
      if (has("select 1 from users where email = ? collate nocase", u.email)) {
        throw new Stop(`Hedefte ${u.email} e-postalı başka bir kullanıcı var.`);
      }
      if (u.username && has("select 1 from users where lower(username) = lower(?)", u.username)) {
        throw new Stop(`Hedefte "${u.username}" kullanıcı adı başka birinde.`);
      }
      u.password_set_at = null;
      decisions.kullanicilar.push({
        id: u.id,
        eposta: u.email,
        rol: u.role,
        durum: u.disabled_at ? "disabled" : "invited (parola belirlenmeli / davet gönderilmeli)",
      });
      return true;
    }),
  );
  rows.set(
    "user_brands",
    get("user_brands").filter((r) => {
      if (!ownerIds.has(r.user_id)) return true;
      skip("user_brands", "sahip hesabının bağlantısı");
      return false;
    }),
  );

  // Social accounts: no token comes in; they wait for a reconnect.
  for (const a of get("social_accounts")) {
    const other = db
      .prepare("select id, brand_id from social_accounts where platform = ? and external_id = ?")
      .get(a.platform, a.external_id);
    if (a.external_id && other) {
      throw new Stop(
        `${a.platform} hesabı ${a.handle} (${a.external_id}) hedefte başka bir kayıtta (${other.id}) bağlı.`,
      );
    }
    const before = a.status;
    if (a.status !== "disabled") a.status = "needs_reauth";
    decisions.sosyalHesaplar.push({
      id: a.id,
      platform: a.platform,
      hesap: a.handle,
      onceki: before,
      simdi: a.status,
    });
  }

  // Schedules: nothing publishes on its own (pending → cancelled, in flight → failed).
  const contents = new Map(get("contents").map((c) => [c.id, c]));
  const touchedContents = new Set();
  const nowMs = t0;
  for (const s of get("schedules")) {
    const lease = {
      publish_lease: null,
      publish_lease_until: null,
      publish_next_at: null,
      cloud_check_after: null,
    };
    if (s.status === "pending") {
      Object.assign(s, lease, {
        status: "cancelled",
        cancelled_at: nowMs,
        rev: (s.rev ?? 0) + 1,
        rev_at: nowMs,
        rev_source: "mac",
        updated_at: nowMs,
      });
      decisions.zamanlamalar.iptal.push({
        id: s.id,
        icerik: contents.get(s.content_id)?.title ?? s.content_id,
        platform: s.platform,
        zaman: new Date(s.scheduled_at).toISOString(),
        zamanTR: new Date(s.scheduled_at).toLocaleString("tr-TR", { timeZone: "Europe/Istanbul" }),
        gecmiste: s.scheduled_at < nowMs,
        // Handed to the old installation's cloud publisher: only this copy is cancelled here.
        bulutaGonderilmisti: s.delivery === "cloud" && s.cloud_synced_at != null,
      });
      touchedContents.add(s.content_id);
    } else if (s.status === "publishing") {
      Object.assign(s, lease, {
        status: "failed",
        last_error: `${NOTE} Yayın sonucu bilinmiyor; Instagram/Facebook'ta kontrol edin.`,
        rev: (s.rev ?? 0) + 1,
        rev_at: nowMs,
        rev_source: "mac",
        updated_at: nowMs,
      });
      decisions.zamanlamalar.basarisiz.push({ id: s.id, platform: s.platform });
      touchedContents.add(s.content_id);
    }
  }
  decisions.zamanlamalar.iptal.sort((a, b) => a.zaman.localeCompare(b.zaman));
  const active = new Set(
    get("schedules")
      .filter((s) => s.status === "pending" || s.status === "publishing")
      .map((s) => s.content_id),
  );
  for (const id of touchedContents) {
    const c = contents.get(id);
    if (!c || active.has(id)) continue;
    if (c.status === "scheduled") {
      c.status = "approved";
      c.updated_at = nowMs;
      bump(decisions.icerikDurumu, "scheduled → approved");
    } else if (c.status === "publishing") {
      c.status = "failed";
      c.updated_at = nowMs;
      bump(decisions.icerikDurumu, "publishing → failed");
    }
  }
  for (const l of get("publish_logs")) {
    if (l.status !== "started") continue;
    l.status = "failed";
    l.error = NOTE;
    l.finished_at = l.finished_at ?? nowMs;
    bump(decisions.yarimKalan, "publish_logs started → failed");
  }

  // Work that was under way: never started again.
  for (const j of get("jobs")) {
    if (j.status !== "queued" && j.status !== "running") continue;
    bump(decisions.yarimKalan, `jobs ${j.status} → cancelled`);
    Object.assign(j, {
      status: "cancelled",
      error: NOTE,
      finished_at: j.finished_at ?? nowMs,
      lease_expires_at: null,
      updated_at: nowMs,
    });
  }
  for (const r of get("agent_runs")) {
    if (r.status !== "queued" && r.status !== "running") continue;
    bump(decisions.yarimKalan, `agent_runs ${r.status} → cancelled`);
    Object.assign(r, {
      status: "cancelled",
      error: NOTE,
      finished_at: r.finished_at ?? nowMs,
      updated_at: nowMs,
    });
  }
  for (const m of get("messages")) {
    if (m.status !== "streaming") continue;
    bump(decisions.yarimKalan, "messages streaming → cancelled");
    m.status = "cancelled";
    m.updated_at = nowMs;
  }
  for (const m of get("mac_requests")) {
    if (m.status !== "queued" && m.status !== "accepted") continue;
    bump(decisions.yarimKalan, `mac_requests ${m.status} → cancelled`);
    Object.assign(m, { status: "cancelled", error: NOTE, updated_at: nowMs });
  }
  for (const a of get("comment_actions")) {
    if (a.status !== "pending" && a.status !== "sending") continue;
    bump(decisions.yarimKalan, `comment_actions ${a.status} → failed`);
    Object.assign(a, { status: "failed", error: NOTE, updated_at: nowMs });
  }
  for (const p of get("plan_items")) {
    // Mirrors its job's status (no job of the package stays queued / running).
    if (p.generation_status !== "queued" && p.generation_status !== "running") continue;
    bump(decisions.yarimKalan, `plan_items.generation_status ${p.generation_status} → cancelled`);
    p.generation_status = "cancelled";
    p.updated_at = nowMs;
  }
  for (const c of get("conversations")) {
    if (c.agent_session_id == null && c.agent_session_run_id == null) continue;
    c.agent_session_id = null;
    c.agent_session_messages = null;
    c.agent_session_run_id = null;
    c.agent_session_at = null;
    decisions.sohbetOturumuTemizlendi++;
  }
  decisions.bekleyenOnay = get("approval_requests").filter((a) => a.status === "pending").length;

  // Unique keys that would clash (clear messages instead of SQLite errors).
  for (const a of get("assets")) {
    if (has("select 1 from assets where object_key = ? and id <> ?", a.object_key, a.id)) {
      throw new Stop(`Hedefte aynı depolama anahtarlı başka bir varlık var: ${a.object_key}`);
    }
  }

  // References: every foreign key must land on a row of the plan or of the target.
  const pkCache = new Map();
  const pkCols = (t) => {
    if (!pkCache.has(t)) pkCache.set(t, pkOf(db, t));
    return pkCache.get(t);
  };
  const planned = new Map();
  const plannedValues = (t, column) => {
    const k = `${t}.${column}`;
    if (!planned.has(k)) planned.set(k, new Set(get(t).map((r) => String(r[column]))));
    return planned.get(k);
  };
  const exists = (t, column, value) =>
    plannedValues(t, column).has(String(value)) ||
    has(`select 1 from ${q(t)} where ${q(column)} = ? limit 1`, value);
  for (const [t, list] of rows) {
    if (!list.length) continue;
    const info = tableInfo(db, t);
    const fks = new Map();
    for (const fk of db.prepare(`pragma foreign_key_list(${q(t)})`).all()) {
      if (!fks.has(fk.id)) fks.set(fk.id, []);
      fks.get(fk.id).push(fk);
    }
    for (const parts of fks.values()) {
      if (parts.length !== 1) throw new Stop(`${t}: çok sütunlu yabancı anahtar desteklenmiyor.`);
      const fk = parts[0];
      const parentCol = fk.to ?? pkCols(fk.table)[0];
      for (const r of list) {
        const v = r[fk.from];
        if (v == null || exists(fk.table, parentCol, v)) continue;
        if (info.get(fk.from)?.notnull) {
          throw new Stop(
            `${t}.${fk.from} = ${v}: başvurduğu ${fk.table} satırı ne pakette ne hedefte var (zorunlu alan).`,
          );
        }
        r[fk.from] = null;
        bump(decisions.sarkanBaglantiBosaltildi, `${t}.${fk.from} → ${fk.table}`);
      }
    }
  }
  // Ids without a foreign key that point at people of the old installation.
  for (const r of get("agent_runs")) {
    if (r.scope_user_id && !exists("users", "id", r.scope_user_id)) {
      r.scope_user_id = null;
      bump(decisions.sarkanBaglantiBosaltildi, "agent_runs.scope_user_id → users");
    }
  }

  // The series profile: covers the target does not have are cleared (the worker fetches them
  // as reference pictures); the posts' own features stay.
  for (const row of get("brand_series_profiles")) {
    if (typeof row.profile !== "string") continue;
    let profile;
    try {
      profile = JSON.parse(row.profile);
    } catch {
      continue;
    }
    const stat = {
      gonderi: Array.isArray(profile.posts) ? profile.posts.length : 0,
      kucukResimTemizlendi: 0,
      kucukResimVar: 0,
      paketteOlmayanIcerik: new Set(),
    };
    const fixThumb = (o) => {
      if (!o?.thumbnailAssetId) return;
      if (exists("assets", "id", o.thumbnailAssetId)) stat.kucukResimVar++;
      else {
        o.thumbnailAssetId = null;
        stat.kucukResimTemizlendi++;
      }
    };
    const noteContent = (o) => {
      if (o?.contentId && !exists("contents", "id", o.contentId)) {
        stat.paketteOlmayanIcerik.add(o.contentId);
      }
    };
    for (const p of profile.posts ?? []) {
      fixThumb(p);
      noteContent(p);
    }
    for (const f of profile.families ?? []) {
      for (const e of f.examples ?? []) {
        fixThumb(e);
        noteContent(e);
      }
    }
    if (stat.kucukResimTemizlendi) row.profile = JSON.stringify(profile);
    decisions.seriProfili = {
      ...stat,
      paketteOlmayanIcerik: stat.paketteOlmayanIcerik.size,
      not: stat.paketteOlmayanIcerik.size
        ? "Bu postlar pakette yok: profilin öğrenilmiş özellikleri (aile, ritim, ses) korunur; 'Seri profilini yenile' mevcut postlardan yeniden hesaplar ve bunları siler."
        : null,
    };
  }

  // Row ids: none may exist in the target (a partial earlier import, an id clash).
  const clashes = [];
  for (const [t, list] of rows) {
    if (!list.length) continue;
    const pk = pkCols(t);
    const stmt = db.prepare(
      `select 1 from ${q(t)} where ${pk.map((c) => `${q(c)} = ?`).join(" and ")}`,
    );
    for (const r of list) {
      if (stmt.get(...pk.map((c) => r[c])) !== undefined) clashes.push(`${t}:${keyOf(pk, r)}`);
    }
  }
  if (clashes.length) {
    throw new Stop(
      `Hedefte bu paketin ${clashes.length} satırı zaten var (ör. ${clashes.slice(0, 3).join(", ")}); yarım kalmış bir içe aktarma olabilir: önce --geri-al ile geri alın.`,
    );
  }

  const tables = [];
  for (const t of pkg.order) {
    const data = pkg.tables.get(t);
    tables.push({
      name: t,
      columns: data.sutunlar,
      pk: data.birincilAnahtar,
      rows: get(t),
      packageCount: data.satirlar.length,
      skipped: skipped[t] ?? {},
    });
  }
  return tables;
}

/** R2 objects to write (new) or already there with the same bytes (kept). */
function planObjects(r2db, media, target) {
  const write = [];
  const kept = [];
  const stmt = r2db.prepare("select blob_id, size, etag from _mf_objects where key = ?");
  for (const o of media.byKey.values()) {
    const existing = stmt.get(o.key);
    if (!existing) {
      write.push(o);
      continue;
    }
    const blob = existing.blob_id ? join(target.blobDir, existing.blob_id) : null;
    if (
      existing.size === o.size &&
      existing.etag === o.etag &&
      blob &&
      existsSync(blob) &&
      statSync(blob).size === o.size
    ) {
      kept.push(o);
      continue;
    }
    throw new Stop(`R2'de aynı anahtarlı farklı bir nesne var: ${o.key}`);
  }
  return { write, kept };
}

/** Miniflare's blob id: 32 random bytes and the time (ms, 8 bytes big-endian), as hex. */
function newBlobId() {
  const time = Buffer.alloc(8);
  time.writeBigInt64BE(BigInt(Date.now()));
  return `${randomBytes(32).toString("hex")}${time.toString("hex")}`;
}

async function writeBlob(source, path) {
  const hash = createHash("sha256");
  let size = 0;
  const out = await open(path, "wx");
  try {
    for await (const chunk of createReadStream(source)) {
      hash.update(chunk);
      size += chunk.length;
      await out.write(chunk);
    }
    await out.sync();
  } finally {
    await out.close();
  }
  return { size, sha256: hash.digest("hex") };
}

function objectRow(o, blobId) {
  return {
    key: o.key,
    blob_id: blobId,
    version: /^[0-9a-f]{32}$/.test(o.version ?? "") ? o.version : randomBytes(16).toString("hex"),
    size: o.size,
    etag: o.md5,
    uploaded: Number.isFinite(o.uploaded) ? o.uploaded : Date.now(),
    checksums: JSON.stringify(o.checksums ?? {}),
    http_metadata: JSON.stringify(o.http_metadata ?? {}),
    custom_metadata: JSON.stringify(o.custom_metadata ?? {}),
  };
}

// --- writing -------------------------------------------------------------------------------------

function foreignKeyViolations(db) {
  return db
    .prepare("pragma foreign_key_check")
    .all()
    .map((v) => `${v.table}|${v.rowid}|${v.parent}|${v.fkid}`);
}

function insertRows(db, tables) {
  const written = {};
  for (const t of tables) {
    if (!t.rows.length) {
      written[t.name] = 0;
      continue;
    }
    const sql = `insert into ${q(t.name)} (${t.columns.map(q).join(", ")}) values (${t.columns.map(() => "?").join(", ")})`;
    const stmt = db.prepare(sql);
    for (const r of t.rows) {
      try {
        stmt.run(...t.columns.map((c) => r[c] ?? null));
      } catch (error) {
        throw new Error(`${t.name} (${keyOf(t.pk, r)}) yazılamadı: ${error.message}`);
      }
    }
    written[t.name] = t.rows.length;
  }
  return written;
}

// --- verification --------------------------------------------------------------------------------

function sameValue(a, b) {
  if (a === b) return true;
  if (a == null || b == null) return a == null && b == null;
  if (typeof a === "number" || typeof b === "number") return Number(a) === Number(b);
  if (typeof a === "bigint" || typeof b === "bigint") return BigInt(a) === BigInt(b);
  return false;
}

async function verify(d1Path, r2Path, tables, objects, target, checkBlobs) {
  const problems = [];
  const result = { tablolar: {}, r2: {}, sorunlar: problems };
  const d1 = new DatabaseSync(d1Path, { readOnly: true });
  const r2 = new DatabaseSync(r2Path, { readOnly: true });
  try {
    result.d1Butunluk = d1
      .prepare("pragma integrity_check")
      .all()
      .map((r) => r.integrity_check);
    result.r2Butunluk = r2
      .prepare("pragma integrity_check")
      .all()
      .map((r) => r.integrity_check);
    if (result.d1Butunluk.join() !== "ok") problems.push({ tur: "d1-butunluk", ...result });
    if (result.r2Butunluk.join() !== "ok") problems.push({ tur: "r2-butunluk", ...result });
    const fk = d1.prepare("pragma foreign_key_check").all();
    result.yabanciAnahtarIhlali = fk.length;
    if (fk.length) problems.push({ tur: "yabanci-anahtar", ornek: fk.slice(0, 5) });
    for (const t of tables) {
      const check = {
        paket: t.packageCount,
        yazilacak: t.rows.length,
        atlanan: Object.values(t.skipped).reduce((a, b) => a + b, 0),
        okunan: 0,
        farkli: 0,
      };
      if (check.yazilacak + check.atlanan !== check.paket) {
        problems.push({ tur: "sayi", tablo: t.name, ...check });
      }
      if (t.rows.length) {
        const stmt = d1.prepare(
          `select * from ${q(t.name)} where ${t.pk.map((c) => `${q(c)} = ?`).join(" and ")}`,
        );
        for (const r of t.rows) {
          const back = stmt.get(...t.pk.map((c) => r[c]));
          if (!back) continue;
          check.okunan++;
          const diff = t.columns.filter((c) => !sameValue(back[c], r[c] ?? null));
          if (diff.length) {
            check.farkli++;
            if (check.farkli <= 3) {
              problems.push({
                tur: "satir",
                tablo: t.name,
                kimlik: keyOf(t.pk, r),
                sutunlar: diff,
              });
            }
          }
        }
      }
      if (check.okunan !== check.yazilacak) {
        problems.push({ tur: "eksik-satir", tablo: t.name, ...check });
      }
      check.esit = check.okunan === check.yazilacak && check.farkli === 0;
      result.tablolar[t.name] = check;
    }
    const stmt = r2.prepare(`select ${R2_COLUMNS.join(", ")} from _mf_objects where key = ?`);
    let ok = 0;
    let blobChecked = 0;
    for (const o of objects) {
      const back = stmt.get(o.row.key);
      const diff = back ? R2_COLUMNS.filter((c) => !sameValue(back[c], o.row[c])) : ["yok"];
      if (diff.length) {
        problems.push({ tur: "r2-satiri", key: o.row.key, sutunlar: diff });
        continue;
      }
      if (checkBlobs) {
        const path = join(target.blobDir, back.blob_id);
        if (!existsSync(path)) {
          problems.push({ tur: "blob-yok", key: o.row.key, blob: back.blob_id });
          continue;
        }
        const h = await hashFile(path);
        blobChecked++;
        if (h.size !== o.size || h.sha256 !== o.sha256) {
          problems.push({ tur: "blob-bozuk", key: o.row.key, boyut: h.size, beklenen: o.size });
          continue;
        }
      }
      ok++;
    }
    result.r2 = { nesne: objects.length, tamam: ok, blobSha256Dogrulanan: blobChecked };
  } finally {
    d1.close();
    r2.close();
  }
  return result;
}

// --- kit and fonts (reported, never changed) -----------------------------------------------------

function kitReport(pkg, media, db) {
  const kit = [...media.byKey.values()].find((o) => o.key === `brands/${pkg.brand.id}/kit.json`);
  if (!kit) return { kit: "pakette kit yok" };
  let doc;
  try {
    doc = JSON.parse(readFileSync(kit.file, "utf8"));
  } catch (error) {
    throw new Stop(`kit.json çözümlenemedi: ${error.message}`);
  }
  const assetIds = new Set((pkg.tables.get("assets")?.satirlar ?? []).map((a) => a.id));
  const known = (id) =>
    assetIds.has(id) || db.prepare("select 1 from assets where id = ?").get(id) !== undefined;
  const refs = [
    ...(doc.logos ?? []).map((l) => l.assetId),
    ...(doc.fonts ?? []).map((f) => f.assetId),
    ...(doc.fonts ?? []).flatMap((f) => (f.styles ?? []).map((s) => s.assetId)),
    ...(doc.samples ?? []).map((s) => s.assetId),
  ].filter(Boolean);
  const missing = refs.filter((id) => !known(id));
  const fontDirs = [join(homedir(), "Library", "Fonts"), "/Library/Fonts"].filter(existsSync);
  const installed = fontDirs.flatMap((d) => readdirSync(d));
  const norm = (s) =>
    String(s ?? "")
      .toLowerCase()
      .replace(/[\s_-]+/g, "");
  const systemFonts = [];
  for (const f of doc.fonts ?? []) {
    if (f.source !== "system") continue;
    const styles = f.styles?.length ? f.styles : [{ name: "Regular" }];
    for (const s of styles) {
      const wanted = norm(`${f.family}${s.name}`);
      const hit = installed.find((n) => {
        const ext = extname(n).toLowerCase();
        return (
          [".ttf", ".otf", ".woff", ".woff2", ".ttc"].includes(ext) &&
          norm(basename(n, ext)) === wanted
        );
      });
      systemFonts.push({ aile: f.family, stil: s.name, rol: f.role, buMacte: hit ?? null });
    }
  }
  return {
    logo: (doc.logos ?? []).length,
    yaziTipi: (doc.fonts ?? []).length,
    renk: (doc.palette ?? []).length,
    ornekPost: (doc.samples ?? []).length,
    varlikBaglantisi: refs.length,
    eksikVarlik: missing,
    sistemYaziTipleri: systemFonts,
  };
}

// --- import --------------------------------------------------------------------------------------

function emptySummary(opt) {
  return {
    kip: opt.dryRun ? "deneme (--dry-run): hedefe yazılmadı" : "gerçek",
    basari: false,
    paket: null,
    hedef: {},
    yedek: null,
    kararlar: {
      kiraciEslendi: {},
      kullanicilar: [],
      sosyalHesaplar: [],
      zamanlamalar: { iptal: [], basarisiz: [] },
      icerikDurumu: {},
      yarimKalan: {},
      sohbetOturumuTemizlendi: 0,
      bekleyenOnay: 0,
      sarkanBaglantiBosaltildi: {},
      seriProfili: null,
    },
    tablolar: {},
    r2: {},
    kit: null,
    dogrulama: null,
    uyarilar: [],
    elleYapilacaklar: [],
  };
}

async function runImport(opt) {
  const started = Date.now();
  const summary = emptySummary(opt);
  const pkg = loadPackage(opt.packageDir);
  summary.paket = {
    klasor: pkg.root,
    marka: { id: pkg.brand.id, ad: pkg.brand.name, kisaAd: pkg.brand.slug },
    kapsam: pkg.scope,
    olusturulma: pkg.meta.baslangic,
    studioSurumu: pkg.meta.studioSurumu,
    semaSonGoc: pkg.meta.semaSonGoc,
  };
  log(`Paket: ${pkg.brand.name} (${pkg.brand.id}), kapsam ${pkg.scope}`);
  for (const p of pkg.exportProblems) {
    summary.uyarilar.push(`Dışa aktarmada not edilen sorun: ${JSON.stringify(p)}`);
  }
  if (pkg.redactions.length) {
    summary.uyarilar.push(
      `${pkg.redactions.length} değer dışa aktarmada "${REDACTED}" ile değiştirilmişti; bu metinle içe aktarıldı (${[...new Set(pkg.redactions)].join(", ")}).`,
    );
  }
  const target = locateTarget(opt.data);
  Object.assign(summary.hedef, {
    veriKlasoru: target.dataDir,
    d1: target.d1,
    r2: target.r2,
    blobKlasoru: target.blobDir,
  });
  log(`Hedef: ${target.dataDir}`);
  const open = studioOpen(target);
  summary.uyarilar.push(...open.notes);
  if (open.reasons.length) {
    if (!opt.dryRun) {
      throw new Stop(`Studio açık görünüyor; kapatıp tekrar deneyin. ${open.reasons.join("; ")}`);
    }
    summary.uyarilar.push(
      `Studio açık (deneme kopya üzerinde yapıldı): ${open.reasons.join("; ")}`,
    );
  }

  log("Paket medyası okunuyor (boyut, MD5, SHA-256)…");
  const media = await checkPackageMedia(pkg);
  log(`  ${media.byKey.size} dosya, ${humanBytes(media.bytes)}: paketteki kayıtlarla aynı.`);

  // Where the databases are written: the target itself, or temporary copies (dry run).
  let tmp = null;
  let d1Path = target.d1;
  let r2Path = target.r2;
  if (opt.dryRun) {
    tmp = await mkdtemp(join(tmpdir(), "studio-ice-aktarma-"));
    d1Path = join(tmp, "d1.sqlite");
    r2Path = join(tmp, "r2.sqlite");
    await snapshotSqlite(target.d1, d1Path);
    await snapshotSqlite(target.r2, r2Path);
  }

  // Real run: a copy of the target's databases before anything opens them (next to Studio's
  // own D1 snapshots); removed again when the import stops before writing.
  let backupDir = null;
  if (!opt.dryRun) {
    backupDir = join(
      target.dataDir,
      "backups",
      "ice-aktarma",
      `${stamp(new Date())}__${safeName(pkg.brand.slug || pkg.brand.name)}`,
    );
    mkdirSync(join(backupDir, "d1"), { recursive: true, mode: 0o700 });
    mkdirSync(join(backupDir, "r2"), { recursive: true, mode: 0o700 });
    for (const f of sqliteSet(target.d1)) copyFileSync(f, join(backupDir, "d1", basename(f)));
    for (const f of sqliteSet(target.r2)) copyFileSync(f, join(backupDir, "r2", basename(f)));
    writeFileSync(
      join(backupDir, "bilgi.json"),
      `${JSON.stringify(
        {
          olusturan: "scripts/import-brand.mjs",
          tarih: new Date().toISOString(),
          paket: pkg.root,
          marka: summary.paket.marka,
          veriKlasoru: target.dataDir,
          d1: basename(target.d1),
          r2: basename(target.r2),
          blobKlasoru: target.blobDir,
        },
        null,
        2,
      )}\n`,
    );
    writeFileSync(join(backupDir, "yazilan-bloblar.json"), "[]\n");
    summary.yedek = backupDir;
    log(`Yedek: ${backupDir}`);
  }

  const writtenBlobs = [];
  let d1 = null;
  let r2 = null;
  let committed = false;
  try {
    d1 = new DatabaseSync(d1Path, { timeout: 10_000 });
    r2 = new DatabaseSync(r2Path, { timeout: 10_000 });
    d1.exec("pragma foreign_keys = on");
    const names = checkSchema(d1, pkg, summary);
    if (!names.has("brands")) {
      throw new Stop("Hedef veritabanında tablolar yok (göçler uygulanmamış).");
    }
    const r2Tables = r2
      .prepare("select name from sqlite_master where type = 'table'")
      .all()
      .map((r) => r.name);
    if (!r2Tables.includes("_mf_objects")) throw new Stop("R2 deposunda _mf_objects tablosu yok.");
    // Both write transactions are open from here on: the plan is made on what gets written.
    d1.exec("begin immediate");
    d1.exec("pragma defer_foreign_keys = on");
    r2.exec("begin immediate");
    const tables = buildPlan(d1, pkg, summary);
    summary.kit = kitReport(pkg, media, d1);
    const { write, kept } = planObjects(r2, media, target);
    log(
      `Plan: ${tables.reduce((n, t) => n + t.rows.length, 0)} satır, ${write.length} yeni R2 nesnesi (${kept.length} zaten var).`,
    );

    // Media: new blob files first (unreferenced until the R2 rows commit).
    const objects = [];
    for (const o of kept) objects.push({ ...o, row: null, kept: true });
    if (write.length && !opt.dryRun) mkdirSync(target.blobDir, { recursive: true });
    let n = 0;
    for (const o of write) {
      const blobId = newBlobId();
      if (!opt.dryRun) {
        const path = join(target.blobDir, blobId);
        // Listed before it is written: --geri-al finds it even if this run is killed.
        writtenBlobs.push(blobId);
        writeFileSync(
          join(backupDir, "yazilan-bloblar.json"),
          `${JSON.stringify(writtenBlobs, null, 2)}\n`,
        );
        const w = await writeBlob(o.file, path);
        if (w.size !== o.size || w.sha256 !== o.sha256) {
          throw new Error(`Blob yazılamadı (boyut/özet farklı): ${o.key}`);
        }
        if (++n % 100 === 0) log(`  medya yazıldı: ${n}/${write.length}`);
      }
      objects.push({ ...o, row: objectRow(o, blobId) });
    }
    for (const o of objects) {
      if (o.kept) {
        o.row = r2
          .prepare(`select ${R2_COLUMNS.join(", ")} from _mf_objects where key = ?`)
          .get(o.key);
      }
    }

    // Rows: one D1 transaction (deferred foreign keys), one R2 transaction.
    const baseline = new Set(foreignKeyViolations(d1));
    const written = insertRows(d1, tables);
    const fresh = foreignKeyViolations(d1).filter((v) => !baseline.has(v));
    if (fresh.length) {
      throw new Error(`Yabancı anahtar ihlali (${fresh.length}): ${fresh.slice(0, 5).join(", ")}`);
    }
    const put = r2.prepare(
      `insert into _mf_objects (${R2_COLUMNS.join(", ")}) values (${R2_COLUMNS.map(() => "?").join(", ")})`,
    );
    for (const o of objects) if (!o.kept) put.run(...R2_COLUMNS.map((c) => o.row[c]));
    r2.exec("commit");
    try {
      d1.exec("commit");
    } catch (error) {
      // Undo the R2 rows of this run (the keys did not exist before).
      r2.exec("begin immediate");
      const del = r2.prepare("delete from _mf_objects where key = ? and blob_id = ?");
      for (const o of objects) if (!o.kept) del.run(o.row.key, o.row.blob_id);
      r2.exec("commit");
      throw error;
    }
    committed = true;
    if (backupDir) {
      // Marks the import as written (the final report replaces it): --geri-al relies on it.
      writeFileSync(
        join(backupDir, "rapor.json"),
        `${JSON.stringify({ ...summary, durum: "yazıldı, doğrulanıyor" }, null, 2)}\n`,
      );
    }
    d1.close();
    r2.close();
    d1 = null;
    r2 = null;
    log(
      `Yazıldı${opt.dryRun ? " (geçici kopyaya)" : ""}: ${Object.values(written).reduce((a, b) => a + b, 0)} satır, ${write.length} R2 nesnesi.`,
    );

    summary.r2 = {
      paket: media.byKey.size,
      yazilan: write.length,
      zatenVardi: kept.length,
      bayt: write.reduce((a, o) => a + o.size, 0),
    };

    log("Doğrulanıyor…");
    const v = await verify(d1Path, r2Path, tables, objects, target, !opt.dryRun);
    summary.tablolar = v.tablolar;
    summary.dogrulama = {
      d1Butunluk: v.d1Butunluk,
      r2Butunluk: v.r2Butunluk,
      yabanciAnahtarIhlali: v.yabanciAnahtarIhlali,
      tablolarPaketleAyni: Object.values(v.tablolar).every((c) => c.esit),
      r2: v.r2,
      sorunSayisi: v.sorunlar.length,
      sorunlar: v.sorunlar,
    };
    summary.basari = v.sorunlar.length === 0;
  } catch (error) {
    try {
      d1?.exec("rollback");
    } catch {
      // not in a transaction
    }
    try {
      r2?.exec("rollback");
    } catch {
      // not in a transaction
    }
    d1?.close();
    r2?.close();
    if (!committed) {
      for (const id of writtenBlobs) rmSync(join(target.blobDir, id), { force: true });
      if (backupDir) rmSync(backupDir, { recursive: true, force: true });
      summary.yedek = null;
    }
    if (tmp) await rm(tmp, { recursive: true, force: true });
    error.summary = summary;
    error.committed = committed && !opt.dryRun;
    throw error;
  }
  if (tmp) await rm(tmp, { recursive: true, force: true });

  // What the owner does by hand afterwards.
  const k = summary.kararlar;
  const todo = summary.elleYapilacaklar;
  if (k.sosyalHesaplar.length) {
    todo.push(
      `Sosyal hesapları yeniden bağlayın (Ayarlar → Hesaplar → Yeniden bağla): ${k.sosyalHesaplar.map((a) => `${a.platform} ${a.hesap}`).join(", ")}. Aynı hesap bağlanınca mevcut kayıt (geçmiş, istatistik) kullanılır. Meta için önce Meta App ID / App Secret girilmiş olmalı.`,
    );
  }
  if (k.zamanlamalar.iptal.length) {
    const future = k.zamanlamalar.iptal.filter((s) => !s.gecmiste);
    todo.push(
      `${k.zamanlamalar.iptal.length} bekleyen zamanlama iptal edildi (${future.length} tanesi gelecekte; ilki ${future[0]?.zamanTR ?? "-"}, sonuncusu ${future.at(-1)?.zamanTR ?? "-"}). Hesaplar bağlandıktan sonra istenenleri yeniden zamanlayın (liste: bu özetin kararlar.zamanlamalar.iptal alanı).`,
    );
    const cloud = future.filter((s) => s.bulutaGonderilmisti);
    if (cloud.length) {
      todo.push(
        `DİKKAT: ${cloud.length} gelecek zamanlama eski kurulumda bulut yayıncısına gönderilmişti (delivery=cloud). Bu betik yalnız yeni kurulumdaki kopyayı iptal eder; eski kurulumun bulut yayıncısı (ayna) hâlâ açıksa onları kendi belirteciyle yayınlayabilir. Bulutta iptal edin ya da aynayı kapatın.`,
      );
    }
  }
  for (const u of k.kullanicilar) {
    if (u.rol !== "owner") {
      todo.push(
        `Kullanıcı ${u.eposta} (${u.rol}): parolası yok; davet gönderin ya da parola belirleyin.`,
      );
    }
  }
  for (const f of summary.kit?.sistemYaziTipleri ?? []) {
    if (!f.buMacte) {
      todo.push(
        `Yazı tipi "${f.aile} ${f.stil}" bu Mac'te kurulu değil (kit "bu Mac'te kurulu" diyor); kurun.`,
      );
    }
  }
  if (summary.kit?.eksikVarlik?.length) {
    todo.push(
      `Kitte ${summary.kit.eksikVarlik.length} dosya bağlantısı eksik; Marka → Kit'te kontrol edin.`,
    );
  }
  if (k.seriProfili?.not) todo.push(`Seri profili: ${k.seriProfili.not}`);

  summary.sureSn = Math.round((Date.now() - started) / 100) / 10;
  if (backupDir) {
    writeFileSync(join(backupDir, "rapor.json"), `${JSON.stringify(summary, null, 2)}\n`);
  }
  return summary;
}

// --- undo ----------------------------------------------------------------------------------------

async function undo(opt) {
  const dir = resolve(opt.undo);
  const info = readJson(join(dir, "bilgi.json"));
  if (info.olusturan !== "scripts/import-brand.mjs")
    throw new Stop("Bu bir içe aktarma yedeği değil.");
  const target = locateTarget(opt.data ?? info.veriKlasoru);
  if (basename(target.d1) !== info.d1 || basename(target.r2) !== info.r2) {
    throw new Stop("Yedek bu veri klasörüne ait değil (D1/R2 dosya adları farklı).");
  }
  if (existsSync(join(dir, "geri-alindi.json"))) {
    throw new Stop("Bu içe aktarma zaten geri alınmış.");
  }
  const blobList = existsSync(join(dir, "yazilan-bloblar.json"))
    ? readJson(join(dir, "yazilan-bloblar.json"))
    : [];
  if (!existsSync(join(dir, "rapor.json"))) {
    // Never committed (the run was killed): the databases were not changed.
    const open = studioOpen(target);
    if (open.reasons.length) {
      throw new Stop(`Studio açık görünüyor; kapatıp tekrar deneyin. ${open.reasons.join("; ")}`);
    }
    return undoUnfinished(dir, target, blobList);
  }
  // Restoring this copy also drops every import made after it: newest first only.
  const later = readdirSync(join(dir, ".."))
    .filter((n) => n > basename(dir) && existsSync(join(dir, "..", n, "rapor.json")))
    .filter((n) => !existsSync(join(dir, "..", n, "geri-alindi.json")));
  if (later.length) {
    throw new Stop(
      `Bundan sonra yapılmış içe aktarmalar var (${later.join(", ")}); önce onları, en yeniden başlayarak geri alın.`,
    );
  }
  const open = studioOpen(target);
  if (open.reasons.length) {
    throw new Stop(`Studio açık görünüyor; kapatıp tekrar deneyin. ${open.reasons.join("; ")}`);
  }
  // The current files are kept aside first.
  const aside = join(dir, `geri-al-oncesi-${stamp(new Date())}`);
  mkdirSync(join(aside, "d1"), { recursive: true, mode: 0o700 });
  mkdirSync(join(aside, "r2"), { recursive: true, mode: 0o700 });
  for (const [part, file] of [
    ["d1", target.d1],
    ["r2", target.r2],
  ]) {
    for (const f of sqliteSet(file)) copyFileSync(f, join(aside, part, basename(f)));
  }
  for (const [part, file] of [
    ["d1", target.d1],
    ["r2", target.r2],
  ]) {
    for (const suffix of ["", "-wal", "-shm"]) rmSync(`${file}${suffix}`, { force: true });
    for (const suffix of ["", "-wal", "-shm"]) {
      const from = join(dir, part, `${basename(file)}${suffix}`);
      if (existsSync(from)) copyFileSync(from, `${file}${suffix}`);
    }
  }
  let removed = 0;
  for (const id of blobList) {
    if (!/^[0-9a-f]{80}$/.test(id)) continue;
    const path = join(target.blobDir, id);
    if (existsSync(path)) {
      rmSync(path);
      removed++;
    }
  }
  const d1 = new DatabaseSync(target.d1, { readOnly: true });
  const integrity = d1.prepare("pragma integrity_check").get().integrity_check;
  const brand = d1.prepare("select 1 from brands where id = ?").get(info.marka?.id);
  d1.close();
  const result = {
    kip: "geri alma",
    basari: integrity === "ok" && !brand,
    yedek: dir,
    marka: info.marka,
    geriAlmaOncesiKopya: aside,
    silinenBlob: removed,
    d1Butunluk: integrity,
    markaHedefte: Boolean(brand),
    not: "İçe aktarmadan sonra Studio'da yapılan her değişiklik de geri alındı (kopyası geriAlmaOncesiKopya klasöründe). O sürede üretilen küçük resim dosyaları blob klasöründe sahipsiz kalabilir; zararsızdır.",
  };
  writeFileSync(join(dir, "geri-alindi.json"), `${JSON.stringify(result, null, 2)}\n`);
  return result;
}

/** An import that never committed: only its blob files (not referenced by R2) are removed. */
function undoUnfinished(dir, target, blobs) {
  const r2 = new DatabaseSync(target.r2, { readOnly: true });
  const used = r2.prepare("select 1 from _mf_objects where blob_id = ?");
  let removed = 0;
  let kept = 0;
  for (const id of blobs) {
    if (!/^[0-9a-f]{80}$/.test(id)) continue;
    const path = join(target.blobDir, id);
    if (!existsSync(path)) continue;
    if (used.get(id)) {
      kept++;
      continue;
    }
    rmSync(path);
    removed++;
  }
  r2.close();
  const result = {
    kip: "geri alma (tamamlanmamış içe aktarma)",
    basari: kept === 0,
    yedek: dir,
    not: "Veritabanlarına hiçbir şey yazılmamıştı; yalnız yarıda kalan blob dosyaları silindi.",
    silinenBlob: removed,
    kullanildigiIcinBirakilan: kept,
  };
  writeFileSync(join(dir, "geri-alindi.json"), `${JSON.stringify(result, null, 2)}\n`);
  return result;
}

// --- main ----------------------------------------------------------------------------------------

async function main() {
  let opt;
  try {
    opt = parseArgs(process.argv.slice(2));
  } catch (error) {
    log(error.message);
    return 2;
  }
  if (opt.help) {
    log(USAGE);
    return 0;
  }
  try {
    const summary = opt.undo ? await undo(opt) : await runImport(opt);
    process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
    if (!opt.undo) {
      log(
        summary.basari
          ? `Tamam: ${summary.paket.marka.ad} ${opt.dryRun ? "sorunsuz içe aktarılabilir (deneme)" : "içe aktarıldı ve doğrulandı"}.`
          : `SORUN: doğrulamada ${summary.dogrulama?.sorunSayisi} sorun (özet: dogrulama.sorunlar).`,
      );
    }
    return summary.basari ? 0 : 3;
  } catch (error) {
    const stop = error instanceof Stop;
    log(stop ? `DURDU: ${error.message}` : `HATA: ${error.stack ?? error.message}`);
    const summary = error.summary ?? { kip: opt.undo ? "geri alma" : "içe aktarma", basari: false };
    summary.hata = error.message;
    process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
    if (error.committed) {
      log(
        `Veriler YAZILDI ama doğrulama tamamlanamadı. Geri almak için: node scripts/import-brand.mjs --geri-al "${summary.yedek}"`,
      );
      return 3;
    }
    if (!stop && !opt.undo) {
      log("Hiçbir değişiklik kalıcı olmadı (işlemler geri alındı, yazılan bloblar silindi).");
    }
    return stop ? 2 : 1;
  }
}

process.exitCode = await main();
