// Test fixtures: a fake Studio data folder in Miniflare's layout (D1 with the real migrations,
// an R2 index + blob files), an empty "cloud" D1, and a fake wrangler that serves both.
import { createHash, randomBytes } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { API_DIR } from "../commands.mjs";
import { quoteIdent as q } from "../util.mjs";

export const MIGRATIONS_DIR = join(API_DIR, "migrations");

export function migrationFiles() {
  return readdirSync(MIGRATIONS_DIR)
    .filter((n) => n.endsWith(".sql"))
    .sort();
}

/** A database with every migration applied, the way `wrangler d1 migrations apply` leaves it. */
export function createMigratedDb(path, { names = migrationFiles() } = {}) {
  const db = new DatabaseSync(path);
  for (const file of names) {
    const sql = readFileSync(join(MIGRATIONS_DIR, file), "utf8");
    for (const stmt of sql.split("--> statement-breakpoint")) if (stmt.trim()) db.exec(stmt);
  }
  db.exec(
    "CREATE TABLE d1_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, " +
      "applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL)",
  );
  const add = db.prepare("INSERT INTO d1_migrations (name) VALUES (?)");
  for (const file of names) add.run(file);
  // workerd's own bookkeeping table in every Miniflare D1 file.
  db.exec("CREATE TABLE _cf_KV (key TEXT PRIMARY KEY, value BLOB) WITHOUT ROWID");
  db.exec("PRAGMA foreign_keys = ON");
  return db;
}

/** INSERT with every other required column filled with a harmless value. */
export function insert(db, table, values) {
  const cols = db.prepare(`PRAGMA table_info(${q(table)})`).all();
  const row = { ...values };
  for (const c of cols) {
    if (c.name in row || !c.notnull || c.dflt_value !== null || c.pk) continue;
    row[c.name] = /int/i.test(c.type) ? 1 : /real/i.test(c.type) ? 0 : "x";
  }
  const names = Object.keys(row);
  db.prepare(
    `INSERT INTO ${q(table)} (${names.map(q).join(", ")}) VALUES (${names.map(() => "?").join(", ")})`,
  ).run(...names.map((n) => row[n]));
}

const T = 1_795_000_000_000;

export const IDS = {
  brandA: "0190a000-0000-7000-8000-00000000000a",
  brandB: "0190a000-0000-7000-8000-00000000000b",
  account: "0190a000-0000-7000-8000-0000000000ac",
  asset: "0190a000-0000-7000-8000-0000000000a5",
  content: "0190a000-0000-7000-8000-0000000000c1",
  content2: "0190a000-0000-7000-8000-0000000000c2",
  version: "0190a000-0000-7000-8000-0000000000e1",
  version2: "0190a000-0000-7000-8000-0000000000e2",
  jobDone: "0190a000-0000-7000-8000-0000000000d1",
  jobRunning: "0190a000-0000-7000-8000-0000000000d2",
  jobQueued: "0190a000-0000-7000-8000-0000000000d3",
  conversation: "0190a000-0000-7000-8000-0000000000f1",
  message: "0190a000-0000-7000-8000-0000000000f2",
  reply: "0190a000-0000-7000-8000-0000000000f3",
  run: "0190a000-0000-7000-8000-0000000000f4",
  schedule: "0190a000-0000-7000-8000-0000000000b1",
  device: "0190a000-0000-7000-8000-0000000000de",
  user: "0190a000-0000-7000-8000-000000000091",
};

/** Fake sealed bytes: base64 of random bytes, like the token vault stores. */
export const SEALED = {
  ciphertext: randomBytes(96).toString("base64"),
  iv: randomBytes(12).toString("base64"),
};

/** A long slide (≈ 150 KB: over one D1 statement) with Turkish letters, quotes and newlines. */
export const BIG_HTML = `<html><body>${"<p class='x'>Çağrı ğüşıöç “tırnak” it's\n</p>".repeat(3500)}</body></html>`;

export function fillSourceDb(db) {
  insert(db, "brands", {
    id: IDS.brandA,
    name: "Gituar",
    slug: "gituar",
    created_at: T,
    updated_at: T,
  });
  insert(db, "brands", {
    id: IDS.brandB,
    name: "İkinci",
    slug: "ikinci",
    created_at: T,
    updated_at: T,
  });
  insert(db, "social_accounts", {
    id: IDS.account,
    brand_id: IDS.brandA,
    platform: "instagram",
    status: "connected",
    created_at: T,
    updated_at: T,
  });
  insert(db, "social_account_tokens", {
    social_account_id: IDS.account,
    ciphertext: SEALED.ciphertext,
    iv: SEALED.iv,
    key_version: 2,
    created_at: T,
    updated_at: T,
  });
  insert(db, "assets", {
    id: IDS.asset,
    brand_id: IDS.brandA,
    kind: "image",
    source: "upload",
    object_key: `brands/${IDS.brandA}/assets/${IDS.asset}.png`,
    mime_type: "image/png",
    bytes: 7,
    sha256: "x",
    created_at: T,
  });
  insert(db, "jobs", {
    id: IDS.jobDone,
    type: "content.generate",
    status: "succeeded",
    payload: "{}",
    brand_id: IDS.brandA,
    created_at: T,
    updated_at: T,
  });
  insert(db, "jobs", {
    id: IDS.jobRunning,
    type: "content.generate",
    status: "running",
    payload: "{}",
    created_at: T,
    updated_at: T,
  });
  insert(db, "jobs", {
    id: IDS.jobQueued,
    type: "media.analyze",
    status: "queued",
    payload: "{}",
    created_at: T,
    updated_at: T,
  });
  insert(db, "contents", {
    id: IDS.content,
    brand_id: IDS.brandA,
    type: "post",
    title: "İlk post 'tırnaklı'",
    status: "draft",
    target_platforms: '["instagram"]',
    created_at: T,
    updated_at: T,
  });
  insert(db, "content_versions", {
    id: IDS.version,
    content_id: IDS.content,
    version: 1,
    origin: "generated",
    content_hash: "h1",
    slide_count: 1,
    job_id: IDS.jobDone,
    created_at: T,
    updated_at: T,
  });
  db.prepare(
    "UPDATE contents SET current_version_id = ?, approved_version_id = ?, approved_hash = 'h1', status = 'approved' WHERE id = ?",
  ).run(IDS.version, IDS.version, IDS.content);
  insert(db, "content_version_slides", {
    version_id: IDS.version,
    position: 0,
    html: BIG_HTML,
    width: 1080,
    height: 1350,
  });
  // A second content copied from the first (self reference) whose version came from a running job.
  insert(db, "contents", {
    id: IDS.content2,
    brand_id: IDS.brandB,
    type: "story",
    title: "Kopya",
    target_platforms: "[]",
    source_content_id: IDS.content,
    created_at: T,
    updated_at: T,
  });
  insert(db, "content_versions", {
    id: IDS.version2,
    content_id: IDS.content2,
    version: 1,
    origin: "generated",
    content_hash: "h2",
    slide_count: 1,
    job_id: IDS.jobRunning,
    created_at: T,
    updated_at: T,
  });
  db.prepare("UPDATE contents SET current_version_id = ? WHERE id = ?").run(
    IDS.version2,
    IDS.content2,
  );
  insert(db, "content_version_slides", {
    version_id: IDS.version2,
    position: 0,
    html: "<p>kısa</p>",
    width: 1080,
    height: 1920,
  });
  insert(db, "schedules", {
    id: IDS.schedule,
    content_id: IDS.content,
    brand_id: IDS.brandA,
    platform: "instagram",
    social_account_id: IDS.account,
    version_id: IDS.version,
    content_hash: "h1",
    scheduled_at: T + 86_400_000,
    status: "pending",
    delivery: "cloud",
    cloud_synced_at: T + 1000,
    created_at: T,
    updated_at: T,
  });
  insert(db, "conversations", {
    id: IDS.conversation,
    brand_id: IDS.brandA,
    last_activity_at: T,
    created_at: T,
    updated_at: T,
  });
  insert(db, "messages", {
    id: IDS.message,
    conversation_id: IDS.conversation,
    role: "user",
    status: "complete",
    parts: '[{"type":"text","text":"Merhaba"}]',
    delta_seqs: "{}",
    created_at: T,
    updated_at: T,
  });
  insert(db, "agent_runs", {
    id: IDS.run,
    conversation_id: IDS.conversation,
    trigger_message_id: IDS.message,
    status: "completed",
    job_id: IDS.jobDone,
    created_at: T,
    updated_at: T,
  });
  insert(db, "messages", {
    id: IDS.reply,
    conversation_id: IDS.conversation,
    role: "assistant",
    status: "complete",
    run_id: IDS.run,
    parts: "[]",
    delta_seqs: "{}",
    created_at: T,
    updated_at: T,
  });
  for (let seq = 1; seq <= 30; seq++) {
    insert(db, "conversation_events", {
      conversation_id: IDS.conversation,
      seq,
      type: "text.delta",
      data: JSON.stringify({ seq, text: "ğ".repeat(seq) }),
      created_at: T + seq,
    });
  }
  insert(db, "devices", {
    id: IDS.device,
    name: "iPhone",
    platform: "ios",
    token_hash: "th",
    created_at: T,
  });
  insert(db, "pairing_codes", {
    id: "pc1",
    code_hash: "ch",
    device_id: IDS.device,
    expires_at: T,
    created_at: T,
  });
  insert(db, "users", {
    id: IDS.user,
    tenant_id: "00000000-0000-7000-8000-000000000001",
    email: "sahip@example.test",
    name: "Sahip",
    role: "owner",
    created_at: T,
    updated_at: T,
  });
  insert(db, "audit_log", {
    id: "al1",
    at: T,
    actor_kind: "local",
    action: "brand.create",
    entity_type: "brand",
    detail: "{}",
  });
  for (const [key, value] of [
    ["special_days.overrides", "[]"],
    ["mac_routes", '{"lan":"192.168.1.5"}'],
    ["host_settings_state", "{}"],
    ["yeni.anahtar", "1"],
  ]) {
    insert(db, "app_meta", { key, value, updated_at: T });
  }
}

function md5(data) {
  return createHash("md5").update(data).digest("hex");
}

/** R2 index in Miniflare's schema (copied from a real persist folder). */
export function createR2Index(path) {
  const db = new DatabaseSync(path);
  db.exec(`
    CREATE TABLE _mf_objects (key TEXT PRIMARY KEY, blob_id TEXT, version TEXT NOT NULL, size INTEGER NOT NULL,
      etag TEXT NOT NULL, uploaded INTEGER NOT NULL, checksums TEXT NOT NULL, http_metadata TEXT NOT NULL,
      custom_metadata TEXT NOT NULL);
    CREATE TABLE _mf_multipart_uploads (upload_id TEXT PRIMARY KEY, key TEXT NOT NULL, http_metadata TEXT NOT NULL,
      custom_metadata TEXT NOT NULL, state TINYINT DEFAULT 0 NOT NULL);
    CREATE TABLE _mf_multipart_parts (upload_id TEXT NOT NULL REFERENCES _mf_multipart_uploads(upload_id),
      part_number INTEGER NOT NULL, blob_id TEXT NOT NULL, size INTEGER NOT NULL, etag TEXT NOT NULL,
      checksum_md5 TEXT NOT NULL, object_key TEXT REFERENCES _mf_objects(key) DEFERRABLE INITIALLY DEFERRED,
      PRIMARY KEY (upload_id, part_number));
  `);
  return db;
}

export const OBJECTS = {
  asset: {
    key: `brands/${IDS.brandA}/assets/${IDS.asset}.png`,
    bytes: Buffer.from([137, 80, 78, 71, 1, 2, 3]),
    http: { contentType: "image/png", cacheControl: "max-age=60" },
    custom: { assetId: IDS.asset, brandId: IDS.brandA },
  },
  kit: {
    key: `brands/${IDS.brandA}/kit.json`,
    bytes: Buffer.from('{"palette":["#112233"]}'),
    http: { contentType: "application/json" },
    custom: {},
  },
  thumb: {
    key: `thumbs/${IDS.asset}/w256.webp`,
    bytes: Buffer.from("RIFFxxxxWEBP"),
    http: { contentType: "image/webp" },
    custom: { assetId: IDS.asset, width: "256" },
  },
  "a b": {
    key: `brands/${IDS.brandA}/assets/boşluklu ad.txt`,
    bytes: Buffer.from("merhaba dünya"),
    http: { contentType: "text/plain; charset=utf-8" },
    custom: {},
  },
};

export const MULTIPART = {
  key: `brands/${IDS.brandB}/assets/video.mp4`,
  parts: [randomBytes(70_000), randomBytes(1234)],
  http: { contentType: "video/mp4" },
};

/** Builds `<root>/api/state/v3/{d1,r2,do}` plus host.lock. Returns paths. */
export function createSourceFolder({ lock = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), "studio-src-"));
  const state = join(root, "api", "state", "v3");
  const d1Dir = join(state, "d1", "miniflare-D1DatabaseObject");
  const r2Dir = join(state, "r2", "miniflare-R2BucketObject");
  const blobs = join(state, "r2", "studio-media", "blobs");
  const doDir = join(state, "do", "studio-api-Hub");
  for (const d of [d1Dir, r2Dir, blobs, doDir]) mkdirSync(d, { recursive: true });
  writeFileSync(join(d1Dir, "metadata.sqlite"), "");
  writeFileSync(join(doDir, "hub.sqlite"), "presence");
  const d1Path = join(
    d1Dir,
    "9ba2b04bf514d9facfd57ed57d849e77241a7adc99d1c1545d06688b43d84248.sqlite",
  );
  const db = createMigratedDb(d1Path);
  db.exec("PRAGMA journal_mode = WAL");
  fillSourceDb(db);
  // Leave the last writes in the WAL (as a running or killed Studio would).
  const index = createR2Index(
    join(r2Dir, "0d609a3bc16dbd238c157869b52a3e745ab86c4b51fa812bf446d26219fe5b00.sqlite"),
  );
  let n = 0;
  const blob = (bytes) => {
    const id = `${String(++n).padStart(64, "0")}000001a216293f8b`;
    writeFileSync(join(blobs, id), bytes);
    return id;
  };
  const put = index.prepare("INSERT INTO _mf_objects VALUES (?, ?, 'v', ?, ?, ?, '{}', ?, ?)");
  for (const o of Object.values(OBJECTS)) {
    put.run(
      o.key,
      blob(o.bytes),
      o.bytes.length,
      md5(o.bytes),
      T,
      JSON.stringify(o.http),
      JSON.stringify(o.custom),
    );
  }
  // An overwritten object leaves no old blob in the index; a stray blob file must be ignored.
  blob(Buffer.from("eski sürüm"));
  const total = MULTIPART.parts.reduce((s, p) => s + p.length, 0);
  const etag = `${md5(Buffer.concat(MULTIPART.parts.map((p) => Buffer.from(md5(p), "hex"))))}-2`;
  put.run(MULTIPART.key, null, total, etag, T, JSON.stringify(MULTIPART.http), "{}");
  index
    .prepare("INSERT INTO _mf_multipart_uploads VALUES ('up1', ?, '{}', '{}', 1)")
    .run(MULTIPART.key);
  MULTIPART.parts.forEach((p, i) => {
    index
      .prepare("INSERT INTO _mf_multipart_parts VALUES ('up1', ?, ?, ?, 'e', ?, ?)")
      .run(i + 1, blob(p), p.length, md5(p), MULTIPART.key);
  });
  // An unfinished multipart upload is not an object.
  index
    .prepare("INSERT INTO _mf_multipart_uploads VALUES ('up2', 'yarim.bin', '{}', '{}', 0)")
    .run();
  index.close();
  if (lock) writeFileSync(join(root, "host.lock"), "12345");
  return { root, state, d1Path, blobs, db };
}

/** sha256 of every file under `dir` (to prove the source never changes). */
export function treeDigest(dir) {
  const out = [];
  const walk = (d) => {
    for (const e of readdirSync(d, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    )) {
      const p = join(d, e.name);
      // -shm is SQLite's shared-memory index: every reader (also read-only) updates its read marks.
      if (e.name.endsWith("-shm")) continue;
      if (e.isDirectory()) walk(p);
      else
        out.push(
          `${p}\t${statSync(p).size}\t${createHash("sha256").update(readFileSync(p)).digest("hex")}`,
        );
    }
  };
  walk(dir);
  return out.join("\n");
}

/**
 * A fake wrangler: `d1 execute` runs against `targetDb` (node:sqlite), `r2 object` against the
 * `objects` map. Records every call. `failOn(args)` can make one call fail.
 */
export function fakeWrangler(targetDb, { failOn } = {}) {
  const calls = [];
  const objects = new Map();
  const exec = async (args) => {
    calls.push(args);
    if (failOn?.(args, calls))
      return { code: 1, stdout: Buffer.alloc(0), stderr: "simüle edilmiş hata" };
    const flag = (name) => {
      const i = args.indexOf(name);
      return i === -1 ? undefined : args[i + 1];
    };
    try {
      if (args[0] === "d1" && args[1] === "execute") {
        if (flag("--file")) {
          targetDb.exec(readFileSync(flag("--file"), "utf8"));
          return { code: 0, stdout: Buffer.from("ok"), stderr: "" };
        }
        const rows = targetDb
          .prepare(flag("--command"))
          .all()
          .map((r) =>
            Object.fromEntries(
              Object.entries(r).map(([k, v]) => [k, v instanceof Uint8Array ? [...v] : v]),
            ),
          );
        return {
          code: 0,
          stdout: Buffer.from(JSON.stringify([{ results: rows, success: true, meta: {} }])),
          stderr: "",
        };
      }
      if (args[0] === "r2" && args[1] === "object") {
        const path = args[3];
        const key = path.slice(path.indexOf("/") + 1);
        if (args[2] === "put") {
          objects.set(key, {
            bytes: readFileSync(flag("--file")),
            contentType: flag("--content-type"),
            cacheControl: flag("--cache-control"),
          });
          return { code: 0, stdout: Buffer.alloc(0), stderr: "" };
        }
        if (args[2] === "get") {
          const o = objects.get(key);
          return o
            ? { code: 0, stdout: o.bytes, stderr: "" }
            : { code: 1, stdout: Buffer.alloc(0), stderr: "not found" };
        }
        if (args[2] === "delete") {
          objects.delete(key);
          return { code: 0, stdout: Buffer.alloc(0), stderr: "" };
        }
      }
      return { code: 1, stdout: Buffer.alloc(0), stderr: `bilinmeyen komut ${args.join(" ")}` };
    } catch (error) {
      return { code: 1, stdout: Buffer.alloc(0), stderr: error.message };
    }
  };
  return { exec, calls, objects };
}

/** A fake S3 endpoint (fetch) over an in-memory map: PUT, HEAD, GET list, DELETE. */
export function fakeS3() {
  const objects = new Map();
  const requests = [];
  const fetchImpl = async (url, init) => {
    const u = new URL(url);
    requests.push({ method: init.method, url, headers: init.headers });
    if (!String(init.headers.authorization).startsWith("AWS4-HMAC-SHA256 Credential=")) {
      return new Response("", { status: 403 });
    }
    const [, , ...rest] = u.pathname.split("/");
    const key = decodeURIComponent(rest.join("/"));
    if (init.method === "PUT") {
      const bytes = Buffer.from(init.body);
      const meta = Object.fromEntries(
        Object.entries(init.headers).filter(([k]) => k.startsWith("x-amz-meta-")),
      );
      objects.set(key, { bytes, contentType: init.headers["content-type"], meta });
      return new Response("", { status: 200, headers: { etag: `"${md5(bytes)}"` } });
    }
    if (init.method === "HEAD") {
      const o = objects.get(key);
      if (!o) return new Response(null, { status: 404 });
      return new Response(null, {
        status: 200,
        headers: {
          "content-length": String(o.bytes.length),
          etag: `"${md5(o.bytes)}"`,
          "content-type": o.contentType ?? "",
          ...o.meta,
        },
      });
    }
    if (init.method === "DELETE") {
      objects.delete(key);
      return new Response(null, { status: 204 });
    }
    if (init.method === "GET" && u.searchParams.get("list-type") === "2") {
      const items = [...objects]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(
          ([k, o]) =>
            `<Contents><Key>${k.replaceAll("&", "&amp;")}</Key><Size>${o.bytes.length}</Size><ETag>"${md5(o.bytes)}"</ETag></Contents>`,
        )
        .join("");
      return new Response(
        `<?xml version="1.0"?><ListBucketResult><IsTruncated>false</IsTruncated>${items}</ListBucketResult>`,
        { status: 200 },
      );
    }
    if (init.method === "GET") {
      const o = objects.get(key);
      if (!o) return new Response("<Error><Code>NoSuchKey</Code></Error>", { status: 404 });
      return new Response(o.bytes, {
        status: 200,
        headers: {
          "content-length": String(o.bytes.length),
          etag: `"${md5(o.bytes)}"`,
          "content-type": o.contentType ?? "",
          ...o.meta,
        },
      });
    }
    return new Response("", { status: 400 });
  };
  return { fetch: fetchImpl, objects, requests };
}
