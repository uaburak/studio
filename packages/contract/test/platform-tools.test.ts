// Windows x64 next to macOS (tools.ts): state folder, PATH, command names, npm `.cmd` shims and
// the tool manifest keyed by platform + CPU. The macOS answers are pinned to what they were.
import { describe, expect, it } from "vitest";
import {
  addPlatformEnv,
  executableNames,
  isBatchFile,
  parseCmdShimEntry,
  pathDelimiter,
  pathWithTools,
  platformEnvKeys,
  studioStateDir,
  studioToolsDir,
  TOOL_MANIFEST,
  toolManifest,
  toolsBinDir,
  toolTarget,
} from "../src/index.ts";

describe("state folder and tools folder", () => {
  it("macOS keeps ~/Library/Application Support/Studio", () => {
    expect(studioStateDir("/Users/deniz")).toBe("/Users/deniz/Library/Application Support/Studio");
    expect(studioStateDir("/Users/deniz/", "darwin")).toBe(
      "/Users/deniz/Library/Application Support/Studio",
    );
    expect(toolsBinDir(studioToolsDir("/Users/deniz/Library/Application Support/Studio"))).toBe(
      "/Users/deniz/Library/Application Support/Studio/tools/bin",
    );
  });

  it("Windows uses %APPDATA%\\Studio (or the profile's Roaming folder)", () => {
    expect(studioStateDir("C:\\Users\\Ali", "win32", "C:\\Users\\Ali\\AppData\\Roaming")).toBe(
      "C:\\Users\\Ali\\AppData\\Roaming\\Studio",
    );
    expect(studioStateDir("C:\\Users\\Ali", "win32")).toBe(
      "C:\\Users\\Ali\\AppData\\Roaming\\Studio",
    );
    const state = studioStateDir("C:\\Users\\Ali", "win32");
    expect(toolsBinDir(studioToolsDir(state))).toBe(
      "C:\\Users\\Ali\\AppData\\Roaming\\Studio\\tools\\bin",
    );
  });
});

describe("PATH", () => {
  it("macOS: `:` and Studio's tools first (unchanged)", () => {
    expect(pathDelimiter()).toBe(":");
    expect(pathWithTools("/usr/bin:/x/tools/bin:/bin", "/x/tools")).toBe(
      "/x/tools/bin:/usr/bin:/bin",
    );
  });

  it("Windows: `;`, case-insensitive duplicate removal", () => {
    expect(pathDelimiter("win32")).toBe(";");
    expect(
      pathWithTools(
        "C:\\Windows\\System32;c:\\x\\TOOLS\\bin\\;C:\\Windows",
        "C:\\x\\tools",
        "win32",
      ),
    ).toBe("C:\\x\\tools\\bin;C:\\Windows\\System32;C:\\Windows");
  });
});

describe("command names", () => {
  it("macOS: the name itself", () => {
    expect(executableNames("gemini")).toEqual(["gemini"]);
    expect(executableNames("gemini", "darwin", ".EXE;.CMD")).toEqual(["gemini"]);
  });

  it("Windows: PATHEXT order, an extension already given is kept", () => {
    expect(executableNames("gemini", "win32")).toEqual([
      "gemini.com",
      "gemini.exe",
      "gemini.bat",
      "gemini.cmd",
    ]);
    expect(executableNames("node", "win32", ".EXE;.CMD;.JS")).toEqual([
      "node.exe",
      "node.cmd",
      "node.js",
    ]);
    expect(executableNames("claude.exe", "win32")).toEqual(["claude.exe"]);
    expect(isBatchFile("C:\\a\\gemini.CMD")).toBe(true);
    expect(isBatchFile("C:\\a\\claude.exe")).toBe(false);
  });

  it("reads the JavaScript entry of an npm cmd-shim and of Studio's launcher", () => {
    const npmShim = [
      "@ECHO off",
      "GOTO start",
      ":find_dp0",
      "SET dp0=%~dp0",
      "EXIT /b",
      ":start",
      "SETLOCAL",
      "CALL :find_dp0",
      'IF EXIST "%dp0%\\node.exe" (',
      '  SET "_prog=%dp0%\\node.exe"',
      ") ELSE (",
      '  SET "_prog=node"',
      "  SET PATHEXT=%PATHEXT:;.JS;=;%",
      ")",
      'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\@google\\gemini-cli\\dist\\index.js" %*',
    ].join("\r\n");
    expect(parseCmdShimEntry(npmShim, "C:\\Users\\Ali\\AppData\\Roaming\\npm")).toBe(
      "C:\\Users\\Ali\\AppData\\Roaming\\npm\\node_modules\\@google\\gemini-cli\\dist\\index.js",
    );
    const studio = [
      "@echo off",
      '"C:\\Program Files\\Studio\\Studio.exe" "--require" "C:\\h\\node-shim.cjs" "C:\\s\\tools\\gemini\\1.0.0\\package\\bundle\\gemini.js" %*',
    ].join("\r\n");
    expect(parseCmdShimEntry(studio, "C:\\s\\tools\\bin")).toBe(
      "C:\\s\\tools\\gemini\\1.0.0\\package\\bundle\\gemini.js",
    );
    expect(parseCmdShimEntry("@echo off\r\nstart calc.exe", "C:\\x")).toBeNull();
    expect(parseCmdShimEntry('"%OTHER%\\x.js" %*', "C:\\x")).toBeNull();
  });
});

describe("environment allow-list additions", () => {
  it("macOS adds nothing, Windows its system variables only", () => {
    const parent = { SystemRoot: "C:\\Windows", TEMP: "C:\\t", SECRET_TOKEN: "x", PATHEXT: ".EXE" };
    expect(platformEnvKeys("darwin")).toEqual([]);
    expect(addPlatformEnv({}, parent, "darwin")).toEqual({});
    expect(addPlatformEnv({ TEMP: "keep" }, parent, "win32")).toEqual({
      SystemRoot: "C:\\Windows",
      TEMP: "keep",
      PATHEXT: ".EXE",
    });
  });
});

describe("the manifest by platform + CPU", () => {
  it("names this machine's key", () => {
    expect(toolTarget("darwin", "arm64")).toBe("darwin-arm64");
    expect(toolTarget("darwin", "x64")).toBe("darwin-x64");
    expect(toolTarget("win32", "x64")).toBe("win32-x64");
    expect(toolTarget("win32", "arm64")).toBeNull();
  });

  it("keeps the macOS downloads and adds Windows x64 ones (official sources, SHA-256)", () => {
    const ffmpeg = toolManifest("ffmpeg");
    expect(ffmpeg.artifacts?.["darwin-arm64"]?.url).toBe(
      "https://ffmpeg.martin-riedl.de/download/macos/arm64/1795207104_9.1/ffmpeg.zip",
    );
    expect(ffmpeg.artifacts?.["win32-x64"]).toMatchObject({
      archive: "zip",
      binaries: [["ffmpeg-9.1-essentials_build/bin/ffmpeg.exe", "ffmpeg.exe"]],
    });
    expect(ffmpeg.artifacts?.["win32-x64"]?.url).toMatch(
      /^https:\/\/github\.com\/GyanD\/codexffmpeg\/releases\/download\/9\.1\//,
    );
    const cloudflared = toolManifest("cloudflared");
    expect(cloudflared.artifacts?.["win32-x64"]).toMatchObject({
      archive: "exe",
      binaries: [["cloudflared.exe", "cloudflared.exe"]],
    });
    expect(cloudflared.artifacts?.["win32-x64"]?.url).toMatch(
      /^https:\/\/github\.com\/cloudflare\/cloudflared\/releases\/download\/2026\.11\.1\/cloudflared-windows-amd64\.exe$/,
    );
    // Code signatures are an Apple check: no Windows entry.
    for (const t of TOOL_MANIFEST) expect(t.teamId?.["win32-x64"]).toBeUndefined();
    // The code engine (Python) has no sandbox on Windows: said, never offered.
    expect(toolManifest("python").unsupported?.win32).toMatch(/Windows/);
    expect(toolManifest("python").artifacts?.["win32-x64"]).toBeUndefined();
    for (const t of TOOL_MANIFEST) {
      for (const a of Object.values(t.artifacts ?? {})) {
        expect(a.sha256).toMatch(/^[a-f0-9]{64}$/);
        expect(a.url.startsWith("https://")).toBe(true);
      }
    }
  });
});
