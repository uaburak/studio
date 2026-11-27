/**
 * Instagram history import (Faz I1): "Geçmiş paylaşımları çek" for the owner (Mac, iPhone, the
 * manager through MCP) and the worker's side of `instagram.import_history` (worker token).
 */
import { createRoute } from "@hono/zod-openapi";
import {
  ApiErrorBody,
  InstagramImportStart,
  InstagramImportStatus,
  WorkerInstagramImportCheck,
  WorkerInstagramImportContext,
  WorkerInstagramImportItem,
  WorkerInstagramImportItemResult,
  WorkerInstagramImportKnown,
} from "@studio/contract";
import { createDb } from "../db/client.ts";
import {
  commitImportedMedia,
  instagramImportStatus,
  knownMedia,
  queueInstagramImport,
  workerImportContext,
} from "../lib/instagram-import.ts";
import { createRouter, errors, IdParams, json, jsonBody } from "../lib/router.ts";
import { requireOwnerOrAdmin } from "../middleware/access.ts";
import { requireWorkerToken } from "../middleware/worker-auth.ts";

const tags = ["Social accounts"];
const workerTags = ["Worker Instagram import"];
const security = [{ workerToken: [] }];
const unauthorized = { description: "Missing or wrong worker token (plain text)." };

const router = createRouter();
router.use("/api/social-accounts/:id/instagram-import", requireOwnerOrAdmin);
router.use("/api/worker/instagram-import/*", requireWorkerToken);

export const instagramImportRoutes = router
  .openapi(
    createRoute({
      method: "post",
      path: "/api/social-accounts/{id}/instagram-import",
      tags,
      summary: 'Import the Instagram account\'s past posts ("Geçmiş paylaşımları çek") (owner)',
      description:
        "Queues `instagram.import_history` for the account: every past post becomes a published " +
        "Studio post with its pictures, caption, time and permalink (statistics are read for them " +
        "like for Studio's own posts). Nothing is published. Running it again imports only new " +
        "posts. When an import of the account is already queued or running, that job is returned " +
        "(`created: false`).",
      request: { params: IdParams },
      responses: {
        202: json(InstagramImportStart, "Queued (or already running)."),
        403: json(ApiErrorBody, "Not the owner (`forbidden`)."),
        404: errors[404],
        409: errors[409],
      },
    }),
    async (c) => {
      const { id } = c.req.valid("param");
      return c.json(await queueInstagramImport(c.env, id, "manual"), 202);
    },
  )
  .openapi(
    createRoute({
      method: "get",
      path: "/api/social-accounts/{id}/instagram-import",
      tags,
      summary: "How the account's Instagram history import went (owner)",
      description:
        "How many past posts were imported, and the latest import job: its status, progress " +
        'line while running and its summary ("312 paylaşım çekildi, 4 atlandı") when done.',
      request: { params: IdParams },
      responses: {
        200: json(InstagramImportStatus, "Status."),
        403: json(ApiErrorBody, "Not the owner (`forbidden`)."),
        404: errors[404],
      },
    }),
    async (c) => {
      const { id } = c.req.valid("param");
      return c.json(await instagramImportStatus(createDb(c.env.DB), id), 200);
    },
  )
  // --- worker ----------------------------------------------------------------------------------
  .openapi(
    createRoute({
      method: "get",
      path: "/api/worker/instagram-import/{id}",
      tags: workerTags,
      security,
      summary: "The Instagram account to import, with its token",
      request: { params: IdParams },
      responses: {
        200: json(WorkerInstagramImportContext, "The account."),
        401: unauthorized,
        404: errors[404],
        409: errors[409],
      },
    }),
    async (c) => {
      const { id } = c.req.valid("param");
      return c.json(await workerImportContext(createDb(c.env.DB), c.env, id), 200);
    },
  )
  .openapi(
    createRoute({
      method: "post",
      path: "/api/worker/instagram-import/{id}/check",
      tags: workerTags,
      security,
      summary: "Which media are already in Studio; files an interrupted import uploaded",
      request: { params: IdParams, body: jsonBody(WorkerInstagramImportCheck) },
      responses: {
        200: json(WorkerInstagramImportKnown, "Known media and reusable files."),
        400: errors[400],
        401: unauthorized,
        404: errors[404],
        409: errors[409],
      },
    }),
    async (c) => {
      const { id } = c.req.valid("param");
      const { mediaIds } = c.req.valid("json");
      return c.json(await knownMedia(createDb(c.env.DB), id, mediaIds), 200);
    },
  )
  .openapi(
    createRoute({
      method: "post",
      path: "/api/worker/instagram-import/{id}/items",
      tags: workerTags,
      security,
      summary: "Store one Instagram media as a published Studio post",
      description:
        "Writes the post, its version (the pictures as slides), the published schedule (media " +
        "id, permalink, original time), its publish log and statistics row, and the import " +
        "ledger in one batch. A media already in Studio answers `duplicate` and writes nothing.",
      request: { params: IdParams, body: jsonBody(WorkerInstagramImportItem) },
      responses: {
        200: json(WorkerInstagramImportItemResult, "Stored (or already there)."),
        400: errors[400],
        401: unauthorized,
        404: errors[404],
        409: errors[409],
      },
    }),
    async (c) => {
      const { id } = c.req.valid("param");
      const item = c.req.valid("json");
      return c.json(await commitImportedMedia(createDb(c.env.DB), id, item, new Date()), 200);
    },
  );
