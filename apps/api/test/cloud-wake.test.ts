import { CLOUD_WORKER_FEATURES, MAC_WORKER_FEATURES } from "@studio/contract";
import { describe, expect, it } from "vitest";
import {
  CLOUD_PROFILE_KEY,
  CLOUD_WAKE_AT_KEY,
  type CloudProfile,
  cloudWakeCandidates,
  cloudWorkerBinding,
  rememberCloudWorker,
  type WakeJob,
  type WakeWorker,
  wakeCloudWorkerIfNeeded,
} from "../src/hub/cloud-wake.ts";

const mac: WakeWorker = {
  workerId: "mac",
  capabilities: ["content.generate", "chat.turn", "tool.install"],
  features: [...MAC_WORKER_FEATURES],
};
const cloudWorker: WakeWorker = {
  workerId: "cloud-1",
  capabilities: ["content.generate", "chat.turn"],
  features: [...CLOUD_WORKER_FEATURES],
};
const cloudProfile: CloudProfile = {
  capabilities: ["content.generate", "chat.turn", "insights.sync"],
  features: [...CLOUD_WORKER_FEATURES],
};

const job = (id: string, type: string, requirements: string[] | null = null): WakeJob => ({
  id,
  type,
  requirements,
});

class MemoryStorage {
  readonly map = new Map<string, unknown>();
  async get<T>(key: string): Promise<T | undefined> {
    return this.map.get(key) as T | undefined;
  }
  async put<T>(key: string, value: T): Promise<void> {
    this.map.set(key, value);
  }
}

function binding(status = 202) {
  const calls: { url: string; body: unknown }[] = [];
  const fetcher = {
    async fetch(input: RequestInfo | URL, init?: RequestInit) {
      calls.push({ url: String(input), body: JSON.parse(String(init?.body ?? "null")) });
      return new Response("{}", { status });
    },
    connect() {
      throw new Error("not used");
    },
  } as unknown as Fetcher;
  return { fetcher, calls };
}

describe("cloudWakeCandidates", () => {
  it("picks jobs no connected worker takes and the cloud worker could", () => {
    const rows = [
      job("a", "content.generate", ["engine:wecra|engine:html"]),
      job("b", "content.generate", ["engine:wecra", "canvas"]),
      job("c", "tool.install", ["host:mac"]),
      job("d", "chat.turn", ["ai:claude"]),
      job("e", "chat.turn"),
    ];
    // Mac off: the default-engine post and the plain chat turn are for the cloud.
    expect(cloudWakeCandidates(rows, [], cloudProfile).map((j) => j.id)).toEqual(["a", "e"]);
    // Mac on: it takes everything; nothing for the cloud.
    expect(cloudWakeCandidates(rows, [mac], cloudProfile)).toEqual([]);
    // A draining Mac counts as gone.
    expect(
      cloudWakeCandidates(rows, [{ ...mac, draining: true }], cloudProfile).map((j) => j.id),
    ).toEqual(["a", "e"]);
  });

  it("uses the cloud worker's last job types; before its first hello any type counts", () => {
    const rows = [job("x", "brand.analyze"), job("y", "insights.sync")];
    expect(cloudWakeCandidates(rows, [], cloudProfile).map((j) => j.id)).toEqual(["y"]);
    expect(cloudWakeCandidates(rows, [], null).map((j) => j.id)).toEqual(["x", "y"]);
  });

  it("ignores sockets that have not said hello", () => {
    const rows = [job("e", "chat.turn")];
    expect(cloudWakeCandidates(rows, [{ ...mac, workerId: undefined }], null)).toHaveLength(1);
  });
});

describe("wakeCloudWorkerIfNeeded", () => {
  const rows = [job("e", "chat.turn")];

  it("does nothing (not even a read) without the binding", async () => {
    let read = false;
    const decision = await wakeCloudWorkerIfNeeded({
      binding: undefined,
      storage: new MemoryStorage(),
      queued: async () => {
        read = true;
        return rows;
      },
      connected: [],
      reason: "job",
    });
    expect(decision).toEqual({ woke: false, why: "no-binding" });
    expect(read).toBe(false);
  });

  it("does nothing while a cloud worker is connected", async () => {
    const { fetcher, calls } = binding();
    const decision = await wakeCloudWorkerIfNeeded({
      binding: fetcher,
      storage: new MemoryStorage(),
      queued: async () => rows,
      connected: [cloudWorker],
      reason: "job",
    });
    expect(decision).toEqual({ woke: false, why: "cloud-connected" });
    expect(calls).toEqual([]);
  });

  it("wakes once for a burst of jobs, again when a worker leaves", async () => {
    const { fetcher, calls } = binding();
    const storage = new MemoryStorage();
    const base = { binding: fetcher, storage, queued: async () => rows, connected: [] };
    expect(await wakeCloudWorkerIfNeeded({ ...base, reason: "job", now: 1_000 })).toEqual({
      woke: true,
      jobs: 1,
      status: 202,
    });
    expect(storage.map.get(CLOUD_WAKE_AT_KEY)).toBe(1_000);
    expect(await wakeCloudWorkerIfNeeded({ ...base, reason: "job", now: 30_000 })).toEqual({
      woke: false,
      why: "debounced",
    });
    // The container may have been exiting when the first wake came: a leaving worker re-wakes.
    expect(
      (await wakeCloudWorkerIfNeeded({ ...base, reason: "worker-gone", now: 31_000 })).woke,
    ).toBe(true);
    expect((await wakeCloudWorkerIfNeeded({ ...base, reason: "job", now: 92_000 })).woke).toBe(
      true,
    );
    expect(calls).toHaveLength(3);
    expect(calls[0]).toEqual({
      url: "https://cloud-worker/wake",
      body: { reason: "job", jobs: 1 },
    });
  });

  it("does not wake for jobs only the Mac can do", async () => {
    const { fetcher, calls } = binding();
    const decision = await wakeCloudWorkerIfNeeded({
      binding: fetcher,
      storage: new MemoryStorage(),
      queued: async () => [job("w", "content.generate", ["engine:wecra", "canvas"])],
      connected: [],
      reason: "job",
    });
    expect(decision).toEqual({ woke: false, why: "nothing-for-cloud" });
    expect(calls).toEqual([]);
  });

  it("survives a failing binding", async () => {
    const fetcher = {
      fetch: async () => {
        throw new Error("boom");
      },
    } as unknown as Fetcher;
    const decision = await wakeCloudWorkerIfNeeded({
      binding: fetcher,
      storage: new MemoryStorage(),
      queued: async () => rows,
      connected: [],
      reason: "requeued",
    });
    expect(decision).toEqual({ woke: true, jobs: 1, status: null });
  });
});

describe("rememberCloudWorker", () => {
  it("stores only a cloud worker's hello", async () => {
    const storage = new MemoryStorage();
    await rememberCloudWorker(storage, mac);
    await rememberCloudWorker(storage, { workerId: "old", capabilities: ["chat.turn"] });
    expect(storage.map.has(CLOUD_PROFILE_KEY)).toBe(false);
    await rememberCloudWorker(storage, cloudWorker);
    expect(storage.map.get(CLOUD_PROFILE_KEY)).toEqual({
      capabilities: cloudWorker.capabilities,
      features: cloudWorker.features,
    });
  });
});

describe("cloudWorkerBinding", () => {
  it("is the CLOUD_WORKER service binding when there is one", () => {
    const { fetcher } = binding();
    expect(cloudWorkerBinding({})).toBeUndefined();
    expect(cloudWorkerBinding({ CLOUD_WORKER: "not a binding" })).toBeUndefined();
    expect(cloudWorkerBinding({ CLOUD_WORKER: fetcher })).toBe(fetcher);
  });
});
