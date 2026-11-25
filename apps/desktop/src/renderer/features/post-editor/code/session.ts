// The code engine's EngineSession: a code version opens as CodeDocument (its record and parameter
// map); drafts, incoming versions and read only work as for every engine
// (adapter/document-session.ts). A save queues a `content.render` job with the whole map
// (`codeParams`, written to params.json) and the version the edit was made against
// (`expectedCurrentVersion`: a revision that landed meanwhile fails it instead of being replaced,
// E6). The program runs again — the first run may build the Python environment for minutes — and
// the save waits for it: the edits stay unsaved (and in the draft) until the new version exists
// (E3); a failure says why and leaves them on the canvas.
import type { ApiClient, ContentVersion, Job } from "@studio/contract";
import { isTerminalJobStatus } from "@studio/contract";
import {
  DocumentSession,
  type DocumentSessionDeps,
  type DocumentSessionState,
  describeError,
} from "../adapter/document-session.ts";
import { decodeCodeDraft, encodeCodeDraft } from "../adapter/drafts.ts";
import { CodeDocument } from "./model.ts";

export interface CodeSessionState extends DocumentSessionState<CodeDocument> {
  /** The running save's progress ("Kod motoru için Python ortamı hazırlanıyor…"). */
  progress: string | null;
}

export interface CodeSessionDeps extends DocumentSessionDeps {
  api: { jobs: Pick<ApiClient["jobs"], "create" | "get"> };
  /** How often a save's job is read (ms). */
  pollMs?: number;
  /** Read errors in a row before the save gives up following its job. */
  maxPollErrors?: number;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class CodePostSession extends DocumentSession<CodeDocument> {
  protected readonly engine = "code" as const;
  /** A version that arrived while a save's program ran (opened when it is done). */
  private deferred: ContentVersion | null = null;

  constructor(private readonly codeDeps: CodeSessionDeps) {
    super(codeDeps);
    this.state = { ...this.state, progress: null } as CodeSessionState;
  }

  override getState = (): CodeSessionState => this.state as CodeSessionState;

  protected createDocument(version: ContentVersion): CodeDocument {
    return new CodeDocument(
      version.slides.map((s, index) => ({
        index,
        width: s.width,
        height: s.height,
        html: s.html,
        renderedAssetId: s.renderedAssetId ?? null,
      })),
    );
  }

  protected encodeDraft(doc: CodeDocument): Uint8Array {
    return encodeCodeDraft(doc.params());
  }

  protected applyDraft(doc: CodeDocument, bytes: Uint8Array): boolean {
    const params = decodeCodeDraft(bytes);
    if (!params) return false;
    doc.applyParams(params);
    return true;
  }

  override async open(version: ContentVersion): Promise<void> {
    // The save's own version (or another) arriving while its program runs: after it.
    if (this.inflight && this.state.saving) {
      this.deferred = version;
      return;
    }
    return super.open(version);
  }

  protected async persist(doc: CodeDocument, note: string | undefined): Promise<boolean> {
    const base = this.opened;
    if (!base) return false;
    const content = this.deps.content();
    this.set({
      saving: true,
      saveError: null,
      rendering: true,
      progress: null,
    } as Partial<CodeSessionState>);
    let job: Job;
    try {
      job = await this.codeDeps.api.jobs.create({
        type: "content.render",
        brandId: content.brandId,
        contentId: content.id,
        payload: {
          version: base.version,
          format: "jpeg",
          codeParams: doc.params(),
          expectedCurrentVersion: this.acceptedCurrent ?? base.version,
          note: note ?? "Kod parametreleri düzenlendi.",
        },
      });
    } catch (e) {
      return this.failed(`Kaydedilemedi: ${describeError(e)}`);
    }
    const done = await this.follow(job);
    if (done?.status !== "succeeded") {
      return this.failed(
        done
          ? (done.error ?? "Kod motoru programı yeniden çalıştıramadı.")
          : "Kaydın durumu okunamadı; değişikliklerin tuvalde ve taslakta duruyor. Sürüm geldiyse sürümlerde görünür.",
      );
    }
    // The new version: the map is the version's now; it opens with its own renders.
    doc.setBaseline();
    this.acceptedCurrent = null;
    this.set({
      saving: false,
      rendering: false,
      dirty: false,
      lastSavedAt: Date.now(),
      progress: null,
    } as Partial<CodeSessionState>);
    await this.writeDraft(true);
    await this.drafting;
    const next = this.deferred;
    this.deferred = null;
    await this.deps.refresh().catch(() => {});
    if (next && next.id !== this.loadedVersionId) await super.open(next);
    return true;
  }

  private async failed(message: string): Promise<boolean> {
    this.set({
      saving: false,
      rendering: false,
      progress: null,
      saveError: message,
    } as Partial<CodeSessionState>);
    // A version that came meanwhile (a chat revision): offered as for any unsaved edits.
    const next = this.deferred;
    this.deferred = null;
    if (next && next.id !== this.loadedVersionId) {
      if (this.state.version !== null && next.version > this.state.version) {
        this.pendingIncoming = next;
        this.set({ incoming: { version: next.version } });
      }
    }
    // A revision that landed before the save (the job refused it, E6) comes in as incoming too.
    await this.deps.refresh().catch(() => {});
    return false;
  }

  /** The save's job until it ends (no time limit: the first run may install Python). */
  private async follow(job: Job): Promise<Job | null> {
    const poll = this.codeDeps.pollMs ?? 1200;
    const maxErrors = this.codeDeps.maxPollErrors ?? 10;
    let errors = 0;
    let current = job;
    while (!isTerminalJobStatus(current.status)) {
      await sleep(poll);
      try {
        current = await this.codeDeps.api.jobs.get(job.id);
        errors = 0;
        const message = current.progressMessage ?? null;
        if (message !== (this.state as CodeSessionState).progress)
          this.set({ progress: message } as Partial<CodeSessionState>);
      } catch {
        if (++errors >= maxErrors) return null;
      }
    }
    return current;
  }
}
