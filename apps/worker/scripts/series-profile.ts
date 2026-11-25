/**
 * Faz S7 (docs/PLAN-2026-11-25-seri-instagram.md): a brand's series profile computed offline from
 * a copy of the live data — families, rhythm, the next post's place — and which recent drafts
 * break the series. Read-only: the API's D1 database and R2 index are copied to a temporary
 * folder first (with their WAL files), the pictures read are copied there too; nothing is
 * written under the live folder. No paid call: image-only posts are read from their pixels.
 *
 *   pnpm --filter @studio/worker exec tsx scripts/series-profile.ts [--brand gituar]
 *     [--state "~/Library/Application Support/Studio/api/state/v3"] [--drafts-since 2026-11-24]
 */
import { copyFileSync, existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  assignSeriesFamily,
  type ContentStatus,
  type ContentType,
  SERIES_GROUND_LABEL,
  type SeriesPostFeatures,
  seriesSlot,
  seriesSlotBreaks,
} from "@studio/contract";
import {
  categoryFromTitle,
  imageStats,
  postFeatures,
} from "../src/generate/craft/series-features.ts";
import {
  computeSeriesProfile,
  coverSlide,
  type RawSeriesPost,
} from "../src/generate/craft/series-profile-build.ts";

function arg(name: string, fallback: string): string {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? (process.argv[i + 1] as string) : fallback;
}

const STATE = arg(
  "state",
  path.join(homedir(), "Library/Application Support/Studio/api/state/v3"),
).replace(/^~(?=\/)/, homedir());
const BRAND = arg("brand", "gituar");
const DRAFTS_SINCE = Date.parse(`${arg("drafts-since", "2026-11-24")}T00:00:00Z`);

/** Copies the one non-metadata sqlite of a miniflare folder (and its WAL files) to `dir`. */
function copyDb(folder: string, dir: string, name: string): string {
  const file = readdirSync(folder).find((f) => f.endsWith(".sqlite") && f !== "metadata.sqlite");
  if (!file) throw new Error(`no database in ${folder}`);
  const out = path.join(dir, `${name}.sqlite`);
  copyFileSync(path.join(folder, file), out);
  for (const ext of ["-wal", "-shm"])
    if (existsSync(path.join(folder, file + ext)))
      copyFileSync(path.join(folder, file + ext), out + ext);
  return out;
}

const tmp = mkdtempSync(path.join(tmpdir(), "studio-series-"));
try {
  const d1 = new DatabaseSync(copyDb(path.join(STATE, "d1/miniflare-D1DatabaseObject"), tmp, "d1"));
  const r2 = new DatabaseSync(copyDb(path.join(STATE, "r2/miniflare-R2BucketObject"), tmp, "r2"));
  const brand = d1.prepare("select id, name from brands where slug = ?").get(BRAND) as
    | { id: string; name: string }
    | undefined;
  if (!brand) throw new Error(`brand ${BRAND} not found`);

  type Row = {
    id: string;
    type: ContentType;
    status: ContentStatus;
    title: string;
    caption: string;
    brief: string;
    created_at: number;
    updated_at: number;
    approved_at: number | null;
    deleted_at: number | null;
    version_id: string | null;
    version: number | null;
    design: string | null;
  };
  const rows = d1
    .prepare(
      `select c.id, c.type, c.status, c.title, c.caption, c.brief, c.created_at, c.updated_at,
              c.approved_at, c.deleted_at, v.id as version_id, v.version, v.design
         from contents c left join content_versions v on v.id = c.current_version_id
        where c.brand_id = ?`,
    )
    .all(brand.id) as Row[];
  const slidesOf = d1.prepare(
    "select html, width, height, rendered_asset_id from content_version_slides where version_id = ? order by position",
  );
  const scheduleOf = d1.prepare(
    "select min(coalesce(published_at, scheduled_at)) as at from schedules where content_id = ? and status != 'cancelled'",
  );
  const pillarOf = d1.prepare("select pillar from plan_items where content_id = ? limit 1");
  const assetKey = d1.prepare("select object_key from assets where id = ?");
  const blobOf = r2.prepare("select blob_id from _mf_objects where key = ?");

  const image = async (assetId: string): Promise<Uint8Array | null> => {
    const key = (assetKey.get(assetId) as { object_key?: string } | undefined)?.object_key;
    const blob = key ? (blobOf.get(key) as { blob_id?: string } | undefined)?.blob_id : undefined;
    if (!blob) return null;
    const src = path.join(STATE, "r2/studio-media/blobs", blob);
    if (!existsSync(src)) return null;
    const copy = path.join(tmp, `${assetId}.bin`);
    copyFileSync(src, copy);
    return new Uint8Array(await readFile(copy));
  };

  const raw = (r: Row): RawSeriesPost | null => {
    if (!r.version_id || r.version == null) return null;
    const slides = (
      slidesOf.all(r.version_id) as {
        html: string;
        width: number;
        height: number;
        rendered_asset_id: string | null;
      }[]
    ).map((s) => ({
      html: s.html,
      width: s.width,
      height: s.height,
      renderedAssetId: s.rendered_asset_id,
    }));
    const scheduled = (scheduleOf.get(r.id) as { at: number | null } | undefined)?.at ?? null;
    const at = scheduled ?? r.approved_at ?? r.updated_at;
    let archetype: string | null = null;
    try {
      archetype = r.design
        ? ((JSON.parse(r.design) as { archetype?: string }).archetype ?? null)
        : null;
    } catch {
      archetype = null;
    }
    return {
      contentId: r.id,
      version: r.version,
      title: r.title,
      type: r.type,
      status: r.status,
      at: new Date(at).toISOString(),
      dated: scheduled != null,
      caption: r.caption || null,
      pillar: (pillarOf.get(r.id) as { pillar: string | null } | undefined)?.pillar ?? null,
      archetype,
      slides,
    };
  };

  const series = rows
    .filter(
      (r) =>
        !r.deleted_at && ["approved", "scheduled", "publishing", "published"].includes(r.status),
    )
    .flatMap((r) => raw(r) ?? []);
  const built = await computeSeriesProfile(series, { image });
  const profile = built.profile;
  const label = (g: SeriesPostFeatures["ground"]) => (g ? SERIES_GROUND_LABEL[g] : "?");
  const familyName = (id: string | null) =>
    id ? (profile.families.find((f) => f.id === id)?.name ?? id) : "—";

  console.log(`# ${brand.name}: seri profili (salt okunur kopya: ${tmp})`);
  console.log(
    `\n${profile.stats.posts} feed postu (${built.measured} tasarımından ölçüldü, ${built.pixels} görselin piksellerinden; görü modeli çağrılmadı); zemini bilinmeyen: ${profile.stats.unknown}.`,
  );
  console.log("\n## Zaman sırası");
  for (const p of profile.posts)
    console.log(
      `  ${p.at.slice(0, 10)}  ${label(p.ground).padEnd(8)} ${p.device?.present ? "📱" : p.device ? "  " : "? "} ${familyName(p.family).padEnd(34)} ${p.title}`,
    );
  console.log("\n## Aileler");
  for (const f of profile.families) {
    console.log(`- ${f.name} [${f.id}] — ${f.count} post (%${Math.round(f.share * 100)})`);
    for (const r of f.rules) console.log(`    · ${r}`);
    console.log(`    · Örnekler: ${f.examples.map((e) => e.title).join(" | ")}`);
  }
  console.log("\n## Ritim (yalnızca güvenilir desenler)");
  for (const r of profile.rhythm)
    console.log(`- ${r.text} [${r.id}, güven ${r.confidence}, ${r.matches}/${r.checked}]`);
  const next = seriesSlot(profile, { type: "post" });
  console.log(
    `\n## Sıradaki post (tarihsiz): #${next?.position} — zemin ${next?.ground ? label(next.ground.value) : "serbest"}${next?.ground?.color ? ` (${next.ground.color})` : ""}; önceki: ${next?.previous?.title ?? "—"} (${label(next?.previous?.ground ?? null)})`,
  );

  // The drafts made together (one batch): consecutive places after the last post.
  const drafts = rows
    .filter(
      (r) =>
        r.created_at >= DRAFTS_SINCE &&
        (r.type === "post" || r.type === "carousel") &&
        !categoryFromTitle(r.title) &&
        !/^\d/.test(r.title),
    )
    .sort((a, b) => a.created_at - b.created_at || a.id.localeCompare(b.id));
  console.log(
    `\n## ${drafts.length} yeni taslak (${new Date(DRAFTS_SINCE).toISOString().slice(0, 10)} sonrası, numarasız) — toplu üretimde ardışık yerler`,
  );
  let broken = 0;
  for (const [i, r] of drafts.entries()) {
    const p = raw(r);
    if (!p) {
      console.log(`  ${String(i + 1).padStart(2)}. ${r.title}: sürüm yok`);
      continue;
    }
    const cover = coverSlide(p);
    const asset = p.slides[0]?.renderedAssetId ?? null;
    const bytes = !cover && asset ? await image(asset) : null;
    const stats = bytes ? await imageStats(bytes) : null;
    const f = postFeatures({
      contentId: p.contentId,
      version: p.version,
      title: p.title,
      type: p.type,
      status: p.status,
      at: p.at,
      dated: false,
      slides: p.slides.length,
      thumbnailAssetId: asset,
      archetype: p.archetype,
      caption: p.caption,
      measured: cover?.slide ?? null,
      facts: cover?.facts ?? null,
      image: stats,
      categories: profile.categories,
    });
    const family = assignSeriesFamily(f, profile.families);
    const slot = seriesSlot(profile, {
      type: p.type,
      before: i,
      category: f.category,
      text: `${p.title} ${r.brief}`,
    });
    const breaks = slot ? seriesSlotBreaks(slot, { ...f, family }) : [];
    if (breaks.length) broken++;
    console.log(
      `  ${String(i + 1).padStart(2)}. #${slot?.position} ${r.title}${r.deleted_at ? " (silinmiş)" : ""} — kategori ${f.category ?? "?"}${f.categorySource ? ` (${f.categorySource})` : ""}; zemin ${label(f.ground)}${f.groundColor ? ` ${f.groundColor}` : ""}, beklenen ${slot?.ground ? label(slot.ground.value) : "serbest"}; aile ${familyName(family)}, beklenen ${slot?.family?.name ?? "serbest"}${f.device?.present ? "; telefon çerçeveli" : ""}`,
    );
    console.log(`      ${breaks.length ? `UYMUYOR: ${breaks.join("; ")}` : "uyuyor"}`);
  }
  console.log(`\n${broken} / ${drafts.length} taslak seriyi bozuyor.`);
  d1.close();
  r2.close();
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
