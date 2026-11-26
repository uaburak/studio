#!/usr/bin/env node
// Buluttaki Studio'da bir marka için müşteri hesabı açar ve tek kullanımlık davet üretir.
//
//   node apps/api/scripts/create-client-invite.mjs [--url https://studio-api.burakkoc.net]
//                                                  [--brand Gituar] [--name "Gituar"] [--email ...]
//
// Sahip e-postasını ve parolasını terminalde sorar (parola görünmez, hiçbir yere yazılmaz), kısa
// bir oturum açar, müşteriyi oluşturur, oturumu kapatır. Davet bağlantısı panoya kopyalanır
// (Evrensel Pano ile iPhone'a yapıştırılabilir) ve terminalde karekod olarak gösterilir: iPhone
// kamerasıyla okutunca "Studio Müşteri" daveti açar. Davet 72 saat geçerli ve tek kullanımlıktır.

import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

function arg(name, fallback) {
  const i = process.argv.indexOf(name);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

const url = arg("--url", "https://studio-api.burakkoc.net").replace(/\/+$/, "");

function ask(question, { hidden = false, fallback = "" } = {}) {
  return new Promise((resolve) => {
    const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    if (hidden) {
      rl._writeToOutput = (text) => {
        if (text.includes(question) || text === "\n" || text === "\r\n") rl.output.write(text);
      };
    }
    rl.question(question, (answer) => {
      rl.close();
      if (hidden) process.stdout.write("\n");
      resolve(answer.trim() || fallback);
    });
  });
}

async function call(method, path, token, body) {
  const response = await fetch(`${url}${path}`, {
    method,
    headers: {
      "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await response.json().catch(() => ({}));
  return { status: response.status, ok: response.ok, data };
}

function showQR(text) {
  try {
    const require = createRequire(
      join(dirname(fileURLToPath(import.meta.url)), "../../desktop/package.json"),
    );
    const qrcode = require("qrcode-generator");
    const qr = qrcode(0, "M");
    qr.addData(text);
    qr.make();
    const n = qr.getModuleCount();
    const dark = (r, c) => r >= 0 && c >= 0 && r < n && c < n && qr.isDark(r, c);
    const lines = [];
    for (let r = -2; r < n + 2; r += 2) {
      let line = "";
      for (let c = -2; c < n + 2; c++) {
        const top = dark(r, c);
        const bottom = dark(r + 1, c);
        line += top && bottom ? " " : top ? "▄" : bottom ? "▀" : "█";
      }
      lines.push(line);
    }
    console.log(lines.join("\n"));
  } catch {
    // No QR library: the link and the clipboard are enough.
  }
}

async function main() {
  console.log(`Studio bulut API'si: ${url}`);
  const ownerEmail = await ask("Sahip e-postası: ");
  const password = await ask("Sahip parolası (ekranda görünmez): ", { hidden: true });
  const login = await call("POST", "/api/auth/login", null, {
    email: ownerEmail,
    password,
    deviceName: "Davet aracı",
    platform: "macos",
  });
  if (!login.ok || !login.data.token) {
    console.error(
      `Giriş olmadı (${login.status}): ${login.data.error?.message ?? "bilinmeyen hata"}`,
    );
    process.exit(1);
  }
  const token = login.data.token;
  try {
    const brands = await call("GET", "/api/brands", token);
    const list = brands.data.items ?? brands.data;
    if (!Array.isArray(list) || list.length === 0) throw new Error("Marka listesi okunamadı.");
    const wanted =
      arg("--brand", "") || (await ask(`Marka (${list.map((b) => b.name).join(", ")}): `));
    const brand = list.find(
      (b) => b.name.toLocaleLowerCase("tr") === wanted.toLocaleLowerCase("tr"),
    );
    if (!brand) throw new Error(`"${wanted}" adlı marka yok.`);
    const name =
      arg("--name", "") ||
      (await ask(`Müşterinin adı [${brand.name}]: `, { fallback: brand.name }));
    const email = arg("--email", "") || (await ask("Müşterinin e-postası (giriş adı olur): "));
    if (!email.includes("@")) throw new Error("Geçerli bir e-posta gerekli.");

    const created = await call("POST", "/api/users", token, {
      name,
      email,
      role: "client",
      brandIds: [brand.id],
    });
    if (!created.ok || !created.data.invite?.token) {
      throw new Error(
        `Müşteri açılamadı (${created.status}): ${created.data.error?.message ?? "bilinmeyen hata"}`,
      );
    }
    const link = `studio-client://invite?token=${encodeURIComponent(created.data.invite.token)}`;
    spawnSync("pbcopy", { input: link });
    console.log(`\nMüşteri açıldı: ${name} <${email}> · ${brand.name}`);
    console.log(
      `Davet ${new Date(created.data.invite.expiresAt).toLocaleString("tr-TR")} tarihine kadar geçerli, tek kullanımlık.`,
    );
    console.log(
      "Bağlantı panoya kopyalandı. iPhone kamerasıyla bu karekodu okut ya da bağlantıyı yapıştır:\n",
    );
    showQR(link);
    console.log(`\n${link}\n`);
  } finally {
    await call("POST", "/api/auth/logout", token).catch(() => {});
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
