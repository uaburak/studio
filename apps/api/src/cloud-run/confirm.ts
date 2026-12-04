import { type ApiClient, ApiError, type Message, type QuestionPart } from "@studio/contract";

/*
 * Confirmation cards of the cloud chat (Aşama 8): a tool that changes something (`reschedule`,
 * `cancel_schedule`) never does it itself. It writes a question card ("Evet, değiştir" /
 * "Vazgeç") whose id carries exactly what was shown; the turn ends there. The owner's (or the
 * Admin's) answer starts the next turn (chat/service.ts `applyAnswers`), and that turn carries out
 * the card BEFORE the model runs, from the card's id alone: what the model says cannot change what
 * happens, and nothing happens without the answer "yes".
 *
 * Exactly once: only the cards of the message that started the run (`run.triggerMessageId`, the
 * answered card) are carried out, and every action checks the schedule against the card first
 * (still pending, still at the time the card showed), so a retried turn or a late answer never
 * moves a schedule someone moved since. A card answered more than a day later is not carried out.
 */

export const CONFIRM_YES = "yes";
export const CONFIRM_NO = "no";
/** How long an unanswered card stays good. */
export const CONFIRM_MAX_AGE_MS = 24 * 60 * 60_000;

export type ConfirmAction =
  | { kind: "reschedule"; scheduleId: string; from: number; to: number }
  | { kind: "cancel"; scheduleId: string; from: number };

const KEY_RE = /^(crs|ccx):([A-Za-z0-9_.-]+):([0-9a-z]+)(?::([0-9a-z]+))?$/;

/** The question id of a card (PartKey: at most 64 characters), or null when it cannot fit. */
export function confirmKey(action: ConfirmAction): string | null {
  const key =
    action.kind === "reschedule"
      ? `crs:${action.scheduleId}:${action.from.toString(36)}:${action.to.toString(36)}`
      : `ccx:${action.scheduleId}:${action.from.toString(36)}`;
  return key.length <= 64 && /^[A-Za-z0-9_.:-]+$/.test(key) ? key : null;
}

export function parseConfirmKey(key: string): ConfirmAction | null {
  const m = KEY_RE.exec(key);
  if (!m) return null;
  const scheduleId = m[2] as string;
  const from = Number.parseInt(m[3] as string, 36);
  if (!Number.isFinite(from)) return null;
  if (m[1] === "crs") {
    if (!m[4]) return null;
    const to = Number.parseInt(m[4], 36);
    return Number.isFinite(to) ? { kind: "reschedule", scheduleId, from, to } : null;
  }
  return m[4] ? null : { kind: "cancel", scheduleId, from };
}

const DATE = new Intl.DateTimeFormat("tr-TR", {
  timeZone: "Europe/Istanbul",
  day: "numeric",
  month: "long",
  weekday: "short",
  hour: "2-digit",
  minute: "2-digit",
});

/** "5 Aralık Cum 10:00" (Türkiye saati). */
export function trDate(ms: number): string {
  return DATE.format(new Date(ms));
}

/** A time the model wrote: ISO 8601; without a zone it is Türkiye time (+03:00). */
export function parseTurkeyTime(value: unknown): number | null {
  if (typeof value !== "string" || !value.trim()) return null;
  const s = value.trim();
  const zoned = /([zZ]|[+-]\d{2}:?\d{2})$/.test(s);
  const withTime = /T\d{2}:\d{2}/.test(s) ? s : `${s}T09:00`;
  const ms = Date.parse(zoned ? withTime : `${withTime}+03:00`);
  return Number.isFinite(ms) ? ms : null;
}

export interface CardOutcome {
  action: ConfirmAction;
  /** done: changed now; declined: the answer was "no"; refused: not carried out (why). */
  result: "done" | "declined" | "refused";
  message: string;
}

/** The answered confirmation cards of the message that started this run. */
export function answeredCards(
  messages: readonly Message[],
  triggerMessageId: string,
): { action: ConfirmAction; part: QuestionPart; askedAt: number }[] {
  const trigger = messages.find((m) => m.id === triggerMessageId);
  if (trigger?.role !== "assistant") return [];
  const out: { action: ConfirmAction; part: QuestionPart; askedAt: number }[] = [];
  for (const part of trigger.parts) {
    if (part.type !== "question" || !part.answer) continue;
    const action = parseConfirmKey(part.questionId);
    if (action) out.push({ action, part, askedAt: Date.parse(trigger.createdAt) });
  }
  return out;
}

/** Carries out one answered card (see the header). Never throws for an expected refusal. */
export async function carryOut(
  client: ApiClient,
  card: { action: ConfirmAction; part: QuestionPart; askedAt: number },
  now: number,
): Promise<CardOutcome> {
  const { action, part } = card;
  const yes = part.answer?.optionIds.includes(CONFIRM_YES) === true && !part.answer?.skipped;
  if (!yes)
    return { action, result: "declined", message: "Kullanıcı vazgeçti; hiçbir şey değişmedi." };
  if (now - card.askedAt > CONFIRM_MAX_AGE_MS) {
    return {
      action,
      result: "refused",
      message: "Onay kartı bir günden eski; uygulanmadı. Gerekirse yeniden sor.",
    };
  }
  let schedule: Awaited<ReturnType<ApiClient["schedules"]["get"]>>;
  try {
    schedule = await client.schedules.get(action.scheduleId);
  } catch (error) {
    if (error instanceof ApiError && (error.status === 404 || error.status === 403)) {
      return { action, result: "refused", message: "Zamanlama bulunamadı; uygulanmadı." };
    }
    throw error;
  }
  const at = Date.parse(schedule.scheduledAt);
  if (action.kind === "cancel") {
    if (schedule.status === "cancelled") {
      return { action, result: "done", message: "Paylaşım zaten iptal edilmiş." };
    }
    if (schedule.status !== "pending") {
      return {
        action,
        result: "refused",
        message: `Paylaşım artık beklemiyor (${schedule.status}); iptal edilemedi.`,
      };
    }
    if (at !== action.from) {
      return {
        action,
        result: "refused",
        message: `Bu arada yayın tarihi değişmiş (${trDate(at)}); iptal uygulanmadı, yeniden sor.`,
      };
    }
    await client.schedules.cancel(action.scheduleId);
    return { action, result: "done", message: `Paylaşım iptal edildi (${trDate(action.from)}).` };
  }
  if (schedule.status !== "pending") {
    return {
      action,
      result: "refused",
      message: `Paylaşım artık beklemiyor (${schedule.status}); tarih değiştirilemedi.`,
    };
  }
  if (at === action.to) {
    return { action, result: "done", message: `Yayın tarihi zaten ${trDate(action.to)}.` };
  }
  if (at !== action.from) {
    return {
      action,
      result: "refused",
      message: `Bu arada yayın tarihi değişmiş (${trDate(at)}); değişiklik uygulanmadı, yeniden sor.`,
    };
  }
  if (action.to <= now) {
    return { action, result: "refused", message: "Yeni tarih geçmişte kaldı; uygulanmadı." };
  }
  try {
    await client.schedules.update(action.scheduleId, {
      scheduledAt: new Date(action.to).toISOString(),
    });
  } catch (error) {
    if (error instanceof ApiError && error.status !== undefined && error.status < 500) {
      return {
        action,
        result: "refused",
        message: `Tarih değiştirilemedi: ${error.message}`.slice(0, 300),
      };
    }
    throw error;
  }
  return {
    action,
    result: "done",
    message: `Yayın tarihi ${trDate(action.from)} → ${trDate(action.to)} olarak değişti.`,
  };
}
