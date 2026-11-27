import type { WorkerAiSettings } from "@studio/contract";
import { describe, expect, it } from "vitest";
import { AiPolicy, BrandBudgetExceededError, BudgetExceededError } from "../src/ai/policy.ts";
import { AiUsageRecorder, geminiUsageSink } from "../src/ai/usage-recorder.ts";
import { silentLogger } from "../src/log.ts";

/*
 * BRAND CAP (contract ai.ts): a brand's monthly AI cap is a hard stop for that brand's paid calls
 * (no "stop at budget" switch), on top of the overall budget; other brands and brandless work go on.
 */

const now = new Date("2026-11-20T10:00:00Z");

function settings(brandBudgets: WorkerAiSettings["brandBudgets"]): WorkerAiSettings {
  return {
    claudeLimit: "ask",
    limitDecision: null,
    budget: { monthlyUsd: null, stopAtBudget: false, spentUsd: 0, monthStart: now.toISOString() },
    brandBudgets,
  };
}

describe("brand cap in the AI policy", () => {
  it("refuses paid calls of a capped brand at its cap, and only of that brand", () => {
    const policy = new AiPolicy({ now: () => now });
    policy.apply(settings([{ brandId: "brand-a", monthlyUsd: 1, spentUsd: 0.9 }]));
    policy.trackJob("job-a", "brand-a");
    policy.trackJob("job-b", "brand-b");
    // Within the cap: reserve, then over it with the estimate.
    const release = policy.reserveBudget(0.05, { jobId: "job-a" });
    expect(() => policy.reserveBudget(0.1, { jobId: "job-a" })).toThrow(BrandBudgetExceededError);
    release();
    // Spend recorded for the brand's job reaches the cap.
    policy.addSpend(0.1, { jobId: "job-a" });
    expect(() => policy.assertBudget({ jobId: "job-a" })).toThrow(BudgetExceededError);
    try {
      policy.assertBudget({ jobId: "job-a" });
    } catch (error) {
      expect((error as Error).message).toContain("markanın aylık yapay zekâ harcama tavanı doldu");
    }
    // Another brand, brandless work and an untracked job go on.
    expect(() => policy.reserveBudget(5, { jobId: "job-b" })).not.toThrow();
    expect(() => policy.reserveBudget(5)).not.toThrow();
    policy.untrackJob("job-a");
    expect(() => policy.assertBudget({ jobId: "job-a" })).not.toThrow();
    // A run of the brand's conversation counts too.
    policy.trackRun("run-a", "brand-a");
    expect(() => policy.assertBudget({ runId: "run-a" })).toThrow(BrandBudgetExceededError);
  });

  it("passes the job through the usage sink to the brand check", async () => {
    const policy = new AiPolicy({ now: () => now });
    policy.apply(settings([{ brandId: "brand-a", monthlyUsd: 0.5, spentUsd: 0.5 }]));
    policy.trackJob("job-a", "brand-a");
    const recorder = new AiUsageRecorder({
      api: { client: {} as never },
      logger: silentLogger,
      policy,
      flushDelayMs: 60_000,
    });
    const sink = geminiUsageSink(recorder, { kind: "generate", jobId: "job-a" });
    expect(() => sink?.assertBudget?.()).toThrow(BrandBudgetExceededError);
    await expect(sink?.reserveBudget?.(0.01)).rejects.toThrow(BrandBudgetExceededError);
    const other = geminiUsageSink(recorder, { kind: "generate", jobId: "job-x" });
    expect(() => other?.assertBudget?.()).not.toThrow();
    await recorder.stop().catch(() => undefined);
  });
});
