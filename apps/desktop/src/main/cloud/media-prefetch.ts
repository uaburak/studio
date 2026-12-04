// The post being looked at, fetched into the media cache ahead of "Düzenle" (shared/media-ipc.ts):
// its Wecra document first, then the pictures the document refers to (its `meta.json`: format 2
// keeps them as the brand's assets), a few at a time, at the network's lowest priority. One post
// at a time: a new request cancels the previous one; a download a page request waits for is never
// cut (media-cache.ts).
import { inflateRawSync } from "node:zlib";
import {
  MEDIA_PREFETCH_LIMIT,
  type MediaPrefetchRequest,
  type MediaPrefetchResult,
} from "../../shared/media-ipc.ts";
import type { MediaCache, Upstream } from "./media-cache.ts";

const ASSET_ID = /^[A-Za-z0-9_-]{1,128}$/;

/** One file of a zip by name (stored or deflated), or null. Reads the central directory. */
export function zipEntry(bytes: Uint8Array, name: string): Uint8Array | null {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let end = -1;
  for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 22 - 65_535); i--) {
    if (view.getUint32(i, true) === 0x06054b50) {
      end = i;
      break;
    }
  }
  if (end < 0) return null;
  const count = view.getUint16(end + 10, true);
  let at = view.getUint32(end + 16, true);
  const decoder = new TextDecoder();
  for (let n = 0; n < count && at + 46 <= bytes.length; n++) {
    if (view.getUint32(at, true) !== 0x02014b50) return null;
    const method = view.getUint16(at + 10, true);
    const compressed = view.getUint32(at + 20, true);
    const nameLength = view.getUint16(at + 28, true);
    const extraLength = view.getUint16(at + 30, true);
    const commentLength = view.getUint16(at + 32, true);
    const local = view.getUint32(at + 42, true);
    const entryName = decoder.decode(bytes.subarray(at + 46, at + 46 + nameLength));
    at += 46 + nameLength + extraLength + commentLength;
    if (entryName !== name) continue;
    if (local + 30 > bytes.length || view.getUint32(local, true) !== 0x04034b50) return null;
    const start = local + 30 + view.getUint16(local + 26, true) + view.getUint16(local + 28, true);
    const data = bytes.subarray(start, start + compressed);
    if (method === 0) return data;
    if (method === 8) return new Uint8Array(inflateRawSync(data));
    return null;
  }
  return null;
}

/** The asset ids of the pictures a Wecra bundle refers to (`meta.json` `assets`), in order. */
export function bundlePictureAssets(bundle: Uint8Array): string[] {
  try {
    const meta = zipEntry(bundle, "meta.json");
    if (!meta) return [];
    const parsed = JSON.parse(new TextDecoder().decode(meta)) as {
      kind?: unknown;
      assets?: Record<string, { assetId?: unknown }>;
    };
    if (parsed.kind !== "wecra" || !parsed.assets || typeof parsed.assets !== "object") return [];
    const ids = Object.values(parsed.assets)
      .map((ref) => ref?.assetId)
      .filter((id): id is string => typeof id === "string" && ASSET_ID.test(id));
    return [...new Set(ids)];
  } catch {
    return [];
  }
}

export interface MediaPrefetcherDeps {
  cache: () => MediaCache | null;
  /** The network for a page URL (`studio://app/api/…`), as the protocol handler would ask it. */
  upstream: (url: string) => Upstream | null;
  /** Reads a stored file (the bundle, to find its pictures). */
  read: (url: string) => Promise<Uint8Array | null>;
  concurrency?: number;
}

/** `studio://app/api/assets/<id>/content`. */
export const assetPageUrl = (origin: string, id: string) =>
  `${origin}/api/assets/${encodeURIComponent(id)}/content`;

export class MediaPrefetcher {
  private current: { controller: AbortController; key: string | null } | null = null;

  constructor(
    private readonly deps: MediaPrefetcherDeps,
    private readonly origin: string,
  ) {}

  /** Stops the prefetch running (`key`: only when it is that key's). */
  cancel(key?: string | null): void {
    if (!this.current) return;
    if (key !== undefined && key !== null && this.current.key !== key) return;
    this.current.controller.abort();
    this.current = null;
  }

  /** Fetches `request`'s files into the cache (the previous request is cancelled). */
  async run(request: MediaPrefetchRequest): Promise<MediaPrefetchResult | null> {
    const cache = this.deps.cache();
    if (!cache?.currentScope) return null;
    this.cancel();
    const controller = new AbortController();
    const current = { controller, key: request.key ?? null };
    this.current = current;
    const { signal } = controller;
    const result: MediaPrefetchResult = { stored: 0, failed: 0, cancelled: false };
    const one = async (id: string): Promise<boolean> => {
      if (signal.aborted) return false;
      const url = assetPageUrl(this.origin, id);
      const upstream = this.deps.upstream(url);
      if (!upstream) return false;
      try {
        const stored = await cache.prefetch(url, upstream, signal);
        if (stored) result.stored++;
        else result.failed++;
        return stored;
      } catch {
        result.failed++;
        return false;
      }
    };
    const ids: string[] = [];
    const doc = request.documentAssetId;
    if (doc && ASSET_ID.test(doc)) {
      if (await one(doc)) {
        const bytes = await this.deps.read(assetPageUrl(this.origin, doc)).catch(() => null);
        if (bytes) ids.push(...bundlePictureAssets(bytes));
      }
    }
    for (const id of request.assetIds ?? []) if (ASSET_ID.test(id)) ids.push(id);
    const queue = [...new Set(ids)].slice(0, MEDIA_PREFETCH_LIMIT);
    const workers = Array.from(
      { length: Math.min(this.deps.concurrency ?? 3, queue.length) },
      async () => {
        for (let id = queue.shift(); id !== undefined && !signal.aborted; id = queue.shift())
          await one(id);
      },
    );
    await Promise.all(workers);
    result.cancelled = signal.aborted;
    if (this.current === current) this.current = null;
    return result;
  }
}
