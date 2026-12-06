/**
 * Brand context for design generation: tokens -> brand.css (design-kit), facts and
 * their numbers guard, logo/asset lists for the prompt, and an asset resolver that
 * serves `/brand/...` files from the API.
 *
 * Where brand files come from (until the brand-kit task A5 defines it in the contract):
 * the approved profile's `tokens.fileAssets` maps a brand file path (`fonts/x.woff2`,
 * `logos/y.png`) to an asset id of the brand. Facts live in `tokens.facts`
 * (`allowedNumbers`, statements, forbidden claims), the facts.json of the spike.
 *
 * No approved profile (or unusable tokens): a neutral, clearly labelled default with
 * system fonts and no logo; no brand facts at all.
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import type { Brand, BrandKit, BrandProfile, CaptionVoiceTarget } from "@studio/contract";
import {
  type BrandCssManifest,
  type BrandTokens,
  brandFontFamilies,
  generateBrandCss,
  parseBrandTokens,
} from "@studio/design-kit/brand";
import type { DeviceFrame } from "@studio/design-kit/device-frames";
import {
  type AssetResolver,
  combineResolvers,
  contentTypeFor,
  createDeviceFrameResolver,
  createMemoryResolver,
} from "@studio/design-kit/render";
import type { StudioApi } from "../api.ts";
import { deviceFrames } from "../device-frames.ts";
import type { BrandFontProvider } from "../fonts/brand-fonts.ts";
import { attachCaptionVoice, loadPostCaptionVoice } from "./craft/caption-voice.ts";

export type BrandMode = "approved" | "provisional" | "neutral";

export interface BrandLogo {
  name: string;
  path: string;
  width: number | null;
  height: number | null;
  aspect: number | null;
  on: string | null;
}

export interface BrandImageAsset {
  name: string;
  path: string;
  note: string;
}

export interface BrandContext {
  brand: Brand;
  profile: BrandProfile | null;
  mode: BrandMode;
  /** Turkish label for notes and the version note. */
  label: string;
  /** Why the neutral default is used, when it is. */
  fallbackReason?: string;
  tokens: BrandTokens;
  /** Tokens as stored, minus `fileAssets` and `facts` (for the prompt). */
  promptTokens: Record<string, unknown>;
  css: string;
  manifest: BrandCssManifest;
  fontFamilies: string[];
  facts: unknown | null;
  allowedNumbers: string[];
  logos: BrandLogo[];
  images: BrandImageAsset[];
  designRules: string;
  voice: string;
  /** Logo clear space per `/brand/...` path (lint config). */
  logoClearSpaceByPath: Record<string, number>;
  /** Serves `/brand/brand.css` and the mapped brand files. */
  resolver: AssetResolver;
  /**
   * Brand file path (`logos/x.svg`) -> asset id of the files the context serves (the profile's
   * `tokens.fileAssets`, or the kit's logos without a profile); absent: none.
   */
  fileAssets?: Readonly<Record<string, string>>;
  /**
   * Apple's device bezels on this Mac (device frames, plan Faz C; served under
   * `/brand/device-frames/`). Absent or empty: not installed, the prompts leave the frame out.
   */
  deviceFrames?: readonly DeviceFrame[];
  /** `<brand_skills>` for the design prompt (set by the generation handler; "" = none). */
  skillsBlock?: string;
  /**
   * The post's caption voice (I5, craft/caption-voice.ts `attachCaptionVoice`): its
   * `<caption_voice>` block follows the profile's VOICE in `voice`; null / absent: none learned.
   */
  captionVoice?: CaptionVoiceTarget | null;
  /** The profile's VOICE without the caption voice block (set with `captionVoice`). */
  voiceBase?: string;
}

/** Neutral default: system fonts (present on every Mac), quiet colours, no logo. */
export const NEUTRAL_TOKENS = {
  id: "neutral-default",
  name: "Nötr varsayılan",
  status: "neutral-default",
  version: "0",
  color: {
    paper: { value: "#FFFFFF", use: "default background" },
    mist: { value: "#F1F1EE", use: "secondary background, panels, empty slots" },
    ink: { value: "#151515", use: "headlines, primary text" },
    graphite: { value: "#2E2E2E", use: "body text" },
    stone: { value: "#666666", use: "secondary text (>= 28px)" },
    line: { value: "#D9D9D6", use: "hairlines" },
    accent: { value: "#2F5D50", use: "primary accent: rules, bands, large type" },
    "accent-deep": { value: "#22453B", use: "accent text on light, background for white text" },
  },
  font: {
    display: {
      family: "Helvetica Neue",
      system: true,
      files: [],
      fallback: "sans-serif",
      default: { weight: 700, leading: 1.0 },
    },
    text: {
      family: "Helvetica Neue",
      system: true,
      files: [],
      fallback: "sans-serif",
      default: { weight: 400, leading: 1.38 },
    },
  },
  type: {
    "display-l": { font: "display", size: 120, weight: 800, leading: 0.98, tracking: "-0.02em" },
    "display-m": { font: "display", size: 88, weight: 800, leading: 1.0, tracking: "-0.015em" },
    headline: { font: "display", size: 72, weight: 700, leading: 1.04, tracking: "-0.01em" },
    title: { font: "text", size: 52, weight: 700, leading: 1.1 },
    "body-l": { font: "text", size: 36, weight: 400, leading: 1.34 },
    body: { font: "text", size: 30, weight: 400, leading: 1.4 },
    eyebrow: {
      font: "text",
      size: 26,
      weight: 700,
      leading: 1.2,
      tracking: "0.12em",
      transform: "uppercase",
    },
    caption: { font: "text", size: 24, weight: 500, leading: 1.3, tracking: "0.02em" },
  },
  space: {
    unit: 8,
    margin: 72,
    gutter: 24,
    columns: 6,
    scale: [8, 16, 24, 32, 48, 64, 72, 96, 128, 160],
  },
  radius: { sm: 8, md: 16, lg: 32, pill: 999 },
  rule: { width: 56, thickness: 6, color: "accent" },
  logos: {},
  usage: {
    background: "paper",
    text: "ink",
    accent: "accent",
    muted: "stone",
    slotFill: "mist",
    slotInk: "accent-deep",
    textFont: "text",
    displayFont: "display",
  },
} as const;

const NEUTRAL_DESIGN = `NEUTRAL DEFAULT PROFILE (the brand has no approved profile yet).
- Quiet, editorial layouts: white or very light backgrounds, one accent colour used sparingly.
- Typography carries the design: large clear headlines, generous white space, strict left alignment on the 72px margin.
- No logo, no invented brand marks, icons or motifs. Do not imitate any real brand.`;
const NEUTRAL_VOICE = `NEUTRAL DEFAULT VOICE: clear, friendly, professional Turkish. Short sentences. No exaggeration, no claims, no numbers. Hashtags: at most 3 generic ones in the caption.`;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** `tokens.fileAssets`: brand file path -> asset id. */
export function fileAssetMap(tokens: Record<string, unknown>): Record<string, string> {
  const raw = tokens.fileAssets;
  if (!isRecord(raw)) return {};
  const out: Record<string, string> = {};
  for (const [file, id] of Object.entries(raw)) {
    if (
      typeof id === "string" &&
      /^[A-Za-z0-9_][A-Za-z0-9._/-]*$/.test(file) &&
      !file.includes("..")
    ) {
      out[file] = id;
    }
  }
  return out;
}

export function allowedNumbersOf(facts: unknown): string[] {
  if (!isRecord(facts) || !Array.isArray(facts.allowedNumbers)) return [];
  return facts.allowedNumbers
    .filter((n): n is string => typeof n === "string" || typeof n === "number")
    .map(String);
}

function profileMode(tokens: Record<string, unknown>): BrandMode {
  const status = typeof tokens.status === "string" ? tokens.status : "";
  return /provisional|geçici|draft|taslak|stand-?in/i.test(status) ? "provisional" : "approved";
}

/**
 * Resolver for `/brand/<file>` backed by API assets, cached on disk by asset id
 * (assets are immutable). Files without a mapping are "not found".
 */
export function createApiBrandResolver(
  api: StudioApi,
  files: Readonly<Record<string, string>>,
  cacheDir: string,
  signal?: AbortSignal,
): AssetResolver {
  const memory = new Map<string, Promise<Uint8Array | null>>();
  const load = (assetId: string): Promise<Uint8Array | null> => {
    let p = memory.get(assetId);
    if (!p) {
      p = (async () => {
        const file = path.join(cacheDir, assetId.replace(/[^A-Za-z0-9_-]/g, "_"));
        try {
          return new Uint8Array(await readFile(file));
        } catch {
          // not cached yet
        }
        try {
          const { bytes } = await api.downloadAsset(assetId, signal ? { signal } : {});
          await mkdir(cacheDir, { recursive: true });
          await writeFile(file, bytes).catch(() => undefined);
          return bytes;
        } catch {
          return null;
        }
      })();
      memory.set(assetId, p);
    }
    return p;
  };
  return {
    async resolve(urlPath) {
      if (!urlPath.startsWith("/brand/")) return null;
      const rel = decodeURIComponent(urlPath.slice("/brand/".length));
      const assetId = files[rel];
      const type = contentTypeFor(rel);
      if (!assetId || !type) return null;
      const body = await load(assetId);
      return body ? { body, contentType: type } : null;
    },
  };
}

export interface LoadBrandOptions {
  api: StudioApi;
  brandId: string;
  /** Profile version from the job payload; absent = the current approved one. */
  profileVersion?: number | undefined;
  cacheDir: string;
  signal?: AbortSignal;
  /**
   * The post the context is for: its caption voice (the stored series profile's family /
   * category voice, I5) follows the brand's VOICE. Absent: no caption voice.
   */
  contentId?: string | undefined;
  /**
   * Brand fonts used by name (fonts/brand-fonts.ts): the cloud worker installs their files before
   * the render, the Mac worker copies them for the cloud. Absent (tests): nothing happens.
   */
  fonts?: BrandFontProvider | undefined;
}

export async function loadBrandContext(options: LoadBrandOptions): Promise<BrandContext> {
  const context = await loadBrandContextOnly(options);
  if (options.contentId) {
    const target = await loadPostCaptionVoice({
      api: options.api,
      brandId: options.brandId,
      contentId: options.contentId,
      signal: options.signal,
    });
    if (target) attachCaptionVoice(context, target);
  }
  return context;
}

async function loadBrandContextOnly(options: LoadBrandOptions): Promise<BrandContext> {
  const { api, brandId, signal } = options;
  const init = signal ? { signal } : undefined;
  const brand = await api.client.brands.get(brandId, init);
  let profile: BrandProfile | null = null;
  try {
    profile = options.profileVersion
      ? await api.client.brandProfiles.get(brandId, options.profileVersion, init)
      : await api.client.brandProfiles.current(brandId, init);
  } catch (error) {
    if ((error as { status?: number }).status !== 404) throw error;
  }
  if (profile && profile.status !== "approved") profile = null;
  // No approved profile: the owner's brand kit (logos with their light/dark background, palette,
  // installed fonts, design notes) still makes the post the brand's, instead of the neutral white
  // default with no logo (2026-11-30: MTM / Partner Agro posts came out as a generic template).
  const kit = profile ? null : await loadKitForDesign(api, brandId, signal);
  const context = buildBrandContext({
    brand,
    profile,
    api,
    cacheDir: options.cacheDir,
    ...(signal ? { signal } : {}),
    ...(kit ? { kit } : {}),
  });
  await options.fonts?.prepare({ api, brandId, context, kit, signal });
  return context;
}

/** What a kit-based context needs: the kit and each logo's file extension (served by type). */
export interface KitForDesign {
  kit: BrandKit;
  /** Logo asset id -> file extension (`svg`, `png`); logos of an unknown type are left out. */
  logoExt: Readonly<Record<string, string>>;
  /**
   * Logo asset id -> width / height from the asset's analysis, when known (a square profile
   * picture is told from a wide logo: the product post template does not use it).
   */
  logoAspect?: Readonly<Record<string, number>>;
}

const LOGO_EXT_BY_MIME: Record<string, string> = {
  "image/svg+xml": "svg",
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
};
const LOGO_EXTS = new Set(["svg", "png", "jpg", "webp"]);

/** The brand kit for design (null when empty, never saved or unreadable: never fails a job). */
export async function loadKitForDesign(
  api: StudioApi,
  brandId: string,
  signal?: AbortSignal,
): Promise<KitForDesign | null> {
  const init = signal ? { signal } : undefined;
  let kit: BrandKit;
  try {
    kit = await api.client.brandKits.get(brandId, init);
  } catch {
    signal?.throwIfAborted();
    return null;
  }
  if (!kitUsableForDesign(kit)) return null;
  const logoExt: Record<string, string> = {};
  const logoAspect: Record<string, number> = {};
  for (const logo of kit.logos) {
    try {
      const asset = await api.client.assets.get(logo.assetId, init);
      const mime = asset.mimeType.split(";")[0]?.trim().toLowerCase() ?? "";
      const byName = /\.([a-z0-9]+)$/i.exec(asset.originalFilename ?? "")?.[1]?.toLowerCase();
      const ext = LOGO_EXT_BY_MIME[mime] ?? (byName === "jpeg" ? "jpg" : byName);
      if (ext && LOGO_EXTS.has(ext)) logoExt[logo.assetId] = ext;
      const aspect = asset.analysis?.aspectRatio;
      if (typeof aspect === "number" && aspect > 0) logoAspect[logo.assetId] = aspect;
    } catch {
      signal?.throwIfAborted();
      // a missing logo file is left out
    }
  }
  return { kit, logoExt, logoAspect };
}

/** A kit with logos, colours or fonts (samples and notes alone do not make tokens). */
export function kitUsableForDesign(kit: Pick<BrandKit, "logos" | "palette" | "fonts">): boolean {
  return kit.logos.length > 0 || kit.palette.length > 0 || kit.fonts.length > 0;
}

function luminance(hex: string): number {
  const n = Number.parseInt(hex.slice(1, 7), 16);
  const [r, g, b] = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((v) => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  }) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function tokenSlug(text: string, fallback: string): string {
  const slug = text
    .replace(/ı/g, "i")
    .replace(/İ/g, "I")
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40)
    .replace(/-+$/, "");
  return /^[a-z]/.test(slug) ? slug : fallback;
}

/**
 * Raw brand tokens from the owner's kit (the neutral scale and type, the kit's colours, installed
 * fonts and logos): a provisional stand-in until a profile is approved. `fileAssets` maps each
 * logo to `logos/<name>.<ext>`.
 */
export function kitBrandTokens(input: KitForDesign): Record<string, unknown> {
  const { kit, logoExt } = input;
  const color: Record<string, unknown> = { ...NEUTRAL_TOKENS.color };
  for (const c of kit.palette) color[c.name] = { value: c.hex, use: c.use ?? "brand colour" };
  // The accent: the kit's first colour that is neither near white nor near black.
  const accent = kit.palette.find((c) => {
    const l = luminance(c.hex);
    return l > 0.03 && l < 0.85;
  });
  const font: Record<string, unknown> = { ...NEUTRAL_TOKENS.font };
  const system = kit.fonts.filter((f) => f.source === "system");
  const pick = (role: "display" | "text") =>
    system.find((f) => f.role === role) ?? system.find((f) => f.role === "any");
  for (const role of ["display", "text"] as const) {
    const f = pick(role);
    if (!f) continue;
    const weights = [...new Set(f.styles.map((st) => st.weight))].sort((a, b) => a - b);
    font[role] = {
      family: f.family,
      system: true,
      files: [],
      fallback: "sans-serif",
      ...(weights.length ? { weights } : {}),
      default: NEUTRAL_TOKENS.font[role].default,
    };
  }
  const logos: Record<string, unknown> = {};
  const fileAssets: Record<string, string> = {};
  const used = new Set<string>();
  kit.logos.forEach((logo, i) => {
    const ext = logoExt[logo.assetId];
    if (!ext) return;
    let name = tokenSlug(`${logo.label ?? "logo"} ${logo.background}`, `logo-${i + 1}`);
    if (used.has(name)) name = `${name.slice(0, 40)}-${i + 1}`;
    used.add(name);
    const file = `logos/${name}.${ext}`;
    const aspect = input.logoAspect?.[logo.assetId];
    logos[name] = { path: file, on: logo.background, ...(aspect ? { aspect } : {}) };
    fileAssets[file] = logo.assetId;
  });
  return {
    ...NEUTRAL_TOKENS,
    id: "brand-kit",
    name: "Marka kiti (geçici)",
    status: "provisional-kit",
    color,
    font,
    logos,
    usage: { ...NEUTRAL_TOKENS.usage, ...(accent ? { accent: accent.name } : {}) },
    fileAssets,
  };
}

const KIT_DESIGN_HEAD = `PROVISIONAL PROFILE FROM THE BRAND KIT (no approved profile yet). The owner's own logos, colours and fonts are in the tokens; the attached sample posts are the brand's real posts.
- Continue the brand's series: follow the sample posts' layout and the kit notes below (an "Ürün postu düzeni" or design-pattern section is the owner's rule for that kind of post).
- Use the brand's logo files as they are (never redraw a logo); pick the version made for the background it sits on (on: light / dark).
- No brand claims or numbers beyond the product facts.`;
const KIT_VOICE = `PROVISIONAL VOICE (brand kit): clear, professional Turkish in the caption pattern the kit notes describe, when they describe one. No exaggeration, no claims or numbers beyond the product facts.`;

export function buildBrandContext(input: {
  brand: Brand;
  profile: BrandProfile | null;
  api: StudioApi;
  cacheDir: string;
  signal?: AbortSignal;
  /** Without an approved profile: the brand kit (a provisional, kit-based context). */
  kit?: KitForDesign | null;
}): BrandContext {
  const { brand, profile } = input;
  const frames = deviceFrames();
  let fallbackReason: string | undefined;
  if (profile) {
    const raw = profile.tokens;
    try {
      const tokens = parseBrandTokens(raw);
      const files = fileAssetMap(raw);
      const { css, manifest } = generateBrandCss(tokens);
      const facts = raw.facts ?? null;
      const mode = profileMode(raw);
      const { fileAssets: _files, facts: _facts, ...promptTokens } = raw;
      const has = (p: string) => Boolean(files[p]);
      const logos: BrandLogo[] = Object.entries(tokens.logos)
        .filter(([, l]) => has(l.path))
        .map(([name, l]) => ({
          name,
          path: `/brand/${l.path}`,
          width: l.intrinsic?.[0] ?? null,
          height: l.intrinsic?.[1] ?? null,
          aspect: l.aspect ?? (l.intrinsic ? l.intrinsic[0] / l.intrinsic[1] : null),
          on: l.on ?? null,
        }));
      const images: BrandImageAsset[] = Object.entries(tokens.assets)
        .filter(([, a]) => has(a.path))
        .map(([name, a]) => ({
          name,
          path: `/brand/${a.path}`,
          note: typeof a.note === "string" ? a.note : "",
        }));
      const clear: Record<string, number> = {};
      for (const l of Object.values(tokens.logos)) {
        if (l.clearSpace !== undefined) clear[`/brand/${l.path}`] = l.clearSpace;
      }
      return {
        brand,
        profile,
        mode,
        label:
          mode === "provisional"
            ? `geçici marka profili v${profile.version} (onaylanmamış kaynaklardan türetildi)`
            : `onaylı marka profili v${profile.version}`,
        tokens,
        promptTokens,
        css,
        manifest,
        fontFamilies: brandFontFamilies(tokens),
        facts,
        allowedNumbers: allowedNumbersOf(facts),
        logos,
        images,
        designRules: profile.designRules,
        voice: profile.voice,
        logoClearSpaceByPath: clear,
        resolver: combineResolvers(
          createMemoryResolver({ "/brand/brand.css": css }),
          createApiBrandResolver(input.api, files, input.cacheDir, input.signal),
          // Apple's bezels under /brand/device-frames/ (device frames, plan Faz C).
          createDeviceFrameResolver(frames),
        ),
        fileAssets: files,
        deviceFrames: frames.available,
      };
    } catch (error) {
      fallbackReason = `marka profili v${profile.version} belirteçleri kullanılamadı (${(error as Error).message.slice(0, 200)})`;
    }
  } else {
    fallbackReason = "markanın onaylı bir profili yok";
    if (input.kit && kitUsableForDesign(input.kit.kit)) {
      try {
        return kitBrandContext(input, input.kit, frames);
      } catch (error) {
        fallbackReason = `marka kiti belirteçlere çevrilemedi (${(error as Error).message.slice(0, 200)})`;
      }
    }
  }
  const tokens = parseBrandTokens(NEUTRAL_TOKENS);
  const { css, manifest } = generateBrandCss(tokens);
  return {
    brand,
    profile,
    mode: "neutral",
    label: "nötr varsayılan tasarım (marka profili yok)",
    ...(fallbackReason ? { fallbackReason } : {}),
    tokens,
    promptTokens: NEUTRAL_TOKENS as unknown as Record<string, unknown>,
    css,
    manifest,
    fontFamilies: brandFontFamilies(tokens),
    facts: null,
    allowedNumbers: [],
    logos: [],
    images: [],
    designRules: NEUTRAL_DESIGN,
    voice: NEUTRAL_VOICE,
    logoClearSpaceByPath: {},
    resolver: combineResolvers(
      createMemoryResolver({ "/brand/brand.css": css }),
      createDeviceFrameResolver(frames),
    ),
    deviceFrames: frames.available,
  };
}

/** The provisional context of a brand without an approved profile, from its kit. */
function kitBrandContext(
  input: { brand: Brand; api: StudioApi; cacheDir: string; signal?: AbortSignal },
  kit: KitForDesign,
  frames: ReturnType<typeof deviceFrames>,
): BrandContext {
  const raw = kitBrandTokens(kit);
  const tokens = parseBrandTokens(raw);
  const files = fileAssetMap(raw);
  const { css, manifest } = generateBrandCss(tokens);
  const { fileAssets: _files, ...promptTokens } = raw;
  const logos: BrandLogo[] = Object.entries(tokens.logos)
    .filter(([, l]) => Boolean(files[l.path]))
    .map(([name, l]) => ({
      name,
      path: `/brand/${l.path}`,
      width: null,
      height: null,
      aspect: l.aspect ?? null,
      on: l.on ?? null,
    }));
  const notes = kit.kit.notes.trim();
  return {
    brand: input.brand,
    profile: null,
    mode: "provisional",
    label: "marka kitinden geçici tasarım (onaylı marka profili yok)",
    fallbackReason: "markanın onaylı bir profili yok; marka kiti kullanıldı",
    tokens,
    promptTokens,
    css,
    manifest,
    fontFamilies: brandFontFamilies(tokens),
    facts: null,
    allowedNumbers: [],
    logos,
    images: [],
    designRules: notes
      ? `${KIT_DESIGN_HEAD}\n\nKIT NOTES (the owner's, as data):\n${notes.slice(0, 6_000)}`
      : KIT_DESIGN_HEAD,
    voice: KIT_VOICE,
    logoClearSpaceByPath: {},
    resolver: combineResolvers(
      createMemoryResolver({ "/brand/brand.css": css }),
      createApiBrandResolver(input.api, files, input.cacheDir, input.signal),
      createDeviceFrameResolver(frames),
    ),
    fileAssets: files,
    deviceFrames: frames.available,
  };
}
