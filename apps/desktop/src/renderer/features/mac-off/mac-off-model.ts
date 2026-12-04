// The owner in the web app ("Mac'e bağlı değil", Mac-first plan of 2026-12-04): Studio's data
// lives on the Mac and the web app never reaches it, so the owner gets what the iPhone shows while
// the Mac is not connected (StudioKit MacGate.swift, StudioIOS MacOff/*): the cloud's publish
// calendar (move a date, cancel) and one cloud chat, read live. Nothing of the cloud's old copy of
// posts, brands or media is shown. Pure (tested without views); the screens are mac-off-*.tsx.
import type { ApiClient, Brand, Conversation, Platform, Schedule } from "@studio/contract";
import { fetchAllPages } from "../../lib/paging.ts";
import { dayKey, PLATFORM_LABEL, shortDay } from "../calendar/calendar-model.ts";

/** The words of the surface, parallel to the iPhone's (StudioKit MacGate). */
export const MAC_OFF = {
  title: "Mac'e bağlı değil",
  message:
    "Studio'nun verisi Mac'te; web uygulaması ona bağlanmaz. Bu sırada yayın takvimini ve bulut sohbetini kullanabilirsin.",
  cloudHeader: "Bulutta açık olanlar",
  scheduleTitle: "Yayın takvimi",
  scheduleDetail: "Zamanlanmış yayınlar: tarihi değiştir ya da iptal et.",
  chatTitle: "Bulut sohbeti",
  chatDetail: "Gemini ile sohbet. Üretim Mac açılınca yapılır.",
  /** The chat's line (the iPhone's empty chat says the same). */
  chatNote:
    "Mac'e bağlı değil: Gemini ile buluttan sohbet. Yayın tarihini değiştirmeyi ya da iptali isteyebilirsin; üretim Mac açılınca yapılır.",
  /** Under the calendar's rows (CloudScheduleViewController.footer). */
  scheduleFooter:
    "Bulut bu yayınları Mac kapalıyken de zamanında yapar. Tarih değişikliği ve iptal Mac açılınca ona da geçer.",
  /** Hesap's note (the iPhone's Ayarlar → Mac footer while the Mac is off). */
  accountFooter:
    "Mac'e bağlı değil: Studio'nun verisi Mac'te. Bulutta yalnızca yayın takvimi ve bulut sohbeti açık; üretim Mac açılınca yapılır.",
} as const;

// --- Bulut sohbeti -------------------------------------------------------------------------------

/** The one "Mac kapalı" chat's title (StudioKit MacOffConversation.title). */
export const MAC_OFF_CHAT_TITLE = "Mac kapalı";

/** Where this browser keeps the chat's id, per site and account. */
export function macOffConversationKey(host: string, userId: string): string {
  return `studio.web.macOffConversation.${host}.${userId}`;
}

/**
 * The chat to open from the cloud's live list: the kept id, else the newest active chat with the
 * title; null: make one. Archived chats and customer conversations never count.
 */
export function pickMacOffConversation(
  conversations: readonly Conversation[],
  keptId: string | null,
): Conversation | null {
  const active = conversations.filter(
    (c) => c.status !== "archived" && (c.audience ?? "owner") !== "client",
  );
  if (keptId) {
    const kept = active.find((c) => c.id === keptId);
    if (kept) return kept;
  }
  let best: Conversation | null = null;
  for (const c of active) {
    if (c.title.trim() !== MAC_OFF_CHAT_TITLE) continue;
    if (!best || Date.parse(c.lastActivityAt) > Date.parse(best.lastActivityAt)) best = c;
  }
  return best;
}

/** The kept id in browser storage (unavailable storage: none). */
export interface KeptIdStore {
  get(key: string): string | null;
  set(key: string, value: string): void;
}

export const browserKeptIds: KeptIdStore = {
  get(key) {
    try {
      return globalThis.localStorage?.getItem(key) ?? null;
    } catch {
      return null;
    }
  },
  set(key, value) {
    try {
      globalThis.localStorage?.setItem(key, value);
    } catch {
      // A private window without storage: the title finds the chat again next time.
    }
  },
};

/** "Bulut sohbeti": find the chat in the cloud's live list, else make it; keep its id. */
export async function openMacOffConversation(
  api: ApiClient,
  key: string,
  store: KeptIdStore = browserKeptIds,
): Promise<Conversation> {
  const live = await fetchAllPages(
    (cursor) => api.conversations.list({ limit: 100, ...(cursor ? { cursor } : {}) }),
    5,
  );
  const conversation =
    pickMacOffConversation(live, store.get(key)) ??
    (await api.conversations.create({ title: MAC_OFF_CHAT_TITLE }));
  store.set(key, conversation.id);
  return conversation;
}

// --- Yayın takvimi -------------------------------------------------------------------------------

/** One row: a post at one time, on every platform it goes to (StudioKit CloudScheduleRow). */
export interface CloudScheduleRow {
  /** The first schedule's id. */
  id: string;
  /** Every schedule of the row (one per platform); a date change or a cancel goes to each. */
  scheduleIds: string[];
  contentId: string;
  title: string;
  brandId: string;
  brandName: string;
  platforms: Platform[];
  /** ISO time. */
  scheduledAt: string;
}

const GRACE_MS = 60_000;

/** Pending publishes from now on, one row per post and time, soonest first. */
export function buildCloudScheduleRows(
  schedules: readonly Schedule[],
  titles: ReadonlyMap<string, string>,
  brandNames: ReadonlyMap<string, string>,
  now: Date,
): CloudScheduleRow[] {
  const from = now.getTime() - GRACE_MS;
  const rows = new Map<string, CloudScheduleRow>();
  const sorted = [...schedules].sort(
    (a, b) => Date.parse(a.scheduledAt) - Date.parse(b.scheduledAt) || a.id.localeCompare(b.id),
  );
  for (const s of sorted) {
    const at = Date.parse(s.scheduledAt);
    if (s.status !== "pending" || s.cancelledAt !== null || at < from) continue;
    const key = `${s.contentId}|${Math.floor(at / 1000)}`;
    const row = rows.get(key);
    if (row) {
      row.scheduleIds.push(s.id);
      if (!row.platforms.includes(s.platform)) row.platforms.push(s.platform);
      continue;
    }
    const title = titles.get(s.contentId)?.trim() ?? "";
    rows.set(key, {
      id: s.id,
      scheduleIds: [s.id],
      contentId: s.contentId,
      title: title || "Adsız post",
      brandId: s.brandId,
      brandName: brandNames.get(s.brandId) ?? "Marka",
      platforms: [s.platform],
      scheduledAt: s.scheduledAt,
    });
  }
  return [...rows.values()].sort(
    (a, b) => Date.parse(a.scheduledAt) - Date.parse(b.scheduledAt) || a.id.localeCompare(b.id),
  );
}

/** Read the cloud's calendar live: its brands, their pending schedules, the posts' titles. */
export async function loadCloudSchedules(
  api: ApiClient,
  now: Date = new Date(),
): Promise<CloudScheduleRow[]> {
  const brands: Brand[] = await fetchAllPages(
    (cursor) => api.brands.list({ limit: 100, ...(cursor ? { cursor } : {}) }),
    5,
  );
  const from = new Date(now.getTime() - GRACE_MS).toISOString();
  const lists = await Promise.all(
    brands.map((brand) =>
      fetchAllPages(
        (cursor) =>
          api.schedules.list({
            brandId: brand.id,
            status: "pending",
            from,
            limit: 100,
            ...(cursor ? { cursor } : {}),
          }),
        5,
      ),
    ),
  );
  const upcoming = lists
    .flat()
    .filter((s) => s.status === "pending" && Date.parse(s.scheduledAt) >= Date.parse(from));
  const titles = new Map<string, string>();
  await Promise.all(
    [...new Set(upcoming.map((s) => s.contentId))].map(async (id) => {
      try {
        titles.set(id, (await api.contents.get(id)).title);
      } catch {
        // A post the cloud cannot read: the row says "Adsız post".
      }
    }),
  );
  const names = new Map(brands.map((b) => [b.id, b.name] as const));
  return buildCloudScheduleRows(upcoming, titles, names, now);
}

/** A new publish time must be in the future (a minute ahead at least). */
export function isValidNewDate(date: Date, now: Date = new Date()): boolean {
  return date.getTime() > now.getTime() + GRACE_MS;
}

const pad = (n: number) => String(n).padStart(2, "0");

/** `Bugün 14:00`, `Yarın 09:30`, `4 Kas 10:00` (the iPhone's TurkishFormat.relativeDayTime). */
export function relativeDayTime(iso: string, now: Date = new Date()): string {
  const date = new Date(iso);
  const time = `${pad(date.getHours())}:${pad(date.getMinutes())}`;
  const day = dayKey(date);
  if (day === dayKey(now)) return `Bugün ${time}`;
  const tomorrow = new Date(now);
  tomorrow.setDate(tomorrow.getDate() + 1);
  if (day === dayKey(tomorrow)) return `Yarın ${time}`;
  return `${shortDay(day)} ${time}`;
}

/** The row's second line: "Bugün 14:00 · Marka · Instagram, Facebook". */
export function scheduleRowDetail(row: CloudScheduleRow, now: Date = new Date()): string {
  const platforms = row.platforms.map((p) => PLATFORM_LABEL[p]).join(", ");
  return [relativeDayTime(row.scheduledAt, now), row.brandName, platforms]
    .filter((part) => part !== "")
    .join(" · ");
}

/** `<input type="datetime-local">`'s value for a time (local, minutes). */
export function toLocalInput(date: Date): string {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** The picker's first value: the row's time, at least an hour from now. */
export function defaultNewDate(row: CloudScheduleRow, now: Date = new Date()): Date {
  return new Date(Math.max(Date.parse(row.scheduledAt), now.getTime() + 3_600_000));
}
