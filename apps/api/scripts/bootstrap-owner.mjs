#!/usr/bin/env node
// Buluttaki Studio API'de ilk sahip hesabını kurar (POST /api/auth/bootstrap, tek seferlik).
//
//   node apps/api/scripts/bootstrap-owner.mjs [--url https://studio-api.burakkoc.net]
//                                             [--token-file ~/.studio-cloud-bootstrap-token]
//
// E-postayı, adı ve parolayı terminalde sorar; parola ekranda görünmez ve hiçbir yere yazılmaz.
// Kurulum token'ı dosyadan okunur (dağıtımda STUDIO_BOOTSTRAP_TOKEN olarak konan değer), ekrana
// yazdırılmaz. Dönen oturum token'ı da yazdırılmaz: Mac uygulamasında Ayarlar → Gelişmiş → Bulut'tan
// aynı e-posta ve parolayla giriş yapılır. Sahip oluştuktan sonra bu uç her zaman 409 döner.

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";

function arg(name, fallback) {
  const i = process.argv.indexOf(name);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

const url = arg("--url", "https://studio-api.burakkoc.net").replace(/\/+$/, "");
const tokenFile = arg("--token-file", join(homedir(), ".studio-cloud-bootstrap-token"));

function ask(question, { hidden = false } = {}) {
  return new Promise((resolve) => {
    const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    if (hidden) {
      // Yazılanı ekrana basma (yalnızca soruyu ve satır sonunu göster).
      rl._writeToOutput = (text) => {
        if (text.includes(question) || text === "\n" || text === "\r\n") rl.output.write(text);
      };
    }
    rl.question(question, (answer) => {
      rl.close();
      if (hidden) process.stdout.write("\n");
      resolve(answer.trim());
    });
  });
}

async function main() {
  let bootstrapToken;
  try {
    bootstrapToken = readFileSync(tokenFile, "utf8").trim();
  } catch {
    console.error(`Kurulum token'ı okunamadı: ${tokenFile}`);
    process.exit(1);
  }
  if (!bootstrapToken) {
    console.error(`Kurulum token'ı boş: ${tokenFile}`);
    process.exit(1);
  }

  console.log(`Studio bulut API'si: ${url}`);
  const email = await ask("E-posta: ");
  const name = await ask("Ad: ");
  const password = await ask("Parola (en az 10 karakter, ekranda görünmez): ", { hidden: true });
  const again = await ask("Parola (tekrar): ", { hidden: true });
  if (password !== again) {
    console.error("Parolalar aynı değil; hiçbir şey gönderilmedi.");
    process.exit(1);
  }
  if (password.length < 10) {
    console.error("Parola en az 10 karakter olmalı; hiçbir şey gönderilmedi.");
    process.exit(1);
  }

  const response = await fetch(`${url}/api/auth/bootstrap`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      bootstrapToken,
      email,
      name,
      password,
      deviceName: "Kurulum",
      platform: "macos",
    }),
  });
  const body = await response.json().catch(() => ({}));
  if (response.ok) {
    console.log(`Sahip hesabı kuruldu: ${body.user?.email ?? email}`);
    console.log(
      "Şimdi Mac'teki Studio'da Ayarlar → Gelişmiş → Bulut'tan bu e-posta ve parolayla giriş yap.",
    );
    console.log(`Kurulum token'ı artık işe yaramaz; istersen sil: rm ${tokenFile}`);
    return;
  }
  if (response.status === 409) {
    console.error("Bu bulutta zaten bir sahip hesabı var; kurulum yalnızca bir kez yapılır.");
  } else {
    console.error(`Kurulamadı (${response.status}): ${body.error?.message ?? "bilinmeyen hata"}`);
  }
  process.exit(1);
}

await main();
