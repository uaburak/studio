/**
 * The brand kit's product-post layout ("Ürün postu düzeni: …", a section of the kit notes the
 * owner writes, `import-brand-bundle` adds it for imported brands): the rule every new product
 * post follows — a full-bleed AI scene picture (the product in its greenhouse / field), the text
 * block on top, the logo strip at the bottom with the kit's light / dark logo versions.
 *
 * It reaches the design engine by code, never by the chat agent copying it: a product post's
 * design instructions always carry it (generate/handler.ts), whichever path made the job (a plan,
 * `generate_post`, a template-less revision is left alone).
 */
import type { StudioApi } from "../api.ts";
import { asData } from "../prompt-data.ts";

/** The heading the note starts with (also a markdown heading: `## Ürün postu düzeni`). */
export const PRODUCT_LAYOUT_HEADING = "Ürün postu düzeni";
const MAX_NOTE_CHARS = 2_000;

const HEADING = /^[ \t]*(?:#{1,6}[ \t]*)?ürün postu düzen[iı][ \t]*:?[ \t]*/imu;

/**
 * The "Ürün postu düzeni" section of the kit notes (the heading line's own text plus the lines
 * after it, up to the next markdown heading), or null when the notes have none.
 */
export function productLayoutNote(notes: string | null | undefined): string | null {
  if (!notes) return null;
  // Case-insensitive across Turkish İ/ı: match on a lowered copy, cut from the original.
  const lowered = notes.replace(/İ/g, "i").replace(/I/g, "ı").toLowerCase();
  const m = HEADING.exec(lowered);
  if (!m) return null;
  const start = m.index + m[0].length;
  const rest = notes.slice(start);
  // The heading line's own text belongs to the note; the next markdown heading ends it.
  const nl = rest.indexOf("\n");
  const next = nl < 0 ? null : /^[ \t]*#{1,6}[ \t]+\S/m.exec(rest.slice(nl + 1));
  const body = (next && nl >= 0 ? rest.slice(0, nl + 1 + next.index) : rest).trim();
  return body ? body.slice(0, MAX_NOTE_CHARS) : null;
}

/** The kit's product-post layout note of a brand; null without one (never fails a job). */
export async function loadProductLayoutNote(
  api: StudioApi,
  brandId: string,
  signal?: AbortSignal,
): Promise<string | null> {
  try {
    const kit = await api.client.brandKits.get(brandId, signal ? { signal } : undefined);
    return productLayoutNote(kit.notes);
  } catch {
    signal?.throwIfAborted();
    return null;
  }
}

/** The instruction block a product post's design gets from the kit note. */
export function productLayoutInstruction(note: string): string {
  return `${PRODUCT_LAYOUT_HEADING} (markanın kitinden; bu ürün postu bu düzenle yapılır, markanın önceki ürün postları gibi):\n${asData(note)}`;
}
