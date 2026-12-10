/**
 * The Mac's record of the pictures waiting in the Gemini Batch API (Faz 5), under
 * `<stateDir>/image-batches/`: one `<batchId>.json` per sent batch (so a restarted worker goes on
 * polling it) and, once it ended, each picture as `<batchId>/<slot>/raw.json` + `raw.bin` — the
 * kept-picture format of `gemini-image.ts`, which the `image.generate` job copies into its own
 * folder as its first try's `raw` (no second charge).
 */
import { randomUUID } from "node:crypto";
import { copyFile, mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import type { ImageGeneratePayloadInput } from "@studio/contract";

export const BATCH_FOLDER = "image-batches";

/** One picture of a batch and what became of it. */
export interface BatchRecordItem {
  slotId: string;
  /** The request's key in the batch (`metadata.key`). */
  key: string;
  /** The `image.generate` payload the picture becomes. */
  payload: ImageGeneratePayloadInput;
  /**
   * `waiting`: in the batch; `queued`: its `image.generate` job was created (`jobId`);
   * `skipped`: the post already had a newer picture job ("Şimdi üret"), or the post is gone.
   */
  state: "waiting" | "queued" | "skipped";
  jobId?: string;
  /** Set when the picture goes the usual way (why, in Turkish). */
  note?: string;
}

export interface BatchRecord {
  /** The `image.batch_submit` job (also the spend records' job). */
  id: string;
  brandId: string;
  contentId: string;
  model: string;
  /** `batches/…`; null until the Batch API accepted it. */
  batchName: string | null;
  /** ISO time the batch was sent (or the record written). */
  submittedAt: string;
  /** Estimated cost reserved at sending (half price). */
  estimatedUsd: number;
  items: BatchRecordItem[];
}

export function batchRoot(stateDir: string): string {
  return path.join(stateDir, BATCH_FOLDER);
}

function safe(name: string): string {
  return name.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 128) || "_";
}

export function batchRecordPath(stateDir: string, batchId: string): string {
  return path.join(batchRoot(stateDir), `${safe(batchId)}.json`);
}

/** Where a finished picture of a batch is kept (`raw.json` + `raw.bin`). */
export function batchPictureDir(stateDir: string, batchId: string, slotId: string): string {
  return path.join(batchRoot(stateDir), safe(batchId), safe(slotId));
}

export async function readBatchRecord(
  stateDir: string,
  batchId: string,
): Promise<BatchRecord | null> {
  try {
    return JSON.parse(await readFile(batchRecordPath(stateDir, batchId), "utf8")) as BatchRecord;
  } catch {
    return null;
  }
}

/** Written to a temporary file first, then renamed: a half-written record is never read. */
export async function writeBatchRecord(stateDir: string, record: BatchRecord): Promise<void> {
  const file = batchRecordPath(stateDir, record.id);
  await mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${randomUUID()}.tmp`;
  await writeFile(tmp, JSON.stringify(record), "utf8");
  await rename(tmp, file);
}

export async function removeBatchRecord(stateDir: string, batchId: string): Promise<void> {
  await rm(batchRecordPath(stateDir, batchId), { force: true });
}

/** Every record on disk (a broken file is skipped). */
export async function listBatchRecords(stateDir: string): Promise<BatchRecord[]> {
  let names: string[];
  try {
    names = await readdir(batchRoot(stateDir));
  } catch {
    return [];
  }
  const out: BatchRecord[] = [];
  for (const name of names) {
    if (!name.endsWith(".json")) continue;
    try {
      const record = JSON.parse(
        await readFile(path.join(batchRoot(stateDir), name), "utf8"),
      ) as BatchRecord;
      if (record && typeof record.id === "string" && Array.isArray(record.items)) out.push(record);
    } catch {
      // Not a record (or half written by an older run).
    }
  }
  return out;
}

/**
 * Copies a batch's picture into an `image.generate` job's folder as its first try (`raw`), unless
 * the job already has one. False when the batch's picture is not there (the job then pays as
 * usual).
 */
export async function adoptBatchPicture(
  stateDir: string,
  batchRaw: { batchId: string; slotId: string },
  jobDir: string,
): Promise<boolean> {
  const from = batchPictureDir(stateDir, batchRaw.batchId, batchRaw.slotId);
  try {
    await stat(path.join(jobDir, "raw.json"));
    return true;
  } catch {
    // Not adopted yet.
  }
  try {
    const meta = JSON.parse(await readFile(path.join(from, "raw.json"), "utf8")) as {
      file?: string;
    };
    if (meta.file !== "raw.bin") return false;
    await mkdir(jobDir, { recursive: true });
    await copyFile(path.join(from, "raw.bin"), path.join(jobDir, "raw.bin"));
    // The `.json` last: a half-copied picture is never found.
    const tmp = path.join(jobDir, `raw.json.${randomUUID()}.tmp`);
    await copyFile(path.join(from, "raw.json"), tmp);
    await rename(tmp, path.join(jobDir, "raw.json"));
    return true;
  } catch {
    return false;
  }
}

/** Removes the pictures of batches whose record is gone and that are older than `maxAgeMs`. */
export async function pruneBatchPictures(
  stateDir: string,
  maxAgeMs: number,
  now: number = Date.now(),
): Promise<void> {
  let names: string[];
  try {
    names = await readdir(batchRoot(stateDir));
  } catch {
    return;
  }
  const records = new Set(names.filter((n) => n.endsWith(".json")).map((n) => n.slice(0, -5)));
  for (const name of names) {
    if (name.includes(".") || records.has(name)) continue;
    const dir = path.join(batchRoot(stateDir), name);
    try {
      const info = await stat(dir);
      if (info.isDirectory() && now - info.mtimeMs > maxAgeMs) {
        await rm(dir, { recursive: true, force: true });
      }
    } catch {
      // Gone already.
    }
  }
}
