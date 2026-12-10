import { DurableObject } from "cloudflare:workers";
import {
  type AiProviderStatus,
  type AiProvidersControl,
  type ApprovalRequest,
  CLOUD_API_WORKER_ID,
  CLOUD_NO_GEMINI_KEY_NOTICE,
  type ClaudeAccount,
  type ClaudeCommand,
  type ClaudeControl,
  CONVERSATION_REPLAY_LIMIT,
  type ConversationStreamMessage,
  DEVICE_CANVAS_JOB_TYPES,
  decodeMessage,
  type ErrorCode,
  type ErrorIssue,
  effectiveRequirements,
  encodeClientConversationStreamMessage,
  encodeConversationStreamMessage,
  encodeJobStreamMessage,
  encodeMessage,
  type GeminiAccount,
  type GeminiCommand,
  type GeminiControl,
  type HubToWorkerMessage,
  IMAGE_LANE_CONCURRENCY,
  isCanvasRunner,
  isTerminalJobStatus,
  type Job,
  type JobLane,
  type JobResultMessage,
  type JobStreamMessage,
  jobHoldsSlotWhileWaiting,
  jobLane,
  KEEPALIVE_PING_FRAME,
  KEEPALIVE_PONG_FRAME,
  laneHasRoom,
  macNeededNotice,
  PROTOCOL_VERSION,
  type ToolStatus,
  type ToolsControl,
  WAITING_MESSAGE_PREFIX,
  WORKER_NOTIFY_TOPICS,
  type WorkerCommand,
  type WorkerPresence,
  type WorkerToHubMessage,
  type WorkerUsage,
  waitingMessage,
  workerMeets,
} from "@studio/contract";
import { eq } from "drizzle-orm";
import { conversationSnapshot, eventsAfter, requireConversation } from "./chat/read.ts";
import {
  type ChatCommand,
  type ChatEffects,
  executeChat,
  newEffects,
  onJobChanged,
} from "./chat/service.ts";
import { type CloudRunContext, cloudApiVerdict } from "./cloud-run/eligibility.ts";
import { createDb } from "./db/client.ts";
import { type JobRow, toJob } from "./db/mappers.ts";
import { agentRuns } from "./db/schema.ts";
import {
  type CloudWakeReason,
  cloudWorkerBinding,
  queuedForWake,
  rememberCloudWorker,
  wakeCloudWorkerIfNeeded,
} from "./hub/cloud-wake.ts";
import { CLOSE, HUB_TIMING, SNAPSHOT_LIMIT } from "./hub/config.ts";
import { JobStore } from "./hub/store.ts";
import { loadKeyRow } from "./lib/ai-keys.ts";
import { toClientFrame } from "./lib/client-chat.ts";
import { toProblem } from "./lib/errors.ts";
import { dueEngagementJobs, insertQueuedJob, nextEngagementDueAt } from "./lib/insights.ts";
import { apiPublishes, isCloud } from "./lib/mode.ts";
import { sweepOAuthFlows } from "./lib/oauth-flows.ts";
import { scopedPresence } from "./lib/presence-scope.ts";
import { purgeTrash } from "./lib/purge.ts";
import { insertSeriesProfileJob, SERIES_TRIGGER_JOB_TYPES } from "./lib/series-profile.ts";
import { kickPublisher } from "./publisher/kick.ts";

/** Per-socket state; survives hibernation (serializeAttachment, max 2 KB). */
type WorkerAttachment = {
  role: "worker";
  connectedAt: number;
  lastSeenAt: number;
  /** Set by `hello`; a worker socket without it has not identified itself yet. */
  workerId?: string;
  workerVersion?: string;
  capabilities?: string[];
  concurrency?: number;
  /** Reserved light slots (`hello.lightConcurrency`); unset: one shared pool (lanes off). */
  lightConcurrency?: number;
  /** `hello.preference`: among workers that can take a job, the highest goes first (default 0). */
  preference?: number;
  /**
   * `hello.features` (contract worker-features.ts); unset: an older worker or the canvas runner,
   * which meets every job requirement.
   */
  features?: string[];
  /** The `worker_tokens` row the socket authenticated with (revoking it closes the socket). */
  workerTokenId?: string;
  draining?: boolean;
  persistedAt?: number;
  /** `hello.notify`: the worker understands `hub.notify` (older workers never get it). */
  notify?: boolean;
  /**
   * A phone's Wecra engine (`/device-worker`, routes/hub.ts `/api/hub/canvas`): the account it
   * signed in with and its brands (null: the owner's, every brand). Such a worker runs only
   * `DEVICE_CANVAS_JOB_TYPES` of those brands, and only while no other worker that runs the type
   * is connected (`deviceMayRun`).
   */
  device?: { userId: string; brands: string[] | null };
};
/**
 * `scoped`: an Admin opened the socket (lib/admin-scope.ts): presence goes out without the
 * owner's workers, running jobs of every brand, accounts and tools (`scopedPresence`).
 */
type ClientAttachment = { role: "client"; connectedAt: number; scoped?: boolean };
/** A client following one conversation; `lastSentSeq` is -1 until the snapshot/replay went out. */
type ConversationAttachment = {
  role: "conversation";
  connectedAt: number;
  conversationId: string;
  lastSentSeq: number;
  /** A customer follows it (client-chat.ts): every frame goes out in the reduced shape. */
  client?: boolean;
  /** An Admin follows it: presence without the owner's infrastructure (`scopedPresence`). */
  scoped?: boolean;
};
/** The Mac's mirror loop (cloud mode, `/api/mirror/stream`): told when the change feed has news. */
type MirrorAttachment = { role: "mirror"; connectedAt: number; mirrorTokenId: string };
type Attachment = WorkerAttachment | ClientAttachment | ConversationAttachment | MirrorAttachment;

interface WorkerSocket {
  ws: WebSocket;
  att: WorkerAttachment & { workerId: string };
}

/** The DO name of the API's one runner (src/cloud-run/runner.ts). */
export const CLOUD_RUNNER_NAME = "cloud";

/** The runner's RPC the Hub uses (structural, so hub.ts does not import the runner). */
interface CloudRunnerPoke extends Rpc.DurableObjectBranded {
  poke(): Promise<void>;
}

/** What the API's runner reports when a job ends (`Hub.cloudFinish`). */
export interface CloudJobResult {
  jobId: string;
  status: "succeeded" | "failed" | "cancelled";
  output?: Record<string, unknown> | null;
  error?: string | null;
  /** A failure worth another attempt (network, rate limit). */
  retryable?: boolean;
}

/** Result of a chat command run inside the Hub (errors travel as data, not as thrown RPC errors). */
export type ChatOutcome =
  | { ok: true; value: unknown }
  | { ok: false; problem: { code: ErrorCode; message: string; issues?: ErrorIssue[] } };

export type CancelJobResult =
  | { ok: true; job: Job }
  | { ok: false; reason: "not_found" }
  | { ok: false; reason: "terminal"; status: Job["status"] };

const LAST_SEEN_KEY = "presence:lastSeenAt";
/** Latest `worker.usage` report (subscription limits), shown in presence as `usage`. */
const USAGE_KEY = "presence:usage";
/** Latest `worker.claude` report (the Mac's Claude sign-in), shown in presence as `claude`. */
const CLAUDE_KEY = "presence:claude";
/** Latest `worker.gemini` report (the Mac's Gemini readiness), shown in presence as `gemini`. */
const GEMINI_KEY = "presence:gemini";
/** Latest `worker.providers` report (Codex / OpenAI / Antigravity), shown in presence as `providers`. */
const PROVIDERS_KEY = "presence:providers";
/** Latest `worker.tools` report (ffmpeg, Claude Code …), shown in presence as `tools`. */
const TOOLS_KEY = "presence:tools";
const TOOLS_AT_KEY = "presence:toolsAt";
/** When the alarm last looked for due statistics / comment reads (ms), and queued comments. */
const ENGAGEMENT_CHECK_KEY = "engagement:checkedAt";
const COMMENTS_QUEUED_KEY = "engagement:commentsQueuedAt";
const ENGAGEMENT_CHECK_MS = 5 * 60_000;
/** When the trash was last purged (ms); the alarm purges at most once per PURGE_INTERVAL_MS. */
const PURGE_KEY = "purge:lastAt";
const PURGE_INTERVAL_MS = 60 * 60_000;
/** When the alarm last swept (ms), to tell a suspended Hub from expired leases (C-10). */
const SWEEP_AT_KEY = "sweep:lastAt";
/** The sweep interval the last alarm was planned with (ms; `scheduleAlarm`). */
const SWEEP_PLAN_KEY = "sweep:planMs";
/**
 * When a connecting socket last woke the API publisher (ms). Pending schedules left with
 * `publisher` NULL when `STUDIO_DIRECT_PUBLISH=1` was switched on would otherwise wait for one of
 * them to change: an app, a worker or the Mac's mirror connecting wakes it, at most once an hour.
 */
const PUBLISHER_KICK_KEY = "publisher:kickedAt";
export const PUBLISHER_KICK_INTERVAL_MS = 60 * 60_000;

/**
 * Hub — the job dispatcher (one instance, "main").
 *
 * D1 `jobs` is the source of truth. The Hub never keeps job state in memory:
 * every decision reads D1 and every transition is a conditional update
 * (see hub/store.ts), so eviction or a restart loses nothing. What the Hub
 * adds on top:
 * - WebSockets (Hibernation API) for the Mac worker (`/worker`) and for
 *   clients following jobs live (`/clients`), told apart by tag/attachment;
 * - leases: a running job must be acked / heartbeated; when the lease runs
 *   out the alarm requeues it (or fails it after `max_attempts`);
 * - a serial queue so that messages, RPCs and alarms never interleave their
 *   D1 reads and writes (D1 calls open the input gate, so without this two
 *   events could both see the same `queued` row);
 * - DO storage only for presence: the worker's last-seen time and its latest
 *   usage report.
 *
 * Chat (A2): every conversation / plan mutation runs through `chat()` in the
 * same serial queue (src/chat/service.ts), which writes the change and its
 * sequenced stream events in one D1 batch; the Hub then pushes the new events
 * to the conversation's sockets (`/conversations`), reading them back from D1
 * by seq so delivery is ordered and gap-free even after hibernation.
 */
export class Hub extends DurableObject<Env> {
  private readonly db = createDb(this.env.DB);
  private readonly store = new JobStore(this.db);
  private chain: Promise<unknown> = Promise.resolve();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    // The worker's keepalive ping (contract KEEPALIVE_PING_FRAME) is answered by the runtime
    // without waking the Hub: an idle worker costs no Hub work (no duration, no D1, no storage).
    // Its time is read back with getWebSocketAutoResponseTimestamp (`seenAt`). Other pings
    // (older workers, clients) still come to webSocketMessage and get their pong there.
    try {
      ctx.setWebSocketAutoResponse(
        new WebSocketRequestResponsePair(KEEPALIVE_PING_FRAME, KEEPALIVE_PONG_FRAME),
      );
    } catch (error) {
      console.warn("hub: WebSocket auto-response unavailable", error);
    }
  }

  // --- HTTP / WebSocket entry ------------------------------------------------

  override async fetch(request: Request): Promise<Response> {
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return new Response("Expected WebSocket upgrade", { status: 426 });
    }
    const url = new URL(request.url);
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair) as [WebSocket, WebSocket];
    const now = Date.now();

    if (url.pathname === "/worker") {
      // Authentication happened in the Worker route (/api/hub) before we got here. `token` is the
      // worker token's id (set by that route, never by the worker), absent for the shared token.
      const workerTokenId = url.searchParams.get("token") ?? undefined;
      this.ctx.acceptWebSocket(server, [
        "worker",
        ...(workerTokenId ? [`wtok:${workerTokenId}`] : []),
      ]);
      server.serializeAttachment({
        role: "worker",
        connectedAt: now,
        lastSeenAt: now,
        ...(workerTokenId ? { workerTokenId } : {}),
      } satisfies WorkerAttachment);
      this.ctx.waitUntil(this.kickPublisherHourly(now));
      return new Response(null, { status: 101, webSocket: client });
    }

    if (url.pathname === "/device-worker") {
      // A phone's canvas worker: authenticated (an owner or Admin session) and scoped by the route
      // (/api/hub/canvas); tagged with its session and account so ending them closes it.
      const userId = url.searchParams.get("user");
      if (!userId) return new Response("user is required", { status: 400 });
      const brandsParam = url.searchParams.get("brands");
      const brands = brandsParam === null ? null : brandsParam.split(",").filter(Boolean);
      this.ctx.acceptWebSocket(server, ["worker", "device-worker", ...principalTags(url)]);
      server.serializeAttachment({
        role: "worker",
        connectedAt: now,
        lastSeenAt: now,
        device: { userId, brands },
      } satisfies WorkerAttachment);
      return new Response(null, { status: 101, webSocket: client });
    }

    if (url.pathname === "/mirror") {
      // Authenticated by /api/mirror/stream (a mirror token); tagged with it so revoking closes it.
      const mirrorTokenId = url.searchParams.get("token");
      if (!mirrorTokenId) return new Response("token is required", { status: 400 });
      this.ctx.acceptWebSocket(server, ["mirror", `mtok:${mirrorTokenId}`]);
      server.serializeAttachment({
        role: "mirror",
        connectedAt: now,
        mirrorTokenId,
      } satisfies MirrorAttachment);
      this.ctx.waitUntil(this.kickPublisherHourly(now));
      return new Response(null, { status: 101, webSocket: client });
    }

    if (url.pathname === "/clients") {
      const jobId = url.searchParams.get("jobId") ?? undefined;
      const brandId = url.searchParams.get("brandId") ?? undefined;
      const tag = jobId ? `job:${jobId}` : brandId ? `brand:${brandId}` : "all";
      const device = principalTags(url);
      await this.serial(async () => {
        // Inside the serial queue: no update can slip in between the
        // snapshot query and the socket joining the broadcast set.
        this.ctx.acceptWebSocket(server, ["client", tag, ...device]);
        server.serializeAttachment({
          role: "client",
          connectedAt: now,
          ...(url.searchParams.get("scoped") === "1" ? { scoped: true } : {}),
        } satisfies ClientAttachment);
        try {
          await this.openClient(server, jobId, brandId);
        } catch (error) {
          console.error("hub: client init failed", error);
          try {
            server.close(1011, "init failed");
          } catch {
            // already closing
          }
        }
      });
      this.ctx.waitUntil(this.kickPublisherHourly(now));
      return new Response(null, { status: 101, webSocket: client });
    }

    if (url.pathname === "/conversations") {
      const conversationId = url.searchParams.get("conversationId");
      if (!conversationId) return new Response("conversationId is required", { status: 400 });
      const afterRaw = url.searchParams.get("after");
      const after = afterRaw === null ? undefined : Number(afterRaw);
      // Mark the socket before any await so an early frame is never mistaken for a worker's.
      this.ctx.acceptWebSocket(server, [
        "conversation",
        `conv:${conversationId}`,
        ...principalTags(url),
      ]);
      server.serializeAttachment({
        role: "conversation",
        connectedAt: now,
        conversationId,
        lastSentSeq: -1,
        ...(url.searchParams.get("audience") === "client" ? { client: true } : {}),
        ...(url.searchParams.get("scoped") === "1" ? { scoped: true } : {}),
      } satisfies ConversationAttachment);
      await this.serial(async () => {
        try {
          await this.openConversation(server, conversationId, after);
        } catch (error) {
          console.error("hub: conversation init failed", error);
          try {
            server.close(1011, "init failed");
          } catch {
            // already closing
          }
        }
      });
      return new Response(null, { status: 101, webSocket: client });
    }

    return new Response("not found", { status: 404 });
  }

  override async webSocketMessage(ws: WebSocket, raw: string | ArrayBuffer): Promise<void> {
    const att = attachmentOf(ws);
    const decoded = decodeMessage(raw);
    if (!decoded.ok) {
      console.warn(`hub: dropped malformed frame from ${att.role}:`, decoded.error);
      return;
    }
    const message = decoded.message;
    if (att.role === "client") {
      // Clients are read-only: they may only ping. Never treat them as workers.
      if (message.type === "ping") this.sendClient(ws, { type: "pong", ts: message.ts });
      return;
    }
    if (att.role === "conversation") {
      if (message.type === "ping") this.sendConversation(ws, { type: "pong", ts: message.ts });
      return;
    }
    if (att.role === "mirror") {
      // Read-only like a client: only a ping (the keepalive frame is answered by the runtime).
      if (message.type === "ping")
        trySend(ws, encodeJobStreamMessage({ type: "pong", ts: message.ts }));
      return;
    }
    // The attachment is read again when the turn comes: a frame that arrived while an earlier one
    // (e.g. `hello`, which awaits D1) was still running must not write back the identity it saw
    // before (`onWorkerMessage` serializes `att`), or the worker would lose its `hello`.
    await this.serial(() =>
      this.onWorkerMessage(ws, attachmentOf(ws) as WorkerAttachment, message as WorkerToHubMessage),
    );
  }

  override async webSocketClose(ws: WebSocket): Promise<void> {
    await this.onSocketGone(ws);
  }

  override async webSocketError(ws: WebSocket): Promise<void> {
    await this.onSocketGone(ws);
  }

  override async alarm(): Promise<void> {
    await this.serial(async () => {
      try {
        await this.sweep(Date.now());
        await this.dispatchQueued();
        await this.markWaiting();
        await this.purgeIfDue(Date.now());
        await this.queueEngagementIfDue(Date.now());
      } finally {
        await this.scheduleAlarm();
      }
    });
  }

  // --- RPC (called from the Worker) ---------------------------------------------

  /**
   * A paired device was revoked: close its job and conversation streams, which authenticated
   * only when they were opened (G8). Returns how many were closed.
   */
  /**
   * An app, a worker or the mirror connected: wake the API publisher (cloud mode with
   * `STUDIO_DIRECT_PUBLISH=1` only), at most once per `PUBLISHER_KICK_INTERVAL_MS`, so taking over
   * pending schedules never waits for one of them to change. Never fatal.
   */
  private async kickPublisherHourly(now: number): Promise<void> {
    if (!apiPublishes(this.env)) return;
    try {
      const last = (await this.ctx.storage.get<number>(PUBLISHER_KICK_KEY)) ?? 0;
      if (now - last < PUBLISHER_KICK_INTERVAL_MS) return;
      await this.ctx.storage.put(PUBLISHER_KICK_KEY, now);
      await kickPublisher(this.env);
    } catch (error) {
      console.warn("hub: could not wake the publisher", error);
    }
  }

  async closeDeviceSockets(deviceId: string): Promise<number> {
    return this.closeTagged(`device:${deviceId}`, "device revoked");
  }

  /**
   * Account sessions ended (logout, revoked, password changed, account disabled, its role changed
   * or deleted): close the streams those sessions opened, which authenticated only at upgrade
   * (paket 1.3). `sessionIds` closes those sessions' sockets; `userId` every socket of the
   * account. Returns how many were closed.
   */
  async closeAccountSockets(target: { sessionIds?: string[]; userId?: string }): Promise<number> {
    let closed = 0;
    for (const id of target.sessionIds ?? []) {
      closed += this.closeTagged(`session:${id}`, "session ended");
    }
    if (target.userId) closed += this.closeTagged(`user:${target.userId}`, "session ended");
    return closed;
  }

  /**
   * A worker token was revoked: close the hub sockets opened with it (they authenticated only at
   * upgrade). Its running jobs keep their leases and are requeued when those run out, as after
   * any disconnect. Returns how many were closed.
   */
  async closeWorkerTokenSockets(workerTokenId: string): Promise<number> {
    return this.serial(async () => {
      // Forget the identity first so nothing more is dispatched to it.
      for (const ws of this.ctx.getWebSockets(`wtok:${workerTokenId}`)) {
        const att = attachmentOf(ws);
        if (att.role === "worker") {
          try {
            ws.serializeAttachment({ ...att, workerId: undefined });
          } catch {
            // closing
          }
        }
      }
      const closed = this.closeTagged(`wtok:${workerTokenId}`, "worker token revoked");
      if (closed > 0) {
        await this.broadcastPresence();
        await this.scheduleAlarm();
      }
      return closed;
    });
  }

  /** Ids of the worker tokens with an open hub socket (GET /api/workers/tokens `connected`). */
  async connectedWorkerTokens(): Promise<string[]> {
    const ids = new Set<string>();
    for (const ws of this.ctx.getWebSockets("worker")) {
      const att = attachmentOf(ws);
      if (att.role === "worker" && att.workerTokenId) ids.add(att.workerTokenId);
    }
    return [...ids];
  }

  /** A mirror token was revoked: close the mirror streams opened with it. */
  async closeMirrorTokenSockets(mirrorTokenId: string): Promise<number> {
    return this.closeTagged(`mtok:${mirrorTokenId}`, "mirror token revoked");
  }

  /** How many mirror streams are open (tests, status). */
  async mirrorSockets(): Promise<number> {
    return this.ctx.getWebSockets("mirror").length;
  }

  private closeTagged(tag: string, reason: string): number {
    const sockets = this.ctx.getWebSockets(tag);
    for (const ws of sockets) {
      try {
        ws.close(CLOSE.revoked, reason);
      } catch {
        // already closing
      }
    }
    return sockets.length;
  }

  /**
   * An approval request was created or decided: tell the job-stream clients watching its brand
   * or everything (lists showing "Onay bekliyor" refresh).
   */
  async approvalChanged(approval: ApprovalRequest): Promise<void> {
    const targets = new Set<WebSocket>([
      ...this.ctx.getWebSockets(`brand:${approval.brandId}`),
      ...this.ctx.getWebSockets("all"),
    ]);
    if (targets.size === 0) return;
    const frame = encodeJobStreamMessage({ type: "approval.updated", approval });
    for (const ws of targets) trySend(ws, frame);
  }

  /**
   * Something clients or workers poll for changed (lib/changes.ts `announceChange`): job-stream
   * clients get `studio.changed` (those watching the brand or everything; every client socket
   * when there is no brand), workers that announced `hello.notify` get `hub.notify` with the
   * topics they know. Fire-and-forget: no D1, no storage, nothing waits on the sockets. Returns
   * how many sockets were told.
   */
  async notifyChange(change: {
    clients?: readonly string[];
    workers?: readonly string[];
    brandId?: string | null;
    /** The Mac's mirror streams (`studio.changed` `mirror`): the change feed has news. */
    mirror?: boolean;
  }): Promise<number> {
    let sent = 0;
    if (change.mirror) {
      const frame = encodeJobStreamMessage({ type: "studio.changed", topics: ["mirror"] });
      for (const ws of this.ctx.getWebSockets("mirror")) {
        trySend(ws, frame);
        sent++;
      }
    }
    const clientTopics = [...new Set(change.clients ?? [])].slice(0, 16);
    if (clientTopics.length > 0) {
      const targets = change.brandId
        ? new Set<WebSocket>([
            ...this.ctx.getWebSockets(`brand:${change.brandId}`),
            ...this.ctx.getWebSockets("all"),
          ])
        : new Set<WebSocket>(this.ctx.getWebSockets("client"));
      if (targets.size > 0) {
        const frame = encodeJobStreamMessage({
          type: "studio.changed",
          topics: clientTopics,
          ...(change.brandId ? { brandId: change.brandId } : {}),
        });
        for (const ws of targets) {
          trySend(ws, frame);
          sent++;
        }
      }
    }
    const known = new Set<string>(WORKER_NOTIFY_TOPICS);
    const workerTopics = [...new Set(change.workers ?? [])].filter((t) => known.has(t));
    if (workerTopics.length > 0) {
      const frame = encodeMessage({ type: "hub.notify", topics: workerTopics });
      for (const { ws, att } of this.workerSockets()) {
        if (!att.notify || att.draining) continue;
        trySend(ws, frame);
        sent++;
      }
    }
    return sent;
  }

  /** The API inserted a queued job: tell watchers and try to dispatch it. */
  async jobCreated(jobId: string): Promise<void> {
    await this.serial(() => this.onJobCreated(jobId));
  }

  /**
   * The API itself published a post (cloud mode, src/publisher) and wrote its statistics row: plan
   * the alarm again so the first statistics read is queued on time even with no worker connected
   * (`engagementDeadline`). No D1 write, one alarm at most.
   */
  async engagementChanged(): Promise<void> {
    await this.serial(() => this.scheduleAlarm());
  }

  async cancelJob(jobId: string): Promise<CancelJobResult> {
    return this.serial(() => this.cancelJobNow(jobId));
  }

  /**
   * Run one chat command (see ChatCommand) in the serial queue, then push its
   * stream events and dispatch / cancel the jobs it created or stopped.
   */
  async chat(command: ChatCommand): Promise<ChatOutcome> {
    return this.serial(async (): Promise<ChatOutcome> => {
      const effects = newEffects();
      let outcome: ChatOutcome;
      try {
        outcome = { ok: true, value: await executeChat(this.db, command, effects) };
      } catch (error) {
        const problem = toProblem(error);
        if (problem.code === "internal_error") console.error("hub: chat command failed", error);
        outcome = {
          ok: false,
          problem: {
            code: problem.code,
            message: problem.message,
            ...(problem.issues ? { issues: problem.issues } : {}),
          },
        };
      }
      // Effects only hold committed changes.
      await this.applyChatEffects(effects);
      return outcome;
    });
  }

  private async onJobCreated(jobId: string): Promise<void> {
    const row = await this.store.get(jobId);
    if (row) await this.publish(row);
    await this.dispatchQueued();
    // Cloud mode looks at every queued job: the API's own runner may take it, or it waits for the
    // Mac with a reason and a chat notice (src/cloud-run).
    if (row?.requirements?.length || isCloud(this.env)) await this.markWaiting();
    await this.broadcastPresence();
    if (row?.status === "queued") await this.wakeCloud("job");
  }

  private async cancelJobNow(jobId: string): Promise<CancelJobResult> {
    {
      const now = Date.now();
      const row = await this.store.get(jobId);
      if (!row) return { ok: false, reason: "not_found" };
      if (isTerminalJobStatus(row.status))
        return { ok: false, reason: "terminal", status: row.status };

      if (row.status === "queued") {
        const done = await this.store.cancelQueued(jobId, now);
        if (done) {
          await this.publish(done);
          await this.broadcastPresence();
          return { ok: true, job: toJob(done) };
        }
      }

      const graceUntil = now + HUB_TIMING.cancelGraceMs;
      const pending = await this.store.requestCancel(jobId, now, graceUntil);
      if (!pending) {
        const current = await this.store.get(jobId);
        return current
          ? { ok: false, reason: "terminal", status: current.status }
          : { ok: false, reason: "not_found" };
      }
      if (pending.workerId) {
        this.sendToWorker(pending.workerId, {
          type: "job.cancel",
          jobId,
          reason: "cancelled by user",
        });
      }
      await this.ensureAlarmBy(graceUntil);
      await this.publish(pending);
      return { ok: true, job: toJob(pending) };
    }
  }

  async presence(): Promise<WorkerPresence> {
    return this.computePresence();
  }

  /** Number of workers that completed the `hello` handshake. */
  async connectedWorkers(): Promise<number> {
    return this.workerSockets().length;
  }

  /**
   * The Mac's Claude sign-in (A5). With a command, forward it to every
   * connected worker (`worker.command`); they answer with `worker.claude`.
   */
  async claudeControl(command?: ClaudeCommand): Promise<ClaudeControl> {
    return this.serial(async () => {
      const workers = this.macWorkers().filter((w) => !w.att.draining);
      let sent = 0;
      if (command) {
        for (const { ws } of workers) {
          try {
            sendWorker(ws, { type: "worker.command", command });
            sent++;
          } catch {
            // closing
          }
        }
      }
      const account = (await this.ctx.storage.get<ClaudeAccount>(CLAUDE_KEY)) ?? null;
      return { account, online: workers.length > 0, sent };
    });
  }

  /** The Mac's Gemini readiness. With a command, asks connected workers to re-check. */
  async geminiControl(command?: GeminiCommand): Promise<GeminiControl> {
    return this.serial(async () => {
      const workers = this.macWorkers().filter((w) => !w.att.draining);
      let sent = 0;
      if (command) {
        for (const { ws } of workers) {
          try {
            sendWorker(ws, { type: "worker.command", command });
            sent++;
          } catch {
            // closing
          }
        }
      }
      const account = (await this.ctx.storage.get<GeminiAccount>(GEMINI_KEY)) ?? null;
      return { account, online: workers.length > 0, sent };
    });
  }

  /**
   * Codex CLI, OpenAI API and Antigravity CLI as the worker last reported them. With a
   * command (`providers.status`, `codex.login`, `ai.credentials`), forward it to the workers.
   */
  async providersControl(command?: WorkerCommand): Promise<AiProvidersControl> {
    return this.serial(async () => {
      const workers = this.macWorkers().filter((w) => !w.att.draining);
      let sent = 0;
      if (command) {
        for (const { ws } of workers) {
          try {
            sendWorker(ws, { type: "worker.command", command });
            sent++;
          } catch {
            // closing
          }
        }
      }
      const providers = (await this.ctx.storage.get<AiProviderStatus[]>(PROVIDERS_KEY)) ?? [];
      return { providers, online: workers.length > 0, sent };
    });
  }

  /**
   * The tools Studio uses on the Mac as the worker last reported them. With `refresh`, ask the
   * connected workers to look again (`tools.status`).
   */
  async toolsControl(refresh = false): Promise<ToolsControl> {
    return this.serial(async () => {
      const workers = this.macWorkers().filter((w) => !w.att.draining);
      let sent = 0;
      if (refresh) {
        for (const { ws } of workers) {
          try {
            sendWorker(ws, { type: "worker.command", command: "tools.status" });
            sent++;
          } catch {
            // closing
          }
        }
      }
      const [tools, at] = await Promise.all([
        this.ctx.storage.get<ToolStatus[]>(TOOLS_KEY),
        this.ctx.storage.get<number>(TOOLS_AT_KEY),
      ]);
      return {
        tools: tools ?? [],
        online: workers.length > 0,
        reportedAt: at ? new Date(at).toISOString() : null,
        sent,
      };
    });
  }

  // --- worker messages -----------------------------------------------------------

  private async onWorkerMessage(
    ws: WebSocket,
    att: WorkerAttachment,
    message: WorkerToHubMessage,
  ): Promise<void> {
    const now = Date.now();
    att.lastSeenAt = now;
    if (
      att.workerId &&
      isMacAttachment(att) &&
      now - (att.persistedAt ?? 0) > HUB_TIMING.presencePersistMs
    ) {
      att.persistedAt = now;
      await this.ctx.storage.put(LAST_SEEN_KEY, now);
    }
    ws.serializeAttachment(att);

    if (message.type === "ping") {
      sendWorker(ws, { type: "pong", ts: message.ts });
      return;
    }
    if (message.type === "pong") return;
    if (message.type === "hello") {
      await this.onHello(ws, att, message);
      return;
    }

    const workerId = att.workerId;
    if (!workerId) {
      console.warn(`hub: ${message.type} before hello; ignored`);
      return;
    }

    switch (message.type) {
      case "job.ack": {
        // The worker was still running it when the dispatch came: the re-dispatch is not an
        // attempt (C-10).
        if (message.resumed) await this.store.refundResumed(message.jobId, workerId, now);
        const row =
          (await this.store.touch(message.jobId, workerId, now, now + HUB_TIMING.leaseTtlMs)) ??
          (await this.adoptRequeued(workerId, message.jobId, now));
        if (!row) {
          await this.stopIfNotOurs(ws, workerId, message.jobId);
          return;
        }
        if (row.cancelRequestedAt) {
          sendWorker(ws, { type: "job.cancel", jobId: row.id, reason: "cancelled by user" });
        }
        await this.publish(row);
        return;
      }
      case "job.progress": {
        if (message.attempt !== undefined) {
          const current = await this.store.get(message.jobId);
          // Stale: from an older attempt. A run that went on through a re-dispatch reports the
          // newer number (C-10), which may be one above a refunded count.
          if (current && current.attempts > message.attempt) return;
        }
        const progress = { value: message.progress, message: message.message ?? null };
        const lease = now + HUB_TIMING.leaseTtlMs;
        let row = await this.store.touch(message.jobId, workerId, now, lease, progress);
        if (!row && (await this.adoptRequeued(workerId, message.jobId, now))) {
          row = await this.store.touch(message.jobId, workerId, now, lease, progress);
        }
        if (!row) {
          await this.stopIfNotOurs(ws, workerId, message.jobId);
          return;
        }
        await this.publish(row);
        return;
      }
      case "job.heartbeat": {
        const rows = await this.store.getMany(message.jobIds);
        const known = new Map(rows.map((r) => [r.id, r]));
        for (const id of message.jobIds) {
          const row = known.get(id);
          if (row?.status === "queued" && row.workerId === workerId) {
            // Requeued (its lease ran out, e.g. while the Mac slept) but still running here:
            // take it back rather than cancel a run that is fine (C-09 / C-10).
            await this.adoptRequeued(workerId, id, now);
            continue;
          }
          if (row?.status !== "running" || row.workerId !== workerId) {
            sendWorker(ws, {
              type: "job.cancel",
              jobId: id,
              reason: "job is no longer assigned to this worker",
            });
          }
        }
        await this.store.renew(workerId, message.jobIds, now, now + HUB_TIMING.leaseTtlMs);
        return;
      }
      case "job.result":
        await this.onResult(ws, workerId, message, now);
        return;
      case "job.release": {
        const row = await this.store.get(message.jobId);
        if (row?.status !== "running" || row.workerId !== workerId) return;
        const next = row.cancelRequestedAt
          ? await this.store.finish(row.id, now, { status: "cancelled" })
          : await this.store.requeue(row.id, now, { refundAttempt: true });
        if (next) await this.publish(next);
        await this.dispatchQueued();
        await this.broadcastPresence();
        return;
      }
      case "worker.usage": {
        const usage: WorkerUsage = {
          windows: message.windows,
          source: message.source,
          observedAt: message.observedAt,
        };
        await this.ctx.storage.put(USAGE_KEY, usage);
        await this.broadcastPresence();
        return;
      }
      case "worker.claude": {
        await this.ctx.storage.put(CLAUDE_KEY, message.account);
        await this.broadcastPresence();
        return;
      }
      case "worker.gemini": {
        await this.ctx.storage.put(GEMINI_KEY, message.account);
        await this.broadcastPresence();
        return;
      }
      case "worker.providers": {
        await this.ctx.storage.put(PROVIDERS_KEY, message.providers);
        await this.broadcastPresence();
        return;
      }
      case "worker.tools": {
        await this.ctx.storage.put({ [TOOLS_KEY]: message.tools, [TOOLS_AT_KEY]: now });
        await this.broadcastPresence();
        return;
      }
      case "worker.drain":
        att.draining = true;
        ws.serializeAttachment(att);
        await this.markWaiting();
        await this.broadcastPresence();
        return;
    }
  }

  private async onHello(
    ws: WebSocket,
    att: WorkerAttachment,
    hello: Extract<WorkerToHubMessage, { type: "hello" }>,
  ): Promise<void> {
    if (hello.protocolVersion !== PROTOCOL_VERSION) {
      ws.close(CLOSE.unsupportedProtocol, `unsupported protocol version ${hello.protocolVersion}`);
      return;
    }
    // One connection per worker id: a reconnect replaces a half-open socket.
    for (const other of this.workerSockets()) {
      if (other.ws !== ws && other.att.workerId === hello.workerId) {
        // Forget its identity first so nothing is dispatched to it any more.
        other.ws.serializeAttachment({ ...other.att, workerId: undefined });
        try {
          other.ws.close(CLOSE.superseded, "superseded by a newer connection");
        } catch {
          // already closed
        }
      }
    }
    // A phone's canvas worker: its canvas types only, one at a time, below every other worker.
    const device = att.device !== undefined;
    const capabilities = device
      ? hello.capabilities.filter((c) => (DEVICE_CANVAS_JOB_TYPES as readonly string[]).includes(c))
      : hello.capabilities;
    Object.assign(att, {
      workerId: hello.workerId,
      capabilities,
      concurrency: device ? 1 : (hello.concurrency ?? 1),
      lightConcurrency: device ? undefined : hello.lightConcurrency || undefined,
      preference: device ? DEVICE_WORKER_PREFERENCE : hello.preference,
      features: device ? undefined : hello.features,
      notify: hello.notify === true,
      draining: false,
      persistedAt: Date.now(),
      ...(hello.workerVersion ? { workerVersion: hello.workerVersion } : {}),
    });
    ws.serializeAttachment(att);
    if (isMacAttachment(att)) await this.ctx.storage.put(LAST_SEEN_KEY, att.lastSeenAt);
    await rememberCloudWorker(this.ctx.storage, att);

    // A fresh connection after a long idle is not a suspended Hub (see `sweep`).
    await this.ctx.storage.put(SWEEP_AT_KEY, Date.now());
    if (hello.activeJobIds) await this.reconcile(ws, hello.workerId, hello.activeJobIds);
    await this.dispatchQueued();
    // Statistics and comments that came due while no worker was there go out now, not on the
    // first sweep minutes later (the 5-minute check still applies; it queues and dispatches).
    if (!device && !isCanvasRunner(capabilities)) await this.queueEngagementIfDue(Date.now());
    await this.markWaiting();
    await this.scheduleAlarm();
    await this.broadcastPresence();
  }

  /**
   * After a (re)connect the worker lists the jobs it still holds. Jobs the
   * Hub assigned to it that are not in the list were lost (worker restart);
   * jobs in the list that the Hub requeued meanwhile are taken back.
   */
  private async reconcile(ws: WebSocket, workerId: string, activeIds: string[]): Promise<void> {
    const now = Date.now();
    const active = new Set(activeIds);
    for (const row of await this.store.runningFor(workerId)) {
      if (!active.has(row.id)) await this.loseJob(row, now, "the worker restarted without it");
    }
    for (const row of await this.store.getMany(activeIds)) {
      if (row.status === "running" && row.workerId === workerId) {
        if (row.cancelRequestedAt) {
          sendWorker(ws, { type: "job.cancel", jobId: row.id, reason: "cancelled by user" });
        } else {
          await this.store.renew(workerId, [row.id], now, now + HUB_TIMING.leaseTtlMs);
        }
      } else if (row.status === "queued" && row.workerId === workerId) {
        const back = await this.store.reclaim(row.id, workerId, now, now + HUB_TIMING.leaseTtlMs);
        if (back) await this.publish(back);
      } else if (!isTerminalJobStatus(row.status)) {
        // Someone else has it now.
        sendWorker(ws, { type: "job.cancel", jobId: row.id, reason: "reassigned" });
      }
      // Terminal jobs: if the worker still has a result it will resend it and
      // get a result.ack; if it is still running it, its next heartbeat gets
      // a job.cancel. Nothing to do here.
    }
  }

  private async onResult(
    ws: WebSocket,
    workerId: string,
    message: JobResultMessage,
    now: number,
  ): Promise<void> {
    const row = await this.store.get(message.jobId);
    // A worker that no longer holds the job may still deliver a finished
    // result (the work is done), but its failure or cancellation must not end
    // the attempt someone else is running now.
    const holder = row?.workerId === workerId;
    // A requeued job keeps its last worker id (for `reclaim`), so a requeued row is never "held":
    // a failure or cancellation from that worker (e.g. the run it aborted on a `job.cancel` sent
    // while the row was queued) must not end a job that is waiting for its next attempt (C-09).
    const holds = holder && row?.status === "running";
    if (row && !isTerminalJobStatus(row.status) && (holds || message.status === "succeeded")) {
      if (row.status === "running" && row.workerId && !holder) {
        // A late result from a previous holder wins; stop the current one.
        this.sendToWorker(row.workerId, { type: "job.cancel", jobId: row.id, reason: "finished" });
      }
      const retry =
        message.status === "failed" &&
        message.retryable === true &&
        row.status === "running" &&
        row.attempts < row.maxAttempts &&
        !row.cancelRequestedAt;
      const next = retry
        ? await this.store.requeue(row.id, now, {
            refundAttempt: false,
            error: message.error ?? null,
          })
        : await this.store.finish(row.id, now, resultOf(message));
      if (next) {
        await this.publish(next);
        await this.broadcastPresence();
        await this.queueSeriesAfter(next);
      }
    }
    // Always acknowledge, also duplicates and unknown jobs, so the worker can
    // drop the result from its outbox. Written to D1 first, acked second:
    // a crash in between only causes a resend, which lands in the branch above.
    sendWorker(ws, { type: "job.result.ack", jobId: message.jobId });
    await this.dispatchQueued();
  }

  /** The worker reports on a job the Hub does not have assigned to it: tell it to stop. */
  private async stopIfNotOurs(ws: WebSocket, workerId: string, jobId: string): Promise<void> {
    const row = await this.store.get(jobId);
    if (row?.status !== "running" || row.workerId !== workerId) {
      sendWorker(ws, {
        type: "job.cancel",
        jobId,
        reason: "job is no longer assigned to this worker",
      });
    }
  }

  /**
   * The worker reports (ack, progress, heartbeat) on a job the Hub requeued while it was still
   * running there — its lease ran out (the Mac slept) or its ack came after the ack timeout.
   * Take it back, as `reconcile` does after a reconnect, instead of cancelling a run that is fine
   * (C-09 / C-10). Only a `queued` row whose last worker is this one; `undefined` otherwise.
   */
  private async adoptRequeued(
    workerId: string,
    jobId: string,
    now: number,
  ): Promise<JobRow | undefined> {
    const back = await this.store.reclaim(jobId, workerId, now, now + HUB_TIMING.leaseTtlMs);
    if (back) {
      console.warn(`hub: worker ${workerId} still runs requeued job ${jobId}; taken back`);
      await this.publish(back);
    }
    return back;
  }

  // --- queue mechanics --------------------------------------------------------------

  /**
   * Fill every connected worker up to its slots, highest priority first, then FIFO. A worker
   * that announced `lightConcurrency` gets lanes (contract job.ts `JOB_TYPE_LANES`): heavy jobs
   * fill at most `concurrency` slots, light jobs any free slot of `concurrency + lightConcurrency`,
   * so a generation batch can never starve checks, syncs, publishing or chat turns; and a chat
   * turn (which holds its slot while it waits on cards) never takes the last free slot, so chat
   * turns can never starve a due publish either (C-08, contract `laneHasRoom`). Without it,
   * one shared pool of `concurrency` slots, as before.
   *
   * Workers are filled in `hello.preference` order, highest first (a stable sort: equal
   * preferences keep the earlier order). So when several workers can run a job and have room, the
   * most preferred one gets it (the Mac's worker while the Mac is on); the next one only gets what
   * the first cannot take, and everything once the first is gone.
   */
  private async dispatchQueued(): Promise<void> {
    const byPreference = this.workerSockets().sort(
      (a, b) => (b.att.preference ?? 0) - (a.att.preference ?? 0),
    );
    const pool = byPreference.filter((w) => !w.att.draining);
    for (const { ws, att } of byPreference) {
      if (att.draining) continue;
      const capabilities = att.capabilities ?? [];
      // Job requirements (contract worker-features.ts): only what this worker can really do.
      const accept = (row: JobRow) => this.workerMayRun(att, row, pool);
      const slots = { concurrency: att.concurrency ?? 1, light: att.lightConcurrency };
      const runningRows = await this.store.runningFor(att.workerId);
      const running = {
        heavy: runningRows.filter((r) => jobLane(r.type) === "heavy").length,
        total: runningRows.length,
        image: runningRows.filter((r) => jobLane(r.type) === "image").length,
      };
      let candidates: JobRow[];
      if (!slots.light) {
        candidates = await this.store.nextQueued(
          capabilities,
          slots.concurrency - running.total,
          accept,
        );
      } else {
        // Pictures have their own slots (contract `IMAGE_LANE_CONCURRENCY`).
        const free = slots.concurrency + slots.light - (running.total - running.image);
        const heavyFree = Math.min(free, slots.concurrency - running.heavy);
        const lightTypes = laneTypes(capabilities, "light");
        // Chat turns are read apart from the other light jobs: a row of queued chat turns that
        // may not take the last slot (C-08) must not hide a due publish behind them.
        const [holding, light, heavy, image] = await Promise.all([
          this.store.nextQueued(lightTypes.filter(jobHoldsSlotWhileWaiting), free, accept),
          this.store.nextQueued(
            lightTypes.filter((t) => !jobHoldsSlotWhileWaiting(t)),
            free,
            accept,
          ),
          this.store.nextQueued(laneTypes(capabilities, "heavy"), heavyFree, accept),
          this.store.nextQueued(
            laneTypes(capabilities, "image"),
            IMAGE_LANE_CONCURRENCY - running.image,
            accept,
          ),
        ]);
        // One queue again, ordered as nextQueued orders it: priority desc, then FIFO (ids are
        // time-ordered). Each list is already its own prefix of that order.
        candidates = [...holding, ...light, ...heavy, ...image].sort(
          (a, b) => b.priority - a.priority || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
        );
      }
      for (const row of candidates) {
        const lane = jobLane(row.type);
        if (!laneHasRoom(slots, running, lane, jobHoldsSlotWhileWaiting(row.type))) continue;
        const now = Date.now();
        const deadline = now + HUB_TIMING.ackTimeoutMs;
        const claimed = await this.store.claim(row.id, att.workerId, now, deadline);
        if (!claimed) continue;
        try {
          sendWorker(ws, { type: "job.dispatch", job: toJob(claimed), attempt: claimed.attempts });
        } catch (error) {
          console.warn(`hub: dispatch of ${row.id} failed, requeueing`, error);
          const back = await this.store.requeue(row.id, now, { refundAttempt: true });
          if (back) await this.publish(back);
          return;
        }
        running.total++;
        if (lane === "heavy") running.heavy++;
        else if (lane === "image") running.image++;
        await this.ensureAlarmBy(deadline);
        await this.publish(claimed);
      }
    }
  }

  /**
   * Whether this worker may run the job: no requirements, or the requirements as they hold for
   * the workers connected now (`effectiveRequirements`: an ordered alternative such as
   * `engine:wecra|engine:html` narrows to Wecra while a worker that has it runs the type) are
   * met by this worker's features. A worker that announced no features meets everything.
   */
  private workerMayRun(att: WorkerAttachment, row: JobRow, pool: WorkerSocket[]): boolean {
    if (att.device && !deviceMayRun(att.device, row, pool)) return false;
    const requirements = row.requirements;
    if (!requirements?.length) return true;
    const effective = effectiveRequirements(
      requirements,
      pool.filter((w) => (w.att.capabilities ?? []).includes(row.type)).map((w) => w.att.features),
    );
    return effective !== null && workerMeets(att.features, effective);
  }

  /**
   * Tell why queued jobs wait (their progress message): a job whose requirements no connected
   * worker meets gets "Bekliyor: Mac'teki Studio açılınca üretilecek (Wecra motoru)"; once
   * some worker could take it, the Hub's own message is cleared (the dispatch clears it too).
   * Only jobs with requirements are looked at; failures never break dispatch.
   *
   * Cloud mode (src/cloud-run, 2026-12-04) looks at every queued job. One that no connected worker
   * can take goes to the API's own runner when it can do it (chat turns only, with the Gemini
   * key; `cloudApiVerdict`), which is poked here. Any other (every production job) waits for the
   * Mac: the reason on the job ("Bekliyor: Reels yalnızca Mac'te üretilebiliyor…") and, once, the
   * same as a notice in its conversation, so nothing waits silently. While a worker can take the job none of this
   * applies: today's dispatch is untouched.
   */
  private async markWaiting(): Promise<void> {
    try {
      const cloudApi = isCloud(this.env);
      const rows = cloudApi
        ? await this.store.queuedForReview()
        : await this.store.queuedWithRequirements();
      if (rows.length === 0) return;
      const pool = this.workerSockets().filter((w) => !w.att.draining);
      const macThere = pool.some((w) => isMacAttachment(w.att));
      let cloudCtx: CloudRunContext | null = null;
      let cloudWork = false;
      const now = Date.now();
      for (const row of rows) {
        const candidates = pool.filter((w) => (w.att.capabilities ?? []).includes(row.type));
        const effective = effectiveRequirements(
          row.requirements,
          candidates.map((w) => w.att.features),
        );
        const waits =
          effective === null || !candidates.some((w) => workerMeets(w.att.features, effective));
        const ours = row.progressMessage?.startsWith(WAITING_MESSAGE_PREFIX) ?? false;
        const keep = ours ? null : row.progressMessage;
        let next: string | null;
        let notice: string | null = null;
        if (!waits) {
          next = keep;
        } else if (!cloudApi) {
          next = waitingMessage(row.type, row.requirements ?? []);
        } else {
          cloudCtx ??= await this.cloudContext();
          const verdict = cloudApiVerdict(row, cloudCtx);
          if (verdict.ok) {
            cloudWork = true;
            next = keep;
          } else if (macThere) {
            // A Mac is connected but cannot take it: as before (the reason only for a job with
            // requirements, no notice).
            next = row.requirements?.length ? waitingMessage(row.type, row.requirements) : keep;
          } else if (verdict.why === "no-key") {
            next = `${WAITING_MESSAGE_PREFIX} ${CLOUD_NO_GEMINI_KEY_NOTICE}`;
            notice = CLOUD_NO_GEMINI_KEY_NOTICE;
          } else {
            next = waitingMessage(row.type, row.requirements ?? []);
            notice = macNeededNotice(row.type, row.requirements ?? []);
          }
        }
        if (next === row.progressMessage) continue;
        const updated = await this.store.setQueuedMessage(row.id, next, now);
        if (!updated) continue;
        await this.publish(updated);
        if (notice && !ours) await this.postWaitingNotice(updated, notice);
      }
      if (cloudWork) await this.pokeCloudRunner();
    } catch (error) {
      console.warn("hub: could not mark waiting jobs", error);
    }
  }

  // --- the API's own runner (src/cloud-run) --------------------------------------------

  /** What the API's runner can do now (a Gemini key in the vault). */
  private async cloudContext(): Promise<CloudRunContext> {
    return { geminiReady: (await loadKeyRow(this.db, "gemini")) !== null };
  }

  /** Whether some connected (non-draining) worker may take the job, busy or not. */
  private anyWorkerMayTake(row: JobRow, pool: WorkerSocket[]): boolean {
    return pool.some(
      (w) => (w.att.capabilities ?? []).includes(row.type) && this.workerMayRun(w.att, row, pool),
    );
  }

  /** Wake the API's runner (it asks for its jobs with `cloudTake`). Never throws. */
  private async pokeCloudRunner(): Promise<void> {
    const ns = (this.env as { CLOUD_RUNNER?: DurableObjectNamespace<CloudRunnerPoke> })
      .CLOUD_RUNNER;
    if (!ns) return;
    try {
      await ns.get(ns.idFromName(CLOUD_RUNNER_NAME)).poke();
    } catch (error) {
      console.warn("hub: could not wake the cloud runner", error);
    }
  }

  /** The conversation a waiting job reports into: its run's, or `payload.conversationId`. */
  private async conversationOf(row: JobRow): Promise<string | null> {
    if (row.type === "chat.turn") {
      const run = await this.db.query.agentRuns.findFirst({
        where: eq(agentRuns.jobId, row.id),
        columns: { conversationId: true },
      });
      return run?.conversationId ?? null;
    }
    const id = (row.payload as { conversationId?: unknown } | null)?.conversationId;
    return typeof id === "string" && id ? id : null;
  }

  /** Post a waiting notice into the job's conversation (once per wait). Never throws. */
  private async postWaitingNotice(row: JobRow, text: string): Promise<void> {
    try {
      const conversationId = await this.conversationOf(row);
      if (!conversationId) return;
      const effects = newEffects();
      await executeChat(this.db, { kind: "postNotice", conversationId, text }, effects);
      await this.applyChatEffects(effects);
    } catch (error) {
      console.warn(`hub: could not post the waiting notice of job ${row.id}`, error);
    }
  }

  /**
   * The API's runner asks for its next job: the first queued one (priority, then FIFO) that no
   * connected worker may take and the runner can do. Claimed and acknowledged at once under
   * `CLOUD_API_WORKER_ID` with a lease the runner renews (`cloudTouch`); a runner that dies loses
   * the job when the lease runs out, like any worker. Null: nothing for it.
   */
  async cloudTake(): Promise<{ job: Job; attempt: number } | null> {
    return this.serial(async () => {
      if (!isCloud(this.env)) return null;
      const pool = this.workerSockets().filter((w) => !w.att.draining);
      let ctx: CloudRunContext | null = null;
      for (const row of await this.store.queuedForReview()) {
        if (this.anyWorkerMayTake(row, pool)) continue;
        ctx ??= await this.cloudContext();
        if (!cloudApiVerdict(row, ctx).ok) continue;
        const now = Date.now();
        const claimed = await this.store.claim(
          row.id,
          CLOUD_API_WORKER_ID,
          now,
          now + HUB_TIMING.ackTimeoutMs,
        );
        if (!claimed) continue;
        const held =
          (await this.store.touch(row.id, CLOUD_API_WORKER_ID, now, now + HUB_TIMING.leaseTtlMs)) ??
          claimed;
        await this.ensureAlarmBy(now + HUB_TIMING.leaseTtlMs);
        await this.publish(held);
        await this.broadcastPresence();
        return { job: toJob(held), attempt: held.attempts };
      }
      return null;
    });
  }

  /**
   * The runner still holds the job: renew its lease (and report progress). `held: false` when the
   * job is no longer the runner's (lost lease, finished); `cancel` when the owner cancelled it.
   */
  async cloudTouch(
    jobId: string,
    progress?: { value: number; message?: string | null },
  ): Promise<{ held: boolean; cancel: boolean }> {
    return this.serial(async () => {
      const now = Date.now();
      const row = await this.store.touch(
        jobId,
        CLOUD_API_WORKER_ID,
        now,
        now + HUB_TIMING.leaseTtlMs,
        progress
          ? { value: Math.max(0, Math.min(1, progress.value)), message: progress.message ?? null }
          : undefined,
      );
      if (!row) return { held: false, cancel: false };
      if (progress) await this.publish(row);
      return { held: true, cancel: !!row.cancelRequestedAt };
    });
  }

  /** The runner's result: the same rules as a worker's `job.result` (retry while attempts remain). */
  async cloudFinish(result: CloudJobResult): Promise<void> {
    await this.serial(async () => {
      const now = Date.now();
      const row = await this.store.get(result.jobId);
      if (row?.status === "running" && row.workerId === CLOUD_API_WORKER_ID) {
        const retry =
          result.status === "failed" &&
          result.retryable === true &&
          row.attempts < row.maxAttempts &&
          !row.cancelRequestedAt;
        const next = retry
          ? await this.store.requeue(row.id, now, {
              refundAttempt: false,
              error: result.error ?? null,
            })
          : await this.store.finish(
              row.id,
              now,
              result.status === "succeeded"
                ? { status: "succeeded", output: result.output ?? null }
                : result.status === "cancelled"
                  ? { status: "cancelled", error: result.error ?? null }
                  : { status: "failed", error: result.error ?? "job failed" },
            );
        if (next) {
          await this.publish(next);
          await this.broadcastPresence();
          await this.queueSeriesAfter(next);
        }
      }
      await this.dispatchQueued();
      await this.markWaiting();
      await this.scheduleAlarm();
    });
  }

  /** Lease expiry and stale sockets. */
  private async sweep(now: number): Promise<void> {
    const [lastSweep, planned] = await Promise.all([
      this.ctx.storage.get<number>(SWEEP_AT_KEY),
      this.ctx.storage.get<number>(SWEEP_PLAN_KEY),
    ]);
    await this.ctx.storage.put(SWEEP_AT_KEY, now);
    const workers = this.workerSockets();
    // An idle Hub plans its sweeps further apart: only a gap beyond the planned one (plus the
    // usual slack) means the Hub itself was suspended.
    const suspendGap = Math.max(
      HUB_TIMING.suspendGapMs,
      (planned ?? 0) + HUB_TIMING.suspendGapMs - HUB_TIMING.sweepIntervalMs,
    );
    if (lastSweep !== undefined && workers.length > 0 && now - lastSweep > suspendGap) {
      // The Hub was suspended with the workers (the Mac slept): the leases and the silence ran
      // out while nobody could talk. Give everyone one more lease instead of requeueing jobs
      // that are still running (each requeue burns an attempt; the third sleep used to fail the
      // job and throw its result away, C-10).
      for (const { ws, att } of workers) {
        att.lastSeenAt = now;
        ws.serializeAttachment(att);
      }
      const extended = await this.store.extendExpiredLeases(now, now + HUB_TIMING.leaseTtlMs);
      console.warn(
        `hub: woke up after ${Math.round((now - lastSweep) / 1000)} s; ${extended} lease(s) extended`,
      );
      return;
    }
    for (const { ws, att } of workers) {
      const seen = this.seenAt(ws, att);
      if (now - seen > HUB_TIMING.staleWorkerMs) {
        console.warn(`hub: worker ${att.workerId} silent for too long; closing`);
        if (isMacAttachment(att)) await this.ctx.storage.put(LAST_SEEN_KEY, seen);
        ws.serializeAttachment({ ...att, workerId: undefined });
        try {
          ws.close(CLOSE.stale, "no message within the stale timeout");
        } catch {
          // already closed
        }
      }
    }
    let changed = false;
    for (const row of await this.store.expiredLeases(now)) {
      await this.loseJob(row, now, "its lease expired");
      changed = true;
    }
    if (changed) {
      await this.broadcastPresence();
      await this.wakeCloud("requeued");
    }
  }

  /**
   * Empty the trash of what is older than the retention (P7), at most once an hour. A purge
   * failure is logged and never breaks the sweep.
   */
  /**
   * N15 / N16: queue `insights.sync` when a post's statistics are due and `comments.sync` every
   * 15 minutes or when replies wait. Looked at every 5 minutes at most; never two of a type. Runs
   * on the sweep while a worker is connected, when a worker connects (`onHello`: what came due
   * while none was there goes out at once) and, with no worker, on the one alarm `scheduleAlarm`
   * sets for the next statistics deadline: the job then waits in the queue (and wakes the cloud
   * worker when there is one) instead of being missed. Without a worker that runs jobs (the Mac's
   * or the cloud's; never the canvas runner alone) the 15-minute comment reads wait for one.
   */
  private async queueEngagementIfDue(now: number): Promise<void> {
    const sockets = this.workerSockets();
    const cadence = sockets.some((w) => !w.att.device && !isCanvasRunner(w.att.capabilities ?? []));
    // Only the Mac app's canvas runner (F3.11): its 5-minute sweep does not read the statistics
    // tables; the Mac worker's hello does when it comes.
    if (!cadence && sockets.length > 0) return;
    const last = (await this.ctx.storage.get<number>(ENGAGEMENT_CHECK_KEY)) ?? 0;
    if (now - last < ENGAGEMENT_CHECK_MS) return;
    await this.ctx.storage.put(ENGAGEMENT_CHECK_KEY, now);
    try {
      const lastComments = (await this.ctx.storage.get<number>(COMMENTS_QUEUED_KEY)) ?? 0;
      const due = await dueEngagementJobs(this.db, new Date(now), lastComments, { cadence });
      if (due.insights) {
        await this.onJobCreated(await insertQueuedJob(this.db, "insights.sync", {}, new Date(now)));
      }
      if (due.comments) {
        await this.ctx.storage.put(COMMENTS_QUEUED_KEY, now);
        await this.onJobCreated(await insertQueuedJob(this.db, "comments.sync", {}, new Date(now)));
      }
    } catch (error) {
      console.warn("hub: engagement sync check failed", error);
    }
  }

  /**
   * An import that succeeded brought posts into the brand's series: recompute its profile
   * (Faz S; one waiting job per brand). Never fails the result.
   */
  private async queueSeriesAfter(job: JobRow): Promise<void> {
    if (job.status !== "succeeded" || !job.brandId) return;
    if (!SERIES_TRIGGER_JOB_TYPES.includes(job.type)) return;
    try {
      const id = await insertSeriesProfileJob(this.db, job.brandId, "import", new Date());
      if (id) await this.onJobCreated(id);
    } catch (error) {
      console.warn("hub: could not queue brand.series_profile", error);
    }
  }

  private async purgeIfDue(now: number): Promise<void> {
    const last = (await this.ctx.storage.get<number>(PURGE_KEY)) ?? 0;
    if (now - last < PURGE_INTERVAL_MS) return;
    await this.ctx.storage.put(PURGE_KEY, now);
    // Expired cloud connect flows: their sealed secrets go (lib/oauth-flows.ts; never throws).
    await sweepOAuthFlows(this.db, now);
    try {
      const result = await purgeTrash(this.env, this.db, new Date(now));
      if (result.contents + result.assets > 0) {
        console.log(
          `hub: purged ${result.contents} post(s), ${result.assets} file(s), ${result.objects} object(s) from the trash`,
        );
      }
    } catch (error) {
      console.warn("hub: trash purge failed", error);
    }
  }

  /** The worker no longer has this running job: cancel, requeue, or give up. */
  private async loseJob(row: JobRow, now: number, why: string): Promise<void> {
    let next: JobRow | undefined;
    if (row.cancelRequestedAt) {
      next = await this.store.finish(row.id, now, { status: "cancelled" });
    } else if (!row.ackedAt) {
      // Never acknowledged: the worker probably never got it. Not an attempt.
      next = await this.store.requeue(row.id, now, { refundAttempt: true });
    } else if (row.attempts >= row.maxAttempts) {
      next = await this.store.finish(row.id, now, {
        status: "failed",
        error: `worker ${row.workerId ?? "?"} lost the job (${why}); gave up after ${row.attempts} attempt(s)`,
      });
    } else {
      next = await this.store.requeue(row.id, now, { refundAttempt: false });
    }
    if (next) await this.publish(next);
  }

  /**
   * The next sweep: the earliest lease deadline, and while a worker is connected at least every
   * `sweepIntervalMs` when jobs run or wait, every `idleSweepIntervalMs` when there are none (an
   * idle Hub sleeps; the engagement check, the purge and stale sockets have minutes to spare).
   * With no worker there is no periodic sweep, only the next statistics deadline
   * (`engagementDeadline`): one alarm, and none while the queued `insights.sync` waits for a worker.
   */
  private async scheduleAlarm(): Promise<void> {
    const now = Date.now();
    let next = await this.store.nextLeaseDeadline();
    if (this.workerSockets().length > 0) {
      const busy = next !== null || (await this.store.queueLength()) > 0;
      const plan = busy ? HUB_TIMING.sweepIntervalMs : HUB_TIMING.idleSweepIntervalMs;
      await this.ctx.storage.put(SWEEP_PLAN_KEY, plan);
      next = Math.min(next ?? Number.POSITIVE_INFINITY, now + plan);
    } else {
      const due = await this.engagementDeadline(now);
      if (due !== null) next = Math.min(next ?? Number.POSITIVE_INFINITY, due);
    }
    if (next === null) {
      await this.ctx.storage.deleteAlarm();
    } else {
      await this.ctx.storage.setAlarm(Math.max(next, now + 50));
    }
  }

  /**
   * No worker: when the alarm must look at the statistics again (`nextEngagementDueAt`), never
   * sooner than the 5-minute engagement check allows (so a deadline in the past cannot make the
   * alarm loop). Null: nothing to wake up for. Failures never break the schedule.
   */
  private async engagementDeadline(now: number): Promise<number | null> {
    try {
      const at = await nextEngagementDueAt(this.db, new Date(now));
      if (at === null) return null;
      const last = (await this.ctx.storage.get<number>(ENGAGEMENT_CHECK_KEY)) ?? 0;
      return Math.max(at, last + ENGAGEMENT_CHECK_MS, now);
    } catch (error) {
      console.warn("hub: could not plan the next statistics check", error);
      return null;
    }
  }

  /** Make sure the alarm fires no later than `deadline`. */
  private async ensureAlarmBy(deadline: number): Promise<void> {
    const current = await this.ctx.storage.getAlarm();
    if (current === null || current > deadline) await this.ctx.storage.setAlarm(deadline);
  }

  // --- presence and fan-out ------------------------------------------------------------

  private async onSocketGone(ws: WebSocket): Promise<void> {
    const att = attachmentOf(ws);
    if (att.role !== "worker" || !att.workerId) return;
    if (isMacAttachment(att)) await this.ctx.storage.put(LAST_SEEN_KEY, this.seenAt(ws, att));
    // Running jobs keep their lease: a quick reconnect (hello.activeJobIds)
    // keeps them; otherwise the alarm requeues them when the lease runs out.
    await this.serial(async () => {
      await this.markWaiting();
      await this.broadcastPresence(ws);
      await this.scheduleAlarm();
      await this.wakeCloud("worker-gone", ws);
    });
  }

  /**
   * Wake the on-demand cloud worker when a queued job needs it (hub/cloud-wake.ts). A no-op
   * without the optional `CLOUD_WORKER` binding.
   */
  private async wakeCloud(reason: CloudWakeReason, gone?: WebSocket): Promise<void> {
    await wakeCloudWorkerIfNeeded({
      binding: cloudWorkerBinding(this.env),
      storage: this.ctx.storage,
      queued: () => queuedForWake(this.db),
      connected: this.workerSockets()
        .filter((w) => w.ws !== gone)
        .map((w) => w.att),
      reason,
    });
  }

  private async computePresence(exclude?: WebSocket): Promise<WorkerPresence> {
    // The Mac worker first; the Mac app's canvas runner (canvas jobs only) and the cloud worker
    // after it, never what makes the Mac "online" or its last-seen time.
    const all = this.workerSockets().filter(({ ws }) => ws !== exclude);
    const mac = all.filter((w) => isMacAttachment(w.att));
    const workers = [...mac, ...all.filter((w) => !mac.includes(w))];
    const [running, queueLength, stored, usage, claude, gemini, providers, tools] =
      await Promise.all([
        this.store.running(),
        this.store.queueLength(),
        this.ctx.storage.get<number>(LAST_SEEN_KEY),
        this.ctx.storage.get<WorkerUsage>(USAGE_KEY),
        this.ctx.storage.get<ClaudeAccount>(CLAUDE_KEY),
        this.ctx.storage.get<GeminiAccount>(GEMINI_KEY),
        this.ctx.storage.get<AiProviderStatus[]>(PROVIDERS_KEY),
        this.ctx.storage.get<ToolStatus[]>(TOOLS_KEY),
      ]);
    const lastSeen = Math.max(stored ?? 0, ...mac.map((w) => this.seenAt(w.ws, w.att)));
    return {
      online: mac.some((w) => !w.att.draining),
      lastSeenAt: lastSeen > 0 ? new Date(lastSeen).toISOString() : null,
      workers: workers.map(({ ws, att }) => ({
        workerId: att.workerId,
        ...(att.workerVersion ? { workerVersion: att.workerVersion } : {}),
        capabilities: att.capabilities ?? [],
        concurrency: att.concurrency ?? 1,
        connectedAt: new Date(att.connectedAt).toISOString(),
        lastSeenAt: new Date(this.seenAt(ws, att)).toISOString(),
        draining: att.draining ?? false,
        ...(att.preference !== undefined ? { preference: att.preference } : {}),
        ...(att.features ? { features: att.features } : {}),
      })),
      currentJobs: running.map((r) => {
        const job = toJob(r);
        return {
          id: job.id,
          type: job.type,
          ...(job.brandId ? { brandId: job.brandId } : {}),
          ...(job.workerId ? { workerId: job.workerId } : {}),
          ...(job.progress !== undefined ? { progress: job.progress } : {}),
          ...(job.progressMessage ? { progressMessage: job.progressMessage } : {}),
          ...(job.startedAt ? { startedAt: job.startedAt } : {}),
        };
      }),
      queueLength,
      ...(usage ? { usage } : {}),
      ...(claude ? { claude } : {}),
      ...(gemini ? { gemini } : {}),
      ...(providers ? { providers } : {}),
      ...(tools ? { tools } : {}),
    };
  }

  private async broadcastPresence(exclude?: WebSocket): Promise<void> {
    const clients = this.ctx.getWebSockets("client");
    const followers = this.ctx.getWebSockets("conversation");
    if (clients.length === 0 && followers.length === 0) return;
    const presence = await this.computePresence(exclude);
    for (const ws of clients) this.sendClient(ws, { type: "presence", presence });
    for (const ws of followers) this.sendConversation(ws, { type: "presence", presence });
  }

  /**
   * Send a job change to every client watching that job, its brand, or
   * everything; then let the chat layer react (run / plan item status).
   */
  private async publish(row: JobRow): Promise<void> {
    const targets = new Set<WebSocket>([
      ...this.ctx.getWebSockets(`job:${row.id}`),
      ...(row.brandId ? this.ctx.getWebSockets(`brand:${row.brandId}`) : []),
      ...this.ctx.getWebSockets("all"),
    ]);
    if (targets.size > 0) {
      const frame = encodeJobStreamMessage({ type: "job.updated", job: toJob(row) });
      for (const ws of targets) trySend(ws, frame);
    }
    if (row.type === "chat.turn" || row.type === "content.generate") {
      const effects = newEffects();
      try {
        await onJobChanged(this.db, row, effects);
      } catch (error) {
        // Never let chat bookkeeping break job dispatch.
        console.error(`hub: chat hook for job ${row.id} failed`, error);
      }
      await this.applyChatEffects(effects);
    }
  }

  // --- conversations -----------------------------------------------------------------------

  private async applyChatEffects(effects: ChatEffects): Promise<void> {
    for (const id of effects.conversations) await this.pushConversation(id);
    for (const id of effects.jobsCreated) await this.onJobCreated(id);
    for (const id of effects.jobsToCancel) await this.cancelJobNow(id);
  }

  /** First frame of a job-stream client socket: a snapshot of recent jobs + presence. */
  private async openClient(
    ws: WebSocket,
    jobId: string | undefined,
    brandId: string | undefined,
  ): Promise<void> {
    const rows = await this.store.recent(
      { ...(jobId ? { jobId } : {}), ...(brandId ? { brandId } : {}) },
      SNAPSHOT_LIMIT,
    );
    this.sendClient(ws, {
      type: "jobs.snapshot",
      jobs: rows.map(toJob),
      presence: await this.computePresence(),
    });
  }

  /** First frames of a conversation socket: replay since `after`, or a snapshot. */
  private async openConversation(
    ws: WebSocket,
    conversationId: string,
    after: number | undefined,
  ): Promise<void> {
    const conv = await requireConversation(this.db, conversationId);
    const presence = await this.computePresence();
    let lastSent: number;
    const canResume =
      after !== undefined &&
      Number.isInteger(after) &&
      after >= 0 &&
      after <= conv.lastSeq &&
      conv.lastSeq - after <= CONVERSATION_REPLAY_LIMIT;
    if (canResume) {
      const events = await eventsAfter(this.db, conversationId, after, CONVERSATION_REPLAY_LIMIT);
      for (const event of events) this.sendConversation(ws, event);
      lastSent = events.at(-1)?.seq ?? after;
      this.sendConversation(ws, {
        type: "conversation.resumed",
        seq: lastSent,
        replayed: events.length,
        presence,
      });
    } else {
      const snapshot = await conversationSnapshot(this.db, conversationId);
      lastSent = snapshot.seq;
      this.sendConversation(ws, { type: "conversation.snapshot", ...snapshot, presence });
    }
    try {
      const before = attachmentOf(ws);
      ws.serializeAttachment({
        ...(before.role === "conversation" && before.client ? { client: true } : {}),
        role: "conversation",
        connectedAt: Date.now(),
        conversationId,
        lastSentSeq: lastSent,
      } satisfies ConversationAttachment);
    } catch {
      // closed meanwhile
    }
  }

  /** Send each socket of the conversation the stored events it has not seen yet, in seq order. */
  private async pushConversation(conversationId: string): Promise<void> {
    const sockets: Array<{ ws: WebSocket; att: ConversationAttachment }> = [];
    for (const ws of this.ctx.getWebSockets(`conv:${conversationId}`)) {
      const att = attachmentOf(ws);
      if (att.role === "conversation" && att.lastSentSeq >= 0) sockets.push({ ws, att });
    }
    if (sockets.length === 0) return;
    let from = Math.min(...sockets.map((s) => s.att.lastSentSeq));
    for (;;) {
      const events = await eventsAfter(this.db, conversationId, from, CONVERSATION_REPLAY_LIMIT);
      for (const { ws, att } of sockets) {
        const fresh = events.filter((e) => e.seq > att.lastSentSeq);
        const last = fresh.at(-1);
        if (!last) continue;
        for (const event of fresh) this.sendConversation(ws, event);
        att.lastSentSeq = last.seq;
        try {
          ws.serializeAttachment(att);
        } catch {
          // closing
        }
      }
      const tail = events.at(-1);
      if (!tail || events.length < CONVERSATION_REPLAY_LIMIT) break;
      from = tail.seq;
    }
  }

  private sendConversation(ws: WebSocket, message: ConversationStreamMessage): void {
    const att = attachmentOf(ws);
    if (att.role === "conversation" && att.client) {
      const frame = toClientFrame(message);
      if (frame) trySend(ws, encodeClientConversationStreamMessage(frame));
      return;
    }
    if (att.role === "conversation" && att.scoped && "presence" in message) {
      trySend(
        ws,
        encodeConversationStreamMessage({ ...message, presence: scopedPresence(message.presence) }),
      );
      return;
    }
    trySend(ws, encodeConversationStreamMessage(message));
  }

  private sendClient(ws: WebSocket, message: JobStreamMessage): void {
    const att = attachmentOf(ws);
    if (att.role === "client" && att.scoped && "presence" in message) {
      trySend(
        ws,
        encodeJobStreamMessage({ ...message, presence: scopedPresence(message.presence) }),
      );
      return;
    }
    trySend(ws, encodeJobStreamMessage(message));
  }

  private sendToWorker(workerId: string, message: HubToWorkerMessage): void {
    const target = this.workerSockets().find((w) => w.att.workerId === workerId);
    if (target) trySend(target.ws, encodeMessage(message));
  }

  /**
   * When the worker last showed signs of life: its last message the Hub handled, or its last
   * keepalive ping the runtime answered without waking the Hub (auto-response), whichever is later.
   */
  private seenAt(ws: WebSocket, att: WorkerAttachment): number {
    let auto = 0;
    try {
      auto = this.ctx.getWebSocketAutoResponseTimestamp(ws)?.getTime() ?? 0;
    } catch {
      // closing, or a runtime without auto-response
    }
    return Math.max(att.lastSeenAt, auto);
  }

  /**
   * The Mac worker's sockets: every identified worker but the Mac app's canvas runner and a
   * cloud worker (one that announced features without `host:mac`).
   */
  private macWorkers(): WorkerSocket[] {
    return this.workerSockets().filter((w) => isMacAttachment(w.att));
  }

  /** Identified (post-hello) worker sockets. */
  private workerSockets(): WorkerSocket[] {
    const out: WorkerSocket[] = [];
    for (const ws of this.ctx.getWebSockets("worker")) {
      const att = attachmentOf(ws);
      if (att.role === "worker" && att.workerId) {
        out.push({ ws, att: att as WorkerSocket["att"] });
      }
    }
    return out;
  }

  /** Run `fn` after everything queued before it; failures do not block the queue. */
  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(fn, fn);
    this.chain = run.catch((error: unknown) => console.error("hub: operation failed", error));
    return run;
  }
}

/**
 * `device:<id>` when a paired device opened the stream; `session:<id>` and `user:<id>` when an
 * account session did (set by the Worker route from the authenticated principal, never by the
 * client: `streamTarget` in routes/jobs.ts). Revoking closes the tagged sockets.
 */
function principalTags(url: URL): string[] {
  const tags: string[] = [];
  const device = url.searchParams.get("device");
  if (device) tags.push(`device:${device}`);
  const session = url.searchParams.get("session");
  if (session) tags.push(`session:${session}`);
  const user = url.searchParams.get("user");
  if (user) tags.push(`user:${user}`);
  return tags;
}

/**
 * The owner's Mac worker: not the canvas runner (canvas jobs only), and not a worker that
 * announced features without `host:mac` (the cloud worker). A worker without features is an
 * older Mac worker.
 */
function isMacAttachment(att: WorkerAttachment): boolean {
  if (att.device || isCanvasRunner(att.capabilities ?? [])) return false;
  return att.features === undefined || att.features.includes("host:mac");
}

/** A phone's canvas worker comes after every other worker ("Mac first"). */
const DEVICE_WORKER_PREFERENCE = -1000;

/**
 * Whether a phone's canvas worker may take `row`: a job of its brands (the owner's phone: any),
 * and only while no other worker that runs the type is connected — the Mac app's canvas runner
 * keeps the canvas jobs whenever it is there, even when it is busy (they wait for it).
 */
export function deviceMayRun(
  device: { brands: string[] | null },
  row: Pick<JobRow, "type" | "brandId">,
  pool: readonly { att: { capabilities?: string[]; device?: unknown; draining?: boolean } }[],
): boolean {
  if (device.brands !== null && (!row.brandId || !device.brands.includes(row.brandId)))
    return false;
  return !pool.some(
    (w) => !w.att.device && !w.att.draining && (w.att.capabilities ?? []).includes(row.type),
  );
}

/** The worker's capabilities in one lane (unknown types are heavy, as `jobLane` says). */
function laneTypes(capabilities: readonly string[], lane: JobLane): string[] {
  return capabilities.filter((type) => jobLane(type) === lane);
}

/** Presence as an Admin sees it (lib/presence-scope.ts). */
export { scopedPresence };

function attachmentOf(ws: WebSocket): Attachment {
  const raw = ws.deserializeAttachment() as Partial<Attachment> | null;
  if (raw?.role === "client") return raw as ClientAttachment;
  if (raw?.role === "conversation") return raw as ConversationAttachment;
  if (raw?.role === "mirror") return raw as MirrorAttachment;
  return { role: "worker", connectedAt: 0, lastSeenAt: 0, ...(raw ?? {}) } as WorkerAttachment;
}

function sendWorker(ws: WebSocket, message: HubToWorkerMessage): void {
  ws.send(encodeMessage(message));
}

function trySend(ws: WebSocket, frame: string): void {
  try {
    ws.send(frame);
  } catch {
    // Socket is closing; the close handler cleans up.
  }
}

function resultOf(message: JobResultMessage) {
  switch (message.status) {
    case "succeeded":
      return { status: "succeeded" as const, output: message.output ?? null };
    case "failed":
      return { status: "failed" as const, error: message.error ?? "job failed" };
    case "cancelled":
      return { status: "cancelled" as const, error: message.error ?? null };
  }
}
