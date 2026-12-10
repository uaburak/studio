import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { type ContentGenerateJobInput, ContentGeneratePayload } from "@studio/contract";
import { describe, expect, it } from "vitest";
import type { StudioApi } from "../src/api.ts";
import { queueEarlyStoryImage, queueSlotImageJobs } from "../src/generate/slot-images.ts";
import { silentLogger } from "../src/log.ts";

const ID = (n: number) => `01a25f00-0000-7000-8000-00000000000${n}`;

function fake() {
  const created: { type: string; contentId?: string; payload: Record<string, unknown> }[] = [];
  const approvals: Record<string, unknown>[] = [];
  const approved: string[] = [];
  const api = {
    client: {
      jobs: {
        create: async (input: (typeof created)[number]) => {
          created.push(input);
          return { id: ID(5) };
        },
        get: async () => ({
          id: ID(5),
          status: "succeeded",
          payload: created[0]?.payload,
          output: { assetId: ID(6) },
        }),
      },
      workerApprovals: {
        create: async (input: Record<string, unknown>) => {
          approvals.push(input);
          return { id: ID(7) };
        },
      },
      approvals: {
        approve: async (id: string) => {
          approved.push(id);
        },
      },
    },
  } as unknown as StudioApi;
  const deps = {
    api,
    logger: silentLogger,
    stateDir: mkdtempSync(path.join(tmpdir(), "early-")),
  };
  return { deps, created, approvals, approved };
}

const story = (over: Record<string, unknown> = {}) =>
  ContentGeneratePayload.parse({
    brandId: ID(1),
    contentId: ID(2),
    title: "Regaip Kandili",
    brief: "Kandil tebrik story'si",
    type: "story",
    imageSlot: "ai_generate",
    conversationId: ID(3),
    slotImage: { consented: true },
    ...over,
  }) as ContentGenerateJobInput;

describe("a story's picture starts with its design", () => {
  it("queues the 9:16 picture before the design and places it when the area exists", async () => {
    const { deps, created, approvals, approved } = fake();
    const signal = new AbortController().signal;
    const payload = story();
    const early = await queueEarlyStoryImage(deps, {
      jobId: "job-1",
      payload,
      imageSlot: "ai_generate",
      signal,
    });
    expect(early).toBe(ID(5));
    expect(created[0]?.contentId).toBe(ID(2));
    expect(created[0]?.payload.aspectRatio).toBe("9:16");
    expect(created[0]?.payload.occasion).toEqual({ name: "Regaip Kandili", tone: "dini" });
    // Asked again (a retry): the same job, no second paid picture.
    await queueEarlyStoryImage(deps, { jobId: "job-1", payload, imageSlot: "ai_generate", signal });
    expect(created).toHaveLength(1);

    const out = await queueSlotImageJobs(deps, {
      jobId: "job-1",
      payload,
      slides: [],
      slots: [{ slotId: "9:1", ratio: { w: 1080, h: 1920 } }] as never,
      imageSlot: "ai_generate",
      signal,
    });
    // No second picture: the early one is approved into the design's area.
    expect(created).toHaveLength(1);
    expect(out?.jobs).toEqual([{ slotId: "9:1", jobId: ID(5) }]);
    expect(approvals[0]).toMatchObject({ contentId: ID(2), slotId: "9:1", assetIds: [ID(6)] });
    expect(approved).toEqual([ID(7)]);
  });

  it("leaves posts, product pictures and revisions to the usual line", async () => {
    const { deps, created } = fake();
    const signal = new AbortController().signal;
    const ask = (payload: ReturnType<typeof story>) =>
      queueEarlyStoryImage(deps, { jobId: "job-2", payload, imageSlot: "ai_generate", signal });
    expect(await ask(story({ type: "post" }))).toBeNull();
    expect(await ask(story({ slotImage: { consented: true, productIds: [ID(4)] } }))).toBeNull();
    expect(await ask(story({ slotImage: undefined }))).toBeNull();
    expect(created).toHaveLength(0);
  });
});

describe("nothing but type and the logo over a story's photo", () => {
  it("finds panels and gradients, keeps text, the logo, the photo and small marks", async () => {
    const { storyOverlayIds } = await import("../src/generate/wecra/agent.ts");
    const review = {
      slides: [
        {
          width: 1080,
          height: 1920,
          layers: [
            { id: "1", name: "AI görsel", fills: ["#888888"], box: [0, 0, 1080, 1920] },
            { id: "2", name: "Panel", fills: ["#F1F1EE"], box: [0, 1100, 1080, 820] },
            { id: "3", name: "Yeşil geçiş", fills: ["gradient"], box: [0, 1300, 1080, 620] },
            { id: "4", name: "Logo", fills: ["image(fit)"], box: [369, 120, 342, 71] },
            { id: "5", name: "Başlık", fills: ["#FFFFFF"], text: {}, box: [60, 300, 960, 300] },
            { id: "6", name: "Çizgi", fills: ["#D9B25F"], box: [60, 640, 60, 6] },
            { id: "7", name: "Kart", fills: ["#FFFFFF"], box: [40, 900, 1000, 400] },
            {
              id: "8",
              name: "Dilek",
              parent: "7",
              fills: ["#111"],
              text: {},
              box: [60, 920, 900, 80],
            },
          ],
        },
      ],
      problems: [],
    } as never;
    const brief = { contentType: "story", imageSlot: "ai_generate" } as never;
    expect(storyOverlayIds(brief, review)).toEqual([
      { id: "2", holds: false },
      { id: "3", holds: false },
      { id: "7", holds: true },
    ]);
    expect(
      storyOverlayIds({ contentType: "post", imageSlot: "ai_generate" } as never, review),
    ).toEqual([]);
  });
});
