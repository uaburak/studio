import { createRoute, z } from "@hono/zod-openapi";
import {
  ApiErrorBody,
  Job,
  MusicGenerateRequest,
  MusicTrack,
  MusicTrackList,
  MusicTrackListQuery,
  MusicTrackUpdate,
  MusicTrackUploadFields,
  parseMoods,
  tempoFromBpm,
  WorkerMusicAnalysisPut,
  WorkerMusicEmptyNotice,
  WorkerMusicEmptyNoticeResult,
  WorkerMusicLibrary,
  WorkerMusicLibraryQuery,
  WorkerMusicTrackCreate,
} from "@studio/contract";
import { and, eq, isNull } from "drizzle-orm";
import type { Context } from "hono";
import { createDb, type Db } from "../db/client.ts";
import { assets, musicNotices, musicTracks } from "../db/schema.ts";
import { assertBrandInScope, brandScopeOf } from "../lib/admin-scope.ts";
import { loadSettings } from "../lib/ai-keys.ts";
import { ApiProblem, badRequest, validationProblem } from "../lib/errors.ts";
import { newId } from "../lib/ids.ts";
import {
  assertMayManageMusic,
  GLOBAL_LIBRARY_FORBIDDEN,
  listTracks,
  loadTrack,
  type MusicTrackRow,
  mayManageTrack,
  toMusicTrack,
} from "../lib/music-library.ts";
import { type AppEnv, createRouter, errors, IdParams, json, jsonBody } from "../lib/router.ts";
import { isOwner } from "../middleware/access.ts";
import { requireWorkerToken } from "../middleware/worker-auth.ts";
import { readUploadForm, requireAsset, serveAssetContent, storeAsset } from "./assets.ts";
import { requireBrand } from "./brands.ts";
import { createJob } from "./jobs.ts";

/*
 * The music library (Reels music beds; contract music.ts, rules in lib/music-library.ts):
 * the owner's and admins' side (/api/music/*) and the worker's (/api/worker/music/*: the tracks a
 * reel may use, storing what it measured, adding a generated track, the once-per-brand note).
 */

const tags = ["Music"];
const security = [{ workerToken: [] }];
const forbidden = json(ApiErrorBody, "Not allowed (`forbidden`).");

const UploadForm = z.object({
  file: z.string().meta({ format: "binary", description: "The audio file (mp3, m4a, aac, wav)." }),
  brandId: z.string(),
  scope: z.enum(["brand", "global"]).optional(),
  title: z.string().optional(),
  moods: z.string().optional(),
  tempo: z.enum(["slow", "medium", "fast"]).optional(),
  license: z.string().optional(),
  durationMs: z.number().int().optional(),
});

/** The audio types a track may be (the asset allow-list's audio rules). */
const AUDIO_ONLY = ["audio"] as const;

function titleFromFile(name: string | null | undefined): string {
  const bare = (name ?? "")
    .replace(/\.[a-z0-9]{1,5}$/i, "")
    .replace(/[_]+/g, " ")
    .trim();
  return bare.slice(0, 120) || "Adsız parça";
}

/** Measure the track on a worker (never fails the caller). */
async function queueAnalysis(env: Env, track: MusicTrackRow): Promise<void> {
  try {
    await createJob(
      env,
      {
        type: "music.analyze",
        ...(track.brandId ? { brandId: track.brandId } : {}),
        payload: { trackId: track.id },
        priority: -10,
        maxAttempts: 2,
      },
      { allowInternal: true },
    );
  } catch (error) {
    console.warn(`api: could not queue music.analyze for track ${track.id}`, error);
  }
}

async function generationEnabled(db: Db): Promise<boolean> {
  return (await loadSettings(db))?.musicGeneration ?? false;
}

/** The brands a list covers: the asked one (checked), else the caller's scope (null = all). */
async function listBrands(
  c: Context<AppEnv>,
  db: Db,
  brandId: string | undefined,
): Promise<string[] | null> {
  if (brandId) {
    assertBrandInScope(c, brandId);
    await requireBrand(db, brandId);
    return [brandId];
  }
  return brandScopeOf(c);
}

const router = createRouter();
router.use("/api/worker/music/*", requireWorkerToken);

// POST /api/music/tracks is a plain handler (multipart with a File), documented here.
router.openAPIRegistry.registerPath({
  method: "post",
  path: "/api/music/tracks",
  tags,
  summary: "Upload a track to the music library (multipart/form-data)",
  description:
    "Stores the audio file as a media asset of `brandId` (mp3, m4a, aac, wav; 415 otherwise) and " +
    "adds it to the library: `scope: brand` (default) for that brand, `global` for every brand " +
    "(the owner only; 403 for an admin). Its length and BPM are measured afterwards on a worker " +
    "(`music.analyze`; `analysis.status` stays `pending` until then).",
  request: {
    body: { required: true, content: { "multipart/form-data": { schema: UploadForm } } },
  },
  responses: {
    201: json(MusicTrack, "Added."),
    400: errors[400],
    403: forbidden,
    404: errors[404],
    413: json(ApiErrorBody, "File too large (`payload_too_large`)."),
    415: json(ApiErrorBody, "Not an audio file (`unsupported_media_type`)."),
  },
});

router.post("/api/music/tracks", async (c) => {
  assertMayManageMusic(c);
  const { file, fields } = await readUploadForm(c);
  const parsed = MusicTrackUploadFields.safeParse(fields);
  if (!parsed.success) throw validationProblem(parsed.error, "form fields");
  const input = parsed.data;
  if (input.scope === "global" && !isOwner(c.get("principal"))) {
    throw new ApiProblem("forbidden", GLOBAL_LIBRARY_FORBIDDEN);
  }
  assertBrandInScope(c, input.brandId);
  const db = createDb(c.env.DB);
  await requireBrand(db, input.brandId);
  const asset = await storeAsset(c.env, db, {
    file,
    brandId: input.brandId,
    kind: "audio",
    source: "upload",
    durationMs: input.durationMs,
    allowedDefaultKinds: AUDIO_ONLY,
  });
  const now = new Date();
  const [track] = await db
    .insert(musicTracks)
    .values({
      id: newId(),
      brandId: input.scope === "global" ? null : input.brandId,
      assetId: asset.id,
      title: input.title?.trim() || titleFromFile(asset.originalFilename),
      moods: parseMoods(input.moods),
      tempo: input.tempo ?? null,
      bpm: null,
      durationMs: input.durationMs ?? null,
      license: input.license?.trim() ?? "",
      origin: "upload",
      analysisStatus: "pending",
      analysisNote: null,
      analyzedAt: null,
      createdAt: now,
      updatedAt: now,
    })
    .returning();
  if (!track) throw new Error("insert returned no row");
  await queueAnalysis(c.env, track);
  return c.json(toMusicTrack(track, asset, true), 201);
});

export const musicRoutes = router
  .openapi(
    createRoute({
      method: "get",
      path: "/api/music/tracks",
      tags,
      summary: "The music library: general tracks and brands' own (newest first)",
      description:
        "With `brandId`: that brand's tracks and the general ones. Without: the general tracks and " +
        "every brand the caller may see (an admin: its brands). `scope` narrows to one of the two. " +
        "`canManage` says what the caller may change; `generationEnabled` whether music " +
        "generation is switched on (Ayarlar → Yapay zekâ).",
      request: { query: MusicTrackListQuery },
      responses: { 200: json(MusicTrackList, "The tracks."), 400: errors[400], 404: errors[404] },
    }),
    async (c) => {
      const { brandId, scope } = c.req.valid("query");
      const db = createDb(c.env.DB);
      const brandIds = await listBrands(c, db, brandId);
      const rows = await listTracks(db, { scope, brandIds });
      return c.json(
        {
          items: rows.map((r) => toMusicTrack(r.track, r.asset, mayManageTrack(c, r.track))),
          generationEnabled: await generationEnabled(db),
          canManageGlobal: isOwner(c.get("principal")),
        },
        200,
      );
    },
  )
  .openapi(
    createRoute({
      method: "get",
      path: "/api/music/tracks/{id}",
      tags,
      summary: "One track of the music library",
      request: { params: IdParams },
      responses: { 200: json(MusicTrack, "The track."), 404: errors[404] },
    }),
    async (c) => {
      const db = createDb(c.env.DB);
      const { track, asset } = await loadTrack(db, c.req.valid("param").id, c);
      return c.json(toMusicTrack(track, asset, mayManageTrack(c, track)), 200);
    },
  )
  .openapi(
    createRoute({
      method: "patch",
      path: "/api/music/tracks/{id}",
      tags,
      summary: "Change a track's title, moods, tempo or licence note",
      description:
        "Only the fields sent change. The owner may change every track; an admin its brands' " +
        "tracks (a general track is 403).",
      request: { params: IdParams, body: jsonBody(MusicTrackUpdate) },
      responses: {
        200: json(MusicTrack, "Saved."),
        400: errors[400],
        403: forbidden,
        404: errors[404],
      },
    }),
    async (c) => {
      assertMayManageMusic(c);
      const input = c.req.valid("json");
      const db = createDb(c.env.DB);
      const { track, asset } = await loadTrack(db, c.req.valid("param").id, c);
      if (!mayManageTrack(c, track)) throw new ApiProblem("forbidden", GLOBAL_LIBRARY_FORBIDDEN);
      const patch: Partial<MusicTrackRow> = {};
      if (input.title !== undefined) patch.title = input.title;
      if (input.moods !== undefined) patch.moods = parseMoods(input.moods.join(","));
      if (input.tempo !== undefined) patch.tempo = input.tempo;
      if (input.license !== undefined) patch.license = input.license;
      if (Object.keys(patch).length === 0) return c.json(toMusicTrack(track, asset, true), 200);
      const [row] = await db
        .update(musicTracks)
        .set({ ...patch, updatedAt: new Date() })
        .where(eq(musicTracks.id, track.id))
        .returning();
      return c.json(toMusicTrack(row ?? track, asset, true), 200);
    },
  )
  .openapi(
    createRoute({
      method: "delete",
      path: "/api/music/tracks/{id}",
      tags,
      summary: "Remove a track from the music library",
      description:
        "The track leaves the library and its file goes to the media trash (purged later like any " +
        "file). Reels already rendered keep their sound; re-rendering one notes that the music " +
        "is gone. Same rights as PATCH.",
      request: { params: IdParams },
      responses: { 204: { description: "Removed." }, 403: forbidden, 404: errors[404] },
    }),
    async (c) => {
      assertMayManageMusic(c);
      const db = createDb(c.env.DB);
      const { track } = await loadTrack(db, c.req.valid("param").id, c);
      if (!mayManageTrack(c, track)) throw new ApiProblem("forbidden", GLOBAL_LIBRARY_FORBIDDEN);
      const now = new Date();
      await db.batch([
        db.delete(musicTracks).where(eq(musicTracks.id, track.id)),
        db
          .update(assets)
          .set({ deletedAt: now })
          .where(and(eq(assets.id, track.assetId), isNull(assets.deletedAt))),
      ]);
      return c.body(null, 204);
    },
  )
  .openapi(
    createRoute({
      method: "get",
      path: "/api/music/tracks/{id}/content",
      tags,
      summary: "Stream a track (for listening)",
      description:
        "Like `/api/assets/{id}/content` (Range, If-None-Match), for every track the caller may " +
        "see: an admin also hears the general tracks, whose files are another brand's media.",
      request: { params: IdParams },
      responses: {
        200: {
          description: "The audio bytes.",
          content: {
            "application/octet-stream": { schema: z.string().meta({ format: "binary" }) },
          },
        },
        206: { description: "Partial content (Range request)." },
        304: { description: "Not modified." },
        404: errors[404],
        416: { description: "Range not satisfiable." },
      },
    }),
    async (c) => {
      const db = createDb(c.env.DB);
      const { asset } = await loadTrack(db, c.req.valid("param").id, c);
      return serveAssetContent(c, asset);
    },
  )
  .openapi(
    createRoute({
      method: "post",
      path: "/api/music/generate",
      tags,
      summary: "Make a track with ElevenLabs Music (music.generate job)",
      description:
        "Only while the owner has music generation switched on (`AiPreferences.musicGeneration`, " +
        "off by default; 409 otherwise) — the worker also needs an ElevenLabs key. Paid: within " +
        "the monthly budget and the brand's cap (409 `brand_budget_exhausted`). `scope: global` " +
        "(the owner only) adds it to the general library.",
      request: { body: jsonBody(MusicGenerateRequest) },
      responses: {
        202: json(Job, "Queued."),
        400: errors[400],
        403: forbidden,
        404: errors[404],
        409: errors[409],
      },
    }),
    async (c) => {
      assertMayManageMusic(c);
      const input = c.req.valid("json");
      if (input.scope === "global" && !isOwner(c.get("principal"))) {
        throw new ApiProblem("forbidden", GLOBAL_LIBRARY_FORBIDDEN);
      }
      assertBrandInScope(c, input.brandId);
      const db = createDb(c.env.DB);
      await requireBrand(db, input.brandId);
      if (!(await generationEnabled(db))) {
        throw new ApiProblem(
          "conflict",
          "Müzik üretimi kapalı. Süper admin Ayarlar → Yapay zekâ'dan açabilir (ElevenLabs, ücretli).",
        );
      }
      const job = await createJob(
        c.env,
        {
          type: "music.generate",
          ...(input.scope === "brand" ? { brandId: input.brandId } : {}),
          payload: {
            trackBrandId: input.scope === "brand" ? input.brandId : null,
            assetBrandId: input.brandId,
            mood: input.mood,
            tempo: input.tempo,
            durationSec: input.durationSec,
            ...(input.title ? { title: input.title } : {}),
          },
          maxAttempts: 1,
        },
        { allowInternal: true },
      );
      return c.json(job, 202);
    },
  )
  // --- the worker -------------------------------------------------------------------------------
  .openapi(
    createRoute({
      method: "get",
      path: "/api/worker/music/tracks",
      tags,
      security,
      summary: "Tracks a reel of the brand may use (worker only)",
      description:
        "The general tracks and the brand's own (every track without `brandId`), measured or " +
        "not; whether generation is on; whether the brand's empty-library note was shown.",
      request: { query: WorkerMusicLibraryQuery },
      responses: { 200: json(WorkerMusicLibrary, "The library.") },
    }),
    async (c) => {
      const { brandId } = c.req.valid("query");
      const db = createDb(c.env.DB);
      const rows = await listTracks(db, { scope: "all", brandIds: brandId ? [brandId] : null });
      const notice = brandId
        ? await db.query.musicNotices.findFirst({ where: eq(musicNotices.brandId, brandId) })
        : undefined;
      return c.json(
        {
          items: rows.map((r) => toMusicTrack(r.track, r.asset, false)),
          generationEnabled: await generationEnabled(db),
          emptyNoticeShown: Boolean(notice),
        },
        200,
      );
    },
  )
  .openapi(
    createRoute({
      method: "get",
      path: "/api/worker/music/tracks/{id}",
      tags,
      security,
      summary: "One track (worker only)",
      request: { params: IdParams },
      responses: { 200: json(MusicTrack, "The track."), 404: errors[404] },
    }),
    async (c) => {
      const db = createDb(c.env.DB);
      const { track, asset } = await loadTrack(db, c.req.valid("param").id);
      return c.json(toMusicTrack(track, asset, false), 200);
    },
  )
  .openapi(
    createRoute({
      method: "post",
      path: "/api/worker/music/tracks",
      tags,
      security,
      summary: "Add a file the worker made (a generated track) to the library (worker only)",
      description:
        "The audio asset must exist; a brand track's file must be that brand's media. Without " +
        "`analyzed` a `music.analyze` job measures it.",
      request: { body: jsonBody(WorkerMusicTrackCreate) },
      responses: { 201: json(MusicTrack, "Added."), 400: errors[400], 404: errors[404] },
    }),
    async (c) => {
      const input = c.req.valid("json");
      const db = createDb(c.env.DB);
      const asset = await requireAsset(db, input.assetId);
      if (asset.kind !== "audio" || asset.deletedAt) {
        throw badRequest("assetId is not an audio file of the media", [
          { path: "assetId", message: "an audio asset (not in the trash) is required" },
        ]);
      }
      if (input.brandId !== null && input.brandId !== asset.brandId) {
        throw badRequest("a brand track's file must be that brand's media", [
          { path: "brandId", message: `asset ${asset.id} belongs to brand ${asset.brandId}` },
        ]);
      }
      const now = new Date();
      const [track] = await db
        .insert(musicTracks)
        .values({
          id: newId(),
          brandId: input.brandId,
          assetId: asset.id,
          title: input.title,
          moods: parseMoods(input.moods.join(",")),
          tempo: input.tempo ?? tempoFromBpm(input.bpm),
          bpm: input.bpm,
          durationMs: input.durationMs,
          license: input.license,
          origin: input.origin,
          analysisStatus: input.analyzed ? "done" : "pending",
          analysisNote: null,
          analyzedAt: input.analyzed ? now : null,
          createdAt: now,
          updatedAt: now,
        })
        .returning();
      if (!track) throw new Error("insert returned no row");
      if (!input.analyzed) await queueAnalysis(c.env, track);
      return c.json(toMusicTrack(track, asset, false), 201);
    },
  )
  .openapi(
    createRoute({
      method: "put",
      path: "/api/worker/music/tracks/{id}/analysis",
      tags,
      security,
      summary: "Store a track's measured length and BPM (worker only)",
      description:
        "A track without a tempo the owner chose gets one from the BPM (slow < 92 ≤ medium < 118 " +
        "≤ fast).",
      request: { params: IdParams, body: jsonBody(WorkerMusicAnalysisPut) },
      responses: { 200: json(MusicTrack, "Stored."), 400: errors[400], 404: errors[404] },
    }),
    async (c) => {
      const input = c.req.valid("json");
      const db = createDb(c.env.DB);
      const { track, asset } = await loadTrack(db, c.req.valid("param").id);
      const now = new Date();
      const [row] = await db
        .update(musicTracks)
        .set({
          analysisStatus: input.status,
          analysisNote: input.note?.trim() || null,
          analyzedAt: now,
          bpm: input.bpm,
          durationMs: input.durationMs ?? track.durationMs,
          tempo: track.tempo ?? tempoFromBpm(input.bpm),
          updatedAt: now,
        })
        .where(eq(musicTracks.id, track.id))
        .returning();
      return c.json(toMusicTrack(row ?? track, asset, false), 200);
    },
  )
  .openapi(
    createRoute({
      method: "post",
      path: "/api/worker/music/empty-notice",
      tags,
      security,
      summary: "Record the brand's 'music library is empty' note (worker only)",
      description: "`first` is true only for the brand's first call: the note is shown once.",
      request: { body: jsonBody(WorkerMusicEmptyNotice) },
      responses: {
        200: json(WorkerMusicEmptyNoticeResult, "Whether this was the first time."),
        404: errors[404],
      },
    }),
    async (c) => {
      const { brandId } = c.req.valid("json");
      const db = createDb(c.env.DB);
      await requireBrand(db, brandId);
      const inserted = await db
        .insert(musicNotices)
        .values({ brandId, emptyNoticeAt: new Date() })
        .onConflictDoNothing()
        .returning();
      return c.json({ first: inserted.length > 0 }, 200);
    },
  );
