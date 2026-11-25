/**
 * The worker's side of a canvas session (`canvas.session`, contract job.ts): the Mac app's canvas
 * runner holds a blank Wecra document while the design agent works on it.
 *
 * The session opens through the hub (a `canvas.session` job, so the runner is found, the post
 * checked and the session registered with the Mac app). Its other actions — Wecra's tool calls,
 * the review, the commit — go straight to the Mac app (`endpoint`, 127.0.0.1) with the session's
 * own token: the worker made it and only its SHA-256 went through the hub. Should the endpoint be
 * missing or unreachable, every action goes through the hub as a job instead (slower, the same).
 *
 * The session lives in the Mac app's page memory: should the page restart (the app restarted, the
 * page was recreated), it is gone ("lost", `isCanvasSessionLost`). `reopen()` opens a fresh blank
 * one for the same post (the design loop has its model build the design again from its calls).
 */
import { createHash, randomBytes } from "node:crypto";
import {
  CanvasSessionCallOutput as CallOutput,
  type CanvasSessionCallOutput,
  type CanvasSessionCheckOutput,
  type CanvasSessionCommitOutput,
  CanvasSessionOpenOutput,
  type CanvasSessionPayloadInput,
  type CanvasSessionToolsOutput,
  CanvasSessionCheckOutput as CheckOutput,
  CanvasSessionCommitOutput as CommitOutput,
  type Platform,
  CanvasSessionToolsOutput as ToolsOutput,
} from "@studio/contract";
import { CanvasRunnerJobError, type CanvasRunnerOptions, runJob } from "./runner.ts";

/** A session call's poll through the hub (the runner answers in milliseconds). */
const HUB_CALL_POLL_MS = 150;
/** One direct call (a commit exports and uploads every slide). */
const DIRECT_TIMEOUT_MS = 5 * 60_000;
/**
 * How long the Mac app's canvas keeps an `open` waiting for a place when it holds as many designs
 * as it may (desktop canvas-runner session.ts `OPEN_WAIT_MS`): the open job's wait is this much
 * longer than any other canvas job's.
 */
export const CANVAS_OPEN_WAIT_MS = 15 * 60_000;
/**
 * `close` is best effort and short: a session nobody calls ends by itself on the Mac (its idle
 * time), so a close never holds the worker's slot — directly, or through the hub when the Mac
 * app's endpoint is away (its job is cancelled when the time is up).
 */
export const CLOSE_TIMEOUT_MS = 10_000;

/** Actions that change the document or the post: never sent twice (see `send`). */
const CHANGING: ReadonlySet<Action["action"]> = new Set(["call", "commit"]);

export interface OpenSessionInput {
  baseVersion: number | null;
  slides: number;
  minSlides: number;
  maxSlides: number;
  width: number;
  height: number;
  platforms: readonly Platform[];
  generateJobId: string;
  /** How long the runner keeps it between two calls (the loop's own budget). */
  idleMs?: number;
  /** The open job's progress (the Mac app's canvas is full: it waits for a place). */
  onProgress?: (message: string) => void;
}

type Action = Exclude<CanvasSessionPayloadInput, { action: "open" }>;
type Fetch = typeof globalThis.fetch;

export type SessionOptions = CanvasRunnerOptions & {
  fetch?: Fetch;
  /** How long a close may take (tests shorten it; `CLOSE_TIMEOUT_MS`). */
  closeTimeoutMs?: number;
};

export class CanvasSession {
  private get closeMs(): number {
    return this.o.closeTimeoutMs ?? CLOSE_TIMEOUT_MS;
  }
  /** Every action through the hub from now on (the endpoint failed once). */
  private viaHub: boolean;
  private closed = false;
  /** Times the session was opened again after it was lost. */
  reopened = 0;

  private constructor(
    private readonly o: SessionOptions,
    private readonly content: { id: string; brandId: string },
    private readonly input: OpenSessionInput,
    private opened: Opened,
  ) {
    this.viaHub = !opened.endpoint;
  }

  get id(): string {
    return this.opened.id;
  }
  get frameIds(): string[] {
    return this.opened.frameIds;
  }
  set frameIds(ids: string[]) {
    this.opened.frameIds = ids;
  }
  get endpoint(): string | undefined {
    return this.opened.endpoint;
  }
  /** The job that opened it (the first time). */
  readonly openJobIds: string[] = [];
  get openJobId(): string {
    return this.openJobIds[0] ?? this.opened.jobId;
  }

  /** A blank document for the post, held by the Mac app's canvas runner. */
  static async open(
    o: SessionOptions,
    content: { id: string; brandId: string },
    input: OpenSessionInput,
  ): Promise<CanvasSession> {
    const session = new CanvasSession(o, content, input, await openOne(o, content, input));
    session.openJobIds.push(session.opened.jobId);
    return session;
  }

  /**
   * The session was lost (`isCanvasSessionLost`): a fresh blank one for the same post, with new
   * frame ids. What was on the lost one is gone.
   */
  async reopen(): Promise<void> {
    this.opened = await openOne(this.o, this.content, this.input);
    this.openJobIds.push(this.opened.jobId);
    this.viaHub = !this.opened.endpoint;
    this.closed = false;
    this.reopened++;
  }

  /** Whether the calls go straight to the Mac app (tests, logs). */
  get direct(): boolean {
    return !this.viaHub;
  }

  async tools(): Promise<CanvasSessionToolsOutput> {
    return ToolsOutput.parse(await this.send({ action: "tools", sessionId: this.id }));
  }

  async call(tool: string, args: Record<string, unknown>): Promise<CanvasSessionCallOutput> {
    const out = CallOutput.parse(
      await this.send({ action: "call", sessionId: this.id, tool, args }),
    );
    if (out.frameIds) this.frameIds = out.frameIds;
    return out;
  }

  async check(
    options: { renders?: boolean; renderMaxEdge?: number } = {},
  ): Promise<CanvasSessionCheckOutput> {
    return CheckOutput.parse(await this.send({ action: "check", sessionId: this.id, ...options }));
  }

  async commit(options: {
    note: string;
    conversationId?: string | undefined;
  }): Promise<CanvasSessionCommitOutput> {
    const out = CommitOutput.parse(
      await this.send({
        action: "commit",
        sessionId: this.id,
        origin: "generated",
        note: options.note.slice(0, 500),
        ...(options.conversationId ? { conversationId: options.conversationId } : {}),
      }),
    );
    this.closed = true;
    return out;
  }

  /**
   * Ends the session without a version — best effort and short (`CLOSE_TIMEOUT_MS`), also after
   * the job was cancelled (its own deadline, not the job's signal): an idle session ends by itself
   * on the Mac, so a close that cannot get through never holds the worker.
   */
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    try {
      await this.send({ action: "close", sessionId: this.id }, true);
    } catch {
      // the runner ends it after a while
    }
  }

  /**
   * One action: straight to the Mac app while its endpoint answers, else through the hub. The
   * hub carries an action again only when the direct one cannot have run there: the connection
   * was never made, or the Mac app refused it before running it (401 / 404: the session is not
   * its). A call or a commit that went out and then timed out, or came back 5xx or unreadable, may
   * have been applied on the Mac (the page has no way to tell a repeat): it is never sent again
   * (layers twice, a second commit) — the error goes up.
   */
  private async send(payload: Action, quick = false): Promise<Record<string, unknown>> {
    const o = quick ? { ...this.o, signal: AbortSignal.timeout(this.closeMs) } : this.o;
    if (!this.viaHub && this.endpoint) {
      try {
        return await this.sendDirect(o.signal, payload, quick);
      } catch (error) {
        if (!(error instanceof UnreachableError)) throw error;
        if (error.mayHaveRun && CHANGING.has(payload.action))
          throw new CanvasRunnerJobError(
            `Mac'teki tuval bu ${payload.action === "call" ? `çağrıyı (${payload.tool})` : "kaydı"} yanıtsız bıraktı (${error.message}); uygulanmış olabileceği için yeniden gönderilmedi.`,
            this.opened.jobId,
          );
        this.viaHub = true;
      }
    }
    const job = await runJob(
      o,
      "canvas.session",
      this.content,
      payload as Record<string, unknown>,
      {
        pollMs: HUB_CALL_POLL_MS,
        ...(quick ? { timeoutMs: this.closeMs } : {}),
      },
    );
    return job.output ?? {};
  }

  private async sendDirect(
    outer: AbortSignal,
    payload: Action,
    quick: boolean,
  ): Promise<Record<string, unknown>> {
    const fetchImpl = this.o.fetch ?? globalThis.fetch;
    const signal = AbortSignal.any([
      outer,
      AbortSignal.timeout(quick ? this.closeMs : DIRECT_TIMEOUT_MS),
    ]);
    let res: Response;
    try {
      res = await fetchImpl(this.endpoint as string, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.opened.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(payload),
        signal,
      });
    } catch (error) {
      if (!quick) this.o.signal.throwIfAborted();
      throw new UnreachableError(
        signal.aborted ? "zaman aşımı" : (error as Error).message,
        !isNotConnected(error) || signal.aborted,
      );
    }
    type Reply = { ok?: unknown; output?: unknown; error?: unknown };
    const body = (await res.json().catch(() => null)) as Reply | null;
    // Refused before it ran (not this session's token, not the session path).
    if (res.status === 401 || res.status === 404)
      throw new UnreachableError(`HTTP ${res.status}`, false);
    if (res.status >= 500 || !body) throw new UnreachableError(`HTTP ${res.status}`, true);
    if (body.ok !== true)
      throw new CanvasRunnerJobError(
        typeof body.error === "string" && body.error ? body.error : `HTTP ${res.status}`,
        this.opened.jobId,
      );
    return (body.output ?? {}) as Record<string, unknown>;
  }
}

interface Opened {
  id: string;
  token: string;
  frameIds: string[];
  endpoint: string | undefined;
  jobId: string;
}

async function openOne(
  o: CanvasRunnerOptions,
  content: { id: string; brandId: string },
  input: OpenSessionInput,
): Promise<Opened> {
  const id = `wecra-${randomBytes(12).toString("base64url")}`;
  const token = randomBytes(24).toString("base64url");
  const payload: CanvasSessionPayloadInput = {
    action: "open",
    sessionId: id,
    tokenHash: createHash("sha256").update(token).digest("hex"),
    baseVersion: input.baseVersion,
    slides: input.slides,
    minSlides: input.minSlides,
    maxSlides: input.maxSlides,
    width: input.width,
    height: input.height,
    platforms: [...input.platforms],
    generateJobId: input.generateJobId,
    ...(input.idleMs ? { idleMs: input.idleMs } : {}),
  };
  // A full canvas keeps this one job waiting on the Mac (no failed attempts piling up): its wait
  // is the canvas's own budget longer; its progress says why it waits.
  const job = await runJob(o, "canvas.session", content, payload as Record<string, unknown>, {
    timeoutMs: (o.timeoutMs ?? 10 * 60_000) + CANVAS_OPEN_WAIT_MS,
    onProgress: input.onProgress,
  });
  const out = CanvasSessionOpenOutput.parse(job.output ?? {});
  const endpoint = out.endpoint && isLoopbackUrl(out.endpoint) ? out.endpoint : undefined;
  return { id, token, frameIds: out.frameIds, endpoint, jobId: job.id };
}

/**
 * The session is gone from the Mac app's page (the page restarted, or ended it): it must be opened
 * again. The runner's own Turkish reasons (desktop canvas-runner session.ts, runner-window.ts).
 */
export function isCanvasSessionLost(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? "");
  return /Tuval oturumu bulunamadı|Tuval çalıştırıcısı kapandı/.test(message);
}

/**
 * The Mac app's canvas holds as many designs as it may: a later attempt gets a place. The Mac app
 * waits for a place itself (up to `CANVAS_OPEN_WAIT_MS`); this is what an open says when that
 * wait ran out, or an older app that did not wait.
 */
export function isCanvasBusy(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? "");
  return /Mac'teki tuvalde şu an \d+ tasarım sürüyor/.test(message);
}

/** The Mac app's endpoint did not answer (the session's actions go through the hub then). */
class UnreachableError extends Error {
  override name = "UnreachableError";
  constructor(
    message: string,
    /** The request went out (it may have run on the Mac): a change is not sent again. */
    readonly mayHaveRun: boolean,
  ) {
    super(message);
  }
}

/** Errors of a connection that was never made: nothing reached the Mac app. */
const NOT_CONNECTED = new Set([
  "ECONNREFUSED",
  "ENOTFOUND",
  "EADDRNOTAVAIL",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "EAI_AGAIN",
  "UND_ERR_CONNECT_TIMEOUT",
]);

/** Whether a failed fetch never connected (its cause, or every attempt of an AggregateError). */
export function isNotConnected(error: unknown, depth = 0): boolean {
  if (!error || typeof error !== "object" || depth > 4) return false;
  const e = error as { code?: unknown; cause?: unknown; errors?: unknown };
  if (typeof e.code === "string" && NOT_CONNECTED.has(e.code)) return true;
  if (Array.isArray(e.errors) && e.errors.length > 0)
    return e.errors.every((x) => isNotConnected(x, depth + 1));
  return isNotConnected(e.cause, depth + 1);
}

/** Only the Mac app's own loopback endpoint is ever called. */
export function isLoopbackUrl(url: string): boolean {
  try {
    const u = new URL(url);
    return u.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(u.hostname);
  } catch {
    return false;
  }
}
