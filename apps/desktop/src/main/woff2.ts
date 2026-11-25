// WOFF2 → sfnt for the pages (the post editor, the hidden canvas runner). Google's decoder in
// woff2-encoder's WebAssembly build: its Embind glue makes functions from strings (`new Function`),
// which the pages' Content-Security-Policy refuses ('unsafe-eval' is not allowed there), so a brand's
// WOFF2 font could not be read on the canvas and Wecra drew the text with a fallback face. Node has no
// such rule: the main process decodes and hands back the sfnt bytes.

let decoder: Promise<(bytes: Uint8Array) => Promise<Uint8Array>> | null = null;

/** The decoded font (an sfnt: TrueType or OpenType outlines). Throws when it is not WOFF2. */
export async function woff2ToSfnt(bytes: Uint8Array): Promise<Uint8Array> {
  const magic = String.fromCharCode(...bytes.subarray(0, 4));
  if (magic !== "wOF2") throw new Error("WOFF2 değil.");
  decoder ??= import("woff2-encoder/decompress").then(
    (m) => m.default,
    (e: unknown) => {
      decoder = null;
      throw e;
    },
  );
  const out = await (await decoder)(bytes);
  const tag = String.fromCharCode(...out.subarray(0, 4));
  const sfnt = tag === "\0\x01\0\0" || tag === "OTTO" || tag === "true";
  if (!sfnt) throw new Error("WOFF2 açılamadı.");
  return out;
}
