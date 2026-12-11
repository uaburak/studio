// What happens to a background job the chat started (pure values, tested without views): its
// follow-up state ("Devam ediyor", "Sırada bekliyor", "Takıldı"), its name and purpose in the
// chat, and what it belongs to (a post, a picture made on its own, a conversation). The chat's
// turns (lib/turns.ts) put each job in one place with these.
import {
  isRetryableJob,
  type Job,
  WAITING_MESSAGE_PREFIX,
  type WorkerPresence,
} from "@studio/contract";
import { conversationIdOf, imageEditModeLabel, JOB_LABELS } from "../../shared/notices.ts";

/** A running job that reported nothing for this long reads as stuck ("Takıldı"). */
export const STALL_MS = 5 * 60_000;

/** Job types that make or change a post's design (the post card's and the steps' jobs). */
export const POST_JOB_TYPES: ReadonlySet<string> = new Set([
  "content.generate",
  "content.render",
  "canvas.apply",
  "canvas.create",
  "image.generate",
]);

export type FollowState =
  | {
      kind: "running";
      label: "Devam ediyor";
      detail: string;
      progress: number | null;
      since: number | null;
    }
  | { kind: "queued"; label: "Sırada bekliyor"; detail: string }
  | {
      kind: "stuck";
      label: "Takıldı";
      detail: string;
      /** "Yeniden dene" (`POST /api/jobs/{id}/retry`) can queue it again. */
      retryable: boolean;
      /** Still running (no progress): it can be stopped. */
      cancellable: boolean;
    }
  | { kind: "done"; label: "Bitti"; detail: string | null }
  | { kind: "cancelled"; label: "Durduruldu"; detail: string | null };

const ms = (iso: string | undefined | null) => (iso ? Date.parse(iso) : Number.NaN);

/** "Mac'teki Studio açılınca üretilecek (Wecra motoru)": the Hub's waiting reason without
 *  its "Bekliyor:" prefix, else null. */
export function waitingReason(job: Pick<Job, "progressMessage">): string | null {
  const message = job.progressMessage;
  if (!message?.startsWith(WAITING_MESSAGE_PREFIX)) return null;
  return message.slice(WAITING_MESSAGE_PREFIX.length).trim() || null;
}

/** Some connected (not draining) worker runs this job type. */
export function canRunNow(type: string, presence: WorkerPresence | null | undefined): boolean {
  return (presence?.workers ?? []).some((w) => !w.draining && w.capabilities.includes(type));
}

/** "4 dk" / "45 sn". */
function shortDuration(msValue: number): string {
  const s = Math.max(0, Math.round(msValue / 1000));
  if (s < 60) return `${s} sn`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} dk`;
  const h = Math.floor(m / 60);
  return `${h} sa ${m % 60} dk`;
}

/** The follow-up state of a job right now. */
/** Why a queued job waits, when something keeps it (the Hub's reason, no Mac to run it). */
export function queuedReason(
  job: Pick<Job, "type" | "progressMessage">,
  presence: WorkerPresence | null | undefined,
): string | null {
  const reason = waitingReason(job);
  if (reason) return reason;
  if (presence && !canRunNow(job.type, presence))
    return presence.online
      ? "Bu işi yapabilecek bir worker bağlanınca başlayacak"
      : "Mac açılınca başlayacak";
  return null;
}

export function followState(
  job: Job,
  presence: WorkerPresence | null | undefined,
  now: number,
): FollowState {
  switch (job.status) {
    case "queued":
      return {
        kind: "queued",
        label: "Sırada bekliyor",
        detail: queuedReason(job, presence) ?? (job.progressMessage || "Sırası gelince başlayacak"),
      };
    case "running": {
      const last = ms(job.updatedAt);
      if (job.cancelRequestedAt) {
        return {
          kind: "running",
          label: "Devam ediyor",
          detail: "Durduruluyor…",
          progress: job.progress ?? null,
          since: Number.isNaN(ms(job.startedAt)) ? null : ms(job.startedAt),
        };
      }
      if (!Number.isNaN(last) && now - last > STALL_MS) {
        return {
          kind: "stuck",
          label: "Takıldı",
          detail: `${shortDuration(now - last)} boyunca ilerleme yok${
            job.progressMessage ? ` · son adım: ${job.progressMessage}` : ""
          }`,
          retryable: false,
          cancellable: true,
        };
      }
      return {
        kind: "running",
        label: "Devam ediyor",
        detail: job.progressMessage || "Çalışıyor",
        progress: job.progress ?? null,
        since: Number.isNaN(ms(job.startedAt)) ? null : ms(job.startedAt),
      };
    }
    case "failed":
      return {
        kind: "stuck",
        label: "Takıldı",
        detail: job.error || "İş başarısız oldu",
        retryable: isRetryableJob(job),
        cancellable: false,
      };
    case "cancelled":
      return { kind: "cancelled", label: "Durduruldu", detail: job.error ?? null };
    case "succeeded": {
      const version = jobVersion(job);
      return { kind: "done", label: "Bitti", detail: version ? `v${version} hazır` : null };
    }
  }
}

/** The version a job produced (`output.version`), else null. */
function jobVersion(job: Pick<Job, "output">): number | null {
  const v = job.output?.version;
  return typeof v === "number" && Number.isInteger(v) ? v : null;
}

/** One line of a job's progress as the stream reported it. */
export interface JobLogEntry {
  /** Epoch ms (the job's `updatedAt`). */
  at: number;
  status: Job["status"];
  message: string | null;
  progress: number | null;
}

const newestFirst = (a: Job, b: Job) => ms(b.createdAt) - ms(a.createdAt);

/** The post's latest design job (generation, render, canvas edit), else null. */
export function latestPostJob(jobs: readonly Job[], contentId: string): Job | null {
  return (
    jobs
      .filter((j) => j.contentId === contentId && POST_JOB_TYPES.has(j.type))
      .sort(newestFirst)[0] ?? null
  );
}

const str = (value: unknown): string | null => (typeof value === "string" && value ? value : null);

/** The chat a job was asked in: its own, else the one its picture reports to. */
export function jobConversationId(job: Job): string | null {
  const own = conversationIdOf(job);
  if (own) return own;
  const to = (job.payload as { approval?: { conversationId?: unknown } } | undefined)?.approval
    ?.conversationId;
  return typeof to === "string" && to ? to : null;
}

/** The post a job works on: its own `contentId`, or the post (slot) its picture is for. */
export function jobContentId(job: Job): string | null {
  if (job.contentId) return job.contentId;
  const payload = job.payload as
    | { approval?: { contentId?: unknown }; targetContentId?: unknown }
    | undefined;
  return str(payload?.approval?.contentId) ?? str(payload?.targetContentId);
}

/** Where a picture job's card goes (its `payload.approval`), else null. */
export interface PictureTarget {
  kind: string | null;
  conversationId: string | null;
  contentId: string | null;
  /** The request "Yeniden üret" replaced. */
  supersedesId: string | null;
}

export function pictureTarget(job: Pick<Job, "payload">): PictureTarget | null {
  const approval = (job.payload as { approval?: Record<string, unknown> } | undefined)?.approval;
  if (!approval || typeof approval !== "object") return null;
  return {
    kind: str(approval.kind),
    conversationId: str(approval.conversationId),
    contentId: str(approval.contentId),
    supersedesId: str(approval.supersedesId),
  };
}

/**
 * What a picture job makes, for the chat: a post's picture (`post`: its slot, shown with the
 * post), a picture asked on its own (`picture`: "10 tane kandil resmi üret", a cell of the turn's
 * grid, with or without a product in it), or a product photo's upgrade (`other`). Null: not a
 * picture job.
 */
export function pictureRole(job: Job): "post" | "picture" | "other" | null {
  if (job.type !== "image.generate") return null;
  if (jobContentId(job)) return "post";
  return pictureTarget(job)?.kind === "product_photo_upgrade" ? "other" : "picture";
}

/** The approval request a finished picture job wrote (`output.approvalId`), else null. */
export function jobApprovalId(job: Pick<Job, "output">): string | null {
  return str((job.output as { approvalId?: unknown } | null | undefined)?.approvalId);
}

/** Job types the chat names itself (the jobs pane's names, plus the ones it has none for). */
const CHAT_JOB_NAMES: Record<string, string> = {
  ...JOB_LABELS,
  "brand.series_profile": "Seri profili",
  "product.label_read": "Ürün etiketi okuma",
  "music.analyze": "Müzik analizi",
  "music.generate": "Müzik üretimi",
  "tool.install": "Araç kurulumu",
  "tool.uninstall": "Araç kaldırma",
  "content.render": "Görsel çıktısı",
  "canvas.session": "Tasarım",
};

/** A job's name in the chat: its own title, else what it is; never its technical type. */
export function chatJobName(job: Pick<Job, "type" | "payload">): string {
  const title = (job.payload as { title?: unknown } | undefined)?.title;
  if (typeof title === "string" && title.trim()) return title;
  return imageEditModeLabel(job) ?? CHAT_JOB_NAMES[job.type] ?? "Arka plan işi";
}

const JOB_PURPOSE: Record<string, string> = {
  "brand.analyze": "Markanın sitesini ve hesaplarını okuyup marka profilini çıkarır.",
  "brand.skill_draft": "Marka için yeni bir skill taslağı yazar.",
  "brand.series_profile": "Markanın paylaşım serilerini inceleyip seri profilini çıkarır.",
  "media.analyze": "Görselleri inceleyip etiketler; sohbette ve aramada bulunurlar.",
  "product.label_read": "Ürün fotoğrafındaki etiketi okur; ürünün bilgileri dolar.",
  "insights.sync": "Paylaşımların istatistiklerini hesaplardan çeker.",
  "comments.sync": "Hesaplardaki yeni yorumları çeker.",
  "comments.suggest": "Yorumlara yanıt önerileri yazar.",
  "instagram.import_history": "Instagram hesabının eski paylaşımlarını Studio'ya alır.",
  "canvas.import": "Wecra dosyasını Studio'ya aktarır.",
  "schedule.publish": "Postu zamanı gelince yayınlar.",
  "music.analyze": "Müziği dinleyip temposunu ve vuruşlarını çıkarır.",
  "music.generate": "Reels için müzik üretir.",
  "tool.install": "Aracı kurar; ajan sonra onu kullanabilir.",
  "tool.uninstall": "Aracı kaldırır.",
  "image.generate": "Ürün fotoğrafını yapay zekâyla iyileştirir.",
  "image.batch_submit":
    "Postun görsellerini Gemini toplu üretimine (yarı fiyat, saatler sürebilir) gönderir.",
};

/** What a job does, in one sentence (the turn's job row opens into it). */
export function jobPurpose(job: Pick<Job, "type">): string {
  return JOB_PURPOSE[job.type] ?? "Ajanın başlattığı bir arka plan işi.";
}
