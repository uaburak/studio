// `schedule_plan`: what the owner reads on the consent card before a plan's approved posts go on
// the calendar (the API's preview, `POST /api/plans/{id}/schedule` with `dryRun`), and the compact
// result the model gets back. Unapproved posts are never scheduled; the card says how many are
// left out.
import { PLAN_SCHEDULE_SKIP_TEXT, type PlanScheduleResult } from "@studio/contract";

const PLATFORM_TEXT: Record<string, string> = {
  instagram: "Instagram",
  facebook: "Facebook",
  linkedin: "LinkedIn",
};

const WHEN = new Intl.DateTimeFormat("tr-TR", {
  timeZone: "Europe/Istanbul",
  day: "numeric",
  month: "short",
  weekday: "short",
  hour: "2-digit",
  minute: "2-digit",
});

/** "9 Ara Çar 18:00" (Türkiye time). */
export function whenText(iso: string): string {
  return WHEN.format(new Date(iso)).replace(",", "");
}

/** Lines of the consent card (at most `max` posts listed). */
export function planScheduleDetail(preview: PlanScheduleResult, max = 12): string {
  const lines = [preview.summary];
  const going = preview.entries.filter((e) =>
    e.targets.some((t) => t.status === "ready" || t.status === "scheduled"),
  );
  for (const e of going.slice(0, max)) {
    const accounts = e.targets
      .filter((t) => t.status === "ready" || t.status === "scheduled")
      .map((t) => `${t.handle} (${PLATFORM_TEXT[t.platform] ?? t.platform})`)
      .join(", ");
    lines.push(`• ${e.scheduledAt ? whenText(e.scheduledAt) : ""} — “${e.title}” → ${accounts}`);
  }
  if (going.length > max) lines.push(`… ve ${going.length - max} post daha`);
  const notApproved = preview.entries.filter((e) => e.skipped === "not_approved");
  if (notApproved.length > 0) {
    lines.push(
      `Onaylanmadığı için zamanlanmayacak: ${notApproved
        .slice(0, 6)
        .map((e) => `“${e.title}”`)
        .join(", ")}${notApproved.length > 6 ? " …" : ""}`,
    );
  }
  const problems = preview.entries.filter((e) => e.note && e.skipped === null);
  for (const e of problems.slice(0, 4)) lines.push(`Sorun: “${e.title}” — ${e.note}`);
  lines.push(`Saatler: ${preview.basisNote}`);
  return lines.join("\n");
}

/** What the model gets back: the summary and one short row per item. */
export function compactPlanSchedule(result: PlanScheduleResult) {
  return {
    summary: result.summary,
    counts: result.counts,
    items: result.entries.map((e) => ({
      itemId: e.itemId,
      contentId: e.contentId,
      title: e.title,
      scheduledAt: e.scheduledAt,
      accounts: e.targets.map((t) => ({
        socialAccountId: t.socialAccountId,
        status: t.status,
        ...(t.scheduleId ? { scheduleId: t.scheduleId } : {}),
        ...(t.errors.length ? { errors: t.errors } : {}),
      })),
      ...(e.skipped ? { skipped: e.skipped, reason: PLAN_SCHEDULE_SKIP_TEXT[e.skipped] } : {}),
    })),
  };
}
