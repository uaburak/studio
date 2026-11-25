// The SVG engine's EngineSession: an SVG version opens as SvgDocument; drafts, incoming versions
// and read only work as for every engine (adapter/document-session.ts). A save sends the changed
// slides to the API's html-edit (sanitised there again, a `manual_edit` version, its render and
// checks queued as a `content.render` job that this session follows).
import type { ApiClient, ContentVersion, Job } from "@studio/contract";
import { isTerminalJobStatus } from "@studio/contract";
import {
  DocumentSession,
  type DocumentSessionDeps,
  type DocumentSessionState,
  describeError,
} from "../adapter/document-session.ts";
import { decodeSvgDraft, encodeSvgDraft } from "../adapter/drafts.ts";
import { SvgDocument, type SvgDocumentOptions } from "./model.ts";

export type SvgSessionState = DocumentSessionState<SvgDocument>;

export interface SvgSessionDeps extends DocumentSessionDeps {
  api: {
    contents: { versions: Pick<ApiClient["contents"]["versions"], "editHtml"> };
    jobs: Pick<ApiClient["jobs"], "get">;
  };
  documentOptions?: () => SvgDocumentOptions;
  /** How often / how long a save's render job is followed (ms). */
  pollMs?: number;
  renderWaitMs?: number;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class SvgPostSession extends DocumentSession<SvgDocument> {
  protected readonly engine = "svg" as const;

  constructor(private readonly svgDeps: SvgSessionDeps) {
    super(svgDeps);
  }

  protected createDocument(version: ContentVersion): SvgDocument {
    return new SvgDocument(
      version.slides.map((s) => ({ width: s.width, height: s.height, html: s.html })),
      this.svgDeps.documentOptions?.() ?? {},
    );
  }

  protected encodeDraft(doc: SvgDocument): Uint8Array {
    return encodeSvgDraft(doc.currentSlides());
  }

  protected applyDraft(doc: SvgDocument, bytes: Uint8Array): boolean {
    const slides = decodeSvgDraft(bytes);
    if (!slides || slides.length !== doc.slideCount) return false;
    doc.applySlides(slides);
    return true;
  }

  protected async persist(doc: SvgDocument, note: string | undefined): Promise<boolean> {
    const base = this.state.version as number;
    const changed = doc.changedSlides();
    const sent: (string | null)[] = Array.from({ length: doc.slideCount }, () => null);
    for (const c of changed) sent[c.index] = c.html;
    const ticket = this.opening;
    this.set({ saving: true, saveError: null });
    try {
      const result = await this.svgDeps.api.contents.versions.editHtml(
        this.deps.content().id,
        base,
        { slides: changed, ...(note ? { note } : {}) },
      );
      const version = result.version;
      if (ticket === this.opening) {
        if (!result.unchanged) {
          this.created.add(version.id);
          this.loadedVersionId = version.id;
          this.opened = version;
        }
        doc.rebase(
          sent.map((html, i) => (html === null ? null : (version.slides[i]?.html ?? null))),
          sent,
        );
        const dirty = doc.dirty();
        this.acceptedCurrent = null;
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
      this.set({ saving: false, saveError: `Kaydedilemedi: ${describeError(e)}` });
      return false;
    }
  }

  /** The save's render job: the post re-reads its version when the renders are in. */
  private async followRender(jobId: string): Promise<void> {
    const deadline = Date.now() + (this.svgDeps.renderWaitMs ?? 300_000);
    const poll = this.svgDeps.pollMs ?? 1000;
    this.set({ rendering: true });
    let job: Job | null = null;
    try {
      while (Date.now() < deadline) {
        job = await this.svgDeps.api.jobs.get(jobId);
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
}
