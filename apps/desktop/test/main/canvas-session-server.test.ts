// The Wecra engine's design sessions straight to the canvas runner (main/canvas/session-server.ts):
// a session's open through the hub registers it and tells the worker where its calls go; a call
// with the session's own token (only its SHA-256 travelled through the hub) runs in the runner
// page like a job — without a job — and anything else is refused: another token, another
// session, an open, a browser page, another host name, a body too large.
import { createHash } from "node:crypto";
import { request } from "node:http";
import type { Job } from "@studio/contract";
import { afterEach, describe, expect, it } from "vitest";
import type { CanvasJobContext } from "../../src/main/canvas/executor.ts";
import {
  CanvasSessionServer,
  isLoopbackHost,
  withCanvasSessions,
} from "../../src/main/canvas/session-server.ts";

const TOKEN = "worker-session-token-0123456789";
const hash = (t: string) => createHash("sha256").update(t).digest("hex");

const openJob = (sessionId = "session-1234", token = TOKEN): Job =>
  ({
    id: "job-open",
    type: "canvas.session",
    status: "running",
    payload: {
      action: "open",
      sessionId,
      tokenHash: hash(token),
      slides: 1,
      width: 1080,
      height: 1350,
    },
    brandId: "b1",
    contentId: "p1",
    createdAt: "2026-11-24T10:00:00.000Z",
    updatedAt: "2026-11-24T10:00:00.000Z",
  }) as Job;

function fakeRunner() {
  const runs: Job[] = [];
  return {
    runs,
    runner: {
      async run(job: Job, _ctx: CanvasJobContext): Promise<Record<string, unknown>> {
        runs.push(job);
        const p = job.payload as { action: string; tool?: string };
        if (p.action === "open")
          return { sessionId: "session-1234", contentId: "p1", frameIds: ["1:2"] };
        if (p.tool === "boom") throw new Error("Tuval oturumu bulunamadı");
        return { ok: true, action: p.action, tool: p.tool ?? null };
      },
    },
  };
}

function post(
  url: string,
  body: unknown,
  headers: Record<string, string> = {},
): Promise<{ status: number; json: Record<string, unknown> | null }> {
  return new Promise((resolve, reject) => {
    const data = typeof body === "string" ? body : JSON.stringify(body);
    const req = request(
      url,
      { method: "POST", headers: { "Content-Type": "application/json", ...headers } },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let json: Record<string, unknown> | null = null;
          try {
            json = JSON.parse(text);
          } catch {
            json = null;
          }
          resolve({ status: res.statusCode ?? 0, json });
        });
      },
    );
    req.on("error", reject);
    req.end(data);
  });
}

const auth = (t = TOKEN) => ({ Authorization: `Bearer ${t}` });
const callBody = { action: "call", sessionId: "session-1234", tool: "get_metadata", args: {} };

let server: CanvasSessionServer | null = null;
afterEach(async () => {
  await server?.stop();
  server = null;
});

describe("the canvas session server", () => {
  it("registers a session's open from the hub and runs its calls in the runner, without a job", async () => {
    const { runner, runs } = fakeRunner();
    server = new CanvasSessionServer({ runner });
    const executorRunner = withCanvasSessions(runner, server);
    const opened = await executorRunner.run(openJob(), {
      signal: new AbortController().signal,
      progress: () => {},
    });
    expect(opened.endpoint).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/canvas-session$/);
    expect(server.registered).toBe(1);
    const res = await post(opened.endpoint as string, callBody, auth());
    expect(res.status).toBe(200);
    expect(res.json).toEqual({
      ok: true,
      output: { ok: true, action: "call", tool: "get_metadata" },
    });
    const direct = runs.at(-1) as Job;
    expect(direct).toMatchObject({ type: "canvas.session", contentId: "p1", brandId: "b1" });
    expect(direct.id).toMatch(/^canvas-session-/);
    // A failure in the page comes back as the page said it.
    const failed = await post(opened.endpoint as string, { ...callBody, tool: "boom" }, auth());
    expect(failed.json).toMatchObject({ ok: false, error: "Tuval oturumu bulunamadı" });
    // The commit ends it: the token works no more.
    await post(opened.endpoint as string, { action: "commit", sessionId: "session-1234" }, auth());
    expect(server.registered).toBe(0);
    expect((await post(opened.endpoint as string, callBody, auth())).status).toBe(401);
  });

  it("refuses another token, another session, an open, a browser page and a large body", async () => {
    const { runner, runs } = fakeRunner();
    server = new CanvasSessionServer({ runner, maxBodyBytes: 4_000 });
    const opened = await withCanvasSessions(runner, server).run(openJob(), {
      signal: new AbortController().signal,
      progress: () => {},
    });
    const url = opened.endpoint as string;
    const before = runs.length;
    expect((await post(url, callBody)).status).toBe(401);
    expect((await post(url, callBody, auth("another-token-0123456789"))).status).toBe(401);
    expect((await post(url, { ...callBody, sessionId: "session-9999" }, auth())).status).toBe(401);
    expect((await post(url, { ...openJob().payload }, auth())).status).toBe(400);
    expect((await post(url, callBody, { ...auth(), Origin: "https://evil.example" })).status).toBe(
      403,
    );
    expect((await post(url, "not json", auth())).status).toBe(400);
    expect(
      (await post(url, { ...callBody, args: { big: "x".repeat(10_000) } }, auth())).status,
    ).toBe(413);
    expect(runs.length).toBe(before);
    expect(isLoopbackHost("127.0.0.1:5555")).toBe(true);
    expect(isLoopbackHost("studio.example.com")).toBe(false);
  });

  it("forgets a session closed through the hub and one idle for too long", async () => {
    const { runner } = fakeRunner();
    let now = 1_000;
    server = new CanvasSessionServer({ runner, idleMs: 60_000, now: () => now });
    const wrapped = withCanvasSessions(runner, server);
    const ctx = { signal: new AbortController().signal, progress: () => {} };
    const opened = await wrapped.run(openJob(), ctx);
    await wrapped.run(
      { ...openJob(), payload: { action: "close", sessionId: "session-1234" } } as Job,
      ctx,
    );
    expect(server.registered).toBe(0);
    await wrapped.run(openJob(), ctx);
    now += 61_000;
    expect((await post(opened.endpoint as string, callBody, auth())).status).toBe(401);
  });
});
