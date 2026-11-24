/**
 * The GSAP browser build (npm `gsap`, GreenSock's no-charge standard license) as text, inlined
 * into every composition page so nothing is fetched at render time.
 *
 * - Bundled worker (esbuild, Studio.app): the `with { type: "text" }` import below is inlined
 *   into `main.js` at build time, so the packaged host needs no `gsap` in its node_modules.
 * - Development and tests (tsx / vitest): Node does not know text imports; the file is read from
 *   the installed package instead.
 */
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";

let cached: Promise<string> | null = null;

async function load(): Promise<string> {
  try {
    const mod = (await import("gsap/dist/gsap.min.js", { with: { type: "text" } })) as {
      default?: unknown;
    };
    if (typeof mod.default === "string" && mod.default.length > 10_000) return mod.default;
  } catch {
    // Node / vite: text imports are not supported here.
  }
  const require = createRequire(import.meta.url);
  const file = require.resolve("gsap/dist/gsap.min.js");
  return readFile(file, "utf8");
}

/** GSAP's minified browser source (read once). */
export function gsapSource(): Promise<string> {
  cached ??= load().catch((error: unknown) => {
    cached = null;
    throw new Error(
      `GSAP bulunamadı (worker paketi eksik kurulmuş olabilir): ${(error as Error).message}`,
    );
  });
  return cached;
}
