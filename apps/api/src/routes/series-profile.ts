import { createRoute, z } from "@hono/zod-openapi";
import {
  BrandSeriesProfile,
  EntityId,
  Job,
  SeriesProfilePut,
  SeriesSettings,
} from "@studio/contract";
import { eq } from "drizzle-orm";
import { createDb } from "../db/client.ts";
import { toJob } from "../db/mappers.ts";
import { jobs } from "../db/schema.ts";
import { conflict } from "../lib/errors.ts";
import { createRouter, errors, json, jsonBody } from "../lib/router.ts";
import {
  loadSeriesProfile,
  queueSeriesProfile,
  saveSeriesProfile,
  saveSeriesSettings,
} from "../lib/series-profile.ts";
import { requireBrand } from "./brands.ts";

/**
 * The brand's series profile (Faz S): families, rhythm and the next post's place, read by the
 * Mac and iPhone brand pages ("Seri") and by the design jobs; written by the worker's
 * `brand.series_profile` job; the owner's corrections apart.
 */

const tags = ["Brands"];
const BrandParams = z.object({ brandId: EntityId });

export const seriesProfileRoutes = createRouter()
  .openapi(
    createRoute({
      method: "get",
      path: "/api/brands/{brandId}/series-profile",
      tags,
      summary: "The brand's series profile",
      description:
        "Families, rhythm and features of the brand's feed posts as the last " +
        "`brand.series_profile` job computed them (`profile: null` until then), the owner's " +
        "settings, and `next`: where the next undated post falls and what it expects.",
      request: { params: BrandParams },
      responses: { 200: json(BrandSeriesProfile, "The profile."), 404: errors[404] },
    }),
    async (c) => {
      const { brandId } = c.req.valid("param");
      const db = createDb(c.env.DB);
      await requireBrand(db, brandId);
      return c.json(await loadSeriesProfile(db, brandId), 200);
    },
  )
  .openapi(
    createRoute({
      method: "put",
      path: "/api/brands/{brandId}/series-profile",
      tags,
      summary: "Store a computed series profile (the worker)",
      request: { params: BrandParams, body: jsonBody(SeriesProfilePut) },
      responses: {
        200: json(BrandSeriesProfile, "Stored."),
        400: errors[400],
        404: errors[404],
      },
    }),
    async (c) => {
      const { brandId } = c.req.valid("param");
      const { profile } = c.req.valid("json");
      const db = createDb(c.env.DB);
      await requireBrand(db, brandId);
      return c.json(await saveSeriesProfile(db, brandId, profile), 200);
    },
  )
  .openapi(
    createRoute({
      method: "put",
      path: "/api/brands/{brandId}/series-settings",
      tags,
      summary: "The owner's series corrections",
      description:
        "Families new posts must not use, and the rhythm: `auto` (learned), `off` (no " +
        "temporal rule) or `custom` (the ground follows `customGrounds` in a loop).",
      request: { params: BrandParams, body: jsonBody(SeriesSettings) },
      responses: {
        200: json(BrandSeriesProfile, "Saved."),
        400: errors[400],
        404: errors[404],
      },
    }),
    async (c) => {
      const { brandId } = c.req.valid("param");
      const settings = c.req.valid("json");
      const db = createDb(c.env.DB);
      await requireBrand(db, brandId);
      return c.json(await saveSeriesSettings(db, brandId, settings), 200);
    },
  )
  .openapi(
    createRoute({
      method: "post",
      path: "/api/brands/{brandId}/series-profile/refresh",
      tags,
      summary: "Recompute the series profile",
      description: "Queues a `brand.series_profile` job (or returns the one already waiting).",
      request: { params: BrandParams },
      responses: { 200: json(Job, "The job."), 404: errors[404], 409: errors[409] },
    }),
    async (c) => {
      const { brandId } = c.req.valid("param");
      const db = createDb(c.env.DB);
      await requireBrand(db, brandId);
      const id = await queueSeriesProfile(c.env, brandId, "manual");
      const row = id ? await db.query.jobs.findFirst({ where: eq(jobs.id, id) }) : undefined;
      if (!row) throw conflict("the series profile could not be queued; try again");
      return c.json(toJob(row), 200);
    },
  );
