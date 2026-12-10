import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  type AiUsageRecordInput,
  ApiError,
  type ContentGenerateJobInput,
  ContentGeneratePayload,
  geminiCostUsd,
  ImageBatchSubmitPayload,
  type ImageBatchSubmitPayloadInput,
  ImageGeneratePayload,
  type Job,
} from "@studio/contract";
import sharp from "sharp";
import { describe, expect, it } from "vitest";
import { loadAgentSettings } from "../src/agent.ts";
import { AiUsageRecorder } from "../src/ai/usage-recorder.ts";
import type { StudioApi } from "../src/api.ts";
import { ClaudeGate } from "../src/claude/gate.ts";
import { queueSlotImageJobs } from "../src/generate/slot-images.ts";
import {
  createImageBatchSubmitHandler,
  type ImageBatchDeps,
  ImageBatchPoller,
} from "../src/image/batch.ts";
import {
  batchPictureDir,
  listBatchRecords,
  readBatchRecord,
  writeBatchRecord,
} from "../src/image/batch-store.ts";
import {
  answersByKey,
  batchRequestBody,
  normalizeBatchState,
  parseBatch,
} from "../src/image/gemini-batch.ts";
import { createImageGenerateHandler } from "../src/image/handler.ts";
import { silentLogger } from "../src/log.ts";
import type { JobContext } from "../src/registry.ts";
import { createFakeApi, fakeBrand, NOW } from "./fake-api.ts";

const CONTENT = "cnt_batch";
const BATCH_URL =
  "https://generativelanguage.googleapis.com/v1beta/models/gemini-nano-banana-3:batchGenerateContent";

async function scene(): Promise<string> {
  const buf = await sharp({
    create: { width: 400, height: 500, channels: 3, background: "#8BB59E" },
  })
    .png()
    .toBuffer();
  return buf.toString("base64");
}

function picturePayload(slotId: string) {
  return {
    prompt: "Sabah güneşinde tarla sahnesi",
    aspectRatio: "4:5" as const,
    imageSize: "2K" as const,
    referenceAssetIds: [],
    preserveProductLabel: false,
    approval: { kind: "product_image" as const, contentId: CONTENT, slotId },
  };
}

function submitPayload(over: Partial<ImageBatchSubmitPayloadInput> = {}) {
  return ImageBatchSubmitPayload.parse({
    contentId: CONTENT,
    items: [
      { slotId: "photo-1", payload: picturePayload("photo-1") },
      { slotId: "photo-2", payload: picturePayload("photo-2") },
    ],
    date: "2026-12-30",
    ...over,
  });
}

function ctxFor(
  job: Partial<Job> & { id: string; type: Job["type"] },
  payload: unknown,
): JobContext {
  const full: Job = {
    status: "running",
    brandId: "brand_1",
    contentId: CONTENT,
    payload: payload as Record<string, unknown>,
    createdAt: NOW,
    updatedAt: NOW,
    ...job,
  };
  return {
    jobId: full.id,
    job: full,
    attempt: 1,
    workerId: "mac",
    signal: new AbortController().signal,
    progress: () => {},
    log: () => {},
  };
}

/** Records the requests; `answer` decides each response. */
function fakeGoogle(
  answer: (url: string, init: RequestInit | undefined) => Response | Promise<Response>,
) {
  const seen: { url: string; method: string; body: unknown }[] = [];
  const fetchFn: typeof fetch = async (input, init) => {
    const url = String(input);
    seen.push({
      url,
      method: init?.method ?? "GET",
      body: init?.body ? JSON.parse(String(init.body)) : null,
    });
    return answer(url, init);
  };
  return { seen, fetchFn };
}

function setup(options: { now?: Date; stateDir?: string } = {}) {
  const fake = createFakeApi({ brands: [fakeBrand()] });
  const records: AiUsageRecordInput[] = [];
  (fake.api.client as unknown as { workerAi: Record<string, unknown> }).workerAi = {
    ...(fake.api.client as unknown as { workerAi?: Record<string, unknown> }).workerAi,
    reportUsage: async (input: { records: AiUsageRecordInput[] }) => {
      records.push(...input.records);
      return { accepted: input.records.length };
    },
  };
  const aiUsage = new AiUsageRecorder({
    api: fake.api,
    logger: silentLogger,
    flushDelayMs: 60_000,
  });
  const now = options.now ?? new Date("2026-12-10T12:00:00Z");
  const deps = (fetchFn: typeof fetch): ImageBatchDeps => ({
    api: fake.api,
    gate: new ClaudeGate({
      runner: async () => {
        throw new Error("unused");
      },
    }),
    settings: loadAgentSettings({ GEMINI_API_KEY: "secret-batch-key" }),
    logger: silentLogger,
    health: () => ({ state: "ok", message: "ok", checkedAt: NOW }),
    stateDir: options.stateDir ?? mkdtempSync(path.join(tmpdir(), "worker-batch-")),
    renderer: () => {
      throw new Error("unused");
    },
    aiUsage,
    batchFetch: fetchFn,
    imageFetch: fetchFn,
    now: () => now,
  });
  return { ...fake, records, aiUsage, deps, now };
}

describe("Gemini Batch API shapes (docs/NB3-API-NOTLARI.md §12)", () => {
  it("builds the inline batch body with a key per request", () => {
    const body = batchRequestBody("studio-job", [
      {
        key: "photo-1",
        parts: [{ text: "tarla" }],
        generationConfig: { responseModalities: ["IMAGE"], imageConfig: { imageSize: "2K" } },
      },
    ]);
    expect(body).toEqual({
      batch: {
        display_name: "studio-job",
        input_config: {
          requests: {
            requests: [
              {
                request: {
                  contents: [{ role: "user", parts: [{ text: "tarla" }] }],
                  generationConfig: {
                    responseModalities: ["IMAGE"],
                    imageConfig: { imageSize: "2K" },
                  },
                },
                metadata: { key: "photo-1" },
              },
            ],
          },
        },
      },
    });
  });

  it("reads both state names and both answer paths the pages show", () => {
    expect(normalizeBatchState("JOB_STATE_SUCCEEDED")).toBe("succeeded");
    expect(normalizeBatchState("BATCH_STATE_RUNNING")).toBe("running");
    expect(normalizeBatchState("BATCH_STATE_EXPIRED")).toBe("expired");
    expect(normalizeBatchState(undefined)).toBe("pending");
    const nested = parseBatch({
      name: "batches/1",
      metadata: { state: "BATCH_STATE_SUCCEEDED" },
      done: true,
      response: {
        inlinedResponses: {
          inlinedResponses: [{ response: { a: 1 } }, { error: { message: "x" } }],
        },
      },
    });
    expect(nested.state).toBe("succeeded");
    expect(nested.answers).toHaveLength(2);
    expect(nested.answers[1]?.error?.message).toBe("x");
    const flat = parseBatch({
      state: "JOB_STATE_FAILED",
      response: { inlinedResponses: [{ response: {} }] },
    });
    expect(flat.state).toBe("failed");
    expect(flat.answers).toHaveLength(1);
  });

  it("matches answers by key, else by order", () => {
    const byKey = answersByKey(
      ["a", "b"],
      [
        { key: "b", response: 2, error: null },
        { key: "a", response: 1, error: null },
      ],
    );
    expect(byKey.get("a")?.response).toBe(1);
    const byOrder = answersByKey(
      ["a", "b"],
      [
        { key: null, response: 1, error: null },
        { key: null, response: 2, error: null },
      ],
    );
    expect(byOrder.get("b")?.response).toBe(2);
  });
});

describe("image.batch_submit → poll → image.generate (Faz 5)", () => {
  it("sends the prepared requests in one batch, then the poll (after a restart) writes the pictures, records half price and queues image.generate jobs that pay nothing", async () => {
    const data = await scene();
    const { api, state, deps, records, aiUsage } = setup();
    let polled = 0;
    const google = fakeGoogle((url) => {
      if (url.endsWith(":batchGenerateContent")) {
        return Response.json({
          name: "batches/abc123",
          metadata: { state: "BATCH_STATE_PENDING" },
        });
      }
      if (url.endsWith("/v1beta/batches/abc123")) {
        polled++;
        if (polled === 1)
          return Response.json({
            name: "batches/abc123",
            metadata: { state: "BATCH_STATE_RUNNING" },
          });
        return Response.json({
          name: "batches/abc123",
          done: true,
          metadata: { state: "BATCH_STATE_SUCCEEDED" },
          response: {
            inlinedResponses: {
              inlinedResponses: ["photo-1", "photo-2"].map((key) => ({
                metadata: { key },
                response: {
                  modelVersion: "gemini-nano-banana-3",
                  candidates: [
                    { content: { parts: [{ inlineData: { mimeType: "image/png", data } }] } },
                  ],
                  usageMetadata: {
                    promptTokenCount: 600,
                    candidatesTokenCount: 1680,
                    candidatesTokensDetails: [{ modality: "IMAGE", tokenCount: 1680 }],
                  },
                },
              })),
            },
          },
        });
      }
      throw new Error(`unexpected call: ${url}`);
    });
    const submitDeps = deps(google.fetchFn);
    const payload = submitPayload();
    const out = await createImageBatchSubmitHandler(submitDeps).run(
      payload,
      ctxFor({ id: "job_submit_1", type: "image.batch_submit" }, payload),
    );

    // One POST to the Batch API, never a paid generateContent.
    expect(google.seen.map((s) => s.url)).toEqual([BATCH_URL]);
    expect(google.seen[0]?.method).toBe("POST");
    const sent = google.seen[0]?.body as {
      batch: {
        input_config: {
          requests: { requests: { request: Record<string, unknown>; metadata: { key: string } }[] };
        };
      };
    };
    const reqs = sent.batch.input_config.requests.requests;
    expect(reqs.map((r) => r.metadata.key)).toEqual(["photo-1", "photo-2"]);
    expect(reqs[0]?.request.generationConfig).toEqual({
      responseModalities: ["IMAGE"],
      imageConfig: { aspectRatio: "4:5", imageSize: "2K" },
    });
    const contents = (reqs[0]?.request.contents ?? []) as { parts: { text?: string }[] }[];
    const parts = contents[0]?.parts ?? [];
    expect(parts[0]?.text).toContain("Sabah güneşinde tarla sahnesi");
    expect(out).toMatchObject({
      waiting: true,
      batchName: "batches/abc123",
      slotIds: ["photo-1", "photo-2"],
      normal: [],
    });
    expect(out.estimatedUsd).toBeGreaterThan(0);
    expect(state.jobs).toHaveLength(0);
    const kept = await readBatchRecord(submitDeps.stateDir, "job_submit_1");
    expect(kept).toMatchObject({
      batchName: "batches/abc123",
      contentId: CONTENT,
      brandId: "brand_1",
    });

    // The worker restarted: a new poller over the same disk goes on with the batch.
    const poller = new ImageBatchPoller(submitDeps);
    await poller.round();
    expect(state.jobs).toHaveLength(0);
    expect(await listBatchRecords(submitDeps.stateDir)).toHaveLength(1);
    await poller.round();
    expect(await listBatchRecords(submitDeps.stateDir)).toHaveLength(0);
    for (const slot of ["photo-1", "photo-2"]) {
      expect(
        existsSync(
          path.join(batchPictureDir(submitDeps.stateDir, "job_submit_1", slot), "raw.json"),
        ),
      ).toBe(true);
    }
    expect(state.jobs.map((j) => [j.type, j.contentId])).toEqual([
      ["image.generate", CONTENT],
      ["image.generate", CONTENT],
    ]);
    expect(state.jobs[0]?.payload).toMatchObject({
      batchRaw: { batchId: "job_submit_1", slotId: "photo-1" },
      approval: { slotId: "photo-1" },
    });

    // Spend: the Batch API's half price, marked.
    await aiUsage.flush();
    expect(records).toHaveLength(2);
    const full = geminiCostUsd({
      model: "gemini-nano-banana-3",
      promptTokens: 600,
      cachedTokens: 0,
      candidatesTokens: 1680,
      thoughtsTokens: 0,
      imageOutputTokens: 1680,
    }) as number;
    expect(records[0]).toMatchObject({ jobId: "job_submit_1", kind: "image" });
    expect(records[0]?.costUsd).toBeCloseTo(full / 2, 6);
    expect(records[0]?.pricingVersion).toMatch(/\+batch$/);

    // The queued picture job takes the batch's picture: no second paid call.
    const before = google.seen.length;
    const job = state.jobs[0] as Job;
    const generated = await createImageGenerateHandler(submitDeps).run(
      ImageGeneratePayload.parse(job.payload),
      ctxFor({ id: job.id, type: "image.generate" }, job.payload),
    );
    expect(google.seen.length).toBe(before);
    expect(generated).toMatchObject({ reusedGeneration: true });
    expect(api).toBeDefined();
  });

  it("a post published within 48 hours goes the usual way at once (no batch)", async () => {
    const { state, deps } = setup({ now: new Date("2026-12-10T12:00:00Z") });
    const google = fakeGoogle(() => {
      throw new Error("no Batch API call expected");
    });
    const payload = submitPayload({ date: "2026-12-11" });
    const out = await createImageBatchSubmitHandler(deps(google.fetchFn)).run(
      payload,
      ctxFor({ id: "job_submit_soon", type: "image.batch_submit" }, payload),
    );
    expect(google.seen).toHaveLength(0);
    expect(out.waiting).toBe(false);
    expect(state.jobs).toHaveLength(2);
    expect(state.jobs[0]?.payload).toMatchObject({ batchNote: expect.stringMatching(/48 saat/) });
    expect(state.jobs[0]?.payload).not.toHaveProperty("batchRaw");
  });

  it("a batch the API refuses (4xx) goes the usual way; a 5xx is retried later", async () => {
    const refused = setup();
    const google = fakeGoogle(() =>
      Response.json({ error: { message: "model not supported" } }, { status: 400 }),
    );
    const payload = submitPayload();
    const out = await createImageBatchSubmitHandler(refused.deps(google.fetchFn)).run(
      payload,
      ctxFor({ id: "job_submit_400", type: "image.batch_submit" }, payload),
    );
    expect(out.waiting).toBe(false);
    expect(out.normal).toHaveLength(2);
    expect(refused.state.jobs[0]?.payload).toMatchObject({
      batchNote: expect.stringMatching(/gönderilemedi/),
    });

    const down = setup();
    const busy = fakeGoogle(() => Response.json({ error: { message: "x" } }, { status: 503 }));
    const downDeps = down.deps(busy.fetchFn);
    await expect(
      createImageBatchSubmitHandler(downDeps).run(
        payload,
        ctxFor({ id: "job_submit_503", type: "image.batch_submit" }, payload),
      ),
    ).rejects.toMatchObject({ name: "RetryableError" });
    expect(down.state.jobs).toHaveLength(0);
    // Kept unsent: the poll makes it the usual way if no retry sends it.
    expect((await readBatchRecord(downDeps.stateDir, "job_submit_503"))?.batchName).toBeNull();
  });

  it("a failed, expired or too long batch goes the usual way, with a note", async () => {
    for (const [state, note] of [
      ["BATCH_STATE_FAILED", /başarısız/],
      ["JOB_STATE_EXPIRED", /süresi doldu/],
      ["JOB_STATE_CANCELLED", /iptal/],
    ] as const) {
      const env = setup();
      const google = fakeGoogle(() => Response.json({ metadata: { state } }));
      const d = env.deps(google.fetchFn);
      await writeBatchRecord(d.stateDir, {
        id: "job_submit_x",
        brandId: "brand_1",
        contentId: CONTENT,
        model: "gemini-nano-banana-3",
        batchName: "batches/x1",
        submittedAt: "2026-12-10T10:00:00Z",
        estimatedUsd: 0.05,
        items: [
          {
            slotId: "photo-1",
            key: "photo-1",
            payload: picturePayload("photo-1"),
            state: "waiting",
          },
        ],
      });
      await new ImageBatchPoller(d).round();
      expect(env.state.jobs).toHaveLength(1);
      expect(env.state.jobs[0]?.payload).toMatchObject({ batchNote: expect.stringMatching(note) });
      expect(await listBatchRecords(d.stateDir)).toHaveLength(0);
    }

    // Still running after 50 hours: cancelled, then made the usual way.
    const late = setup({ now: new Date("2026-12-13T12:00:00Z") });
    const google = fakeGoogle((url) =>
      url.endsWith(":cancel")
        ? Response.json({})
        : Response.json({ metadata: { state: "BATCH_STATE_RUNNING" } }),
    );
    const d = late.deps(google.fetchFn);
    await writeBatchRecord(d.stateDir, {
      id: "job_submit_late",
      brandId: "brand_1",
      contentId: CONTENT,
      model: "gemini-nano-banana-3",
      batchName: "batches/late1",
      submittedAt: "2026-12-10T08:00:00Z",
      estimatedUsd: 0.05,
      items: [
        { slotId: "photo-1", key: "photo-1", payload: picturePayload("photo-1"), state: "waiting" },
      ],
    });
    await new ImageBatchPoller(d).round();
    expect(
      google.seen.some((s) => s.url.endsWith("batches/late1:cancel") && s.method === "POST"),
    ).toBe(true);
    expect(late.state.jobs[0]?.payload).toMatchObject({
      batchNote: expect.stringMatching(/50 saat/),
    });
  });

  it("“Şimdi üret” before the batch ended: the poll queues no second picture", async () => {
    const data = await scene();
    const env = setup();
    const google = fakeGoogle(() =>
      Response.json({
        metadata: { state: "BATCH_STATE_SUCCEEDED" },
        response: {
          inlinedResponses: [
            {
              response: {
                candidates: [
                  { content: { parts: [{ inlineData: { mimeType: "image/png", data } }] } },
                ],
              },
            },
          ],
        },
      }),
    );
    const d = env.deps(google.fetchFn);
    await writeBatchRecord(d.stateDir, {
      id: "job_submit_now",
      brandId: "brand_1",
      contentId: CONTENT,
      model: "gemini-nano-banana-3",
      batchName: "batches/now1",
      submittedAt: "2026-11-16T09:00:00Z",
      estimatedUsd: 0.05,
      items: [
        { slotId: "photo-1", key: "photo-1", payload: picturePayload("photo-1"), state: "waiting" },
      ],
    });
    // The app queued the picture the usual way ("Şimdi üret").
    await env.api.client.jobs.create({
      type: "image.generate",
      brandId: "brand_1",
      contentId: CONTENT,
      payload: picturePayload("photo-1"),
    });
    await new ImageBatchPoller(d).round();
    expect(env.state.jobs).toHaveLength(1);
    expect(await listBatchRecords(d.stateDir)).toHaveLength(0);
  });
});

describe("a finished batch while the month's budget is used up", () => {
  it("keeps the paid picture and queues it in a later round", async () => {
    const data = await scene();
    const env = setup();
    const google = fakeGoogle(() =>
      Response.json({
        metadata: { state: "BATCH_STATE_SUCCEEDED" },
        response: {
          inlinedResponses: [
            {
              response: {
                candidates: [
                  { content: { parts: [{ inlineData: { mimeType: "image/png", data } }] } },
                ],
              },
            },
          ],
        },
      }),
    );
    const d = env.deps(google.fetchFn);
    await writeBatchRecord(d.stateDir, {
      id: "job_submit_budget",
      brandId: "brand_1",
      contentId: CONTENT,
      model: "gemini-nano-banana-3",
      batchName: "batches/b1",
      submittedAt: "2026-11-16T09:00:00Z",
      estimatedUsd: 0.05,
      items: [
        { slotId: "photo-1", key: "photo-1", payload: picturePayload("photo-1"), state: "waiting" },
      ],
    });
    const create = env.api.client.jobs.create;
    let refuse = true;
    env.api.client.jobs.create = (async (...args: Parameters<typeof create>) => {
      if (refuse) throw new ApiError("Bütçe doldu", 409, "ai_budget_exhausted");
      return create(...args);
    }) as typeof create;
    const poller = new ImageBatchPoller(d);
    await poller.round();
    expect(env.state.jobs).toHaveLength(0);
    expect(await listBatchRecords(d.stateDir)).toHaveLength(1);
    refuse = false;
    await poller.round();
    expect(env.state.jobs).toHaveLength(1);
    expect(env.state.jobs[0]?.payload).toMatchObject({ batchRaw: { slotId: "photo-1" } });
    expect(await listBatchRecords(d.stateDir)).toHaveLength(0);
  });
});

describe("a plan post's pictures ask for the Batch API (slot-images)", () => {
  const ID = (n: number) => `01a25f00-0000-7000-8000-00000000000${n}`;
  const post = (date: string | null, batch = true) =>
    ContentGeneratePayload.parse({
      brandId: ID(1),
      contentId: ID(2),
      title: "Hasat",
      brief: "Hasat zamanı",
      type: "post",
      imageSlot: "ai_generate",
      conversationId: ID(3),
      planItem: { planId: ID(4), itemId: ID(5), date, pillar: null },
      slotImage: { consented: true, ...(batch ? { batch: true } : {}) },
    }) as ContentGenerateJobInput;

  async function queue(payload: ContentGenerateJobInput) {
    const created: { type: string; contentId?: string; payload: Record<string, unknown> }[] = [];
    const api = {
      client: {
        jobs: {
          create: async (input: (typeof created)[number]) => {
            created.push(input);
            return { id: `job_${created.length}` };
          },
        },
      },
    } as unknown as StudioApi;
    const deps = {
      api,
      logger: silentLogger,
      stateDir: mkdtempSync(path.join(tmpdir(), "slot-")),
    };
    const out = await queueSlotImageJobs(deps, {
      jobId: "job_gen",
      payload,
      slides: [],
      slots: [
        { slide: 0, slotId: "photo-a", ratio: { w: 4, h: 5 }, label: null },
        { slide: 1, slotId: "photo-b", ratio: { w: 1, h: 1 }, label: null },
      ],
      imageSlot: "ai_generate",
      signal: new AbortController().signal,
    });
    return { created, out };
  }

  it("one image.batch_submit for the post's pictures when it is published later than 48 hours", async () => {
    const { created, out } = await queue(post("2099-01-01"));
    expect(created).toHaveLength(1);
    expect(created[0]).toMatchObject({ type: "image.batch_submit", contentId: ID(2) });
    const items =
      (created[0]?.payload as { items?: { slotId: string; payload: Record<string, unknown> }[] })
        ?.items ?? [];
    expect(items.map((i) => i.slotId)).toEqual(["photo-a", "photo-b"]);
    expect(items[0]?.payload).toMatchObject({ approval: { slotId: "photo-a" }, imageSize: "2K" });
    expect(created[0]?.payload).toMatchObject({ date: "2099-01-01" });
    expect(out?.jobs).toEqual([
      { slotId: "photo-a", jobId: "job_1" },
      { slotId: "photo-b", jobId: "job_1" },
    ]);
    expect(out?.note).toMatch(/Batch/);
  });

  it("the usual picture jobs when the post is published sooner, or without the choice", async () => {
    for (const payload of [post("2020-01-01"), post("2099-01-01", false)]) {
      const { created } = await queue(payload);
      expect(created.map((c) => c.type)).toEqual(["image.generate", "image.generate"]);
    }
  });
});
