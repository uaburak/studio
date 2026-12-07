#!/usr/bin/env node
// Relinks a reset Studio (brands restored with scripts/import-brand.mjs) to the cloud API it used to
// mirror to, WITHOUT disturbing the cloud's live publishing plan. Studio must be closed: the D1
// database (miniflare's SQLite) and, with --yedek-zip, the vault key files are written directly.
//
//   node scripts/relink-cloud-schedules.mjs --bulut <bulut.sql|bulut.sqlite> [--data <klasör>]
//        [--yedek-zip <Studio-yedek.zip> [--aynayi-ac]] [--dry-run]
//   node scripts/relink-cloud-schedules.mjs --geri-al <yedek klasörü> [--data <klasör>]
//
// Why: the import cancels every pending schedule (so the new install publishes nothing twice) and
// marks the social accounts `needs_reauth`. Mirroring that state to the cloud would cancel the
// cloud's schedules for good ("iptal kesindir", lib/mirror/cloud-apply.ts decideSchedule) and
// sign the cloud's accounts out (social_accounts go by `updated_at`), so the cloud would stop
// publishing. This script makes the Mac's copy equal to the cloud's, so the first mirror round
// changes nothing there.
//
// What it does (the cloud snapshot, `wrangler d1 export --remote`, is only read):
//   A. Always — schedules and posts:
//      - a schedule the cloud holds `pending` that the import cancelled here (listed in
//        <data>/backups/ice-aktarma/*/rapor.json, never touched in the app since: no
//        `schedule.*` audit entry after the import) gets the cloud's row back, column for column
//        (status, rev, rev_at, rev_source, delivery, publisher, cloud_synced_at …);
//      - its post goes back from `approved` to the cloud's status (`scheduled`);
//      - it stops when a row differs in anything else (post, version, approval, account, time):
//        that is a real divergence a person must look at.
//   B. With --yedek-zip — the vault key and the accounts (needed before mirroring: the cloud's
//      TOKEN_ENCRYPTION_KEY is the OLD install's vault key, and the Mac pushes its own tokens and
//      account states to the cloud):
//      - checks that every token row of the cloud opens with the backup's vault key;
//      - puts that key back as this install's vault key (a plain 0600 `vault-key` file, its
//        sealed entry removed from host-secrets.json: the app seals it again at the next start);
//      - copies the cloud's token rows here (byte for byte) and makes the accounts' status and
//        `updated_at` equal to the cloud's; a reconnect message left by a failed statistics read
//        (engagement_sync `auth`) is cleared.
//      Values sealed here with the new key (e.g. an AI key typed in today) cannot be read after
//      this: they are listed under elleYapilacaklar, to be entered again.
//   C. With --aynayi-ac (needs B) — mirroring on: the old install's sealed mirror token (from the
//      backup's database) is checked against the cloud's live mirror tokens (SHA-256) and saved,
//      as PUT /api/publishing/mirror does for a new cloud (cursors and marks reset). Before the
//      commit a preview of the first push (the rules of lib/mirror/cloud-apply.ts) must show no
//      cancel, no schedule change and no account change in the cloud; otherwise nothing is kept.
//
// Before writing: a consistent copy of the D1 file and host-secrets.json goes to
// <data>/backups/relink-bulut/<zaman>/; --geri-al <that folder> puts them back (Studio closed).
// --dry-run does everything on a temporary copy of the database and touches no file.
// The JSON report goes to stdout (and rapor.json in the backup folder); no secret value is ever
// printed or written anywhere but the vault-key file.
//
// Exit codes: 0 done (dry-run: would be done), 2 refused / stopped before anything was written,
// 3 written but the verification found problems, 1 failed (rolled back).
//
// Needs Node >= 24 (node:sqlite), /usr/bin/unzip (with --yedek-zip) and no packages.

import { execFileSync } from "node:child_process";
import { createHash, randomBytes, webcrypto } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";

// node:sqlite still prints an ExperimentalWarning on load; keep the output clean.
const printWarning = process.listeners("warning");
process.removeAllListeners("warning");
process.on("warning", (w) => {
  if (w.name !== "ExperimentalWarning") for (const l of printWarning) l(w);
});
const { DatabaseSync, backup } = await import("node:sqlite");

const SCRIPT = "scripts/relink-cloud-schedules.mjs";
const MAX_AGE_HOURS = 24;
const WARN_AGE_HOURS = 1;

// --- small helpers -------------------------------------------------------------------------------

function log(message) {
  process.stderr.write(`${message}\n`);
}

/** A refusal: nothing was written. */
class Stop extends Error {}

function readJson(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

function stamp(now) {
  return now.toISOString().replace(/[:.]/g, "-");
}

function trTime(ms) {
  return typeof ms === "number"
    ? new Date(ms).toLocaleString("tr-TR", { timeZone: "Europe/Istanbul" })
    : null;
}

function same(a, b) {
  if (a === undefined) a = null;
  if (b === undefined) b = null;
  if (a instanceof Uint8Array && b instanceof Uint8Array) {
    return a.length === b.length && a.every((v, i) => v === b[i]);
  }
  return a === b;
}

function sqliteFiles(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((n) => n.endsWith(".sqlite") && n !== "metadata.sqlite")
    .map((n) => join(dir, n));
}

function sqliteSet(file) {
  return ["", "-wal", "-shm"].map((s) => `${file}${s}`).filter((p) => existsSync(p));
}

function writeSecretFile(file, value) {
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, value, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, file);
}

/** UUID v7 (the app's `newId`): ms timestamp, then random bits. */
function newId(now = Date.now()) {
  const b = randomBytes(16);
  const ts = BigInt(now);
  for (let i = 0; i < 6; i++) b[i] = Number((ts >> BigInt(8 * (5 - i))) & 0xffn);
  b[6] = (b[6] & 0x0f) | 0x70;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = b.toString("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

function columnsOf(db, table) {
  return db
    .prepare("select name from pragma_table_info(?)")
    .all(table)
    .map((r) => r.name);
}

// --- arguments -----------------------------------------------------------------------------------

const USAGE = `Kullanım:
  node ${SCRIPT} --bulut <bulut.sql|bulut.sqlite> [--data <klasör>]
       [--yedek-zip <Studio-yedek.zip> [--aynayi-ac]] [--dry-run]
  node ${SCRIPT} --geri-al <yedek klasörü> [--data <klasör>]

  --bulut <dosya>      buluttaki D1'in salt-okunur kopyası:
                         cd apps/api && npx wrangler d1 export DB --remote -c wrangler.cloud.jsonc --output <dosya>.sql
  --data <klasör>      Studio veri klasörü (varsayılan ~/Library/Application Support/Studio)
  --yedek-zip <zip>    eski kurulumun Studio yedeği (secrets.json + veritabanı): kasa anahtarını
                       bulutunkiyle aynı yapar, hesap token'larını buluttan geri koyar
  --aynayi-ac          (--yedek-zip ile) eski ayna belirteciyle buluta aynalamayı açar
  --dry-run            veritabanının geçici kopyasında dener; hiçbir dosyaya yazılmaz
  --geri-al <klasör>   bir çalıştırmayı geri alır (<veri>/backups/relink-bulut/<zaman>)
  --eski-kopya-tamam   ${MAX_AGE_HOURS} saatten eski bulut kopyasına izin ver

Studio KAPALIYKEN çalıştırın (--dry-run açıkken de çalışır).
Çıkış: 0 tamam, 2 reddedildi (hiçbir şey yazılmadı), 3 yazıldı ama doğrulamada sorun, 1 hata.`;

function parseArgs(argv) {
  const opt = { dryRun: false, mirror: false, oldSnapshotOk: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const value = () => {
      const v = argv[++i];
      if (v === undefined || v.startsWith("--"))
        throw new Error(`${a} bir değer ister.\n\n${USAGE}`);
      return v;
    };
    if (a === "--bulut") opt.cloud = value();
    else if (a === "--data") opt.data = value();
    else if (a === "--yedek-zip") opt.zip = value();
    else if (a === "--aynayi-ac") opt.mirror = true;
    else if (a === "--dry-run") opt.dryRun = true;
    else if (a === "--geri-al") opt.undo = value();
    else if (a === "--eski-kopya-tamam") opt.oldSnapshotOk = true;
    else if (a === "-h" || a === "--help") opt.help = true;
    else throw new Error(`Bilinmeyen seçenek: ${a}\n\n${USAGE}`);
  }
  if (opt.help) return opt;
  if (opt.undo) {
    if (opt.cloud || opt.zip || opt.mirror || opt.dryRun) throw new Error(USAGE);
    return opt;
  }
  if (!opt.cloud) throw new Error(`--bulut gerekli.\n\n${USAGE}`);
  if (opt.mirror && !opt.zip) {
    throw new Error(
      `--aynayi-ac, --yedek-zip ister (kasa anahtarı bulutunkiyle aynı olmadan ayna hesapları bozar).\n\n${USAGE}`,
    );
  }
  return opt;
}

// --- the target (as scripts/import-brand.mjs) ----------------------------------------------------

function locateTarget(dataOption) {
  const dataDir = resolve(
    dataOption ?? join(homedir(), "Library", "Application Support", "Studio"),
  );
  const d1Dir = join(dataDir, "api", "state", "v3", "d1", "miniflare-D1DatabaseObject");
  const d1 = sqliteFiles(d1Dir);
  if (d1.length !== 1) {
    throw new Stop(`D1 veritabanı bulunamadı ya da birden fazla (${d1.length}): ${d1Dir}`);
  }
  return { dataDir, d1: d1[0], hostSecrets: join(dataDir, "host-secrets.json") };
}

function processAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}

/** Why Studio looks open on this folder (empty: closed). */
function studioOpen(target) {
  const reasons = [];
  const lockFile = join(target.dataDir, "host.lock");
  if (existsSync(lockFile)) {
    try {
      const lock = readJson(lockFile);
      if (typeof lock.pid === "number" && processAlive(lock.pid)) {
        reasons.push(`host.lock canlı bir sürecin (işlem ${lock.pid})`);
      }
    } catch {
      reasons.push("host.lock okunamadı (yazılıyor olabilir)");
    }
  }
  try {
    const out = execFileSync("/usr/sbin/lsof", ["-t", "--", ...sqliteSet(target.d1)], {
      encoding: "utf8",
      timeout: 15_000,
      stdio: ["ignore", "pipe", "ignore"],
    });
    const pids = out.split(/\s+/).filter((p) => p && Number(p) !== process.pid);
    if (pids.length) reasons.push(`D1 dosyası açık: işlem ${[...new Set(pids)].join(", ")}`);
  } catch (error) {
    const pids = String(error.stdout ?? "")
      .split(/\s+/)
      .filter((p) => p && Number(p) !== process.pid);
    if (pids.length) reasons.push(`D1 dosyası açık: işlem ${[...new Set(pids)].join(", ")}`);
  }
  return reasons;
}

/** A consistent single-file copy of a SQLite database (online backup API). */
async function snapshotSqlite(source, target) {
  const live = new DatabaseSync(source, { readOnly: true });
  try {
    await backup(live, target);
  } finally {
    live.close();
  }
}

// --- the cloud snapshot --------------------------------------------------------------------------

function loadCloud(file, tmp, opt, summary) {
  const path = resolve(file);
  if (!existsSync(path)) throw new Stop(`Bulut kopyası yok: ${path}`);
  const ageHours = (Date.now() - statSync(path).mtimeMs) / 3_600_000;
  summary.bulutKopyasi = {
    dosya: path,
    alinma: new Date(statSync(path).mtimeMs).toISOString(),
    yasDakika: Math.round(ageHours * 60),
  };
  if (ageHours > MAX_AGE_HOURS && !opt.oldSnapshotOk) {
    throw new Stop(
      `Bulut kopyası ${Math.round(ageHours)} saatlik; yenisini alın (wrangler d1 export) ya da --eski-kopya-tamam.`,
    );
  }
  if (ageHours > WARN_AGE_HOURS) {
    summary.uyarilar.push(
      `Bulut kopyası ${Math.round(ageHours * 60)} dakikalık: o zamandan beri bulutta olan değişiklikleri (yayın, iptal) ayna ilk turda getirir.`,
    );
  }
  let db;
  if (path.endsWith(".sql")) {
    const dbPath = join(tmp, "bulut.sqlite");
    // The dump lists tables alphabetically: rows arrive before the tables they point to.
    db = new DatabaseSync(dbPath, { enableForeignKeyConstraints: false });
    db.exec(readFileSync(path, "utf8"));
  } else {
    db = new DatabaseSync(path, { readOnly: true });
  }
  for (const table of ["schedules", "contents", "social_accounts", "mirror_tokens"]) {
    if (!db.prepare("select 1 from sqlite_master where type='table' and name=?").get(table)) {
      throw new Stop(
        `Bulut kopyasında ${table} tablosu yok; bu bir Studio D1 dışa aktarımı değil.`,
      );
    }
  }
  return db;
}

// --- vault (src/lib/token-vault.ts, v2) ----------------------------------------------------------

const enc = new TextEncoder();

async function vaultKeyOf(secret) {
  const base = await webcrypto.subtle.importKey("raw", enc.encode(secret), "HKDF", false, [
    "deriveKey",
  ]);
  return webcrypto.subtle.deriveKey(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: enc.encode("studio-token-vault-v2"),
      info: enc.encode("social-account-tokens"),
    },
    base,
    { name: "AES-GCM", length: 256 },
    false,
    ["decrypt"],
  );
}

/** The plaintext, or null when the sealed value does not open with this key. Never printed. */
async function openSealed(key, aad, sealed) {
  if (!sealed?.ciphertext || !sealed.iv || (sealed.keyVersion ?? 1) < 2) return null;
  try {
    const out = await webcrypto.subtle.decrypt(
      { name: "AES-GCM", iv: Buffer.from(sealed.iv, "base64"), additionalData: enc.encode(aad) },
      key,
      Buffer.from(sealed.ciphertext, "base64"),
    );
    return new TextDecoder().decode(out);
  } catch {
    return null;
  }
}

function unzipEntry(zip, entry, out) {
  const bytes = execFileSync("/usr/bin/unzip", ["-p", zip, entry], {
    maxBuffer: 512 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (out) writeFileSync(out, bytes, { mode: 0o600 });
  return bytes;
}

/** The backup's secrets (vault key only kept) and its database, opened read-only. */
function loadBackup(zipFile, tmp) {
  const zip = resolve(zipFile);
  if (!existsSync(zip)) throw new Stop(`Yedek zip yok: ${zip}`);
  let secrets;
  try {
    secrets = JSON.parse(unzipEntry(zip, "Studio-yedek/secrets.json").toString("utf8"));
  } catch {
    throw new Stop("Yedekte Studio-yedek/secrets.json okunamadı.");
  }
  const vaultKey = typeof secrets.vaultKey === "string" ? secrets.vaultKey.trim() : "";
  if (vaultKey.length < 32) throw new Stop("Yedekteki kasa anahtarı eksik ya da kısa.");
  const entries = execFileSync("/usr/bin/unzip", ["-Z1", zip], {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  })
    .split("\n")
    .filter((n) =>
      /^Studio-yedek\/state\/d1\/miniflare-D1DatabaseObject\/[0-9a-f]{64}\.sqlite(-wal)?$/.test(n),
    );
  const main = entries.find((n) => n.endsWith(".sqlite"));
  let db = null;
  if (main) {
    const dir = mkdtempSync(join(tmp, "eski-d1-"));
    const file = join(dir, basename(main));
    unzipEntry(zip, main, file);
    if (entries.includes(`${main}-wal`)) unzipEntry(zip, `${main}-wal`, `${file}-wal`);
    db = new DatabaseSync(file);
  }
  return { zip, vaultKey, db };
}

// --- the first push, previewed (lib/mirror/outbox.ts + cloud-apply.ts) ---------------------------

/** cloud-apply.ts `newerRevision`. */
function newerRevision(a, b) {
  const ar = a.rev ?? 0;
  const br = b.rev ?? 0;
  if (ar !== br) return ar > br;
  return (a.rev_at ?? 0) > (b.rev_at ?? 0);
}

/** cloud-apply.ts `decideSchedule`, reduced to what it would write (null: nothing). */
function decideSchedule(cloud, mac) {
  if (cloud.status === "publishing" || cloud.status === "published" || cloud.publish_lease) {
    return null;
  }
  if (cloud.status === "cancelled") return null;
  const macNewer = newerRevision(mac, cloud);
  if (cloud.status === "failed") {
    if (mac.status === "published") return { status: "published" };
    if (mac.status === "pending" && macNewer) return { status: "pending (yeniden)" };
    return null;
  }
  if (mac.status === "cancelled") return { status: "cancelled" };
  if (["published", "failed", "publishing"].includes(mac.status)) return { status: mac.status };
  const set = {};
  if (mac.version_id !== cloud.version_id || mac.content_hash !== cloud.content_hash) {
    set.version_id = mac.version_id;
  }
  if ((mac.details_rev ?? 0) !== cloud.details_rev) set.details_rev = mac.details_rev ?? 0;
  if (macNewer) {
    if (mac.scheduled_at !== cloud.scheduled_at) set.scheduled_at = mac.scheduled_at;
    set.rev = mac.rev;
  }
  return Object.keys(set).length ? set : null;
}

const PREVIEW_COLUMNS = {
  brands: ["name", "slug", "default_language", "status", "tenant_id", "created_at"],
  social_accounts: ["brand_id", "platform", "handle", "external_id", "status", "created_at"],
  social_account_tokens: [
    "ciphertext",
    "iv",
    "scopes",
    "expires_at",
    "health",
    "checked_at",
    "key_version",
    "created_at",
  ],
  contents: [
    "brand_id",
    "type",
    "title",
    "brief",
    "status",
    "target_platforms",
    "caption",
    "current_version_id",
    "approved_version_id",
    "approved_hash",
    "approved_at",
    "created_at",
    "deleted_at",
    "source_kind",
    "publish_details",
  ],
};

function differing(local, cloud, columns) {
  return columns.filter((c) => !same(local[c], cloud[c]));
}

/**
 * What the first mirror round (cursor and marks empty) would write in the cloud, by the cloud's
 * own rules. Schedules, posts and accounts are exact; brands are by row.
 */
function previewFirstPush(local, cloud) {
  const out = {
    zamanlamaIptal: [],
    zamanlamaDegisir: [],
    zamanlamaYeni: [],
    icerikDurumDegisir: [],
    icerikDegisir: [],
    hesapDegisir: [],
    tokenDegisir: [],
    yeniMarka: [],
    markaDegisir: [],
    kullaniciYeniVeyaDegisir: [],
    paylasimYeniVeyaDegisir: [],
    silinecek: 0,
  };
  const cloudRow = (table, key, id) =>
    cloud.prepare(`select * from ${table} where ${key} = ?`).get(id) ?? null;

  for (const u of local.prepare("select * from users where role in ('client', 'member')").all()) {
    const c = cloudRow("users", "id", u.id);
    const diff = c ? differing(u, c, ["email", "name", "role", "disabled_at", "username"]) : [];
    if (!c || (diff.length && u.updated_at > c.updated_at)) {
      out.kullaniciYeniVeyaDegisir.push({ id: u.id, eposta: u.email, diff: c ? diff : ["(yok)"] });
    }
  }
  for (const s of local.prepare("select * from client_shares").all()) {
    const c = cloudRow("client_shares", "content_id", s.content_id);
    const decision = [
      "state",
      "decided_at",
      "decided_by",
      "decision_source",
      "decision_note",
      "decided_by_label",
    ];
    const takeDecision =
      !c || (s.shared_at ?? 0) > (c.shared_at ?? 0) || (s.decided_at ?? 0) > (c.decided_at ?? 0);
    const columns = ["version_id", "content_hash", "mode", "title", "message", "hidden"];
    const diff = c
      ? differing(s, c, takeDecision ? [...columns, ...decision] : columns)
      : ["(yok)"];
    if (diff.length) out.paylasimYeniVeyaDegisir.push({ icerik: s.content_id, diff });
  }

  for (const b of local.prepare("select * from brands").all()) {
    const c = cloudRow("brands", "id", b.id);
    if (!c) out.yeniMarka.push({ id: b.id, ad: b.name, durum: b.status });
    else if (differing(b, c, PREVIEW_COLUMNS.brands).length) out.markaDegisir.push(b.id);
  }
  for (const a of local.prepare("select * from social_accounts").all()) {
    const c = cloudRow("social_accounts", "id", a.id);
    if (!c) {
      out.hesapDegisir.push({ id: a.id, hesap: a.handle, bulut: "yok", mac: a.status });
      continue;
    }
    const diff = differing(a, c, PREVIEW_COLUMNS.social_accounts);
    if (diff.length && a.updated_at > c.updated_at) {
      out.hesapDegisir.push({ id: a.id, hesap: a.handle, bulut: c.status, mac: a.status, diff });
    }
  }
  for (const t of local.prepare("select * from social_account_tokens").all()) {
    const c = cloudRow("social_account_tokens", "social_account_id", t.social_account_id);
    const diff = c ? differing(t, c, PREVIEW_COLUMNS.social_account_tokens) : ["(yok)"];
    if (diff.length && (!c || t.updated_at > c.updated_at)) {
      out.tokenDegisir.push({ hesap: t.social_account_id, diff });
    }
  }
  const pushed = local
    .prepare(
      "select * from contents c where exists (select 1 from client_shares s where s.content_id = c.id) " +
        "or exists (select 1 from schedules s where s.content_id = c.id)",
    )
    .all();
  for (const p of pushed) {
    const c = cloudRow("contents", "id", p.id);
    if (!c) {
      out.icerikDegisir.push({ id: p.id, neden: "bulutta yok (eklenir)" });
      continue;
    }
    const keepsStatus = ["publishing", "published"].includes(c.status) && p.status !== "published";
    if (!keepsStatus && p.status !== c.status) {
      out.icerikDurumDegisir.push({ id: p.id, baslik: p.title, bulut: c.status, mac: p.status });
    }
    const diff = differing(p, c, PREVIEW_COLUMNS.contents).filter((x) => x !== "status");
    if (diff.length) out.icerikDegisir.push({ id: p.id, diff });
  }
  for (const s of local
    .prepare(
      "select s.* from schedules s where s.content_id in (select id from contents c where " +
        "exists (select 1 from client_shares x where x.content_id = c.id) or exists (select 1 from schedules y where y.content_id = c.id))",
    )
    .all()) {
    const c = cloudRow("schedules", "id", s.id);
    if (!c) {
      out.zamanlamaYeni.push({ id: s.id, durum: s.status, zamanTR: trTime(s.scheduled_at) });
      continue;
    }
    const set = decideSchedule(c, s);
    if (!set) continue;
    const row = { id: s.id, zamanTR: trTime(c.scheduled_at), bulut: c.status, yazilacak: set };
    if (set.status === "cancelled") out.zamanlamaIptal.push(row);
    else out.zamanlamaDegisir.push(row);
  }
  out.silinecek = local
    .prepare("select count(*) n from mirror_marks where table_name <> '__hash'")
    .get().n;
  return out;
}

function previewBlocks(p) {
  const blocks = [];
  if (p.zamanlamaIptal.length)
    blocks.push(`${p.zamanlamaIptal.length} zamanlama bulutta İPTAL olur`);
  if (p.zamanlamaDegisir.length)
    blocks.push(`${p.zamanlamaDegisir.length} zamanlama bulutta değişir`);
  if (p.hesapDegisir.length) blocks.push(`${p.hesapDegisir.length} sosyal hesap bulutta değişir`);
  if (p.tokenDegisir.length) blocks.push(`${p.tokenDegisir.length} hesap token'ı bulutta değişir`);
  if (p.icerikDurumDegisir.length) {
    blocks.push(`${p.icerikDurumDegisir.length} içeriğin durumu bulutta değişir`);
  }
  if (p.icerikDegisir.length) blocks.push(`${p.icerikDegisir.length} içerik bulutta değişir`);
  if (p.silinecek) blocks.push(`${p.silinecek} ayna işareti var (bulutta silme gönderebilir)`);
  return blocks;
}

// --- the plan ------------------------------------------------------------------------------------

/** Schedules the brand imports cancelled (their reports), with the import's time. */
function importedCancels(dataDir) {
  const dir = join(dataDir, "backups", "ice-aktarma");
  const out = new Map();
  if (!existsSync(dir)) return out;
  for (const name of readdirSync(dir)) {
    const file = join(dir, name, "rapor.json");
    if (!existsSync(file) || existsSync(join(dir, name, "geri-alindi.json"))) continue;
    try {
      const report = readJson(file);
      const at = Date.parse(readJson(join(dir, name, "bilgi.json")).tarih);
      for (const s of report.kararlar?.zamanlamalar?.iptal ?? []) out.set(s.id, { at, from: name });
    } catch {
      // not an import report
    }
  }
  return out;
}

const IDENTITY = [
  "content_id",
  "brand_id",
  "platform",
  "social_account_id",
  "version_id",
  "content_hash",
  "created_at",
];

function planSchedules(local, cloud, cancels, summary) {
  const columns = columnsOf(local, "schedules").filter((c) =>
    columnsOf(cloud, "schedules").includes(c),
  );
  const z = {
    bulutta: {},
    geriAlinan: [],
    zatenAyni: 0,
    dokunulmayan: [],
    yalnizMacte: [],
  };
  summary.zamanlamalar = z;
  const writes = [];
  const contentIds = new Set();
  const auditAfter = local.prepare(
    "select action, at from audit_log where entity_type = 'schedule' and entity_id = ? and at > ? order by at",
  );
  for (const c of cloud.prepare("select * from schedules order by scheduled_at").all()) {
    z.bulutta[c.status] = (z.bulutta[c.status] ?? 0) + 1;
    const l = local.prepare("select * from schedules where id = ?").get(c.id);
    if (!l) {
      if (c.status === "pending") {
        throw new Stop(
          `Bulutta bekleyen zamanlama ${c.id} (${trTime(c.scheduled_at)}) bu Mac'te yok; içe aktarma eksik.`,
        );
      }
      continue;
    }
    const diff = IDENTITY.filter((k) => !same(l[k], c[k]));
    if (diff.length) {
      throw new Stop(
        `Zamanlama ${c.id}: Mac ile bulut farklı (${diff.join(", ")}); elle bakılmalı, betik dokunmaz.`,
      );
    }
    const allSame = columns.every((k) => same(l[k], c[k]));
    if (allSame) {
      z.zatenAyni++;
      continue;
    }
    if (c.status !== "pending") {
      // Published / failed / cancelled in the cloud: the mirror's pull brings the cloud's outcome.
      z.dokunulmayan.push({
        id: c.id,
        bulut: c.status,
        mac: l.status,
        neden: "bulutta bitmiş; ayna sonucu getirir",
      });
      continue;
    }
    const cancel = cancels.get(c.id);
    if (l.status === "pending") {
      z.dokunulmayan.push({
        id: c.id,
        bulut: c.status,
        mac: l.status,
        neden: newerRevision(l, c)
          ? "Mac'te taşınmış (yeni revizyon); ayna bunu buluta götürür"
          : "ikisi de bekliyor; ayna küçük farkı kendisi eşitler",
      });
      continue;
    }
    if (l.status !== "cancelled" || !cancel) {
      throw new Stop(
        `Zamanlama ${c.id} bulutta bekliyor ama Mac'te "${l.status}" ve içe aktarma iptallerinden değil; elle bakılmalı.`,
      );
    }
    const touched = auditAfter.all(c.id, cancel.at);
    if (touched.length) {
      z.dokunulmayan.push({
        id: c.id,
        bulut: c.status,
        mac: l.status,
        neden: `içe aktarmadan sonra uygulamada değişmiş (${touched.map((t) => t.action).join(", ")}): bilerek iptal edilmiş olabilir. AYNA AÇILIRSA BULUTTA DA İPTAL OLUR.`,
      });
      continue;
    }
    if (!((l.rev ?? 0) > (c.rev ?? 0) && l.rev_source === "mac")) {
      throw new Stop(
        `Zamanlama ${c.id}: iptal revizyonu beklenen gibi değil (Mac rev ${l.rev}, bulut rev ${c.rev}); elle bakılmalı.`,
      );
    }
    const set = {};
    for (const k of columns) if (!same(l[k], c[k])) set[k] = c[k];
    writes.push({ id: c.id, set });
    contentIds.add(c.content_id);
    z.geriAlinan.push({
      id: c.id,
      zamanTR: trTime(c.scheduled_at),
      platform: c.platform,
      degisenAlanlar: Object.keys(set),
    });
  }
  for (const l of local
    .prepare(
      "select id, status, scheduled_at, publisher from schedules where status in ('pending','publishing')",
    )
    .all()) {
    if (cloud.prepare("select 1 from schedules where id = ?").get(l.id)) continue;
    z.yalnizMacte.push({ id: l.id, durum: l.status, zamanTR: trTime(l.scheduled_at) });
    summary.uyarilar.push(
      `Zamanlama ${l.id} yalnız bu Mac'te bekliyor: ayna açıksa bulut, kapalıysa bu Mac yayınlar.`,
    );
  }
  return { writes, contentIds };
}

const CONTENT_SAME = [
  "brand_id",
  "type",
  "current_version_id",
  "approved_version_id",
  "approved_hash",
  "approved_at",
  "caption",
  "publish_details",
  "deleted_at",
];

function planContents(local, cloud, contentIds, summary) {
  const writes = [];
  const out = { durumuDuzelen: [], zatenAyni: 0 };
  summary.icerikler = out;
  for (const id of contentIds) {
    const l = local.prepare("select * from contents where id = ?").get(id);
    const c = cloud.prepare("select * from contents where id = ?").get(id);
    if (!l || !c) throw new Stop(`İçerik ${id} ${l ? "bulutta" : "Mac'te"} yok.`);
    const diff = CONTENT_SAME.filter((k) => !same(l[k], c[k]));
    if (diff.length) {
      throw new Stop(
        `İçerik ${id} (${l.title}): Mac ile bulut farklı (${diff.join(", ")}); onay ya da sürüm değişmiş, elle bakılmalı.`,
      );
    }
    if (l.status === c.status) {
      out.zatenAyni++;
      continue;
    }
    if (!(l.status === "approved" && c.status === "scheduled")) {
      throw new Stop(
        `İçerik ${id}: Mac'te "${l.status}", bulutta "${c.status}"; beklenmeyen durum.`,
      );
    }
    writes.push({ id, set: { status: c.status, updated_at: c.updated_at } });
    out.durumuDuzelen.push({ id, baslik: l.title, once: l.status, sonra: c.status });
  }
  return writes;
}

async function planVault(local, cloud, backupData, target, summary) {
  const key = await vaultKeyOf(backupData.vaultKey);
  const kasa = {
    yedek: backupData.zip,
    bulutTokenlariYedekAnahtariylaAciliyor: true,
    yapilacak: "",
    okunamazOlacak: [],
  };
  summary.kasa = kasa;
  const tokens = cloud.prepare("select * from social_account_tokens").all();
  for (const t of tokens) {
    const ok =
      (await openSealed(key, `social_account_token:${t.social_account_id}`, {
        ciphertext: t.ciphertext,
        iv: t.iv,
        keyVersion: t.key_version,
      })) !== null;
    if (!ok) {
      kasa.bulutTokenlariYedekAnahtariylaAciliyor = false;
      throw new Stop(
        `Buluttaki ${t.social_account_id} token'ı yedeğin kasa anahtarıyla açılmıyor: bulutun anahtarı bu değil. Betik durdu.`,
      );
    }
  }
  // Values sealed here that the backup's key cannot open: unreadable after the swap.
  for (const r of local
    .prepare("select provider, ciphertext, iv, key_version from ai_keys")
    .all()) {
    const ok = await openSealed(key, `studio_setting:ai_key:${r.provider}`, {
      ciphertext: r.ciphertext,
      iv: r.iv,
      keyVersion: r.key_version,
    });
    if (ok === null) kasa.okunamazOlacak.push(`AI anahtarı: ${r.provider}`);
  }
  const ps = local.prepare("select * from publishing_settings where id = 'main'").get();
  if (ps?.cloud_token_ciphertext)
    kasa.okunamazOlacak.push("bulut yayıncı belirteci (Ayarlar → Yayın)");
  if (ps?.mirror_token_ciphertext) kasa.okunamazOlacak.push("ayna belirteci (yeniden kaydedilir)");
  const flows = local
    .prepare(
      "select count(*) n from oauth_flows where secret_ciphertext is not null or token_ciphertext is not null",
    )
    .get().n;
  if (flows) kasa.okunamazOlacak.push(`${flows} yarım OAuth akışı (yeniden başlatılır)`);
  const localTokens = local.prepare("select social_account_id from social_account_tokens").all();
  for (const t of localTokens) {
    if (!tokens.some((c) => c.social_account_id === t.social_account_id)) {
      kasa.okunamazOlacak.push(`hesap token'ı ${t.social_account_id} (buluttan karşılığı yok)`);
    }
  }
  // host-secrets.json: the sealed vault key goes, a plain one (the backup's) comes.
  let sealed = {};
  if (existsSync(target.hostSecrets)) {
    try {
      sealed = readJson(target.hostSecrets);
    } catch {
      throw new Stop("host-secrets.json okunamadı.");
    }
  }
  if (!sealed["worker-token"] && !existsSync(join(target.dataDir, "worker-token"))) {
    throw new Stop("host-secrets.json'da worker-token yok; Studio bu klasörde bir kez açılmalı.");
  }
  kasa.yapilacak =
    "host-secrets.json'dan mühürlü vault-key çıkarılır, yedeğin anahtarı 0600 'vault-key' dosyasına yazılır; Studio açılışta onu Anahtar Zinciri ile yeniden mühürler.";

  // Accounts: the cloud's state and token rows.
  const accountWrites = [];
  const tokenWrites = [];
  const hesaplar = [];
  for (const c of cloud.prepare("select * from social_accounts").all()) {
    const l = local.prepare("select * from social_accounts where id = ?").get(c.id);
    if (!l) continue;
    const diff = ["brand_id", "platform", "external_id"].filter((k) => !same(l[k], c[k]));
    if (diff.length) throw new Stop(`Hesap ${c.id}: Mac ile bulut farklı (${diff.join(", ")}).`);
    const set = {};
    for (const k of ["status", "handle", "updated_at"]) if (!same(l[k], c[k])) set[k] = c[k];
    if (Object.keys(set).length) accountWrites.push({ id: c.id, set });
    const token = tokens.find((t) => t.social_account_id === c.id);
    if (token) tokenWrites.push(token);
    hesaplar.push({
      id: c.id,
      hesap: c.handle,
      platform: c.platform,
      once: l.status,
      sonra: c.status,
      token: token ? "buluttan kopyalanır" : "bulutta yok",
    });
  }
  summary.hesaplar = hesaplar;
  return { accountWrites, tokenWrites };
}

async function planMirror(local, cloud, backupData, summary) {
  const ayna = {};
  summary.ayna = ayna;
  if (!backupData.db) throw new Stop("Yedekte eski veritabanı yok; ayna belirteci alınamadı.");
  const old = backupData.db.prepare("select * from publishing_settings where id = 'main'").get();
  if (!old?.mirror_url || !old.mirror_token_ciphertext) {
    throw new Stop("Eski kurulumda aynalama ayarı yok.");
  }
  const url = String(old.mirror_url).replace(/\/+$/, "");
  const parsed = new URL(url);
  const allowed =
    parsed.protocol === "https:" ||
    (parsed.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(parsed.hostname));
  if (!allowed) throw new Stop(`Eski ayna adresi https değil: ${url}`);
  const key = await vaultKeyOf(backupData.vaultKey);
  const token = await openSealed(key, "studio_setting:mirror_token", {
    ciphertext: old.mirror_token_ciphertext,
    iv: old.mirror_token_iv,
    keyVersion: old.mirror_token_key_version,
  });
  if (token === null) throw new Stop("Eski ayna belirteci yedeğin anahtarıyla açılmadı.");
  const hash = createHash("sha256").update(token).digest("hex");
  const row = cloud
    .prepare("select id, name, revoked_at, last_seen_at from mirror_tokens where token_hash = ?")
    .get(hash);
  if (!row) throw new Stop("Eski ayna belirteci bulutta kayıtlı değil (bulut kopyasında yok).");
  if (row.revoked_at) throw new Stop(`Eski ayna belirteci bulutta iptal edilmiş (${row.id}).`);
  const ps = local.prepare("select * from publishing_settings where id = 'main'").get();
  if (ps?.cloud_url) {
    throw new Stop(
      "Ayrı bir bulut yayıncı kayıtlı; aynalama ile birlikte olamaz (Ayarlar → Yayın).",
    );
  }
  const busy = local
    .prepare("select count(*) n from schedules where status = 'publishing'")
    .get().n;
  if (busy) throw new Stop(`Bu Mac'te ${busy} yayın sürüyor; ayna açılamaz.`);
  Object.assign(ayna, {
    adres: url,
    buluttakiBelirtec: row.id,
    belirtecSonGorulme: row.last_seen_at ? new Date(row.last_seen_at).toISOString() : null,
    not: "Belirteç değeri yazdırılmaz; mühürlü hâli eski kurulumdan aynen alınır (kasa anahtarı aynı).",
  });
  return {
    url,
    ciphertext: old.mirror_token_ciphertext,
    iv: old.mirror_token_iv,
    keyVersion: old.mirror_token_key_version,
  };
}

// --- writing -------------------------------------------------------------------------------------

function update(db, table, keyColumn, id, set) {
  const cols = Object.keys(set);
  if (!cols.length) return;
  db.prepare(
    `update ${table} set ${cols.map((c) => `"${c}" = ?`).join(", ")} where "${keyColumn}" = ?`,
  ).run(...cols.map((c) => set[c] ?? null), id);
}

function applyPlan(db, plan, now) {
  for (const w of plan.schedules) update(db, "schedules", "id", w.id, w.set);
  for (const w of plan.contents) update(db, "contents", "id", w.id, w.set);
  if (plan.vault) {
    for (const w of plan.vault.accountWrites) update(db, "social_accounts", "id", w.id, w.set);
    const columns = columnsOf(db, "social_account_tokens");
    for (const t of plan.vault.tokenWrites) {
      db.prepare("delete from social_account_tokens where social_account_id = ?").run(
        t.social_account_id,
      );
      db.prepare(
        `insert into social_account_tokens (${columns.join(", ")}) values (${columns.map(() => "?").join(", ")})`,
      ).run(...columns.map((c) => t[c] ?? null));
      db.prepare(
        "update engagement_sync set status = 'ok', error = null, retry_at = null, updated_at = ? " +
          "where social_account_id = ? and status in ('auth', 'permission')",
      ).run(now, t.social_account_id);
    }
  }
  if (plan.mirror) {
    const m = plan.mirror;
    db.prepare(
      "insert into publishing_settings (id, updated_at) values ('main', ?) on conflict (id) do nothing",
    ).run(now);
    db.prepare(
      "update publishing_settings set mirror_url = ?, mirror_token_ciphertext = ?, mirror_token_iv = ?, " +
        "mirror_token_key_version = ?, mirror_push_cursor = null, mirror_pull_cursor = null, " +
        "mirror_last_at = null, mirror_last_ok = null, mirror_last_error = null, updated_at = ? where id = 'main'",
    ).run(m.url, m.ciphertext, m.iv, m.keyVersion, now);
    // Another cloud for this install: everything goes again (PUT /api/publishing/mirror).
    db.prepare("delete from mirror_marks").run();
    db.prepare(
      "insert into audit_log (id, at, actor_kind, actor_id, actor_label, action, brand_id, entity_type, entity_id, detail) " +
        "values (?, ?, 'local', null, ?, 'publishing.cloud_set', null, 'publishing', null, ?)",
    ).run(newId(now), now, SCRIPT, JSON.stringify({ url: m.url, mirror: true, via: SCRIPT }));
  }
}

function verifyPlan(db, plan) {
  const problems = [];
  const check = (table, keyColumn, id, set) => {
    const row = db.prepare(`select * from ${table} where "${keyColumn}" = ?`).get(id);
    for (const [k, v] of Object.entries(set)) {
      if (!same(row?.[k], v)) problems.push(`${table} ${id}.${k}`);
    }
  };
  for (const w of plan.schedules) check("schedules", "id", w.id, w.set);
  for (const w of plan.contents) check("contents", "id", w.id, w.set);
  if (plan.vault) {
    for (const w of plan.vault.accountWrites) check("social_accounts", "id", w.id, w.set);
    for (const t of plan.vault.tokenWrites) {
      check("social_account_tokens", "social_account_id", t.social_account_id, t);
    }
  }
  const integrity = db.prepare("pragma integrity_check").get().integrity_check;
  if (integrity !== "ok") problems.push(`integrity_check: ${integrity}`);
  for (const table of ["schedules", "contents", "social_account_tokens"]) {
    const bad = db.prepare(`pragma foreign_key_check(${table})`).all();
    if (bad.length) problems.push(`foreign_key_check ${table}: ${bad.length}`);
  }
  return problems;
}

function swapVaultKey(target, vaultKey) {
  const sealed = existsSync(target.hostSecrets) ? readJson(target.hostSecrets) : {};
  delete sealed["vault-key"];
  writeSecretFile(join(target.dataDir, "vault-key"), vaultKey);
  writeSecretFile(target.hostSecrets, `${JSON.stringify(sealed, null, 2)}\n`);
}

function vaultSwapped(target, vaultKey) {
  const sealed = existsSync(target.hostSecrets) ? readJson(target.hostSecrets) : {};
  let plain = null;
  try {
    plain = readFileSync(join(target.dataDir, "vault-key"), "utf8").trim();
  } catch {
    plain = null;
  }
  return !sealed["vault-key"] && plain === vaultKey;
}

// --- the run -------------------------------------------------------------------------------------

async function run(opt) {
  const t0 = Date.now();
  const target = locateTarget(opt.data);
  const summary = {
    kip: opt.dryRun ? "deneme (dry-run)" : "uygulama",
    basari: false,
    hedef: { veriKlasoru: target.dataDir, d1: basename(target.d1) },
    yedek: null,
    uyarilar: [],
    elleYapilacaklar: [],
  };
  if (!opt.dryRun) {
    const open = studioOpen(target);
    if (open.length) {
      throw Object.assign(
        new Stop(`Studio açık görünüyor; kapatıp tekrar deneyin. ${open.join("; ")}`),
        {
          summary,
        },
      );
    }
  }
  const tmp = mkdtempSync(join(tmpdir(), "studio-relink-"));
  let local;
  let committed = false;
  let backupDir = null;
  let backupData = null;
  try {
    const cloud = loadCloud(opt.cloud, tmp, opt, summary);
    const migrations = (db) =>
      db
        .prepare("select name from d1_migrations order by name")
        .all()
        .map((r) => r.name)
        .join(",");

    // Planned (and previewed) on a temporary copy first: a refusal leaves no trace.
    const copyFile = join(tmp, "yerel.sqlite");
    await snapshotSqlite(target.d1, copyFile);
    local = new DatabaseSync(copyFile);
    if (migrations(local) !== migrations(cloud)) {
      throw new Stop("Bulutun göç listesi bu Mac'inkiyle aynı değil; önce sürümleri eşitleyin.");
    }
    const cancels = importedCancels(target.dataDir);
    summary.iceAktarmaIptalleri = cancels.size;
    const sched = planSchedules(local, cloud, cancels, summary);
    const plan = {
      schedules: sched.writes,
      contents: planContents(local, cloud, sched.contentIds, summary),
      vault: null,
      mirror: null,
    };
    if (opt.zip) {
      backupData = loadBackup(opt.zip, tmp);
      plan.vault = await planVault(local, cloud, backupData, target, summary);
      for (const item of summary.kasa.okunamazOlacak) {
        summary.elleYapilacaklar.push(`Kasa anahtarı değişti: ${item} yeniden girilmeli.`);
      }
    }
    if (opt.mirror) plan.mirror = await planMirror(local, cloud, backupData, summary);

    /** Applies the plan in a transaction and previews the first push; the caller ends it. */
    const applyAndPreview = (db, now) => {
      db.exec("begin immediate");
      try {
        applyPlan(db, plan, now);
        return previewFirstPush(db, cloud);
      } catch (error) {
        db.exec("rollback");
        throw error;
      }
    };
    const preview = applyAndPreview(local, Date.now());
    local.exec("rollback");
    local.close();
    local = null;
    summary.ilkAynaTuruOnizleme = preview;
    const blocks = previewBlocks(preview);
    if (preview.yeniMarka.length) {
      summary.uyarilar.push(
        `Aynada buluta yeni gidecek marka(lar): ${preview.yeniMarka.map((b) => `${b.ad} (${b.durum})`).join(", ")}. İstenmiyorsa ayna açılmadan önce Studio'da silin.`,
      );
    }
    if (plan.mirror && blocks.length) {
      throw new Stop(
        `Ayna açılırsa bulutta değişiklik olur: ${blocks.join("; ")}. Hiçbir şey yazılmadı.`,
      );
    }
    if (!plan.mirror && blocks.length) {
      summary.uyarilar.push(
        `Bu hâliyle ayna AÇILMAMALI: ${blocks.join("; ")}.${opt.zip ? "" : " (Hesaplar için --yedek-zip gerekir.)"}`,
      );
    }
    if (opt.dryRun) {
      summary.basari = true;
      summary.not =
        "Deneme: geçici kopyada uygulandı ve geri alındı; veri klasörüne ve anahtar dosyalarına dokunulmadı.";
      return summary;
    }

    // The real database: backup, then the same plan in one transaction.
    backupDir = join(target.dataDir, "backups", "relink-bulut", stamp(new Date(t0)));
    mkdirSync(join(backupDir, "d1"), { recursive: true, mode: 0o700 });
    await snapshotSqlite(target.d1, join(backupDir, "d1", basename(target.d1)));
    if (existsSync(target.hostSecrets)) {
      copyFileSync(target.hostSecrets, join(backupDir, "host-secrets.json"));
      chmodSync(join(backupDir, "host-secrets.json"), 0o600);
    }
    writeFileSync(
      join(backupDir, "bilgi.json"),
      `${JSON.stringify(
        {
          olusturan: SCRIPT,
          tarih: new Date(t0).toISOString(),
          veriKlasoru: target.dataDir,
          d1: basename(target.d1),
          hostSecretsYedekli: existsSync(target.hostSecrets),
          vaultKeyDosyasiVardi: existsSync(join(target.dataDir, "vault-key")),
        },
        null,
        2,
      )}\n`,
    );
    summary.yedek = backupDir;
    local = new DatabaseSync(target.d1);
    const again = previewBlocks(applyAndPreview(local, Date.now()));
    if (again.join("|") !== blocks.join("|")) {
      local.exec("rollback");
      throw new Stop(
        "Veritabanı planlama sırasında değişti; Studio kapalı mı? Hiçbir şey yazılmadı.",
      );
    }

    // The vault key first (reversible from the backup), then the database.
    if (plan.vault) {
      try {
        swapVaultKey(target, backupData.vaultKey);
      } catch (error) {
        local.exec("rollback");
        if (existsSync(join(backupDir, "host-secrets.json"))) {
          copyFileSync(join(backupDir, "host-secrets.json"), target.hostSecrets);
        }
        rmSync(join(target.dataDir, "vault-key"), { force: true });
        throw error;
      }
    }
    local.exec("commit");
    committed = true;

    const problems = verifyPlan(local, plan);
    if (plan.vault && !vaultSwapped(target, backupData.vaultKey)) {
      problems.push("kasa anahtarı dosyaları beklenen durumda değil");
    }
    summary.dogrulama = { sorunlar: problems, tamam: problems.length === 0 };
    summary.basari = problems.length === 0;
    summary.geriAlma = `node ${SCRIPT} --geri-al "${backupDir}"`;
    summary.sureSn = Math.round((Date.now() - t0) / 100) / 10;
    if (plan.vault) {
      summary.elleYapilacaklar.push(
        "Studio'yu açınca macOS Anahtar Zinciri izni sorarsa “İzin Ver” (kasa anahtarı yeniden mühürlenir).",
      );
    }
    writeFileSync(join(backupDir, "rapor.json"), `${JSON.stringify(summary, null, 2)}\n`);
    return summary;
  } catch (error) {
    error.summary ??= summary;
    error.committed = committed;
    throw error;
  } finally {
    try {
      local?.close();
    } catch {
      // closed
    }
    try {
      backupData?.db?.close();
    } catch {
      // closed
    }
    rmSync(tmp, { recursive: true, force: true });
  }
}

// --- undo ----------------------------------------------------------------------------------------

function undo(opt) {
  const dir = resolve(opt.undo);
  const info = readJson(join(dir, "bilgi.json"));
  if (info.olusturan !== SCRIPT) throw new Stop("Bu bir relink yedeği değil.");
  if (existsSync(join(dir, "geri-alindi.json")))
    throw new Stop("Bu çalıştırma zaten geri alınmış.");
  const target = locateTarget(opt.data ?? info.veriKlasoru);
  if (basename(target.d1) !== info.d1) throw new Stop("Yedek bu veri klasörüne ait değil.");
  const open = studioOpen(target);
  if (open.length)
    throw new Stop(`Studio açık görünüyor; kapatıp tekrar deneyin. ${open.join("; ")}`);
  const aside = join(dir, `geri-al-oncesi-${stamp(new Date())}`);
  mkdirSync(join(aside, "d1"), { recursive: true, mode: 0o700 });
  for (const f of sqliteSet(target.d1)) copyFileSync(f, join(aside, "d1", basename(f)));
  if (existsSync(target.hostSecrets))
    copyFileSync(target.hostSecrets, join(aside, "host-secrets.json"));
  for (const suffix of ["", "-wal", "-shm"]) rmSync(`${target.d1}${suffix}`, { force: true });
  copyFileSync(join(dir, "d1", info.d1), target.d1);
  if (info.hostSecretsYedekli) {
    copyFileSync(join(dir, "host-secrets.json"), target.hostSecrets);
    chmodSync(target.hostSecrets, 0o600);
  }
  if (!info.vaultKeyDosyasiVardi) rmSync(join(target.dataDir, "vault-key"), { force: true });
  const db = new DatabaseSync(target.d1, { readOnly: true });
  const integrity = db.prepare("pragma integrity_check").get().integrity_check;
  const mirror = db.prepare("select mirror_url from publishing_settings where id = 'main'").get();
  db.close();
  const result = {
    kip: "geri alma",
    basari: integrity === "ok",
    yedek: dir,
    geriAlmaOncesiKopya: aside,
    d1Butunluk: integrity,
    aynaAcik: Boolean(mirror?.mirror_url),
    not: "Mac'teki veritabanı ve kasa anahtarı betikten önceki hâline döndü. Ayna açıkken buluta gitmiş olan bir şey varsa bulutta kalır (bu betik buluta yazmaz).",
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
    const summary = opt.undo ? undo(opt) : await run(opt);
    process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
    log(summary.basari ? "Tamam." : "SORUN: doğrulamaya bakın (dogrulama.sorunlar).");
    return summary.basari ? 0 : 3;
  } catch (error) {
    const stop = error instanceof Stop;
    log(stop ? `DURDU: ${error.message}` : `HATA: ${error.stack ?? error.message}`);
    const summary = error.summary ?? { kip: opt.undo ? "geri alma" : "uygulama", basari: false };
    summary.hata = error.message;
    process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
    if (error.committed) {
      log(
        `Veriler YAZILDI ama doğrulama tamamlanamadı. Geri almak için: node ${SCRIPT} --geri-al "${summary.yedek}"`,
      );
      return 3;
    }
    return stop ? 2 : 1;
  }
}

process.exitCode = await main();
