import type { MirrorPullTable, MirrorPushTable, MirrorRow } from "@studio/contract";

/*
 * The columns that travel, per table (database names). Nothing else is read from a mirror row,
 * so an unknown key (a newer Mac, a typo) is ignored and no column outside this list is ever
 * written. What stays on one side (the Mac's publish state and claims, the cloud's publisher
 * lease and media, editor documents, jobs, templates) is not listed.
 */

export const PUSH_COLUMNS: Record<MirrorPushTable, readonly string[]> = {
  brands: [
    "id",
    "name",
    "slug",
    "default_language",
    "status",
    "tenant_id",
    "created_at",
    "updated_at",
  ],
  users: [
    "id",
    "tenant_id",
    "email",
    "name",
    "role",
    "password_hash",
    "disabled_at",
    "created_at",
    "updated_at",
    // 0140: the sign-in name and when the password was set (the newer password wins in the
    // cloud). An older cloud ignores both (it reads its own list only).
    "username",
    "password_set_at",
  ],
  user_brands: ["user_id", "brand_id", "created_at"],
  social_accounts: [
    "id",
    "brand_id",
    "platform",
    "handle",
    "external_id",
    "status",
    "created_at",
    "updated_at",
  ],
  social_account_tokens: [
    "social_account_id",
    "ciphertext",
    "iv",
    "scopes",
    "expires_at",
    "health",
    "checked_at",
    "key_version",
    "created_at",
    "updated_at",
  ],
  publish_locations: ["brand_id", "location_id", "name", "source", "last_used_at", "created_at"],
  assets: [
    "id",
    "brand_id",
    "kind",
    "source",
    "object_key",
    "mime_type",
    "bytes",
    "sha256",
    "width",
    "height",
    "duration_ms",
    "original_filename",
    "created_at",
    "deleted_at",
    "updated_at",
  ],
  contents: [
    "id",
    "brand_id",
    "type",
    "title",
    "brief",
    "status",
    "target_platforms",
    "caption",
    "current_version_id",
    "approved_version_id",
    "approved_hash",
    "approved_at",
    "created_at",
    "updated_at",
    "deleted_at",
    "source_kind",
    "publish_details",
  ],
  content_versions: [
    "id",
    "content_id",
    "version",
    "origin",
    "content_hash",
    "slide_count",
    "note",
    "design",
    "created_at",
    "updated_at",
  ],
  content_version_slides: [
    "version_id",
    "position",
    "html",
    "width",
    "height",
    "rendered_asset_id",
    "layers",
  ],
  client_shares: [
    "content_id",
    "brand_id",
    "version_id",
    "content_hash",
    "mode",
    "state",
    "title",
    "message",
    "shared_at",
    "shared_by",
    "decided_at",
    "decided_by",
    "decision_source",
    "decision_note",
    "decided_by_label",
    "hidden",
    "updated_at",
  ],
  client_feedback: [
    "id",
    "content_id",
    "brand_id",
    "version_id",
    "user_id",
    "author_kind",
    "author_name",
    "kind",
    "body",
    "slide_index",
    "x",
    "y",
    "created_at",
  ],
  schedules: [
    "id",
    "content_id",
    "brand_id",
    "platform",
    "social_account_id",
    "version_id",
    "content_hash",
    "scheduled_at",
    "status",
    "permalink",
    "delivery",
    "last_error",
    "external_post_id",
    "published_at",
    "publish_warnings",
    "details_rev",
    "cancelled_at",
    "created_at",
    "updated_at",
    "rev",
    "rev_at",
    "rev_source",
  ],
  post_insights: [
    "schedule_id",
    "brand_id",
    "content_id",
    "social_account_id",
    "platform",
    "external_post_id",
    "status",
    "metrics",
    "note",
    "error",
    "miss_count",
    "synced_at",
    "next_sync_at",
    "comment_count",
    "comments_synced_at",
    "updated_at",
  ],
  // The Mac's state of a request the cloud made (the request itself is the cloud's).
  mac_requests: ["id", "status", "job_id", "content_id", "error", "updated_at"],
  // Invites (the code's SHA-256 only) of customer and Admin accounts.
  user_invites: ["id", "user_id", "code_hash", "created_by", "created_at", "expires_at", "used_at"],
  // Not a table: the customer-visible part of `brands/{id}/kit.json` (logos, palette as JSON).
  brand_kits: ["brand_id", "logos", "palette"],
};

/** Primary key column(s) per pushed table. */
export const PUSH_KEYS: Record<MirrorPushTable, readonly string[]> = {
  brands: ["id"],
  users: ["id"],
  user_brands: ["user_id", "brand_id"],
  social_accounts: ["id"],
  social_account_tokens: ["social_account_id"],
  publish_locations: ["brand_id", "location_id"],
  assets: ["id"],
  contents: ["id"],
  content_versions: ["id"],
  content_version_slides: ["version_id", "position"],
  client_shares: ["content_id"],
  client_feedback: ["id"],
  schedules: ["id"],
  post_insights: ["schedule_id"],
  mac_requests: ["id"],
  user_invites: ["id"],
  brand_kits: ["brand_id"],
};

/** The parent column of the tables sent as whole sets (`replace`). */
export const REPLACE_PARENT = {
  content_version_slides: "version_id",
  user_brands: "user_id",
  publish_locations: "brand_id",
} as const;

/** The cloud change feed's columns (what the Mac applies). */
export const PULL_COLUMNS: Record<MirrorPullTable, readonly string[]> = {
  client_feedback: PUSH_COLUMNS.client_feedback,
  client_shares: PUSH_COLUMNS.client_shares,
  schedules: [
    "id",
    "content_id",
    "brand_id",
    "platform",
    "social_account_id",
    "scheduled_at",
    "status",
    "permalink",
    "last_error",
    "external_post_id",
    "published_at",
    "publish_warnings",
    "cancelled_at",
    "rev",
    "rev_at",
    "rev_source",
    "updated_at",
  ],
  publish_logs: [
    "id",
    "schedule_id",
    "attempt",
    "status",
    "external_post_id",
    "permalink",
    "error",
    "started_at",
    "finished_at",
    "created_at",
  ],
  assets: PUSH_COLUMNS.assets,
  client_uploads: ["asset_id", "brand_id", "user_id", "note", "created_at"],
  conversations: [
    "id",
    "brand_id",
    "title",
    "status",
    "last_activity_at",
    "created_at",
    "updated_at",
    "audience",
    "client_user_id",
    "client_waiting_at",
  ],
  messages: [
    "id",
    "conversation_id",
    "role",
    "status",
    "parts",
    "delta_seqs",
    "mentions",
    "entity_mentions",
    "client_message_id",
    "created_at",
    "updated_at",
    "author_kind",
    "author_user_id",
  ],
  mac_requests: [
    "id",
    "brand_id",
    "kind",
    "payload",
    "requested_by",
    "requested_by_kind",
    "conversation_id",
    "status",
    "job_id",
    "content_id",
    "error",
    "created_at",
    "updated_at",
  ],
  social_accounts: ["id", "status", "updated_at"],
  social_account_tokens: ["social_account_id", "health", "checked_at", "updated_at"],
};

export type SqlValue = string | number | null;

/** The listed columns of `row` (absent ones as null), in order. */
export function pick(row: MirrorRow, columns: readonly string[]): Record<string, SqlValue> {
  const out: Record<string, SqlValue> = {};
  for (const column of columns) {
    const value = row[column];
    out[column] = value === undefined ? null : value;
  }
  return out;
}

/** `SELECT a, b, c` list (constants above, never input). */
export function selectList(columns: readonly string[], alias?: string): string {
  return columns.map((c) => (alias ? `${alias}.${c}` : c)).join(", ");
}

/** A number column of a row (ms timestamps, revisions); null when absent or not a number. */
export function num(row: Record<string, SqlValue | undefined>, column: string): number | null {
  const value = row[column];
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export function str(row: Record<string, SqlValue | undefined>, column: string): string | null {
  const value = row[column];
  return typeof value === "string" ? value : null;
}
