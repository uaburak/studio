// The five commands: plan, export, apply, verify, reset. Each one first says what it will do.
// The source is never changed. The target is touched only by apply / verify / reset with --apply.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import {
  D1_MAX_ROW_BYTES,
  migrationNames,
  oversizedRows,
  prepareWork,
  tableBytes,
  tableDigests,
  writeSqlFiles,
} from "./d1.mjs";
import { ACTIVE_RUN_STATUSES, APP_META_KEYS, ENCRYPTED_COLUMNS } from "./policy.mjs";
import {
  buildR2Manifest,
  checkObjectFiles,
  hasCustomMetadata,
  isThumbnailKey,
  keyGroup,
  objectSetDigest,
  readR2Index,
  s3MetadataHeaders,
  uploadFile,
  wranglerMetadataFlags,
} from "./r2.mjs";
import { WranglerTarget } from "./runner.mjs";
import { S3Bucket, s3CredentialsFromEnv } from "./s3.mjs";
import {
  DEFAULT_SOURCE,
  fileBytesWithWal,
  findD1File,
  findR2,
  folderBytes,
  resolveSource,
  snapshotSqlite,
  studioLooksOpen,
} from "./source.mjs";
import {
  formatBytes,
  formatCount,
  MigrationError,
  md5,
  parseJsonc,
  quoteIdent as q,
  readJson,
  sha256,
  shellQuote,
  textTable,
  writeJson,
} from "./util.mjs";
import { describeD1Difference, pool, verifyD1, verifyR2 } from "./verify.mjs";

export const API_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

export function defaultOptions() {
  return {
    source: DEFAULT_SOURCE,
    out: join(process.env.HOME ?? tmpdir(), "Studio-bulut-tasima"),
    config: join(API_DIR, "wrangler.cloud.jsonc"),
    database: null,
    bucket: null,
    apply: false,
    rehearseDir: null,
    statementBytes: undefined,
    chunkBytes: undefined,
    includeUsers: false,
    skipThumbnails: false,
    allowActiveWork: false,
    fixOrphans: false,
    allowNonemptyTarget: false,
    r2Mode: "auto",
    concurrency: 4,
    only: null,
    yesDeleteRemoteData: false,
    d1File: null,
    r2IndexFile: null,
  };
}

/** D1 database name and R2 bucket from wrangler.cloud.jsonc unless given. */
export async function targetNames(options) {
  if (options.database && options.bucket)
    return { database: options.database, bucket: options.bucket };
  const config = parseJsonc(readFileSync(options.config, "utf8"));
  return {
    database: options.database ?? config.d1_databases?.[0]?.database_name ?? "studio",
    bucket: options.bucket ?? config.r2_buckets?.[0]?.bucket_name ?? "studio-media",
  };
}

function safeCount(db, sql, ...params) {
  try {
    return Number(db.prepare(sql).get(...params)?.n ?? 0);
  } catch {
    return 0;
  }
}

/** Reads the D1 snapshot: decisions, counts, warnings. Builds the working copy at `workPath`. */
export function analyzeD1(snapshotPath, workPath, options) {
  const prepared = prepareWork(snapshotPath, workPath, options);
  const snap = new DatabaseSync(snapshotPath, { readOnly: true });
  const work = new DatabaseSync(workPath, { readOnly: true });
  try {
    const tables = [];
    for (const [name, decision] of prepared.decisions) {
      const table = prepared.schema.get(name);
      tables.push({
        name,
        decision,
        sourceRows: safeCount(snap, `SELECT count(*) AS n FROM ${q(name)}`),
        rows: decision.migrate ? prepared.rowCounts[name] : 0,
        bytes: decision.migrate ? tableBytes(work, table) : tableBytes(snap, table),
      });
    }
    const appMeta = [];
    try {
      for (const row of snap
        .prepare("SELECT key, length(value) AS bytes FROM app_meta ORDER BY key")
        .all()) {
        const known = APP_META_KEYS[row.key];
        appMeta.push({
          key: row.key,
          migrate: known ? known.migrate : true,
          reason: known
            ? known.reason
            : "Bilinmeyen anahtar: güvenli taraf olarak taşınıyor, kontrol edin.",
          flagged: !known,
          bytes: Number(row.bytes),
        });
      }
    } catch {
      // no app_meta table
    }
    const oversized = [];
    for (const name of prepared.migrated) {
      for (const row of oversizedRows(work, prepared.schema.get(name)))
        oversized.push({ table: name, ...row });
    }
    const runStatuses = ACTIVE_RUN_STATUSES.map((s) => `'${s}'`).join(", ");
    const warnings = {
      activeJobs: safeCount(
        snap,
        "SELECT count(*) AS n FROM jobs WHERE status IN ('queued', 'running')",
      ),
      activeRuns: safeCount(
        snap,
        `SELECT count(*) AS n FROM agent_runs WHERE status IN (${runStatuses})`,
      ),
      pendingSchedules: safeCount(
        snap,
        "SELECT count(*) AS n FROM schedules WHERE status IN ('pending', 'publishing')",
      ),
      cloudOrders: safeCount(
        snap,
        "SELECT count(*) AS n FROM schedules WHERE status IN ('pending', 'publishing') " +
          "AND delivery = 'cloud' AND cloud_synced_at IS NOT NULL",
      ),
      legacyVaultRows:
        safeCount(snap, "SELECT count(*) AS n FROM social_account_tokens WHERE key_version = 1") +
        safeCount(snap, "SELECT count(*) AS n FROM ai_keys WHERE key_version = 1") +
        safeCount(
          snap,
          "SELECT count(*) AS n FROM publishing_settings WHERE cloud_token_key_version = 1",
        ),
      encryptedRows: Object.keys(ENCRYPTED_COLUMNS).reduce(
        (sum, t) => sum + safeCount(work, `SELECT count(*) AS n FROM ${q(t)}`),
        0,
      ),
      localUsers: options.includeUsers ? 0 : safeCount(snap, "SELECT count(*) AS n FROM users"),
      oversized,
      adjustments: prepared.adjustments,
      flaggedTables: tables.filter((t) => t.decision.flagged).map((t) => t.name),
      flaggedKeys: appMeta.filter((k) => k.flagged).map((k) => k.key),
    };
    return { prepared, tables, appMeta, warnings, migrations: migrationNames(snap) };
  } finally {
    snap.close();
    work.close();
  }
}

/** Summary of an R2 index without hashing (stat only). */
export function analyzeR2(index, blobsDir, options) {
  const groups = new Map();
  const problems = [];
  let multipart = 0;
  let customMeta = 0;
  for (const o of index) {
    const g = keyGroup(o.key);
    const entry = groups.get(g) ?? {
      count: 0,
      bytes: 0,
      migrate: !(options.skipThumbnails && isThumbnailKey(o.key)),
    };
    entry.count++;
    entry.bytes += o.size;
    groups.set(g, entry);
    if (o.parts) multipart++;
    if (Object.keys(o.customMetadata ?? {}).length) customMeta++;
    const problem = checkObjectFiles(o, blobsDir);
    if (problem) problems.push({ key: o.key, problem });
  }
  return {
    groups,
    problems,
    multipart,
    customMeta,
    count: index.length,
    bytes: index.reduce((s, o) => s + o.size, 0),
  };
}

function printD1Analysis(a, log, options) {
  log("");
  log(
    `D1 veritabanı — göç seviyesi: ${a.migrations.length} göç, son: ${a.migrations.at(-1) ?? "(yok)"}`,
  );
  const rows = a.tables
    .slice()
    .sort(
      (x, y) =>
        Number(y.decision.migrate) - Number(x.decision.migrate) || x.name.localeCompare(y.name),
    )
    .map((t) => [
      t.name,
      formatCount(t.sourceRows),
      t.decision.migrate ? formatCount(t.rows) : "—",
      formatBytes(t.bytes),
      t.decision.migrate ? (t.decision.where ? "süzülerek taşınır" : "taşınır") : "taşınmaz",
      `${t.decision.flagged ? "[!] " : ""}${t.decision.reason ?? ""}`,
    ]);
  log(
    textTable(["Tablo", "Kaynak", "Taşınacak", "Boyut", "Karar", "Not"], rows, [
      "l",
      "r",
      "r",
      "r",
    ]),
  );
  const migrated = a.tables.filter((t) => t.decision.migrate);
  log(
    `Toplam: ${migrated.length} tablo, ${formatCount(migrated.reduce((s, t) => s + t.rows, 0))} satır, ` +
      `≈ ${formatBytes(migrated.reduce((s, t) => s + t.bytes, 0))} veri taşınacak.`,
  );
  if (a.appMeta.length) {
    log("");
    log("app_meta anahtarları:");
    log(
      textTable(
        ["Anahtar", "Karar", "Neden"],
        a.appMeta.map((k) => [
          k.key,
          k.migrate ? "taşınır" : "taşınmaz",
          `${k.flagged ? "[!] " : ""}${k.reason}`,
        ]),
      ),
    );
  }
  const w = a.warnings;
  const lines = [];
  if (w.activeJobs) {
    lines.push(
      `${w.activeJobs} iş kuyrukta / çalışıyor: bunlar TAŞINMAZ. Taşımadan önce bitmelerini bekleyin` +
        (options.allowActiveWork
          ? " (--allow-active-work verildi)."
          : " (export bunlar varken durur)."),
    );
  }
  if (w.activeRuns) {
    lines.push(
      `${w.activeRuns} sohbet turu bekliyor / çalışıyor: bulutta takılı kalır (konuşma başına tek etkin tur). ` +
        "Önce bitmesini bekleyin ya da iptal edin.",
    );
  }
  if (w.pendingSchedules) {
    lines.push(
      `${w.pendingSchedules} bekleyen zamanlama var; ${w.cloudOrders} tanesi bulut yayıncıda sipariş olarak duruyor. ` +
        "Kimlikleri aynen taşınır; bulut API'ye bağlanan worker aynı siparişleri izlemeye devam eder.",
    );
  }
  if (w.encryptedRows) {
    lines.push(
      `${w.encryptedRows} şifreli satır (sosyal hesap token'ları, AI anahtarları, bulut yayıncı token'ı) olduğu gibi ` +
        "taşınır: bulutta AYNI TOKEN_ENCRYPTION_KEY gizlisi kurulmalı, yoksa hesaplar yeniden bağlanmalı.",
    );
  }
  if (w.legacyVaultRows) {
    lines.push(
      `${w.legacyVaultRows} kasa satırı eski anahtar sürümünde (key_version = 1, WORKER_TOKEN'dan türetilmiş): ` +
        "bulutta çözülemez. Önce Studio'yu Mac'te bir kez açın (Yayın durumu yeniden şifreler), sonra export.",
    );
  }
  if (w.localUsers) {
    lines.push(
      `${w.localUsers} yerel hesap var ve taşınmayacak (bulutta bootstrap ile sahip kurulur); ` +
        "taşımak için --include-users.",
    );
  }
  for (const o of w.oversized) {
    lines.push(
      `${o.table} (${o.key}) satırı ${formatBytes(o.bytes)}: D1 satır sınırını (${formatBytes(D1_MAX_ROW_BYTES)}) aşıyor, ` +
        "bulut D1 bunu kabul etmez.",
    );
  }
  for (const adj of w.adjustments) {
    const what = adj.action === "null" ? "bağlantı boşaltılacak (NULL)" : "satır taşınmayacak";
    const why =
      adj.cause === "yetim"
        ? "işaret ettiği kayıt kaynakta da yok (yetim)"
        : `işaret ettiği ${adj.parent} kaydı taşınmıyor`;
    lines.push(`${adj.table}.${adj.column}: ${formatCount(adj.rows)} satırda ${what}; ${why}.`);
  }
  if (w.flaggedTables.length)
    lines.push(`İşaretli (bilinmeyen) tablolar taşınıyor: ${w.flaggedTables.join(", ")}.`);
  if (w.flaggedKeys.length)
    lines.push(
      `İşaretli (bilinmeyen) app_meta anahtarları taşınıyor: ${w.flaggedKeys.join(", ")}.`,
    );
  if (lines.length) {
    log("");
    log("Uyarılar:");
    for (const l of lines) log(`  • ${l}`);
  }
}

function printR2Analysis(r, log, bucket) {
  log("");
  log(`R2 deposu (${bucket}) — ${formatCount(r.count)} nesne, ${formatBytes(r.bytes)}:`);
  log(
    textTable(
      ["Grup", "Nesne", "Boyut", "Karar"],
      [...r.groups].map(([g, e]) => [
        g,
        formatCount(e.count),
        formatBytes(e.bytes),
        e.migrate ? "taşınır" : "taşınmaz (--skip-thumbnails)",
      ]),
      ["l", "r", "r"],
    ),
  );
  if (r.multipart)
    log(`  • ${r.multipart} nesne çok parçalı yüklenmiş; tek dosya olarak yüklenecek.`);
  if (r.customMeta) {
    log(
      `  • ${r.customMeta} nesnede özel meta veri var (assetId, brandId…). wrangler yolu bunu taşıyamaz ` +
        "(kod okumuyor, zararsız); S3 yolu (R2 API anahtarı) taşır.",
    );
  }
  for (const p of r.problems.slice(0, 10))
    log(`  • Sorunlu nesne (taşınmayacak): ${p.key}: ${p.problem}`);
  if (r.problems.length > 10) log(`  • … ve ${r.problems.length - 10} sorunlu nesne daha.`);
}

function printDurableObject(stateDir, log) {
  const doDir = join(stateDir, "do");
  log("");
  log(
    `Durable Object (Hub): ${formatBytes(folderBytes(doDir))} yerel durum TAŞINMAZ. Hub yalnızca geçici durum tutar ` +
      "(worker'ın son görülme zamanı, Claude giriş durumu, kiralama alarmı); işler ve sohbet akış olayları " +
      "(conversation_events) D1'de ve taşınır. Bulutta Hub ilk istekte boş başlar, worker bağlanınca dolar.",
  );
}

function sourceHeader(source, log) {
  log(`Kaynak: ${source.stateDir} (salt okunur)`);
  if (studioLooksOpen(source)) {
    log(
      "UYARI: Studio açık görünüyor (host.lock var). Tutarlı bir taşıma için Studio'yu kapatın ve " +
        "taşıma bitene kadar açmayın. (Kilit eski bir çökmeden de kalmış olabilir.)",
    );
  }
}

/** `plan`: reads the source and prints the summary. Writes nothing (a temporary copy is removed). */
export async function planCommand(options, ctx) {
  const log = ctx.log;
  const { bucket } = await targetNames(options);
  const source = resolveSource(options.source);
  log("PLAN — hiçbir şey yazılmaz, hedefe dokunulmaz.");
  sourceHeader(source, log);
  const tmp = mkdtempSync(join(tmpdir(), "studio-plan-"));
  try {
    const d1File = findD1File(source.stateDir, options.d1File);
    log(`D1 dosyası: ${d1File} (${formatBytes(fileBytesWithWal(d1File))}, WAL dahil)`);
    snapshotSqlite(d1File, join(tmp, "d1.sqlite"));
    const d1 = analyzeD1(join(tmp, "d1.sqlite"), join(tmp, "work.sqlite"), options);
    printD1Analysis(d1, log, options);
    const r2 = findR2(source.stateDir, bucket, options.r2IndexFile);
    let r2Summary = null;
    if (r2) {
      snapshotSqlite(r2.indexFile, join(tmp, "r2.sqlite"));
      r2Summary = analyzeR2(readR2Index(join(tmp, "r2.sqlite")), r2.blobsDir, options);
      printR2Analysis(r2Summary, log, bucket);
    } else {
      log("");
      log("R2: yerel depoda nesne yok.");
    }
    printDurableObject(source.stateDir, log);
    log("");
    log("Sıradaki adım: export (SQL dosyalarını ve yükleme listesini üretir; hedefe dokunmaz).");
    return { d1, r2: r2Summary };
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

function paths(out) {
  return {
    snapshot: join(out, "snapshot", "d1.sqlite"),
    work: join(out, "snapshot", "work.sqlite"),
    r2Index: join(out, "snapshot", "r2-index.sqlite"),
    d1Dir: join(out, "d1"),
    d1Files: join(out, "d1", "files"),
    d1Manifest: join(out, "d1", "manifest.json"),
    d1Progress: join(out, "d1", "progress.json"),
    r2Manifest: join(out, "r2", "manifest.json"),
    r2Progress: join(out, "r2", "progress.json"),
    assembled: join(out, "r2", "assembled"),
    reset: join(out, "reset", "reset.sql"),
  };
}

/** `export`: snapshot → SQL files + R2 manifest + manual apply scripts. Never touches the target. */
export async function exportCommand(options, ctx) {
  const log = ctx.log;
  const { database, bucket } = await targetNames(options);
  const source = resolveSource(options.source);
  const p = paths(options.out);
  log(`EXPORT — çıktı: ${options.out} (hedefe dokunulmaz).`);
  sourceHeader(source, log);
  mkdirSync(dirname(p.snapshot), { recursive: true });

  log("1/4 D1 anlık görüntüsü alınıyor (VACUUM INTO, salt okunur)…");
  const d1File = findD1File(source.stateDir, options.d1File);
  const snap = snapshotSqlite(d1File, p.snapshot);
  log(
    `    ${p.snapshot} (${snap.method === "vacuum-into" ? "VACUUM INTO" : "dosya kopyası üzerinden"})`,
  );
  const d1 = analyzeD1(p.snapshot, p.work, options);
  printD1Analysis(d1, log, options);
  const w = d1.warnings;
  if ((w.activeJobs || w.activeRuns) && !options.allowActiveWork) {
    throw new MigrationError(
      "Kuyrukta / çalışan iş ya da sohbet turu var. Bitmelerini bekleyip Studio'yu kapatın ve export'u yeniden " +
        "çalıştırın; yine de devam etmek için --allow-active-work (bu işler taşınmaz).",
    );
  }
  if (w.oversized.length) {
    throw new MigrationError(
      "D1 satır sınırını aşan satırlar var (yukarıda); bulut D1 bunları kabul etmez.",
    );
  }
  const orphanDrops = w.adjustments.filter((a) => a.cause === "yetim" && a.action === "drop");
  if (orphanDrops.length && !options.fixOrphans) {
    throw new MigrationError(
      "Kaynakta yetim satırlar var (işaret ettikleri zorunlu kayıt yok); bunlar taşınamaz. " +
        "Satırları bırakarak devam etmek için --fix-orphans.",
    );
  }

  log("");
  log("2/4 SQL dosyaları yazılıyor…");
  const sql = writeSqlFiles(p.work, d1.prepared, p.d1Files, options);
  const work = new DatabaseSync(p.work, { readOnly: true });
  const tables = {};
  try {
    for (const name of sql.order) {
      const t = tableDigests(work, d1.prepared.schema.get(name));
      tables[name] = { rows: t.rows.size, digest: t.digest };
    }
  } finally {
    work.close();
  }
  const appMetaKeys = d1.appMeta.filter((k) => k.migrate).map((k) => k.key);
  const d1Manifest = {
    version: 1,
    createdAt: new Date().toISOString(),
    database,
    migrations: d1.migrations,
    order: sql.order,
    deferred: sql.deferred,
    statementBytes: sql.statementBytes,
    chunkBytes: sql.chunkBytes,
    files: sql.files,
    tables,
    appMetaKeys,
    skipped: Object.fromEntries(
      d1.tables
        .filter((t) => !t.decision.migrate)
        .map((t) => [t.name, { rows: t.sourceRows, reason: t.decision.reason }]),
    ),
    filtered: d1.prepared.filtered,
    adjustments: d1.prepared.adjustments,
  };
  writeJson(p.d1Manifest, d1Manifest);
  rmSync(p.d1Progress, { force: true });
  const totalBytes = sql.files.reduce((s, f) => s + f.bytes, 0);
  log(
    `    ${sql.files.length} dosya (${formatBytes(totalBytes)}), ${formatCount(sql.references)} sonradan yazılan ` +
      `bağlantı; ifade sınırı ${formatCount(sql.statementBytes)} bayt, dosya sınırı ${formatCount(sql.chunkBytes)} bayt.`,
  );

  log("");
  log("3/4 R2 yükleme listesi hazırlanıyor (her nesnenin baytları okunup özetleniyor)…");
  const r2 = findR2(source.stateDir, bucket, options.r2IndexFile);
  let r2Manifest = {
    version: 1,
    bucket,
    blobsDir: null,
    objects: [],
    problems: [],
    skippedThumbnails: 0,
  };
  if (r2) {
    snapshotSqlite(r2.indexFile, p.r2Index);
    const built = buildR2Manifest(readR2Index(p.r2Index), r2.blobsDir, options);
    r2Manifest = {
      version: 1,
      createdAt: new Date().toISOString(),
      bucket,
      blobsDir: r2.blobsDir,
      objects: built.objects,
      problems: built.problems,
      skippedThumbnails: built.skippedThumbnails,
      totalBytes: built.objects.reduce((s, o) => s + o.size, 0),
      digest: objectSetDigest(built.objects),
    };
    log(`    ${formatCount(built.objects.length)} nesne, ${formatBytes(r2Manifest.totalBytes)}.`);
    if (built.skippedThumbnails)
      log(`    ${built.skippedThumbnails} küçük resim atlandı (--skip-thumbnails).`);
    for (const pr of built.problems)
      log(`    Sorunlu nesne taşınmayacak: ${pr.key}: ${pr.problem}`);
  } else {
    log("    Yerel R2 deposu yok ya da boş.");
  }
  writeJson(p.r2Manifest, r2Manifest);
  rmSync(p.r2Progress, { force: true });

  log("");
  log("4/4 Elle çalıştırma betikleri yazılıyor…");
  const target = makeTarget(options, ctx, { database, bucket });
  writeScripts(options.out, d1Manifest, r2Manifest, target, p);
  log(`    ${join(options.out, "apply-d1.sh")}, ${join(options.out, "apply-r2.sh")}`);
  log("");
  log("Hazır. Sıradaki adımlar:");
  log(
    "  1. Bulutta göçleri uygulayın: npx wrangler d1 migrations apply DB --remote -c wrangler.cloud.jsonc",
  );
  log("  2. Kuru deneme: migrate:cloud apply   (ne yapılacağını yazar)");
  log("  3. Gerçek taşıma: migrate:cloud apply --apply   (ya da betikleri elle çalıştırın)");
  log("  4. Doğrulama: migrate:cloud verify --apply");
  return { d1Manifest, r2Manifest };
}

function writeScripts(out, d1Manifest, r2Manifest, target, p) {
  const header = [
    "#!/bin/sh",
    "# Studio bulut taşıması — elle çalıştırma betiği (migrate:cloud export üretti).",
    "# apps/api klasöründe çalıştırın. Tekrar çalıştırılabilir. Önce hedefin göç seviyesini kontrol edin:",
    `#   ${target.commandLine(target.d1QueryArgs("SELECT name FROM d1_migrations ORDER BY id"))}`,
    "set -eu",
  ];
  const d1Lines = d1Manifest.files.map((f) =>
    target.commandLine(target.d1FileArgs(join(p.d1Files, f.name))),
  );
  writeFileSync(join(out, "apply-d1.sh"), `${[...header, ...d1Lines].join("\n")}\n`, {
    mode: 0o755,
  });
  const r2Lines = r2Manifest.objects.map((o) =>
    o.multipart
      ? `# ${shellQuote(o.key)}: çok parçalı; "migrate:cloud apply --apply --only r2" ile yükleyin`
      : target.commandLine(
          target.r2PutArgs(
            o.key,
            join(r2Manifest.blobsDir, o.blobs[0]),
            wranglerMetadataFlags(o.httpMetadata),
          ),
        ),
  );
  writeFileSync(
    join(out, "apply-r2.sh"),
    `${[...header.slice(0, 3), "set -eu", ...r2Lines].join("\n")}\n`,
    {
      mode: 0o755,
    },
  );
}

export function makeTarget(options, ctx, names) {
  return new WranglerTarget({
    exec: ctx.exec,
    apiDir: API_DIR,
    config: options.config,
    database: names.database,
    bucket: names.bucket,
    rehearseDir: options.rehearseDir,
  });
}

function loadManifests(options) {
  const p = paths(options.out);
  if (!existsSync(p.d1Manifest) || !existsSync(p.r2Manifest)) {
    throw new MigrationError(`Taşıma çıktısı yok: ${options.out}. Önce "export" çalıştırın.`);
  }
  return { p, d1: readJson(p.d1Manifest), r2: readJson(p.r2Manifest) };
}

function manifestId(path) {
  return sha256(readFileSync(path));
}

function s3For(options, ctx, bucket) {
  if (options.r2Mode === "wrangler" || options.rehearseDir) return null;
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

/** Wrangler against a local rehearsal folder cannot write in parallel (one Miniflare store). */
function r2Concurrency(options, s3) {
  return options.rehearseDir && !s3 ? 1 : options.concurrency;
}

/** The command line and the last line wrangler printed, short enough for one log line. */
function shortError(error) {
  const lines = error.message.trim().split("\n");
  return lines.length > 1 ? `${lines.at(-1)} (${lines[0].slice(0, 80)}…)` : lines[0];
}

const MIGRATIONS_SQL = "SELECT name FROM d1_migrations ORDER BY id";

async function checkTargetMigrations(target, manifest, log) {
  let rows;
  try {
    rows = await target.d1Query(MIGRATIONS_SQL);
  } catch (error) {
    throw new MigrationError(
      `Hedefin göç seviyesi okunamadı (${error.message.split("\n")[0]}). Önce göçleri uygulayın: ` +
        "npx wrangler d1 migrations apply DB --remote -c wrangler.cloud.jsonc",
    );
  }
  const remote = rows.map((r) => r.name);
  const local = manifest.migrations;
  const same = remote.length === local.length && remote.every((n, i) => n === local[i]);
  if (!same) {
    const missing = local.filter((n) => !remote.includes(n));
    const extra = remote.filter((n) => !local.includes(n));
    throw new MigrationError(
      "Göç seviyesi uyuşmuyor; taşıma durdu (hiçbir veri yazılmadı).\n" +
        `  Kaynak: ${local.length} göç (son ${local.at(-1) ?? "-"}), hedef: ${remote.length} göç (son ${remote.at(-1) ?? "-"}).\n` +
        (missing.length ? `  Hedefte eksik: ${missing.join(", ")}\n` : "") +
        (extra.length ? `  Yalnızca hedefte: ${extra.join(", ")}\n` : "") +
        "  Mac'teki Studio ile buluttaki kodu aynı sürüme getirip göçleri uygulayın, sonra export'u yenileyin.",
    );
  }
  log(`    Göç seviyesi aynı: ${local.length} göç (son ${local.at(-1)}).`);
}

/**
 * Row counts of the target's tables, one result row per query: D1 refuses long compound SELECTs
 * ("too many terms in compound SELECT"), so scalar subqueries, at most 40 columns each.
 */
async function targetCounts(target, tables) {
  const names = tables.filter((t) => t !== "tenants");
  const counts = [];
  for (let i = 0; i < names.length; i += 40) {
    const batch = names.slice(i, i + 40);
    const sql = `SELECT ${batch.map((t, j) => `(SELECT count(*) FROM ${q(t)}) AS c${j}`).join(", ")}`;
    const [row] = await target.d1Query(sql);
    for (const [j, t] of batch.entries()) counts.push({ t, n: Number(row?.[`c${j}`] ?? 0) });
  }
  return counts;
}

/** `apply`: dry by default (prints the steps); with --apply runs them against the target. */
export async function applyCommand(options, ctx) {
  const log = ctx.log;
  const { database, bucket } = await targetNames(options);
  const { p, d1, r2 } = loadManifests(options);
  const target = makeTarget(options, ctx, { database, bucket });
  const dry = !options.apply;
  log(
    dry
      ? "APPLY (kuru çalıştırma) — hiçbir komut çalıştırılmayacak; gerçek taşıma için --apply ekleyin."
      : `APPLY — hedef: ${target.where}`,
  );
  const result = { d1Files: 0, d1Skipped: 0, r2Uploaded: 0, r2Skipped: 0, r2Failed: [] };

  if (options.only !== "r2") {
    log("");
    log("D1 1/3 Hedefin göç seviyesi kaynakla aynı mı? (salt okuma)");
    log(`    ${target.commandLine(target.d1QueryArgs(MIGRATIONS_SQL))}`);
    if (!dry) await checkTargetMigrations(target, d1, log);

    const id = manifestId(p.d1Manifest);
    const progress = readJson(p.d1Progress, { manifest: id, done: [] });
    const done = new Set(progress.manifest === id ? progress.done : []);
    log("D1 2/3 Hedef boş mu? (salt okuma; yarıda kalmış bir taşımaya devam ediliyorsa atlanır)");
    if (done.size === 0) {
      log(
        `    ${target.commandLine(target.d1QueryArgs("SELECT (SELECT count(*) FROM <tablo>) AS c0, …"))}`,
      );
      if (!dry) {
        const counts = (await targetCounts(target, d1.order)).filter((r) => r.n > 0);
        if (counts.length && !options.allowNonemptyTarget) {
          throw new MigrationError(
            `Hedefte zaten veri var (${counts.map((r) => `${r.t}: ${r.n}`).join(", ")}). Aynı kimlikli satırlar ` +
              "üzerine yazılır, diğerleri kalır. Bilerek devam etmek için --allow-nonempty-target; hedefi " +
              "boşaltmak için reset.",
          );
        }
        if (counts.length) log("    Hedefte veri var; --allow-nonempty-target ile devam ediliyor.");
      }
    } else {
      log(`    Devam: ${done.size}/${d1.files.length} dosya daha önce uygulanmış.`);
    }
    log(`D1 3/3 ${d1.files.length} SQL dosyası sırayla uygulanacak:`);
    for (const f of d1.files) {
      const file = join(p.d1Files, f.name);
      const what = `${f.name} [${f.phase === "references" ? "bağlantılar" : Object.keys(f.tables).join(", ")}] ${formatBytes(f.bytes)}`;
      if (done.has(f.name)) {
        log(`    atlandı (uygulanmış): ${what}`);
        result.d1Skipped++;
        continue;
      }
      if (sha256(readFileSync(file)) !== f.sha256) {
        throw new MigrationError(`${file} değişmiş (özet uyuşmuyor); export'u yeniden çalıştırın.`);
      }
      if (dry) {
        log(`    ${target.commandLine(target.d1FileArgs(file))}`);
        continue;
      }
      log(`    uygulanıyor: ${what}`);
      try {
        await target.d1File(file);
      } catch (error) {
        throw new MigrationError(
          `${error.message}\nTaşıma ${f.name} dosyasında durdu. Sorunu giderip aynı komutu yeniden çalıştırın: ` +
            "uygulanmış dosyalar atlanır, dosyalar tekrar çalıştırılabilir.",
        );
      }
      done.add(f.name);
      writeJson(p.d1Progress, { manifest: id, done: [...done] });
      result.d1Files++;
    }
  }

  if (options.only !== "d1") {
    log("");
    const s3 = s3For(options, ctx, bucket);
    const objects = r2.objects;
    log(
      `R2: ${formatCount(objects.length)} nesne (${formatBytes(r2.totalBytes ?? 0)}) → ${bucket}, yöntem: ` +
        (s3 ? "S3 API (R2 API anahtarı)" : `wrangler r2 object put (${target.where})`),
    );
    if (!s3) {
      const lost = objects.filter(hasCustomMetadata).length;
      if (lost)
        log(`    Not: ${lost} nesnenin özel meta verisi wrangler ile taşınamaz (kod okumuyor).`);
    }
    const id = manifestId(p.r2Manifest);
    const progressFile = readJson(p.r2Progress, { manifest: id, done: {} });
    const done = progressFile.manifest === id ? progressFile.done : {};
    const pending = objects.filter((o) => done[o.key]?.sha256 !== o.sha256);
    result.r2Skipped = objects.length - pending.length;
    if (result.r2Skipped)
      log(`    ${result.r2Skipped} nesne daha önce yüklenmiş (ilerleme dosyası), atlanıyor.`);
    if (dry) {
      for (const o of pending.slice(0, 5)) {
        log(
          `    ${target.commandLine(target.r2PutArgs(o.key, `<blob ${o.blobs[0]}>`, wranglerMetadataFlags(o.httpMetadata)))}`,
        );
      }
      if (pending.length > 5) log(`    … ve ${pending.length - 5} nesne daha.`);
    } else {
      let since = 0;
      const save = () => writeJson(p.r2Progress, { manifest: id, done });
      await pool(pending, r2Concurrency(options, s3), async (o) => {
        try {
          const file = uploadFile(o, r2.blobsDir, p.assembled);
          const bytes = readFileSync(file);
          if (bytes.length !== o.size || md5(bytes) !== o.md5) {
            throw new MigrationError("yerel dosya export'tan sonra değişmiş");
          }
          if (s3) {
            const head = await s3.head(o.key);
            if (!(head && head.size === o.size && head.etag === o.md5)) {
              await s3.put(o.key, bytes, {
                headers: s3MetadataHeaders(o.httpMetadata, o.customMetadata),
                sha256: o.sha256,
                md5: o.md5,
              });
              result.r2Uploaded++;
            } else {
              result.r2Skipped++;
            }
          } else {
            await target.r2Put(o.key, file, wranglerMetadataFlags(o.httpMetadata));
            result.r2Uploaded++;
          }
          done[o.key] = { sha256: o.sha256, size: o.size };
          if (++since % 20 === 0) {
            save();
            log(`    ${Object.keys(done).length}/${objects.length} nesne yüklendi`);
          }
        } catch (error) {
          result.r2Failed.push({ key: o.key, error: shortError(error) });
        }
      });
      save();
      log(
        `    Yüklenen: ${result.r2Uploaded}, atlanan: ${result.r2Skipped}, hata: ${result.r2Failed.length}.`,
      );
      for (const f of result.r2Failed.slice(0, 10)) log(`    HATA ${f.key}: ${f.error}`);
      if (result.r2Failed.length) {
        throw new MigrationError(
          `${result.r2Failed.length} nesne yüklenemedi. Aynı komutu yeniden çalıştırın: yüklenmiş nesneler atlanır.`,
        );
      }
    }
  }
  log("");
  log(
    dry
      ? "Kuru çalıştırma bitti. Gerçek taşıma: apply --apply"
      : "Taşıma bitti. Şimdi: verify --apply",
  );
  return result;
}

/** `verify`: compares the exported data with the target (read-only queries). */
export async function verifyCommand(options, ctx) {
  const log = ctx.log;
  const { database, bucket } = await targetNames(options);
  const { p, d1, r2 } = loadManifests(options);
  const target = makeTarget(options, ctx, { database, bucket });
  const s3 = options.only === "d1" ? null : s3For(options, ctx, bucket);
  log(`VERIFY — kaynak: export anındaki anlık görüntü (${p.work}); hedef: ${target.where}.`);
  if (!options.apply) {
    log("Hedefi okumak için --apply gerekir (yalnızca okuma sorguları çalışır). Yapılacaklar:");
    log(`  • D1: ${d1.order.length} tablo, her biri için satır sayısı ve sıralı satır özetleri:`);
    log(
      `    ${target.commandLine(target.d1QueryArgs("SELECT … FROM <tablo> ORDER BY <anahtar> LIMIT … OFFSET …"))}`,
    );
    log(
      `  • R2: ${r2.objects.length} nesne; ` +
        (s3
          ? "S3 listeleme + HEAD (boyut, MD5, içerik türü, meta veri)."
          : "her nesne wrangler ile indirilip SHA-256 özetlenir."),
    );
    return { ok: null };
  }
  const out = { ok: true, d1: [], r2: null };
  if (options.only !== "r2") {
    log("");
    log("D1 karşılaştırılıyor…");
    out.d1 = await verifyD1(p.work, d1.order, target, log);
    log(
      textTable(
        ["Tablo", "Kaynak", "Hedef", "Özet", "Fark"],
        out.d1.map((r) => [
          r.table,
          formatCount(r.localRows),
          formatCount(r.remoteRows),
          r.ok ? "aynı" : "FARKLI",
          describeD1Difference(r),
        ]),
        ["l", "r", "r"],
      ),
    );
    if (out.d1.some((r) => !r.ok)) out.ok = false;
  }
  if (options.only !== "d1") {
    log("");
    log("R2 karşılaştırılıyor…");
    out.r2 = await verifyR2(r2, { s3, target, log, concurrency: r2Concurrency(options, s3) });
    log(
      textTable(
        ["", "Nesne", "Bayt", "Özet"],
        [
          [
            "Kaynak",
            formatCount(out.r2.localCount),
            formatBytes(out.r2.localBytes),
            out.r2.localDigest.slice(0, 16),
          ],
          [
            "Hedef (eşleşen)",
            formatCount(out.r2.remoteCount),
            formatBytes(out.r2.remoteBytes),
            out.r2.remoteDigest.slice(0, 16),
          ],
        ],
        ["l", "r", "r"],
      ),
    );
    for (const pr of out.r2.problems.slice(0, 20)) log(`  FARK ${pr.key}: ${pr.problem}`);
    if (out.r2.problems.length > 20) log(`  … ve ${out.r2.problems.length - 20} fark daha.`);
    if (out.r2.extra?.length)
      log(`  Bilgi: ${out.r2.extra.length} nesne yalnızca hedefte (taşımadan değil).`);
    if (!out.r2.ok) out.ok = false;
  }
  log("");
  log(
    out.ok
      ? "SONUÇ: kaynak ile hedef aynı."
      : "SONUÇ: farklar var (yukarıda). apply --apply'ı yeniden çalıştırıp tekrar doğrulayın.",
  );
  return out;
}

/** `reset`: empties what the migration wrote on the target. Needs --apply AND --yes-delete-remote-data. */
export async function resetCommand(options, ctx) {
  const log = ctx.log;
  const { database, bucket } = await targetNames(options);
  const { p, d1, r2 } = loadManifests(options);
  const target = makeTarget(options, ctx, { database, bucket });
  const s3 = options.only === "d1" ? null : s3For(options, ctx, bucket);
  const statements = [];
  // Cycle breakers first (the same nullable columns apply sets last), so deleting a parent never
  // runs an ON DELETE SET NULL into a CHECK (e.g. approved_version_id without approved_hash).
  for (const [name, cols] of Object.entries(d1.deferred ?? {})) {
    statements.push(`UPDATE ${q(name)} SET ${cols.map((c) => `${q(c)} = NULL`).join(", ")};`);
  }
  for (const name of [...d1.order].reverse()) {
    if (name === "tenants") continue; // the default tenant row belongs to the migrations
    if (name === "app_meta") {
      if (d1.appMetaKeys.length) {
        statements.push(
          `DELETE FROM "app_meta" WHERE "key" IN (${d1.appMetaKeys.map((k) => `'${k.replaceAll("'", "''")}'`).join(", ")});`,
        );
      }
      continue;
    }
    statements.push(`DELETE FROM ${q(name)};`);
  }
  mkdirSync(dirname(p.reset), { recursive: true });
  writeFileSync(p.reset, `${statements.join("\n")}\n`);
  log(`RESET — hedef: ${target.where}. Kaynak hiç değişmez.`);
  log(
    `  D1: ${d1.order.length - 1} tablo boşaltılır (tenants hariç; app_meta'da yalnızca taşınan anahtarlar): ${p.reset}`,
  );
  log(
    `  R2: taşıma listesindeki ${r2.objects.length} nesne silinir (listede olmayanlara dokunulmaz).`,
  );
  log(
    "  Uyarı: bulutta bu arada oluşmuş veriler de (aynı tablolarda) silinir; geri alınamaz (D1 Time Travel hariç).",
  );
  if (!options.apply || !options.yesDeleteRemoteData) {
    log("");
    log("Hiçbir şey silinmedi. Gerçekten silmek için: reset --apply --yes-delete-remote-data");
    return { deleted: false };
  }
  if (options.only !== "r2") {
    log(`  ${target.commandLine(target.d1FileArgs(p.reset))}`);
    await target.d1File(p.reset);
    rmSync(p.d1Progress, { force: true });
  }
  if (options.only !== "d1") {
    const failed = [];
    await pool(r2.objects, r2Concurrency(options, s3), async (o) => {
      try {
        if (s3) await s3.delete(o.key);
        else await target.r2Delete(o.key);
      } catch (error) {
        failed.push(`${o.key}: ${shortError(error)}`);
      }
    });
    rmSync(p.r2Progress, { force: true });
    if (failed.length)
      throw new MigrationError(
        `${failed.length} nesne silinemedi:\n${failed.slice(0, 10).join("\n")}`,
      );
  }
  log("Hedef boşaltıldı.");
  return { deleted: true };
}
