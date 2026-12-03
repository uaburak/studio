// The web app's Worker (app.burakkoc.net, wrangler.jsonc). Workers Static Assets serve the built
// renderer (dist/: the single-page app, `_headers`, robots.txt) without running this code; only
// `/api/*` runs it (`run_worker_first`), and it hands the request to the cloud API through the
// `API` service binding. The page and the API thus share one origin: the API's HttpOnly session
// cookie is host-only on this origin and no credentialed CORS exists (apps/api
// src/lib/web-session.ts). The request goes on unchanged (method, body, cookies, `Origin`,
// Fetch Metadata), WebSocket upgrades included; only the two headers that mean "the Mac itself"
// in the API's local mode are dropped (ignored in cloud mode anyway).
//
// The client's address: Cloudflare documents `CF-Connecting-IP` for requests from the internet and
// for `fetch()` subrequests, but not for a request handed on through a service binding. So this
// Worker writes the address it was given (`CF-Connecting-IP` of the incoming request, set by
// Cloudflare's edge) into `X-Studio-Client-IP`, overwriting whatever the browser sent, and the API
// believes that header only when the call came through this binding: the binding carries
// `props` (wrangler.jsonc, `ctx.props` in the API), which only someone who can deploy this Worker
// can set. A request straight to the API's own host name has no such props, so a forged header
// there is ignored (apps/api src/middleware/access.ts → `clientAddress`).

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

/** Where the API reads the client's address on calls through this binding. */
export const CLIENT_IP_HEADER = "x-studio-client-ip";

/** The binding's `props` (wrangler.jsonc); the API checks the same value (`WEB_BINDING_PROPS`). */
export const API_BINDING_PROPS = { via: "studio-web" } as const;

export function isApiPath(pathname: string): boolean {
  return pathname === "/api" || pathname.startsWith("/api/");
}

export function forwardToApi(request: Request, env: Env): Promise<Response> {
  const headers = new Headers(request.headers);
  for (const name of DROPPED) headers.delete(name);
  // Never the browser's own value: only the address Cloudflare's edge gave this request.
  const address = request.headers.get("cf-connecting-ip")?.trim();
  if (address) headers.set(CLIENT_IP_HEADER, address);
  else headers.delete(CLIENT_IP_HEADER);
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
