/**
 * Fixed-window counters in D1. Keys are hashed so no raw e-mail or IP is stored.
 * One upsert per hit: SQLite evaluates every SET expression against the old row, so the
 * window reset and the increment are a single atomic statement.
 */

import { sha256Hex } from "./crypto.ts";

export interface RateRule {
  /** Namespace, e.g. "login:email". */
  name: string;
  limit: number;
  windowMs: number;
}

const MINUTE = 60_000;

export const RULES = {
  loginEmail: { name: "login:email", limit: 5, windowMs: 15 * MINUTE },
  loginIp: { name: "login:ip", limit: 30, windowMs: 15 * MINUTE },
  inviteIp: { name: "invite:ip", limit: 20, windowMs: 15 * MINUTE },
  bootstrapIp: { name: "bootstrap:ip", limit: 5, windowMs: 15 * MINUTE },
} satisfies Record<string, RateRule>;

const keyFor = async (rule: RateRule, subject: string) =>
  `${rule.name}:${await sha256Hex(subject)}`;

/** Counts one hit. Returns false when the subject is over the limit for this window. */
export async function hit(db: D1Database, rule: RateRule, subject: string, now = Date.now()) {
  const key = await keyFor(rule, subject);
  const expired = now - rule.windowMs;
  const row = await db
    .prepare(
      `INSERT INTO portal_rate_limits (key, window_start, count) VALUES (?1, ?2, 1)
       ON CONFLICT (key) DO UPDATE SET
         count = CASE WHEN window_start <= ?3 THEN 1 ELSE count + 1 END,
         window_start = CASE WHEN window_start <= ?3 THEN ?2 ELSE window_start END
       RETURNING count`,
    )
    .bind(key, now, expired)
    .first<{ count: number }>();
  return (row?.count ?? 1) <= rule.limit;
}

/** Forgets a subject's counter (e.g. the e-mail counter after a successful login). */
export async function reset(db: D1Database, rule: RateRule, subject: string) {
  await db
    .prepare("DELETE FROM portal_rate_limits WHERE key = ?")
    .bind(await keyFor(rule, subject))
    .run();
}
