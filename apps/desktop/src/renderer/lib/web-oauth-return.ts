// The web app's way back from Facebook Login / LinkedIn OAuth (apps/api routes/oauth-flows.ts):
// a flow started with `returnTo: "web"` ends its redirect with a 303 to this origin's fixed page
// `/oauth-done?flow=<id>&status=<ready|connected|failed>` (contract OAUTH_WEB_RETURN_PATH). The
// address carries only the flow's id and a status word, never a code or a token; the page still
// reads it once, takes it out of the address bar and history at once, and believes nothing in it
// but the flow's id: what happened is read from the API (`GET /api/social-accounts/oauth/{id}`,
// the owner who started the flow only). The status word is a hint for when that read fails.
//
// Nothing here ever navigates to an address from the query: the result screen
// (features/accounts/oauth-done.tsx) only goes back into this app. Kept apart from
// lib/web-platform.ts like lib/web-invite.ts, so the Mac app's bundle does not carry it.
import { OAUTH_WEB_RETURN_PATH, type OAuthFlowStatus } from "@studio/contract";

/** What `/oauth-done` said: the flow's id, and the status hint (null when unreadable). */
export interface WebOAuthReturn {
  flowId: string;
  status: Extract<OAuthFlowStatus, "ready" | "connected" | "failed"> | null;
}

const STATUSES = new Set<string>(["ready", "connected", "failed"]);
/** A flow id is an EntityId (UUID v7); anything else is ignored. */
const FLOW_ID = /^[0-9A-Za-z][0-9A-Za-z_-]{0,63}$/;

/** Reads `/oauth-done?flow=…&status=…`; null for any other address or a malformed one. */
export function parseOAuthReturn(pathname: string, search: string): WebOAuthReturn | null {
  const path = pathname.replace(/\/+$/, "");
  if (path !== OAUTH_WEB_RETURN_PATH) return null;
  const query = new URLSearchParams(search);
  const flowId = query.get("flow")?.trim() ?? "";
  if (!FLOW_ID.test(flowId)) return null;
  const status = query.get("status");
  return {
    flowId,
    status: status && STATUSES.has(status) ? (status as WebOAuthReturn["status"]) : null,
  };
}

/** True on the return page's path (with or without a usable query). */
export function isOAuthReturnPath(pathname: string): boolean {
  return pathname.replace(/\/+$/, "") === OAUTH_WEB_RETURN_PATH;
}

/**
 * The return in this page's address, taken out of it (the app then lives at `/` again); null
 * when the page was not opened on `/oauth-done`. A malformed `/oauth-done` is cleaned up too.
 */
export function takeOAuthReturnFromLocation(): WebOAuthReturn | null {
  if (typeof window === "undefined") return null;
  const { pathname, search } = window.location;
  if (!isOAuthReturnPath(pathname)) return null;
  const parsed = parseOAuthReturn(pathname, search);
  try {
    window.history.replaceState(window.history.state, "", "/");
  } catch {
    // Not fatal: the address holds only a flow id and a status word.
  }
  return parsed;
}

let pendingReturn: WebOAuthReturn | null | undefined;

/** Reads the address's return now (the web app's start), if it was not read yet. */
export function readOAuthReturnFromLocation(): void {
  if (pendingReturn === undefined) pendingReturn = takeOAuthReturnFromLocation();
}

/**
 * The return the page was opened with, until the result screen is left (`clearOAuthReturn`).
 * Not consumed by reading: React may run a state initializer twice.
 */
export function currentOAuthReturn(): WebOAuthReturn | null {
  readOAuthReturnFromLocation();
  return pendingReturn ?? null;
}

/** The result screen was left: the return is done with. */
export function clearOAuthReturn(): void {
  pendingReturn = null;
}

/** Tests: forget what was read (the next read looks at the address again). */
export function resetOAuthReturnForTests(): void {
  pendingReturn = undefined;
}
