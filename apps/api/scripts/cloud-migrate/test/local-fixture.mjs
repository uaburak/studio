// Fixtures of the reverse migration (migrate:local): a fake wrangler whose `--remote` side is a
// "cloud" node:sqlite database and an object map, and whose `--local --persist-to` side writes a
// Miniflare-shaped folder (D1 file named like wrangler names it, R2 index + blob files).
import { createHash, randomBytes, webcrypto } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createMigratedDb, createR2Index } from "./fixture.mjs";

export const D1_FILE = "9ba2b04bf514d9facfd57ed57d849e77241a7adc99d1c1545d06688b43d84248.sqlite";
const R2_INDEX = "0d609a3bc16dbd238c157869b52a3e745ab86c4b51fa812bf446d26219fe5b00.sqlite";

function md5(data) {
  return createHash("md5").update(data).digest("hex");
}

/** Creates `<dir>/v3/d1/…/<D1_FILE>` with every migration (what `d1 migrations apply` does). */
export function migratedPersistFolder(dir) {
  const d1Dir = join(dir, "v3", "d1", "miniflare-D1DatabaseObject");
  mkdirSync(d1Dir, { recursive: true });
  const file = join(d1Dir, D1_FILE);
  if (!existsSync(file)) {
    writeFileSync(join(d1Dir, "metadata.sqlite"), "");
    createMigratedDb(file).close();
  }
  return file;
}

/**
 * `exec` for WranglerTarget. Remote: `d1 execute --command` on `cloudDb`, `r2 object get` from
 * `cloudObjects` (key → Buffer). Local: migrations apply and `r2 object put` into the persist
 * folder. Every call is recorded; a remote write throws (the tool must never make one).
 */
export function fakeLocalWrangler(cloudDb, cloudObjects = new Map()) {
  const calls = [];
  let blobN = 0;
  const exec = async (args) => {
    calls.push(args);
    const flag = (name) => {
      const i = args.indexOf(name);
      return i === -1 ? undefined : args[i + 1];
    };
    const remote = args.includes("--remote");
    const ok = (stdout = Buffer.alloc(0)) => ({ code: 0, stdout, stderr: "" });
    const fail = (stderr) => ({ code: 1, stdout: Buffer.alloc(0), stderr });
    try {
      if (args[0] === "d1" && args[1] === "execute" && remote) {
        if (flag("--file")) throw new Error("bulutta yazma denemesi (--file)");
        const sql = flag("--command");
        if (!/^\s*SELECT/i.test(sql)) throw new Error(`bulutta SELECT olmayan sorgu: ${sql}`);
        const rows = cloudDb
          .prepare(sql)
          .all()
          .map((r) =>
            Object.fromEntries(
              Object.entries(r).map(([k, v]) => [k, v instanceof Uint8Array ? [...v] : v]),
            ),
          );
        return ok(Buffer.from(JSON.stringify([{ results: rows, success: true, meta: {} }])));
      }
      if (args[0] === "d1" && args[1] === "migrations" && args[2] === "apply") {
        if (remote) throw new Error("bulutta göç denemesi");
        migratedPersistFolder(flag("--persist-to"));
        return ok(Buffer.from("migrations applied"));
      }
      if (args[0] === "r2" && args[1] === "object") {
        const path = args[3];
        const key = path.slice(path.indexOf("/") + 1);
        if (args[2] === "get" && remote) {
          const bytes = cloudObjects.get(key);
          return bytes ? ok(bytes) : fail("The specified key does not exist.");
        }
        if (args[2] === "put" && !remote) {
          const dir = flag("--persist-to");
          const bucket = path.slice(0, path.indexOf("/"));
          const indexDir = join(dir, "v3", "r2", "miniflare-R2BucketObject");
          const blobs = join(dir, "v3", "r2", bucket, "blobs");
          mkdirSync(indexDir, { recursive: true });
          mkdirSync(blobs, { recursive: true });
          const indexFile = join(indexDir, R2_INDEX);
          const index = existsSync(indexFile)
            ? new (await import("node:sqlite")).DatabaseSync(indexFile)
            : createR2Index(indexFile);
          const bytes = readFileSync(flag("--file"));
          const blobId = `${String(++blobN).padStart(64, "0")}${randomBytes(8).toString("hex")}`;
          writeFileSync(join(blobs, blobId), bytes);
          index
            .prepare(
              "INSERT OR REPLACE INTO _mf_objects VALUES (?, ?, 'v', ?, ?, 0, '{}', ?, '{}')",
            )
            .run(
              key,
              blobId,
              bytes.length,
              md5(bytes),
              JSON.stringify({ contentType: flag("--content-type") }),
            );
          index.close();
          return ok();
        }
        throw new Error(`beklenmeyen r2 çağrısı: ${args.join(" ")}`);
      }
      return fail(`bilinmeyen komut ${args.join(" ")}`);
    } catch (error) {
      return fail(error.message);
    }
  };
  return { exec, calls };
}

/** Seals a token exactly like apps/api/src/lib/token-vault.ts (WebCrypto, HKDF v2, AAD). */
export async function sealToken(secret, socialAccountId, plaintext) {
  const { subtle } = webcrypto;
  const enc = new TextEncoder();
  const base = await subtle.importKey("raw", enc.encode(secret), "HKDF", false, ["deriveKey"]);
  const key = await subtle.deriveKey(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: enc.encode("studio-token-vault-v2"),
      info: enc.encode("social-account-tokens"),
    },
    base,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt"],
  );
  const iv = webcrypto.getRandomValues(new Uint8Array(12));
  const sealed = await subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: enc.encode(`social_account_token:${socialAccountId}`) },
    key,
    enc.encode(plaintext),
  );
  return {
    ciphertext: Buffer.from(sealed).toString("base64"),
    iv: Buffer.from(iv).toString("base64"),
  };
}
