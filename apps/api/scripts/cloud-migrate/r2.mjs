// R2: the local Miniflare bucket → an upload manifest.
//
// Miniflare keeps one index database per bucket (`_mf_objects`: key, blob_id, size, etag,
// http_metadata JSON, custom_metadata JSON) and one file per blob under `<bucket>/blobs/`. A
// single-part object has a blob_id and an MD5 etag; a multipart object has no blob_id, its parts
// are in `_mf_multipart_parts` (object_key, part_number, blob_id, size, checksum_md5) and its etag
// is `md5(part md5s)-<parts>`. Overwritten objects get a new blob; the index is the truth.
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { md5, sha256 } from "./util.mjs";

export function isThumbnailKey(key) {
  return key.startsWith("thumbs/");
}

export function keyGroup(key) {
  if (isThumbnailKey(key)) return "Küçük resimler (thumbs/…)";
  if (/^brands\/[^/]+\/kit\.json$/.test(key)) return "Marka kitleri (brands/*/kit.json)";
  if (/^brands\/[^/]+\/assets\//.test(key)) return "Varlıklar (brands/*/assets/…)";
  return "Diğer";
}

function parseJson(text) {
  try {
    return text ? JSON.parse(text) : {};
  } catch {
    return {};
  }
}

/** Every finished object in the index (unfinished multipart uploads are not objects). */
export function readR2Index(indexPath) {
  const db = new DatabaseSync(indexPath, { readOnly: true });
  try {
    const hasParts = Boolean(
      db
        .prepare(
          "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = '_mf_multipart_parts'",
        )
        .get(),
    );
    const parts = hasParts
      ? db.prepare(
          "SELECT part_number, blob_id, size, checksum_md5 FROM _mf_multipart_parts " +
            "WHERE object_key = ? ORDER BY part_number",
        )
      : null;
    return db
      .prepare(
        "SELECT key, blob_id, size, etag, uploaded, http_metadata, custom_metadata " +
          "FROM _mf_objects ORDER BY key",
      )
      .all()
      .map((r) => ({
        key: r.key,
        blobId: r.blob_id,
        size: Number(r.size),
        etag: r.etag,
        uploaded: Number(r.uploaded),
        httpMetadata: parseJson(r.http_metadata),
        customMetadata: parseJson(r.custom_metadata),
        parts:
          r.blob_id === null && parts
            ? parts.all(r.key).map((p) => ({
                number: Number(p.part_number),
                blobId: p.blob_id,
                size: Number(p.size),
                md5: p.checksum_md5,
              }))
            : null,
      }));
  } finally {
    db.close();
  }
}

function blobIds(object) {
  return object.parts ? object.parts.map((p) => p.blobId) : [object.blobId];
}

/** Problems that make an object unsafe to upload (missing blob, size mismatch). Cheap: stat only. */
export function checkObjectFiles(object, blobsDir) {
  const ids = blobIds(object);
  if (object.parts && object.parts.length === 0) return "çok parçalı nesnenin parçaları yok";
  let total = 0;
  for (const id of ids) {
    const path = join(blobsDir, id);
    if (!existsSync(path)) return `blob dosyası yok (${id})`;
    total += statSync(path).size;
  }
  if (total !== object.size) return `boyut uyuşmuyor (dizinde ${object.size}, dosyada ${total})`;
  return null;
}

export function readObjectBytes(object, blobsDir) {
  const chunks = blobIds(object).map((id) => readFileSync(join(blobsDir, id)));
  return chunks.length === 1 ? chunks[0] : Buffer.concat(chunks);
}

/** The etag Miniflare stored, recomputed from the bytes (MD5, or MD5 of part MD5s for multipart). */
export function expectedLocalEtag(object, bytes) {
  if (!object.parts) return md5(bytes);
  const partMd5s = Buffer.concat(object.parts.map((p) => Buffer.from(p.md5, "hex")));
  return `${md5(partMd5s)}-${object.parts.length}`;
}

/**
 * Builds the upload manifest: per object key, size, MD5 / SHA-256 of the bytes, HTTP and custom
 * metadata, and where the bytes are. Objects whose files are missing or corrupt are listed in
 * `problems` and left out.
 */
export function buildR2Manifest(index, blobsDir, options = {}) {
  const objects = [];
  const problems = [];
  let skippedThumbnails = 0;
  for (const object of index) {
    if (options.skipThumbnails && isThumbnailKey(object.key)) {
      skippedThumbnails++;
      continue;
    }
    const problem = checkObjectFiles(object, blobsDir);
    if (problem) {
      problems.push({ key: object.key, problem });
      continue;
    }
    const bytes = readObjectBytes(object, blobsDir);
    if (expectedLocalEtag(object, bytes) !== object.etag) {
      problems.push({ key: object.key, problem: "içerik özeti dizindeki etag ile uyuşmuyor" });
      continue;
    }
    objects.push({
      key: object.key,
      size: object.size,
      md5: md5(bytes),
      sha256: sha256(bytes),
      httpMetadata: object.httpMetadata,
      customMetadata: object.customMetadata,
      blobs: blobIds(object),
      multipart: Boolean(object.parts),
    });
  }
  return { objects, problems, skippedThumbnails };
}

/** The file to upload: the blob itself, or (multipart) the parts joined once into `assembledDir`. */
export function uploadFile(object, blobsDir, assembledDir) {
  if (!object.multipart) return join(blobsDir, object.blobs[0]);
  const path = join(assembledDir, object.sha256);
  if (existsSync(path) && statSync(path).size === object.size) return path;
  mkdirSync(assembledDir, { recursive: true });
  const bytes = Buffer.concat(object.blobs.map((id) => readFileSync(join(blobsDir, id))));
  writeFileSync(`${path}.tmp`, bytes);
  renameSync(`${path}.tmp`, path);
  return path;
}

/** Digest of a whole object set: order independent, over key + SHA-256 + size. */
export function objectSetDigest(objects) {
  const lines = objects.map((o) => `${o.key}\t${o.sha256}\t${o.size}`).sort();
  return sha256(lines.join("\n"));
}

/** wrangler `r2 object put` flags for the HTTP metadata wrangler can set. */
export function wranglerMetadataFlags(httpMetadata = {}) {
  const flags = [];
  const map = [
    ["contentType", "--content-type"],
    ["contentLanguage", "--content-language"],
    ["contentDisposition", "--content-disposition"],
    ["contentEncoding", "--content-encoding"],
    ["cacheControl", "--cache-control"],
  ];
  for (const [field, flag] of map) {
    if (typeof httpMetadata[field] === "string" && httpMetadata[field]) {
      flags.push(flag, httpMetadata[field]);
    }
  }
  if (httpMetadata.cacheExpiry !== undefined && httpMetadata.cacheExpiry !== null) {
    const date = new Date(httpMetadata.cacheExpiry);
    if (!Number.isNaN(date.getTime())) flags.push("--expires", date.toISOString());
  }
  return flags;
}

/** S3 PUT headers for the same metadata, custom metadata as x-amz-meta-*. */
export function s3MetadataHeaders(httpMetadata = {}, customMetadata = {}) {
  const headers = {};
  const map = [
    ["contentType", "content-type"],
    ["contentLanguage", "content-language"],
    ["contentDisposition", "content-disposition"],
    ["contentEncoding", "content-encoding"],
    ["cacheControl", "cache-control"],
  ];
  for (const [field, header] of map) {
    if (typeof httpMetadata[field] === "string" && httpMetadata[field]) {
      headers[header] = httpMetadata[field];
    }
  }
  if (httpMetadata.cacheExpiry !== undefined && httpMetadata.cacheExpiry !== null) {
    const date = new Date(httpMetadata.cacheExpiry);
    if (!Number.isNaN(date.getTime())) headers.expires = date.toUTCString();
  }
  for (const [name, value] of Object.entries(customMetadata ?? {})) {
    headers[`x-amz-meta-${name.toLowerCase()}`] = String(value);
  }
  return headers;
}

/** Custom metadata wrangler cannot carry (the S3 path keeps it). */
export function hasCustomMetadata(object) {
  return Object.keys(object.customMetadata ?? {}).length > 0;
}
