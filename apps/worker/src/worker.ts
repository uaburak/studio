import path from "node:path";
import { CLOUD_WORKER_FEATURES, MAC_WORKER_FEATURES, type WorkerCommand } from "@studio/contract";
import { type AgentRuntime, AI_JOB_TYPES } from "./agent-runtime.ts";
import { apiBaseFromHubUrl, createStudioApi } from "./api.ts";
import type { WorkerConfig, WorkerProfile } from "./config.ts";
import {
  type ConnectionState,
  describeError,
  HubConnection,
  type HubProbeResult,
  isTlsError,
} from "./connection.ts";
import { demoEcho } from "./jobs/demo-echo.ts";
import type { Logger } from "./log.ts";
import { MirrorLoop } from "./mirror/loop.ts";
import { FileOutbox, type Outbox } from "./outbox.ts";
import { JobRegistry } from "./registry.ts";
import { JobRunner } from "./runner.ts";
import { nodeSocketFactory, type SocketFactory } from "./socket.ts";
import type { ToolService } from "./tools/service.ts";
import { encodableUsageFrame } from "./usage-report.ts";

export const WORKER_VERSION = "0.1.0";

/**
 * What this worker announces in `hello.features` (contract worker-features.ts): the Mac's
 * worker everything the Mac has; the cloud worker the HTML / SVG engines and API-key AI, plus
 * paid voice-over when an ElevenLabs key is set.
 */
export function workerFeatures(
  profile: WorkerProfile,
  env: NodeJS.ProcessEnv = process.env,
  platform: string = process.platform,
): string[] {
  if (profile === "mac") {
    // The desktop host on Windows: everything but the macOS-only parts (the code engine's
    // `sandbox-exec`, Apple Vision), so the hub never routes those jobs to it.
    if (platform === "win32")
      return MAC_WORKER_FEATURES.filter((f) => f !== "engine:code" && f !== "vision:apple");
    return [...MAC_WORKER_FEATURES];
  }
  const out: string[] = [...CLOUD_WORKER_FEATURES];
  if (env.ELEVENLABS_API_KEY?.trim()) out.push("tts:paid");
  return out;
}

/**
 * Why the hub socket did not open, from an HTTP look at `/api/hub` with the same token: 401 is
 * a refused token, 426 ("expected WebSocket upgrade") means the token was accepted.
 */
export async function probeHub(options: {
  apiBase: string;
  token: string | undefined;
  fetch?: typeof globalThis.fetch;
  timeoutMs?: number;
}): Promise<HubProbeResult> {
  const doFetch = options.fetch ?? globalThis.fetch.bind(globalThis);
  try {
    const res = await doFetch(`${options.apiBase.replace(/\/$/, "")}/api/hub`, {
      headers: options.token ? { Authorization: `Bearer ${options.token}` } : {},
      signal: AbortSignal.timeout(options.timeoutMs ?? 10_000),
    });
    await res.body?.cancel().catch(() => undefined);
    if (res.status === 401) return { kind: "unauthorized", detail: "HTTP 401" };
    if (res.status === 426) return { kind: "ok", detail: "the API accepted the token" };
    return { kind: "other", detail: `HTTP ${res.status} from /api/hub` };
  } catch (error) {
    const detail = describeError(error);
    return { kind: isTlsError(error) ? "tls" : "unreachable", detail };
  }
}

/**
 * The job types this worker can run: `demo.echo`, the tool installs (`tool.install`,
 * `tool.uninstall`, always: a fresh Mac installs Claude Code with them), plus `chat.turn` and
 * `content.generate` when an agent runtime (Claude / Gemini) is given.
 */
export function createDefaultRegistry(
  agent?: AgentRuntime,
  tools?: ToolService | null,
): JobRegistry {
  const registry = new JobRegistry().register("demo.echo", demoEcho);
  if (tools) {
    registry
      .register("tool.install", tools.installHandler())
      .register("tool.uninstall", tools.uninstallHandler());
  }
  return agent ? agent.register(registry) : registry;
}

export interface StartWorkerOptions {
  config: WorkerConfig;
  logger: Logger;
  socketFactory?: SocketFactory;
  registry?: JobRegistry;
  /**
   * AI-backed handlers. Readiness decides which job types are announced; on a
   * change the worker reconnects to announce the new set.
   */
  agent?: AgentRuntime;
  /** Defaults to a FileOutbox in `config.stateDir`. */
  outbox?: Outbox;
  /** The tool manager (main.ts: the real one, tools under STUDIO_TOOLS_DIR); absent: none. */
  tools?: ToolService | null;
  onStateChange?: (state: ConnectionState) => void;
  /**
   * The Mac's mirror loop (mirror/loop.ts): `true` makes one against this worker's API (main.ts
   * on the Mac; it stays idle until mirroring is configured), a loop is used as given. Absent /
   * false: none (the cloud worker, tests).
   */
  mirror?: boolean | MirrorLoop;
}

export interface RunningWorker {
  readonly connection: HubConnection;
  readonly runner: JobRunner;
  readonly state: ConnectionState;
  /** Work in hand: a running job or a result the hub has not acknowledged (idle-exit.ts). */
  readonly busy: boolean;
  /** Graceful: hand back running jobs, flush results, then disconnect. */
  shutdown(): Promise<void>;
  /** Immediate disconnect (no hand-back). */
  stop(): void;
}

/** Wire config + registry + runner + hub connection together and start connecting. */
export function startWorker(options: StartWorkerOptions): RunningWorker {
  const { config, logger } = options;
  const agent = options.agent;
  const cloud = config.profile === "cloud";
  // The cloud worker installs nothing (no `tool.install` / `tool.uninstall`): it has no Mac.
  const tools = cloud ? null : (options.tools ?? null);
  const registry = options.registry ?? createDefaultRegistry(agent, tools);
  const aiTypes = new Set<string>(AI_JOB_TYPES);
  const baseTypes = registry.types().filter((t) => !agent || !aiTypes.has(t));
  const outbox =
    options.outbox ?? new FileOutbox(path.join(config.stateDir, "outbox.json"), { logger });
  let connection: HubConnection | undefined;
  let usageUnsupported = false;
  const mirror =
    options.mirror instanceof MirrorLoop
      ? options.mirror
      : options.mirror && !cloud
        ? new MirrorLoop({
            api: createStudioApi({
              baseUrl: config.apiUrl ?? apiBaseFromHubUrl(config.hubUrl),
              workerToken: config.token,
            }),
            logger,
          })
        : undefined;

  /** Latest subscription usage to the hub (`worker.usage`), when the contract knows the frame. */
  // The presence reports (`worker.usage` / `claude` / `gemini` / `providers` / `tools`) describe
  // the Mac's subscriptions and tools; the cloud worker sends none, so it never overwrites them.
  const sendUsage = () => {
    if (cloud) return;
    const report = agent?.usage.latest();
    if (!report || !connection) return;
    const frame = encodableUsageFrame(report);
    if (!frame) {
      if (!usageUnsupported) logger.debug("worker.usage is not in the contract yet; not sent");
      usageUnsupported = true;
      return;
    }
    connection.send(frame);
  };

  const sendClaude = () => {
    if (cloud || !agent || !connection) return;
    connection.send({ type: "worker.claude", account: agent.claudeAccount() });
  };

  const sendGemini = () => {
    if (cloud || !agent || !connection) return;
    connection.send({ type: "worker.gemini", account: agent.geminiAccount() });
  };

  const sendProviders = () => {
    if (cloud || !agent || !connection) return;
    connection.send({ type: "worker.providers", providers: agent.providerStatuses() });
  };

  /** The tools' status to the hub (`worker.tools`), at most every second while installs run. */
  let toolsTimer: ReturnType<typeof setTimeout> | undefined;
  let toolsSending = false;
  const sendTools = async () => {
    if (!tools || !connection) return;
    if (toolsSending) return;
    toolsSending = true;
    try {
      const list = await tools.snapshot();
      connection.send({ type: "worker.tools", tools: list });
    } catch (error) {
      logger.warn(`tools snapshot failed: ${(error as Error).message}`);
    } finally {
      toolsSending = false;
    }
  };
  const scheduleTools = () => {
    if (toolsTimer) return;
    toolsTimer = setTimeout(() => {
      toolsTimer = undefined;
      void sendTools();
    }, 1_000);
    toolsTimer.unref?.();
  };
  const unsubTools = tools?.manager.onChange(scheduleTools);

  const handleWorkerCommand = async (command: WorkerCommand) => {
    if (command === "tools.status") {
      await sendTools();
      return;
    }
    if (!agent) {
      logger.debug(`ignoring worker.command (${command}): agent runtime disabled`);
      return;
    }
    if (cloud && command !== "ai.credentials") {
      // Sign-ins and status reads are about the Mac's CLIs; the cloud worker has none.
      logger.debug(`ignoring worker.command (${command}) on the cloud worker`);
      return;
    }
    logger.info(`hub command received: ${command}`);
    switch (command) {
      case "claude.status":
        await agent.refreshClaudeStatus();
        return;
      case "claude.login":
        agent.startClaudeLogin();
        return;
      case "gemini.status":
        await agent.refreshGeminiStatus();
        return;
      case "providers.status":
        await agent.refreshProviders();
        sendProviders();
        return;
      case "codex.login":
        agent.providers.startCodexLogin();
        return;
      case "antigravity.login":
        agent.providers.startAntigravityLogin();
        return;
      case "ai.credentials":
        // Keys changed, or (S7) the Claude-limit choice / answer or the budget.
        await agent.refreshCredentials();
        await agent.refreshAiSettings();
        sendProviders();
        return;
      default:
        return;
    }
  };

  const runner = new JobRunner({
    workerId: config.workerId,
    registry,
    outbox,
    concurrency: config.concurrency,
    lightConcurrency: config.lightConcurrency,
    heartbeatIntervalMs: config.heartbeatIntervalMs,
    ...(config.maxRuntime ? { maxRuntime: config.maxRuntime } : {}),
    // A job waiting for Claude's usage limit to reset is never stopped for it (C-16).
    paused: () => {
      const status = agent?.gate.status();
      return !!status && (status.parked > 0 || status.parkedUntil !== null);
    },
    // BRAND CAP: a job's paid calls count against its brand (ai/policy.ts).
    onJobStart: (job) => agent?.aiPolicy.trackJob(job.id, job.brandId),
    onJobEnd: (job) => agent?.aiPolicy.untrackJob(job.id),
    logger,
    send: (message) => {
      if (connection?.send(message)) return true;
      logger.debug(`not connected; did not send ${message.type}`);
      return false;
    },
  });

  connection = new HubConnection({
    url: config.hubUrl,
    token: config.token,
    workerId: config.workerId,
    capabilities: () => (agent ? agent.capabilities(baseTypes) : registry.types()),
    workerVersion: () => `${WORKER_VERSION}${agent?.versionSuffix() ?? ""}`,
    backoff: config.backoff,
    pingIntervalMs: config.pingIntervalMs,
    socketFactory: options.socketFactory ?? nodeSocketFactory,
    helloFields: () => ({
      ...runner.helloFields(),
      // This worker acts on `hub.notify` (the schedule loop wakes on it).
      notify: true,
      ...(config.profile
        ? { preference: config.preference ?? 0, features: workerFeatures(config.profile) }
        : {}),
    }),
    ...(config.pongTimeoutMs ? { pongTimeoutMs: config.pongTimeoutMs } : {}),
    ...(config.authRetryMs ? { authRetryMs: config.authRetryMs } : {}),
    ...(config.profile
      ? {
          probe: () =>
            probeHub({
              apiBase: config.apiUrl ?? apiBaseFromHubUrl(config.hubUrl),
              token: config.token,
            }),
        }
      : {}),
    onReady: () => {
      runner.onConnected();
      sendClaude();
      sendGemini();
      sendProviders();
      sendUsage();
      void sendTools();
    },
    onMessage: (message) => {
      if (message.type === "hub.notify") {
        agent?.schedulePoller.notify(message.topics);
        mirror?.notify(message.topics);
        return;
      }
      if (message.type === "worker.command") {
        void handleWorkerCommand(message.command).catch((err: unknown) =>
          logger.error(`worker.command ${message.command} failed`, err),
        );
        return;
      }
      runner.handle(message);
    },
    logger,
    ...(options.onStateChange ? { onStateChange: options.onStateChange } : {}),
  });
  if (outbox.size > 0) logger.info(`${outbox.size} result(s) from a previous run will be resent`);
  runner.start();
  connection.start();
  mirror?.start();

  const conn = connection;
  const unsubUsage = agent?.usage.onUpdate(() => sendUsage());
  const unsubClaude = cloud
    ? undefined
    : agent?.onClaudeAccountChange((account) => {
        conn.send({ type: "worker.claude", account });
      });
  const unsubGemini = cloud
    ? undefined
    : agent?.onGeminiAccountChange((account) => {
        conn.send({ type: "worker.gemini", account });
      });
  const unsubProviders = cloud
    ? undefined
    : agent?.onProvidersChange((providers) => {
        conn.send({ type: "worker.providers", providers });
      });
  agent?.onHealthChange(() => {
    logger.info("agent health changed: re-announcing capabilities to the hub");
    conn.reannounce();
  });

  return {
    connection: conn,
    runner,
    get state() {
      return conn.state;
    },
    get busy() {
      return runner.activeJobIds.length > 0 || outbox.size > 0;
    },
    async shutdown() {
      unsubTools?.();
      if (toolsTimer) clearTimeout(toolsTimer);
      unsubUsage?.();
      unsubClaude?.();
      unsubGemini?.();
      unsubProviders?.();
      await runner.shutdown(config.shutdownTimeoutMs);
      conn.stop();
      await mirror?.stop();
      await agent?.stop();
    },
    stop() {
      unsubTools?.();
      if (toolsTimer) clearTimeout(toolsTimer);
      unsubUsage?.();
      unsubClaude?.();
      unsubGemini?.();
      unsubProviders?.();
      runner.stop();
      conn.stop();
      void mirror?.stop();
      void agent?.stop();
    },
  };
}
