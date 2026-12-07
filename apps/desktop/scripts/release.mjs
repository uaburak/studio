#!/usr/bin/env node
// Builds a Studio release and publishes it on GitHub (uaburak/studio), where installed copies pick
// it up on their own (src/main/updater.ts, docs/PACKAGING.md "Sürüm yayınlamak"):
//
//   pnpm release <x.y.z> <notes.md> [--mac] [--win] [--dry-run] [--upload-only] [--no-notarize]
//
//   (no platform)  macOS and Windows; --mac / --win: only that one (both: both)
//   --dry-run      checks, builds, signs, notarizes and verifies as usual, then prints the upload,
//                  the commit, the tag and the publication instead of doing them; the version
//                  files go back to what they were
//   --upload-only  skips the build: uploads the files already in apps/desktop/release for
//                  <x.y.z> (a release whose upload failed), then commits, tags and publishes
//   --no-notarize  signs with Developer ID but skips Apple's notarization (and its checks): for
//                  a test build only, Gatekeeper warns on other Macs
//
// Order: preflight (clean tree, a newer version, the Developer ID certificate, the notary
// profile, `gh auth status`, no tag / release yet) → the version into apps/desktop/package.json
// (the one source), apps/api/src/version.ts, apps/mcp/openapi.json and the iPhone app's
// MARKETING_VERSION → scripts/package.mjs (Developer ID, hardened runtime, notarized, stapled) →
// codesign / spctl / stapler checks and the packaged app's --self-test → a draft GitHub release
// with every file (installers, zip, blockmaps, latest*.yml; a draft is invisible to updaters) →
// the version commit and the tag vX.Y.Z → the tag pushed → the draft published as latest.
// A failure before the commit puts the version files back.
//
// Once per Mac (the same as Wecra's and Glint's):
//   - "Developer ID Application" certificate of team Q6GDNC3V8B in the login keychain
//     (Xcode › Settings › Accounts › Manage Certificates › +)
//   - notary credentials: xcrun notarytool store-credentials glint-notary --apple-id <id>
//     --team-id Q6GDNC3V8B  (another profile: STUDIO_NOTARY_PROFILE=<name>)
//   - gh signed in with access to uaburak/studio (gh auth login)
import { execFileSync, spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const desktop = resolve(here, "..");
const root = resolve(desktop, "../..");
const releaseDir = join(desktop, "release");

export const REPO = "uaburak/studio";
export const TEAM_ID = "Q6GDNC3V8B";
/** GitHub's limit for one release asset. */
export const MAX_ASSET = 2 * 1024 * 1024 * 1024;

/** The files that carry the version, relative to the repo root. */
export const VERSION_FILES = {
  desktop: "apps/desktop/package.json",
  api: "apps/api/src/version.ts",
  openapi: "apps/mcp/openapi.json",
  ios: "apps/apple/StudioIOS/Config/Base.xcconfig",
};

// --- pure helpers (tested in test/main/release-script.test.ts) ----------------------------------

export function parseArgs(argv) {
  const options = {
    version: "",
    notes: "",
    mac: false,
    win: false,
    dryRun: false,
    uploadOnly: false,
    notarize: true,
  };
  for (const arg of argv) {
    if (arg === "--mac") options.mac = true;
    else if (arg === "--win") options.win = true;
    else if (arg === "--dry-run") options.dryRun = true;
    else if (arg === "--upload-only") options.uploadOnly = true;
    else if (arg === "--no-notarize") options.notarize = false;
    else if (arg.startsWith("-")) throw new UsageError(`unknown option ${arg}`);
    else if (!options.version) options.version = arg;
    else if (!options.notes) options.notes = arg;
    else throw new UsageError(`unexpected argument ${arg}`);
  }
  if (!/^\d+\.\d+\.\d+$/.test(options.version)) {
    throw new UsageError(options.version ? `not a version: ${options.version}` : "no version");
  }
  if (!options.notes) throw new UsageError("no release notes (a Markdown file)");
  if (!options.mac && !options.win) {
    options.mac = true;
    options.win = true;
  }
  return options;
}

export class UsageError extends Error {}

/** > 0 when a is newer than b ("1.0.0" vs "0.1.0"). */
export function compareVersions(a, b) {
  const pa = a.split(".").map(Number);
  const pb = b.split(".").map(Number);
  for (let i = 0; i < 3; i++) {
    if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pa[i] ?? 0) - (pb[i] ?? 0);
  }
  return 0;
}

/** Each version file's text with `version` in it. */
export function withVersion(kind, text, version) {
  switch (kind) {
    case "desktop": {
      const json = JSON.parse(text);
      json.version = version;
      return `${JSON.stringify(json, null, 2)}\n`;
    }
    case "openapi": {
      // In place (the file is formatted by biome): the first "version" after "info".
      const info = text.indexOf('"info"');
      const at = info < 0 ? -1 : text.slice(info).search(/"version":\s*"[^"]*"/);
      if (at < 0) throw new Error("no info.version in apps/mcp/openapi.json");
      const start = info + at;
      const end = text.indexOf('"', text.indexOf(":", start) + 1);
      const close = text.indexOf('"', end + 1);
      return `${text.slice(0, end + 1)}${version}${text.slice(close)}`;
    }
    case "api": {
      const next = text.replace(/API_VERSION = "[^"]*"/, `API_VERSION = "${version}"`);
      if (next === text && !text.includes(`API_VERSION = "${version}"`))
        throw new Error("no API_VERSION in apps/api/src/version.ts");
      return next;
    }
    case "ios": {
      const next = text.replace(/^MARKETING_VERSION = .*$/m, `MARKETING_VERSION = ${version}`);
      if (!/^MARKETING_VERSION = /m.test(text))
        throw new Error("no MARKETING_VERSION in Base.xcconfig");
      return next;
    }
    default:
      throw new Error(`unknown version file ${kind}`);
  }
}

/** What goes up: binaries and blockmaps first, the feeds (latest*.yml) last. */
export function releaseFiles(names, version, { mac, win }) {
  const pick = (re) => names.filter((n) => re.test(n)).sort();
  const v = version.replaceAll(".", "\\.");
  const binaries = [
    ...(mac ? pick(new RegExp(`^Studio-${v}(\\.dmg|-arm64-mac\\.zip)$`)) : []),
    ...(win ? pick(new RegExp(`^Studio-Setup-${v}\\.exe$`)) : []),
  ];
  const blockmaps = names
    .filter((n) => n.endsWith(".blockmap") && binaries.includes(n.slice(0, -".blockmap".length)))
    .sort();
  const feeds = [...(mac ? ["latest-mac.yml"] : []), ...(win ? ["latest.yml"] : [])].filter((n) =>
    names.includes(n),
  );
  return { binaries, blockmaps, feeds, all: [...binaries, ...blockmaps, ...feeds] };
}

/** What must be there for a platform; the missing names. */
export function missingFiles(files, version, { mac, win }) {
  const need = [
    ...(mac ? [`Studio-${version}.dmg`, `Studio-${version}-arm64-mac.zip`, "latest-mac.yml"] : []),
    ...(win ? [`Studio-Setup-${version}.exe`, "latest.yml"] : []),
  ];
  return need.filter((n) => !files.all.includes(n));
}

// --- the run ---------------------------------------------------------------------------------------

const bold = (s) => `\x1b[1m${s}\x1b[0m`;
function step(message) {
  console.log(`\n${bold(`==> ${message}`)}`);
}
function die(message) {
  console.error(`\x1b[31mhata:\x1b[0m ${message}`);
  process.exit(1);
}

function sh(command, args, options = {}) {
  return execFileSync(command, args, {
    cwd: root,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    ...options,
  });
}
function ok(command, args, options = {}) {
  return (
    spawnSync(command, args, { cwd: root, stdio: "ignore", timeout: 60_000, ...options }).status ===
    0
  );
}
function run(command, args, env = {}) {
  console.log(`  $ ${command} ${args.join(" ")}`);
  const result = spawnSync(command, args, {
    cwd: root,
    stdio: "inherit",
    env: { ...process.env, ...env },
  });
  if (result.status !== 0) throw new Error(`${command} failed (${result.status ?? result.error})`);
}
const quote = (s) => (/^[\w./:@=-]+$/.test(s) ? s : `'${s.replaceAll("'", "'\\''")}'`);

async function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    if (!(error instanceof UsageError)) throw error;
    console.error(`hata: ${error.message}`);
    console.error(
      "kullanım: pnpm release <x.y.z> <notlar.md> [--mac] [--win] [--dry-run] [--upload-only] [--no-notarize]",
    );
    process.exit(64);
  }
  const { version, mac, win, dryRun, uploadOnly, notarize } = options;
  const notes = resolve(process.env.INIT_CWD ?? process.cwd(), options.notes);
  if (!existsSync(notes)) die(`sürüm notları yok: ${notes}`);
  const tag = `v${version}`;
  const notaryProfile = process.env.STUDIO_NOTARY_PROFILE || "glint-notary";
  const platforms = [mac && "macOS", win && "Windows"].filter(Boolean).join(" + ");
  const current = JSON.parse(readFileSync(join(root, VERSION_FILES.desktop), "utf8")).version;

  // Everything that can fail for want of setup is checked before the version changes.
  step(`Ön denetimler (Studio ${version}, ${platforms}${dryRun ? ", deneme" : ""})`);
  if (process.platform !== "darwin") die("sürüm bir Mac'te derlenir");
  if (!uploadOnly) {
    if (sh("git", ["status", "--porcelain"]).trim())
      die("çalışma ağacı temiz değil: önce commit et");
    if (compareVersions(version, current) <= 0)
      die(
        `${version}, şu anki ${current} sürümünden büyük değil (kurulu kopyalar yalnızca yenisini alır)`,
      );
    if (mac) {
      const identities = sh("/usr/bin/security", ["find-identity", "-v", "-p", "codesigning"]);
      if (
        !identities
          .split("\n")
          .some((l) => l.includes('"Developer ID Application: ') && l.includes(`(${TEAM_ID})"`))
      )
        die(`Anahtar Zinciri'nde "Developer ID Application: … (${TEAM_ID})" sertifikası yok`);
      console.log(`  Developer ID sertifikası (${TEAM_ID}) var`);
      if (notarize) {
        if (!ok("xcrun", ["notarytool", "history", "--keychain-profile", notaryProfile]))
          die(
            `notarize profili yok: ${notaryProfile} (xcrun notarytool store-credentials ${notaryProfile} …)`,
          );
        console.log(`  notarize profili ${notaryProfile} var`);
      } else {
        console.log("  notarize kapalı (--no-notarize)");
      }
    }
  } else if (current !== version) {
    die(`--upload-only: apps/desktop/package.json ${current}, ${version} değil`);
  }
  if (!ok("gh", ["auth", "status"])) die("gh oturumu yok (gh auth login)");
  console.log("  gh oturumu açık");
  if (!uploadOnly && ok("git", ["rev-parse", "-q", "--verify", `refs/tags/${tag}`]))
    die(`${tag} etiketi zaten var`);
  const existing = spawnSync("gh", ["release", "view", tag, "--repo", REPO, "--json", "isDraft"], {
    cwd: root,
    encoding: "utf8",
  });
  const draftExists = existing.status === 0 && /"isDraft":\s*true/.test(existing.stdout);
  if (existing.status === 0 && !(uploadOnly && draftExists))
    die(`${REPO} deposunda ${tag} sürümü zaten var`);
  console.log(`  ${tag} etiketi ve sürümü yok`);

  // The version into its files; put back unless the commit happened (or on a dry run).
  const backup = mkdtempSync(join(tmpdir(), "studio-release-"));
  let committed = false;
  const restore = () => {
    if (committed || uploadOnly) return;
    for (const [kind, file] of Object.entries(VERSION_FILES)) {
      const saved = join(backup, kind);
      if (existsSync(saved)) copyFileSync(saved, join(root, file));
    }
    console.error("Sürüm dosyaları eski haline getirildi.");
  };
  process.on("exit", restore);
  for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => process.exit(130));

  if (!uploadOnly) {
    step(`Sürüm ${current} → ${version}`);
    for (const [kind, file] of Object.entries(VERSION_FILES)) {
      const path = join(root, file);
      copyFileSync(path, join(backup, kind));
      writeFileSync(path, withVersion(kind, readFileSync(path, "utf8"), version));
      console.log(`  ${file}`);
    }

    step(
      "Derleme" +
        (mac
          ? notarize
            ? ": Developer ID imzası ve notarize (birkaç dakika)"
            : ": Developer ID imzası"
          : ""),
    );
    rmSync(releaseDir, { recursive: true, force: true });
    run(
      process.execPath,
      [join(here, "package.mjs"), ...(mac ? ["--mac"] : []), ...(win ? ["--win"] : [])],
      {
        STUDIO_SIGN: "developer-id",
        STUDIO_NOTARIZE: notarize ? "1" : "0",
        STUDIO_NOTARY_PROFILE: notaryProfile,
      },
    );

    if (mac) {
      step("Mac paketini doğrulama");
      const app = join(releaseDir, "mac-arm64", "Studio.app");
      if (!existsSync(app)) die(`uygulama yok: ${app}`);
      run("codesign", ["--verify", "--deep", "--strict", "--verbose=2", app]);
      const signing = spawnSync("codesign", ["-dvv", app], { encoding: "utf8" }).stderr;
      if (!new RegExp(`^Authority=Developer ID Application: .*\\(${TEAM_ID}\\)`, "m").test(signing))
        die("uygulama Developer ID ile imzalı değil");
      if (!/flags=.*runtime/.test(signing)) die("uygulamada sertleştirilmiş çalışma zamanı yok");
      if (!new RegExp(`^TeamIdentifier=${TEAM_ID}$`, "m").test(signing))
        die("takım kimliği yanlış");
      console.log(`  Developer ID (${TEAM_ID}), hardened runtime`);
      if (notarize) {
        const assess = spawnSync("spctl", ["-a", "-vv", "-t", "exec", app], { encoding: "utf8" });
        console.log(`  ${(assess.stderr || assess.stdout).trim().replaceAll("\n", "\n  ")}`);
        if (!/source=Notarized Developer ID/.test(`${assess.stderr}${assess.stdout}`))
          die("Gatekeeper uygulamayı notarize görmüyor");
        run("xcrun", ["stapler", "validate", app]);
      }
      const plist = sh("/usr/libexec/PlistBuddy", [
        "-c",
        "Print :CFBundleShortVersionString",
        join(app, "Contents", "Info.plist"),
      ]).trim();
      if (plist !== version) die(`uygulamanın sürümü ${plist}, ${version} değil`);
      const feed = readFileSync(join(app, "Contents", "Resources", "app-update.yml"), "utf8");
      if (
        !/provider: github/.test(feed) ||
        !/repo: studio/.test(feed) ||
        !/owner: uaburak/.test(feed)
      )
        die("app-update.yml GitHub'daki uaburak/studio'yu göstermiyor");
      console.log("  app-update.yml → github uaburak/studio");
      step("Paketin öz sınaması (--self-test)");
      run(join(app, "Contents", "MacOS", "Studio"), ["--self-test"]);
    }
    if (win) {
      step("Windows paketini doğrulama");
      const feed = join(releaseDir, "win-unpacked", "resources", "app-update.yml");
      if (!existsSync(feed) || !/repo: studio/.test(readFileSync(feed, "utf8")))
        die("win-unpacked/resources/app-update.yml yok ya da yanlış");
      const workerd = join(
        releaseDir,
        "win-unpacked",
        "resources",
        "host",
        "node_modules",
        "@cloudflare",
        "workerd-windows-64",
        "bin",
        "workerd.exe",
      );
      if (!existsSync(workerd)) die("Windows paketinde workerd.exe yok");
      console.log("  app-update.yml ve win32 ikilileri tamam");
    }
  }

  step("Dosyalar");
  const files = releaseFiles(existsSync(releaseDir) ? readdirSync(releaseDir) : [], version, {
    mac,
    win,
  });
  const missing = missingFiles(files, version, { mac, win });
  if (missing.length) die(`release/ içinde eksik: ${missing.join(", ")}`);
  for (const feed of files.feeds) {
    if (
      !new RegExp(`^version: ${version.replaceAll(".", "\\.")}$`, "m").test(
        readFileSync(join(releaseDir, feed), "utf8"),
      )
    )
      die(`${feed} ${version} için değil`);
  }
  for (const name of files.all) {
    const size = statSync(join(releaseDir, name)).size;
    if (size > MAX_ASSET) die(`${name} GitHub'ın 2 GiB sınırını aşıyor`);
    console.log(`  ${name.padEnd(44)} ${(size / 1024 / 1024).toFixed(1)} MB`);
  }
  const paths = files.all.map((n) => relative(root, join(releaseDir, n)));

  const versionFiles = Object.values(VERSION_FILES);
  const commands = [
    // A draft first: invisible to installed copies until the tag is there and it is published.
    draftExists
      ? ["gh", "release", "upload", tag, ...paths, "--repo", REPO, "--clobber"]
      : [
          "gh",
          "release",
          "create",
          tag,
          ...paths,
          "--repo",
          REPO,
          "--draft",
          "--title",
          `Studio ${version}`,
          "--notes-file",
          notes,
        ],
    ...(uploadOnly && !sh("git", ["status", "--porcelain", "--", ...versionFiles]).trim()
      ? []
      : [
          ["git", "add", "--", ...versionFiles],
          ["git", "commit", "-m", `Studio ${version}`, "--", ...versionFiles],
        ]),
    ...(ok("git", ["rev-parse", "-q", "--verify", `refs/tags/${tag}`])
      ? []
      : [["git", "tag", "-a", tag, "-m", `Studio ${version}`]]),
    // The tag carries the version commit to GitHub; the branch is pushed as usual afterwards.
    ["git", "push", "origin", `refs/tags/${tag}`],
    ["gh", "release", "edit", tag, "--repo", REPO, "--draft=false", "--latest"],
  ];

  if (dryRun) {
    step("Deneme bitti: hiçbir şey yüklenmedi, commit ya da etiket yok");
    for (const c of commands) console.log(`  [deneme] ${c.map(quote).join(" ")}`);
    return;
  }

  step(`GitHub'a yükleme (${REPO}, ${tag})`);
  try {
    run(commands[0][0], commands[0].slice(1));
  } catch (error) {
    die(`yükleme başarısız (${error.message}); --upload-only ile yeniden dene`);
  }
  step("Commit, etiket, yayın");
  for (const c of commands.slice(1)) {
    run(c[0], c.slice(1));
    if (c[0] === "git" && c[1] === "commit") committed = true;
  }
  committed = true;
  step(`Studio ${version} yayında`);
  console.log(`  https://github.com/${REPO}/releases/tag/${tag}`);
  console.log(
    "  Kurulu kopyalar bir sonraki günlük denetimde (ya da Güncellemeleri denetle ile) alır.",
  );
  console.log("  Dalı da gönder: git push");
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => die(error instanceof Error ? error.message : String(error)));
}
