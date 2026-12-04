import type { ApiClient, Message, QuestionPart, Schedule } from "@studio/contract";
import { describe, expect, it } from "vitest";
import {
  answeredCards,
  CONFIRM_MAX_AGE_MS,
  carryOut,
  confirmKey,
  parseConfirmKey,
  parseTurkeyTime,
} from "../src/cloud-run/confirm.ts";

/*
 * Bulut sohbetinin onay kartları (Aşama 8): kart kimliği tam olarak gösterileni taşır; cevap "Evet"
 * değilse, kart eskiyse ya da zamanlama bu arada değiştiyse hiçbir şey yapılmaz.
 */

const ID = "01936f2a-7c1e-7d3a-9b8c-0123456789ab";
const FROM = Date.parse("2026-12-10T07:00:00Z");
const TO = Date.parse("2026-12-11T11:30:00Z");

function schedule(over: Partial<Schedule> = {}): Schedule {
  return {
    id: ID,
    contentId: "01936f2a-7c1e-7d3a-9b8c-0000000000c1",
    brandId: "01936f2a-7c1e-7d3a-9b8c-0000000000b1",
    platform: "instagram",
    socialAccountId: "01936f2a-7c1e-7d3a-9b8c-0000000000a1",
    versionId: "01936f2a-7c1e-7d3a-9b8c-0000000000d1",
    contentHash: "a".repeat(64),
    scheduledAt: new Date(FROM).toISOString(),
    status: "pending",
    cancelledAt: null,
    createdAt: new Date(FROM - 1000).toISOString(),
    updatedAt: new Date(FROM - 1000).toISOString(),
    ...over,
  } as Schedule;
}

/** A fake API: the schedule as given, and what was called. */
function fakeClient(current: Schedule) {
  const calls: string[] = [];
  const client = {
    schedules: {
      get: async () => current,
      update: async (_id: string, input: { scheduledAt: string }) => {
        calls.push(`update ${input.scheduledAt}`);
        return { ...current, scheduledAt: input.scheduledAt };
      },
      cancel: async () => {
        calls.push("cancel");
        return { ...current, status: "cancelled" };
      },
    },
  } as unknown as ApiClient;
  return { client, calls };
}

function card(key: string, optionIds: string[], askedAt = Date.now()) {
  const action = parseConfirmKey(key);
  if (!action) throw new Error("bad key");
  const part: QuestionPart = {
    type: "question",
    questionId: key,
    prompt: "?",
    mode: "single",
    options: [],
    allowText: false,
    answer: { optionIds, text: null, answeredAt: new Date().toISOString() },
  };
  return { action, part, askedAt };
}

describe("confirmation keys", () => {
  it("round-trips and fits a PartKey", () => {
    const rs = confirmKey({ kind: "reschedule", scheduleId: ID, from: FROM, to: TO });
    const cx = confirmKey({ kind: "cancel", scheduleId: ID, from: FROM });
    expect(rs?.length).toBeLessThanOrEqual(64);
    expect(parseConfirmKey(rs ?? "")).toEqual({
      kind: "reschedule",
      scheduleId: ID,
      from: FROM,
      to: TO,
    });
    expect(parseConfirmKey(cx ?? "")).toEqual({ kind: "cancel", scheduleId: ID, from: FROM });
    expect(parseConfirmKey("q1")).toBeNull();
    expect(parseConfirmKey(`ccx:${ID}:abc:def`)).toBeNull();
  });

  it("reads Türkiye time when the model leaves the zone out", () => {
    expect(parseTurkeyTime("2026-12-11T14:30")).toBe(TO);
    expect(parseTurkeyTime("2026-12-11T11:30:00Z")).toBe(TO);
    expect(parseTurkeyTime("yarın")).toBeNull();
  });

  it("only the answered cards of the message that started the run count", () => {
    const key = confirmKey({ kind: "cancel", scheduleId: ID, from: FROM }) as string;
    const answered = card(key, ["yes"]).part;
    const message = (id: string, role: "assistant" | "user", parts: unknown[]) =>
      ({ id, role, parts, createdAt: new Date().toISOString() }) as unknown as Message;
    const messages = [message("m1", "assistant", [answered]), message("m2", "user", [])];
    expect(answeredCards(messages, "m1")).toHaveLength(1);
    expect(answeredCards(messages, "m2")).toHaveLength(0);
    expect(
      answeredCards([message("m1", "assistant", [{ ...answered, answer: null }])], "m1"),
    ).toHaveLength(0);
  });
});

describe("carrying out a card", () => {
  const rsKey = confirmKey({ kind: "reschedule", scheduleId: ID, from: FROM, to: TO }) as string;
  const cxKey = confirmKey({ kind: "cancel", scheduleId: ID, from: FROM }) as string;
  const now = FROM - 3_600_000;

  it("moves the schedule on yes", async () => {
    const { client, calls } = fakeClient(schedule());
    const out = await carryOut(client, card(rsKey, ["yes"], now), now);
    expect(out.result).toBe("done");
    expect(calls).toEqual([`update ${new Date(TO).toISOString()}`]);
  });

  it("does nothing on no", async () => {
    const { client, calls } = fakeClient(schedule());
    expect((await carryOut(client, card(rsKey, ["no"], now), now)).result).toBe("declined");
    expect((await carryOut(client, card(cxKey, ["no"], now), now)).result).toBe("declined");
    expect(calls).toEqual([]);
  });

  it("never moves a schedule someone moved since the card", async () => {
    const moved = schedule({ scheduledAt: new Date(FROM + 600_000).toISOString() });
    const { client, calls } = fakeClient(moved);
    expect((await carryOut(client, card(rsKey, ["yes"], now), now)).result).toBe("refused");
    expect((await carryOut(client, card(cxKey, ["yes"], now), now)).result).toBe("refused");
    expect(calls).toEqual([]);
  });

  it("a second run of the same card changes nothing", async () => {
    const { client, calls } = fakeClient(schedule({ scheduledAt: new Date(TO).toISOString() }));
    expect((await carryOut(client, card(rsKey, ["yes"], now), now)).result).toBe("done");
    const cancelled = fakeClient(schedule({ status: "cancelled" }));
    expect((await carryOut(cancelled.client, card(cxKey, ["yes"], now), now)).result).toBe("done");
    expect([...calls, ...cancelled.calls]).toEqual([]);
  });

  it("an old card or a published post is not carried out", async () => {
    const { client, calls } = fakeClient(schedule());
    const old = card(cxKey, ["yes"], now - CONFIRM_MAX_AGE_MS - 1);
    expect((await carryOut(client, old, now)).result).toBe("refused");
    const published = fakeClient(schedule({ status: "published" }));
    expect((await carryOut(published.client, card(cxKey, ["yes"], now), now)).result).toBe(
      "refused",
    );
    expect([...calls, ...published.calls]).toEqual([]);
  });

  it("cancels on yes", async () => {
    const { client, calls } = fakeClient(schedule());
    expect((await carryOut(client, card(cxKey, ["yes"], now), now)).result).toBe("done");
    expect(calls).toEqual(["cancel"]);
  });
});
