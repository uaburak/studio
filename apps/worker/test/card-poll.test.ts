/**
 * C-18: the consent and question card polls ride out transient API errors (network, 5xx, 429)
 * instead of dropping the tool and leaving the card "pending"; a lasting error still ends it.
 */
import { ApiError, type Content } from "@studio/contract";
import { describe, expect, it } from "vitest";
import { StudioToolExecutor } from "../src/chat/tools.ts";
import { TurnWriter } from "../src/chat/writer.ts";
import { createFakeApi, NOW } from "./fake-api.ts";

function setup(failures: unknown[]) {
  const content = {
    id: "cnt_1",
    brandId: "brand_1",
    type: "post",
    title: "Bahar",
    status: "approved",
    targetPlatforms: ["instagram"],
    currentVersion: { id: "ver_1", version: 1, contentHash: "a".repeat(64) },
    publishDetails: { firstComment: "#bahar" },
    createdAt: NOW,
    updatedAt: NOW,
  } as unknown as Content;
  const { api, state } = createFakeApi({ contents: new Map([["cnt_1", content]]) });
  const contents = api.client.contents as unknown as Record<string, unknown>;
  contents.versions = { get: async () => ({ slides: [{}] }) };
  contents.setPublishDetails = async (_id: string, input: Content["publishDetails"]) => ({
    ...content,
    publishDetails: input,
  });
  // The first polls fail with the given errors, then the real snapshot comes back.
  const turns = api.client.workerTurns as unknown as Record<string, unknown>;
  const real = turns.message as (...a: unknown[]) => Promise<unknown>;
  let polls = 0;
  turns.message = async (...a: unknown[]) => {
    const failure = failures[polls++];
    if (failure) throw failure;
    return real(...a);
  };
  const signal = new AbortController().signal;
  const writer = new TurnWriter({ api, runId: "run_1", attempt: 1, signal, flushIntervalMs: 5 });
  const ex = new StudioToolExecutor({
    api,
    writer,
    runId: "run_1",
    conversationId: "conv_1",
    initialBrandId: "brand_1",
    initialOpenPlan: null,
    aliases: [],
    signal,
    consentPollIntervalMs: 5,
    consentTimeoutMs: 10_000,
    askTimeoutMs: 10_000,
  });
  return { ex, state, polls: () => polls };
}

const decideWhenPending = (state: ReturnType<typeof createFakeApi>["state"]) =>
  setInterval(() => {
    for (const p of state.parts) {
      if (p.type === "consent" && p.state === "pending") state.decideConsent(p.consentId, true);
      if (p.type === "question" && !p.answer) {
        p.answer = { optionIds: ["a"], text: null, answeredAt: NOW };
      }
    }
  }, 5);

describe("card polls and transient API errors (C-18)", () => {
  it("keeps polling the consent card through 503, 429 and a network error", async () => {
    const { ex, state, polls } = setup([
      new ApiError("down", 503, "internal_error"),
      new ApiError("slow down", 429, "rate_limited"),
      new TypeError("fetch failed"),
    ]);
    const timer = decideWhenPending(state);
    try {
      const res = await ex.execute("set_publish_details", {
        contentId: "cnt_1",
        firstComment: "#yeni",
      });
      expect(res.isError).toBe(false);
      expect(res.data).toMatchObject({ firstComment: "#yeni" });
      expect(polls()).toBeGreaterThanOrEqual(4);
    } finally {
      clearInterval(timer);
    }
  });

  it("keeps polling the question card through a transient error", async () => {
    const { ex, state } = setup([new ApiError("bad gateway", 502, "internal_error")]);
    const timer = decideWhenPending(state);
    try {
      const res = await ex.execute("ask_user", {
        question: "Hangisi?",
        options: [
          { id: "a", label: "A" },
          { id: "b", label: "B" },
        ],
      });
      expect(res.isError).toBe(false);
      expect(res.data).toMatchObject({ answered: true, optionIds: ["a"] });
    } finally {
      clearInterval(timer);
    }
  });

  it("still ends the tool on a lasting error", async () => {
    const { ex } = setup([new ApiError("gone", 404, "not_found")]);
    const res = await ex.execute("set_publish_details", {
      contentId: "cnt_1",
      firstComment: "#yeni",
    });
    expect(res.isError).toBe(true);
  });
});
