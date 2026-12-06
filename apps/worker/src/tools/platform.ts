// Platform differences of the worker's child processes (macOS is the reference, Windows x64 the
// second platform). Every function takes the platform as an argument, so the Windows branches are
// tested on a Mac; on macOS they return exactly what the callers did before.
//
// Windows specifics:
// - command lookup tries PATHEXT (`gemini` → `gemini.cmd`), PATH is split on `;`;
// - Node cannot spawn a `.cmd` / `.bat` without a shell (CVE-2024-27980: EINVAL), and a shell
//   would re-parse every argument. An npm `.cmd` shim is therefore read and its JavaScript entry
//   run with Node directly (`node <entry> …args`); a batch file that is not such a shim is refused;
// - children get `windowsHide` (no console window flashes up).
import {
  type ChildProcess,
  type ExecFileException,
  type ExecFileOptions,
  execFile as nodeExecFile,
  type spawn as nodeSpawn,
  type SpawnOptions,
} from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import path from "node:path";
import {
  addPlatformEnv,
  executableNames,
  hostPlatform,
  isBatchFile,
  parseCmdShimEntry,
  pathDelimiter,
} from "@studio/contract";

export { addPlatformEnv };

/** How this worker runs Node (tools/service.ts `ownNodeRuntime`). */
export interface NodeCommand {
  executable: string;
  args: string[];
  env: Record<string, string>;
}

export interface ResolvedCommand {
  file: string;
  args: string[];
  /** Added to the child's environment (Electron in Node mode for a `.cmd` shim's entry). */
  env: Record<string, string>;
}

export class CommandResolveError extends Error {}

function isFile(file: string): boolean {
  try {
    return statSync(file).isFile();
  } catch {
    return false;
  }
}

/** A path rather than a bare command name. */
function hasDirectory(bin: string, platform: string): boolean {
  return hostPlatform(platform) === "win32" ? /[\\/]/.test(bin) : bin.includes("/");
}

/**
 * The file `bin` names on `pathEnv` (Windows: with PATHEXT; a path is checked as is, also with
 * PATHEXT when it has no extension). Null when nothing is there. macOS: only used for Windows'
 * sake, callers keep handing bare names to `spawn` there.
 */
export function findCommand(
  bin: string,
  pathEnv: string | undefined,
  platform: string = process.platform,
  pathext: string | undefined = undefined,
  exists: (file: string) => boolean = isFile,
): string | null {
  const p = hostPlatform(platform) === "win32" ? path.win32 : path.posix;
  const names = executableNames(p.basename(bin), platform, pathext);
  const join = p.join;
  if (hasDirectory(bin, platform)) {
    const dir = p.dirname(bin);
    for (const name of names) {
      const candidate = join(dir, name);
      if (exists(candidate)) return candidate;
    }
    return null;
  }
  for (const dir of (pathEnv ?? "").split(pathDelimiter(platform))) {
    if (!dir) continue;
    for (const name of names) {
      const candidate = join(dir, name);
      if (exists(candidate)) return candidate;
    }
  }
  return null;
}

/** The worker's Node: Electron in Node mode when packaged, else the running Node. */
export function defaultNodeCommand(
  proc: Pick<NodeJS.Process, "execPath" | "env"> = process,
): NodeCommand {
  const executable = proc.env.STUDIO_NODE_EXECUTABLE?.trim() || proc.execPath;
  const shim = proc.env.STUDIO_NODE_SHIM?.trim();
  const electron = Boolean(proc.env.ELECTRON_RUN_AS_NODE) || Boolean(shim);
  return {
    executable,
    args: shim ? ["--require", shim] : [],
    env: electron ? { ELECTRON_RUN_AS_NODE: "1" } : {},
  };
}

export interface ResolveOptions {
  platform?: string;
  /** PATH and PATHEXT come from here (the child's environment). */
  env?: Record<string, string | undefined>;
  node?: NodeCommand;
  readText?: (file: string) => string;
  exists?: (file: string) => boolean;
}

/**
 * What to `spawn` for `bin args` without a shell. macOS: `bin` unchanged (spawn searches PATH).
 * Windows: the PATHEXT match on PATH; an npm `.cmd` shim becomes `node <entry> …args`; any other
 * batch file is refused (it could only run through `cmd.exe`, which re-parses the arguments).
 */
export function resolveCommand(
  bin: string,
  args: readonly string[],
  options: ResolveOptions = {},
): ResolvedCommand {
  const platform = options.platform ?? process.platform;
  if (hostPlatform(platform) !== "win32") return { file: bin, args: [...args], env: {} };
  const env = options.env ?? process.env;
  const exists = options.exists ?? isFile;
  const found = findCommand(bin, env.PATH ?? env.Path, platform, env.PATHEXT, exists) ?? bin;
  if (!isBatchFile(found)) return { file: found, args: [...args], env: {} };
  let text = "";
  try {
    text = (options.readText ?? ((f: string) => readFileSync(f, "utf8")))(found);
  } catch {
    throw new CommandResolveError(`${found} okunamadı.`);
  }
  const entry = parseCmdShimEntry(text, path.win32.dirname(found));
  if (!entry || !exists(entry)) {
    throw new CommandResolveError(
      `${path.win32.basename(found)} bir npm başlatıcısı değil; Studio toplu iş dosyalarını kabuk olmadan çalıştıramaz.`,
    );
  }
  const node = options.node ?? defaultNodeCommand();
  return { file: node.executable, args: [...node.args, entry, ...args], env: { ...node.env } };
}

type SpawnOptionsLike = SpawnOptions & { env?: Record<string, string | undefined> };
type SpawnFn = (command: string, args: readonly string[], options: SpawnOptions) => ChildProcess;

/**
 * `spawn(bin, args, options)` for a CLI (claude, gemini, codex, agy). macOS: exactly that call.
 * Windows: the command resolved with `resolveCommand` (npm `.cmd` shims run by Node), no console
 * window. A batch file that is not an npm shim throws (the callers report a spawn error).
 */
export function spawnCommand(
  spawnFn: typeof nodeSpawn,
  bin: string,
  args: readonly string[],
  options: SpawnOptionsLike,
  platform: string = process.platform,
): ChildProcess {
  const run = spawnFn as unknown as SpawnFn;
  if (hostPlatform(platform) !== "win32") return run(bin, [...args], options);
  const env = options.env ?? process.env;
  const resolved = resolveCommand(bin, args, { platform, env });
  return run(resolved.file, resolved.args, {
    ...options,
    env: { ...env, ...resolved.env },
    windowsHide: true,
  });
}

/** `execFile` with the same Windows resolution as `spawnCommand` (macOS: unchanged). */
export function execFileCommand(
  bin: string,
  args: readonly string[],
  options: ExecFileOptions & { env?: Record<string, string | undefined> },
  callback: (error: ExecFileException | null, stdout: string, stderr: string) => void,
  platform: string = process.platform,
): ChildProcess | undefined {
  const done = (
    error: ExecFileException | null,
    stdout: string | Buffer,
    stderr: string | Buffer,
  ) => callback(error, String(stdout ?? ""), String(stderr ?? ""));
  if (hostPlatform(platform) !== "win32") {
    return nodeExecFile(bin, [...args], { ...options, encoding: "utf8" }, done);
  }
  const env = options.env ?? process.env;
  let resolved: ResolvedCommand;
  try {
    resolved = resolveCommand(bin, args, { platform, env });
  } catch (error) {
    queueMicrotask(() => callback(error as ExecFileException, "", (error as Error).message));
    return undefined;
  }
  return nodeExecFile(
    resolved.file,
    resolved.args,
    { ...options, encoding: "utf8", env: { ...env, ...resolved.env }, windowsHide: true },
    done,
  );
}

/**
 * Playwright's own browser cache (a developer's install): macOS `~/Library/Caches/ms-playwright`,
 * Windows `%LOCALAPPDATA%\ms-playwright`.
 */
export function playwrightCacheDir(
  env: Record<string, string | undefined>,
  home: string,
  platform: string = process.platform,
): string {
  if (hostPlatform(platform) === "win32") {
    const local = env.LOCALAPPDATA || path.win32.join(home, "AppData", "Local");
    return path.win32.join(local, "ms-playwright");
  }
  return path.join(env.HOME || home, "Library", "Caches", "ms-playwright");
}

/** The archive tool: macOS' bsdtar, Windows' own `tar.exe` (bsdtar too: zip and tar.gz alike). */
export function systemTar(
  platform: string = process.platform,
  env: Record<string, string | undefined> = process.env,
): string {
  if (hostPlatform(platform) !== "win32") return "/usr/bin/tar";
  const root = env.SystemRoot || env.windir || "C:\\Windows";
  return path.win32.join(root, "System32", "tar.exe");
}

/** A minimal environment for a short probe of a downloaded program (`--version`). */
export function minimalEnv(
  env: Record<string, string | undefined>,
  platform: string = process.platform,
  extra: Record<string, string> = {},
): Record<string, string> {
  if (hostPlatform(platform) !== "win32") {
    return { PATH: "/usr/bin:/bin", HOME: env.HOME ?? "/tmp", ...extra };
  }
  const root = env.SystemRoot || env.windir || "C:\\Windows";
  const out: Record<string, string> = {
    PATH: `${path.win32.join(root, "System32")};${root}`,
    ...(env.HOME ? { HOME: env.HOME } : {}),
  };
  addPlatformEnv(out, env, platform);
  return { ...out, ...extra };
}
