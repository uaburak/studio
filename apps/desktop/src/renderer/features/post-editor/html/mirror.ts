// The HTML engine's live frames follow the document: after an edit (or undo) the slide's frame is
// brought in line with its Document by changing only what differs — attributes, text, the
// elements that are not the same any more — so pictures and fonts already loaded stay and
// nothing flickers. The virtual `/media/` and `/brand/` URLs are mapped for the frame as
// slide-document.ts maps them when the frame is built. Attributes the canvas itself sets while
// typing (`contenteditable`, `spellcheck`) are kept.
import { STUDIO_ID } from "./model.ts";
import { rewriteCssUrls } from "./slide-document.ts";

/** Attributes the canvas puts on the frame's elements (never in the document). */
const CANVAS_ATTRS = new Set(["contenteditable", "spellcheck"]);

export type UrlMap = (url: string) => string | null;

function mappedAttr(
  el: Element,
  name: string,
  value: string,
  map: UrlMap,
  files: Record<string, string>,
): string {
  const tag = el.tagName.toLowerCase();
  if (
    (name === "src" && tag === "img") ||
    ((name === "href" || name === "xlink:href") && tag === "image")
  )
    return map(value) ?? value;
  if (name === "style" && /url\(/i.test(value)) return rewriteCssUrls(value, files);
  return value;
}

function syncAttributes(
  target: Element,
  source: Element,
  map: UrlMap,
  files: Record<string, string>,
): void {
  for (const a of Array.from(target.attributes)) {
    if (CANVAS_ATTRS.has(a.name)) continue;
    if (!source.hasAttribute(a.name)) target.removeAttribute(a.name);
  }
  for (const a of Array.from(source.attributes)) {
    const value = mappedAttr(source, a.name, a.value, map, files);
    if (target.getAttribute(a.name) !== value) target.setAttribute(a.name, value);
  }
}

function same(a: Node, b: Node): boolean {
  if (a.nodeType !== b.nodeType) return false;
  if (a.nodeType !== 1) return true;
  const ea = a as Element;
  const eb = b as Element;
  return (
    ea.tagName === eb.tagName &&
    ea.namespaceURI === eb.namespaceURI &&
    ea.getAttribute(STUDIO_ID) === eb.getAttribute(STUDIO_ID)
  );
}

function importMapped(
  doc: Document,
  source: Node,
  map: UrlMap,
  files: Record<string, string>,
): Node {
  const copy = doc.importNode(source, true);
  if (copy.nodeType === 1) {
    const root = copy as Element;
    for (const el of [root, ...Array.from(root.querySelectorAll("*"))]) {
      for (const a of Array.from(el.attributes)) {
        const value = mappedAttr(el, a.name, a.value, map, files);
        if (value !== a.value) el.setAttribute(a.name, value);
      }
    }
  }
  return copy;
}

function syncChildren(
  target: Element,
  source: Element,
  map: UrlMap,
  files: Record<string, string>,
): void {
  const doc = target.ownerDocument;
  const wanted = Array.from(source.childNodes);
  for (let i = 0; i < wanted.length; i++) {
    const src = wanted[i] as Node;
    const have = target.childNodes[i];
    if (have && same(have, src)) {
      if (src.nodeType === 1) {
        syncAttributes(have as Element, src as Element, map, files);
        syncChildren(have as Element, src as Element, map, files);
      } else if (have.nodeValue !== src.nodeValue) {
        have.nodeValue = src.nodeValue;
      }
      continue;
    }
    // The same element further on (an arrange moved it): brought here, else a copy.
    const key = src.nodeType === 1 ? (src as Element).getAttribute(STUDIO_ID) : null;
    const moved =
      key !== null
        ? Array.from(target.childNodes)
            .slice(i + 1)
            .find((n) => n.nodeType === 1 && same(n, src))
        : undefined;
    if (moved) {
      target.insertBefore(moved, have ?? null);
      syncAttributes(moved as Element, src as Element, map, files);
      syncChildren(moved as Element, src as Element, map, files);
    } else {
      target.insertBefore(importMapped(doc, src, map, files), have ?? null);
    }
  }
  while (target.childNodes.length > wanted.length) target.lastChild?.remove();
}

/** Brings the frame's `<body>` (and `<html>`'s attributes) in line with `source`. */
export function mirrorDocument(
  target: Document,
  source: Document,
  map: UrlMap,
  files: Record<string, string> = {},
): void {
  syncAttributes(target.documentElement, source.documentElement, map, files);
  if (!target.body || !source.body) return;
  syncAttributes(target.body, source.body, map, files);
  syncChildren(target.body, source.body, map, files);
}
