/**
 * The page a composed reel renders from (A5): brand.css (same `/brand/` protocol as the static
 * renderer), the model's sanitised CSS and markup, the reel data, GSAP, the engine runtime and
 * the model's timeline function — every script carries a per-page nonce, and the CSP allows
 * nothing else (no inline handlers, no eval, no connections, assets from the virtual origin only).
 */
import { randomBytes } from "node:crypto";
import type { ReelSpec } from "@studio/contract";
import { resolveUsage } from "@studio/design-kit/brand";
import type { BrandContext } from "../../generate/brand.ts";
import { CAPTIONS, REEL_FPS, REEL_H, REEL_W, SAFE_ZONE, TEXT_FLOOR_PX } from "../craft/numbers.ts";
import { REEL_RUNTIME_JS } from "./runtime.ts";
import type { ModelComposition } from "./sanitize.ts";
import type { ReelTiming } from "./timing.ts";

export type CaptionStyle = "bold" | "clean" | "box";

export interface BrandVars {
  name: string;
  background: string;
  text: string;
  accent: string;
  muted: string;
  surface: string;
  display: string;
  body: string;
  logo: string | null;
  logoOnDark: string | null;
}

/** Brand CSS variables and logos a composition may use. */
export function brandVars(brand: BrandContext): BrandVars {
  const u = resolveUsage(brand.tokens);
  return {
    name: brand.brand.name,
    background: `var(--color-${u.background})`,
    text: `var(--color-${u.text})`,
    accent: `var(--color-${u.accent})`,
    muted: `var(--color-${u.muted})`,
    surface: `var(--color-${u.slotFill})`,
    display: `var(--font-${u.displayFont})`,
    body: `var(--font-${u.textFont})`,
    logo: brand.logos.find((l) => l.on !== "dark")?.path ?? brand.logos[0]?.path ?? null,
    logoOnDark: brand.logos.find((l) => l.on === "dark")?.path ?? null,
  };
}

export function compositionCsp(nonce: string): string {
  return [
    "default-src 'none'",
    `script-src 'nonce-${nonce}'`,
    "script-src-attr 'none'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self'",
    "font-src 'self'",
    "connect-src 'none'",
    "media-src 'none'",
    "object-src 'none'",
    "frame-src 'none'",
    "child-src 'none'",
    "worker-src 'none'",
    "manifest-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
  ].join("; ");
}

/** JSON safe inside a `<script>` element. */
function scriptJson(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(/[\u2028\u2029]/g, " ");
}

function captionCss(v: BrandVars): string {
  return `
#__captions { position: absolute; left: 0; top: 0; width: ${REEL_W}px; height: ${REEL_H}px; pointer-events: none; z-index: 9000; }
#__captions .__cg { position: absolute; left: ${SAFE_ZONE.x0}px; width: ${CAPTIONS.maxWidthPx}px; bottom: ${REEL_H - CAPTIONS.bottomY}px; text-align: center; transform-origin: 50% 100%; overflow: visible; }
#__captions .__cl { display: inline-block; max-width: ${CAPTIONS.maxWidthPx}px; font-family: ${v.display}, sans-serif; font-weight: 800; line-height: 1.16; letter-spacing: -0.01em; }
#__captions.__cap-bold .__cw { display: inline-block; color: #FFFFFF; background: rgba(12,12,12,0.78); padding: 0.04em 0.24em 0.12em; border-radius: 0.2em; margin: 0.03em 0; }
#__captions.__cap-bold .__cw.on { background: ${v.accent}; }
#__captions.__cap-clean .__cl { color: #FFFFFF; background: rgba(10,10,10,0.42); padding: 0.1em 0.38em 0.16em; border-radius: 0.28em; -webkit-box-decoration-break: clone; box-decoration-break: clone; }
#__captions.__cap-clean .__cw { color: rgba(255,255,255,0.6); }
#__captions.__cap-clean .__cw.on, #__captions.__cap-clean .__cw.past { color: #FFFFFF; }
#__captions.__cap-box .__cl { background: ${v.background}; color: ${v.text}; padding: 0.12em 0.4em 0.18em; border-radius: 0.16em; }
#__captions.__cap-box .__cw.on { color: ${v.accent}; }`;
}

export interface CompositionPageInput {
  composition: ModelComposition;
  spec: ReelSpec;
  timing: ReelTiming;
  brand: BrandVars;
  language: string;
  captionStyle: CaptionStyle;
  archetypes: readonly string[];
  transitions: readonly string[];
  gsap: string;
  /** Fixed in tests; random per page otherwise. */
  nonce?: string;
  seed?: number;
}

export interface CompositionPage {
  html: string;
  csp: string;
}

export function buildCompositionPage(input: CompositionPageInput): CompositionPage {
  const nonce = input.nonce ?? randomBytes(16).toString("base64url");
  const v = input.brand;
  const captionsOn = input.timing.captions.length > 0;
  const data = {
    width: REEL_W,
    height: REEL_H,
    fps: REEL_FPS,
    seed: input.seed ?? 1,
    timing: input.timing,
    safe: SAFE_ZONE,
    textFloor: TEXT_FLOOR_PX,
    captionBand: {
      on: captionsOn,
      top: CAPTIONS.bottomY - CAPTIONS.bandPx,
      bottom: CAPTIONS.bottomY,
    },
    caption: { base: CAPTIONS.baseFontPx, min: CAPTIONS.minFontPx, maxWidth: CAPTIONS.maxWidthPx },
    captionStyle: input.captionStyle,
    text: {
      hook: input.spec.hook,
      cta: input.spec.cta,
      scenes: input.spec.scenes.map((s) => ({
        eyebrow: s.eyebrow,
        headline: s.headline,
        subhead: s.subhead,
      })),
    },
    brand: v,
    archetypes: input.archetypes,
    transitions: input.transitions,
  };
  const lang = (input.language.split("-")[0] ?? "tr").replace(/[^a-z]/gi, "") || "tr";
  const html = `<!doctype html>
<html lang="${lang}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=${REEL_W}, height=${REEL_H}">
<link rel="stylesheet" href="/brand/brand.css">
<style>
*, *::before, *::after { box-sizing: border-box; }
html, body { margin: 0; padding: 0; width: ${REEL_W}px; height: ${REEL_H}px; overflow: hidden; background: ${v.background}; color: ${v.text}; font-family: ${v.body}, sans-serif; -webkit-font-smoothing: antialiased; text-rendering: geometricPrecision; }
#root { position: relative; width: ${REEL_W}px; height: ${REEL_H}px; overflow: hidden; }
#stage { position: absolute; inset: 0; overflow: hidden; }
#stage .scene { position: absolute; inset: 0; overflow: hidden; }
#stage img { display: block; }
</style>
<style>
${input.composition.css}
</style>
<style>
*, *::before, *::after { animation: none !important; transition: none !important; }
[data-empty] { display: none !important; }
${captionCss(v)}
</style>
</head>
<body>
<div id="root"><div id="stage">${input.composition.markup}</div><div id="__captions" aria-hidden="true"></div></div>
<script nonce="${nonce}">window.__REEL_DATA__ = ${scriptJson(data)};</script>
<script nonce="${nonce}">${input.gsap}</script>
<script nonce="${nonce}">${REEL_RUNTIME_JS}</script>
<script nonce="${nonce}">
window.__reelTimeline = function (tl, gsap, R, fetch, XMLHttpRequest, WebSocket, EventSource, setTimeout, setInterval, requestAnimationFrame, localStorage, sessionStorage, indexedDB, importScripts, Worker, SharedWorker, navigator, location, globalThis, self, top, parent, frames, opener) {
"use strict";
${input.composition.timeline}
};
</script>
</body>
</html>`;
  return { html, csp: compositionCsp(nonce) };
}
