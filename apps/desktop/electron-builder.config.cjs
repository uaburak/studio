// electron-builder configuration of Studio (S3, P1): Studio.app for macOS arm64 (DMG for the
// first install, zip for Squirrel.Mac's updates) and Studio-Setup-<version>.exe for Windows x64
// (NSIS, per user, folder can be chosen). Used by scripts/package.mjs, which first builds the app
// (electron-vite), stages the self-contained host for the target platform (scripts/build-host.mjs
// → out/host) and the app's own files (out/package: main, preload, renderer and a package.json
// without dependencies, so no node_modules go into the asar). scripts/release.mjs builds a
// release with it and uploads it to GitHub; docs/PACKAGING.md.
//
// Switches (environment variables), all off by default:
//   STUDIO_APP_ID            bundle id (default net.burakkoc.studio; never change it for a
//                            released app: updates and the keychain follow it)
//   STUDIO_SIGN=developer-id sign with the keychain's "Developer ID Application: … (Q6GDNC3V8B)"
//                            (build/sign.mjs, by SHA-1); otherwise an ad-hoc signature ("-")
//   STUDIO_NOTARIZE=1        notarize (with STUDIO_SIGN=developer-id) through notarytool's
//                            keychain profile STUDIO_NOTARY_PROFILE (default glint-notary)
//   STUDIO_DMG=0             no DMG (`pnpm package` while iterating; the zip is enough to run)
const { readFileSync } = require("node:fs");
const { join } = require("node:path");

const electronVersion = JSON.parse(
  readFileSync(join(__dirname, "node_modules", "electron", "package.json"), "utf8"),
).version;
const appId = process.env.STUDIO_APP_ID || "net.burakkoc.studio";
const developerId = process.env.STUDIO_SIGN === "developer-id";
const notarize = developerId && process.env.STUDIO_NOTARIZE === "1";
if (notarize && !process.env.APPLE_KEYCHAIN_PROFILE) {
  // electron-builder's notarize reads the profile from here (notarytool --keychain-profile).
  process.env.APPLE_KEYCHAIN_PROFILE = process.env.STUDIO_NOTARY_PROFILE || "glint-notary";
}
const macTargets = [{ target: "zip", arch: ["arm64"] }];
if (process.env.STUDIO_DMG !== "0") macTargets.unshift({ target: "dmg", arch: ["arm64"] });

/** The team of the Developer ID certificate (Q6GDNC3V8B, "Bilal koç"). */
const TEAM_ID = "Q6GDNC3V8B";

/** @type {import("electron-builder").Configuration} */
module.exports = {
  appId,
  productName: "Studio",
  copyright: "© Burak Koç",
  electronVersion,
  // macOS: the Electron that pnpm installed (no download). Windows: electron-builder downloads
  // electron-v<version>-win32-x64.zip (checksum-verified, cached in ~/Library/Caches/electron).
  electronDist: (options) =>
    options.platformName === "darwin" ? join(__dirname, "node_modules", "electron", "dist") : null,
  directories: {
    app: "out/package",
    output: "release",
    buildResources: "build",
  },
  asar: true,
  // The app's code is bundled (main, preload, renderer): no node_modules in the asar. Without
  // this, electron-builder falls back to the desktop package's dependencies.
  files: ["**/*", "!**/node_modules/**"],
  npmRebuild: false,
  nodeGypRebuild: false,
  buildDependenciesFromSource: false,
  // The host runs outside the asar: native binaries (workerd, esbuild, sharp) and node_modules
  // must be real files. Copied from `out` with a filter: electron-builder always skips a
  // `node_modules` at the root of a copied folder, but not one below it (host/node_modules).
  // build-host.mjs stages it for the platform being packaged (package.mjs).
  extraResources: [{ from: "out", to: ".", filter: ["host/**/*"] }],
  // Updates (src/main/updater.ts): electron-updater reads latest-mac.yml / latest.yml and the
  // files they name from this repository's GitHub releases; this writes resources/app-update.yml.
  // scripts/release.mjs builds with --publish never and uploads with `gh release create`. No
  // token in the app: while the repository is private, checks answer 404 (shown calmly).
  publish: [{ provider: "github", owner: "uaburak", repo: "studio", releaseType: "release" }],
  mac: {
    target: macTargets,
    // biome-ignore lint/suspicious/noTemplateCurlyInString: electron-builder's own macros.
    artifactName: "Studio-${version}-${arch}-mac.${ext}",
    category: "public.app-category.productivity",
    icon: "build/icon.icns",
    // Developer ID (Squirrel.Mac installs an update only when its signature matches the running
    // app's, and Gatekeeper opens a downloaded copy without a warning), or ad-hoc while
    // iterating. electron-builder finds the identity by team; build/sign.mjs hands codesign its
    // hash (the name's "ç" defeats codesign).
    identity: developerId ? TEAM_ID : "-",
    ...(developerId ? { sign: "./build/sign.mjs" } : {}),
    hardenedRuntime: true,
    entitlements: "build/entitlements.mac.plist",
    entitlementsInherit: "build/entitlements.mac.plist",
    gatekeeperAssess: false,
    // notarytool with the keychain profile in APPLE_KEYCHAIN_PROFILE (set above).
    notarize,
    minimumSystemVersion: "13.0",
    extendInfo: {
      NSHumanReadableCopyright: "© Burak Koç",
      // Bonjour (the LAN gateway is advertised as _studio._tcp).
      NSBonjourServices: ["_studio._tcp"],
      NSLocalNetworkUsageDescription:
        "Studio, telefonundaki Studio uygulamasının bu Mac'e yerel ağdan bağlanabilmesi için yerel ağı kullanır.",
      // "Çıktı klasörü" (main/output-folder.ts): the suggested one is ~/Documents/Studio; a folder
      // picked on the Desktop, in Downloads or on an external disk works the same way.
      NSDocumentsFolderUsageDescription:
        "Studio, onayladığın içerikleri ve ürettiği görselleri Belgeler'deki çıktı klasörüne kaydeder.",
      NSDesktopFolderUsageDescription:
        "Studio, onayladığın içerikleri ve ürettiği görselleri seçtiğin çıktı klasörüne kaydeder.",
      NSDownloadsFolderUsageDescription:
        "Studio, onayladığın içerikleri ve ürettiği görselleri seçtiğin çıktı klasörüne kaydeder.",
      NSRemovableVolumesUsageDescription:
        "Studio, onayladığın içerikleri ve ürettiği görselleri seçtiğin çıktı klasörüne kaydeder.",
    },
  },
  dmg: {
    // biome-ignore lint/suspicious/noTemplateCurlyInString: electron-builder's own macros.
    artifactName: "Studio-${version}.${ext}",
    // The app inside is signed (and notarized); the image itself needs no signature.
    sign: false,
  },
  win: {
    target: [{ target: "nsis", arch: ["x64"] }],
    icon: "build/icon.ico",
    // Unsigned (no Windows certificate; SmartScreen warns once, docs/PACKAGING.md), but Studio.exe
    // still gets Studio's icon and version resources: electron-builder edits them in JavaScript
    // (resedit), no Wine. `signAndEditExecutable: false` would skip the icon too.
    signExecutable: false,
    // Unsigned: no publisherName in app-update.yml, so electron-updater does not ask the NSIS
    // update for a signature (latest.yml's sha512 is still checked; updater.ts).
    verifyUpdateCodeSignature: false,
  },
  toolsets: {
    // makensis 3.12 (electron-builder's unified bundle, checksum-pinned by electron-builder). The
    // legacy 3.0.4.1 Mac binary (x86_64, under Rosetta) dies with std::bad_alloc on this macOS.
    nsis: "1.2.1",
  },
  nsis: {
    oneClick: false,
    // Per user (no administrator, %LOCALAPPDATA%\Programs\Studio by default); the folder can be
    // changed on the installer's second page.
    perMachine: false,
    allowElevation: false,
    allowToChangeInstallationDirectory: true,
    installerIcon: "build/icon.ico",
    uninstallerIcon: "build/icon.ico",
    createDesktopShortcut: true,
    createStartMenuShortcut: true,
    shortcutName: "Studio",
    // biome-ignore lint/suspicious/noTemplateCurlyInString: electron-builder's own macros.
    artifactName: "Studio-Setup-${version}.${ext}",
  },
  electronFuses: {
    // Kept on: the host runs wrangler, the gateway and the worker with this app's own binary as
    // Node (ELECTRON_RUN_AS_NODE=1), so the computer needs no Node install. Trade-off in
    // docs/PACKAGING.md.
    runAsNode: true,
    enableCookieEncryption: true,
    enableNodeOptionsEnvironmentVariable: false,
    enableNodeCliInspectArguments: false,
    enableEmbeddedAsarIntegrityValidation: true,
    onlyLoadAppFromAsar: true,
    loadBrowserProcessSpecificV8Snapshot: false,
    grantFileProtocolExtraPrivileges: false,
  },
};
