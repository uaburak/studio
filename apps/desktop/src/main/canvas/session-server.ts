// The Wecra engine's design loop straight to the canvas runner (`canvas.session`, contract
// job.ts): the worker opens a session through the hub (a `canvas.session` job, as any canvas job),
// then sends the session's tool calls here — the Mac app's main process — and they go to the
// hidden runner page like a job would, without a job: no row in the jobs table, nothing on the
// live job stream to the iPhone, a screenshot's bytes never stored, a call in milliseconds.
//
// HTTP on 127.0.0.1 (a free port, opened when the first session opens), the way the worker's MCP
// server and Wecra's own MCP server guard a loopback port:
// - POST /canvas-session only, a JSON body (2 MiB at most) — a session's action (`tools`, `call`,
//   `check`, `commit`, `close`; `open` only through the hub);
// - `Authorization: Bearer <token>`: the session's own token, which only the worker holds — the
//   open job carried its SHA-256, never the token, so nothing stored or streamed can call here;
// - our own host names only (DNS rebinding) and no browser page (a cross-site request always
//   carries `Origin`).
import { createHash, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { CANVAS_SESSION_MAX_IDLE_MS, CanvasSessionPayload, type Job } from "@studio/contract";
import type { CanvasJobContext, CanvasJobRunner } from "./executor.ts";

export const CANVAS_SESSION_PATH = "/canvas-session";

/** A session the worker opened (its token's hash, the post it is for). */
interface Registered {
  tokenHash: string;
  contentId: string | undefined;
  brandId: string | undefined;
  lastSeen: number;
}

export interface CanvasSessionServerOptions {
  /** Where a call runs (the runner window; a fake in tests). */
  runner: CanvasJobRunner;
  maxBodyBytes?: number;
  /**
   * A session not heard from in this long is forgotten (the page ends it sooner: after the loop's
   * own budget, `CANVAS_SESSION_MAX_IDLE_MS` at most).
   */
  idleMs?: number;
  log?: (message: string) => void;
  now?: () => number;
}

const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

function sameHex(a: string, b: string): boolean {
  const x = Buffer.from(a, "hex");
  const y = Buffer.from(b, "hex");
  return x.length === y.length && x.length > 0 && timingSafeEqual(x, y);
}

/** Our own host names only (DNS rebinding guard). */
export function isLoopbackHost(host: string | undefined): boolean {
  return /^(127\.0\.0\.1|localhost|\[::1\])(:\d{1,5})?$/i.test(String(host ?? ""));
}

export class CanvasSessionServer {
  private server: Server | null = null;
  private starting: Promise<string> | null = null;
  private port = 0;
  private seq = 0;
  private readonly sessions = new Map<string, Registered>();
  private readonly sockets = new Set<Socket>();

  constructor(private readonly o: CanvasSessionServerOptions) {}

  private now(): number {
    return this.o.now?.() ?? Date.now();
  }

  /** `http://127.0.0.1:<port>/canvas-session` once started. */
  get url(): string | null {
    return this.server ? `http://127.0.0.1:${this.port}${CANVAS_SESSION_PATH}` : null;
  }

  /** Sessions it answers for now (tests). */
  get registered(): number {
    return this.sessions.size;
  }

  /** Listen on 127.0.0.1 (a free port). Idempotent. */
  start(): Promise<string> {
    if (this.server && this.url) return Promise.resolve(this.url);
    this.starting ??= new Promise<string>((resolve, reject) => {
      const server = createServer((req, res) => {
        void this.handle(req, res).catch((error: unknown) => {
          this.o.log?.(`canvas session: request failed: ${(error as Error).message}`);
          if (!res.headersSent) res.writeHead(500);
          res.end();
        });
      });
      server.requestTimeout = 0;
      server.headersTimeout = 0;
      server.on("connection", (socket) => {
        this.sockets.add(socket);
        socket.on("close", () => this.sockets.delete(socket));
      });
      server.once("error", (e) => {
        this.starting = null;
        reject(e);
      });
      server.listen(0, "127.0.0.1", () => {
        server.unref();
        this.server = server;
        this.port = (server.address() as AddressInfo).port;
        resolve(this.url as string);
      });
    });
    return this.starting;
  }

  async stop(): Promise<void> {
    const server = this.server;
    this.server = null;
    this.starting = null;
    this.sessions.clear();
    for (const socket of this.sockets) socket.destroy();
    this.sockets.clear();
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  /** The worker opened a session (through the hub): its calls may come here. */
  register(job: Job): void {
    const payload = job.payload as { sessionId?: unknown; tokenHash?: unknown };
    if (typeof payload.sessionId !== "string" || typeof payload.tokenHash !== "string") return;
    this.sessions.set(payload.sessionId, {
      tokenHash: payload.tokenHash.toLowerCase(),
      contentId: job.contentId,
      brandId: job.brandId,
      lastSeen: this.now(),
    });
  }

  forget(sessionId: string): void {
    this.sessions.delete(sessionId);
  }

  private sweep(): void {
    const idle = this.o.idleMs ?? CANVAS_SESSION_MAX_IDLE_MS + 5 * 60_000;
    const now = this.now();
    for (const [id, s] of this.sessions) if (now - s.lastSeen > idle) this.sessions.delete(id);
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const send = (status: number, body?: unknown, headers: Record<string, string> = {}) => {
      res.writeHead(status, {
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        ...headers,
      });
      res.end(body === undefined ? undefined : JSON.stringify(body));
    };
    if (!isLoopbackHost(req.headers.host)) return send(403, { ok: false, error: "forbidden host" });
    if (req.headers.origin && req.headers.origin !== "null")
      return send(403, { ok: false, error: "forbidden origin" });
    if ((req.url ?? "").split("?")[0] !== CANVAS_SESSION_PATH)
      return send(404, { ok: false, error: "not found" });
    if (req.method !== "POST") return send(405, undefined, { Allow: "POST" });
    const header = req.headers.authorization ?? "";
    const bearer = /^Bearer\s+(\S{16,200})$/i.exec(Array.isArray(header) ? "" : header)?.[1];
    if (!bearer)
      return send(401, { ok: false, error: "unauthorized" }, { "WWW-Authenticate": "Bearer" });

    let body: unknown;
    try {
      body = JSON.parse(await readBody(req, this.o.maxBodyBytes ?? 2 * 1024 * 1024));
    } catch (error) {
      if ((error as Error).message === "too large")
        return send(413, { ok: false, error: "request too large" });
      return send(400, { ok: false, error: "not JSON" });
    }
    const parsed = CanvasSessionPayload.safeParse(body);
    if (!parsed.success) return send(400, { ok: false, error: "not a session action" });
    const payload = parsed.data;
    if (payload.action === "open")
      return send(400, { ok: false, error: "a session opens through the hub" });
    this.sweep();
    const session = this.sessions.get(payload.sessionId);
    if (!session || !sameHex(sha256(bearer), session.tokenHash))
      return send(401, { ok: false, error: "unauthorized" }, { "WWW-Authenticate": "Bearer" });
    session.lastSeen = this.now();

    const now = new Date().toISOString();
    const job: Job = {
      id: `canvas-session-${++this.seq}`,
      type: "canvas.session",
      status: "running",
      payload: payload as unknown as Record<string, unknown>,
      ...(session.brandId ? { brandId: session.brandId } : {}),
      ...(session.contentId ? { contentId: session.contentId } : {}),
      createdAt: now,
      updatedAt: now,
    } as Job;
    const controller = new AbortController();
    res.on("close", () => {
      if (!res.writableEnded) controller.abort(new Error("the caller went away"));
    });
    const ctx: CanvasJobContext = { signal: controller.signal, progress: () => {} };
    try {
      const output = await this.o.runner.run(job, ctx);
      if (payload.action === "close" || (payload.action === "commit" && !payload.keepOpen))
        this.forget(payload.sessionId);
      return send(200, { ok: true, output });
    } catch (error) {
      return send(200, { ok: false, error: (error as Error).message.slice(0, 4_000) });
    }
  }
}

/**
 * The executor's runner with sessions: a session's open (from the hub) is registered here and its
 * output says where its calls go (`endpoint`); a session ended through the hub is forgotten.
 */
export function withCanvasSessions(
  runner: CanvasJobRunner,
  server: CanvasSessionServer,
  log?: (message: string) => void,
): CanvasJobRunner {
  return {
    async run(job, ctx) {
      const output = await runner.run(job, ctx);
      if (job.type !== "canvas.session") return output;
      const action = (job.payload as { action?: unknown }).action;
      const sessionId = (job.payload as { sessionId?: unknown }).sessionId;
      if (action === "open") {
        try {
          const endpoint = await server.start();
          server.register(job);
          return { ...output, endpoint };
        } catch (error) {
          // The calls then go through the hub as jobs: slower, still correct.
          log?.(`canvas session: no direct endpoint (${(error as Error).message})`);
          return output;
        }
      }
      if (
        typeof sessionId === "string" &&
        (action === "close" ||
          (action === "commit" && (job.payload as { keepOpen?: unknown }).keepOpen !== true))
      )
        server.forget(sessionId);
      return output;
    },
  };
}

function readBody(req: IncomingMessage, limit: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > limit) {
        reject(new Error("too large"));
        req.resume();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}
