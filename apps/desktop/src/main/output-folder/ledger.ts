// The output folder's notebook (`output-folder.json` in the state folder): which post / picture
// was written to which paths, what still waits to be written (the folder was not chosen or not
// there, renders were missing, Studio was closed), and where the last look at the API stopped —
// so outputs approved or made while the app was closed are written on the next start, and no
// output is written twice. Written atomically; a broken file starts a fresh notebook.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export const LEDGER_FILE = "output-folder.json";
/** Waiting items kept at most (the oldest go first). */
export const MAX_PENDING = 500;

export interface LedgerEntry {
  /** The output folder the files were written under (another folder later: left alone). */
  root: string;
  /** What was written: a post's "<version id>:<hash>:<caption digest>", a picture's asset id. */
  signature: string;
  /** One picture / video (+ caption) or a carousel's folder. */
  layout: "single" | "folder";
  /** The carousel's folder (layout `folder`), else null. */
  dir: string | null;
  /** Every file written, absolute. */
  paths: string[];
  writtenAt: string;
  /** Pictures: when their job was created (old entries are dropped once no scan reaches them). */
  jobCreatedAt?: string;
}

/** What a picture's job said (kept: a finished job never changes). */
export interface ImageJobInfo {
  jobId: string;
  assetId: string;
  mimeType: string | null;
  brandId: string;
  productId: string | null;
  contentId: string | null;
  prompt: string;
  createdAt: string;
  finishedAt: string;
}

export type PendingItem = {
  /** When it started to wait. */
  since: string;
  attempts: number;
  /** The last reason it could not be written (Turkish, for the log). */
  error?: string;
} & ({ kind: "content"; id: string } | { kind: "image"; id: string; job: ImageJobInfo });

export interface LedgerData {
  version: 1;
  /** Outputs approved / made from this moment on are written (older ones are not). */
  since: string;
  /** The post list's delta-sync token, per API (`local`, or the cloud's address). */
  contentTokens: Record<string, string>;
  /** When finished picture jobs were last looked at, per API. */
  imagesScannedAt: Record<string, string>;
  entries: Record<string, LedgerEntry>;
  pending: Record<string, PendingItem>;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);

const strings = (value: unknown): Record<string, string> => {
  const out: Record<string, string> = {};
  if (isRecord(value))
    for (const [k, v] of Object.entries(value)) if (typeof v === "string") out[k] = v;
  return out;
};

function readEntry(value: unknown): LedgerEntry | null {
  if (!isRecord(value)) return null;
  const { root, signature, layout, dir, paths, writtenAt, jobCreatedAt } = value;
  if (typeof root !== "string" || typeof signature !== "string") return null;
  if (layout !== "single" && layout !== "folder") return null;
  if (!Array.isArray(paths) || !paths.every((p) => typeof p === "string")) return null;
  return {
    root,
    signature,
    layout,
    dir: typeof dir === "string" ? dir : null,
    paths: paths as string[],
    writtenAt: typeof writtenAt === "string" ? writtenAt : new Date(0).toISOString(),
    ...(typeof jobCreatedAt === "string" ? { jobCreatedAt } : {}),
  };
}

function readJob(value: unknown): ImageJobInfo | null {
  if (!isRecord(value)) return null;
  const text = (key: string) => (typeof value[key] === "string" ? (value[key] as string) : null);
  const jobId = text("jobId");
  const assetId = text("assetId");
  const brandId = text("brandId");
  if (!jobId || !assetId || !brandId) return null;
  return {
    jobId,
    assetId,
    brandId,
    mimeType: text("mimeType"),
    productId: text("productId"),
    contentId: text("contentId"),
    prompt: text("prompt") ?? "",
    createdAt: text("createdAt") ?? new Date(0).toISOString(),
    finishedAt: text("finishedAt") ?? new Date(0).toISOString(),
  };
}

function readPending(value: unknown): PendingItem | null {
  if (!isRecord(value) || typeof value.id !== "string") return null;
  const base = {
    id: value.id,
    since: typeof value.since === "string" ? value.since : new Date(0).toISOString(),
    attempts: typeof value.attempts === "number" ? value.attempts : 0,
    ...(typeof value.error === "string" ? { error: value.error } : {}),
  };
  if (value.kind === "content") return { ...base, kind: "content" };
  if (value.kind === "image") {
    const job = readJob(value.job);
    return job ? { ...base, kind: "image", job } : null;
  }
  return null;
}

/** Paths compared the way the Mac's disk does (case- and normalization-insensitive). */
export function pathKey(path: string): string {
  return path.normalize("NFC").toLowerCase();
}

export class OutputLedger {
  private value: LedgerData;
  /** Paths and folders each entry holds (keyed by `pathKey`), rebuilt on change. */
  private claims: Map<string, string> | null = null;

  constructor(
    readonly file: string,
    now: Date = new Date(),
  ) {
    let raw: unknown = null;
    try {
      raw = JSON.parse(readFileSync(file, "utf8"));
    } catch {
      raw = null;
    }
    const r = isRecord(raw) && raw.version === 1 ? raw : null;
    const entries: Record<string, LedgerEntry> = {};
    const pending: Record<string, PendingItem> = {};
    if (r && isRecord(r.entries)) {
      for (const [key, value] of Object.entries(r.entries)) {
        const entry = readEntry(value);
        if (entry) entries[key] = entry;
      }
    }
    if (r && isRecord(r.pending)) {
      for (const [key, value] of Object.entries(r.pending)) {
        const item = readPending(value);
        if (item) pending[key] = item;
      }
    }
    this.value = {
      version: 1,
      since:
        r && typeof r.since === "string" && Number.isFinite(Date.parse(r.since))
          ? r.since
          : now.toISOString(),
      contentTokens: strings(r?.contentTokens),
      imagesScannedAt: strings(r?.imagesScannedAt),
      entries,
      pending,
    };
    // A new notebook starts from now: write it, so the next start keeps the same beginning.
    if (!r) this.save();
  }

  static at(stateDir: string, now?: Date): OutputLedger {
    return new OutputLedger(join(stateDir, LEDGER_FILE), now);
  }

  get since(): Date {
    return new Date(this.value.since);
  }

  get data(): Readonly<LedgerData> {
    return this.value;
  }

  entry(key: string): LedgerEntry | undefined {
    return this.value.entries[key];
  }

  setEntry(key: string, entry: LedgerEntry): void {
    this.value.entries[key] = entry;
    this.claims = null;
  }

  /** Whether another output's file or folder is `path` (they are never written over). */
  claimedByOther(path: string, key: string): boolean {
    if (!this.claims) {
      const claims = new Map<string, string>();
      for (const [k, e] of Object.entries(this.value.entries)) {
        for (const p of e.paths) claims.set(pathKey(p), k);
        if (e.dir) claims.set(pathKey(e.dir), k);
      }
      this.claims = claims;
    }
    const owner = this.claims.get(pathKey(path));
    return owner !== undefined && owner !== key;
  }

  contentToken(scope: string): string | null {
    return this.value.contentTokens[scope] ?? null;
  }

  setContentToken(scope: string, token: string): void {
    this.value.contentTokens[scope] = token;
  }

  imagesScannedAt(scope: string): Date | null {
    const at = this.value.imagesScannedAt[scope];
    return at ? new Date(at) : null;
  }

  setImagesScannedAt(scope: string, at: Date): void {
    this.value.imagesScannedAt[scope] = at.toISOString();
  }

  pending(key: string): PendingItem | undefined {
    return this.value.pending[key];
  }

  /** Oldest first. */
  pendingList(): [string, PendingItem][] {
    return Object.entries(this.value.pending).sort(([, a], [, b]) =>
      a.since < b.since ? -1 : a.since > b.since ? 1 : 0,
    );
  }

  get pendingCount(): number {
    return Object.keys(this.value.pending).length;
  }

  /** Adds a waiting item (kept as it is when already waiting); the oldest go beyond the limit. */
  addPending(key: string, item: PendingItem): string[] {
    if (!this.value.pending[key]) this.value.pending[key] = item;
    const dropped: string[] = [];
    const list = this.pendingList();
    for (const [old] of list.slice(0, Math.max(0, list.length - MAX_PENDING))) {
      delete this.value.pending[old];
      dropped.push(old);
    }
    return dropped;
  }

  updatePending(key: string, change: Partial<Pick<PendingItem, "attempts" | "error">>): void {
    const item = this.value.pending[key];
    if (item) this.value.pending[key] = { ...item, ...change } as PendingItem;
  }

  dropPending(key: string): void {
    delete this.value.pending[key];
  }

  /**
   * Picture entries no scan reaches any more (their job is older than every API's last scan
   * minus `marginMs`): forgotten, so the notebook does not grow for ever. Posts' entries stay (a
   * post approved again updates its own files).
   */
  pruneImages(marginMs: number): void {
    const scans = Object.values(this.value.imagesScannedAt)
      .map((at) => Date.parse(at))
      .filter(Number.isFinite);
    if (scans.length === 0) return;
    const floor = Math.min(...scans) - marginMs;
    for (const [key, entry] of Object.entries(this.value.entries)) {
      if (!key.startsWith("image:") || !entry.jobCreatedAt) continue;
      if (Date.parse(entry.jobCreatedAt) < floor) {
        delete this.value.entries[key];
        this.claims = null;
      }
    }
  }

  save(): void {
    mkdirSync(dirname(this.file), { recursive: true });
    const tmp = `${this.file}.${process.pid}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(this.value)}\n`, { mode: 0o600 });
    renameSync(tmp, this.file);
  }
}
