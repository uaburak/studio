// The worker's Windows x64 branches, run on a Mac with the platform injected: command lookup
// (PATHEXT, npm `.cmd` shims run by Node), tool installs keyed by `win32-x64`, SAPI voice-over,
// the Terminal step, the code engine / Apple Vision being unavailable. Every Windows case is paired
// with the macOS answer it must not change.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { parseCmdShimEntry, type ToolManifestEntry } from "@studio/contract";
import { describe, expect, it, vi } from "vitest";
import {
  assertSandboxAvailable,
  CODE_ENGINE_WINDOWS_UNAVAILABLE,
} from "../src/generate/code/sandbox.ts";
import { windowsTerminalScript } from "../src/providers/terminal.ts";
import { type ExecFn, ToolManager } from "../src/tools/manager.ts";
import { workerToolsDir } from "../src/tools/paths.ts";
import {
  CommandResolveError,
  findCommand,
  minimalEnv,
  playwrightCacheDir,
  resolveCommand,
  spawnCommand,
  systemTar,
} from "../src/tools/platform.ts";
import {
  parseSapiVoices,
  type SapiRunner,
  selectTtsProvider,
  WINDOWS_TURKISH_VOICE_MISSING,
  WindowsSapiTtsProvider,
} from "../src/video/tts.ts";
import { findVisionHelper } from "../src/vision/helper.ts";
import { workerFeatures } from "../src/worker.ts";

const tmp = (p: string) => mkdtempSync(path.join(tmpdir(), p));
const sha256 = (b: Buffer) => createHash("sha256").update(b).digest("hex");

const NPM = "C:\\Users\\Ali\\AppData\\Roaming\\npm";
const GEMINI_SHIM = `@ECHO off\r\nSETLOCAL\r\n"%_prog%"  "%dp0%\\node_modules\\@google\\gemini-cli\\dist\\index.js" %*\r\n`;
const GEMINI_ENTRY = `${NPM}\\node_modules\\@google\\gemini-cli\\dist\\index.js`;
const WIN_ENV = {
  PATH: `C:\\Windows\\System32;${NPM}`,
  PATHEXT: ".COM;.EXE;.BAT;.CMD",
  SystemRoot: "C:\\Windows",
};

describe("command lookup", () => {
  it("macOS: spawn gets the bare name, as before", () => {
    expect(resolveCommand("gemini", ["-p", "x"], { platform: "darwin" })).toEqual({
      file: "gemini",
      args: ["-p", "x"],
      env: {},
    });
    const spawnFn = vi.fn(() => ({}) as never);
    const options = { env: { PATH: "/usr/bin" }, stdio: "pipe" as const };
    spawnCommand(spawnFn as never, "claude", ["-p"], options, "darwin");
    expect(spawnFn).toHaveBeenCalledWith("claude", ["-p"], options);
  });

  it("Windows: PATHEXT on `;`-separated PATH", () => {
    const files = new Set([`${NPM}\\codex.cmd`, "C:\\Windows\\System32\\tar.exe"]);
    const exists = (f: string) => files.has(f);
    expect(findCommand("codex", WIN_ENV.PATH, "win32", WIN_ENV.PATHEXT, exists)).toBe(
      `${NPM}\\codex.cmd`,
    );
    expect(findCommand("tar", WIN_ENV.PATH, "win32", WIN_ENV.PATHEXT, exists)).toBe(
      "C:\\Windows\\System32\\tar.exe",
    );
    expect(findCommand("C:\\Windows\\System32\\tar", undefined, "win32", undefined, exists)).toBe(
      "C:\\Windows\\System32\\tar.exe",
    );
    expect(findCommand("agy", WIN_ENV.PATH, "win32", WIN_ENV.PATHEXT, exists)).toBeNull();
  });

  it("Windows: an npm `.cmd` shim runs as `node <entry>` (no shell), anything else is refused", () => {
    const files = new Set([`${NPM}\\gemini.cmd`, GEMINI_ENTRY, `${NPM}\\evil.bat`]);
    const exists = (f: string) => files.has(f);
    const readText = (f: string) =>
      f.endsWith("gemini.cmd") ? GEMINI_SHIM : "@echo off\r\ndel /q C:\\x\r\n";
    const node = {
      executable: "C:\\Program Files\\Studio\\Studio.exe",
      args: ["--require", "C:\\h\\node-shim.cjs"],
      env: { ELECTRON_RUN_AS_NODE: "1" },
    };
    expect(
      resolveCommand("gemini", ["-p", 'a "b" & c'], {
        platform: "win32",
        env: WIN_ENV,
        exists,
        readText,
        node,
      }),
    ).toEqual({
      file: node.executable,
      args: ["--require", "C:\\h\\node-shim.cjs", GEMINI_ENTRY, "-p", 'a "b" & c'],
      env: { ELECTRON_RUN_AS_NODE: "1" },
    });
    expect(() =>
      resolveCommand("evil", [], { platform: "win32", env: WIN_ENV, exists, readText, node }),
    ).toThrow(CommandResolveError);
    // A real .exe is spawned directly.
    files.add(`${NPM}\\claude.exe`);
    expect(
      resolveCommand("claude", ["-p"], { platform: "win32", env: WIN_ENV, exists, readText }),
    ).toEqual({ file: `${NPM}\\claude.exe`, args: ["-p"], env: {} });
  });
});

describe("small platform helpers", () => {
  it("macOS answers are unchanged", () => {
    expect(systemTar("darwin")).toBe("/usr/bin/tar");
    expect(minimalEnv({ HOME: "/Users/a", SECRET: "x" }, "darwin")).toEqual({
      PATH: "/usr/bin:/bin",
      HOME: "/Users/a",
    });
    expect(playwrightCacheDir({ HOME: "/Users/a" }, "/Users/a", "darwin")).toBe(
      "/Users/a/Library/Caches/ms-playwright",
    );
    expect(workerToolsDir({ HOME: "/Users/a" }, "darwin")).toBe(
      "/Users/a/Library/Application Support/Studio/tools",
    );
  });

  it("Windows: System32 tar, a minimal env with the system variables, %APPDATA% / %LOCALAPPDATA%", () => {
    expect(systemTar("win32", { SystemRoot: "D:\\Win" })).toBe("D:\\Win\\System32\\tar.exe");
    expect(minimalEnv({ SystemRoot: "C:\\Windows", TEMP: "C:\\t", SECRET: "x" }, "win32")).toEqual({
      PATH: "C:\\Windows\\System32;C:\\Windows",
      SystemRoot: "C:\\Windows",
      TEMP: "C:\\t",
    });
    expect(
      playwrightCacheDir(
        { LOCALAPPDATA: "C:\\Users\\Ali\\AppData\\Local" },
        "C:\\Users\\Ali",
        "win32",
      ),
    ).toBe("C:\\Users\\Ali\\AppData\\Local\\ms-playwright");
    expect(
      workerToolsDir(
        { USERPROFILE: "C:\\Users\\Ali", APPDATA: "C:\\Users\\Ali\\AppData\\Roaming" },
        "win32",
      ),
    ).toBe("C:\\Users\\Ali\\AppData\\Roaming\\Studio\\tools");
  });
});

function exeEntry(body: Buffer): ToolManifestEntry {
  return {
    id: "cloudflared",
    label: "Demo",
    purpose: "test",
    source: "test",
    sourceUrl: "https://example.com",
    optional: true,
    commands: ["demo"],
    versionArgs: ["--version"],
    kind: "pinned",
    version: "1.0.0",
    sizeBytes: body.length,
    artifacts: {
      "win32-x64": {
        url: "https://example.com/demo-windows-amd64.exe",
        sha256: sha256(body),
        size: body.length,
        archive: "exe",
        binaries: [["demo.exe", "demo.exe"]],
      },
    },
    teamId: { "darwin-arm64": "ABCDE12345" },
  };
}

describe("tool installs on Windows x64", () => {
  it("installs a single .exe into tools/bin without codesign / xattr / tar", async () => {
    const body = Buffer.from("MZ fake windows program");
    const toolsDir = path.join(tmp("studio-wtools-"), "tools");
    const calls: string[] = [];
    const exec: ExecFn = async (file) => {
      calls.push(file);
      return { code: 0, stdout: "demo 1.0.0\n", stderr: "" };
    };
    const manager = new ToolManager({
      toolsDir,
      arch: "x64",
      platform: "win32",
      env: { PATH: "", SystemRoot: "C:\\Windows", USERPROFILE: tmp("studio-whome-") },
      exec,
      fetch: (async () =>
        new Response(new Uint8Array(body), {
          headers: { "content-length": String(body.length) },
        })) as typeof fetch,
      manifest: [exeEntry(body)],
    });
    await manager.install("cloudflared", {
      jobId: "j",
      signal: new AbortController().signal,
      progress: () => {},
    });
    const linked = path.join(toolsDir, "bin", "demo.exe");
    expect(readFileSync(linked)).toEqual(body);
    expect(statSync(linked).isSymbolicLink()).toBe(false);
    expect(calls.some((c) => /codesign|xattr|tar/.test(c))).toBe(false);
  });

  it("a tool that is not offered on Windows says why (Python / the code engine)", async () => {
    const manager = new ToolManager({
      toolsDir: path.join(tmp("studio-wtools-"), "tools"),
      arch: "x64",
      platform: "win32",
      env: { PATH: "" },
      exec: async () => ({ code: 1, stdout: "", stderr: "" }),
    });
    const status = await manager.status("python");
    expect(status.installable).toBe(false);
    expect(JSON.stringify(status)).toMatch(/Windows/);
  });

  it("the npm launcher Studio writes is a `.cmd` its own resolver reads back", () => {
    // Shape of `installNpm`'s Windows launcher (manager.ts): quoted node, shim args, entry, %*.
    const launcher = [
      "@echo off",
      "rem Studio",
      "set ELECTRON_RUN_AS_NODE=1",
      '"C:\\P\\Studio.exe" "--require" "C:\\h\\shim.cjs" "C:\\s\\tools\\codex\\1\\package\\bin\\codex.js" %*',
      "",
    ].join("\r\n");
    expect(parseCmdShimEntry(launcher, "C:\\s\\tools\\bin")).toBe(
      "C:\\s\\tools\\codex\\1\\package\\bin\\codex.js",
    );
  });
});

describe("voice-over on Windows (SAPI)", () => {
  it("reads the voice list", () => {
    expect(
      parseSapiVoices("Microsoft Tolga Desktop\ttr-TR\r\nMicrosoft Zira Desktop\ten-US\r\n\r\n"),
    ).toEqual([
      { name: "Microsoft Tolga Desktop", locale: "tr_TR" },
      { name: "Microsoft Zira Desktop", locale: "en_US" },
    ]);
  });

  it("Turkish text without a Turkish voice is a clear error, not an English read", async () => {
    const work = tmp("studio-sapi-");
    const run: SapiRunner = async (env) => {
      if (env.STUDIO_TTS_MODE === "list") return { stdout: "Microsoft Zira\ten-US\n", stderr: "" };
      throw new Error("must not speak");
    };
    const provider = new WindowsSapiTtsProvider({ ffmpeg: {} as never, exec: run });
    await expect(
      provider.synthesize({ text: "Merhaba dünya", language: "tr", workDir: work } as never),
    ).rejects.toThrow(WINDOWS_TURKISH_VOICE_MISSING);
  });

  it("is chosen on Windows, `say` stays on macOS", () => {
    const sapi = selectTtsProvider({ ffmpeg: {} as never, platform: "win32", sapiExec: vi.fn() });
    expect(sapi?.name).toBe("windows-sapi");
    const mac = selectTtsProvider({ ffmpeg: {} as never, platform: "darwin" });
    expect(mac?.name).not.toBe("windows-sapi");
  });
});

describe("Terminal step on Windows", () => {
  it("writes a .cmd that runs the CLI and waits", () => {
    const text = windowsTerminalScript({
      bin: "C:\\npm\\claude.cmd",
      args: ["/login"],
      title: "Claude girişi",
    });
    expect(text.split("\r\n")).toEqual([
      "@echo off",
      expect.stringMatching(/^rem /),
      "chcp 65001 >nul",
      "echo Claude girişi",
      "echo.",
      'call "C:\\npm\\claude.cmd" "/login"',
      "pause",
      "",
    ]);
    // `&` is literal inside the quotes; a quote or `%` could break out, so they are refused.
    for (const bad of ['a" & calc & "', "%COMSPEC%"]) {
      expect(() => windowsTerminalScript({ bin: "x", args: [bad], title: "t" })).toThrow(/unsafe/);
    }
  });
});

describe("macOS-only engines are unavailable on Windows, never loosened", () => {
  it("the code engine refuses on Windows and is not announced", () => {
    expect(() => assertSandboxAvailable("darwin")).not.toThrow();
    expect(() => assertSandboxAvailable("win32")).toThrow(CODE_ENGINE_WINDOWS_UNAVAILABLE);
    const mac = workerFeatures("mac", {}, "darwin");
    const win = workerFeatures("mac", {}, "win32");
    expect(mac).toContain("engine:code");
    expect(win).not.toContain("engine:code");
    expect(win).not.toContain("vision:apple");
    expect(mac.filter((f) => f !== "engine:code" && f !== "vision:apple")).toEqual(win);
  });

  it("Apple Vision has no helper on Windows (Gemini path), even with an override", () => {
    const dir = tmp("studio-vh-");
    const helper = path.join(dir, "studio-vision");
    writeFileSync(helper, "#!/bin/sh\n", { mode: 0o755 });
    expect(findVisionHelper({ STUDIO_VISION_HELPER: helper }, dir, "darwin")).toBe(helper);
    expect(findVisionHelper({ STUDIO_VISION_HELPER: helper }, dir, "win32")).toBeNull();
    mkdirSync(path.join(dir, "x"));
    expect(existsSync(helper)).toBe(true);
  });
});
