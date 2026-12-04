// Reverse migration: the cloud (D1 `studio`, R2 `studio-media`) → the Mac's local D1 / R2
// (wrangler dev's Miniflare persist folder). Commands: plan, export, apply, verify.
//
// The cloud is only READ (SELECT queries, R2 list / GET). Nothing is written to the Mac's live
// folder unless `apply --apply --target live`, and then only after a backup copy of its D1 and R2
// folders. The default target is a rehearsal folder under --out.
//
// - export: the cloud's migration level must equal apps/api/migrations. A copy database is built
//   by `wrangler d1 migrations apply --local` (the same schema the Mac uses) and filled table by
//   table from paged `SELECT quote(…)` answers (SQLite's own literals: types and bytes exact,
//   sealed columns byte for byte). Media: R2 objects (S3 list + GET, or wrangler `r2 object get`
//   per key derived from D1 when there is no S3 token) into content-addressed files; the Mac's
//   media cache is a faster source for files whose digest is known.
// - apply: the target is brought to the newest migration, then every taken table is MIRRORED in
//   one transaction (local rows in scope deleted, the cloud's inserted), broken references fixed
//   the way the schema would (nullable → NULL, required → row removed) and counted. Media goes in
//   with `wrangler r2 object put --local --persist-to` (objects already there with the same MD5
//   are skipped).
// - verify: per table, row count and the order-independent digest of the rows, target ↔ cloud
//   (live) and target ↔ the export copy; media count / bytes / MD5; the vault check (yes / no).
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { API_DIR } from "./commands.mjs";
import { combineDigests, readSchema, tableBytes } from "./d1.mjs";
import { localTableDecision } from "./policy.mjs";
import { isThumbnailKey, readR2Index, wranglerMetadataFlags } from "./r2.mjs";
import { WranglerTarget } from "./runner.mjs";
import { S3Bucket, s3CredentialsFromEnv } from "./s3.mjs";
import { DEFAULT_SOURCE, findD1File, findR2, folderBytes, studioLooksOpen } from "./source.mjs";
import {
  canonicalCell,
  formatBytes,
  formatCount,
  MigrationError,
  md5,
  parseJsonc,
  quoteIdent as q,
  readJson,
  rowDigest,
  sha256,
  sqlLiteral,
  textTable,
  writeJson,
} from "./util.mjs";
import { firstTokenRow, vaultCheck } from "./vault.mjs";
import { compareRowMaps, describeD1Difference, pageSize, pool } from "./verify.mjs";

export const MIGRATIONS_DIR = join(API_DIR, "migrations");

export function defaultLocalOptions() {
  return {
    source: DEFAULT_SOURCE,
    out: join(process.env.HOME ?? homedir(), "Studio-yerele-alma"),
    config: join(API_DIR, "wrangler.cloud.jsonc"),
    localConfig: join(API_DIR, "wrangler.jsonc"),
    database: null,
    bucket: null,
    target: "scratch",
    targetDir: null,
    apply: false,
    limit: null,
    only: null,
    skipThumbnails: false,
    r2Mode: "auto",
    concurrency: 4,
    noMediaCache: false,
    vaultKeychain: false,
  };
}

// --- paths, names, targets -----------------------------------------------------------------

export function localPaths(out) {
  return {
    manifest: join(out, "manifest.json"),
    copyDir: join(out, "bulut-kopyasi"),
    blobs: join(out, "r2", "blobs"),
    objects: join(out, "r2", "objects.json"),
    rehearsal: join(out, "prova"),
  };
}

function configNames(file) {
  const config = parseJsonc(readFileSync(file, "utf8"));
  return {
    database: config.d1_databases?.[0]?.database_name ?? "studio",
    bucket: config.r2_buckets?.[0]?.bucket_name ?? "studio-media",
  };
}

function cloudTarget(options, ctx) {
  const names = configNames(options.config);
  return new WranglerTarget({
    exec: ctx.exec,
    apiDir: API_DIR,
    config: options.config,
    database: options.database ?? names.database,
    bucket: options.bucket ?? names.bucket,
    rehearseDir: null,
  });
}

/** wrangler against a local persist folder, with the Mac's own config (same D1 file name). */
function localTarget(options, ctx, dir) {
  const names = configNames(options.localConfig);
  return new WranglerTarget({
    exec: ctx.exec,
    apiDir: API_DIR,
    config: options.localConfig,
    database: names.database,
    bucket: names.bucket,
    rehearseDir: dir,
  });
}

/** The persist folder written by apply / read by verify. */
export function targetDir(options) {
  if (options.target === "live") return join(options.source, "api", "state");
  return options.targetDir ?? localPaths(options.out).rehearsal;
}

function s3Client(options, ctx, bucket) {
  if (options.r2Mode === "wrangler") return null;
  const creds = s3CredentialsFromEnv(ctx.env ?? process.env);
  if (!creds) {
    if (options.r2Mode === "s3") {
      throw new MigrationError(
        "--r2-mode s3 için R2_ACCOUNT_ID, R2_ACCESS_KEY_ID ve R2_SECRET_ACCESS_KEY ortam değişkenleri gerekir.",
      );
    }
    return null;
  }
  return new S3Bucket({ ...creds, bucket, fetch: ctx.fetch, endpoint: ctx.s3Endpoint });
}

export function localMigrationNames(dir = MIGRATIONS_DIR) {
  return readdirSync(dir)
    .filter((n) => n.endsWith(".sql"))
    .sort();
}

function sameList(a, b) {
  return a.length === b.length && a.every((n, i) => n === b[i]);
}

// --- reading the cloud ---------------------------------------------------------------------

/** Applied migration names, sorted: the set matters, not the order (the cloud got 0060 before 0042). */
async function cloudMigrations(cloud) {
  return (await cloud.d1Query("SELECT name FROM d1_migrations")).map((r) => r.name).sort();
}

/** table → column names, as the cloud has them (D1 refuses to describe its own `_cf_` tables). */
async function cloudColumns(cloud) {
  const rows = await cloud.d1Query(
    "SELECT m.name AS t, p.name AS c FROM sqlite_master m JOIN pragma_table_info(m.name) p " +
      "WHERE m.type = 'table' AND substr(m.name, 1, 4) <> '_cf_' AND substr(m.name, 1, 7) <> 'sqlite_' " +
      "ORDER BY m.name, p.cid",
  );
  const map = new Map();
  for (const r of rows) map.set(r.t, [...(map.get(r.t) ?? []), r.c]);
  return map;
}

/** Row counts (taken / all) of many tables, 20 tables per query. */
async function cloudCounts(cloud, entries) {
  const out = new Map();
  for (let i = 0; i < entries.length; i += 20) {
    const batch = entries.slice(i, i + 20);
    const sql = `SELECT ${batch
      .map(
        ({ name, where }, j) =>
          `(SELECT count(*) FROM ${q(name)}) AS a${j}, (SELECT count(*) FROM ${q(name)}${where ? ` WHERE ${where}` : ""}) AS w${j}`,
      )
      .join(", ")}`;
    const [row] = await cloud.d1Query(sql);
    for (const [j, { name }] of batch.entries()) {
      out.set(name, { all: Number(row?.[`a${j}`] ?? 0), taken: Number(row?.[`w${j}`] ?? 0) });
    }
  }
  return out;
}

/** One SQLite literal as `quote()` prints it; anything else is refused (never executed). */
const LITERAL =
  /^(?:NULL|[-+]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][-+]?\d+)?|[-+]?Inf|'(?:[^']|'')*'|X'[0-9A-Fa-f]*')$/;

export function checkLiteral(text, where) {
  if (typeof text !== "string" || !LITERAL.test(text)) {
    throw new MigrationError(`${where}: buluttan beklenmeyen değer biçimi.`);
  }
  return text === "Inf" || text === "+Inf" ? "9e999" : text === "-Inf" ? "-9e999" : text;
}

/**
 * Copies the cloud rows of one table into the copy database, page by page in primary key order
 * (keyset: rows written meanwhile never shift a page). Returns the number of rows.
 */
async function copyTable(cloud, db, table, where, perPage) {
  if (table.pk.length === 0) throw new MigrationError(`${table.name}: birincil anahtar yok.`);
  const cols = table.columns.map((c) => c.name);
  const pkIdx = table.pk.map((c) => cols.indexOf(c));
  const select = cols.map((c, i) => `quote(${q(c)}) AS c${i}`).join(", ");
  const order = table.pk.map(q).join(", ");
  const insertHead = `INSERT INTO ${q(table.name)} (${cols.map(q).join(", ")}) VALUES `;
  let last = null;
  let total = 0;
  for (;;) {
    const conditions = [];
    if (where) conditions.push(`(${where})`);
    if (last) {
      conditions.push(
        table.pk.length === 1
          ? `${q(table.pk[0])} > ${last[0]}`
          : `(${order}) > (${last.join(", ")})`,
      );
    }
    const rows = await cloud.d1Query(
      `SELECT ${select} FROM ${q(table.name)}${conditions.length ? ` WHERE ${conditions.join(" AND ")}` : ""} ORDER BY ${order} LIMIT ${perPage}`,
    );
    for (const row of rows) {
      const literals = cols.map((c, i) => checkLiteral(row[`c${i}`], `${table.name}.${c}`));
      db.exec(`${insertHead}(${literals.join(", ")});`);
      last = pkIdx.map((i) => literals[i]);
    }
    total += rows.length;
    if (rows.length < perPage) break;
  }
  return total;
}

/** Approximate bytes of the cloud rows in scope (to size the pages). */
async function cloudTableBytes(cloud, table, where) {
  const sum = table.columns
    .map((c) => `coalesce(length(CAST(${q(c.name)} AS BLOB)), 0)`)
    .join(" + ");
  const [row] = await cloud.d1Query(
    `SELECT count(*) AS n, coalesce(sum(${sum}), 0) AS b FROM ${q(table.name)}${where ? ` WHERE ${where}` : ""}`,
  );
  return { rows: Number(row?.n ?? 0), bytes: Number(row?.b ?? 0) };
}

/** Every cloud row of `table` in scope as `key → row digest` (verify). */
async function cloudRowMap(cloud, table, where, perPage) {
  const cols = table.columns.map((c) => c.name);
  const order = table.pk.map(q).join(", ");
  const map = new Map();
  let last = null;
  for (;;) {
    const conditions = [];
    if (where) conditions.push(`(${where})`);
    if (last) {
      conditions.push(
        table.pk.length === 1
          ? `${q(table.pk[0])} > ${last[0]}`
          : `(${order}) > (${last.join(", ")})`,
      );
    }
    const rows = await cloud.d1Query(
      `SELECT ${cols.map(q).join(", ")} FROM ${q(table.name)}${conditions.length ? ` WHERE ${conditions.join(" AND ")}` : ""} ORDER BY ${order} LIMIT ${perPage}`,
    );
    for (const row of rows) {
      map.set(
        JSON.stringify(table.pk.map((c) => canonicalCell(row[c]))),
        rowDigest(cols.map((c) => row[c])),
      );
      last = table.pk.map((c) => sqlLiteral(row[c]));
    }
    if (rows.length < perPage) break;
  }
  return map;
}

/** Local rows of `table` (optionally only those matching `where`) as `key → row digest`. */
export function localRowMap(db, table, where) {
  const cols = table.columns.map((c) => c.name);
  const select = db.prepare(
    `SELECT ${cols.map(q).join(", ")} FROM ${q(table.name)}${where ? ` WHERE ${where}` : ""}`,
  );
  select.setReadBigInts(true);
  const rows = new Map();
  for (const row of select.iterate()) {
    rows.set(
      JSON.stringify(table.pk.map((c) => canonicalCell(row[c]))),
      rowDigest(cols.map((c) => row[c])),
    );
  }
  return rows;
}

const TOKEN_ROW_SQL =
  "SELECT social_account_id, ciphertext, iv, key_version FROM social_account_tokens " +
  "ORDER BY key_version DESC, social_account_id LIMIT 1";

function vaultOptions(options, ctx) {
  return {
    env: ctx.env ?? process.env,
    studioDir: options.source,
    keychain: options.vaultKeychain,
    readPassword: ctx.readKeychainPassword,
  };
}

function printVault(check, log) {
  log("");
  log(`KASA DENETİMİ: ${check.result.toLocaleUpperCase("tr-TR")} — ${check.detail}`);
}

// --- plan ----------------------------------------------------------------------------------

/** `plan`: what export / apply would take, from the cloud's own numbers. Writes nothing. */
export async function localPlanCommand(options, ctx) {
  const log = ctx.log;
  const cloud = cloudTarget(options, ctx);
  log("PLAN (buluttan Mac'e) — yalnızca okunur, hiçbir şey yazılmaz.");
  log(`Kaynak: ${cloud.where} — D1 ${cloud.database}, R2 ${cloud.bucket}`);
  const remote = await cloudMigrations(cloud);
  const local = localMigrationNames();
  log(
    sameList(remote, local)
      ? `Göç seviyesi aynı: ${local.length} göç (son ${local.at(-1)}).`
      : `UYARI: göç seviyesi farklı (bulut ${remote.length}, son ${remote.at(-1) ?? "-"}; ` +
          `bu kod ${local.length}, son ${local.at(-1) ?? "-"}). export durur; önce aynı sürüme getirin.`,
  );
  const columns = await cloudColumns(cloud);
  const decisions = [...columns.keys()]
    .map((name) => ({ name, d: localTableDecision(name) }))
    .filter((e) => e.d);
  const counts = await cloudCounts(
    cloud,
    decisions.map(({ name, d }) => ({ name, where: d.migrate ? d.where : null })),
  );
  const taken = decisions.filter((e) => e.d.migrate);
  const kept = decisions.filter((e) => !e.d.migrate);
  log("");
  log("Alınacak tablolar (Mac'teki karşılıkları buluttakilerle değiştirilir):");
  log(
    textTable(
      ["Tablo", "Alınan", "Bulutta", "Not"],
      taken.map(({ name, d }) => [
        name,
        formatCount(counts.get(name).taken),
        formatCount(counts.get(name).all),
        `${d.flagged ? "BİLİNMİYOR: " : ""}${d.reason ?? ""}`,
      ]),
      ["l", "r", "r"],
    ),
  );
  log("");
  log("Alınmayan tablolar (Mac'teki satırlara dokunulmaz):");
  log(
    textTable(
      ["Tablo", "Bulutta", "Neden"],
      kept.map(({ name, d }) => [name, formatCount(counts.get(name).all), d.reason]),
      ["l", "r"],
    ),
  );
  const [active] = await cloud.d1Query(
    "SELECT (SELECT count(*) FROM jobs WHERE status IN ('queued', 'running')) AS jobs, " +
      "(SELECT count(*) FROM agent_runs WHERE status IN ('queued', 'running')) AS runs",
  );
  if (Number(active?.jobs) || Number(active?.runs)) {
    log("");
    log(
      `UYARI: bulutta kuyrukta / çalışan ${active.jobs} iş ve ${active.runs} ajan çalışması var. ` +
        "İşler alınmaz; çalışmalar 'çalışıyor' durumuyla gelir. Geçişten önce bitmelerini bekleyin.",
    );
  }
  const totalRows = taken.reduce((s, e) => s + counts.get(e.name).taken, 0);
  log("");
  log(`D1 toplamı: ${taken.length} tablo, ${formatCount(totalRows)} satır alınacak.`);
  const s3 = options.only === "d1" ? null : s3Client(options, ctx, cloud.bucket);
  if (options.only !== "d1") {
    log("");
    if (s3) {
      const listed = (await s3.list()).filter(
        (o) => !(options.skipThumbnails && isThumbnailKey(o.key)),
      );
      log(
        `R2 (S3 listeleme): ${formatCount(listed.length)} nesne, ${formatBytes(listed.reduce((s, o) => s + o.size, 0))}.`,
      );
    } else {
      const [a] = await cloud.d1Query(
        "SELECT count(*) AS n, coalesce(sum(bytes), 0) AS b, " +
          "coalesce(sum(deleted_at IS NOT NULL), 0) AS d FROM assets",
      );
      log(
        `R2 (S3 anahtarı yok; anahtarlar D1'den): ${formatCount(a.n)} varlık dosyası, ` +
          `${formatBytes(a.b)} (${formatCount(a.d)} tanesi silinmiş varlık) + marka kitleri. ` +
          "Küçük resimler (thumbs/) ve yayın kopyaları (publish/) alınmaz; Mac'te yeniden üretilir.",
      );
    }
  }
  const [row] = await cloud.d1Query(TOKEN_ROW_SQL);
  printVault(await vaultCheck(row ?? null, vaultOptions(options, ctx)), log);
  log("");
  log("Sıradaki adım: export (bulut kopyası + medya, --out klasörüne; Mac'e dokunmaz).");
  return { ok: true, tables: taken.length, rows: totalRows };
}

// --- export --------------------------------------------------------------------------------

/** Builds the copy database: an empty Miniflare D1 at the newest migration, under --out. */
async function prepareCopy(options, ctx, dir) {
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  await localTarget(options, ctx, dir).d1MigrationsApply();
  return findD1File(join(dir, "v3"));
}

function migrationsOf(db) {
  return db
    .prepare("SELECT name FROM d1_migrations")
    .all()
    .map((r) => r.name)
    .sort();
}

/** Broken references after a load: fixed like the schema would (nullable → NULL, else removed). */
export function fixForeignKeys(db, schemaName = "main") {
  const fixes = new Map();
  const fkCache = new Map();
  const fkOf = (table, id) => {
    if (!fkCache.has(table)) {
      const list = db.prepare(`PRAGMA ${schemaName}.foreign_key_list(${q(table)})`).all();
      const info = db.prepare(`PRAGMA ${schemaName}.table_info(${q(table)})`).all();
      fkCache.set(table, { list, info });
    }
    const { list, info } = fkCache.get(table);
    const fk = list.find((f) => f.id === id);
    const col = info.find((c) => c.name === fk?.from);
    const pk = info
      .filter((c) => c.pk > 0)
      .sort((a, b) => a.pk - b.pk)
      .map((c) => c.name);
    return { from: fk?.from, notnull: col?.notnull === 1, pk };
  };
  /** The row's primary key as verify writes it (JSON of canonical cells). */
  const keyOf = (table, pk, rowid) => {
    const stmt = db.prepare(
      `SELECT ${pk.map(q).join(", ")} FROM ${schemaName}.${q(table)} WHERE rowid = ?`,
    );
    stmt.setReadBigInts(true);
    const row = stmt.get(rowid);
    return row ? JSON.stringify(pk.map((c) => canonicalCell(row[c]))) : null;
  };
  for (let round = 0; round < 50; round++) {
    const rows = db.prepare(`PRAGMA ${schemaName}.foreign_key_check`).all();
    if (rows.length === 0) return [...fixes.values()];
    for (const v of rows) {
      const { from, notnull, pk } = fkOf(v.table, v.fkid);
      if (v.rowid === null || v.rowid === undefined || !from) {
        throw new MigrationError(`${v.table}: kırık bağlantı düzeltilemedi (${v.parent}).`);
      }
      const rowKey = pk.length ? keyOf(v.table, pk, v.rowid) : null;
      let action = notnull ? "silindi" : "NULL yapıldı";
      if (!notnull) {
        try {
          db.prepare(
            `UPDATE ${schemaName}.${q(v.table)} SET ${q(from)} = NULL WHERE rowid = ?`,
          ).run(v.rowid);
        } catch {
          action = "silindi";
        }
      }
      if (action === "silindi") {
        db.prepare(`DELETE FROM ${schemaName}.${q(v.table)} WHERE rowid = ?`).run(v.rowid);
      }
      const key = `${v.table}.${from}→${v.parent}:${action}`;
      const prev = fixes.get(key);
      fixes.set(key, {
        table: v.table,
        column: from,
        parent: v.parent,
        action,
        rows: (prev?.rows ?? 0) + 1,
        keys: rowKey ? [...(prev?.keys ?? []), rowKey] : (prev?.keys ?? []),
      });
    }
  }
  throw new MigrationError("Kırık bağlantılar 50 turda düzelmedi.");
}

/** Evenly spaced `limit` items (a sample that covers every brand and type). */
export function sample(items, limit) {
  if (!limit || items.length <= limit) return items;
  const step = items.length / limit;
  return Array.from({ length: limit }, (_, i) => items[Math.floor(i * step)]);
}

/** The keys to fetch: the S3 listing, or (no S3 token) every asset file and brand kit in D1. */
function r2KeyList(copyDb, listed, options) {
  const assets = copyDb
    .prepare(
      "SELECT id, object_key, mime_type, bytes, sha256, deleted_at FROM assets ORDER BY object_key",
    )
    .all();
  const byKey = new Map(assets.map((a) => [a.object_key, a]));
  let items;
  if (listed) {
    items = listed
      .filter((o) => !(options.skipThumbnails && isThumbnailKey(o.key)))
      .map((o) => {
        const a = byKey.get(o.key);
        return {
          key: o.key,
          size: o.size,
          md5: /^[0-9a-f]{32}$/.test(o.etag) ? o.etag : null,
          sha256: a?.sha256 && /^[0-9a-f]{64}$/.test(a.sha256) ? a.sha256 : null,
          assetId: a?.id ?? null,
          contentType: a?.mime_type ?? null,
          deleted: Boolean(a?.deleted_at),
        };
      });
  } else {
    items = assets.map((a) => ({
      key: a.object_key,
      size: Number(a.bytes),
      md5: null,
      sha256: /^[0-9a-f]{64}$/.test(a.sha256 ?? "") ? a.sha256 : null,
      assetId: a.id,
      contentType: a.mime_type,
      deleted: Boolean(a.deleted_at),
    }));
    for (const { id } of copyDb.prepare("SELECT id FROM brands ORDER BY id").all()) {
      items.push({
        key: `brands/${id}/kit.json`,
        size: null,
        md5: null,
        sha256: null,
        assetId: null,
        contentType: "application/json",
        deleted: false,
        optional: true,
      });
    }
  }
  return items.sort((a, b) => a.key.localeCompare(b.key));
}

/** The Mac's media cache file of an asset (cloud mode: `/api/assets/{id}/content`), or null. */
export function mediaCacheFile(cacheRoot, assetId) {
  if (!assetId || !existsSync(cacheRoot)) return null;
  const name = sha256(`/api/assets/${assetId}/content?`);
  for (const scope of readdirSync(cacheRoot)) {
    const bin = join(cacheRoot, scope, `${name}.bin`);
    if (existsSync(bin) && existsSync(join(cacheRoot, scope, `${name}.json`))) return bin;
  }
  return null;
}

/** Problem with fetched bytes against what is known about the object, or null. */
function checkBytes(item, bytes) {
  if (item.size !== null && item.size !== undefined && bytes.length !== item.size) {
    return `boyut ${bytes.length} ≠ ${item.size}`;
  }
  if (item.md5 && md5(bytes) !== item.md5) return "MD5 (etag) uyuşmuyor";
  if (item.sha256 && sha256(bytes) !== item.sha256) return "SHA-256 uyuşmuyor";
  return null;
}

async function exportMedia(options, ctx, cloud, s3, copyDb, p) {
  const log = ctx.log;
  const listed = s3 ? await s3.list() : null;
  const all = r2KeyList(copyDb, listed, options);
  const items = sample(all, options.limit);
  const state = readJson(p.objects, { objects: {}, missing: {} });
  mkdirSync(p.blobs, { recursive: true });
  const cacheRoot = join(options.source, "desktop", "media-cache");
  const sources = { önbellek: 0, s3: 0, wrangler: 0, önceden: 0 };
  const problems = [];
  let done = 0;
  const save = () => writeJson(p.objects, state);
  log(
    `R2: ${formatCount(items.length)} nesne alınacak` +
      (items.length < all.length
        ? ` (örneklem: ${formatCount(all.length)} nesneden, --limit)`
        : "") +
      (s3 ? "; S3 listeleme + GET." : "; anahtarlar D1'den, wrangler r2 object get --remote."),
  );
  await pool(items, options.concurrency, async (item) => {
    const prev = state.objects[item.key];
    if (
      prev &&
      existsSync(join(p.blobs, prev.sha256)) &&
      statSync(join(p.blobs, prev.sha256)).size === prev.size
    ) {
      sources.önceden++;
      return;
    }
    let bytes = null;
    let meta = { httpMetadata: {}, customMetadata: {} };
    let source = null;
    if (!options.noMediaCache && (item.sha256 || item.md5)) {
      const file = mediaCacheFile(cacheRoot, item.assetId);
      if (file) {
        const cached = readFileSync(file);
        if (!checkBytes(item, cached)) {
          bytes = cached;
          source = "önbellek";
        }
      }
    }
    try {
      if (!bytes && s3) {
        const got = await s3.get(item.key);
        if (!got) throw new MigrationError("bulutta yok");
        bytes = got.bytes;
        meta = { httpMetadata: got.httpMetadata, customMetadata: got.customMetadata };
        source = "s3";
      } else if (!bytes) {
        bytes = await cloud.r2Get(item.key);
        source = "wrangler";
      }
    } catch (error) {
      if (!item.optional) {
        state.missing[item.key] = {
          reason: error.message.split("\n").at(-1).slice(0, 160),
          deleted: item.deleted,
        };
      }
      return;
    }
    const problem = checkBytes(item, bytes);
    if (problem) {
      problems.push({ key: item.key, problem });
      return;
    }
    const digest = sha256(bytes);
    const blob = join(p.blobs, digest);
    if (!existsSync(blob)) {
      writeFileSync(`${blob}.tmp`, bytes);
      renameSync(`${blob}.tmp`, blob);
    }
    if (!meta.httpMetadata.contentType && item.contentType) {
      meta.httpMetadata.contentType = item.contentType;
    }
    delete state.missing[item.key];
    state.objects[item.key] = {
      key: item.key,
      size: bytes.length,
      md5: md5(bytes),
      sha256: digest,
      httpMetadata: meta.httpMetadata,
      customMetadata: meta.customMetadata,
      source,
    };
    sources[source]++;
    if (++done % 25 === 0) {
      save();
      log(`  R2: ${done} nesne indirildi…`);
    }
  });
  // Keep only what this export asked for (a later run with another --limit starts clean).
  const wanted = new Set(items.map((i) => i.key));
  for (const key of Object.keys(state.objects)) if (!wanted.has(key)) delete state.objects[key];
  for (const key of Object.keys(state.missing)) if (!wanted.has(key)) delete state.missing[key];
  save();
  const objects = Object.values(state.objects).sort((a, b) => a.key.localeCompare(b.key));
  const missing = Object.entries(state.missing).map(([key, v]) => ({ key, ...v }));
  return {
    mode: s3 ? "s3" : "wrangler",
    keySource: listed ? "s3-listeleme" : "d1",
    totalKeys: all.filter((i) => !i.optional).length,
    totalBytes: all.reduce((s, i) => s + (i.size ?? 0), 0),
    limit: options.limit ?? null,
    sampled: items.length < all.length,
    count: objects.length,
    bytes: objects.reduce((s, o) => s + o.size, 0),
    objects,
    missing,
    problems,
    sources,
  };
}

/** `export`: cloud → copy database + media files under --out. Never touches the Mac's data. */
export async function localExportCommand(options, ctx) {
  const log = ctx.log;
  const p = localPaths(options.out);
  const cloud = cloudTarget(options, ctx);
  log(`EXPORT (buluttan) — kaynak: ${cloud.where}; çıktı: ${options.out}`);
  const remote = await cloudMigrations(cloud);
  const local = localMigrationNames();
  if (!sameList(remote, local)) {
    throw new MigrationError(
      `Göç seviyesi farklı: bulut ${remote.length} (son ${remote.at(-1) ?? "-"}), bu kod ${local.length} ` +
        `(son ${local.at(-1) ?? "-"}). Mac'teki kodu buluttakiyle aynı sürüme getirin.`,
    );
  }
  mkdirSync(options.out, { recursive: true });
  const previous = readJson(p.manifest, null);
  let d1 = previous?.d1 ?? null;
  let copyFile = d1?.copyFile ?? null;
  if (options.only !== "r2") {
    log("Kopya veritabanı hazırlanıyor (wrangler d1 migrations apply --local)…");
    copyFile = await prepareCopy(options, ctx, p.copyDir);
    const db = new DatabaseSync(copyFile, { enableForeignKeyConstraints: false });
    try {
      db.exec("PRAGMA foreign_keys = OFF");
      if (!sameList(migrationsOf(db), remote)) {
        throw new MigrationError("Kopya veritabanının göç seviyesi bulutla aynı değil.");
      }
      const schema = readSchema(db);
      const columns = await cloudColumns(cloud);
      const tables = {};
      const kept = {};
      for (const [name, table] of schema) {
        const d = localTableDecision(name);
        if (!d) continue;
        const remoteCols = columns.get(name);
        const localCols = table.columns.map((c) => c.name);
        if (!remoteCols || !sameList([...remoteCols].sort(), [...localCols].sort())) {
          throw new MigrationError(`${name}: buluttaki sütunlar bu koddakinden farklı.`);
        }
        if (!d.migrate) {
          kept[name] = d.reason;
          continue;
        }
        // Rows the migrations seed (the default tenant, singletons) come from the cloud too.
        db.exec(`DELETE FROM ${q(name)}`);
        const { rows, bytes } = await cloudTableBytes(cloud, table, d.where);
        let copied = 0;
        if (rows > 0) {
          db.exec("BEGIN");
          try {
            copied = await copyTable(
              cloud,
              db,
              table,
              d.where,
              pageSize(bytes * 2 + rows * table.columns.length * 8, rows),
            );
            db.exec("COMMIT");
          } catch (error) {
            db.exec("ROLLBACK");
            throw error;
          }
        }
        log(`  ${name}: ${formatCount(copied)} satır`);
        tables[name] = {
          rows: copied,
          where: d.where ?? null,
          keepLocal: d.keepLocal ?? null,
          flagged: Boolean(d.flagged),
          reason: d.reason ?? "",
        };
      }
      for (const name of columns.keys()) {
        if (!schema.has(name) && localTableDecision(name)) {
          throw new MigrationError(`${name}: bulutta var, bu kodun şemasında yok.`);
        }
      }
      // References to rows that are not taken (a running job, a cloud session, a row written
      // while the pages were read) are fixed here the way the schema would, and recorded: verify
      // expects exactly these rows to differ from the cloud.
      const fixes = fixForeignKeys(db, "main");
      for (const [name, info] of Object.entries(tables)) {
        const rows = localRowMap(db, schema.get(name), null);
        info.cloudRows = info.rows;
        info.rows = rows.size;
        info.digest = combineDigests(rows);
      }
      d1 = { migrations: remote, copyFile, tables, kept, fixes };
      for (const f of fixes) {
        log(
          `  Kırık bağlantı (alınmayan satıra): ${f.table}.${f.column} → ${f.parent}: ${f.rows} satır ${f.action}.`,
        );
      }
    } finally {
      db.close();
    }
  }
  if (!d1)
    throw new MigrationError(`Önce D1 export edilmeli (--only r2 için ${p.manifest} gerekir).`);
  let r2 = previous?.r2 ?? null;
  if (options.only !== "d1") {
    const s3 = s3Client(options, ctx, cloud.bucket);
    const db = new DatabaseSync(copyFile, { readOnly: true });
    try {
      r2 = await exportMedia(options, ctx, cloud, s3, db, p);
    } finally {
      db.close();
    }
  }
  const manifest = {
    createdAt: new Date().toISOString(),
    cloud: cloud.database,
    bucket: cloud.bucket,
    d1,
    r2,
  };
  writeJson(p.manifest, manifest);
  log("");
  log(
    textTable(
      ["Tablo", "Satır"],
      Object.entries(d1.tables).map(([n, t]) => [n, formatCount(t.rows)]),
      ["l", "r"],
    ),
  );
  const totalRows = Object.values(d1.tables).reduce((s, t) => s + t.rows, 0);
  log(`D1: ${Object.keys(d1.tables).length} tablo, ${formatCount(totalRows)} satır → ${copyFile}`);
  if (r2) {
    log(
      `R2: ${formatCount(r2.count)} nesne, ${formatBytes(r2.bytes)}` +
        (r2.sampled ? ` (örneklem; bulutta ${formatCount(r2.totalKeys)} nesne)` : "") +
        ` — kaynaklar: ${Object.entries(r2.sources)
          .filter(([, n]) => n)
          .map(([k, n]) => `${k} ${n}`)
          .join(", ")}`,
    );
    if (r2.missing.length) {
      const deleted = r2.missing.filter((m) => m.deleted).length;
      log(
        `  Bulutta bulunamayan: ${r2.missing.length} (${deleted} tanesi silinmiş varlık; dosyası budanmış olabilir).`,
      );
      for (const m of r2.missing.filter((x) => !x.deleted).slice(0, 10)) {
        log(`    ${m.key}: ${m.reason}`);
      }
    }
    for (const pr of r2.problems.slice(0, 10)) log(`  SORUN ${pr.key}: ${pr.problem}`);
  }
  log("");
  log("Sıradaki adım: apply (varsayılan hedef prova klasörü; --apply ile çalışır).");
  return { ok: !r2 || r2.problems.length === 0, manifest };
}

// --- apply ---------------------------------------------------------------------------------

function loadManifest(options) {
  const p = localPaths(options.out);
  const manifest = readJson(p.manifest, null);
  if (!manifest?.d1)
    throw new MigrationError(`Export yok: ${p.manifest}. Önce "export" çalıştırın.`);
  return { p, manifest };
}

/** Mirrors the taken tables into the target D1 file in one transaction. */
export function loadD1(targetFile, copyFile, d1) {
  const db = new DatabaseSync(targetFile, { enableForeignKeyConstraints: false });
  const report = [];
  let fixes = [];
  try {
    db.exec("PRAGMA foreign_keys = OFF");
    db.prepare("ATTACH DATABASE ? AS snap").run(copyFile);
    const schema = readSchema(db);
    db.exec("BEGIN IMMEDIATE");
    try {
      for (const name of Object.keys(d1.tables).sort()) {
        const info = d1.tables[name];
        const table = schema.get(name);
        if (!table) throw new MigrationError(`${name}: hedefte tablo yok.`);
        const scope = info.keepLocal ? ` WHERE NOT (${info.keepLocal})` : "";
        const before = Number(
          db.prepare(`SELECT count(*) AS n FROM main.${q(name)}${scope}`).get().n,
        );
        db.exec(`DELETE FROM main.${q(name)}${scope}`);
        const cols = table.columns.map((c) => q(c.name)).join(", ");
        const res = db
          .prepare(`INSERT INTO main.${q(name)} (${cols}) SELECT ${cols} FROM snap.${q(name)}`)
          .run();
        report.push({ table: name, replaced: before, inserted: Number(res.changes) });
      }
      fixes = fixForeignKeys(db, "main");
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
    db.exec("DETACH DATABASE snap");
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  } finally {
    db.close();
  }
  return { report, fixes };
}

/** key → { size, etag } of the target's R2 index (empty when the target has no R2 yet). */
function targetR2Index(dir, bucket) {
  const r2 = existsSync(join(dir, "v3", "r2")) ? findR2(join(dir, "v3"), bucket) : null;
  if (!r2) return { map: new Map(), blobsDir: null };
  return {
    map: new Map(readR2Index(r2.indexFile).map((o) => [o.key, o])),
    blobsDir: r2.blobsDir,
  };
}

function backupLive(dir, out, log) {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const backup = join(out, `yedek-${stamp}`);
  for (const part of ["d1", "r2"]) {
    const from = join(dir, "v3", part);
    if (!existsSync(from)) continue;
    const to = join(backup, "v3", part);
    cpSync(from, to, { recursive: true });
    if (folderBytes(from) !== folderBytes(to)) {
      throw new MigrationError(`Yedek doğrulanamadı (${part}); hiçbir şey yazılmadı.`);
    }
  }
  log(`Yedek alındı: ${backup} (${formatBytes(folderBytes(backup))}).`);
  log(
    `  Geri dönmek için (Studio kapalıyken): rm -rf "${join(dir, "v3", "d1")}" "${join(dir, "v3", "r2")}" && ` +
      `cp -R "${join(backup, "v3", "d1")}" "${join(backup, "v3", "r2")}" "${join(dir, "v3")}/"`,
  );
  return backup;
}

/** `apply`: dry by default; with --apply writes the target (scratch, or live after a backup). */
export async function localApplyCommand(options, ctx) {
  const log = ctx.log;
  const { p, manifest } = loadManifest(options);
  const dir = targetDir(options);
  const live = options.target === "live";
  const local = localTarget(options, ctx, dir);
  log(
    `APPLY (Mac'e) — hedef: ${live ? "CANLI Mac klasörü" : "prova klasörü"} ${dir}` +
      (options.apply ? "" : " — KURU çalıştırma: hiçbir şey yazılmaz, --apply ekleyin."),
  );
  const objects = manifest.r2?.objects ?? [];
  if (!options.apply) {
    if (live) log("  0. Studio kapalı mı (host.lock) denetlenir; D1 ve R2 klasörleri yedeklenir.");
    log(`  1. Şema: ${local.commandLine(local.d1MigrationsApplyArgs())}`);
    log(
      `  2. D1: ${Object.keys(manifest.d1.tables).length} tablo tek işlemde aynalanır ` +
        `(${Object.keys(manifest.d1.kept).length} tabloya dokunulmaz).`,
    );
    log(
      `  3. R2: ${formatCount(objects.length)} nesne (${formatBytes(manifest.r2?.bytes ?? 0)}), ` +
        "aynısı olanlar atlanır; örnek komut:",
    );
    if (objects[0]) {
      log(
        `     ${local.commandLine(local.r2PutArgs(objects[0].key, join(p.blobs, objects[0].sha256), wranglerMetadataFlags(objects[0].httpMetadata)))}`,
      );
    }
    return { ok: true, dry: true };
  }
  if (live) {
    if (studioLooksOpen({ lockPath: join(options.source, "host.lock") })) {
      throw new MigrationError(
        "Studio açık görünüyor (host.lock var). Studio'dan çıkın, sonra yeniden çalıştırın.",
      );
    }
    backupLive(dir, options.out, log);
  }
  mkdirSync(dir, { recursive: true });
  const result = { ok: true, d1: null, r2: null };
  if (options.only !== "r2") {
    log("Şema en son göçe getiriliyor…");
    await local.d1MigrationsApply();
    const file = findD1File(join(dir, "v3"));
    const db = new DatabaseSync(file, { readOnly: true });
    const migrations = migrationsOf(db);
    db.close();
    if (!sameList(migrations, manifest.d1.migrations)) {
      throw new MigrationError("Hedefin göç seviyesi export'takinden farklı; veri yazılmadı.");
    }
    log(`D1 yazılıyor: ${file}`);
    result.d1 = loadD1(file, manifest.d1.copyFile, manifest.d1);
    log(
      textTable(
        ["Tablo", "Silinen yerel", "Yazılan"],
        result.d1.report.map((r) => [r.table, formatCount(r.replaced), formatCount(r.inserted)]),
        ["l", "r", "r"],
      ),
    );
    for (const f of result.d1.fixes) {
      log(`  Kırık bağlantı: ${f.table}.${f.column} → ${f.parent}: ${f.rows} satır ${f.action}.`);
    }
  }
  if (options.only !== "d1" && objects.length) {
    const { map } = targetR2Index(dir, local.bucket);
    let put = 0;
    let skipped = 0;
    const failed = [];
    log(`R2 yazılıyor: ${formatCount(objects.length)} nesne (tek tek, wrangler --local)…`);
    for (const o of objects) {
      const have = map.get(o.key);
      if (have && have.size === o.size && have.etag === o.md5) {
        skipped++;
        continue;
      }
      try {
        await local.r2Put(o.key, join(p.blobs, o.sha256), wranglerMetadataFlags(o.httpMetadata));
        put++;
      } catch (error) {
        failed.push({ key: o.key, error: error.message.split("\n").at(-1) });
      }
      if ((put + failed.length) % 25 === 0) log(`  R2: ${put} yazıldı…`);
    }
    result.r2 = { put, skipped, failed };
    log(`R2: ${put} yazıldı, ${skipped} zaten vardı, ${failed.length} hata.`);
    for (const f of failed.slice(0, 10)) log(`  HATA ${f.key}: ${f.error}`);
    if (failed.length) result.ok = false;
  }
  log("");
  log("Sıradaki adım: verify (aynı --target ile).");
  return result;
}

// --- verify --------------------------------------------------------------------------------

/** `verify`: target ↔ cloud (live read) and target ↔ export copy; media; vault yes / no. */
export async function localVerifyCommand(options, ctx) {
  const log = ctx.log;
  const { manifest } = loadManifest(options);
  const dir = targetDir(options);
  const cloud = cloudTarget(options, ctx);
  const local = localTarget(options, ctx, dir);
  log(`VERIFY — hedef: ${dir}; bulut: ${cloud.where} (yalnızca okunur).`);
  const file = findD1File(join(dir, "v3"));
  const db = new DatabaseSync(file, { readOnly: true });
  const out = { ok: true, d1: [], r2: null, vault: null };
  try {
    const schema = readSchema(db);
    if (options.only !== "r2") {
      log("D1 karşılaştırılıyor…");
      for (const [name, info] of Object.entries(manifest.d1.tables)) {
        const table = schema.get(name);
        const where = info.keepLocal ? `NOT (${info.keepLocal})` : null;
        const localRows = localRowMap(db, table, where);
        const perPage = pageSize(tableBytes(db, table), localRows.size);
        const remote = await cloudRowMap(cloud, table, info.where, perPage);
        const digest = combineDigests(localRows);
        const diff = compareRowMaps(localRows, remote);
        // Rows export changed on purpose (a reference to a row that is not taken).
        const adjusted = new Set();
        const dropped = new Set();
        for (const f of manifest.d1.fixes ?? []) {
          if (f.table !== name) continue;
          for (const k of f.keys ?? []) (f.action === "silindi" ? dropped : adjusted).add(k);
        }
        const different = diff.different.filter((k) => !adjusted.has(k));
        const extra = diff.extra.filter((k) => !dropped.has(k));
        const policy = diff.different.length - different.length + diff.extra.length - extra.length;
        out.d1.push({
          table: name,
          cloudRows: remote.size,
          localRows: localRows.size,
          copyRows: info.rows,
          policy,
          cloudOk: diff.missing.length === 0 && different.length === 0 && extra.length === 0,
          cloudDigestSame: digest === combineDigests(remote),
          copyOk: digest === info.digest,
          missing: diff.missing,
          extra,
          different,
        });
      }
      log(
        textTable(
          ["Tablo", "Bulut", "Mac", "Bulutla", "Kopyayla", "Bilinçli fark", "Fark"],
          out.d1.map((r) => [
            r.table,
            formatCount(r.cloudRows),
            formatCount(r.localRows),
            r.cloudOk ? (r.cloudDigestSame ? "aynı" : "aynı*") : "FARKLI",
            r.copyOk ? "aynı" : "FARKLI",
            r.policy ? formatCount(r.policy) : "",
            describeD1Difference(r),
          ]),
          ["l", "r", "r", "l", "l", "r"],
        ),
      );
      if (out.d1.some((r) => r.policy)) {
        log(
          "aynı*: tek fark, export'un bilerek değiştirdiği satırlar (alınmayan bir satıra bağlantı: " +
            "kuyruktaki iş, bulut oturumu…; şemanın dediği gibi NULL yapıldı ya da bırakıldı).",
        );
      }
      const cloudDiff = out.d1.filter((r) => !r.cloudOk);
      const copyDiff = out.d1.filter((r) => !r.copyOk);
      if (cloudDiff.length || copyDiff.length) out.ok = false;
      if (cloudDiff.length && !copyDiff.length) {
        log(
          `Not: ${cloudDiff.length} tablo export'taki kopyayla aynı, bulutla farklı: bulut export'tan sonra ` +
            "değişmiş. Geçiş günü export → apply → verify art arda çalıştırılmalı.",
        );
      }
      const totals = out.d1.reduce(
        (s, r) => ({ cloud: s.cloud + r.cloudRows, local: s.local + r.localRows }),
        { cloud: 0, local: 0 },
      );
      log(`D1 toplam: bulut ${formatCount(totals.cloud)}, Mac ${formatCount(totals.local)} satır.`);
    }
    if (options.only !== "d1" && manifest.r2) {
      log("");
      log("R2 karşılaştırılıyor…");
      const { map, blobsDir } = targetR2Index(dir, local.bucket);
      const problems = [];
      let count = 0;
      let bytes = 0;
      for (const o of manifest.r2.objects) {
        const have = map.get(o.key);
        if (!have) problems.push({ key: o.key, problem: "Mac'te yok" });
        else if (have.size !== o.size)
          problems.push({ key: o.key, problem: `boyut ${have.size} ≠ ${o.size}` });
        else if (have.etag !== o.md5) problems.push({ key: o.key, problem: "MD5 farklı" });
        else if (have.blobId && blobsDir && !existsSync(join(blobsDir, have.blobId))) {
          problems.push({ key: o.key, problem: "blob dosyası yok" });
        } else {
          count++;
          bytes += o.size;
        }
      }
      let cloudCount = null;
      let cloudBytes = null;
      const s3 = s3Client(options, ctx, cloud.bucket);
      if (s3) {
        const listed = (await s3.list()).filter(
          (o) => !(options.skipThumbnails && isThumbnailKey(o.key)),
        );
        cloudCount = listed.length;
        cloudBytes = listed.reduce((s, o) => s + o.size, 0);
      } else {
        const [a] = await cloud.d1Query(
          "SELECT count(*) AS n, coalesce(sum(bytes), 0) AS b FROM assets",
        );
        cloudCount = Number(a.n);
        cloudBytes = Number(a.b);
      }
      out.r2 = {
        ok: problems.length === 0,
        expected: manifest.r2.objects.length,
        expectedBytes: manifest.r2.bytes,
        count,
        bytes,
        cloudCount,
        cloudBytes,
        cloudSource: s3 ? "S3 listeleme" : "D1 assets (varlık dosyaları)",
        missingInCloud: manifest.r2.missing.length,
        sampled: manifest.r2.sampled,
        problems,
      };
      log(
        textTable(
          ["", "Nesne", "Bayt"],
          [
            [`Bulut (${out.r2.cloudSource})`, formatCount(cloudCount), formatBytes(cloudBytes)],
            ["Export (indirilen)", formatCount(out.r2.expected), formatBytes(out.r2.expectedBytes)],
            ["Mac (eşleşen)", formatCount(count), formatBytes(bytes)],
          ],
          ["l", "r", "r"],
        ),
      );
      if (manifest.r2.sampled) log(`Not: medya örneklemdir (--limit ${manifest.r2.limit}).`);
      if (manifest.r2.missing.length) {
        log(`Not: ${manifest.r2.missing.length} nesne bulutta bulunamadı (export raporu).`);
      }
      for (const pr of problems.slice(0, 20)) log(`  FARK ${pr.key}: ${pr.problem}`);
      if (!out.r2.ok) out.ok = false;
    }
    out.vault = await vaultCheck(firstTokenRow(db), vaultOptions(options, ctx));
    printVault(out.vault, log);
  } finally {
    db.close();
  }
  log("");
  log(out.ok ? "SONUÇ: Mac ile bulut aynı." : "SONUÇ: farklar var (yukarıda).");
  return out;
}
