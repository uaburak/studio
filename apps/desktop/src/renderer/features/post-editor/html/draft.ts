// The HTML engine's draft on this Mac (shared/drafts.ts keeps one per post): the slides' HTML as
// they are on the canvas, in the draft's bytes behind a mark, so the Wecra session leaves such a
// draft alone (it is not a Wecra bundle) and the HTML session knows a Wecra bundle is not its own.

const MAGIC = "STUDIO-HTML-DRAFT/1\n";

export interface HtmlDraftBody {
  engine: "html";
  slides: { html: string; width: number; height: number }[];
}

export function encodeHtmlDraft(slides: HtmlDraftBody["slides"]): Uint8Array {
  const body: HtmlDraftBody = { engine: "html", slides };
  return new TextEncoder().encode(MAGIC + JSON.stringify(body));
}

/** A draft written by the HTML engine (its mark at the start). */
export function isHtmlDraft(bytes: Uint8Array | null | undefined): boolean {
  if (!bytes || bytes.byteLength < MAGIC.length) return false;
  const head = new TextDecoder().decode(bytes.subarray(0, MAGIC.length));
  return head === MAGIC;
}

/** The slides of an HTML draft (null: not one, or unreadable). */
export function decodeHtmlDraft(bytes: Uint8Array): HtmlDraftBody["slides"] | null {
  if (!isHtmlDraft(bytes)) return null;
  try {
    const body = JSON.parse(
      new TextDecoder().decode(bytes.subarray(MAGIC.length)),
    ) as Partial<HtmlDraftBody>;
    if (body.engine !== "html" || !Array.isArray(body.slides)) return null;
    const slides = body.slides.filter(
      (s): s is HtmlDraftBody["slides"][number] =>
        !!s &&
        typeof s.html === "string" &&
        typeof s.width === "number" &&
        typeof s.height === "number",
    );
    return slides.length === body.slides.length ? slides : null;
  } catch {
    return null;
  }
}
