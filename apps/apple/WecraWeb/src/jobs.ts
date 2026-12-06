// The phone as a canvas worker (Aşama 4, PhoneCanvasWorker.swift + CanvasWorkerClient.swift): the
// hub hands the phone a `canvas.read` / `canvas.apply` / `canvas.create` job while no Mac canvas
// runner is connected, and this page runs it exactly as the Mac's hidden canvas runner does — the
// desktop's own `runCanvasJob` (canvas-runner/run.ts: the version's document opened in Wecra's
// engine with the brand's fonts, Wecra's operations applied, the frames checked, the slides
// exported and stored as a new version with its checks) — with the phone's API proxy and fonts.
//
// The picture decoder is the Mac page's own (an OffscreenCanvas, WebKit has it): with it a
// `canvas.apply` that places a product post template's picture turns the post's theme here too,
// as on the Mac (canvas-runner/post-theme.ts: text colour, fade, the top logo's version).
//
// One job at a time (the worker announces one slot); a cancel from the hub aborts it.
import type { Job } from "@studio/contract";
import { openEditor, settle } from "@renderer/features/canvas-runner/engine.ts";
import { runCanvasJob } from "@renderer/features/canvas-runner/run.ts";
import { browserDecodeImage } from "@renderer/features/wecra-import/pixel-diff.ts";
import { emit, HostError } from "./native.ts";
import { api, fetchAsset, prepareFonts } from "./render.ts";

const controllers = new Map<string, AbortController>();
let turn: Promise<unknown> = Promise.resolve();

function describe(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** `job.run {job}`: the job's output, or its error (`{ok: false, error}`), never a throw. */
export async function runJob(params: Record<string, unknown>): Promise<Record<string, unknown>> {
  const job = params.job as Job | undefined;
  if (!job?.id || !job.type) throw new HostError("İş eksik.");
  const controller = new AbortController();
  controllers.set(job.id, controller);
  const previous = turn;
  let release: () => void = () => {};
  turn = new Promise<void>((resolve) => {
    release = resolve;
  });
  try {
    await previous;
    const output = await runCanvasJob(job, {
      api,
      fetchAsset,
      prepareFonts: async (brandId) => {
        // A job's fonts are the brand kit's as it is now (a short cache, as the Mac's runner).
        await prepareFonts(brandId, 60_000);
      },
      openEditor,
      settle,
      decodeImage: browserDecodeImage,
      signal: controller.signal,
      progress: (value, message) => emit("job.progress", { jobId: job.id, value, message }),
    });
    return { ok: true, output };
  } catch (e) {
    return { ok: false, error: describe(e).slice(0, 4_000) };
  } finally {
    controllers.delete(job.id);
    release();
  }
}

/** `job.cancel {jobId}`. */
export function cancelJob(params: Record<string, unknown>): boolean {
  const controller = controllers.get(String(params.jobId ?? ""));
  controller?.abort();
  return controller !== undefined;
}
