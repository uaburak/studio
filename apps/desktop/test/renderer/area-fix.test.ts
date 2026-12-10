// "Alanı düzelt" in the chat's viewer (features/area-fix): the mask at the picture's own pixel
// size from the strokes drawn on screen, which picture is corrected and what becomes of the
// result (a pending card's new version, a post's new version), and one run — the temporary mask,
// the `image.edit` job with its approval request, cancel and clean-up, Turkish failures.
import {
  ApiError,
  type ApprovalRequest,
  approvalEditBase,
  approvalEditPlan,
  type Job,
} from "@studio/contract";
import { describe, expect, it } from "vitest";
import { AreaFixRun, areaFixPrice } from "../../src/renderer/features/area-fix/fix-run.ts";
import {
  fixChoiceOf,
  placementNote,
  postFixChoices,
} from "../../src/renderer/features/area-fix/fix-target.ts";
import {
  brushRadius,
  extendStroke,
  maskCoverage,
  maskIsEmpty,
  maskPixels,
  rasterizeMask,
  toPicturePoint,
} from "../../src/renderer/features/area-fix/mask.ts";
import type { ImageJobApi } from "../../src/renderer/lib/studio-image-job.ts";

const T = "2026-12-10T10:00:00.000Z";

function approval(over: Partial<ApprovalRequest> = {}): ApprovalRequest {
  return {
    id: "apr_1",
    brandId: "brand_1",
    contentId: "cnt_1",
    productId: null,
    conversationId: "conv_1",
    messageId: "msg_1",
    kind: "product_image",
    assetIds: ["asset_a"],
    checkReport: null,
    status: "approved",
    slotId: "hero",
    replacesAssetId: null,
    approvedAssetId: "asset_a",
    sourceJobId: "job_gen",
    regenerateJobId: null,
    canRegenerate: true,
    decisionNote: null,
    createdAt: T,
    updatedAt: T,
    decidedAt: T,
    ...over,
  };
}

describe("the mask", () => {
  // The picture (800 × 1000) drawn at a quarter of its size, 100 pt from the window's corner.
  const box = { left: 100, top: 100, width: 200, height: 250 };
  const picture = { width: 800, height: 1000 };

  it("turns the screen's pointer and brush into the picture's own pixels", () => {
    expect(toPicturePoint(150, 200, box, picture)).toEqual({ x: 200, y: 400 });
    // Outside the picture: on its edge.
    expect(toPicturePoint(0, 1000, box, picture)).toEqual({ x: 0, y: 1000 });
    // A 20 pt brush on a quarter-size picture is 80 px wide: radius 40.
    expect(brushRadius(20, box, picture)).toBe(40);
  });

  it("is made at the picture's size: brush paints, the eraser takes back, in order", () => {
    const mask = rasterizeMask(
      [
        {
          erase: false,
          radius: 2,
          points: [
            { x: 2, y: 5 },
            { x: 17, y: 5 },
          ],
        },
        { erase: true, radius: 2, points: [{ x: 10, y: 5 }] },
      ],
      20,
      10,
    );
    expect(mask).toHaveLength(200);
    const at = (x: number, y: number) => mask[y * 20 + x];
    expect(at(3, 5)).toBe(1);
    expect(at(16, 5)).toBe(1);
    expect(at(10, 5)).toBe(0);
    expect(at(3, 0)).toBe(0);
    expect(at(19, 9)).toBe(0);
    expect(maskIsEmpty(mask)).toBe(false);
    expect(maskCoverage(mask)).toBeGreaterThan(0);
    expect(maskIsEmpty(rasterizeMask([], 20, 10))).toBe(true);
    // A single click is a dot of the brush's size.
    const dot = rasterizeMask([{ erase: false, radius: 3, points: [{ x: 10, y: 10 }] }], 20, 20);
    expect(dot[10 * 20 + 10]).toBe(1);
    expect(dot[10 * 20 + 14]).toBe(0);
  });

  it("becomes white = change on black = keep, opaque", () => {
    const pixels = maskPixels(new Uint8Array([1, 0]));
    expect([...pixels]).toEqual([255, 255, 255, 255, 0, 0, 0, 255]);
  });

  it("skips a point too near the last one", () => {
    const stroke = { erase: false, radius: 8, points: [{ x: 0, y: 0 }] };
    expect(extendStroke(stroke, { x: 1, y: 0 })).toBe(stroke);
    expect(extendStroke(stroke, { x: 5, y: 0 }).points).toHaveLength(2);
  });
});

describe("which picture is corrected, and where the result goes", () => {
  it("plans the result by the request's state", () => {
    // A post's approved picture: approved at once into the same slot (a new version of the post).
    expect(approvalEditPlan(approval())).toEqual({
      kind: "placed",
      contentId: "cnt_1",
      slotId: "hero",
    });
    expect(placementNote({ kind: "placed", contentId: "cnt_1", slotId: "hero" })).toBe(
      "Postun yeni sürümü oluşur; postun onayı yeniden gerekir.",
    );
    // Still waiting: the new one waits instead.
    const pending = approval({
      status: "pending",
      approvedAssetId: null,
      assetIds: ["asset_a", "asset_b"],
    });
    expect(approvalEditPlan(pending)).toEqual({ kind: "pending", supersedesId: "apr_1" });
    expect(approvalEditBase(pending, "asset_b")).toBe("asset_b");
    expect(approvalEditBase(pending, "asset_x")).toBe("asset_a");
    // No slot: kept; a product photo upgrade asks again.
    expect(approvalEditPlan(approval({ contentId: null, slotId: null }))).toEqual({
      kind: "kept",
    });
    expect(approvalEditPlan(approval({ kind: "product_photo_upgrade" }))).toEqual({
      kind: "ask",
      replacesAssetId: "asset_a",
    });
    // Decided otherwise: nothing to correct.
    expect(approvalEditPlan(approval({ status: "rejected" }))).toBeNull();
    expect(approvalEditPlan(approval({ status: "superseded" }))).toBeNull();
    expect(fixChoiceOf(approval({ status: "rejected" }))).toBeNull();
    // The approved picture, never a candidate that was not chosen.
    expect(
      fixChoiceOf(
        approval({ assetIds: ["asset_a", "asset_b"], approvedAssetId: "asset_b" }),
        "asset_a",
      )?.assetId,
    ).toBe("asset_b");
  });

  it("a post's pictures: the latest of each slot, while it can be corrected", () => {
    const choices = postFixChoices([
      approval({ id: "apr_old", createdAt: "2026-12-09T10:00:00.000Z", approvedAssetId: "old" }),
      approval({ id: "apr_new", createdAt: T, approvedAssetId: "new", assetIds: ["new"] }),
      approval({ id: "apr_bg", slotId: "background", approvedAssetId: "bg", assetIds: ["bg"] }),
      approval({ id: "apr_gone", slotId: "side", status: "rejected" }),
      approval({ id: "apr_photo", kind: "product_photo_upgrade" }),
      approval({ id: "apr_none", slotId: null }),
    ]);
    expect(choices.map((c) => [c.approval.id, c.assetId])).toEqual([
      ["apr_new", "new"],
      ["apr_bg", "bg"],
    ]);
  });
});

const job = (over: Partial<Job>): Job => ({
  id: "job_1",
  type: "image.edit",
  status: "queued",
  brandId: "brand_1",
  payload: {},
  createdAt: T,
  updatedAt: T,
  ...over,
});

const DONE = {
  status: "succeeded" as const,
  output: {
    assetId: "asset_fixed",
    width: 800,
    height: 1000,
    mimeType: "image/png",
    model: "gemini-nano-banana-3",
    approvalId: "apr_2",
    approved: true,
  },
};

/** Studio's API as a run uses it: each read of the job answers the next of `states`. */
function fakeStudio(o: { states?: Partial<Job>[]; refuse?: unknown; afterCancel?: Partial<Job> }) {
  const uploads: { filename?: string; source?: string; brandId: string }[] = [];
  const creates: Record<string, unknown>[] = [];
  const deletes: string[] = [];
  const cancels: string[] = [];
  let reads = 0;
  let cancelled = false;
  const states = o.states ?? [];
  const api = {
    assets: {
      upload: async (input: { brandId: string; source?: string; filename?: string }) => {
        uploads.push({ brandId: input.brandId, source: input.source, filename: input.filename });
        return { id: `tmp_${uploads.length}` };
      },
      delete: async (id: string) => {
        deletes.push(id);
      },
    },
    jobs: {
      create: async (input: Record<string, unknown>) => {
        if (o.refuse) throw o.refuse;
        creates.push(input);
        return job({ payload: input.payload as Job["payload"] });
      },
      get: async (id: string) => {
        if (cancelled) return job({ id, status: "cancelled", ...o.afterCancel });
        const state = states[Math.min(reads, states.length - 1)] ?? {};
        reads++;
        return job({ id, ...state });
      },
      cancel: async (id: string) => {
        cancels.push(id);
        cancelled = true;
        return job({ id, status: "cancelled" });
      },
    },
  };
  return { api: api as unknown as ImageJobApi, uploads, creates, deletes, cancels };
}

const REQUEST = {
  brandId: "brand_1",
  approvalId: "apr_1",
  baseAssetId: "asset_a",
  contentId: "cnt_1",
  mask: new Blob([new Uint8Array([1, 2, 3])], { type: "image/png" }),
  prompt: "  etiketi düzelt ",
};

describe("one run", () => {
  it("sends the temporary mask and the request's picture; the result is the worker's", async () => {
    const studio = fakeStudio({
      states: [{ status: "running", progressMessage: "Alan yapay zekâ ile düzeltiliyor" }, DONE],
    });
    const lines: string[] = [];
    const jobs: Job[] = [];
    const run = new AreaFixRun(studio.api, REQUEST, {
      pollMs: 0,
      sleep: async () => {},
      onStatus: (text) => lines.push(text),
      onJob: (j) => jobs.push(j),
    });
    const outcome = await run.start();
    expect(outcome).toMatchObject({
      kind: "done",
      output: { approvalId: "apr_2", approved: true },
    });
    expect(studio.uploads).toEqual([
      { brandId: "brand_1", source: "generated", filename: "gecici-maske.png" },
    ]);
    expect(studio.creates).toEqual([
      {
        type: "image.edit",
        brandId: "brand_1",
        contentId: "cnt_1",
        payload: {
          baseAssetId: "asset_a",
          maskAssetId: "tmp_1",
          maskMode: "white",
          prompt: "etiketi düzelt",
          composite: true,
          approvalId: "apr_1",
          contentId: "cnt_1",
        },
      },
    ]);
    expect(jobs).toHaveLength(1);
    expect(lines).toEqual([
      "Maske gönderiliyor…",
      "Düzeltiliyor…",
      "Sırada bekliyor…",
      "Alan yapay zekâ ile düzeltiliyor",
    ]);
    // The worker deleted the temporary mask; the result is the one file kept.
    expect(studio.deletes).toEqual([]);
  });

  it("a failed job: its Turkish error, the mask gone", async () => {
    const studio = fakeStudio({
      states: [{ status: "failed", error: "Bu görsel artık düzeltilemez." }],
    });
    const run = new AreaFixRun(studio.api, REQUEST, { pollMs: 0, sleep: async () => {} });
    expect(await run.start()).toEqual({
      kind: "failed",
      message: "Bu görsel artık düzeltilemez.",
    });
    expect(studio.deletes).toEqual(["tmp_1"]);
  });

  it("the budget's 409: the API's own sentence, nothing started, the mask gone", async () => {
    const studio = fakeStudio({
      refuse: new ApiError("Bu ayın yapay zekâ bütçesi doldu.", 409, "ai_budget_exhausted"),
    });
    const run = new AreaFixRun(studio.api, REQUEST, { pollMs: 0, sleep: async () => {} });
    expect(await run.start()).toEqual({
      kind: "failed",
      message: "Bu ayın yapay zekâ bütçesi doldu.",
    });
    expect(studio.deletes).toEqual(["tmp_1"]);
  });

  it("cancel: the job stops and the mask goes", async () => {
    const studio = fakeStudio({ states: [{ status: "running" }] });
    let run: AreaFixRun | null = null;
    run = new AreaFixRun(studio.api, REQUEST, {
      pollMs: 0,
      sleep: async () => run?.cancel(),
    });
    expect(await run.start()).toEqual({ kind: "cancelled" });
    expect(studio.cancels).toEqual(["job_1"]);
    expect(studio.deletes).toEqual(["tmp_1"]);
  });

  it("cancel after the job finished: its result stands (already the picture's new version)", async () => {
    const studio = fakeStudio({ states: [{ status: "running" }], afterCancel: DONE });
    let run: AreaFixRun | null = null;
    run = new AreaFixRun(studio.api, REQUEST, {
      pollMs: 0,
      sleep: async () => run?.cancel(),
    });
    expect(await run.start()).toMatchObject({ kind: "done" });
    expect(studio.deletes).toEqual([]);
  });

  it("a wait that runs out cancels the job and says so", async () => {
    const studio = fakeStudio({ states: [{ status: "running" }] });
    const run = new AreaFixRun(studio.api, REQUEST, {
      pollMs: 0,
      timeoutMs: 0,
      sleep: async () => {},
    });
    expect(await run.start()).toEqual({
      kind: "failed",
      message: "İş zamanında bitmedi; Mac'teki işçi çalışıyor mu?",
    });
    expect(studio.cancels).toEqual(["job_1"]);
    expect(studio.deletes).toEqual(["tmp_1"]);
  });

  it("an empty prompt never uploads", async () => {
    const studio = fakeStudio({});
    const run = new AreaFixRun(studio.api, { ...REQUEST, prompt: "  " });
    expect(await run.start()).toMatchObject({ kind: "failed" });
    expect(studio.uploads).toEqual([]);
  });

  it("shows its estimate beside the button (1K below ≈ 1450 px, else 2K)", () => {
    expect(areaFixPrice(1080, 1350)).toMatch(/^≈ 0,0\d\d \$$/);
    const small = Number(
      areaFixPrice(1080, 1350)
        .replace(/[^\d,]/g, "")
        .replace(",", "."),
    );
    const large = Number(
      areaFixPrice(2048, 2560)
        .replace(/[^\d,]/g, "")
        .replace(",", "."),
    );
    expect(large).toBeGreaterThan(small);
  });
});
