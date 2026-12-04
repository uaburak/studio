// Tests of the reverse migration (migrate:local) on fake data: a "cloud" node:sqlite database and
// object map behind a fake wrangler / fake S3, and Miniflare-shaped target folders on disk.
import assert from "node:assert/strict";
import { createCipheriv, createHash, pbkdf2Sync } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, describe, test } from "node:test";
import { parseLocalArgs } from "../local-cli.mjs";
import {
  checkLiteral,
  defaultLocalOptions,
  localApplyCommand,
  localExportCommand,
  localPlanCommand,
  localVerifyCommand,
  sample,
} from "../local-commands.mjs";
import { localTableDecision } from "../policy.mjs";
import { MigrationError } from "../util.mjs";
import { canOpenAccountToken, openSafeStorage, resolveVaultKey } from "../vault.mjs";
import { createMigratedDb, fakeS3, fillSourceDb, IDS, insert, OBJECTS } from "./fixture.mjs";
import { fakeLocalWrangler, migratedPersistFolder, sealToken } from "./local-fixture.mjs";

const VAULT_KEY = "a".repeat(20) + "B".repeat(24);
const TOKEN = "EAAG-gizli-erisim-tokeni";
const T = 1_795_000_000_000;
const OLD_USER = "0190a000-0000-7000-8000-0000000000ff";
const OLD_BRAND = "0190a000-0000-7000-8000-0000000000ee";

const roots = [];
function tmp(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  roots.push(dir);
  return dir;
}
after(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});

function ctxOf(exec, extra = {}) {
  const lines = [];
  return { lines, log: (l) => lines.push(l), exec, env: {}, ...extra };
}

/** The cloud: every migration, the shared fixture rows, a real sealed token, a cloud session. */
async function makeCloud() {
  const dir = tmp("studio-cloud-");
  const db = createMigratedDb(join(dir, "cloud.sqlite"));
  fillSourceDb(db);
  const sealed = await sealToken(VAULT_KEY, IDS.account, TOKEN);
  db.prepare(
    "UPDATE social_account_tokens SET ciphertext = ?, iv = ? WHERE social_account_id = ?",
  ).run(sealed.ciphertext, sealed.iv, IDS.account);
  insert(db, "user_sessions", {
    id: "s-cloud",
    user_id: IDS.user,
    token_hash: "cloud-hash",
    device_name: "web",
    created_at: T,
    last_seen_at: T,
    expires_at: T + 1,
  });
  const objects = new Map([
    [OBJECTS.asset.key, OBJECTS.asset.bytes],
    [OBJECTS.kit.key, OBJECTS.kit.bytes],
  ]);
  return { db, objects, sealed };
}

/** A target that already holds old Mac data (the live Mac's situation). */
function makeOldTarget(dir) {
  const file = migratedPersistFolder(dir);
  const db = new DatabaseSync(file);
  insert(db, "devices", {
    id: "dev-mac",
    name: "Eski iPhone",
    platform: "ios",
    token_hash: "d",
    created_at: T,
  });
  insert(db, "users", {
    id: OLD_USER,
    tenant_id: "00000000-0000-7000-8000-000000000001",
    email: "eski@example.test",
    name: "Eski",
    role: "owner",
    created_at: T,
    updated_at: T,
  });
  insert(db, "user_sessions", {
    id: "s-old",
    user_id: OLD_USER,
    token_hash: "old-hash",
    device_name: "mac",
    created_at: T,
    last_seen_at: T,
    expires_at: T + 1,
  });
  insert(db, "brands", { id: OLD_BRAND, name: "Eski", slug: "eski", created_at: T, updated_at: T });
  insert(db, "jobs", {
    id: "job-old-queued",
    type: "content.generate",
    status: "queued",
    payload: "{}",
    created_at: T,
    updated_at: T,
  });
  insert(db, "app_meta", { key: "mac_routes", value: '{"lan":"yerel"}', updated_at: T });
  db.close();
  return file;
}

function options(out, extra = {}) {
  return { ...defaultLocalOptions(), out, source: tmp("studio-src-"), ...extra };
}

function remoteWrites(calls) {
  return calls.filter(
    (a) =>
      a.includes("--remote") &&
      (a.includes("--file") || a[2] === "put" || a[2] === "delete" || a[1] === "migrations"),
  );
}

describe("migrate:local — wrangler yolu (S3 anahtarı yok)", () => {
  let cloud;
  let fake;
  let out;
  let target;
  before(async () => {
    cloud = await makeCloud();
    fake = fakeLocalWrangler(cloud.db, cloud.objects);
    out = tmp("studio-out-");
    target = join(out, "prova");
    makeOldTarget(target);
  });

  test("plan buluttan sayar, hiçbir şey yazmaz, kasa denetimi evet", async () => {
    const ctx = ctxOf(fake.exec, { env: { TOKEN_ENCRYPTION_KEY: VAULT_KEY } });
    const res = await localPlanCommand(options(out), ctx);
    assert.equal(res.ok, true);
    const text = ctx.lines.join("\n");
    assert.match(text, /Göç seviyesi aynı/);
    assert.match(text, /KASA DENETİMİ: EVET/);
    assert.match(text, /user_sessions/);
    assert.ok(!text.includes(VAULT_KEY) && !text.includes(TOKEN), "anahtar / token yazılmadı");
    assert.equal(existsSync(join(out, "manifest.json")), false);
    assert.deepEqual(remoteWrites(fake.calls), []);
  });

  test("export: kopya + medya; işler süzülür, oturumlar alınmaz", async () => {
    const ctx = ctxOf(fake.exec);
    const res = await localExportCommand(options(out), ctx);
    assert.equal(res.ok, true, ctx.lines.join("\n"));
    const { d1, r2 } = res.manifest;
    assert.equal(d1.tables.jobs.rows, 1);
    assert.equal(d1.tables.users.rows, 1);
    assert.equal(d1.tables.social_account_tokens.rows, 1);
    assert.equal(d1.tables.app_meta.rows, 2); // special_days.overrides + yeni.anahtar
    for (const t of ["user_sessions", "worker_tokens", "oauth_flows", "rate_limits", "devices"]) {
      assert.equal(d1.tables[t], undefined, t);
      assert.ok(d1.kept[t], t);
    }
    // Cloud rows pointing at jobs that are not taken (running / queued) lose that link.
    assert.ok(d1.fixes.some((f) => f.parent === "jobs" && f.action === "NULL yapıldı"));
    assert.equal(r2.keySource, "d1");
    assert.deepEqual(
      r2.objects.map((o) => o.key).sort(),
      [OBJECTS.asset.key, OBJECTS.kit.key].sort(),
    );
    assert.equal(
      r2.objects.find((o) => o.key === OBJECTS.asset.key).httpMetadata.contentType,
      "image/png",
    );
    // Sealed columns are byte for byte the cloud's.
    const copy = new DatabaseSync(d1.copyFile, { readOnly: true });
    const row = copy.prepare("SELECT ciphertext, iv FROM social_account_tokens").get();
    copy.close();
    assert.deepEqual({ ...row }, cloud.sealed);
    assert.deepEqual(remoteWrites(fake.calls), []);
  });

  test("apply kuru: hiçbir şey yazmaz", async () => {
    const before = fake.calls.length;
    const ctx = ctxOf(fake.exec);
    const res = await localApplyCommand(options(out), ctx);
    assert.equal(res.dry, true);
    assert.equal(fake.calls.length, before);
  });

  test("apply --apply: aynalama, Mac'e özgü satırlar kalır, kırık bağlantı düzeltilir", async () => {
    const ctx = ctxOf(fake.exec);
    const res = await localApplyCommand(options(out, { apply: true }), ctx);
    assert.equal(res.ok, true, ctx.lines.join("\n"));
    const file = join(target, "v3", "d1", "miniflare-D1DatabaseObject");
    const db = new DatabaseSync(
      join(
        file,
        readdirSync(file).find((n) => n.startsWith("9ba2") && n.endsWith(".sqlite")),
      ),
      { readOnly: true },
    );
    const all = (sql) => db.prepare(sql).all();
    assert.deepEqual(
      all("SELECT id FROM devices").map((r) => r.id),
      ["dev-mac"],
    );
    assert.deepEqual(
      all("SELECT id FROM jobs").map((r) => r.id),
      [IDS.jobDone],
    );
    assert.equal(all(`SELECT id FROM brands WHERE id = '${OLD_BRAND}'`).length, 0);
    assert.equal(
      all("SELECT value FROM app_meta WHERE key = 'mac_routes'")[0].value,
      '{"lan":"yerel"}',
    );
    assert.equal(all("SELECT id FROM user_sessions").length, 0); // old user gone → session removed
    assert.equal(all("SELECT id FROM users")[0].id, IDS.user);
    db.close();
    const fixed = res.d1.fixes.find((f) => f.table === "user_sessions");
    assert.equal(fixed.action, "silindi");
    assert.equal(res.r2.put, 2);
    assert.deepEqual(remoteWrites(fake.calls), []);
    // A second apply skips the media already there.
    const again = await localApplyCommand(options(out, { apply: true }), ctxOf(fake.exec));
    assert.equal(again.r2.put, 0);
    assert.equal(again.r2.skipped, 2);
  });

  test("verify: bulutla aynı; kasa evet / hayır / denetlenemedi", async () => {
    let ctx = ctxOf(fake.exec, { env: { TOKEN_ENCRYPTION_KEY: VAULT_KEY } });
    let res = await localVerifyCommand(options(out), ctx);
    assert.equal(res.ok, true, ctx.lines.join("\n"));
    assert.ok(res.d1.every((r) => r.cloudOk && r.copyOk));
    assert.equal(res.r2.count, 2);
    assert.equal(res.vault.result, "evet");
    assert.ok(!ctx.lines.join("\n").includes(VAULT_KEY));
    ctx = ctxOf(fake.exec, { env: { TOKEN_ENCRYPTION_KEY: "z".repeat(44) } });
    res = await localVerifyCommand(options(out), ctx);
    assert.equal(res.vault.result, "hayır");
    res = await localVerifyCommand(options(out), ctxOf(fake.exec));
    assert.equal(res.vault.result, "denetlenemedi");
  });

  test("verify: export'tan sonra bulut değişirse fark gösterir", async () => {
    insert(cloud.db, "brands", {
      id: "yeni-marka",
      name: "Yeni",
      slug: "yeni",
      created_at: T,
      updated_at: T,
    });
    const ctx = ctxOf(fake.exec);
    const res = await localVerifyCommand(options(out), ctx);
    assert.equal(res.ok, false);
    const brands = res.d1.find((r) => r.table === "brands");
    assert.equal(brands.cloudOk, false);
    assert.equal(brands.copyOk, true);
    assert.deepEqual(brands.extra, ['["yeni-marka"]']);
    cloud.db.prepare("DELETE FROM brands WHERE id = 'yeni-marka'").run();
  });
});

describe("migrate:local — S3 yolu ve medya önbelleği", () => {
  test("S3 listeleme + GET; önbellekteki dosya MD5 tutunca kullanılır; --limit örneklem", async () => {
    const cloud = await makeCloud();
    const s3 = fakeS3();
    for (const o of Object.values(OBJECTS)) {
      s3.objects.set(o.key, {
        bytes: o.bytes,
        contentType: o.http.contentType,
        meta: Object.fromEntries(
          Object.entries(o.custom).map(([k, v]) => [`x-amz-meta-${k.toLowerCase()}`, v]),
        ),
      });
    }
    const fake = fakeLocalWrangler(cloud.db, new Map());
    const out = tmp("studio-out-s3-");
    const opts = options(out);
    // The Mac's media cache holds the asset's file (cloud mode's /api/assets/{id}/content).
    const scope = join(opts.source, "desktop", "media-cache", "abc");
    mkdirSync(scope, { recursive: true });
    const name = createHash("sha256").update(`/api/assets/${IDS.asset}/content?`).digest("hex");
    writeFileSync(join(scope, `${name}.bin`), OBJECTS.asset.bytes);
    writeFileSync(join(scope, `${name}.json`), "{}");
    const env = { R2_ACCOUNT_ID: "acc", R2_ACCESS_KEY_ID: "id", R2_SECRET_ACCESS_KEY: "secret" };
    const ctx = ctxOf(fake.exec, { env, fetch: s3.fetch, s3Endpoint: "https://r2.test" });
    const res = await localExportCommand(opts, ctx);
    assert.equal(res.ok, true, ctx.lines.join("\n"));
    const { r2 } = res.manifest;
    assert.equal(r2.keySource, "s3-listeleme");
    assert.equal(r2.count, Object.keys(OBJECTS).length);
    assert.equal(r2.sources.önbellek, 1);
    const thumb = r2.objects.find((o) => o.key === OBJECTS.thumb.key);
    assert.deepEqual(thumb.customMetadata, { assetid: IDS.asset, width: "256" });
    assert.ok(!s3.requests.some((r) => ["PUT", "DELETE"].includes(r.method)), "bulutta yazma yok");
    const limited = await localExportCommand({ ...opts, limit: 2, only: "r2" }, ctx);
    assert.equal(limited.manifest.r2.count, 2);
    assert.equal(limited.manifest.r2.sampled, true);
    // Apply + verify on the sample.
    await localApplyCommand({ ...opts, apply: true }, ctx);
    const v = await localVerifyCommand(
      opts,
      ctxOf(fake.exec, { env, fetch: s3.fetch, s3Endpoint: "https://r2.test" }),
    );
    assert.equal(v.r2.ok, true);
    assert.equal(v.r2.count, 2);
    assert.equal(v.r2.cloudCount, Object.keys(OBJECTS).length);
  });
});

describe("migrate:local — canlı hedef korumaları", () => {
  test("Studio açıkken (host.lock) canlı klasöre yazmaz; kapalıyken önce yedek alır", async () => {
    const cloud = await makeCloud();
    const fake = fakeLocalWrangler(cloud.db, cloud.objects);
    const out = tmp("studio-out-live-");
    const source = tmp("studio-live-");
    const opts = { ...defaultLocalOptions(), out, source, target: "live", only: "d1" };
    await localExportCommand({ ...opts, target: "scratch" }, ctxOf(fake.exec));
    makeOldTarget(join(source, "api", "state"));
    writeFileSync(join(source, "host.lock"), "1");
    await assert.rejects(
      localApplyCommand({ ...opts, apply: true }, ctxOf(fake.exec)),
      (e) => e instanceof MigrationError && /Studio açık/.test(e.message),
    );
    assert.equal(
      readdirSync(out).some((n) => n.startsWith("yedek-")),
      false,
    );
    rmSync(join(source, "host.lock"));
    const ctx = ctxOf(fake.exec);
    const res = await localApplyCommand({ ...opts, apply: true }, ctx);
    assert.equal(res.ok, true);
    const backup = readdirSync(out).find((n) => n.startsWith("yedek-"));
    assert.ok(backup);
    const old = new DatabaseSync(
      join(
        out,
        backup,
        "v3",
        "d1",
        "miniflare-D1DatabaseObject",
        readdirSync(join(out, backup, "v3", "d1", "miniflare-D1DatabaseObject")).find(
          (n) => n.startsWith("9ba2") && n.endsWith(".sqlite"),
        ),
      ),
      { readOnly: true },
    );
    assert.equal(
      old.prepare(`SELECT count(*) AS n FROM brands WHERE id = '${OLD_BRAND}'`).get().n,
      1,
    );
    old.close();
  });

  test("--target live ile --target-dir birlikte reddedilir; varsayılan hedef prova", () => {
    assert.throws(
      () => parseLocalArgs(["apply", "--target", "live", "--target-dir", "/x"]),
      MigrationError,
    );
    const { command, options: o } = parseLocalArgs(["apply", "--", "--limit", "5"]);
    assert.equal(command, "apply");
    assert.equal(o.target, "scratch");
    assert.equal(o.apply, false);
    assert.equal(o.limit, 5);
  });
});

describe("migrate:local — parçalar", () => {
  test("politika: hariç tutulanlar ve aynalama kapsamı", () => {
    for (const t of ["user_sessions", "worker_tokens", "oauth_flows", "rate_limits"]) {
      assert.equal(localTableDecision(t).migrate, false);
    }
    assert.equal(localTableDecision("users").migrate, true);
    assert.equal(localTableDecision("user_brands").migrate, true);
    assert.equal(localTableDecision("d1_migrations"), null);
    assert.match(localTableDecision("app_meta").keepLocal, /mac_routes/);
    assert.equal(localTableDecision("tablo_yok").flagged, true);
  });

  test("checkLiteral yalnızca quote() biçimini kabul eder", () => {
    for (const ok of ["NULL", "12", "-3", "1.5", "2.0e+20", "'a''b'", "X'00FF'", "''"]) {
      assert.equal(checkLiteral(ok, "t"), ok);
    }
    for (const bad of ["1); DROP TABLE x; --", "'a'||'b'", "abs(1)", "'açık", 5]) {
      assert.throws(() => checkLiteral(bad, "t"), MigrationError);
    }
  });

  test("sample eşit aralıklı seçer", () => {
    const items = Array.from({ length: 10 }, (_, i) => i);
    assert.deepEqual(sample(items, 5), [0, 2, 4, 6, 8]);
    assert.equal(sample(items, null), items);
  });

  test("safeStorage (v10) açılır; Anahtar Zinciri yolu anahtarı yazdırmaz", async () => {
    const password = "keychain-parolasi";
    const key = pbkdf2Sync(password, "saltysalt", 1003, 16, "sha1");
    const c = createCipheriv("aes-128-cbc", key, Buffer.alloc(16, 0x20));
    const sealed = Buffer.concat([
      Buffer.from("v10"),
      c.update(VAULT_KEY, "utf8"),
      c.final(),
    ]).toString("base64");
    assert.equal(openSafeStorage(sealed, password), VAULT_KEY);
    const dir = tmp("studio-secrets-");
    writeFileSync(join(dir, "host-secrets.json"), JSON.stringify({ "vault-key": sealed }));
    const without = await resolveVaultKey({ env: {}, studioDir: dir, keychain: false });
    assert.equal(without.key, null);
    assert.match(without.reason, /--vault-keychain/);
    const withKc = await resolveVaultKey({
      env: {},
      studioDir: dir,
      keychain: true,
      readPassword: async () => password,
    });
    assert.equal(withKc.key, VAULT_KEY);
    writeFileSync(join(dir, "vault-key"), VAULT_KEY);
    assert.equal((await resolveVaultKey({ env: {}, studioDir: dir })).source, "vault-key dosyası");
  });

  test("canOpenAccountToken token-vault biçimini açar, yanlış hesapta açmaz", async () => {
    const sealed = await sealToken(VAULT_KEY, "hesap-1", TOKEN);
    const row = { social_account_id: "hesap-1", key_version: 2, ...sealed };
    assert.equal(canOpenAccountToken(VAULT_KEY, row), true);
    assert.equal(canOpenAccountToken(VAULT_KEY, { ...row, social_account_id: "hesap-2" }), false);
    assert.equal(canOpenAccountToken("y".repeat(44), row), false);
  });
});
