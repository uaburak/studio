// The open post's HTML document (the HTML engine's EngineSession): a version the HTML engine made
// opens as its own slide HTML (html/model.ts), never converted to Wecra layers.
//
// It keeps the Wecra session's rules (wecra/session.ts), so the shell treats both alike:
//   - an edit marks the canvas unsaved; a moment later the slides are written to the post's one
//     draft on this Mac (no API call, no version, approval untouched); undone back to the version
//     → clean, and the draft goes;
//   - a version is made on ⌘S, "Sürüm kaydet", Onayla, Zamanla, a Sohbet message and closing the
//     post with changes: the changed slides go to the API's html-edit (sanitised there with the
//     worker's edit rules, a `manual_edit` version, its render and checks queued as a
//     `content.render` job that this session follows — the post re-reads its version when the
//     renders are in);
//   - a draft made on this version comes back quietly; one made on an older version, one of a
//     locked post, or another engine's draft (a Wecra bundle) is offered and never overwritten;
//   - a version arriving while the canvas has unsaved edits waits for the user (E4);
//   - read only while the workspace locks it (E3) or a draft waits for an answer.
import type { ApiClient, ContentType, ContentVersion, Job } from "@studio/contract";
import { isTerminalJobStatus } from "@studio/contract";
import type { Draft, DraftsBridge } from "../../../../shared/drafts.ts";
import { draftEngineOf } from "../adapter/drafts.ts";
import type { DraftNotice, EngineSession, EngineSessionState } from "../adapter/types.ts";
import { decodeHtmlDraft, encodeHtmlDraft, isHtmlDraft } from "./draft.ts";
import { HtmlDocument, type HtmlDocumentOptions } from "./model.ts";

export interface HtmlSessionState extends EngineSessionState {
  /** The open version's document, once it is up. */
  document: HtmlDocument | null;
  /** The last save's render job is still running (its renders and checks come after). */
  rendering: boolean;
}

export interface HtmlSessionDeps {
  api: {
    contents: { versions: Pick<ApiClient["contents"]["versions"], "editHtml"> };
    jobs: Pick<ApiClient["jobs"], "get">;
  };
  content: () => { id: string; brandId: string; type: ContentType; title: string };
  /** The post re-reads its versions (the new one becomes the shown one). */
  refresh: () => Promise<void>;
  drafts?: DraftsBridge | null;
  /** Pause after an edit before the draft is written (ms; 0: only when asked). */
  draftMs?: number;
  /** Tells the user something after the post was left (closing could not create a version). */
  report?: (message: string) => void;
  documentOptions?: () => HtmlDocumentOptions;
  /** How often / how long a save's render job is followed (ms). */
  pollMs?: number;
  renderWaitMs?: number;
}

const describe = (e: unknown) => (e instanceof Error ? e.message : String(e));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class HtmlPostSession implements EngineSession {
  private state: HtmlSessionState = {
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
  /** Versions this session saved: their document is the one already open. */
  private created = new Set<string>();
  /** A draft offered and not answered yet (never overwritten meanwhile). */
  private offered: Draft | null = null;
  private pendingIncoming: ContentVersion | null = null;
  private locked = false;
  private undrafted = false;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private inflight: Promise<boolean> | null = null;
  private drafting: Promise<void> = Promise.resolve();
  private opening = 0;
  private requests = 0;
  private offDoc: (() => void) | null = null;
  private disposed = false;

  constructor(private readonly deps: HtmlSessionDeps) {}

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  getState = (): HtmlSessionState => this.state;

  private set(patch: Partial<HtmlSessionState>): void {
    this.state = { ...this.state, ...patch };
    for (const l of this.listeners) l();
  }

  private get doc(): HtmlDocument | null {
    return this.state.document;
  }

  private get drafts(): DraftsBridge | null {
    return this.deps.drafts ?? null;
  }

  activate(): void {
    this.disposed = false;
  }

  dispose(): void {
    this.disposed = true;
    clearTimeout(this.timer);
  }

  // --- opening --------------------------------------------------------------------------------

  async open(version: ContentVersion): Promise<void> {
    const request = ++this.requests;
    if (version.id === this.loadedVersionId) return;
    if (this.created.has(version.id) && this.doc) {
      this.loadedVersionId = version.id;
      this.opened = version;
      this.set({ version: version.version });
      return;
    }
    if (this.state.dirty && this.doc) {
      await this.writeDraft();
      if (request !== this.requests) return;
      if (this.state.dirty && this.state.version !== null && version.version > this.state.version) {
        this.pendingIncoming = version;
        this.set({ incoming: { version: version.version } });
        return;
      }
    }
    await this.load(version);
  }

  reopen(version: ContentVersion): Promise<void> {
    this.loadedVersionId = null;
    this.created.delete(version.id);
    return this.load(version);
  }

  private attach(doc: HtmlDocument | null): void {
    this.offDoc?.();
    this.offDoc = null;
    if (!doc) return;
    this.offDoc = doc.onChange(() => {
      if (this.doc !== doc) return;
      this.undrafted = true;
      const dirty = doc.isDirty();
      if (dirty !== this.state.dirty) this.set({ dirty });
      this.scheduleDraft();
    });
  }

  private async load(
    version: ContentVersion,
    options: { skipDraft?: boolean } = {},
  ): Promise<void> {
    const ticket = ++this.opening;
    clearTimeout(this.timer);
    this.loadedVersionId = version.id;
    this.opened = version;
    this.offered = null;
    this.pendingIncoming = null;
    this.undrafted = false;
    this.attach(null);
    this.set({
      phase: "loading",
      error: null,
      document: null,
      version: version.version,
      dirty: false,
      saveError: null,
      warnings: [],
      blocker: null,
      draft: null,
      incoming: null,
      fallback: null,
      readOnly: this.locked,
    });
    const draft = options.skipDraft ? null : await this.readDraft();
    if (ticket !== this.opening) return;
    let doc: HtmlDocument;
    try {
      doc = new HtmlDocument(
        version.slides.map((s) => ({ html: s.html, width: s.width, height: s.height })),
        this.deps.documentOptions?.() ?? {},
      );
    } catch (e) {
      this.set({ phase: "error", error: `Tasarım açılamadı: ${describe(e)}` });
      return;
    }
    let notice: DraftNotice | null = null;
    const warnings: string[] = [];
    if (draft) {
      const sameBase =
        draft.baseVersion === version.version &&
        (!draft.baseVersionId || draft.baseVersionId === version.id);
      if (!isHtmlDraft(draft.bundle)) {
        // Another engine's (Wecra's, SVG's, code's): offered, opened there, never overwritten here.
        this.offered = draft;
        notice = {
          kind: "offer",
          savedAt: draft.savedAt,
          baseVersion: draft.baseVersion,
          reason: "engine",
          engine: draftEngineOf(draft.bundle),
        };
      } else {
        const slides = decodeHtmlDraft(draft.bundle);
        if (!slides) {
          await this.removeDraft();
          warnings.push("Kaydedilmemiş taslak okunamadı.");
        } else if (sameBase && !this.locked) {
          doc.applySlides(slides.map((s) => s.html));
          if (doc.isDirty())
            notice = { kind: "restored", savedAt: draft.savedAt, baseVersion: draft.baseVersion };
          else await this.removeDraft();
        } else if (draft.baseVersion < version.version || sameBase) {
          this.offered = draft;
          notice = {
            kind: "offer",
            savedAt: draft.savedAt,
            baseVersion: draft.baseVersion,
            reason: sameBase ? "locked" : "older",
          };
        }
      }
    }
    if (ticket !== this.opening) return;
    this.attach(doc);
    this.set({ phase: "ready", document: doc, dirty: doc.isDirty(), draft: notice, warnings });
    this.applyReadOnly();
  }

  // --- read only ----------------------------------------------------------------------------------

  setReadOnly(locked: boolean): void {
    if (this.locked === locked) return;
    this.locked = locked;
    this.applyReadOnly();
  }

  private applyReadOnly(): void {
    const on = this.locked || this.offered !== null;
    if (this.state.readOnly !== on) this.set({ readOnly: on });
  }

  // --- drafts -------------------------------------------------------------------------------------

  private async readDraft(): Promise<Draft | null> {
    try {
      return (await this.drafts?.load(this.deps.content().id)) ?? null;
    } catch {
      return null;
    }
  }

  private async removeDraft(): Promise<void> {
    try {
      await this.drafts?.remove(this.deps.content().id);
    } catch {
      // Overwritten by the next one.
    }
  }

  private scheduleDraft(): void {
    const ms = this.deps.draftMs ?? 800;
    if (!ms) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      if (!this.disposed) void this.writeDraft();
    }, ms);
  }

  writeDraft(force = false): Promise<void> {
    const doc = this.doc;
    if (!doc || this.offered || this.state.phase !== "ready") return this.drafting;
    if (!force && !this.undrafted && !this.state.dirty) return this.drafting;
    clearTimeout(this.timer);
    this.undrafted = false;
    const content = this.deps.content();
    const slides = doc.currentSlides();
    const dirty = doc.isDirty();
    const baseVersion = this.state.version ?? 0;
    const baseVersionId = this.loadedVersionId;
    const ticket = this.opening;
    this.drafting = this.drafting
      .then(async () => {
        if (!dirty) {
          await this.removeDraft();
          return;
        }
        const drafts = this.drafts;
        if (!drafts) return;
        const savedAt = Date.now();
        try {
          await drafts.save({
            contentId: content.id,
            baseVersion,
            baseVersionId,
            savedAt,
            baseHash: null,
            docHash: null,
            bundle: encodeHtmlDraft(slides),
          });
          if (ticket === this.opening) this.set({ draftSavedAt: savedAt });
        } catch (e) {
          if (ticket === this.opening) this.set({ saveError: `Taslak yazılamadı: ${describe(e)}` });
        }
      })
      .catch(() => {});
    return this.drafting;
  }

  saveDraftSync(): void {
    const doc = this.doc;
    const drafts = this.drafts;
    if (!doc || !drafts?.saveSync || this.offered || !doc.isDirty()) return;
    doc.commitPending();
    drafts.saveSync({
      contentId: this.deps.content().id,
      baseVersion: this.state.version ?? 0,
      baseVersionId: this.loadedVersionId,
      savedAt: Date.now(),
      baseHash: null,
      docHash: null,
      bundle: encodeHtmlDraft(doc.currentSlides()),
    });
    this.undrafted = false;
  }

  async discardDraft(): Promise<void> {
    const version = this.opened;
    if (!version) return;
    await this.drafting;
    await this.removeDraft();
    this.loadedVersionId = null;
    await this.load(version, { skipDraft: true });
  }

  async openDraft(): Promise<void> {
    const draft = this.offered;
    const doc = this.doc;
    if (!draft || !doc || this.locked || !isHtmlDraft(draft.bundle)) return;
    const slides = decodeHtmlDraft(draft.bundle);
    this.offered = null;
    if (slides)
      doc.applySlides(
        slides.map((s) => s.html),
        "Taslağı aç",
      );
    this.set({ draft: null, dirty: doc.isDirty() });
    this.applyReadOnly();
    // Made on an older version: from here on it is this version's draft.
    if (draft.baseVersion !== this.state.version) await this.writeDraft(true);
  }

  async deleteDraft(): Promise<void> {
    if (!this.offered) return;
    this.offered = null;
    await this.removeDraft();
    this.set({ draft: null });
    this.applyReadOnly();
  }

  dismissDraftNotice(): void {
    if (this.state.draft?.kind === "restored") this.set({ draft: null });
  }

  // --- an incoming version (E4) -------------------------------------------------------------------

  async resolveIncoming(choice: "mine" | "theirs"): Promise<boolean> {
    const incoming = this.pendingIncoming;
    if (!incoming) return true;
    this.pendingIncoming = null;
    this.set({ incoming: null });
    if (choice === "mine") {
      if (await this.save()) return true;
      this.pendingIncoming = incoming;
      this.set({ incoming: { version: incoming.version } });
      return false;
    }
    await this.writeDraft(true);
    await this.drafting;
    await this.load(incoming);
    return true;
  }

  // --- versions -----------------------------------------------------------------------------------

  private versionBlocker(): string | null {
    if (this.pendingIncoming)
      return "Önce yeni gelen sürüm için seç: “Benimkini kaydet” ya da “Yeni sürümü aç”.";
    if (this.offered) return "Önce kaydedilmemiş taslak için seç: “Taslağı aç” ya da “Sil”.";
    if (this.locked) return "Tuval salt okunur; önce “Düzenle” ile aç.";
    return null;
  }

  save(note?: string): Promise<boolean> {
    if (this.inflight) return this.inflight.then(() => (this.state.dirty ? this.save(note) : true));
    const run = async (): Promise<boolean> => {
      const blocked = this.versionBlocker();
      if (blocked) {
        this.set({ saveError: blocked });
        return false;
      }
      const doc = this.doc;
      const base = this.state.version;
      if (!doc || base === null || this.state.phase !== "ready") {
        this.set({ saveError: "Tasarım hazır değil." });
        return false;
      }
      clearTimeout(this.timer);
      doc.commitPending();
      const changed = doc.changedSlides();
      if (changed.length === 0) {
        this.set({ dirty: false });
        await this.drafting.then(() => this.removeDraft());
        return true;
      }
      const sent: (string | null)[] = Array.from({ length: doc.slideCount }, () => null);
      for (const c of changed) sent[c.index] = c.html;
      const ticket = this.opening;
      this.set({ saving: true, saveError: null });
      try {
        const content = this.deps.content();
        const result = await this.deps.api.contents.versions.editHtml(content.id, base, {
          slides: changed,
          ...(note?.trim() ? { note: note.trim().slice(0, 2000) } : {}),
        });
        const version = result.version;
        if (ticket === this.opening) {
          if (!result.unchanged) {
            this.created.add(version.id);
            this.loadedVersionId = version.id;
            this.opened = version;
          }
          const stored = sent.map((html, i) =>
            html === null ? null : (version.slides[i]?.html ?? null),
          );
          doc.rebase(stored, sent);
          const dirty = doc.isDirty();
          this.set({
            saving: false,
            dirty,
            version: version.version,
            lastSavedAt: result.unchanged ? this.state.lastSavedAt : Date.now(),
            ...(result.sanitized.length
              ? {
                  warnings: [
                    "Kaydedilirken güvenlik kuralları gereği bazı öğeler kaldırıldı; tuval kaydedilen hâli gösteriyor.",
                  ],
                }
              : {}),
          });
          if (dirty) await this.writeDraft(true);
          else await this.drafting.then(() => this.removeDraft());
        } else {
          this.set({ saving: false });
        }
        if (result.jobId) void this.followRender(result.jobId);
        await this.deps.refresh();
        return true;
      } catch (e) {
        this.set({ saving: false, saveError: `Kaydedilemedi: ${describe(e)}` });
        await this.writeDraft(true);
        return false;
      }
    };
    this.inflight = run().finally(() => {
      this.inflight = null;
    });
    return this.inflight;
  }

  /** The save's render job: the post re-reads its version when the renders are in. */
  private async followRender(jobId: string): Promise<void> {
    const deadline = Date.now() + (this.deps.renderWaitMs ?? 300_000);
    const poll = this.deps.pollMs ?? 1000;
    this.set({ rendering: true });
    let job: Job | null = null;
    try {
      while (Date.now() < deadline) {
        job = await this.deps.api.jobs.get(jobId);
        if (isTerminalJobStatus(job.status)) break;
        await sleep(poll);
      }
    } catch {
      job = null;
    }
    this.set({ rendering: false });
    if (job?.status === "succeeded") await this.deps.refresh().catch(() => {});
    else if (job && (job.status === "failed" || job.status === "cancelled"))
      this.deps.report?.(
        `Kareler render edilemedi: ${job.error ?? "iş durdu"}. Sürüm kaydedildi; Kontroller'den yeniden dene.`,
      );
  }

  async flush(): Promise<boolean> {
    if (this.inflight) await this.inflight;
    this.doc?.commitPending();
    if (!this.state.dirty) return true;
    return this.save();
  }

  dropIncoming(): void {
    this.pendingIncoming = null;
    if (this.state.incoming) this.set({ incoming: null });
  }

  /** The id of the version the canvas shows (after a save: the version it made). */
  get versionId(): string | null {
    return this.loadedVersionId;
  }

  /** The shell moves to another engine's version: unsaved edits go to the draft (no version). */
  async park(): Promise<void> {
    clearTimeout(this.timer);
    this.doc?.commitPending();
    if (!this.state.dirty || !this.doc) return;
    await this.writeDraft(true);
    await this.drafting;
  }

  async close(): Promise<void> {
    clearTimeout(this.timer);
    // The canvas commits the text being typed as it goes (its cleanup runs in this same commit).
    await null;
    this.doc?.commitPending();
    if (!this.state.dirty || !this.doc) return;
    const keep = (why: string) =>
      this.deps.report?.(
        `${why} Değişikliklerin bu Mac'te taslak olarak duruyor; postu açınca geri gelir.`,
      );
    const blocked = this.versionBlocker();
    if (blocked) {
      await this.writeDraft(true);
      await this.drafting;
      this.deps.report?.(
        "Değişikliklerin bu Mac'te taslak olarak saklandı; sürüm oluşturulmadı. Postu açınca geri gelir.",
      );
      return;
    }
    await this.writeDraft(true);
    if (!(await this.save())) keep(this.state.saveError ?? "Sürüm kaydedilemedi.");
  }
}
