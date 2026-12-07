// Çıktı klasörü: Studio's finished work as plain files in a folder the owner chose
// (`DesktopSettings.outputFolder`), brand by brand, product by product (layout.ts). Studio's own
// data folder stays as it is; this is a copy, an archive.
//
// What is written:
// - an APPROVED post, reel or story: the approved version's rendered files (a carousel's every
//   slide; a reel's video) and a small .txt with its caption, as soon as it is approved — by the
//   owner on any device (`Content.approval`) or by the customer (`Content.clientShare` approved,
//   for the version they were sent);
// - every picture the API GENERATED (`image.generate` jobs: AI pictures, product pictures), as
//   soon as it is made.
// Drafts, in-between versions and uploaded source media are never written.
//
// Where the events come from (decided here, in the main process): the API itself is the source
// of truth, read with the owner's credentials like the notices read it (activity-notices.ts), so
// an approval made on the iPhone or by a customer counts the same as one made on this Mac, and
// cloud mode works the same against the cloud API. The post list's delta sync
// (`GET /api/contents?updatedSince=`) returns every post whose approval, customer decision or
// renders changed since the last look; finished picture jobs are read newest first
// (`GET /api/jobs?type=image.generate&status=succeeded`). The job stream's nudges
// (`studio.changed` `contents` / `client-shares`, finished picture and render jobs, every
// reconnect) start a look at once; a slow poll is the safety net. The token, the last scan and
// what was written where are kept in the state folder (ledger.ts): what was approved or made
// while the app was closed is written on the next start, and nothing is written twice.
//
// The folder not chosen, gone (an external disk not plugged in) or not writable: nothing
// crashes, the work waits in the notebook, a Turkish notice says so (at most once a day per
// reason), and the next look after the folder is back writes it. Another folder chosen later:
// earlier files stay where they are; new ones go to the new folder.
import { createHash } from "node:crypto";
import {
  accessSync,
  constants,
  existsSync,
  mkdirSync,
  renameSync,
  rmdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join } from "node:path";
import { type Content, type ContentVersion, type Job, readReelVersionInfo } from "@studio/contract";
import type { NoticeInput } from "../../shared/ipc.ts";
import type { StreamListener } from "../activity-notices.ts";
import { type ApiTarget, apiAuthHeaders, apiHttpUrl, isCloudTarget } from "../cloud/target.ts";
import {
  baseName,
  CAPTION_FILE,
  captionText,
  dayStamp,
  extensionFor,
  freeStem,
  outputDir,
  promptTitle,
  slideFileName,
} from "./layout.ts";
import { type ImageJobInfo, type LedgerEntry, OutputLedger, type PendingItem } from "./ledger.ts";

/** Where a click on the folder notices goes (Ayarlar, where the folder is chosen). */
export const OUTPUT_FOLDER_ROUTE = "settings:advanced";
/** A waiting item is given up after this many failed tries (a reel without video…). */
export const MAX_ATTEMPTS = 50;
/** Picture jobs created this long before the last scan are still looked at (long queues). */
export const SCAN_MARGIN_MS = 3 * 86_400_000;
/** `studio.changed` topics that may mean a new approval. */
const NUDGE_TOPICS = new Set(["contents", "client-shares"]);
/** Finished jobs that may bring something to write (a new picture, a post's renders). */
const NUDGE_JOBS = new Set(["image.generate", "content.render"]);

// --- the folder ----------------------------------------------------------------------------------

export type FolderState =
  | { kind: "ready"; root: string }
  | { kind: "unset" }
  | { kind: "missing"; root: string }
  | { kind: "unwritable"; root: string; reason: string };

/** Whether files can be written to the chosen folder now (it is never created: a disk may be away). */
export function folderState(raw: string): FolderState {
  const root = raw.trim();
  if (!root) return { kind: "unset" };
  if (!isAbsolute(root)) return { kind: "missing", root };
  try {
    if (!statSync(root).isDirectory()) return { kind: "missing", root };
  } catch {
    return { kind: "missing", root };
  }
  try {
    accessSync(root, constants.W_OK);
  } catch {
    return { kind: "unwritable", root, reason: "Klasöre yazma izni yok" };
  }
  return { kind: "ready", root };
}

/** The notice for a folder that cannot take the waiting outputs (one per reason and day). */
export function folderNotice(
  state: Exclude<FolderState, { kind: "ready" }>,
  waiting: number,
  day: string,
): NoticeInput {
  const what = `${waiting} çıktı bekliyor`;
  switch (state.kind) {
    case "unset":
      return {
        id: `output-folder:unset:${day}`,
        title: "Çıktı klasörü seçilmedi",
        body: `${what}. Ayarlar'dan bir çıktı klasörü seçince oraya kaydedilir.`,
        route: OUTPUT_FOLDER_ROUTE,
      };
    case "missing":
      return {
        id: `output-folder:missing:${day}`,
        title: "Çıktı klasörü bulunamadı",
        body: `“${basename(state.root) || state.root}” klasörüne ulaşılamıyor (harici disk takılı mı?). ${what}; klasör geri gelince kaydedilir.`,
        route: OUTPUT_FOLDER_ROUTE,
      };
    case "unwritable":
      return {
        id: `output-folder:unwritable:${day}`,
        title: "Çıktı klasörüne yazılamıyor",
        body: `${state.reason}: “${basename(state.root) || state.root}”. ${what}; sorun çözülünce kaydedilir.`,
        route: OUTPUT_FOLDER_ROUTE,
      };
  }
}

// --- what a post wants ---------------------------------------------------------------------------

/** The loose shape read from the API (older servers may leave fields out). */
type ContentLike = Pick<Content, "id" | "brandId" | "type" | "title" | "caption"> &
  Partial<
    Pick<
      Content,
      "currentVersion" | "approval" | "deletedAt" | "source" | "publishDetails" | "clientShare"
    >
  >;

export interface ExportWant {
  versionId: string;
  contentHash: string;
  /** When it was approved (the file's date). */
  at: Date;
  by: "owner" | "client";
  /** The caption file's text. */
  caption: string;
  /** Same signature: the same files (nothing to write again). */
  signature: string;
}

/**
 * What an approved post's files are (null: nothing to write — not approved, approved before the
 * output folder's notebook began, in the trash). The owner's approval wins; else the customer's,
 * while it is for the post's current version.
 */
export function wantedExport(content: ContentLike, since: Date): ExportWant | null {
  if (content.deletedAt) return null;
  const after = (iso: string | null | undefined): Date | null => {
    const at = iso ? Date.parse(iso) : Number.NaN;
    return Number.isFinite(at) && at >= since.getTime() ? new Date(at) : null;
  };
  let pick: Omit<ExportWant, "caption" | "signature"> | null = null;
  const approval = content.approval;
  const ownerAt = approval ? after(approval.approvedAt) : null;
  if (approval && ownerAt) {
    pick = {
      versionId: approval.versionId,
      contentHash: approval.contentHash,
      at: ownerAt,
      by: "owner",
    };
  } else {
    const share = content.clientShare;
    const current = content.currentVersion;
    const clientAt = share?.state === "approved" && !share.stale ? after(share.decidedAt) : null;
    if (clientAt && current) {
      pick = {
        versionId: current.id,
        contentHash: current.contentHash,
        at: clientAt,
        by: "client",
      };
    }
  }
  if (!pick) return null;
  const caption = captionText({
    caption: content.caption ?? "",
    firstComment: content.publishDetails?.firstComment ?? null,
  });
  const digest = createHash("sha256").update(caption).digest("hex").slice(0, 16);
  return { ...pick, caption, signature: `${pick.versionId}:${pick.contentHash}:${digest}` };
}

const text = (value: unknown): string | null => (typeof value === "string" && value ? value : null);
const firstText = (value: unknown): string | null =>
  Array.isArray(value) ? (value.map(text).find((v) => v !== null) ?? null) : null;
const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" ? (value as Record<string, unknown>) : {};

/** A finished picture job's facts (null: not a finished `image.generate` with a picture). */
export function imageJobInfo(
  job: Pick<Job, "id" | "type" | "status" | "payload" | "createdAt" | "updatedAt"> &
    Partial<Pick<Job, "brandId" | "output" | "finishedAt">>,
): ImageJobInfo | null {
  if (job.type !== "image.generate" || job.status !== "succeeded") return null;
  const output = record(job.output);
  const assetId = text(output.assetId);
  if (!assetId || !job.brandId) return null;
  const payload = record(job.payload);
  const approval = record(payload.approval);
  return {
    jobId: job.id,
    assetId,
    mimeType: text(output.mimeType),
    brandId: job.brandId,
    productId: firstText(payload.productIds) ?? text(approval.productId),
    contentId: text(payload.targetContentId) ?? text(approval.contentId),
    prompt: (text(payload.prompt) ?? "").slice(0, 500),
    createdAt: job.createdAt,
    finishedAt: job.finishedAt ?? job.updatedAt,
  };
}

// --- errors --------------------------------------------------------------------------------------

/** The folder cannot take files now (gone, read-only, full): everything waits. */
class FolderError extends Error {
  constructor(readonly state: Exclude<FolderState, { kind: "ready" }>) {
    super(state.kind);
  }
}
/** The API cannot be reached now: this look stops, nothing is lost. */
class ApiDown extends Error {}
/** Not there (404): the post or picture is gone. */
class Gone extends Error {}
/** Not ready yet (renders missing, no video): it keeps waiting. */
class NotReady extends Error {}

const FOLDER_CODES = new Set(["ENOENT", "ENOTDIR", "EACCES", "EPERM", "EROFS", "ENOSPC", "EDQUOT"]);

/** A write error that is the folder's (null: this item's own problem). */
function folderError(error: unknown, root: string): FolderError | null {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  if (!code || !FOLDER_CODES.has(code)) return null;
  const state = folderState(root);
  if (state.kind !== "ready") return new FolderError(state);
  if (code === "ENOSPC" || code === "EDQUOT")
    return new FolderError({ kind: "unwritable", root, reason: "Diskte yer kalmadı" });
  if (code === "EACCES" || code === "EPERM" || code === "EROFS")
    return new FolderError({ kind: "unwritable", root, reason: "Klasöre yazma izni yok" });
  return null;
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// --- the API -------------------------------------------------------------------------------------

class OutputApi {
  constructor(
    private readonly target: ApiTarget,
    private readonly fetchFn: typeof fetch,
  ) {}

  private async request(path: string, init: RequestInit = {}): Promise<Response> {
    let res: Response;
    try {
      res = await this.fetchFn(apiHttpUrl(this.target, path), {
        ...init,
        headers: { accept: "application/json", ...apiAuthHeaders(this.target), ...init.headers },
        signal: AbortSignal.timeout(isCloudTarget(this.target) ? 60_000 : 30_000),
      });
    } catch (error) {
      throw new ApiDown(`API'ye ulaşılamadı: ${message(error)}`);
    }
    if (res.status === 404) throw new Gone(`${path.split("?")[0]} bulunamadı`);
    if (res.status === 401 || res.status === 429 || res.status >= 500) {
      throw new ApiDown(`${path.split("?")[0]}: HTTP ${res.status}`);
    }
    if (!res.ok) throw new Error(`${path.split("?")[0]}: HTTP ${res.status}`);
    return res;
  }

  async json<T>(path: string): Promise<T> {
    return (await (await this.request(path)).json()) as T;
  }

  async post(path: string, body: unknown): Promise<void> {
    await this.request(path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  }

  async asset(assetId: string): Promise<{ bytes: Uint8Array; mimeType: string | null }> {
    const res = await this.request(`/api/assets/${encodeURIComponent(assetId)}/content`);
    return {
      bytes: new Uint8Array(await res.arrayBuffer()),
      mimeType: res.headers.get("content-type"),
    };
  }
}

const enc = encodeURIComponent;

/** Names read once per look (a brand's, a product's, which product a post is about). */
class Names {
  private readonly cache = new Map<string, Promise<string | null>>();

  constructor(private readonly api: OutputApi) {}

  private once(key: string, read: () => Promise<string | null>): Promise<string | null> {
    let value = this.cache.get(key);
    if (!value) {
      value = read();
      this.cache.set(key, value);
    }
    return value;
  }

  /** null when it cannot be read (404): the caller falls back. ApiDown goes up. */
  private async soft<T>(read: () => Promise<T>): Promise<T | null> {
    try {
      return await read();
    } catch (error) {
      if (error instanceof ApiDown) throw error;
      return null;
    }
  }

  brand(brandId: string): Promise<string | null> {
    return this.once(`brand:${brandId}`, async () =>
      text(
        (await this.soft(() => this.api.json<{ name?: unknown }>(`/api/brands/${enc(brandId)}`)))
          ?.name,
      ),
    );
  }

  product(brandId: string, productId: string): Promise<string | null> {
    return this.once(`product:${productId}`, async () =>
      text(
        (
          await this.soft(() =>
            this.api.json<{ name?: unknown }>(
              `/api/brands/${enc(brandId)}/products/${enc(productId)}`,
            ),
          )
        )?.name,
      ),
    );
  }

  contentTitle(contentId: string): Promise<string | null> {
    return this.once(`title:${contentId}`, async () =>
      text(
        (
          await this.soft(() =>
            this.api.json<{ title?: unknown }>(`/api/contents/${enc(contentId)}`),
          )
        )?.title,
      ),
    );
  }

  /**
   * The product a post is about: its generation's products (`@ürün`, the plan item's, the slot
   * picture's), else a picture approval of it, else the post it was converted from. The first
   * one when there are several; null: none (the "Genel" folder).
   */
  productOf(content: ContentLike, depth = 0): Promise<string | null> {
    return this.once(`product-of:${content.id}`, async () => {
      const jobs = await this.soft(() =>
        this.api.json<{ items?: Job[] }>(
          `/api/jobs?contentId=${enc(content.id)}&type=content.generate&limit=20`,
        ),
      );
      for (const job of jobs?.items ?? []) {
        const payload = record(job.payload);
        const id = firstText(payload.productIds) ?? firstText(record(payload.slotImage).productIds);
        if (id) return id;
      }
      const approvals = await this.soft(() =>
        this.api.json<{ items?: { productId?: unknown }[] }>(
          `/api/approvals?contentId=${enc(content.id)}&status=all&limit=20`,
        ),
      );
      for (const approval of approvals?.items ?? []) {
        const id = text(approval.productId);
        if (id) return id;
      }
      const sourceId = content.source?.contentId;
      if (depth === 0 && sourceId) {
        const source = await this.soft(() =>
          this.api.json<Content>(`/api/contents/${enc(sourceId)}`),
        );
        if (source) return this.productOf(source, 1);
      }
      return null;
    });
  }
}

// --- the service ---------------------------------------------------------------------------------

export interface OutputFolderDeps {
  /** The notebook's folder (Studio's state folder). */
  stateDir: string;
  /** The chosen output folder (`DesktopSettings.outputFolder`; "" = not chosen). */
  folder(): string;
  /** The API as the owner (null while it is down; an Admin's or a customer's Mac: always null). */
  target(): ApiTarget | null;
  /** A Mac notification (the Notifier: the setting, one per id). */
  post(notice: NoticeInput): void;
  log?(message: string): void;
  fetch?: typeof fetch;
  now?(): Date;
  setTimer?(fn: () => void, ms: number): unknown;
  clearTimer?(handle: unknown): void;
  /** The safety-net look (default 60 s; the nudges do the real work). */
  pollMs?: number;
  /** Nudges within this window make one look (default 1.5 s). */
  debounceMs?: number;
}

export interface RunReport {
  /** Files written by this look. */
  written: string[];
  /** Outputs still waiting. */
  waiting: number;
  folder: FolderState["kind"];
  /** The API was reached. */
  api: boolean;
}

export class OutputFolder {
  readonly ledger: OutputLedger;
  private readonly fetchFn: typeof fetch;
  private readonly setTimer: (fn: () => void, ms: number) => unknown;
  private readonly clearTimer: (handle: unknown) => void;
  private running = false;
  private busy: Promise<RunReport> | null = null;
  private again = false;
  private debounce: unknown;
  private poll: unknown;
  /** Posts whose missing renders were asked for (once per version and session). */
  private readonly renderAsked = new Set<string>();
  private lastFolderKind: FolderState["kind"] | null = null;

  constructor(private readonly deps: OutputFolderDeps) {
    this.fetchFn = deps.fetch ?? fetch;
    this.setTimer = deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer =
      deps.clearTimer ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>));
    this.ledger = OutputLedger.at(deps.stateDir, this.now());
  }

  private now(): Date {
    return this.deps.now?.() ?? new Date();
  }

  private log(text: string): void {
    this.deps.log?.(`çıktı klasörü: ${text}`);
  }

  start(): void {
    this.running = true;
    this.nudge(0);
  }

  stop(): void {
    this.running = false;
    if (this.debounce !== undefined) this.clearTimer(this.debounce);
    if (this.poll !== undefined) this.clearTimer(this.poll);
    this.debounce = undefined;
    this.poll = undefined;
  }

  /** Look soon (nudges within the debounce window make one look). */
  nudge(delayMs = this.deps.debounceMs ?? 1_500): void {
    if (!this.running || this.debounce !== undefined) return;
    this.debounce = this.setTimer(() => {
      this.debounce = undefined;
      void this.run();
    }, delayMs);
  }

  /** The job stream's nudges (ActivityNotices.listen). */
  readonly listener: StreamListener = {
    changed: (topics) => {
      if (topics.some((topic) => NUDGE_TOPICS.has(topic))) this.nudge();
    },
    connected: () => this.nudge(),
    job: (job) => {
      if (job.status === "succeeded" && NUDGE_JOBS.has(job.type)) this.nudge();
    },
  };

  private schedulePoll(): void {
    if (!this.running) return;
    if (this.poll !== undefined) this.clearTimer(this.poll);
    this.poll = this.setTimer(() => {
      this.poll = undefined;
      void this.run();
    }, this.deps.pollMs ?? 60_000);
  }

  /** One look: what changed at the API, then everything waiting into the folder. */
  async run(): Promise<RunReport> {
    if (this.busy) {
      this.again = true;
      return this.busy;
    }
    const task = (async () => {
      let report: RunReport;
      do {
        this.again = false;
        report = await this.runOnce();
      } while (this.again && this.running);
      return report;
    })();
    this.busy = task;
    try {
      return await task;
    } finally {
      this.busy = null;
      this.schedulePoll();
    }
  }

  private async runOnce(): Promise<RunReport> {
    const target = this.deps.target();
    const state = folderState(this.deps.folder());
    const report = (written: string[], api: boolean): RunReport => ({
      written,
      waiting: this.ledger.pendingCount,
      folder: state.kind,
      api,
    });
    if (!target) return report([], false);
    const api = new OutputApi(target, this.fetchFn);
    const scope = isCloudTarget(target) ? target.cloud : "local";
    try {
      await this.collectContents(api, scope);
      await this.collectImages(api, scope);
    } catch (error) {
      this.ledger.save();
      if (!(error instanceof ApiDown)) this.log(`API okunamadı: ${message(error)}`);
      return report([], false);
    }
    this.ledger.save();
    if (state.kind !== "ready") {
      this.folderProblem(state);
      return report([], true);
    }
    if (this.lastFolderKind !== null && this.lastFolderKind !== "ready" && this.ledger.pendingCount)
      this.log(`klasör hazır, ${this.ledger.pendingCount} bekleyen çıktı yazılıyor`);
    this.lastFolderKind = "ready";
    const written = await this.writePending(api, state.root);
    return report(written, true);
  }

  private folderProblem(state: Exclude<FolderState, { kind: "ready" }>): void {
    if (this.lastFolderKind !== state.kind) {
      this.log(
        state.kind === "unset"
          ? "klasör seçilmedi; çıktılar bekletiliyor"
          : `${state.root}: ${state.kind === "missing" ? "bulunamadı" : state.reason}; çıktılar bekletiliyor`,
      );
    }
    this.lastFolderKind = state.kind;
    const waiting = this.ledger.pendingCount;
    if (waiting > 0) this.notify(folderNotice(state, waiting, dayStamp(this.now())));
  }

  private notify(notice: NoticeInput): void {
    try {
      this.deps.post(notice);
    } catch (error) {
      this.log(`bildirim gösterilemedi: ${message(error)}`);
    }
  }

  private queue(key: string, item: PendingItem): void {
    const dropped = this.ledger.addPending(key, item);
    if (dropped.length > 0) this.log(`bekleyen çok: en eskiler bırakıldı (${dropped.join(", ")})`);
  }

  // --- collecting ---------------------------------------------------------------------------------

  /** Posts approved since the last look (the post list's delta sync) wait to be written. */
  private async collectContents(api: OutputApi, scope: string): Promise<void> {
    const since = this.ledger.since;
    const token = this.ledger.contentToken(scope) ?? "0";
    let cursor: string | null = null;
    let next: string | null = null;
    for (let page = 0; page < 1000; page++) {
      const list: { items?: ContentLike[]; nextCursor?: string | null; syncToken?: string } =
        await api.json(
          `/api/contents?updatedSince=${enc(token)}&limit=100${cursor ? `&cursor=${enc(cursor)}` : ""}`,
        );
      // A paged answer's token is its first page's.
      if (page === 0) next = list.syncToken ?? null;
      for (const content of list.items ?? []) {
        const want = wantedExport(content, since);
        if (!want) continue;
        const key = `content:${content.id}`;
        if (this.ledger.entry(key)?.signature === want.signature) continue;
        this.queue(key, {
          kind: "content",
          id: content.id,
          since: this.now().toISOString(),
          attempts: 0,
        });
      }
      cursor = list.nextCursor ?? null;
      if (!cursor) break;
    }
    if (next) this.ledger.setContentToken(scope, next);
  }

  /** Pictures generated since the last scan (newest first, a few days' margin) wait too. */
  private async collectImages(api: OutputApi, scope: string): Promise<void> {
    const since = this.ledger.since.getTime();
    const last = this.ledger.imagesScannedAt(scope)?.getTime();
    const floor = last === undefined ? since : Math.max(since, last - SCAN_MARGIN_MS);
    const startedAt = this.now();
    let cursor: string | null = null;
    for (let page = 0; page < 20; page++) {
      const list: { items?: Job[]; nextCursor?: string | null } = await api.json(
        `/api/jobs?type=image.generate&status=succeeded&limit=50${cursor ? `&cursor=${enc(cursor)}` : ""}`,
      );
      let older = false;
      for (const job of list.items ?? []) {
        if (Date.parse(job.createdAt) < floor) {
          older = true;
          break;
        }
        const info = imageJobInfo(job);
        if (!info || Date.parse(info.finishedAt) < since) continue;
        if (this.ledger.entry(`image:${info.assetId}`)) continue;
        this.queue(`job:${info.jobId}`, {
          kind: "image",
          id: info.jobId,
          job: info,
          since: this.now().toISOString(),
          attempts: 0,
        });
      }
      cursor = list.nextCursor ?? null;
      if (older || !cursor) break;
    }
    this.ledger.setImagesScannedAt(scope, startedAt);
    this.ledger.pruneImages(SCAN_MARGIN_MS + 86_400_000);
  }

  // --- writing ------------------------------------------------------------------------------------

  private async writePending(api: OutputApi, root: string): Promise<string[]> {
    const written: string[] = [];
    const names = new Names(api);
    for (const [key, item] of this.ledger.pendingList()) {
      try {
        const paths =
          item.kind === "content"
            ? await this.writeContent(api, names, root, item.id)
            : await this.writeImage(api, names, root, item.job);
        written.push(...paths);
        this.ledger.dropPending(key);
      } catch (error) {
        if (error instanceof FolderError) {
          this.ledger.save();
          this.folderProblem(error.state);
          return written;
        }
        if (error instanceof ApiDown) {
          this.ledger.save();
          return written;
        }
        if (error instanceof Gone) {
          this.ledger.dropPending(key);
          this.log(`${key}: ${error.message}; bırakıldı`);
        } else {
          const attempts = item.attempts + 1;
          if (attempts >= MAX_ATTEMPTS) {
            this.ledger.dropPending(key);
            this.log(`${key}: ${attempts} denemede yazılamadı (${message(error)}); bırakıldı`);
          } else {
            this.ledger.updatePending(key, { attempts, error: message(error) });
            if (!(error instanceof NotReady)) this.log(`${key}: ${message(error)}`);
          }
        }
      }
      this.ledger.save();
    }
    if (written.length > 0) this.log(`${written.length} dosya yazıldı`);
    return written;
  }

  /** An approved post's files (nothing when it no longer needs writing). */
  private async writeContent(
    api: OutputApi,
    names: Names,
    root: string,
    id: string,
  ): Promise<string[]> {
    const content = await api.json<Content>(`/api/contents/${enc(id)}`);
    const want = wantedExport(content, this.ledger.since);
    if (!want) return [];
    const key = `content:${id}`;
    // Already written (also when to a folder chosen before: those files are not moved).
    if (this.ledger.entry(key)?.signature === want.signature) return [];
    const batch = await api.json<{ items?: ContentVersion[] }>(
      `/api/content-versions?ids=${enc(want.versionId)}`,
    );
    const version = batch.items?.[0];
    if (!version) throw new Gone(`sürüm ${want.versionId} bulunamadı`);
    const media = await this.contentMedia(api, content, version);
    const files: { bytes: Uint8Array; ext: string }[] = [];
    for (const item of media) {
      const asset = await api.asset(item.assetId);
      files.push({ bytes: asset.bytes, ext: extensionFor(asset.mimeType, item.ext) });
    }
    const brand = (await names.brand(content.brandId)) ?? "Marka";
    const productId = await names.productOf(content);
    const product = productId ? await names.product(content.brandId, productId) : null;
    return this.writeFiles({
      key,
      root,
      dir: outputDir(root, brand, product, content.type),
      base: baseName(want.at, content.title),
      files,
      caption: want.caption,
      signature: want.signature,
    });
  }

  /** The approved version's files: every rendered slide, a reel's video. */
  private async contentMedia(
    api: OutputApi,
    content: Content,
    version: ContentVersion,
  ): Promise<{ assetId: string; ext: string }[]> {
    if (content.type === "reel") {
      const video = readReelVersionInfo(version.slides[0]?.html ?? "").videoAssetId;
      if (!video) throw new NotReady("Bu sürümde video yok");
      return [{ assetId: video, ext: "mp4" }];
    }
    const ids = version.slides.map((slide) => slide.renderedAssetId);
    if (ids.length === 0) throw new NotReady("Sürümde slayt yok");
    if (ids.some((assetId) => !assetId)) {
      await this.askRender(api, content, version);
      throw new NotReady("Görseller henüz render edilmedi");
    }
    return ids.map((assetId) => ({ assetId: assetId as string, ext: "jpg" }));
  }

  /** Missing renders of an approved version are made once (the worker's `content.render`). */
  private async askRender(api: OutputApi, content: Content, version: ContentVersion) {
    const key = `${content.id}:${version.version}`;
    if (this.renderAsked.has(key)) return;
    this.renderAsked.add(key);
    try {
      await api.post("/api/jobs", {
        type: "content.render",
        contentId: content.id,
        payload: { format: "jpeg", version: version.version },
      });
      this.log(`“${content.title}” v${version.version}: eksik görseller render ediliyor`);
    } catch (error) {
      if (error instanceof ApiDown) throw error;
      this.log(`“${content.title}”: render istenemedi (${message(error)})`);
    }
  }

  /** A generated picture's file. */
  private async writeImage(
    api: OutputApi,
    names: Names,
    root: string,
    job: ImageJobInfo,
  ): Promise<string[]> {
    const key = `image:${job.assetId}`;
    if (this.ledger.entry(key)) return [];
    const asset = await api.asset(job.assetId);
    const brand = (await names.brand(job.brandId)) ?? "Marka";
    const product = job.productId ? await names.product(job.brandId, job.productId) : null;
    const title =
      (job.contentId ? await names.contentTitle(job.contentId) : null) ?? promptTitle(job.prompt);
    return this.writeFiles({
      key,
      root,
      dir: outputDir(root, brand, product, "image"),
      base: baseName(new Date(job.finishedAt), title, "AI görsel"),
      files: [{ bytes: asset.bytes, ext: extensionFor(asset.mimeType ?? job.mimeType, "png") }],
      caption: null,
      signature: job.assetId,
      jobCreatedAt: job.createdAt,
    });
  }

  /**
   * Writes one output's files: a free name (never another output's file, never a file already
   * there), or this output's own earlier name in the same place (approved again: its files are
   * updated, no second copy). Its earlier files that are not part of this write go. Each file is
   * written next to its place and renamed over it (no half-written file).
   */
  private writeFiles(input: {
    key: string;
    root: string;
    dir: string;
    base: string;
    files: { bytes: Uint8Array; ext: string }[];
    caption: string | null;
    signature: string;
    jobCreatedAt?: string;
  }): string[] {
    const { key, root, dir, base, files, caption } = input;
    // A disk that went away is never created again under /Volumes (folderState never creates).
    const state = folderState(root);
    if (state.kind !== "ready") throw new FolderError(state);
    const entry = this.ledger.entry(key);
    // Earlier files in another output folder stay where they are.
    const previous: LedgerEntry | null = entry && entry.root === root ? entry : null;
    const taken = (path: string) => existsSync(path) || this.ledger.claimedByOther(path, key);
    const layout = files.length > 1 ? "folder" : "single";
    let folder: string | null = null;
    const writes: { path: string; bytes: Uint8Array | string }[] = [];
    try {
      mkdirSync(dir, { recursive: true });
      if (layout === "single") {
        const file = files[0];
        if (!file) throw new Error("Yazılacak dosya yok");
        const own = previous?.layout === "single" ? previous.paths[0] : undefined;
        const stem =
          own && dirname(own) === dir && own.endsWith(`.${file.ext}`)
            ? own.slice(0, -(file.ext.length + 1))
            : freeStem(dir, base, [`.${file.ext}`, ...(caption !== null ? [".txt"] : [])], taken);
        if (!stem) throw new Error(`${dir}: boş bir dosya adı bulunamadı`);
        writes.push({ path: `${stem}.${file.ext}`, bytes: file.bytes });
        if (caption !== null) writes.push({ path: `${stem}.txt`, bytes: caption });
      } else {
        const own = previous?.layout === "folder" ? previous.dir : null;
        folder = own && dirname(own) === dir ? own : freeStem(dir, base, [""], taken);
        if (!folder) throw new Error(`${dir}: boş bir klasör adı bulunamadı`);
        mkdirSync(folder, { recursive: true });
        for (const [i, file] of files.entries()) {
          writes.push({ path: join(folder, slideFileName(i, file.ext)), bytes: file.bytes });
        }
        if (caption !== null) writes.push({ path: join(folder, CAPTION_FILE), bytes: caption });
      }
      for (const { path, bytes } of writes) writeAtomic(path, bytes);
      const paths = new Set(writes.map((w) => w.path));
      for (const old of previous?.paths ?? []) {
        if (!paths.has(old)) rmSync(old, { force: true });
      }
      if (previous?.dir && previous.dir !== folder) removeEmptyDir(previous.dir);
    } catch (error) {
      throw folderError(error, root) ?? error;
    }
    const paths = writes.map((w) => w.path);
    this.ledger.setEntry(key, {
      root,
      signature: input.signature,
      layout,
      dir: folder,
      paths,
      writtenAt: this.now().toISOString(),
      ...(input.jobCreatedAt ? { jobCreatedAt: input.jobCreatedAt } : {}),
    });
    return paths;
  }
}

function writeAtomic(path: string, bytes: Uint8Array | string): void {
  const tmp = join(dirname(path), `.${basename(path)}.${process.pid}.studio-tmp`);
  try {
    writeFileSync(tmp, bytes);
    renameSync(tmp, path);
  } catch (error) {
    rmSync(tmp, { force: true });
    throw error;
  }
}

function removeEmptyDir(dir: string): void {
  try {
    rmdirSync(dir);
  } catch {
    // not empty (the owner put something there) or already gone: left as it is
  }
}
