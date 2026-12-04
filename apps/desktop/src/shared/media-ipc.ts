// Cloud mode's media cache from the page (main/cloud/media-cache.ts): the post the user is looking
// at is fetched into it in the background — its Wecra document and the pictures the document
// refers to — so "Düzenle" opens it without waiting for the network. One post at a time: a new
// request replaces the previous one (cancelled), and leaving the post cancels it. Local mode (no
// cloud) and the web app have no such cache: `prefetch` answers null.

export const MEDIA_IPC = {
  prefetch: "media:prefetch",
  cancel: "media:prefetch-cancel",
} as const;

/** What to fetch ahead (asset ids of the post shown). */
export interface MediaPrefetchRequest {
  /** Whose files these are (the version's id): a cancel naming another key leaves them. */
  key?: string | null;
  /** The version's Wecra document (`.wecra`): fetched first, then the pictures it refers to. */
  documentAssetId?: string | null;
  /** Other pictures (an HTML version's `/media/` images). */
  assetIds?: string[];
}

export interface MediaPrefetchResult {
  /** Files stored now or already there. */
  stored: number;
  /** Files that could not be fetched (or the prefetch was cancelled before them). */
  failed: number;
  cancelled: boolean;
}

/** `window.studio.media` (absent outside Electron and in an older app). */
export interface MediaBridge {
  prefetch(request: MediaPrefetchRequest): Promise<MediaPrefetchResult | null>;
  /** Stops the prefetch running (`key`: only when it is that key's). */
  cancelPrefetch(key?: string): Promise<void>;
}

/** At most this many files of one post are fetched ahead (a carousel's pictures). */
export const MEDIA_PREFETCH_LIMIT = 24;
