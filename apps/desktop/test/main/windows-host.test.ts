// The desktop host's Windows x64 branches, run on a Mac with the platform injected: state folder,
// PATH, command lookup, the child environment, stopping process trees, leftover matching, backups,
// mDNS and the window frame. Each Windows case sits next to the macOS answer it must not change.
import { describe, expect, it } from "vitest";
import { windowsTarArgs } from "../../src/main/host/backup.ts";
import { bonjourServiceConfig, txtObject, txtRecord } from "../../src/main/host/bonjour.ts";
import {
  baseEnvironment,
  mergePath,
  stateDirectory,
  which,
} from "../../src/main/host/environment.ts";
import { leftoverPatterns, windowsLeftovers } from "../../src/main/host/guards.ts";
import {
  commandMentions,
  parseWinProcessJson,
  treeKillCommand,
} from "../../src/main/host/platform.ts";
import { childSpawnOptions } from "../../src/main/host/process.ts";
import { playwrightCacheDir, toolDirs } from "../../src/main/host/tools.ts";
import { WINDOWS_APP_USER_MODEL_ID, windowChromeOptions } from "../../src/main/window-chrome.ts";

const HOME = "C:\\Users\\Ali";
const APPDATA = "C:\\Users\\Ali\\AppData\\Roaming";

describe("state folder", () => {
  it("macOS: ~/Library/Application Support/Studio (unchanged)", () => {
    expect(stateDirectory("/Users/a", "darwin", { APPDATA: "ignored" })).toBe(
      "/Users/a/Library/Application Support/Studio",
    );
  });
  it("Windows: %APPDATA%\\Studio", () => {
    expect(stateDirectory(HOME, "win32", { APPDATA })).toBe(`${APPDATA}\\Studio`);
    expect(stateDirectory(HOME, "win32", {})).toBe(`${APPDATA}\\Studio`);
  });
});

describe("PATH and command lookup", () => {
  it("macOS: `:` with Homebrew and the system folders (unchanged)", () => {
    expect(mergePath("/usr/bin:/x", "/Users/a", "darwin")).toBe(
      "/usr/bin:/x:/opt/homebrew/bin:/usr/local/bin:/Users/a/.local/bin:/bin:/usr/sbin:/sbin",
    );
  });

  it("Windows: `;`, the user's PATH kept, Claude's ~\\.local\\bin added once", () => {
    expect(mergePath("C:\\Windows\\System32;C:\\npm", HOME, "win32")).toBe(
      `C:\\Windows\\System32;C:\\npm;${HOME}\\.local\\bin`,
    );
    expect(mergePath(`C:\\x;${HOME.toLowerCase()}\\.local\\bin`, HOME, "win32")).toBe(
      `C:\\x;${HOME.toLowerCase()}\\.local\\bin`,
    );
  });

  it("Windows: `which` tries PATHEXT (`claude` → claude.exe, `gemini` → gemini.cmd)", () => {
    const files = new Set([`${APPDATA}\\npm\\gemini.cmd`, `${HOME}\\.local\\bin\\claude.exe`]);
    const isFile = (f: string) => {
      if (!files.has(f)) throw new Error("ENOENT");
      return true;
    };
    const path = `C:\\Windows\\System32;${APPDATA}\\npm;${HOME}\\.local\\bin`;
    expect(which("gemini", path, "win32", ".COM;.EXE;.BAT;.CMD", isFile)).toBe(
      `${APPDATA}\\npm\\gemini.cmd`,
    );
    expect(which("claude", path, "win32", undefined, isFile)).toBe(
      `${HOME}\\.local\\bin\\claude.exe`,
    );
    expect(which("codex", path, "win32", undefined, isFile)).toBeNull();
  });

  it("Windows: Studio's own tools first, then PATH and the npm folder; Playwright under LOCALAPPDATA", () => {
    const dirs = toolDirs("C:\\Windows\\System32", HOME, `${APPDATA}\\Studio`, "win32");
    expect(dirs.slice(0, 2)).toEqual([`${APPDATA}\\Studio\\tools\\bin`, "C:\\Windows\\System32"]);
    expect(dirs).toContain(`${HOME}\\.local\\bin`);
    expect(playwrightCacheDir(HOME, "win32", { LOCALAPPDATA: `${HOME}\\AppData\\Local` })).toBe(
      `${HOME}\\AppData\\Local\\ms-playwright`,
    );
    expect(playwrightCacheDir("/Users/a", "darwin", {})).toBe(
      "/Users/a/Library/Caches/ms-playwright",
    );
    expect(toolDirs("/usr/bin", "/Users/a", "/s", "darwin")).toEqual([
      "/s/tools/bin",
      "/usr/bin",
      "/opt/homebrew/bin",
      "/usr/local/bin",
      "/Users/a/.local/bin",
      "/Users/a/.studio/bin",
    ]);
  });
});

describe("the children's environment", () => {
  const inherited = {
    USER: "ali",
    SystemRoot: "C:\\Windows",
    APPDATA,
    LOCALAPPDATA: `${HOME}\\AppData\\Local`,
    USERPROFILE: HOME,
    TEMP: "C:\\t",
    PATHEXT: ".EXE;.CMD",
    ComSpec: "C:\\Windows\\System32\\cmd.exe",
    ANTHROPIC_API_KEY: "never",
  };

  it("macOS adds no Windows variables", () => {
    const env = baseEnvironment("/usr/bin", inherited, "/Users/a", "darwin");
    for (const key of ["SystemRoot", "APPDATA", "PATHEXT", "ComSpec", "ANTHROPIC_API_KEY"])
      expect(env[key]).toBeUndefined();
  });

  it("Windows passes the system variables a program needs, never secrets", () => {
    const env = baseEnvironment("C:\\Windows\\System32", inherited, HOME, "win32");
    expect(env).toMatchObject({
      SystemRoot: "C:\\Windows",
      APPDATA,
      USERPROFILE: HOME,
      TEMP: "C:\\t",
      PATHEXT: ".EXE;.CMD",
      ComSpec: "C:\\Windows\\System32\\cmd.exe",
    });
    expect(env.ANTHROPIC_API_KEY).toBeUndefined();
  });
});

describe("children and stopping process trees", () => {
  it("macOS: a detached process group (unchanged); Windows: no console window, no group", () => {
    const spec = { cwd: "/r", env: { PATH: "/usr/bin" }, ipc: true };
    expect(childSpawnOptions(spec, 7, "darwin")).toEqual({
      cwd: "/r",
      env: { PATH: "/usr/bin" },
      detached: true,
      stdio: ["ignore", 7, 7, "ipc"],
    });
    expect(childSpawnOptions({ ...spec, ipc: false }, 7, "win32")).toEqual({
      cwd: "/r",
      env: { PATH: "/usr/bin" },
      windowsHide: true,
      stdio: ["ignore", 7, 7],
    });
  });

  it("Windows stops the whole tree with System32 taskkill (/T, /F when forced)", () => {
    expect(treeKillCommand(4321, false, { SystemRoot: "D:\\Win" })).toEqual({
      file: "D:\\Win\\System32\\taskkill.exe",
      args: ["/PID", "4321", "/T"],
    });
    expect(treeKillCommand(4321, true, {}).args).toEqual(["/PID", "4321", "/T", "/F"]);
  });

  it("reads PowerShell's process list", () => {
    expect(
      parseWinProcessJson(
        '[{"p":10,"pp":1,"c":"node.exe C:\\\\a\\\\main.js","t":1700000000000},{"p":"x"},{"p":11,"pp":10}]',
      ),
    ).toEqual([
      { pid: 10, ppid: 1, command: "node.exe C:\\a\\main.js", startedAt: 1700000000000 },
      { pid: 11, ppid: 10, command: "", startedAt: null },
    ]);
    // A single process comes as an object, a failure as nothing.
    expect(parseWinProcessJson('{"p":5,"pp":4,"c":"x"}')).toHaveLength(1);
    expect(parseWinProcessJson("not json")).toEqual([]);
  });

  it("matches leftovers only by the layout's full paths, never itself", () => {
    expect(leftoverPatterns("/repo", "darwin")[0]).toBe("/repo/apps/api/node_modules/wrangler");
    const patterns = leftoverPatterns("C:\\repo", "win32");
    expect(patterns[0]).toBe("C:\\repo\\apps\\api\\node_modules\\wrangler");
    expect(
      commandMentions('"C:/Repo/apps/api/node_modules/wrangler/bin.js" dev', patterns[0] ?? ""),
    ).toBe(true);
    const targets = {
      leftoverPatterns: patterns,
      workerLeftover: { pattern: "C:\\Studio\\resources\\host\\worker\\main.js", cwd: "C:\\x" },
    };
    const processes = [
      { pid: 1, command: "node C:\\repo\\apps\\api\\node_modules\\wrangler\\bin\\wrangler.js dev" },
      { pid: 2, command: "Studio.exe C:\\Studio\\resources\\host\\worker\\main.js" },
      { pid: 3, command: "node C:\\other\\wrangler.js" },
      { pid: 99, command: "node C:\\repo\\apps\\api\\node_modules\\wrangler\\x.js" },
    ];
    expect(windowsLeftovers(processes, targets, 99)).toEqual([1, 2]);
    // The dev worker's relative pattern cannot be matched safely on Windows: left alone.
    const dev = { ...targets, workerLeftover: { pattern: "tsx src/main.ts", cwd: "C:\\repo" } };
    expect(windowsLeftovers([{ pid: 5, command: "node tsx src/main.ts" }], dev, 99)).toEqual([]);
  });
});

describe("backups and mDNS", () => {
  it("Windows backs up with tar.exe's zip format", () => {
    expect(windowsTarArgs("pack", "C:\\s\\Studio\\data", "C:\\b\\backup.zip")).toEqual([
      "-a",
      "-c",
      "-f",
      "C:\\b\\backup.zip",
      "-C",
      "C:\\s\\Studio",
      "data",
    ]);
    expect(windowsTarArgs("unpack", "C:\\b\\backup.zip", "C:\\s\\restore")).toEqual([
      "-x",
      "-f",
      "C:\\b\\backup.zip",
      "-C",
      "C:\\s\\restore",
    ]);
  });

  it("bonjour-service publishes the same _studio._tcp record as dns-sd", () => {
    const input = { name: "Ali'nin PC", port: 4180, macId: "id-1", addresses: ["192.168.1.5"] };
    const config = bonjourServiceConfig(input);
    expect(config).toMatchObject({
      name: "Ali'nin PC",
      type: "studio",
      protocol: "tcp",
      port: 4180,
    });
    expect(Object.entries(txtObject(input)).map(([k, v]) => `${k}=${v}`)).toEqual(txtRecord(input));
  });
});

describe("window frame", () => {
  it("macOS keeps the exact earlier options", () => {
    for (const dark of [false, true]) {
      expect(windowChromeOptions("darwin", dark)).toEqual({
        titleBarStyle: "hiddenInset",
        trafficLightPosition: { x: 18, y: 16 },
        vibrancy: "sidebar",
        visualEffectState: "followWindow",
        backgroundColor: "#00000000",
      });
    }
  });

  it("Windows: hidden title bar with caption buttons in Studio's colours", () => {
    expect(windowChromeOptions("win32", false)).toEqual({
      titleBarStyle: "hidden",
      titleBarOverlay: { color: "#fcfcfb", symbolColor: "#151515", height: 44 },
      backgroundColor: "#fcfcfb",
    });
    expect(windowChromeOptions("win32", true).titleBarOverlay).toEqual({
      color: "#1e1e1d",
      symbolColor: "#f3f3f0",
      height: 44,
    });
    expect(WINDOWS_APP_USER_MODEL_ID).toBe("net.burakkoc.studio");
  });
});
