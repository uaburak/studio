#!/usr/bin/env node
// Bir marka paketini (logolar, palet, fontlar, örnek postlar, ürünler, geçmiş Instagram gönderileri
// ve düzenlenebilir Wecra belgeleri) buluttaki Studio markasına aktarır. Çekirdek:
// scripts/brand-bundle/core.mjs (kopya oluşturmaz, yalnızca mevcut API uçları).
//
//   node apps/api/scripts/import-brand-bundle.mjs --brand <marka-kısa-adı> --paket <marka-paketi>/<marka>
//        [--apply] [--onar] [--onaylama] [--yalniz kit,urunler,gonderiler]
//        [--url https://studio-api.burakkoc.net]
//
// Paketteki `kit-notu-urun-postu-duzeni.md` varsa kit notlarına `## Ürün postu düzeni` bölümü olarak
// yazılır (yoksa eklenir, farklıysa yalnız o bölüm güncellenir; Studio her ürün postunun tasarımına
// bu notu ekler).
//
// Varsayılan KURU çalışmadır: yalnızca okur ve ne yapılacağını yazar. `--apply` yazar.
// `--onar`: buluttaki ürünlerin yer tutucu görsellerini ve boş açıklamalarını paketteki ile
// düzeltir (başka hiçbir alana dokunmaz). `--onaylama`: gönderi sürümlerini onaylamaz.
// Instagram/Facebook hesabı bağlanmaz, hiçbir şey yayımlanmaz ya da zamanlanmaz.
//
// Sahip e-postasını ve parolasını terminalde sorar (parola görünmez, yazdırılmaz, diske
// yazılmaz; yalnızca bu çalışma boyunca bellekte, sunucu yeniden doğrulama isterse diye). Kısa bir
// oturum açar, sonunda kapatır.
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { importBundle, summaryLines } from "./brand-bundle/core.mjs";

function arg(name, fallback) {
  const i = process.argv.indexOf(name);
  return i >= 0 && process.argv[i + 1] && !process.argv[i + 1].startsWith("--")
    ? process.argv[i + 1]
    : fallback;
}
const flag = (name) => process.argv.includes(name);

function ask(question, { hidden = false } = {}) {
  return new Promise((done) => {
    const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    if (hidden) {
      rl._writeToOutput = (text) => {
        if (text.includes(question) || text === "\n" || text === "\r\n") rl.output.write(text);
      };
    }
    rl.question(question, (answer) => {
      rl.close();
      if (hidden) process.stdout.write("\n");
      done(answer.trim());
    });
  });
}

/** Diskteki paket klasörü. */
export function folderBundle(dir) {
  const path = (rel) => {
    const p = resolve(dir, rel);
    if (!p.startsWith(resolve(dir))) throw new Error(`Paket dışı yol: ${rel}`);
    return p;
  };
  return {
    exists: (rel) => existsSync(path(rel)),
    readJson: (rel) => JSON.parse(readFileSync(path(rel), "utf8")),
    readText: (rel) => readFileSync(path(rel), "utf8"),
    readBytes: (rel) => new Uint8Array(readFileSync(path(rel))),
    sha256: (bytes) => createHash("sha256").update(bytes).digest("hex"),
  };
}

/** Studio API istemcisi (Bearer oturum; 403 reauth_required → parolayla yeniden doğrulama). */
export function httpApi({ url, token, reauth, fetchImpl = fetch }) {
  async function send(method, path, body, form) {
    for (let attempt = 0; attempt < 2; attempt++) {
      const response = await fetchImpl(`${url}${path}`, {
        method,
        headers: {
          authorization: `Bearer ${token}`,
          ...(form ? {} : body !== undefined ? { "content-type": "application/json" } : {}),
        },
        body: form ?? (body !== undefined ? JSON.stringify(body) : undefined),
      });
      const data = await response.json().catch(() => ({}));
      if (response.ok) return data;
      if (
        response.status === 403 &&
        data?.error?.code === "reauth_required" &&
        attempt === 0 &&
        reauth
      ) {
        await reauth();
        continue;
      }
      const err = new Error(
        `${method} ${path} → ${response.status}: ${data?.error?.message ?? "bilinmeyen hata"}`,
      );
      err.status = response.status;
      throw err;
    }
    throw new Error(`${method} ${path}: yeniden doğrulama sonrası da reddedildi.`);
  }
  return {
    get: (p) => send("GET", p),
    post: (p, b) => send("POST", p, b ?? {}),
    put: (p, b) => send("PUT", p, b),
    patch: (p, b) => send("PATCH", p, b),
    upload: ({ fields, bytes, filename, mimeType }) => {
      const form = new FormData();
      for (const [k, v] of Object.entries(fields)) form.set(k, String(v));
      form.set("file", new Blob([bytes], { type: mimeType }), filename);
      return send("POST", "/api/assets", undefined, form);
    },
  };
}

async function main() {
  const url = arg("--url", "https://studio-api.burakkoc.net").replace(/\/+$/, "");
  const brand = arg("--brand", "");
  const dir = resolve(arg("--paket", brand ? join("marka-paketi", brand) : ""));
  const apply = flag("--apply");
  if (!brand) throw new Error("--brand <marka kısa adı> gerekli.");
  if (!existsSync(join(dir, "gonderiler.json")) && !existsSync(join(dir, "kit/kit.json")))
    throw new Error(`Paket bulunamadı: ${dir}`);
  const only = arg("--yalniz", "");
  const parts = only ? new Set(only.split(",").map((s) => s.trim())) : null;
  const options = {
    kit: !parts || parts.has("kit"),
    urunler: !parts || parts.has("urunler"),
    gonderiler: !parts || parts.has("gonderiler"),
    onar: flag("--onar"),
    onayla: !flag("--onaylama"),
  };

  console.log(`Studio bulut API'si: ${url}`);
  console.log(
    `Paket: ${dir} · Marka: ${brand} · ${apply ? "YAZACAK (--apply)" : "kuru çalışma (yazmaz)"}`,
  );
  const email = await ask("Sahip e-postası: ");
  let password = await ask("Sahip parolası (ekranda görünmez): ", { hidden: true });
  const login = await fetch(`${url}/api/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email, password, deviceName: "Marka paketi aracı", platform: "macos" }),
  });
  const session = await login.json().catch(() => ({}));
  if (!login.ok || !session.token) {
    password = "";
    throw new Error(
      `Giriş olmadı (${login.status}): ${session.error?.message ?? "bilinmeyen hata"}`,
    );
  }
  const token = session.token;
  const api = httpApi({
    url,
    token,
    reauth: async () => {
      const r = await fetch(`${url}/api/auth/reauth`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body: JSON.stringify({ password }),
      });
      if (!r.ok) throw new Error(`Yeniden doğrulama olmadı (${r.status}).`);
    },
  });
  try {
    const summary = await importBundle({
      api,
      bundle: folderBundle(dir),
      brand,
      apply,
      options,
      log: (line) => console.log(line),
    });
    console.log("\nÖzet:");
    for (const line of summaryLines(summary, apply)) console.log(`  ${line}`);
    if (!apply) console.log("\nYazmak için aynı komutu --apply ile çalıştır.");
  } finally {
    password = "";
    await fetch(`${url}/api/auth/logout`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
    }).catch(() => {});
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}
