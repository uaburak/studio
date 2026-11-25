// `canvas.import` ("Wecra dosyasından aktar", W1–W4; contract wecra-import.ts): the designs of a
// Wecra file on this Mac become the brand's posts' versions as editable Wecra documents, 1:1.
//
//   1. The Mac app copies the file out of Wecra's workspace and merges the copy (main process,
//      wecra-files.ts: Wecra's files are never written, an open Wecra app is never touched).
//   2. The page's frames are matched with the brand's posts by number (wecra-import/mapping.ts);
//      `dryRun` stops here with the mapping.
//   3. Per matched post: a document with only its frames, in slide order, and what they use
//      (wecra-import/extract.ts) opens in Wecra's engine with the brand's fonts and its pictures;
//      the frames must fit the post (frames.ts); it is stored as the post's `manual_edit` version
//      exactly as the canvas saves one (save.ts: 2x renders, facts, pictures as the brand's
//      assets, the bundle, checks), noted "Wecra'dan aktarıldı: <file> / <frame> (#<hash>)".
//   4. Its renders are compared with the image the post had approved (pixel-diff.ts).
//   5. K1: the version is approved (once its checks ran; their result is reported) and the
//      post's pending schedules — cancelled by the API when a version is added, approval being
//      bound to a hash — are created again at the same times on the same accounts. A post whose
//      publish time is under 15 minutes away is left alone; a published or publishing one takes
//      no new version (the API refuses): reported, what was published does not change.
//
// Running it twice is safe: a post whose current version is this very import (the hash in its
// note) is skipped — or, when an earlier run stopped before approving, approved and rescheduled
// (the schedules its version cancelled).

import { decodeMessage, encodeMessage } from "@shared/schema/codec";
import {
  type ApiClient,
  type CanvasImportOutput,
  CanvasImportPayload,
  type Content,
  type ContentVersion,
  type Job,
  type Schedule,
  type WecraImportMatch,
  type WecraImportResult,
} from "@studio/contract";
import { messageToEngine } from "@/store/engineMessage";
import type { WecraFilesBridge, WecraOpenedFile } from "../../../shared/wecra-files.ts";
import { BundleImages } from "../post-editor/wecra/bundle.ts";
import { canvasFrames, frameBlocker, postFormat } from "../post-editor/wecra/frames.ts";
import { sha256Hex } from "../post-editor/wecra/hash.ts";
import { captureDocument, createCanvasVersion } from "../post-editor/wecra/save.ts";
import { extractPost, indexWecraDocument, type WecraSource } from "../wecra-import/extract.ts";
import { type ImportMatch, pickPage, planImport } from "../wecra-import/mapping.ts";
import {
  combineDiffs,
  compareRgba,
  type DecodeImage,
  type PixelDiff,
} from "../wecra-import/pixel-diff.ts";
import {
  CanvasJobError,
  type CanvasRunnerDeps,
  check,
  LOCKED,
  picturesReady,
  type RunnerApi,
  servePictures,
} from "./run.ts";

/** What the import asks of the API beyond the other canvas jobs. */
export type ImportApi = RunnerApi & {
  contents: Pick<ApiClient["contents"], "get" | "list" | "approve"> & {
    versions: Pick<ApiClient["contents"]["versions"], "get" | "create" | "list">;
  };
  schedules: Pick<ApiClient["schedules"], "list" | "create">;
  jobs: Pick<ApiClient["jobs"], "get" | "create">;
  assets: Pick<ApiClient["assets"], "list" | "upload" | "contentUrl">;
};

export interface ImportDeps extends Omit<CanvasRunnerDeps, "api"> {
  api: ImportApi;
  /** The main process's Wecra files (absent: not the Mac app). */
  wecraFiles?: WecraFilesBridge;
  /** Pictures decoded at a size (the pixel difference; absent: not compared). */
  decodeImage?: DecodeImage;
  /** Waits (the checks' poll; tests pass a quick one). */
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

/** A pending schedule this close to its time is left alone (its post is not re-imported). */
const SOON_MS = 15 * 60 * 1000;
/** How long the new version's checks may run before it is approved anyway (reported). */
const CHECK_WAIT_MS = 120_000;

const fingerprintOf = (note: string | null | undefined) =>
  /\(#([0-9a-f]{12})\)\s*$/.exec(note ?? "")?.[1];

async function allPages<T>(
  get: (cursor: string | undefined) => Promise<{ items: T[]; nextCursor: string | null }>,
  max = 50,
): Promise<T[]> {
  const out: T[] = [];
  let cursor: string | undefined;
  for (let i = 0; i < max; i++) {
    const page = await get(cursor);
    out.push(...page.items);
    if (!page.nextCursor) break;
    cursor = page.nextCursor;
  }
  return out;
}

const describe = (e: unknown) => (e instanceof Error ? e.message : String(e)).slice(0, 600);

/** The image of each slide of a version (its render, else the picture its HTML shows). */
function slideImageIds(version: ContentVersion): (string | null)[] {
  return version.slides.map((s) => {
    if (s.renderedAssetId) return s.renderedAssetId;
    const m = /\/media\/([^/"'?#.]+)(?:\.[a-z]+)?/.exec(s.html);
    return m?.[1] ? decodeURIComponent(m[1]) : null;
  });
}

/** `canvas.import` (see the top). */
export async function importCanvasJob(job: Job, deps: ImportDeps): Promise<CanvasImportOutput> {
  const payload = CanvasImportPayload.parse(job.payload);
  const brandId = job.brandId;
  if (!brandId) throw new CanvasJobError("canvas.import işi için brandId gerekli.");
  const files = deps.wecraFiles;
  if (!files)
    throw new CanvasJobError("Wecra dosyaları yalnızca Studio'nun Mac uygulamasından okunur.");
  const { api } = deps;
  deps.progress?.(0.02, "Wecra dosyası kopyalanıyor");
  const opened = await files.open(payload.fileKey);
  try {
    check(deps.signal);
    const posts = await allPages((cursor) =>
      api.contents.list({ brandId, limit: 100, ...(cursor ? { cursor } : {}) }),
    );
    const page = pickPage(opened.pages, payload.page, posts);
    if (!page)
      throw new CanvasJobError(
        `“${opened.name}” dosyasında “${payload.page}” sayfası yok. Sayfalar: ${opened.pages.map((p) => p.name).join(", ")}`,
      );
    const plan = planImport(page.frames, posts);
    const only = payload.only ? new Set(payload.only.map(Number)) : null;
    const output: CanvasImportOutput = {
      file: { fileKey: opened.fileKey, name: opened.name },
      page: { id: page.id, name: page.name },
      dryRun: payload.dryRun,
      matches: plan.matches.map((m) => ({
        number: m.number,
        contentId: m.post.id,
        title: m.post.title,
        type: m.post.type,
        status: m.post.status,
        frames: m.frames.map((f) => ({ id: f.id, name: f.name, width: f.width, height: f.height })),
        action:
          m.problem || (only && !only.has(Number(m.number))) || LOCKED.has(m.post.status)
            ? "skip"
            : "import",
        ...(m.problem
          ? { reason: m.problem }
          : only && !only.has(Number(m.number))
            ? { reason: "Bu aktarımda seçilmedi." }
            : LOCKED.has(m.post.status)
              ? { reason: lockedReason(m.post.status) }
              : {}),
      })),
      unmatchedFrames: plan.unmatchedFrames.map((f) => ({
        id: f.id,
        name: f.name,
        width: f.width,
        height: f.height,
        reason: f.reason,
      })),
      unmatchedPosts: plan.unmatchedPosts.map((p) => ({
        contentId: p.id,
        title: p.title,
        status: p.status,
        reason: p.reason,
      })),
      notes: [...opened.notes],
      summary: { matched: plan.matches.length, imported: 0, approved: 0, skipped: 0, failed: 0 },
    };
    const todo = output.matches.filter((m) => m.action === "import");
    if (!payload.dryRun && todo.length) {
      deps.progress?.(0.05, "Wecra belgesi okunuyor");
      const src = indexWecraDocument(decodeMessage(await files.read(opened.copyId, "document")));
      check(deps.signal);
      const images = new BundleImages();
      await rememberBrandImages(api, brandId, images);
      await deps.prepareFonts(brandId);
      for (const [i, entry] of todo.entries()) {
        check(deps.signal);
        // Between posts the page goes to the jobs waiting behind this one (a design session's
        // calls would otherwise wait for the whole file), then this brand's fonts are put back.
        if (i > 0 && deps.yieldTurn) {
          await deps.yieldTurn();
          check(deps.signal);
          await deps.prepareFonts(brandId);
        }
        deps.progress?.(0.08 + (0.9 * i) / todo.length, `${entry.number} · ${entry.title}`);
        const match = plan.matches.find((m) => m.post.id === entry.contentId) as ImportMatch;
        try {
          Object.assign(
            entry,
            await importOne({ deps, job, payload, opened, src, images, pageId: page.id, match }),
          );
        } catch (e) {
          if (deps.signal?.aborted) throw e;
          entry.action = "failed";
          entry.reason = describe(e);
        }
      }
    }
    for (const m of output.matches) {
      if (m.action === "imported") output.summary.imported++;
      if (m.action === "skip") output.summary.skipped++;
      if (m.action === "failed") output.summary.failed++;
      if (m.result?.approved) output.summary.approved++;
    }
    deps.progress?.(1, "Tamamlandı");
    return output;
  } finally {
    await files.close(opened.copyId).catch(() => {});
  }
}

function lockedReason(status: string): string {
  return status === "published"
    ? "Yayımlanmış: API yeni sürüm kabul etmez; yayımlanan değişmedi."
    : "Yayınlanıyor: şu an değiştirilemez.";
}

/** The brand's pictures by their bytes' hash: a picture already in Medya is never uploaded again. */
async function rememberBrandImages(api: ImportApi, brandId: string, images: BundleImages) {
  try {
    const assets = await allPages(
      (cursor) =>
        api.assets.list({ brandId, kind: "image", limit: 100, ...(cursor ? { cursor } : {}) }),
      30,
    );
    for (const a of assets)
      if (a.sha256 && a.mimeType)
        images.remember({ assetId: a.id, sha256: a.sha256, mimeType: a.mimeType, bytes: a.bytes });
  } catch {
    // Uploaded again then (the import itself does not depend on it).
  }
}

interface OneInput {
  deps: ImportDeps;
  job: Job;
  payload: CanvasImportPayload;
  opened: WecraOpenedFile;
  src: WecraSource;
  images: BundleImages;
  pageId: string;
  match: ImportMatch;
}

/** One post imported (see the top, 3–5). */
async function importOne(o: OneInput): Promise<Partial<WecraImportMatch>> {
  const { deps, payload, opened, src, images, match } = o;
  const { api } = deps;
  const now = deps.now?.() ?? Date.now();
  const content = await api.contents.get(match.post.id);
  if (LOCKED.has(content.status)) return { action: "skip", reason: lockedReason(content.status) };

  const extracted = extractPost(src, { pageId: o.pageId, frameIds: match.frames.map((f) => f.id) });
  const fingerprint = (await sha256Hex(encodeMessage(extracted.message))).slice(0, 12);
  const note = `Wecra'dan aktarıldı: ${opened.name} / ${match.frames[0]?.name ?? match.number} (#${fingerprint})`;

  const current = content.currentVersion
    ? await api.contents.versions.get(content.id, content.currentVersion.version)
    : null;
  const pending = (
    await api.schedules.list({ contentId: content.id, status: "pending", limit: 100 })
  ).items;
  const soon = pending.find((s) => Date.parse(s.scheduledAt) - now < SOON_MS);
  if (soon)
    return {
      action: "skip",
      reason: `Yayın saati çok yakın (${soon.scheduledAt}); dokunulmadı.`,
    };

  // This very import is the current version already.
  if (current && fingerprintOf(current.note) === fingerprint && !payload.force) {
    if (content.status === "approved" || content.status === "scheduled" || !payload.approve)
      return { action: "skip", reason: `Zaten aktarıldı (v${current.version}).` };
    // An earlier run stopped before approving: approve it and put back what its version cancelled.
    const cancelled = (
      await api.schedules.list({ contentId: content.id, status: "cancelled", limit: 100 })
    ).items.filter(
      (s) =>
        s.cancelledAt &&
        Date.parse(s.cancelledAt) >= Date.parse(current.createdAt) - 10_000 &&
        Date.parse(s.scheduledAt) - now >= SOON_MS,
    );
    const result = await approveAndReschedule(o, content, current, cancelled, null, null);
    return { action: "imported", reason: "Önceki aktarım onaylanmamıştı; tamamlandı.", result };
  }

  // The image the post had approved (else its current one): what the new render is compared to.
  let baseline: ContentVersion | null = current;
  if (content.approval && content.approval.versionId !== current?.id) {
    const summaries = (await api.contents.versions.list(content.id, { limit: 100 })).items;
    const approved = summaries.find((v) => v.id === content.approval?.versionId);
    if (approved) baseline = await api.contents.versions.get(content.id, approved.version);
  }

  // The post's document in Wecra's engine.
  let missing = 0;
  for (const sha1 of extracted.images) {
    if (images.map.has(sha1)) continue;
    if (!opened.images.includes(sha1)) {
      missing++;
      continue;
    }
    images.map.set(
      sha1,
      (await o.deps.wecraFiles?.read(opened.copyId, `image:${sha1}`)) as Uint8Array,
    );
  }
  const editor = await deps.openEditor(
    messageToEngine(extracted.message as never),
    images,
    content.title,
  );
  let version: ContentVersion;
  let checkJobId: string | null;
  try {
    const { ed } = editor;
    servePictures(ed);
    await deps.settle(ed);
    const first = baseline?.slides[0] ?? match.frames[0];
    const blocker = frameBlocker(
      content.type,
      canvasFrames(ed),
      postFormat(content.type, first ? { width: first.width, height: first.height } : null),
    );
    if (blocker) return { action: "skip", reason: blocker };
    await picturesReady(ed);
    check(deps.signal);
    const capture = captureDocument(ed);
    const created = await createCanvasVersion({
      api,
      content,
      ed,
      capture,
      images,
      sourceVersion: null,
      origin: "manual_edit",
      note,
      jobId: o.job.id,
    });
    version = created.version;
    checkJobId = (await created.check)?.id ?? null;
  } finally {
    editor.close();
  }

  const diff = await compareVersions(deps, baseline, version);
  const allowed =
    payload.maxDiffPercent === undefined ||
    (diff !== null && diff.meanPercent <= payload.maxDiffPercent);
  const result = payload.approve
    ? await approveAndReschedule(
        o,
        content,
        version,
        pending,
        diff,
        allowed
          ? null
          : `Piksel farkı %${diff?.meanPercent ?? "?"} > %${payload.maxDiffPercent}; onaylanmadı.`,
        checkJobId,
      )
    : emptyResult(version, diff, "Onay istenmedi.");
  result.images = { total: extracted.images.length, missing };
  return { action: "imported", result };
}

function emptyResult(
  version: ContentVersion,
  diff: WecraImportResult["diff"],
  approveError?: string,
): WecraImportResult {
  return {
    version: version.version,
    approved: false,
    ...(approveError ? { approveError } : {}),
    schedules: [],
    diff,
    images: { total: 0, missing: 0 },
  };
}

/** K1: the version approved (after its checks) and the schedules put back. */
async function approveAndReschedule(
  o: OneInput,
  content: Content,
  version: ContentVersion,
  schedules: readonly Schedule[],
  diff: WecraImportResult["diff"],
  refused: string | null,
  checkJobId: string | null = null,
): Promise<WecraImportResult> {
  const { api } = o.deps;
  const result = emptyResult(version, diff, refused ?? undefined);
  if (refused) {
    if (schedules.length)
      result.approveError = `${refused} ${schedules.length} planlı yayın iptal kaldı.`;
    return result;
  }
  if (checkJobId) result.checkStatus = await waitForJob(o.deps, checkJobId);
  try {
    await api.contents.approve(content.id, { hash: version.contentHash, acknowledgeChecks: true });
    result.approved = true;
  } catch (e) {
    result.approveError = describe(e);
    return result;
  }
  const now = o.deps.now?.() ?? Date.now();
  for (const s of schedules) {
    const entry: WecraImportResult["schedules"][number] = {
      platform: s.platform,
      scheduledAt: s.scheduledAt,
    };
    if (Date.parse(s.scheduledAt) <= now) entry.error = "Saati geçmiş; yeniden planlanmadı.";
    else
      try {
        const created = await api.schedules.create({
          contentId: content.id,
          socialAccountId: s.socialAccountId,
          platform: s.platform,
          scheduledAt: s.scheduledAt,
        });
        entry.scheduleId = created.id;
      } catch (e) {
        entry.error = describe(e);
      }
    result.schedules.push(entry);
  }
  return result;
}

/** A job's end state (or the last one seen when the wait ran out). */
async function waitForJob(deps: ImportDeps, jobId: string): Promise<string> {
  const sleep = deps.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const deadline = (deps.now?.() ?? Date.now()) + CHECK_WAIT_MS;
  let status = "unknown";
  for (;;) {
    try {
      const j = await deps.api.jobs.get(jobId);
      status = j.status;
      if (status === "succeeded" || status === "failed" || status === "cancelled") return status;
    } catch {
      return status;
    }
    if ((deps.now?.() ?? Date.now()) >= deadline || deps.signal?.aborted) return status;
    await sleep(1_500);
  }
}

/** The new renders against the baseline's images, at the slide's size. */
async function compareVersions(
  deps: ImportDeps,
  baseline: ContentVersion | null,
  version: ContentVersion,
): Promise<WecraImportResult["diff"]> {
  if (!baseline || !deps.decodeImage) return null;
  const before = slideImageIds(baseline);
  const after = slideImageIds(version);
  const slides: (PixelDiff | null)[] = [];
  for (const [i, s] of version.slides.entries()) {
    const a = after[i];
    const b = before[i];
    if (!a || !b) {
      slides.push(null);
      continue;
    }
    try {
      const [na, nb] = await Promise.all([
        deps.fetchAsset(a).then((bytes) => deps.decodeImage?.(bytes, s.width, s.height)),
        deps.fetchAsset(b).then((bytes) => deps.decodeImage?.(bytes, s.width, s.height)),
      ]);
      slides.push(na && nb ? compareRgba(na, nb) : null);
    } catch {
      slides.push(null);
    }
  }
  return { ...combineDiffs(slides), slides, againstVersion: baseline.version };
}
