// The source: Studio's data folder on the Mac, in wrangler dev's Miniflare (v3) layout.
// Everything here only READS the source. Databases are opened read-only and copied out with
// `VACUUM INTO` (a consistent snapshot that includes the WAL); blob files are only read.
//
// Layout (wrangler dev --persist-to <state>, Miniflare):
//   <state>/v3/d1/miniflare-D1DatabaseObject/<sha256>.sqlite   the D1 database (+ -wal / -shm)
//   <state>/v3/r2/miniflare-R2BucketObject/<sha256>.sqlite     the R2 index (_mf_objects …)
//   <state>/v3/r2/<bucket>/blobs/<blobId>                      object bytes (one file per blob)
//   <state>/v3/do/<script>-Hub/…                               the Hub Durable Object (not migrated)
// `metadata.sqlite` next to them is Miniflare's alarm table, not data.
import { copyFileSync, existsSync, mkdirSync, readdirSync, rmSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { MigrationError } from "./util.mjs";

export const DEFAULT_SOURCE = join(homedir(), "Library", "Application Support", "Studio");

/**
 * Accepts the Studio folder, its `api/state` folder or the `v3` folder itself.
 * Returns `{ root, stateDir, lockPath }`; `root` / `lockPath` are null when not known.
 */
export function resolveSource(dir) {
  const candidates = [
    { stateDir: join(dir, "api", "state", "v3"), root: dir },
    { stateDir: join(dir, "v3"), root: null },
    { stateDir: dir, root: null },
  ];
  for (const c of candidates) {
    if (existsSync(join(c.stateDir, "d1")) || existsSync(join(c.stateDir, "r2"))) {
      return { ...c, lockPath: c.root ? join(c.root, "host.lock") : null };
    }
  }
  throw new MigrationError(
    `Studio veri klasörü bulunamadı: ${dir}\n` +
      "Beklenen: <klasör>/api/state/v3/{d1,r2} (Studio klasörü), <klasör>/v3 ya da doğrudan v3.",
  );
}

/** True when Studio looks open: its lock file exists (the file is never read). */
export function studioLooksOpen(source) {
  return Boolean(source.lockPath && existsSync(source.lockPath));
}

function sqliteFiles(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((n) => n.endsWith(".sqlite") && n !== "metadata.sqlite")
    .map((n) => join(dir, n));
}

function openReadOnly(path) {
  return new DatabaseSync(path, { readOnly: true });
}

function hasTable(path, table) {
  try {
    const db = openReadOnly(path);
    try {
      return Boolean(
        db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table),
      );
    } finally {
      db.close();
    }
  } catch {
    return false;
  }
}

/** The D1 database file (one per database id; picks the one with applied migrations). */
export function findD1File(stateDir, override) {
  if (override) return override;
  const dir = join(stateDir, "d1", "miniflare-D1DatabaseObject");
  let files = sqliteFiles(dir);
  if (files.length > 1) files = files.filter((f) => hasTable(f, "d1_migrations"));
  if (files.length === 1) return files[0];
  if (files.length === 0) throw new MigrationError(`D1 veritabanı bulunamadı: ${dir}`);
  throw new MigrationError(
    `Birden çok D1 veritabanı var; --d1-file ile birini seçin:\n${files.map((f) => `  ${f}`).join("\n")}`,
  );
}

/** The R2 index file and blob folder of `bucket`. Null when the source has no R2 data. */
export function findR2(stateDir, bucket, override) {
  const blobsDir = join(stateDir, "r2", bucket, "blobs");
  if (override) return { indexFile: override, blobsDir };
  const files = sqliteFiles(join(stateDir, "r2", "miniflare-R2BucketObject"));
  if (files.length === 0) return null;
  // One index file per bucket (named by the bucket's object id). With several buckets, the right
  // one is the index whose blobs live in this bucket's folder.
  const matching = files.filter((file) => {
    try {
      const db = openReadOnly(file);
      try {
        const row = db
          .prepare("SELECT blob_id FROM _mf_objects WHERE blob_id IS NOT NULL LIMIT 1")
          .get();
        return row ? existsSync(join(blobsDir, row.blob_id)) : files.length === 1;
      } finally {
        db.close();
      }
    } catch {
      return false;
    }
  });
  if (matching.length === 1) return { indexFile: matching[0], blobsDir };
  if (matching.length === 0) return null;
  throw new MigrationError(
    `Birden çok R2 dizini var; --r2-index-file ile seçin:\n${matching.map((f) => `  ${f}`).join("\n")}`,
  );
}

/**
 * A consistent copy of a SQLite database: `VACUUM INTO` on a read-only connection (one read
 * transaction, the WAL included, the source untouched). If the database cannot be opened that way
 * (e.g. a WAL without its -shm file), the files are copied first and the copy is vacuumed.
 */
export function snapshotSqlite(source, dest) {
  mkdirSync(join(dest, ".."), { recursive: true });
  rmSync(dest, { force: true });
  try {
    const db = openReadOnly(source);
    try {
      db.prepare("VACUUM INTO ?").run(dest);
    } finally {
      db.close();
    }
    return { method: "vacuum-into" };
  } catch (error) {
    rmSync(dest, { force: true });
    const tmpDir = `${dest}.copy`;
    rmSync(tmpDir, { recursive: true, force: true });
    mkdirSync(tmpDir, { recursive: true });
    const copy = join(tmpDir, basename(source));
    copyFileSync(source, copy);
    for (const suffix of ["-wal", "-shm"]) {
      if (existsSync(source + suffix)) copyFileSync(source + suffix, copy + suffix);
    }
    const db = new DatabaseSync(copy);
    try {
      db.prepare("VACUUM INTO ?").run(dest);
    } finally {
      db.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
    return { method: "copy", reason: error.message };
  }
}

/** Size of a folder tree in bytes (for the plan's Durable Object line). */
export function folderBytes(dir) {
  if (!existsSync(dir)) return 0;
  let total = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    total += entry.isDirectory() ? folderBytes(path) : statSync(path).size;
  }
  return total;
}

export function fileBytesWithWal(path) {
  let total = 0;
  for (const p of [path, `${path}-wal`]) if (existsSync(p)) total += statSync(p).size;
  return total;
}
