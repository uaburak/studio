/**
 * The only facts the chat model sees: the customer's own brand, built here from the mirrored
 * tables (plan §4 fields only). Never other brands, never anything from the Mac beyond the mirror.
 */

const STATUS: Record<string, string> = {
  in_review: "onay bekliyor",
  approved: "onaylandı",
  scheduled: "planlandı",
  published: "yayınlandı",
};
const TYPE: Record<string, string> = {
  post: "gönderi",
  carousel: "kaydırmalı",
  story: "hikâye",
  reel: "Reels",
};

const MAX_CONTEXT_CHARS = 14_000;
const CAPTION_CHARS = 400;

const dateTr = (iso: string) =>
  new Intl.DateTimeFormat("tr-TR", {
    timeZone: "Europe/Istanbul",
    weekday: "long",
    day: "numeric",
    month: "long",
    hour: "2-digit",
    minute: "2-digit",
  }).format(new Date(iso));

const dayTr = (day: string) => {
  const [y, m, d] = day.split("-").map(Number);
  return new Intl.DateTimeFormat("tr-TR", {
    timeZone: "UTC",
    weekday: "long",
    day: "numeric",
    month: "long",
  }).format(new Date(Date.UTC(y ?? 1970, (m ?? 1) - 1, d ?? 1)));
};

export async function brandContext(db: D1Database, brandId: string, now = Date.now()) {
  const brand = await db
    .prepare("SELECT name FROM portal_brands WHERE id = ?")
    .bind(brandId)
    .first<{ name: string }>();
  const [plans, items, posts] = await Promise.all([
    db
      .prepare(
        "SELECT id, title, period_start, period_end FROM portal_plans WHERE brand_id = ? ORDER BY period_start DESC LIMIT 6",
      )
      .bind(brandId)
      .all<{ id: string; title: string; period_start: string; period_end: string }>(),
    db
      .prepare(
        `SELECT i.plan_id, i.date, i.platforms, i.content_type, i.title, i.summary
         FROM portal_plan_items i JOIN portal_plans p ON p.id = i.plan_id
         WHERE p.brand_id = ? ORDER BY i.plan_id, i.position`,
      )
      .bind(brandId)
      .all<{
        plan_id: string;
        date: string | null;
        platforms: string;
        content_type: string;
        title: string;
        summary: string | null;
      }>(),
    db
      .prepare(
        `SELECT title, caption, status, platforms, type, scheduled_at, published_at FROM portal_posts
         WHERE brand_id = ? ORDER BY COALESCE(published_at, scheduled_at) DESC LIMIT 60`,
      )
      .bind(brandId)
      .all<{
        title: string;
        caption: string;
        status: string;
        platforms: string;
        type: string;
        scheduled_at: string | null;
        published_at: string | null;
      }>(),
  ]);

  const lines: string[] = [
    `Marka: ${brand?.name ?? brandId}`,
    `Bugün: ${dateTr(new Date(now).toISOString())} (Türkiye saati)`,
    "",
    "PLANLAR:",
  ];
  if (plans.results.length === 0) lines.push("- Onaylanmış plan yok.");
  for (const p of plans.results) {
    lines.push(`- "${p.title || "Plan"}" (${dayTr(p.period_start)} – ${dayTr(p.period_end)})`);
    for (const i of items.results.filter((x) => x.plan_id === p.id)) {
      const platforms = (JSON.parse(i.platforms) as string[]).join(", ");
      lines.push(
        `  • ${i.date ? dayTr(i.date) : "tarih yok"} · ${TYPE[i.content_type] ?? i.content_type} · ${platforms} · ${i.title}${i.summary ? ` — ${i.summary}` : ""}`,
      );
    }
  }
  lines.push("", "POSTLAR:");
  if (posts.results.length === 0) lines.push("- Henüz post yok.");
  for (const p of posts.results) {
    const when = p.published_at ?? p.scheduled_at;
    const platforms = (JSON.parse(p.platforms) as string[]).join(", ");
    const caption = p.caption.replace(/\s+/g, " ").slice(0, CAPTION_CHARS);
    lines.push(
      `- ${p.title || "Başlıksız"} · ${STATUS[p.status] ?? p.status} · ${when ? dateTr(when) : "tarih yok"} · ${TYPE[p.type] ?? p.type} · ${platforms}${caption ? ` · Metin: ${caption}` : ""}`,
    );
  }
  let text = lines.join("\n");
  if (text.length > MAX_CONTEXT_CHARS) text = `${text.slice(0, MAX_CONTEXT_CHARS)}\n…`;
  return { brandName: brand?.name ?? brandId, text };
}
