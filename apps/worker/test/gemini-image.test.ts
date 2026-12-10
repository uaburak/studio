import { existsSync, mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { BudgetExceededError } from "../src/ai/policy.ts";
import type { GeminiUsageSink } from "../src/ai/usage-recorder.ts";
import {
  createGeminiImageClient,
  estimateImageCallUsd,
  GEMINI_IMAGE_TIMEOUT_MS,
  GEMINI_LAYERS_ESTIMATE_IMAGES,
  type GeminiImageClientOptions,
  imageRequestTimeoutMs,
} from "../src/image/gemini-image.ts";
import { type Logger, silentLogger } from "../src/log.ts";

const MODEL = "gemini-nano-banana-3";
const URL_ = `https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:generateContent`;
const KEY = "secret-img-key";

const bytes = (text: string) => new Uint8Array(Buffer.from(text));
const b64 = (text: string) => Buffer.from(text).toString("base64");
const text = (data: Uint8Array) => Buffer.from(data).toString();

function picturePart(data: string, mimeType = "image/png") {
  return { inlineData: { mimeType, data: b64(data) }, thoughtSignature: "c2ln" };
}

function answer(parts: unknown[], extra: Record<string, unknown> = {}, status = 200) {
  return new Response(JSON.stringify({ candidates: [{ content: { parts } }], ...extra }), {
    status,
    headers: { "content-type": "application/json" },
  });
}

type Reply = Response | ((init: RequestInit | undefined) => Response | Promise<Response>);

/** Gemini answering the queued replies in turn; records every request. */
function imageFetch(...replies: Reply[]) {
  const seen: { url: string; headers: Headers; body: Record<string, unknown> }[] = [];
  const fetchFn: typeof fetch = async (input, init) => {
    seen.push({
      url: String(input),
      headers: new Headers(init?.headers),
      body: JSON.parse(String(init?.body)) as Record<string, unknown>,
    });
    const reply = replies.shift();
    if (!reply) throw new Error("unexpected Gemini call");
    return typeof reply === "function" ? reply(init) : reply;
  };
  return { seen, fetchFn };
}

/** A usage sink recording samples, reservations and releases. */
function fakeUsage(refuseAt?: number) {
  const samples: unknown[] = [];
  const reserved: number[] = [];
  const state = { released: 0 };
  const sink: GeminiUsageSink = Object.assign((sample: unknown) => void samples.push(sample), {
    reserveBudget: async (usd = 0) => {
      if (refuseAt !== undefined && reserved.length + 1 >= refuseAt) {
        throw new BudgetExceededError(20, 20);
      }
      reserved.push(usd);
      let done = false;
      return () => {
        if (done) return;
        done = true;
        state.released++;
      };
    },
  });
  return { sink, samples, reserved, state };
}

function client(fetchFn: typeof fetch, extra: Partial<GeminiImageClientOptions> = {}) {
  return createGeminiImageClient({
    apiKey: KEY,
    model: MODEL,
    fetch: fetchFn,
    logger: silentLogger,
    jobId: "job_gi",
    ...extra,
  });
}

const tempDir = () => mkdtempSync(path.join(tmpdir(), "gemini-image-"));

describe("gemini-image: request bodies (docs/NB3-API-NOTLARI.md)", () => {
  it("generate sends today's body unchanged and returns the first picture", async () => {
    const gemini = imageFetch(
      answer([picturePart("scene", "image/jpeg"), picturePart("second")], {
        modelVersion: "gemini-nano-banana-3-001",
        usageMetadata: {
          promptTokenCount: 1162,
          candidatesTokenCount: 1680,
          thoughtsTokenCount: 900,
          candidatesTokensDetails: [{ modality: "IMAGE", tokenCount: 1680 }],
        },
      }),
    );
    const usage = fakeUsage();
    const parts = [{ text: "Tarla" }, { inlineData: { mimeType: "image/png", data: b64("ref") } }];
    const out = await client(gemini.fetchFn, { usage: usage.sink }).generate({
      parts,
      aspectRatio: "4:5",
      imageSize: "2K",
    });

    expect(gemini.seen).toHaveLength(1);
    expect(gemini.seen[0]?.url).toBe(URL_);
    expect(gemini.seen[0]?.headers.get("x-goog-api-key")).toBe(KEY);
    expect(gemini.seen[0]?.headers.get("content-type")).toBe("application/json");
    expect(gemini.seen[0]?.body).toEqual({
      contents: [{ role: "user", parts }],
      generationConfig: {
        responseModalities: ["IMAGE"],
        imageConfig: { aspectRatio: "4:5", imageSize: "2K" },
      },
    });
    expect(text(out.bytes)).toBe("scene");
    expect(out).toMatchObject({
      mimeType: "image/jpeg",
      model: "gemini-nano-banana-3-001",
      reused: false,
    });
    expect(usage.samples).toEqual([
      {
        model: "gemini-nano-banana-3-001",
        promptTokens: 1162,
        cachedTokens: 0,
        candidatesTokens: 1680,
        thoughtsTokens: 900,
        audioPromptTokens: 0,
        imageOutputTokens: 1680,
      },
    ]);
  });

  it("generate asks for PNG and a transparent background only when told", async () => {
    const gemini = imageFetch(answer([picturePart("apple")]));
    await client(gemini.fetchFn).generate({
      parts: [{ text: "Elma" }],
      aspectRatio: "1:1",
      imageSize: "1K",
      background: "TRANSPARENT",
      outputMimeType: "image/png",
    });
    expect(gemini.seen[0]?.body.generationConfig).toEqual({
      responseModalities: ["IMAGE"],
      imageConfig: { background: "TRANSPARENT", aspectRatio: "1:1", imageSize: "1K" },
      responseFormat: { image: { mimeType: "IMAGE_PNG" } },
    });
  });

  it("edit sends base (BASE_IMAGE), mask (MASK), references and the text, PNG out", async () => {
    const gemini = imageFetch(answer([picturePart("edited")]));
    const out = await client(gemini.fetchFn).edit({
      base: { bytes: bytes("base"), mimeType: "image/png" },
      mask: { bytes: bytes("mask"), mimeType: "image/png" },
      references: [{ bytes: bytes("ref"), mimeType: "image/jpeg" }],
      prompt: "Tabağa kırmızı elma koy",
      imageSize: "1K",
      outputMimeType: "image/png",
    });
    expect(gemini.seen[0]?.url).toBe(URL_);
    expect(gemini.seen[0]?.body).toEqual({
      contents: [
        {
          role: "user",
          parts: [
            {
              inlineData: { mimeType: "image/png", data: b64("base") },
              imageMetadata: { referenceType: "BASE_IMAGE" },
            },
            {
              inlineData: { mimeType: "image/png", data: b64("mask") },
              imageMetadata: { referenceType: "MASK" },
            },
            { inlineData: { mimeType: "image/jpeg", data: b64("ref") } },
            { text: "Tabağa kırmızı elma koy" },
          ],
        },
      ],
      generationConfig: {
        responseModalities: ["IMAGE"],
        imageConfig: { imageSize: "1K" },
        responseFormat: { image: { mimeType: "IMAGE_PNG" } },
      },
    });
    expect(text(out.bytes)).toBe("edited");
  });

  it("edit refuses a mask that is not PNG before paying", async () => {
    const gemini = imageFetch();
    await expect(
      client(gemini.fetchFn).edit({
        base: { bytes: bytes("base"), mimeType: "image/png" },
        mask: { bytes: bytes("mask"), mimeType: "image/jpeg" },
        prompt: "x",
      }),
    ).rejects.toThrow("Düzenleme maskesi PNG olmalı.");
    expect(gemini.seen).toHaveLength(0);
  });

  it("layers sends the picture and the text, PNG out, and returns every picture in order", async () => {
    const gemini = imageFetch(
      answer([
        { thoughtSignature: "c2ln", toolCall: { toolType: "MEDIA_PROCESSING", id: "t1" } },
        { thoughtSignature: "c2ln", toolResponse: { toolType: "MEDIA_PROCESSING", id: "t1" } },
        { thought: true, inlineData: { mimeType: "image/png", data: b64("draft") } },
        picturePart("layer-0"),
        picturePart("layer-1"),
        picturePart("layer-2"),
      ]),
    );
    const out = await client(gemini.fetchFn).layers({
      image: { bytes: bytes("source"), mimeType: "image/png" },
      prompt: "Decompose this image into 3 layers",
      aspectRatio: "4:5",
      imageSize: "1K",
    });
    expect(gemini.seen[0]?.body).toEqual({
      contents: [
        {
          role: "user",
          parts: [
            { inlineData: { mimeType: "image/png", data: b64("source") } },
            { text: "Decompose this image into 3 layers" },
          ],
        },
      ],
      generationConfig: {
        responseModalities: ["TEXT", "IMAGE"],
        imageConfig: { background: "AUTO", aspectRatio: "4:5", imageSize: "1K" },
        responseFormat: { image: { mimeType: "IMAGE_PNG" } },
      },
    });
    expect(out.images.map((image) => text(image.bytes))).toEqual(["layer-0", "layer-1", "layer-2"]);
    expect(out.images.every((image) => image.mimeType === "image/png")).toBe(true);
    expect(out).toMatchObject({ model: MODEL, reused: false });
  });

  it("upscale sends one picture and no text, with task UPSCALE and the target size", async () => {
    const gemini = imageFetch(answer([picturePart("big", "image/jpeg")]));
    const out = await client(gemini.fetchFn).upscale({
      image: { bytes: bytes("small"), mimeType: "image/jpeg" },
      imageSize: "2K",
    });
    const body = gemini.seen[0]?.body as {
      contents: { role: string; parts: Record<string, unknown>[] }[];
    };
    expect(body.contents).toEqual([
      { role: "user", parts: [{ inlineData: { mimeType: "image/jpeg", data: b64("small") } }] },
    ]);
    expect(JSON.stringify(body)).not.toContain('"text"');
    expect(gemini.seen[0]?.body.generationConfig).toEqual({
      responseModalities: ["IMAGE"],
      imageConfig: { task: "UPSCALE", imageSize: "2K" },
    });
    expect(text(out.bytes)).toBe("big");
  });
});

describe("gemini-image: kept pictures (no second charge)", () => {
  it("generate keeps the paid picture and a second call reuses it without fetching", async () => {
    const dir = tempDir();
    const gemini = imageFetch(answer([picturePart("paid")]));
    const gi = client(gemini.fetchFn);
    const request = {
      parts: [{ text: "x" }],
      imageSize: "1K" as const,
      cache: { dir, name: "raw" },
    };
    const first = await gi.generate(request);
    expect(first.reused).toBe(false);
    expect(readdirSync(dir).sort()).toEqual(["raw.bin", "raw.json"]);

    const second = await gi.generate(request);
    expect(gemini.seen).toHaveLength(1);
    expect(second).toMatchObject({ mimeType: "image/png", model: MODEL, reused: true });
    expect(text(second.bytes)).toBe("paid");
  });

  it("reads a picture kept by the earlier handler code (raw-2.json + raw-2.bin)", async () => {
    const dir = tempDir();
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, "raw-2.bin"), bytes("old"));
    await writeFile(
      path.join(dir, "raw-2.json"),
      JSON.stringify({
        mimeType: "image/jpeg",
        model: "gemini-nano-banana-2.1",
        file: "raw-2.bin",
      }),
    );
    const gemini = imageFetch();
    const out = await client(gemini.fetchFn).generate({
      parts: [{ text: "x" }],
      cache: { dir, name: "raw-2" },
    });
    expect(gemini.seen).toHaveLength(0);
    expect(out).toMatchObject({
      mimeType: "image/jpeg",
      model: "gemini-nano-banana-2.1",
      reused: true,
    });
    expect(text(out.bytes)).toBe("old");
  });

  it("layers keep every picture in a file of its own and come back whole", async () => {
    const dir = tempDir();
    const gemini = imageFetch(
      answer([picturePart("l0"), picturePart("l1"), picturePart("l2")], {
        modelVersion: "gemini-nano-banana-3",
      }),
    );
    const gi = client(gemini.fetchFn);
    const request = {
      image: { bytes: bytes("source"), mimeType: "image/png" },
      prompt: "layers",
      cache: { dir, name: "layers" },
    };
    await gi.layers(request);
    expect(readdirSync(dir).sort()).toEqual([
      "layers-1.bin",
      "layers-2.bin",
      "layers-3.bin",
      "layers.json",
    ]);
    expect(readFileSync(path.join(dir, "layers-2.bin"), "utf8")).toBe("l1");

    const again = await gi.layers(request);
    expect(gemini.seen).toHaveLength(1);
    expect(again.reused).toBe(true);
    expect(again.images.map((image) => text(image.bytes))).toEqual(["l0", "l1", "l2"]);
  });

  it("refuses a cache name that could leave the folder", async () => {
    const dir = tempDir();
    const gemini = imageFetch();
    await expect(
      client(gemini.fetchFn).generate({ parts: [{ text: "x" }], cache: { dir, name: "../x" } }),
    ).rejects.toThrow(/önbelleği adı/);
    expect(gemini.seen).toHaveLength(0);
  });

  it("keeps nothing when the call fails", async () => {
    const dir = tempDir();
    const gemini = imageFetch(answer([], { error: { message: "bad" } }, 400));
    await expect(
      client(gemini.fetchFn).edit({
        base: { bytes: bytes("b"), mimeType: "image/png" },
        mask: { bytes: bytes("m"), mimeType: "image/png" },
        prompt: "x",
        cache: { dir, name: "edit-2" },
      }),
    ).rejects.toThrow("Gemini görseli düzenleyemedi (HTTP 400).");
    expect(existsSync(path.join(dir, "edit-2.json"))).toBe(false);
  });
});

describe("gemini-image: 429, budget, errors, time limit", () => {
  it("waits out a 429 and asks again; each try reserves and releases the budget", async () => {
    const gemini = imageFetch(
      new Response(JSON.stringify({ error: { code: 429, message: "quota" } }), {
        status: 429,
        headers: { "retry-after": "2" },
      }),
      answer([picturePart("ok")]),
    );
    const usage = fakeUsage();
    const sleeps: number[] = [];
    const out = await client(gemini.fetchFn, {
      usage: usage.sink,
      sleep: async (ms) => void sleeps.push(ms),
    }).generate({ parts: [{ text: "x" }], imageSize: "1K" });
    expect(text(out.bytes)).toBe("ok");
    expect(sleeps).toEqual([2_250]);
    expect(gemini.seen).toHaveLength(2);
    expect(usage.reserved).toHaveLength(2);
    expect(usage.state.released).toBe(2);
  });

  it("gives up after the 429 tries with a retryable Turkish error", async () => {
    const quota = () =>
      new Response(JSON.stringify({ error: { code: 429, message: "quota" } }), { status: 429 });
    const gemini = imageFetch(quota(), quota(), quota(), quota());
    await expect(
      client(gemini.fetchFn, { sleep: async () => {} }).generate({ parts: [{ text: "x" }] }),
    ).rejects.toMatchObject({
      name: "RetryableError",
      message: "Gemini görsel kotası doldu (çok istek); biraz sonra yeniden denenecek.",
    });
    expect(gemini.seen).toHaveLength(4);
  });

  it("reserves the estimate of each task: output pictures + 1120 tokens per input picture", async () => {
    const usage = fakeUsage();
    const gemini = imageFetch(
      answer([picturePart("g")]),
      answer([picturePart("e")]),
      answer([picturePart("l0"), picturePart("l1")]),
      answer([picturePart("u")]),
    );
    const gi = client(gemini.fetchFn, { usage: usage.sink });
    const png = { bytes: bytes("p"), mimeType: "image/png" };
    await gi.generate({
      parts: [{ text: "x" }, { inlineData: { mimeType: "image/png", data: b64("ref") } }],
      imageSize: "2K",
    });
    await gi.edit({ base: png, mask: png, references: [png], prompt: "x", imageSize: "1K" });
    await gi.layers({ image: png, prompt: "x", imageSize: "1K" });
    await gi.upscale({ image: png, imageSize: "2K" });

    const usd = (imageSize: string, inputImages: number, outputImages: number, hasText = true) =>
      estimateImageCallUsd(MODEL, { imageSize, inputImages, outputImages, hasText });
    expect(usage.reserved).toEqual([
      usd("2K", 1, 1),
      usd("1K", 3, 1),
      usd("1K", 1, GEMINI_LAYERS_ESTIMATE_IMAGES),
      usd("2K", 1, 1, false),
    ]);
    expect(usage.state.released).toBe(4);
    // NB3 prices: input $1.50 / 1M, picture output $30 / 1M (1K 1120, 2K 1680 tokens).
    expect(usd("2K", 1, 1)).toBeCloseTo(((500 + 1120) * 1.5 + 1680 * 30) / 1e6, 6);
    expect(usd("1K", 1, 4)).toBeCloseTo(((500 + 1120) * 1.5 + 4 * 1120 * 30) / 1e6, 6);
    expect(usd("2K", 1, 1, false)).toBeCloseTo((1120 * 1.5 + 1680 * 30) / 1e6, 6);
  });

  it("releases the reservation when the call fails, and does not call when it is refused", async () => {
    const usage = fakeUsage();
    const failing = imageFetch(answer([], { error: { message: "down" } }, 503));
    await expect(
      client(failing.fetchFn, { usage: usage.sink }).generate({ parts: [{ text: "x" }] }),
    ).rejects.toMatchObject({
      name: "RetryableError",
      message: "Gemini görsel servisi şu an yanıt vermiyor; yeniden denenecek.",
    });
    expect(usage.reserved).toHaveLength(1);
    expect(usage.state.released).toBe(1);
    expect(usage.samples).toHaveLength(0);

    const refused = fakeUsage(1);
    const gemini = imageFetch();
    await expect(
      client(gemini.fetchFn, { usage: refused.sink }).upscale({
        image: { bytes: bytes("p"), mimeType: "image/png" },
        imageSize: "2K",
      }),
    ).rejects.toBeInstanceOf(BudgetExceededError);
    expect(gemini.seen).toHaveLength(0);
  });

  it("translates errors per task, keeps the key out of the log", async () => {
    const warnings: string[] = [];
    const logger: Logger = { ...silentLogger, warn: (msg) => void warnings.push(msg) };
    const png = { bytes: bytes("p"), mimeType: "image/png" };
    const bad = () => answer([], { error: { message: `invalid argument ${KEY}` } }, 400);

    const gemini = imageFetch(
      bad(),
      bad(),
      bad(),
      answer([], { error: { message: "denied" } }, 403),
    );
    const gi = client(gemini.fetchFn, { logger });
    await expect(gi.generate({ parts: [{ text: "x" }] })).rejects.toThrow(
      "Gemini görsel üretimi başarısız oldu (HTTP 400). Tarifi değiştirip yeniden deneyin.",
    );
    await expect(gi.layers({ image: png, prompt: "x" })).rejects.toThrow(
      "Gemini görseli katmanlara ayıramadı (HTTP 400).",
    );
    await expect(gi.upscale({ image: png, imageSize: "2K" })).rejects.toThrow(
      "Gemini görseli büyütemedi (HTTP 400).",
    );
    await expect(gi.generate({ parts: [{ text: "x" }] })).rejects.toThrow(
      "Gemini anahtarı kabul edilmedi. Ayarlar → Yapay zekâ'dan anahtarı yeniden girin.",
    );
    expect(warnings[0]).toBe("[job job_gi] gemini image error 400: invalid argument [REDACTED]");
    expect(warnings[1]).toContain("gemini image layers error 400");
    expect(warnings.join("\n")).not.toContain(KEY);
  });

  it("says why no picture came (content rules / empty)", async () => {
    const gemini = imageFetch(
      new Response(JSON.stringify({ candidates: [{ finishReason: "IMAGE_SAFETY" }] })),
      new Response(JSON.stringify({ promptFeedback: { blockReason: "PROHIBITED_CONTENT" } })),
      answer([{ text: "no picture" }]),
      answer([{ toolCall: { toolType: "MEDIA_PROCESSING", id: "t" } }]),
    );
    const gi = client(gemini.fetchFn);
    const png = { bytes: bytes("p"), mimeType: "image/png" };
    await expect(gi.generate({ parts: [{ text: "x" }] })).rejects.toThrow(
      "Gemini bu tarifle görsel üretmedi (içerik kuralları). Tarifi değiştirip yeniden deneyin.",
    );
    await expect(gi.edit({ base: png, mask: png, prompt: "x" })).rejects.toThrow(
      "Gemini bu düzenlemeyi yapmadı (içerik kuralları).",
    );
    await expect(gi.upscale({ image: png, imageSize: "2K" })).rejects.toThrow(
      "Gemini büyütülmüş görsel döndürmedi.",
    );
    await expect(gi.layers({ image: png, prompt: "x" })).rejects.toThrow(
      "Gemini katman döndürmedi.",
    );
  });

  it("limits each request in time (layers never under 300 s) and keeps the job's own abort", async () => {
    expect(imageRequestTimeoutMs("generate")).toBe(GEMINI_IMAGE_TIMEOUT_MS);
    expect(imageRequestTimeoutMs("upscale", 60_000)).toBe(60_000);
    expect(imageRequestTimeoutMs("layers")).toBe(300_000);
    expect(imageRequestTimeoutMs("layers", 60_000)).toBe(300_000);
    expect(imageRequestTimeoutMs("layers", 600_000)).toBe(600_000);

    // Like fetch: never answers, rejects once its signal aborts (at once if it already has).
    const hang = (init: RequestInit | undefined) =>
      new Promise<Response>((_resolve, reject) => {
        const signal = init?.signal;
        if (signal?.aborted) reject(signal.reason);
        signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    const slow = imageFetch(hang);
    await expect(
      client(slow.fetchFn).generate({ parts: [{ text: "x" }], timeoutMs: 20 }),
    ).rejects.toMatchObject({
      name: "RetryableError",
      message: "Gemini görsel isteği 1 sn içinde yanıt vermedi; yeniden denenecek.",
    });

    const job = new AbortController();
    const aborted = imageFetch(hang);
    const pending = client(aborted.fetchFn, { signal: job.signal }).generate({
      parts: [{ text: "x" }],
    });
    job.abort(new Error("job cancelled"));
    await expect(pending).rejects.toThrow("job cancelled");
  });
});
