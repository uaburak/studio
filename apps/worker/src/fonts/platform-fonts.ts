/**
 * Which font files Chromium really drew a node's text with (DevTools `CSS.getPlatformFontsForNode`):
 * the only way to tell a brand font from a fallback that happens to look similar. Used by the
 * cloud worker's self-test and the Turkish-glyph tests.
 */
import type { Page } from "playwright-core";

export interface PlatformFont {
  /** The family of the font file that drew the glyphs (`Montserrat`, `DejaVu Sans`). */
  familyName: string;
  postScriptName?: string;
  /** Loaded with @font-face (a brand file) rather than installed. */
  isCustomFont: boolean;
  glyphCount: number;
}

/** The fonts that drew the text of the first element matching `selector`. */
export async function platformFontsOf(page: Page, selector: string): Promise<PlatformFont[]> {
  const cdp = await page.context().newCDPSession(page);
  try {
    await cdp.send("DOM.enable");
    await cdp.send("CSS.enable");
    const { root } = await cdp.send("DOM.getDocument", { depth: -1 });
    const { nodeId } = await cdp.send("DOM.querySelector", { nodeId: root.nodeId, selector });
    if (!nodeId) throw new Error(`no element for ${selector}`);
    const { fonts } = await cdp.send("CSS.getPlatformFontsForNode", { nodeId });
    return fonts.map((f) => ({
      familyName: f.familyName,
      ...(f.postScriptName ? { postScriptName: f.postScriptName } : {}),
      isCustomFont: f.isCustomFont,
      glyphCount: f.glyphCount,
    }));
  } finally {
    await cdp.detach().catch(() => undefined);
  }
}

/**
 * Whether a font file belongs to `family`. The reported name is the file's own: a static file
 * says `Montserrat ExtraBold`, a variable one its default instance (`Montserrat Thin`), so the
 * family is a prefix of the name (or of the PostScript name without spaces).
 */
export function isFamily(font: PlatformFont, family: string): boolean {
  const want = family.trim().replace(/\s+/g, " ").toLowerCase();
  const name = font.familyName.trim().replace(/\s+/g, " ").toLowerCase();
  if (name === want || name.startsWith(`${want} `)) return true;
  const ps = (font.postScriptName ?? "").toLowerCase();
  const compact = want.replace(/ /g, "");
  return ps === compact || ps.startsWith(`${compact}-`);
}

/** Every glyph was drawn with `family` (at least one glyph drawn). */
export function drawnWith(fonts: readonly PlatformFont[], family: string): boolean {
  const used = fonts.filter((f) => f.glyphCount > 0);
  return used.length > 0 && used.every((f) => isFamily(f, family));
}

/** Turkish letters every check draws (ç ğ ı İ ö ş ü, both cases where they differ). */
export const TURKISH_SAMPLE = "Çağrı İşığı Öğün Şükür çğıİöşü ÇĞÖŞÜ";
