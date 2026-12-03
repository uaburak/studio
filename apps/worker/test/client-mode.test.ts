/**
 * The agent in a customer conversation (`conversation.audience === "client"`, client-chat.ts):
 * only the customer tools are offered and run, its own system prompt and context (nothing
 * internal), no web tools, and every API call names the run (`X-Studio-Run`) so the API keeps it
 * to its own turn API. The owner's chat is unchanged.
 */
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Job, Message, TurnContext } from "@studio/contract";
import { describe, expect, it } from "vitest";
import { type AgentDeps, loadAgentSettings } from "../src/agent.ts";
import { createStudioApi } from "../src/api.ts";
import {
  buildChatContext,
  CHAT_SYSTEM_PROMPT,
  CLIENT_CHAT_SYSTEM_PROMPT,
} from "../src/chat/prompt.ts";
import { CLIENT_TOOLS, STUDIO_TOOLS, StudioToolExecutor } from "../src/chat/tools.ts";
import { createChatTurnHandler } from "../src/chat/turn.ts";
import { TurnWriter } from "../src/chat/writer.ts";
import { ClaudeGate } from "../src/claude/gate.ts";
import type { ClaudeCallOptions, ClaudeCallResult, ClaudeRunner } from "../src/claude/runner.ts";
import { silentLogger } from "../src/log.ts";
import type { JobContext } from "../src/registry.ts";
import { createFakeApi, fakeBrand, fakeRun, NOW } from "./fake-api.ts";

/** What a customer-mode agent must never be offered. */
const OWNER_ONLY = [
  "generate_post",
  "generate_reel",
  "revise_post",
  "generate_ai_image",
  "upgrade_product_photo",
  "fill_post_slot",
  "accept_and_generate_plan",
  "propose_plan",
  "approve_content",
  "schedule_content",
  "schedule_plan",
  "publish_now",
  "create_brand",
  "analyze_brand",
  "set_conversation_brand",
  "ask_user",
  "list_contents",
  "get_content",
  "get_brand_profile",
  "list_social_accounts",
];

function message(overrides: Partial<Message> = {}): Message {
  return {
    id: "msg_1",
    conversationId: "conv_1",
    role: "user",
    status: "complete",
    runId: null,
    parts: [{ type: "text", text: "Bu haftaki postlar ne zaman çıkacak?" }],
    mentions: [],
    authorKind: "client",
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

function clientContext(overrides: Partial<TurnContext> = {}): TurnContext {
  return {
    run: fakeRun(),
    conversation: {
      id: "conv_1",
      brandId: "brand_1",
      title: "",
      status: "active",
      activeRunId: "run_1",
      lastSeq: 1,
      agentSession: null,
      audience: "client",
      clientWaitingSince: NOW,
      lastActivityAt: NOW,
      createdAt: NOW,
      updatedAt: NOW,
    },
    brand: fakeBrand(),
    brandProfile: null,
    messages: [
      message({
        id: "msg_0",
        authorKind: "agency",
        parts: [{ type: "text", text: "Merhaba, ajanstan yazıyoruz." }],
      }),
      message(),
    ],
    messagesTruncated: false,
    assets: [],
    openPlan: null,
    assistantMessage: null,
    aliases: [],
    messageCount: 2,
    ...overrides,
  };
}

function executor(audience?: "client") {
  const { api, state } = createFakeApi({ context: clientContext() });
  const calls: { method: string; args: unknown[] }[] = [];
  const turns = api.client.workerTurns as unknown as Record<string, unknown>;
  turns.client = {
    contents: async (...args: unknown[]) => {
      calls.push({ method: "contents", args });
      return {
        items: [
          {
            id: "cnt_1",
            brandId: "brand_1",
            type: "post",
            title: "Hasat duyurusu",
            caption: "Hasat başladı!",
            state: "scheduled",
            mode: "info",
            version: 1,
            contentHash: "a".repeat(64),
            slideCount: 1,
            coverAssetId: null,
            sharedAt: NOW,
            decidedAt: null,
            scheduledAt: "2026-11-20T09:00:00.000Z",
            publishedAt: null,
          },
        ],
        nextCursor: null,
      };
    },
    revision: async (...args: unknown[]) => {
      calls.push({ method: "revision", args });
      return { kind: "changes_requested", feedbackId: "fb_1" };
    },
  };
  // Any owner tool would end up here: count it.
  const contents = api.client.contents as unknown as Record<string, unknown>;
  contents.list = async (...args: unknown[]) => {
    calls.push({ method: "owner:contents.list", args });
    return { items: [], nextCursor: null };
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
    ...(audience ? { audience } : {}),
  });
  return { ex, state, calls, writer };
}

describe("customer-mode tools", () => {
  it("offers only the customer tools, in every provider shape", () => {
    const { ex } = executor("client");
    const names = CLIENT_TOOLS.map((t) => t.name).sort();
    expect([...ex.toolNames()].sort()).toEqual(names);
    expect(
      ex
        .mcpTools()
        .map((t) => t.name)
        .sort(),
    ).toEqual(names);
    expect(
      ex
        .geminiFunctionDeclarations()
        .map((t) => t.name)
        .sort(),
    ).toEqual(names);
    for (const owner of OWNER_ONLY) expect(ex.toolNames()).not.toContain(owner);
  });

  it("keeps the owner's tools unchanged (and no customer tools there)", () => {
    const { ex } = executor();
    expect(ex.toolNames()).toEqual(STUDIO_TOOLS.map((t) => t.name));
    for (const t of CLIENT_TOOLS) expect(ex.toolNames()).not.toContain(t.name);
  });

  it("refuses an owner tool by name without calling the API or writing a step", async () => {
    const { ex, state, calls } = executor("client");
    for (const name of ["generate_post", "mcp__studio__approve_content", "list_contents"]) {
      const out = await ex.execute(name, { brief: "x", contentId: "cnt_1" });
      expect(out.isError).toBe(true);
      expect(out.data.error).toBe("Müşteri sohbetinde bu araç kullanılamaz.");
    }
    expect(calls).toEqual([]);
    expect(state.opsCalls).toEqual([]);
  });

  it("reads posts, records a revision and passes a note to the agency", async () => {
    const { ex, state, calls, writer } = executor("client");
    const posts = await ex.execute("client_list_posts", { state: "scheduled" });
    expect(posts.isError).toBe(false);
    expect((posts.data.posts as { contentId: string }[])[0]?.contentId).toBe("cnt_1");
    expect(calls[0]?.method).toBe("contents");
    expect(calls[0]?.args.slice(0, 2)).toEqual(["run_1", { limit: 20, state: "scheduled" }]);

    const rev = await ex.execute("request_revision", {
      contentId: "cnt_1",
      request: "Logo daha büyük olsun",
    });
    expect(rev.data).toEqual({ ok: true, recordedAs: "changes_requested" });
    expect(calls[1]?.method).toBe("revision");
    expect(calls[1]?.args.slice(0, 2)).toEqual([
      "run_1",
      { contentId: "cnt_1", body: "Logo daha büyük olsun" },
    ]);

    const note = await ex.execute("note_to_agency", {
      note: "Aralık kampanyası için toplantı istiyor.",
    });
    expect(note.isError).toBe(false);
    await writer.flush();
    const card = state.parts.find(
      (p) => p.type === "progress" && p.stepId.startsWith("agency-note"),
    );
    expect(card).toMatchObject({
      label: "Ajansa iletildi",
      state: "done",
      detail: "Aralık kampanyası için toplantı istiyor.",
    });
    // Never an owner card in a customer conversation.
    expect(state.parts.some((p) => p.type === "consent" || p.type === "question")).toBe(false);
  });

  it("does not run customer tools in the owner's chat", async () => {
    const { ex, calls } = executor();
    const out = await ex.execute("client_list_posts", {});
    expect(out.isError).toBe(true);
    expect(calls).toEqual([]);
  });
});

describe("customer-mode prompt", () => {
  it("talks to the customer, with nothing internal in the context", () => {
    expect(CLIENT_CHAT_SYSTEM_PROMPT).toContain("MÜŞTERİSİYLE");
    expect(CLIENT_CHAT_SYSTEM_PROMPT).toContain("maliyet");
    expect(CLIENT_CHAT_SYSTEM_PROMPT).not.toBe(CHAT_SYSTEM_PROMPT);
    const brand = { ...fakeBrand(), defaultEngine: "wecra" } as TurnContext["brand"];
    const text = buildChatContext({
      context: clientContext({ brand }),
      now: new Date(NOW),
      brands: [],
      images: [],
    });
    expect(text).toContain("### Müşteri");
    expect(text).toContain("### Ajans ekibi");
    expect(text).toContain("client_list_posts");
    expect(text).not.toContain("slug:");
    expect(text).not.toContain("<marka_profili");
    expect(text).not.toContain("propose_plan");
  });
});

describe("customer-mode API calls", () => {
  it("names the run on every call", async () => {
    const seen: Headers[] = [];
    const fetchSpy: typeof fetch = async (_input, init) => {
      seen.push(new Headers(init?.headers));
      return new Response(JSON.stringify({ items: [], nextCursor: null }), {
        headers: { "content-type": "application/json" },
      });
    };
    const api = createStudioApi({ baseUrl: "http://api.test", workerToken: "t", fetch: fetchSpy });
    await api.client.brands.list({}).catch(() => undefined);
    expect(seen[0]?.get("X-Studio-Run")).toBeNull();
    const scoped = api.forRun?.("run_42");
    await scoped?.client.brands.list({}).catch(() => undefined);
    expect(seen[1]?.get("X-Studio-Run")).toBe("run_42");
    expect(seen[1]?.get("authorization")).toBe("Bearer t");
  });
});

// --- end to end through the chat turn handler ---------------------------------------------------

function result(text: string): ClaudeCallResult {
  return {
    output: null,
    text,
    model: "claude-opus-5-5",
    cliVersion: "2.1.292",
    sessionId: "sess_c1",
    usage: { inputTokens: 1, outputTokens: 1, costUsd: 0, durationMs: 1 },
    rateLimit: undefined,
  } as ClaudeCallResult;
}

/** tools/list then tools/call on the run's MCP server, as Claude Code would. */
async function mcp(configFile: string, call?: { name: string; args: Record<string, unknown> }) {
  const cfg = JSON.parse(readFileSync(configFile, "utf8")) as {
    mcpServers: { studio: { url: string; headers: Record<string, string> } };
  };
  const srv = cfg.mcpServers.studio;
  const post = async (body: unknown, session?: string) => {
    const res = await fetch(srv.url, {
      method: "POST",
      headers: {
        ...srv.headers,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        ...(session ? { "mcp-session-id": session } : {}),
      },
      body: JSON.stringify(body),
    });
    const text = await res.text();
    const json = res.headers.get("content-type")?.includes("text/event-stream")
      ? JSON.parse(
          text
            .split("\n")
            .find((l) => l.startsWith("data: "))
            ?.slice(6) ?? "{}",
        )
      : text
        ? JSON.parse(text)
        : null;
    return { res, json };
  };
  const init = await post({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: { protocolVersion: "2025-06-18" },
  });
  const session = init.res.headers.get("mcp-session-id") ?? undefined;
  await post({ jsonrpc: "2.0", method: "notifications/initialized" }, session);
  const list = await post({ jsonrpc: "2.0", id: 2, method: "tools/list" }, session);
  const tools = (list.json as { result: { tools: { name: string }[] } }).result.tools.map(
    (t) => t.name,
  );
  let called: { isError: boolean; text: string } | undefined;
  if (call) {
    const out = await post(
      {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: call.name, arguments: call.args },
      },
      session,
    );
    // An unknown tool is a JSON-RPC error, a refused one an `isError` result: both refuse it.
    const body = out.json as {
      result?: { content: { text?: string }[]; isError?: boolean };
      error?: { message: string };
    };
    called = body.result
      ? { isError: Boolean(body.result.isError), text: body.result.content[0]?.text ?? "" }
      : { isError: true, text: body.error?.message ?? "" };
  }
  return { tools, called };
}

function jobContext(): JobContext {
  const job: Job = {
    id: "job_1",
    type: "chat.turn",
    status: "running",
    payload: { conversationId: "conv_1", runId: "run_1" },
    createdAt: NOW,
    updatedAt: NOW,
  };
  return {
    jobId: "job_1",
    job,
    attempt: 1,
    workerId: "mac",
    signal: new AbortController().signal,
    progress: () => {},
    log: () => {},
  };
}

describe("customer-mode turn", () => {
  it("runs Claude with the customer prompt, the customer tools only and no web access", async () => {
    const { api, state } = createFakeApi({ context: clientContext() });
    const seen: ClaudeCallOptions[] = [];
    let listed: string[] = [];
    let refused: { isError: boolean; text: string } | undefined;
    const runner: ClaudeRunner = async (options) => {
      seen.push(options);
      const out = await mcp(options.agent?.mcpConfigFile ?? "", {
        name: "generate_post",
        args: { brief: "Yeni post üret" },
      });
      listed = out.tools;
      refused = out.called;
      options.onTextDelta?.("Bu isteğinizi ajansa iletiyorum.");
      return result("Bu isteğinizi ajansa iletiyorum.");
    };
    const deps: AgentDeps = {
      api,
      gate: new ClaudeGate({ runner }),
      settings: loadAgentSettings({}),
      logger: silentLogger,
      health: () => ({ state: "ok", message: "ok", checkedAt: NOW }),
      stateDir: mkdtempSync(path.join(tmpdir(), "worker-client-")),
      now: () => new Date("2026-11-16T09:00:00Z"),
      skills: async () => [{ name: "gizli", description: "iç beceri", body: "x" }] as never,
    };
    await createChatTurnHandler(deps).run(
      { conversationId: "conv_1", runId: "run_1" },
      jobContext(),
    );
    expect(seen[0]?.system).toBe(CLIENT_CHAT_SYSTEM_PROMPT);
    expect(seen[0]?.webAccess).toBe(false);
    expect(listed.sort()).toEqual(CLIENT_TOOLS.map((t) => t.name).sort());
    expect(refused?.isError).toBe(true);
    expect(state.completed).toHaveLength(1);
    expect(state.parts.some((p) => p.type === "consent" || p.type === "question")).toBe(false);
  });

  it("does not answer /usage in a customer conversation", async () => {
    const ctx = clientContext({
      messages: [message({ parts: [{ type: "text", text: "/usage" }] })],
    });
    const { api } = createFakeApi({ context: ctx });
    let modelCalled = false;
    const deps: AgentDeps = {
      api,
      gate: new ClaudeGate({
        runner: async (options) => {
          modelCalled = true;
          options.onTextDelta?.("Size nasıl yardımcı olabilirim?");
          return result("Size nasıl yardımcı olabilirim?");
        },
      }),
      settings: loadAgentSettings({}),
      logger: silentLogger,
      health: () => ({ state: "ok", message: "ok", checkedAt: NOW }),
      stateDir: mkdtempSync(path.join(tmpdir(), "worker-client-")),
      now: () => new Date("2026-11-16T09:00:00Z"),
    };
    const out = await createChatTurnHandler(deps).run(
      { conversationId: "conv_1", runId: "run_1" },
      jobContext(),
    );
    expect(modelCalled).toBe(true);
    expect(out.provider).not.toBe("system");
  });
});
