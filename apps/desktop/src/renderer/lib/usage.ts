// Subscription usage (presence.usage) and the Mac status lines, in Turkish (same wording as
// StudioKit's AssistantStatus).
import type {
  AiProviderStatus,
  Job,
  UsageWindow,
  WorkerPresence,
  WorkerUsage,
} from "@studio/contract";
import { formatReset, percentText } from "./format.ts";

/** From here on the usage ring turns orange ("near the limit"). */
export const WARN_PERCENT = 90;

export function effectivePercent(window: UsageWindow): number {
  if (window.limited) return 100;
  return Math.min(100, Math.max(0, window.usedPercent ?? 0));
}

export interface UsageMeter {
  kind: UsageWindow["kind"];
  title: string;
  percent: number;
  percentText: string;
  resetText: string | null;
  warning: boolean;
  limited: boolean;
}

export function windowTitle(kind: UsageWindow["kind"]): string {
  switch (kind) {
    case "five_hour":
      return "5 saatlik limit";
    case "weekly":
      return "Haftalık · tüm modeller";
    default:
      return "Diğer";
  }
}

export function usageMeters(usage: WorkerUsage | undefined, now: Date = new Date()): UsageMeter[] {
  const order: Record<string, number> = { five_hour: 0, weekly: 1, other: 2 };
  return [...(usage?.windows ?? [])]
    .sort((a, b) => (order[a.kind] ?? 3) - (order[b.kind] ?? 3))
    .map((w) => {
      const percent = effectivePercent(w);
      return {
        kind: w.kind,
        title: windowTitle(w.kind),
        percent,
        percentText: w.limited
          ? "Sınırda"
          : w.usedPercent === undefined
            ? "—"
            : percentText(percent),
        resetText: w.resetsAt ? formatReset(w.resetsAt, now) : null,
        warning: w.limited || percent >= WARN_PERCENT,
        limited: w.limited,
      };
    });
}

/** The ring under the composer shows the busiest window. */
export function ringMeter(usage: WorkerUsage | undefined): UsageMeter | null {
  const meters = usageMeters(usage);
  if (meters.length === 0) return null;
  return meters.reduce((a, b) => (b.percent > a.percent ? b : a));
}

export function macLine(presence: WorkerPresence | null | undefined): string {
  if (!presence) return "Mac'e bağlanılıyor";
  if (presence.online) {
    const busy = presence.currentJobs.length;
    if (busy > 0) return `Mac çalışıyor · ${busy} iş`;
    if (presence.queueLength > 0) return `Mac hazır · ${presence.queueLength} iş sırada`;
    return "Mac hazır";
  }
  return "Mac çevrimdışı";
}

export function claudeLine(presence: WorkerPresence | null | undefined): string {
  const claude = presence?.claude;
  if (!claude) return presence?.online ? "Henüz bildirilmedi" : "Mac çevrimdışı";
  switch (claude.status) {
    case "signed_in": {
      const who = [claude.email, claude.plan].filter(Boolean).join(" · ");
      return who ? `Giriş yapıldı · ${who}` : "Giriş yapıldı";
    }
    case "signed_out":
      return "Giriş yapılmadı (Mac'te giriş yap)";
    case "signing_in":
      return "Mac'te tarayıcı girişi bekleniyor";
    case "not_installed":
      return "Claude CLI Mac'te kurulu değil";
    default:
      return claude.detail ?? "Durum okunamadı";
  }
}

export function geminiLine(presence: WorkerPresence | null | undefined): string {
  const gemini = presence?.gemini;
  if (!gemini) return presence?.online ? "Durum bekleniyor" : "Mac çevrimdışı";
  if (gemini.status === "ready") {
    const mode = { api: "API anahtarı", cli: "Gemini CLI", both: "API + CLI", none: "Hazır" }[
      gemini.mode
    ];
    return `Hazır · ${mode}`;
  }
  if (gemini.status === "not_configured")
    return "Yapılandırılmadı (Mac'te GEMINI_API_KEY ya da CLI gerekli)";
  return gemini.detail ?? "Durum okunamadı";
}

// --- the details panel's compact lines ------------------------------------------------------------

const WINDOW_SHORT: Record<UsageWindow["kind"], string> = {
  five_hour: "5 sa",
  weekly: "Hafta",
  other: "Diğer",
};

/** Claude in one short value: "5 sa %45 · Hafta %12", else its sign-in in a word or two. */
export function claudeUsageText(presence: WorkerPresence | null | undefined): string {
  const meters = usageMeters(presence?.usage);
  if (meters.length > 0) {
    return meters.map((m) => `${WINDOW_SHORT[m.kind]} ${m.percentText}`).join(" · ");
  }
  const claude = presence?.claude;
  if (!claude) return presence?.online ? "Bildirilmedi" : "Mac çevrimdışı";
  switch (claude.status) {
    case "signed_in":
      return claude.plan ? `Giriş yapıldı · ${claude.plan}` : "Giriş yapıldı";
    case "signed_out":
      return "Giriş yapılmadı";
    case "signing_in":
      return "Giriş sürüyor";
    case "not_installed":
      return "Kurulu değil";
    default:
      return "Durum okunamadı";
  }
}

/** Gemini's readiness in a word or two (when the spend summary is not there). */
export function geminiStatusText(presence: WorkerPresence | null | undefined): string {
  const gemini = presence?.gemini;
  if (!gemini) return presence?.online ? "Bildirilmedi" : "Mac çevrimdışı";
  if (gemini.status === "ready") return "Hazır";
  if (gemini.status === "not_configured") return "Anahtar yok";
  return "Durum okunamadı";
}

/** A CLI provider (Codex, Antigravity) as one short value. */
export function providerStateText(row: AiProviderStatus): string {
  switch (row.state) {
    case "ready":
      return row.account ? `Hazır · ${row.account}` : "Hazır";
    case "not_installed":
      return "Kurulu değil";
    case "signed_out":
      return "Giriş yapılmadı";
    case "signing_in":
      return "Giriş sürüyor";
    case "not_configured":
      return "Anahtar yok";
    default:
      return "Hata";
  }
}

/**
 * Whether a provider is usable, so the details panel lists it: a provider that is signed out,
 * not installed or has no key is not shown at all (the owner sees only what can work).
 */
export function claudeUsable(presence: WorkerPresence | null | undefined): boolean {
  if (usageMeters(presence?.usage).length > 0) return true;
  const status = presence?.claude?.status;
  return status === "signed_in" || status === "signing_in";
}

export function geminiUsable(presence: WorkerPresence | null | undefined): boolean {
  return presence?.gemini?.status === "ready";
}

export function providerUsable(row: AiProviderStatus): boolean {
  return row.state === "ready" || row.state === "signing_in";
}

/** The CLI providers the details panel lists (only the ones the Mac reported). */
export const DETAIL_PROVIDERS = [
  { id: "codex", label: "Codex" },
  { id: "antigravity", label: "Antigravity" },
] as const satisfies readonly { id: AiProviderStatus["provider"]; label: string }[];

/**
 * Where production (designs, renders, chat turns) runs right now: the Mac worker when it is
 * connected, else the jobs wait for it.
 */
export function productionLine(presence: WorkerPresence | null | undefined): {
  text: string;
  online: boolean;
} {
  if (!presence) return { text: "Bağlanılıyor", online: false };
  if (presence.online) {
    const busy = presence.currentJobs.length;
    return {
      text: busy > 0 ? `Mac açık · ${busy} iş çalışıyor` : "Mac açık · üretim Mac'te",
      online: true,
    };
  }
  return {
    text:
      presence.queueLength > 0
        ? `Mac kapalı · ${presence.queueLength} iş bekliyor`
        : "Mac kapalı · üretim bekler",
    online: false,
  };
}

/** A connected worker can run chat turns. */
export function canRunChat(presence: WorkerPresence | null | undefined): boolean {
  return (presence?.workers ?? []).some((w) => !w.draining && w.capabilities.includes("chat.turn"));
}

// --- jobs -------------------------------------------------------------------------------------

// Job titles are shared with the main process (its notifications).
export { jobTitle } from "../../shared/notices.ts";

export function jobStatusText(status: Job["status"]): string {
  return (
    {
      queued: "Sırada",
      running: "Çalışıyor",
      succeeded: "Bitti",
      failed: "Başarısız",
      cancelled: "Durduruldu",
    }[status] ?? status
  );
}

export interface JobsBoard {
  running: Job[];
  queued: Job[];
  finished: Job[];
}

export function jobsBoard(jobs: Job[], clearedAt: number | null = null): JobsBoard {
  const byNewest = [...jobs].sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
  return {
    running: byNewest.filter((j) => j.status === "running"),
    queued: byNewest.filter((j) => j.status === "queued"),
    finished: byNewest.filter(
      (j) =>
        (j.status === "succeeded" || j.status === "failed" || j.status === "cancelled") &&
        (clearedAt === null || Date.parse(j.updatedAt) > clearedAt),
    ),
  };
}
