import { mkdtempSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { CLOUD_WORKER_FEATURES, MAC_WORKER_FEATURES } from "@studio/contract";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadAgentSettings } from "../src/agent.ts";
import { AgentRuntime, CLOUD_NO_CLAUDE } from "../src/agent-runtime.ts";
import { createStudioApi } from "../src/api.ts";
import { CLOUD_NO_AI_KEY, resolveChatRoute } from "../src/chat/turn.ts";
import type { ClaudeHealth } from "../src/claude/health.ts";
import { loadConfig, type WorkerConfig } from "../src/config.ts";
import { HubConnection, type HubProbeResult, isTlsError } from "../src/connection.ts";
import { CLOUD_STRUCTURED_NO_KEY, resolveStructuredRoute } from "../src/gemini/json-call.ts";
import { CLOUD_ENGINE_MAC_ONLY, cloudEngine } from "../src/generate/handler.ts";
import { type Logger, silentLogger } from "../src/log.ts";
import { MemoryOutbox } from "../src/outbox.ts";
import { probeHub, startWorker, workerFeatures } from "../src/worker.ts";
import { createFakeApi, NOW } from "./fake-api.ts";
import { fakeSocketFactory } from "./fake-socket.ts";

const tempStateDir = () => mkdtempSync(path.join(tmpdir(), "cloud-state-"));

afterEach(() => {
  vi.useRealTimers();
});

describe("cloud profile configuration", () => {
  it("reads the profile, the preference and a remote API address", () => {
    const c = loadConfig({
      STUDIO_WORKER_PROFILE: "cloud",
      STUDIO_API_URL: "https://studio.example.com/",
      STUDIO_WORKER_TOKEN: "swt_abc123",
    });
    expect(c.profile).toBe("cloud");
    expect(c.preference).toBe(0);
    expect(c.hubUrl).toBe("wss://studio.example.com/api/hub");
    expect(c.apiUrl).toBe("https://studio.example.com");
    expect(c.token).toBe("swt_abc123");

    const mac = loadConfig({ STUDIO_WORKER_PREFERENCE: "25" });
    expect(mac).toMatchObject({ profile: "mac", preference: 25 });
    expect(mac.hubUrl).toBe("ws://127.0.0.1:8787/api/hub");
    // An explicit hub address wins over the derived one.
    expect(
      loadConfig({ STUDIO_API_URL: "https://a.test", STUDIO_HUB_URL: "wss://b.test/api/hub" })
        .hubUrl,
    ).toBe("wss://b.test/api/hub");
    expect(() => loadConfig({ STUDIO_WORKER_PROFILE: "linux" })).toThrow();
  });

  it("announces the cloud features (paid voice-over only with a key) and the Mac's", () => {
    expect(workerFeatures("cloud", {})).toEqual([...CLOUD_WORKER_FEATURES]);
    expect(workerFeatures("cloud", { ELEVENLABS_API_KEY: "x" })).toContain("tts:paid");
    expect(workerFeatures("mac", {})).toEqual([...MAC_WORKER_FEATURES]);
    expect(workerFeatures("cloud", {})).not.toContain("engine:wecra");
    expect(workerFeatures("cloud", {})).not.toContain("ai:claude");
  });
});

describe("cloud worker runtime", () => {
  it("tries nothing of the Mac's and announces only what runs here", async () => {
    const config = loadConfig({
      STUDIO_WORKER_PROFILE: "cloud",
      STUDIO_WORKER_ID: "cloud-1",
      STUDIO_STATE_DIR: tempStateDir(),
      STUDIO_API_URL: "https://studio.example.com",
      STUDIO_WORKER_TOKEN: "swt_token",
    });
    const settings = loadAgentSettings({
      STUDIO_WORKER_PROFILE: "cloud",
      GEMINI_API_KEY: "fake-gemini-key",
      // A real self-test, sign-in probe or CLI look would fail differently on this path.
      STUDIO_CLAUDE_BIN: "/nonexistent/claude",
      STUDIO_GEMINI_BIN: "/nonexistent/gemini",
      STUDIO_GEMINI_MODE: "cli",
    });
    const lines: string[] = [];
    const logger: Logger = {
      debug: () => undefined,
      info: () => undefined,
      warn: (m: string) => lines.push(`warn ${m}`),
      error: (m: string) => lines.push(`error ${m}`),
    };
    const agent = new AgentRuntime({
      config,
      settings,
      logger,
      api: createFakeApi().api,
      recheckIntervalMs: 0,
    });
    const health = await agent.start();
    expect(health.message).toBe(CLOUD_NO_CLAUDE);
    expect(settings.geminiMode).toBe("api");
    expect(agent.geminiAccount()).toMatchObject({ status: "ready", mode: "api", cliVersion: null });
    expect(await agent.vision.available()).toBe(false);
    expect(agent.versionSuffix()).toBe("+cloud");
    // No error / warning storm for the missing Mac tools.
    expect(lines.filter((l) => l.startsWith("error"))).toEqual([]);

    const fake = fakeSocketFactory();
    const worker = startWorker({
      config,
      logger: silentLogger,
      socketFactory: fake.factory,
      outbox: new MemoryOutbox(),
      agent,
    });
    const socket = fake.last();
    expect(socket?.url).toBe("wss://studio.example.com/api/hub");
    expect(socket?.headers).toEqual({ Authorization: "Bearer swt_token" });
    socket?.simulateOpen();
    const hello = socket?.sent[0];
    expect(hello).toMatchObject({
      type: "hello",
      workerId: "cloud-1",
      preference: 0,
      features: [...CLOUD_WORKER_FEATURES],
    });
    if (hello?.type !== "hello") throw new Error("no hello");
    expect(hello.capabilities).toContain("content.generate");
    expect(hello.capabilities).toContain("chat.turn");
    expect(hello.capabilities).not.toContain("tool.install");
    expect(hello.capabilities).not.toContain("tool.uninstall");
    expect(hello.workerVersion).toMatch(/\+cloud$/);
    // The Mac's presence reports are never overwritten by the cloud worker.
    await vi.waitFor(() => expect(socket?.sent.length).toBeGreaterThanOrEqual(1));
    expect(
      socket?.sent.filter((m) =>
        ["worker.claude", "worker.gemini", "worker.providers", "worker.tools"].includes(m.type),
      ),
    ).toEqual([]);
    worker.stop();
  });
});

describe("cloud routes never choose Claude", () => {
  const signedOut: ClaudeHealth = { state: "unauthenticated", message: "yok", checkedAt: NOW };
  const okClaude: ClaudeHealth = { state: "ok", message: "açık", checkedAt: NOW };
  const gemini = {
    status: "ready" as const,
    mode: "api" as const,
    apiKeyConfigured: true,
    cliVersion: null,
    defaultModel: "gemini-flash-lite",
    detail: null,
    checkedAt: NOW,
  };

  it("chat: Gemini API, else OpenAI API, else a Turkish error", () => {
    const withGemini = loadAgentSettings({ STUDIO_WORKER_PROFILE: "cloud", GEMINI_API_KEY: "g" });
    for (const runModel of [null, "opus", "sonnet", "codex", "antigravity"]) {
      const route = resolveChatRoute({
        runModel,
        runEffort: null,
        settings: withGemini,
        claudeHealth: okClaude,
        geminiAccount: gemini,
      });
      expect(route.provider).toBe("gemini");
      if (route.provider === "gemini") expect(route.execution).toBe("api");
    }
    const openaiOnly = loadAgentSettings({ STUDIO_WORKER_PROFILE: "cloud" });
    openaiOnly.vault = { openai: { apiKey: "sk-test", models: [] } };
    expect(
      resolveChatRoute({
        runModel: null,
        runEffort: null,
        settings: openaiOnly,
        claudeHealth: okClaude,
        geminiAccount: { ...gemini, status: "not_configured" },
      }).provider,
    ).toBe("openai");
    const none = loadAgentSettings({ STUDIO_WORKER_PROFILE: "cloud" });
    expect(() =>
      resolveChatRoute({
        runModel: null,
        runEffort: null,
        settings: none,
        claudeHealth: okClaude,
        geminiAccount: { ...gemini, status: "not_configured" },
      }),
    ).toThrow(CLOUD_NO_AI_KEY);
  });

  it("structured calls: the Gemini API only", () => {
    const withGemini = loadAgentSettings({ STUDIO_WORKER_PROFILE: "cloud", GEMINI_API_KEY: "g" });
    for (const requestedModel of [undefined, "opus", "gemini-pro"]) {
      const route = resolveStructuredRoute({
        requestedModel,
        settings: withGemini,
        claudeHealth: okClaude,
      });
      expect(route.provider).toBe("gemini");
    }
    const none = loadAgentSettings({ STUDIO_WORKER_PROFILE: "cloud" });
    expect(() => resolveStructuredRoute({ settings: none, claudeHealth: signedOut })).toThrow(
      CLOUD_STRUCTURED_NO_KEY,
    );
    // The Mac's route is unchanged: Claude while signed in.
    const mac = loadAgentSettings({ GEMINI_API_KEY: "g" });
    expect(resolveStructuredRoute({ settings: mac, claudeHealth: okClaude }).provider).toBe(
      "claude",
    );
  });

  it("the default engine falls back to HTML; a chosen Wecra or the code engine never runs", () => {
    expect(cloudEngine({ engine: "wecra", engineSource: "default" }, true).engine).toBe("html");
    expect(() => cloudEngine({ engine: "wecra", engineSource: "requested" }, true)).toThrow(
      CLOUD_ENGINE_MAC_ONLY,
    );
    expect(() => cloudEngine({ engine: "wecra" }, true)).toThrow(CLOUD_ENGINE_MAC_ONLY);
    expect(() => cloudEngine({ engine: "code" }, true)).toThrow(CLOUD_ENGINE_MAC_ONLY);
    expect(cloudEngine({ engine: "svg" }, true).engine).toBe("svg");
    expect(cloudEngine({ engine: "wecra", engineSource: "default" }, false).engine).toBe("wecra");
  });
});

// --- the hub connection to a remote API --------------------------------------------------

const baseConfig: WorkerConfig = {
  hubUrl: "wss://studio.example.com/api/hub",
  token: "swt_secret",
  workerId: "cloud-test",
  concurrency: 1,
  lightConcurrency: 0,
  heartbeatIntervalMs: 15_000,
  shutdownTimeoutMs: 1000,
  stateDir: "/nonexistent",
  backoff: { baseMs: 100, maxMs: 1000, jitter: 0 },
  pingIntervalMs: 5000,
  logLevel: "error",
};

function connection(options: {
  pongTimeoutMs?: number;
  probe?: () => Promise<HubProbeResult>;
  logger?: Logger;
}) {
  const fake = fakeSocketFactory();
  const conn = new HubConnection({
    url: baseConfig.hubUrl,
    token: baseConfig.token,
    workerId: "cloud-test",
    capabilities: ["demo.echo"],
    backoff: baseConfig.backoff,
    pingIntervalMs: 5000,
    socketFactory: fake.factory,
    authRetryMs: 60_000,
    onMessage: () => undefined,
    ...options,
  });
  return { fake, conn };
}

describe("remote hub connection", () => {
  it("sends the swt_ token on wss:// and preference / features in hello", () => {
    vi.useFakeTimers();
    const fake = fakeSocketFactory();
    const worker = startWorker({
      config: { ...baseConfig, profile: "cloud", preference: 0 },
      logger: silentLogger,
      socketFactory: fake.factory,
      outbox: new MemoryOutbox(),
    });
    expect(fake.last()?.url).toBe("wss://studio.example.com/api/hub");
    expect(fake.last()?.headers).toEqual({ Authorization: "Bearer swt_secret" });
    fake.last()?.simulateOpen();
    expect(fake.last()?.sent[0]).toMatchObject({
      type: "hello",
      preference: 0,
      features: [...CLOUD_WORKER_FEATURES],
    });
    worker.stop();
  });

  it("detects a half-open connection and reconnects", () => {
    vi.useFakeTimers();
    const { fake, conn } = connection({ pongTimeoutMs: 12_000 });
    conn.start();
    fake.last()?.simulateOpen();
    // Pings go out; the hub answers the first.
    vi.advanceTimersByTime(5000);
    expect(fake.last()?.sent.filter((m) => m.type === "ping")).toHaveLength(1);
    fake.last()?.simulateMessage({ type: "pong", ts: 1 });
    vi.advanceTimersByTime(10_000);
    expect(fake.sockets).toHaveLength(1);
    // Silence past the timeout: the socket is dropped without a close event, then reconnected.
    vi.advanceTimersByTime(5000);
    expect(fake.sockets[0]?.closed).toBe(true);
    expect(conn.state).toBe("waiting");
    vi.advanceTimersByTime(100);
    expect(fake.sockets).toHaveLength(2);
    conn.stop();
  });

  it("waits the auth retry after the token was revoked (4004), with one clear error", () => {
    vi.useFakeTimers();
    const errors: string[] = [];
    const logger: Logger = { ...silentLogger, error: (m: string) => errors.push(m) };
    const { fake, conn } = connection({ logger });
    conn.start();
    fake.last()?.simulateOpen();
    fake.last()?.simulateClose(4004, "worker token revoked");
    vi.advanceTimersByTime(59_999);
    expect(fake.sockets).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(fake.sockets).toHaveLength(2);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain("revoked");
    // A second refusal in a row: no new full error, still the long wait.
    fake.last()?.simulateClose(4004, "worker token revoked");
    vi.advanceTimersByTime(60_000);
    expect(fake.sockets).toHaveLength(3);
    expect(errors).toHaveLength(1);
    conn.stop();
  });

  it("asks the API why the socket did not open: a refused token waits, anything else backs off", async () => {
    vi.useFakeTimers();
    let answer: HubProbeResult = { kind: "unauthorized", detail: "HTTP 401" };
    const errors: string[] = [];
    const logger: Logger = { ...silentLogger, error: (m: string) => errors.push(m) };
    const { fake, conn } = connection({ probe: async () => answer, logger });
    conn.start();
    fake.last()?.simulateClose(1006);
    await vi.advanceTimersByTimeAsync(1000);
    expect(fake.sockets).toHaveLength(1);
    expect(errors[0]).toContain("HTTP 401");
    await vi.advanceTimersByTimeAsync(59_000);
    expect(fake.sockets).toHaveLength(2);

    answer = { kind: "unreachable", detail: "ECONNREFUSED" };
    fake.last()?.simulateClose(1006);
    // The ordinary backoff (second attempt: 200 ms), not the auth wait.
    await vi.advanceTimersByTimeAsync(200);
    expect(fake.sockets).toHaveLength(3);
    conn.stop();
  });

  it("treats a TLS error on open as a long wait", () => {
    vi.useFakeTimers();
    const errors: string[] = [];
    const logger: Logger = { ...silentLogger, error: (m: string) => errors.push(m) };
    const { fake, conn } = connection({ logger });
    conn.start();
    const socket = fake.last() as unknown as {
      events: { onError(e: unknown): void };
      simulateClose(code?: number): void;
    };
    socket.events.onError({
      error: { message: "fetch failed", cause: { code: "CERT_HAS_EXPIRED" } },
    });
    socket.simulateClose(1006);
    expect(errors[0]).toContain("TLS");
    vi.advanceTimersByTime(1000);
    expect(fake.sockets).toHaveLength(1);
    vi.advanceTimersByTime(59_000);
    expect(fake.sockets).toHaveLength(2);
    conn.stop();
  });

  it("recognises TLS errors", () => {
    expect(
      isTlsError(new TypeError("fetch failed", { cause: { code: "DEPTH_ZERO_SELF_SIGNED_CERT" } })),
    ).toBe(true);
    expect(isTlsError(new Error("unable to verify the first certificate"))).toBe(true);
    expect(isTlsError(new TypeError("fetch failed", { cause: { code: "ECONNREFUSED" } }))).toBe(
      false,
    );
  });
});

describe("HTTP side against a fake API server", () => {
  let server: Server | undefined;
  afterEach(async () => {
    await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
    server = undefined;
  });

  async function fakeApi(handler: (req: IncomingMessage) => { status: number; body?: string }) {
    const seen: IncomingMessage[] = [];
    server = createServer((req, res) => {
      seen.push(req);
      const { status, body } = handler(req);
      res.writeHead(status, { "content-type": "application/json" });
      res.end(body ?? "{}");
    });
    await new Promise<void>((resolve) => server?.listen(0, "127.0.0.1", () => resolve()));
    const { port } = server.address() as AddressInfo;
    return { base: `http://127.0.0.1:${port}`, seen };
  }

  it("probes /api/hub with the token: 401 is refused, 426 is accepted", async () => {
    const api = await fakeApi((req) =>
      req.headers.authorization === "Bearer swt_good" ? { status: 426 } : { status: 401 },
    );
    expect(await probeHub({ apiBase: api.base, token: "swt_good" })).toMatchObject({ kind: "ok" });
    expect(await probeHub({ apiBase: api.base, token: "swt_bad" })).toMatchObject({
      kind: "unauthorized",
    });
    expect(api.seen.map((r) => r.url)).toEqual(["/api/hub", "/api/hub"]);
  });

  it("reports an unreachable API", async () => {
    const api = await fakeApi(() => ({ status: 200 }));
    await new Promise<void>((resolve) => server?.close(() => resolve()));
    server = undefined;
    expect(await probeHub({ apiBase: api.base, token: "swt_x", timeoutMs: 2000 })).toMatchObject({
      kind: "unreachable",
    });
  });

  it("sends the swt_ token on every HTTP call", async () => {
    const api = await fakeApi(() => ({ status: 200, body: "x" }));
    const client = createStudioApi({ baseUrl: `${api.base}/`, workerToken: "swt_http" });
    await client.downloadAsset("ast_1");
    expect(api.seen[0]?.headers.authorization).toBe("Bearer swt_http");
    expect(api.seen[0]?.url).toBe("/api/assets/ast_1/content");
  });
});
