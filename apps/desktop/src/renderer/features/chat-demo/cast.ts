// Who plays in the demo: the brand's own pictures, posts and a product (read once from the API
// when the demo opens; nothing is written), so the frames, covers and tags look as they do in a
// real chat. What the brand does not have is filled with gradient tiles.
import type { ApiClient, ApprovalCheckReport, ContentType } from "@studio/contract";

export interface CastPicture {
  assetId: string;
  width: number;
  height: number;
  /** The check its real card carried, when it had one. */
  check: ApprovalCheckReport | null;
  /** A gradient tile's title and colours (a real picture has none). */
  tile: { title: string; from: string; to: string } | null;
}

export interface CastPost {
  title: string;
  type: ContentType;
  slides: CastPicture[];
  /** Its real picture card (the candidates and their check), when it had one. */
  card: { pictures: CastPicture[]; check: ApprovalCheckReport | null } | null;
}

export interface CastProduct {
  id: string;
  slug: string;
  label: string;
  imageAssetId: string | null;
  detail: string;
}

export interface DemoCast {
  brandId: string;
  /** Read from the brand (false: every picture is a tile). */
  real: boolean;
  /** Pictures made on their own (6). */
  pictures: CastPicture[];
  /** Posts (4:5), at least 6. */
  posts: CastPost[];
  /** Stories (9:16), at least 3. */
  stories: CastPost[];
  product: CastProduct;
}

const TILES: [string, string, string][] = [
  ["Kahvaltı sofrası", "#E0A458", "#6B3A1E"],
  ["Zeytin hasadı", "#8FB3DE", "#2F4470"],
  ["Sıkım günü", "#7FB5A6", "#274E46"],
  ["Hediye paketi", "#B58BC9", "#4A2A63"],
  ["Tadım masası", "#D98A7B", "#6A2B24"],
  ["Bahçeden", "#A9C46C", "#3F5220"],
  ["Altın Sızma", "#C2A542", "#5A4A12"],
  ["Bayi ağı", "#6FA3C8", "#22405A"],
  ["Yılbaşı", "#C97B8E", "#5A2434"],
];

let tileCount = 0;
function tile(width: number, height: number, title?: string): CastPicture {
  const [name, from, to] = TILES[tileCount % TILES.length] as [string, string, string];
  tileCount += 1;
  return {
    assetId: `demo-tile-${tileCount}`,
    width,
    height,
    check: null,
    tile: { title: title ?? name, from, to },
  };
}

const POST_TITLES = [
  "Altın Sızma ile pazar kahvaltısı",
  "Zeytin hasadından kareler",
  "Bayi ağımız büyüyor",
  "Soğuk sıkım nedir?",
  "Tadım günü",
  "Yeni hasat geldi",
];
const STORY_TITLES = ["Yılbaşı kutlaması · 1", "Yılbaşı kutlaması · 2", "Yılbaşı kutlaması · 3"];

const FALLBACK_PRODUCT: CastProduct = {
  id: "demo-product-1",
  slug: "altin-sizma",
  label: "Altın Sızma",
  imageAssetId: null,
  detail: "Zeytinyağı",
};

/** Fill `cast` up to what the script needs with tiles. */
function complete(cast: Omit<DemoCast, "real">, real: boolean): DemoCast {
  tileCount = 0;
  const pictures = [...cast.pictures];
  while (pictures.length < 6) pictures.push(tile(900, 1600));
  const posts = [...cast.posts];
  while (posts.length < 6) {
    const title = POST_TITLES[posts.length % POST_TITLES.length] as string;
    posts.push({ title, type: "post", slides: [tile(1080, 1350, title)], card: null });
  }
  const stories = [...cast.stories];
  while (stories.length < 3) {
    const title = STORY_TITLES[stories.length % STORY_TITLES.length] as string;
    stories.push({ title, type: "story", slides: [tile(1080, 1920, title)], card: null });
  }
  return { brandId: cast.brandId, real, pictures, posts, stories, product: cast.product };
}

/** The cast of tiles (no brand, a brand with nothing made, tests). */
export function fallbackCast(brandId = "demo-brand"): DemoCast {
  const cast = complete(
    { brandId, pictures: [], posts: [], stories: [], product: FALLBACK_PRODUCT },
    false,
  );
  // The first post is a carousel: the slide count shows on its cover.
  const first = cast.posts[0];
  if (first) {
    first.type = "carousel";
    first.slides.push({ ...tile(1080, 1350, "Sofradan"), assetId: "demo-tile-slide-2" });
  }
  return cast;
}

const settle = async <T>(promise: Promise<T>): Promise<T | null> => {
  try {
    return await promise;
  } catch {
    return null;
  }
};

/**
 * The brand's cast: its newest AI pictures (the ones made on their own first: upright), its
 * newest posts and stories that have a design, and a product with a photo. Reads only; whatever
 * cannot be read is a tile.
 */
export async function loadCast(api: ApiClient, brandId: string): Promise<DemoCast> {
  const [assets, approvals, contents, candidates] = await Promise.all([
    settle(
      api.assets.list({ brandId, kind: "image", source: "generated", library: true, limit: 100 }),
    ),
    settle(api.approvals.list({ brandId, status: "all", limit: 100 })),
    settle(api.contents.list({ brandId, limit: 60 })),
    settle(api.brands.mentionCandidates(brandId)),
  ]);

  const checks = new Map<string, ApprovalCheckReport>();
  const forPost = new Set<string>();
  for (const approval of approvals?.items ?? []) {
    for (const id of approval.assetIds) {
      if (approval.checkReport) checks.set(id, approval.checkReport);
      if (approval.contentId) forPost.add(id);
    }
  }
  const images = (assets?.items ?? []).filter((a) => a.width && a.height);
  const sizes = new Map(images.map((a) => [a.id, a]));
  /** The newest picture card of a post: its candidates. */
  const cardOf = (contentId: string): CastPost["card"] => {
    const card = (approvals?.items ?? []).find(
      (a) => a.contentId === contentId && a.assetIds.length > 0 && a.status !== "superseded",
    );
    if (!card) return null;
    return {
      check: card.checkReport,
      pictures: card.assetIds.map((id) => ({
        assetId: id,
        width: sizes.get(id)?.width ?? 1080,
        height: sizes.get(id)?.height ?? 1350,
        check: card.checkReport,
        tile: null,
      })),
    };
  };
  const picture = (a: (typeof images)[number]): CastPicture => ({
    assetId: a.id,
    width: a.width as number,
    height: a.height as number,
    check: checks.get(a.id) ?? null,
    tile: null,
  });
  // Pictures asked on their own come first; then any other AI picture.
  const own = images.filter((a) => !forPost.has(a.id));
  const rest = images.filter((a) => forPost.has(a.id));
  const pictures = [...own, ...rest].slice(0, 6).map(picture);

  const designed = (contents?.items ?? []).filter((c) => c.currentVersion);
  const wanted = [
    ...designed.filter((c) => c.type === "story").slice(0, 3),
    ...designed.filter((c) => c.type !== "story" && c.type !== "reel").slice(0, 6),
  ];
  const loaded = await Promise.all(
    wanted.map(async (content) => {
      const version = await settle(
        api.contents.versions.get(content.id, content.currentVersion?.version as number),
      );
      const slides = (version?.slides ?? []).flatMap((s): CastPicture[] =>
        s.renderedAssetId
          ? [
              {
                assetId: s.renderedAssetId,
                width: s.width,
                height: s.height,
                check: null,
                tile: null,
              },
            ]
          : [],
      );
      return slides.length > 0
        ? { title: content.title, type: content.type, slides, card: cardOf(content.id) }
        : null;
    }),
  );
  const made = loaded.filter((p): p is CastPost => p !== null);

  // The post the demo makes is one of a product (its name in the title), with a picture card
  // when there is one: the product's tag and the post's picture then belong together.
  const products = (candidates?.items ?? []).filter((c) => c.kind === "product");
  const fold = (text: string) => text.toLocaleLowerCase("tr");
  const postsOnly = made.filter((p) => p.type !== "story");
  const productOf = (p: CastPost) =>
    products.find((c) => c.label.length > 2 && fold(p.title).includes(fold(c.label)));
  const lead =
    postsOnly.find((p) => p.card && productOf(p)) ??
    postsOnly.find((p) => productOf(p)) ??
    postsOnly.find((p) => p.card) ??
    null;
  const found =
    (lead && productOf(lead)) ?? products.find((c) => c.imageAssetId) ?? products[0] ?? null;
  const product: CastProduct = found
    ? {
        id: found.id,
        slug: found.slug,
        label: found.label,
        imageAssetId: found.imageAssetId,
        detail: found.detail,
      }
    : FALLBACK_PRODUCT;
  const ordered = lead ? [lead, ...postsOnly.filter((p) => p !== lead)] : postsOnly;

  return complete(
    {
      brandId,
      pictures,
      posts: ordered,
      stories: made.filter((p) => p.type === "story"),
      product,
    },
    pictures.length > 0 || made.length > 0,
  );
}
