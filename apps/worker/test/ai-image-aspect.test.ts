/** `generate_ai_image` offers and accepts every contract image aspect ratio (IMAGE_ASPECT_RATIOS). */
import { IMAGE_ASPECT_RATIOS } from "@studio/contract";
import { describe, expect, it } from "vitest";
import { STUDIO_TOOLS, StudioToolExecutor } from "../src/chat/tools.ts";
import { TurnWriter } from "../src/chat/writer.ts";
import { createFakeApi } from "./fake-api.ts";

describe("generate_ai_image aspect ratios", () => {
  it("lists the contract's ratios and queues a 21:9 picture", async () => {
    const tool = STUDIO_TOOLS.find((t) => t.name === "generate_ai_image");
    expect(tool?.inputSchema.properties?.aspectRatio?.enum).toEqual([...IMAGE_ASPECT_RATIOS]);

    const { api, state } = createFakeApi();
    const timer = setInterval(() => {
      for (const p of state.parts) {
        if (p.type === "consent" && p.state === "pending") state.decideConsent(p.consentId, true);
      }
    }, 5);
    try {
      const signal = new AbortController().signal;
      const writer = new TurnWriter({
        api,
        runId: "run_1",
        attempt: 1,
        signal,
        flushIntervalMs: 5,
      });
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
      });
      const res = await ex.execute("generate_ai_image", {
        prompt: "Geniş açı buğday tarlası",
        aspectRatio: "21:9",
      });
      expect(res.isError).toBe(false);
      expect(state.jobs[0]?.payload).toMatchObject({ aspectRatio: "21:9" });
    } finally {
      clearInterval(timer);
    }
  });
});
