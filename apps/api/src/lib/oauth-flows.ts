import { and, isNotNull, lt, or } from "drizzle-orm";
import type { Db } from "../db/client.ts";
import { oauthFlows } from "../db/schema.ts";

/*
 * Retention of the cloud connect flows (routes/oauth-flows.ts): what a flow holds sealed (the App /
 * Client Secret, the Meta user token) is wiped as soon as it ends, and on expiry at the latest the
 * next time anyone looks (a new flow, following one, the Hub's hourly purge). The rows themselves
 * go a day after they expired.
 */

/** Finished flows are deleted this long after they expired. */
const KEEP_MS = 24 * 3600_000;

/** Columns that clear every secret a flow holds. */
export const OAUTH_FLOW_WIPED = {
  secretCiphertext: null,
  secretIv: null,
  secretKeyVersion: null,
  tokenCiphertext: null,
  tokenIv: null,
  tokenKeyVersion: null,
} as const;

/** The two housekeeping statements (to run in a batch with other writes). */
export function oauthFlowHousekeeping(db: Db, now: number) {
  return [
    db.delete(oauthFlows).where(lt(oauthFlows.expiresAt, new Date(now - KEEP_MS))),
    db
      .update(oauthFlows)
      .set(OAUTH_FLOW_WIPED)
      .where(
        and(
          lt(oauthFlows.expiresAt, new Date(now)),
          or(isNotNull(oauthFlows.secretCiphertext), isNotNull(oauthFlows.tokenCiphertext)),
        ),
      ),
  ] as const;
}

/** Runs the housekeeping on its own (the Hub's hourly purge). Never throws. */
export async function sweepOAuthFlows(db: Db, now = Date.now()): Promise<void> {
  try {
    await db.batch([...oauthFlowHousekeeping(db, now)]);
  } catch (error) {
    console.warn("api: could not sweep expired connect flows", error);
  }
}
