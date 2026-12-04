#!/usr/bin/env node
// Builds the iPhone's Wecra page (WecraWeb): Wecra's engine and editor (vendored, closed source,
// never committed) with Studio's canvas code (apps/desktop/src/renderer: the post editor's Wecra
// save path and the canvas runner's jobs) and this folder's glue, bundled by the desktop's own
// Vite into one folder the app carries (`Studio.app/WecraWeb/`, served by WecraWebHost.swift).
//
//   node apps/apple/WecraWeb/build.mjs --out <dir> [--wecra <wecra-editor dir>] [--force]
//
// Exit codes: 0 built (or up to date), 3 not possible here (no Wecra copy, no node_modules): the
// app is then built without Wecra and the feature is off (the Xcode phase says why and goes on).
//
// Where Wecra comes from (first that has VERSION.json): `--wecra`, `STUDIO_WECRA_EDITOR`, this
// checkout's apps/desktop/src/renderer/vendor/wecra-editor, then the main working tree's same
// folder (a git worktree of Studio has no copy of its own). It is read where it is: nothing of it
// is copied into the repository. The bundle is written to `--out` only (DerivedData), and that
// output is Wecra's code too: it never goes into git either.
//
// Bare imports of the Wecra files resolve as if the files were vendored in this checkout (its
// apps/desktop/node_modules: one React, one zustand), so a worktree builds with its own installed
// packages and the main tree's Wecra.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, "../../..");
const DESKTOP = join(REPO, "apps/desktop");
const VENDOR_REL = "apps/desktop/src/renderer/vendor/wecra-editor";
const LOCAL_VENDOR = join(REPO, VENDOR_REL);
const UNAVAILABLE = 3;

function arg(name) {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

function say(message) {
  console.log(`wecra-web: ${message}`);
}

/** The main working tree of this git repository (a worktree's own root otherwise). */
function mainWorktree() {
  try {
    const common = execFileSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], {
      cwd: REPO,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return common.endsWith(`${sep}.git`) ? dirname(common) : null;
  } catch {
    return null;
  }
}

/** Where Wecra's vendored editor is (see the top), or null. */
export function findWecra() {
  const main = mainWorktree();
  const candidates = [
    arg("--wecra"),
    process.env.STUDIO_WECRA_EDITOR,
    LOCAL_VENDOR,
    main ? join(main, VENDOR_REL) : undefined,
  ].filter(Boolean);
  for (const dir of candidates) {
    const abs = resolve(dir);
    if (existsSync(join(abs, "VERSION.json"))) return abs;
  }
  return null;
}

/** Every file under `dir` (sorted), for the fingerprint. */
function walk(dir, out = []) {
  if (!existsSync(dir)) return out;
  for (const name of readdirSync(dir).sort()) {
    if (name === "node_modules" || name.startsWith(".")) continue;
    const path = join(dir, name);
    const st = statSync(path);
    if (st.isDirectory()) walk(path, out);
    else out.push(`${relative(REPO, path)}:${st.size}:${Math.round(st.mtimeMs)}`);
  }
  return out;
}

/** What the bundle is made of: Wecra's version and Studio's sources it imports. */
function fingerprint(wecra) {
  const h = createHash("sha256");
  h.update(readFileSync(join(wecra, "VERSION.json")));
  h.update(wecra);
  for (const dir of [
    "apps/apple/WecraWeb/src",
    "apps/apple/WecraWeb/index.html",
    "apps/apple/WecraWeb/build.mjs",
    "apps/desktop/src/renderer/features/canvas-runner",
    "apps/desktop/src/renderer/features/post-editor",
    "apps/desktop/src/renderer/features/wecra-import",
    "apps/desktop/src/renderer/lib",
    "apps/desktop/src/shared",
    "apps/desktop/src/main/sfnt.ts",
    "apps/desktop/wecra.vite.ts",
    "packages/contract/src",
    "packages/design-kit/src",
  ]) {
    const path = join(REPO, dir);
    if (!existsSync(path)) continue;
    if (statSync(path).isDirectory()) h.update(walk(path).join("\n"));
    else {
      const st = statSync(path);
      h.update(`${dir}:${st.size}:${Math.round(st.mtimeMs)}`);
    }
  }
  return h.digest("hex");
}

const isBare = (id) =>
  !id.startsWith(".") &&
  !id.startsWith("/") &&
  !id.startsWith("\0") &&
  !id.startsWith("@/") &&
  !id.startsWith("@shared/") &&
  !id.startsWith("@renderer/") &&
  !id.startsWith("@wecra-web/") &&
  !/^[a-z][a-z0-9+.-]*:/i.test(id);

/**
 * Wecra read from where it is (see the top): its bare imports resolved from this checkout, the
 * desktop's relative imports into `vendor/wecra-editor` sent to it, and the desktop's "is Wecra
 * vendored here" glob answered yes (it is, for this bundle).
 */
function wecraSource(wecra) {
  const vendored = join(DESKTOP, "src/renderer/features/post-editor/wecra/vendored.ts");
  const remote = wecra !== LOCAL_VENDOR;
  return {
    name: "studio-wecra-source",
    enforce: "pre",
    async resolveId(source, importer, options) {
      if (!importer || source.startsWith("\0")) return null;
      const from = importer.split("?")[0];
      // This folder's own bare imports: the desktop renderer's packages (it has no node_modules).
      if (from.startsWith(`${HERE}${sep}`) && isBare(source))
        return this.resolve(source, join(DESKTOP, "src/renderer/index.html"), {
          ...options,
          skipSelf: true,
        });
      if (remote && from.startsWith(`${wecra}${sep}`) && isBare(source)) {
        const stand = join(LOCAL_VENDOR, relative(wecra, from));
        return this.resolve(source, stand, { ...options, skipSelf: true });
      }
      if (remote && source.startsWith(".")) {
        const target = resolve(dirname(from), source.split("?")[0]);
        if (target.startsWith(`${LOCAL_VENDOR}${sep}`)) {
          const query = source.includes("?") ? source.slice(source.indexOf("?")) : "";
          return this.resolve(join(wecra, relative(LOCAL_VENDOR, target)) + query, importer, {
            ...options,
            skipSelf: true,
          });
        }
      }
      return null;
    },
    // Studio's stylesheets that reach into vendor/wecra-editor (wecra.css: Wecra's tokens and
    // Inter): their relative @import / url() pointed at Wecra where it is.
    transform(code, id) {
      const file = id.split("?")[0];
      if (!remote || !file.endsWith(".css") || file.startsWith(`${wecra}${sep}`)) return null;
      if (!code.includes("vendor/wecra-editor")) return null;
      const out = code.replace(
        /(@import\s+["']|url\(\s*["']?)(\.{1,2}\/[^"')]+)/g,
        (whole, head, rel) => {
          const target = resolve(dirname(file), rel);
          if (!target.startsWith(`${LOCAL_VENDOR}${sep}`)) return whole;
          return `${head}${join(wecra, relative(LOCAL_VENDOR, target))}`;
        },
      );
      return out === code ? null : { code: out, map: null };
    },
    load(id) {
      if (id.split("?")[0] !== vendored) return null;
      return [
        "export const wecraVendored = true;",
        'export const WECRA_MISSING = "Wecra bu iPhone derlemesinde yok.";',
      ].join("\n");
    },
  };
}

/** Same paths as the desktop's `@/…`, `@shared/…`, `@renderer/…`; this folder as `@wecra-web/…`. */
function aliases(wecra) {
  return [
    { find: /^@shared\//, replacement: `${join(wecra, "src/shared")}/` },
    { find: /^@\//, replacement: `${join(wecra, "src/renderer/src")}/` },
    { find: /^@renderer\//, replacement: `${join(DESKTOP, "src/renderer")}/` },
    { find: /^@wecra-web\//, replacement: `${join(HERE, "src")}/` },
  ];
}

async function main() {
  const out = arg("--out");
  if (!out) {
    console.error("usage: build.mjs --out <dir> [--wecra <dir>] [--force]");
    return 2;
  }
  const wecra = findWecra();
  if (!wecra) {
    say(
      "Wecra'nın kopyası yok (apps/desktop/src/renderer/vendor/wecra-editor): uygulama Wecra'sız derlenir.",
    );
    return UNAVAILABLE;
  }
  const desktopRequire = createRequire(join(DESKTOP, "package.json"));
  let vitePath;
  try {
    vitePath = desktopRequire.resolve("vite");
  } catch {
    say(`${relative(REPO, DESKTOP)}/node_modules yok (pnpm install): uygulama Wecra'sız derlenir.`);
    return UNAVAILABLE;
  }
  const target = resolve(out);
  const print = fingerprint(wecra);
  const stamp = join(target, ".fingerprint");
  if (
    !process.argv.includes("--force") &&
    existsSync(stamp) &&
    readFileSync(stamp, "utf8").trim() === print &&
    existsSync(join(target, "index.html"))
  ) {
    say("güncel.");
    return 0;
  }
  const vite = await import(pathToFileURL(vitePath).href);
  const react = (await import(pathToFileURL(desktopRequire.resolve("@vitejs/plugin-react")).href))
    .default;
  const { wecraStubs } = await import(pathToFileURL(join(DESKTOP, "wecra.vite.ts")).href);
  const source = wecraSource(wecra);
  const staging = `${target}.staging`;
  rmSync(staging, { recursive: true, force: true });
  const started = Date.now();
  await vite.build({
    configFile: false,
    root: HERE,
    base: "./",
    logLevel: process.env.WECRA_WEB_VERBOSE ? "info" : "warn",
    mode: "production",
    plugins: [source, wecraStubs(), react()],
    resolve: { alias: aliases(wecra) },
    worker: { format: "es", plugins: () => [wecraSource(wecra), wecraStubs()] },
    define: { "process.env.NODE_ENV": JSON.stringify("production") },
    build: {
      outDir: staging,
      emptyOutDir: true,
      target: "safari18",
      // The engine's Wasm and the fonts stay files (served by the app with their types).
      assetsInlineLimit: 0,
      modulePreload: { polyfill: false },
      chunkSizeWarningLimit: 20_000,
      reportCompressedSize: false,
      sourcemap: false,
      rolldownOptions: { input: { index: join(HERE, "index.html") } },
    },
  });
  const version = JSON.parse(readFileSync(join(wecra, "VERSION.json"), "utf8"));
  writeFileSync(
    join(staging, "wecra-web.json"),
    `${JSON.stringify(
      {
        wecra: { appVersion: version.appVersion, commit: version.commit, abiVersion: version.abiVersion },
        builtAt: new Date().toISOString(),
      },
      null,
      2,
    )}\n`,
  );
  writeFileSync(join(staging, ".fingerprint"), `${print}\n`);
  rmSync(target, { recursive: true, force: true });
  mkdirSync(dirname(target), { recursive: true });
  try {
    renameSync(staging, target);
  } catch {
    cpSync(staging, target, { recursive: true });
    rmSync(staging, { recursive: true, force: true });
  }
  say(`derlendi (${((Date.now() - started) / 1000).toFixed(1)} sn, Wecra ${version.appVersion}).`);
  return 0;
}

main().then(
  (code) => process.exit(code),
  (error) => {
    console.error(`wecra-web: derlenemedi: ${error?.stack ?? error}`);
    process.exit(1);
  },
);
