import type { ConversationAlias } from "@studio/contract";
import { afterEach, describe, expect, it } from "vitest";
import { narrationConsentDetail, STUDIO_TOOLS, StudioToolExecutor } from "../src/chat/tools.ts";
import { TurnWriter } from "../src/chat/writer.ts";
import { createFakeApi, NOW } from "./fake-api.ts";

function alias(name: string, assetId: string, mimeType: string): ConversationAlias {
  return {
    id: `alias_${name}`,
    conversationId: "conv_1",
    alias: name,
    previousAliases: [],
    assetId,
    kind: mimeType.startsWith("video/") ? "video" : "image",
    mimeType,
    width: null,
    height: null,
    filename: null,
    contentPath: `/api/assets/${assetId}/content`,
    messageId: "msg_1",
    createdAt: NOW,
    updatedAt: NOW,
  };
}

const timers: ReturnType<typeof setInterval>[] = [];
afterEach(() => {
  for (const t of timers.splice(0)) clearInterval(t);
});

function executor(extra: { paidNarration?: boolean; answer?: boolean } = {}) {
  const { api, state } = createFakeApi();
  if (extra.answer !== undefined) {
    const answer = extra.answer;
    const timer = setInterval(() => {
      for (const p of state.parts) {
        if (p.type === "consent" && p.state === "pending") state.decideConsent(p.consentId, answer);
      }
    }, 5);
    timers.push(timer);
  }
  state.aliases.set("conv_1", [
    alias("tarla", "asset_clip", "video/mp4"),
    alias("urun", "asset_photo", "image/png"),
  ]);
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
    jobPollIntervalMs: 10,
    generationChoice: { model: "sonnet", effort: "low" },
    consentPollIntervalMs: 5,
    consentTimeoutMs: 10_000,
    ...(extra.paidNarration !== undefined ? { paidNarration: extra.paidNarration } : {}),
  });
  return { state, ex, writer };
}

describe("generate_reel chat tool", () => {
  it("is listed with the three recipes", () => {
    const tool = STUDIO_TOOLS.find((t) => t.name === "generate_reel");
    expect(tool?.inputSchema.properties?.recipe?.enum).toEqual([
      "motion_graphics",
      "footage_edit",
      "narration",
    ]);
  });

  it("creates a reel content and queues content.generate with the reel options (aliases resolved)", async () => {
    const { state, ex, writer } = executor();
    const res = await ex.execute("generate_reel", {
      brief: "Tarladan kısa bir kurgu, bor eksikliğini anlat",
      title: "Tarlada bor",
      recipe: "footage_edit",
      clipAlias: "@tarla",
      imageAlias: "urun",
      durationSec: 20,
      platforms: ["instagram", "facebook"],
    });
    expect(res.isError).toBe(false);
    const content = [...state.contents.values()][0];
    expect(content).toMatchObject({
      type: "reel",
      title: "Tarlada bor",
      targetPlatforms: ["instagram", "facebook"],
    });
    const job = state.jobs[0];
    expect(job).toMatchObject({ type: "content.generate", contentId: content?.id });
    expect(job?.payload).toMatchObject({
      type: "reel",
      conversationId: "conv_1",
      model: "sonnet",
      reel: {
        recipe: "footage_edit",
        clipAssetId: "asset_clip",
        heroAssetId: "asset_photo",
        durationSec: 20,
      },
    });
    expect(res.data).toMatchObject({ ok: true, contentId: content?.id, jobIds: [job?.id] });
    await writer.flush();
    expect(state.parts.some((p) => p.type === "content_ref")).toBe(true);
  });

  it("refuses an unknown alias and a request without brief or plan item", async () => {
    const { ex } = executor();
    const bad = await ex.execute("generate_reel", { brief: "x", clipAlias: "@yok" });
    expect(bad.isError).toBe(true);
    const empty = await ex.execute("generate_reel", {});
    expect(empty.isError).toBe(true);
  });

  it("asks with the estimated cost before a paid (ElevenLabs) narration Reels (U-13)", async () => {
    const denied = executor({ paidNarration: true, answer: false });
    const no = await denied.ex.execute("generate_reel", {
      brief: "Bor eksikliği",
      title: "Bor",
      recipe: "narration",
      durationSec: 20,
    });
    expect(no.isError).toBe(false);
    expect(no.data).toMatchObject({ allowed: false, ok: false, reason: "denied_by_owner" });
    expect(denied.state.jobs).toEqual([]);
    expect(denied.state.contents.size).toBe(0);
    const card = denied.state.parts.find((p) => p.type === "consent");
    expect(card).toMatchObject({ tool: "generate_reel", state: "denied" });
    // 20 s ≈ 300 characters at today's API price ($0.08 per 1K characters).
    expect(card?.type === "consent" ? card.detail : "").toMatch(/ElevenLabs.*tahmini ≈ 0,024 \$/);

    const allowed = executor({ paidNarration: true, answer: true });
    const yes = await allowed.ex.execute("generate_reel", { brief: "Bor", recipe: "narration" });
    expect(yes.data).toMatchObject({ allowed: true, ok: true });
    expect(allowed.state.jobs).toHaveLength(1);
  });

  it("starts free paths without a card: macOS voice, or a recipe without narration (U-13)", async () => {
    const free = executor({ paidNarration: false });
    await free.ex.execute("generate_reel", { brief: "Bor", recipe: "narration" });
    const motion = executor({ paidNarration: true });
    await motion.ex.execute("generate_reel", { brief: "Bor", recipe: "motion_graphics" });
    await free.writer.flush();
    await motion.writer.flush();
    expect(free.state.jobs).toHaveLength(1);
    expect(motion.state.jobs).toHaveLength(1);
    expect(free.state.parts.some((p) => p.type === "consent")).toBe(false);
    expect(motion.state.parts.some((p) => p.type === "consent")).toBe(false);
    expect(narrationConsentDetail({ title: null })).toContain("~15 sn, ~225 karakter");
  });
});
