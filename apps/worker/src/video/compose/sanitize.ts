/**
 * Safety and contract checks for a model-written composition (A5) before it reaches Chromium.
 *
 * - CSS: design-kit's stylesheet sanitiser (no @import, no URLs outside `/brand/` and `/media/`,
 *   no expression()/binding); CSS animations and transitions are neutralised by the page.
 * - Markup: design-kit's slide sanitiser (no scripts, handlers, frames, forms, media elements or
 *   foreign URLs); `<style>` / `<link>` inside the markup are dropped.
 * - Timeline: a function body that only builds the GSAP timeline. Network, timers, clocks,
 *   storage, workers, eval and callbacks are refused by name (comments ignored), the syntax is
 *   compiled (never run) in Node. The page's CSP (no `unsafe-eval`, nonce scripts only, no
 *   connections) and the request interception are the fences behind this list.
 */
import vm from "node:vm";
import { sanitizeSlideHtml, sanitizeStylesheet } from "@studio/design-kit/sanitize";
import { parse, serialize } from "parse5";

export interface ModelComposition {
  css: string;
  markup: string;
  timeline: string;
}

export interface CompositionFinding {
  severity: "error" | "warning";
  code: string;
  /** English, for the fix pass. */
  message: string;
}

export interface SanitizedComposition extends ModelComposition {
  ok: boolean;
  findings: CompositionFinding[];
}

export const COMPOSITION_LIMITS = { css: 60_000, markup: 120_000, timeline: 60_000 } as const;

const BANNED_JS: { re: RegExp; what: string }[] = [
  { re: /\bfetch\s*\(/, what: "fetch()" },
  { re: /\bXMLHttpRequest\b/, what: "XMLHttpRequest" },
  { re: /\bWebSocket\b/, what: "WebSocket" },
  { re: /\bEventSource\b/, what: "EventSource" },
  { re: /\bsendBeacon\b/, what: "navigator.sendBeacon" },
  { re: /\bimportScripts\b/, what: "importScripts" },
  { re: /\bimport\s*\(/, what: "dynamic import()" },
  { re: /(^|[^.\w$])import\s+[\w{*]/m, what: "import statements" },
  { re: /\beval\s*\(/, what: "eval()" },
  { re: /\bFunction\s*\(/, what: "the Function constructor" },
  { re: /\bset(Timeout|Interval|Immediate)\b/, what: "timers" },
  { re: /\brequest(AnimationFrame|IdleCallback)\b/, what: "requestAnimationFrame" },
  { re: /\bDate\b/, what: "Date (use timeline time)" },
  { re: /\bperformance\b/, what: "performance clocks" },
  { re: /\bMath\.random\b/, what: "Math.random (use R.random(seed))" },
  { re: /\b(localStorage|sessionStorage|indexedDB|caches)\b/, what: "storage" },
  { re: /\bdocument\.(cookie|write|domain)\b/, what: "document.cookie / write" },
  { re: /\blocation\b/, what: "location" },
  { re: /\bwindow\.open\b|\bopener\b/, what: "window.open" },
  { re: /\bpostMessage\b/, what: "postMessage" },
  { re: /\b(Shared)?Worker\b|\bserviceWorker\b/, what: "workers" },
  { re: /\bnavigator\b/, what: "navigator" },
  { re: /\bdefaultView\b|\b(top|parent|frames)\s*\./, what: "other windows" },
  { re: /\.constructor\b|__proto__|\bReflect\b|\bProxy\b/, what: "constructor / prototype tricks" },
  { re: /\bWebAssembly\b|\bWasm\b/, what: "WebAssembly" },
  { re: /\brepeat\s*:\s*-\s*1\b/, what: "repeat: -1 (infinite loops never render)" },
  {
    re: /\b(onUpdate|onComplete|onStart|onRepeat|onReverseComplete|onInterrupt|eventCallback)\b|\btl\s*\.\s*call\s*\(/,
    what: "callbacks (the engine seeks with events off; set states with tl.set instead)",
  },
];

const WARN_JS: { re: RegExp; message: string }[] = [
  {
    re: /\bgsap\.(to|from|fromTo|delayedCall)\s*\(/,
    message:
      "gsap.to/from/fromTo outside `tl` is not on the timeline the engine seeks: use tl.to(…).",
  },
  {
    re: /\byoyo\s*:\s*true/,
    message: "yoyo loops read as breathing/floating motion (a banned default).",
  },
  {
    re: /\b(left|top|width|height)\s*:\s*["'\d]/,
    message:
      "animate transforms (x, y, scale, clip-path), not left/top/width/height, unless it is a morph.",
  },
];

/** Code without comments (for the name checks only; the original runs). */
function stripComments(code: string): string {
  return code.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/(^|[^:\\])\/\/[^\n]*/g, "$1");
}

function checkTimeline(code: string): CompositionFinding[] {
  const findings: CompositionFinding[] = [];
  const scan = stripComments(code);
  for (const b of BANNED_JS) {
    if (b.re.test(scan)) {
      findings.push({
        severity: "error",
        code: "timeline_forbidden",
        message: `The timeline uses ${b.what}, which compositions may not use.`,
      });
    }
  }
  for (const w of WARN_JS) {
    if (w.re.test(scan))
      findings.push({ severity: "warning", code: "timeline_style", message: w.message });
  }
  if (!/\btl\s*\.\s*(to|from|fromTo|set|add)\s*\(/.test(scan)) {
    findings.push({
      severity: "error",
      code: "timeline_empty",
      message: "The timeline adds nothing to `tl` (tl.to / tl.from / tl.fromTo / tl.set).",
    });
  }
  if (!/\bR\s*\.\s*(scene|cta)\b|\bR\s*\.\s*scenes\b/.test(scan)) {
    findings.push({
      severity: "warning",
      code: "timeline_literal_times",
      message:
        "Scene times must come from R.scene(i).start / .end / .dur and R.cta, so edited durations re-flow; literal seconds do not.",
    });
  }
  try {
    new vm.Script(`(function (tl, gsap, R) {\n${code}\n})`, { filename: "timeline.js" });
  } catch (error) {
    findings.push({
      severity: "error",
      code: "timeline_syntax",
      message: `The timeline does not compile: ${(error as Error).message.slice(0, 200)}`,
    });
  }
  return findings;
}

interface P5El {
  nodeName: string;
  tagName?: string;
  attrs?: { name: string; value: string }[];
  childNodes?: P5El[];
}

function findElement(node: P5El, tag: string): P5El | null {
  if (node.tagName === tag) return node;
  for (const child of node.childNodes ?? []) {
    const hit = findElement(child, tag);
    if (hit) return hit;
  }
  return null;
}

const DROP_IN_BODY = new Set(["style", "link", "meta", "title", "base"]);

function dropElements(node: P5El): number {
  let removed = 0;
  if (!node.childNodes) return 0;
  const kept: P5El[] = [];
  for (const child of node.childNodes) {
    if (child.tagName && DROP_IN_BODY.has(child.tagName)) {
      removed++;
      continue;
    }
    removed += dropElements(child);
    kept.push(child);
  }
  node.childNodes = kept;
  return removed;
}

function collect(node: P5El, fn: (el: P5El) => void): void {
  if (node.tagName) fn(node);
  for (const child of node.childNodes ?? []) collect(child, fn);
}

const attr = (el: P5El, name: string) => el.attrs?.find((a) => a.name === name)?.value;

function sanitizeMarkup(markup: string): { markup: string; findings: CompositionFinding[] } {
  const findings: CompositionFinding[] = [];
  const doc = `<!doctype html><html><head><meta charset="utf-8"></head><body>${markup}</body></html>`;
  const res = sanitizeSlideHtml(doc);
  for (const f of res.findings.slice(0, 12)) {
    findings.push({
      severity: "warning",
      code: "markup_removed",
      message: `Removed from the markup: <${f.tag}>${f.attribute ? ` ${f.attribute}` : ""} (${f.detail.slice(0, 120)}).`,
    });
  }
  const tree = parse(res.html) as unknown as P5El;
  const body = findElement(tree, "body");
  if (!body) return { markup: "", findings };
  const dropped = dropElements(body);
  if (dropped > 0) {
    findings.push({
      severity: "warning",
      code: "markup_removed",
      message: `${dropped} <style>/<link>/<meta> element(s) inside the markup were removed: put styles in "css".`,
    });
  }
  const scenes = new Set<string>();
  collect(body, (el) => {
    const key = attr(el, "data-scene");
    if (key !== undefined && /(^|\s)scene(\s|$)/.test(attr(el, "class") ?? "")) scenes.add(key);
  });
  if (!scenes.has("0")) {
    findings.push({
      severity: "error",
      code: "markup_no_scene",
      message:
        'The markup has no <section class="scene" data-scene="0"> (every scene is one section).',
    });
  }
  return { markup: serialize(body as never), findings };
}

/** Sanitise and check a model composition; `ok` is false when it must not be rendered. */
export function sanitizeComposition(input: ModelComposition): SanitizedComposition {
  const findings: CompositionFinding[] = [];
  for (const key of ["css", "markup", "timeline"] as const) {
    if (input[key].length > COMPOSITION_LIMITS[key]) {
      findings.push({
        severity: "error",
        code: "too_large",
        message: `"${key}" is ${input[key].length} characters; the limit is ${COMPOSITION_LIMITS[key]}.`,
      });
    }
  }
  if (findings.length) return { css: "", markup: "", timeline: "", ok: false, findings };

  const sheet = sanitizeStylesheet(input.css.replace(/<\/?\s*style/gi, ""));
  for (const f of sheet.findings.slice(0, 10)) {
    findings.push({
      severity: "warning",
      code: "css_removed",
      message: `CSS removed: ${f.detail}.`,
    });
  }
  if (/\b(animation|transition)\s*:/.test(sheet.css)) {
    findings.push({
      severity: "warning",
      code: "css_animation",
      message:
        "CSS animations/transitions do not render (the engine seeks the GSAP timeline): move them to tl.",
    });
  }
  if (/backdrop-filter/.test(sheet.css)) {
    findings.push({
      severity: "warning",
      code: "banned_glass",
      message: "backdrop-filter glass panels are a banned default.",
    });
  }
  const markup = sanitizeMarkup(input.markup);
  findings.push(...markup.findings);
  // A script element can only end at "</script": keep the function inside its element.
  const timeline = input.timeline.replace(/<\/(script)/gi, "<\\/$1").replace(/<!--/g, "<\\!--");
  findings.push(...checkTimeline(timeline));
  return {
    css: sheet.css,
    markup: markup.markup,
    timeline,
    ok: !findings.some((f) => f.severity === "error"),
    findings,
  };
}
