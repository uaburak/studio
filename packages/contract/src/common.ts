import { z } from "zod";

/** ISO 8601 timestamp, always UTC (`...Z`). */
export const Timestamp = z.iso.datetime();
export type Timestamp = z.infer<typeof Timestamp>;

/**
 * Opaque entity id. The API mints time-ordered UUIDv7 strings, but clients
 * must not parse them; treat ids as opaque.
 */
export const EntityId = z.string().min(1).max(128);
export type EntityId = z.infer<typeof EntityId>;

/** Social platforms Studio produces content for. */
export const Platform = z.enum(["instagram", "facebook", "linkedin"]).meta({ id: "Platform" });
export type Platform = z.infer<typeof Platform>;

/**
 * Model family the user picked for a chat turn or a generation (the worker maps it to a model id).
 * `codex`: Codex CLI with its own sign-in (ChatGPT account); `gpt`: OpenAI API with the key in
 * the vault; `antigravity`: Antigravity CLI (Google account). Clients must tolerate values they
 * do not know (newer servers add models).
 */
export const AgentModel = z
  .enum([
    "opus",
    "sonnet",
    "haiku",
    "gemini-flash-lite",
    "gemini-flash",
    "gemini-pro",
    "codex",
    "gpt",
    "antigravity",
  ])
  .meta({ id: "AgentModel" });
export type AgentModel = z.infer<typeof AgentModel>;

/** Which provider runs a model family (`AiProvider` values). */
export function agentModelProvider(
  model: AgentModel,
): "claude" | "gemini" | "codex" | "openai" | "antigravity" {
  switch (model) {
    case "opus":
    case "sonnet":
    case "haiku":
      return "claude";
    case "gemini-flash-lite":
    case "gemini-flash":
    case "gemini-pro":
      return "gemini";
    case "codex":
      return "codex";
    case "gpt":
      return "openai";
    case "antigravity":
      return "antigravity";
  }
}

/** Reasoning effort the user picked for a chat turn or a generation. */
export const AgentEffort = z.enum(["low", "medium", "high", "xhigh"]).meta({ id: "AgentEffort" });
export type AgentEffort = z.infer<typeof AgentEffort>;

// --- Errors ------------------------------------------------------------------

/**
 * Machine-readable error codes. Each maps to exactly one HTTP status
 * (see ERROR_STATUS), so clients can branch on `code` alone.
 */
export const ErrorCode = z
  .enum([
    "validation_error",
    "not_found",
    "conflict",
    "invalid_transition",
    "hash_mismatch",
    "payload_too_large",
    "unsupported_media_type",
    "unauthorized",
    "forbidden",
    /**
     * Cloud mode: an `owner` session asked for a sensitive action (a Mac-only route in local mode)
     * without a recent password check. Ask for the password, `POST /api/auth/reauth`, retry.
     */
    "reauth_required",
    "rate_limited",
    /** The brand's monthly AI cap is reached: its new paid work is refused (ai.ts BRAND CAP). */
    "brand_budget_exhausted",
    /**
     * The owner's monthly AI budget is used up and "Bütçe dolunca dur" is on: new paid work is
     * refused (ai.ts OVERALL BUDGET).
     */
    "ai_budget_exhausted",
    "internal_error",
  ])
  .meta({ id: "ErrorCode" });
export type ErrorCode = z.infer<typeof ErrorCode>;

export const ERROR_STATUS = {
  validation_error: 400,
  not_found: 404,
  conflict: 409,
  invalid_transition: 409,
  hash_mismatch: 409,
  payload_too_large: 413,
  unsupported_media_type: 415,
  unauthorized: 401,
  forbidden: 403,
  reauth_required: 403,
  rate_limited: 429,
  brand_budget_exhausted: 409,
  ai_budget_exhausted: 409,
  internal_error: 500,
} as const satisfies Record<ErrorCode, number>;

export const ErrorIssue = z.object({
  /** Dotted path of the offending field, e.g. `slides.0.html`; "" for the root. */
  path: z.string(),
  message: z.string(),
});
export type ErrorIssue = z.infer<typeof ErrorIssue>;

/** The single error shape every API route uses for non-2xx responses. */
export const ApiErrorBody = z
  .object({
    error: z.object({
      code: ErrorCode,
      message: z.string(),
      /** Present for `validation_error`: one entry per failing field. */
      issues: z.array(ErrorIssue).optional(),
    }),
  })
  .meta({ id: "ApiErrorBody", description: "Error response (all non-2xx statuses)." });
export type ApiErrorBody = z.infer<typeof ApiErrorBody>;

// --- Cursor pagination -------------------------------------------------------

export const DEFAULT_PAGE_SIZE = 20;
export const MAX_PAGE_SIZE = 100;

/**
 * Query parameters shared by every list endpoint. `cursor` is the opaque
 * `nextCursor` from the previous page; omit it for the first page.
 */
export const PageQuery = z.object({
  limit: z.coerce.number().int().min(1).max(MAX_PAGE_SIZE).default(DEFAULT_PAGE_SIZE),
  cursor: z.string().min(1).max(512).optional(),
});
export type PageQuery = z.infer<typeof PageQuery>;

/** Build a list-response schema: `{ items, nextCursor }` (`null` on the last page). */
export function pageOf<T extends z.ZodType>(item: T, id: string) {
  return z
    .object({
      items: z.array(item),
      nextCursor: z.string().nullable(),
    })
    .meta({ id });
}

export interface Page<T> {
  items: T[];
  nextCursor: string | null;
}

// --- Delta sync ("yalnızca değişen") ----------------------------------------------

/**
 * Optional on the lists a phone keeps on disk (contents, assets, schedules, plans, conversations,
 * brands, products, approvals). `updatedSince` is the `syncToken` of an earlier answer (`0`: none
 * yet, send everything and a token). With it the list returns only rows created or changed since
 * then — trashed rows included, so the client sees them leave — plus `deleted` (ids removed for
 * good since then) and a fresh `syncToken`. Without it the list behaves exactly as before.
 *
 * The token is the server's clock (never the client's); the window overlaps the previous one by a
 * few seconds, so a row written in the same millisecond as the last answer comes again (clients
 * upsert by id). `reset: true`: the token was too old or unreadable — the answer is the whole
 * list and the client replaces what it kept.
 */
export const SyncQuery = z.object({
  updatedSince: z.string().min(1).max(64).optional(),
});
export type SyncQuery = z.infer<typeof SyncQuery>;

/** What a list adds when it was asked with `updatedSince` (absent otherwise). */
export const SyncFields = {
  /** Pass as `updatedSince` next time (keep the one from the first page of a paged answer). */
  syncToken: z.string().optional(),
  /** Ids removed for good since `updatedSince` (trashed rows come as items with `deletedAt`). */
  deleted: z.array(z.string()).optional(),
  /** The answer is the whole list: replace, do not merge. */
  reset: z.boolean().optional(),
};

/** `pageOf` plus the optional delta-sync fields (`SyncFields`). */
export function syncPageOf<T extends z.ZodType>(item: T, id: string) {
  return z
    .object({
      items: z.array(item),
      nextCursor: z.string().nullable(),
      ...SyncFields,
    })
    .meta({ id });
}

export interface SyncPage<T> extends Page<T> {
  syncToken?: string;
  deleted?: string[];
  reset?: boolean;
}

// --- Trash (soft delete) -------------------------------------------------------

/**
 * Deleted posts and media stay in the trash ("Silinenler") this long; the purge then removes
 * them for good, with their stored files.
 */
export const TRASH_RETENTION_DAYS = 30;

/**
 * Which rows a list returns: `exclude` (default) leaves trashed ones out, `only` lists the trash,
 * `include` both.
 */
export const TrashFilter = z.enum(["exclude", "only", "include"]).meta({ id: "TrashFilter" });
export type TrashFilter = z.infer<typeof TrashFilter>;

/** When a trashed row is purged (its `deletedAt` + the retention). */
export function purgeDate(deletedAt: string | Date): Date {
  const at = typeof deletedAt === "string" ? Date.parse(deletedAt) : deletedAt.getTime();
  return new Date(at + TRASH_RETENTION_DAYS * 86_400_000);
}

/** Reject an update body that would change nothing. */
export function nonEmptyUpdate(value: Record<string, unknown>): boolean {
  return Object.values(value).some((v) => v !== undefined);
}

/** UTF-8 byte length (zod's `.max()` counts UTF-16 code units, not bytes). */
export function utf8Length(value: string): number {
  return new TextEncoder().encode(value).byteLength;
}

/** Size guard for free-form JSON objects stored as text in D1. */
export function jsonWithin(maxBytes: number) {
  return (value: unknown) => utf8Length(JSON.stringify(value) ?? "") <= maxBytes;
}
