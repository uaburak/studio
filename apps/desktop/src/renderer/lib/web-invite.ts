// The web app's invite link (`https://app…/davet#sui_…`, the agency's link): the token is read
// from the address once and taken out of the address bar and history at once, so it does not
// linger there; the sign-in screen starts on "Davet kodum var" with it (components/shell/
// app-root.tsx). The fragment never reaches a server. Kept apart from lib/web-platform.ts so the
// Mac app's bundle does not carry the web platform for this one call.
import { inviteTokenFrom } from "../../shared/cloud-ipc.ts";

/** The invite in this page's address, removed from it; null when there is none. */
export function takeInviteFromLocation(): string | null {
  if (typeof window === "undefined") return null;
  const token = inviteTokenFrom(window.location.hash);
  if (!token) return null;
  try {
    window.history.replaceState(window.history.state, "", window.location.pathname || "/");
  } catch {
    // Not fatal: the token is single use anyway.
  }
  return token;
}

let pendingInvite: string | null | undefined;

/** Reads the address's invite now (the web app's start), if it was not read yet. */
export function readInviteFromLocation(): void {
  if (pendingInvite === undefined) pendingInvite = takeInviteFromLocation();
}

/** The invite the page was opened with (read once, then null). */
export function pendingWebInvite(): string | null {
  readInviteFromLocation();
  const token = pendingInvite ?? null;
  pendingInvite = null;
  return token;
}
