// The Code engine's EngineSession (Dalga B): opens a Code version in CodeDocument, and saves
// parameter edits by queueing a `content.render` job with `codeParams` so the worker writes
// `params.json`, re-runs the stored Python program, and produces a new `manual_edit` version.
import type { ApiClient, ContentType, ContentVersion } from "@studio/contract";
import { isTerminalJobStatus } from "@studio/contract";
import type { EngineSession, EngineSessionState } from "../adapter/types.ts";
import { CodeDocument } from "./model.ts";

export interface CodeSessionState extends EngineSessionState {
  document: CodeDocument | null;
  rendering: boolean;
}

export interface CodeSessionDeps {
  api: {
    jobs: Pick<ApiClient["jobs"], "create" | "get">;
  };
  content: () => { id: string; brandId: string; type: ContentType; title: string };
  refresh: () => Promise<void>;
  report?: (message: string) => void;
}

const describe = (e: unknown) => (e instanceof Error ? e.message : String(e));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class CodePostSession implements EngineSession {
  private state: CodeSessionState = {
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

  constructor(private readonly deps: CodeSessionDeps) {}

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  getState = (): CodeSessionState => this.state;

  private set(patch: Partial<CodeSessionState>): void {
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
      const doc = new CodeDocument(
        version.slides.map((s, index) => ({
          index,
          width: s.width,
          height: s.height,
          html: s.html,
          renderedAssetId: s.renderedAssetId ?? null,
        })),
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
    if (!doc.dirty()) return true;
    this.set({ saving: true, saveError: null });
    try {
      const c = this.deps.content();
      const job = await this.deps.api.jobs.create({
        type: "content.render",
        brandId: c.brandId,
        contentId: c.id,
        payload: {
          version: base.version,
          format: "jpeg",
          codeParams: doc.params(),
          ...(note ? { note } : { note: "Kod parametreleri düzenlendi." }),
        },
      });
      doc.setBaseline();
      this.set({
        saving: false,
        dirty: false,
        lastSavedAt: Date.now(),
        rendering: true,
      });
      void this.followRender(job.id);
      return true;
    } catch (e) {
      this.set({ saving: false, saveError: describe(e) });
      return false;
    }
  }

  private async followRender(jobId: string): Promise<void> {
    const deadline = Date.now() + 120_000;
    while (!this.disposed && Date.now() < deadline) {
      try {
        const job = await this.deps.api.jobs.get(jobId);
        if (isTerminalJobStatus(job.status)) {
          this.set({ rendering: false });
          if (job.status === "failed") {
            this.set({ saveError: job.error ?? "Kod motoru yeniden çalıştırılamadı." });
          } else {
            await this.deps.refresh();
          }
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
      if (!ok) this.deps.report?.("Kod parametre değişiklikleri kaydedilemedi.");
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
