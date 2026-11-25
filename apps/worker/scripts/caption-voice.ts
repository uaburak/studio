/**
 * Faz I3 (docs/PLAN-2026-11-25-seri-instagram.md): a brand's caption voice computed offline from
 * a copy of the live data — overall, per series family and per category, with the exemplary
 * captions (the best-performing ones when statistics exist) — and the `<caption_voice>` block the
 * next post's caption would get. Read-only: the API's D1 database is copied to a temporary folder
 * first (with its WAL files); nothing is written under the live folder. No paid call: the model
 * summary is left out.
 *
 * The posts, their families and categories are the stored series profile's (the worker's
 * `brand.series_profile` job wrote it); the captions and the statistics are read from the copy.
 *
 *   pnpm --filter @studio/worker exec tsx scripts/caption-voice.ts [--brand gituar]
 *     [--state "~/Library/Application Support/Studio/api/state/v3"] [--block]
 */
import { copyFileSync, existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  type CaptionVoiceStats,
  captionVoiceBlock,
  captionVoiceLines,
  captionVoiceTarget,
  type InsightMetrics,
  SeriesProfileData,
  SeriesSettings,
  seriesCaptionVoice,
  seriesSlot,
} from "@studio/contract";

function arg(name: string, fallback: string): string {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? (process.argv[i + 1] as string) : fallback;
}

const STATE = arg(
  "state",
  path.join(homedir(), "Library/Application Support/Studio/api/state/v3"),
).replace(/^~(?=\/)/, homedir());
const BRAND = arg("brand", "gituar");
const BLOCK = process.argv.includes("--block");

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

function sumMetrics(rows: readonly string[]): InsightMetrics {
  const out: Record<string, number> = {};
  for (const raw of rows) {
    try {
      for (const [k, v] of Object.entries(JSON.parse(raw) as Record<string, unknown>))
        if (typeof v === "number") out[k] = (out[k] ?? 0) + v;
    } catch {
      // unreadable row: skipped
    }
  }
  return out as InsightMetrics;
}

function printVoice(title: string, v: CaptionVoiceStats): void {
  console.log(`\n### ${title} — ${v.captioned} açıklama (${v.posts} post)`);
  for (const line of captionVoiceLines(v)) console.log(`  · ${line}`);
  if (v.familyMix?.length)
    console.log(`  · Aileler: ${v.familyMix.map((m) => `${m.key} ${m.count}`).join(", ")}`);
  console.log("  Örnek açıklamalar:");
  for (const e of v.exemplars) {
    const why =
      e.metric === "rate"
        ? `etkileşim oranı ${(Number(e.score) * 100).toFixed(1)}%`
        : e.metric === "interactions"
          ? `etkileşim puanı ${e.score}`
          : "en yeni";
    const text = e.caption.replace(/\s*\n\s*/g, " ⏎ ");
    console.log(
      `    - [${e.at.slice(0, 10)}, ${why}] ${text.slice(0, 160)}${text.length > 160 ? "…" : ""}`,
    );
  }
}

const tmp = mkdtempSync(path.join(tmpdir(), "studio-voice-"));
try {
  const d1 = new DatabaseSync(copyDb(path.join(STATE, "d1/miniflare-D1DatabaseObject"), tmp, "d1"));
  const brand = d1.prepare("select id, name from brands where slug = ?").get(BRAND) as
    | { id: string; name: string }
    | undefined;
  if (!brand) throw new Error(`brand ${BRAND} not found`);
  const row = d1
    .prepare("select profile, settings from brand_series_profiles where brand_id = ?")
    .get(brand.id) as { profile: string | null; settings: string | null } | undefined;
  const parsed = row?.profile ? SeriesProfileData.safeParse(JSON.parse(row.profile)) : null;
  if (!parsed?.success)
    throw new Error("no stored series profile: run the brand.series_profile job first");
  const profile = parsed.data;
  const settings = SeriesSettings.parse(row?.settings ? JSON.parse(row.settings) : {});

  const captionOf = d1.prepare("select caption, status from contents where id = ?");
  const metricsOf = d1.prepare(
    "select metrics from post_insights where content_id = ? and status in ('ok', 'partial')",
  );
  const captions = new Map<string, string>();
  const metrics = new Map<string, InsightMetrics>();
  const statuses = new Map<string, number>();
  for (const p of profile.posts) {
    const c = captionOf.get(p.contentId) as { caption: string; status: string } | undefined;
    statuses.set(c?.status ?? "?", (statuses.get(c?.status ?? "?") ?? 0) + 1);
    if (c?.caption?.trim()) captions.set(p.contentId, c.caption);
    const m = (metricsOf.all(p.contentId) as { metrics: string }[]).map((r) => r.metrics);
    if (m.length) {
      const sum = sumMetrics(m);
      if (Object.keys(sum).length) metrics.set(p.contentId, sum);
    }
  }
  const voice = seriesCaptionVoice(profile, captions, metrics);
  const famName = (id: string) => profile.families.find((f) => f.id === id)?.name ?? id;

  console.log(`# ${brand.name}: açıklama tonu (salt okunur kopya: ${tmp}; model özeti yok)`);
  console.log(
    `\nSeri profilindeki ${profile.posts.length} post (${[...statuses].map(([s, n]) => `${s} ${n}`).join(", ")}; profil ${profile.computedAt}); açıklaması olan ${captions.size}, istatistiği okunan ${metrics.size}.`,
  );
  if (settings.disabledFamilies.length)
    console.log(`Kapalı aileler: ${settings.disabledFamilies.join(", ")}`);
  if (!voice?.overall) {
    console.log("\nAçıklaması olan post yok; ses çıkarılamadı.");
  } else {
    console.log(`\nSes özeti anahtarı (hash): ${voice.hash}`);
    printVoice("Genel", voice.overall);
    console.log("\n## Aileler");
    for (const f of profile.families) {
      const g = voice.families.find((x) => x.key === f.id);
      if (g)
        printVoice(
          `${f.name} [${f.id}]${settings.disabledFamilies.includes(f.id) ? " (kapalı)" : ""}`,
          g.voice,
        );
      else
        console.log(
          `\n### ${f.name} [${f.id}] — kendi sesi için yeterli açıklama yok (${f.count} post); genel ya da kategori sesi kullanılır`,
        );
    }
    console.log("\n## Kategoriler");
    if (!voice.categories.length) console.log("  (3+ açıklamalı kategori yok)");
    for (const c of voice.categories) printVoice(`${c.label}`, c.voice);

    const next = seriesSlot(profile, { type: "post" }, settings);
    const target = captionVoiceTarget(
      voice,
      { familyId: next?.family?.id ?? null, category: next?.category ?? null },
      settings,
    );
    console.log(
      `\n## Sıradaki post (#${next?.position ?? "?"}, aile ${next?.family ? famName(next.family.id) : "serbest"}) bu sesi alır: ${target?.scope === "family" ? `ailenin sesi (${target.familyName})` : target?.scope === "category" ? `kategorinin sesi (${target.category})` : "markanın genel sesi"}, ${target?.exemplars.length ?? 0} örnek`,
    );
    for (const f of profile.families) {
      const t = captionVoiceTarget(voice, { familyId: f.id }, settings);
      console.log(
        `  - “${f.name}” ailesine düşen post: ${t?.scope === "family" ? "kendi sesi" : t?.scope === "category" ? "kategori sesi" : "genel ses"}; örnekler: ${t?.exemplars.map((e) => e.contentId.slice(-6)).join(", ")}`,
      );
    }
    if (BLOCK && target) console.log(`\n${captionVoiceBlock(target)}`);
  }
  d1.close();
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
