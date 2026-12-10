/**
 * Special-day story pictures (özel gün hikâyeleri): the house base prompt for the Gemini image
 * model, merged with the owner's own request.
 *
 * Distilled from the agency's real special-day stories (Figma "wecra.co" → Story pages, MTM Agro
 * and Partner Agro, 2025–2026): only the PICTURE is generated; the headline, the short message
 * and the logo are set afterwards in Wecra / Figma. So the picture is one full-bleed 9:16
 * photograph with NO text at all, and it leaves calm, low-detail room where the logo (top,
 * centred, ~8–14 % from the top) and the headline + 2–4 line message go.
 *
 * What those stories share:
 * - one strong, symbolic subject per story (a raised fist over a wheat field for 1 Mayıs, a hand
 *   holding an old photo of the Bandırma ferry over the sea for 19 Mayıs, an Ottoman lantern on
 *   deep navy for Mevlid Kandili, Atatürk walking alone through fog for 10 Kasım, a flooded
 *   greenhouse alley for a flood, a burning forest at night for wildfires);
 * - cinematic, editorial, photo-real look (full-frame camera, natural light, gentle depth of
 *   field, subtle film grain), never cartoon, clip-art or glossy 3D;
 * - the palette follows the day: solemn days are black-and-white / desaturated with fog and
 *   lots of empty space, religious days warm gold or deep navy with soft glow, national days the
 *   flag's red and white with heroic light, social days warm and natural, disasters documentary
 *   and restrained;
 * - the brand's world (fields, soil, wheat, greenhouses, farmers' hands) appears where it fits
 *   the day naturally — never forced, never a product.
 *
 * The owner's request wins on WHAT the picture shows; the base keeps the format (9:16, no text,
 * room for the text and the logo) unless the request explicitly says otherwise.
 */
import type { OccasionTextArea, OccasionTone } from "@studio/contract";

export interface SpecialDayImageInput {
  /** The day, as the owner / the plan names it ("10 Kasım", "Kurban Bayramı", "Sel felaketi"). */
  occasion: string;
  /** The owner's own wish for this picture; empty = the base picks the scene. */
  request?: string | null | undefined;
  /** The day's mood; absent = inferred from the name. */
  tone?: OccasionTone | null | undefined;
  /** Where the headline + message will sit on the story (default `top`). */
  textArea?: OccasionTextArea | null | undefined;
  /** The brand's world in a few words ("tarım ilaçları ve gübre"); optional. */
  brandWorld?: string | null | undefined;
  /** A style the owner asked for this picture ("vintage"); applied to light and grading. */
  style?: string | null | undefined;
  aspectRatio?: string | null | undefined;
  /** One of N alternatives of the same story: each gets its own take on the day. */
  variant?: { index: number; count: number } | null | undefined;
}

/**
 * The moods whose picture is the day's own symbol alone: the brand's world stays out
 * (2026-12-10, Burak: three Regaip Kandili alternatives all came out as wheat fields because the
 * brand world "tarım" was echoed; "kandil ya bu").
 */
const BRAND_FREE_TONES: ReadonlySet<OccasionTone> = new Set(["dini", "anma", "yas", "milli"]);

/** How the alternatives of one story differ: a different take per index, cycling. */
const VARIANT_TAKES = [
  "a close, intimate still life of the day's main symbol, filling the lower two thirds of the frame",
  "a wide, atmospheric scene: the day's architecture or landscape in silhouette, in the day's own light",
  "a detail study of a second symbol of the day (an object, a pair of hands, a texture), in a different dominant colour of the day's palette",
  "minimal: one small symbol of the day in a large, calm negative space",
  "hands and a gesture of the day (lighting, holding, offering, praying), seen close, faces out of frame",
  "seen from above: the day's objects laid on a table or a cloth, in soft window light",
  "through a frame (a window, an arch, a doorway): the day's scene seen from inside, deep perspective",
  "the day's light itself: reflections, glow and bokeh around one sharp symbol, at night or at dusk",
] as const;

/** The house rules every special-day story picture follows. */
export const SPECIAL_DAY_BASE = [
  "You are creating the BACKGROUND PICTURE of a Turkish brand's Instagram story for a special day (bayram, anma günü, kandil, toplumsal gün or a shared moment of grief).",
  "Only the picture is generated here. The headline, the short message and the brand logo are added later by a designer, on top of this picture.",
  "",
  "FORMAT",
  "- One single full-bleed photograph filling the whole vertical frame. No borders, frames, split screens, collages, mock-ups or phone UI.",
  "- ABSOLUTELY NO TEXT in the picture: no letters, words, numbers, dates, signatures, calligraphy, hashtags, logos, watermarks, emblems with writing, banners or signs with writing.",
  "",
  "LOOK",
  "- Cinematic, editorial, photo-real: shot on a full-frame camera with a prime lens, natural and motivated light, gentle depth of field, subtle film grain, refined colour grading. Premium agency quality, like an award-winning poster photograph.",
  "- ONE strong, symbolic subject that tells the day at a glance (a gesture, an object, a silhouette, a landscape). Simple, uncluttered composition; nothing competes with it.",
  "- Emotion over decoration: sincere, dignified, never kitsch, never cartoon, clip-art, glossy 3D render, sticker or stock-photo cheesiness. No confetti or glitter unless it is a celebration and the request asks for it.",
  "- Restrained palette dominated by one colour mood that fits the day (see MOOD). Rich blacks, soft highlights, no oversaturation, no HDR halos.",
  "- People, when present: real, natural and anatomically correct (hands with five fingers, natural faces), candid rather than posed. Prefer hands, silhouettes, backs, profiles or people seen from a distance when a face is not essential.",
  "- Turkish symbols must be correct: the Turkish flag is pure red with a white crescent and a white five-pointed star outside the crescent's opening, nothing else on it. Mosques, minarets and lanterns are Ottoman / Turkish in style.",
  "- Atatürk, when the day calls for him: historically accurate (1920s–1930s clothing, uniform or suit, kalpak or fedora as fitting), dignified and respectful, never caricatured; silhouettes, profiles, a back view or a figure in the distance work well.",
  "- Disasters and loss: documentary, respectful, restrained. Show the place and its mood (ruins, flood water, smoke, an empty field), never injured or dead bodies, blood or sensational panic.",
].join("\n");

/** Per-mood art direction (palette, light, typical symbols). */
export const SPECIAL_DAY_MOOD: Record<OccasionTone, string> = {
  milli:
    "National day (millî bayram): proud, heroic, measured. Crisp blue sky or warm golden-hour light, the Turkish flag's red and white as the dominant colours (a waving flag, red cloth, a red-and-white sky), historic scenes, Atatürk respectfully when fitting. Epic but clean, never a crowded collage.",
  kutlama:
    "Celebration: warm, hopeful, bright. Soft daylight or golden hour, light and airy palette, one joyful symbol (children, a little flag in a hand, a bouquet, a sunrise over fields).",
  dini: "Religious day (bayram, kandil, Ramazan): serene, spiritual, elegant and quiet. Either a warm cream / soft gold palette with delicate light, or a deep navy night with a warm glowing light source. Symbols: an Ottoman lantern, a crescent moon, mosque domes and minarets in silhouette, prayer beads, dates, soft geometric Islamic patterns as texture. No people's faces needed; never humour.",
  anma: "Remembrance day (anma): solemn, quiet, dignified. Black-and-white or strongly desaturated, fog or mist, overcast soft light, a lone figure or a single symbol in a vast empty space, lots of calm negative space. No bright colours except, at most, a muted touch of flag red.",
  yas: "Grief / disaster / condolence (geçmiş olsun, başsağlığı): documentary photojournalism realism, muted and respectful. Overcast or night light, the affected place itself (flooded greenhouses and fields, a burning forest at night, ruins under a grey sky, a dark flag at half-light). Empathy, not spectacle.",
  ticari:
    "Brand or commercial moment: premium, clean and confident. Polished studio or architectural light, controlled palette, the brand's world shown in an aspirational way.",
  farkindalik:
    "Awareness day: thoughtful and hopeful, natural light, one clear symbol of the cause (a seedling in soil, a drop of water, a bee on a flower, an open book), calm and informative mood.",
};

/** Where the designer puts the headline and message: the picture leaves that room calm. */
export const TEXT_AREA_RULE: Record<OccasionTextArea, string> = {
  top: "LAYOUT FOR THE TEXT: keep the TOP ~40 % of the frame calm and low-detail (open sky, fog, a soft plain wall, gentle gradient or blurred background) so a logo (top centre) and a centred headline with a short 2–4 line message can sit on it legibly. Place the main subject in the middle and lower part of the frame. Keep the bottom ~6 % free of important detail.",
  center:
    "LAYOUT FOR THE TEXT: keep a calm, low-detail band across the MIDDLE of the frame (roughly 35–60 % of the height) for a large centred headline; place the subject's visual weight above or below that band, and keep the top ~12 % calm for a small logo.",
  bottom:
    "LAYOUT FOR THE TEXT: keep the BOTTOM ~35 % of the frame dark or calm and low-detail (ground in shadow, water, smoke, soft vignette) so a centred headline and a short message can sit on it legibly; keep the top ~12 % calm for a small logo. Place the subject in the upper and middle part of the frame.",
  none: "LAYOUT FOR THE TEXT: the story carries only a small logo; keep the top ~12 % calm for it and let the subject fill the frame.",
};

/** Scene ideas for the days the agency makes stories for most (used when no request is given). */
const DAY_IDEAS: ReadonlyArray<{ match: RegExp; idea: string; tone: OccasionTone }> = [
  {
    match: /10\s*kas[ıi]m|atat[üu]rk'?[üu]\s*anma\s*g[üu]n[üu]/,
    tone: "anma",
    idea: "Atatürk in a long dark coat and fedora walking alone through a misty field, or standing in the distance before Anıtkabir in fog; black-and-white, vast empty sky.",
  },
  {
    match: /29\s*ekim|cumhuriyet/,
    tone: "milli",
    idea: "Atatürk in profile against a deep red, softly glowing crescent-and-star light, or striding forward with a red flag motion blur; bold red and black with clean negative space.",
  },
  {
    match: /30\s*a[gğ]ustos|zafer\s*bayram/,
    tone: "milli",
    idea: "Atatürk in field uniform and kalpak before a huge waving Turkish flag under a clear blue sky, or a lone officer seen from behind facing towering white clouds.",
  },
  {
    match: /19\s*may[ıi]s|gen[cç]lik\s*ve\s*spor/,
    tone: "milli",
    idea: "A hand holding an old sepia photograph of the Bandırma steamship over a stormy Black Sea at dawn, the photo lined up with the real horizon.",
  },
  {
    match: /23\s*nisan|[cç]ocuk\s*bayram/,
    tone: "kutlama",
    idea: "A child's hand holding a small paper Turkish flag on a wooden stick, warm morning light, a soft classroom or home in the blurred background.",
  },
  {
    match: /18\s*mart|[cç]anakkale/,
    tone: "anma",
    idea: "The Çanakkale memorial or the Gallipoli straits at dusk under smoke and dramatic warm-dark clouds, soldiers' silhouettes in the trenches, painterly cinematic grain.",
  },
  {
    match: /15\s*temmuz|demokrasi/,
    tone: "milli",
    idea: "The 15 Temmuz Şehitler Köprüsü over the Bosphorus in black-and-white, or a large Turkish flag rising out of white clouds on a pale background.",
  },
  {
    match: /6\s*[şs]ubat|deprem/,
    tone: "yas",
    idea: "A stopped wall clock lying in earthquake rubble under a dark grey sky, black-and-white, a lone figure far in the ruins.",
  },
  {
    match: /1\s*may[ıi]s|emek\s*ve\s*dayan/,
    tone: "kutlama",
    idea: "A farmer's weathered raised fist above a golden wheat field at sunset, or two cupped hands holding dark soil with a young green sprout in soft mist.",
  },
  {
    match: /ramazan\s*ay|ramazan['’]?[ıi]n\s*ba[şs]|ho[şs]\s*geldin/,
    tone: "dini",
    idea: "A glowing golden crescent and an ornate Ottoman lantern on a cream background with delicate gold geometric patterns, dates and prayer beads as quiet details.",
  },
  {
    match: /ramazan\s*bayram|[şs]eker\s*bayram/,
    tone: "dini",
    idea: "Soft morning light over green rolling fields with a single golden wheat ear in the foreground, airy cream sky; or a table of Turkish delight and tea glasses in warm festive light.",
  },
  {
    match: /kurban\s*bayram/,
    tone: "dini",
    idea: "A herd of sheep on a golden hillside at sunset with warm amber haze, or a close warm-toned texture of wool and wheat in honey-gold light.",
  },
  {
    match: /kandil|kadir\s*gece|mira[cç]|berat|regaip|mevlid/,
    tone: "dini",
    idea: "An ornate brass Ottoman lantern glowing warmly, hanging in a deep navy night with faint geometric Islamic patterns and soft bokeh; or a mosque dome and minarets in silhouette under a starry sky.",
  },
  {
    match: /anneler\s*g[üu]n/,
    tone: "kutlama",
    idea: "Two hands raising a fresh bouquet of pink roses and daisies against a bright turquoise sky, or a mother and child walking through a field in warm light.",
  },
  {
    match: /babalar\s*g[üu]n/,
    tone: "kutlama",
    idea: "A father and his little son walking hand in hand between young corn rows at golden hour, the boy holding a toy tractor.",
  },
  {
    match: /[öo][ğg]retmenler\s*g[üu]n/,
    tone: "kutlama",
    idea: "A sunlit old classroom with a chalkboard and wooden desks, soft window light; Atatürk as the head teacher writing letters on the board when fitting.",
  },
  {
    match: /[cç]ift[cç]iler\s*g[üu]n|d[üu]nya\s*g[ıi]da|toprak\s*g[üu]n/,
    tone: "farkindalik",
    idea: "A farmer's hands holding rich dark soil with a seedling at sunrise over wide green fields.",
  },
  {
    match: /y[ıi]lba[şs][ıi]|yeni\s*y[ıi]l/,
    tone: "kutlama",
    idea: "A quiet snowy field at blue hour with warm string lights glowing on a single farmhouse or tree, calm and elegant.",
  },
  {
    match: /yang[ıi]n/,
    tone: "yas",
    idea: "A forest burning at night, tall pines in silhouette against orange flames and heavy smoke, seen from a respectful distance.",
  },
  {
    match: /(?<!\p{L})sel(?!\p{L})|ta[şs]k[ıi]n/u,
    tone: "yas",
    idea: "A long alley of flooded greenhouses under an overcast sky, muddy water reflecting the clouds, mountains in the distance.",
  },
];

/** The day's scene idea and mood from its name, when it is one of the known days. */
export function knownDay(occasion: string): { idea: string; tone: OccasionTone } | null {
  const n = occasion.toLocaleLowerCase("tr");
  for (const d of DAY_IDEAS) if (d.match.test(n)) return { idea: d.idea, tone: d.tone };
  return null;
}

/** The day's mood: the asked one, else the known day's, else a guess from its words. */
export function occasionTone(occasion: string, tone?: OccasionTone | null): OccasionTone {
  if (tone) return tone;
  const known = knownDay(occasion);
  if (known) return known.tone;
  const n = occasion.toLocaleLowerCase("tr");
  if (
    /ge[cç]mi[şs]\s*olsun|ba[şs]sa[gğ]l|vefat|[şs]ehit|kaza|afet|felaket|deprem|yang[ıi]n|(?<!\p{L})sel(?!\p{L})/u.test(
      n,
    )
  )
    return "yas";
  if (/anma|an[ıi]yoruz|unutma/.test(n)) return "anma";
  if (/bayram|kandil|ramazan|hicri|a[şs]ure|cuma/.test(n)) return "dini";
  if (/y[ıi]l\s*d[öo]n[üu]m|ya[şs][ıi]nda|yeni\s*marka|lansman/.test(n)) return "ticari";
  if (/d[üu]nya .* g[üu]n|fark[ıi]ndal/.test(n)) return "farkindalik";
  return "kutlama";
}

/**
 * The full prompt for one special-day story picture: the house base, the day's mood, the text
 * room, the owner's request (which decides the scene), and the day's default idea only when the
 * owner asked for nothing specific.
 */
export function buildSpecialDayImagePrompt(input: SpecialDayImageInput): string {
  const occasion = input.occasion.trim();
  const tone = occasionTone(occasion, input.tone ?? null);
  const area: OccasionTextArea = input.textArea ?? "top";
  const request = input.request?.trim() ?? "";
  const known = knownDay(occasion);
  const vertical = !input.aspectRatio || input.aspectRatio === "9:16";

  const subject = request
    ? [
        "OWNER'S REQUEST (highest priority — it decides the subject, the scene, the mood details and anything it names explicitly; follow it faithfully and complete it with the house rules above):",
        request,
      ].join("\n")
    : [
        "SCENE: the owner asked for nothing specific. Choose ONE strong, symbolic, emotionally clear scene for this day.",
        known ? `A proven direction for this day: ${known.idea}` : "",
      ]
        .filter(Boolean)
        .join("\n");
  const brandWorld = BRAND_FREE_TONES.has(tone) ? "" : (input.brandWorld?.trim() ?? "");
  const variant =
    input.variant && input.variant.count > 1
      ? `ALTERNATIVE ${input.variant.index} OF ${input.variant.count}: the other alternatives are separate pictures. Make this one clearly its own: ${VARIANT_TAKES[(Math.max(1, input.variant.index) - 1) % VARIANT_TAKES.length]}. Never the same subject, framing and palette as a generic version of the day.`
      : "";

  return [
    SPECIAL_DAY_BASE,
    "",
    `THE DAY: ${occasion}`,
    `MOOD: ${SPECIAL_DAY_MOOD[tone]}`,
    [
      "THE DAY'S OWN SYMBOL IS THE SUBJECT: a viewer must recognise this day at a glance, without any text. The picture is about the day, not about the brand's sector; a generic landscape, field or sunset that could belong to any day is a failure.",
      known && request ? `This day's recognisable symbols: ${known.idea}` : "",
    ]
      .filter(Boolean)
      .join(" "),
    brandWorld
      ? `BRAND WORLD: ${brandWorld}. At most a quiet background touch, and only if it fits the day naturally; it never replaces the day's symbol as the subject. Never show a product, packaging or logo.`
      : "",
    vertical
      ? TEXT_AREA_RULE[area]
      : `${TEXT_AREA_RULE[area]} (Adapt these proportions to the ${input.aspectRatio} frame.)`,
    input.style?.trim()
      ? `STYLE: ${input.style.trim()} — apply it to light, colour grading and texture only.`
      : "",
    "",
    subject,
    variant,
    "",
    "If the request conflicts with the house rules, the request wins, except: never put text, letters, numbers or logos in the picture unless the request explicitly asks for a specific text.",
  ]
    .filter((l, i, all) => l !== "" || (all[i - 1] ?? "") !== "")
    .join("\n")
    .slice(0, 7_500);
}

/**
 * The owner's own wish out of the job's prompt: empty when the prompt only names the day (the
 * chat always sends a prompt; "10 Kasım" alone means "pick the scene").
 */
export function occasionRequest(prompt: string, occasion: string): string {
  const norm = (s: string) =>
    s
      .toLocaleLowerCase("tr")
      .replace(/[^\p{L}\p{N}]+/gu, " ")
      .replace(
        /(?<!\p{L})(hikaye\p{L}*|hikâye\p{L}*|story|g[öo]rsel\p{L}*|i[çc]in|[öo]zel g[üu]n\p{L}*)(?!\p{L})/gu,
        " ",
      )
      .replace(/\s+/g, " ")
      .trim();
  const p = norm(prompt);
  return p === "" || p === norm(occasion) ? "" : prompt.trim();
}
