// The release script's pure parts (scripts/release.mjs), the platform filter of the host's
// node_modules (scripts/platform-fit.mjs), the Developer ID lookup (build/sign.mjs), the .ico
// writer (scripts/make-icon.mjs is a script: its writer is checked through the committed file)
// and the electron-builder configuration that updates read.
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
// @ts-expect-error: plain ES module scripts, no types.
import { developerIdHash } from "../../build/sign.mjs";
// @ts-expect-error: plain ES module scripts, no types.
import { fitsList, fitsTarget } from "../../scripts/platform-fit.mjs";
import {
  compareVersions,
  missingFiles,
  parseArgs,
  releaseFiles,
  UsageError,
  VERSION_FILES,
  withVersion,
  // @ts-expect-error: plain ES module scripts, no types.
} from "../../scripts/release.mjs";

const desktop = resolve(import.meta.dirname, "../..");
const repo = resolve(desktop, "../..");

describe("release.mjs arguments", () => {
  it("version and notes, both platforms by default", () => {
    expect(parseArgs(["1.0.0", "notes.md"])).toMatchObject({
      version: "1.0.0",
      notes: "notes.md",
      mac: true,
      win: true,
      dryRun: false,
      uploadOnly: false,
      notarize: true,
    });
    expect(parseArgs(["1.2.3", "n.md", "--win", "--dry-run"])).toMatchObject({
      mac: false,
      win: true,
      dryRun: true,
    });
    expect(parseArgs(["1.2.3", "n.md", "--mac", "--no-notarize", "--upload-only"])).toMatchObject({
      mac: true,
      win: false,
      notarize: false,
      uploadOnly: true,
    });
  });
  it("refuses a bad version, missing notes, unknown options", () => {
    expect(() => parseArgs(["1.0", "n.md"])).toThrow(UsageError);
    expect(() => parseArgs(["v1.0.0", "n.md"])).toThrow(UsageError);
    expect(() => parseArgs(["1.0.0"])).toThrow(/notes/);
    expect(() => parseArgs(["1.0.0", "n.md", "--push"])).toThrow(/unknown option/);
  });
  it("compares versions numerically", () => {
    expect(compareVersions("1.0.0", "0.1.0")).toBeGreaterThan(0);
    expect(compareVersions("1.10.0", "1.9.9")).toBeGreaterThan(0);
    expect(compareVersions("1.0.0", "1.0.0")).toBe(0);
    expect(compareVersions("0.9.0", "1.0.0")).toBeLessThan(0);
  });
});

describe("release.mjs version files", () => {
  it("writes one number into desktop, API, MCP spec and the iPhone app", () => {
    for (const [kind, file] of Object.entries(VERSION_FILES) as [string, string][]) {
      const text = readFileSync(join(repo, file), "utf8");
      const next = withVersion(kind, text, "9.8.7");
      expect(next, file).toContain("9.8.7");
      // nothing else changes: same number of lines
      expect(next.split("\n").length, file).toBe(text.split("\n").length);
    }
    const desktopPkg = JSON.parse(
      withVersion("desktop", readFileSync(join(repo, VERSION_FILES.desktop), "utf8"), "9.8.7"),
    );
    expect(desktopPkg.version).toBe("9.8.7");
    expect(withVersion("api", 'export const API_VERSION = "0.0.0";\n', "1.0.0")).toBe(
      'export const API_VERSION = "1.0.0";\n',
    );
    expect(withVersion("ios", "A = 1\nMARKETING_VERSION = 0.1.0\nB = 2\n", "1.0.0")).toBe(
      "A = 1\nMARKETING_VERSION = 1.0.0\nB = 2\n",
    );
    const spec = JSON.parse(
      withVersion(
        "openapi",
        '{"openapi":"3.1.0","info":{"title":"Studio API","version":"0.0.0"}}',
        "1.0.0",
      ),
    );
    expect(spec.info).toEqual({ title: "Studio API", version: "1.0.0" });
  });
});

describe("release.mjs files", () => {
  const names = [
    "Studio-1.0.0.dmg",
    "Studio-1.0.0.dmg.blockmap",
    "Studio-1.0.0-arm64-mac.zip",
    "Studio-1.0.0-arm64-mac.zip.blockmap",
    "Studio-Setup-1.0.0.exe",
    "Studio-Setup-1.0.0.exe.blockmap",
    "Studio-0.9.0.dmg",
    "latest-mac.yml",
    "latest.yml",
    "builder-debug.yml",
    "mac-arm64",
    "win-unpacked",
  ];
  it("binaries and blockmaps first, the feeds last", () => {
    const files = releaseFiles(names, "1.0.0", { mac: true, win: true });
    expect(files.all).toEqual([
      "Studio-1.0.0-arm64-mac.zip",
      "Studio-1.0.0.dmg",
      "Studio-Setup-1.0.0.exe",
      "Studio-1.0.0-arm64-mac.zip.blockmap",
      "Studio-1.0.0.dmg.blockmap",
      "Studio-Setup-1.0.0.exe.blockmap",
      "latest-mac.yml",
      "latest.yml",
    ]);
    expect(missingFiles(files, "1.0.0", { mac: true, win: true })).toEqual([]);
  });
  it("one platform only, and what is missing", () => {
    const win = releaseFiles(names, "1.0.0", { mac: false, win: true });
    expect(win.all).toEqual([
      "Studio-Setup-1.0.0.exe",
      "Studio-Setup-1.0.0.exe.blockmap",
      "latest.yml",
    ]);
    const none = releaseFiles(["latest.yml"], "1.0.0", { mac: true, win: false });
    expect(missingFiles(none, "1.0.0", { mac: true, win: false })).toEqual([
      "Studio-1.0.0.dmg",
      "Studio-1.0.0-arm64-mac.zip",
      "latest-mac.yml",
    ]);
  });
});

describe("build-host's platform filter (npm os / cpu)", () => {
  it("reads npm's lists", () => {
    expect(fitsList(undefined, "win32")).toBe(true);
    expect(fitsList([], "win32")).toBe(true);
    expect(fitsList(["darwin"], "win32")).toBe(false);
    expect(fitsList(["win32"], "win32")).toBe(true);
    expect(fitsList(["!win32"], "win32")).toBe(false);
    expect(fitsList(["!win32"], "darwin")).toBe(true);
  });
  it("keeps each platform's own native packages", () => {
    const win = { platform: "win32", arch: "x64" };
    const mac = { platform: "darwin", arch: "arm64" };
    const workerdWin = { os: ["win32"], cpu: ["x64"] };
    const workerdMac = { os: ["darwin"], cpu: ["arm64"] };
    const workerdMacIntel = { os: ["darwin"], cpu: ["x64"] };
    expect(fitsTarget(workerdWin, win)).toBe(true);
    expect(fitsTarget(workerdMac, win)).toBe(false);
    expect(fitsTarget(workerdMac, mac)).toBe(true);
    expect(fitsTarget(workerdMacIntel, mac)).toBe(false);
    expect(fitsTarget({ name: "wrangler" }, win)).toBe(true);
  });
});

describe("Developer ID lookup (build/sign.mjs)", () => {
  it("takes the team's Developer ID Application certificate by hash", () => {
    const out = [
      '  1) E1FC0A8D371C8DA80BFFC444056FB6D04ECA0D55 "Apple Distribution: Bilal koç (Q6GDNC3V8B)"',
      '  2) FF8174FA51EEBB60B31D27EC783620460A5C49EC "Developer ID Application: Bilal koç (Q6GDNC3V8B)"',
      "     2 valid identities found",
    ].join("\n");
    expect(developerIdHash(out)).toBe("FF8174FA51EEBB60B31D27EC783620460A5C49EC");
    expect(() => developerIdHash('  1) AAAA "Developer ID Application: X (OTHERTEAM1)"')).toThrow(
      /Q6GDNC3V8B/,
    );
  });
});

describe("electron-builder.config.cjs", () => {
  const load = (env: Record<string, string | undefined>) => {
    const saved = { ...process.env };
    Object.assign(process.env, env);
    try {
      const require = createRequire(import.meta.url);
      const path = join(desktop, "electron-builder.config.cjs");
      delete require.cache[require.resolve(path)];
      return require(path);
    } finally {
      for (const key of Object.keys(env)) {
        if (saved[key] === undefined) delete process.env[key];
        else process.env[key] = saved[key];
      }
    }
  };

  it("updates come from GitHub uaburak/studio; the app id never changes", () => {
    const config = load({});
    expect(config.appId).toBe("net.burakkoc.studio");
    expect(config.publish).toEqual([
      expect.objectContaining({ provider: "github", owner: "uaburak", repo: "studio" }),
    ]);
    expect(JSON.stringify(config)).not.toMatch(/token/i);
  });

  it("mac: DMG + zip arm64, ad-hoc unless Developer ID is asked for, then notarize on request", () => {
    const adhoc = load({ STUDIO_SIGN: undefined, STUDIO_NOTARIZE: undefined });
    expect(adhoc.mac.target).toEqual([
      { target: "dmg", arch: ["arm64"] },
      { target: "zip", arch: ["arm64"] },
    ]);
    expect(adhoc.mac.identity).toBe("-");
    expect(adhoc.mac.sign).toBeUndefined();
    expect(adhoc.mac.notarize).toBe(false);
    const signed = load({ STUDIO_SIGN: "developer-id", STUDIO_NOTARIZE: "1" });
    expect(signed.mac.identity).toBe("Q6GDNC3V8B");
    expect(signed.mac.sign).toBe("./build/sign.mjs");
    expect(signed.mac.hardenedRuntime).toBe(true);
    expect(signed.mac.notarize).toBe(true);
  });

  it("win: per-user NSIS x64, folder can be chosen, unsigned but with Studio's icon", () => {
    const config = load({});
    expect(config.win.target).toEqual([{ target: "nsis", arch: ["x64"] }]);
    expect(config.win.icon).toBe("build/icon.ico");
    expect(config.win.signExecutable).toBe(false);
    expect(config.win.signAndEditExecutable).toBeUndefined();
    expect(config.win.verifyUpdateCodeSignature).toBe(false);
    expect(config.nsis).toMatchObject({
      oneClick: false,
      perMachine: false,
      allowToChangeInstallationDirectory: true,
      // biome-ignore lint/suspicious/noTemplateCurlyInString: electron-builder's own macro syntax
      artifactName: "Studio-Setup-${version}.${ext}",
    });
    // macOS: the installed Electron; Windows: electron-builder downloads win32-x64
    expect(config.electronDist({ platformName: "darwin" })).toMatch(
      /node_modules\/electron\/dist$/,
    );
    expect(config.electronDist({ platformName: "win32" })).toBeNull();
  });

  it("the Windows icon is a real .ico with the usual sizes", () => {
    const ico = readFileSync(join(desktop, "build", "icon.ico"));
    expect(ico.readUInt16LE(2)).toBe(1);
    const count = ico.readUInt16LE(4);
    const sizes = Array.from({ length: count }, (_, i) => ico.readUInt8(6 + 16 * i) || 256);
    expect(sizes).toEqual([16, 24, 32, 48, 64, 128, 256]);
  });

  it("entitlements: JIT, unsigned executable memory, library validation off; no sandbox", () => {
    const plist = readFileSync(join(desktop, "build", "entitlements.mac.plist"), "utf8");
    const keys = [...plist.matchAll(/<key>([^<]+)<\/key>/g)].map((m) => m[1]);
    expect(keys).toEqual([
      "com.apple.security.cs.allow-jit",
      "com.apple.security.cs.allow-unsigned-executable-memory",
      "com.apple.security.cs.disable-library-validation",
    ]);
  });
});
