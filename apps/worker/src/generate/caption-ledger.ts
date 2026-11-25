/**
 * The caption of a design job, kept under the worker's state folder from before its version is
 * stored until the caption is on the post (V-13). The caption is written after the version; an
 * attempt cut off in between left the post without one, and the retry, finding the version,
 * returned at once. The retry now finishes the caption from this file (never a model call).
 */
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import type { StudioApi } from "../api.ts";

function fileOf(stateDir: string, jobId: string): string {
  return path.join(stateDir, "captions", `${jobId.replace(/[^A-Za-z0-9_-]/g, "_")}.json`);
}

/** Keeps the job's finished caption (before its version is stored). Never fails the job. */
export async function rememberCaption(
  stateDir: string,
  jobId: string,
  caption: string,
): Promise<void> {
  if (!caption.trim()) return;
  const file = fileOf(stateDir, jobId);
  try {
    await mkdir(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
    await writeFile(tmp, JSON.stringify({ caption }), "utf8");
    await rename(tmp, file);
  } catch {
    // Only a retry after a crash would miss it.
  }
}

/** The caption is on the post: the file is not needed any more. */
export async function forgetCaption(stateDir: string, jobId: string): Promise<void> {
  await rm(fileOf(stateDir, jobId), { force: true }).catch(() => undefined);
}

/**
 * A retry that reuses an earlier attempt's version: the post gets the caption that attempt kept,
 * when the post still has none (an owner's caption is never replaced). True when written.
 */
export async function restoreCaption(input: {
  api: StudioApi;
  stateDir: string;
  jobId: string;
  contentId: string;
  currentCaption: string | null | undefined;
  signal: AbortSignal;
}): Promise<boolean> {
  if (input.currentCaption?.trim()) return false;
  let caption = "";
  try {
    const raw = JSON.parse(await readFile(fileOf(input.stateDir, input.jobId), "utf8")) as {
      caption?: unknown;
    };
    caption = typeof raw.caption === "string" ? raw.caption.trim() : "";
  } catch {
    return false;
  }
  if (!caption) return false;
  await input.api.client.contents.update(
    input.contentId,
    { caption: caption.slice(0, 10_000) },
    { signal: input.signal },
  );
  await forgetCaption(input.stateDir, input.jobId);
  return true;
}
