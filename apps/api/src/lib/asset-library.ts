import { TEMPORARY_ASSET_PREFIX } from "@studio/contract";
import { type SQL, sql } from "drizzle-orm";

/**
 * A temporary file (contract `isTemporaryAsset`: generated, named `gecici-…`): what the post
 * editor's AI tools hand a job and what the job answers before the editor takes it into its
 * document. Never a person's upload (`source = upload`). The prefix is a constant without quotes.
 */
const TEMPORARY_SQL = `("assets"."source" = 'generated' and coalesce("assets"."original_filename", '') glob '${TEMPORARY_ASSET_PREFIX}*')`;

/** True for a temporary file (the purge's sweep). */
export function temporaryAssetCondition(): SQL {
  return sql.raw(TEMPORARY_SQL);
}

/** Every file but the temporary ones (`GET /api/assets` lists, the canvas save's reuse). */
export function notTemporaryAssetCondition(): SQL {
  return sql.raw(`not ${TEMPORARY_SQL}`);
}

/*
 * The brand's library (`GET /api/assets?library=true`, V-08 / V-17): the files a person picks
 * from — uploads, ingested files, AI pictures — without what Studio itself writes out of a post.
 * Every canvas save stores a PNG per frame and a `post.wecra` bundle as assets of the brand;
 * renders, exports and publish copies follow. Listed newest first they pushed the user's own
 * photos out of the Media page and every picker.
 *
 * A file is left out only when Studio made it (`source = generated`, never an upload or an
 * ingested file: a photo used in a slot is referenced from the slide HTML, not here) and it is
 *  - a document, video or audio file (canvas bundles, PDF exports, rendered reels, voice-overs:
 *    Studio generates no other files of those kinds), or
 *  - a post version's or a template's rendered slide or canvas document (the foreign keys), or
 *  - named like one of Studio's own outputs (an unreferenced render: replaced, an export, a
 *    publish copy, a device frame, a canvas render whose version was never stored).
 * AI pictures (`ai-image-…`) match none of these and stay.
 */

/** File names (GLOB, case-sensitive) of generated pictures that are post outputs. */
export const GENERATED_OUTPUT_NAMES = [
  "kare-[0-9]*.png", // canvas save, one per frame (post-editor/wecra/save.ts)
  "*-v[0-9]*-[0-9]*.jpg", // render handler: slide render
  "*-v[0-9]*-[0-9]*.png", // render handler: PNG export
  "kontrol-v[0-9]*", // checks pipeline: re-rendered slide
  "ig-1440-slide-*", // publish copies (local mode)
  "ig-jpeg-slide-*",
  "slide-[0-9]*-[0-9]*.*",
  "sablon-*", // template fill render
  "*-svg-[0-9]*.jpg", // svg engine render
  "*-kod-[0-9]*.jpg", // code engine render
  "*-kapak.jpg", // reel cover
  "tuval-kopya.*", // a canvas picture the brand already had (migration 0170)
  "tuval-onizleme.*", // a canvas picture's low-res copy (post-editor/wecra/save.ts)
  "cihaz-cercevesi-*", // device frame picture (worker/device-frames.ts)
  "sistem-fontu--*", // a Mac font copied for the cloud worker (worker/fonts/mirror.ts)
] as const;

const quote = (s: string) => `'${s.replace(/'/g, "''")}'`;

/**
 * True for assets that belong in the library. Correlated `exists` lookups on indexed columns
 * (content_version_slides_asset_idx, content_version_documents_asset_idx,
 * content_template_slides_asset_idx, content_templates_document_idx); evaluated only for
 * generated rows.
 */
export function libraryAssetCondition(): SQL {
  const names = GENERATED_OUTPUT_NAMES.map(
    (p) => `coalesce("assets"."original_filename", '') glob ${quote(p)}`,
  ).join(" or ");
  // Music library tracks have their own list (Medya → Müzik, /api/music/tracks); a general
  // track's file would otherwise show in the media of the brand it was uploaded to.
  return sql.raw(
    `(not exists (select 1 from "music_tracks" mt where mt."asset_id" = "assets"."id") and ` +
      `not ("assets"."source" = 'generated' and (` +
      `"assets"."kind" in ('document', 'video', 'audio')` +
      ` or exists (select 1 from "content_version_slides" s where s."rendered_asset_id" = "assets"."id")` +
      ` or exists (select 1 from "content_version_documents" d where d."asset_id" = "assets"."id")` +
      ` or exists (select 1 from "content_template_slides" ts where ts."rendered_asset_id" = "assets"."id")` +
      ` or exists (select 1 from "content_templates" t where t."document_asset_id" = "assets"."id")` +
      ` or ${names})))`,
  );
}
