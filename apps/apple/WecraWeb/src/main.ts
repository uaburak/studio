// The iPhone's Wecra page (WecraWebHost.swift loads it from the app bundle): Wecra's engine and
// editor as the Mac's post editor and canvas runner run them — the same Studio code, imported
// from apps/desktop — with the phone's own bridges (fonts.ts, native.ts).
//
// Order matters: Wecra's embedding (embed.ts sets `globalThis.__wecraEmbed` when it is
// evaluated) and the phone's font bridges are in place before any of Wecra's modules runs.
import "@renderer/features/post-editor/wecra/embed.ts";
import { setGfxScope } from "@renderer/features/post-editor/wecra/embed.ts";
import { installPhoneFonts } from "./fonts.ts";
import { emit, handle, installHost } from "./native.ts";

setGfxScope("canvas-runner");
installPhoneFonts();
installHost();

handle("probe", async () => (await import("./render.ts")).probe());
handle("renderVersion", async (p) => (await import("./render.ts")).renderVersion(p));
handle("renderBundle", async (p) => (await import("./render.ts")).renderBundle(p));
handle("buildFixture", async (p) => (await import("./render.ts")).buildFixture(p));
handle("fontFaces", async () => {
  const { fonts } = await import("@/engine/fonts");
  return {
    faces: (await fonts.list()).map((f) => `${f.source}:${f.family}/${f.style}`),
    missing: fonts.missing(),
  };
});

// The canvas editor (editor.tsx) and the canvas jobs (jobs.ts), loaded on their first call.
const EDITOR_CALLS = [
  "editor.open",
  "editor.close",
  "editor.state",
  "editor.undo",
  "editor.redo",
  "editor.layers",
  "editor.selection",
  "editor.select",
  "editor.command",
  "editor.setText",
  "editor.style",
  "editor.placeImage",
  "editor.kit",
  "editor.safeAreas",
  "editor.inspect",
  "editor.save",
  "editor.flushDraft",
  "editor.setReadOnly",
  "editor.resolveIncoming",
  "editor.openDraft",
  "editor.deleteDraft",
  "editor.discardDraft",
  "editor.dismissDraftNotice",
  "editor.exportSlides",
  "editor.measureFrames",
  "editor.simulateTouch",
  "editor.position",
];
for (const name of EDITOR_CALLS) {
  handle(name, async (p) => {
    const { editorHandlers } = await import("./editor.tsx");
    const fn = editorHandlers[name];
    if (!fn) throw new Error(`Wecra sayfasında “${name}” yok.`);
    return fn(p);
  });
}
handle("editor.info", async () => (await import("./editor.tsx")).editorInfo());
handle("job.run", async (p) => (await import("./jobs.ts")).runJob(p));
handle("job.cancel", async (p) => (await import("./jobs.ts")).cancelJob(p));

emit("ready", {});
