/**
 * Customer portal mirror (docs/MUSTERI-PANELI-PLANI.md §4, Faz 2): every round the worker
 * pushes the customer-facing subset of each brand to the cloud publisher's `/v1/portal/*`
 * (same address and PUBLISHER_TOKEN as the cloud publisher in Ayarlar → Yayın; nothing runs
 * without one). Like the schedule poller it only pushes: the cloud never calls the Mac.
 *
 * - Brand headers (name, first kit logo) go up for every active brand.
 * - Plans (accepted only) and posts (in review or later, not trashed) go up only for brands the
 *   cloud reports as linked to a customer; what disappeared locally is deleted there.
 * - Unchanged items are skipped by comparing the payload hash with the cloud's index; images
 *   are rendered slides re-encoded as JPEG (longest side ≤ 1080 px), uploaded once per brand.
 */

import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  type Brand,
  type Content,
  type Page,
  PORTAL_MAX_MEDIA_BYTES,
  PORTAL_MAX_POST_MEDIA,
  PORTAL_MEDIA_MAX_SIDE,
  type PortalBrandContentIndex,
  type PortalBrandIndex,
  type PortalChatUsagePage,
  type PortalCommentPage,
  type PortalMedia,
  type PortalSyncResult,
  type Schedule,
} from "@studio/contract";
import sharp from "sharp";
import type { AgentSettings } from "../agent.ts";
import type { StudioApi } from "../api.ts";
import { getGeminiApiKey } from "../gemini/json-call.ts";
import { geminiCostUsd, PRICING_CHECKED_AT } from "../gemini/pricing.ts";
import type { Logger } from "../log.ts";
import { type CloudPublisherConfig, resolveCloudPublisherConfig } from "../publish/cloud-state.ts";
import { isPortalVisible, portalHash, projectPlan, projectPost } from "./project.ts";

export interface PortalSyncDeps {
  api: StudioApi;
  settings: Pick<
    AgentSettings,
    "parentEnv" | "cloudPublisherUrl" | "cloudPublisherToken" | "geminiApiKey" | "vault"
  > & { geminiModels?: AgentSettings["geminiModels"] };
  logger: Logger;
  publisherFetch?: typeof fetch;
  /** Where the comment cursor is kept between restarts (the worker state folder). */
  stateDir?: string;
}

export interface PortalRoundReport {
  skipped?: "no_cloud" | "unsupported";
  brands: number;
  linked: number;
  pushed: number;
  deleted: number;
  uploaded: number;
  /** Customer comments pulled from the cloud / replies and statuses sent back (Faz 4). */
  comments: { pulled: number; sent: number };
  /** Chat config sent / usage records stored (Faz 5). */
  chat: { configSent: boolean; usage: number };
  errors: string[];
}

const REQUEST_TIMEOUT_MS = 30_000;
const UPLOAD_TIMEOUT_MS = 120_000;
const MAX_SOURCE_BYTES = 50 * 1024 * 1024;

class CloudError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

class PortalCloud {
  constructor(
    private readonly config: CloudPublisherConfig,
    private readonly doFetch: typeof fetch,
    private readonly signal?: AbortSignal,
  ) {}

  private signalFor(ms: number) {
    const timeout = AbortSignal.timeout(ms);
    return this.signal ? AbortSignal.any([this.signal, timeout]) : timeout;
  }

  async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const res = await this.doFetch(`${this.config.url}/v1/portal${path}`, {
      method,
      headers: {
        authorization: `Bearer ${this.config.token}`,
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: this.signalFor(REQUEST_TIMEOUT_MS),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      let code = "";
      try {
        code = (JSON.parse(text) as { error?: { code?: string } }).error?.code ?? "";
      } catch {}
      throw new CloudError(
        `${method} /v1/portal${path}: HTTP ${res.status} ${code}`.trim(),
        res.status,
      );
    }
    if (res.status === 204) return undefined as T;
    return (await res.json()) as T;
  }

  async upload(brandId: string, sha256: string, bytes: Uint8Array): Promise<void> {
    const res = await this.doFetch(
      `${this.config.url}/v1/portal/brands/${encodeURIComponent(brandId)}/media/${sha256}`,
      {
        method: "PUT",
        headers: {
          authorization: `Bearer ${this.config.token}`,
          "content-type": "image/jpeg",
          "content-length": String(bytes.byteLength),
        },
        body: bytes as Uint8Array<ArrayBuffer>,
        signal: this.signalFor(UPLOAD_TIMEOUT_MS),
      },
    );
    await res.body?.cancel().catch(() => {});
    if (!res.ok)
      throw new CloudError(`upload ${sha256.slice(0, 12)}: HTTP ${res.status}`, res.status);
  }
}

async function listAll<T>(page: (cursor?: string) => Promise<Page<T>>): Promise<T[]> {
  const out: T[] = [];
  let cursor: string | undefined;
  for (let i = 0; i < 100; i++) {
    const p = await page(cursor);
    out.push(...p.items);
    if (!p.nextCursor) break;
    cursor = p.nextCursor;
  }
  return out;
}

interface PreparedMedia {
  media: PortalMedia;
  /** Kept only until the end of the round that prepared it. */
  bytes?: Uint8Array;
}

export class PortalSync {
  /** Source asset id -> prepared JPEG facts (bytes dropped after each round). */
  private readonly media = new Map<string, PreparedMedia>();
  /** brandId:sha256 -> source asset id, to re-create bytes the cloud still misses. */
  private readonly shaSource = new Map<string, string>();
  /** postId -> cheap change key and the payload built for it. */
  private readonly posts = new Map<
    string,
    { key: string; payload: ReturnType<typeof projectPost> }
  >();
  private timer: ReturnType<typeof setInterval> | undefined;
  private controller: AbortController | undefined;
  private ticking: Promise<PortalRoundReport> | undefined;
  private unsupportedLogged = false;

  constructor(private readonly deps: PortalSyncDeps) {}

  start(intervalMs: number): void {
    if (this.timer || intervalMs <= 0) return;
    this.controller = new AbortController();
    this.timer = setInterval(() => {
      void this.tick().catch((err: unknown) => {
        this.deps.logger.warn(`portal sync failed: ${(err as Error).message}`);
      });
    }, intervalMs);
    this.timer.unref?.();
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    this.controller?.abort();
    await this.ticking?.catch(() => undefined);
  }

  /** One round (also called directly by tests). Concurrent calls share the running round. */
  async tick(): Promise<PortalRoundReport> {
    if (this.ticking) return this.ticking;
    this.ticking = this.round().finally(() => {
      this.ticking = undefined;
      for (const m of this.media.values()) delete m.bytes;
    });
    return this.ticking;
  }

  private async round(): Promise<PortalRoundReport> {
    const report: PortalRoundReport = {
      brands: 0,
      linked: 0,
      pushed: 0,
      deleted: 0,
      uploaded: 0,
      comments: { pulled: 0, sent: 0 },
      chat: { configSent: false, usage: 0 },
      errors: [],
    };
    const signal = this.controller?.signal;
    const config = await resolveCloudPublisherConfig(this.deps, signal ? { signal } : {});
    if (!config.cloud) return { ...report, skipped: "no_cloud" };
    const cloud = new PortalCloud(
      config.cloud,
      this.deps.publisherFetch ?? globalThis.fetch.bind(globalThis),
      signal,
    );

    let index: PortalBrandIndex;
    try {
      index = await cloud.request<PortalBrandIndex>("GET", "/brands");
    } catch (err) {
      if (err instanceof CloudError && err.status === 404) {
        // The cloud publisher predates the portal: nothing to do until it is updated.
        if (!this.unsupportedLogged)
          this.deps.logger.info("portal sync: cloud has no /v1/portal yet");
        this.unsupportedLogged = true;
        return { ...report, skipped: "unsupported" };
      }
      throw err;
    }
    const cloudBrands = new Map(index.items.map((b) => [b.id, b]));
    const client = this.deps.api.client;
    const brands = (
      await listAll((cursor) => client.brands.list({ limit: 100, ...(cursor ? { cursor } : {}) }))
    ).filter((b) => b.status !== "archived");

    for (const brand of brands) {
      report.brands++;
      try {
        const linked = await this.syncHeader(cloud, brand, cloudBrands.get(brand.id), report);
        if (linked) {
          report.linked++;
          await this.syncContent(cloud, brand.id, report);
        }
      } catch (err) {
        if (signal?.aborted) throw err;
        report.errors.push(`${brand.id}: ${(err as Error).message}`);
        this.deps.logger.warn(`portal sync ${brand.id}: ${(err as Error).message}`);
      }
    }
    try {
      await this.syncComments(cloud, report);
    } catch (err) {
      if (signal?.aborted) throw err;
      report.errors.push(`comments: ${(err as Error).message}`);
      this.deps.logger.warn(`portal comments: ${(err as Error).message}`);
    }
    try {
      await this.syncChat(cloud, report);
    } catch (err) {
      if (signal?.aborted) throw err;
      report.errors.push(`chat: ${(err as Error).message}`);
      this.deps.logger.warn(`portal chat: ${(err as Error).message}`);
    }
    return report;
  }

  // --- customer chat (Faz 5) ---------------------------------------------------------------

  private chatState: { pushed?: string; usageCursor?: string | null } | undefined;

  private get chatFile() {
    return this.deps.stateDir ? path.join(this.deps.stateDir, "portal-chat.json") : null;
  }

  private async loadChatState() {
    if (this.chatState) return this.chatState;
    this.chatState = {};
    const file = this.chatFile;
    if (file) {
      try {
        const saved = JSON.parse(await readFile(file, "utf8")) as Record<string, unknown>;
        if (typeof saved.pushed === "string") this.chatState.pushed = saved.pushed;
        if (typeof saved.usageCursor === "string") this.chatState.usageCursor = saved.usageCursor;
      } catch {
        // Nothing saved yet.
      }
    }
    return this.chatState;
  }

  private async saveChatState() {
    const file = this.chatFile;
    if (!file || !this.chatState) return;
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, JSON.stringify(this.chatState));
  }

  /**
   * The customer chat answers with the Gemini key and Flash model set on this Mac (Ayarlar →
   * Yapay zekâ). They are sent only when they changed since the last send (the cloud seals the
   * key; it never comes back), so a model an admin picked on the web is not overwritten every
   * round. Answered turns' tokens come back as "müşteri sohbeti" spend.
   */
  private async syncChat(cloud: PortalCloud, report: PortalRoundReport) {
    const state = await this.loadChatState();
    const key = getGeminiApiKey(this.deps.settings);
    const model = this.deps.settings.geminiModels?.["gemini-flash"] ?? null;
    const fingerprint = key ? createHash("sha256").update(key).digest("hex").slice(0, 16) : null;
    const local = `${fingerprint ?? "-"}:${model ?? "-"}`;
    // Never push "no key" before this Mac ever sent one: an admin may have set it on the web.
    if (local !== state.pushed && (key || state.pushed !== undefined)) {
      try {
        await cloud.request("PUT", "/chat/config", { geminiApiKey: key ?? null, model });
        state.pushed = local;
        await this.saveChatState();
        report.chat.configSent = true;
      } catch (err) {
        if (err instanceof CloudError && err.status === 404) return; // cloud predates Faz 5
        throw err;
      }
    }

    let cursor = state.usageCursor ?? null;
    for (let page = 0; page < 20; page++) {
      let res: PortalChatUsagePage;
      try {
        res = await cloud.request(
          "GET",
          `/chat/usage${cursor ? `?after=${encodeURIComponent(cursor)}` : ""}`,
        );
      } catch (err) {
        if (err instanceof CloudError && err.status === 404) return;
        throw err;
      }
      for (let i = 0; i < res.items.length; i += 100) {
        const records = res.items.slice(i, i + 100).map((u) => {
          const at = new Date(u.occurredAt);
          return {
            provider: "gemini" as const,
            model: u.model.slice(0, 128) || "gemini",
            kind: "customer-chat",
            inputTokens: u.inputTokens,
            outputTokens: u.outputTokens,
            costUsd: geminiCostUsd(
              {
                model: u.model,
                promptTokens: u.inputTokens,
                cachedTokens: 0,
                candidatesTokens: u.outputTokens,
                thoughtsTokens: 0,
              },
              at,
            ),
            pricingVersion: PRICING_CHECKED_AT,
            occurredAt: u.occurredAt,
          };
        });
        await this.deps.api.client.workerAi.reportUsage({ records });
        report.chat.usage += records.length;
      }
      if (res.cursor && res.cursor !== cursor) {
        state.usageCursor = res.cursor;
        await this.saveChatState();
      }
      cursor = res.cursor;
      if (!res.nextCursor) break;
    }
  }

  // --- customer comments (Faz 4) -----------------------------------------------------------

  private commentCursor: string | null | undefined;

  private get cursorFile() {
    return this.deps.stateDir ? path.join(this.deps.stateDir, "portal-comments.json") : null;
  }

  private async loadCursor(): Promise<string | null> {
    if (this.commentCursor !== undefined) return this.commentCursor;
    this.commentCursor = null;
    const file = this.cursorFile;
    if (file) {
      try {
        const saved = JSON.parse(await readFile(file, "utf8")) as { cursor?: unknown };
        if (typeof saved.cursor === "string") this.commentCursor = saved.cursor;
      } catch {
        // No saved cursor yet: pull everything once (storing is idempotent).
      }
    }
    return this.commentCursor;
  }

  private async saveCursor(cursor: string) {
    this.commentCursor = cursor;
    const file = this.cursorFile;
    if (!file) return;
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, JSON.stringify({ cursor }));
  }

  /**
   * Pulls new / changed customer comments into the Mac (customer_feedback) and acknowledges
   * them, then sends the replies and statuses the owner set on the Mac. Comments only exist for
   * linked brands, so this is one pass per round.
   */
  private async syncComments(cloud: PortalCloud, report: PortalRoundReport) {
    const client = this.deps.api.client;
    let cursor = await this.loadCursor();
    for (let page = 0; page < 50; page++) {
      const query = `?limit=200${cursor ? `&after=${encodeURIComponent(cursor)}` : ""}`;
      let res: PortalCommentPage & { cursor?: string | null };
      try {
        res = await cloud.request("GET", `/comments${query}`);
      } catch (err) {
        if (err instanceof CloudError && err.status === 404) return; // cloud predates Faz 4
        throw err;
      }
      if (res.items.length > 0) {
        await client.workerCustomerFeedback.report({ items: res.items });
        await cloud.request("POST", "/comments/ack", { ids: res.items.map((c) => c.id) });
        report.comments.pulled += res.items.length;
      }
      const next = res.nextCursor ?? res.cursor ?? null;
      if (next && next !== cursor) await this.saveCursor(next);
      cursor = next;
      if (!res.nextCursor) break;
    }

    const outbox = await client.workerCustomerFeedback.outbox();
    const replyIds: string[] = [];
    for (const r of outbox.replies) {
      try {
        await cloud.request("POST", "/comments", { id: r.id, parentId: r.parentId, body: r.body });
        replyIds.push(r.id);
      } catch (err) {
        report.errors.push(`reply ${r.id}: ${(err as Error).message}`);
      }
    }
    const statuses: typeof outbox.statuses = [];
    for (const s of outbox.statuses) {
      try {
        await cloud.request("PUT", `/comments/${encodeURIComponent(s.id)}/status`, {
          status: s.status,
        });
        statuses.push(s);
      } catch (err) {
        report.errors.push(`status ${s.id}: ${(err as Error).message}`);
      }
    }
    if (replyIds.length || statuses.length) {
      await client.workerCustomerFeedback.ackOutbox({ replyIds, statuses });
      report.comments.sent += replyIds.length + statuses.length;
    }
  }

  private async syncHeader(
    cloud: PortalCloud,
    brand: Brand,
    remote: PortalBrandIndex["items"][number] | undefined,
    report: PortalRoundReport,
  ): Promise<boolean> {
    const kit = await this.deps.api.client.brandKits.get(brand.id).catch(() => null);
    const logoAsset = kit?.logos[0]?.assetId ?? null;
    const logo = logoAsset ? await this.prepare(brand.id, logoAsset) : null;
    const body = { name: brand.name.slice(0, 120), logo };
    const hash = portalHash(body);
    let missing = remote?.missingMedia ?? [];
    if (remote?.hash !== hash) {
      const res = await cloud.request<PortalSyncResult>(
        "PUT",
        `/brands/${encodeURIComponent(brand.id)}`,
        { hash, ...body },
      );
      report.pushed++;
      missing = res.missingMedia;
    }
    await this.uploadMissing(cloud, brand.id, missing, report);
    return remote?.linked ?? false;
  }

  private async syncContent(cloud: PortalCloud, brandId: string, report: PortalRoundReport) {
    const client = this.deps.api.client;
    const b = encodeURIComponent(brandId);
    const page = { limit: 100 } as const;
    const [index, plans, contents, schedules] = await Promise.all([
      cloud.request<PortalBrandContentIndex>("GET", `/brands/${b}/index`),
      listAll((cursor) =>
        client.plans.list({ ...page, brandId, status: "accepted", ...(cursor ? { cursor } : {}) }),
      ),
      listAll((cursor) =>
        client.contents.list({ ...page, brandId, ...(cursor ? { cursor } : {}) }),
      ),
      listAll((cursor) =>
        client.schedules.list({ ...page, brandId, ...(cursor ? { cursor } : {}) }),
      ),
    ]);
    const visible = contents.filter((c) => c.brandId === brandId && isPortalVisible(c));
    const visibleIds = new Set(visible.map((c) => c.id));
    const itemOf = new Map<string, string>();
    for (const plan of plans) {
      for (const item of plan.items) if (item.contentId) itemOf.set(item.contentId, item.id);
    }
    const schedulesOf = new Map<string, Schedule[]>();
    for (const s of schedules) {
      if (s.brandId !== brandId) continue;
      const list = schedulesOf.get(s.contentId) ?? [];
      list.push(s);
      schedulesOf.set(s.contentId, list);
    }

    // Posts first, so plan items can point at mirrored posts.
    const remotePosts = new Map(index.posts.map((p) => [p.id, p]));
    for (const content of visible) {
      const payload = await this.postPayload(
        brandId,
        content,
        schedulesOf.get(content.id) ?? [],
        itemOf.get(content.id) ?? null,
      );
      if (!payload) continue;
      const remote = remotePosts.get(content.id);
      let missing = remote?.missingMedia ?? [];
      if (remote?.hash !== payload.hash) {
        const res = await cloud.request<PortalSyncResult>(
          "PUT",
          `/brands/${b}/posts/${encodeURIComponent(content.id)}`,
          payload,
        );
        report.pushed++;
        missing = res.missingMedia;
      }
      await this.uploadMissing(cloud, brandId, missing, report);
    }
    for (const remote of index.posts) {
      if (visibleIds.has(remote.id)) continue;
      await cloud.request("DELETE", `/brands/${b}/posts/${encodeURIComponent(remote.id)}`);
      this.posts.delete(remote.id);
      report.deleted++;
    }

    const remotePlans = new Map(index.plans.map((p) => [p.id, p.hash]));
    const planIds = new Set<string>();
    for (const plan of plans) {
      if (plan.brandId !== brandId || plan.status !== "accepted") continue;
      planIds.add(plan.id);
      const payload = projectPlan(plan, visibleIds);
      if (remotePlans.get(plan.id) === payload.hash) continue;
      await cloud.request("PUT", `/brands/${b}/plans/${encodeURIComponent(plan.id)}`, payload);
      report.pushed++;
    }
    for (const remote of index.plans) {
      if (planIds.has(remote.id)) continue;
      await cloud.request("DELETE", `/brands/${b}/plans/${encodeURIComponent(remote.id)}`);
      report.deleted++;
    }
  }

  /** The post's payload; slides are read and re-encoded only when the post changed. */
  private async postPayload(
    brandId: string,
    content: Content,
    schedules: Schedule[],
    planItemId: string | null,
  ) {
    const key = JSON.stringify([
      content.updatedAt,
      content.currentVersion?.contentHash ?? null,
      content.status,
      planItemId,
      schedules.map((s) => [s.id, s.status, s.scheduledAt, s.publishedAt, s.permalink]),
    ]);
    const memo = this.posts.get(content.id);
    if (memo?.key === key) return memo.payload;
    const media: PortalMedia[] = [];
    if (content.currentVersion) {
      const version = await this.deps.api.client.contents.versions.get(
        content.id,
        content.currentVersion.version,
      );
      for (const slide of version.slides.slice(0, PORTAL_MAX_POST_MEDIA)) {
        if (!slide.renderedAssetId) continue;
        media.push(await this.prepare(brandId, slide.renderedAssetId));
      }
    }
    const payload = projectPost(content, schedules, planItemId, media);
    this.posts.set(content.id, { key, payload });
    return payload;
  }

  /** Rendered asset -> JPEG (longest side ≤ 1080 px) and its facts. */
  private async prepare(brandId: string, assetId: string): Promise<PortalMedia> {
    let prepared = this.media.get(assetId);
    if (!prepared) {
      prepared = await this.encode(assetId);
      this.media.set(assetId, prepared);
    }
    this.shaSource.set(`${brandId}:${prepared.media.sha256}`, assetId);
    return prepared.media;
  }

  private async encode(assetId: string): Promise<PreparedMedia> {
    const source = await this.deps.api.downloadAsset(assetId, { maxBytes: MAX_SOURCE_BYTES });
    const { data, info } = await sharp(source.bytes)
      .rotate()
      .resize({
        width: PORTAL_MEDIA_MAX_SIDE,
        height: PORTAL_MEDIA_MAX_SIDE,
        fit: "inside",
        withoutEnlargement: true,
      })
      .flatten({ background: "#ffffff" })
      .jpeg({ quality: 82, mozjpeg: true })
      .toBuffer({ resolveWithObject: true });
    const bytes = new Uint8Array(data);
    if (bytes.byteLength > PORTAL_MAX_MEDIA_BYTES) {
      throw new Error(`asset ${assetId} is still too large after re-encoding`);
    }
    return {
      bytes,
      media: {
        sha256: createHash("sha256").update(bytes).digest("hex"),
        mimeType: "image/jpeg",
        bytes: bytes.byteLength,
        width: info.width,
        height: info.height,
      },
    };
  }

  private async uploadMissing(
    cloud: PortalCloud,
    brandId: string,
    missing: readonly string[],
    report: PortalRoundReport,
  ) {
    for (const sha of missing) {
      const assetId = this.shaSource.get(`${brandId}:${sha}`);
      if (!assetId) continue; // not ours any more; the next push replaces the reference
      let prepared = this.media.get(assetId);
      if (!prepared?.bytes) {
        prepared = await this.encode(assetId);
        this.media.set(assetId, prepared);
      }
      if (prepared.media.sha256 !== sha || !prepared.bytes) {
        // The encoder produced different bytes: forget the post payloads so they re-declare.
        this.posts.clear();
        continue;
      }
      await cloud.upload(brandId, sha, prepared.bytes);
      report.uploaded++;
    }
  }
}
