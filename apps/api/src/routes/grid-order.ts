/**
 * The profile grid's manual order (Instagram-like grid planner, `contents.grid_position`, 0180):
 * read it, reorder posts in their slots (the Mac's drag and drop, the chat's `reorder_posts`) or
 * move one post before / after another (`move_post`). See packages/contract grid-order.ts.
 */
import { createRoute } from "@hono/zod-openapi";
import { GridMove, GridOrder, GridReorder, moveInOrder, reorderInSlots } from "@studio/contract";
import { createDb } from "../db/client.ts";
import { announceChange } from "../lib/changes.ts";
import { badRequest } from "../lib/errors.ts";
import { loadGridOrder, plainItems, withPositions, writeGridOrder } from "../lib/grid-order.ts";
import { createRouter, errors, IdParams, json, jsonBody } from "../lib/router.ts";
import { requireBrand } from "./brands.ts";

const tags = ["Contents"];

/** Ids that are not posts of the brand (or are in the trash): a 400 naming them. */
function assertKnown(known: ReadonlySet<string>, ids: readonly string[], path: string) {
  const missing = ids.filter((id) => !known.has(id));
  if (missing.length > 0) {
    throw badRequest(
      `Bu markanın postları arasında yok (ya da çöp kutusunda): ${missing.join(", ")}`,
      missing.map((id) => ({ path, message: `${id}: markanın postu değil` })),
    );
  }
}

export const gridOrderRoutes = createRouter()
  .openapi(
    createRoute({
      method: "get",
      path: "/api/brands/{id}/grid",
      tags,
      summary: "The brand's profile grid in order",
      description:
        "Every post of the brand (trash left out), first tile first: posts with a `gridPosition` " +
        "by it, then the others by their day (schedule, else plan date; undated last) and " +
        "creation time. The apps show this order per tab (posts / Reels / stories) and month.",
      request: { params: IdParams },
      responses: { 200: json(GridOrder, "The grid order."), 404: errors[404] },
    }),
    async (c) => {
      const { id } = c.req.valid("param");
      const db = createDb(c.env.DB);
      await requireBrand(db, id);
      return c.json({ brandId: id, items: plainItems(await loadGridOrder(db, id)) }, 200);
    },
  )
  .openapi(
    createRoute({
      method: "post",
      path: "/api/brands/{id}/grid/reorder",
      tags,
      summary: "Reorder posts in the profile grid",
      description:
        "The listed posts take the grid slots they hold now, in the given order; every other " +
        "post stays where it is (a filtered view reorders only what it shows). Swapping two " +
        "posts: name them in their new order. Every post of the brand gets a stored position.",
      request: { params: IdParams, body: jsonBody(GridReorder) },
      responses: {
        200: json(GridOrder, "The new grid order."),
        400: errors[400],
        404: errors[404],
      },
    }),
    async (c) => {
      const { id } = c.req.valid("param");
      const { contentIds } = c.req.valid("json");
      const db = createDb(c.env.DB);
      await requireBrand(db, id);
      const current = await loadGridOrder(db, id);
      const ids = current.map((e) => e.id);
      assertKnown(new Set(ids), contentIds, "contentIds");
      const order = reorderInSlots(ids, contentIds);
      const changed = await writeGridOrder(db, current, order, new Date());
      if (changed > 0) await announceChange(c.env, { clients: ["contents"], brandId: id });
      return c.json({ brandId: id, items: withPositions(current, order) }, 200);
    },
  )
  .openapi(
    createRoute({
      method: "post",
      path: "/api/brands/{id}/grid/move",
      tags,
      summary: "Move one post before / after another in the profile grid",
      description:
        "`beforeId`: the post lands right before it (the tile before it in the grid); `afterId`: " +
        "right after it. Every post of the brand gets a stored position.",
      request: { params: IdParams, body: jsonBody(GridMove) },
      responses: {
        200: json(GridOrder, "The new grid order."),
        400: errors[400],
        404: errors[404],
      },
    }),
    async (c) => {
      const { id } = c.req.valid("param");
      const input = c.req.valid("json");
      const db = createDb(c.env.DB);
      await requireBrand(db, id);
      const current = await loadGridOrder(db, id);
      const ids = current.map((e) => e.id);
      const known = new Set(ids);
      assertKnown(known, [input.contentId], "contentId");
      if (input.beforeId) assertKnown(known, [input.beforeId], "beforeId");
      if (input.afterId) assertKnown(known, [input.afterId], "afterId");
      const order = moveInOrder(ids, input.contentId, input);
      const changed = await writeGridOrder(db, current, order, new Date());
      if (changed > 0) await announceChange(c.env, { clients: ["contents"], brandId: id });
      return c.json({ brandId: id, items: withPositions(current, order) }, 200);
    },
  );
