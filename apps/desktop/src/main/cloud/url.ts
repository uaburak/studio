// Pure helpers of cloud mode (tested without Electron): the cloud address, which requests of the
// app's pages get the session's bearer, the pages' CSP in cloud mode, and where a `/api/…`
// request of the page is forwarded.

/**
 * The cloud API's origin from what the owner typed (`studio.example.com`, `https://…/`), or
 * null. HTTPS only; plain http is accepted for a loopback address alone (local tests).
 */
export function normalizeCloudUrl(raw: string): string | null {
  let text = raw.trim();
  if (!text) return null;
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) text = `https://${text}`;
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return null;
  }
  if (url.username || url.password) return null;
  if (url.pathname !== "/" && url.pathname !== "") return null;
  if (url.search || url.hash) return null;
  const loopback =
    url.hostname === "127.0.0.1" || url.hostname === "localhost" || url.hostname === "[::1]";
  if (url.protocol === "https:") return url.origin;
  if (url.protocol === "http:" && loopback) return url.origin;
  return null;
}

/** `https://x` → `wss://x` (`http://127.0.0.1:p` → `ws://127.0.0.1:p`). */
export function cloudSocketOrigin(cloudUrl: string): string {
  return cloudUrl.replace(/^http/i, "ws");
}

/** `${cloud}/api/…?…` for a page request under `/api/`; null for any other path. */
export function cloudTargetUrl(requestUrl: string, cloudUrl: string): string | null {
  const url = new URL(requestUrl);
  if (!url.pathname.startsWith("/api/")) return null;
  return `${cloudUrl}${url.pathname}${url.search}`;
}

function sameOrigin(a: URL, b: URL): boolean {
  return a.hostname === b.hostname && a.port === b.port;
}

/**
 * Whether a request of the app's own pages must carry the session's bearer in cloud mode: HTTP
 * or a WebSocket to the cloud origin itself (https / wss; http / ws for a loopback test address),
 * or, in development, the renderer's own `/api/` (the Vite proxy forwards it to the cloud).
 * Nothing else ever gets the token.
 */
export function needsCloudAuth(url: string, cloudUrl: string, devOrigin: string | null): boolean {
  let parsed: URL;
  let cloud: URL;
  try {
    parsed = new URL(url);
    cloud = new URL(cloudUrl);
  } catch {
    return false;
  }
  const secure = cloud.protocol === "https:";
  const allowed = secure ? ["https:", "wss:"] : ["http:", "ws:"];
  if (allowed.includes(parsed.protocol) && sameOrigin(parsed, cloud)) return true;
  if (devOrigin === null) return false;
  let dev: URL;
  try {
    dev = new URL(devOrigin);
  } catch {
    return false;
  }
  return (
    (parsed.protocol === dev.protocol ||
      (dev.protocol === "http:" && parsed.protocol === "ws:") ||
      (dev.protocol === "https:" && parsed.protocol === "wss:")) &&
    sameOrigin(parsed, dev) &&
    parsed.pathname.startsWith("/api/")
  );
}

/**
 * The pages' Content-Security-Policy in cloud mode: `connect-src` also allows the cloud's
 * WebSocket origin (the job and chat streams connect there; HTTP and media stay same-origin
 * through the app's protocol / the dev proxy). Local mode never calls this: the policy in the
 * HTML is served as it is.
 */
export function widenCsp(html: string, cloudUrl: string): string {
  const ws = cloudSocketOrigin(cloudUrl);
  return html.replace(
    /(<meta\s+http-equiv="Content-Security-Policy"\s+content=")([^"]*)(")/i,
    (_all, head: string, policy: string, tail: string) =>
      `${head}${widenPolicy(policy, ws)}${tail}`,
  );
}

/** `connect-src … <origin>` (added once). */
export function widenPolicy(policy: string, origin: string): string {
  const parts = policy.split(";").map((p) => p.trim());
  const index = parts.findIndex((p) => p.startsWith("connect-src"));
  if (index === -1) return `${policy}; connect-src 'self' ${origin}`;
  const current = parts[index] as string;
  if (current.split(/\s+/).includes(origin)) return policy;
  parts[index] = `${current} ${origin}`;
  return parts.filter(Boolean).join("; ");
}
