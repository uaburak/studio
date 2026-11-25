// The Wecra engine's canvas jobs as the worker waits for them (wecra/runner.ts, wecra/session.ts):
// the poll grows (a job of minutes is not looked at 40 times a minute), a job nobody waits for any
// more is cancelled (the Mac app never runs it for nobody), a session's open says why it waits
// (the Mac app's canvas is full), a close is short and best effort, and a change that went out
// to the Mac app is never sent a second time through the hub.
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { Job, JobCreate } from "@studio/contract";
import { afterEach, describe, expect, it } from "vitest";
import type { StudioApi } from "../src/api.ts";
import {
  CanvasRunnerJobError,
  MAX_POLL_MS,
  pollDelays,
  runJob,
} from "../src/generate/wecra/runner.ts";
import {
  CANVAS_OPEN_WAIT_MS,
  CanvasSession,
  isNotConnected,
} from "../src/generate/wecra/session.ts";

const NOW = "2026-11-26T10:00:00.000Z";
const CONTENT = { id: "content_1", brandId: "brand_1" };

/** The jobs API as the hub answers it; `answer` decides what a new job becomes. */
function fakeJobs(answer: (job: Job) => Partial<Job> | null = () => null) {
  const jobs = new Map<string, Job>();
  const gets: string[] = [];
  const cancels: string[] = [];
  let n = 0;
  const state = { cancelFails: false };
  const api = {
    client: {
      jobs: {
        create: async (input: JobCreate) => {
          const job: Job = {
            id: `job_${++n}`,
            type: input.type,
            status: "queued",
            payload: input.payload ?? {},
            brandId: input.brandId,
            contentId: input.contentId,
            createdAt: NOW,
            updatedAt: NOW,
          } as Job;
          jobs.set(job.id, { ...job, ...(answer(job) ?? {}) } as Job);
          return job;
        },
        get: async (id: string) => {
          gets.push(id);
          return jobs.get(id) as Job;
        },
        cancel: async (id: string) => {
          cancels.push(id);
          if (state.cancelFails) throw new Error("API away");
          const j = jobs.get(id) as Job;
          jobs.set(id, { ...j, status: "cancelled" });
          return jobs.get(id) as Job;
        },
      },
    },
  } as unknown as StudioApi;
  return { api, jobs, gets, cancels, state };
}

const servers: Server[] = [];
afterEach(async () => {
  for (const s of servers.splice(0)) await new Promise((r) => s.close(() => r(null)));
});

/** The Mac app's session endpoint: `reply` answers each action. */
async function endpoint(
  reply: (body: Record<string, unknown>) => { status: number; body?: unknown },
): Promise<{ url: string; actions: string[] }> {
  const actions: string[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
      actions.push(body.action as string);
      const r = reply(body);
      res.writeHead(r.status, { "Content-Type": "application/json" });
      res.end(r.body === undefined ? "" : JSON.stringify(r.body));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  servers.push(server);
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/canvas-session`,
    actions,
  };
}

/** A loopback port nobody listens on. */
async function closedPort(): Promise<string> {
  const server = createServer();
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const port = (server.address() as AddressInfo).port;
  await new Promise((r) => server.close(() => r(null)));
  return `http://127.0.0.1:${port}/canvas-session`;
}

const OPEN_INPUT = {
  baseVersion: null,
  slides: 1,
  minSlides: 1,
  maxSlides: 1,
  width: 1080,
  height: 1350,
  platforms: ["instagram" as const],
  generateJobId: "job_gen",
};

/** A session opened through the fake hub; later hub actions finish as `hub` says. */
async function session(
  url: string | undefined,
  hub: (payload: Record<string, unknown>) => Partial<Job> | null = () => ({
    status: "succeeded",
    output: { ok: true, content: [], touched: [] },
  }),
) {
  const fake = fakeJobs((job) => {
    const p = job.payload as Record<string, unknown>;
    if (p.action === "open")
      return {
        status: "succeeded",
        output: {
          sessionId: p.sessionId,
          contentId: CONTENT.id,
          frameIds: ["7:1"],
          ...(url ? { endpoint: url } : {}),
        },
      };
    return hub(p);
  });
  const s = await CanvasSession.open(
    {
      api: fake.api,
      signal: new AbortController().signal,
      pollMs: 1,
      timeoutMs: 2_000,
      closeTimeoutMs: 80,
    },
    CONTENT,
    OPEN_INPUT,
  );
  const hubActions = () =>
    [...fake.jobs.values()].map((j) => (j.payload as { action?: string }).action).slice(1);
  return { s, ...fake, hubActions };
}

describe("waiting for a canvas job", () => {
  it("looks often at first, then every few seconds; a test's short poll stays short", () => {
    const next = pollDelays(1_500);
    expect(Array.from({ length: 6 }, next)).toEqual([1_500, 2_250, 3_375, 5_000, 5_000, 5_000]);
    expect(MAX_POLL_MS).toBe(5_000);
    const quick = pollDelays(1);
    const seq = Array.from({ length: 12 }, quick);
    expect(seq[0]).toBe(1);
    expect(Math.max(...seq)).toBe(20);
    // A session call through the hub (150 ms) reaches 3 s at most.
    expect(Math.max(...Array.from({ length: 20 }, pollDelays(150)))).toBe(3_000);
  });

  it("asks far less often over a long wait than a fixed poll would", async () => {
    let looks = 0;
    const { api, gets } = fakeJobs();
    const get = api.client.jobs.get;
    (api.client.jobs as { get: unknown }).get = async (id: string) => {
      looks++;
      const job = await get(id);
      return looks >= 40 ? { ...job, status: "succeeded", output: {} } : job;
    };
    const started = Date.now();
    await runJob(
      { api, signal: new AbortController().signal, pollMs: 2 },
      "canvas.apply",
      CONTENT,
      {},
    );
    // 40 looks with a 2 ms first poll growing to 40 ms: well over 40 × 2 ms.
    expect(Date.now() - started).toBeGreaterThan(400);
    expect(gets).toHaveLength(40);
  });
});

describe("a canvas job nobody waits for any more", () => {
  it("is cancelled when the wait runs out (the Mac app does not run it later for nobody)", async () => {
    const { api, cancels } = fakeJobs();
    const error = await runJob(
      { api, signal: new AbortController().signal, pollMs: 1, timeoutMs: 30 },
      "canvas.create",
      CONTENT,
      {},
    ).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(CanvasRunnerJobError);
    expect((error as Error).message).toMatch(/zamanında bitmedi/);
    expect(cancels).toEqual(["job_1"]);
  });

  it("is cancelled when the worker's own job is cancelled", async () => {
    const { api, cancels } = fakeJobs();
    const controller = new AbortController();
    const waiting = runJob(
      { api, signal: controller.signal, pollMs: 5 },
      "canvas.session",
      CONTENT,
      {
        action: "open",
      },
    );
    setTimeout(() => controller.abort(new Error("job cancelled")), 20);
    await expect(waiting).rejects.toThrow("job cancelled");
    expect(cancels).toEqual(["job_1"]);
  });

  it("keeps the real reason when the cancel itself fails", async () => {
    const { api, cancels, state } = fakeJobs();
    state.cancelFails = true;
    await expect(
      runJob(
        { api, signal: new AbortController().signal, pollMs: 1, timeoutMs: 20 },
        "canvas.apply",
        CONTENT,
        {},
      ),
    ).rejects.toThrow(/zamanında bitmedi/);
    expect(cancels).toHaveLength(1);
  });

  it("is not cancelled when it ended (succeeded or failed)", async () => {
    const { api, cancels } = fakeJobs(() => ({ status: "failed", error: "Kare 2 bulunamadı." }));
    await expect(
      runJob({ api, signal: new AbortController().signal, pollMs: 1 }, "canvas.apply", CONTENT, {}),
    ).rejects.toThrow("Kare 2 bulunamadı.");
    expect(cancels).toEqual([]);
  });
});

describe("a session's open on a full canvas", () => {
  it("is one job that says why it waits, and may wait the canvas's own budget longer", async () => {
    let looks = 0;
    const fake = fakeJobs();
    const get = fake.api.client.jobs.get;
    (fake.api.client.jobs as { get: unknown }).get = async (id: string) => {
      looks++;
      const job = await get(id);
      const p = job.payload as Record<string, unknown>;
      if (looks < 3)
        return {
          ...job,
          status: "running",
          progressMessage: "Mac'teki tuvalde 3 tasarım sürüyor; yer açılması bekleniyor",
        };
      return {
        ...job,
        status: "succeeded",
        output: { sessionId: p.sessionId, contentId: CONTENT.id, frameIds: ["7:1"] },
      };
    };
    const said: string[] = [];
    await CanvasSession.open(
      // A wait of 1 ms for every other canvas job: the open's is that plus the canvas's budget.
      { api: fake.api, signal: new AbortController().signal, pollMs: 1, timeoutMs: 1 },
      CONTENT,
      { ...OPEN_INPUT, onProgress: (m) => said.push(m) },
    );
    expect(said).toEqual(["Mac'teki tuvalde 3 tasarım sürüyor; yer açılması bekleniyor"]);
    expect([...fake.jobs.values()].filter((j) => j.type === "canvas.session")).toHaveLength(1);
    expect(CANVAS_OPEN_WAIT_MS).toBe(15 * 60_000);
  });
});

describe("closing a session", () => {
  it("is short when the Mac app is away: the close job is cancelled, nothing waits on it", async () => {
    // The endpoint is gone and the hub's close job is never taken (the Mac app is closed).
    const { s, cancels, jobs } = await session(await closedPort(), () => null);
    const started = Date.now();
    await s.close();
    expect(Date.now() - started).toBeLessThan(1_500);
    const close = [...jobs.values()].find(
      (j) => (j.payload as { action?: string }).action === "close",
    );
    expect(close?.status).toBe("cancelled");
    expect(cancels).toEqual([close?.id]);
  });

  it("still goes out after the worker's job was cancelled (its own short deadline)", async () => {
    const mac = await endpoint(() => ({
      status: 200,
      body: { ok: true, output: { closed: true } },
    }));
    const fake = fakeJobs((job) => {
      const p = job.payload as Record<string, unknown>;
      return {
        status: "succeeded",
        output: {
          sessionId: p.sessionId,
          contentId: CONTENT.id,
          frameIds: ["7:1"],
          endpoint: mac.url,
        },
      };
    });
    const controller = new AbortController();
    const s = await CanvasSession.open(
      { api: fake.api, signal: controller.signal, pollMs: 1, timeoutMs: 2_000 },
      CONTENT,
      OPEN_INPUT,
    );
    controller.abort();
    await s.close();
    expect(mac.actions).toEqual(["close"]);
  });
});

describe("a change that went out to the Mac app", () => {
  it("is not sent again through the hub after a 5xx (it may have been applied)", async () => {
    const mac = await endpoint(() => ({ status: 502 }));
    const { s, hubActions } = await session(mac.url);
    await expect(s.call("create_nodes", { parentId: "frame:1", nodes: [] })).rejects.toThrow(
      /uygulanmış olabileceği için yeniden gönderilmedi/,
    );
    await expect(s.commit({ note: "x" })).rejects.toThrow(/kaydı yanıtsız/);
    expect(mac.actions).toEqual(["call", "commit"]);
    expect(hubActions()).toEqual([]);
  });

  it("is not sent again after an unreadable answer", async () => {
    const mac = await endpoint(() => ({ status: 200 }));
    const { s, hubActions } = await session(mac.url);
    await expect(s.call("update_nodes", {})).rejects.toBeInstanceOf(CanvasRunnerJobError);
    expect(hubActions()).toEqual([]);
  });

  it("goes through the hub when the connection was never made", async () => {
    const { s, hubActions } = await session(await closedPort());
    await expect(s.call("create_nodes", { parentId: "frame:1", nodes: [] })).resolves.toMatchObject(
      {
        ok: true,
      },
    );
    expect(hubActions()).toEqual(["call"]);
    expect(s.direct).toBe(false);
  });

  it("goes through the hub when the Mac app refused it before running it (401)", async () => {
    const mac = await endpoint(() => ({ status: 401, body: { ok: false, error: "unauthorized" } }));
    const { s, hubActions } = await session(mac.url);
    await s.call("create_nodes", { parentId: "frame:1", nodes: [] });
    expect(hubActions()).toEqual(["call"]);
  });

  it("reads (tools, check) may still go through the hub after a 5xx", async () => {
    const mac = await endpoint(() => ({ status: 500 }));
    const { s, hubActions } = await session(mac.url, () => ({
      status: "succeeded",
      output: { slides: [], problems: [] },
    }));
    await expect(s.check()).resolves.toMatchObject({ problems: [] });
    expect(hubActions()).toEqual(["check"]);
  });

  it("tells a connection never made from one that broke", () => {
    const refused = new TypeError("fetch failed", {
      cause: Object.assign(new Error("x"), { code: "ECONNREFUSED" }),
    });
    expect(isNotConnected(refused)).toBe(true);
    const both = new TypeError("fetch failed", {
      cause: new AggregateError([
        Object.assign(new Error("a"), { code: "ECONNREFUSED" }),
        Object.assign(new Error("b"), { code: "EADDRNOTAVAIL" }),
      ]),
    });
    expect(isNotConnected(both)).toBe(true);
    const reset = new TypeError("fetch failed", {
      cause: Object.assign(new Error("other side closed"), { code: "UND_ERR_SOCKET" }),
    });
    expect(isNotConnected(reset)).toBe(false);
    expect(isNotConnected(new DOMException("aborted", "AbortError"))).toBe(false);
  });
});
