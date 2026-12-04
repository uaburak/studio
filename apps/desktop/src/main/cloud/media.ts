// Cloud mode's media on this Mac (app.ts wires it): the signed-in account's media cache
// (media-cache.ts) — the protocol handler answers from it — and the prefetch of the post the user
// is looking at (media-prefetch.ts). The cache belongs to the account: it is pointed at the
// account read at start-up and after every sign-in (another account's files are removed, and
// Chromium's HTTP cache emptied, which kept media before this cache existed), and emptied when
// the session ends.
import type { MediaPrefetchRequest, MediaPrefetchResult } from "../../shared/media-ipc.ts";
import { cloudUpstream, type ProtocolCloud } from "../protocol.ts";
import { MediaCache, mediaCacheScope } from "./media-cache.ts";
import { MediaPrefetcher } from "./media-prefetch.ts";

export interface CloudMediaDeps {
  /** `<userData>/media-cache`. */
  root: string;
  /** The page's origin (`studio://app`). */
  origin: string;
  cloud: Pick<ProtocolCloud, "url" | "token" | "note">;
  /** The signed-in account (null: none stored). */
  account: () => { userId: string | null; email: string } | null;
  fetch: (url: string, init: RequestInit) => Promise<Response>;
  /** Empties Chromium's HTTP cache (session.defaultSession.clearCache). */
  clearHttpCache: () => Promise<void>;
  maxBytes?: number;
  log?: (message: string) => void;
}

export class CloudMedia {
  readonly cache: MediaCache;
  private readonly prefetcher: MediaPrefetcher;

  constructor(private readonly deps: CloudMediaDeps) {
    this.cache = new MediaCache({
      root: deps.root,
      ...(deps.maxBytes !== undefined ? { maxBytes: deps.maxBytes } : {}),
      ...(deps.log ? { log: deps.log } : {}),
    });
    this.prefetcher = new MediaPrefetcher(
      {
        cache: () => this.cache,
        upstream: (url) => cloudUpstream(url, deps.cloud, deps.fetch, "low"),
        read: (url) => this.cache.read(url),
      },
      deps.origin,
    );
  }

  /** The account's folder name (null: no session, nothing kept). */
  private scope(): string | null {
    const account = this.deps.account();
    if (!this.deps.cloud.token() || !account) return null;
    const who = account.userId || account.email;
    return who ? mediaCacheScope(this.deps.cloud.url, who) : null;
  }

  /** After start-up and every sign-in: the cache follows the account now signed in. */
  async signedIn(): Promise<void> {
    const scope = this.scope();
    this.prefetcher.cancel();
    const removed = await this.cache.setScope(scope);
    // Another account's media were here: nothing of it stays in Chromium's cache either.
    if (removed) await this.deps.clearHttpCache().catch(() => {});
  }

  /** The session ended: no account's media stay on this Mac. */
  async signedOut(): Promise<void> {
    this.prefetcher.cancel();
    await this.cache.setScope(null);
    await this.cache.clear();
    await this.deps.clearHttpCache().catch(() => {});
  }

  prefetch(request: MediaPrefetchRequest): Promise<MediaPrefetchResult | null> {
    return this.prefetcher.run(request);
  }

  /** Stops the prefetch running (`key`: only when it is that key's). */
  cancelPrefetch(key?: string | null): void {
    this.prefetcher.cancel(key);
  }
}

/** The page's prefetch request, checked (null: not one). */
export function prefetchRequestArg(raw: unknown): MediaPrefetchRequest | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as { key?: unknown; documentAssetId?: unknown; assetIds?: unknown };
  const key = typeof r.key === "string" ? r.key.slice(0, 128) : null;
  const doc = typeof r.documentAssetId === "string" ? r.documentAssetId.slice(0, 128) : null;
  const ids = Array.isArray(r.assetIds)
    ? r.assetIds
        .filter((id): id is string => typeof id === "string")
        .slice(0, 64)
        .map((id) => id.slice(0, 128))
    : [];
  if (!doc && ids.length === 0) return null;
  return { key, documentAssetId: doc, assetIds: ids };
}
