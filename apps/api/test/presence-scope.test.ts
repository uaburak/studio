import { WorkerPresence } from "@studio/contract";
import { describe, expect, it } from "vitest";
import { scopedPresence } from "../src/lib/presence-scope.ts";

/*
 * What an Admin sees of the owner's workers (streams and GET /api/workers/presence): enough for
 * "the agent can answer" and the model menu, nothing that names the owner's machines, accounts,
 * usage, tools or other brands' jobs.
 */

const at = "2026-11-28T10:00:00.000Z";

const full: WorkerPresence = WorkerPresence.parse({
  online: true,
  lastSeenAt: at,
  workers: [
    {
      workerId: "Burak-MacBook-Pro.local",
      workerVersion: "1.2.3",
      capabilities: ["chat.turn", "content.generate"],
      concurrency: 2,
      connectedAt: at,
      lastSeenAt: at,
      draining: false,
      preference: 10,
      features: ["claude"],
    },
  ],
  currentJobs: [{ id: "job-of-another-brand", type: "content.generate", brandId: "brand-b" }],
  queueLength: 4,
  usage: { windows: [], source: "claude-cli", observedAt: at },
  claude: {
    status: "signed_in",
    email: "sahip@example.com",
    plan: "Claude Max",
    cliVersion: "2.0.0",
    loginUrl: null,
    detail: "Giriş yapıldı",
    displayName: "Burak",
    limit: null,
    checkedAt: at,
  },
  gemini: {
    status: "ready",
    mode: "api",
    apiKeyConfigured: true,
    keySource: "vault",
    cliVersion: "0.9",
    defaultModel: "gemini-flash",
    detail: "Hazır",
    checkedAt: at,
  },
  providers: [
    {
      provider: "codex",
      state: "ready",
      account: "ChatGPT hesabı (sahip@example.com)",
      cliVersion: "1.0",
      defaultModel: "gpt-5",
      models: ["gpt-5"],
      loginUrl: null,
      tools: true,
      detail: "ChatGPT hesabıyla",
      checkedAt: at,
    },
  ],
  tools: [],
});

describe("scopedPresence", () => {
  it("keeps readiness and drops the owner's infrastructure", () => {
    const scoped = WorkerPresence.parse(scopedPresence(full));
    expect(scoped.online).toBe(true);
    expect(scoped.workers).toEqual([
      {
        workerId: "worker-1",
        capabilities: ["chat.turn", "content.generate"],
        concurrency: 2,
        connectedAt: at,
        lastSeenAt: at,
        draining: false,
        features: ["claude"],
      },
    ]);
    expect(scoped.currentJobs).toEqual([]);
    expect(scoped.queueLength).toBe(0);
    expect(scoped.usage).toBeUndefined();
    expect(scoped.tools).toBeUndefined();
    expect(scoped.claude?.status).toBe("signed_in");
    expect(scoped.gemini?.status).toBe("ready");
    expect(scoped.providers?.[0]).toMatchObject({ provider: "codex", state: "ready", tools: true });
    const text = JSON.stringify(scoped);
    for (const secret of [
      "Burak-MacBook-Pro",
      "1.2.3",
      "sahip@example.com",
      "Claude Max",
      "Burak",
      "vault",
      "job-of-another-brand",
      "ChatGPT hesabı",
    ]) {
      expect(text).not.toContain(secret);
    }
  });

  it("works with an offline, empty presence", () => {
    const scoped = scopedPresence({
      online: false,
      lastSeenAt: null,
      workers: [],
      currentJobs: [],
      queueLength: 0,
    });
    expect(WorkerPresence.parse(scoped)).toEqual({
      online: false,
      lastSeenAt: null,
      workers: [],
      currentJobs: [],
      queueLength: 0,
    });
  });
});
