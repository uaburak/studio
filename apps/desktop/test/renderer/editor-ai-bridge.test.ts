// Wecra's AI image tools in Studio's post editor (ai-bridge.ts): "Alanı düzelt" / "Katmanlara
// ayır" as `image.edit` / `image.layers` jobs — the request's pictures up as temporary files, the
// job created and followed, its pictures sent as Wecra's events (layers bottom to top), then
// `usage` and `done`; the job's files deleted once read; cancel, failures, the budget's 409,
// the price beside the buttons, the tools Studio doesn't have, no open post; "Nesne seçimi"
// (`segmentObjects`) as a free `image.segment` job whose masks go to Wecra as they are.
import { ApiError, type Job } from "@studio/contract";
import { afterEach, describe, expect, it } from "vitest";
import {
  EDITOR_AI_NO_POST,
  EDITOR_AI_SETTINGS,
  EDITOR_AI_TEXT_UNSUPPORTED,
  EDITOR_AI_TIMEOUT,
  EDITOR_AI_UNSUPPORTED,
  EDITOR_SEGMENT_FAILED,
  EditorAiBridge,
  type EditorAiContext,
  editorAiPrice,
  editorAiPriceLabel,
  installEditorAiBridge,
  setEditorAiContext,
  uninstallEditorAiBridge,
} from "../../src/renderer/features/post-editor/wecra/ai-bridge.ts";

type AiEvent = { type: string; [k: string]: unknown };

const b64 = (bytes: number[]) => btoa(String.fromCharCode(...bytes));
const PICTURE = b64([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
const MASK = b64([0x89, 0x50, 0x4e, 0x47, 9, 9]);

const job = (over: Partial<Job>): Job => ({
  id: "job_1",
  type: "image.edit",
  status: "queued",
  brandId: "brand_1",
  payload: {},
  createdAt: "2026-12-10T10:00:00.000Z",
  updatedAt: "2026-12-10T10:00:00.000Z",
  ...over,
});

/**
 * Studio's API as the bridge uses it: uploads (ids `tmp_N`), the job (its states in `states`,
 * one per read after creation), deletes and cancels recorded; `create` may refuse.
 */
function fakeStudio(o: { states?: Partial<Job>[]; refuse?: unknown } = {}) {
  const uploads: {
    filename?: string;
    source?: string;
    kind?: string;
    brandId: string;
    size: number;
  }[] = [];
  const creates: Record<string, unknown>[] = [];
  const deletes: string[] = [];
  const cancels: string[] = [];
  let reads = 0;
  const states = o.states ?? [];
  const api = {
    assets: {
      upload: async (input: {
        brandId: string;
        kind?: string;
        source?: string;
        filename?: string;
        file: Blob;
      }) => {
        uploads.push({
          brandId: input.brandId,
          kind: input.kind,
          source: input.source,
          filename: input.filename,
          size: input.file.size,
        });
        return { id: `tmp_${uploads.length}` };
      },
      delete: async (id: string) => {
        deletes.push(id);
      },
      contentUrl: (id: string) => `http://studio/api/assets/${id}/content`,
    },
    jobs: {
      create: async (input: Record<string, unknown>) => {
        if (o.refuse) throw o.refuse;
        creates.push(input);
        return job({ type: input.type as Job["type"], payload: input.payload as Job["payload"] });
      },
      get: async (id: string) => {
        const state = states[Math.min(reads, states.length - 1)] ?? {};
        reads++;
        return job({ id, ...state });
      },
      cancel: async (id: string) => {
        cancels.push(id);
        return job({ id, status: "cancelled" });
      },
    },
  };
  return { api: api as unknown as EditorAiContext["api"], uploads, creates, deletes, cancels };
}

/** The bridge with instant polls; each file's bytes are its id's characters. */
function bridgeFor(o: { timeoutMs?: number } = {}) {
  const fetched: string[] = [];
  const bridge = new EditorAiBridge({
    pollMs: 0,
    sleep: async () => {},
    fetchBytes: async (_api, id) => {
      fetched.push(id);
      return new TextEncoder().encode(id);
    },
    ...(o.timeoutMs !== undefined
      ? { timeoutMs: { "edit-area": o.timeoutMs, "split-layers": o.timeoutMs } }
      : {}),
  });
  const events: { runId: string; event: AiEvent }[] = [];
  bridge.onEvent((m) => events.push(m as { runId: string; event: AiEvent }));
  const of = (runId: string) => events.filter((e) => e.runId === runId).map((e) => e.event);
  return { bridge, events, of, fetched };
}

const editRequest = (over: Record<string, unknown> = {}) =>
  ({
    runId: "run_edit",
    action: "edit-area",
    prompt: "  tabağa kırmızı elma koy ",
    image: PICTURE,
    mask: MASK,
    size: { width: 280, height: 160 },
    ...over,
  }) as never;

afterEach(() => uninstallEditorAiBridge());

describe("Alanı düzelt (edit-area → image.edit)", () => {
  it("uploads the picture and mask as temporary files, runs the job, sends the picture, usage and done", async () => {
    const studio = fakeStudio({
      states: [
        { status: "queued" },
        { status: "running", progressMessage: "Alan yapay zekâ ile düzeltiliyor" },
        {
          status: "succeeded",
          output: {
            assetId: "asset_out",
            width: 280,
            height: 160,
            mimeType: "image/png",
            model: "gemini-nano-banana-3",
          },
        },
      ],
    });
    const { bridge, of, fetched } = bridgeFor();
    bridge.setContext({ api: studio.api, brandId: "brand_1", contentId: "cnt_7" });

    await bridge.image(editRequest());

    // The picture and the mask: temporary files of the brand (never in Medya).
    expect(studio.uploads).toEqual([
      {
        brandId: "brand_1",
        kind: "image",
        source: "generated",
        filename: "gecici-gorsel.png",
        size: 7,
      },
      {
        brandId: "brand_1",
        kind: "image",
        source: "generated",
        filename: "gecici-maske.png",
        size: 6,
      },
    ]);
    expect(studio.creates).toEqual([
      {
        type: "image.edit",
        brandId: "brand_1",
        contentId: "cnt_7",
        payload: {
          mode: "area",
          baseAssetId: "tmp_1",
          maskAssetId: "tmp_2",
          maskMode: "alpha",
          prompt: "tabağa kırmızı elma koy",
          temporary: true,
          contentId: "cnt_7",
        },
      },
    ]);
    expect(fetched).toEqual(["asset_out"]);
    expect(of("run_edit")).toEqual([
      { type: "status", text: "Görsel gönderiliyor…" },
      { type: "status", text: "Sırada bekliyor…" },
      { type: "status", text: "Alan yapay zekâ ile düzeltiliyor" },
      { type: "status", text: "Sonuç alınıyor…" },
      {
        type: "image",
        data: btoa("asset_out"),
        mime: "image/png",
        width: 280,
        height: 160,
      },
      {
        type: "usage",
        usage: {
          input: 0,
          output: 0,
          images: 1,
          credits: 0,
          providerId: "gemini-images",
          model: "gemini-nano-banana-3",
        },
      },
      { type: "done" },
    ]);
    // The job's picture goes once read (the post's document keeps it); the inputs are the job's.
    expect(studio.deletes).toEqual(["asset_out"]);
    expect(studio.cancels).toEqual([]);
  });

  it("asks for words and an area before anything is uploaded", async () => {
    const studio = fakeStudio();
    const { bridge, of } = bridgeFor();
    bridge.setContext({ api: studio.api, brandId: "brand_1" });
    await bridge.image(editRequest({ runId: "a", prompt: "   " }));
    await bridge.image(editRequest({ runId: "b", mask: undefined }));
    expect(of("a")).toEqual([
      { type: "error", code: "unsupported", message: "Alanda neyin değişeceğini yazın." },
      { type: "done" },
    ]);
    expect(of("b")[0]).toMatchObject({ type: "error", message: "Görselde bir alan seçin." });
    expect(studio.uploads).toEqual([]);
  });
});

describe("Wecra's other tools → image.edit modes", () => {
  const done = (width = 280, height = 160): Partial<Job>[] => [
    {
      status: "succeeded",
      output: {
        assetId: "asset_out",
        width,
        height,
        mimeType: "image/png",
        model: "gemini-nano-banana-3",
      },
    },
  ];
  async function runOne(request: Record<string, unknown>) {
    const studio = fakeStudio({ states: done() });
    const { bridge, of } = bridgeFor();
    bridge.setContext({ api: studio.api, brandId: "brand_1" });
    await bridge.image({ runId: "r", ...request } as never);
    return { studio, events: of("r") };
  }

  it("remove-background and isolate-object: the picture alone, mode remove-background", async () => {
    for (const action of ["remove-background", "isolate-object"]) {
      const { studio, events } = await runOne({
        action,
        image: PICTURE,
        size: { width: 280, height: 160 },
      });
      expect(studio.creates[0]?.payload).toEqual({
        mode: "remove-background",
        baseAssetId: "tmp_1",
        temporary: true,
      });
      expect(studio.uploads.map((u) => u.filename)).toEqual(["gecici-gorsel.png"]);
      expect(events.at(-1)).toEqual({ type: "done" });
      expect(events.some((e) => e.type === "image")).toBe(true);
      // The job's picture goes once read
      expect(studio.deletes).toEqual(["asset_out"]);
    }
  });

  it("boost-resolution: upscale, 4K only when Wecra's planned size is over 2048", async () => {
    const small = await runOne({
      action: "boost-resolution",
      image: PICTURE,
      size: { width: 560, height: 320 },
    });
    expect(small.studio.creates[0]?.payload).toEqual({
      mode: "upscale",
      baseAssetId: "tmp_1",
      temporary: true,
    });
    const big = await runOne({
      action: "boost-resolution",
      image: PICTURE,
      size: { width: 4096, height: 2048 },
    });
    expect(big.studio.creates[0]?.payload).toMatchObject({ mode: "upscale", imageSize: "4K" });
  });

  it("erase-object and expand-image: picture + mask (alpha), no prompt unless given", async () => {
    const erase = await runOne({
      action: "erase-object",
      image: PICTURE,
      mask: MASK,
      size: { width: 280, height: 160 },
    });
    expect(erase.studio.creates[0]?.payload).toEqual({
      mode: "erase",
      baseAssetId: "tmp_1",
      maskAssetId: "tmp_2",
      maskMode: "alpha",
      temporary: true,
    });
    const expand = await runOne({
      action: "expand-image",
      image: PICTURE,
      mask: MASK,
      prompt: " deniz ",
      size: { width: 400, height: 160 },
    });
    expect(expand.studio.creates[0]?.payload).toMatchObject({
      mode: "expand",
      maskAssetId: "tmp_2",
      prompt: "deniz",
    });
    const harmonize = await runOne({
      action: "harmonize-image",
      image: PICTURE,
      mask: MASK,
      size: { width: 280, height: 160 },
    });
    expect(harmonize.studio.creates[0]?.payload).toEqual({
      mode: "harmonize",
      baseAssetId: "tmp_1",
      maskAssetId: "tmp_2",
      maskMode: "alpha",
      temporary: true,
    });
    const noMask = await runOne({ action: "erase-object", image: PICTURE });
    expect(noMask.events[0]).toMatchObject({ type: "error", message: "Görselde bir alan seçin." });
    expect(noMask.studio.uploads).toEqual([]);
  });

  it("edit-image and make-image: the words and the reference; make has no picture, the nearest aspect and its size", async () => {
    const edit = await runOne({
      action: "edit-image",
      image: PICTURE,
      prompt: "kış yap",
      reference: MASK,
    });
    expect(edit.studio.creates[0]?.payload).toEqual({
      mode: "edit",
      baseAssetId: "tmp_1",
      prompt: "kış yap",
      referenceAssetIds: ["tmp_2"],
      temporary: true,
    });
    expect(edit.studio.uploads.map((u) => u.filename)).toEqual([
      "gecici-gorsel.png",
      "gecici-referans-1.png",
    ]);
    const make = await runOne({
      action: "make-image",
      prompt: "sisli tarla",
      size: { width: 1920, height: 1080 },
    });
    expect(make.studio.creates[0]?.payload).toEqual({
      mode: "generate",
      prompt: "sisli tarla",
      aspectRatio: "16:9",
      imageSize: "2K",
      temporary: true,
    });
    expect(make.studio.uploads).toEqual([]);
    const asked = await runOne({
      action: "make-image",
      prompt: "x",
      size: { width: 1024, height: 1024 },
      aspectRatio: "4:5",
    });
    expect(asked.studio.creates[0]?.payload).toMatchObject({ aspectRatio: "4:5", imageSize: "1K" });
    const empty = await runOne({ action: "make-image", prompt: "  " });
    expect(empty.events[0]).toMatchObject({ type: "error", message: "Ne istediğinizi yazın." });
  });

  it("a failed mode says its own Turkish reason", async () => {
    const studio = fakeStudio({ states: [{ status: "failed", error: "" }] });
    const { bridge, of } = bridgeFor();
    bridge.setContext({ api: studio.api, brandId: "brand_1" });
    await bridge.image({ runId: "f", action: "remove-background", image: PICTURE } as never);
    expect(of("f")).toContainEqual({
      type: "error",
      code: "no-provider",
      message: "Arka plan kaldırılamadı.",
    });
  });
});

describe("Katmanlara ayır (split-layers → image.layers)", () => {
  it("sends the layers bottom to top, whatever their order in the answer, and deletes them all", async () => {
    const layer = (index: number) => ({
      assetId: `layer_${index}`,
      index,
      width: 280,
      height: 160,
      mimeType: "image/png",
    });
    const studio = fakeStudio({
      states: [
        {
          type: "image.layers",
          status: "succeeded",
          output: {
            layers: [layer(2), layer(0), layer(1)],
            model: "gemini-nano-banana-3",
            sourceAssetId: "tmp_1",
            sourceWidth: 280,
            sourceHeight: 160,
          },
        },
      ],
    });
    const { bridge, of } = bridgeFor();
    bridge.setContext({ api: studio.api, brandId: "brand_1", contentId: null });

    await bridge.image({
      runId: "run_split",
      action: "split-layers",
      image: PICTURE,
      size: { width: 280, height: 160 },
    } as never);

    expect(studio.uploads.map((u) => u.filename)).toEqual(["gecici-gorsel.png"]);
    expect(studio.creates).toEqual([
      {
        type: "image.layers",
        brandId: "brand_1",
        payload: { sourceAssetId: "tmp_1", temporary: true },
      },
    ]);
    const events = of("run_split");
    expect(events.filter((e) => e.type === "image").map((e) => atob(String(e.data)))).toEqual([
      "layer_0",
      "layer_1",
      "layer_2",
    ]);
    expect(events.at(-2)).toMatchObject({ type: "usage", usage: { images: 3 } });
    expect(events.at(-1)).toEqual({ type: "done" });
    expect(studio.deletes).toEqual(["layer_0", "layer_1", "layer_2"]);
  });
});

describe("a run that does not end well", () => {
  it("cancel: the job is cancelled, done {cancelled} at once, the uploaded files go", async () => {
    const studio = fakeStudio({ states: [{ status: "running", progressMessage: "Çalışıyor" }] });
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const bridge = new EditorAiBridge({ pollMs: 0, sleep: () => gate });
    const events: AiEvent[] = [];
    bridge.onEvent((m) => events.push(m.event as AiEvent));
    bridge.setContext({ api: studio.api, brandId: "brand_1" });

    const run = bridge.image(editRequest());
    await expect.poll(() => studio.creates.length).toBe(1);
    await bridge.cancel("run_edit");
    expect(events.at(-1)).toEqual({ type: "done", cancelled: true });
    release();
    await run;
    expect(studio.cancels).toEqual(["job_1"]);
    expect([...studio.deletes].sort()).toEqual(["tmp_1", "tmp_2"]);
    // One end only.
    expect(events.filter((e) => e.type === "done")).toHaveLength(1);
    expect(events.some((e) => e.type === "image" || e.type === "error")).toBe(false);
  });

  it("a failed job: its Turkish reason, the files gone", async () => {
    const studio = fakeStudio({
      states: [{ status: "failed", error: "Gemini bu düzenlemeyi yapmadı (içerik kuralları)." }],
    });
    const { bridge, of } = bridgeFor();
    bridge.setContext({ api: studio.api, brandId: "brand_1" });
    await bridge.image(editRequest());
    expect(of("run_edit").slice(-2)).toEqual([
      {
        type: "error",
        code: "no-provider",
        message: "Gemini bu düzenlemeyi yapmadı (içerik kuralları).",
      },
      { type: "done" },
    ]);
    expect(studio.deletes).toEqual(["tmp_1", "tmp_2"]);
  });

  it("the budget's 409: said plainly, no job, the uploaded files gone", async () => {
    const message =
      "Bu markanın aylık yapay zekâ harcama tavanı doldu (5,00 $ / 5,00 $); yeni ücretli iş başlatılmadı.";
    const studio = fakeStudio({ refuse: new ApiError(message, 409, "brand_budget_exhausted") });
    const { bridge, of } = bridgeFor();
    bridge.setContext({ api: studio.api, brandId: "brand_1" });
    await bridge.image(editRequest());
    expect(of("run_edit").slice(-2)).toEqual([
      { type: "error", code: "no-provider", message },
      { type: "done" },
    ]);
    expect(studio.creates).toEqual([]);
    expect(studio.deletes).toEqual(["tmp_1", "tmp_2"]);

    const overall = fakeStudio({ refuse: new ApiError("", 409, "ai_budget_exhausted") });
    bridge.setContext({ api: overall.api, brandId: "brand_1" });
    await bridge.image(editRequest({ runId: "again" }));
    expect(of("again").at(-2)).toMatchObject({ message: expect.stringContaining("bütçesi doldu") });
  });

  it("Studio unreachable or the wait running out: a Turkish sentence, the job cancelled", async () => {
    const down = fakeStudio({ refuse: new ApiError("fetch failed", undefined) });
    const { bridge, of } = bridgeFor({ timeoutMs: 0 });
    bridge.setContext({ api: down.api, brandId: "brand_1" });
    await bridge.image(editRequest({ runId: "down" }));
    expect(of("down").at(-2)).toEqual({
      type: "error",
      code: "no-provider",
      message: "Alan düzeltilemedi. Studio'ya ulaşılamadı; birazdan yeniden deneyin.",
    });

    const slow = fakeStudio({ states: [{ status: "queued" }] });
    bridge.setContext({ api: slow.api, brandId: "brand_1" });
    await bridge.image(editRequest({ runId: "slow" }));
    expect(of("slow").at(-2)).toEqual({
      type: "error",
      code: "no-provider",
      message: EDITOR_AI_TIMEOUT,
    });
    expect(slow.cancels).toEqual(["job_1"]);
    expect(slow.deletes).toEqual(["tmp_1", "tmp_2"]);
  });
});

describe("what the bridge says without running", () => {
  it("prices every tool in Turkish beside its button", async () => {
    const { bridge } = bridgeFor();
    expect(await bridge.priceLabel("edit-area")).toBe("≈ 0,045 $");
    expect(await bridge.priceLabel("erase-object")).toBe("≈ 0,045 $");
    expect(await bridge.priceLabel("expand-image")).toBe("≈ 0,045 $");
    expect(await bridge.priceLabel("harmonize-image")).toBe("≈ 0,045 $");
    expect(await bridge.priceLabel("remove-background")).toBe("≈ 0,044 $");
    expect(await bridge.priceLabel("edit-image")).toBe("≈ 0,044 $");
    expect(await bridge.priceLabel("make-image")).toBe("≈ 0,042 $");
    expect(await bridge.priceLabel("boost-resolution")).toBe("≈ 0,052 $");
    // Ayır: the cut-out and the background's erase
    expect(await bridge.priceLabel("isolate-object")).toBe("≈ 0,089 $");
    expect(await bridge.priceLabel("split-layers")).toBe("≈ 0,14 $");
    expect(editorAiPriceLabel("vectorize" as never)).toBeNull();
    expect(editorAiPrice(0.0443)).toBe("≈ 0,044 $");
    expect(editorAiPrice(1.2)).toBe("≈ 1,20 $");
  });

  it("says it runs every image tool (Wecra skips its local models); an unknown one stays unsupported", async () => {
    const { bridge, of } = bridgeFor();
    for (const action of [
      "remove-background",
      "boost-resolution",
      "isolate-object",
      "erase-object",
      "edit-area",
      "split-layers",
      "make-image",
      "edit-image",
      "expand-image",
      "harmonize-image",
    ]) {
      expect(await bridge.supportsImage(action as never)).toBe(true);
    }
    expect(await bridge.supportsImage("vectorize" as never)).toBe(false);
    const studio = fakeStudio();
    bridge.setContext({ api: studio.api, brandId: "brand_1" });
    await bridge.image({ runId: "v", action: "vectorize", image: PICTURE } as never);
    expect(of("v")).toEqual([
      { type: "error", code: "unsupported", message: EDITOR_AI_UNSUPPORTED },
      { type: "done" },
    ]);
    expect(studio.uploads).toEqual([]);
  });

  it("without an open post: a readable error", async () => {
    const { bridge, of } = bridgeFor();
    await bridge.image(editRequest());
    expect(of("run_edit")).toEqual([
      { type: "error", code: "unsupported", message: EDITOR_AI_NO_POST },
      { type: "done" },
    ]);
  });

  it("is the window's __designerAi; the post's context comes and goes with its editor", async () => {
    const bridge = installEditorAiBridge();
    expect((globalThis as { __designerAi?: unknown }).__designerAi).toBe(bridge);
    expect(installEditorAiBridge()).toBe(bridge);
    const studio = fakeStudio();
    const clear = setEditorAiContext({ api: studio.api, brandId: "brand_1", contentId: "c1" });
    expect(bridge.getContext()).toMatchObject({ brandId: "brand_1", contentId: "c1" });
    // A later editor's context is not cleared by the earlier one's cleanup.
    const clearNext = setEditorAiContext({ api: studio.api, brandId: "brand_2" });
    clear();
    expect(bridge.getContext()?.brandId).toBe("brand_2");
    clearNext();
    expect(bridge.getContext()).toBeNull();
  });

  it("answers settings, models, routes and text runs harmlessly", async () => {
    const { bridge, of } = bridgeFor();
    expect(await bridge.settings()).toEqual(EDITOR_AI_SETTINGS);
    expect(EDITOR_AI_SETTINGS).toMatchObject({ enabled: true, stopAtLimit: false });
    expect(await bridge.setSettings()).toEqual(EDITOR_AI_SETTINGS);
    expect(await bridge.imageRoutes()).toEqual([]);
    expect(await bridge.models()).toEqual({ info: [], state: [] });
    expect(await bridge.modelDownload("lama")).toMatchObject({ id: "lama", state: "error" });
    expect(await bridge.modelRemove("lama")).toMatchObject({ id: "lama", state: "absent" });
    const off = bridge.onModelState(() => {});
    off();
    await bridge.run({ runId: "text", action: "rename-layers", system: "", prompt: "" } as never);
    expect(of("text")).toEqual([
      { type: "error", code: "unsupported", message: EDITOR_AI_TEXT_UNSUPPORTED },
      { type: "done" },
    ]);
    // A cancel of an unknown run does nothing.
    await bridge.cancel("nope");
  });
});

describe("Nesne seçimi (segmentObjects → image.segment)", () => {
  const output = {
    sourceAssetId: "tmp_1",
    sourceWidth: 280,
    sourceHeight: 160,
    width: 280,
    height: 160,
    objects: [
      { mask: MASK, box: { x: 0.1, y: 0.2, width: 0.3, height: 0.4 }, area: 0.12 },
      { mask: PICTURE, box: { x: 0.5, y: 0.5, width: 0.2, height: 0.2 }, area: 0.04 },
    ],
  };
  const request = { image: PICTURE, size: { width: 280, height: 160 } };

  it("uploads the picture as a temporary file, runs the free job and hands Wecra each mask", async () => {
    const studio = fakeStudio({
      states: [{ status: "running" }, { status: "succeeded", type: "image.segment", output }],
    });
    const { bridge } = bridgeFor();
    bridge.setContext({ api: studio.api, brandId: "brand_1", contentId: "c1" });
    const answer = await bridge.segmentObjects(request);
    expect(studio.uploads).toHaveLength(1);
    expect(studio.uploads[0]?.filename).toContain("nesne-secimi");
    expect(studio.creates).toEqual([
      {
        type: "image.segment",
        brandId: "brand_1",
        contentId: "c1",
        payload: { sourceAssetId: "tmp_1", temporary: true, contentId: "c1" },
      },
    ]);
    expect(answer).toEqual({
      objects: [
        { mask: MASK, box: { x: 0.1, y: 0.2, width: 0.3, height: 0.4 } },
        { mask: PICTURE, box: { x: 0.5, y: 0.5, width: 0.2, height: 0.2 } },
      ],
    });
    // The job deletes its own input: nothing left for the bridge.
    expect(studio.deletes).toEqual([]);
  });

  it("no open post refuses; a failed job rejects in Turkish and its input goes", async () => {
    const failed = fakeStudio({ states: [{ status: "failed" }] });
    const { bridge } = bridgeFor();
    await expect(bridge.segmentObjects(request)).rejects.toThrow(EDITOR_AI_NO_POST);
    bridge.setContext({ api: failed.api, brandId: "brand_1" });
    await expect(bridge.segmentObjects(request)).rejects.toThrow(EDITOR_SEGMENT_FAILED);
    expect(failed.deletes).toEqual(["tmp_1"]);
  });

  it("a wait that runs out cancels the job", async () => {
    const studio = fakeStudio({ states: [{ status: "running" }] });
    const bridge = new EditorAiBridge({ pollMs: 0, sleep: async () => {}, segmentTimeoutMs: -1 });
    bridge.setContext({ api: studio.api, brandId: "brand_1" });
    await expect(bridge.segmentObjects(request)).rejects.toThrow(EDITOR_AI_TIMEOUT);
    expect(studio.cancels).toEqual(["job_1"]);
    expect(studio.deletes).toEqual(["tmp_1"]);
  });
});
