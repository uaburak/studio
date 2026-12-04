import {
  AUTH_MAX_FAILURES_PER_ACCOUNT,
  AUTH_MAX_FAILURES_PER_CLIENT,
  AUTH_MAX_INVITE_FAILURES_PER_CLIENT,
  AUTH_RATE_WINDOW_MS,
} from "@studio/contract";
import { sql } from "drizzle-orm";
import type { Db } from "../db/client.ts";
import { rateLimits } from "../db/schema.ts";
import { sha256Hex } from "./crypto.ts";

/*
 * Failure counters for sign-in and invites (paket 1.1), fixed windows in D1 (`rate_limits`).
 * (Cloud mode's general request limit is counted in memory instead: `MemoryRateLimiter` below.)
 * Based on the customer panel branch's rate-limit.ts, with its flaw fixed: there every attempt
 * counted, a successful sign-in included, so a busy office address (or someone typing the
 * owner's e-mail) locked people out. Here only FAILURES count:
 *
 *   1. `reserve` counts the attempt BEFORE the password is checked (one atomic upsert per key),
 *      so a burst of concurrent guesses cannot get past the limit;
 *   2. over the limit the attempt is refused (429) without checking anything;
 *   3. a success gives the attempt back (`release`: the e-mail's counter is cleared, the
 *      address's goes down by one); a failure keeps it.
 *
 * The address and the account have separate counters, so an attacker spraying many accounts from
 * one address and one guessing a single account from many addresses are both stopped. Keys are
 * `<rule>:<sha256(subject)>`: no raw username, e-mail or address is stored.
 */

export interface RateRule {
  name: string;
  limit: number;
  windowMs: number;
}

export const RULES = {
  /**
   * Per account: the subject is the account found (`user:<id>`, lib/accounts.ts
   * `accountForIdentifier`), so its username and e-mail share one counter; an identifier that
   * names no account is counted by its normalized form.
   */
  loginAccount: {
    name: "login:account",
    limit: AUTH_MAX_FAILURES_PER_ACCOUNT,
    windowMs: AUTH_RATE_WINDOW_MS,
  },
  loginClient: {
    name: "login:client",
    limit: AUTH_MAX_FAILURES_PER_CLIENT,
    windowMs: AUTH_RATE_WINDOW_MS,
  },
  inviteClient: {
    name: "invite:client",
    limit: AUTH_MAX_INVITE_FAILURES_PER_CLIENT,
    windowMs: AUTH_RATE_WINDOW_MS,
  },
  /** Cloud mode's one-time first-owner setup: wrong bootstrap tokens per client address. */
  bootstrapClient: {
    name: "bootstrap:client",
    limit: 10,
    windowMs: AUTH_RATE_WINDOW_MS,
  },
  /** Cloud connect flow redirects (public): unknown or used `state` values per client address. */
  oauthCallbackClient: {
    name: "oauth-callback:client",
    limit: 20,
    windowMs: AUTH_RATE_WINDOW_MS,
  },
} satisfies Record<string, RateRule>;

/** Cloud mode default: requests per minute per session (workers: REQUEST_WORKER_FACTOR times). */
export const DEFAULT_REQUESTS_PER_MINUTE = 600;
export const REQUEST_WORKER_FACTOR = 3;

/**
 * Cloud mode's request limit (every request counts, not only failures): a fixed one-minute
 * window per session or worker token, counted in memory (`requestLimiter`).
 * `STUDIO_RATE_LIMIT_PER_MINUTE` overrides the default.
 */
export function requestRule(
  env: { STUDIO_RATE_LIMIT_PER_MINUTE?: string | undefined },
  worker: boolean,
): RateRule {
  const raw = Number.parseInt(env.STUDIO_RATE_LIMIT_PER_MINUTE ?? "", 10);
  const base = Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_REQUESTS_PER_MINUTE;
  return {
    name: worker ? "req:worker" : "req:session",
    limit: worker ? base * REQUEST_WORKER_FACTOR : base,
    windowMs: 60_000,
  };
}

/**
 * Cloud mode's per-session / per-worker request limit, counted in memory (fixed one-minute
 * windows per isolate), never in D1. It is a guard against a runaway client loop, not a security
 * boundary: writing a D1 row for every request would cost more than the requests themselves (and
 * an idle setup makes thousands a day). A deployment with several isolates counts per isolate, so
 * the effective limit is approximate (at most the limit per isolate); that is enough to stop a
 * loop. The identity routes (sign-in, invites, bootstrap) keep their exact D1 counters above:
 * they are rare and guard passwords.
 */
export class MemoryRateLimiter {
  private readonly windows = new Map<string, { start: number; count: number }>();

  constructor(private readonly maxKeys = 10_000) {}

  /** Counts one request; refuses it when the subject already used up its window. */
  hit(rule: RateRule, subject: string, now = Date.now()): Reservation {
    const key = `${rule.name}:${subject}`;
    let entry = this.windows.get(key);
    if (!entry || entry.start <= now - rule.windowMs) {
      entry = { start: now, count: 0 };
      this.windows.set(key, entry);
      if (this.windows.size > this.maxKeys) this.prune(now, rule.windowMs);
    }
    entry.count++;
    if (entry.count <= rule.limit) return { ok: true };
    return {
      ok: false,
      retryAfterSeconds: Math.max(1, Math.ceil((entry.start + rule.windowMs - now) / 1000)),
    };
  }

  /** Subjects with a live window (tests). */
  get size(): number {
    return this.windows.size;
  }

  private prune(now: number, windowMs: number): void {
    for (const [key, entry] of this.windows) {
      if (entry.start <= now - windowMs) this.windows.delete(key);
    }
    // Still too many live subjects: forget the oldest (Map keeps insertion order).
    for (const key of this.windows.keys()) {
      if (this.windows.size <= this.maxKeys) break;
      this.windows.delete(key);
    }
  }
}

/** The isolate's request limiter (middleware/access.ts). */
export const requestLimiter = new MemoryRateLimiter();

/** Rows whose window ended this long ago are deleted now and then. */
const STALE_MS = 24 * 3600_000;

async function keyFor(rule: RateRule, subject: string): Promise<string> {
  return `${rule.name}:${await sha256Hex(subject)}`;
}

export type Reservation = { ok: true } | { ok: false; retryAfterSeconds: number };

/** Counts one attempt; refuses it when the subject already used up its window. */
export async function reserve(
  db: Db,
  rule: RateRule,
  subject: string,
  now = Date.now(),
): Promise<Reservation> {
  const key = await keyFor(rule, subject);
  const expired = now - rule.windowMs;
  // SQLite evaluates every SET expression against the old row, so the window reset and the
  // increment are one atomic statement.
  const rows = await db.all<{ count: number; window_start: number }>(sql`
    insert into ${rateLimits} (key, window_start, count) values (${key}, ${now}, 1)
    on conflict (key) do update set
      count = case when window_start <= ${expired} then 1 else count + 1 end,
      window_start = case when window_start <= ${expired} then ${now} else window_start end
    returning count, window_start`);
  const row = rows[0];
  if (!row || row.count <= rule.limit) return { ok: true };
  return {
    ok: false,
    retryAfterSeconds: Math.max(1, Math.ceil((row.window_start + rule.windowMs - now) / 1000)),
  };
}

/** Gives back one reserved attempt (it succeeded, or another counter refused it). */
export async function release(db: Db, rule: RateRule, subject: string): Promise<void> {
  const key = await keyFor(rule, subject);
  await db.run(sql`update ${rateLimits} set count = max(count - 1, 0) where key = ${key}`);
}

/** Forgets the subject's counter (the account's after a successful sign-in). */
export async function clear(db: Db, rule: RateRule, subject: string): Promise<void> {
  const key = await keyFor(rule, subject);
  await db.run(sql`delete from ${rateLimits} where key = ${key}`);
}

/** Drops long-finished windows (called on failures, so the table stays small). */
export async function sweep(db: Db, now = Date.now()): Promise<void> {
  await db.run(sql`delete from ${rateLimits} where window_start < ${now - STALE_MS}`);
}
