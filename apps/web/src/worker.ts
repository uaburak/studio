// The web app's Worker (app.burakkoc.net, wrangler.jsonc). Workers Static Assets serve the built
// renderer (dist/: the single-page app, `_headers`, robots.txt) without running this code; only
// `/api/*` runs it (`run_worker_first`), and it hands the request to the cloud API through the
// `API` service binding. The page and the API thus share one origin: the API's HttpOnly session
// cookie is host-only on this origin and no credentialed CORS exists (apps/api
// src/lib/web-session.ts). The request goes on unchanged (method, body, cookies, `Origin`,
// Fetch Metadata, `CF-Connecting-IP` for the API's limits), WebSocket upgrades included; only the
// two headers that mean "the Mac itself" in the API's local mode are dropped (ignored in cloud
// mode anyway).

/** A service binding or the assets binding (the part of Cloudflare's `Fetcher` used here). */
export interface Fetcher {
  fetch(request: Request): Promise<Response>;
}

export interface Env {
  /** The cloud API (`studio-api`, apps/api wrangler.cloud.jsonc). */
  API: Fetcher;
  /** The built renderer (dist/). */
  ASSETS: Fetcher;
}

/** Headers no browser request may carry into the API (local mode's Mac-only markers). */
const DROPPED = ["x-studio-owner", "x-studio-gateway"];

export function isApiPath(pathname: string): boolean {
  return pathname === "/api" || pathname.startsWith("/api/");
}

export function forwardToApi(request: Request, env: Env): Promise<Response> {
  if (!DROPPED.some((name) => request.headers.has(name))) return env.API.fetch(request);
  const headers = new Headers(request.headers);
  for (const name of DROPPED) headers.delete(name);
  return env.API.fetch(new Request(request, { headers }));
}

export default {
  fetch(request: Request, env: Env): Promise<Response> {
    const { pathname } = new URL(request.url);
    if (isApiPath(pathname)) return forwardToApi(request, env);
    // Only reached if the assets config changes: the static files stay the assets' business.
    return env.ASSETS.fetch(request);
  },
};
