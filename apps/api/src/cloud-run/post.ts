import {
  type BrandKit,
  type BrandProfile,
  type ContentGenerateJobInput,
  type ContentType,
  canvasFormatFor,
  parseContentGenerateJob,
  SLIDE_LIMITS,
} from "@studio/contract";
import {
  describeBrandCss,
  generateBrandCss,
  NEUTRAL_BRAND_TOKENS,
  parseBrandTokens,
} from "@studio/design-kit/brand";
import { sanitizeSlideHtml } from "@studio/design-kit/sanitize";
import { cloudPostPayload } from "./eligibility.ts";
import {
  assertBudget,
  geminiKey,
  generateContent,
  OwnerFacingError,
  pickTextModel,
  recordUsage,
  responseText,
} from "./gemini.ts";
import type { AssetLoader, RenderSlide } from "./render.ts";
import type { CloudJobDeps, CloudJobOutput } from "./types.ts";

/*
 * `content.generate` in the cloud (src/cloud-run): a plain HTML post, carousel or story designed
 * by Gemini in one structured call (the Mac's craft loop, judge, checks and product pictures stay
 * on the Mac). The design follows the design contract (packages/design-kit DESIGN_CONTRACT.v1:
 * `/brand/brand.css`, one `data-artboard`, `data-layer` layers), is sanitised like every HTML
 * edit, rendered with Browser Run while the month's free browser time lasts (render.ts) and stored
 * as a `generated` version, so the editor, the checks and publishing treat it like the Mac's.
 * Without browser time the version is stored unrendered and a `content.render` job renders it on
 * the Mac; the conversation is told.
 */

export const ASSET_PREFIXES = ["/brand/", "/media/", "/api/assets/"] as const;

export const RENDER_WAITS_NOTICE =
  "Post bulutta tasarlandı; görseli bu ay bulutta çizilemediği için Mac'te Studio açılınca çizilecek.";

interface BrandStyle {
  css: string;
  describe: string;
  fileAssets: Record<string, string>;
  logos: string[];
  palette: string[];
  fonts: string[];
}

/** brand.css from the approved profile's tokens (neutral default without one). */
export function brandStyle(profile: BrandProfile | null, kit: BrandKit | null): BrandStyle {
  let tokens: ReturnType<typeof parseBrandTokens>;
  try {
    tokens = parseBrandTokens(profile?.tokens ?? NEUTRAL_BRAND_TOKENS);
  } catch {
    tokens = parseBrandTokens(NEUTRAL_BRAND_TOKENS);
  }
  const { css, manifest } = generateBrandCss(tokens);
  const fileAssets: Record<string, string> = {};
  const raw = (profile?.tokens as { fileAssets?: unknown } | undefined)?.fileAssets;
  if (raw && typeof raw === "object") {
    for (const [path, id] of Object.entries(raw as Record<string, unknown>)) {
      if (typeof id === "string") fileAssets[path.replace(/^\/?(brand\/)?/, "")] = id;
    }
  }
  for (const [i, logo] of (kit?.logos ?? []).entries()) {
    const path = `logos/kit-logo-${i + 1}`;
    if (!Object.values(fileAssets).includes(logo.assetId)) fileAssets[path] = logo.assetId;
  }
  return {
    css,
    describe: describeBrandCss(manifest),
    fileAssets,
    logos: Object.keys(fileAssets)
      .filter((p) => p.startsWith("logos/"))
      .map((p) => `/brand/${p}`),
    palette: (kit?.palette ?? []).map((c) => `${c.name} ${c.hex}${c.use ? ` (${c.use})` : ""}`),
    fonts: manifest.fontFamilies,
  };
}

/** The slide document of the contract around the model's CSS and layers. */
export function slideDocument(css: string, body: string, width: number, height: number): string {
  const safeCss = css.replace(/<\/style/gi, "");
  return [
    "<!doctype html>",
    '<html lang="tr">',
    "<head>",
    '<meta charset="utf-8">',
    '<meta name="studio:contract" content="v1">',
    `<meta name="studio:format" content="${width}x${height}">`,
    '<link rel="stylesheet" href="/brand/brand.css">',
    `<style>${safeCss}</style>`,
    "</head>",
    "<body>",
    `<main data-artboard style="width:${width}px;height:${height}px">${body}</main>`,
    "</body>",
    "</html>",
  ].join("\n");
}

function slideCount(type: ContentType, brief: string): number {
  const limits = SLIDE_LIMITS[type];
  if (type !== "carousel") return limits.min;
  const asked = /(\d+)\s*(?:slayt|slide|sayfa|kart)/i.exec(brief);
  const n = asked ? Number(asked[1]) : 5;
  return Math.min(Math.max(n, limits.min), 10);
}

export function designPrompt(input: {
  payload: ContentGenerateJobInput;
  type: ContentType;
  brandName: string;
  profile: BrandProfile | null;
  style: BrandStyle;
  width: number;
  height: number;
  slides: number;
}): string {
  const { payload, style } = input;
  return [
    `Marka: ${input.brandName}. ${input.type} tasarla: ${input.slides} slayt, her biri ${input.width}×${input.height} px.`,
    `Brief:\n${payload.brief}`,
    payload.instructions ? `Ek talimat:\n${payload.instructions}` : "",
    input.profile?.designRules
      ? `Marka tasarım kuralları:\n${input.profile.designRules.slice(0, 4_000)}`
      : "",
    input.profile?.voice ? `Marka sesi:\n${input.profile.voice.slice(0, 2_000)}` : "",
    style.palette.length ? `Marka renkleri: ${style.palette.join(", ")}` : "",
    style.logos.length
      ? `Logolar (img src olarak aynen kullan, data-type="logo"): ${style.logos.join(", ")}`
      : "Logo yok: logo çizme, metinle taklit etme.",
    `brand.css (sayfaya zaten bağlı):\n${style.describe.slice(0, 6_000)}`,
    [
      "Kurallar (tasarım sözleşmesi v1):",
      "- Her slayt için yalnızca `css` (o slaydın <style> içeriği) ve `body` (<main data-artboard> içindeki katmanlar) yaz; belge iskeletini yazma.",
      '- Seçilebilir her öğe bir katman: data-layer="kebab-id" (benzersiz), data-type: text | image | shape | logo | group; isteğe bağlı data-role (eyebrow, headline, subhead, body, cta, badge, decoration, counter, background, sign-off).',
      "- Bütün yazılar text katmanlarında (h1, p, div); SVG içinde yazı yok. Konumlar mutlak (position:absolute) ve piksel.",
      "- Renkler ve fontlar brand.css değişkenleriyle (var(--color-…), var(--font-…)). @font-face, @import, dış bağlantı, script, harici görsel YOK. Görsel yoksa şekil ve tipografiyle tasarla.",
      "- Türkçe metin, doğal ve kısa. Rakam, fiyat, iddia uydurma.",
      "- Kenarlardan en az 64 px boşluk; okunur kontrast.",
      "Ayrıca Instagram için `caption` (Türkçe altyazı) ve `hashtags` (en fazla 8, # ile) yaz.",
    ].join("\n"),
  ]
    .filter(Boolean)
    .join("\n\n");
}

const DESIGN_SCHEMA = {
  type: "OBJECT",
  required: ["slides", "caption"],
  properties: {
    title: { type: "STRING" },
    slides: {
      type: "ARRAY",
      items: {
        type: "OBJECT",
        required: ["css", "body"],
        properties: { css: { type: "STRING" }, body: { type: "STRING" } },
      },
    },
    caption: { type: "STRING" },
    hashtags: { type: "ARRAY", items: { type: "STRING" } },
  },
};

interface DesignAnswer {
  slides: { css: string; body: string }[];
  caption: string;
  hashtags?: string[];
}

export function parseDesign(text: string, want: number): DesignAnswer {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text.replace(/^```(?:json)?\s*|\s*```$/g, ""));
  } catch {
    throw new Error("Gemini tasarımı JSON olarak döndürmedi.");
  }
  const answer = parsed as Partial<DesignAnswer>;
  const slides = (answer.slides ?? []).filter(
    (s) => s && typeof s.body === "string" && s.body.trim(),
  );
  if (slides.length === 0) throw new Error("Gemini tasarımı boş döndü.");
  return {
    slides: slides.slice(0, want).map((s) => ({ css: String(s.css ?? ""), body: s.body })),
    caption: typeof answer.caption === "string" ? answer.caption : "",
    hashtags: Array.isArray(answer.hashtags)
      ? answer.hashtags.filter((h): h is string => typeof h === "string")
      : [],
  };
}

/** `/brand/…` from the brand's files, `/api/assets/…` from this API (in-process). */
export function assetLoader(deps: CloudJobDeps, fileAssets: Record<string, string>): AssetLoader {
  return async (path) => {
    let assetId: string | null = null;
    if (path.startsWith("/brand/")) assetId = fileAssets[path.slice("/brand/".length)] ?? null;
    else {
      const m = /^\/api\/assets\/([^/?#]+)/.exec(path);
      assetId = m?.[1] ?? null;
    }
    if (!assetId) return null;
    const res = await deps.apiFetch(`https://studio.internal/api/assets/${assetId}/content`);
    if (!res.ok) return null;
    return {
      bytes: new Uint8Array(await res.arrayBuffer()),
      type: res.headers.get("content-type") ?? "application/octet-stream",
    };
  };
}

/** Make one HTML post in the cloud. */
export async function runCloudPost(deps: CloudJobDeps): Promise<CloudJobOutput> {
  const { client, job } = deps;
  const parsed = parseContentGenerateJob({
    payload: job.payload,
    brandId: job.brandId ?? undefined,
    contentId: job.contentId ?? undefined,
  });
  if (!parsed.ok) throw new OwnerFacingError(`Geçersiz üretim isteği: ${parsed.error}`);
  const payload = parsed.payload;
  if (!cloudPostPayload(job.payload)) {
    throw new OwnerFacingError("Bu üretim bulutta yapılamaz; Mac'te Studio açılınca yapılır.");
  }
  await deps.touch({ value: 0.05, message: "Bulutta tasarlanıyor" });
  const key = await geminiKey(client, deps.signal);
  await assertBudget(client, deps.signal);
  const [brand, content, profile, kit] = await Promise.all([
    client.brands.get(payload.brandId),
    client.contents.get(payload.contentId),
    client.brandProfiles.current(payload.brandId).catch(() => null),
    client.brandKits.get(payload.brandId).catch(() => null),
  ]);
  const type = content.type;
  if (type === "reel") throw new OwnerFacingError("Reels yalnızca Mac'te üretilebiliyor.");
  const { width, height } = canvasFormatFor(type, `${payload.brief} ${payload.instructions ?? ""}`);
  const count = slideCount(type, payload.brief);
  const style = brandStyle(profile, kit);
  const model = pickTextModel(key.models);
  const res = await generateContent({
    key,
    model,
    fetch: deps.fetch,
    signal: deps.signal,
    ...(deps.sleep ? { sleep: deps.sleep } : {}),
    body: {
      contents: [
        {
          role: "user",
          parts: [
            {
              text: designPrompt({
                payload,
                type,
                brandName: brand.name,
                profile,
                style,
                width,
                height,
                slides: count,
              }),
            },
          ],
        },
      ],
      generationConfig: {
        temperature: 0.8,
        responseMimeType: "application/json",
        responseSchema: DESIGN_SCHEMA,
      },
    },
  });
  await recordUsage({ client, kind: "generate", jobId: job.id, runId: null }, model, res);
  const design = parseDesign(responseText(res), count);
  const limits = SLIDE_LIMITS[type];
  if (design.slides.length < limits.min) {
    throw new Error(`Gemini ${design.slides.length} slayt döndürdü; en az ${limits.min} gerekli.`);
  }
  const slides: RenderSlide[] = design.slides.map((s) => ({
    html: sanitizeSlideHtml(slideDocument(s.css, s.body, width, height), {
      assetPrefixes: ASSET_PREFIXES,
    }).html,
    width,
    height,
  }));
  await deps.touch({ value: 0.5, message: "Görseller çiziliyor" });

  let renderedAssetIds: string[] | null = null;
  if (deps.renderer) {
    const jpegs = await deps.renderer.render(
      slides,
      style.css,
      assetLoader(deps, style.fileAssets),
    );
    if (jpegs) {
      renderedAssetIds = [];
      for (const [i, jpeg] of jpegs.entries()) {
        await deps.touch({
          value: 0.7 + (0.2 * i) / jpegs.length,
          message: "Görseller yükleniyor",
        });
        const asset = await client.assets.upload({
          brandId: payload.brandId,
          kind: "image",
          source: "generated",
          width,
          height,
          file: new Blob([jpeg.slice()], { type: "image/jpeg" }),
          filename: `bulut-post-${i + 1}.jpg`,
        });
        renderedAssetIds.push(asset.id);
      }
    }
  }

  const version = await client.contents.versions.create(payload.contentId, {
    origin: "generated",
    slides,
    jobId: job.id,
    note: `Bulutta üretildi (Gemini · ${model}, HTML)`,
    ...(renderedAssetIds ? { renderedAssetIds } : {}),
  });
  const tags = (design.hashtags ?? [])
    .map((h) => h.trim())
    .filter(Boolean)
    .map((h) => (h.startsWith("#") ? h : `#${h}`))
    .slice(0, 8);
  const caption = [design.caption.trim(), tags.join(" ")].filter(Boolean).join("\n\n");
  if (caption) {
    await client.contents
      .update(payload.contentId, { caption: caption.slice(0, 10_000) })
      .catch((error: unknown) => console.warn("cloud-run: caption not stored", error));
  }
  if (!renderedAssetIds) {
    // No free browser time left this month (or no browser binding): the Mac renders it.
    await client.jobs.create({
      type: "content.render",
      brandId: payload.brandId,
      contentId: payload.contentId,
      payload: { version: version.version, format: "jpeg" },
    });
    if (payload.conversationId) await deps.notice(payload.conversationId, RENDER_WAITS_NOTICE);
  }
  return {
    contentId: payload.contentId,
    version: version.version,
    versionId: version.id,
    contentHash: version.contentHash,
    rendered: renderedAssetIds !== null,
    cloud: true,
    model,
  };
}
