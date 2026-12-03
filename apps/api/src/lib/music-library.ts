import type { MusicTrack } from "@studio/contract";
import { and, desc, eq, inArray, isNotNull, isNull, or, type SQL, sql } from "drizzle-orm";
import type { Context } from "hono";
import type { Db } from "../db/client.ts";
import type { AssetRow } from "../db/mappers.ts";
import { assets, musicTracks } from "../db/schema.ts";
import { isOwner } from "../middleware/access.ts";
import { brandAllowed, brandScopeOf, isAdminSession, outOfScope } from "./admin-scope.ts";
import { ApiProblem } from "./errors.ts";
import type { AppEnv } from "./router.ts";

/*
 * The music library's rules (contract music.ts), shared by routes/music.ts and the job check of
 * a reel's "Müziği değiştir" (routes/jobs.ts):
 *
 *   - READ: the owner (Mac, paired device, owner session) and the worker see every track; an admin
 *     sees the general tracks and its brands' tracks (another brand's track is 404, never 403);
 *     customers never reach /api/music/* (not on their allow-list, access.ts).
 *   - MANAGE (upload, tag, delete, generate): the owner every track; an admin only its brands'
 *     tracks (the general library is 403 for it); the worker token and customers never.
 *   - A reel may use a general track or a track of its own brand, nothing else.
 */

export type MusicTrackRow = typeof musicTracks.$inferSelect;

export const GLOBAL_LIBRARY_FORBIDDEN =
  "Genel müzik kütüphanesini yalnızca süper admin (sahip) yönetir; kendi markana parça ekleyebilirsin.";

const iso = (d: Date) => d.toISOString();

/** May this request change tracks at all (owner or admin; never the worker or a customer)? */
export function mayManageMusic(c: Context<AppEnv>): boolean {
  const principal = c.get("principal");
  return isOwner(principal) || (isAdminSession(principal) && brandScopeOf(c) !== null);
}

/** 403 unless `mayManageMusic`. */
export function assertMayManageMusic(c: Context<AppEnv>): void {
  if (!mayManageMusic(c)) {
    throw new ApiProblem(
      "forbidden",
      "Müzik kütüphanesini yalnızca süper admin ve marka adminleri yönetir.",
    );
  }
}

/** May the request read this track (see the header)? */
export function mayReadTrack(c: Context<AppEnv>, track: Pick<MusicTrackRow, "brandId">): boolean {
  return track.brandId === null || brandAllowed(c, track.brandId);
}

/** May the request change or delete this track? */
export function mayManageTrack(c: Context<AppEnv>, track: Pick<MusicTrackRow, "brandId">): boolean {
  if (!mayManageMusic(c)) return false;
  if (track.brandId === null) return isOwner(c.get("principal"));
  return brandAllowed(c, track.brandId);
}

export function toMusicTrack(row: MusicTrackRow, asset: AssetRow, canManage: boolean): MusicTrack {
  return {
    id: row.id,
    brandId: row.brandId,
    assetId: row.assetId,
    assetBrandId: asset.brandId,
    title: row.title,
    moods: Array.isArray(row.moods) ? row.moods : [],
    tempo: row.tempo ?? null,
    bpm: row.bpm ?? null,
    durationMs: row.durationMs ?? null,
    license: row.license,
    origin: row.origin,
    analysis: {
      status: row.analysisStatus,
      note: row.analysisNote ?? null,
      analyzedAt: row.analyzedAt ? iso(row.analyzedAt) : null,
    },
    mimeType: asset.mimeType,
    bytes: asset.bytes,
    sha256: asset.sha256,
    originalFilename: asset.originalFilename,
    canManage,
    createdAt: iso(row.createdAt),
    updatedAt: iso(row.updatedAt),
  };
}

/** A track with its file; 404 when missing, its file trashed, or out of the caller's reach. */
export async function loadTrack(
  db: Db,
  id: string,
  c?: Context<AppEnv>,
): Promise<{ track: MusicTrackRow; asset: AssetRow }> {
  const [hit] = await db
    .select({ track: musicTracks, asset: assets })
    .from(musicTracks)
    .innerJoin(assets, eq(assets.id, musicTracks.assetId))
    .where(and(eq(musicTracks.id, id), isNull(assets.deletedAt)))
    .limit(1);
  if (!hit || (c && !mayReadTrack(c, hit.track))) throw outOfScope("Müzik parçası");
  return hit;
}

/**
 * Tracks of the library, newest first: the general ones and / or the brands' own. `brandIds`
 * null = every brand (the owner, the worker); [] = none.
 */
export async function listTracks(
  db: Db,
  input: {
    scope: "all" | "global" | "brand";
    brandIds: readonly string[] | null;
    limit?: number;
  },
): Promise<{ track: MusicTrackRow; asset: AssetRow }[]> {
  const general = isNull(musicTracks.brandId);
  const own: SQL =
    input.brandIds === null
      ? isNotNull(musicTracks.brandId)
      : input.brandIds.length === 0
        ? sql`0 = 1`
        : inArray(musicTracks.brandId, [...input.brandIds]);
  const which =
    input.scope === "global" ? general : input.scope === "brand" ? own : (or(general, own) as SQL);
  return db
    .select({ track: musicTracks, asset: assets })
    .from(musicTracks)
    .innerJoin(assets, eq(assets.id, musicTracks.assetId))
    .where(and(which, isNull(assets.deletedAt)))
    .orderBy(desc(musicTracks.id))
    .limit(input.limit ?? 500);
}

/**
 * The track a reel of `brandId` may switch to (`content.render` `reel.music.trackId`): a general
 * track or one of the brand's own. Anything else answers 404 (a track of another brand is never
 * confirmed to exist).
 */
export async function assertReelMusicTrack(
  db: Db,
  trackId: string,
  brandId: string | null | undefined,
): Promise<void> {
  const [row] = await db
    .select({ brandId: musicTracks.brandId })
    .from(musicTracks)
    .innerJoin(assets, eq(assets.id, musicTracks.assetId))
    .where(and(eq(musicTracks.id, trackId), isNull(assets.deletedAt)))
    .limit(1);
  if (!row || (row.brandId !== null && row.brandId !== brandId)) {
    throw new ApiProblem("not_found", "Müzik parçası bulunamadı (bu markanın ya da genel değil).");
  }
}
