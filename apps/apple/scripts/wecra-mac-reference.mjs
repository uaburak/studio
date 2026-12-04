#!/usr/bin/env node
// The Mac's render of the iPhone pixel test's document (IOSWecraEngineTests): the same built
// Wecra page the iPhone carries (WecraWeb), run in Electron — the Mac app's own runtime (Chromium,
// WebGPU on Apple silicon), a hidden window like its canvas runner — builds the fixture document
// with Wecra's tools (texts in the brand's font, Montserrat from the design-kit's Venta fixture,
// and in Inter; shapes; a picture), bundles it as a version's `.wecra` and exports its slides at
// 2x exactly as the Mac saves a version. The iPhone opens that bundle with the same fonts and
// compares its own export to these PNGs.
//
//   node apps/apple/scripts/wecra-mac-reference.mjs --web <built WecraWeb> --out <dir>
//
// Written to `--out` (apps/apple/StudioIOS/build/wecra-reference by default: gitignored): the
// bundle, kare-N.png, meta.json. Up to date when meta.json names the same page build. Exit 3: no
// Electron here (the test then skips and says so).
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, extname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, "../../..");
const FONTS = join(REPO, "packages/design-kit/test/fixtures/venta/fonts");
const FONT_FILES = [
  "montserrat-latin-wght-normal.woff2",
  "montserrat-latin-ext-wght-normal.woff2",
];

function arg(name, fallback) {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : fallback;
}

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json",
  ".wasm": "application/wasm",
  ".ttf": "font/ttf",
  ".woff2": "font/woff2",
  ".png": "image/png",
  ".svg": "image/svg+xml",
};

/** Electron's binary: this checkout's, else the main working tree's (a worktree has none). */
function electronBinary() {
  const tried = [join(REPO, "apps/desktop/package.json")];
  try {
    const common = execFileSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], {
      cwd: REPO,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (common.endsWith(`${sep}.git`)) tried.push(join(dirname(common), "apps/desktop/package.json"));
  } catch {
    // not a git checkout
  }
  for (const pkg of tried) {
    try {
      const path = createRequire(pkg)("electron");
      if (typeof path === "string" && existsSync(path)) return path;
    } catch {
      // not installed there
    }
  }
  return null;
}

async function electronMain() {
  const { app, BrowserWindow, protocol } = await import("electron");
  const web = resolve(arg("--web"));
  const out = resolve(arg("--out"));
  protocol.registerSchemesAsPrivileged([
    {
      scheme: "studio-wecra",
      privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true },
    },
  ]);
  app.commandLine.appendSwitch("disable-renderer-backgrounding");
  await app.whenReady();
  protocol.handle("studio-wecra", (request) => {
    const url = new URL(request.url);
    const path = resolve(web, `.${decodeURIComponent(url.pathname)}`);
    if (!path.startsWith(web + sep) || !existsSync(path)) return new Response("", { status: 404 });
    return new Response(readFileSync(path), {
      headers: { "content-type": MIME[extname(path)] ?? "application/octet-stream" },
    });
  });
  const win = new BrowserWindow({
    show: false,
    width: 800,
    height: 600,
    webPreferences: { backgroundThrottling: false },
  });
  await win.loadURL("studio-wecra://app/index.html");
  await win.webContents.executeJavaScript(
    "new Promise((r) => { const t = setInterval(() => { if (window.wecraHost) { clearInterval(t); r(true); } }, 20); })",
  );
  const fonts = FONT_FILES.map((name) => ({
    key: name,
    base64: readFileSync(join(FONTS, name)).toString("base64"),
  }));
  const params = JSON.stringify({ fonts, family: "Montserrat" });
  const result = await win.webContents.executeJavaScript(
    `window.wecraHost.call("buildFixture", ${params})`,
  );
  if (process.env.WECRA_REFERENCE_DEBUG)
    console.log(
      JSON.stringify(
        await win.webContents.executeJavaScript(`window.wecraHost.call("fontFaces", {})`),
      ),
    );
  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, "fixture.wecra"), Buffer.from(result.bundle, "base64"));
  result.slides.forEach((slide, i) => {
    writeFileSync(join(out, `kare-${i + 1}.png`), Buffer.from(slide.png, "base64"));
  });
  const build = JSON.parse(readFileSync(join(web, "wecra-web.json"), "utf8"));
  writeFileSync(
    join(out, "meta.json"),
    `${JSON.stringify(
      {
        page: build.builtAt,
        wecra: build.wecra,
        gfx: result.gfx,
        electron: process.versions.electron,
        chrome: process.versions.chrome,
        fonts: FONT_FILES,
        missingFonts: result.missingFonts,
        slides: result.slides.map((s) => ({
          name: s.name,
          width: s.width,
          height: s.height,
          pixelWidth: s.pixelWidth,
          pixelHeight: s.pixelHeight,
        })),
        timings: result.timings,
      },
      null,
      2,
    )}\n`,
  );
  console.log(
    `wecra-reference: ${result.slides.length} kare (${result.gfx}, Electron ${process.versions.electron}) → ${out}`,
  );
  app.exit(0);
}

function launcher() {
  const web = arg("--web");
  const out = resolve(arg("--out", join(REPO, "apps/apple/StudioIOS/build/wecra-reference")));
  if (!web || !existsSync(join(web, "wecra-web.json"))) {
    console.log("wecra-reference: Wecra sayfası yok (uygulama Wecra'sız derlendi); atlandı.");
    return 3;
  }
  const build = JSON.parse(readFileSync(join(web, "wecra-web.json"), "utf8"));
  const metaPath = join(out, "meta.json");
  if (
    !process.argv.includes("--force") &&
    existsSync(metaPath) &&
    JSON.parse(readFileSync(metaPath, "utf8")).page === build.builtAt &&
    readdirSync(out).some((n) => n.endsWith(".png"))
  ) {
    console.log("wecra-reference: güncel.");
    return 0;
  }
  const electron = electronBinary();
  if (!electron) {
    console.log("wecra-reference: Electron yok (apps/desktop: pnpm install); atlandı.");
    return 3;
  }
  const run = spawnSync(
    electron,
    [fileURLToPath(import.meta.url), "--web", resolve(web), "--out", out],
    {
      stdio: "inherit",
      env: { ...process.env, ELECTRON_RUN_AS_NODE: undefined, WECRA_REFERENCE_MAIN: "1" },
      timeout: 120_000,
    },
  );
  return run.status ?? 1;
}

if (process.versions.electron && process.env.WECRA_REFERENCE_MAIN === "1") {
  electronMain().catch((error) => {
    console.error(`wecra-reference: ${error?.stack ?? error}`);
    process.exit(1);
  });
} else {
  process.exit(launcher());
}
