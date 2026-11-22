/**
 * Customer chat (Faz 5): the worker sends the Gemini key + Flash model only when they change,
 * never removes an admin-set key it never sent, and records answered turns as spend.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AiUsageRecordInput } from "@studio/contract";
import { describe, expect, it } from "vitest";
import type { StudioApi } from "../src/api.ts";
import { silentLogger } from "../src/log.ts";
import { PortalSync } from "../src/portal/sync.ts";

const CLOUD = "https://social.example.test";
const TOKEN = "portal-test-publisher-token";

function setup(stateDir: string, settings: { key?: string; model: string }) {
  const puts: { geminiApiKey: string | null; model: string | null }[] = [];
  const usage = [
    {
      id: "m1",
      brandId: "brand-a",
      model: "gemini-2.5-flash",
      inputTokens: 1000,
      outputTokens: 200,
      occurredAt: "2026-11-22T10:00:00.000Z",
    },
    {
      id: "m2",
      brandId: "brand-a",
      model: "gemini-2.5-flash",
      inputTokens: 500,
      outputTokens: 50,
      occurredAt: "2026-11-22T10:05:00.000Z",
    },
  ];
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const url = new URL(String(input));
    if (new Headers(init?.headers).get("authorization") !== `Bearer ${TOKEN}`) {
      return new Response(null, { status: 401 });
    }
    const p = url.pathname.replace(/^\/v1\/portal/, "");
    if (p === "/brands") return Response.json({ items: [] });
    if (p === "/comments") return Response.json({ items: [], nextCursor: null, cursor: null });
    if (p === "/chat/config" && init?.method === "PUT") {
      puts.push(JSON.parse(String(init.body)));
      return Response.json({ hasKey: true, fingerprint: "x", model: "m", updatedAt: null });
    }
    if (p === "/chat/usage") {
      const after = url.searchParams.get("after");
      const start = after ? usage.findIndex((u) => `1:${u.id}` === after) + 1 : 0;
      const items = usage.slice(start);
      const last = items.at(-1);
      return Response.json({ items, nextCursor: null, cursor: last ? `1:${last.id}` : after });
    }
    return new Response(null, { status: 404 });
  };
  const records: AiUsageRecordInput[] = [];
  const api = {
    baseUrl: "http://127.0.0.1:8790",
    client: {
      workerPublishing: {
        config: async () => ({ cloud: { url: CLOUD, token: TOKEN }, syncRequestedAt: null }),
      },
      brands: { list: async () => ({ items: [], nextCursor: null }) },
      workerCustomerFeedback: {
        report: async () => ({ stored: 0, created: 0 }),
        outbox: async () => ({ replies: [], statuses: [] }),
        ackOutbox: async () => undefined,
      },
      workerAi: {
        reportUsage: async (input: { records: AiUsageRecordInput[] }) => {
          records.push(...input.records);
          return { stored: input.records.length };
        },
      },
    },
    downloadAsset: async () => {
      throw new Error("not used");
    },
  } as unknown as StudioApi;
  const live = {
    parentEnv: {} as Record<string, string | undefined>,
    geminiApiKey: settings.key,
    vault: undefined,
    geminiModels: {
      "gemini-flash-lite": "gemini-2.5-flash-lite",
      "gemini-flash": settings.model,
      "gemini-pro": "gemini-2.5-pro",
    },
  };
  const make = () =>
    new PortalSync({
      api,
      settings: live as never,
      logger: silentLogger,
      publisherFetch: fetch,
      stateDir,
    });
  return { make, puts, records, live, usage };
}

describe("portal chat sync", () => {
  it("sends the key and model once, again only when they change", async () => {
    const t = setup(mkdtempSync(path.join(tmpdir(), "portal-chat-")), {
      key: "AIzaKey-one-0123456789",
      model: "gemini-2.5-flash",
    });
    const sync = t.make();
    const first = await sync.tick();
    expect(first.errors).toEqual([]);
    expect(first.chat.configSent).toBe(true);
    expect(t.puts).toEqual([{ geminiApiKey: "AIzaKey-one-0123456789", model: "gemini-2.5-flash" }]);

    await sync.tick();
    await t.make().tick(); // restarted worker: remembers what it sent
    expect(t.puts).toHaveLength(1);

    t.live.geminiModels["gemini-flash"] = "gemini-3.8-flash";
    await sync.tick();
    expect(t.puts.at(-1)).toEqual({
      geminiApiKey: "AIzaKey-one-0123456789",
      model: "gemini-3.8-flash",
    });

    // The owner removed the key on the Mac: the cloud is told too.
    t.live.geminiApiKey = undefined;
    await sync.tick();
    expect(t.puts.at(-1)).toEqual({ geminiApiKey: null, model: "gemini-3.8-flash" });
  });

  it("never sends 'no key' if this Mac never sent one (an admin may have set it on the web)", async () => {
    const t = setup(mkdtempSync(path.join(tmpdir(), "portal-chat-")), {
      model: "gemini-2.5-flash",
    });
    await t.make().tick();
    expect(t.puts).toEqual([]);
  });

  it("records answered turns as customer-chat spend, once", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "portal-chat-"));
    const t = setup(dir, { key: "AIzaKey-one-0123456789", model: "gemini-2.5-flash" });
    const report = await t.make().tick();
    expect(report.chat.usage).toBe(2);
    expect(t.records).toHaveLength(2);
    expect(t.records[0]).toMatchObject({
      provider: "gemini",
      model: "gemini-2.5-flash",
      kind: "customer-chat",
      inputTokens: 1000,
      outputTokens: 200,
      occurredAt: "2026-11-22T10:00:00.000Z",
    });
    expect(t.records[0]?.costUsd).toBeGreaterThan(0);
    await t.make().tick(); // restart: the cursor was saved, nothing is counted twice
    expect(t.records).toHaveLength(2);
  });
});
