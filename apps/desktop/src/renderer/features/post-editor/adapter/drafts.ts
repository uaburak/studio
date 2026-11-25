// Whose a post's draft on this Mac is (shared/drafts.ts keeps one per post). The Wecra canvas
// writes a Wecra bundle (a zip); the HTML, SVG and code editors write their document behind a mark
// of their own (html/draft.ts, and here the SVG and code ones), so every engine knows a draft that
// is not its own: it offers it ("Başka bir motorda kaydedilmemiş değişikliklerin var") and never
// reads or overwrites it.
import { isHtmlDraft } from "../html/draft.ts";
import type { EditorEngine } from "./types.ts";

const SVG_MAGIC = "STUDIO-SVG-DRAFT/1\n";
const CODE_MAGIC = "STUDIO-CODE-DRAFT/1\n";

function hasMark(bytes: Uint8Array | null | undefined, mark: string): boolean {
  if (!bytes || bytes.byteLength < mark.length) return false;
  return new TextDecoder().decode(bytes.subarray(0, mark.length)) === mark;
}

/** The engine that wrote a draft (a bundle without a mark is the Wecra canvas's). */
export function draftEngineOf(bytes: Uint8Array | null | undefined): EditorEngine {
  if (isHtmlDraft(bytes)) return "html";
  if (hasMark(bytes, SVG_MAGIC)) return "svg";
  if (hasMark(bytes, CODE_MAGIC)) return "code";
  return "wecra";
}

function encode(mark: string, body: unknown): Uint8Array {
  return new TextEncoder().encode(mark + JSON.stringify(body));
}

function decode(mark: string, bytes: Uint8Array): Record<string, unknown> | null {
  if (!hasMark(bytes, mark)) return null;
  try {
    const body = JSON.parse(new TextDecoder().decode(bytes.subarray(mark.length))) as unknown;
    return body && typeof body === "object" ? (body as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** The SVG editor's draft: the slides' HTML as they are on the canvas. */
export function encodeSvgDraft(slides: readonly string[]): Uint8Array {
  return encode(SVG_MAGIC, { engine: "svg", slides });
}

export function decodeSvgDraft(bytes: Uint8Array): string[] | null {
  const body = decode(SVG_MAGIC, bytes);
  if (body?.engine !== "svg" || !Array.isArray(body.slides)) return null;
  const slides = body.slides.filter((s): s is string => typeof s === "string");
  return slides.length === body.slides.length ? slides : null;
}

/** The code editor's draft: its parameter map (params.json) as it is in the editor. */
export function encodeCodeDraft(params: Record<string, unknown>): Uint8Array {
  return encode(CODE_MAGIC, { engine: "code", params });
}

export function decodeCodeDraft(bytes: Uint8Array): Record<string, unknown> | null {
  const body = decode(CODE_MAGIC, bytes);
  if (body?.engine !== "code" || !body.params || typeof body.params !== "object") return null;
  return body.params as Record<string, unknown>;
}
