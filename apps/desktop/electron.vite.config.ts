import { readFileSync } from "node:fs";
import { request } from "node:http";
import { request as httpsRequest } from "node:https";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "electron-vite";
import type { Plugin } from "vite";
import { widenCsp } from "./src/main/cloud/url.ts";
import { wecraAliases, wecraStubs, wecraVendored } from "./wecra.vite.ts";

if (!wecraVendored())
  console.warn(
    "\n[studio] Wecra's editor is not vendored (src/renderer/vendor/wecra-editor): the post editor " +
      "shows how to add it. Run `node apps/desktop/scripts/vendor-wecra.mjs` with DesignerV2 next " +
      "to Studio (or --repo / WECRA_REPO). It is gitignored: Wecra is closed source.\n",
  );

/**
 * Dev only: the renderer (Vite on localhost) reaches the local API through this proxy,
 * same origin, so no CORS. The API port is whatever the running host wrote to
 * `~/Library/Application Support/Studio/host.json` (this app's supervisor or the copy it
 * attached to); 8790 when there is none yet. The packaged app does the same through
 * its `studio://` protocol handler (src/main/protocol.ts).
 *
 * The proxy holds no secret (G1): the Electron main process adds the owner secret
 * (`X-Studio-Owner`) to the dev renderer's own `/api/` requests (src/main/app.ts, webRequest),
 * and the proxy forwards it with `Origin` and `Host` unchanged, so the API can still refuse a
 * web page that sends requests here (no secret, foreign Origin, rebound Host). The renderer
 * opened in a plain browser (`dev:renderer`) therefore gets 401 from owner-only routes.
 */
/** Studio's state folder (src/main/host/environment.ts `stateDirectory`). */
function studioStateDir(): string {
  if (process.platform === "win32")
    return join(process.env.APPDATA || join(homedir(), "AppData", "Roaming"), "Studio");
  return join(homedir(), "Library/Application Support/Studio");
}

function apiPort(): number {
  try {
    const file = join(studioStateDir(), "host.json");
    const host = JSON.parse(readFileSync(file, "utf8")) as { apiPort?: number };
    if (typeof host.apiPort === "number") return host.apiPort;
  } catch {
    // no host yet
  }
  return 8790;
}

/**
 * Cloud mode (the app wrote `cloud-mode.json` at start-up, src/main/cloud/marker.ts): the cloud
 * API's address; null in local mode. Read per request, like the port.
 */
function cloudUrl(): string | null {
  try {
    const file = join(studioStateDir(), "cloud-mode.json");
    const marker = JSON.parse(readFileSync(file, "utf8")) as { url?: unknown };
    return typeof marker.url === "string" && /^https?:\/\//.test(marker.url) ? marker.url : null;
  } catch {
    return null;
  }
}

/**
 * `/api/*` → http://127.0.0.1:<current port>/api/* (HTTP only; WebSockets connect directly).
 * Cloud mode: → the cloud API instead; the Electron main process has already put the session's
 * bearer on the dev renderer's `/api/` requests (and taken `Origin` off), so this proxy still
 * holds no secret. Its CSP is widened for the cloud's WebSocket origin, as in the packaged app.
 */
function apiProxy(): Plugin {
  return {
    name: "studio-api-proxy",
    transformIndexHtml(html) {
      const cloud = cloudUrl();
      return cloud ? widenCsp(html, cloud) : html;
    },
    configureServer(server) {
      server.middlewares.use("/api", (req, res) => {
        const headers = { ...req.headers };
        delete headers.referer;
        const cloud = cloudUrl();
        if (cloud) {
          const target = new URL(cloud);
          delete headers.origin;
          delete headers.cookie;
          headers.host = target.host;
          const send = target.protocol === "https:" ? httpsRequest : request;
          const upstream = send(
            {
              protocol: target.protocol,
              hostname: target.hostname,
              port: target.port || undefined,
              method: req.method,
              path: `/api${req.url ?? ""}`,
              headers,
            },
            (answer) => {
              res.writeHead(answer.statusCode ?? 502, answer.headers);
              answer.pipe(res);
            },
          );
          upstream.on("error", () => {
            res.writeHead(503, { "content-type": "application/json" });
            res.end(
              JSON.stringify({
                error: { code: "unavailable", message: "Bulut sunucusuna ulaşılamadı." },
              }),
            );
          });
          req.pipe(upstream);
          return;
        }
        const upstream = request(
          {
            host: "127.0.0.1",
            port: apiPort(),
            method: req.method,
            path: `/api${req.url ?? ""}`,
            headers,
          },
          (answer) => {
            res.writeHead(answer.statusCode ?? 502, answer.headers);
            answer.pipe(res);
          },
        );
        upstream.on("error", () => {
          res.writeHead(503, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              error: { code: "unavailable", message: "Studio sunucusu hazır değil." },
            }),
          );
        });
        req.pipe(upstream);
      });
    },
  };
}

/**
 * Dev only: Apple's device bezels at `/device-frames/<id>.png` (the editor maps the designs'
 * `/brand/device-frames/` there) from `resources/device-frames` (vendored, gitignored:
 * `node scripts/vendor-device-frames.mjs`) or `STUDIO_DEVICE_FRAMES_DIR`. The packaged app serves
 * the same path from its bundled host (src/main/protocol.ts).
 */
function deviceFramesDev(): Plugin {
  const dir =
    process.env.STUDIO_DEVICE_FRAMES_DIR?.trim() ||
    resolve(import.meta.dirname, "resources/device-frames");
  return {
    name: "studio-device-frames",
    configureServer(server) {
      server.middlewares.use("/device-frames", (req, res) => {
        const name = decodeURIComponent((req.url ?? "").replace(/^\//, "").split(/[?#]/)[0] ?? "");
        let bytes: Buffer | null = null;
        if (/^[a-z0-9][a-z0-9-]*\.png$/.test(name)) {
          try {
            bytes = readFileSync(join(dir, name));
          } catch {
            bytes = null;
          }
        }
        if (!bytes) {
          res.writeHead(404, { "content-type": "text/plain" });
          res.end("Not found");
          return;
        }
        res.writeHead(200, { "content-type": "image/png", "cache-control": "max-age=3600" });
        res.end(bytes);
      });
    },
  };
}

export default defineConfig({
  main: {
    build: {
      outDir: "out/main",
      // Workspace packages ship TypeScript source; bundle them so Electron's Node never has to
      // strip types at runtime (it can't handle parameter properties, enums, …).
      // electron-updater, bonjour-service (Windows mDNS), woff2-encoder (main/woff2.ts) and
      // kiwi-schema (Wecra's .fig codec, loaded by main/wecra-files.ts) too: the packaged app
      // carries no node_modules (scripts/package.mjs).
      externalizeDeps: {
        exclude: [
          "@studio/contract",
          "@studio/design-kit",
          "electron-updater",
          "bonjour-service",
          "woff2-encoder",
          "kiwi-schema",
        ],
      },
      rolldownOptions: {
        input: { index: resolve(import.meta.dirname, "src/main/index.ts") },
      },
    },
  },
  preload: {
    build: {
      outDir: "out/preload",
      rolldownOptions: {
        input: { index: resolve(import.meta.dirname, "src/preload/index.ts") },
        // Sandboxed preloads must be CommonJS.
        output: { format: "cjs", entryFileNames: "[name].cjs" },
      },
    },
  },
  renderer: {
    root: resolve(import.meta.dirname, "src/renderer"),
    plugins: [wecraStubs(), react(), tailwindcss(), apiProxy(), deviceFramesDev()],
    resolve: {
      // `@renderer/…` is Studio's; `@/…` and `@shared/…` are Wecra's vendored editor (wecra.vite.ts).
      alias: [
        { find: /^@renderer\//, replacement: `${resolve(import.meta.dirname, "src/renderer")}/` },
        ...wecraAliases,
      ],
    },
    // Wecra's image decoding and document loading run in module workers.
    worker: { format: "es", plugins: () => [wecraStubs()] },
    server: {
      host: "127.0.0.1",
      port: 5183,
      strictPort: false,
    },
    build: {
      outDir: resolve(import.meta.dirname, "out/renderer"),
      rolldownOptions: {
        input: {
          index: resolve(import.meta.dirname, "src/renderer/index.html"),
          // The hidden canvas runner (Wecra's engine for the chat agent's canvas jobs).
          "canvas-runner": resolve(import.meta.dirname, "src/renderer/canvas-runner.html"),
        },
      },
    },
  },
});
