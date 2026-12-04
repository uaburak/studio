// The Profil's image viewer (plain values): a click on a tile opens the viewer on that post among
// the visible posts — every rendered slide of a carousel (paged inside, "2 / 5" in the caption),
// a Reels post's cover with a play button (the viewer cannot play the reel; the button opens it),
// one picture for a single post. The viewer zooms the full picture (decoded on hover, see
// post-card.tsx); the tile's thumbnail (`preview`, the very URL the grid shows) only stands in
// when that decode is not done in time.
import type { LightboxImage } from "../../lib/lightbox.ts";
import { thumbUrl } from "../../lib/thumbnail.ts";
import type { PostCard } from "./board.ts";
import { coverAssetId } from "./post-media.tsx";

/** CSS width a profile tile is about (three columns of the ~960 px profile). */
export const TILE_WIDTH = 320;
/** CSS width the viewer shows a post at: its 1280 px thumbnail (WebP) on a 2x screen. The full
 *  render (a large PNG) took 80–150 ms to decode per picture and choked the slide. */
export const VIEWER_WIDTH = 640;

/** The picture the viewer shows for `assetId`: its display-sized thumbnail, not the original. */
export function viewerUrl(assetId: string): string {
  return thumbUrl(assetId, VIEWER_WIDTH);
}

export interface PostLightbox {
  images: LightboxImage[];
  /** The post (card id) each image belongs to. */
  owners: string[];
  /** The first image of the clicked post. */
  index: number;
}

/** The images of one post (none while it has no render). */
export function postImages(card: PostCard): LightboxImage[] {
  const version = card.version;
  if (!version) return [];
  const title = card.content.title;
  if (card.content.type === "reel") {
    const cover = coverAssetId(version, true);
    const first = version.slides[0];
    return cover
      ? [
          {
            assetId: cover,
            width: first?.width ?? null,
            height: first?.height ?? null,
            caption: title,
            url: viewerUrl(cover),
            preview: thumbUrl(cover, TILE_WIDTH),
            playable: true,
          },
        ]
      : [];
  }
  const rendered = version.slides.flatMap((s) =>
    s.renderedAssetId ? [{ assetId: s.renderedAssetId, width: s.width, height: s.height }] : [],
  );
  return rendered.map((r, index) => ({
    ...r,
    caption: title,
    url: viewerUrl(r.assetId),
    preview: thumbUrl(r.assetId, TILE_WIDTH),
    group: { id: card.id, index, count: rendered.length },
  }));
}

/** The viewer over `cards` (the grid's order), opened on `startId`; null when that post has no
 *  picture yet (then the click opens the post itself). */
export function postLightbox(cards: readonly PostCard[], startId: string): PostLightbox | null {
  const images: LightboxImage[] = [];
  const owners: string[] = [];
  let index = -1;
  for (const card of cards) {
    const own = postImages(card);
    if (card.id === startId) {
      if (own.length === 0) return null;
      index = images.length;
    }
    for (const image of own) {
      images.push(image);
      owners.push(card.id);
    }
  }
  return index < 0 ? null : { images, owners, index };
}
