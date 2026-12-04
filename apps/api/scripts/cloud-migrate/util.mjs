// Shared helpers of the cloud migration tool: SQL literals, hashing, JSONC, Turkish output.
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

/** A user-facing failure: printed without a stack trace, exit code 1. */
export class MigrationError extends Error {}

/** `"name"` — SQLite identifier quoting. */
export function quoteIdent(name) {
  return `"${String(name).replaceAll('"', '""')}"`;
}

/** A value as an SQL literal that round-trips through SQLite with the column's affinity. */
export function sqlLiteral(value) {
  if (value === null || value === undefined) return "NULL";
  if (typeof value === "bigint") return value.toString();
  if (typeof value === "number") {
    if (Number.isNaN(value)) return "NULL";
    if (value === Number.POSITIVE_INFINITY) return "9e999";
    if (value === Number.NEGATIVE_INFINITY) return "-9e999";
    return String(value);
  }
  if (typeof value === "boolean") return value ? "1" : "0";
  if (value instanceof Uint8Array) return `X'${Buffer.from(value).toString("hex")}'`;
  const text = String(value);
  // A NUL byte inside a quoted literal is fragile across SQL front ends: send the bytes instead.
  if (text.includes("\u0000"))
    return `CAST(X'${Buffer.from(text, "utf8").toString("hex")}' AS TEXT)`;
  return `'${text.replaceAll("'", "''")}'`;
}

export function sha256(data) {
  return createHash("sha256").update(data).digest("hex");
}

export function md5(data) {
  return createHash("md5").update(data).digest("hex");
}

/**
 * The canonical form of a cell for digests, the same for node:sqlite (local) and the JSON wrangler
 * prints for D1 (remote): integers as numbers when exact, blobs as hex.
 */
export function canonicalCell(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === "bigint") {
    return value >= BigInt(Number.MIN_SAFE_INTEGER) && value <= BigInt(Number.MAX_SAFE_INTEGER)
      ? Number(value)
      : { $int: value.toString() };
  }
  if (value instanceof Uint8Array) return { $blob: Buffer.from(value).toString("hex") };
  if (Array.isArray(value)) return { $blob: Buffer.from(value).toString("hex") };
  return value;
}

export function rowDigest(cells) {
  return sha256(JSON.stringify(cells.map(canonicalCell)));
}

/** Strips // and block comments and trailing commas from JSONC (strings are respected). */
export function parseJsonc(text) {
  let out = "";
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"') j += text[j] === "\\" ? 2 : 1;
      out += text.slice(i, j + 1);
      i = j + 1;
    } else if (ch === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++;
    } else if (ch === "/" && text[i + 1] === "*") {
      i = text.indexOf("*/", i + 2);
      i = i === -1 ? text.length : i + 2;
    } else {
      out += ch;
      i++;
    }
  }
  return JSON.parse(out.replace(/,(\s*[}\]])/g, "$1"));
}

export function readJson(path, fallback = undefined) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    if (fallback !== undefined && error.code === "ENOENT") return fallback;
    throw error;
  }
}

/** Writes JSON atomically (temp file + rename): a crash never leaves a half-written progress file. */
export function writeJson(path, value) {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`);
  renameSync(tmp, path);
}

export function formatBytes(bytes) {
  const n = Number(bytes);
  if (n < 1024) return `${n} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let value = n;
  let unit = -1;
  do {
    value /= 1024;
    unit++;
  } while (value >= 1024 && unit < units.length - 1);
  return `${value.toFixed(value < 10 ? 2 : 1).replace(".", ",")} ${units[unit]}`;
}

export function formatCount(n) {
  return Number(n).toLocaleString("tr-TR");
}

/** A plain text table; `align` per column: "l" (default) or "r". */
export function textTable(headers, rows, align = []) {
  const all = [headers, ...rows].map((row) => row.map((cell) => String(cell ?? "")));
  const widths = headers.map((_, c) => Math.max(...all.map((row) => row[c].length)));
  const line = (row) =>
    row
      .map((cell, c) => (align[c] === "r" ? cell.padStart(widths[c]) : cell.padEnd(widths[c])))
      .join("  ")
      .trimEnd();
  return [
    line(all[0]),
    widths.map((w) => "-".repeat(w)).join("  "),
    ...all.slice(1).map(line),
  ].join("\n");
}

/**
 * Parses `<command> [--flag] [--name value | --name=value]`. `flags`: option → boolean key;
 * `values`: option → [key, kind] where kind is "path" (resolved), "int" (positive), "text" or an
 * array of allowed values. Returns `{ command, options }`; `command` is "help" for -h / --help.
 */
export function parseCommandLine(argv, { flags, values, defaults }) {
  const args = argv.filter((a) => a !== "--");
  const options = defaults;
  let command = null;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    const [name, inline] =
      arg.startsWith("--") && arg.includes("=") ? arg.split(/=(.*)/s) : [arg, undefined];
    if (name === "-h" || name === "--help") return { command: "help", options };
    if (flags[name]) {
      options[flags[name]] = true;
    } else if (values[name]) {
      const [key, kind] = values[name];
      const value = inline ?? args[++i];
      if (value === undefined) throw new MigrationError(`${name} bir değer ister.`);
      if (kind === "path") options[key] = resolve(value);
      else if (kind === "int") {
        const n = Number(value);
        if (!Number.isInteger(n) || n <= 0)
          throw new MigrationError(`${name}: pozitif tam sayı olmalı.`);
        options[key] = n;
      } else if (Array.isArray(kind)) {
        if (!kind.includes(value)) throw new MigrationError(`${name}: ${kind.join(" | ")} olmalı.`);
        options[key] = value;
      } else options[key] = value;
    } else if (!name.startsWith("-") && !command) {
      command = name;
    } else {
      throw new MigrationError(`Bilinmeyen seçenek: ${arg} (yardım: --help)`);
    }
  }
  return { command: command ?? "help", options };
}

/** Quotes one argument for a POSIX shell script (the generated apply scripts). */
export function shellQuote(arg) {
  const text = String(arg);
  if (/^[\w@%+=:,./-]+$/.test(text)) return text;
  return `'${text.replaceAll("'", "'\\''")}'`;
}
