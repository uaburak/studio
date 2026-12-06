/**
 * Claude on the owner's Anthropic API key (Ayarlar → Yapay zekâ → "Claude: abonelik / API
 * anahtarı"): the key reaches only the `claude` child, only when chosen; the subscription stays
 * exactly as it was otherwise; calls on the key are recorded in the spend with the Anthropic
 * prices; the key never reaches an error, a log or the chat.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  type AiUsageRecordInput,
  anthropicCostUsd,
  type WorkerAiCredentials,
  type WorkerAiSettings,
} from "@studio/contract";
import { describe, expect, it } from "vitest";
import { loadAgentSettings } from "../src/agent.ts";
import {
  AgentRuntime,
  apiKeyCallError,
  claudeSpendKind,
  recordClaudeSpend,
} from "../src/agent-runtime.ts";
import { AiPolicy, BudgetExceededError } from "../src/ai/policy.ts";
import { AiUsageRecorder } from "../src/ai/usage-recorder.ts";
import { buildClaudeEnv } from "../src/claude/args.ts";
import { ClaudeError } from "../src/claude/errors.ts";
import { readModelUsage } from "../src/claude/runner.ts";
import { loadConfig } from "../src/config.ts";
import type { Logger } from "../src/log.ts";
import { silentLogger } from "../src/log.ts";
import { createFakeApi, NOW } from "./fake-api.ts";
import { fakeClaude, REAL_STREAM } from "./fake-claude.ts";

// A made-up test value in Anthropic's key shape (never a real key).
const KEY = "sk-ant-api03-test-key-0123456789abcdefWXYZ";
const PARENT = {
  HOME: "/Users/x",
  PATH: "/bin",
  USER: "x",
  ANTHROPIC_API_KEY: "sk-ant-parent-should-never-pass",
  ANTHROPIC_BASE_URL: "https://proxy",
};

describe("the key in the child's environment", () => {
  it("is never there without the owner's choice (the subscription, as before)", () => {
    const env = buildClaudeEnv(PARENT, {
      configDir: "/Users/x/.studio/claude",
      oauthToken: "oauth",
      // Even listed as an extra, a parent's key is dropped.
      extra: { ANTHROPIC_API_KEY: "sk-ant-extra", MCP_TOOL_TIMEOUT: "60000" },
    });
    expect(env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(env.ANTHROPIC_BASE_URL).toBeUndefined();
    expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBe("oauth");
    expect(env.CLAUDE_CONFIG_DIR).toBe("/Users/x/.studio/claude");
    expect(env.MCP_TOOL_TIMEOUT).toBe("60000");
  });

  it("is set, alone, when chosen; the subscription token is left out", () => {
    const env = buildClaudeEnv(PARENT, {
      configDir: "/Users/x/.studio/claude",
      oauthToken: "oauth",
      apiKey: KEY,
    });
    expect(env.ANTHROPIC_API_KEY).toBe(KEY);
    expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
    expect(env.ANTHROPIC_BASE_URL).toBeUndefined();
    expect(Object.keys(env).filter((k) => k.startsWith("ANTHROPIC_"))).toEqual([
      "ANTHROPIC_API_KEY",
    ]);
  });
});

describe("Anthropic prices", () => {
  it("prices a real Claude Code call like the CLI's own list price (1-hour cache writes at 2x)", () => {
    // real-structured-stream.jsonl: 2 in, 1205 written (1-hour TTL), 184 out on Opus 5.5; the CLI
    // reported costUSD 0.013328.
    const [usage] = readModelUsage(
      { "claude-opus-5-5": { inputTokens: 2, outputTokens: 184, cacheCreationInputTokens: 1205 } },
      {
        cache_creation_input_tokens: 1205,
        cache_creation: { ephemeral_1h_input_tokens: 1205, ephemeral_5m_input_tokens: 0 },
      },
    );
    expect(usage).toEqual({
      model: "claude-opus-5-5",
      inputTokens: 2,
      outputTokens: 184,
      cacheReadTokens: 0,
      cacheWriteTokens: 1205,
      cacheWrite1hTokens: 1205,
    });
    expect(anthropicCostUsd(usage as NonNullable<typeof usage>)).toBeCloseTo(0.013328, 9);
  });

  it("prices cache reads, 5-minute writes, dated ids and Haiku's long prompts; unknown models are unpriced", () => {
    const base = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
    expect(
      anthropicCostUsd({ ...base, model: "claude-sonnet-5-5", cacheReadTokens: 1_000_000 }),
    ).toBeCloseTo(0.1, 9);
    expect(
      anthropicCostUsd({ ...base, model: "claude-sonnet-4-6", cacheReadTokens: 1_000_000 }),
    ).toBeCloseTo(0.3, 9);
    expect(
      anthropicCostUsd({ ...base, model: "claude-opus-5-5", cacheWriteTokens: 1_000_000 }),
    ).toBeCloseTo(5, 9);
    expect(
      anthropicCostUsd({ ...base, model: "claude-haiku-4-5-20251001", outputTokens: 1_000_000 }),
    ).toBeCloseTo(5, 9);
    // Opus 5.5 is not Opus 5.
    expect(anthropicCostUsd({ ...base, model: "claude-opus-5", inputTokens: 1_000_000 })).toBe(5);
    expect(anthropicCostUsd({ ...base, model: "claude-opus-5-5", inputTokens: 1_000_000 })).toBe(4);
    expect(anthropicCostUsd({ ...base, model: "claude-haiku-5-5", inputTokens: 100_000 })).toBe(
      0.01,
    );
    expect(anthropicCostUsd({ ...base, model: "claude-haiku-5-5", inputTokens: 100_001 })).toBe(
      0.0500005,
    );
    expect(anthropicCostUsd({ ...base, model: "claude-next-9", inputTokens: 10 })).toBeNull();
  });
});

function recorderWithSink() {
  const sent: AiUsageRecordInput[] = [];
  const policy = new AiPolicy({ logger: silentLogger });
  const recorder = new AiUsageRecorder({
    api: {
      client: {
        workerAi: {
          reportUsage: async (input: { records: AiUsageRecordInput[] }) => {
            sent.push(...input.records);
            return { stored: input.records.length };
          },
        },
      } as never,
    },
    logger: silentLogger,
    policy,
    flushDelayMs: 60_000,
    now: () => new Date("2026-12-07T10:00:00Z"),
  });
  return { sent, recorder, policy };
}

describe("spend of calls on the key", () => {
  it("records one `anthropic` record per model with the table's cost", async () => {
    const { sent, recorder, policy } = recorderWithSink();
    recordClaudeSpend(
      recorder,
      { label: "chat-turn-abc" },
      {
        model: "claude-opus-5-5",
        usage: {
          inputTokens: 0,
          outputTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          costUsd: 0,
          durationMs: 0,
          durationApiMs: 0,
          wallMs: 0,
        },
        modelUsage: [
          {
            model: "claude-opus-5-5",
            inputTokens: 100,
            outputTokens: 50,
            cacheReadTokens: 1000,
            cacheWriteTokens: 200,
            cacheWrite1hTokens: 200,
          },
          {
            model: "claude-haiku-5-5",
            inputTokens: 10,
            outputTokens: 5,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            cacheWrite1hTokens: 0,
          },
        ],
      },
    );
    await recorder.flush();
    expect(sent).toEqual([
      expect.objectContaining({
        provider: "anthropic",
        model: "claude-opus-5-5",
        kind: "chat",
        inputTokens: 1300,
        cachedTokens: 1000,
        outputTokens: 50,
        costUsd: expect.closeTo((100 * 4 + 1000 * 0.2 + 200 * 8 + 50 * 20) / 1e6, 12),
        pricingVersion: "2026-12-07",
      }),
      expect.objectContaining({
        provider: "anthropic",
        model: "claude-haiku-5-5",
        costUsd: expect.closeTo((10 * 0.1 + 5 * 0.5) / 1e6, 12),
      }),
    ]);
    // It counts towards the month's budget at once.
    expect(policy.spentUsd()).toBeCloseTo(
      sent.reduce((n, r) => n + (r.costUsd ?? 0), 0),
      12,
    );
    await recorder.stop();
  });

  it("names the spend kind from the call's label", () => {
    expect(claudeSpendKind("chat-turn-1")).toBe("chat");
    expect(claudeSpendKind("reel-abc12345")).toBe("reel");
    expect(claudeSpendKind("self-test")).toBe("self");
    expect(claudeSpendKind("---")).toBe("claude");
  });
});

describe("errors on the key", () => {
  it("never carry the key, and a refused key is not the subscription's sign-in", () => {
    const auth = apiKeyCallError(
      new ClaudeError("auth", `Invalid API key ${KEY}`, { stderr: `401 ${KEY}` }),
      KEY,
    ) as ClaudeError;
    expect(auth.code).toBe("process");
    expect(auth.message).toContain("Anthropic API anahtarı reddedildi");
    expect(JSON.stringify({ m: auth.message, d: auth.details })).not.toContain(KEY);

    const other = apiKeyCallError(
      new ClaudeError("transient", `overloaded for ${KEY}`, { resultText: KEY }),
      KEY,
    ) as ClaudeError;
    expect(other.code).toBe("transient");
    expect(JSON.stringify({ m: other.message, d: other.details })).not.toContain(KEY);

    const plain = apiKeyCallError(new Error(`boom ${KEY}`), KEY) as Error;
    expect(plain.message).toBe("boom [anahtar]");
  });
});

// --- the runtime end to end, with a fake `claude` ------------------------------------------------

interface Captured {
  logs: string[];
  usage: AiUsageRecordInput[];
}

function capturingLogger(logs: string[]): Logger {
  const push =
    (level: string) =>
    (...args: unknown[]) =>
      logs.push(`${level} ${args.map(String).join(" ")}`);
  return {
    debug: push("debug"),
    info: push("info"),
    warn: push("warn"),
    error: push("error"),
  } as unknown as Logger;
}

function runtimeWith(opts: {
  claudeAuth?: WorkerAiSettings["claudeAuth"];
  key?: string | null;
  budget?: Partial<WorkerAiSettings["budget"]>;
}) {
  const fake = fakeClaude({ fixture: REAL_STREAM });
  const captured: Captured = { logs: [], usage: [] };
  const { api } = createFakeApi();
  const credentials: WorkerAiCredentials = {
    gemini: null,
    openai: null,
    anthropic: opts.key ? { apiKey: opts.key, models: ["claude-opus-5-5"] } : null,
  };
  const aiSettings: WorkerAiSettings = {
    claudeLimit: "ask",
    limitDecision: null,
    budget: {
      monthlyUsd: null,
      stopAtBudget: false,
      spentUsd: 0,
      monthStart: new Date(new Date().getFullYear(), new Date().getMonth(), 1).toISOString(),
      ...opts.budget,
    },
    ...(opts.claudeAuth ? { claudeAuth: opts.claudeAuth } : {}),
  };
  (api.client as unknown as Record<string, unknown>).workerAi = {
    credentials: async () => credentials,
    settings: async () => aiSettings,
    reportUsage: async (input: { records: AiUsageRecordInput[] }) => {
      captured.usage.push(...input.records);
      return { stored: input.records.length };
    },
  };
  const stateDir = mkdtempSync(path.join(tmpdir(), "claude-key-"));
  const config = loadConfig({ STUDIO_WORKER_ID: "mac", STUDIO_STATE_DIR: stateDir });
  const runtime = new AgentRuntime({
    config,
    settings: loadAgentSettings({
      STUDIO_CLAUDE_BIN: fake.bin,
      CLAUDE_CODE_OAUTH_TOKEN: "oauth-subscription",
      ANTHROPIC_API_KEY: "sk-ant-parent-should-never-pass",
    }),
    logger: capturingLogger(captured.logs),
    api,
    selfTest: async () => ({ state: "ok", message: "ok", checkedAt: NOW }),
    recheckIntervalMs: 0,
  });
  return { runtime, fake, captured };
}

const call = { label: "chat-turn", system: "s", content: [{ type: "text" as const, text: "x" }] };

describe("the runtime", () => {
  it("keeps the subscription exactly as before when the key is not chosen (even with a stored key)", async () => {
    const { runtime, fake, captured } = runtimeWith({ key: KEY });
    await runtime.start();
    expect(runtime.claudeAuthInUse()).toBe("subscription");
    await runtime.gate.call(call);
    const { env } = fake.recorded();
    expect(env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBe("oauth-subscription");
    await runtime.aiUsage.flush();
    expect(captured.usage).toEqual([]);
    expect(runtime.claudeAccount().plan).not.toBe("Anthropic API anahtarı");
    await runtime.stop();
  });

  it("stays on the subscription when the key is chosen but none is stored", async () => {
    const { runtime, fake, captured } = runtimeWith({ claudeAuth: "api_key", key: null });
    await runtime.start();
    expect(runtime.claudeAuthInUse()).toBe("subscription");
    await runtime.gate.call(call);
    expect(fake.recorded().env.ANTHROPIC_API_KEY).toBeUndefined();
    await runtime.aiUsage.flush();
    expect(captured.usage).toEqual([]);
    await runtime.stop();
  });

  it("gives the chosen key to the `claude` process only, records the spend and never logs the key", async () => {
    const { runtime, fake, captured } = runtimeWith({ claudeAuth: "api_key", key: KEY });
    await runtime.start();
    expect(runtime.claudeAuthInUse()).toBe("api_key");
    const res = await runtime.gate.call(call);
    expect(res.output).toMatchObject({ action: "none" });
    const { env } = fake.recorded();
    expect(env.ANTHROPIC_API_KEY).toBe(KEY);
    expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
    // Never in the worker's own environment.
    expect(process.env.ANTHROPIC_API_KEY).not.toBe(KEY);

    await runtime.aiUsage.flush();
    expect(captured.usage).toEqual([
      expect.objectContaining({
        provider: "anthropic",
        model: "claude-opus-5-5",
        kind: "chat",
        inputTokens: 2 + 1205,
        outputTokens: 184,
        costUsd: expect.closeTo(0.013328, 9),
      }),
    ]);
    expect(runtime.claudeAccount()).toMatchObject({
      status: "signed_in",
      plan: "Anthropic API anahtarı",
      email: null,
    });
    expect(captured.logs.join("\n")).not.toContain(KEY);
    expect(JSON.stringify(runtime.claudeAccount())).not.toContain(KEY);
    await runtime.stop();
  });

  it("refuses a call on the key once the budget is used up (bütçe dolunca dur)", async () => {
    const { runtime, fake, captured } = runtimeWith({
      claudeAuth: "api_key",
      key: KEY,
      budget: { monthlyUsd: 1, stopAtBudget: true, spentUsd: 1 },
    });
    await runtime.start();
    await expect(runtime.gate.call(call)).rejects.toBeInstanceOf(BudgetExceededError);
    expect(() => fake.recorded()).toThrow();
    await runtime.aiUsage.flush();
    expect(captured.usage).toEqual([]);
    await runtime.stop();
  });

  it("does not stop subscription calls at the budget (they are not billed per call)", async () => {
    const { runtime, fake } = runtimeWith({
      key: KEY,
      budget: { monthlyUsd: 1, stopAtBudget: true, spentUsd: 1 },
    });
    await runtime.start();
    await runtime.gate.call(call);
    expect(fake.recorded().env.ANTHROPIC_API_KEY).toBeUndefined();
    await runtime.stop();
  });
});
