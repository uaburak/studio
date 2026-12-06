/**
 * A CLI step that needs a terminal, in a Terminal window of this Mac: Antigravity's sign-in
 * (`agy acp --login` is the ACP "terminal auth"; without a controlling terminal the CLI cannot
 * finish an interactive sign-in) and its sign-out (`agy -i /logout`: the CLI has no `logout`
 * subcommand, only the `/logout` command of its interactive mode).
 *
 * The worker writes a small `.command` file in its state folder and opens it with
 * `/usr/bin/open -a Terminal <file>` (an argument list, no shell of ours). The file's command line
 * is only the CLI's resolved path and fixed arguments, each single-quoted: nothing typed in the
 * app reaches it. The owner types nothing there but what the CLI itself asks (Enter to confirm).
 *
 * Windows: the same step as a `.cmd` file opened in a new console window with
 * `cmd.exe /d /c start "" <file>` (an argument list; the file path and every word are checked to
 * hold nothing cmd.exe would expand).
 */
import { execFile } from "node:child_process";
import { accessSync, chmodSync, constants, mkdirSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { hostPlatform } from "@studio/contract";
import { findCommand } from "../tools/platform.ts";
import type { TerminalOpener } from "./cli.ts";

/** POSIX shell single quotes: `it's` → `'it'\''s'`. */
export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function isExecutableFile(file: string): boolean {
  try {
    if (!statSync(file).isFile()) return false;
    accessSync(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** `bin` as an absolute path: as given when it has a slash, else the first match on `PATH`. */
export function resolveBin(bin: string, pathEnv: string | undefined): string | null {
  if (bin.includes("/")) return path.isAbsolute(bin) && isExecutableFile(bin) ? bin : null;
  for (const dir of (pathEnv ?? "").split(":")) {
    if (!dir || !path.isAbsolute(dir)) continue;
    const candidate = path.join(dir, bin);
    if (isExecutableFile(candidate)) return candidate;
  }
  return null;
}

/** The `.command` file's text: a heading line, then the CLI itself (it replaces the shell). */
export function terminalScript(input: { bin: string; args: string[]; title: string }): string {
  return [
    "#!/bin/sh",
    "# Studio wrote this file: it runs one step of an AI CLI in Terminal.",
    `printf '%s\\n\\n' ${shellQuote(input.title)}`,
    `exec ${[input.bin, ...input.args].map(shellQuote).join(" ")}`,
    "",
  ].join("\n");
}

/** A word cmd.exe leaves alone inside double quotes (no quote, `%`, `!`, line break). */
function cmdSafe(value: string): boolean {
  return !/["%!\r\n]/.test(value);
}

/** cmd's `echo` text: its special characters escaped. */
function cmdEcho(value: string): string {
  return value
    .replace(/[\r\n]/g, " ")
    .replace(/[\^&|<>()%!"]/g, (c) => (c === "%" ? "%%" : `^${c}`));
}

/**
 * The Windows `.cmd` file's text: UTF-8 code page, the heading line, then the CLI (`call`, so an
 * npm `.cmd` shim returns here), then `pause` so the window stays until the owner closes it.
 */
export function windowsTerminalScript(input: {
  bin: string;
  args: string[];
  title: string;
}): string {
  for (const word of [input.bin, ...input.args]) {
    if (!cmdSafe(word)) throw new Error(`terminal: unsafe word for cmd.exe: ${word}`);
  }
  return [
    "@echo off",
    "rem Studio wrote this file: it runs one step of an AI CLI in a console window.",
    "chcp 65001 >nul",
    `echo ${cmdEcho(input.title)}`,
    "echo.",
    `call ${[input.bin, ...input.args].map((w) => `"${w}"`).join(" ")}`,
    "pause",
    "",
  ].join("\r\n");
}

export interface TerminalOpenerOptions {
  /** Where the `.command` file goes (the worker's state folder). */
  dir: string;
  /** File name without `.command` (a fixed name: letters, digits, `-`). */
  name: string;
  /** The window's first line (Turkish). */
  title: string;
  /** For the CLI's lookup on `PATH`. */
  env: Record<string, string>;
  /** Test seam: runs `/usr/bin/open` (default `execFile`, resolves on exit 0). */
  run?: (file: string, args: string[]) => Promise<void>;
  /** `process.platform` (tests run the Windows branch on a Mac). */
  platform?: string;
  /** Windows: `%ComSpec%` / `%SystemRoot%` (default: this process's). */
  systemEnv?: Record<string, string | undefined>;
}

function runOpen(file: string, args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const verbatim = /cmd\.exe$/i.test(file);
    const opts = verbatim
      ? { timeout: 15_000, windowsVerbatimArguments: true }
      : { timeout: 15_000 };
    execFile(file, args, opts, (error, _stdout, stderr) => {
      if (!error) return resolve();
      const why = String(stderr || error.message).trim();
      reject(new Error(why.slice(0, 200)));
    });
  });
}

/** A `TerminalOpener` (providers/cli.ts) that writes the `.command` file and opens it. */
export function terminalOpener(options: TerminalOpenerOptions): TerminalOpener {
  if (!/^[A-Za-z0-9-]{1,64}$/.test(options.name)) throw new Error("terminal: bad file name");
  const platform = hostPlatform(options.platform ?? process.platform);
  if (platform === "win32") {
    const sys = options.systemEnv ?? process.env;
    return async ({ bin, args }) => {
      const resolved = findCommand(
        bin,
        options.env.PATH ?? sys.PATH,
        platform,
        options.env.PATHEXT ?? sys.PATHEXT,
      );
      if (!resolved || !path.win32.isAbsolute(resolved)) throw new Error(`\`${bin}\` bulunamadı`);
      const file = path.win32.join(options.dir, `${options.name}.cmd`);
      if (!cmdSafe(file)) throw new Error("terminal: unsafe folder for cmd.exe");
      const script = windowsTerminalScript({ bin: resolved, args, title: options.title });
      mkdirSync(options.dir, { recursive: true });
      writeFileSync(file, script);
      const comspec =
        sys.ComSpec || path.win32.join(sys.SystemRoot || "C:\\Windows", "System32", "cmd.exe");
      // One verbatim command line (Node would escape the empty title quotes); every part was
      // checked by `cmdSafe`.
      await (options.run ?? runOpen)(comspec, ["/d", "/c", `start "" "${file}"`]);
    };
  }
  return async ({ bin, args }) => {
    const resolved = resolveBin(bin, options.env.PATH);

    if (!resolved) throw new Error(`\`${bin}\` bulunamadı`);
    mkdirSync(options.dir, { recursive: true, mode: 0o700 });
    const file = path.join(options.dir, `${options.name}.command`);
    writeFileSync(file, terminalScript({ bin: resolved, args, title: options.title }), {
      mode: 0o700,
    });
    chmodSync(file, 0o700);
    await (options.run ?? runOpen)("/usr/bin/open", ["-a", "Terminal", file]);
  };
}
