// The signed-in account's own actions (Ayarlar → Hesap for an Admin, Hesap in the customer app):
// change the password, sign out of this Mac (then local mode on the next start). Pure helpers
// plus the two calls; the views live with their screens.
import type { ApiClient } from "@studio/contract";
import { describeError } from "../../lib/api.ts";
import { bridge } from "../../lib/bridge.ts";
import { PASSWORD_MIN } from "../cloud/auth-screen.tsx";

/** What is wrong with a new password, or null. */
export function passwordProblem(current: string, next: string, repeat: string): string | null {
  if (!current) return "Mevcut şifreni yaz.";
  if (next.length < PASSWORD_MIN) return `Yeni şifre en az ${PASSWORD_MIN} karakter olmalı.`;
  if (next !== repeat) return "İki yeni şifre aynı değil.";
  if (next === current) return "Yeni şifre eskisiyle aynı.";
  return null;
}

export async function changePassword(
  api: ApiClient,
  current: string,
  next: string,
): Promise<{ ok: boolean; message: string }> {
  try {
    await api.auth.changePassword({ currentPassword: current, newPassword: next });
    return { ok: true, message: "Şifre değişti; diğer oturumların kapandı." };
  } catch (error) {
    const status = (error as { status?: unknown }).status;
    if (status === 401 || status === 403) return { ok: false, message: "Mevcut şifre hatalı." };
    return { ok: false, message: describeError(error) };
  }
}

/** What signing out does in the web app (its bridge ends the session and reloads the page). */
export const WEB_SIGN_OUT = "Bu tarayıcıdaki oturumun kapanır.";

/**
 * Sign out here (the session ends on the server), then restart into local mode. The web app's
 * bridge (lib/web-platform.ts) ends the cookie's session and reloads the page instead.
 */
export async function signOutOfMac(): Promise<string | null> {
  const cloud = bridge().cloud;
  if (!cloud) return "Çıkış bu pencereden yapılamıyor.";
  const result = await cloud.logout();
  if (!result.ok) return result.message;
  const restarted = await cloud.relaunch();
  return restarted.ok ? null : restarted.message;
}
