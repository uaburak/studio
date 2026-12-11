import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  ApiError,
  type ApprovalRequest,
  type Asset,
  ImageEditOutput,
  ImageEditPayload,
  type ImageEditPayloadInput,
  type Job,
} from "@studio/contract";
import sharp from "sharp";
import { describe, expect, it } from "vitest";
import { loadAgentSettings } from "../src/agent.ts";
import { ClaudeGate } from "../src/claude/gate.ts";
import {
  compositeFeather,
  createImageEditHandler,
  EDIT_2K_FROM_EDGE,
  EXPAND_FILL,
  editFileName,
  editImageSize,
  type ImageEditDeps,
  imageEditPrompt,
  imageErasePrompt,
  imageExpandPrompt,
  imageHarmonizePrompt,
  imageWholeEditPrompt,
  REMOVE_BACKGROUND_PROMPT,
  readEditMask,
  upscaleImageSize,
} from "../src/image/edit.ts";
import { featherInside } from "../src/image/label-repair.ts";
import { silentLogger } from "../src/log.ts";
import type { JobContext } from "../src/registry.ts";
import { createFakeApi, type FakeApiState, fakeBrand, NOW } from "./fake-api.ts";

/*
 * `image.edit` ("Alanı düzelt"): the picture and its mask go to Gemini once (BASE_IMAGE + MASK +
 * references + the owner's words, PNG asked), the answer comes back at the picture's size as one
 * asset; `composite` keeps every pixel outside the mask the picture's own; the editor's temporary
 * inputs go when the job ends; a retry never pays twice.
 */

const KEY = "secret-edit-key";
const BASE_ID = "asset_base";
const MASK_ID = "asset_mask";
const REF_ID = "asset_ref";

const toBytes = (buf: Buffer) => new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);

async function solid(width: number, height: number, color: string, alpha = 1) {
  return toBytes(
    await sharp({
      create: { width, height, channels: 4, background: { ...hex(color), alpha } },
    })
      .png()
      .toBuffer(),
  );
}

function hex(color: string) {
  const n = Number.parseInt(color.slice(1), 16);
  return { r: (n >> 16) & 255, g: (n >> 8) & 255, b: n & 255 };
}

/** An RGBA picture: `inside(x, y)` pixels get `a`, the rest `b` (each [r, g, b, alpha]). */
async function drawn(
  width: number,
  height: number,
  inside: (x: number, y: number) => boolean,
  a: [number, number, number, number],
  b: [number, number, number, number],
) {
  const raw = Buffer.alloc(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      raw.set(inside(x, y) ? a : b, (y * width + x) * 4);
    }
  }
  return toBytes(
    await sharp(raw, { raw: { width, height, channels: 4 } })
      .png()
      .toBuffer(),
  );
}

async function rgbaOf(bytes: Uint8Array) {
  const { data, info } = await sharp(bytes)
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  return { data, width: info.width, height: info.height };
}

function ctxFor(payload: ImageEditPayloadInput, jobId = "job_edit_1") {
  const job: Job = {
    id: jobId,
    type: "image.edit",
    status: "running",
    brandId: "brand_1",
    payload: payload as Record<string, unknown>,
    createdAt: NOW,
    updatedAt: NOW,
  };
  const progress: string[] = [];
  const ctx: JobContext = {
    jobId,
    job,
    attempt: 1,
    workerId: "mac",
    signal: new AbortController().signal,
    progress: (_value, message) => {
      if (message) progress.push(message);
    },
    log: () => {},
  };
  return { ctx, progress };
}

function record(id: string, overrides: Partial<Asset> = {}): Asset {
  return {
    id,
    brandId: "brand_1",
    kind: "image",
    source: "upload",
    objectKey: `brands/brand_1/${id}`,
    mimeType: "image/png",
    bytes: 100,
    sha256: "0".repeat(64),
    width: 40,
    height: 50,
    durationMs: null,
    originalFilename: "Tarla sahnesi.png",
    createdAt: NOW,
    ...overrides,
  };
}

function seed(state: FakeApiState, id: string, bytes: Uint8Array, overrides: Partial<Asset> = {}) {
  state.assets.set(id, { bytes, contentType: overrides.mimeType ?? "image/png" });
  state.assetRecords.push(record(id, overrides));
}

/** The post editor's mask: opaque, the area to change transparent (a box in the middle). */
const inBox = (w: number, h: number) => (x: number, y: number) =>
  x >= w / 4 && x < (3 * w) / 4 && y >= h / 4 && y < (3 * h) / 4;
const alphaMask = (w: number, h: number) =>
  drawn(w, h, inBox(w, h), [0, 0, 0, 0], [255, 255, 255, 255]);

/** Gemini answering one picture. */
function geminiAnswer(answer: Uint8Array | null, extra: Record<string, unknown> = {}) {
  const seen: Record<string, unknown>[] = [];
  const fetchFn: typeof fetch = async (_input, init) => {
    seen.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
    if (seen.length > 1) throw new Error("Gemini called twice");
    return new Response(
      JSON.stringify({
        candidates: [
          answer
            ? {
                content: {
                  parts: [
                    {
                      inlineData: {
                        mimeType: "image/png",
                        data: Buffer.from(answer).toString("base64"),
                      },
                    },
                  ],
                },
              }
            : { finishReason: "IMAGE_SAFETY", content: { parts: [] } },
        ],
        modelVersion: "gemini-nano-banana-3",
        usageMetadata: { promptTokenCount: 2275, candidatesTokenCount: 1120 },
        ...extra,
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  };
  return { seen, fetchFn };
}

function makeDeps(
  api: ImageEditDeps["api"],
  imageFetch: typeof fetch,
  env: Record<string, string> = { GEMINI_API_KEY: KEY },
): ImageEditDeps {
  return {
    api,
    gate: new ClaudeGate({
      runner: async () => {
        throw new Error("unused");
      },
    }),
    settings: loadAgentSettings(env),
    logger: silentLogger,
    health: () => ({ state: "ok", message: "ok", checkedAt: NOW }),
    stateDir: mkdtempSync(path.join(tmpdir(), "worker-edit-")),
    imageFetch,
  };
}

const resultDir = (deps: ImageEditDeps, jobId = "job_edit_1") =>
  path.join(deps.stateDir, "image-results", jobId);

interface SentBody {
  contents: { role: string; parts: Record<string, unknown>[] }[];
  generationConfig: unknown;
}

function inlineBytes(part: Record<string, unknown> | undefined): Uint8Array {
  const data = (part?.inlineData as { data?: string } | undefined)?.data ?? "";
  return new Uint8Array(Buffer.from(data, "base64"));
}

describe("image.edit: an area of the picture redrawn, one asset back", () => {
  it("sends the picture, its mask as Gemini's (white = change) and the words; stores the answer at the picture's size", async () => {
    const { api, state } = createFakeApi({ brands: [fakeBrand()] });
    seed(state, BASE_ID, await solid(40, 50, "#5a7d3a"));
    // The editor's mask at half the picture's size: transparent = change.
    seed(state, MASK_ID, await alphaMask(20, 25), { originalFilename: "maske.png" });
    // The model answers another size (as it rounds its own way).
    const gemini = geminiAnswer(await solid(80, 100, "#c0392b"));
    const deps = makeDeps(api, gemini.fetchFn);
    const payload = ImageEditPayload.parse({
      baseAssetId: BASE_ID,
      maskAssetId: MASK_ID,
      maskMode: "alpha",
      prompt: "  tabağa kırmızı elma koy ",
      contentId: "cnt_1",
    });
    const { ctx, progress } = ctxFor(payload);

    const out = ImageEditOutput.parse(await createImageEditHandler(deps).run(payload, ctx));

    expect(gemini.seen).toHaveLength(1);
    const body = gemini.seen[0] as unknown as SentBody;
    const parts = body.contents[0]?.parts ?? [];
    expect(parts).toHaveLength(3);
    expect(parts[0]).toEqual({
      inlineData: {
        mimeType: "image/png",
        data: Buffer.from(state.assets.get(BASE_ID)?.bytes ?? []).toString("base64"),
      },
      imageMetadata: { referenceType: "BASE_IMAGE" },
    });
    expect(parts[1]?.imageMetadata).toEqual({ referenceType: "MASK" });
    expect(parts[1]?.inlineData).toMatchObject({ mimeType: "image/png" });
    expect(parts[2]).toEqual({ text: imageEditPrompt("tabağa kırmızı elma koy") });
    expect(String(parts[2]?.text)).toContain("In the white area: tabağa kırmızı elma koy");
    // One picture at 1K (the base is small), PNG asked, no aspect ratio of its own.
    expect(body.generationConfig).toEqual({
      responseModalities: ["IMAGE"],
      imageConfig: { imageSize: "1K" },
      responseFormat: { image: { mimeType: "IMAGE_PNG" } },
    });

    // The mask as sent: the picture's size, white where the editor's was transparent.
    const mask = await sharp(inlineBytes(parts[1])).raw().toBuffer({ resolveWithObject: true });
    expect([mask.info.width, mask.info.height]).toEqual([40, 50]);
    const px = (x: number, y: number) => mask.data[(y * 40 + x) * mask.info.channels] ?? -1;
    expect(px(20, 25)).toBe(255);
    expect(px(2, 2)).toBe(0);
    expect(px(38, 48)).toBe(0);

    // The answer at the picture's size, PNG, one asset of the brand.
    expect(out).toEqual({
      assetId: "asset_gen_1",
      width: 40,
      height: 50,
      mimeType: "image/png",
      model: "gemini-nano-banana-3",
      baseAssetId: BASE_ID,
    });
    expect(state.uploads).toEqual([
      {
        brandId: "brand_1",
        kind: "image",
        source: "generated",
        width: 40,
        height: 50,
        bytes: expect.any(Number),
      },
    ]);
    const stored = await rgbaOf(state.assets.get("asset_gen_1")?.bytes ?? new Uint8Array());
    expect([stored.width, stored.height]).toEqual([40, 50]);
    expect([...stored.data.subarray(0, 3)]).toEqual([0xc0, 0x39, 0x2b]);
    expect(state.assetRecords.find((a) => a.id === "asset_gen_1")?.originalFilename).toBe(
      "Tarla sahnesi · düzeltme.png",
    );
    // The person's files are never deleted; the kept work is gone.
    expect(state.assetDeletes).toEqual([]);
    expect(existsSync(resultDir(deps))).toBe(false);
    expect(progress).toContain("Tamamlandı");
  });

  it("sends the references after the mask, plain, in order (white masks as they are)", async () => {
    const { api, state } = createFakeApi({ brands: [fakeBrand()] });
    seed(state, BASE_ID, await solid(40, 50, "#5a7d3a"));
    // White = change on black (Gemini's own convention), any size.
    seed(state, MASK_ID, await drawn(40, 50, inBox(40, 50), [255, 255, 255, 255], [0, 0, 0, 255]));
    seed(state, REF_ID, await solid(30, 30, "#f1c40f"), { originalFilename: "ürün.png" });
    const gemini = geminiAnswer(await solid(40, 50, "#c0392b"));
    const deps = makeDeps(api, gemini.fetchFn);
    const payload = ImageEditPayload.parse({
      baseAssetId: BASE_ID,
      maskAssetId: MASK_ID,
      prompt: "ürünü koy",
      referenceAssetIds: [REF_ID],
      imageSize: "2K",
    });
    await createImageEditHandler(deps).run(payload, ctxFor(payload).ctx);
    const body = gemini.seen[0] as unknown as SentBody;
    const parts = body.contents[0]?.parts ?? [];
    expect(parts).toHaveLength(4);
    expect(parts[2]).toEqual({
      inlineData: {
        mimeType: "image/png",
        data: Buffer.from(state.assets.get(REF_ID)?.bytes ?? []).toString("base64"),
      },
    });
    expect((body.generationConfig as { imageConfig: unknown }).imageConfig).toEqual({
      imageSize: "2K",
    });
    const mask = await sharp(inlineBytes(parts[1])).raw().toBuffer({ resolveWithObject: true });
    expect(mask.data[(25 * 40 + 20) * mask.info.channels]).toBe(255);
    expect(mask.data[0]).toBe(0);
  });

  it("with composite keeps every pixel outside the mask the picture's own", async () => {
    const { api, state } = createFakeApi({ brands: [fakeBrand()] });
    const W = 64;
    const H = 80;
    const base = await drawn(W, H, (x) => x % 2 === 0, [10, 120, 40, 255], [30, 90, 200, 255]);
    seed(state, BASE_ID, base);
    seed(state, MASK_ID, await alphaMask(W, H));
    const gemini = geminiAnswer(await solid(W, H, "#c0392b"));
    const deps = makeDeps(api, gemini.fetchFn);
    const payload = ImageEditPayload.parse({
      baseAssetId: BASE_ID,
      maskAssetId: MASK_ID,
      maskMode: "alpha",
      prompt: "kırmızı",
      composite: true,
    });
    const out = await createImageEditHandler(deps).run(payload, ctxFor(payload).ctx);
    expect(out).toMatchObject({ width: W, height: H, mimeType: "image/png", composited: true });

    const before = await rgbaOf(base);
    const after = await rgbaOf(state.assets.get(out.assetId)?.bytes ?? new Uint8Array());
    const inside = inBox(W, H);
    let outsideChanged = 0;
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        if (inside(x, y)) continue;
        const i = (y * W + x) * 4;
        for (let c = 0; c < 4; c++) if (after.data[i + c] !== before.data[i + c]) outsideChanged++;
      }
    }
    expect(outsideChanged).toBe(0);
    // Deep inside: the answer's; at the edge: softened between.
    const at = (x: number, y: number) => [
      ...after.data.subarray((y * W + x) * 4, (y * W + x) * 4 + 3),
    ];
    expect(at(W / 2, H / 2)).toEqual([0xc0, 0x39, 0x2b]);
    expect(at(W / 4, H / 2)).not.toEqual([0xc0, 0x39, 0x2b]);
  });

  it("deletes the editor's temporary inputs when done, names the result temporary, keeps a person's reference", async () => {
    const { api, state } = createFakeApi({ brands: [fakeBrand()] });
    const temporary = { source: "generated" as const, originalFilename: "gecici-taban.png" };
    seed(state, BASE_ID, await solid(40, 50, "#5a7d3a"), temporary);
    seed(state, MASK_ID, await alphaMask(40, 50), {
      source: "generated",
      originalFilename: "gecici-maske.png",
    });
    seed(state, REF_ID, await solid(30, 30, "#f1c40f"));
    const gemini = geminiAnswer(await solid(40, 50, "#c0392b"));
    const deps = makeDeps(api, gemini.fetchFn);
    const payload = ImageEditPayload.parse({
      baseAssetId: BASE_ID,
      maskAssetId: MASK_ID,
      maskMode: "alpha",
      prompt: "x",
      referenceAssetIds: [REF_ID],
      temporary: true,
    });
    const out = await createImageEditHandler(deps).run(payload, ctxFor(payload).ctx);
    expect(state.assetDeletes).toEqual([BASE_ID, MASK_ID]);
    expect(state.assetRecords.map((a) => a.id).sort()).toEqual([REF_ID, out.assetId].sort());
    // The result is a temporary file too: the editor deletes it once read.
    expect(state.assetRecords.find((a) => a.id === out.assetId)?.originalFilename).toBe(
      "gecici-taban · düzeltme.png",
    );
  });

  it("deletes the temporary inputs when it fails for good too (nothing uploaded)", async () => {
    const { api, state } = createFakeApi({ brands: [fakeBrand()] });
    seed(state, BASE_ID, await solid(40, 50, "#5a7d3a"), {
      source: "generated",
      originalFilename: "gecici-taban.png",
    });
    seed(state, MASK_ID, await alphaMask(40, 50), {
      source: "generated",
      originalFilename: "gecici-maske.png",
    });
    const gemini = geminiAnswer(null);
    const deps = makeDeps(api, gemini.fetchFn);
    const payload = ImageEditPayload.parse({
      baseAssetId: BASE_ID,
      maskAssetId: MASK_ID,
      maskMode: "alpha",
      prompt: "x",
    });
    await expect(createImageEditHandler(deps).run(payload, ctxFor(payload).ctx)).rejects.toThrow(
      "Gemini bu düzenlemeyi yapmadı (içerik kuralları).",
    );
    expect(state.uploads).toEqual([]);
    expect(state.assetDeletes).toEqual([BASE_ID, MASK_ID]);
    expect(existsSync(resultDir(deps))).toBe(false);
  });

  it("goes on from the kept answer after a failed upload: no second charge, inputs kept for the retry", async () => {
    const { api, state } = createFakeApi({ brands: [fakeBrand()] });
    seed(state, BASE_ID, await solid(40, 50, "#5a7d3a"), {
      source: "generated",
      originalFilename: "gecici-taban.png",
    });
    seed(state, MASK_ID, await alphaMask(40, 50), {
      source: "generated",
      originalFilename: "gecici-maske.png",
    });
    const gemini = geminiAnswer(await solid(40, 50, "#c0392b"));
    const deps = makeDeps(api, gemini.fetchFn);
    const assets = api.client.assets as unknown as { upload: (...args: unknown[]) => unknown };
    const upload = assets.upload.bind(assets);
    let calls = 0;
    assets.upload = async (...args: unknown[]) => {
      calls++;
      if (calls === 1) throw new ApiError("Studio API şu an yanıt vermiyor", 503);
      return upload(...args);
    };
    const payload = ImageEditPayload.parse({
      baseAssetId: BASE_ID,
      maskAssetId: MASK_ID,
      maskMode: "alpha",
      prompt: "x",
    });
    const handler = createImageEditHandler(deps);
    await expect(handler.run(payload, ctxFor(payload).ctx)).rejects.toMatchObject({
      name: "RetryableError",
    });
    expect(state.uploads).toEqual([]);
    expect(state.assetDeletes).toEqual([]);
    expect(existsSync(path.join(resultDir(deps), "edit.json"))).toBe(true);

    const out = await handler.run(payload, ctxFor(payload).ctx);
    expect(gemini.seen).toHaveLength(1);
    expect(state.uploads).toHaveLength(1);
    expect(out.reusedGeneration).toBe(true);
    expect(state.assetDeletes).toEqual([BASE_ID, MASK_ID]);
    expect(existsSync(resultDir(deps))).toBe(false);
  });

  it("refuses an empty mask, another brand's picture or a missing one before paying", async () => {
    const { api, state } = createFakeApi({ brands: [fakeBrand()] });
    seed(state, BASE_ID, await solid(40, 50, "#5a7d3a"));
    // Fully opaque: nothing to change.
    seed(state, MASK_ID, await solid(40, 50, "#ffffff"));
    seed(state, "asset_foreign", await solid(40, 50, "#5a7d3a"), {
      brandId: "brand_2",
      source: "generated",
      originalFilename: "gecici-x.png",
    });
    const gemini = geminiAnswer(await solid(40, 50, "#c0392b"));
    const deps = makeDeps(api, gemini.fetchFn);
    const handler = createImageEditHandler(deps);
    const run = (p: ImageEditPayloadInput) => {
      const payload = ImageEditPayload.parse(p);
      return handler.run(payload, ctxFor(payload).ctx);
    };
    const base = { baseAssetId: BASE_ID, maskAssetId: MASK_ID, prompt: "x" };
    await expect(run({ ...base, maskMode: "alpha" })).rejects.toThrow(
      "Maskede değiştirilecek alan yok",
    );
    await expect(run({ ...base, baseAssetId: "asset_foreign" })).rejects.toThrow(
      "Bu görsel bu markanın medyasında değil.",
    );
    await expect(run({ ...base, baseAssetId: "asset_missing" })).rejects.toThrow(
      "Düzeltilecek görsel bulunamadı",
    );
    expect(gemini.seen).toEqual([]);
    expect(state.uploads).toEqual([]);
    // Another brand's temporary file is never this job's to delete.
    expect(state.assetDeletes).toEqual([]);
  });

  it("asks for the Gemini key in Turkish and never calls the model without it", async () => {
    const { api, state } = createFakeApi({ brands: [fakeBrand()] });
    seed(state, BASE_ID, await solid(40, 50, "#5a7d3a"));
    seed(state, MASK_ID, await alphaMask(40, 50));
    const gemini = geminiAnswer(await solid(40, 50, "#c0392b"));
    const deps = makeDeps(api, gemini.fetchFn, {});
    const payload = ImageEditPayload.parse({
      baseAssetId: BASE_ID,
      maskAssetId: MASK_ID,
      prompt: "x",
    });
    await expect(createImageEditHandler(deps).run(payload, ctxFor(payload).ctx)).rejects.toThrow(
      "Alanı düzeltmek için Gemini API anahtarı gerekli.",
    );
    expect(gemini.seen).toEqual([]);
  });
});

describe("image.edit modes: the post editor's other AI tools on the same model", () => {
  const temp = (name: string) => ({ source: "generated" as const, originalFilename: name });
  const textOf = (parts: Record<string, unknown>[]) =>
    parts.filter((p) => typeof p.text === "string").map((p) => String(p.text));

  it("remove-background: the picture as a plain part, TRANSPARENT asked (no PNG format), RGBA at the picture's size; temporary inputs go", async () => {
    const { api, state } = createFakeApi({ brands: [fakeBrand()] });
    seed(state, BASE_ID, await solid(40, 50, "#5a7d3a"), temp("gecici-gorsel.png"));
    // The answer: half size, left half kept, right half transparent
    const gemini = geminiAnswer(
      await drawn(20, 25, (x) => x < 10, [200, 10, 10, 255], [0, 0, 0, 0]),
    );
    const deps = makeDeps(api, gemini.fetchFn);
    const payload = ImageEditPayload.parse({
      mode: "remove-background",
      baseAssetId: BASE_ID,
      temporary: true,
    });
    const { ctx, progress } = ctxFor(payload);
    const out = ImageEditOutput.parse(await createImageEditHandler(deps).run(payload, ctx));
    const body = gemini.seen[0] as unknown as SentBody;
    const parts = body.contents[0]?.parts ?? [];
    expect(parts).toHaveLength(2);
    expect(parts[0]?.imageMetadata).toBeUndefined();
    expect(parts[1]).toEqual({ text: REMOVE_BACKGROUND_PROMPT });
    expect(body.generationConfig).toEqual({
      responseModalities: ["IMAGE"],
      imageConfig: { background: "TRANSPARENT", imageSize: "1K" },
    });
    expect(out).toMatchObject({
      width: 40,
      height: 50,
      mimeType: "image/png",
      mode: "remove-background",
    });
    expect(out.composited).toBeUndefined();
    const stored = await rgbaOf(state.assets.get(out.assetId)?.bytes ?? new Uint8Array());
    expect([stored.width, stored.height]).toEqual([40, 50]);
    expect(stored.data[(25 * 40 + 5) * 4 + 3]).toBe(255);
    expect(stored.data[(25 * 40 + 35) * 4 + 3]).toBe(0);
    expect(state.assetDeletes).toEqual([BASE_ID]);
    expect(state.assetRecords.find((a) => a.id === out.assetId)?.originalFilename).toBe(
      "gecici-gorsel · arka plansız.png",
    );
    expect(progress).toContain("Arka plan yapay zekâ ile kaldırılıyor (yaklaşık 15 saniye)");
  });

  it("upscale: one picture, no text, task UPSCALE at 2K; stored at the answer's own size", async () => {
    const { api, state } = createFakeApi({ brands: [fakeBrand()] });
    seed(state, BASE_ID, await solid(40, 50, "#5a7d3a"));
    const gemini = geminiAnswer(await solid(80, 100, "#5a7d3a"));
    const deps = makeDeps(api, gemini.fetchFn);
    const payload = ImageEditPayload.parse({ mode: "upscale", baseAssetId: BASE_ID });
    const out = ImageEditOutput.parse(
      await createImageEditHandler(deps).run(payload, ctxFor(payload).ctx),
    );
    const body = gemini.seen[0] as unknown as SentBody;
    const parts = body.contents[0]?.parts ?? [];
    expect(parts).toHaveLength(1);
    expect(textOf(parts)).toEqual([]);
    expect(body.generationConfig).toEqual({
      responseModalities: ["IMAGE"],
      imageConfig: { task: "UPSCALE", imageSize: "2K" },
      responseFormat: { image: { mimeType: "IMAGE_PNG" } },
    });
    expect(out).toMatchObject({ width: 80, height: 100, mode: "upscale" });
    expect(upscaleImageSize(1024, 1024)).toBe("2K");
    expect(upscaleImageSize(2000, 1500)).toBe("4K");
  });

  it("erase: the masked edit with the fixed prompt, always composited (outside the mask byte for byte)", async () => {
    const { api, state } = createFakeApi({ brands: [fakeBrand()] });
    const W = 64;
    const H = 80;
    const base = await drawn(W, H, (x) => x % 2 === 0, [10, 120, 40, 255], [30, 90, 200, 255]);
    seed(state, BASE_ID, base, temp("gecici-gorsel.png"));
    seed(state, MASK_ID, await alphaMask(W, H), temp("gecici-maske.png"));
    const gemini = geminiAnswer(await solid(W, H, "#808080"));
    const deps = makeDeps(api, gemini.fetchFn);
    const payload = ImageEditPayload.parse({
      mode: "erase",
      baseAssetId: BASE_ID,
      maskAssetId: MASK_ID,
      maskMode: "alpha",
      temporary: true,
    });
    const out = ImageEditOutput.parse(
      await createImageEditHandler(deps).run(payload, ctxFor(payload).ctx),
    );
    const parts = (gemini.seen[0] as unknown as SentBody).contents[0]?.parts ?? [];
    expect(
      parts.map((p) => (p.imageMetadata as { referenceType?: string })?.referenceType),
    ).toEqual(["BASE_IMAGE", "MASK", undefined]);
    expect(textOf(parts)).toEqual([imageErasePrompt()]);
    // Only Expand asks for minimal thinking: the model's own default here
    expect((gemini.seen[0] as unknown as SentBody).generationConfig).not.toHaveProperty(
      "thinkingConfig",
    );
    expect(out).toMatchObject({ composited: true, mode: "erase", width: W, height: H });
    const before = await rgbaOf(base);
    const after = await rgbaOf(state.assets.get(out.assetId)?.bytes ?? new Uint8Array());
    const inside = inBox(W, H);
    let changed = 0;
    for (let y = 0; y < H; y++)
      for (let x = 0; x < W; x++) {
        if (inside(x, y)) continue;
        const i = (y * W + x) * 4;
        for (let c = 0; c < 4; c++) if (after.data[i + c] !== before.data[i + c]) changed++;
      }
    expect(changed).toBe(0);
    expect([
      ...after.data.subarray(((H / 2) * W + W / 2) * 4, ((H / 2) * W + W / 2) * 4 + 3),
    ]).toEqual([128, 128, 128]);
    expect(state.assetDeletes).toEqual([BASE_ID, MASK_ID]);
  });

  it("expand: the new area holds the picture's edge colours for the model (not grey); the answer comes back as it is (the editor puts the original back, tone-matched)", async () => {
    const { api, state } = createFakeApi({ brands: [fakeBrand()] });
    const W = 60;
    const H = 40;
    // The editor's canvas: the original in the middle (x 20…39), the new area transparent
    const inner = (x: number) => x >= 20 && x < 40;
    const canvas = await drawn(W, H, inner, [10, 120, 40, 255], [0, 0, 0, 0]);
    seed(state, BASE_ID, canvas);
    // Its mask: transparent = change (the new area)
    seed(state, MASK_ID, await drawn(W, H, inner, [0, 0, 0, 255], [0, 0, 0, 0]));
    const gemini = geminiAnswer(await solid(W, H, "#c0392b"));
    const deps = makeDeps(api, gemini.fetchFn);
    const payload = ImageEditPayload.parse({
      mode: "expand",
      baseAssetId: BASE_ID,
      maskAssetId: MASK_ID,
      maskMode: "alpha",
      prompt: "deniz",
    });
    const out = ImageEditOutput.parse(
      await createImageEditHandler(deps).run(payload, ctxFor(payload).ctx),
    );
    const parts = (gemini.seen[0] as unknown as SentBody).contents[0]?.parts ?? [];
    const sent = await rgbaOf(inlineBytes(parts[0]));
    // The new area is flat EXPAND_FILL grey, named in the prompt as the placeholder to replace
    expect([...sent.data.subarray(0, 4)]).toEqual([0xb0, 0xb0, 0xb0, 255]);
    expect([...sent.data.subarray((W - 1) * 4, W * 4)]).toEqual([0xb0, 0xb0, 0xb0, 255]);
    expect(textOf(parts)).toEqual([imageExpandPrompt("deniz")]);
    expect(imageExpandPrompt()).toContain(EXPAND_FILL);
    expect(imageExpandPrompt()).toMatch(/depth of field/);
    // Expand thinks minimally (a quarter faster, the same picture; 2026-12-11)
    expect((gemini.seen[0] as unknown as SentBody).generationConfig).toMatchObject({
      thinkingConfig: { thinkingLevel: "minimal" },
    });
    // Pasted back here the original left a rectangle (owner, 2026-12-11): Wecra's recomposite does it
    expect(out).toMatchObject({ mode: "expand" });
    expect(out.composited).not.toBe(true);
    const after = await rgbaOf(state.assets.get(out.assetId)?.bytes ?? new Uint8Array());
    for (const x of [0, 30, W - 1])
      expect([...after.data.subarray((20 * W + x) * 4, (20 * W + x) * 4 + 4)]).toEqual([
        0xc0, 0x39, 0x2b, 255,
      ]);
  });

  it("harmonize: the masked edit with the fixed prompt (+ the owner's note), model's own thinking, the answer as it came", async () => {
    const { api, state } = createFakeApi({ brands: [fakeBrand()] });
    const W = 64;
    const H = 80;
    seed(state, BASE_ID, await solid(W, H, "#3080c0"), temp("gecici-gorsel.png"));
    seed(state, MASK_ID, await alphaMask(W, H), temp("gecici-maske.png"));
    const gemini = geminiAnswer(await solid(W, H, "#808080"));
    const deps = makeDeps(api, gemini.fetchFn);
    const payload = ImageEditPayload.parse({
      mode: "harmonize",
      baseAssetId: BASE_ID,
      maskAssetId: MASK_ID,
      maskMode: "alpha",
      prompt: "akşam ışığı",
      temporary: true,
    });
    const out = ImageEditOutput.parse(
      await createImageEditHandler(deps).run(payload, ctxFor(payload).ctx),
    );
    const sent = gemini.seen[0] as unknown as SentBody;
    const parts = sent.contents[0]?.parts ?? [];
    expect(
      parts.map((p) => (p.imageMetadata as { referenceType?: string })?.referenceType),
    ).toEqual(["BASE_IMAGE", "MASK", undefined]);
    expect(textOf(parts)).toEqual([imageHarmonizePrompt("akşam ışığı")]);
    expect(imageHarmonizePrompt()).toMatch(/same face/);
    expect(imageHarmonizePrompt()).toMatch(/do not redraw/);
    expect(sent.generationConfig).not.toHaveProperty("thinkingConfig");
    expect(out).toMatchObject({ mode: "harmonize", width: W, height: H });
    expect(out.composited).not.toBe(true);
  });

  it("edit: the picture plain + the words, PNG, at the picture's size", async () => {
    const { api, state } = createFakeApi({ brands: [fakeBrand()] });
    seed(state, BASE_ID, await solid(40, 50, "#5a7d3a"));
    seed(state, REF_ID, await solid(30, 30, "#f1c40f"));
    const gemini = geminiAnswer(await solid(48, 60, "#c0392b"));
    const deps = makeDeps(api, gemini.fetchFn);
    const payload = ImageEditPayload.parse({
      mode: "edit",
      baseAssetId: BASE_ID,
      prompt: "gün batımı",
      referenceAssetIds: [REF_ID],
    });
    const out = ImageEditOutput.parse(
      await createImageEditHandler(deps).run(payload, ctxFor(payload).ctx),
    );
    const body = gemini.seen[0] as unknown as SentBody;
    const parts = body.contents[0]?.parts ?? [];
    expect(parts).toHaveLength(3);
    expect(parts[0]?.imageMetadata).toBeUndefined();
    expect(textOf(parts)).toEqual([imageWholeEditPrompt("gün batımı")]);
    expect(body.generationConfig).toMatchObject({
      responseFormat: { image: { mimeType: "IMAGE_PNG" } },
    });
    expect(out).toMatchObject({ width: 40, height: 50, mode: "edit" });
  });

  it("generate: no picture in, the aspect ratio asked, the answer's own size, named after the words", async () => {
    const { api, state } = createFakeApi({ brands: [fakeBrand()] });
    const gemini = geminiAnswer(await solid(64, 36, "#c0392b"));
    const deps = makeDeps(api, gemini.fetchFn);
    const payload = ImageEditPayload.parse({
      mode: "generate",
      prompt: "sisli bir tarla",
      aspectRatio: "16:9",
      temporary: true,
    });
    const out = ImageEditOutput.parse(
      await createImageEditHandler(deps).run(payload, ctxFor(payload).ctx),
    );
    const body = gemini.seen[0] as unknown as SentBody;
    expect(body.contents[0]?.parts).toEqual([{ text: "sisli bir tarla" }]);
    expect(body.generationConfig).toEqual({
      responseModalities: ["IMAGE"],
      imageConfig: { aspectRatio: "16:9", imageSize: "1K" },
      responseFormat: { image: { mimeType: "IMAGE_PNG" } },
    });
    expect(out).toMatchObject({ width: 64, height: 36, mode: "generate" });
    expect(out.baseAssetId).toBeUndefined();
    expect(state.assetRecords.find((a) => a.id === out.assetId)?.originalFilename).toMatch(
      /sisli bir tarla · AI görsel\.png$/,
    );
  });

  it("asks for the key in the mode's words", async () => {
    const { api, state } = createFakeApi({ brands: [fakeBrand()] });
    seed(state, BASE_ID, await solid(40, 50, "#5a7d3a"));
    const gemini = geminiAnswer(await solid(40, 50, "#5a7d3a"));
    const deps = makeDeps(api, gemini.fetchFn, {});
    const payload = ImageEditPayload.parse({ mode: "upscale", baseAssetId: BASE_ID });
    await expect(createImageEditHandler(deps).run(payload, ctxFor(payload).ctx)).rejects.toThrow(
      /^Görseli büyütmek için Gemini API anahtarı gerekli/,
    );
    expect(gemini.seen).toEqual([]);
  });
});

describe("image.edit helpers", () => {
  it("asks the size nearest the picture's long side", () => {
    expect(editImageSize(895, 1120)).toBe("1K");
    expect(editImageSize(1080, 1350)).toBe("1K");
    expect(editImageSize(EDIT_2K_FROM_EDGE - 1, 100)).toBe("1K");
    expect(editImageSize(100, EDIT_2K_FROM_EDGE)).toBe("2K");
    expect(editImageSize(1638, 2048)).toBe("2K");
  });

  it("reads either mask convention at any size", async () => {
    const alpha = await readEditMask(await alphaMask(20, 20), "alpha", 40, 40);
    expect(alpha[20 * 40 + 20]).toBe(255);
    expect(alpha[0]).toBe(0);
    // White on a transparent background: the transparent part counts as black (keep).
    const white = await readEditMask(
      await drawn(20, 20, inBox(20, 20), [255, 255, 255, 255], [0, 0, 0, 0]),
      "white",
      20,
      20,
    );
    expect(white[10 * 20 + 10]).toBe(255);
    expect(white[0]).toBe(0);
  });

  it("softens the edge inside the mask only", () => {
    const W = 32;
    const mask = new Uint8Array(W * W);
    for (let y = 8; y < 24; y++) for (let x = 8; x < 24; x++) mask[y * W + x] = 255;
    const soft = featherInside(mask, W, W, 3);
    expect(soft[16 * W + 16]).toBe(255);
    expect(soft[16 * W + 8]).toBeLessThan(128);
    expect(soft[16 * W + 7]).toBe(0);
    expect(soft[0]).toBe(0);
    // A mask too thin to shrink keeps its hard edge.
    const line = new Uint8Array(W * W);
    for (let x = 0; x < W; x++) line[16 * W + x] = 255;
    expect(featherInside(line, W, W, 3)[16 * W + 5]).toBe(255);
    expect(compositeFeather(64, 80)).toBe(2);
    expect(compositeFeather(1080, 1350)).toBe(4);
    expect(compositeFeather(4000, 5000)).toBe(8);
  });

  it("names the result after the picture, never temporary by its name alone", () => {
    expect(editFileName("Tarla sahnesi.jpg", "png")).toBe("Tarla sahnesi · düzeltme.png");
    expect(editFileName("gecici-taban.png", "png")).toBe("taban · düzeltme.png");
    expect(editFileName(null, "png")).toBe("Görsel · düzeltme.png");
  });
});

/** An approval request whose picture the chat's viewer corrects. */
function approvalRecord(overrides: Partial<ApprovalRequest> = {}): ApprovalRequest {
  return {
    id: "apr_old",
    brandId: "brand_1",
    contentId: "cnt_1",
    productId: "prd_1",
    conversationId: "conv_1",
    messageId: "msg_old",
    kind: "product_image",
    assetIds: [BASE_ID],
    checkReport: null,
    status: "approved",
    slotId: "slot-hero",
    replacesAssetId: null,
    approvedAssetId: BASE_ID,
    sourceJobId: "job_gen",
    regenerateJobId: null,
    canRegenerate: true,
    decisionNote: null,
    createdAt: NOW,
    updatedAt: NOW,
    decidedAt: NOW,
    ...overrides,
  };
}

describe("image.edit with approvalId: the corrected picture becomes the request's new version", () => {
  async function setup(original: ApprovalRequest) {
    const { api, state } = createFakeApi({ brands: [fakeBrand()] });
    seed(state, BASE_ID, await solid(40, 50, "#5a7d3a"), { source: "generated" });
    seed(state, MASK_ID, await drawn(40, 50, inBox(40, 50), [255, 255, 255, 255], [0, 0, 0, 255]), {
      source: "generated",
      originalFilename: "gecici-maske.png",
    });
    state.approvalRecords.push(original);
    const gemini = geminiAnswer(await solid(40, 50, "#c0392b"));
    const deps = makeDeps(api, gemini.fetchFn);
    const payload = ImageEditPayload.parse({
      baseAssetId: BASE_ID,
      maskAssetId: MASK_ID,
      prompt: "etiketi düzelt",
      composite: true,
      approvalId: original.id,
    });
    return { state, gemini, deps, payload };
  }

  it("a post's approved picture: a new request in the same slot and chat, approved at once (placed)", async () => {
    const { state, deps, payload } = await setup(approvalRecord());
    const out = ImageEditOutput.parse(
      await createImageEditHandler(deps).run(payload, ctxFor(payload).ctx),
    );
    expect(state.approvalCreates).toEqual([
      {
        brandId: "brand_1",
        kind: "product_image",
        assetIds: [out.assetId],
        contentId: "cnt_1",
        slotId: "slot-hero",
        productId: "prd_1",
        conversationId: "conv_1",
        sourceJobId: "job_edit_1",
        editedFromId: "apr_old",
        chatMessage: { text: expect.stringContaining("postun yeni sürümü oluştu") },
      },
    ]);
    expect(state.approvalApproves).toEqual([{ id: "apr_1", assetId: out.assetId }]);
    expect(out).toMatchObject({ approvalId: "apr_1", approved: true, composited: true });
    // One permanent picture (not temporary), the temporary mask gone, the original kept.
    expect(state.assetRecords.find((a) => a.id === out.assetId)?.originalFilename).toBe(
      "Tarla sahnesi · düzeltme.png",
    );
    expect(state.assetDeletes).toEqual([MASK_ID]);
  });

  it("a pending picture: the new request waits instead and supersedes it (nothing approved)", async () => {
    const { state, deps, payload } = await setup(
      approvalRecord({ status: "pending", approvedAssetId: null, decidedAt: null }),
    );
    const out = await createImageEditHandler(deps).run(payload, ctxFor(payload).ctx);
    expect(state.approvalCreates[0]).toMatchObject({
      supersedesId: "apr_old",
      editedFromId: "apr_old",
      chatMessage: { text: expect.stringContaining("Onaylıyor musun?") },
    });
    expect(state.approvalApproves).toEqual([]);
    expect(out).toMatchObject({ approvalId: "apr_1" });
    expect(out).not.toHaveProperty("approved");
  });

  it("an approved product photo upgrade asks again, replacing the photo in use", async () => {
    const { state, deps, payload } = await setup(
      approvalRecord({ kind: "product_photo_upgrade", contentId: null, slotId: null }),
    );
    await createImageEditHandler(deps).run(payload, ctxFor(payload).ctx);
    expect(state.approvalCreates[0]).toMatchObject({
      kind: "product_photo_upgrade",
      replacesAssetId: BASE_ID,
    });
    expect(state.approvalApproves).toEqual([]);
  });

  it("refuses a decided request or another picture before paying", async () => {
    for (const original of [
      approvalRecord({ status: "rejected" }),
      approvalRecord({ status: "superseded" }),
      approvalRecord({ approvedAssetId: "asset_other", assetIds: ["asset_other"] }),
      approvalRecord({ brandId: "brand_2" }),
    ]) {
      const { state, gemini, deps, payload } = await setup(original);
      await expect(createImageEditHandler(deps).run(payload, ctxFor(payload).ctx)).rejects.toThrow(
        /düzeltilemez|onay kaydının değil|markanın değil/,
      );
      expect(gemini.seen).toHaveLength(0);
      expect(state.approvalCreates).toEqual([]);
    }
  });

  it("never makes a temporary result an approval request", () => {
    expect(
      ImageEditPayload.safeParse({
        baseAssetId: BASE_ID,
        maskAssetId: MASK_ID,
        prompt: "x",
        approvalId: "apr_old",
        temporary: true,
      }).success,
    ).toBe(false);
  });
});
