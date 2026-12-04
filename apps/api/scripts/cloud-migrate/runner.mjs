// Everything that touches the target goes through here: wrangler commands against the cloud
// (`--remote`), or against a local rehearsal folder (`--local --persist-to <dir>`). Without
// `--apply` nothing is executed: the commands are only described. Tests replace `exec`.
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { MigrationError, shellQuote } from "./util.mjs";

/** Runs a process without a shell; stdin closed (wrangler never waits for a prompt). */
export function spawnExec(command, args, { cwd, env } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd,
      env: { ...process.env, WRANGLER_SEND_METRICS: "false", ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const out = [];
    const err = [];
    child.stdout.on("data", (d) => out.push(d));
    child.stderr.on("data", (d) => err.push(d));
    child.on("error", reject);
    child.on("close", (code) =>
      resolve({ code, stdout: Buffer.concat(out), stderr: Buffer.concat(err).toString("utf8") }),
    );
  });
}

export function wranglerScript(apiDir) {
  const path = join(apiDir, "node_modules", "wrangler", "bin", "wrangler.js");
  return existsSync(path) ? path : null;
}

/** The first JSON value in wrangler's output (it may print notices before it). */
export function parseWranglerJson(text) {
  const trimmed = text.trim();
  try {
    return JSON.parse(trimmed);
  } catch {
    const start = trimmed.search(/^[[{]/m);
    if (start === -1) throw new MigrationError("wrangler çıktısında JSON yok.");
    return JSON.parse(trimmed.slice(start));
  }
}

/** Rows of every statement of a `d1 execute --json` answer, flattened. */
export function d1Rows(json) {
  const list = Array.isArray(json) ? json : [json];
  const rows = [];
  for (const entry of list) {
    if (entry && entry.success === false) {
      throw new MigrationError(`D1 sorgusu başarısız: ${JSON.stringify(entry.error ?? entry)}`);
    }
    for (const r of entry?.results ?? []) rows.push(r);
  }
  return rows;
}

export class WranglerTarget {
  /**
   * @param {{ exec?: Function, apiDir: string, config: string, database: string, bucket: string,
   *   rehearseDir?: string | null }} options
   */
  constructor(options) {
    this.apiDir = options.apiDir;
    this.config = options.config;
    this.database = options.database;
    this.bucket = options.bucket;
    this.rehearseDir = options.rehearseDir ?? null;
    const script = wranglerScript(options.apiDir);
    this.exec =
      options.exec ??
      ((args) => {
        if (!script) throw new MigrationError("wrangler bulunamadı (apps/api'de pnpm install).");
        return spawnExec(process.execPath, [script, ...args], { cwd: options.apiDir });
      });
  }

  get where() {
    return this.rehearseDir ? `yerel prova (${this.rehearseDir})` : "Cloudflare (uzak)";
  }

  location() {
    return this.rehearseDir ? ["--local", "--persist-to", this.rehearseDir] : ["--remote"];
  }

  d1FileArgs(file) {
    return [
      "d1",
      "execute",
      this.database,
      ...this.location(),
      "-c",
      this.config,
      "--file",
      file,
      "--yes",
    ];
  }

  d1QueryArgs(sql) {
    return [
      "d1",
      "execute",
      this.database,
      ...this.location(),
      "-c",
      this.config,
      "--json",
      "--command",
      sql,
    ];
  }

  r2PutArgs(key, file, flags) {
    return [
      "r2",
      "object",
      "put",
      `${this.bucket}/${key}`,
      ...this.location(),
      "-c",
      this.config,
      "--file",
      file,
      "--force",
      ...flags,
    ];
  }

  r2GetArgs(key) {
    return [
      "r2",
      "object",
      "get",
      `${this.bucket}/${key}`,
      ...this.location(),
      "-c",
      this.config,
      "--pipe",
    ];
  }

  r2DeleteArgs(key) {
    return [
      "r2",
      "object",
      "delete",
      `${this.bucket}/${key}`,
      ...this.location(),
      "-c",
      this.config,
    ];
  }

  d1MigrationsApplyArgs() {
    return ["d1", "migrations", "apply", this.database, ...this.location(), "-c", this.config];
  }

  /** Brings the target's schema to the newest migration (apps/api/migrations). */
  async d1MigrationsApply() {
    await this.run(this.d1MigrationsApplyArgs());
  }

  /** How a person runs the same command by hand (from apps/api). */
  commandLine(args) {
    return ["npx", "wrangler", ...args].map(shellQuote).join(" ");
  }

  async run(args) {
    const res = await this.exec(args);
    if (res.code !== 0) {
      const tail = String(res.stderr || res.stdout || "")
        .trim()
        .split("\n")
        .slice(-8)
        .join("\n");
      throw new MigrationError(
        `wrangler başarısız (çıkış ${res.code}): ${this.commandLine(args)}\n${tail}`,
      );
    }
    return res;
  }

  async d1File(file) {
    await this.run(this.d1FileArgs(file));
  }

  async d1Query(sql) {
    const res = await this.run(this.d1QueryArgs(sql));
    return d1Rows(parseWranglerJson(res.stdout.toString("utf8")));
  }

  async r2Put(key, file, flags) {
    await this.run(this.r2PutArgs(key, file, flags));
  }

  async r2Get(key) {
    const res = await this.run(this.r2GetArgs(key));
    return res.stdout;
  }

  async r2Delete(key) {
    await this.run(this.r2DeleteArgs(key));
  }
}
