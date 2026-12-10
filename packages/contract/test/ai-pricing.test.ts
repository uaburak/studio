import { describe, expect, it } from "vitest";
import {
  AiPreferencesPut,
  AiSpendSummary,
  AiUsageRecordInput,
  aiCallCostUsd,
  ClaudeAccount,
  DEFAULT_IMAGE_MODEL,
  DEFAULT_IMAGE_OUTPUT_TOKENS,
  ELEVENLABS_PRICES,
  ELEVENLABS_PRICING_CHECKED_AT,
  elevenLabsCostUsd,
  GEMINI_PRICES,
  geminiCostUsd,
  geminiPriceFor,
  imageOutputTokens,
  openAiCostUsd,
  WorkerAiSettings,
} from "../src/index.ts";

describe("AI prices (S7, U8)", () => {
  it("prices Gemini, OpenAI and ElevenLabs calls from dated tables", () => {
    expect(
      geminiCostUsd({
        model: "gemini-2.5-flash",
        promptTokens: 1_000_000,
        cachedTokens: 0,
        candidatesTokens: 1_000_000,
        thoughtsTokens: 0,
      }),
    ).toBeCloseTo(0.3 + 2.5, 9);
    expect(
      openAiCostUsd({
        model: "gpt-5",
        inputTokens: 1_000_000,
        cachedTokens: 500_000,
        outputTokens: 100_000,
      }),
    ).toBeCloseTo(0.5 * 1.25 + 0.5 * 0.125 + 0.1 * 10, 9);
    // ElevenLabs: today's API price ($0.08 / $0.04 per 1K characters); a call recorded before
    // the dated entry keeps the earlier price.
    const now = new Date();
    expect(elevenLabsCostUsd("eleven_multilingual_v2", 2_000, now)).toBeCloseTo(0.16, 9);
    expect(elevenLabsCostUsd("eleven_v3", 1_000, now)).toBeCloseTo(0.08, 9);
    expect(elevenLabsCostUsd("eleven_flash_v2_5", 2_000, now)).toBeCloseTo(0.08, 9);
    const changed = ELEVENLABS_PRICES.eleven_multilingual_v2?.[1]?.from ?? "";
    expect(changed <= ELEVENLABS_PRICING_CHECKED_AT).toBe(true);
    const before = new Date(new Date(`${changed}T00:00:00Z`).getTime() - 86_400_000);
    expect(elevenLabsCostUsd("eleven_multilingual_v2", 2_000, before)).toBeCloseTo(0.6, 9);
    expect(elevenLabsCostUsd("eleven_flash_v2_5", 2_000, before)).toBeCloseTo(0.3, 9);
  });

  it("does not price a sibling model with a bigger one's entry", () => {
    expect(geminiPriceFor("gemini-3.8-flash-lite")).toBeNull();
    expect(geminiPriceFor("gemini-2.5-flash-lite-preview-09-2025")?.input).toBe(0.1);
    expect(geminiPriceFor("gemini-2.5-flash-preview-09-2025")?.input).toBe(0.3);
    expect(
      openAiCostUsd({
        model: "gpt-5-chat-latest",
        inputTokens: 1,
        cachedTokens: 0,
        outputTokens: 1,
      }),
    ).toBeNull();
    expect(
      openAiCostUsd({ model: "gpt-6-sol", inputTokens: 1, cachedTokens: 0, outputTokens: 1 }),
    ).toBeNull();
  });

  it("estimates one call for any provider (subscriptions cost nothing per call)", () => {
    expect(
      aiCallCostUsd({
        provider: "gemini",
        model: "gemini-nano-banana-2.1",
        inputTokens: 1_000,
        imageOutputTokens: 1_290,
      }),
    ).toBeCloseTo((1_000 * 1.5 + 1_290 * 30) / 1e6, 9);
    expect(aiCallCostUsd({ provider: "claude", model: "opus", inputTokens: 5 })).toBe(0);
    expect(aiCallCostUsd({ provider: "openai", model: "unknown", inputTokens: 5 })).toBeNull();
  });

  it("prices the default picture model, Nano Banana 3, apart from 2.1", () => {
    expect(DEFAULT_IMAGE_MODEL).toBe("gemini-nano-banana-3");
    const nb3 = GEMINI_PRICES["gemini-nano-banana-3"]?.[0];
    const nb21 = GEMINI_PRICES["gemini-nano-banana-2.1"]?.[0];
    expect(nb3).toMatchObject({ input: 1.5, output: 7.5, outputImage: 30 });
    // The longest-prefix match keeps the two models apart (same rates, separate entries).
    expect(geminiPriceFor("gemini-nano-banana-3")).toBe(nb3);
    expect(geminiPriceFor("models/gemini-nano-banana-3")).toBe(nb3);
    expect(geminiPriceFor("gemini-nano-banana-3-preview")).toBe(nb3);
    expect(geminiPriceFor("gemini-nano-banana-2.1")).toBe(nb21);
    expect(geminiPriceFor("gemini-nano-banana-2.1-preview")).toBe(nb21);
    expect(nb3).not.toBe(nb21);
    // Another version is another model: unpriced until it is added.
    expect(geminiPriceFor("gemini-nano-banana-3.1")).toBeNull();
    expect(geminiPriceFor("gemini-nano-banana-2")).toBeNull();
    // One picture (pricing page, 2026-12-10): 1K ≈ 0.0336 $, 2K ≈ 0.0504 $.
    const picture = (size: string) =>
      aiCallCostUsd({
        provider: "gemini",
        model: DEFAULT_IMAGE_MODEL,
        inputTokens: 0,
        imageOutputTokens: imageOutputTokens(DEFAULT_IMAGE_MODEL, size),
      });
    expect(picture("1K")).toBeCloseTo(0.0336, 9);
    expect(picture("2K")).toBeCloseTo(0.0504, 9);
    expect(picture("4K")).toBeCloseTo(0.1134, 9);
  });

  it("counts a picture's output tokens by model and size", () => {
    expect(imageOutputTokens("gemini-nano-banana-3", "1K")).toBe(1_120);
    expect(imageOutputTokens("gemini-nano-banana-3", "2K")).toBe(1_680);
    expect(imageOutputTokens("gemini-nano-banana-3", "4K")).toBe(3_780);
    expect(imageOutputTokens("gemini-nano-banana-3", "8K")).toBe(11_340);
    expect(imageOutputTokens("models/gemini-nano-banana-3", "2K")).toBe(1_680);
    // Older models and sizes the table does not list keep the flat estimate.
    expect(DEFAULT_IMAGE_OUTPUT_TOKENS).toBe(1_290);
    expect(imageOutputTokens("gemini-nano-banana-2.1", "1K")).toBe(1_290);
    expect(imageOutputTokens("gemini-nano-banana-2.1", "2K")).toBe(1_290);
    expect(imageOutputTokens("gemini-3.1-flash-image", "2K")).toBe(1_290);
    expect(imageOutputTokens("gemini-nano-banana-3.1", "2K")).toBe(1_290);
    expect(imageOutputTokens("gemini-nano-banana-3", "16K")).toBe(1_290);
  });
});

describe("S7 schemas", () => {
  it("accepts the new spend providers and the limit state, and older payloads", () => {
    expect(
      AiUsageRecordInput.parse({
        provider: "elevenlabs",
        model: "eleven_multilingual_v2",
        kind: "tts",
        inputTokens: 300,
        outputTokens: 0,
        costUsd: 0.09,
        occurredAt: "2026-11-18T10:00:00.000Z",
      }).provider,
    ).toBe("elevenlabs");
    const account = ClaudeAccount.parse({
      status: "signed_in",
      email: null,
      plan: null,
      cliVersion: null,
      loginUrl: null,
      detail: null,
      limit: {
        resetsAt: "2026-11-18T15:00:00.000Z",
        mode: "ask",
        decision: null,
        waiting: 3,
        geminiReady: true,
      },
      checkedAt: "2026-11-18T10:00:00.000Z",
    });
    expect(account.limit?.waiting).toBe(3);
    const totals = {
      costUsd: 0,
      calls: 0,
      unpricedCalls: 0,
      inputTokens: 0,
      outputTokens: 0,
      thoughtsTokens: 0,
    };
    const old = AiSpendSummary.parse({
      provider: "gemini",
      currency: "USD",
      today: totals,
      month: totals,
      byModel: [],
      budget: { monthlyUsd: null, remainingUsd: null, usedPercent: null, warning: false },
      balance: { known: false, remainingUsd: null, billingUrl: "x" },
      pricingVersion: null,
      dayStart: "2026-11-18T00:00:00.000Z",
      monthStart: "2026-11-01T00:00:00.000Z",
    });
    expect(old.byProvider).toBeUndefined();
    expect(AiPreferencesPut.parse({ claudeLimit: "wait" })).toEqual({ claudeLimit: "wait" });
    expect(() => AiPreferencesPut.parse({ claudeLimit: "maybe" })).toThrow();
    expect(
      WorkerAiSettings.parse({
        claudeLimit: "gemini",
        limitDecision: null,
        budget: {
          monthlyUsd: 20,
          stopAtBudget: true,
          spentUsd: 3.2,
          monthStart: "2026-10-31T21:00:00.000Z",
        },
      }).budget.stopAtBudget,
    ).toBe(true);
  });
});
