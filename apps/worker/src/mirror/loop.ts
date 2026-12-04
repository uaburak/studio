/**
 * The Mac's mirror loop (Aşama 5; docs/raporlar/2026-12-04/MAC-ONCELIKLI-PLAN.md).
 *
 * Mac yerel kipteyken bütün veri Mac'te; bulut yalnızca müşterinin göreceğini, yayınlanacak
 * zamanlamaları ve müşteri sohbetini tutar. Bu döngü ikisini eşitler:
 *
 * - PUSH: the local API's outbox (`/api/worker/mirror/outbox`) page by page: the media the page
 *   names first (only what the cloud lacks, by hash), then the rows (`POST /api/mirror/batch`),
 *   then the acknowledgement (cursor, marks) to the local API. Runs when the local API says
 *   something mirrored changed (`hub.notify` `mirror`, a couple of seconds later so a burst of
 *   writes makes one round), and in every safety-net round.
 * - PULL: the cloud's change feed (`GET /api/mirror/changes`) from the saved cursor, written here
 *   through `/api/worker/mirror/apply` (customers' uploads stored first). Runs when the cloud's
 *   mirror stream says so (`studio.changed` `mirror`, one WebSocket), when the stream (re)opens
 *   and in every safety-net round — so what piled up while the Mac was off arrives at start.
 * - A safety-net round every 15 minutes; no polling otherwise.
 * - Failures back off exponentially (5 s … 15 min) and retry; the next nudge does not wait.
 * - OFF unless configured: without the cloud address and mirror token in the Mac's vault
 *   (`/api/worker/mirror/config`) nothing runs — no socket, no timer. `hub.notify` `publishing`
 *   (the settings changed) reads the config again.
 *
 * While mirroring is on, the cloud publishes and the Mac publishes nothing: the local API tells
 * the schedule loop so (`apiPublishes` in its config) and refuses local claims.
 */
import {
  type ApiClient,
  ApiError,
  createApiClient,
  KEEPALIVE_PING_FRAME,
  MIRROR_CHANGE_TOPIC,
  type WorkerMirrorConfig,
} from "@studio/contract";
import type { StudioApi } from "../api.ts";
import { type BackoffOptions, backoffDelay } from "../backoff.ts";
import { describeError } from "../connection.ts";
import { type Logger, silentLogger } from "../log.ts";
import { nodeSocketFactory, type SocketFactory, type SocketLike } from "../socket.ts";

export interface MirrorLoopOptions {
  /** A full round (push and pull) at least this often while on (default 15 min). */
  safetyNetMs?: number;
  /** A local change is pushed this long after the nudge (default 2 s; nudges in between join). */
  pushDelayMs?: number;
  /** A cloud nudge is pulled this long after it (default 250 ms). */
  pullDelayMs?: number;
  /** The first round after `start` / a config change (default 3 s). */
  firstRoundDelayMs?: number;
  /** Retry after a failed round. */
  backoff?: BackoffOptions;
  /** Reconnect of the mirror stream. */
  socketBackoff?: BackoffOptions;
  /** Keepalive ping on the stream; 0 off (default 30 s). A silent stream is reopened. */
  pingIntervalMs?: number;
  /** Most pages per push / pull round (the rest follow in the next round, at once). */
  maxPages?: number;
  /** Largest media file uploaded (bytes; default 300 MB). */
  maxMediaBytes?: number;
}

export const MIRROR_DEFAULTS = {
  safetyNetMs: 15 * 60_000,
  pushDelayMs: 2_000,
  pullDelayMs: 250,
  firstRoundDelayMs: 3_000,
  backoff: { baseMs: 5_000, maxMs: 15 * 60_000, jitter: 0.2 },
  socketBackoff: { baseMs: 2_000, maxMs: 5 * 60_000, jitter: 0.2 },
  pingIntervalMs: 30_000,
  maxPages: 25,
  maxMediaBytes: 300 * 1024 * 1024,
} as const satisfies Required<MirrorLoopOptions>;

export interface MirrorLoopDeps {
  /** The local API (worker token). */
  api: StudioApi;
  logger?: Logger;
  socketFactory?: SocketFactory;
  /** fetch for the cloud API (tests inject one). */
  fetch?: typeof fetch;
  random?: () => number;
}

type Want = { push: boolean; pull: boolean };

export class MirrorLoop {
  private readonly o: Required<MirrorLoopOptions>;
  private readonly log: Logger;
  private started = false;
  private config: WorkerMirrorConfig | null = null;
  private cloud: ApiClient | null = null;
  private pullCursor: string | null = null;
  private want: Want = { push: false, pull: false };
  private timer: ReturnType<typeof setTimeout> | undefined;
  private timerAt = Number.POSITIVE_INFINITY;
  private safetyTimer: ReturnType<typeof setTimeout> | undefined;
  private running: Promise<void> | undefined;
  /** A round was asked for while one ran: plan it for then (ms; infinity: none). */
  private deferredAt = Number.POSITIVE_INFINITY;
  private failures = 0;
  private socket: SocketLike | undefined;
  private socketAttempts = 0;
  private socketTimer: ReturnType<typeof setTimeout> | undefined;
  private pingTimer: ReturnType<typeof setInterval> | undefined;
  private lastFrameAt = 0;
  private lastReport: string | null = null;
  private configLoading: Promise<void> | undefined;
  /** Rounds finished (tests). */
  rounds = 0;

  constructor(
    private readonly deps: MirrorLoopDeps,
    options: MirrorLoopOptions = {},
  ) {
    this.o = { ...MIRROR_DEFAULTS, ...options };
    this.log = deps.logger ?? silentLogger;
  }

  /** Mirroring is configured and running. */
  get enabled(): boolean {
    return this.config?.enabled === true;
  }

  /** The stream to the cloud is open (tests, logs). */
  get streaming(): boolean {
    return this.socket?.isOpen() === true;
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    void this.loadConfig();
  }

  async stop(): Promise<void> {
    this.started = false;
    this.clearTimers();
    this.closeSocket();
    await this.configLoading?.catch(() => undefined);
    await this.running?.catch(() => undefined);
  }

  /**
   * `hub.notify` from the local API: `mirror` (something mirrored changed here: push soon),
   * `publishing` (the settings changed: read the config again).
   */
  notify(topics: readonly string[]): void {
    if (!this.started) return;
    if (topics.includes("publishing")) void this.loadConfig();
    if (topics.includes("mirror") && this.enabled) this.request({ push: true }, this.o.pushDelayMs);
  }

  /** Run a full round now and wait for it (tests; the app's "Şimdi eşitle"). */
  async syncNow(): Promise<void> {
    if (!this.config) await this.loadConfig();
    if (!this.enabled) return;
    this.want = { push: true, pull: true };
    await this.runRound();
  }

  // --- config ------------------------------------------------------------------------------------

  private loadConfig(): Promise<void> {
    this.configLoading ??= (async () => {
      try {
        const next = await this.deps.api.client.workerMirror.config();
        this.applyConfig(next);
      } catch (error) {
        // An older local API (404) or a sealed token that cannot be opened (409): off.
        if (error instanceof ApiError && (error.status === 404 || error.status === 409)) {
          if (error.status === 409) this.log.warn(`mirror: ${error.message}`);
          this.applyConfig({ enabled: false, url: null, token: null, pullCursor: null });
        } else {
          this.log.warn(`mirror: config could not be read: ${describeError(error)}`);
          if (this.started) this.request({}, this.retryDelay(), true);
        }
      } finally {
        this.configLoading = undefined;
      }
    })();
    return this.configLoading;
  }

  private applyConfig(next: WorkerMirrorConfig): void {
    const before = this.config;
    this.config = next;
    const same =
      before?.enabled === next.enabled && before.url === next.url && before.token === next.token;
    if (!next.enabled || !next.url || !next.token) {
      if (before?.enabled) this.log.info("mirror: off");
      this.cloud = null;
      this.clearTimers();
      this.closeSocket();
      return;
    }
    if (same && this.cloud) {
      // Read again (or first read before `start`): make sure the stream runs.
      this.openSocket();
      return;
    }
    this.log.info(`mirror: on → ${next.url}`);
    this.cloud = createApiClient({
      baseUrl: next.url,
      workerToken: next.token,
      ...(this.deps.fetch ? { fetch: this.deps.fetch } : {}),
    });
    this.pullCursor = next.pullCursor;
    this.failures = 0;
    this.closeSocket();
    this.openSocket();
    this.request({ push: true, pull: true }, this.o.firstRoundDelayMs);
  }

  // --- timing ------------------------------------------------------------------------------------

  private clearTimers(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    this.timerAt = Number.POSITIVE_INFINITY;
    if (this.safetyTimer) clearTimeout(this.safetyTimer);
    this.safetyTimer = undefined;
  }

  private retryDelay(): number {
    return backoffDelay(Math.max(0, this.failures - 1), {
      ...this.o.backoff,
      ...(this.deps.random ? { random: this.deps.random } : {}),
    });
  }

  /** Ask for a round in `delayMs` (an earlier one already planned stays). */
  private request(want: Partial<Want>, delayMs: number, configOnly = false): void {
    if (!this.started) return;
    this.want = { push: this.want.push || !!want.push, pull: this.want.pull || !!want.pull };
    const at = Date.now() + Math.max(0, delayMs);
    if (this.running) {
      // Planned when the round ends, at the earliest time asked for meanwhile.
      this.deferredAt = Math.min(this.deferredAt, at);
      return;
    }
    if (this.timer && this.timerAt <= at) return;
    if (this.timer) clearTimeout(this.timer);
    this.timerAt = at;
    this.timer = setTimeout(
      () => {
        this.timer = undefined;
        this.timerAt = Number.POSITIVE_INFINITY;
        if (configOnly && !this.config) {
          void this.loadConfig();
          return;
        }
        void this.runRound();
      },
      Math.max(0, delayMs),
    );
    this.timer.unref?.();
  }

  private planSafetyNet(): void {
    if (this.safetyTimer) clearTimeout(this.safetyTimer);
    if (!this.started || !this.enabled) return;
    this.safetyTimer = setTimeout(() => {
      this.safetyTimer = undefined;
      this.request({ push: true, pull: true }, 0);
    }, this.o.safetyNetMs);
    this.safetyTimer.unref?.();
  }

  private runRound(): Promise<void> {
    if (this.running) {
      this.deferredAt = Math.min(this.deferredAt, Date.now());
      return this.running;
    }
    const run = this.round().finally(() => {
      this.running = undefined;
      const at = this.deferredAt;
      this.deferredAt = Number.POSITIVE_INFINITY;
      if (at !== Number.POSITIVE_INFINITY && this.started) {
        this.request({}, Math.max(0, at - Date.now()));
      }
    });
    this.running = run;
    return run;
  }

  private async round(): Promise<void> {
    if (!this.enabled || !this.cloud) return;
    const want = this.want;
    this.want = { push: false, pull: false };
    if (!want.push && !want.pull) return;
    let error: string | null = null;
    let more = false;
    try {
      if (want.push) more = (await this.push()) || more;
      if (want.pull) more = (await this.pull()) || more;
      this.failures = 0;
    } catch (err) {
      error = describeError(err);
      this.failures++;
      this.log.warn(`mirror: round failed (${this.failures}): ${error}`);
      if (err instanceof ApiError && err.status === 409 && err.message.includes("kapalı")) {
        await this.loadConfig();
      }
    }
    this.rounds++;
    await this.report(error);
    if (!this.started || !this.enabled) return;
    if (error) {
      // Try the same again, later and later.
      this.want = { push: this.want.push || want.push, pull: this.want.pull || want.pull };
      this.request({}, this.retryDelay());
    } else if (more) {
      this.request(want, 0);
    }
    this.planSafetyNet();
  }

  /** The round's result to the local API (status screens), when it changed. */
  private async report(error: string | null): Promise<void> {
    const key = error ?? "ok";
    if (key === this.lastReport) return;
    try {
      await this.deps.api.client.workerMirror.ack({ ok: error === null, error });
      this.lastReport = key;
    } catch {
      // Not reachable now: the next round reports.
    }
  }

  // --- push --------------------------------------------------------------------------------------

  /** Pushes pages until the outbox is empty (or `maxPages`); true when more is waiting. */
  private async push(): Promise<boolean> {
    const cloud = this.cloud;
    if (!cloud) return false;
    for (let page = 0; page < this.o.maxPages; page++) {
      const out = await this.deps.api.client.workerMirror.outbox({ limit: 200 });
      if (out.media.length > 0) await this.uploadMedia(cloud, out.media);
      if (out.items.length > 0) {
        const res = await cloud.mirror.batch({ items: out.items });
        for (const r of res.rejected) {
          const item = out.items[r.index];
          this.log.warn(
            `mirror: the cloud refused ${item?.op ?? "?"} ${item?.table ?? "?"}: ${r.error}`,
          );
        }
      }
      await this.deps.api.client.workerMirror.ack({
        cursor: out.cursor,
        marks: out.marks,
        deleted: out.deleted,
        smallHash: out.smallHash,
      });
      if (!out.more) return false;
    }
    return true;
  }

  private async uploadMedia(
    cloud: ApiClient,
    media: { key: string; sha256: string; bytes: number; assetId: string }[],
  ): Promise<void> {
    const { missing } = await cloud.mirror.checkMedia({
      items: media.map(({ key, sha256, bytes }) => ({ key, sha256, bytes })),
    });
    const wanted = new Set(missing);
    for (const ref of media) {
      if (!wanted.has(ref.key)) continue;
      if (ref.bytes > this.o.maxMediaBytes) {
        this.log.warn(`mirror: ${ref.key} is too large to mirror (${ref.bytes} bytes)`);
        continue;
      }
      let file: { bytes: Uint8Array; contentType: string };
      try {
        file = await this.deps.api.downloadAsset(ref.assetId, { maxBytes: this.o.maxMediaBytes });
      } catch (error) {
        if (error instanceof ApiError && error.status === 404) {
          this.log.warn(`mirror: the file of asset ${ref.assetId} is missing here; skipped`);
          continue;
        }
        throw error;
      }
      await cloud.mirror.putMedia(ref.key, {
        body: file.bytes,
        contentType: file.contentType,
        sha256: ref.sha256,
      });
    }
  }

  // --- pull --------------------------------------------------------------------------------------

  /** Applies the cloud's changes page by page; true when more is waiting. */
  private async pull(): Promise<boolean> {
    const cloud = this.cloud;
    if (!cloud) return false;
    for (let page = 0; page < this.o.maxPages; page++) {
      const since = this.pullCursor;
      const changes = await cloud.mirror.changes({ ...(since ? { since } : {}), limit: 200 });
      for (const item of changes.items) {
        if (item.table !== "assets") continue;
        const key = typeof item.row.object_key === "string" ? item.row.object_key : null;
        if (!key) continue;
        const file = await cloud.mirror.getMedia(key);
        await this.deps.api.client.workerMirror.putMedia(key, file);
      }
      if (changes.items.length > 0 || changes.cursor !== since) {
        await this.deps.api.client.workerMirror.apply({
          items: changes.items,
          cursor: changes.cursor,
        });
        this.pullCursor = changes.cursor;
      }
      if (!changes.more) return false;
    }
    return true;
  }

  // --- the cloud's mirror stream ------------------------------------------------------------------

  private openSocket(): void {
    const config = this.config;
    if (!this.started || !config?.enabled || !config.url || !config.token || this.socket) return;
    const url = `${config.url.replace(/^http/i, "ws")}/api/mirror/stream`;
    const factory = this.deps.socketFactory ?? nodeSocketFactory;
    let socket: SocketLike | undefined;
    try {
      socket = factory(
        url,
        {
          onOpen: () => {
            this.socketAttempts = 0;
            this.lastFrameAt = Date.now();
            this.startPing();
            // Whatever happened while the stream was down.
            this.request({ pull: true }, this.o.pullDelayMs);
          },
          onMessage: (data) => {
            this.lastFrameAt = Date.now();
            if (isMirrorNudge(data)) this.request({ pull: true }, this.o.pullDelayMs);
          },
          onClose: () => {
            if (this.socket === socket) this.socket = undefined;
            this.stopPing();
            this.reconnectLater();
          },
          onError: (error) => {
            this.log.debug(`mirror: stream error: ${describeError(error)}`);
          },
        },
        { headers: { Authorization: `Bearer ${config.token}` } },
      );
    } catch (error) {
      this.log.warn(`mirror: stream could not open: ${describeError(error)}`);
      this.reconnectLater();
      return;
    }
    this.socket = socket;
  }

  private reconnectLater(): void {
    if (!this.started || !this.enabled || this.socketTimer) return;
    const delay = backoffDelay(this.socketAttempts++, {
      ...this.o.socketBackoff,
      ...(this.deps.random ? { random: this.deps.random } : {}),
    });
    this.socketTimer = setTimeout(() => {
      this.socketTimer = undefined;
      this.openSocket();
    }, delay);
    this.socketTimer.unref?.();
  }

  private startPing(): void {
    this.stopPing();
    if (this.o.pingIntervalMs <= 0) return;
    this.pingTimer = setInterval(() => {
      const socket = this.socket;
      if (!socket?.isOpen()) return;
      // A stream that answers nothing for long is half-open: reopen it.
      if (Date.now() - this.lastFrameAt > this.o.pingIntervalMs * 2.5) {
        socket.close(4000, "no answer");
        return;
      }
      try {
        socket.send(KEEPALIVE_PING_FRAME);
      } catch {
        // closing
      }
    }, this.o.pingIntervalMs);
    this.pingTimer.unref?.();
  }

  private stopPing(): void {
    if (this.pingTimer) clearInterval(this.pingTimer);
    this.pingTimer = undefined;
  }

  private closeSocket(): void {
    if (this.socketTimer) clearTimeout(this.socketTimer);
    this.socketTimer = undefined;
    this.stopPing();
    const socket = this.socket;
    this.socket = undefined;
    try {
      socket?.close(1000, "mirror off");
    } catch {
      // already closed
    }
  }
}

/** A `studio.changed` frame naming `mirror`. */
export function isMirrorNudge(data: unknown): boolean {
  if (typeof data !== "string") return false;
  try {
    const frame = JSON.parse(data) as { type?: unknown; topics?: unknown };
    return (
      frame.type === "studio.changed" &&
      Array.isArray(frame.topics) &&
      frame.topics.includes(MIRROR_CHANGE_TOPIC)
    );
  } catch {
    return false;
  }
}
