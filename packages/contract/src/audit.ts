import { z } from "zod";
import { EntityId, PageQuery, pageOf, Timestamp } from "./common.ts";

/*
 * Audit log (paket 1.3): who did what, kept next to the write itself (the API records an entry
 * in the same D1 batch as the change, so neither exists without the other).
 *
 *   owner:   GET /api/audit-log?brandId&entityType&entityId&action&limit&cursor   (newest first)
 *            (the Mac, a paired phone or an `owner` session)
 *
 * `actor.label` is the actor's display name at that moment (device name, account name), so the
 * entry stays readable after the device or account is gone. `detail` is small and never carries
 * a secret or token. Entries are kept indefinitely for now.
 */

export const AuditActorKind = z.enum(["local", "device", "user", "worker"]).meta({
  id: "AuditActorKind",
  description: "The Mac itself, a paired device, an account, the worker.",
});
export type AuditActorKind = z.infer<typeof AuditActorKind>;

export const AUDIT_ACTIONS = [
  "content.approve",
  "content.unapprove",
  "content.delete",
  "content.purge",
  "content.restore",
  "schedule.create",
  "schedule.move",
  "schedule.cancel",
  "schedule.publish_now",
  "publish.succeeded",
  "publish.failed",
  "social_account.connect",
  "social_account.disconnect",
  "user.create",
  "user.update",
  "user.disable",
  "user.enable",
  "user.delete",
  "user.invite",
  "user.invite_accept",
  /** The owner (or a brand's Admin) set an account's password; never the password itself. */
  "user.password_set",
  "user.self_delete",
  /** An account taken off one brand (marka → Kullanıcılar → Kaldır). */
  "user.brand_remove",
  /** Roles and permissions (0190, "Roller ve yetkiler"). */
  "role.update",
  "device.pair",
  "device.revoke",
  "publishing.cloud_set",
  "publishing.cloud_clear",
  "ai_key.save",
  "ai_key.delete",
  "ai.budget",
  /** Claude Code switched between the subscription and the Anthropic API key (never the key). */
  "ai.claude_auth",
  /** A brand's monthly AI cap set or removed (owner). */
  "brand.ai_cap",
  "worker_token.create",
  "worker_token.revoke",
  // The customer surface (Aşama 5).
  "client.share",
  "client.unshare",
  /** The agency recorded the customer's verbal approval of a post. */
  "client.verbal_approval",
  "client.approve",
  "client.request_changes",
  "client.comment",
  "client.reply",
  "client.upload",
] as const;

export const AuditAction = z.enum(AUDIT_ACTIONS).meta({ id: "AuditAction" });
export type AuditAction = z.infer<typeof AuditAction>;

export const AuditEntityType = z
  .enum([
    "content",
    "schedule",
    "social_account",
    "user",
    "role",
    "device",
    "publishing",
    "ai_key",
    "ai",
    "worker_token",
    "asset",
    "brand",
  ])
  .meta({ id: "AuditEntityType" });
export type AuditEntityType = z.infer<typeof AuditEntityType>;

export const AuditActor = z
  .object({
    kind: AuditActorKind,
    /** Device id / account id / worker token id; null for the Mac itself and the shared worker token. */
    id: z.string().nullable(),
    /** The display name at the time (device, account or worker token name). */
    label: z.string().nullable(),
  })
  .meta({ id: "AuditActor" });
export type AuditActor = z.infer<typeof AuditActor>;

export const AuditEntry = z
  .object({
    id: EntityId,
    tenantId: EntityId,
    at: Timestamp,
    actor: AuditActor,
    action: AuditAction,
    brandId: EntityId.nullable(),
    entityType: AuditEntityType,
    /** Null for singletons (the cloud publisher, the AI budget). */
    entityId: z.string().nullable(),
    /** Small, action-specific facts (never a secret or token). */
    detail: z.record(z.string(), z.unknown()),
  })
  .meta({ id: "AuditEntry", description: "One recorded action." });
export type AuditEntry = z.infer<typeof AuditEntry>;

export const AuditLogQuery = PageQuery.extend({
  brandId: EntityId.optional(),
  entityType: AuditEntityType.optional(),
  /** Needs `entityType`. */
  entityId: z.string().min(1).max(128).optional(),
  action: AuditAction.optional(),
});
export type AuditLogQuery = z.input<typeof AuditLogQuery>;

export const AuditLogList = pageOf(AuditEntry, "AuditLogList");
export type AuditLogList = z.infer<typeof AuditLogList>;
