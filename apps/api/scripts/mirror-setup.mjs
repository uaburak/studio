#!/usr/bin/env node
/**
 * Mac ↔ bulut aynalamasını açar (Mac öncelikli plan, Aşama 6).
 *
 *   node apps/api/scripts/mirror-setup.mjs <e-posta> [--cloud https://studio-api.burakkoc.net]
 *
 * Studio Mac'te yerel kipte açık olmalı. Adımlar:
 *   1. Parola terminalde sorulur (ekranda görünmez). Bulutta sahip olarak giriş, parola doğrulaması.
 *   2. Bulutta "Mac" adlı bir aynalama anahtarı (smt_…) üretilir.
 *   3. Mac'te eski bulut yayıncı ayarı kaldırılır, aynalama bu anahtarla açılır.
 *   4. Bulut oturumu kapatılır.
 * Parola ve anahtarlar hiçbir yere yazdırılmaz ya da kaydedilmez; anahtar yalnızca Mac'in kasasına
 * gider (PUT /api/publishing/mirror).
 */
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const args = process.argv.slice(2);
const email = args.find((a) => !a.startsWith("--"));
const cloudIdx = args.indexOf("--cloud");
const cloud = (cloudIdx >= 0 ? args[cloudIdx + 1] : "https://studio-api.burakkoc.net").replace(
  /\/$/,
  "",
);
if (!email) {
  console.error("Kullanım: node apps/api/scripts/mirror-setup.mjs <e-posta>");
  process.exit(2);
}

const support = join(homedir(), "Library", "Application Support", "Studio");
let local;
try {
  const host = JSON.parse(readFileSync(join(support, "host.json"), "utf8"));
  const secret = readFileSync(join(support, "owner-secret"), "utf8").trim();
  local = { url: `http://127.0.0.1:${host.apiPort}`, secret };
} catch {
  console.error("Studio'nun yerel ayarı okunamadı. Studio açık mı?");
  process.exit(1);
}

function askHidden(prompt) {
  return new Promise((resolve) => {
    const { stdin, stdout } = process;
    stdout.write(prompt);
    let value = "";
    stdin.setRawMode?.(true);
    stdin.resume();
    stdin.setEncoding("utf8");
    const onData = (chunk) => {
      for (const ch of chunk) {
        if (ch === "\r" || ch === "\n" || ch === "\u0004") {
          stdin.setRawMode?.(false);
          stdin.pause();
          stdin.off("data", onData);
          stdout.write("\n");
          resolve(value);
          return;
        }
        if (ch === "\u0003") process.exit(130);
        if (ch === "\u007f") value = value.slice(0, -1);
        else value += ch;
      }
    };
    stdin.on("data", onData);
  });
}

async function call(base, path, { method = "GET", body, headers = {} } = {}) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { "content-type": "application/json", accept: "application/json", ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {}
  return { status: res.status, ok: res.ok, json };
}

function fail(step, r) {
  const msg = r.json?.error?.message ?? r.json?.message ?? `HTTP ${r.status}`;
  console.error(`✗ ${step}: ${msg}`);
  process.exit(1);
}

const health = await call(local.url, "/api/health");
if (!health.ok) fail("Mac'teki Studio'ya ulaşılamadı", health);
if (health.json?.mode === "cloud") {
  console.error("✗ Mac hâlâ bulut kipinde. Önce yerel kipe geçin.");
  process.exit(1);
}
console.log("✓ Mac'teki Studio yerel kipte açık");

const password = await askHidden(`Bulut parolası (${email}): `);
const login = await call(cloud, "/api/auth/login", {
  method: "POST",
  body: { email, password, deviceName: "Mac aynalama kurulumu", platform: "macos" },
});
if (!login.ok) fail("Bulutta giriş", login);
const auth = { authorization: `Bearer ${login.json.token}` };
console.log("✓ Bulutta giriş yapıldı");

try {
  const reauth = await call(cloud, "/api/auth/reauth", {
    method: "POST",
    body: { password },
    headers: auth,
  });
  if (!reauth.ok) fail("Parola doğrulaması", reauth);

  const minted = await call(cloud, "/api/mirror-tokens", {
    method: "POST",
    body: { name: "Mac" },
    headers: auth,
  });
  if (!minted.ok) fail("Aynalama anahtarı üretme", minted);
  console.log("✓ Aynalama anahtarı üretildi (gösterilmiyor)");

  const own = { "x-studio-owner": local.secret };
  const oldCloud = await call(local.url, "/api/publishing/cloud?force=true", {
    method: "DELETE",
    headers: own,
  });
  if (!oldCloud.ok && oldCloud.status !== 404)
    fail("Mac'te eski bulut yayıncı ayarını kaldırma", oldCloud);
  console.log("✓ Mac'te eski bulut yayıncı ayarı kaldırıldı");

  const put = await call(local.url, "/api/publishing/mirror", {
    method: "PUT",
    body: { url: cloud, token: minted.json.token },
    headers: own,
  });
  if (!put.ok) fail("Mac'te aynalamayı açma", put);
  console.log("✓ Aynalama açıldı");

  const status = await call(local.url, "/api/publishing/status", { headers: own });
  if (status.ok) console.log(`  durum: ${JSON.stringify(status.json?.mirror ?? null)}`);
} finally {
  await call(cloud, "/api/auth/logout", { method: "POST", headers: auth }).catch(() => {});
}
