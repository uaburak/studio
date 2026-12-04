import {
  decodeMessage,
  encodeMessage,
  type HelloMessage,
  PROTOCOL_VERSION,
  type ProtocolMessage,
  type WorkerToHubMessage,
} from "@studio/contract";
import { type BackoffOptions, backoffDelay } from "./backoff.ts";
import { type Logger, silentLogger } from "./log.ts";
import type { SocketFactory, SocketLike } from "./socket.ts";

export type ConnectionState = "idle" | "connecting" | "connected" | "waiting" | "stopped";

/**
 * Why the hub socket could not open, as an HTTP look at `/api/hub` sees it (worker.ts
 * `probeHub`): `unauthorized` (401: a wrong, unknown or revoked token), `tls` (certificate,
 * clock or host name), `unreachable` (DNS, refused, timeout), `ok` (the API took the token; the
 * socket failed for another reason), `other` (any other answer).
 */
export type HubProbeResult = {
  kind: "ok" | "unauthorized" | "tls" | "unreachable" | "other";
  detail: string;
};

/** Close code the hub uses when the worker token behind the socket was revoked (hub/config.ts). */
export const CLOSE_REVOKED = 4004;

const TLS_ERROR =
  /cert|certificate|tls|ssl|self[- ]signed|altname|unable to verify|UNABLE_TO_GET_ISSUER|ERR_TLS/i;

/** True for an error (or its cause chain) that looks like a TLS / certificate failure. */
export function isTlsError(error: unknown): boolean {
  return TLS_ERROR.test(describeError(error));
}

/** The message and codes of an error and its causes, for logs (never contains the token). */
export function describeError(error: unknown, depth = 0): string {
  if (error === null || error === undefined || depth > 4) return "";
  if (typeof error === "string") return error;
  if (typeof error !== "object") return String(error);
  const e = error as { message?: unknown; code?: unknown; cause?: unknown; error?: unknown };
  const parts = [
    typeof e.message === "string" ? e.message : "",
    typeof e.code === "string" ? e.code : "",
    describeError(e.error, depth + 1),
    describeError(e.cause, depth + 1),
  ].filter((p) => p.length > 0);
  return [...new Set(parts)].join(": ");
}

export interface HubConnectionOptions {
  url: string;
  workerId: string;
  /** Job types announced in `hello`; a function is read on every (re)connect. */
  capabilities: string[] | (() => string[]);
  workerVersion?: string | (() => string);
  backoff: BackoffOptions;
  /** Keepalive ping interval; 0 disables. */
  pingIntervalMs: number;
  socketFactory: SocketFactory;
  /** Shared secret sent as `Authorization: Bearer <token>` on the upgrade request. */
  token?: string | undefined;
  /** Extra `hello` fields computed at connect time (active jobs, concurrency, features …). */
  helloFields?: () => Partial<
    Pick<
      HelloMessage,
      "concurrency" | "lightConcurrency" | "activeJobIds" | "preference" | "features" | "notify"
    >
  >;
  /**
   * No frame from the hub for this long = the connection is half-open (a NAT or proxy dropped
   * it without a close): the socket is closed and the worker reconnects. The hub answers every
   * ping, so a live connection always has a frame within one ping interval. 0 / unset: off.
   */
  pongTimeoutMs?: number;
  /**
   * After the hub refused the token (401, or the socket closed with 4004 because it was
   * revoked) or a TLS error, wait at least this long before the next try (default 60 s), so a
   * wrong token never makes a fast reconnect loop.
   */
  authRetryMs?: number;
  /** Looks at `/api/hub` over HTTP when the socket could not open, to say why (worker.ts). */
  probe?: () => Promise<HubProbeResult>;
  /** Called after `hello` went out on a new connection (flush the outbox here). */
  onReady?: () => void;
  onMessage: (message: ProtocolMessage) => void | Promise<void>;
  onStateChange?: (state: ConnectionState) => void;
  logger?: Logger;
}

/**
 * Keeps one WebSocket to the hub alive: announces itself with `hello`,
 * sends keepalive pings, and reconnects with exponential backoff.
 */
export class HubConnection {
  private socket: SocketLike | undefined;
  private generation = 0;
  private attempt = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  private pingTimer: ReturnType<typeof setInterval> | undefined;
  private stopped = true;
  /** Last time a frame came from the hub (or the socket opened). */
  private lastFrameAt = 0;
  /** The last socket error of the current attempt (for the close log). */
  private lastError: unknown;
  /** Consecutive refused / TLS attempts (logged in full the first time and every 10th). */
  private authFailures = 0;
  private readonly logger: Logger;
  state: ConnectionState = "idle";

  constructor(private readonly options: HubConnectionOptions) {
    this.logger = options.logger ?? silentLogger;
  }

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.connect();
  }

  stop(): void {
    this.stopped = true;
    this.generation++;
    clearTimeout(this.reconnectTimer);
    clearInterval(this.pingTimer);
    this.socket?.close(1000, "worker stopping");
    this.socket = undefined;
    this.setState("stopped");
  }

  /**
   * Reconnect now so the hub gets a fresh `hello` (e.g. capabilities changed after
   * the Claude login came back). Running jobs are kept: `hello.activeJobIds` lists them.
   */
  reannounce(): void {
    if (this.stopped) return;
    this.generation++;
    clearTimeout(this.reconnectTimer);
    clearInterval(this.pingTimer);
    this.socket?.close(1000, "re-announce");
    this.socket = undefined;
    this.attempt = 0;
    this.connect();
  }

  /** Send a message if connected. Returns false when it could not be sent. */
  send(message: WorkerToHubMessage): boolean {
    if (!this.socket?.isOpen()) return false;
    this.socket.send(encodeMessage(message));
    return true;
  }

  private connect(): void {
    const gen = ++this.generation;
    const isCurrent = () => gen === this.generation && !this.stopped;
    this.setState("connecting");
    this.logger.info(`connecting to ${this.options.url}`);

    try {
      const headers = this.options.token
        ? { Authorization: `Bearer ${this.options.token}` }
        : undefined;
      this.socket = this.options.socketFactory(
        this.options.url,
        {
          onOpen: () => {
            if (!isCurrent()) return;
            this.attempt = 0;
            this.authFailures = 0;
            this.lastError = undefined;
            this.lastFrameAt = Date.now();
            this.setState("connected");
            this.logger.info("connected to hub");
            const { capabilities, workerVersion } = this.options;
            const version = typeof workerVersion === "function" ? workerVersion() : workerVersion;
            this.send({
              type: "hello",
              protocolVersion: PROTOCOL_VERSION,
              workerId: this.options.workerId,
              capabilities: typeof capabilities === "function" ? capabilities() : capabilities,
              ...(version ? { workerVersion: version } : {}),
              ...this.options.helloFields?.(),
            });
            this.startPing();
            this.options.onReady?.();
          },
          onMessage: (data) => {
            if (!isCurrent()) return;
            this.lastFrameAt = Date.now();
            const decoded = decodeMessage(data);
            if (!decoded.ok) {
              this.logger.warn(`dropped malformed frame from hub: ${decoded.error}`);
              return;
            }
            Promise.resolve(this.options.onMessage(decoded.message)).catch((error: unknown) =>
              this.logger.error("message handler failed", error),
            );
          },
          onClose: (code, reason) => {
            if (!isCurrent()) return;
            const opening = this.state === "connecting";
            this.logger.warn(`hub connection closed (${code}${reason ? `: ${reason}` : ""})`);
            if (code === CLOSE_REVOKED) {
              this.authFailed(
                `the hub closed the connection: the worker token was revoked (${reason || code}). ` +
                  "Mint a new one (Ayarlar → Worker anahtarları) and set STUDIO_WORKER_TOKEN.",
              );
              return;
            }
            if (opening && isTlsError(this.lastError)) {
              this.authFailed(
                `TLS error while connecting to ${this.options.url}: ${describeError(this.lastError)} ` +
                  "(certificate, system clock or host name)",
              );
              return;
            }
            if (code === 1006 && opening && this.options.probe) {
              void this.diagnose(gen);
              return;
            }
            if (code === 1006 && opening) {
              this.logger.warn(
                "could not open the hub connection (hub down, or STUDIO_WORKER_TOKEN rejected: HTTP 401)",
              );
            }
            this.scheduleReconnect();
          },
          onError: (error) => {
            if (!isCurrent()) return;
            this.lastError = error;
            this.logger.debug(`socket error: ${describeError(error)}`);
            // A close event follows an error; reconnect is handled there.
          },
        },
        headers ? { headers } : undefined,
      );
    } catch (error) {
      this.logger.error("could not create socket", error);
      this.scheduleReconnect();
    }
  }

  /** The socket did not open: ask `/api/hub` over HTTP why, then retry accordingly. */
  private async diagnose(gen: number): Promise<void> {
    clearInterval(this.pingTimer);
    this.socket = undefined;
    this.setState("waiting");
    let result: HubProbeResult;
    try {
      result = (await this.options.probe?.()) ?? { kind: "other", detail: "no probe" };
    } catch (error) {
      result = { kind: "other", detail: describeError(error) };
    }
    if (gen !== this.generation || this.stopped) return;
    switch (result.kind) {
      case "unauthorized":
        this.authFailed(
          `the API refused STUDIO_WORKER_TOKEN (HTTP 401: wrong, unknown or revoked token; ${result.detail})`,
        );
        return;
      case "tls":
        this.authFailed(
          `TLS error while reaching the API: ${result.detail} (certificate, system clock or host name)`,
        );
        return;
      case "unreachable":
        this.logger.warn(`hub unreachable: ${result.detail}`);
        break;
      default:
        this.logger.warn(`could not open the hub connection (${result.detail})`);
    }
    this.scheduleReconnect();
  }

  /**
   * A refused token or a TLS error: retrying soon cannot help. Log it clearly (in full the first
   * time and every 10th time, a short line in between) and wait at least `authRetryMs`.
   */
  private authFailed(message: string): void {
    this.authFailures++;
    if (this.authFailures === 1 || this.authFailures % 10 === 0) {
      this.logger.error(`${message} — retrying every ${Math.round(this.authRetryMs() / 1000)} s`);
    } else {
      this.logger.warn(`still refused (attempt ${this.authFailures}); see the error above`);
    }
    this.scheduleReconnect(this.authRetryMs());
  }

  private authRetryMs(): number {
    return this.options.authRetryMs ?? 60_000;
  }

  private scheduleReconnect(minDelayMs = 0): void {
    clearInterval(this.pingTimer);
    this.socket = undefined;
    if (this.stopped) return;
    const delay = Math.max(minDelayMs, backoffDelay(this.attempt, this.options.backoff));
    this.attempt++;
    this.setState("waiting");
    this.logger.info(`reconnecting in ${delay} ms (attempt ${this.attempt})`);
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = setTimeout(() => this.connect(), delay);
  }

  private startPing(): void {
    clearInterval(this.pingTimer);
    if (this.options.pingIntervalMs <= 0) return;
    this.pingTimer = setInterval(() => {
      const timeout = this.options.pongTimeoutMs ?? 0;
      if (timeout > 0 && Date.now() - this.lastFrameAt > timeout) {
        this.halfOpen(timeout);
        return;
      }
      // Always ts 0: byte for byte the contract's KEEPALIVE_PING_FRAME, which the hub answers
      // without waking up (the pong only proves the connection lives; nothing reads its ts).
      this.send({ type: "ping", ts: 0 });
    }, this.options.pingIntervalMs);
  }

  /** Nothing from the hub for `timeout` ms: drop the socket without waiting for a close event. */
  private halfOpen(timeout: number): void {
    this.logger.warn(
      `no frame from the hub for ${Math.round(timeout / 1000)} s (half-open connection): reconnecting`,
    );
    this.generation++;
    const socket = this.socket;
    this.socket = undefined;
    try {
      socket?.close(4001, "no answer from the hub");
    } catch {
      // already gone
    }
    this.scheduleReconnect();
  }

  private setState(state: ConnectionState): void {
    if (this.state === state) return;
    this.state = state;
    this.options.onStateChange?.(state);
  }
}
