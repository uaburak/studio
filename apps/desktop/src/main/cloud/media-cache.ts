// Cloud mode's media on this Mac's disk (main process only). The cloud API serves a brand's files
// as immutable (`/api/assets/{id}/content` and `/thumbnail`: one object per asset id, never
// changed — `cache-control: private, max-age=…, immutable`), so a picture, a canvas document or a
// video read once is read from here afterwards: the post editor, the Medya screen and the post
// tiles open without the network.
//
//   - Only the page's own requests through the protocol handler (the signed-in session's bearer,
//     protocol.ts), GET, on the paths above; only answers `200` that say `immutable`.
//   - One folder per account (`<root>/<scope>`: the cloud's address and the user): another
//     account's folder is removed when the scope changes, everything when the session ends —
//     another account never sees these files.
//   - Atomic: a body is written to `tmp/` and renamed into place, then its sidecar (`.json`); an
//     entry counts only with both, of the same size. A download cut short leaves nothing.
//   - Bounded (2 GB by default): the least recently used entries go first.
//   - `Range` (video): answered from a stored file (206 / 416); a range asked for before the file
//     is here goes to the network as it is, except `bytes=0-`, which fetches the whole file once.
//   - One download per file: a request for a file on its way waits for it (prefetches too).
import { createHash, randomUUID } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import {
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  unlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { Readable } from "node:stream";

export const DEFAULT_MEDIA_CACHE_BYTES = 2 * 1024 * 1024 * 1024;

/** Response headers kept with a file (and given back with it). */
const KEPT_HEADERS = [
  "content-type",
  "etag",
  "cache-control",
  "content-disposition",
  "content-security-policy",
  "x-content-type-options",
  "last-modified",
] as const;

/** A path whose answer never changes: an asset's file or one of its thumbnails. */
const MEDIA_PATH = /^\/api\/assets\/[^/]+\/(?:content|thumbnail)$/;

/** Whether `url` (a page's `/api/…` request) is one the cache keeps. */
export function isCacheableMediaUrl(url: string): boolean {
  try {
    return MEDIA_PATH.test(new URL(url).pathname);
  } catch {
    return false;
  }
}

/** The file of a request: its path and query (a thumbnail's width), hashed. */
export function mediaCacheKey(url: string): string {
  const u = new URL(url);
  const params = [...u.searchParams.entries()].sort(([a], [b]) => a.localeCompare(b));
  const query = params.map(([k, v]) => `${k}=${v}`).join("&");
  return createHash("sha256").update(`${u.pathname}?${query}`).digest("hex");
}

/** An account's folder name: the cloud's address and the user (or e-mail), hashed. */
export function mediaCacheScope(cloudUrl: string, account: string): string {
  return createHash("sha256").update(`${cloudUrl}\n${account}`).digest("hex").slice(0, 24);
}

/** A stored answer's description (`<key>.json`). */
interface Meta {
  url: string;
  size: number;
  headers: Record<string, string>;
  storedAt: number;
}

interface Entry {
  key: string;
  size: number;
  used: number;
  meta: Meta;
}

/** A download on its way into the cache. */
interface Fill {
  done: Promise<boolean>;
  /** Requests waiting for it (or reading it): it is never cancelled while there are any. */
  clients: number;
  controller: AbortController;
}

export interface MediaCacheOptions {
  /** `<userData>/media-cache`. */
  root: string;
  maxBytes?: number;
  now?: () => number;
  log?: (message: string) => void;
  /** A leftover file younger than this is a write going on, not a crash's (default 60 s). */
  graceMs?: number;
}

/** What `serve` needs of a request (a `Request` has it). */
export interface MediaRequest {
  url: string;
  method: string;
  headers: Headers;
}

/** The network, for `serve` and `prefetch`: the request without its conditions, authorized. */
export type Upstream = (init: { headers: Headers; signal: AbortSignal }) => Promise<Response>;

/** `bytes=a-b` of a file of `size` bytes: the inclusive range, "unsatisfiable", or null (none / several). */
export function parseByteRange(
  header: string | null,
  size: number,
): { start: number; end: number } | "unsatisfiable" | null {
  if (!header) return null;
  const m = /^\s*bytes\s*=\s*(\d*)\s*-\s*(\d*)\s*$/i.exec(header);
  if (!m) return null;
  const [, from = "", to = ""] = m;
  if (from === "" && to === "") return null;
  let start: number;
  let end: number;
  if (from === "") {
    const suffix = Number(to);
    if (suffix === 0) return "unsatisfiable";
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number(from);
    end = to === "" ? size - 1 : Math.min(Number(to), size - 1);
    if (to !== "" && Number(to) < start) return null;
  }
  if (start >= size || size === 0) return "unsatisfiable";
  return { start, end };
}

const isImmutable = (cacheControl: string | null) =>
  !!cacheControl &&
  /(?:^|,)\s*immutable\s*(?:,|$)/i.test(cacheControl) &&
  !/(?:^|,)\s*no-store\s*(?:,|$)/i.test(cacheControl);

export class MediaCache {
  readonly root: string;
  readonly maxBytes: number;
  private readonly now: () => number;
  private readonly log: (message: string) => void;
  private readonly graceMs: number;
  private scope: string | null = null;
  /**
   * The scope's entries, read from disk in the background on first use (until then a file is
   * looked up by its own sidecar: a large cache never holds the first request back).
   */
  private index: Map<string, Entry> | null = null;
  private loading: Promise<Map<string, Entry>> | null = null;
  /** Entries stored while the index was being read (merged into it). */
  private readonly late = new Map<string, Entry>();
  /** The scope's folders exist. */
  private prepared: Promise<void> | null = null;
  private total = 0;
  private readonly fills = new Map<string, Fill>();
  /** Bumped by every scope change: work of an earlier scope is dropped. */
  private generation = 0;
  private evicting: Promise<void> | null = null;

  constructor(options: MediaCacheOptions) {
    this.root = options.root;
    this.maxBytes = options.maxBytes ?? DEFAULT_MEDIA_CACHE_BYTES;
    this.now = options.now ?? Date.now;
    this.log = options.log ?? (() => {});
    this.graceMs = options.graceMs ?? 60_000;
  }

  /** Forgets the scope's state (another scope, or none). */
  private reset(): void {
    this.generation++;
    for (const fill of this.fills.values()) fill.controller.abort();
    this.fills.clear();
    this.index = null;
    this.loading = null;
    this.late.clear();
    this.prepared = null;
    this.total = 0;
  }

  /** The scope's folders, made once; the index is then read in the background. */
  private prepare(): Promise<void> {
    if (!this.prepared) {
      const prepared = mkdir(join(this.dir(), "tmp"), { recursive: true }).then(() => {
        void this.entries().catch(() => {});
      });
      prepared.catch(() => {
        if (this.prepared === prepared) this.prepared = null;
      });
      this.prepared = prepared;
    }
    return this.prepared;
  }

  /** `key`'s entry: from the index once read, else from its sidecar on disk (null: none). */
  private async lookup(key: string): Promise<Entry | null> {
    if (this.index) return this.index.get(key) ?? null;
    const late = this.late.get(key);
    if (late) return late;
    const dir = this.dir();
    try {
      const meta = JSON.parse(await readFile(join(dir, `${key}.json`), "utf8")) as Meta;
      const body = await stat(join(dir, `${key}.bin`));
      if (body.size !== meta.size) return null;
      return { key, size: meta.size, used: this.now(), meta };
    } catch {
      return null;
    }
  }

  /** The account whose files are kept (null: none, nothing is kept or served). */
  get currentScope(): string | null {
    return this.scope;
  }

  /** The files kept, in bytes (after the first use). */
  get size(): number {
    return this.total;
  }

  private dir(scope = this.scope): string {
    return join(this.root, scope ?? "_");
  }

  /**
   * The account this cache is for: its folder is used, every other account's is removed (an
   * account change never shows the previous account's files). null: none (signed out). Resolves
   * true when another account's files were removed.
   */
  async setScope(scope: string | null): Promise<boolean> {
    if (scope !== this.scope) {
      this.scope = scope;
      this.reset();
    }
    return this.removeOtherScopes(scope);
  }

  /** Everything removed (the session ended): no account's files stay on this Mac. */
  async clear(): Promise<void> {
    this.reset();
    await rm(this.root, { recursive: true, force: true }).catch(() => {});
  }

  /** Removes every other account's folder; true when there was one. */
  private async removeOtherScopes(keep: string | null): Promise<boolean> {
    let names: string[] = [];
    try {
      names = await readdir(this.root);
    } catch {
      return false;
    }
    const others = names.filter((name) => name !== keep);
    await Promise.all(
      others.map((name) =>
        rm(join(this.root, name), { recursive: true, force: true }).catch(() => {}),
      ),
    );
    return others.length > 0;
  }

  /** Whether a file was last written longer ago than the grace (not a write in progress). */
  private async old(path: string): Promise<boolean> {
    const s = await stat(path).catch(() => null);
    return s !== null && (this.graceMs <= 0 || Date.now() - s.mtimeMs >= this.graceMs);
  }

  /**
   * The scope's entries: the sidecars on disk whose files are there. Leftovers of writes that
   * never finished (a crash) are removed — never a write going on now (the grace period).
   */
  private entries(): Promise<Map<string, Entry>> {
    if (this.index) return Promise.resolve(this.index);
    if (this.loading) return this.loading;
    const generation = this.generation;
    const dir = this.dir();
    this.loading = (async () => {
      const index = new Map<string, Entry>();
      let total = 0;
      const tmp = join(dir, "tmp");
      await mkdir(tmp, { recursive: true });
      for (const name of await readdir(tmp).catch(() => [] as string[]))
        if (await this.old(join(tmp, name))) await unlink(join(tmp, name)).catch(() => {});
      const names = await readdir(dir).catch(() => [] as string[]);
      const bodies = new Set(names.filter((n) => n.endsWith(".bin")).map((n) => n.slice(0, -4)));
      for (const name of names) {
        if (!name.endsWith(".json")) continue;
        const key = name.slice(0, -5);
        bodies.delete(key);
        try {
          const meta = JSON.parse(await readFile(join(dir, name), "utf8")) as Meta;
          const body = await stat(join(dir, `${key}.bin`));
          if (body.size !== meta.size) throw new Error("torn");
          const used = (await stat(join(dir, name))).mtimeMs;
          index.set(key, { key, size: meta.size, used, meta });
          total += meta.size;
        } catch {
          if (!(await this.old(join(dir, name)))) continue;
          await unlink(join(dir, name)).catch(() => {});
          await unlink(join(dir, `${key}.bin`)).catch(() => {});
        }
      }
      // Bodies without a sidecar: a write that never finished.
      for (const key of bodies)
        if (await this.old(join(dir, `${key}.bin`)))
          await unlink(join(dir, `${key}.bin`)).catch(() => {});
      if (generation === this.generation) {
        for (const [key, entry] of this.late) {
          const previous = index.get(key);
          if (previous) total -= previous.size;
          index.set(key, entry);
          total += entry.size;
        }
        this.late.clear();
        this.index = index;
        this.total = total;
        this.scheduleEviction();
      }
      return index;
    })();
    this.loading.catch(() => {
      this.loading = null;
    });
    return this.loading;
  }

  /** Whether the file of `url` is stored (prefetch skips it). */
  async has(url: string): Promise<boolean> {
    if (!this.scope) return false;
    await this.prepare().catch(() => {});
    return (await this.lookup(mediaCacheKey(url))) !== null;
  }

  /** A stored file's bytes (null: not stored). */
  async read(url: string): Promise<Uint8Array | null> {
    if (!this.scope) return null;
    const entry = await this.lookup(mediaCacheKey(url));
    if (!entry) return null;
    try {
      const bytes = await readFile(join(this.dir(), `${entry.key}.bin`));
      if (bytes.byteLength !== entry.size) throw new Error("changed");
      this.touch(entry);
      return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    } catch {
      this.drop(entry.key);
      return null;
    }
  }

  /** Whether `request` is one this cache answers (GET of an immutable media path, a scope set). */
  handles(request: MediaRequest): boolean {
    return this.scope !== null && request.method === "GET" && isCacheableMediaUrl(request.url);
  }

  /**
   * The answer to `request`: from disk, or from `upstream` (stored on the way when it is a `200`
   * that says `immutable`). `handles(request)` must be true.
   */
  async serve(request: MediaRequest, upstream: Upstream): Promise<Response> {
    const key = mediaCacheKey(request.url);
    const usable = await this.prepare().then(
      () => true,
      () => false,
    );
    if (!usable) {
      // The disk can't be used: the network answers, nothing is kept.
      return upstream({
        headers: forwardHeaders(request.headers, true),
        signal: neverAborted,
      });
    }
    const hit = await this.lookup(key);
    if (hit) {
      const answer = await this.answer(hit, request.headers);
      if (answer) return answer;
    }
    const range = request.headers.get("range");
    const fromStart = range !== null && /^\s*bytes\s*=\s*0\s*-\s*$/i.test(range);
    const pending = this.fills.get(key);
    if (pending && (range === null || fromStart)) {
      pending.clients++;
      const stored = await pending.done.finally(() => {
        pending.clients--;
      });
      const entry = stored ? await this.lookup(key) : null;
      if (entry) {
        const answer = await this.answer(entry, request.headers);
        if (answer) return answer;
      }
    }
    if (range !== null && !fromStart) {
      // Part of a file not stored yet: the network answers it as it is.
      return upstream({ headers: forwardHeaders(request.headers, true), signal: neverAborted });
    }
    return this.download(key, request.url, upstream, { client: true, range: fromStart });
  }

  /**
   * Stores `url`'s file (a prefetch): skipped when it is stored or on its way. `signal`: the
   * prefetch is not wanted any more — the download stops unless a page request waits for it.
   * Resolves with whether the file is stored.
   */
  async prefetch(url: string, upstream: Upstream, signal?: AbortSignal): Promise<boolean> {
    if (!this.scope || !isCacheableMediaUrl(url) || signal?.aborted) return false;
    const key = mediaCacheKey(url);
    if (
      !(await this.prepare().then(
        () => true,
        () => false,
      ))
    )
      return false;
    if (await this.lookup(key)) return true;
    const pending = this.fills.get(key);
    if (pending) return pending.done;
    const generation = this.generation;
    const downloading = this.download(key, url, upstream, { client: false, signal });
    // (download registers its fill before it waits for anything.)
    const fill = this.fills.get(key);
    const response = await downloading;
    // The body is the disk's: nothing reads this branch.
    await response.body?.cancel().catch(() => {});
    const stored = fill ? await fill.done : false;
    return stored && generation === this.generation;
  }

  /** The answer from a stored entry (null: its file is gone; the entry is dropped). */
  private async answer(entry: Entry, headers: Headers): Promise<Response | null> {
    const dir = this.dir();
    const file = join(dir, `${entry.key}.bin`);
    try {
      const s = await stat(file);
      if (s.size !== entry.size) throw new Error("changed");
    } catch {
      this.drop(entry.key);
      return null;
    }
    this.touch(entry);
    const out = new Headers(entry.meta.headers);
    out.set("accept-ranges", "bytes");
    out.set("x-studio-cache", "hit");
    const etag = entry.meta.headers.etag ?? null;
    const ifNoneMatch = headers.get("if-none-match");
    if (etag && ifNoneMatch && (ifNoneMatch.trim() === "*" || ifNoneMatch.includes(etag))) {
      return new Response(null, { status: 304, headers: out });
    }
    let range = parseByteRange(headers.get("range"), entry.size);
    const ifRange = headers.get("if-range");
    if (range && ifRange && ifRange !== etag) range = null;
    if (range === "unsatisfiable") {
      return new Response(null, {
        status: 416,
        headers: { "content-range": `bytes */${entry.size}`, "x-studio-cache": "hit" },
      });
    }
    if (range) {
      out.set("content-range", `bytes ${range.start}-${range.end}/${entry.size}`);
      out.set("content-length", String(range.end - range.start + 1));
      return new Response(bodyOf(file, range.start, range.end), { status: 206, headers: out });
    }
    out.set("content-length", String(entry.size));
    return new Response(entry.size === 0 ? null : bodyOf(file), { status: 200, headers: out });
  }

  /** Last use, for the eviction order (on disk too, at most hourly: the next start reads it). */
  private touch(entry: Entry): void {
    const now = this.now();
    const stale = now - entry.used > 3_600_000;
    entry.used = now;
    if (stale) {
      const at = new Date(now);
      void utimes(join(this.dir(), `${entry.key}.json`), at, at).catch(() => {});
    }
  }

  private drop(key: string): void {
    const entry = this.index?.get(key);
    if (entry) {
      this.index?.delete(key);
      this.total -= entry.size;
    }
    this.late.delete(key);
    const dir = this.dir();
    void unlink(join(dir, `${key}.json`)).catch(() => {});
    void unlink(join(dir, `${key}.bin`)).catch(() => {});
  }

  /**
   * Fetches the whole file: the answer goes to the page as it arrives while a copy is written to
   * `tmp/`; a complete `200 … immutable` copy becomes the entry. `range`: the page asked for
   * `bytes=0-` (its answer is a 206 of the whole file).
   */
  private async download(
    key: string,
    url: string,
    upstream: Upstream,
    o: { client: boolean; range?: boolean; signal?: AbortSignal },
  ): Promise<Response> {
    const generation = this.generation;
    const dir = this.dir();
    const controller = new AbortController();
    let settle: (stored: boolean) => void = () => {};
    const fill: Fill = {
      done: new Promise<boolean>((resolve) => {
        settle = resolve;
      }),
      clients: o.client ? 1 : 0,
      controller,
    };
    this.fills.set(key, fill);
    const finish = (stored: boolean) => {
      if (this.fills.get(key) === fill) this.fills.delete(key);
      settle(stored);
    };
    if (o.signal) {
      const stop = () => {
        // A prefetch not wanted any more: stopped unless a page request waits for this file.
        if (fill.clients === 0) controller.abort();
      };
      if (o.signal.aborted) stop();
      else o.signal.addEventListener("abort", stop, { once: true });
    }
    let response: Response;
    try {
      response = await upstream({
        headers: new Headers({ accept: "*/*" }),
        signal: controller.signal,
      });
    } catch (error) {
      finish(false);
      throw error;
    }
    const length = Number(response.headers.get("content-length") ?? Number.NaN);
    const storable =
      response.status === 200 &&
      response.body !== null &&
      isImmutable(response.headers.get("cache-control")) &&
      generation === this.generation;
    if (!storable) {
      finish(false);
      return response;
    }
    const kept: Record<string, string> = {};
    for (const name of KEPT_HEADERS) {
      const value = response.headers.get(name);
      if (value !== null) kept[name] = value;
    }
    const [toPage, toDisk] = (response.body as ReadableStream<Uint8Array>).tee();
    const tmp = join(dir, "tmp", `${randomUUID()}.part`);
    void (async () => {
      let written = 0;
      let placed = false;
      try {
        await mkdir(join(dir, "tmp"), { recursive: true });
        written = await writeStream(toDisk, tmp);
        if (Number.isFinite(length) && written !== length) throw new Error("short");
        if (generation !== this.generation) throw new Error("scope changed");
        await rename(tmp, join(dir, `${key}.bin`));
        placed = true;
        const meta: Meta = {
          url: new URL(url).pathname,
          size: written,
          headers: kept,
          storedAt: this.now(),
        };
        const metaTmp = join(dir, "tmp", `${randomUUID()}.json`);
        await writeFile(metaTmp, JSON.stringify(meta));
        await rename(metaTmp, join(dir, `${key}.json`));
        if (generation !== this.generation) throw new Error("scope changed");
        const entry: Entry = { key, size: written, used: this.now(), meta };
        if (this.index) {
          const previous = this.index.get(key);
          if (previous) this.total -= previous.size;
          this.index.set(key, entry);
          this.total += written;
        } else {
          // The index is being read: it takes this one when it is.
          this.late.set(key, entry);
        }
        finish(true);
        this.scheduleEviction();
      } catch (error) {
        if (!toDisk.locked) await toDisk.cancel().catch(() => {});
        await unlink(tmp).catch(() => {});
        if (placed && generation === this.generation) {
          await unlink(join(dir, `${key}.bin`)).catch(() => {});
        }
        if ((error as Error).message !== "scope changed" && !controller.signal.aborted)
          this.log(
            `medya önbelleği: ${new URL(url).pathname} yazılamadı (${(error as Error).message})`,
          );
        finish(false);
      }
    })();
    const headers = new Headers(response.headers);
    headers.set("x-studio-cache", "miss");
    if (o.range && Number.isFinite(length)) {
      headers.set("content-range", `bytes 0-${Math.max(0, length - 1)}/${length}`);
      return new Response(toPage, { status: 206, headers });
    }
    return new Response(toPage, { status: response.status, headers });
  }

  private scheduleEviction(): void {
    if (this.total <= this.maxBytes || this.evicting) return;
    this.evicting = this.evict().finally(() => {
      this.evicting = null;
    });
  }

  /** Least recently used first, down to 90 % of the limit. */
  async evict(): Promise<void> {
    const index = await this.entries();
    if (this.total <= this.maxBytes) return;
    const target = Math.floor(this.maxBytes * 0.9);
    const order = [...index.values()].sort((a, b) => a.used - b.used);
    for (const entry of order) {
      if (this.total <= target) break;
      if (this.fills.has(entry.key)) continue;
      this.drop(entry.key);
    }
  }
}

const neverAborted = new AbortController().signal;

/** The page's headers for the network: without its conditions (`keepRange`: its Range stays). */
function forwardHeaders(headers: Headers, keepRange: boolean): Headers {
  const out = new Headers(headers);
  for (const name of ["if-none-match", "if-modified-since", "if-range"]) out.delete(name);
  if (!keepRange) out.delete("range");
  return out;
}

function bodyOf(file: string, start?: number, end?: number): ReadableStream<Uint8Array> {
  const stream = createReadStream(file, start === undefined ? {} : { start, end });
  return Readable.toWeb(stream) as unknown as ReadableStream<Uint8Array>;
}

/** Writes a stream to `file`; resolves with the bytes written. */
async function writeStream(stream: ReadableStream<Uint8Array>, file: string): Promise<number> {
  const out = createWriteStream(file, { flags: "wx" });
  let written = 0;
  const reader = stream.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      written += value.byteLength;
      if (!out.write(value)) await new Promise<void>((resolve) => out.once("drain", resolve));
    }
  } catch (error) {
    // Closed before its file is removed (an open still on its way would bring it back).
    if (!out.closed) {
      const closed = new Promise<void>((resolve) => out.once("close", () => resolve()));
      out.destroy();
      await closed;
    }
    // The rest is not wanted: the other branch is not held back by this one.
    await reader.cancel().catch(() => {});
    throw error;
  }
  await new Promise<void>((resolve, reject) => {
    out.once("error", reject);
    out.end(() => resolve());
  });
  return written;
}
