// The SVG engine's EngineSession (Dalga B): opens an SVG version in SvgDocument, saves changed
// slides through `api.contents.versions.editHtml`, and follows the worker's `content.render` job.
import type { ApiClient, ContentType, ContentVersion } from "@studio/contract";
import { isTerminalJobStatus } from "@studio/contract";
import type { EngineSession, EngineSessionState } from "../adapter/types.ts";
import { SvgDocument } from "./model.ts";

export interface SvgSessionState extends EngineSessionState {
  document: SvgDocument | null;
  rendering: boolean;
}

export interface SvgSessionDeps {
  api: {
    contents: { versions: Pick<ApiClient["contents"]["versions"], "editHtml"> };
    jobs: Pick<ApiClient["jobs"], "get">;
  };
  content: () => { id: string; brandId: string; type: ContentType; title: string };
  refresh: () => Promise<void>;
  report?: (message: string) => void;
}

const describe = (e: unknown) => (e instanceof Error ? e.message : String(e));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class SvgPostSession implements EngineSession {
  private state: SvgSessionState = {
    phase: "loading",
    error: null,
    version: null,
    dirty: false,
    saving: false,
    saveError: null,
    lastSavedAt: null,
    draftSavedAt: null,
    warnings: [],
    readOnly: false,
    blocker: null,
    draft: null,
    incoming: null,
    fallback: null,
    document: null,
    rendering: false,
  };
  private listeners = new Set<() => void>();
  private loadedVersionId: string | null = null;
  private opened: ContentVersion | null = null;
  private pendingIncoming: ContentVersion | null = null;
  private offDoc: (() => void) | null = null;
  private inflight: Promise<boolean> | null = null;
  private disposed = false;

  constructor(private readonly deps: SvgSessionDeps) {}

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  getState = (): SvgSessionState => this.state;

  private set(patch: Partial<SvgSessionState>): void {
    this.state = { ...this.state, ...patch };
    for (const l of this.listeners) l();
  }

  activate(): void {
    this.disposed = false;
  }

  dispose(): void {
    this.disposed = true;
    this.offDoc?.();
    this.offDoc = null;
  }

  setReadOnly(locked: boolean): void {
    if (this.state.readOnly !== locked) this.set({ readOnly: locked });
  }

  async open(version: ContentVersion): Promise<void> {
    if (this.loadedVersionId === version.id) return;
    if (this.state.dirty && this.opened && version.version > this.opened.version) {
      this.pendingIncoming = version;
      this.set({ incoming: { version: version.version } });
      return;
    }
    this.mountVersion(version);
  }

  async reopen(version: ContentVersion): Promise<void> {
    this.loadedVersionId = null;
    this.mountVersion(version);
  }

  private mountVersion(version: ContentVersion): void {
    this.offDoc?.();
    try {
      const doc = new SvgDocument(
        version.slides.map((s) => ({ width: s.width, height: s.height, html: s.html })),
      );
      this.loadedVersionId = version.id;
      this.opened = version;
      this.pendingIncoming = null;
      this.offDoc = doc.subscribe(() => {
        const dirty = doc.dirty();
        if (dirty !== this.state.dirty) this.set({ dirty, saveError: null });
      });
      this.set({
        phase: "ready",
        error: null,
        version: version.version,
        dirty: false,
        incoming: null,
        document: doc,
      });
    } catch (e) {
      this.set({ phase: "error", error: describe(e), document: null });
    }
  }

  async save(note?: string): Promise<boolean> {
    if (this.inflight) return this.inflight;
    const p = this.doSave(note).finally(() => {
      this.inflight = null;
    });
    this.inflight = p;
    return p;
  }

  private async doSave(note?: string): Promise<boolean> {
    const doc = this.state.document;
    const base = this.opened;
    if (!doc || !base || this.state.readOnly) return false;
    const slides = doc.changedSlides();
    if (!slides.length) {
      this.set({ dirty: false });
      return true;
    }
    this.set({ saving: true, saveError: null });
    try {
      const res = await this.deps.api.contents.versions.editHtml(
        this.deps.content().id,
        base.version,
        { slides, ...(note ? { note } : {}) },
      );
      doc.setBaseline();
      this.loadedVersionId = res.version.id;
      this.opened = res.version;
      this.set({
        saving: false,
        dirty: false,
        version: res.version.version,
        lastSavedAt: Date.now(),
        rendering: Boolean(res.jobId),
      });
      if (res.jobId) void this.followRender(res.jobId);
      else await this.deps.refresh();
      return true;
    } catch (e) {
      this.set({ saving: false, saveError: describe(e) });
      return false;
    }
  }

  private async followRender(jobId: string): Promise<void> {
    const deadline = Date.now() + 90_000;
    while (!this.disposed && Date.now() < deadline) {
      try {
        const job = await this.deps.api.jobs.get(jobId);
        if (isTerminalJobStatus(job.status)) {
          this.set({ rendering: false });
          await this.deps.refresh();
          return;
        }
      } catch {
        break;
      }
      await sleep(1_200);
    }
    if (!this.disposed) this.set({ rendering: false });
  }

  async flush(): Promise<boolean> {
    if (!this.state.dirty) return true;
    return this.save();
  }

  async close(): Promise<void> {
    if (this.state.dirty && !this.state.readOnly) {
      const ok = await this.save();
      if (!ok) this.deps.report?.("SVG değişiklikleri kaydedilemedi.");
    }
  }

  async writeDraft(): Promise<void> {}
  saveDraftSync(): void {}
  async discardDraft(): Promise<void> {}
  async openDraft(): Promise<void> {}
  async deleteDraft(): Promise<void> {}
  dismissDraftNotice(): void {}

  async resolveIncoming(choice: "mine" | "theirs"): Promise<boolean> {
    const next = this.pendingIncoming;
    if (!next) return true;
    if (choice === "theirs") {
      this.mountVersion(next);
      return true;
    }
    return this.save();
  }
}
