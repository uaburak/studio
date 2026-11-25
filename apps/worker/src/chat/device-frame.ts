/**
 * The chat's device frame (plan Faz C): `generate_post` / `revise_post` take a `deviceFrame`
 * the agent fills from the owner's words and attachments ("cihaz çerçevesi kullan", "telefon
 * içinde göster", "iPad çerçevesiyle", "çerçeveyi gümüş yap", "çerçeveyi kaldır"); it becomes the
 * generation's `ContentGeneratePayload.deviceFrame` (`DeviceFrameRequest`), which every engine
 * honours (worker generate/device-request.ts).
 *
 * The owner's own message is read too, so an explicit request is never lost when the agent
 * leaves the field out or half filled: the words name the requirement, the model, the colour
 * (Turkish colour names → Apple's) and the orientation; the message's image attachments are the
 * screens when the owner refers to them or they are clearly app screenshots. The agent's explicit
 * values win; the words only fill what it left out.
 */
import { type DeviceFrameRequest, MAX_DEVICE_SCREENSHOTS } from "@studio/contract";
import {
  DEVICE_FRAMES,
  deviceColourWord,
  deviceFrameCatalogue,
  findDeviceFrame,
} from "@studio/design-kit/device-frames";
import { z } from "zod";

/** The owner's message that started this turn (its words and attachments). */
export interface OwnerMessage {
  text: string;
  attachments: readonly {
    assetId: string;
    alias?: string | undefined;
    mimeType: string;
    filename?: string | null | undefined;
    width?: number | null | undefined;
    height?: number | null | undefined;
  }[];
}

/** The tool input (JSON schema for the model; parsed with `DeviceFrameInput`). */
export const DEVICE_FRAME_INPUT_SCHEMA = {
  type: "object",
  description:
    'Cihaz çerçevesi (Apple\'ın resmî iPhone / iPad çerçevesi içinde uygulama ekran görüntüsü). Kullanıcı "cihaz çerçevesi kullan", "telefon içinde göster", "iPad çerçevesiyle", "iPhone\'da göster" dediyse `required: true` ZORUNLU (çerçevesiz post üretilmez); "çerçeveyi kaldır", "çerçevesiz" dediyse `required: false`. Kullanıcı çerçeveden söz etmediyse bu alanı hiç verme (markanın serisi gerektiriyorsa Studio kendisi ekler).',
  properties: {
    required: {
      type: "boolean",
      description: "true: çerçeve kullanılmalı; false: kullanıcı çerçeve istemiyor / kaldırılsın.",
    },
    model: {
      type: "string",
      description:
        'Kullanıcı söylediyse: "iPhone 18 Pro" (varsayılan), "iPhone 18 Pro Max", "iPad Pro 11", "iPad Pro 13". iPad dediyse iPad yaz.',
    },
    colour: {
      type: "string",
      description:
        "Kullanıcı söylediyse renk (Türkçe olabilir): siyah → Black (varsayılan), gümüş → Silver, buz mavisi → Glacier, bordo → Burgundy, uzay siyahı → Space Black (iPad).",
    },
    orientation: {
      type: "string",
      enum: ["portrait", "landscape"],
      description: "dikey → portrait (varsayılan), yatay → landscape.",
    },
    screenshots: {
      type: "array",
      items: { type: "string" },
      description:
        "Kullanıcı sohbete ekran görüntüsü eklediyse ve onları çerçevede istiyorsa (ya da ek açıkça bir uygulama ekranıysa): o eklerin @takma adları, sırasıyla (karusel: slayt başına biri). Boşsa markanın medyasındaki en iyi ekran görüntüsü kullanılır.",
    },
  },
  required: ["required"],
} as const;

export const DeviceFrameInput = z.object({
  required: z.boolean().default(true),
  model: z.string().trim().max(80).optional(),
  colour: z.string().trim().max(40).optional(),
  orientation: z.string().trim().max(20).optional(),
  screenshots: z.array(z.string().trim().min(1)).max(MAX_DEVICE_SCREENSHOTS).optional(),
});
export type DeviceFrameInput = z.infer<typeof DeviceFrameInput>;

// --- the owner's words ----------------------------------------------------------------------

export interface DeviceFrameWords {
  required: boolean;
  model?: string;
  colour?: string;
  orientation?: "portrait" | "landscape";
  /** The words refer to pictures ("ekran görüntülerini", "bunları", "ekteki"). */
  mentionsScreens: boolean;
}

const lower = (s: string) => s.toLocaleLowerCase("tr");
const tokens = (s: string) =>
  lower(s)
    .split(/[^\p{L}\p{N}"”]+/u)
    .filter(Boolean);

const DEVICE_WORD = /^(cihaz|telefon|iphone|ipad|tablet|mobil)/;
const FRAME_WORD =
  /^(çerçeve|cerceve|mockup|maket|kasa|içinde|icinde|içine|icine|ekranında|ekraninda)/;
const REMOVE =
  /(çerçeve|cerceve|mockup|maket|telefon|cihaz)\p{L}*\s+(\p{L}+\s+)?(kaldır|kaldir|çıkar|cikar|sil|olmasın|olmasin|istemiyorum|kullanma)|çerçevesiz|cercevesiz|telefonsuz|cihazsız/u;
const SCREENS =
  /ekran\s*(görüntü|goruntu|resm|alıntı)|screen\s*shot|screenshot|\bss\b|ekteki|ekte|eklediğim|ekledigim|attığım|attigim|gönderdiğim|gonderdigim|bunlar|bunu|şunları|bu\s+(görsel|gorsel|ekran|resim|foto)/u;

/** Apple's model for the words (null: none named). */
function modelOf(text: string): string | null {
  if (/ipad|tablet/.test(text))
    return /\b13\b|13["”]|13 inç|13 inc/.test(text) ? 'iPad Pro (M5) 13"' : 'iPad Pro (M5) 11"';
  if (/pro\s*max|promax/.test(text)) return "iPhone 18 Pro Max";
  if (/iphone/.test(text)) return "iPhone 18 Pro";
  return null;
}

/** Apple's colour for the words (null: none named). Longest phrases first. */
function colourOf(text: string): string | null {
  if (/uzay\s*(siyah|gri)|space\s*black/.test(text)) return "Space Black";
  if (/buz\s*mavi|glacier|mavi/.test(text)) return "Glacier";
  if (/gümüş|gumus|silver|beyaz/.test(text)) return "Silver";
  if (/bordo|burgundy|kırmızı|kirmizi/.test(text)) return "Burgundy";
  if (/siyah|black|\bkara\b/.test(text)) return "Black";
  return null;
}

/**
 * A device frame the owner's words ask for (or ask to remove), else null. `hasDevice`: the post
 * already shows one (a revision): then "çerçeve" alone means it ("çerçeveyi gümüş yap").
 */
export function deviceFrameFromWords(
  text: string,
  options: { hasDevice?: boolean } = {},
): DeviceFrameWords | null {
  const t = lower(text);
  if (!t.trim()) return null;
  const mentionsScreens = SCREENS.test(t);
  const words = tokens(t);
  const deviceAt = words.flatMap((w, i) => (DEVICE_WORD.test(w) ? [i] : []));
  const frameAt = words.flatMap((w, i) => (FRAME_WORD.test(w) ? [i] : []));
  const near = deviceAt.some((d) => frameAt.some((f) => Math.abs(f - d) <= 4));
  const frameOnly = options.hasDevice && words.some((w) => /^(çerçeve|cerceve|kasa)/.test(w));
  if (REMOVE.test(t) && (near || frameOnly || /çerçevesiz|cercevesiz|telefonsuz|cihazsız/.test(t)))
    return { required: false, mentionsScreens };
  if (!near && !frameOnly) return null;
  // Model, colour and orientation only from the words around the request ("beyaz arka plan"
  // elsewhere in the brief is not the bezel's colour).
  const anchors = [
    ...deviceAt,
    ...words.flatMap((w, i) => (/^(çerçeve|cerceve|kasa)/.test(w) ? [i] : [])),
  ];
  const around = words.filter((_, i) => anchors.some((a) => Math.abs(a - i) <= 4)).join(" ");
  const model = modelOf(around);
  const colour = colourOf(around);
  const orientation = /yatay|landscape/.test(around)
    ? "landscape"
    : /dikey|portrait/.test(around)
      ? "portrait"
      : undefined;
  return {
    required: true,
    ...(model ? { model } : {}),
    ...(colour ? { colour } : {}),
    ...(orientation ? { orientation } : {}),
    mentionsScreens,
  };
}

/** An attachment that looks like an app screenshot (its name, or a phone-screen PNG's shape). */
export function looksLikeScreenshot(a: OwnerMessage["attachments"][number]): boolean {
  if (!/^image\/(png|jpeg|webp)/.test(a.mimeType)) return false;
  if (
    /(screen ?shot|ekran (resmi|görüntüsü|goruntusu)|simulator|IMG_\d+\.png$)/i.test(
      a.filename ?? "",
    )
  )
    return true;
  if (!a.width || !a.height) return false;
  const short = Math.min(a.width, a.height) / Math.max(a.width, a.height);
  return /png/.test(a.mimeType) && short >= 0.42 && short <= 0.5;
}

const orientationOf = (v: string | undefined): "portrait" | "landscape" | undefined => {
  if (!v) return undefined;
  const t = lower(v);
  if (/^(landscape|yatay|horizontal)/.test(t)) return "landscape";
  if (/^(portrait|dikey|vertical)/.test(t)) return "portrait";
  return undefined;
};

/**
 * The generation's `deviceFrame` from the agent's input and the owner's message (see the top),
 * or undefined when neither asks for (or removes) a frame. Throws (Turkish, for the agent) when
 * the model / colour names no bezel Apple makes, or a screenshot reference does not resolve.
 */
export async function resolveDeviceFrameRequest(
  input: DeviceFrameInput | undefined,
  context: {
    owner?: OwnerMessage | null | undefined;
    /** The post already shows a device (a revision). */
    hasDevice?: boolean;
    /** `@alias` or an asset id → the asset id. */
    resolveScreenshot: (ref: string) => Promise<string>;
  },
): Promise<DeviceFrameRequest | undefined> {
  const owner = context.owner ?? null;
  const words = owner
    ? deviceFrameFromWords(owner.text, { hasDevice: Boolean(context.hasDevice) })
    : null;
  if (!input && !words) return undefined;
  const required = input ? input.required : (words as DeviceFrameWords).required;
  if (!required) return { required: false, source: "owner" };
  // The agent's values win; the owner's words fill what it left out (same requirement only).
  const fill = words?.required ? words : null;
  const model = input?.model || fill?.model;
  const colour = input?.colour || fill?.colour;
  const orientation = orientationOf(input?.orientation) ?? fill?.orientation;
  const screenshotAssetIds: string[] = [];
  for (const ref of input?.screenshots ?? []) {
    const id = await context.resolveScreenshot(ref);
    if (!screenshotAssetIds.includes(id)) screenshotAssetIds.push(id);
  }
  if (!screenshotAssetIds.length && owner) {
    // The owner's attached screens: when the words point at them, or they are clearly screens.
    const images = owner.attachments.filter((a) => /^image\/(png|jpeg|webp)/.test(a.mimeType));
    const screens = words?.mentionsScreens ? images : images.filter(looksLikeScreenshot);
    for (const a of screens.slice(0, MAX_DEVICE_SCREENSHOTS))
      if (!screenshotAssetIds.includes(a.assetId)) screenshotAssetIds.push(a.assetId);
  }
  const found = findDeviceFrame({ model, colour, orientation }, DEVICE_FRAMES);
  // A colour the model is not made in is refused, never swapped for a near one ("uzay siyahı"
  // iPhone is not a Black one); "siyah" iPad is its Space Black.
  const wanted = colour ? deviceColourWord(colour) : null;
  const frame = found && wanted && !found.colour.toLowerCase().includes(wanted) ? null : found;
  if (!frame)
    throw new Error(
      `Böyle bir cihaz çerçevesi yok (${[model, colour && deviceColourWord(colour)].filter(Boolean).join(", ")}). Var olanlar: ${deviceFrameCatalogue(DEVICE_FRAMES).join("; ")}. Kullanıcıya söyle ve var olanlardan birini öner.`,
    );
  return {
    required: true,
    ...(model ? { model: frame.model } : {}),
    ...(colour ? { colour: frame.colour } : {}),
    ...(orientation ? { orientation } : {}),
    ...(screenshotAssetIds.length ? { screenshotAssetIds } : {}),
    source: "owner",
  };
}

/** A short Turkish line for the tool result (the agent tells the owner). */
export function deviceFrameSummary(request: DeviceFrameRequest | undefined): string | undefined {
  if (!request) return undefined;
  if (!request.required) return "cihaz çerçevesi kullanılmayacak";
  const parts = [
    request.model ?? "iPhone 18 Pro",
    request.colour ?? (request.model?.startsWith("iPad") ? "Silver" : "Black"),
  ];
  if (request.orientation === "landscape") parts.push("yatay");
  const screens = request.screenshotAssetIds?.length
    ? `${request.screenshotAssetIds.length} ekran görüntüsü (sohbetteki)`
    : "markanın ekran görüntüsü";
  return `cihaz çerçevesi: ${parts.join(", ")}; ${screens}`;
}
