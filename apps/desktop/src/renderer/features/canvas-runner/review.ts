// The design agent's read-back of a canvas session (`check_design`, the `check` action): each
// slide as the post's checks will see it, and the concrete problems a designer fixes before
// calling a design done — never just the model's own "looks ok".
//
// Per layer: its Wecra id, name, kind, box in slide px, visibility, opacity, fills, strokes, and
// what makes a design premium or broken that the plain outline leaves out — effects (shadows,
// blurs, GLASS, NOISE, TEXTURE as Wecra describes them), blend mode, corner radius; texts with the
// font Wecra actually resolved (a missing family is drawn in the fallback), size, line height,
// letter spacing, case, OpenType features. Per slide: the problems — text overflowing its box,
// leaving the slide or the platform's safe area, under the checks' minimum size, a missing font,
// a picture that did not load, texts overlapping each other or an empty picture area, an empty
// slide. Read from the live document (`canvasFacts`: Wecra's own layout and font state).
import type { CanvasReviewProblem, ContentType, Platform } from "@studio/contract";
import { type CanvasNode, canvasOutline } from "@studio/design-kit/canvas";
import { CONTRACT_LIMITS } from "@studio/design-kit/contract";
import { readProps } from "@/editor/agents/nodeSpec";
import type { EditorController } from "@/editor/controller";
import { pageFrames } from "@/editor/exporting";
import { fonts } from "@/engine/fonts";
import type { BundleImages } from "../post-editor/wecra/bundle.ts";
import { canvasFacts } from "../post-editor/wecra/facts.ts";
import { postPreset } from "../post-editor/wecra/safe-areas.ts";

/** The picture areas a design leaves for a picture added later (prompt.ts names them). */
export const PICTURE_AREAS = ["AI görsel", "Görsel alanı"];

/** Closer than this to a slide's edge, a text or logo is worth a look (not blocking). */
export const EDGE_MARGIN = 48;

/** Extra properties read per layer (Wecra's tool names), when they are not the default. */
const EXTRA_PROPS = [
  "blendMode",
  "effects",
  "cornerRadius",
  "layoutMode",
  "itemSpacing",
  "padding",
  "textCase",
  "textDecoration",
  "paragraphSpacing",
  "toggledOnOTFeatures",
  "fontVariations",
  "leadingTrim",
];

const MAX_LAYERS = 150;

export interface ReviewOptions {
  type: ContentType;
  platforms: readonly Platform[];
  /** The session's pictures (an image fill whose bytes are not here did not load). */
  images: BundleImages;
  /** Only this slide (1-based). */
  slide?: number;
}

export interface SessionReview {
  slides: Record<string, unknown>[];
  problems: CanvasReviewProblem[];
}

type Box = { x: number; y: number; w: number; h: number };

const area = (b: Box) => Math.max(0, b.w) * Math.max(0, b.h);
function overlap(a: Box, b: Box): number {
  const w = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
  const h = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
  return w > 0 && h > 0 ? w * h : 0;
}
const round = (v: number) => Math.round(v);

/**
 * A text of two lines or more: its last line's text and each line's width (px, as Wecra set
 * them) — the product post template balances a lone short word on the last line with them
 * (worker wecra/post-template.ts `fitPostTexts`).
 */
export function lineFacts(t: {
  characters: string;
  lines: readonly { w: number; from: number; to: number }[];
}): { lastLine?: string; lineWidths?: number[] } {
  const inked = t.lines.filter((l) => l.w > 0.5 && t.characters.slice(l.from, l.to).trim());
  const last = inked.at(-1);
  if (inked.length < 2 || !last) return {};
  return {
    lastLine: t.characters.slice(last.from, last.to).trim().slice(0, 80),
    lineWidths: inked.slice(0, 8).map((l) => Math.round(l.w * 10) / 10),
  };
}
const isPictureArea = (name: string) =>
  PICTURE_AREAS.some((a) => a.toLocaleLowerCase("tr") === name.trim().toLocaleLowerCase("tr"));
const isLogo = (n: CanvasNode) => n.mark?.type === "logo" || /^logo\b/i.test(n.name.trim());

/** Wecra's extra properties of the layers (tool vocabulary), by id. */
function extras(
  ed: EditorController,
  ids: readonly string[],
): Map<string, Record<string, unknown>> {
  const out = new Map<string, Record<string, unknown>>();
  if (!ids.length) return out;
  const nodes = ed.engine.readNodes([...ids]) as unknown as { guid: string }[];
  for (const n of nodes) {
    try {
      const props = readProps(n as never, null, EXTRA_PROPS);
      const kept: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(props)) {
        if (v === undefined || v === null) continue;
        if (k === "blendMode" && (v === "PASS_THROUGH" || v === "NORMAL")) continue;
        if (k === "layoutMode" && v === "NONE") continue;
        if (Array.isArray(v) && v.length === 0) continue;
        if ((k === "cornerRadius" || k === "itemSpacing" || k === "paragraphSpacing") && v === 0)
          continue;
        if (k === "textCase" && v === "ORIGINAL") continue;
        if (k === "textDecoration" && v === "NONE") continue;
        if (
          k === "padding" &&
          JSON.stringify(v) === JSON.stringify({ top: 0, right: 0, bottom: 0, left: 0 })
        )
          continue;
        if (k === "leadingTrim" && v === "NONE") continue;
        kept[k] = v;
      }
      if (Object.keys(kept).length) out.set(n.guid, kept);
    } catch {
      // a layer the tools can't describe: the outline still has it
    }
  }
  return out;
}

/** The session's slides and their problems (see the top). */
export function reviewSession(ed: EditorController, o: ReviewOptions): SessionReview {
  ed.engine.pump();
  const frames = pageFrames(ed).map((f) => f.ref);
  const missingNow = new Set(fonts.missing().map((m) => `${m.family}\n${m.style}`.toLowerCase()));
  const slides: Record<string, unknown>[] = [];
  const problems: CanvasReviewProblem[] = [];
  const add = (p: CanvasReviewProblem) => {
    if (problems.length < 200) problems.push(p);
  };
  for (const [i, frameId] of frames.entries()) {
    const slide = i + 1;
    if (o.slide && o.slide !== slide) continue;
    let facts: ReturnType<typeof canvasFacts>;
    try {
      facts = canvasFacts(ed, frameId);
    } catch {
      continue;
    }
    const { width, height } = facts.frame;
    const preset = postPreset(o.type, o.platforms, { width: round(width), height: round(height) });
    const safe = preset.safeArea;
    const outline = canvasOutline(facts, slide, MAX_LAYERS);
    const more = extras(
      ed,
      outline.layers.map((l) => l.id),
    );
    const layers = outline.layers.map((l) => {
      const x = more.get(l.id);
      const node = facts.nodes.find((n) => n.id === l.id);
      const text =
        l.text && node?.text
          ? {
              ...l.text,
              letterSpacing: Math.round(node.text.letterSpacing * 100) / 100,
              autoResize: node.text.autoResize,
              lines: node.text.lines.length,
              ...lineFacts(node.text),
            }
          : l.text;
      return { ...l, ...(text ? { text } : {}), ...(x ?? {}) };
    });
    const fontsUsed = facts.fonts.map((f) => ({
      font: `${f.family} ${f.style}`.trim(),
      uses: f.uses,
      resolved: !(f.missing || missingNow.has(`${f.family}\n${f.style}`.toLowerCase())),
    }));
    slides.push({
      slide,
      frameId,
      name: outline.name,
      width: outline.width,
      height: outline.height,
      background: outline.background,
      safeArea: safe,
      layers,
      ...(outline.more ? { more: outline.more } : {}),
      fonts: fontsUsed,
    });

    const visible = facts.nodes.filter((n) => n.visible && n.effectiveOpacity > 0.01);
    if (visible.length === 0)
      add({
        slide,
        kind: "empty_slide",
        blocking: true,
        detail: "The slide has no visible layer yet.",
      });
    const texts = visible.filter((n) => n.text && n.text.characters.trim() !== "");
    const pictureAreas = visible.filter((n) => isPictureArea(n.name));
    for (const n of visible) {
      const b = n.bounds;
      const name = n.name.slice(0, 200);
      const at = { slide, nodeId: n.id, name };
      if (n.text) {
        const t = n.text;
        if (t.overflow || t.truncated)
          add({
            ...at,
            kind: "text_overflow",
            blocking: true,
            detail: t.truncated
              ? "Wecra cut the text (truncated): make the box larger, the text shorter or smaller."
              : `The text does not fit its box (${round(b.w)}×${round(b.h)} px): use textAutoResize "HEIGHT" with a width, or a larger box.`,
          });
        if (t.missingFont || missingNow.has(`${t.family}\n${t.style}`.toLowerCase()))
          add({
            ...at,
            kind: "missing_font",
            blocking: true,
            detail: `“${t.family} ${t.style}” is not available: Wecra drew it in its fallback font. Use one of the brand's fonts (or a style the family has).`,
          });
        const sizes = [t.size, ...t.runs.map((r) => r.size)];
        const small = Math.min(...sizes);
        if (small < CONTRACT_LIMITS.minFontSize)
          add({
            ...at,
            kind: "text_too_small",
            blocking: true,
            detail: `${round(small)} px is under the checks' minimum of ${CONTRACT_LIMITS.minFontSize} px.`,
          });
      }
      if (n.text || isLogo(n)) {
        const what = n.text ? "Text" : "The logo";
        // The box as painted (what enclosing clips leave of it).
        const box = n.clip ?? b;
        if (b.x < -1 || b.y < -1 || b.x + b.w > width + 1 || b.y + b.h > height + 1)
          add({
            ...at,
            kind: "outside_frame",
            blocking: true,
            detail: `${what} leaves the slide (box ${round(b.x)},${round(b.y)} ${round(b.w)}×${round(b.h)} on ${round(width)}×${round(height)}).`,
          });
        else if (
          box.x < safe.left ||
          box.y < safe.top ||
          box.x + box.w > width - safe.right ||
          box.y + box.h > height - safe.bottom
        )
          add({
            ...at,
            kind: "outside_safe_area",
            blocking: true,
            detail: `${what} is in the area the platform's UI covers (keep it ${safe.top} px from the top, ${safe.bottom} px from the bottom, ${safe.left}/${safe.right} px from the sides).`,
          });
        else if (
          box.x < EDGE_MARGIN ||
          box.y < EDGE_MARGIN ||
          box.x + box.w > width - EDGE_MARGIN ||
          box.y + box.h > height - EDGE_MARGIN
        )
          add({
            ...at,
            kind: "outside_safe_area",
            blocking: false,
            detail: `${what} is closer than ${EDGE_MARGIN} px to the slide's edge: intended?`,
          });
      }
      for (const [k, p] of [...n.fills, ...n.strokes].entries()) {
        if (p.type !== "image") continue;
        if (!p.image || !o.images.map.has(p.image))
          add({
            ...at,
            kind: "image_not_loaded",
            blocking: true,
            detail: `Picture fill ${k + 1} has no picture in the document (place it again by assetId).`,
          });
      }
    }
    for (let a = 0; a < texts.length; a++) {
      for (let c = a + 1; c < texts.length; c++) {
        const x = texts[a] as CanvasNode;
        const y = texts[c] as CanvasNode;
        // A text inside another text's group is still two texts: only boxes count.
        const shared = overlap(x.bounds, y.bounds);
        const smaller = Math.min(area(x.bounds), area(y.bounds));
        if (smaller > 0 && shared / smaller > 0.15)
          add({
            slide,
            nodeId: y.id,
            name: y.name.slice(0, 200),
            kind: "text_overlap",
            blocking: false,
            detail: `Overlaps “${x.name.slice(0, 80)}” (${x.id}) by ${Math.round((shared / smaller) * 100)} %: intended layering, or a collision?`,
          });
      }
    }
    for (const pic of pictureAreas) {
      const filled = pic.fills.some((p) => p.type === "image");
      if (filled) continue;
      // A full-bleed area is the background photo (a story, a product scene): the text sits on it
      // by design (2026-12-10: the check sent story designs round in circles).
      if (area(pic.bounds) >= 0.9 * outline.width * outline.height) continue;
      for (const t of texts) {
        if (overlap(pic.bounds, t.bounds) > 0)
          add({
            slide,
            nodeId: t.id,
            name: t.name.slice(0, 200),
            kind: "text_on_picture_area",
            blocking: true,
            detail: `The text is over “${pic.name}” (${pic.id}), the area a picture fills later: move it off the area.`,
          });
      }
    }
  }
  return { slides, problems };
}
