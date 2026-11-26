// Source ↔ target comparison: D1 per table (row count, order-independent digest of the rows,
// the first differing keys), R2 per object (presence, size, content digest, metadata).
import { DatabaseSync } from "node:sqlite";
import { canonicalKey, combineDigests, readSchema, tableBytes, tableDigests } from "./d1.mjs";
import { objectSetDigest, s3MetadataHeaders } from "./r2.mjs";
import { quoteIdent as q, rowDigest, sha256 } from "./util.mjs";

const SAMPLE = 5;

/** Differences between two `key → row digest` maps. */
export function compareRowMaps(local, remote) {
  const missing = [];
  const extra = [];
  const different = [];
  for (const [key, digest] of local) {
    if (!remote.has(key)) missing.push(key);
    else if (remote.get(key) !== digest) different.push(key);
  }
  for (const key of remote.keys()) if (!local.has(key)) extra.push(key);
  return { missing, extra, different };
}

/** Rows per page so one answer stays around `targetBytes`. */
export function pageSize(totalBytes, rows, targetBytes = 1_000_000) {
  if (rows === 0) return 1000;
  const avg = Math.max(1, totalBytes / rows);
  return Math.max(1, Math.min(5000, Math.floor(targetBytes / avg)));
}

/** Reads every row of `table` from the target, page by page, as `key → row digest`. */
export async function remoteRowMap(target, table, perPage) {
  const cols = table.columns.map((c) => c.name);
  const order = table.pk.map(q).join(", ");
  const map = new Map();
  for (let offset = 0; ; offset += perPage) {
    const rows = await target.d1Query(
      `SELECT ${cols.map(q).join(", ")} FROM ${q(table.name)} ORDER BY ${order} LIMIT ${perPage} OFFSET ${offset}`,
    );
    for (const row of rows) {
      const key = JSON.stringify(table.pk.map((c) => canonicalKey(row[c])));
      map.set(key, rowDigest(cols.map((c) => row[c])));
    }
    if (rows.length < perPage) break;
  }
  return map;
}

/**
 * Compares the migrated tables of the working copy with the target.
 * Returns [{ table, localRows, remoteRows, localDigest, remoteDigest, ok, missing, extra, different }].
 */
export async function verifyD1(workPath, tables, target, log = () => {}) {
  const db = new DatabaseSync(workPath, { readOnly: true });
  const results = [];
  try {
    const schema = readSchema(db);
    for (const name of tables) {
      const table = schema.get(name);
      const local = tableDigests(db, table);
      const perPage = pageSize(tableBytes(db, table), local.rows.size);
      log(`  ${name}: hedef satırları okunuyor…`);
      const remote = await remoteRowMap(target, table, perPage);
      const diff = compareRowMaps(local.rows, remote);
      const remoteDigest = combineDigests(remote);
      results.push({
        table: name,
        localRows: local.rows.size,
        remoteRows: remote.size,
        localDigest: local.digest,
        remoteDigest,
        ok: local.digest === remoteDigest,
        missing: diff.missing,
        extra: diff.extra,
        different: diff.different,
      });
    }
  } finally {
    db.close();
  }
  return results;
}

function describeKeys(keys) {
  if (keys.length === 0) return "";
  const shown = keys.slice(0, SAMPLE).map((k) => {
    const parsed = JSON.parse(k);
    return parsed.length === 1 ? String(parsed[0]) : parsed.join("/");
  });
  return `${shown.join(", ")}${keys.length > SAMPLE ? ` … (+${keys.length - SAMPLE})` : ""}`;
}

export function describeD1Difference(r) {
  const parts = [];
  if (r.missing.length) parts.push(`hedefte eksik ${r.missing.length}: ${describeKeys(r.missing)}`);
  if (r.different.length) parts.push(`farklı ${r.different.length}: ${describeKeys(r.different)}`);
  if (r.extra.length) parts.push(`yalnızca hedefte ${r.extra.length}: ${describeKeys(r.extra)}`);
  return parts.join("; ");
}

function metadataMatches(object, head) {
  const expected = s3MetadataHeaders(object.httpMetadata, object.customMetadata);
  if (expected["content-type"] && head.contentType !== expected["content-type"]) return false;
  for (const [name, value] of Object.entries(object.customMetadata ?? {})) {
    if (head.customMetadata[name.toLowerCase()] !== String(value)) return false;
  }
  return true;
}

/**
 * Compares the R2 manifest with the bucket. With an S3 client: one listing plus a HEAD per object
 * (size, MD5 etag, content type, custom metadata). With wrangler only: every object is downloaded
 * and hashed (wrangler cannot list or show metadata).
 */
export async function verifyR2(manifest, { s3, target, log = () => {}, concurrency = 4 }) {
  const problems = [];
  const seen = [];
  if (s3) {
    const listed = new Map((await s3.list()).map((o) => [o.key, o]));
    await pool(manifest.objects, concurrency, async (object) => {
      const remote = listed.get(object.key);
      if (!remote) return problems.push({ key: object.key, problem: "hedefte yok" });
      if (remote.size !== object.size) {
        return problems.push({ key: object.key, problem: `boyut ${remote.size} ≠ ${object.size}` });
      }
      if (remote.etag !== object.md5) {
        return problems.push({ key: object.key, problem: "içerik özeti (etag/MD5) farklı" });
      }
      const head = await s3.head(object.key);
      if (!head || !metadataMatches(object, head)) {
        return problems.push({ key: object.key, problem: "içerik türü / özel meta veri farklı" });
      }
      seen.push({ key: object.key, sha256: object.sha256, size: object.size });
    });
    const keys = new Set(manifest.objects.map((o) => o.key));
    const extra = [...listed.keys()].filter((k) => !keys.has(k));
    return finishR2(manifest, problems, seen, extra);
  }
  let done = 0;
  await pool(manifest.objects, concurrency, async (object) => {
    let bytes;
    try {
      bytes = await target.r2Get(object.key);
    } catch {
      problems.push({ key: object.key, problem: "hedefte yok ya da okunamadı" });
      return;
    }
    const digest = sha256(bytes);
    if (bytes.length !== object.size) {
      problems.push({ key: object.key, problem: `boyut ${bytes.length} ≠ ${object.size}` });
    } else if (digest !== object.sha256) {
      problems.push({ key: object.key, problem: "içerik özeti (SHA-256) farklı" });
    } else {
      seen.push({ key: object.key, sha256: digest, size: bytes.length });
    }
    done++;
    if (done % 50 === 0)
      log(`  R2: ${done}/${manifest.objects.length} nesne indirildi ve özetlendi`);
  });
  return finishR2(manifest, problems, seen, null);
}

function finishR2(manifest, problems, seen, extra) {
  return {
    ok: problems.length === 0,
    localCount: manifest.objects.length,
    localBytes: manifest.objects.reduce((s, o) => s + o.size, 0),
    localDigest: objectSetDigest(manifest.objects),
    remoteCount: seen.length,
    remoteBytes: seen.reduce((s, o) => s + o.size, 0),
    remoteDigest: objectSetDigest(seen),
    problems: problems.sort((a, b) => a.key.localeCompare(b.key)),
    extra,
  };
}

/** Runs `fn` over `items` with at most `limit` in flight. */
export async function pool(items, limit, fn) {
  let next = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    while (next < items.length) {
      const item = items[next++];
      await fn(item);
    }
  });
  await Promise.all(workers);
}
