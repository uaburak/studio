// The SVG and code editors' EngineSession base: the open version's document over time, with the
// HTML and Wecra sessions' rules (html/session.ts, wecra/session.ts), so the shell treats every
// engine alike:
//   - an edit marks the canvas unsaved; a moment later the edits are written to the post's one
//     draft on this Mac (no API call, no version); undone back to the version → clean, the draft
//     goes. ⌘Q / closing the window writes it at once (`writeDraft` / `saveDraftSync`);
//   - a draft made on this version comes back quietly; one made on an older version or of a
//     locked post is offered (Taslağı aç / Sil); another engine's draft is offered too and never
//     read or overwritten here (adapter/drafts.ts);
//   - opening another version while the canvas has unsaved edits writes them to the draft first;
//     a newer version then waits for the user (E4: Benimkini kaydet / Yeni sürümü aç);
//   - the shell moving to another engine's version parks the edits in the draft (`park`), and
//     leaving the post makes a version of them (`close`);
//   - read only while the workspace locks it or a draft waits for an answer.
// The engine says how a document is made, drafted and saved (`persist`).
import type { ContentType, ContentVersion } from "@studio/contract";
import type { Draft, DraftsBridge } from "../../../../shared/drafts.ts";
import { draftEngineOf } from "./drafts.ts";
import type { DraftNotice, EditorEngine, EngineSession, EngineSessionState } from "./types.ts";

export interface SessionDocument {
  subscribe(listener: () => void): () => void;
  dirty(): boolean;
}

export interface DocumentSessionState<D> extends EngineSessionState {
  document: D | null;
  /** A save's render job is still running (its renders come after). */
  rendering: boolean;
}

export interface DocumentSessionDeps {
  content: () => {
    id: string;
    brandId: string;
    type: ContentType;
    title: string;
    currentVersion?: { version: number } | null;
  };
  /** The post re-reads its versions. */
  refresh: () => Promise<void>;
  drafts?: DraftsBridge | null;
  /** Pause after an edit before the draft is written (ms; 0: only when asked). */
  draftMs?: number;
  /** Tells the user something after the post was left. */
  report?: (message: string) => void;
}

export const describeError = (e: unknown) => (e instanceof Error ? e.message : String(e));

export abstract class DocumentSession<D extends SessionDocument> implements EngineSession {
  protected state: DocumentSessionState<D> = {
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
  protected loadedVersionId: string | null = null;
  protected opened: ContentVersion | null = null;
  /** Versions this session saved whose document is the one already open. */
  protected created = new Set<string>();
  private offered: Draft | null = null;
  protected pendingIncoming: ContentVersion | null = null;
  /** "Benimkini kaydet": the newer version the save goes on top of (E6). */
  protected acceptedCurrent: number | null = null;
  protected locked = false;
  private undrafted = false;
  private timer: ReturnType<typeof setTimeout> | undefined;
  protected inflight: Promise<boolean> | null = null;
  protected drafting: Promise<void> = Promise.resolve();
  protected opening = 0;
  private requests = 0;
  private offDoc: (() => void) | null = null;
  protected disposed = false;

  protected abstract readonly engine: Exclude<EditorEngine, "wecra" | "html">;
  protected abstract createDocument(version: ContentVersion): D;
  protected abstract encodeDraft(doc: D): Uint8Array;
  /** Puts a draft of this engine on the document (false: it can't be read). */
  protected abstract applyDraft(doc: D, bytes: Uint8Array): boolean;
  /** Makes a version of the document (true: done; else `saveError` says why). */
  protected abstract persist(doc: D, note: string | undefined): Promise<boolean>;

  constructor(protected readonly deps: DocumentSessionDeps) {}

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  getState = (): DocumentSessionState<D> => this.state;

  protected set(patch: Partial<DocumentSessionState<D>>): void {
    this.state = { ...this.state, ...patch };
    for (const l of this.listeners) l();
  }

  protected get doc(): D | null {
    return this.state.document;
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
        this.applyReadOnly();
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

  private attach(doc: D | null): void {
    this.offDoc?.();
    this.offDoc = null;
    if (!doc) return;
    this.offDoc = doc.subscribe(() => {
      if (this.doc !== doc) return;
      const dirty = doc.dirty();
      this.undrafted = true;
      if (dirty !== this.state.dirty) this.set({ dirty, saveError: null });
      this.scheduleDraft();
    });
  }

  protected async load(
    version: ContentVersion,
    options: { skipDraft?: boolean } = {},
  ): Promise<void> {
    const ticket = ++this.opening;
    clearTimeout(this.timer);
    this.loadedVersionId = version.id;
    this.opened = version;
    this.offered = null;
    this.pendingIncoming = null;
    this.acceptedCurrent = null;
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
    let doc: D;
    try {
      doc = this.createDocument(version);
    } catch (e) {
      this.set({ phase: "error", error: `Tasarım açılamadı: ${describeError(e)}` });
      return;
    }
    let notice: DraftNotice | null = null;
    const warnings: string[] = [];
    if (draft) {
      const sameBase =
        draft.baseVersion === version.version &&
        (!draft.baseVersionId || draft.baseVersionId === version.id);
      const engine = draftEngineOf(draft.bundle);
      if (engine !== this.engine) {
        this.offered = draft;
        notice = {
          kind: "offer",
          savedAt: draft.savedAt,
          baseVersion: draft.baseVersion,
          reason: "engine",
          engine,
        };
      } else if (sameBase && !this.locked) {
        if (!this.applyDraft(doc, draft.bundle)) {
          await this.removeDraft();
          warnings.push("Kaydedilmemiş taslak okunamadı.");
        } else if (doc.dirty())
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
      // (A draft made on a newer version than the one shown waits for that version.)
    }
    if (ticket !== this.opening) return;
    this.attach(doc);
    this.set({ phase: "ready", document: doc, dirty: doc.dirty(), draft: notice, warnings });
    this.applyReadOnly();
  }

  // --- read only ----------------------------------------------------------------------------------

  setReadOnly(locked: boolean): void {
    if (this.locked === locked) return;
    this.locked = locked;
    this.applyReadOnly();
  }

  protected applyReadOnly(): void {
    const on = this.locked || this.offered !== null;
    if (this.state.readOnly !== on) this.set({ readOnly: on });
  }

  // --- drafts -------------------------------------------------------------------------------------

  private get drafts(): DraftsBridge | null {
    return this.deps.drafts ?? null;
  }

  private async readDraft(): Promise<Draft | null> {
    try {
      return (await this.drafts?.load(this.deps.content().id)) ?? null;
    } catch {
      return null;
    }
  }

  protected async removeDraft(): Promise<void> {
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
    const dirty = doc.dirty();
    const bundle = dirty ? this.encodeDraft(doc) : null;
    const baseVersion = this.state.version ?? 0;
    const baseVersionId = this.loadedVersionId;
    const ticket = this.opening;
    this.drafting = this.drafting
      .then(async () => {
        if (!bundle) {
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
            bundle,
          });
          if (ticket === this.opening) this.set({ draftSavedAt: savedAt });
        } catch (e) {
          if (ticket === this.opening)
            this.set({ saveError: `Taslak yazılamadı: ${describeError(e)}` });
        }
      })
      .catch(() => {});
    return this.drafting;
  }

  saveDraftSync(): void {
    const doc = this.doc;
    const drafts = this.drafts;
    if (!doc || !drafts?.saveSync || this.offered || !doc.dirty()) return;
    drafts.saveSync({
      contentId: this.deps.content().id,
      baseVersion: this.state.version ?? 0,
      baseVersionId: this.loadedVersionId,
      savedAt: Date.now(),
      baseHash: null,
      docHash: null,
      bundle: this.encodeDraft(doc),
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
    if (!draft || !doc || this.locked || draftEngineOf(draft.bundle) !== this.engine) return;
    this.offered = null;
    if (!this.applyDraft(doc, draft.bundle))
      this.set({ warnings: ["Kaydedilmemiş taslak okunamadı."] });
    this.set({ draft: null, dirty: doc.dirty() });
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
      this.acceptedCurrent = incoming.version;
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

  /** The newer version waiting while the canvas had edits (the shell may open it elsewhere). */
  dropIncoming(): ContentVersion | null {
    const incoming = this.pendingIncoming;
    this.pendingIncoming = null;
    if (incoming) this.set({ incoming: null });
    return incoming;
  }

  // --- versions -----------------------------------------------------------------------------------

  protected versionBlocker(): string | null {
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
      if (!doc || this.state.version === null || this.state.phase !== "ready") {
        this.set({ saveError: "Tasarım hazır değil." });
        return false;
      }
      clearTimeout(this.timer);
      if (!doc.dirty()) {
        this.set({ dirty: false });
        await this.drafting.then(() => this.removeDraft());
        return true;
      }
      const ok = await this.persist(doc, note?.trim() ? note.trim().slice(0, 2000) : undefined);
      if (!ok) await this.writeDraft(true);
      return ok;
    };
    this.inflight = run().finally(() => {
      this.inflight = null;
    });
    return this.inflight;
  }

  async flush(): Promise<boolean> {
    if (this.inflight) await this.inflight;
    if (!this.state.dirty) return true;
    return this.save();
  }

  /** The shell moves to another engine's version: unsaved edits go to the draft (no version). */
  async park(): Promise<void> {
    clearTimeout(this.timer);
    if (!this.state.dirty || !this.doc) return;
    await this.writeDraft(true);
    await this.drafting;
  }

  async close(): Promise<void> {
    clearTimeout(this.timer);
    if (!this.state.dirty || !this.doc) return;
    const blocked = this.versionBlocker();
    await this.writeDraft(true);
    if (blocked) {
      await this.drafting;
      this.deps.report?.(
        "Değişikliklerin bu Mac'te taslak olarak saklandı; sürüm oluşturulmadı. Postu açınca geri gelir.",
      );
      return;
    }
    if (!(await this.save()))
      this.deps.report?.(
        `${this.state.saveError ?? "Sürüm kaydedilemedi."} Değişikliklerin bu Mac'te taslak olarak duruyor; postu açınca geri gelir.`,
      );
  }
}
