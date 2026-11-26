import { z } from "zod";
import { EntityId, Timestamp } from "./common.ts";

/*
 * Worker tokens. Local mode keeps the single `WORKER_TOKEN` the Mac app hands its worker. Once the
 * API runs in the cloud there are several workers (the one on the Mac while it is on, a cloud
 * container), each with its own token the owner mints here and can revoke alone:
 *
 *   GET    /api/workers/tokens          (owner)       -> { items }
 *   POST   /api/workers/tokens {name}   (Mac / owner with a recent password check)
 *                                                      -> { worker, token }  (token shown once)
 *   DELETE /api/workers/tokens/{id}     (owner)       revoked; its open hub socket closes
 *
 * The worker sends `Authorization: Bearer swt_…` on /api/hub and /api/worker/*. Only the token's
 * SHA-256 is stored. In cloud mode the `WORKER_TOKEN` environment variable is not accepted.
 */

export const WORKER_TOKEN_PREFIX = "swt_";
export const WORKER_TOKEN_RE = new RegExp(`^${WORKER_TOKEN_PREFIX}[A-Za-z0-9_-]{43}$`);

export const WorkerTokenSecret = z
  .string()
  .regex(WORKER_TOKEN_RE, "worker token is swt_ + 43 base64url characters")
  .meta({ id: "WorkerTokenSecret" });

export const WorkerToken = z
  .object({
    id: EntityId,
    /** "Mac", "Bulut worker" … (shown in the audit log as the worker's name). */
    name: z.string(),
    /** The account that minted it; null when the Mac itself did. */
    createdBy: z.string().nullable(),
    createdAt: Timestamp,
    /** Last authenticated request (written at most once a minute). */
    lastSeenAt: Timestamp.nullable(),
    revokedAt: Timestamp.nullable(),
    /** A hub socket of this token is open right now. */
    connected: z.boolean(),
  })
  .meta({ id: "WorkerToken", description: "A worker's credential (never the token itself)." });
export type WorkerToken = z.infer<typeof WorkerToken>;

export const WorkerTokenList = z
  .object({ items: z.array(WorkerToken) })
  .meta({ id: "WorkerTokenList", description: "Newest first, revoked ones included." });
export type WorkerTokenList = z.infer<typeof WorkerTokenList>;

export const WorkerTokenCreate = z
  .object({ name: z.string().trim().min(1).max(80) })
  .meta({ id: "WorkerTokenCreate" });
export type WorkerTokenCreate = z.input<typeof WorkerTokenCreate>;

export const WorkerTokenIssued = z
  .object({
    worker: WorkerToken,
    /** `Authorization: Bearer <token>` for the worker. Shown only here; the server keeps its hash. */
    token: WorkerTokenSecret,
  })
  .meta({ id: "WorkerTokenIssued" });
export type WorkerTokenIssued = z.infer<typeof WorkerTokenIssued>;
