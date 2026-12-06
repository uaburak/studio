// Windows equivalents of the host's macOS-only process tools (macOS is the reference and keeps its
// own code paths unchanged). Every function takes the platform / environment as arguments so the
// Windows branches are unit-tested on a Mac.
//
// - process groups (`detached` + `process.kill(-pid)`) → `taskkill /PID <pid> /T [/F]`;
// - `ps` / `pgrep` / `pkill` / `lsof` → one PowerShell CIM query (`Win32_Process`: pid, parent
//   pid, command line, creation time); Windows has no working-folder lookup, so matching is by
//   the full paths in the command line only;
// - every child gets `windowsHide` (no console window flashes up).
import { execFile, execFileSync, spawn } from "node:child_process";
import { win32 } from "node:path";

/** `%SystemRoot%` (C:\Windows when unset). */
export function systemRoot(env: NodeJS.ProcessEnv = process.env): string {
  return env.SystemRoot || env.windir || "C:\\Windows";
}

/** `%SystemRoot%\System32\<name>`. */
export function system32(name: string, env: NodeJS.ProcessEnv = process.env): string {
  return win32.join(systemRoot(env), "System32", name);
}

/** Windows PowerShell 5.1 (always present on Windows 10 / 11). */
export function powershellPath(env: NodeJS.ProcessEnv = process.env): string {
  return win32.join(systemRoot(env), "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
}

/** `powershell.exe` arguments for a fixed script (`-EncodedCommand`: no quoting at all). */
export function powershellArgs(script: string): string[] {
  return [
    "-NoProfile",
    "-NonInteractive",
    "-ExecutionPolicy",
    "Bypass",
    "-EncodedCommand",
    Buffer.from(script, "utf16le").toString("base64"),
  ];
}

/** `taskkill` for a process and its whole tree (`/F`: forced, like SIGKILL). */
export function treeKillCommand(
  pid: number,
  force: boolean,
  env: NodeJS.ProcessEnv = process.env,
): { file: string; args: string[] } {
  return {
    file: system32("taskkill.exe", env),
    args: ["/PID", String(pid), "/T", ...(force ? ["/F"] : [])],
  };
}

/** Ends a Windows process tree in the background (errors: already gone). */
export function killTreeWindows(pid: number, force: boolean): void {
  if (!(pid > 0)) return;
  const { file, args } = treeKillCommand(pid, force);
  try {
    const child = spawn(file, args, { stdio: "ignore", windowsHide: true });
    child.once("error", () => undefined);
  } catch {
    // no taskkill: nothing else to try
  }
}

/** The same, waiting (at most 3 s) for taskkill: the app is about to quit. */
export function killTreeWindowsSync(pid: number, force: boolean): void {
  if (!(pid > 0)) return;
  const { file, args } = treeKillCommand(pid, force);
  try {
    execFileSync(file, args, { stdio: "ignore", windowsHide: true, timeout: 3_000 });
  } catch {
    // already gone, or taskkill refused
  }
}

export interface WinProcess {
  pid: number;
  ppid: number;
  command: string;
  /** Creation time, ms since epoch (null: unknown). */
  startedAt: number | null;
}

/** One `Win32_Process` query as compact JSON (pid, parent, command line, creation time). */
export const PROCESS_LIST_SCRIPT = [
  "[Console]::OutputEncoding = [Text.Encoding]::UTF8",
  "Get-CimInstance Win32_Process | ForEach-Object {",
  "  [pscustomobject]@{ p = $_.ProcessId; pp = $_.ParentProcessId; c = $_.CommandLine;",
  "    t = if ($_.CreationDate) { [int64](($_.CreationDate.ToUniversalTime() - [datetime]'1970-01-01').TotalMilliseconds) } else { $null } }",
  "} | ConvertTo-Json -Compress",
].join("\n");

/** `PROCESS_LIST_SCRIPT` output → processes (one object or an array; anything odd skipped). */
export function parseWinProcessJson(text: string): WinProcess[] {
  let data: unknown;
  try {
    data = JSON.parse(text.trim() || "[]");
  } catch {
    return [];
  }
  const list = Array.isArray(data) ? data : [data];
  const out: WinProcess[] = [];
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const r = item as { p?: unknown; pp?: unknown; c?: unknown; t?: unknown };
    if (typeof r.p !== "number" || typeof r.pp !== "number") continue;
    out.push({
      pid: r.p,
      ppid: r.pp,
      command: typeof r.c === "string" ? r.c : "",
      startedAt: typeof r.t === "number" && Number.isFinite(r.t) ? r.t : null,
    });
  }
  return out;
}

/** Every process on this Windows PC (empty when PowerShell fails). */
export function listWindowsProcesses(timeoutMs = 15_000): Promise<WinProcess[]> {
  return new Promise((resolve) => {
    try {
      execFile(
        powershellPath(),
        powershellArgs(PROCESS_LIST_SCRIPT),
        { encoding: "utf8", timeout: timeoutMs, windowsHide: true, maxBuffer: 32_000_000 },
        (_error, stdout) => resolve(parseWinProcessJson(typeof stdout === "string" ? stdout : "")),
      );
    } catch {
      resolve([]);
    }
  });
}

/** A process's creation time (ms since epoch), null when unknown. Synchronous (the host lock). */
export function windowsProcessStartedAt(pid: number): number | null {
  if (!(pid > 0)) return null;
  const script = [
    `$p = Get-CimInstance Win32_Process -Filter "ProcessId = ${Math.trunc(pid)}"`,
    "if ($p -and $p.CreationDate) { [int64](($p.CreationDate.ToUniversalTime() - [datetime]'1970-01-01').TotalMilliseconds) }",
  ].join("\n");
  try {
    const out = execFileSync(powershellPath(), powershellArgs(script), {
      encoding: "utf8",
      timeout: 8_000,
      windowsHide: true,
      stdio: ["ignore", "pipe", "ignore"],
    });
    const ms = Number.parseInt(out.trim(), 10);
    return Number.isFinite(ms) ? ms : null;
  } catch {
    return null;
  }
}

/** Case-insensitive "command line contains this path" (Windows paths and quoting vary). */
export function commandMentions(command: string, path: string): boolean {
  if (!path) return false;
  const norm = (s: string) => s.replaceAll("/", "\\").toLowerCase();
  return norm(command).includes(norm(path));
}
