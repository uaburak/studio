/**
 * The worker's side of a canvas session (`canvas.session`, contract job.ts): the Mac app's canvas
 * runner holds a blank Wecra document while the design agent works on it.
 *
 * The session opens through the hub (a `canvas.session` job, so the runner is found, the post
 * checked and the session registered with the Mac app). Its other actions — Wecra's tool calls,
 * the review, the commit — go straight to the Mac app (`endpoint`, 127.0.0.1) with the session's
 * own token: the worker made it and only its SHA-256 went through the hub. Should the endpoint be
 * missing or unreachable, every action goes through the hub as a job instead (slower, the same).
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
}

type Action = Exclude<CanvasSessionPayloadInput, { action: "open" }>;
type Fetch = typeof globalThis.fetch;

export class CanvasSession {
  /** Every action through the hub from now on (the endpoint failed once). */
  private viaHub: boolean;
  private closed = false;

  private constructor(
    private readonly o: CanvasRunnerOptions & { fetch?: Fetch },
    private readonly content: { id: string; brandId: string },
    readonly id: string,
    private readonly token: string,
    public frameIds: string[],
    readonly endpoint: string | undefined,
    /** The job that opened it. */
    readonly openJobId: string,
  ) {
    this.viaHub = !endpoint;
  }

  /** A blank document for the post, held by the Mac app's canvas runner. */
  static async open(
    o: CanvasRunnerOptions & { fetch?: Fetch },
    content: { id: string; brandId: string },
    input: OpenSessionInput,
  ): Promise<CanvasSession> {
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
    const job = await runJob(o, "canvas.session", content, payload as Record<string, unknown>);
    const out = CanvasSessionOpenOutput.parse(job.output ?? {});
    const endpoint = out.endpoint && isLoopbackUrl(out.endpoint) ? out.endpoint : undefined;
    return new CanvasSession(o, content, id, token, out.frameIds, endpoint, job.id);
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

  /** Ends the session without a version (best effort: an idle one ends by itself). */
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    try {
      await this.send({ action: "close", sessionId: this.id }, true);
    } catch {
      // the runner ends it after a while
    }
  }

  private async send(payload: Action, quick = false): Promise<Record<string, unknown>> {
    if (!this.viaHub && this.endpoint) {
      try {
        return await this.sendDirect(payload, quick);
      } catch (error) {
        if (!(error instanceof UnreachableError)) throw error;
        this.viaHub = true;
      }
    }
    const job = await runJob(
      this.o,
      "canvas.session",
      this.content,
      payload as Record<string, unknown>,
      HUB_CALL_POLL_MS,
    );
    return job.output ?? {};
  }

  private async sendDirect(payload: Action, quick: boolean): Promise<Record<string, unknown>> {
    const fetchImpl = this.o.fetch ?? globalThis.fetch;
    const signal = AbortSignal.any([
      this.o.signal,
      AbortSignal.timeout(quick ? 10_000 : DIRECT_TIMEOUT_MS),
    ]);
    let res: Response;
    try {
      res = await fetchImpl(this.endpoint as string, {
        method: "POST",
        headers: { Authorization: `Bearer ${this.token}`, "Content-Type": "application/json" },
        body: JSON.stringify(payload),
        signal,
      });
    } catch (error) {
      this.o.signal.throwIfAborted();
      throw new UnreachableError((error as Error).message);
    }
    type Reply = { ok?: unknown; output?: unknown; error?: unknown };
    const body = (await res.json().catch(() => null)) as Reply | null;
    if (res.status === 401 || res.status === 404 || res.status >= 500 || !body)
      throw new UnreachableError(`HTTP ${res.status}`);
    if (body.ok !== true)
      throw new CanvasRunnerJobError(
        typeof body.error === "string" && body.error ? body.error : `HTTP ${res.status}`,
        this.openJobId,
      );
    return (body.output ?? {}) as Record<string, unknown>;
  }
}

/** The Mac app's endpoint did not answer (the session's actions go through the hub then). */
class UnreachableError extends Error {
  override name = "UnreachableError";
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
