import { createRoute, z } from "@hono/zod-openapi";
import {
  BrandProduct,
  BrandProductCreate,
  BrandProductList,
  BrandProductListQuery,
  BrandProductUpdate,
  EntityId,
} from "@studio/contract";
import { and, asc, eq, gt, gte, inArray, type SQL } from "drizzle-orm";
import { createDb, type Db } from "../db/client.ts";
import { type BrandProductRow, toBrandProduct } from "../db/mappers.ts";
import { assets, brandProducts } from "../db/schema.ts";
import { badRequest, notFound } from "../lib/errors.ts";
import { newId } from "../lib/ids.ts";
import { productSlugs } from "../lib/mentions.ts";
import { toPage } from "../lib/pagination.ts";
import { createRouter, errors, json, jsonBody } from "../lib/router.ts";
import { syncFields, syncWindow, tombstoneStatements } from "../lib/sync.ts";
import { requireBrand } from "./brands.ts";

/**
 * The brand's products ("Ürünler" on the brand profile): name, short
 * description, category, tags, notes and photos. Photos are ordinary `image`
 * assets of the same brand (`POST /api/assets`); the product only references
 * them, the first one is the cover. Products are deleted for good.
 */

const tags = ["Brands"];

const BrandParams = z.object({ brandId: EntityId });
const ProductParams = z.object({ brandId: EntityId, productId: EntityId });

async function requireProduct(db: Db, brandId: string, productId: string) {
  const row = await db.query.brandProducts.findFirst({
    where: and(eq(brandProducts.id, productId), eq(brandProducts.brandId, brandId)),
  });
  if (!row) throw notFound(`brand ${brandId} product`, productId);
  return row;
}

/** Every photo must be an `image` asset of this brand (400 with one issue per bad entry). */
async function assertImages(db: Db, brandId: string, ids: readonly string[]): Promise<void> {
  if (ids.length === 0) return;
  const rows = await db
    .select({ id: assets.id, kind: assets.kind })
    .from(assets)
    .where(and(eq(assets.brandId, brandId), inArray(assets.id, [...new Set(ids)])));
  const kindById = new Map(rows.map((r) => [r.id, r.kind]));
  const issues = ids.flatMap((id, index) => {
    const kind = kindById.get(id);
    const path = `imageAssetIds.${index}`;
    if (!kind) return [{ path, message: "not an asset of this brand" }];
    if (kind !== "image") return [{ path, message: `asset kind ${kind} is not allowed here` }];
    return [];
  });
  if (issues.length > 0) throw badRequest("the product references unusable files", issues);
}

/** The product with its mention name (`@boro`). */
async function withSlug(db: Db, row: BrandProductRow) {
  const slugs = await productSlugs(db, row.brandId);
  return toBrandProduct(row, slugs.get(row.id));
}

/**
 * The label fields of an edit (0041). Typed text is the owner's (`labelSource: owner`) unless the
 * worker says it read it (`vision`); "" clears the text and its source. A read never replaces
 * what the owner typed: the worker's text is dropped then, its other fields still apply.
 */
export function labelPatch(
  input: z.output<typeof BrandProductUpdate>,
  current: Pick<BrandProductRow, "labelSource"> | null,
): Partial<BrandProductRow> {
  const out: Partial<BrandProductRow> = {};
  if (input.labelText !== undefined) {
    const text = input.labelText.replace(/\r\n/g, "\n").trim();
    const source = input.labelSource ?? "owner";
    if (!(source === "vision" && current?.labelSource === "owner" && text)) {
      out.labelText = text;
      out.labelSource = text ? source : null;
    }
  } else if (input.labelSource !== undefined) {
    out.labelSource = input.labelSource;
  }
  if (input.labelReadAt !== undefined) {
    out.labelReadAt = input.labelReadAt ? new Date(input.labelReadAt) : null;
  }
  if (input.labelColors !== undefined) out.labelColors = input.labelColors;
  if (input.packaging !== undefined) out.packaging = input.packaging;
  if (input.photoKind !== undefined) out.photoKind = input.photoKind;
  if (input.netQuantity !== undefined) out.netQuantity = input.netQuantity;
  return out;
}

export const brandProductRoutes = createRouter()
  .openapi(
    createRoute({
      method: "get",
      path: "/api/brands/{brandId}/products",
      tags,
      summary: "List the brand's products (oldest first)",
      request: { params: BrandParams, query: BrandProductListQuery },
      responses: {
        200: json(BrandProductList, "A page of products."),
        400: errors[400],
        404: errors[404],
      },
    }),
    async (c) => {
      const { brandId } = c.req.valid("param");
      const { limit, cursor, updatedSince } = c.req.valid("query");
      const window = syncWindow(updatedSince);
      const db = createDb(c.env.DB);
      await requireBrand(db, brandId);
      const where: SQL[] = [eq(brandProducts.brandId, brandId)];
      if (window?.mode === "delta") where.push(gte(brandProducts.updatedAt, window.since));
      if (cursor) where.push(gt(brandProducts.id, cursor));
      const rows = await db
        .select()
        .from(brandProducts)
        .where(and(...where))
        .orderBy(asc(brandProducts.id))
        .limit(limit + 1);
      const slugs = await productSlugs(db, brandId);
      return c.json(
        {
          ...toPage(
            rows,
            limit,
            (r) => toBrandProduct(r, slugs.get(r.id)),
            (r) => r.id,
          ),
          ...(await syncFields(db, "brand_products", window, {
            scopeId: brandId,
            firstPage: !cursor,
          })),
        },
        200,
      );
    },
  )
  .openapi(
    createRoute({
      method: "post",
      path: "/api/brands/{brandId}/products",
      tags,
      summary: "Add a product",
      description: "Photos must be `image` assets of this brand; the first one is the cover.",
      request: { params: BrandParams, body: jsonBody(BrandProductCreate) },
      responses: {
        201: json(BrandProduct, "Created."),
        400: errors[400],
        404: errors[404],
      },
    }),
    async (c) => {
      const { brandId } = c.req.valid("param");
      const input = c.req.valid("json");
      const db = createDb(c.env.DB);
      await requireBrand(db, brandId);
      await assertImages(db, brandId, input.imageAssetIds);
      const now = new Date();
      const [row] = await db
        .insert(brandProducts)
        .values({
          id: newId(),
          brandId,
          name: input.name,
          description: input.description,
          category: input.category,
          tags: input.tags,
          notes: input.notes,
          imageAssetIds: input.imageAssetIds,
          ...(input.labelText?.trim()
            ? { labelText: input.labelText.replace(/\r\n/g, "\n").trim(), labelSource: "owner" }
            : {}),
          ...(input.packaging ? { packaging: input.packaging } : {}),
          ...(input.photoKind ? { photoKind: input.photoKind } : {}),
          ...(input.netQuantity ? { netQuantity: input.netQuantity } : {}),
          createdAt: now,
          updatedAt: now,
        })
        .returning();
      if (!row) throw new Error("insert returned no row");
      return c.json(await withSlug(db, row), 201);
    },
  )
  .openapi(
    createRoute({
      method: "get",
      path: "/api/brands/{brandId}/products/{productId}",
      tags,
      summary: "Get one product",
      request: { params: ProductParams },
      responses: { 200: json(BrandProduct, "The product."), 404: errors[404] },
    }),
    async (c) => {
      const { brandId, productId } = c.req.valid("param");
      const db = createDb(c.env.DB);
      const row = await requireProduct(db, brandId, productId);
      return c.json(await withSlug(db, row), 200);
    },
  )
  .openapi(
    createRoute({
      method: "patch",
      path: "/api/brands/{brandId}/products/{productId}",
      tags,
      summary: "Edit a product",
      description: "Lists (`tags`, `imageAssetIds`) are replaced as a whole.",
      request: { params: ProductParams, body: jsonBody(BrandProductUpdate) },
      responses: {
        200: json(BrandProduct, "Updated."),
        400: errors[400],
        404: errors[404],
      },
    }),
    async (c) => {
      const { brandId, productId } = c.req.valid("param");
      const input = c.req.valid("json");
      const db = createDb(c.env.DB);
      const current = await requireProduct(db, brandId, productId);
      if (input.imageAssetIds) await assertImages(db, brandId, input.imageAssetIds);
      const {
        labelText: _text,
        labelSource: _source,
        labelReadAt: _readAt,
        labelColors: _colors,
        packaging: _packaging,
        photoKind: _photoKind,
        netQuantity: _netQuantity,
        ...plain
      } = input;
      const [row] = await db
        .update(brandProducts)
        .set({ ...plain, ...labelPatch(input, current), updatedAt: new Date() })
        .where(eq(brandProducts.id, current.id))
        .returning();
      if (!row) throw notFound(`brand ${brandId} product`, productId);
      return c.json(await withSlug(db, row), 200);
    },
  )
  .openapi(
    createRoute({
      method: "delete",
      path: "/api/brands/{brandId}/products/{productId}",
      tags,
      summary: "Delete a product",
      description: "Deleted for good; its photos stay in the brand's media.",
      request: { params: ProductParams },
      responses: { 204: { description: "Deleted." }, 404: errors[404] },
    }),
    async (c) => {
      const { brandId, productId } = c.req.valid("param");
      const db = createDb(c.env.DB);
      const current = await requireProduct(db, brandId, productId);
      await db.batch([
        db.delete(brandProducts).where(eq(brandProducts.id, current.id)),
        ...tombstoneStatements(db, "brand_products", [current.id], brandId),
      ]);
      return c.body(null, 204);
    },
  );
