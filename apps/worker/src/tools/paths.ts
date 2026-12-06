// Where Studio's own tools live, resolved the same way as the Mac app (contract tools.ts):
// `STUDIO_TOOLS_DIR` (the host sets it to `<state>/tools`), else
// `~/Library/Application Support/Studio/tools` (Windows: `%APPDATA%\Studio\tools`). `tools/bin` is
// first on PATH, so Studio's copy of a tool wins over the system's; a system copy is still found
// (and counted as installed) after it. On Windows a command is looked up with PATHEXT
// (`ffmpeg` → `ffmpeg.exe`, `gemini` → `gemini.cmd`).
import { accessSync, constants as fsConstants, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import {
  executableNames,
  hostPlatform,
  pathDelimiter,
  pathWithTools,
  studioStateDir,
  studioToolsDir,
  toolsBinDir,
} from "@studio/contract";

export function workerToolsDir(
  env: NodeJS.ProcessEnv = process.env,
  platform: string = process.platform,
): string {
  const explicit = env.STUDIO_TOOLS_DIR?.trim();
  if (explicit) return explicit;
  if (hostPlatform(platform) === "win32") {
    return studioToolsDir(studioStateDir(env.USERPROFILE || homedir(), platform, env.APPDATA));
  }
  return studioToolsDir(studioStateDir(env.HOME || homedir()));
}

export function workerToolsBin(
  env: NodeJS.ProcessEnv = process.env,
  platform: string = process.platform,
): string {
  return toolsBinDir(workerToolsDir(env, platform));
}

/** Put Studio's `tools/bin` first on this process's PATH (every child inherits it). */
export function usePathWithTools(
  env: NodeJS.ProcessEnv = process.env,
  platform: string = process.platform,
): void {
  if (hostPlatform(platform) === "win32") {
    env.PATH = pathWithTools(env.PATH ?? "", workerToolsDir(env, platform), platform);
    return;
  }
  env.PATH = pathWithTools(env.PATH ?? "/usr/bin:/bin", workerToolsDir(env));
}

/** Homebrew and the usual user folders (Finder-launched apps get a short PATH). */
export function systemToolDirs(
  env: NodeJS.ProcessEnv = process.env,
  platform: string = process.platform,
): string[] {
  if (hostPlatform(platform) === "win32") {
    const home = env.USERPROFILE || homedir();
    const dirs = [path.win32.join(home, ".local", "bin"), path.win32.join(home, ".studio", "bin")];
    // npm's global shims (`npm i -g @google/gemini-cli` → gemini.cmd).
    if (env.APPDATA) dirs.push(path.win32.join(env.APPDATA, "npm"));
    return dirs;
  }
  const home = env.HOME || homedir();
  return [
    "/opt/homebrew/bin",
    "/usr/local/bin",
    path.join(home, ".local", "bin"),
    path.join(home, ".studio", "bin"),
  ];
}

/** A runnable file: executable bit on macOS; on Windows any file (PATHEXT decides what runs). */
export function isExecutableFile(filePath: string, platform: string = process.platform): boolean {
  try {
    if (hostPlatform(platform) !== "win32") accessSync(filePath, fsConstants.X_OK);
    return statSync(filePath).isFile();
  } catch {
    return false;
  }
}

/**
 * A copy of `names` already on the Mac: PATH then Homebrew / ~/.local/bin, never Studio's own
 * `tools/bin` (that one is "studio", not "system").
 */
export function findSystemExecutable(
  names: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
  platform: string = process.platform,
): string | null {
  const win = hostPlatform(platform) === "win32";
  const p = win ? path.win32 : path;
  const norm = (d: string) => (win ? p.resolve(d).toLowerCase() : p.resolve(d));
  const bin = norm(workerToolsBin(env, platform));
  const toolsRoot = norm(workerToolsDir(env, platform));
  const delimiter = win ? pathDelimiter(platform) : path.delimiter;
  const dirs = [...(env.PATH ?? "").split(delimiter), ...systemToolDirs(env, platform)].filter(
    (d) => d && norm(d) !== bin && !norm(d).startsWith(`${toolsRoot}${p.sep}`),
  );
  for (const dir of [...new Set(dirs)]) {
    for (const name of names) {
      for (const file of executableNames(name, platform, env.PATHEXT)) {
        const candidate = p.join(dir, file);
        if (isExecutableFile(candidate, platform)) return candidate;
      }
    }
  }
  return null;
}

/** Studio's own copy of `name` (`tools/bin/<name>`), when it is there and runnable. */
export function managedExecutable(
  name: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: string = process.platform,
): string | null {
  const p = hostPlatform(platform) === "win32" ? path.win32 : path;
  for (const file of executableNames(name, platform, env.PATHEXT)) {
    const candidate = p.join(workerToolsBin(env, platform), file);
    if (isExecutableFile(candidate, platform)) return candidate;
  }
  return null;
}
