/**
 * In-page runtime of a composed reel (A5), inlined after GSAP. It owns everything the model
 * must not get wrong: text bindings from the reel data, scene visibility windows, the caption
 * layer, a seeded `Math.random`, and the host API the capture drives:
 *
 *   window.__build()   → runs the model's timeline function once (after fonts), pads the
 *                        timeline to the reel's length, returns { ok, error, … }
 *   window.__seek(t)   → renders time t (seconds), deterministic
 *   window.__probe(t)  → seeks and reports text / image boxes, effective opacity, font size,
 *                        captions and a style signature (automated checks)
 *   window.__stats()   → tween statistics (eases, fade + slide-up share, stray tweens)
 *
 * `R` (third argument of the model's function) is the documented helper API (author.ts).
 * Plain ES2019 in a string; never interpolated.
 */
export const REEL_RUNTIME_JS = String.raw`(function () {
  "use strict";
  var D = window.__REEL_DATA__;
  var stage = document.getElementById("stage");
  var capRoot = document.getElementById("__captions");
  var W = D.width, H = D.height;
  function clamp(v, a, b) { return Math.max(a, Math.min(b, v)); }
  function mulberry32(seed) {
    var a = seed >>> 0;
    return function () {
      a = (a + 0x6D2B79F5) >>> 0;
      var t = a;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }
  var rand = mulberry32(D.seed || 1);
  Math.random = function () { return rand(); };

  // --- text bindings ------------------------------------------------------------------
  function bindValue(key) {
    if (key === "hook") return D.text.hook;
    if (key === "cta") return D.text.cta;
    if (key === "brand.name") return D.brand.name;
    var m = /^scene\.(\d+)\.(headline|subhead|eyebrow)$/.exec(key);
    if (m) { var s = D.text.scenes[Number(m[1])]; return s ? (s[m[2]] || "") : ""; }
    return null;
  }
  function applyBindings() {
    var els = stage.querySelectorAll("[data-bind]");
    for (var i = 0; i < els.length; i++) {
      var el = els[i];
      var v = bindValue(el.getAttribute("data-bind"));
      if (v === null) continue;
      el.textContent = v;
      if (!String(v).trim()) el.setAttribute("data-empty", ""); else el.removeAttribute("data-empty");
    }
  }

  // --- helpers (R) ----------------------------------------------------------------------
  function $(sel) { return typeof sel === "string" ? stage.querySelector(sel) : sel; }
  function $$(sel) { return typeof sel === "string" ? Array.prototype.slice.call(stage.querySelectorAll(sel)) : (sel ? [sel] : []); }
  function split(target, mode) {
    var el = $(target);
    if (!el) return [];
    if (el.getAttribute("data-split") === mode) {
      return Array.prototype.slice.call(el.querySelectorAll(mode === "chars" ? ".c" : ".w"));
    }
    var text = el.textContent || "";
    var parts = text.split(/(\s+)/);
    el.textContent = "";
    el.setAttribute("data-split", mode);
    var out = [];
    for (var i = 0; i < parts.length; i++) {
      var p = parts[i];
      if (!p) continue;
      if (/^\s+$/.test(p)) { el.appendChild(document.createTextNode(" ")); continue; }
      var w = document.createElement("span");
      w.className = "w";
      w.style.display = "inline-block";
      if (mode === "chars") {
        var chars = Array.from(p);
        for (var j = 0; j < chars.length; j++) {
          var c = document.createElement("span");
          c.className = "c";
          c.style.display = "inline-block";
          c.textContent = chars[j];
          w.appendChild(c);
          out.push(c);
        }
      } else {
        w.textContent = p;
        out.push(w);
      }
      el.appendChild(w);
    }
    return out;
  }
  var fitIssues = [];
  function fit(target, opts) {
    var el = $(target);
    if (!el) return 0;
    opts = opts || {};
    var max = opts.max || parseFloat(getComputedStyle(el).fontSize) || 96;
    var min = Math.max(D.textFloor, opts.min || D.textFloor);
    var maxWidth = opts.maxWidth || D.safe.x1 - D.safe.x0;
    var maxLines = opts.maxLines || 3;
    var step = opts.step || 2;
    var size = max;
    function lines() {
      var lh = parseFloat(getComputedStyle(el).lineHeight);
      if (!(lh > 0)) lh = size * 1.2;
      return Math.round(el.scrollHeight / lh);
    }
    el.style.fontSize = size + "px";
    while (size > min && (el.scrollWidth > maxWidth + 1 || lines() > maxLines)) {
      size -= step;
      el.style.fontSize = size + "px";
    }
    if (el.scrollWidth > maxWidth + 1 || lines() > maxLines) {
      fitIssues.push({ bind: el.getAttribute("data-bind") || "", text: (el.textContent || "").slice(0, 80), size: size });
    }
    el.setAttribute("data-fit", String(size));
    return size;
  }
  function spring(damping) {
    var z = clamp(typeof damping === "number" ? damping : 0.8, 0.05, 1);
    var w = 6.9 / z;
    if (z >= 0.999) return function (p) { if (p >= 1) return 1; return 1 - Math.exp(-w * p) * (1 + w * p); };
    var wd = w * Math.sqrt(1 - z * z);
    return function (p) {
      if (p <= 0) return 0;
      if (p >= 1) return 1;
      return 1 - Math.exp(-z * w * p) * (Math.cos(wd * p) + (z * w / wd) * Math.sin(wd * p));
    };
  }
  function hold(words) {
    var n = typeof words === "number" ? words : String(words || "").trim().split(/\s+/).filter(Boolean).length;
    if (n === 0) return 0;
    return n <= 2 ? 0.4 : 0.5 + 0.3 * n;
  }
  function fallbackWindow() { return { start: 0, end: D.timing.duration, dur: D.timing.duration, index: -1 }; }
  var warnings = [];
  function scene(i) {
    if (i === "cta") return D.timing.cta || { start: D.timing.duration, end: D.timing.duration, dur: 0, index: -1 };
    var s = D.timing.scenes[Number(i)];
    if (!s) { warnings.push("R.scene(" + i + ") does not exist"); return fallbackWindow(); }
    return s;
  }
  function beatNear(t, maxDist) {
    var m = typeof maxDist === "number" ? maxDist : 0.25;
    var best = t, bd = m;
    for (var i = 0; i < D.timing.beats.length; i++) {
      var d = Math.abs(D.timing.beats[i] - t);
      if (d <= bd) { best = D.timing.beats[i]; bd = d; }
    }
    return best;
  }
  var R = {
    width: W, height: H, fps: D.fps,
    duration: D.timing.duration,
    scenes: D.timing.scenes,
    cta: D.timing.cta,
    beats: D.timing.beats,
    bpm: D.timing.bpm,
    safe: D.safe,
    captions: D.captionBand,
    text: D.text,
    brand: D.brand,
    archetypes: D.archetypes,
    transitions: D.transitions,
    ease: { enter: "expo.out", enterSoft: "power4.out", move: "power2.inOut", exit: "power3.in" },
    scene: scene,
    beatNear: beatNear,
    words: function (t) { return split(t, "words"); },
    chars: function (t) { return split(t, "chars"); },
    fit: fit,
    spring: spring,
    hold: hold,
    random: function (seed) { return mulberry32(seed || 1); },
    $: $, $$: $$
  };
  window.__reel = R;

  // --- scenes: visibility windows (the engine owns them) ---------------------------------
  var sceneEls = [];
  function collectScenes() {
    var els = stage.querySelectorAll(".scene[data-scene]");
    for (var i = 0; i < els.length; i++) {
      var el = els[i];
      var key = el.getAttribute("data-scene");
      var w = key === "cta" ? D.timing.cta : D.timing.scenes[Number(key)];
      if (!w) continue;
      var pre = parseFloat(el.getAttribute("data-pre"));
      var post = parseFloat(el.getAttribute("data-post"));
      var first = key !== "cta" && Number(key) === 0;
      sceneEls.push({
        el: el,
        from: first ? 0 : w.start - (pre >= 0 ? pre : 0.5),
        to: w.end + (post >= 0 ? post : 0.5),
      });
      if (getComputedStyle(el).zIndex === "auto") el.style.zIndex = String(key === "cta" ? 50 : Number(key) + 1);
    }
  }
  function showScenes(t) {
    for (var i = 0; i < sceneEls.length; i++) {
      var s = sceneEls[i];
      var on = t >= s.from && t < s.to + 1e-6;
      var v = on ? "" : "hidden";
      if (s.el.style.visibility !== v) s.el.style.visibility = v;
    }
  }

  // --- captions ---------------------------------------------------------------------------
  var capGroups = [];
  function buildCaptions() {
    if (!capRoot) return;
    capRoot.className = "__cap-" + D.captionStyle;
    for (var i = 0; i < D.timing.captions.length; i++) {
      var g = D.timing.captions[i];
      var el = document.createElement("div");
      el.className = "__cg";
      el.style.visibility = "hidden";
      var line = document.createElement("div");
      line.className = "__cl";
      var spans = [];
      for (var j = 0; j < g.words.length; j++) {
        if (j > 0) line.appendChild(document.createTextNode(" "));
        var s = document.createElement("span");
        s.className = "__cw";
        s.textContent = g.words[j].text;
        line.appendChild(s);
        spans.push(s);
      }
      el.appendChild(line);
      capRoot.appendChild(el);
      // Measured fit: one line at the base size, smaller until it fits, then two lines.
      var size = D.caption.base;
      line.style.whiteSpace = "nowrap";
      line.style.fontSize = size + "px";
      var width = line.getBoundingClientRect().width;
      if (width > D.caption.maxWidth) size = Math.max(D.caption.min, Math.floor(size * D.caption.maxWidth / width));
      line.style.fontSize = size + "px";
      var overflow = false;
      if (line.getBoundingClientRect().width > D.caption.maxWidth + 1) {
        line.style.whiteSpace = "normal";
        var lh = parseFloat(getComputedStyle(line).lineHeight) || size * 1.2;
        overflow = line.getBoundingClientRect().height > lh * 2 + 2;
      }
      capGroups.push({ el: el, line: line, spans: spans, g: g, size: size, overflow: overflow });
    }
  }
  function showCaptions(t) {
    for (var i = 0; i < capGroups.length; i++) {
      var c = capGroups[i];
      var on = t >= c.g.start && t < c.g.end;
      if (!on) { if (c.el.style.visibility !== "hidden") { c.el.style.visibility = "hidden"; c.el.style.opacity = "0"; } continue; }
      var k = clamp((t - c.g.start) / 0.12, 0, 1);
      var out = clamp((c.g.end - t) / 0.12, 0, 1);
      var e = 1 - Math.pow(1 - k, 3);
      c.el.style.visibility = "";
      c.el.style.opacity = String(Math.min(e, out));
      c.el.style.transform = "scale(" + (0.94 + 0.06 * e).toFixed(4) + ")";
      var active = -1;
      for (var j = 0; j < c.g.words.length; j++) if (t >= c.g.words[j].start) active = j;
      for (var j2 = 0; j2 < c.spans.length; j2++) {
        var cls = j2 === active ? "__cw on" : (j2 < active ? "__cw past" : "__cw");
        if (c.spans[j2].className !== cls) c.spans[j2].className = cls;
      }
    }
  }

  // --- build / seek ------------------------------------------------------------------------
  var tl = null;
  var built = null;
  function seek(t) {
    var x = clamp(Number(t) || 0, 0, D.timing.duration);
    if (tl) tl.seek(x, true);
    showScenes(x);
    showCaptions(x);
  }
  window.__build = function () {
    if (built) return built;
    var error = null;
    applyBindings();
    collectScenes();
    gsap.config({ nullTargetWarn: false, autoSleep: 60 });
    gsap.ticker.lagSmoothing(0);
    tl = gsap.timeline({ paused: true, defaults: { ease: "power3.out", duration: 0.5 } });
    try {
      if (typeof window.__reelTimeline !== "function") throw new Error("timeline function missing (syntax error?)");
      window.__reelTimeline(tl, gsap, R);
    } catch (e) {
      error = String((e && e.message) || e).slice(0, 400);
    }
    var stray = 0;
    try {
      var kids = gsap.globalTimeline.getChildren(false, true, true);
      for (var i = 0; i < kids.length; i++) if (kids[i] !== tl) { stray++; kids[i].pause(); }
    } catch (e2) { /* old gsap */ }
    gsap.ticker.sleep();
    var natural = tl.duration();
    tl.set({}, {}, D.timing.duration);
    buildCaptions();
    seek(0);
    var count = stage.getElementsByTagName("*").length;
    built = {
      ok: !error,
      error: error,
      timelineSec: natural,
      elements: count,
      stray: stray,
      warnings: warnings.slice(0, 20),
      fitIssues: fitIssues.slice(0, 20),
      captionOverflow: capGroups.filter(function (c) { return c.overflow; }).map(function (c) { return { start: c.g.start, text: c.g.words.map(function (w) { return w.text; }).join(" "), size: c.size }; }),
      captionSizes: capGroups.map(function (c) { return c.size; })
    };
    return built;
  };
  window.__seek = seek;

  // --- probes (automated checks) ------------------------------------------------------------
  function effOpacity(el) {
    // Computed visibility inherits, so the element's own value covers hidden scenes.
    if (getComputedStyle(el).visibility === "hidden") return { op: 0, blur: 0 };
    var op = 1;
    var blur = 0;
    var node = el;
    while (node && node.nodeType === 1) {
      var cs = getComputedStyle(node);
      if (cs.display === "none") return { op: 0, blur: 0 };
      op *= parseFloat(cs.opacity);
      var f = /blur\(([\d.]+)px\)/.exec(cs.filter || "");
      if (f) blur = Math.max(blur, parseFloat(f[1]));
      if (node === stage || node === capRoot) break;
      node = node.parentElement;
    }
    return { op: op, blur: blur };
  }
  var blocks = null;
  function textBlocks() {
    if (blocks) return blocks;
    blocks = [];
    var all = stage.querySelectorAll("*");
    for (var i = 0; i < all.length; i++) {
      var el = all[i];
      if (el.closest("svg") || el.closest("[data-decor]")) continue;
      if (el.classList.contains("w") || el.classList.contains("c")) continue;
      var bound = el.hasAttribute("data-bind");
      var direct = false;
      for (var k = 0; k < el.childNodes.length; k++) {
        var n = el.childNodes[k];
        if (n.nodeType === 3 && n.textContent.trim()) { direct = true; break; }
      }
      if (!bound && !direct && !el.hasAttribute("data-split")) continue;
      var owner = el.parentElement && el.parentElement.closest("[data-bind],[data-split]");
      if (!bound && owner && stage.contains(owner)) continue;
      var text = (el.textContent || "").trim();
      if (!text) continue;
      var units = Array.prototype.slice.call(el.querySelectorAll(".w"));
      blocks.push({ id: blocks.length, el: el, bind: el.getAttribute("data-bind") || "", text: text.slice(0, 120), words: text.split(/\s+/).length, units: units.length ? units : [el] });
    }
    return blocks;
  }
  function box(el) { var r = el.getBoundingClientRect(); return { x: r.left, y: r.top, w: r.width, h: r.height }; }
  function inFrame(b) { return b.w > 0 && b.h > 0 && b.x < W && b.y < H && b.x + b.w > 0 && b.y + b.h > 0; }
  function signature() {
    var parts = [];
    var all = stage.querySelectorAll("[style]");
    for (var i = 0; i < all.length; i++) parts.push(all[i].getAttribute("style"));
    return parts.join("|");
  }
  window.__probe = function (t) {
    seek(t);
    var bl = textBlocks();
    var texts = [];
    for (var i = 0; i < bl.length; i++) {
      var b = bl[i];
      if (b.el.hasAttribute("data-empty")) continue;
      var bx = box(b.el);
      var eo = effOpacity(b.el);
      if (eo.op <= 0.02 || !inFrame(bx)) continue;
      var readable = 0, fontPx = 0;
      for (var u = 0; u < b.units.length; u++) {
        var unit = b.units[u];
        var ue = unit === b.el ? eo : effOpacity(unit);
        var ub = box(unit);
        if (ue.op >= 0.6 && ue.blur <= 3 && inFrame(ub)) readable++;
        var cs = getComputedStyle(unit);
        var scale = unit.offsetHeight > 0 ? ub.h / unit.offsetHeight : 1;
        fontPx = Math.max(fontPx, parseFloat(cs.fontSize) * scale);
      }
      texts.push({ id: b.id, bind: b.bind, text: b.text, words: b.words, x: bx.x, y: bx.y, w: bx.w, h: bx.h, op: eo.op, readFrac: readable / b.units.length, fontPx: fontPx });
    }
    var caps = [];
    for (var c = 0; c < capGroups.length; c++) {
      var cg = capGroups[c];
      if (cg.el.style.visibility === "hidden") continue;
      var cb = box(cg.line);
      caps.push({ text: cg.g.words.map(function (w) { return w.text; }).join(" "), x: cb.x, y: cb.y, w: cb.w, h: cb.h, size: cg.size, overflow: cg.overflow });
    }
    var images = [];
    var imgs = stage.querySelectorAll("img, svg, [data-visual]");
    for (var m = 0; m < imgs.length; m++) {
      var im = imgs[m];
      if (im.parentElement && im.parentElement.closest("svg")) continue;
      var ib = box(im);
      var io = effOpacity(im);
      if (io.op > 0.05 && inFrame(ib) && ib.w * ib.h > 4000) images.push({ x: ib.x, y: ib.y, w: ib.w, h: ib.h, op: io.op });
    }
    return { t: t, texts: texts, captions: caps, images: images, sig: signature() };
  };
  window.__stats = function () {
    var out = { tweens: 0, eases: {}, fadeSlideUp: 0, entrances: 0, maxDur: 0 };
    if (!tl) return out;
    var kids = tl.getChildren(true, true, false);
    for (var i = 0; i < kids.length; i++) {
      var tw = kids[i];
      var v = tw.vars || {};
      out.tweens++;
      var ease = typeof v.ease === "string" ? v.ease : (v.ease ? "custom" : "default");
      out.eases[ease] = (out.eases[ease] || 0) + 1;
      out.maxDur = Math.max(out.maxDur, tw.duration());
      var from = v.runBackwards ? v : (v.startAt || null);
      if (from && ("opacity" in from || "autoAlpha" in from)) {
        out.entrances++;
        var y = from.y !== undefined ? parseFloat(from.y) : (from.yPercent !== undefined ? parseFloat(from.yPercent) : 0);
        if (y > 0 && !("scale" in from) && !("clipPath" in from) && !("filter" in from) && !("x" in from)) out.fadeSlideUp++;
      }
    }
    return out;
  };
})();`;
