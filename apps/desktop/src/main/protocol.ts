// The packaged renderer is served from `studio://app/…`. Requests under `/api/` are forwarded
// to the local API on 127.0.0.1 with the app's owner secret (`X-Studio-Owner`), which makes the
// API treat them as the Mac itself (G1). Only this app's own pages can reach a `studio://` URL;
// a request that names another origin is refused here. WebSockets go straight to
// ws://127.0.0.1:<port>; the main process's webRequest hook adds the secret to those
// (see app.ts).
//
// Cloud mode (shared/cloud-ipc.ts): `/api/` goes to the cloud API instead, with the owner's
// session as `Authorization: Bearer` added here (the page never holds it) and no `Origin` (the
// cloud API treats the Mac app like its other native clients). Media (`/api/assets/{id}/content`
// and `/thumbnail`, immutable) are kept on this Mac's disk by the signed-in account's own media
// cache (cloud/media-cache.ts) and fetched past Chromium's HTTP cache (`no-store`: one copy, the
// account's, removed when the session ends); everything else goes out as it is.
// The pages' CSP is widened only then, and only by the cloud's WebSocket origin (cloud/url.ts).
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { net, protocol } from "electron";
import type { MediaCache, Upstream } from "./cloud/media-cache.ts";
import { cloudTargetUrl, widenCsp } from "./cloud/url.ts";
import {
  apiTargetUrl,
  DEVICE_FRAMES_PATH,
  resolveAppFile,
  resolveDeviceFrameFile,
} from "./protocol-paths.ts";

export const APP_SCHEME = "studio";
export const APP_ORIGIN = `${APP_SCHEME}://app`;
export const OWNER_HEADER = "X-Studio-Owner";

export function registerSchemePrivileges(): void {
  protocol.registerSchemesAsPrivileged([
    {
      scheme: APP_SCHEME,
      privileges: {
        standard: true,
        secure: true,
        supportFetchAPI: true,
        corsEnabled: true,
        stream: true,
        // V8 keeps the compiled code of the app's scripts (the editor's large chunks, Wecra's
        // engine glue) between starts, as it does for http(s) pages: the first post opened after
        // a start compiles less. Keyed by URL and the script's own hash: a new build recompiles.
        codeCache: true,
      },
    },
  ]);
}

function problem(status: number, code: string, message: string): Response {
  return new Response(JSON.stringify({ error: { code, message } }), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/** Cloud mode's part of the protocol handler (absent: local mode). */
export interface ProtocolCloud {
  url: string;
  /** The owner's session (null: none stored or not read yet). */
  token(): string | null;
  /** What the request showed about the link (cloud/link.ts `note`). */
  note(outcome: "ok" | "network" | "unauthorized"): void;
  /** The signed-in account's media on disk (null / absent: every request goes out). */
  media?: () => MediaCache | null;
}

/** The page's headers as the cloud gets them: the session's bearer, no Origin / cookie. */
function cloudHeaders(from: Headers, token: string): Headers {
  const headers = new Headers(from);
  headers.delete("origin");
  headers.delete("referer");
  headers.delete("cookie");
  headers.delete(OWNER_HEADER);
  headers.set("authorization", `Bearer ${token}`);
  return headers;
}

/**
 * The network for a media request of the page (`studio://app/api/…`) as the cache asks it: the
 * session's bearer, past Chromium's HTTP cache. `priority: "low"`: a prefetch. Null: no session.
 */
export function cloudUpstream(
  pageUrl: string,
  cloud: Pick<ProtocolCloud, "url" | "token" | "note">,
  doFetch: (url: string, init: RequestInit) => Promise<Response>,
  priority?: "low",
): Upstream | null {
  const target = cloudTargetUrl(pageUrl, cloud.url);
  const token = cloud.token();
  if (!target || !token) return null;
  return async ({ headers, signal }) => {
    let response: Response;
    try {
      response = await doFetch(target, {
        method: "GET",
        headers: cloudHeaders(headers, token),
        signal,
        cache: "no-store",
        ...(priority ? { priority } : {}),
      });
    } catch (error) {
      if (!signal.aborted) cloud.note("network");
      throw error;
    }
    cloud.note(response.status === 401 ? "unauthorized" : "ok");
    return response;
  };
}

/** A page under the renderer root, its CSP widened for the cloud. */
async function cloudPage(file: string, cloudUrl: string): Promise<Response | null> {
  try {
    const html = await readFile(file, "utf8");
    return new Response(widenCsp(html, cloudUrl), {
      headers: { "content-type": "text/html; charset=utf-8" },
    });
  } catch {
    return null;
  }
}

/** `/api/…` of the page → the cloud API, with the session and without `Origin`. */
export async function forwardToCloud(
  request: Request,
  cloud: ProtocolCloud,
  doFetch: (url: string, init: RequestInit) => Promise<Response>,
): Promise<Response> {
  const target = cloudTargetUrl(request.url, cloud.url);
  if (!target) return problem(404, "not_found", "Bulunamadı.");
  const token = cloud.token();
  if (!token) return problem(401, "unauthorized", "Bulut oturumu yok; yeniden giriş yap.");
  const media = cloud.media?.() ?? null;
  const upstream = media?.handles(request) ? cloudUpstream(request.url, cloud, doFetch) : null;
  if (media && upstream) {
    try {
      return await media.serve(request, upstream);
    } catch {
      return problem(503, "unavailable", "Bulut sunucusuna ulaşılamadı.");
    }
  }
  const headers = cloudHeaders(request.headers, token);
  const hasBody = request.method !== "GET" && request.method !== "HEAD";
  let response: Response;
  try {
    response = await doFetch(target, {
      method: request.method,
      headers,
      ...(hasBody ? { body: request.body, duplex: "half" } : {}),
    } as RequestInit);
  } catch {
    cloud.note("network");
    return problem(503, "unavailable", "Bulut sunucusuna ulaşılamadı.");
  }
  cloud.note(response.status === 401 ? "unauthorized" : "ok");
  return response;
}

export function handleAppProtocol(
  rendererRoot: string,
  apiPort: () => number | null,
  ownerSecret: () => string,
  /** Apple's device bezels (the editor's `/brand/device-frames/` previews); null: none. */
  deviceFramesDir: () => string | null = () => null,
  /** Cloud mode (fixed for the life of the app); absent: local mode, exactly as before. */
  cloud: ProtocolCloud | null = null,
): void {
  protocol.handle(APP_SCHEME, async (request) => {
    if (new URL(request.url).pathname.startsWith("/api/")) {
      const origin = request.headers.get("origin");
      if (origin !== null && origin !== APP_ORIGIN) {
        return problem(403, "forbidden", "Bu istek Studio'nun kendi sayfasından gelmiyor.");
      }
      if (cloud) return forwardToCloud(request, cloud, (url, init) => net.fetch(url, init));
    }
    const port = apiPort();
    const target = port === null ? null : apiTargetUrl(request.url, port);
    if (new URL(request.url).pathname.startsWith("/api/")) {
      if (!target) return problem(503, "unavailable", "Studio sunucusu hazır değil.");
      const headers = new Headers(request.headers);
      // Checked above; the API sees the owner secret instead.
      headers.delete("origin");
      headers.set(OWNER_HEADER, ownerSecret());
      const hasBody = request.method !== "GET" && request.method !== "HEAD";
      return net.fetch(target, {
        method: request.method,
        headers,
        ...(hasBody ? { body: request.body, duplex: "half" } : {}),
      } as RequestInit);
    }
    const pathname = new URL(request.url).pathname;
    if (pathname.startsWith(DEVICE_FRAMES_PATH)) {
      const bezel = resolveDeviceFrameFile(deviceFramesDir(), pathname);
      const found = bezel
        ? await net.fetch(pathToFileURL(bezel).toString()).catch(() => null)
        : null;
      return found?.ok ? found : new Response("Not found", { status: 404 });
    }
    const file = resolveAppFile(rendererRoot, pathname);
    if (!file) return new Response("Not found", { status: 404 });
    if (cloud && file.endsWith(".html")) {
      const page = await cloudPage(file, cloud.url);
      if (page) return page;
    }
    const response = await net.fetch(pathToFileURL(file).toString()).catch(() => null);
    if (response?.ok) return response;
    // Client-side routes fall back to the app shell.
    if (cloud) {
      const shell = await cloudPage(resolve(rendererRoot, "index.html"), cloud.url);
      if (shell) return shell;
    }
    return net.fetch(pathToFileURL(resolve(rendererRoot, "index.html")).toString());
  });
}
