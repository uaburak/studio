/**
 * An Instagram account's past posts (Faz I1, `instagram.import_history`): every media of the
 * account, page by page, with what is needed to bring it into Studio.
 *
 *   GET /{ig-user-id}/media?fields=id,caption,media_type,media_product_type,media_url,
 *       thumbnail_url,permalink,timestamp,children{id,media_type,media_url,thumbnail_url}&limit=50
 *
 * Needs `instagram_basic` (Studio asks for it at login). Newest first, as Meta lists them. Stories
 * are not in `/media` (only the live ones are, under `/stories`); `media_url` is missing for media
 * Meta withholds (e.g. a Reel with copyrighted music) — the caller reports those as skipped.
 *
 * Errors are the Graph client's (`GraphError` with its category): the client retries transient
 * errors and short rate-limit waits itself and throws longer waits with `retryAfterMs`, so the
 * caller decides whether to wait or stop. A page that fails can be asked for again with the same
 * cursor (`after`): reading is idempotent.
 */

import type { GraphClient } from "../graph/client.ts";
import { parseMetaTime } from "../machine.ts";

export const INSTAGRAM_HISTORY_FIELDS =
  "id,caption,media_type,media_product_type,media_url,thumbnail_url,permalink,timestamp," +
  "children{id,media_type,media_url,thumbnail_url}";

export interface InstagramHistoryChild {
  id: string;
  /** IMAGE or VIDEO. */
  mediaType: string;
  mediaUrl: string | null;
  thumbnailUrl: string | null;
}

export interface InstagramHistoryMedia {
  id: string;
  caption: string;
  /** IMAGE, VIDEO or CAROUSEL_ALBUM. */
  mediaType: string;
  /** FEED, REELS, STORY, AD … (null on very old media). */
  productType: string | null;
  mediaUrl: string | null;
  /** A video's cover. */
  thumbnailUrl: string | null;
  permalink: string | null;
  /** ISO time it was posted (null when Meta did not say). */
  timestamp: string | null;
  /** A carousel's items in order (empty for others). */
  children: InstagramHistoryChild[];
}

export interface InstagramHistoryPage {
  media: InstagramHistoryMedia[];
  /** Cursor of the next page (null: this was the last one). */
  after: string | null;
}

interface RawChild {
  id?: string;
  media_type?: string;
  media_url?: string;
  thumbnail_url?: string;
}

interface RawMedia extends RawChild {
  caption?: string;
  media_product_type?: string;
  permalink?: string;
  timestamp?: string;
  children?: { data?: RawChild[] };
}

interface RawPage {
  data?: RawMedia[];
  paging?: { next?: string; cursors?: { after?: string } };
}

const str = (v: unknown): string | null => (typeof v === "string" && v.length > 0 ? v : null);

function toMedia(row: RawMedia): InstagramHistoryMedia | null {
  const id = str(row.id);
  if (!id) return null;
  const t = parseMetaTime(row.timestamp);
  return {
    id,
    caption: typeof row.caption === "string" ? row.caption : "",
    mediaType: str(row.media_type)?.toUpperCase() ?? "IMAGE",
    productType: str(row.media_product_type)?.toUpperCase() ?? null,
    mediaUrl: str(row.media_url),
    thumbnailUrl: str(row.thumbnail_url),
    permalink: str(row.permalink),
    timestamp: t === null ? null : new Date(t).toISOString(),
    children: (row.children?.data ?? [])
      .map((c) => {
        const childId = str(c.id);
        if (!childId) return null;
        return {
          id: childId,
          mediaType: str(c.media_type)?.toUpperCase() ?? "IMAGE",
          mediaUrl: str(c.media_url),
          thumbnailUrl: str(c.thumbnail_url),
        };
      })
      .filter((c): c is InstagramHistoryChild => c !== null),
  };
}

/**
 * One media read again (fresh `media_url`s: Meta's CDN links are signed and expire). Null when
 * the media no longer answers.
 */
export async function readInstagramHistoryMedia(
  graph: GraphClient,
  mediaId: string,
  token: string,
): Promise<InstagramHistoryMedia | null> {
  const res = await graph.get<RawMedia>(`/${mediaId}`, { fields: INSTAGRAM_HISTORY_FIELDS }, token);
  return res ? toMedia(res) : null;
}

/** One page of the account's media (newest first), from `after` (null: the first page). */
export async function readInstagramHistoryPage(
  graph: GraphClient,
  igUserId: string,
  token: string,
  opts: { after?: string | null; limit?: number } = {},
): Promise<InstagramHistoryPage> {
  const res = await graph.get<RawPage>(
    `/${igUserId}/media`,
    {
      fields: INSTAGRAM_HISTORY_FIELDS,
      limit: Math.max(1, Math.min(opts.limit ?? 50, 100)),
      ...(opts.after ? { after: opts.after } : {}),
    },
    token,
  );
  const media = (res?.data ?? []).map(toMedia).filter((m): m is InstagramHistoryMedia => !!m);
  const after = res?.paging?.next ? (str(res.paging.cursors?.after) ?? null) : null;
  return { media, after };
}
