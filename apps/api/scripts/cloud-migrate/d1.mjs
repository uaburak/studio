// D1: from the local snapshot to SQL files for `wrangler d1 execute --remote --file`.
//
// 1. prepareWork: a working copy of the snapshot holding exactly what moves: skipped tables
//    emptied, filtered rows (active jobs, Mac-only app_meta keys) removed, and every reference to a
//    row that does not move fixed the way the schema would (nullable → NULL, required → row
//    dropped), each change counted for the report.
// 2. orderTables: tables in foreign key order. Cycles (contents ↔ content_versions, messages ↔
//    agent_runs, self references) are broken on nullable columns: those are inserted as NULL and
//    set by UPDATE statements after every table is in ("references" phase). The migration does not
//    depend on D1 deferring foreign keys or on a file being one transaction.
// 3. writeSqlFiles: idempotent upserts (`INSERT … ON CONFLICT (pk) DO UPDATE`, never REPLACE,
//    which would delete and cascade), split by statement size and file size. A row larger than
//    one statement is inserted with its big text / blob cells empty and appended in pieces.
import { copyFileSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { tableDecision } from "./policy.mjs";
import {
  canonicalCell,
  MigrationError,
  quoteIdent as q,
  rowDigest,
  sha256,
  sqlLiteral,
} from "./util.mjs";

/** D1: maximum SQL statement length is 100 000 bytes; stay below it. */
export const DEFAULT_STATEMENT_BYTES = 90_000;
/** One `wrangler d1 execute --file` call per file. */
export const DEFAULT_CHUNK_BYTES = 2_000_000;
/** D1: maximum row / string / BLOB size. */
export const D1_MAX_ROW_BYTES = 2_000_000;

function checkColumnSets(sql, columnNames) {
  const sets = [];
  for (const match of sql.matchAll(/\bCHECK\s*\(/gi)) {
    let j = match.index + match[0].length - 1;
    let depth = 0;
    const start = j;
    for (; j < sql.length; j++) {
      if (sql[j] === "(") depth++;
      else if (sql[j] === ")" && --depth === 0) break;
    }
    const body = sql.slice(start, j + 1).replace(/'(?:[^']|'')*'/g, "''");
    const cols = new Set();
    for (const m of body.matchAll(/"([^"]+)"|`([^`]+)`|\b([A-Za-z_][A-Za-z0-9_]*)\b/g)) {
      const name = m[1] ?? m[2] ?? m[3];
      if (columnNames.has(name)) cols.add(name);
    }
    if (cols.size > 1) sets.push(cols);
  }
  return sets;
}

/** Tables, columns, primary keys, single-column foreign keys and CHECK-coupled columns. */
export function readSchema(db) {
  const tables = new Map();
  const rows = db
    .prepare("SELECT name, sql FROM sqlite_master WHERE type = 'table' ORDER BY name")
    .all();
  for (const { name, sql } of rows) {
    const columns = db
      .prepare(`PRAGMA table_xinfo(${q(name)})`)
      .all()
      .filter((c) => c.hidden === 0)
      .map((c) => ({ name: c.name, type: c.type, notnull: c.notnull === 1, pk: c.pk }));
    const pk = columns
      .filter((c) => c.pk > 0)
      .sort((a, b) => a.pk - b.pk)
      .map((c) => c.name);
    const fkRows = db.prepare(`PRAGMA foreign_key_list(${q(name)})`).all();
    const byId = new Map();
    for (const f of fkRows) byId.set(f.id, [...(byId.get(f.id) ?? []), f]);
    const fks = [];
    for (const group of byId.values()) {
      if (group.length > 1) {
        throw new MigrationError(`${name}: çok sütunlu yabancı anahtar desteklenmiyor.`);
      }
      fks.push({ from: group[0].from, table: group[0].table, to: group[0].to });
    }
    const names = new Set(columns.map((c) => c.name));
    tables.set(name, {
      name,
      sql: sql ?? "",
      columns,
      pk,
      fks,
      checks: checkColumnSets(sql ?? "", names),
    });
  }
  // A foreign key that names no column points at the parent's primary key.
  for (const t of tables.values()) {
    for (const fk of t.fks) {
      if (!fk.to) fk.to = tables.get(fk.table)?.pk[0] ?? "rowid";
    }
  }
  return tables;
}

/** Nullable columns that must change together with `column` to keep CHECKs true when it is NULL. */
function coupledColumns(table, column) {
  const out = new Set();
  for (const set of table.checks) {
    if (!set.has(column)) continue;
    for (const c of set) if (c !== column) out.add(c);
  }
  return out;
}

function columnInfo(table, name) {
  return table.columns.find((c) => c.name === name);
}

export function migrationNames(db) {
  const has = db
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'd1_migrations'")
    .get();
  if (!has) return [];
  return db
    .prepare("SELECT name FROM d1_migrations ORDER BY id")
    .all()
    .map((r) => r.name);
}

/** Decisions for every non-internal table of the schema. */
export function decideTables(schema, options) {
  const out = new Map();
  for (const name of schema.keys()) {
    const d = tableDecision(name, options);
    if (d) out.set(name, d);
  }
  return out;
}

/**
 * Builds the working copy. Returns the decisions, what was filtered and every reference fix.
 * `adjustments`: { table, column, parent, action: "null" | "drop", cause, rows }; cause is
 * "taşınmayan satır" (the parent row exists but does not move) or "yetim" (it never existed).
 */
export function prepareWork(snapshotPath, workPath, options = {}) {
  rmSync(workPath, { force: true });
  copyFileSync(snapshotPath, workPath);
  const db = new DatabaseSync(workPath, { enableForeignKeyConstraints: false });
  try {
    db.prepare("ATTACH DATABASE ? AS snap").run(snapshotPath);
    const schema = readSchema(db);
    const decisions = decideTables(schema, options);
    const filtered = {};
    const skippedRows = {};
    for (const [name, d] of decisions) {
      if (!d.migrate) {
        skippedRows[name] = Number(db.prepare(`SELECT count(*) AS n FROM ${q(name)}`).get().n);
        db.exec(`DELETE FROM ${q(name)}`);
      } else if (d.where) {
        const n = Number(
          db.prepare(`SELECT count(*) AS n FROM ${q(name)} WHERE NOT (${d.where})`).get().n,
        );
        filtered[name] = n;
        if (n > 0) db.exec(`DELETE FROM ${q(name)} WHERE NOT (${d.where})`);
      }
    }
    const migrated = new Set([...decisions].filter(([, d]) => d.migrate).map(([n]) => n));
    const adjustments = new Map();
    let changed = true;
    while (changed) {
      changed = false;
      for (const name of migrated) {
        const table = schema.get(name);
        for (const fk of table.fks) {
          if (!schema.has(fk.table)) continue;
          const orphan =
            `${q(fk.from)} IS NOT NULL AND NOT EXISTS ` +
            `(SELECT 1 FROM main.${q(fk.table)} p WHERE p.${q(fk.to)} = ${q(name)}.${q(fk.from)})`;
          const n = Number(
            db.prepare(`SELECT count(*) AS n FROM main.${q(name)} WHERE ${orphan}`).get().n,
          );
          if (n === 0) continue;
          const known = Number(
            db
              .prepare(
                `SELECT count(*) AS n FROM main.${q(name)} WHERE ${orphan} AND EXISTS ` +
                  `(SELECT 1 FROM snap.${q(fk.table)} s WHERE s.${q(fk.to)} = ${q(name)}.${q(fk.from)})`,
              )
              .get().n,
          );
          const col = columnInfo(table, fk.from);
          const action = col.notnull ? "drop" : "null";
          if (action === "null") {
            const cols = [fk.from, ...coupledColumns(table, fk.from)].filter(
              (c) => !columnInfo(table, c)?.notnull,
            );
            db.exec(
              `UPDATE main.${q(name)} SET ${cols.map((c) => `${q(c)} = NULL`).join(", ")} WHERE ${orphan}`,
            );
          } else {
            db.exec(`DELETE FROM main.${q(name)} WHERE ${orphan}`);
            changed = true;
          }
          for (const [cause, rows] of [
            ["taşınmayan satır", known],
            ["yetim", n - known],
          ]) {
            if (rows === 0) continue;
            const key = `${name}.${fk.from}:${cause}`;
            const prev = adjustments.get(key);
            adjustments.set(key, {
              table: name,
              column: fk.from,
              parent: fk.table,
              action,
              cause,
              rows: (prev?.rows ?? 0) + rows,
            });
          }
        }
      }
    }
    db.exec("DETACH DATABASE snap");
    const rowCounts = {};
    for (const name of migrated) {
      rowCounts[name] = Number(db.prepare(`SELECT count(*) AS n FROM ${q(name)}`).get().n);
    }
    return {
      schema,
      decisions,
      migrated: [...migrated].sort(),
      filtered,
      skippedRows,
      adjustments: [...adjustments.values()],
      rowCounts,
    };
  } finally {
    db.close();
  }
}

/**
 * Foreign key order of `names`, and the nullable columns set afterwards (cycle breakers).
 * Returns { order: string[], deferred: Map<table, string[]> }.
 */
export function orderTables(schema, names) {
  const set = new Set(names);
  const hard = new Map(names.map((n) => [n, new Set()]));
  const soft = new Map(names.map((n) => [n, new Set()]));
  for (const n of names) {
    const t = schema.get(n);
    for (const fk of t.fks) {
      if (!set.has(fk.table)) continue;
      const required = columnInfo(t, fk.from).notnull && fk.table !== n;
      (required ? hard : soft).get(n).add(fk.table);
    }
  }
  const order = [];
  const placed = new Set();
  const remaining = new Set(names);
  while (remaining.size > 0) {
    const ready = [...remaining].filter((n) => [...hard.get(n)].every((p) => placed.has(p)));
    if (ready.length === 0) {
      throw new MigrationError(
        `Zorunlu yabancı anahtarlarda döngü var: ${[...remaining].join(", ")}`,
      );
    }
    const unsatisfied = (n) => [...soft.get(n)].filter((p) => !placed.has(p) && p !== n).length;
    ready.sort((a, b) => unsatisfied(a) - unsatisfied(b) || a.localeCompare(b));
    const next = ready[0];
    order.push(next);
    placed.add(next);
    remaining.delete(next);
  }
  const position = new Map(order.map((n, i) => [n, i]));
  const deferred = new Map();
  for (const n of order) {
    const t = schema.get(n);
    const cols = new Set();
    for (const fk of t.fks) {
      if (!set.has(fk.table)) continue;
      if (position.get(fk.table) < position.get(n)) continue;
      if (columnInfo(t, fk.from).notnull) continue; // only a self reference can get here
      cols.add(fk.from);
      for (const c of coupledColumns(t, fk.from)) {
        if (columnInfo(t, c).notnull) {
          throw new MigrationError(
            `${n}.${fk.from} sonradan yazılamaz: CHECK ile bağlı ${c} sütunu NULL olamaz.`,
          );
        }
        cols.add(c);
      }
    }
    if (cols.size > 0) deferred.set(n, [...cols].sort());
  }
  return { order, deferred };
}

function pkWhere(table, row) {
  return table.pk.map((c) => `${q(c)} = ${sqlLiteral(row[c])}`).join(" AND ");
}

/** Splits a text / blob value into literals whose SQL text is at most `budget` bytes. */
function splitLiterals(value, budget) {
  if (value instanceof Uint8Array) {
    const per = Math.max(1, Math.floor((budget - 3) / 2));
    const out = [];
    for (let i = 0; i < value.length; i += per) out.push(sqlLiteral(value.subarray(i, i + per)));
    return out;
  }
  const text = String(value);
  const hexMode = text.includes("\u0000");
  const out = [];
  let current = "";
  let bytes = 0;
  const overhead = hexMode ? 24 : 2;
  for (const ch of text) {
    const size = hexMode ? Buffer.byteLength(ch) * 2 : ch === "'" ? 2 : Buffer.byteLength(ch);
    if (bytes + size + overhead > budget && current) {
      out.push(sqlLiteral(current));
      current = "";
      bytes = 0;
    }
    current += ch;
    bytes += size;
  }
  if (current) out.push(sqlLiteral(current));
  return out;
}

/** Statements for one table: { sql, rows } (rows = rows it inserts) plus the reference fixes. */
export function* tableStatements(db, table, deferredCols, statementBytes) {
  if (table.pk.length === 0) {
    throw new MigrationError(
      `${table.name}: birincil anahtar yok, tekrar çalıştırılabilir yazılamaz.`,
    );
  }
  const cols = table.columns.map((c) => c.name);
  const deferred = new Set(deferredCols ?? []);
  const nonPk = cols.filter((c) => !table.pk.includes(c));
  const prefix = `INSERT INTO ${q(table.name)} (${cols.map(q).join(", ")}) VALUES `;
  const conflict =
    ` ON CONFLICT (${table.pk.map(q).join(", ")}) DO ` +
    (nonPk.length
      ? `UPDATE SET ${nonPk.map((c) => `${q(c)} = excluded.${q(c)}`).join(", ")}`
      : "NOTHING");
  const select = db.prepare(
    `SELECT ${cols.map(q).join(", ")} FROM ${q(table.name)} ORDER BY ${table.pk.map(q).join(", ")}`,
  );
  select.setReadBigInts(true);
  const fixed = Buffer.byteLength(prefix) + Buffer.byteLength(conflict) + 1;
  let tuples = [];
  let bytes = fixed;
  const flush = function* () {
    if (tuples.length === 0) return;
    yield { sql: `${prefix}${tuples.join(", ")}${conflict};`, rows: tuples.length };
    tuples = [];
    bytes = fixed;
  };
  const fixes = [];
  for (const row of select.iterate()) {
    const literals = cols.map((c) => (deferred.has(c) ? "NULL" : sqlLiteral(row[c])));
    const deferredValues = [...deferred].filter((c) => row[c] !== null && row[c] !== undefined);
    if (deferredValues.length) {
      fixes.push(
        `UPDATE ${q(table.name)} SET ${deferredValues
          .map((c) => `${q(c)} = ${sqlLiteral(row[c])}`)
          .join(", ")} WHERE ${pkWhere(table, row)};`,
      );
    }
    const tuple = `(${literals.join(", ")})`;
    const size = Buffer.byteLength(tuple) + 2;
    if (fixed + size <= statementBytes) {
      if (bytes + size > statementBytes) yield* flush();
      tuples.push(tuple);
      bytes += size;
      continue;
    }
    // One row larger than a statement: insert it with its biggest cells empty, then append.
    yield* flush();
    const appended = [];
    const sizes = cols
      .map((c, i) => ({ c, i, size: Buffer.byteLength(literals[i]) }))
      .filter(
        ({ c }) =>
          !deferred.has(c) &&
          !table.pk.includes(c) &&
          (typeof row[c] === "string" || row[c] instanceof Uint8Array),
      )
      .sort((a, b) => b.size - a.size);
    let total = fixed + size;
    for (const { c, i, size: cellSize } of sizes) {
      if (total <= statementBytes) break;
      const empty = row[c] instanceof Uint8Array ? "X''" : "''";
      literals[i] = empty;
      total -= cellSize - empty.length;
      appended.push(c);
    }
    if (total > statementBytes) {
      throw new MigrationError(
        `${table.name} (${pkWhere(table, row)}): satır tek ifadeye sığmıyor; --statement-bytes büyütün.`,
      );
    }
    yield { sql: `${prefix}(${literals.join(", ")})${conflict};`, rows: 1 };
    const where = pkWhere(table, row);
    for (const c of appended) {
      const isBlob = row[c] instanceof Uint8Array;
      const head = `UPDATE ${q(table.name)} SET ${q(c)} = `;
      const tail = ` WHERE ${where};`;
      const wrapper = isBlob ? `CAST(${q(c)} || ` : `${q(c)} || `;
      const budget =
        statementBytes -
        Buffer.byteLength(head + wrapper + tail) -
        (isBlob ? " AS BLOB)".length : 0);
      if (budget < 64) throw new MigrationError(`${table.name}: --statement-bytes çok küçük.`);
      for (const lit of splitLiterals(row[c], budget)) {
        yield {
          sql: `${head}${wrapper}${lit}${isBlob ? " AS BLOB)" : ""}${tail}`,
          rows: 0,
        };
      }
    }
  }
  yield* flush();
  return fixes;
}

/** Collects SQL statements into numbered files of at most `chunkBytes`. */
class ChunkWriter {
  constructor(dir, chunkBytes) {
    this.dir = dir;
    this.chunkBytes = chunkBytes;
    this.files = [];
    this.current = null;
  }
  open(phase) {
    const name = `${String(this.files.length + 1).padStart(4, "0")}.sql`;
    this.current = { name, phase, parts: [], bytes: 0, statements: 0, tables: {} };
    this.files.push(this.current);
  }
  add(sql, phase, table, rows) {
    const size = Buffer.byteLength(sql) + 1;
    if (!this.current || this.current.phase !== phase) this.open(phase);
    else if (this.current.bytes + size > this.chunkBytes && this.current.statements > 0) {
      this.open(phase);
    }
    const c = this.current;
    c.parts.push(sql);
    c.bytes += size;
    c.statements++;
    c.tables[table] = (c.tables[table] ?? 0) + rows;
  }
  finish() {
    mkdirSync(this.dir, { recursive: true });
    return this.files.map((f) => {
      const body = `${f.parts.join("\n")}\n`;
      writeFileSync(join(this.dir, f.name), body);
      return {
        name: f.name,
        phase: f.phase,
        bytes: Buffer.byteLength(body),
        statements: f.statements,
        sha256: sha256(body),
        tables: f.tables,
      };
    });
  }
}

/** Writes the SQL files for the working copy. Returns the file list and the table order. */
export function writeSqlFiles(workPath, prepared, outDir, options = {}) {
  const statementBytes = options.statementBytes ?? DEFAULT_STATEMENT_BYTES;
  const chunkBytes = Math.max(options.chunkBytes ?? DEFAULT_CHUNK_BYTES, statementBytes + 2);
  rmSync(outDir, { recursive: true, force: true });
  const { order, deferred } = orderTables(prepared.schema, prepared.migrated);
  const writer = new ChunkWriter(outDir, chunkBytes);
  const db = new DatabaseSync(workPath, { readOnly: true });
  const allFixes = [];
  try {
    for (const name of order) {
      const table = prepared.schema.get(name);
      const gen = tableStatements(db, table, deferred.get(name), statementBytes);
      let step = gen.next();
      while (!step.done) {
        writer.add(step.value.sql, "data", name, step.value.rows);
        step = gen.next();
      }
      for (const fix of step.value) allFixes.push({ table: name, sql: fix });
    }
  } finally {
    db.close();
  }
  for (const fix of allFixes) writer.add(fix.sql, "references", fix.table, 1);
  const files = writer.finish();
  return {
    order,
    deferred: Object.fromEntries(deferred),
    files,
    statementBytes,
    chunkBytes,
    references: allFixes.length,
  };
}

/** Per table: { rows, digest } of the rows (order independent), and per-row digests by key. */
export function tableDigests(db, table) {
  const cols = table.columns.map((c) => c.name);
  const select = db.prepare(`SELECT ${cols.map(q).join(", ")} FROM ${q(table.name)}`);
  select.setReadBigInts(true);
  const rows = new Map();
  for (const row of select.iterate()) {
    const key = JSON.stringify(table.pk.map((c) => canonicalKey(row[c])));
    rows.set(key, rowDigest(cols.map((c) => row[c])));
  }
  return { rows, digest: combineDigests(rows) };
}

/** A primary key cell as the same JSON value locally (node:sqlite) and remotely (wrangler JSON). */
export function canonicalKey(value) {
  return canonicalCell(value);
}

export function combineDigests(rows) {
  const lines = [...rows].map(([k, d]) => `${k}\t${d}`).sort();
  return sha256(lines.join("\n"));
}

/** Approximate stored bytes of a table (sum of cell lengths). */
export function tableBytes(db, table) {
  if (table.columns.length === 0) return 0;
  const sum = table.columns
    .map((c) => `coalesce(length(CAST(${q(c.name)} AS BLOB)), 0)`)
    .join(" + ");
  return Number(db.prepare(`SELECT coalesce(sum(${sum}), 0) AS n FROM ${q(table.name)}`).get().n);
}

/** Rows over D1's row size limit: [{ key, bytes }]. */
export function oversizedRows(db, table, limit = D1_MAX_ROW_BYTES) {
  if (table.columns.length === 0 || table.pk.length === 0) return [];
  const sum = table.columns
    .map((c) => `coalesce(length(CAST(${q(c.name)} AS BLOB)), 0)`)
    .join(" + ");
  return db
    .prepare(
      `SELECT ${table.pk.map(q).join(", ")}, (${sum}) AS bytes FROM ${q(table.name)} WHERE (${sum}) > ?`,
    )
    .all(limit)
    .map((r) => ({ key: table.pk.map((c) => r[c]).join("/"), bytes: Number(r.bytes) }));
}
