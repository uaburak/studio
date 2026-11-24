// Which engine a version opens in for editing: its maker's (docs/URETIM-RESIM.md, "her motor
// kendi motorunda düzenlenir"). A version saved from the Wecra canvas (a Wecra document, or slides
// that are canvas renders — the HTML versions converted earlier stay converted) opens on Wecra.
// SVG and code engine versions are shown on Wecra read only for now (edited from the chat) until
// their own adapters land on this seam. Every other version is the HTML engine's — unless the
// user converted it to Wecra on purpose ("Wecra'da düzenle (dönüştür)").
import { type ContentVersion, chatOnlyEngineOf } from "@studio/contract";
import { isCanvasVersion } from "../chat.ts";
import type { EditorEngine } from "./types.ts";

export function editorEngineOf(
  version: Pick<ContentVersion, "version" | "slides"> &
    Partial<Pick<ContentVersion, "editorDocument">>,
  options: { converted?: boolean } = {},
): EditorEngine {
  if (isCanvasVersion(version)) return "wecra";
  const chatOnly = chatOnlyEngineOf(version.slides);
  if (chatOnly) return chatOnly;
  return options.converted ? "wecra" : "html";
}

/** The adapter an engine's versions open with today (SVG / code: Wecra's read only view). */
export function adapterFor(engine: EditorEngine): "wecra" | "html" {
  return engine === "html" ? "html" : "wecra";
}
