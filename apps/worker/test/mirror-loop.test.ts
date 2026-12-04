/**
 * The Mac's mirror loop (Aşama 5): off unless configured; pushes the local outbox (media first,
 * only what the cloud lacks), pulls the cloud's change feed and applies it here; wakes on the
 * local API's `hub.notify` `mirror` and on the cloud stream's `studio.changed` `mirror`, otherwise
 * only every 15 minutes; failed rounds back off and retry; what piled up while the Mac was off
 * arrives at start. Fake clock, in-memory local API and cloud.
 */

import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type {
  MirrorChange,
  MirrorItem,
  WorkerMirrorAck,
  WorkerMirrorConfig,
  WorkerMirrorOutbox,
} from "@studio/contract";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadAgentSettings } from "../src/agent.ts";
import { createStudioApi, type StudioApi } from "../src/api.ts";
import { ClaudeGate } from "../src/claude/gate.ts";
import { silentLogger } from "../src/log.ts";
import { MirrorLoop } from "../src/mirror/loop.ts";
import { SchedulePoller } from "../src/publish/poller.ts";
import { fakeSocketFactory } from "./fake-socket.ts";

const T0 = Date.parse("2026-12-04T09:00:00.000Z");
const MIN = 60_000;
const LOCAL = "http://127.0.0.1:8787";
const CLOUD = "https://cloud.studio.test";
const TOKEN = `smt_${"m".repeat(43)}`;

interface Call {
  path: string;
  at: number;
  body?: unknown;
}

function emptyPage(cursor = "2:0:-1:"): WorkerMirrorOutbox {
  return { items: [], media: [], cursor, marks: [], deleted: [], smallHash: 1, more: false };
}

const ROW_ITEM: MirrorItem = {
  op: "upsert",
  table: "brands",
  row: { id: "b1", name: "Gituar", slug: "gituar", updated_at: T0 },
};

/** The local API (worker routes) and the cloud API, in memory. */
function world(opts: { enabled?: boolean } = {}) {
  const calls: Call[] = [];
  const record = (path: string, body?: unknown) => calls.push({ path, at: Date.now(), body });
  const local = {
    config: {
      enabled: opts.enabled ?? true,
      url: opts.enabled === false ? null : CLOUD,
      token: opts.enabled === false ? null : TOKEN,
      pullCursor: "2:100:0:saved",
    } as WorkerMirrorConfig,
    pages: [] as WorkerMirrorOutbox[],
    acks: [] as WorkerMirrorAck[],
    applied: [] as { items: MirrorChange[]; cursor: string }[],
    stored: new Map<string, string>(),
    assets: new Map<string, string>([["asset-1", "png-bytes"]]),
  };
  const cloud = {
    batches: [] as MirrorItem[][],
    feed: [] as { items: MirrorChange[]; cursor: string; more: boolean }[],
    held: new Set<string>(),
    stored: new Map<string, string>(),
    failBatches: 0,
    uploads: new Map<string, string>([["brands/b1/assets/u.png", "upload-bytes"]]),
  };

  const localFetch: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    const key = `${method} ${url.pathname}`;
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    record(`local ${key}`, body);
    if (key === "GET /api/worker/mirror/config") return Response.json(local.config);
    if (key === "GET /api/worker/mirror/outbox") {
      return Response.json(local.pages.shift() ?? emptyPage());
    }
    if (key === "POST /api/worker/mirror/outbox/ack") {
      local.acks.push(body);
      return new Response(null, { status: 204 });
    }
    if (key === "POST /api/worker/mirror/apply") {
      local.applied.push(body);
      return Response.json({ applied: body.items.length, skipped: 0, jobs: [] });
    }
    if (method === "PUT" && url.pathname.startsWith("/api/worker/mirror/media/")) {
      const k = decodeURIComponent(url.pathname.slice("/api/worker/mirror/media/".length));
      local.stored.set(k, new TextDecoder().decode(init?.body as Uint8Array));
      return Response.json({ key: k, stored: true, skipped: false });
    }
    const asset = /^\/api\/assets\/([^/]+)\/content$/.exec(url.pathname);
    if (asset?.[1] && local.assets.has(asset[1])) {
      return new Response(local.assets.get(asset[1]), { headers: { "content-type": "image/png" } });
    }
    return Response.json({ error: { code: "not_found", message: key } }, { status: 404 });
  };

  const cloudFetch: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    const key = `${method} ${url.pathname}`;
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    record(`cloud ${key}`, method === "GET" ? Object.fromEntries(url.searchParams) : body);
    const auth = new Headers(init?.headers).get("authorization");
    if (auth !== `Bearer ${TOKEN}`) return Response.json({}, { status: 401 });
    if (key === "POST /api/mirror/batch") {
      if (cloud.failBatches > 0) {
        cloud.failBatches--;
        return Response.json(
          { error: { code: "internal_error", message: "boom" } },
          { status: 503 },
        );
      }
      cloud.batches.push(body.items);
      return Response.json({ applied: body.items.length, kept: 0, rejected: [] });
    }
    if (key === "POST /api/mirror/media/check") {
      return Response.json({
        missing: body.items
          .map((i: { key: string }) => i.key)
          .filter((k: string) => !cloud.held.has(k)),
      });
    }
    if (method === "PUT" && url.pathname.startsWith("/api/mirror/media/")) {
      const k = decodeURIComponent(url.pathname.slice("/api/mirror/media/".length));
      cloud.held.add(k);
      cloud.stored.set(k, new TextDecoder().decode(init?.body as Uint8Array));
      return Response.json({ key: k, stored: true, skipped: false });
    }
    if (method === "GET" && url.pathname.startsWith("/api/mirror/media/")) {
      const k = decodeURIComponent(url.pathname.slice("/api/mirror/media/".length));
      return new Response(cloud.uploads.get(k) ?? "", { headers: { "content-type": "image/png" } });
    }
    if (key === "GET /api/mirror/changes") {
      const since = url.searchParams.get("since") ?? "";
      return Response.json(
        cloud.feed.shift() ?? { items: [], cursor: since || "2:0:-1:", more: false },
      );
    }
    return Response.json({ error: { code: "not_found", message: key } }, { status: 404 });
  };

  const api = createStudioApi({ baseUrl: LOCAL, workerToken: "worker-token", fetch: localFetch });
  const sockets = fakeSocketFactory();
  const loop = new MirrorLoop(
    { api, fetch: cloudFetch, socketFactory: sockets.factory, random: () => 1 },
    { pingIntervalMs: 0 },
  );
  const count = (path: string) => calls.filter((c) => c.path === path).length;
  return { calls, local, cloud, loop, sockets, count };
}

const realSetTimeout = globalThis.setTimeout;
async function advance(ms: number): Promise<void> {
  const step = ms > 60_000 ? 5_000 : 250;
  for (let left = ms; left > 0; left -= step) {
    await new Promise((r) => realSetTimeout(r, 0));
    await vi.advanceTimersByTimeAsync(Math.min(step, left));
  }
  await new Promise((r) => realSetTimeout(r, 0));
}

let loops: MirrorLoop[] = [];
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(T0);
  loops = [];
});
afterEach(async () => {
  for (const loop of loops) await loop.stop();
  vi.useRealTimers();
});

function started(w: ReturnType<typeof world>) {
  loops.push(w.loop);
  w.loop.start();
  return w;
}

describe("off unless configured", () => {
  it("reads the config once and does nothing else: no socket, no rounds, no timers", async () => {
    const w = started(world({ enabled: false }));
    await advance(60 * MIN);
    expect(w.calls.map((c) => c.path)).toEqual(["local GET /api/worker/mirror/config"]);
    expect(w.sockets.sockets).toHaveLength(0);
    expect(w.loop.enabled).toBe(false);
    // A nudge for something mirrored changes nothing while off.
    w.loop.notify(["mirror"]);
    await advance(10 * MIN);
    expect(w.calls).toHaveLength(1);
  });

  it("turns on when the settings change (hub.notify publishing), and off again", async () => {
    const w = started(world({ enabled: false }));
    await advance(1_000);
    w.local.config = { enabled: true, url: CLOUD, token: TOKEN, pullCursor: null };
    w.loop.notify(["publishing"]);
    await advance(5_000);
    expect(w.loop.enabled).toBe(true);
    expect(w.sockets.sockets).toHaveLength(1);
    expect(w.count("cloud GET /api/mirror/changes")).toBe(1);
    w.local.config = { enabled: false, url: null, token: null, pullCursor: null };
    w.loop.notify(["publishing"]);
    await advance(1_000);
    expect(w.sockets.last()?.closed).toBe(true);
    const before = w.calls.length;
    await advance(60 * MIN);
    expect(w.calls.length).toBe(before);
  });
});

describe("a round", () => {
  it("pushes media the cloud lacks, then the rows, then acknowledges; pulls from the saved cursor", async () => {
    const w = world();
    w.local.pages.push({
      items: [ROW_ITEM],
      media: [
        { key: "brands/b1/assets/a.png", sha256: "a".repeat(64), bytes: 9, assetId: "asset-1" },
        { key: "brands/b1/assets/known.png", sha256: "b".repeat(64), bytes: 9, assetId: "asset-2" },
      ],
      cursor: "2:200:3:s1",
      marks: [{ table: "schedules", id: "s1" }],
      deleted: [],
      smallHash: 42,
      more: false,
    });
    w.cloud.held.add("brands/b1/assets/known.png");
    w.cloud.feed.push({
      items: [
        { table: "assets", row: { id: "u1", object_key: "brands/b1/assets/u.png" } },
        { table: "client_uploads", row: { asset_id: "u1" } },
      ],
      cursor: "2:300:4:u1",
      more: false,
    });
    started(w);
    await advance(3_500);
    // The stream is open with the mirror token.
    expect(w.sockets.last()?.url).toBe("wss://cloud.studio.test/api/mirror/stream");
    expect(w.sockets.last()?.headers).toEqual({ Authorization: `Bearer ${TOKEN}` });
    // Only the missing file went up, before the rows.
    expect([...w.cloud.stored.keys()]).toEqual(["brands/b1/assets/a.png"]);
    expect(w.cloud.stored.get("brands/b1/assets/a.png")).toBe("png-bytes");
    const order = w.calls.map((c) => c.path);
    expect(order.indexOf("cloud PUT /api/mirror/media/brands%2Fb1%2Fassets%2Fa.png")).toBeLessThan(
      order.indexOf("cloud POST /api/mirror/batch"),
    );
    expect(w.cloud.batches).toEqual([[ROW_ITEM]]);
    expect(w.local.acks[0]).toEqual({
      cursor: "2:200:3:s1",
      marks: [{ table: "schedules", id: "s1" }],
      deleted: [],
      smallHash: 42,
    });
    // Pulled from the cursor saved on the Mac (what piled up while it was off).
    const pull = w.calls.find((c) => c.path === "cloud GET /api/mirror/changes");
    expect(pull?.body).toMatchObject({ since: "2:100:0:saved" });
    // The customer's file was stored here before the rows were applied.
    expect(w.local.stored.get("brands/b1/assets/u.png")).toBe("upload-bytes");
    expect(w.local.applied[0]?.cursor).toBe("2:300:4:u1");
    // The round's result is reported once.
    expect(w.local.acks.filter((a) => a.ok === true)).toHaveLength(1);
  });

  it("follows more pages at once and passes the new cursor on", async () => {
    const w = world();
    w.local.pages.push({ ...emptyPage("c1"), items: [ROW_ITEM], more: true });
    w.local.pages.push({ ...emptyPage("c2"), items: [ROW_ITEM], more: false });
    w.cloud.feed.push({ items: [], cursor: "f1", more: true });
    w.cloud.feed.push({ items: [], cursor: "f2", more: false });
    started(w);
    await advance(3_500);
    expect(w.cloud.batches).toHaveLength(2);
    expect(w.local.acks.map((a) => a.cursor).filter(Boolean)).toEqual(["c1", "c2"]);
    const sinces = w.calls
      .filter((c) => c.path === "cloud GET /api/mirror/changes")
      .map((c) => (c.body as { since?: string }).since);
    expect(sinces).toEqual(["2:100:0:saved", "f1"]);
  });
});

describe("timing", () => {
  it("wakes on nudges only (a burst makes one push), plus a 15-minute safety net", async () => {
    const w = started(world());
    await advance(3_500);
    const pushes = () => w.count("local GET /api/worker/mirror/outbox");
    const pulls = () => w.count("cloud GET /api/mirror/changes");
    expect(pushes()).toBe(1);
    expect(pulls()).toBe(1);
    // The stream opens: whatever happened while it was down is pulled.
    w.sockets.last()?.simulateOpen();
    await advance(1_000);
    expect(pulls()).toBe(2);
    const pullsAfterOpen = pulls();

    // Three local changes in a second: one push two seconds later.
    w.loop.notify(["mirror"]);
    await advance(500);
    w.loop.notify(["mirror"]);
    w.loop.notify(["schedules"]);
    await advance(3_000);
    expect(pushes()).toBe(2);
    expect(pulls()).toBe(pullsAfterOpen);

    // The cloud says its feed has news: a pull, no push.
    w.sockets.last()?.simulateRaw(JSON.stringify({ type: "studio.changed", topics: ["mirror"] }));
    w.sockets
      .last()
      ?.simulateRaw(JSON.stringify({ type: "studio.changed", topics: ["schedules"] }));
    await advance(1_000);
    expect(pulls()).toBe(pullsAfterOpen + 1);
    expect(pushes()).toBe(2);

    // Quiet: nothing until the safety net, then one full round.
    await advance(14 * MIN);
    expect(pushes()).toBe(2);
    await advance(2 * MIN);
    expect(pushes()).toBe(3);
    expect(pulls()).toBe(pullsAfterOpen + 2);
    // An hour of quiet: four safety-net rounds, no polling.
    await advance(60 * MIN);
    expect(pushes()).toBe(7);
  });

  it("backs off after failures (5 s, 10 s, 20 s …) and retries until the cloud takes it", async () => {
    const w = world();
    w.local.pages.push({ ...emptyPage("c1"), items: [ROW_ITEM] });
    // The outbox keeps offering the same page until it is acknowledged.
    const page = w.local.pages[0] as WorkerMirrorOutbox;
    w.cloud.failBatches = 3;
    let served = 0;
    w.local.pages = new Proxy([], {
      get(target, prop) {
        if (prop !== "shift") return Reflect.get(target, prop);
        return () => {
          if (w.local.acks.some((a) => a.cursor === "c1")) return undefined;
          served++;
          return page;
        };
      },
    });
    started(w);
    await advance(3_500);
    const attempts = () =>
      w.calls.filter((c) => c.path === "cloud POST /api/mirror/batch").map((c) => c.at - T0);
    expect(attempts()).toHaveLength(1);
    await advance(60_000);
    // 3 s (first round), then +5 s, +10 s, +20 s.
    expect(attempts()).toEqual([3_000, 8_000, 18_000, 38_000]);
    expect(w.cloud.batches).toEqual([[ROW_ITEM]]);
    expect(w.local.acks.filter((a) => a.cursor === "c1")).toHaveLength(1);
    // The failure was reported, then the recovery.
    const reports = w.local.acks.filter((a) => a.ok !== undefined).map((a) => a.ok);
    expect(reports).toEqual([false, true]);
    expect(served).toBeGreaterThanOrEqual(4);
  });

  it("reopens the stream after it drops, and pulls what was missed", async () => {
    const w = started(world());
    await advance(3_500);
    w.sockets.last()?.simulateOpen();
    await advance(500);
    const pulls = () => w.count("cloud GET /api/mirror/changes");
    const before = pulls();
    w.sockets.last()?.simulateClose(1006);
    await advance(2_500);
    expect(w.sockets.sockets).toHaveLength(2);
    w.sockets.last()?.simulateOpen();
    await advance(500);
    expect(pulls()).toBe(before + 1);
  });
});

describe("no post is published twice", () => {
  it("while mirroring, the schedule loop publishes and pushes nothing; the schedule goes to the cloud", async () => {
    const w = world();
    const schedule: MirrorItem = {
      op: "upsert",
      table: "schedules",
      row: { id: "s1", status: "pending", scheduled_at: T0 + 2 * MIN },
    };
    w.local.pages.push({ ...emptyPage("c1"), items: [schedule] });
    started(w);
    // What the local API tells the schedule loop while mirroring is on (lib/publishing.ts
    // `cloudPublishes`): the cloud publishes, the worker does nothing.
    const scheduleCalls: string[] = [];
    const publishingConfig = {
      cloud: null,
      syncRequestedAt: null,
      maxLatenessMs: 120 * MIN,
      apiPublishes: true,
    };
    const api = {
      client: {
        workerPublishing: {
          config: async () => publishingConfig,
          report: async () => publishingConfig,
        },
        workerSchedules: new Proxy(
          {},
          {
            get: (_t, name) => async () => {
              scheduleCalls.push(String(name));
              throw new Error("the schedule loop must not touch schedules while mirroring");
            },
          },
        ),
      },
    } as unknown as StudioApi;
    const pushes: string[] = [];
    const poller = new SchedulePoller({
      api,
      gate: new ClaudeGate({
        runner: async () => {
          throw new Error("unused");
        },
      }),
      settings: loadAgentSettings({
        STUDIO_WORKER_TOKEN: "t",
        // Even with the old cloud publisher still in the worker's environment.
        STUDIO_CLOUD_PUBLISHER_URL: "https://pub.test",
        STUDIO_CLOUD_PUBLISHER_TOKEN: "env-cloud-token",
      }),
      logger: silentLogger,
      health: () => ({ state: "ok", message: "ok", checkedAt: new Date(T0).toISOString() }),
      stateDir: mkdtempSync(path.join(tmpdir(), "worker-mirror-")),
      renderer: () => {
        throw new Error("no render");
      },
      publisherFetch: async (input) => {
        pushes.push(String(input));
        return Response.json({ items: [], nextCursor: null });
      },
      publisherSleep: async () => {},
      inFlightSchedules: new Set(),
      now: () => new Date(Date.now()),
    });
    await (poller as unknown as { loadState(): Promise<void> }).loadState();
    poller.start(30_000);
    try {
      await advance(30 * MIN);
      expect(scheduleCalls).toEqual([]);
      expect(pushes).toEqual([]);
      // The mirror took it to the cloud API, which publishes it (once: apps/api cloud-direct).
      expect(w.cloud.batches).toEqual([[schedule]]);
    } finally {
      await poller.stop();
    }
  });
});
