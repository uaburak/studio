// Tests of the cloud migration tool on fake data in temporary folders. No real wrangler, no
// network: remote calls go to a fake runner (fixture.mjs) backed by node:sqlite and a map.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, describe, test } from "node:test";
import { parseArgs } from "../cli.mjs";
import {
  applyCommand,
  defaultOptions,
  exportCommand,
  planCommand,
  resetCommand,
  verifyCommand,
} from "../commands.mjs";
import { orderTables, readSchema, tableDigests } from "../d1.mjs";
import { wranglerMetadataFlags } from "../r2.mjs";
import { signV4 } from "../s3.mjs";
import { MigrationError, sqlLiteral } from "../util.mjs";
import {
  BIG_HTML,
  createMigratedDb,
  createSourceFolder,
  fakeS3,
  fakeWrangler,
  IDS,
  MULTIPART,
  migrationFiles,
  OBJECTS,
  SEALED,
  treeDigest,
} from "./fixture.mjs";

const tmpRoots = [];
function tmp(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tmpRoots.push(dir);
  return dir;
}

function options(source, out, extra = {}) {
  return { ...defaultOptions(), source: source.root, out, ...extra };
}

function quietCtx(extra = {}) {
  const lines = [];
  return { lines, log: (line) => lines.push(line), ...extra };
}

/** Applies the exported SQL files to `db` in order, with immediate foreign key checks. */
function applyFiles(db, out) {
  const dir = join(out, "d1", "files");
  for (const name of readdirSync(dir).sort()) db.exec(readFileSync(join(dir, name), "utf8"));
}

function digestsOf(path, tables) {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const schema = readSchema(db);
    return Object.fromEntries(tables.map((t) => [t, tableDigests(db, schema.get(t)).digest]));
  } finally {
    db.close();
  }
}

let source;
let sourceDigest;

before(() => {
  source = createSourceFolder({ lock: true });
  tmpRoots.push(source.root);
  sourceDigest = treeDigest(source.root);
});

after(() => {
  // The source never changed through every command of every test.
  assert.equal(treeDigest(source.root), sourceDigest, "kaynak klasör değişti");
  source.db.close();
  for (const dir of tmpRoots) rmSync(dir, { recursive: true, force: true });
});

describe("plan", () => {
  test("özet: kararlar, sayılar, uyarılar; hiçbir şey yazmaz", async () => {
    // The fixture keeps its writes in the WAL (as an open or killed Studio does): the snapshot
    // must see them.
    assert.ok(statSync(`${source.d1Path}-wal`).size > 0);
    const out = join(tmp("studio-out-"), "yok");
    const ctx = quietCtx();
    const result = await planCommand(options(source, out), ctx);
    assert.equal(existsSync(out), false, "plan çıktı klasörü oluşturmamalı");
    const text = ctx.lines.join("\n");
    assert.match(text, /Studio açık görünüyor/);
    const byName = Object.fromEntries(result.d1.tables.map((t) => [t.name, t]));
    assert.equal(byName.jobs.sourceRows, 3);
    assert.equal(byName.jobs.rows, 1, "yalnızca biten iş taşınır");
    assert.equal(byName.devices.decision.migrate, false);
    assert.equal(byName.pairing_codes.decision.migrate, false);
    assert.equal(byName.users.decision.migrate, false);
    assert.equal(byName.brands.rows, 2);
    assert.equal(byName.d1_migrations, undefined, "iç tablolar gösterilmez");
    assert.equal(byName._cf_KV, undefined);
    const w = result.d1.warnings;
    assert.equal(w.activeJobs, 2);
    assert.equal(w.pendingSchedules, 1);
    assert.equal(w.cloudOrders, 1);
    assert.equal(w.localUsers, 1);
    assert.equal(w.encryptedRows, 1);
    const keys = Object.fromEntries(result.d1.appMeta.map((k) => [k.key, k]));
    assert.equal(keys["special_days.overrides"].migrate, true);
    assert.equal(keys.mac_routes.migrate, false);
    assert.equal(keys.host_settings_state.migrate, false);
    assert.equal(keys["yeni.anahtar"].migrate, true);
    assert.equal(keys["yeni.anahtar"].flagged, true);
    assert.deepEqual(w.flaggedKeys, ["yeni.anahtar"]);
    // The version made by the running job keeps its row, loses the link.
    assert.ok(
      w.adjustments.some(
        (a) =>
          a.table === "content_versions" &&
          a.column === "job_id" &&
          a.action === "null" &&
          a.rows === 1,
      ),
    );
    assert.equal(result.r2.count, Object.keys(OBJECTS).length + 1);
    assert.equal(result.r2.multipart, 1);
    assert.equal(result.r2.problems.length, 0);
    assert.match(text, /Durable Object \(Hub\).*TAŞINMAZ/);
    assert.match(text, /bulut yayıncıda sipariş/);
    assert.match(text, /AYNI TOKEN_ENCRYPTION_KEY/);
  });
});

describe("export ve SQL", () => {
  let out;
  let manifest;

  before(async () => {
    out = tmp("studio-out-");
    const result = await exportCommand(options(source, out, { allowActiveWork: true }), quietCtx());
    manifest = result.d1Manifest;
  });

  test("kuyrukta iş varken --allow-active-work olmadan durur", async () => {
    await assert.rejects(
      exportCommand(options(source, tmp("studio-out-")), quietCtx()),
      (e) => e instanceof MigrationError && /Kuyrukta/.test(e.message),
    );
  });

  test("boş hedefe uygulanınca taşınan her satır birebir, taşınmayanlar boş", () => {
    const targetPath = join(tmp("studio-target-"), "cloud.sqlite");
    const target = createMigratedDb(targetPath);
    applyFiles(target, out);
    assert.deepEqual(target.prepare("PRAGMA foreign_key_check").all(), []);
    target.close();
    const expected = digestsOf(join(out, "snapshot", "work.sqlite"), manifest.order);
    assert.deepEqual(digestsOf(targetPath, manifest.order), expected);
    // Tables that do not depend on filtering are byte-identical to the snapshot itself.
    const snapshot = digestsOf(join(out, "snapshot", "d1.sqlite"), [
      "brands",
      "conversation_events",
      "content_version_slides",
      "social_account_tokens",
      "schedules",
    ]);
    const moved = digestsOf(targetPath, Object.keys(snapshot));
    assert.deepEqual(moved, snapshot);
    const db = new DatabaseSync(targetPath, { readOnly: true });
    try {
      for (const t of [
        "devices",
        "pairing_codes",
        "users",
        "user_sessions",
        "rate_limits",
        "worker_tokens",
        "host_settings_changes",
      ]) {
        assert.equal(db.prepare(`SELECT count(*) AS n FROM ${t}`).get().n, 0, `${t} boş kalmalı`);
      }
      assert.deepEqual(
        db
          .prepare("SELECT id, status FROM jobs ORDER BY id")
          .all()
          .map((r) => ({ ...r })),
        [{ id: IDS.jobDone, status: "succeeded" }],
      );
      assert.deepEqual(
        db
          .prepare("SELECT key FROM app_meta ORDER BY key")
          .all()
          .map((r) => r.key),
        ["special_days.overrides", "yeni.anahtar"],
      );
      const v2 = db.prepare("SELECT job_id FROM content_versions WHERE id = ?").get(IDS.version2);
      assert.equal(v2.job_id, null);
      const c = db
        .prepare(
          "SELECT current_version_id, approved_version_id, approved_hash, source_content_id FROM contents WHERE id = ?",
        )
        .get(IDS.content2);
      assert.equal(c.current_version_id, IDS.version2);
      assert.equal(c.source_content_id, IDS.content);
      const c1 = db
        .prepare("SELECT approved_version_id, approved_hash FROM contents WHERE id = ?")
        .get(IDS.content);
      assert.deepEqual({ ...c1 }, { approved_version_id: IDS.version, approved_hash: "h1" });
      const reply = db.prepare("SELECT run_id FROM messages WHERE id = ?").get(IDS.reply);
      assert.equal(reply.run_id, IDS.run);
      const slide = db
        .prepare("SELECT html FROM content_version_slides WHERE version_id = ?")
        .get(IDS.version);
      assert.equal(slide.html, BIG_HTML);
      const s = db.prepare("SELECT id, delivery, cloud_synced_at FROM schedules").get();
      assert.deepEqual(
        { ...s },
        { id: IDS.schedule, delivery: "cloud", cloud_synced_at: 1_795_000_001_000 },
      );
    } finally {
      db.close();
    }
  });

  test("şifreli alanlar bayt bayt aynı", () => {
    const targetPath = join(tmp("studio-target-"), "cloud.sqlite");
    const target = createMigratedDb(targetPath);
    applyFiles(target, out);
    const row = target
      .prepare("SELECT ciphertext, iv, key_version FROM social_account_tokens")
      .get();
    target.close();
    assert.equal(Buffer.from(row.ciphertext).equals(Buffer.from(SEALED.ciphertext)), true);
    assert.equal(row.iv, SEALED.iv);
    assert.equal(row.key_version, 2);
  });

  test("iki kez uygulamak aynı sonucu verir (yarıda kalan taşıma baştan koşabilir)", () => {
    const targetPath = join(tmp("studio-target-"), "cloud.sqlite");
    const target = createMigratedDb(targetPath);
    const files = readdirSync(join(out, "d1", "files")).sort();
    // Half, then everything twice.
    for (const name of files.slice(0, Math.ceil(files.length / 2))) {
      target.exec(readFileSync(join(out, "d1", "files", name), "utf8"));
    }
    applyFiles(target, out);
    const first = digestsOf(targetPath, manifest.order);
    applyFiles(target, out);
    target.close();
    assert.deepEqual(digestsOf(targetPath, manifest.order), first);
    assert.deepEqual(first, digestsOf(join(out, "snapshot", "work.sqlite"), manifest.order));
  });

  test("yabancı anahtar sırası ve döngü kırıcı sütunlar", () => {
    const pos = Object.fromEntries(manifest.order.map((t, i) => [t, i]));
    assert.ok(pos.brands < pos.contents);
    assert.ok(pos.contents < pos.content_versions);
    assert.ok(pos.content_versions < pos.content_version_slides);
    assert.ok(pos.conversations < pos.messages && pos.messages < pos.agent_runs);
    assert.ok(pos.social_accounts < pos.schedules && pos.content_versions < pos.schedules);
    assert.deepEqual(manifest.deferred.contents, [
      "approved_hash",
      "approved_version_id",
      "current_version_id",
      "source_content_id",
    ]);
    assert.deepEqual(manifest.deferred.messages, ["run_id"]);
    assert.equal(manifest.files.at(-1).phase, "references");
  });

  test("parça sınırları: ifade ve dosya boyutu", async () => {
    const small = tmp("studio-out-");
    const res = await exportCommand(
      options(source, small, { allowActiveWork: true, statementBytes: 4000, chunkBytes: 12_000 }),
      quietCtx(),
    );
    const dir = join(small, "d1", "files");
    let appends = 0;
    for (const f of res.d1Manifest.files) {
      const body = readFileSync(join(dir, f.name), "utf8");
      assert.ok(
        Buffer.byteLength(body) <= 12_000 || f.statements === 1,
        `${f.name} dosya sınırını aşıyor`,
      );
      for (const stmt of body.split(";\n").filter(Boolean)) {
        assert.ok(
          Buffer.byteLength(stmt) + 1 <= 4000,
          `${f.name}: ${Buffer.byteLength(stmt)} bayt ifade`,
        );
        if (/^UPDATE "content_version_slides" SET "html" = "html" \|\|/.test(stmt)) appends++;
      }
    }
    assert.ok(appends > 30, "büyük slayt parçalanarak eklenmeli");
    const targetPath = join(tmp("studio-target-"), "cloud.sqlite");
    const target = createMigratedDb(targetPath);
    applyFiles(target, small);
    target.close();
    assert.deepEqual(
      digestsOf(targetPath, res.d1Manifest.order),
      digestsOf(join(small, "snapshot", "work.sqlite"), res.d1Manifest.order),
    );
  });

  test("yetim satır: --fix-orphans olmadan durur, onunla bırakılır", async () => {
    const other = createSourceFolder();
    tmpRoots.push(other.root);
    other.db.exec("PRAGMA foreign_keys = OFF");
    other.db
      .prepare(
        "INSERT INTO content_version_slides (version_id, position, html, width, height) VALUES ('yok', 0, 'x', 1, 1)",
      )
      .run();
    await assert.rejects(
      exportCommand(options(other, tmp("studio-out-"), { allowActiveWork: true }), quietCtx()),
      /yetim/,
    );
    const res = await exportCommand(
      options(other, tmp("studio-out-"), { allowActiveWork: true, fixOrphans: true }),
      quietCtx(),
    );
    assert.equal(res.d1Manifest.tables.content_version_slides.rows, 2);
    assert.ok(
      res.d1Manifest.adjustments.some(
        (a) => a.table === "content_version_slides" && a.action === "drop" && a.cause === "yetim",
      ),
    );
    other.db.close();
  });

  test("--include-users hesapları da taşır", async () => {
    const o = tmp("studio-out-");
    const res = await exportCommand(
      options(source, o, { allowActiveWork: true, includeUsers: true }),
      quietCtx(),
    );
    assert.ok(res.d1Manifest.order.includes("users"));
    assert.equal(res.d1Manifest.tables.users.rows, 1);
  });

  test("R2 listesi: anahtar, içerik türü, meta veri, çok parçalı nesne", () => {
    const r2 = JSON.parse(readFileSync(join(out, "r2", "manifest.json"), "utf8"));
    const byKey = Object.fromEntries(r2.objects.map((o) => [o.key, o]));
    for (const o of Object.values(OBJECTS)) {
      assert.ok(byKey[o.key], o.key);
      assert.equal(byKey[o.key].size, o.bytes.length);
      assert.deepEqual(byKey[o.key].httpMetadata, o.http);
      assert.deepEqual(byKey[o.key].customMetadata, o.custom);
    }
    assert.equal(byKey[MULTIPART.key].multipart, true);
    assert.equal(byKey[MULTIPART.key].size, MULTIPART.parts[0].length + MULTIPART.parts[1].length);
    assert.equal(
      r2.objects.length,
      Object.keys(OBJECTS).length + 1,
      "yarım yükleme ve sahipsiz blob alınmaz",
    );
    assert.deepEqual(wranglerMetadataFlags(OBJECTS.asset.http), [
      "--content-type",
      "image/png",
      "--cache-control",
      "max-age=60",
    ]);
    const script = readFileSync(join(out, "apply-r2.sh"), "utf8");
    assert.match(script, /--content-type image\/png/);
    assert.match(script, /'studio-media\/brands\/.*boşluklu ad\.txt'/);
    assert.match(script, /--remote/);
  });

  test("--skip-thumbnails küçük resimleri atlar", async () => {
    const o = tmp("studio-out-");
    const res = await exportCommand(
      options(source, o, { allowActiveWork: true, skipThumbnails: true }),
      quietCtx(),
    );
    assert.equal(res.r2Manifest.skippedThumbnails, 1);
    assert.equal(
      res.r2Manifest.objects.some((x) => x.key.startsWith("thumbs/")),
      false,
    );
  });
});

describe("apply / verify / reset (sahte wrangler)", () => {
  test("kuru apply hiçbir komut çalıştırmaz", async () => {
    const out = tmp("studio-out-");
    await exportCommand(options(source, out, { allowActiveWork: true }), quietCtx());
    const target = createMigratedDb(":memory:");
    const fake = fakeWrangler(target);
    const ctx = quietCtx({ exec: fake.exec });
    await applyCommand(options(source, out), ctx);
    assert.equal(fake.calls.length, 0);
    assert.match(
      ctx.lines.join("\n"),
      /npx wrangler d1 execute studio --remote -c .* --file .*0001\.sql --yes/,
    );
    await verifyCommand(options(source, out), ctx);
    await resetCommand(options(source, out, { apply: true }), ctx);
    assert.equal(fake.calls.length, 0, "reset onaysız hiçbir şey silmez");
  });

  test("göç seviyesi uyuşmazsa hiçbir şey yazmadan durur", async () => {
    const out = tmp("studio-out-");
    await exportCommand(options(source, out, { allowActiveWork: true }), quietCtx());
    const target = createMigratedDb(":memory:", { names: migrationFiles().slice(0, -1) });
    const fake = fakeWrangler(target);
    await assert.rejects(
      applyCommand(options(source, out, { apply: true }), quietCtx({ exec: fake.exec })),
      (e) => e instanceof MigrationError && /Göç seviyesi uyuşmuyor/.test(e.message),
    );
    assert.equal(fake.calls.filter((a) => a.includes("--file")).length, 0);
  });

  test("apply → verify aynı; yarıda kalan apply kaldığı yerden sürer; bozulan satır ve nesne bulunur; reset", async () => {
    const out = tmp("studio-out-");
    const exported = await exportCommand(
      options(source, out, { allowActiveWork: true, chunkBytes: 100_000 }),
      quietCtx(),
    );
    assert.ok(exported.d1Manifest.files.length >= 4);
    const target = createMigratedDb(":memory:");
    // The third SQL file fails once.
    let failed = false;
    const fake = fakeWrangler(target, {
      failOn: (args) => {
        if (
          !failed &&
          args.includes("--file") &&
          args[args.indexOf("--file") + 1].endsWith("0003.sql")
        ) {
          failed = true;
          return true;
        }
        return false;
      },
    });
    const opts = options(source, out, { apply: true, concurrency: 2 });
    await assert.rejects(
      applyCommand(opts, quietCtx({ exec: fake.exec })),
      /0003\.sql dosyasında durdu/,
    );
    const before = fake.calls.length;
    const result = await applyCommand(opts, quietCtx({ exec: fake.exec }));
    assert.equal(result.d1Skipped, 2, "uygulanmış iki dosya atlanır");
    assert.equal(result.d1Files, exported.d1Manifest.files.length - 2);
    assert.equal(result.r2Uploaded, exported.r2Manifest.objects.length);
    assert.ok(
      fake.calls.slice(before).every((a) => !a.includes(join(out, "d1", "files", "0001.sql"))),
    );
    const put = fake.objects.get(OBJECTS.asset.key);
    assert.equal(put.contentType, "image/png");
    assert.equal(put.cacheControl, "max-age=60");
    assert.ok(fake.objects.get(MULTIPART.key).bytes.equals(Buffer.concat(MULTIPART.parts)));

    // R2 rerun: everything already uploaded (progress file).
    const again = await applyCommand(
      options(source, out, { apply: true, only: "r2" }),
      quietCtx({ exec: fake.exec }),
    );
    assert.equal(again.r2Uploaded, 0);
    assert.equal(again.r2Skipped, exported.r2Manifest.objects.length);

    const ok = await verifyCommand(
      options(source, out, { apply: true }),
      quietCtx({ exec: fake.exec }),
    );
    assert.equal(ok.ok, true);
    assert.ok(ok.d1.every((r) => r.ok));
    assert.equal(ok.r2.ok, true);
    assert.equal(ok.r2.remoteDigest, ok.r2.localDigest);

    target.prepare("UPDATE brands SET name = 'Bozuk' WHERE id = ?").run(IDS.brandB);
    target.prepare("DELETE FROM conversation_events WHERE seq = 7").run();
    fake.objects.get(OBJECTS.kit.key).bytes = Buffer.from("bozuk");
    const ctx = quietCtx({ exec: fake.exec });
    const bad = await verifyCommand(options(source, out, { apply: true }), ctx);
    assert.equal(bad.ok, false);
    const brands = bad.d1.find((r) => r.table === "brands");
    assert.deepEqual(brands.different, [JSON.stringify([IDS.brandB])]);
    const events = bad.d1.find((r) => r.table === "conversation_events");
    assert.deepEqual(events.missing, [JSON.stringify([IDS.conversation, 7])]);
    assert.deepEqual(
      bad.r2.problems.map((p) => p.key),
      [OBJECTS.kit.key],
    );
    const text = ctx.lines.join("\n");
    assert.match(text, /brands\s+2\s+2\s+FARKLI\s+farklı 1/);
    assert.match(text, /conversation_events\s+30\s+29\s+FARKLI\s+hedefte eksik 1/);
    assert.match(text, /SONUÇ: farklar var/);

    await resetCommand(
      options(source, out, { apply: true, yesDeleteRemoteData: true }),
      quietCtx({ exec: fake.exec }),
    );
    assert.equal(target.prepare("SELECT count(*) AS n FROM brands").get().n, 0);
    assert.equal(target.prepare("SELECT count(*) AS n FROM contents").get().n, 0);
    assert.equal(
      target.prepare("SELECT count(*) AS n FROM tenants").get().n,
      1,
      "varsayılan kiracı kalır",
    );
    assert.equal(fake.objects.size, 0);
  });

  test("hedefte veri varsa --allow-nonempty-target olmadan durur", async () => {
    const out = tmp("studio-out-");
    await exportCommand(options(source, out, { allowActiveWork: true }), quietCtx());
    const target = createMigratedDb(":memory:");
    target.exec(
      "INSERT INTO brands (id, name, slug, default_language, created_at, updated_at) VALUES ('b', 'B', 'b', 'tr', 1, 1)",
    );
    const fake = fakeWrangler(target);
    await assert.rejects(
      applyCommand(
        options(source, out, { apply: true, only: "d1" }),
        quietCtx({ exec: fake.exec }),
      ),
      /Hedefte zaten veri var \(brands: 1\)/,
    );
  });

  test("--rehearse yerel Miniflare hedefini kullanır (--local --persist-to)", async () => {
    const out = tmp("studio-out-");
    await exportCommand(options(source, out, { allowActiveWork: true }), quietCtx());
    const target = createMigratedDb(":memory:");
    const fake = fakeWrangler(target);
    const rehearse = tmp("studio-rehearse-");
    await applyCommand(
      options(source, out, { apply: true, rehearseDir: rehearse }),
      quietCtx({ exec: fake.exec }),
    );
    assert.ok(fake.calls.length > 0);
    for (const args of fake.calls) {
      assert.equal(args.includes("--remote"), false);
      assert.deepEqual(args.slice(args.indexOf("--local"), args.indexOf("--local") + 3), [
        "--local",
        "--persist-to",
        rehearse,
      ]);
    }
  });

  test("S3 yolu: yükleme meta veriyi korur, verify bozulmayı bulur", async () => {
    const out = tmp("studio-out-");
    await exportCommand(options(source, out, { allowActiveWork: true }), quietCtx());
    const s3 = fakeS3();
    const env = {
      R2_ACCOUNT_ID: "acc",
      R2_ACCESS_KEY_ID: "AKID",
      R2_SECRET_ACCESS_KEY: "gizli-anahtar",
    };
    const ctx = quietCtx({ fetch: s3.fetch, env, s3Endpoint: "https://r2.test" });
    await applyCommand(options(source, out, { apply: true, only: "r2" }), ctx);
    assert.equal(s3.objects.get(OBJECTS.asset.key).contentType, "image/png");
    assert.equal(s3.objects.get(OBJECTS.asset.key).meta["x-amz-meta-assetid"], IDS.asset);
    assert.equal(ctx.lines.join("\n").includes("gizli-anahtar"), false, "sır yazdırılmaz");
    const good = await verifyCommand(options(source, out, { apply: true, only: "r2" }), ctx);
    assert.equal(good.ok, true);
    s3.objects.get(OBJECTS.thumb.key).contentType = "image/png";
    s3.objects.delete(OBJECTS.kit.key);
    const bad = await verifyCommand(options(source, out, { apply: true, only: "r2" }), ctx);
    assert.deepEqual(
      bad.r2.problems.map((p) => [p.key, p.problem]),
      [
        [OBJECTS.kit.key, "hedefte yok"],
        [OBJECTS.thumb.key, "içerik türü / özel meta veri farklı"],
      ].sort((a, b) => a[0].localeCompare(b[0])),
    );
  });
});

describe("birimler", () => {
  test("SQL değişmezleri: tırnak, Türkçe, NUL, blob, büyük sayı", () => {
    const db = new DatabaseSync(":memory:");
    db.exec("CREATE TABLE t (a TEXT, b BLOB, c INTEGER, d REAL)");
    const values = ["it's “ğ”\n", new Uint8Array([0, 1, 255]), 9_007_199_254_740_993n, 0.1];
    db.exec(`INSERT INTO t VALUES (${values.map(sqlLiteral).join(", ")})`);
    db.exec(`INSERT INTO t (a) VALUES (${sqlLiteral("a\u0000b")})`);
    const s = db.prepare("SELECT * FROM t");
    s.setReadBigInts(true);
    const [r1] = s.all();
    assert.equal(r1.a, values[0]);
    assert.deepEqual([...r1.b], [0, 1, 255]);
    assert.equal(r1.c, 9_007_199_254_740_993n);
    assert.equal(r1.d, 0.1);
    // node:sqlite cuts text at NUL when reading; the stored bytes are what count.
    assert.equal(
      db.prepare("SELECT hex(a) AS h, typeof(a) AS t FROM t WHERE rowid = 2").get().h,
      "610062",
    );
    assert.equal(db.prepare("SELECT typeof(a) AS t FROM t WHERE rowid = 2").get().t, "text");
    db.close();
  });

  test("tablo sırası: zorunlu döngü hata verir", () => {
    const db = new DatabaseSync(":memory:");
    db.exec("CREATE TABLE a (id TEXT PRIMARY KEY, b_id TEXT NOT NULL REFERENCES b(id))");
    db.exec("CREATE TABLE b (id TEXT PRIMARY KEY, a_id TEXT NOT NULL REFERENCES a(id))");
    assert.throws(() => orderTables(readSchema(db), ["a", "b"]), /döngü/);
    db.close();
  });

  test("argümanlar: pnpm'in -- ayırıcısı, değerler", () => {
    const { command, options: o } = parseArgs([
      "--",
      "export",
      "--out=/tmp/x",
      "--statement-bytes",
      "5000",
      "--apply",
    ]);
    assert.equal(command, "export");
    assert.equal(o.out, "/tmp/x");
    assert.equal(o.statementBytes, 5000);
    assert.equal(o.apply, true);
    assert.throws(() => parseArgs(["plan", "--bilinmeyen"]), /Bilinmeyen seçenek/);
  });

  test("SigV4: AWS belgelerindeki örnek imzalar", () => {
    const creds = {
      accessKeyId: "AKIAIOSFODNN7EXAMPLE",
      secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
      region: "us-east-1",
      amzDate: "20130524T000000Z",
    };
    const empty = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
    const get = signV4({
      ...creds,
      method: "GET",
      path: "/test.txt",
      headers: { host: "examplebucket.s3.amazonaws.com", range: "bytes=0-9" },
      payloadHash: empty,
    });
    assert.equal(get.signature, "f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41");
    const list = signV4({
      ...creds,
      method: "GET",
      path: "/",
      query: { "max-keys": "2", prefix: "J" },
      headers: { host: "examplebucket.s3.amazonaws.com" },
      payloadHash: empty,
    });
    assert.equal(
      list.signature,
      "34b48302e7b5fa45bde8084f4b7868a86f0a534bc59db6670ed5711ef69dc6f7",
    );
  });
});
