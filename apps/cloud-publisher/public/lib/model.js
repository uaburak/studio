// Müşteri paneli: saf yardımcılar (DOM yok). Arayüz (app.js) ve testler kullanır.
// Tarihler Türkiye saatine göre gösterilir; sunucudan gelen zamanlar ISO (UTC).

export const TIME_ZONE = "Europe/Istanbul";

/** @type {Record<string, string>} */
export const POST_STATUS_LABELS = {
  in_review: "Onay bekliyor",
  approved: "Onaylandı",
  scheduled: "Planlandı",
  published: "Yayınlandı",
};

/** @type {Record<string, string>} */
export const CONTENT_TYPE_LABELS = {
  post: "Gönderi",
  carousel: "Kaydırmalı",
  story: "Hikâye",
  reel: "Reels",
};

/** @type {Record<string, string>} */
export const PLATFORM_LABELS = {
  instagram: "Instagram",
  facebook: "Facebook",
  linkedin: "LinkedIn",
};

/** @param {string} status */
export const postStatusLabel = (status) => POST_STATUS_LABELS[status] ?? status;
/** @param {string} type */
export const contentTypeLabel = (type) => CONTENT_TYPE_LABELS[type] ?? type;
/** @param {string[]} platforms */
export const platformsLabel = (platforms) =>
  platforms.map((p) => PLATFORM_LABELS[p] ?? p).join(", ");

/**
 * Takvim günü (YYYY-MM-DD) Türkiye saatine göre.
 * @param {string} iso
 */
export function dayKey(iso) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: TIME_ZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date(iso));
  /** @param {string} t */
  const get = (t) => parts.find((p) => p.type === t)?.value ?? "";
  return `${get("year")}-${get("month")}-${get("day")}`;
}

/** @param {string} iso */
export function formatDateTime(iso) {
  return new Intl.DateTimeFormat("tr-TR", {
    timeZone: TIME_ZONE,
    day: "numeric",
    month: "long",
    hour: "2-digit",
    minute: "2-digit",
  }).format(new Date(iso));
}

/** "2026-12-05" → "5 Aralık" (takvim günü, saat dilimi kaydırmadan). @param {string} day */
export function formatDay(day) {
  const [y, m, d] = day.split("-").map(Number);
  return new Intl.DateTimeFormat("tr-TR", {
    timeZone: "UTC",
    day: "numeric",
    month: "long",
  }).format(new Date(Date.UTC(y ?? 1970, (m ?? 1) - 1, d ?? 1)));
}

/** @param {string} start @param {string} end */
export function formatPeriod(start, end) {
  return `${formatDay(start)} – ${formatDay(end)}`;
}

/**
 * Postun takvimde durduğu an: yayınlandıysa yayın, değilse planlı zaman.
 * @param {{ publishedAt: string | null, scheduledAt: string | null }} post
 */
export const postWhen = (post) => post.publishedAt ?? post.scheduledAt;

/**
 * Postları Türkiye saatine göre güne böler.
 * @template {{ publishedAt: string | null, scheduledAt: string | null }} T
 * @param {T[]} posts
 * @returns {Map<string, T[]>}
 */
export function groupByDay(posts) {
  /** @type {Map<string, T[]>} */
  const out = new Map();
  for (const post of posts) {
    const when = postWhen(post);
    if (!when) continue;
    const key = dayKey(when);
    const list = out.get(key) ?? [];
    list.push(post);
    out.set(key, list);
  }
  for (const list of out.values()) {
    list.sort((a, b) => String(postWhen(a)).localeCompare(String(postWhen(b))));
  }
  return out;
}

/**
 * Pazartesiyle başlayan ay ızgarası: 6 hafta × 7 gün; ay dışındaki günler `inMonth: false`.
 * @param {number} year @param {number} month 1-12
 * @returns {{ day: string, date: number, inMonth: boolean }[][]}
 */
export function monthGrid(year, month) {
  const first = new Date(Date.UTC(year, month - 1, 1));
  const offset = (first.getUTCDay() + 6) % 7; // Pazartesi = 0
  const start = Date.UTC(year, month - 1, 1 - offset);
  /** @type {{ day: string, date: number, inMonth: boolean }[][]} */
  const weeks = [];
  for (let w = 0; w < 6; w++) {
    const week = [];
    for (let d = 0; d < 7; d++) {
      const date = new Date(start + (w * 7 + d) * 86_400_000);
      week.push({
        day: date.toISOString().slice(0, 10),
        date: date.getUTCDate(),
        inMonth: date.getUTCMonth() === month - 1,
      });
    }
    weeks.push(week);
  }
  return weeks;
}

/** @param {number} year @param {number} month */
export const monthTitle = (year, month) =>
  new Intl.DateTimeFormat("tr-TR", { timeZone: "UTC", month: "long", year: "numeric" }).format(
    new Date(Date.UTC(year, month - 1, 1)),
  );

/** @param {number} year @param {number} month @param {number} delta */
export function shiftMonth(year, month, delta) {
  const index = year * 12 + (month - 1) + delta;
  return { year: Math.floor(index / 12), month: (index % 12) + 1 };
}

/**
 * Profil ızgarası (Instagram gibi): yeniden eskiye; planlananlar en üstte.
 * @template {{ status: string, publishedAt: string | null, scheduledAt: string | null }} T
 * @param {T[]} posts
 */
export function profileGrid(posts) {
  return [...posts]
    .filter((p) => p.status === "published" || p.status === "scheduled")
    .sort((a, b) => String(postWhen(b) ?? "").localeCompare(String(postWhen(a) ?? "")));
}

/** @param {{ status: string }[]} posts */
export function profileCounts(posts) {
  return {
    published: posts.filter((p) => p.status === "published").length,
    planned: posts.filter((p) => p.status === "scheduled").length,
    waiting: posts.filter((p) => p.status === "in_review").length,
  };
}

/**
 * Uygulama içi yollar. `null`: bilinmeyen yol.
 * @param {string} path
 * @returns {{ name: string, brandId?: string, postId?: string } | null}
 */
export function parseRoute(path) {
  const clean = path.replace(/\/+$/, "") || "/";
  if (clean === "/" || clean === "/app") return { name: "home" };
  if (clean === "/app/davet") return { name: "invite" };
  if (clean === "/app/yonetim") return { name: "admin" };
  const m = clean.match(
    /^\/app\/m\/([A-Za-z0-9][A-Za-z0-9._:-]{0,127})(?:\/(planlar|postlar|takvim|profil|sohbet)|\/post\/([A-Za-z0-9][A-Za-z0-9._:-]{0,127}))?$/,
  );
  if (!m) return null;
  const brandId = decodeURIComponent(m[1] ?? "");
  if (m[3]) return { name: "post", brandId, postId: decodeURIComponent(m[3]) };
  return { name: m[2] ?? "postlar", brandId };
}

/** @param {string} brandId @param {string} [tab] */
export const brandPath = (brandId, tab = "postlar") =>
  `/app/m/${encodeURIComponent(brandId)}/${tab}`;
/** @param {string} brandId @param {string} postId */
export const postPath = (brandId, postId) =>
  `/app/m/${encodeURIComponent(brandId)}/post/${encodeURIComponent(postId)}`;
