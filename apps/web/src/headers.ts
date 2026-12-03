// The web app's response headers (Workers Static Assets `_headers`, written into the build by
// vite.config.ts). Pure, so the tests read exactly what is deployed.

/** Where the web app is served (the API allows only this origin: STUDIO_WEB_ORIGINS). */
export const DEFAULT_WEB_ORIGIN = "https://app.burakkoc.net";

/**
 * The page's Content-Security-Policy: everything from this origin only (the API is the same
 * origin through the Worker), no inline or remote scripts, no framing by anyone, no plugins.
 * `style-src 'unsafe-inline'` as in the Mac app (component styles set inline); the WebSocket
 * origin is spelled out for browsers whose `'self'` does not cover `wss:`.
 */
export function contentSecurityPolicy(origin: string): string {
  const socket = origin.replace(/^http/i, "ws");
  return [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "media-src 'self' blob:",
    "font-src 'self'",
    `connect-src 'self' ${socket}`,
    "worker-src 'self' blob:",
    "frame-src 'self' blob:",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'",
    "upgrade-insecure-requests",
  ].join("; ");
}

/**
 * `_headers`: security headers on every response, never indexed; the hashed build files
 * (`/assets/*`) cached for a year. HTML keeps the assets' default (revalidated every time), so a
 * new deploy is picked up at once.
 */
export function securityHeaders(origin: string = DEFAULT_WEB_ORIGIN): string {
  return [
    "/*",
    `  Content-Security-Policy: ${contentSecurityPolicy(origin)}`,
    "  X-Content-Type-Options: nosniff",
    "  X-Frame-Options: DENY",
    "  Referrer-Policy: no-referrer",
    "  Permissions-Policy: camera=(), microphone=(), geolocation=(), payment=(), usb=()",
    "  Cross-Origin-Opener-Policy: same-origin",
    "  Cross-Origin-Resource-Policy: same-origin",
    "  Strict-Transport-Security: max-age=31536000",
    "  X-Robots-Tag: noindex, nofollow, noarchive",
    "/assets/*",
    "  Cache-Control: public, max-age=31536000, immutable",
    "",
  ].join("\n");
}

/** `robots.txt`: nothing to crawl. */
export const ROBOTS_TXT = "User-agent: *\nDisallow: /\n";
