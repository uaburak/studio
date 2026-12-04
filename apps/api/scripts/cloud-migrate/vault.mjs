// Vault check of the reverse migration: can this Mac's token vault key open one social account
// token taken from the cloud? The answer is only yes / no: the key and the token are never
// printed, logged or written anywhere, and the decrypted text is dropped at once.
//
// Where the Mac's key is (apps/desktop/src/main/host/secrets.ts): `host-secrets.json` in the
// Studio folder holds `vault-key` (TOKEN_ENCRYPTION_KEY) sealed with Electron's safeStorage, whose
// password is the Keychain item "Studio Safe Storage" (account "Studio Key"). Without Keychain
// access the app keeps it as a plain 0600 file `vault-key` instead. The token format is
// apps/api/src/lib/token-vault.ts (AES-256-GCM, HKDF-SHA256, row-bound additional data).

import { execFile } from "node:child_process";
import { createDecipheriv, hkdfSync, pbkdf2Sync } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

export const KEYCHAIN_SERVICE = "Studio Safe Storage";
export const KEYCHAIN_ACCOUNT = "Studio Key";
const MIN_KEY_LENGTH = 32;
const HKDF_INFO = "social-account-tokens";
const SALT_V2 = "studio-token-vault-v2";
const SALT_V1 = "studio-token-vault-v1";
const LEGACY_DEV_SECRET = "studio-local-dev-vault";

/** Electron safeStorage on macOS (Chromium os_crypt "v10"): AES-128-CBC, PBKDF2-SHA1 key. */
export function openSafeStorage(sealed, password) {
  const data = Buffer.from(sealed, "base64");
  if (data.subarray(0, 3).toString("latin1") !== "v10") {
    throw new Error("safeStorage biçimi tanınmadı");
  }
  const key = pbkdf2Sync(password, "saltysalt", 1003, 16, "sha1");
  const decipher = createDecipheriv("aes-128-cbc", key, Buffer.alloc(16, 0x20));
  return Buffer.concat([decipher.update(data.subarray(3)), decipher.final()]).toString("utf8");
}

/** The Keychain password of safeStorage (`security` may ask the owner to allow it). */
export function keychainPassword({ timeoutMs = 60_000 } = {}) {
  return new Promise((resolve, reject) => {
    execFile(
      "/usr/bin/security",
      ["find-generic-password", "-w", "-s", KEYCHAIN_SERVICE, "-a", KEYCHAIN_ACCOUNT],
      { timeout: timeoutMs, encoding: "utf8" },
      (error, stdout) => {
        if (error)
          reject(new Error("Anahtar Zinciri parolası alınamadı (izin verilmedi ya da süre doldu)"));
        else resolve(stdout.replace(/\n$/, ""));
      },
    );
  });
}

function validKey(value) {
  const text = value?.trim();
  return text && text.length >= MIN_KEY_LENGTH ? text : null;
}

/**
 * The Mac's vault key: `{ key, source }`, or `{ key: null, reason }`.
 * Order: TOKEN_ENCRYPTION_KEY in the environment, the plain `vault-key` file, then
 * `host-secrets.json` through the Keychain (only with `keychain: true`: macOS may show a prompt).
 */
export async function resolveVaultKey({ env = process.env, studioDir, keychain, readPassword }) {
  const fromEnv = validKey(env.TOKEN_ENCRYPTION_KEY);
  if (fromEnv) return { key: fromEnv, source: "TOKEN_ENCRYPTION_KEY ortam değişkeni" };
  const plainFile = join(studioDir, "vault-key");
  if (existsSync(plainFile)) {
    const plain = validKey(readFileSync(plainFile, "utf8"));
    if (plain) return { key: plain, source: "vault-key dosyası" };
  }
  const sealedFile = join(studioDir, "host-secrets.json");
  let sealed = null;
  try {
    sealed = JSON.parse(readFileSync(sealedFile, "utf8"))["vault-key"] ?? null;
  } catch {
    sealed = null;
  }
  if (!sealed) return { key: null, reason: `Mac'in kasa anahtarı bulunamadı (${studioDir})` };
  if (!keychain) {
    return {
      key: null,
      reason:
        "anahtar host-secrets.json'da Anahtar Zinciri ile mühürlü; --vault-keychain ile deneyin (macOS izin sorabilir)",
    };
  }
  try {
    const password = await (readPassword ?? keychainPassword)();
    const key = validKey(openSafeStorage(sealed, password));
    if (!key) return { key: null, reason: "mühürlü anahtar açıldı ama geçersiz" };
    return { key, source: "host-secrets.json (Anahtar Zinciri)" };
  } catch (error) {
    return { key: null, reason: error.message };
  }
}

function tryOpen(secret, salt, row) {
  const key = Buffer.from(hkdfSync("sha256", Buffer.from(secret, "utf8"), salt, HKDF_INFO, 32));
  const data = Buffer.from(row.ciphertext, "base64");
  if (data.length < 17) return false;
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(row.iv, "base64"));
    decipher.setAAD(Buffer.from(`social_account_token:${row.social_account_id}`, "utf8"));
    decipher.setAuthTag(data.subarray(data.length - 16));
    decipher.update(data.subarray(0, data.length - 16));
    decipher.final();
    return true;
  } catch {
    return false;
  }
}

/** True when `secret` opens the sealed token of `row` (a social_account_tokens row). */
export function canOpenAccountToken(secret, row) {
  if (Number(row.key_version ?? 1) >= 2) return tryOpen(secret, SALT_V2, row);
  return [secret, LEGACY_DEV_SECRET].some((s) => tryOpen(s, SALT_V1, row));
}

/** The first token row (per-install key rows first) of a node:sqlite database, or null. */
export function firstTokenRow(db) {
  return (
    db
      .prepare(
        "SELECT social_account_id, ciphertext, iv, key_version FROM social_account_tokens " +
          "ORDER BY key_version DESC, social_account_id LIMIT 1",
      )
      .get() ?? null
  );
}

/**
 * The check: `{ result: "evet" | "hayır" | "denetlenemedi", detail }`. `row` comes from the
 * caller (target D1 or the cloud); nothing secret is part of the answer.
 */
export async function vaultCheck(row, keyOptions) {
  if (!row)
    return { result: "denetlenemedi", detail: "social_account_tokens tablosunda satır yok" };
  const { key, source, reason } = await resolveVaultKey(keyOptions);
  if (!key) return { result: "denetlenemedi", detail: reason };
  const ok = canOpenAccountToken(key, row);
  return {
    result: ok ? "evet" : "hayır",
    detail: ok
      ? `bir hesap token'ı Mac'in kasa anahtarıyla çözüldü (anahtar: ${source})`
      : `token Mac'in kasa anahtarıyla çözülemedi (anahtar: ${source}); bulutun TOKEN_ENCRYPTION_KEY'i farklı: hesaplar Mac'te yeniden bağlanmalı`,
  };
}
