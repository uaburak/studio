// Accounts opened with a username and a password (2026-12-04, packages/contract auth.ts
// "USERNAMES"): the field checks the forms share (Ayarlar → Kullanıcılar, Marka → Kullanıcılar),
// how an account's sign-in name is shown, and where accounts may be created at all.
//
// Mac-first (docs/raporlar/2026-12-04/MAC-ONCELIKLI-PLAN.md): accounts belong to the Mac and are
// mirrored to the cloud; one made in the cloud never comes back. So the web app and a Mac in
// cloud mode show no account-creation UI (the API itself behaves as before).
import { AUTH_PASSWORD_MIN, type User, Username } from "@studio/contract";
import type { HostSnapshot } from "../../../shared/ipc.ts";
import { isCloudMode } from "../../lib/cloud-mode.ts";
import { isWeb } from "../../lib/platform.ts";

export const PASSWORD_MIN = AUTH_PASSWORD_MIN;

/** The first sentence starts upper case ("kullanıcı adı en az…" → "Kullanıcı adı en az…"). */
function sentence(text: string): string {
  const first = text.charAt(0);
  return first ? first.toLocaleUpperCase("tr-TR") + text.slice(1) : text;
}

/** Why a typed username is refused (contract `Username`), or null when it is fine. */
export function usernameProblem(value: string): string | null {
  if (!value.trim()) return "Kullanıcı adı yaz.";
  const parsed = Username.safeParse(value);
  if (parsed.success) return null;
  const message = parsed.error.issues[0]?.message ?? "Kullanıcı adı geçersiz.";
  return sentence(message.endsWith(".") ? message : `${message}.`);
}

/** Why a new password is refused, or null. */
export function passwordProblem(value: string): string | null {
  if (value.length < PASSWORD_MIN) return `Parola en az ${PASSWORD_MIN} karakter olmalı.`;
  if (value.length > 128) return "Parola en çok 128 karakter olabilir.";
  return null;
}

/** What the account signs in with: its username, else its e-mail. */
export function signInName(user: Pick<User, "username" | "email">): string {
  return user.username || user.email || "";
}

/** "Burak1 · burak@example.com" (both when there are both). */
export function accountLine(user: Pick<User, "username" | "email">): string {
  return [user.username, user.email].filter(Boolean).join(" · ");
}

/**
 * Whether this app may create accounts (and set their passwords): the Mac in local mode, which
 * holds them. Not the web app, not a Mac in cloud mode.
 */
export function canCreateAccounts(host: HostSnapshot | null | undefined): boolean {
  return !isWeb() && !isCloudMode(host);
}
