// Cloud mode's media cache on this Mac (src/main/cloud/media-cache.ts) and the prefetch of the post
// shown (media-prefetch.ts), through the protocol handler's forwarding (protocol.ts): hits,
// only `200 … immutable`, the size limit (least recently used first), the account's folder
// (another account's files removed, everything on sign-out), atomic writes (a cut download leaves
// nothing), `Range`, one download per file, a prefetch that is cancelled.
import { existsSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateRawSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("electron", () => ({ net: { fetch: vi.fn() }, protocol: { handle: vi.fn() } }));

const { MediaCache, mediaCacheKey, mediaCacheScope, parseByteRange } = await import(
  "../../src/main/cloud/media-cache.ts"
);
const { MediaPrefetcher, bundlePictureAssets, zipEntry } = await import(
  "../../src/main/cloud/media-prefetch.ts"
);
const { CloudMedia, prefetchRequestArg } = await import("../../src/main/cloud/media.ts");
const { forwardToCloud } = await import("../../src/main/protocol.ts");

import type { Upstream } from "../../src/main/cloud/media-cache.ts";

const CLOUD = "https://studio.example.com";
const SESSION = `sus_${"s".repeat(43)}`;
const URL_A = "studio://app/api/assets/a/content";
const URL_B = "studio://app/api/assets/b/content";
const URL_C = "studio://app/api/assets/c/content";

const dirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "studio-media-cache-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.useRealTimers();
});

const bytes = (n: number, fill = 7) => new Uint8Array(n).fill(fill);

function media(
  body: Uint8Array,
  init: { status?: number; cacheControl?: string; length?: number | null } = {},
): Response {
  const headers = new Headers({
    "content-type": "image/png",
    etag: '"e1"',
    "cache-control": init.cacheControl ?? "private, max-age=31536000, immutable",
    "x-content-type-options": "nosniff",
  });
  if (init.length !== null) headers.set("content-length", String(init.length ?? body.byteLength));
  return new Response(body as BodyInit, { status: init.status ?? 200, headers });
}

/** An upstream counting its calls, answering `answer()` (each call gets a fresh response). */
function counting(
  answer: (init: { headers: Headers; signal: AbortSignal }) => Response | Promise<Response>,
) {
  const calls: { headers: Headers; signal: AbortSignal }[] = [];
  const upstream: Upstream = async (init) => {
    calls.push(init);
    return answer(init);
  };
  return { upstream, calls };
}

const req = (url: string, headers: Record<string, string> = {}) => ({
  url,
  method: "GET",
  headers: new Headers(headers),
});

async function body(res: Response): Promise<Uint8Array> {
  return new Uint8Array(await res.arrayBuffer());
}

/** Waits until the cache has stored `url` (its write is in the background). */
async function stored(cache: InstanceType<typeof MediaCache>, url: string): Promise<void> {
  for (let i = 0; i < 200; i++) {
    if (await cache.has(url)) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`not stored: ${url}`);
}

async function scoped(o: { maxBytes?: number; now?: () => number } = {}) {
  const root = tempDir();
  const cache = new MediaCache({ root, ...o });
  await cache.setScope("hesap-1");
  return { root, cache };
}

describe("media cache: hits", () => {
  it("a file read once is answered from disk afterwards (the network asked once)", async () => {
    const { cache } = await scoped();
    const { upstream, calls } = counting(() => media(bytes(1000)));
    const first = await cache.serve(req(URL_A), upstream);
    expect(first.status).toBe(200);
    expect(first.headers.get("x-studio-cache")).toBe("miss");
    expect((await body(first)).byteLength).toBe(1000);
    await stored(cache, URL_A);
    const second = await cache.serve(req(URL_A), upstream);
    expect(second.status).toBe(200);
    expect(second.headers.get("x-studio-cache")).toBe("hit");
    expect(second.headers.get("content-type")).toBe("image/png");
    expect(second.headers.get("content-length")).toBe("1000");
    expect(await body(second)).toEqual(bytes(1000));
    expect(calls).toHaveLength(1);
    // The page's conditions never reach the network; a matching ETag gets a 304 from disk.
    const conditional = await cache.serve(req(URL_A, { "if-none-match": '"e1"' }), upstream);
    expect(conditional.status).toBe(304);
    expect(calls).toHaveLength(1);
  });

  it("is kept across starts (a new cache over the same folder finds it)", async () => {
    const { root, cache } = await scoped();
    const { upstream } = counting(() => media(bytes(300, 3)));
    await body(await cache.serve(req(URL_A), upstream));
    await stored(cache, URL_A);
    const again = new MediaCache({ root });
    await again.setScope("hesap-1");
    const net = counting(() => media(bytes(1)));
    const res = await again.serve(req(URL_A), net.upstream);
    expect(res.headers.get("x-studio-cache")).toBe("hit");
    expect(await body(res)).toEqual(bytes(300, 3));
    expect(net.calls).toHaveLength(0);
  });

  it("keeps only 200 answers that say immutable; other paths and methods are not its", async () => {
    const { cache } = await scoped();
    const shortLived = counting(() => media(bytes(10), { cacheControl: "private, max-age=60" }));
    await body(await cache.serve(req(URL_A), shortLived.upstream));
    await body(await cache.serve(req(URL_A), shortLived.upstream));
    expect(shortLived.calls).toHaveLength(2);
    const missing = counting(() => media(bytes(5), { status: 404 }));
    expect((await cache.serve(req(URL_B), missing.upstream)).status).toBe(404);
    await cache.serve(req(URL_B), missing.upstream);
    expect(missing.calls).toHaveLength(2);
    expect(await cache.has(URL_A)).toBe(false);
    expect(await cache.has(URL_B)).toBe(false);
    expect(cache.handles(req("studio://app/api/brands"))).toBe(false);
    expect(cache.handles({ ...req(URL_A), method: "POST" })).toBe(false);
    expect(cache.handles(req("studio://app/api/assets/a/thumbnail?w=480"))).toBe(true);
    // A thumbnail's width is part of the file.
    expect(mediaCacheKey("studio://app/api/assets/a/thumbnail?w=480")).not.toBe(
      mediaCacheKey("studio://app/api/assets/a/thumbnail?w=960"),
    );
  });

  it("one download per file: a request for a file on its way waits for it", async () => {
    const { cache } = await scoped();
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { upstream, calls } = counting(async () => {
      await gate;
      return media(bytes(2000, 9));
    });
    const first = cache.serve(req(URL_A), upstream);
    await new Promise((resolve) => setTimeout(resolve, 10));
    const second = cache.serve(req(URL_A), upstream);
    release();
    const [a, b] = await Promise.all([first, second]);
    expect(await body(a)).toEqual(bytes(2000, 9));
    expect(await body(b)).toEqual(bytes(2000, 9));
    expect(b.headers.get("x-studio-cache")).toBe("hit");
    expect(calls).toHaveLength(1);
  });
});

describe("media cache: the size limit", () => {
  it("removes the least recently used files first, down to 90 % of the limit", async () => {
    let t = 1_000;
    const { cache } = await scoped({ maxBytes: 2_500, now: () => t });
    const put = async (url: string) => {
      t += 10;
      const { upstream } = counting(() => media(bytes(1000)));
      await body(await cache.serve(req(url), upstream));
      await stored(cache, url);
    };
    await put(URL_A);
    await put(URL_B);
    // A is used again: B is now the oldest.
    t += 10;
    const { upstream: unused, calls } = counting(() => media(bytes(1)));
    await body(await cache.serve(req(URL_A), unused));
    expect(calls).toHaveLength(0);
    await put(URL_C);
    await cache.evict();
    expect(await cache.has(URL_A)).toBe(true);
    expect(await cache.has(URL_B)).toBe(false);
    expect(await cache.has(URL_C)).toBe(true);
    expect(cache.size).toBeLessThanOrEqual(2_250);
  });
});

describe("media cache: the account", () => {
  it("another account's files are removed when the account changes; sign-out removes all", async () => {
    const { root, cache } = await scoped();
    const { upstream } = counting(() => media(bytes(100)));
    await body(await cache.serve(req(URL_A), upstream));
    await stored(cache, URL_A);
    expect(readdirSync(root)).toEqual(["hesap-1"]);
    // Another account signs in.
    expect(await cache.setScope("hesap-2")).toBe(true);
    expect(readdirSync(root)).not.toContain("hesap-1");
    expect(await cache.has(URL_A)).toBe(false);
    const net = counting(() => media(bytes(100, 2)));
    const res = await cache.serve(req(URL_A), net.upstream);
    expect(res.headers.get("x-studio-cache")).toBe("miss");
    expect(net.calls).toHaveLength(1);
    // No session: nothing is answered from disk or kept.
    await cache.setScope(null);
    expect(cache.handles(req(URL_A))).toBe(false);
    await cache.clear();
    expect(existsSync(root)).toBe(false);
  });

  it("the folder is the cloud's address and the user", () => {
    expect(mediaCacheScope(CLOUD, "u1")).toBe(mediaCacheScope(CLOUD, "u1"));
    expect(mediaCacheScope(CLOUD, "u1")).not.toBe(mediaCacheScope(CLOUD, "u2"));
    expect(mediaCacheScope(CLOUD, "u1")).not.toBe(mediaCacheScope("https://other.example", "u1"));
  });

  it("CloudMedia follows the signed-in account and empties Chromium's cache when it changes", async () => {
    const root = tempDir();
    let account = { userId: "u1", email: "a@example.com" };
    let token: string | null = SESSION;
    const clearHttpCache = vi.fn(async () => {});
    const doFetch = vi.fn(async () => media(bytes(64)));
    const cloudMedia = new CloudMedia({
      root,
      origin: "studio://app",
      cloud: { url: CLOUD, token: () => token, note: () => {} },
      account: () => account,
      fetch: doFetch,
      clearHttpCache,
    });
    await cloudMedia.signedIn();
    expect(clearHttpCache).not.toHaveBeenCalled();
    const res = await forwardToCloud(
      new Request(URL_A),
      { url: CLOUD, token: () => token, note: () => {}, media: () => cloudMedia.cache },
      doFetch,
    );
    await body(res);
    await stored(cloudMedia.cache, URL_A);
    account = { userId: "u2", email: "b@example.com" };
    await cloudMedia.signedIn();
    expect(clearHttpCache).toHaveBeenCalledTimes(1);
    expect(await cloudMedia.cache.has(URL_A)).toBe(false);
    token = null;
    await cloudMedia.signedOut();
    expect(existsSync(root)).toBe(false);
    expect(clearHttpCache).toHaveBeenCalledTimes(2);
  });
});

describe("media cache: atomic writes", () => {
  it("a download cut short leaves nothing (no entry, no file)", async () => {
    const { root, cache } = await scoped();
    const { upstream } = counting(() => {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(bytes(500));
          controller.error(new Error("bağlantı koptu"));
        },
      });
      return new Response(stream, {
        headers: {
          "content-length": "1000",
          "cache-control": "private, max-age=31536000, immutable",
        },
      });
    });
    const res = await cache.serve(req(URL_A), upstream);
    await expect(res.arrayBuffer()).rejects.toThrow();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(await cache.has(URL_A)).toBe(false);
    const files = readdirSync(join(root, "hesap-1")).filter((f) => f !== "tmp");
    expect(files).toEqual([]);
    expect(readdirSync(join(root, "hesap-1", "tmp"))).toEqual([]);
  });

  it("a body shorter than its content-length is not kept", async () => {
    const { cache } = await scoped();
    const { upstream } = counting(() => media(bytes(400), { length: 1000 }));
    await body(await cache.serve(req(URL_A), upstream)).catch(() => null);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(await cache.has(URL_A)).toBe(false);
  });

  it("a file is not visible before its write ends; leftovers of a torn write go at start", async () => {
    const { root, cache } = await scoped();
    let push: (chunk: Uint8Array | null) => void = () => {};
    const { upstream } = counting(() => {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          push = (chunk) => (chunk ? controller.enqueue(chunk) : controller.close());
        },
      });
      return new Response(stream, {
        headers: {
          "content-length": "200",
          "cache-control": "private, max-age=31536000, immutable",
        },
      });
    });
    const res = await cache.serve(req(URL_A), upstream);
    const reading = body(res);
    push(bytes(100));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(await cache.has(URL_A)).toBe(false);
    push(bytes(100));
    push(null);
    await reading;
    await stored(cache, URL_A);
    // A start after a crash: a body without its sidecar, a sidecar whose body is short.
    const dir = join(root, "hesap-1");
    writeFileSync(join(dir, `${"f".repeat(64)}.bin`), bytes(10));
    writeFileSync(join(dir, `${"e".repeat(64)}.bin`), bytes(10));
    writeFileSync(
      join(dir, `${"e".repeat(64)}.json`),
      JSON.stringify({ url: "/x", size: 99, headers: {}, storedAt: 0 }),
    );
    mkdirSync(join(dir, "tmp"), { recursive: true });
    writeFileSync(join(dir, "tmp", "yarim.part"), bytes(10));
    // (No grace: the leftovers are old enough here; a running app leaves fresh writes alone.)
    const again = new MediaCache({ root, graceMs: 0 });
    await again.setScope("hesap-1");
    expect(await again.has(URL_A)).toBe(true);
    await again.evict(); // (waits for the folder to be read)
    const left = readdirSync(dir).sort();
    expect(left).toEqual(
      [`${mediaCacheKey(URL_A)}.bin`, `${mediaCacheKey(URL_A)}.json`, "tmp"].sort(),
    );
    expect(readdirSync(join(dir, "tmp"))).toEqual([]);
    // A write going on now (another download of this run) is never taken for a leftover.
    writeFileSync(join(dir, `${"d".repeat(64)}.bin`), bytes(10));
    writeFileSync(join(dir, "tmp", "suruyor.part"), bytes(10));
    const third = new MediaCache({ root });
    await third.setScope("hesap-1");
    await third.evict();
    expect(readdirSync(dir)).toContain(`${"d".repeat(64)}.bin`);
    expect(readdirSync(join(dir, "tmp"))).toEqual(["suruyor.part"]);
  });
});

describe("media cache: Range", () => {
  it("answers ranges of a stored file (206, suffix, 416)", async () => {
    const { cache } = await scoped();
    const data = Uint8Array.from({ length: 1000 }, (_, i) => i % 251);
    const { upstream } = counting(() => media(data));
    await body(await cache.serve(req(URL_A), upstream));
    await stored(cache, URL_A);
    const part = await cache.serve(req(URL_A, { range: "bytes=100-199" }), upstream);
    expect(part.status).toBe(206);
    expect(part.headers.get("content-range")).toBe("bytes 100-199/1000");
    expect(part.headers.get("content-length")).toBe("100");
    expect(await body(part)).toEqual(data.subarray(100, 200));
    const tail = await cache.serve(req(URL_A, { range: "bytes=-10" }), upstream);
    expect(await body(tail)).toEqual(data.subarray(990));
    const open = await cache.serve(req(URL_A, { range: "bytes=990-" }), upstream);
    expect(open.headers.get("content-range")).toBe("bytes 990-999/1000");
    const out = await cache.serve(req(URL_A, { range: "bytes=2000-" }), upstream);
    expect(out.status).toBe(416);
    expect(out.headers.get("content-range")).toBe("bytes */1000");
    // An If-Range that no longer matches: the whole file.
    const changed = await cache.serve(
      req(URL_A, { range: "bytes=0-9", "if-range": '"other"' }),
      upstream,
    );
    expect(changed.status).toBe(200);
  });

  it("a range of a file not stored goes out as it is; `bytes=0-` fetches the whole file once", async () => {
    const { cache } = await scoped();
    const data = bytes(1000, 4);
    const partial = counting((init) => {
      expect(init.headers.get("range")).toBe("bytes=500-");
      return new Response(data.subarray(500) as BodyInit, {
        status: 206,
        headers: { "content-range": "bytes 500-999/1000", "cache-control": "private, immutable" },
      });
    });
    const res = await cache.serve(req(URL_A, { range: "bytes=500-" }), partial.upstream);
    expect(res.status).toBe(206);
    await body(res);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(await cache.has(URL_A)).toBe(false);
    const whole = counting((init) => {
      expect(init.headers.get("range")).toBeNull();
      return media(data);
    });
    const video = await cache.serve(req(URL_A, { range: "bytes=0-" }), whole.upstream);
    expect(video.status).toBe(206);
    expect(video.headers.get("content-range")).toBe("bytes 0-999/1000");
    expect(await body(video)).toEqual(data);
    await stored(cache, URL_A);
    expect(whole.calls).toHaveLength(1);
  });

  it("parses byte ranges", () => {
    expect(parseByteRange("bytes=0-0", 10)).toEqual({ start: 0, end: 0 });
    expect(parseByteRange("bytes=5-", 10)).toEqual({ start: 5, end: 9 });
    expect(parseByteRange("bytes=-3", 10)).toEqual({ start: 7, end: 9 });
    expect(parseByteRange("bytes=8-100", 10)).toEqual({ start: 8, end: 9 });
    expect(parseByteRange("bytes=10-", 10)).toBe("unsatisfiable");
    expect(parseByteRange("bytes=0-1,4-5", 10)).toBeNull();
    expect(parseByteRange("items=0-1", 10)).toBeNull();
    expect(parseByteRange(null, 10)).toBeNull();
  });
});

describe("media cache through the protocol handler", () => {
  it("media go past Chromium's HTTP cache with the session; a signed-out app gets 401", async () => {
    const { cache } = await scoped();
    const seen: { url: string; init: RequestInit }[] = [];
    const doFetch = async (url: string, init: RequestInit) => {
      seen.push({ url, init });
      return media(bytes(32));
    };
    const cloud = { url: CLOUD, token: () => SESSION, note: () => {}, media: () => cache };
    const res = await forwardToCloud(
      new Request(URL_A, { headers: { origin: "studio://app", cookie: "a=b" } }),
      cloud,
      doFetch,
    );
    expect(res.status).toBe(200);
    await body(res);
    expect(seen[0]?.url).toBe(`${CLOUD}/api/assets/a/content`);
    expect(seen[0]?.init.cache).toBe("no-store");
    const headers = new Headers(seen[0]?.init.headers);
    expect(headers.get("authorization")).toBe(`Bearer ${SESSION}`);
    expect(headers.get("origin")).toBeNull();
    expect(headers.get("cookie")).toBeNull();
    await stored(cache, URL_A);
    const hit = await forwardToCloud(new Request(URL_A), cloud, doFetch);
    expect(hit.headers.get("x-studio-cache")).toBe("hit");
    expect(seen).toHaveLength(1);
    const signedOut = await forwardToCloud(
      new Request(URL_A),
      { ...cloud, token: () => null },
      doFetch,
    );
    expect(signedOut.status).toBe(401);
    // Other requests go as before (Chromium's cache rules).
    await forwardToCloud(new Request("studio://app/api/brands"), cloud, doFetch);
    expect(seen.at(-1)?.init.cache).toBeUndefined();
  });
});

/** A zip of stored (or deflated) entries, as Wecra's writer makes them. */
function zip(entries: { name: string; data: Uint8Array; deflate?: boolean }[]): Uint8Array {
  const parts: Uint8Array[] = [];
  const central: Uint8Array[] = [];
  let offset = 0;
  for (const e of entries) {
    const name = new TextEncoder().encode(e.name);
    const data = e.deflate ? new Uint8Array(deflateRawSync(e.data)) : e.data;
    const local = new Uint8Array(30 + name.length);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(8, e.deflate ? 8 : 0, true);
    lv.setUint32(18, data.length, true);
    lv.setUint32(22, e.data.length, true);
    lv.setUint16(26, name.length, true);
    local.set(name, 30);
    const c = new Uint8Array(46 + name.length);
    const cv = new DataView(c.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(10, e.deflate ? 8 : 0, true);
    cv.setUint32(20, data.length, true);
    cv.setUint32(24, e.data.length, true);
    cv.setUint16(28, name.length, true);
    cv.setUint32(42, offset, true);
    c.set(name, 46);
    parts.push(local, data);
    central.push(c);
    offset += local.length + data.length;
  }
  const size = central.reduce((n, c) => n + c.length, 0);
  const end = new Uint8Array(22);
  const ev = new DataView(end.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, entries.length, true);
  ev.setUint16(10, entries.length, true);
  ev.setUint32(12, size, true);
  ev.setUint32(16, offset, true);
  const all = [...parts, ...central, end];
  const out = new Uint8Array(all.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of all) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

const metaJson = (assets: Record<string, string>) =>
  new TextEncoder().encode(
    JSON.stringify({
      format: 2,
      kind: "wecra",
      images: Object.keys(assets),
      assets: Object.fromEntries(
        Object.entries(assets).map(([sha1, assetId]) => [
          sha1,
          { assetId, sha256: "0".repeat(64), mimeType: "image/png", bytes: 10 },
        ]),
      ),
    }),
  );

describe("prefetch of the post shown", () => {
  it("reads a Wecra bundle's pictures (stored or deflated meta.json)", () => {
    const stored = zip([
      { name: "meta.json", data: metaJson({ ["a".repeat(40)]: "g1", ["b".repeat(40)]: "g2" }) },
      { name: "document.kiwi", data: bytes(20) },
    ]);
    expect(bundlePictureAssets(stored)).toEqual(["g1", "g2"]);
    const deflated = zip([
      { name: "document.kiwi", data: bytes(20) },
      { name: "meta.json", data: metaJson({ ["c".repeat(40)]: "g3" }), deflate: true },
    ]);
    expect(zipEntry(deflated, "document.kiwi")).toEqual(bytes(20));
    expect(bundlePictureAssets(deflated)).toEqual(["g3"]);
    expect(bundlePictureAssets(bytes(100))).toEqual([]);
  });

  it("fetches the document, then its pictures, a few at a time; skips what is stored", async () => {
    const { cache } = await scoped();
    const bundle = zip([
      { name: "meta.json", data: metaJson({ ["a".repeat(40)]: "g1", ["b".repeat(40)]: "g2" }) },
    ]);
    const asked: string[] = [];
    let open = 0;
    let most = 0;
    const prefetcher = new MediaPrefetcher(
      {
        cache: () => cache,
        upstream: (url) => async () => {
          asked.push(new URL(url).pathname);
          open++;
          most = Math.max(most, open);
          await new Promise((resolve) => setTimeout(resolve, 5));
          open--;
          return media(url.includes("/doc/") ? bundle : bytes(50));
        },
        read: (url) => cache.read(url),
        concurrency: 2,
      },
      "studio://app",
    );
    const result = await prefetcher.run({ documentAssetId: "doc", assetIds: ["g2", "x1"] });
    expect(result).toEqual({ stored: 4, failed: 0, cancelled: false });
    expect(asked[0]).toBe("/api/assets/doc/content");
    expect(asked.slice(1).sort()).toEqual([
      "/api/assets/g1/content",
      "/api/assets/g2/content",
      "/api/assets/x1/content",
    ]);
    expect(most).toBeLessThanOrEqual(2);
    // A second look at the same post: nothing goes out.
    await prefetcher.run({ documentAssetId: "doc" });
    expect(asked).toHaveLength(4);
  });

  it("a cancelled prefetch stops its download (nothing kept) unless a page request waits", async () => {
    const { cache } = await scoped();
    const signals: AbortSignal[] = [];
    const slow: Upstream = async ({ signal }) => {
      signals.push(signal);
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(bytes(10));
          signal.addEventListener("abort", () => controller.error(new Error("iptal")));
        },
      });
      return new Response(stream, {
        headers: { "content-length": "20", "cache-control": "private, immutable" },
      });
    };
    const controller = new AbortController();
    const prefetch = cache.prefetch(URL_A, slow, controller.signal);
    await new Promise((resolve) => setTimeout(resolve, 10));
    controller.abort();
    expect(await prefetch).toBe(false);
    expect(signals[0]?.aborted).toBe(true);
    expect(await cache.has(URL_A)).toBe(false);

    // The editor asks for the file while it is prefetched: the cancel no longer stops it.
    let finish: () => void = () => {};
    const gated: Upstream = async ({ signal }) => {
      signals.push(signal);
      const stream = new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(bytes(10, 1));
          finish = () => {
            c.enqueue(bytes(10, 1));
            c.close();
          };
        },
      });
      return new Response(stream, {
        headers: { "content-length": "20", "cache-control": "private, immutable" },
      });
    };
    const second = new AbortController();
    const prefetching = cache.prefetch(URL_B, gated, second.signal);
    await new Promise((resolve) => setTimeout(resolve, 10));
    const page = cache.serve(req(URL_B), gated);
    await new Promise((resolve) => setTimeout(resolve, 10));
    second.abort();
    finish();
    const res = await page;
    expect((await body(res)).byteLength).toBe(20);
    expect(await prefetching).toBe(true);
    expect(signals[1]?.aborted).toBe(false);
  });

  it("checks the page's request", () => {
    expect(prefetchRequestArg(null)).toBeNull();
    expect(prefetchRequestArg({})).toBeNull();
    expect(
      prefetchRequestArg({ key: "v1", documentAssetId: "d", assetIds: ["a", 3, "b"] }),
    ).toEqual({ key: "v1", documentAssetId: "d", assetIds: ["a", "b"] });
  });

  it("a cancel names its post: another post's prefetch running is left", async () => {
    const { cache } = await scoped();
    const aborted: boolean[] = [];
    const prefetcher = new MediaPrefetcher(
      {
        cache: () => cache,
        upstream:
          () =>
          async ({ signal }) => {
            await new Promise((resolve) => setTimeout(resolve, 30));
            aborted.push(signal.aborted);
            return media(bytes(10));
          },
        read: (url) => cache.read(url),
      },
      "studio://app",
    );
    const running = prefetcher.run({ key: "v2", assetIds: ["p1"] });
    prefetcher.cancel("v1");
    expect(await running).toMatchObject({ stored: 1, cancelled: false });
    const next = prefetcher.run({ key: "v3", assetIds: ["p2"] });
    prefetcher.cancel("v3");
    expect(await next).toMatchObject({ cancelled: true });
  });
});
