import { z } from "zod";
import { EntityId, nonEmptyUpdate, PageQuery, SyncQuery, syncPageOf, Timestamp } from "./common.ts";

/**
 * A brand's products ("Ürünler" on the brand profile): what the brand sells or makes, so posts
 * can show and name them correctly. Each product has a name, photos (ordinary `image` assets
 * of the same brand; the first one is the cover), a short description, a category, free tags
 * and notes (what to stress, what to avoid).
 *
 * The product picture line (docs/URETIM-RESIM.md "Ürün postu hattı", 0041) also keeps what it
 * read from the cover once: the label's text verbatim (`labelText`, the owner's typed text wins),
 * the label's colours, the packaging, the net content (size hint) and the kind of photo the
 * cover is (cut-out, white studio, real setting, AI-made), which decides how pictures are made.
 *
 * Stored in D1 (`brand_products`), one row per product
 * (`/api/brands/{brandId}/products[/{productId}]`).
 */

export const MAX_PRODUCT_IMAGES = 8;
export const MAX_PRODUCT_TAGS = 12;

const ProductName = z.string().trim().min(1).max(120);
const ProductDescription = z.string().trim().max(500);
const ProductCategory = z.string().trim().max(80);
const ProductTag = z.string().trim().min(1).max(40);
const ProductNotes = z.string().max(4000);

/**
 * What the product comes in, so a generated picture shows it at a believable size (a 20 L
 * jerrycan on a bench, not in a hand). `unknown` until the owner or the label read says.
 */
export const ProductPackaging = z
  .enum(["jerrycan", "bottle", "bag", "box", "pouch", "bucket", "can", "other", "unknown"])
  .meta({ id: "ProductPackaging" });
export type ProductPackaging = z.infer<typeof ProductPackaging>;

export const PRODUCT_PACKAGING_LABELS_TR: Record<ProductPackaging, string> = {
  jerrycan: "Bidon",
  bottle: "Şişe",
  bag: "Çuval",
  box: "Kutu",
  pouch: "Poşet",
  bucket: "Kova",
  can: "Teneke",
  other: "Diğer",
  unknown: "Bilinmiyor",
};

/**
 * What kind of photo the product's cover is. A cut-out (`cutout`, transparent background) or a
 * plain white studio shot (`white_studio`) is composited pixel for pixel into a generated scene
 * (strategy B: the label cannot change); a photo in a real setting (`environment`) or an AI-made
 * one (`ai`) is redrawn by the model from the references and checked (strategy A).
 */
export const ProductPhotoKind = z
  .enum(["cutout", "white_studio", "environment", "ai", "unknown"])
  .meta({ id: "ProductPhotoKind" });
export type ProductPhotoKind = z.infer<typeof ProductPhotoKind>;

export const PRODUCT_PHOTO_KIND_LABELS_TR: Record<ProductPhotoKind, string> = {
  cutout: "Dekupe (arka plansız)",
  white_studio: "Beyaz stüdyo",
  environment: "Gerçek ortam",
  ai: "Yapay zekâ üretimi",
  unknown: "Bilinmiyor",
};

/** Where the stored label text came from: typed by the owner, or read from the photo. */
export const ProductLabelSource = z.enum(["owner", "vision"]).meta({ id: "ProductLabelSource" });
export type ProductLabelSource = z.infer<typeof ProductLabelSource>;

export const MAX_PRODUCT_LABEL_COLORS = 8;

const ProductLabelText = z.string().max(4000);
const ProductNetQuantity = z.string().trim().max(40);
const ProductLabelColors = z
  .array(z.string().regex(/^#[0-9A-Fa-f]{6}$/, "expected a colour such as #1E5631"))
  .max(MAX_PRODUCT_LABEL_COLORS);

const uniqueIds = (ids: readonly string[]) => new Set(ids).size === ids.length;
const uniqueTags = (tags: readonly string[]) =>
  new Set(tags.map((t) => t.toLocaleLowerCase("tr-TR"))).size === tags.length;

const ProductTags = z
  .array(ProductTag)
  .max(MAX_PRODUCT_TAGS)
  .refine(uniqueTags, "a tag is listed twice");
const ProductImages = z
  .array(EntityId)
  .max(MAX_PRODUCT_IMAGES)
  .refine(uniqueIds, "a photo is listed twice");

export const BrandProduct = z
  .object({
    id: EntityId,
    brandId: EntityId,
    name: z.string(),
    /**
     * Mention name in chats (`@boro`), unique in the brand across products and posts (see
     * mention.ts). Always sent by this server; absent from older ones.
     */
    slug: z.string().optional(),
    /** Short description ("" when none). */
    description: z.string(),
    /** Free category ("" when none): "Gübre", "Tohum". */
    category: z.string(),
    tags: z.array(z.string()),
    notes: z.string(),
    /** `image` assets of the brand, in order; the first one is the cover. */
    imageAssetIds: z.array(EntityId),
    /**
     * The label's readable text, line by line, verbatim ("" when not read yet): what a product
     * picture's label must read the same as. The fields below (0041) are absent from older
     * servers.
     */
    labelText: z.string().optional(),
    /** `owner`: typed by hand (never overwritten by a read); `vision`: read from the cover. */
    labelSource: ProductLabelSource.nullable().optional(),
    /** When the label was last read from a photo (null: never). */
    labelReadAt: Timestamp.nullable().optional(),
    /** The label's main colours (`#RRGGBB`), as read. */
    labelColors: z.array(z.string()).optional(),
    packaging: ProductPackaging.optional(),
    photoKind: ProductPhotoKind.optional(),
    /** Net content as printed ("20 L", "1 L", "25 kg"; "" when unknown): the size hint. */
    netQuantity: z.string().optional(),
    createdAt: Timestamp,
    updatedAt: Timestamp,
  })
  .meta({ id: "BrandProduct" });
export type BrandProduct = z.infer<typeof BrandProduct>;

export const BrandProductCreate = z
  .object({
    name: ProductName,
    description: ProductDescription.default(""),
    category: ProductCategory.default(""),
    tags: ProductTags.default([]),
    notes: ProductNotes.default(""),
    imageAssetIds: ProductImages.default([]),
    /** The owner's label text (stored with `labelSource: owner`). */
    labelText: ProductLabelText.optional(),
    packaging: ProductPackaging.optional(),
    photoKind: ProductPhotoKind.optional(),
    netQuantity: ProductNetQuantity.optional(),
  })
  .meta({ id: "BrandProductCreate" });
export type BrandProductCreate = z.input<typeof BrandProductCreate>;

export const BrandProductUpdate = z
  .object({
    name: ProductName.optional(),
    description: ProductDescription.optional(),
    category: ProductCategory.optional(),
    tags: ProductTags.optional(),
    notes: ProductNotes.optional(),
    imageAssetIds: ProductImages.optional(),
    /**
     * The label text. Without `labelSource` the server takes it as the owner's (`owner`); ""
     * clears it (and the source), so the next generation reads the photo again.
     */
    labelText: ProductLabelText.optional(),
    /** `vision` when the worker stores what it read; `owner` (or absent) when typed. */
    labelSource: ProductLabelSource.nullable().optional(),
    labelReadAt: Timestamp.nullable().optional(),
    labelColors: ProductLabelColors.optional(),
    packaging: ProductPackaging.optional(),
    photoKind: ProductPhotoKind.optional(),
    netQuantity: ProductNetQuantity.optional(),
  })
  .refine(nonEmptyUpdate, "at least one field is required")
  .meta({ id: "BrandProductUpdate" });
export type BrandProductUpdate = z.input<typeof BrandProductUpdate>;

export const BrandProductListQuery = PageQuery.extend(SyncQuery.shape);
export type BrandProductListQuery = z.input<typeof BrandProductListQuery>;

/** Oldest first (the order they were added in). */
export const BrandProductList = syncPageOf(BrandProduct, "BrandProductList");
export type BrandProductList = z.infer<typeof BrandProductList>;
