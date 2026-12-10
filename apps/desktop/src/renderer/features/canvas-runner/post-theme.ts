// The product post template's theme after its picture is placed (docs/URETIM-RESIM.md, "Bölge
// şablonu"): the content plan chose light (dark text over a light fade) or dark (light text over a
// dark fade) before the picture existed, and the picture was asked to match it. When a
// `canvas.apply` places a picture on a template post's `Picture` layer (the approval's
// `place_image`), the picture's band behind the text block (or, without text, behind the top
// `Logo`) is measured here; when it clearly asks for the other theme, the post is turned in the
// same version (said in the job's results):
//
// - the texts take the brand's text colour for that theme (`BrandKit.postLayout.textColor` over
//   the defaults, as the worker built them); a kit colour that does not read on the theme's fade
//   (contrast under `MIN_TEXT_CONTRAST`) falls back to the default black / white, and says so;
// - the fade's top colour becomes the theme's (the kit's fade colours over the defaults). The
//   picture and the fade are fills of the slide frame itself (the picture under, the gradient
//   over it); posts built before that carry them as `Picture` / `Fade` layers, still handled;
// - the textless layout's top `Logo` becomes the same logo's version for the other background
//   (`@studio/contract` `logoFor`, the worker's rule), in the same box with the same fit; without
//   such a version in the kit it stays and the result warns.
//
// The footer's logos are never touched: the bottom fade is black in both themes. Posts without
// the template's layers are never touched. The same code runs on the iPhone's canvas worker
// (apps/apple/WecraWeb jobs.ts runs this runner when no Mac runner is connected).
import {
  type BrandKit,
  bandLuminance,
  type CanvasOperation,
  type CanvasOperationResult,
  DEFAULT_POST_LAYOUT,
  flipFadeStops,
  logoFamily,
  logoFor,
  POST_LAYER,
  POST_TEXT_LAYER_NAMES,
  type PostLayout,
  type PostLogo,
  type PostTheme,
  postFadePaint,
  postThemeFlip,
  postThemeOfTextColor,
  postTopLogoBox,
  resolvePostLayout,
} from "@studio/contract";
import type { CanvasNode } from "@studio/design-kit/canvas";
import { contrastRatio } from "@studio/design-kit/lint";
import { runTool } from "@/editor/agents/mcpTools";
import type { EditorController } from "@/editor/controller";
import { pageFrames } from "@/editor/exporting";
import { canvasFacts } from "../post-editor/wecra/facts.ts";
import type { DecodeImage } from "../wecra-import/pixel-diff.ts";
import {
  applyOperations,
  headlessToolEnv,
  rasterSize,
  rawFills,
  svgSize,
  svgText,
} from "./operations.ts";

/** The picture is read this small (a band's mean brightness needs no detail). */
const SAMPLE_W = 60;
const SAMPLE_H = 80;

/**
 * The least contrast a kit text colour needs on its theme's fade (WCAG AA for large text: the
 * template's texts are 36–92 px); under it the default black / white is used.
 */
export const MIN_TEXT_CONTRAST = 3;

/** An SVG top logo is told by its proportions (its layer is the logo's own size: FIT). */
const ASPECT_TOLERANCE = 0.04;

export interface PostThemeDeps {
  fetchAsset(assetId: string): Promise<Uint8Array>;
  /** Absent (tests, an older page): nothing is measured. */
  decodeImage?: DecodeImage | undefined;
  /**
   * The brand's kit (its post layout: text and fade colours, the top logo's box; its logos), read
   * only when the theme turns. Absent, null or failing: the defaults, and the top logo stays.
   */
  loadKit?: (() => Promise<Pick<BrandKit, "logos" | "postLayout"> | null>) | undefined;
}

const nameIs = (n: CanvasNode, name: string) =>
  n.name.trim().toLocaleLowerCase("tr") === name.toLocaleLowerCase("tr");
const TEXT_NAMES = new Set(POST_TEXT_LAYER_NAMES.map((n) => n.toLocaleLowerCase("tr")));

const alphaHex = (a: number) =>
  Math.round(Math.min(1, Math.max(0, a)) * 255)
    .toString(16)
    .padStart(2, "0")
    .toUpperCase();

const rgbOf = (hex: string): [number, number, number] => {
  const n = Number.parseInt(hex.replace(/^#/, "").slice(0, 6), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
};

/** The texts' colour on `theme`: the kit's (resolved layout), unless it does not read there. */
export function themeTextColor(
  layout: PostLayout,
  theme: PostTheme,
): { color: string; custom: boolean; fallback: { color: string; contrast: number } | null } {
  const wanted = layout.textColor[theme].toUpperCase();
  const standard = DEFAULT_POST_LAYOUT.textColor[theme].toUpperCase();
  if (wanted === standard) return { color: standard, custom: false, fallback: null };
  const contrast = contrastRatio(rgbOf(wanted), rgbOf(layout.fade[theme].topColor));
  if (contrast >= MIN_TEXT_CONTRAST) return { color: wanted, custom: true, fallback: null };
  return {
    color: standard,
    custom: false,
    fallback: { color: wanted, contrast: Math.round(contrast * 100) / 100 },
  };
}

/**
 * The update that turns a template post to `theme`: the texts to `color` (default: the layout's
 * text colour for the theme) and the fade's top colour to the layout's.
 */
export function themeUpdates(
  texts: readonly CanvasNode[],
  fade: Pick<CanvasNode, "id" | "fills"> | undefined,
  theme: PostTheme,
  layout: PostLayout = DEFAULT_POST_LAYOUT,
  color: string = layout.textColor[theme],
): Record<string, unknown>[] {
  const updates: Record<string, unknown>[] = texts.map((t) => ({ nodeId: t.id, fills: color }));
  const gradient = fade?.fills.find((f) => f.type === "gradient");
  if (fade && gradient?.type === "gradient" && gradient.stops.length >= 2) {
    const stops = flipFadeStops(
      gradient.stops.map((s) => ({
        color: `${s.color}${alphaHex(s.opacity)}`,
        position: s.position,
      })),
      theme,
      layout,
    );
    updates.push({ nodeId: fade.id, fills: [postFadePaint(stops)] });
  }
  return updates;
}

/** The theme the fade's top says (a light colour behind the top: the light theme). */
function themeOfFade(fade: Pick<CanvasNode, "fills"> | undefined): PostTheme | null {
  const gradient = fade?.fills.find((f) => f.type === "gradient");
  if (gradient?.type !== "gradient") return null;
  const top = [...gradient.stops]
    .filter((s) => s.position < 0.5 && s.opacity > 0.5)
    .sort((a, b) => a.position - b.position)[0];
  const ofText = postThemeOfTextColor(top?.color);
  return ofText === "light" ? "dark" : ofText === "dark" ? "light" : null;
}

const hex = (bytes: ArrayBuffer) =>
  Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, "0")).join("");

/** The kit's logos as the template picks them (their kind and proportions from their files). */
export async function kitPostLogos(
  logos: BrandKit["logos"],
  fetchAsset: (assetId: string) => Promise<Uint8Array>,
): Promise<{ logo: PostLogo; sha1: string | null }[]> {
  const out: { logo: PostLogo; sha1: string | null }[] = [];
  for (const l of logos) {
    let bytes: Uint8Array;
    try {
      bytes = await fetchAsset(l.assetId);
    } catch {
      continue; // a logo file no longer in the media: not a version to pick
    }
    const svg = svgText(bytes);
    const size = svg !== null ? svgSize(svg) : rasterSize(bytes);
    out.push({
      logo: {
        assetId: l.assetId,
        label: l.label?.trim() || "logo",
        on: l.background,
        width: size?.width ?? null,
        height: size?.height ?? null,
        svg: svg !== null,
        aspect: size && size.height > 0 ? size.width / size.height : null,
        opaque: bytes[0] === 0xff && bytes[1] === 0xd8,
      },
      sha1:
        svg === null && globalThis.crypto?.subtle
          ? hex(await crypto.subtle.digest("SHA-1", bytes as BufferSource))
          : null,
    });
  }
  return out;
}

/**
 * Which kit logo the top `Logo` layer shows: a raster by its picture (Wecra keys a picture by the
 * SHA-1 of its file), an SVG (vector layers, no picture) by its proportions — among the logos the
 * worker would have picked for the planned theme first. Null: not told apart.
 */
export function currentTopLogo(
  node: CanvasNode,
  logos: readonly { logo: PostLogo; sha1: string | null }[],
  planned: PostTheme,
): PostLogo | null {
  const key = node.fills.find((f) => f.type === "image");
  const image = key?.type === "image" ? key.image?.toLowerCase() : null;
  if (image) return logos.find((l) => l.sha1 === image)?.logo ?? null;
  const all = logos.map((l) => l.logo);
  const { w, h } = node.bounds;
  if (!(w > 0 && h > 0)) return null;
  const aspect = w / h;
  const close = all.filter(
    (l) => l.svg && l.aspect && Math.abs(l.aspect - aspect) / aspect <= ASPECT_TOLERANCE,
  );
  const picked = close.filter((l) => logoFor(all, l.assetId, planned) === l.assetId);
  const pool = picked.length ? picked : close;
  const families = new Set(pool.map((l) => logoFamily(l.label)));
  return families.size === 1 ? (pool[0] ?? null) : null;
}

const zemin = (t: PostTheme) => (t === "dark" ? "koyu" : "açık");

/**
 * The top logo turned to `theme`'s background: the same logo's version for it, in the template's
 * box with the same fit (create_nodes `image.fitLayer`, then put where the old one was, the old one
 * deleted). The note says what happened, or why the logo stayed.
 */
async function swapTopLogo(
  ed: EditorController,
  frameId: string,
  node: CanvasNode,
  kit: Pick<BrandKit, "logos"> | null,
  layout: PostLayout,
  planned: PostTheme,
  theme: PostTheme,
  deps: PostThemeDeps,
): Promise<{ note: string; touched: string[]; ok: boolean }> {
  const stays = (why: string) => ({
    note: `Uyarı: üst logo ${zemin(planned)} zemin sürümünde kaldı (${why}); ${zemin(theme)} zeminde logonun bazı kısımları görünmeyebilir.`,
    touched: [],
    ok: true,
  });
  if (!kit?.logos.length) return stays("marka kiti okunamadı ya da kitte logo yok");
  const logos = await kitPostLogos(kit.logos, deps.fetchAsset);
  const current = currentTopLogo(node, logos, planned);
  if (!current) return stays("üstteki logo kitteki logolardan biriyle eşleştirilemedi");
  if (!logoFamily(current.label))
    return stays(
      `“${current.label}” logosunun etiketi hangi logo ailesinden olduğunu söylemiyor; kitte logoya ad verin`,
    );
  const all = logos.map((l) => l.logo);
  const target = logoFor(all, current.assetId, theme);
  if (target === current.assetId) {
    if (current.on === "any" || current.on === theme) return { note: "", touched: [], ok: true }; // the logo is made for that background too
    const want = theme === "dark" ? "koyu zemin (açık renkli)" : "açık zemin (koyu renkli)";
    return stays(`kitte “${current.label}” logosunun ${want} sürümü yok; marka kitine ekleyin`);
  }
  const label = all.find((l) => l.assetId === target)?.label ?? target;
  const box = postTopLogoBox(layout);
  const frame = ed.engine.readNode(frameId, { childIds: true }) as { childIds?: string[] } | null;
  const index = frame?.childIds?.indexOf(node.id) ?? -1;
  const [made] = await applyOperations(
    ed,
    [
      {
        tool: "create_nodes",
        args: {
          parentId: frameId,
          nodes: [
            {
              type: "RECTANGLE",
              name: POST_LAYER.topLogo,
              x: box.x,
              y: box.y,
              width: box.width,
              height: box.height,
              image: { assetId: target, scaleMode: "FIT", fitLayer: "center" },
            },
          ],
        },
      },
    ],
    { fetchAsset: deps.fetchAsset },
  );
  const id = made?.ok ? made.touched[0] : undefined;
  if (!id)
    return {
      note: `Uyarı: üst logo “${label}” sürümüne değiştirilemedi (${made?.summary ?? "Wecra katmanı kurmadı"}); eski sürüm kaldı.`,
      touched: [],
      ok: false,
    };
  const env = headlessToolEnv(ed);
  try {
    if (index >= 0)
      await runTool(env, "reparent_nodes", { nodeIds: [id], parentId: frameId, index });
    const removed = await runTool(env, "delete_nodes", { nodeIds: [node.id] });
    if (removed.isError) {
      await runTool(env, "delete_nodes", { nodeIds: [id] });
      return {
        note: "Uyarı: üst logo değiştirilemedi (eski logo katmanı silinemedi); eski sürüm kaldı.",
        touched: [],
        ok: false,
      };
    }
  } finally {
    env.dispose();
  }
  return {
    note: `Üst logo ${zemin(theme)} zemin sürümüne (“${label}”) değiştirildi.`,
    touched: [id, node.id],
    ok: true,
  };
}

/**
 * After the operations of a `canvas.apply`: a picture placed on a template post's `Picture` turns
 * the post's theme when its top band asks for it. Null: nothing to do (no template post, nothing
 * placed, the theme fits, nothing measurable).
 */
export async function matchPostTheme(
  ed: EditorController,
  operations: readonly CanvasOperation[],
  results: readonly CanvasOperationResult[],
  deps: PostThemeDeps,
): Promise<CanvasOperationResult | null> {
  if (!deps.decodeImage) return null;
  const placed = operations.flatMap((op, i) =>
    op.tool === "place_image" &&
    results[i]?.ok &&
    typeof op.args.nodeId === "string" &&
    typeof op.args.assetId === "string"
      ? [{ nodeId: op.args.nodeId, assetId: op.args.assetId }]
      : [],
  );
  if (!placed.length) return null;
  for (const [frameAt, frame] of pageFrames(ed).entries()) {
    let facts: ReturnType<typeof canvasFacts>;
    try {
      facts = canvasFacts(ed, frame.ref);
    } catch {
      continue;
    }
    const nodes = facts.nodes;
    for (const p of placed) {
      // The picture is a fill of the frame itself (its fade a gradient fill over it); posts built
      // before that keep theirs on a `Picture` layer under a `Fade` layer.
      const onFrame = p.nodeId === frame.ref || p.nodeId === `frame:${frameAt + 1}`;
      const layer = nodes.find((n) => n.id === p.nodeId && nameIs(n, POST_LAYER.picture));
      const picture = onFrame
        ? { bounds: { x: 0, y: 0, w: facts.frame.width, h: facts.frame.height } }
        : layer;
      if (!picture || picture.bounds.w <= 0 || picture.bounds.h <= 0) continue;
      const texts = nodes.filter(
        (n) => n.text && n.visible && TEXT_NAMES.has(n.name.trim().toLocaleLowerCase("tr")),
      );
      const fade: Pick<CanvasNode, "id" | "fills"> | undefined = onFrame
        ? facts.frame.fills.some((f) => f.type === "gradient")
          ? { id: frame.ref, fills: facts.frame.fills }
          : undefined
        : nodes.find((n) => nameIs(n, POST_LAYER.fade));
      // The textless layout: its logo on top (a layer of the slide itself, not the footer's).
      const topLogo = texts.length
        ? undefined
        : nodes.find((n) => n.parent === null && n.visible && nameIs(n, POST_LAYER.topLogo));
      const band = texts.length ? texts : topLogo ? [topLogo] : [];
      if (!band.length) return null;
      const planned = texts.length
        ? postThemeOfTextColor(texts[0]?.text?.color)
        : themeOfFade(fade);
      if (!planned) return null;
      const top = Math.min(...band.map((t) => t.bounds.y));
      const bottom = Math.max(...band.map((t) => t.bounds.y + t.bounds.h));
      const left = Math.min(...band.map((t) => t.bounds.x));
      const right = Math.max(...band.map((t) => t.bounds.x + t.bounds.w));
      const b = picture.bounds;
      const data = await deps.decodeImage(await deps.fetchAsset(p.assetId), SAMPLE_W, SAMPLE_H);
      const luminance = bandLuminance(data, SAMPLE_W, SAMPLE_H, {
        top: (top - b.y) / b.h,
        bottom: (bottom - b.y) / b.h,
        left: (left - b.x) / b.w,
        right: (right - b.x) / b.w,
      });
      const theme = postThemeFlip(planned, luminance);
      if (!theme) return null;
      const kit = deps.loadKit ? await deps.loadKit().catch(() => null) : null;
      const layout = resolvePostLayout(kit?.postLayout);
      const text = themeTextColor(layout, theme);
      const updates = themeUpdates(texts, fade, theme, layout, text.color);
      const notes: string[] = [];
      let ok = true;
      const touched: string[] = [];
      if (updates.length) {
        const env = headlessToolEnv(ed);
        try {
          // The frame's fade is one of its fills: the others (the picture) stay under it.
          const under =
            onFrame && fade
              ? rawFills(ed, frame.ref).filter((f) => !String(f.type).startsWith("GRADIENT"))
              : [];
          const r = await runTool(env, "update_nodes", { updates });
          ok = !r.isError;
          if (ok && under.length) {
            const gradients = rawFills(ed, frame.ref);
            env.write("Fade", () => {
              ed.engine.setProps([frame.ref], { fillPaints: [...under, ...gradients] as never });
            });
          }
        } finally {
          env.dispose();
        }
        touched.push(...updates.map((u) => String(u.nodeId)));
      }
      const head = `Görselin üst bandı ${zemin(theme)} (parlaklık ${Math.round(luminance * 100)} / 100)`;
      if (!ok) notes.push("Tema çevrilemedi: Wecra güncellemeyi uygulamadı.");
      else {
        const parts: string[] = [];
        if (texts.length)
          parts.push(
            text.custom
              ? `metinler kitin ${zemin(theme)} zemin metin rengine (${text.color})`
              : `metinler ${theme === "dark" ? "beyaza" : "siyaha"}`,
          );
        const fadeColor = layout.fade[theme].topColor.toUpperCase();
        if (fade)
          parts.push(
            fadeColor === DEFAULT_POST_LAYOUT.fade[theme].topColor.toUpperCase()
              ? `üst geçişin rengi ${theme === "dark" ? "siyaha" : "beyaza"}`
              : `üst geçişin rengi kitin ${zemin(theme)} rengine (${fadeColor})`,
          );
        notes.push(parts.length ? `${head}: ${parts.join(", ")} çevrildi.` : `${head}.`);
        if (text.fallback && texts.length)
          notes.push(
            `Uyarı: kitin ${zemin(theme)} zemin metin rengi (${text.fallback.color}) ${zemin(theme)} geçiş üzerinde okunmuyor (kontrast ${text.fallback.contrast}:1, en az ${MIN_TEXT_CONTRAST}:1); metinler ${theme === "dark" ? "beyaz" : "siyah"} yapıldı. Marka kitinin post şablonuna (postLayout.textColor.${theme}) okunur bir renk ekleyin.`,
          );
      }
      if (ok && topLogo) {
        const swap = await swapTopLogo(ed, frame.ref, topLogo, kit, layout, planned, theme, deps);
        if (swap.note) notes.push(swap.note);
        touched.push(...swap.touched);
      }
      if (!updates.length && !touched.length && !notes.length) return null;
      return {
        tool: "update_nodes",
        ok,
        summary: notes.join(" ").slice(0, 2_000),
        touched: touched.slice(0, 200),
      };
    }
  }
  return null;
}
