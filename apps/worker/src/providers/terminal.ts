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
 */
import { execFile } from "node:child_process";
import { accessSync, chmodSync, constants, mkdirSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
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
}

function runOpen(file: string, args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile(file, args, { timeout: 15_000 }, (error, _stdout, stderr) => {
      if (!error) return resolve();
      const why = String(stderr || error.message).trim();
      reject(new Error(why.slice(0, 200)));
    });
  });
}

/** A `TerminalOpener` (providers/cli.ts) that writes the `.command` file and opens it. */
export function terminalOpener(options: TerminalOpenerOptions): TerminalOpener {
  if (!/^[A-Za-z0-9-]{1,64}$/.test(options.name)) throw new Error("terminal: bad file name");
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
