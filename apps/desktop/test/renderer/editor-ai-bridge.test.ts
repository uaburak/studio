// Wecra's AI image tools in Studio's post editor (ai-bridge.ts): "Alanı düzelt" / "Katmanlara
// ayır" as `image.edit` / `image.layers` jobs — the request's pictures up as temporary files, the
// job created and followed, its pictures sent as Wecra's events (layers bottom to top), then
// `usage` and `done`; the job's files deleted once read; cancel, failures, the budget's 409,
// the price beside the buttons, the tools Studio doesn't have, no open post.
import { ApiError, type Job } from "@studio/contract";
import { afterEach, describe, expect, it } from "vitest";
import {
  EDITOR_AI_NO_POST,
  EDITOR_AI_SETTINGS,
  EDITOR_AI_TEXT_UNSUPPORTED,
  EDITOR_AI_TIMEOUT,
  EDITOR_AI_UNSUPPORTED,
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
  it("prices the two tools in Turkish beside their buttons; nothing for the rest", async () => {
    const { bridge } = bridgeFor();
    expect(await bridge.priceLabel("edit-area")).toBe("≈ 0,045 $");
    expect(await bridge.priceLabel("split-layers")).toBe("≈ 0,14 $");
    expect(await bridge.priceLabel("make-image")).toBeNull();
    expect(editorAiPriceLabel("expand-image")).toBeNull();
    expect(editorAiPrice(0.0443)).toBe("≈ 0,044 $");
    expect(editorAiPrice(1.2)).toBe("≈ 1,20 $");
  });

  it("answers Wecra's other tools 'not in Studio yet', in Turkish, without uploading", async () => {
    const studio = fakeStudio();
    const { bridge, of } = bridgeFor();
    bridge.setContext({ api: studio.api, brandId: "brand_1" });
    for (const action of ["make-image", "edit-image", "expand-image", "erase-object"]) {
      await bridge.image({ runId: action, action, prompt: "x", image: PICTURE } as never);
      expect(of(action)).toEqual([
        { type: "error", code: "unsupported", message: EDITOR_AI_UNSUPPORTED },
        { type: "done" },
      ]);
    }
    expect(EDITOR_AI_UNSUPPORTED).toBe("Bu araç Studio'da henüz yok.");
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
