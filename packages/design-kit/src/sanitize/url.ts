import { VIRTUAL_PREFIXES, type VirtualPrefix } from "../contract/constants.ts";

/**
 * Asset URL policy. A design may only reference root-relative paths on the virtual
 * origins the renderer serves (`/brand/…`, `/media/…`). No scheme, no host, no query,
 * no fragment, no `..`, no backslashes, no whitespace, no `data:`.
 */
const SAFE_PATH = /^\/[A-Za-z0-9._~\-/%+@=,]*$/;

export function isVirtualAssetUrl(
  url: string,
  prefixes: readonly string[] = VIRTUAL_PREFIXES,
): boolean {
  if (typeof url !== "string" || url.length === 0 || url.length > 1024) return false;
  if (!SAFE_PATH.test(url)) return false;
  if (url.startsWith("//")) return false;
  if (!prefixes.some((p) => url.startsWith(p))) return false;
  let decoded: string;
  try {
    decoded = decodeURIComponent(url);
  } catch {
    return false;
  }
  // A decoded space is fine (file names); control characters, backslashes, ? and # are not.
  // biome-ignore lint/suspicious/noControlCharactersInRegex: rejecting control characters is the point
  if (/[\\\u0000-\u001f\u007f?#]/.test(decoded)) return false;
  const segments = decoded.split("/");
  if (segments.some((s) => s === ".." || s === ".")) return false;
  if (decoded.includes("//")) return false;
  return true;
}

/** Most bytes of one `data:` image in design CSS (a texture, not a photo). */
export const MAX_DATA_IMAGE_URL_LENGTH = 64 * 1024;

const DATA_IMAGE =
  /^data:image\/(png|jpeg|webp|gif|avif|svg\+xml)((?:;[a-z0-9-]+=[a-z0-9.-]+)*)(;base64)?,([\s\S]*)$/i;
/** Namespace names an SVG declares; they are identifiers, never fetched. */
const SVG_NAMESPACES = /https?:\/\/www\.w3\.org\/(?:2000\/svg|1999\/xlink|XML\/1998\/namespace)/gi;

/**
 * A `data:` image a design's CSS may use for textures (grain, halftone, patterns): a small raster
 * (base64) or an SVG made only of geometry and filters — no script, no event handler, no link,
 * no embedded image or document, no external reference (only `#id` URLs). An image loaded from
 * CSS can never run script or fetch anything; this keeps even its source inert.
 */
export function isSafeDataImageUrl(url: string): boolean {
  if (typeof url !== "string" || url.length > MAX_DATA_IMAGE_URL_LENGTH) return false;
  const m = DATA_IMAGE.exec(url.trim());
  if (!m) return false;
  const [, type, , base64, body = ""] = m;
  if ((type ?? "").toLowerCase() !== "svg+xml") {
    return Boolean(base64) && /^[A-Za-z0-9+/=\s]*$/.test(body);
  }
  let svg: string;
  try {
    svg = base64
      ? new TextDecoder().decode(
          Uint8Array.from(atob(body.replace(/\s+/g, "")), (c) => c.charCodeAt(0)),
        )
      : decodeURIComponent(body);
  } catch {
    return false;
  }
  const text = svg.replace(SVG_NAMESPACES, "").toLowerCase();
  if (
    /<\s*(script|foreignobject|iframe|image|use|feimage|a|style|object|embed|animate|set|handler|listener)\b/.test(
      text,
    ) ||
    /<!\s*(entity|doctype)/.test(text) ||
    /\bon[a-z]+\s*=/.test(text) ||
    /(?:java|vb)script:|href|@import|:\/\/|\/\//.test(text)
  )
    return false;
  // url() inside the SVG may only point at its own ids.
  for (const ref of text.matchAll(/url\(\s*(['"]?)([^)'"]*)\1\s*\)/g))
    if (!(ref[2] ?? "").trim().startsWith("#")) return false;
  return true;
}

/** `#id` references (SVG paint servers, clip paths, filters) never hit the network. */
export function isFragmentUrl(url: string): boolean {
  return /^#[A-Za-z_][A-Za-z0-9_.:-]*$/.test(url.trim());
}

export function virtualPrefixOf(url: string): VirtualPrefix | null {
  return VIRTUAL_PREFIXES.find((p) => url.startsWith(p)) ?? null;
}
