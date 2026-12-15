// The web app's build (Aşama 6): the Mac app's renderer (apps/desktop/src/renderer) as a static
// single-page app for Workers Static Assets (wrangler.jsonc). Its entry is the renderer's
// web-main.ts (the web platform first, then the app). Differences from the Electron renderer
// build (apps/desktop electron.vite.config.ts), and nothing else:
// - Wecra's canvas editor stays out (closed source, and its canvas needs the Mac's fonts and
//   drafts): the lazily loaded post workspace and the vendored check are replaced by stubs, and the
//   build fails if anything still reaches vendor/wecra-editor;
// - Tailwind also scans the renderer's sources (this package's root has none of them);
// - `_headers` (CSP and the other security headers, long caching for hashed files) and
//   robots.txt are written into dist/.
// Dev (`pnpm --filter @studio/web dev`): `/api` (WebSockets too) goes to a local API in cloud mode
// (`STUDIO_WEB_API`, default http://127.0.0.1:8787, with STUDIO_WEB_ORIGINS=http://localhost:5190).
import { rmSync } from "node:fs";
import { resolve } from "node:path";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite";
import { DEFAULT_WEB_ORIGIN, ROBOTS_TXT, securityHeaders } from "./src/headers.ts";

const RENDERER = resolve(import.meta.dirname, "../desktop/src/renderer");
const STUBS = resolve(import.meta.dirname, "src/stubs");
const WEB_ORIGIN = process.env.STUDIO_WEB_ORIGIN?.trim() || DEFAULT_WEB_ORIGIN;

/** Renderer modules the web build replaces (absolute path → stand-in). */
export const REPLACED: ReadonlyMap<string, string> = new Map([
  [resolve(RENDERER, "features/post-editor/workspace.tsx"), resolve(STUBS, "post-workspace.ts")],
  [
    resolve(RENDERER, "features/post-editor/wecra/vendored.ts"),
    resolve(STUBS, "wecra-vendored.ts"),
  ],
]);

const WECRA = /[\\/]vendor[\\/]wecra-editor[\\/]/;

function studioWeb(): Plugin {
  return {
    name: "studio-web",
    enforce: "pre",
    async resolveId(source, importer, options) {
      if (!importer || source.startsWith("\0")) return null;
      const resolved = await this.resolve(source, importer, { ...options, skipSelf: true });
      if (!resolved) return null;
      const path = resolved.id.split("?")[0] ?? resolved.id;
      const replacement = REPLACED.get(path);
      if (replacement) return replacement;
      if (WECRA.test(path)) {
        this.error(`Wecra must stay out of the web build: "${source}" from ${importer}`);
      }
      return null;
    },
    // Tailwind's automatic source detection starts at this package; the classes are the renderer's.
    transform(code, id) {
      if (!id.endsWith("/styles/app.css") || !id.startsWith(RENDERER)) return null;
      return `@source "${RENDERER}";\n@source not "${resolve(RENDERER, "vendor")}";\n${code}`;
    },
    generateBundle() {
      this.emitFile({ type: "asset", fileName: "_headers", source: securityHeaders(WEB_ORIGIN) });
      this.emitFile({ type: "asset", fileName: "robots.txt", source: ROBOTS_TXT });
    },
    // public/demo-client holds local demo pictures (git-excluded) for `?demo=client` in dev only:
    // they never ship.
    writeBundle(options) {
      if (options.dir)
        rmSync(resolve(options.dir, "demo-client"), { recursive: true, force: true });
    },
  };
}

export default defineConfig({
  root: import.meta.dirname,
  plugins: [studioWeb(), react(), tailwindcss()],
  resolve: {
    alias: [{ find: /^@renderer\//, replacement: `${RENDERER}/` }],
  },
  server: {
    host: "localhost",
    port: 5190,
    strictPort: true,
    fs: { allow: [resolve(import.meta.dirname, "../..")] },
    proxy: {
      "/api": {
        target: process.env.STUDIO_WEB_API?.trim() || "http://127.0.0.1:8787",
        ws: true,
      },
    },
  },
  build: {
    outDir: resolve(import.meta.dirname, "dist"),
    emptyOutDir: true,
    // No source maps on a public origin.
    sourcemap: false,
  },
});
