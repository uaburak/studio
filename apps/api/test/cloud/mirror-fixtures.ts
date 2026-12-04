import { exports } from "cloudflare:workers";
import {
  DEFAULT_TENANT_ID,
  type MirrorBatchResult,
  type MirrorItem,
  type MirrorTokenIssued,
} from "@studio/contract";
import { expect } from "vitest";
import { newId } from "../../src/lib/ids.ts";
import { bearer, CLOUD_BASE, call, publicPeer, signedIn } from "./cloud-helpers.ts";

/*
 * The Mac's side of a mirror test: rows shaped as the Mac's database holds them (snake_case,
 * integers for times) and a mirror token minted by the owner.
 */

export async function mirrorToken(name = "Mac") {
  const me = await signedIn("owner");
  const res = await call<MirrorTokenIssued>("POST", "/api/mirror-tokens", bearer(me.token), {
    name,
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return { owner: me, token: res.body.token, id: res.body.mirror.id, m: bearer(res.body.token) };
}

export async function batch(m: Record<string, string>, items: MirrorItem[]) {
  const res = await call<MirrorBatchResult>("POST", "/api/mirror/batch", m, { items });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body;
}

export interface MacPost {
  brandId: string;
  accountId: string;
  contentId: string;
  versionId: string;
  scheduleId: string;
  hash: string;
  items: MirrorItem[];
  schedule: Record<string, string | number | null>;
  share: Record<string, string | number | null>;
}

/** A shared, approved and scheduled post of a fresh brand, as the Mac would push it. */
export function macPost(opts: { scheduledAt?: number; now?: number } = {}): MacPost {
  const now = opts.now ?? Date.now();
  const brandId = newId();
  const accountId = newId();
  const contentId = newId();
  const versionId = newId();
  const scheduleId = newId();
  const hash = "c".repeat(64);
  const schedule = {
    id: scheduleId,
    content_id: contentId,
    brand_id: brandId,
    platform: "instagram",
    social_account_id: accountId,
    version_id: versionId,
    content_hash: hash,
    scheduled_at: opts.scheduledAt ?? now + 3_600_000,
    status: "pending",
    permalink: null,
    delivery: null,
    last_error: null,
    external_post_id: null,
    published_at: null,
    publish_warnings: null,
    details_rev: 0,
    cancelled_at: null,
    created_at: now,
    updated_at: now,
    rev: 0,
    rev_at: null,
    rev_source: null,
  };
  const share = {
    content_id: contentId,
    brand_id: brandId,
    version_id: versionId,
    content_hash: hash,
    mode: "approval",
    state: "pending",
    title: "Hasat",
    message: null,
    shared_at: now,
    shared_by: "Sahip",
    decided_at: null,
    decided_by: null,
    decision_source: null,
    decision_note: null,
    decided_by_label: null,
    hidden: 0,
    updated_at: now,
  };
  const items: MirrorItem[] = [
    {
      op: "upsert",
      table: "brands",
      row: {
        id: brandId,
        name: "Gituar",
        slug: `gituar-${brandId.slice(-8)}`,
        default_language: "tr",
        status: "active",
        tenant_id: DEFAULT_TENANT_ID,
        created_at: now,
        updated_at: now,
      },
    },
    {
      op: "upsert",
      table: "social_accounts",
      row: {
        id: accountId,
        brand_id: brandId,
        platform: "instagram",
        handle: "@gituar",
        external_id: `ig-${accountId}`,
        status: "connected",
        created_at: now,
        updated_at: now,
      },
    },
    {
      op: "upsert",
      table: "social_account_tokens",
      row: {
        social_account_id: accountId,
        ciphertext: "sealed-bytes-AAAA",
        iv: "iv-BBBB",
        scopes: "[]",
        expires_at: null,
        health: "valid",
        checked_at: null,
        key_version: 2,
        created_at: now,
        updated_at: now,
      },
    },
    {
      op: "upsert",
      table: "contents",
      row: {
        id: contentId,
        brand_id: brandId,
        type: "post",
        title: "Hasat",
        brief: "",
        status: "scheduled",
        target_platforms: '["instagram"]',
        caption: "Tarladan selam",
        current_version_id: versionId,
        approved_version_id: versionId,
        approved_hash: hash,
        approved_at: now,
        created_at: now,
        updated_at: now,
        deleted_at: null,
        source_kind: null,
        publish_details: null,
      },
    },
    {
      op: "upsert",
      table: "content_versions",
      row: {
        id: versionId,
        content_id: contentId,
        version: 1,
        origin: "generated",
        content_hash: hash,
        slide_count: 1,
        note: null,
        design: null,
        created_at: now,
        updated_at: now,
      },
    },
    {
      op: "replace",
      table: "content_version_slides",
      parentId: versionId,
      rows: [
        {
          version_id: versionId,
          position: 0,
          html: "<html><body>slayt</body></html>",
          width: 1080,
          height: 1350,
          rendered_asset_id: null,
          layers: null,
        },
      ],
    },
    { op: "upsert", table: "client_shares", row: share },
    { op: "upsert", table: "schedules", row: schedule },
  ];
  return { brandId, accountId, contentId, versionId, scheduleId, hash, items, schedule, share };
}

/** Opens the mirror stream; frames are collected in `inbox`. */
export async function openStream(token: string) {
  const res = await exports.default.fetch(`${CLOUD_BASE}/api/mirror/stream`, {
    headers: { Upgrade: "websocket", ...bearer(token), ...publicPeer() },
  });
  if (res.status !== 101) throw new Error(`upgrade failed: ${res.status} ${await res.text()}`);
  const ws = res.webSocket;
  if (!ws) throw new Error("no webSocket");
  const inbox: unknown[] = [];
  ws.addEventListener("message", (event) => {
    inbox.push(JSON.parse(String(event.data)));
  });
  ws.accept();
  const closed = new Promise<number>((resolve) =>
    ws.addEventListener("close", (event) => resolve(event.code)),
  );
  return { ws, inbox, closed };
}
