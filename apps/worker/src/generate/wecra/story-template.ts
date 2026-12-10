/**
 * Special-day stories from a fixed template (2026-12-10, Burak: "3-4 farklı şablon olması lazım,
 * benim Figma linklerinden 4 farklı şablon çıkart ve onları Studio'da tanımla").
 *
 * The agency's special-day stories (Figma "wecra.co" → Story pages, MTM Agro and Partner Agro)
 * are always the same build: one full-frame photo, the brand logo, a headline and a short message
 * set directly on the photo, white, centred — no panels, no gradients. They differ only in where
 * the logo and the text sit. Those places, measured on the 1080×1920 frames, are the four
 * templates below. So such a story needs no design loop: the model writes the headline and the
 * message (one short call), Studio places the layers, and the AI photo (queued beside it, see
 * slot-images.ts `queueEarlyStoryImage`) fills the frame.
 *
 * The photo is asked with the template's text area (`STORY_TEMPLATES[id].textArea`), so the calm
 * part of the picture is where this template puts the text.
 */
import type {
  Content,
  ContentGenerateJobInput,
  OccasionTextArea,
  Platform,
} from "@studio/contract";
import type { ClaudeContentBlock } from "../../claude/runner.ts";
import { asData } from "../../prompt-data.ts";
import type { JobContext } from "../../registry.ts";
import type { BrandContext } from "../brand.ts";
import { rememberCaption } from "../caption-ledger.ts";
import { finishCaption } from "../craft/caption-voice.ts";
import type { ContentGenerateDeps } from "../handler.ts";
import { slotOccasion } from "../slot-images.ts";
import { captionWithHashtags, normalizeHashtags } from "./plan.ts";
import { displayFont, isProfileLogo, logoFor, seenLayers, templateLogos } from "./post-template.ts";
import { AI_PICTURE_LAYER } from "./prompt.ts";
import type { CanvasSession, OpenSessionInput } from "./session.ts";

export const STORY_WIDTH = 1080;
export const STORY_HEIGHT = 1920;

export const STORY_TEMPLATE_IDS = ["ust-orta", "alt-mesaj", "orta-baslik", "alt-imza"] as const;
export type StoryTemplateId = (typeof STORY_TEMPLATE_IDS)[number];

interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface StoryTemplate {
  id: StoryTemplateId;
  /** The name the owner sees. */
  label: string;
  /** The Figma stories it was measured on. */
  source: string;
  /** The most the logo may take; it is fitted in at its own proportions, centred. */
  logo: Box;
  /** The text column. */
  text: { x: number; width: number };
  headline: { fontSize: number; minFontSize: number; lineHeight: number; uppercase: boolean };
  message: { fontSize: number; lineHeight: number };
  /** Most characters of the headline the copy may use. */
  headlineMax: number;
  /** Where the calm part of the photo has to be. */
  textArea: OccasionTextArea;
  /** The texts' places from their real heights. */
  place(heights: { headline: number; message: number }): { headline: number; message: number };
}

const COLUMN = { x: 95, width: 890 };
const HEAD = { fontSize: 56, minFontSize: 44, lineHeight: 120, uppercase: false };
const BODY = { fontSize: 36, lineHeight: 134 };
const GAP = 44;

export const STORY_TEMPLATES: Record<StoryTemplateId, StoryTemplate> = {
  // Logo on top, the headline and the message right under it; the photo's subject below.
  "ust-orta": {
    id: "ust-orta",
    label: "Üstte logo, altında başlık ve mesaj",
    source: "MTM Agro 3, 7, 10 · Partner Agro 2, 8",
    logo: { x: 354, y: 190, width: 372, height: 77 },
    text: COLUMN,
    headline: HEAD,
    message: BODY,
    headlineMax: 60,
    textArea: "top",
    place: (h) => ({ headline: 383, message: 383 + h.headline + GAP }),
  },
  // Logo on top, the text block at the bottom of the photo.
  "alt-mesaj": {
    id: "alt-mesaj",
    label: "Üstte logo, altta başlık ve mesaj",
    source: "MTM Agro 26 · Partner Agro 28",
    logo: { x: 378, y: 173, width: 324, height: 67 },
    text: COLUMN,
    headline: HEAD,
    message: BODY,
    headlineMax: 60,
    textArea: "bottom",
    place: (h) => {
      const message = 1806 - h.message;
      return { headline: message - (h.message ? GAP : 0) - h.headline, message };
    },
  },
  // Logo on top, one big headline across the middle, the message near the bottom.
  "orta-baslik": {
    id: "orta-baslik",
    label: "Ortada büyük başlık, altta mesaj",
    source: "MTM Agro 2, 25 · Partner Agro 1, 27",
    logo: { x: 354, y: 187, width: 372, height: 77 },
    text: COLUMN,
    headline: { fontSize: 112, minFontSize: 72, lineHeight: 106, uppercase: true },
    message: BODY,
    headlineMax: 28,
    textArea: "center",
    place: (h) => ({
      headline: Math.round(960 - h.headline / 2),
      message: 1680 - h.message,
    }),
  },
  // The text on top, the logo small at the bottom as a signature.
  "alt-imza": {
    id: "alt-imza",
    label: "Üstte başlık ve mesaj, altta logo",
    source: "MTM Agro 21, 33 · Partner Agro 23",
    logo: { x: 378, y: 1727, width: 324, height: 67 },
    text: COLUMN,
    headline: HEAD,
    message: BODY,
    headlineMax: 60,
    textArea: "top",
    place: (h) => ({ headline: 231, message: 231 + h.headline + GAP }),
  },
};

/** The template each asked text area starts from. */
const BY_AREA: Record<OccasionTextArea, StoryTemplateId> = {
  top: "ust-orta",
  bottom: "alt-mesaj",
  center: "orta-baslik",
  none: "alt-imza",
};

/**
 * The story's template: the one for the asked text area; of N alternatives each gets the next
 * one, so the alternatives differ in layout too.
 */
export function storyTemplateFor(
  textArea: OccasionTextArea | undefined,
  variantIndex?: number | undefined,
): StoryTemplate {
  const first = STORY_TEMPLATE_IDS.indexOf(BY_AREA[textArea ?? "top"]);
  const step = Math.max(1, variantIndex ?? 1) - 1;
  const id = STORY_TEMPLATE_IDS[(first + step) % STORY_TEMPLATE_IDS.length] as StoryTemplateId;
  return STORY_TEMPLATES[id];
}

/**
 * A new special-day story with its AI photo, built from a template: the payload with the photo's
 * text area set to the template's, and the template. Null: designed the usual way (not a story,
 * no paid picture, a product, a revision, or no special day recognised).
 */
export function storyTemplateJob(
  payload: ContentGenerateJobInput,
  input: { contentType: string; imageSlot: string; productCount: number },
): { payload: ContentGenerateJobInput; template: StoryTemplate; pictureAssetId?: string } | null {
  const request = payload.slotImage;
  if (input.contentType !== "story") return null;
  // The owner chose the photo (one made in the chat): the same templates, the photo placed at once.
  const chosen = payload.picture;
  if (chosen) {
    if (payload.baseVersion !== undefined || input.productCount > 0) return null;
    return {
      payload,
      pictureAssetId: chosen.assetId,
      template: storyTemplateFor(
        chosen.occasion?.textArea,
        (payload.variants ?? 1) > 1 ? payload.variantIndex : 1,
      ),
    };
  }
  if (input.imageSlot !== "ai_generate") return null;
  if (request?.consented !== true || payload.baseVersion !== undefined) return null;
  if (input.productCount > 0) return null;
  const occasion = slotOccasion({ request, title: payload.title, productCount: 0 });
  if (!occasion) return null;
  const template = storyTemplateFor(
    occasion.textArea,
    (payload.variants ?? 1) > 1 ? payload.variantIndex : 1,
  );
  return {
    template,
    payload: {
      ...payload,
      slotImage: { ...request, occasion: { ...occasion, textArea: template.textArea } },
    },
  };
}

// --- the copy ------------------------------------------------------------------------------------

export interface StoryCopy {
  headline: string;
  message: string;
  caption: string;
  hashtags: string[];
}

export const storyCopySchema = {
  type: "object",
  additionalProperties: false,
  required: ["headline", "message", "caption", "hashtags"],
  properties: {
    headline: { type: "string" },
    message: { type: "string" },
    caption: { type: "string" },
    hashtags: { type: "array", items: { type: "string" } },
  },
} as const;

export function storyCopyPrompt(input: {
  brandName: string;
  occasion: string;
  title: string;
  brief: string;
  instructions: string | null;
  language: string;
  template: StoryTemplate;
  variant?: { index: number; count: number } | undefined;
}): string {
  const t = input.template;
  return [
    `Write the copy of ${asData(input.brandName)}'s Instagram story for a special day. Language: ${input.language}. The story is one photo with the brand logo, a headline and a short message on it.`,
    "",
    `- The day: ${asData(input.occasion)}`,
    `- Title: ${asData(input.title)}`,
    `- Brief: ${asData(input.brief)}`,
    input.instructions ? `- The owner's instructions: ${asData(input.instructions)}` : null,
    "",
    "Rules:",
    `- headline: at most ${t.headlineMax} characters, ${t.id === "orta-baslik" ? "one or two strong words or a very short line (it is set very large)" : "the day's greeting or its one-line message"}. If the brief or the instructions give the headline in quotes, use it as it is. No emoji, no hashtag, no full stop at the end.`,
    "- message: one or two sincere sentences, at most 150 characters, in the brand's voice; respectful and plain; never sales, product or campaign language on a religious, national, remembrance or grief day. An empty string when the headline says it all.",
    "- Correct Turkish spelling with its own letters (ç, ğ, ı, İ, ö, ş, ü).",
    "- caption: the post's caption (1–3 short sentences), hashtags: 3–6 fitting tags.",
    input.variant && input.variant.count > 1
      ? `- This is alternative ${input.variant.index} of ${input.variant.count}: word the headline and the message differently from an obvious first version.`
      : null,
    "",
    "Answer with the JSON object only.",
  ]
    .filter((l): l is string => l !== null)
    .join("\n");
}

const clip = (text: string, max: number) => {
  const t = text.replace(/\s+/g, " ").trim();
  if (t.length <= max) return t;
  const cut = t.slice(0, max + 1);
  const at = cut.lastIndexOf(" ");
  return (at > max * 0.5 ? cut.slice(0, at) : t.slice(0, max)).replace(/[,;:–-]+$/, "").trim();
};

export function readStoryCopy(raw: unknown, template: StoryTemplate, fallback: string): StoryCopy {
  const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const str = (v: unknown) => (typeof v === "string" ? v : "");
  let headline = clip(str(r.headline).replace(/[.]+$/, ""), template.headlineMax) || fallback;
  if (template.headline.uppercase) headline = headline.toLocaleUpperCase("tr-TR");
  return {
    headline,
    message: clip(str(r.message), 170),
    caption: str(r.caption).trim().slice(0, 2_000),
    hashtags: normalizeHashtags(
      Array.isArray(r.hashtags) ? r.hashtags.filter((h): h is string => typeof h === "string") : [],
    ),
  };
}

// --- the layers ----------------------------------------------------------------------------------

export const STORY_LAYER = {
  picture: "Fotoğraf",
  logo: "Logo",
  headline: "Başlık",
  message: "Mesaj",
} as const;
/** The quiet tint of the photo's area until the photo is in (a calm dusk grey). */
export const STORY_PICTURE_PLACEHOLDER = "#4B5560";
const TEXT_COLOR = "#FFFFFF";

/** The story's layers for one `create_nodes` on the slide frame, bottom first. */
export function storyLayerNodes(
  template: StoryTemplate,
  copy: Pick<StoryCopy, "headline" | "message">,
  options: { fontFamily: string; logoAssetId: string | null; pictureAssetId?: string | undefined },
): Record<string, unknown>[] {
  const at = template.place({
    headline: Math.round(template.headline.fontSize * (template.headline.lineHeight / 100)),
    message: copy.message
      ? Math.round(template.message.fontSize * (template.message.lineHeight / 100)) * 2
      : 0,
  });
  const text = (
    name: string,
    characters: string,
    y: number,
    bold: boolean,
    size: number,
    lh: number,
  ) => ({
    type: "TEXT",
    name,
    characters,
    x: template.text.x,
    y,
    width: template.text.width,
    fontFamily: options.fontFamily,
    fontStyle: bold ? "Bold" : "Regular",
    fontSize: size,
    lineHeight: `${lh}%`,
    textAlignHorizontal: "CENTER",
    textAutoResize: "HEIGHT",
    fills: TEXT_COLOR,
  });
  const nodes: Record<string, unknown>[] = [
    {
      type: "RECTANGLE",
      name: options.pictureAssetId ? STORY_LAYER.picture : AI_PICTURE_LAYER,
      x: 0,
      y: 0,
      width: STORY_WIDTH,
      height: STORY_HEIGHT,
      ...(options.pictureAssetId
        ? { image: { assetId: options.pictureAssetId, scaleMode: "FILL" } }
        : { fills: STORY_PICTURE_PLACEHOLDER }),
    },
  ];
  if (options.logoAssetId)
    nodes.push({
      type: "RECTANGLE",
      name: STORY_LAYER.logo,
      ...template.logo,
      image: { assetId: options.logoAssetId, scaleMode: "FIT", fitLayer: "center" },
    });
  nodes.push(
    text(
      STORY_LAYER.headline,
      copy.headline,
      at.headline,
      true,
      template.headline.fontSize,
      template.headline.lineHeight,
    ),
  );
  if (copy.message)
    nodes.push(
      text(
        STORY_LAYER.message,
        copy.message,
        at.message,
        false,
        template.message.fontSize,
        template.message.lineHeight,
      ),
    );
  return nodes;
}

/** The brand's own logo for a photo (dark) background; null when the kit has none. */
export function storyLogo(brand: BrandContext): string | null {
  const logos = templateLogos(brand);
  const own = logos.find((l) => !isProfileLogo(l)) ?? logos[0];
  return own ? logoFor(logos, own.assetId, "dark") : null;
}

export interface StoryTemplateInput {
  ctx: JobContext;
  deps: ContentGenerateDeps;
  payload: ContentGenerateJobInput;
  content: Content;
  brand: BrandContext;
  template: StoryTemplate;
  title: string;
  brief: string;
  occasion: string;
  /** The photo the owner chose (absent: the AI photo's area is left for the image line). */
  pictureAssetId?: string | undefined;
  platforms: readonly Platform[];
  open(input: OpenSessionInput): Promise<CanvasSession>;
  ask(label: string, blocks: ClaudeContentBlock[], schema: object): Promise<unknown>;
}

export interface StoryTemplateResult {
  version: number;
  copy: StoryCopy;
  canvasJobId: string;
  problems: string[];
}

const slideLayers = (check: { slides: Record<string, unknown>[] }): unknown[] => {
  const layers = check.slides[0]?.layers;
  return Array.isArray(layers) ? layers : [];
};

/** The template story on the canvas, stored as the post's generated version. */
export async function buildTemplateStory(input: StoryTemplateInput): Promise<StoryTemplateResult> {
  const { ctx, deps, payload, content, brand, template } = input;
  ctx.progress(0.15, "Story metni yazılıyor");
  const variants = payload.variants ?? 1;
  const raw = await input.ask(
    "story-content",
    [
      {
        type: "text",
        text: storyCopyPrompt({
          brandName: brand.brand.name,
          occasion: input.occasion,
          title: input.title,
          brief: input.brief,
          instructions: payload.instructions ?? null,
          language: brand.brand.defaultLanguage,
          template,
          variant:
            variants > 1 && payload.variantIndex
              ? { index: payload.variantIndex, count: variants }
              : undefined,
        }),
      },
    ],
    storyCopySchema,
  );
  const copy = readStoryCopy(raw, template, input.occasion);
  const finished = finishCaption(brand, captionWithHashtags(copy.caption, copy.hashtags)).caption;
  if (finished && finished !== content.caption)
    await rememberCaption(deps.stateDir, ctx.jobId, finished);

  ctx.progress(0.4, "Story şablonu tuvalde kuruluyor");
  const session = await input.open({
    baseVersion: content.currentVersion?.version ?? null,
    slides: 1,
    minSlides: 1,
    maxSlides: 1,
    width: STORY_WIDTH,
    height: STORY_HEIGHT,
    platforms: input.platforms,
    generateJobId: ctx.jobId,
    idleMs: 5 * 60_000,
  });
  try {
    const frameId = session.frameIds[0] ?? "frame:1";
    const made = await session.call("create_nodes", {
      parentId: frameId,
      nodes: storyLayerNodes(template, copy, {
        fontFamily: displayFont(brand),
        logoAssetId: storyLogo(brand),
        pictureAssetId: input.pictureAssetId,
      }),
    });
    if (!made.ok)
      throw new Error(
        `Story şablonu tuvalde kurulamadı: ${made.content
          .map((c) => (c.type === "text" ? c.text : ""))
          .join(" ")
          .slice(0, 600)}`,
      );

    // The texts on their real heights; a headline that runs long is set smaller.
    const problems: string[] = [];
    let size = template.headline.fontSize;
    for (let pass = 0; pass < 5; pass++) {
      const layers = seenLayers(slideLayers(await session.check()));
      const head = layers.find((l) => l.name === STORY_LAYER.headline);
      const body = layers.find((l) => l.name === STORY_LAYER.message);
      if (!head) break;
      const most = template.id === "orta-baslik" ? 3 : 2;
      if ((head.lines ?? 1) > most && size > template.headline.minFontSize) {
        size = Math.max(template.headline.minFontSize, Math.floor(size * 0.88));
        const r = await session.call("update_nodes", {
          updates: [{ nodeId: head.id, fontSize: size }],
        });
        if (!r.ok) break;
        continue;
      }
      const at = template.place({
        headline: head.box.height,
        message: body?.box.height ?? 0,
      });
      const updates = [
        { nodeId: head.id, y: at.headline },
        ...(body ? [{ nodeId: body.id, y: at.message }] : []),
      ].filter((u, i) => Math.abs(u.y - ((i === 0 ? head : body)?.box.y ?? u.y)) >= 1);
      if (updates.length) {
        const r = await session.call("update_nodes", { updates });
        if (!r.ok) problems.push("Metinler yerine oturtulamadı (Wecra güncellemeyi uygulamadı).");
      }
      break;
    }

    ctx.progress(0.8, "Tasarım kaydediliyor");
    const committed = await session.commit({
      note: `Özel gün story'si şablonla kuruldu (${template.label}).`,
      ...(payload.conversationId ? { conversationId: payload.conversationId } : {}),
    });
    return { version: committed.version, copy, canvasJobId: session.openJobId, problems };
  } finally {
    await session.close();
  }
}
