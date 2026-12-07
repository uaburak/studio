#!/usr/bin/env node
// Builds Studio's packages (S3, P1): the app (electron-vite, Wecra's editor must be vendored),
// then per platform the self-contained host for it (build-host.mjs → out/host), the staged app
// folder (out/package: main, preload, renderer and a package.json without dependencies), and
// electron-builder (electron-builder.config.cjs):
//
//   --mac (default)  release/mac-arm64/Studio.app, Studio-<version>.dmg, Studio-<version>-arm64-mac.zip,
//                    latest-mac.yml (+ .blockmap files)
//   --win            release/win-unpacked/, Studio-Setup-<version>.exe, latest.yml (+ .blockmap)
//
//   pnpm --filter @studio/desktop package [-- --win]           (root: pnpm package)
//   node scripts/package.mjs [--mac] [--win] [--skip-build]    (reuse out/main, out/preload, out/renderer)
//
// Signing and notarizing follow the environment (electron-builder.config.cjs: STUDIO_SIGN,
// STUDIO_NOTARIZE); scripts/release.mjs sets them for a release.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const desktop = resolve(here, "..");
const out = join(desktop, "out");
const stage = join(out, "package");
const release = join(desktop, "release");

const args = process.argv.slice(2);
const unknown = args.filter((a) => !["--mac", "--win", "--skip-build"].includes(a));
if (unknown.length) {
  console.error(`[package] unknown option ${unknown.join(" ")} (--mac, --win, --skip-build)`);
  process.exit(64);
}
const wantWin = args.includes("--win");
const wantMac = args.includes("--mac") || !wantWin;

/** The platforms built, in order: [electron-builder flags, build-host target]. */
const PLATFORMS = [
  ...(wantMac
    ? [{ name: "mac", builder: ["--mac", "--arm64"], platform: "darwin", arch: "arm64" }]
    : []),
  ...(wantWin
    ? [{ name: "win", builder: ["--win", "--x64"], platform: "win32", arch: "x64" }]
    : []),
];

function run(command, commandArgs, env = {}) {
  console.log(`[package] ${command} ${commandArgs.join(" ")}`);
  const result = spawnSync(command, commandArgs, {
    cwd: desktop,
    stdio: "inherit",
    env: { ...process.env, ...env },
  });
  if (result.status !== 0) {
    console.error(`[package] ${command} failed (${result.status ?? result.error?.message})`);
    process.exit(result.status ?? 1);
  }
}

function size(path) {
  const s = lstatSync(path);
  if (s.isSymbolicLink()) return 0;
  if (!s.isDirectory()) return s.size;
  let total = 0;
  for (const name of readdirSync(path)) total += size(join(path, name));
  return total;
}

const bin = (name) => join(desktop, "node_modules", ".bin", name);

if (!args.includes("--skip-build")) {
  // The packaged renderer must contain Wecra's editor: no STUDIO_WECRA_OPTIONAL here.
  run(process.execPath, [join(here, "wecra-guard.mjs"), "--", bin("electron-vite"), "build"], {
    STUDIO_WECRA_OPTIONAL: "",
  });
}

// The asar carries no node_modules: a package the main process still imports by name would only
// fail on the owner's computer, when that code first runs (woff2-encoder and kiwi-schema did).
// Bundle it instead (electron.vite.config.ts, externalizeDeps.exclude).
{
  const bare = new Set();
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (/\.(c|m)?js$/.test(entry.name)) {
        const code = readFileSync(path, "utf8");
        for (const m of code.matchAll(/(?:\bfrom|\bimport\(|\brequire\()\s*"([^"./$][^"\s]*)"/g)) {
          const name = m[1];
          // npm names only: a Turkish word after "from" in a string is not an import.
          if (!/^(@[a-z0-9-]+\/)?[a-z0-9][a-z0-9._-]*(\/.*)?$/.test(name)) continue;
          if (name !== "electron" && !name.startsWith("node:")) bare.add(name);
        }
      }
    }
  };
  walk(join(out, "main"));
  if (bare.size > 0) {
    console.error(
      `[package] ana süreç paketlenmemiş modül(ler) içe aktarıyor: ${[...bare].join(", ")}. ` +
        "electron.vite.config.ts içinde externalizeDeps.exclude listesine ekleyin.",
    );
    process.exit(1);
  }
}

// The app's own files, and a package.json without dependencies (nothing else goes in the asar).
rmSync(stage, { recursive: true, force: true });
mkdirSync(stage, { recursive: true });
for (const part of ["main", "preload", "renderer"]) {
  cpSync(join(out, part), join(stage, part), { recursive: true });
}
const pkg = JSON.parse(readFileSync(join(desktop, "package.json"), "utf8"));
writeFileSync(
  join(stage, "package.json"),
  `${JSON.stringify(
    {
      name: "studio",
      productName: "Studio",
      version: pkg.version,
      description: pkg.description,
      author: "Burak Koç",
      type: "module",
      main: "main/index.js",
    },
    null,
    2,
  )}\n`,
);

/**
 * makensis copies an included file's folder into a 260-character buffer (`__FILEDIR__`) and
 * aborts past it. electron-builder includes its NSIS templates from pnpm's store, whose folder
 * names are long: from a deep checkout (an agent's git worktree) the folder passes 260. Then
 * makensis runs through a small wrapper (ELECTRON_BUILDER_NSIS_DIR) that hands it the templates
 * through a short symlink instead. A checkout at a usual depth needs none of this.
 */
async function nsisEnv() {
  const env = {
    // makensis converts its strings with iconv's "wchar_t", which this macOS reads by the locale:
    // in the C locale (no LANG, as under a GUI app or an agent) every non-ASCII code fails and
    // makensis dies with std::bad_alloc.
    LC_ALL: "en_US.UTF-8",
  };
  const requireBuilder = createRequire(
    createRequire(join(desktop, "package.json")).resolve("electron-builder"),
  );
  const lib = dirname(requireBuilder.resolve("app-builder-lib/package.json"));
  const templates = join(lib, "templates", "nsis");
  if (join(templates, "include").length < 240) return env;
  const { getMakeNsisPath } = requireBuilder("app-builder-lib/out/toolsets/windows.js");
  const config = requireBuilder(join(desktop, "electron-builder.config.cjs"));
  const real = await getMakeNsisPath(config.toolsets?.nsis, undefined);
  const short = join(
    tmpdir(),
    `studio-nsis-${createHash("sha1").update(templates).digest("hex").slice(0, 8)}`,
  );
  // the link from an earlier build: unlink it (rmSync refuses a link to a folder)
  try {
    unlinkSync(short);
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
  symlinkSync(templates, short);
  const dir = join(out, "nsis-short-path");
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(join(dir, "mac"), { recursive: true });
  symlinkSync(join(dirname(real.path), "elevate.exe"), join(dir, "elevate.exe"));
  writeFileSync(
    join(dir, "mac", "makensis"),
    [
      "#!/bin/bash",
      "# Written by scripts/package.mjs: makensis with electron-builder's NSIS templates behind a",
      "# short symlink (makensis aborts on an included file's folder past 260 characters).",
      "set -euo pipefail",
      "args=()",
      // biome-ignore lint/suspicious/noTemplateCurlyInString: bash parameter expansion
      'for a in "$@"; do args+=("${a//"$STUDIO_NSIS_LONG"/"$STUDIO_NSIS_SHORT"}"); done',
      // biome-ignore lint/suspicious/noTemplateCurlyInString: bash parameter expansion
      'sed "s#${STUDIO_NSIS_LONG}#${STUDIO_NSIS_SHORT}#g" | "$STUDIO_NSIS_MAKENSIS" "${args[@]}"',
      "",
    ].join("\n"),
    { mode: 0o755 },
  );
  console.log(`[package] NSIS templates through ${short} (the checkout's path is long)`);
  return {
    ...env,
    ELECTRON_BUILDER_NSIS_DIR: dir,
    STUDIO_NSIS_LONG: templates,
    STUDIO_NSIS_SHORT: short,
    STUDIO_NSIS_MAKENSIS: real.path,
  };
}

for (const target of PLATFORMS) {
  // out/host is the target's: its native packages (workerd, esbuild, sharp) and, on a Mac, the
  // Swift helper.
  run(process.execPath, [
    join(here, "build-host.mjs"),
    "--platform",
    target.platform,
    "--arch",
    target.arch,
  ]);
  run(
    bin("electron-builder"),
    ["--config", "electron-builder.config.cjs", ...target.builder, "--publish", "never"],
    target.platform === "win32" ? await nsisEnv() : {},
  );
}

const mb = (bytes) => `${(bytes / 1024 / 1024).toFixed(0)} MB`;
for (const folder of ["mac-arm64/Studio.app", "win-unpacked"]) {
  const path = join(release, folder);
  if (existsSync(path)) console.log(`[package] ${path} (${mb(size(path))})`);
}
for (const name of readdirSync(release)) {
  if (
    (/\.(zip|dmg|exe|yml|blockmap)$/.test(name) && name.includes(pkg.version)) ||
    /^latest.*\.yml$/.test(name)
  ) {
    console.log(`[package] ${join(release, name)} (${mb(size(join(release, name)))})`);
  }
}
