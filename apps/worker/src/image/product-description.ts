/**
 * "Birebir tarif" (docs/URETIM-RESIM.md §8): before a product picture is generated, every
 * reference photo is read — the label text verbatim (Apple Vision OCR: exact letters, Turkish
 * characters, order; the vision model fills in what OCR missed), brand and logo, colours with an
 * approximate hex, patterns, materials and textures, the container's shape and proportions, the
 * cap / closure, transparency and fill level. The description is cached per photo (asset id +
 * content hash), so a photo is read once.
 */
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import type { BrandProduct } from "@studio/contract";
import type { Logger } from "../log.ts";
import type { VisionHelper } from "../vision/helper.ts";
import { removeDir, visionWorkDir, writeUpright } from "./compose.ts";
import {
  fragmentTokens,
  joinSplitName,
  labelTokens,
  looksGarbled,
  mainLabelLines,
  normalizeLabelText,
  tokenSimilarity,
} from "./label-check.ts";
import { modelPicture, type VisionModelCaller } from "./vision-model.ts";

/**
 * Bump when the description's shape or the reading changes (old cache entries are redone).
 * v4 (2026-12-06): OCR no longer wins over the model on a line it broke up (`preferModelLine`),
 * split names are joined, broken lines are not main lines (FULVAMIN's "FENİK TOPRAK DÜZENLEY İE").
 */
export const DESCRIPTION_VERSION = 4;

export interface DescribedColor {
  name: string;
  /** Approximate, `#RRGGBB`. */
  hex: string;
  where: string;
}

export interface ReferenceDescription {
  version: number;
  assetId: string;
  /** sha256 of the photo's bytes (hex, first 32). */
  hash: string;
  /** Which side the photo shows ("ön", "arka", "sol yan"…), "" when unknown. */
  view: string;
  /** Every label line verbatim, top to bottom. */
  labelLines: string[];
  /**
   * The MAIN lines (product name, brand, big lines; `mainLabelLines`): the only ones a picture
   * is checked against (v3). Fine print is described, never required.
   */
  mainLines?: string[];
  labelSource: "ocr" | "model" | "ocr+model" | "none";
  brand: string;
  logo: string;
  colors: DescribedColor[];
  patterns: string;
  materials: string;
  shape: string;
  proportions: string;
  closure: string;
  transparency: string;
  otherDetails: string;
  /** Packaging id (`BrandProduct.packaging`: jerrycan, bottle, bag…), "" when unknown (v2). */
  packaging?: string;
  /** Net content as printed ("20 L", "25 kg"), "" when not printed (v2). */
  netQuantity?: string;
  /** The model thinks the photo is AI-made / a render, not a real photo (v2). */
  aiGenerated?: boolean;
  /** The vision model that read it (null: OCR only). */
  model: string | null;
  notes: string[];
}

export interface DescribeDeps {
  vision: VisionHelper;
  stateDir: string;
  logger: Logger;
  /** Null: no vision model can run (OCR only). */
  model: VisionModelCaller | null;
}

/** OCR lines below this confidence are not taken as label text. */
const MIN_OCR_CONFIDENCE = 0.4;
/** A model-read line this similar to an OCR line is the same line (OCR's spelling wins). */
const SAME_LINE = 0.75;

export function photoHash(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex").slice(0, 32);
}

function cacheFile(stateDir: string, assetId: string, hash: string): string {
  const safe = assetId.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 96);
  return path.join(stateDir, "product-descriptions", `${safe}-${hash}.json`);
}

export async function readCachedDescription(
  stateDir: string,
  assetId: string,
  hash: string,
): Promise<ReferenceDescription | null> {
  try {
    const parsed = JSON.parse(
      await readFile(cacheFile(stateDir, assetId, hash), "utf8"),
    ) as ReferenceDescription;
    return parsed.version === DESCRIPTION_VERSION && parsed.hash === hash ? parsed : null;
  } catch {
    return null;
  }
}

async function writeCachedDescription(stateDir: string, d: ReferenceDescription): Promise<void> {
  const file = cacheFile(stateDir, d.assetId, d.hash);
  await mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${randomUUID()}.tmp`;
  await writeFile(tmp, JSON.stringify(d), "utf8");
  await rename(tmp, file);
}

const DESCRIBE_SYSTEM = `Sen bir ürün fotoğrafının teknik tarifini çıkaran dikkatli bir uzmansın. Bu tarif, bir görsel modelinin ürünü hiçbir değişiklik yapmadan yeniden çizebilmesi için kullanılacak.
- Etiketteki ve ambalajdaki BÜTÜN yazıları harfi harfine, yukarıdan aşağıya okuma sırasıyla, her satır ayrı yaz. Türkçe karakterleri (ç, ğ, ı, İ, ö, ş, ü), büyük/küçük harfi, rakamları, %, ®, ™ gibi işaretleri aynen koru. Okuyamadığın harfi tahmin etme; satırı yazma. Çeviri yapma.
- Sana Apple Vision'ın okuduğu satırlar da verilir. Düz baskıda ve rakamlarda harf harf doğrudurlar; ama stilize, kavisli, logo ya da büyük başlık yazılarında harf atlar, kelimeyi böler ya da başka harf okur (ör. "ORGANİK TOPRAK DÜZENLEYİCİ" yerine "FENİK TOPRAK DÜZENLEY İE", "FULVAMIN" yerine "FULVA MIN"). Böyle bir satırı görselde gerçekte yazdığı gibi, düzeltilmiş haliyle labelLines'a yaz; Vision'da olmayan satırları da ekle. Ürünün adı etikette geçiyorsa etikette yazdığı gibi (bitişik/ayrı) yaz.
- Renkleri adıyla ve yaklaşık hex koduyla (#RRGGBB), nerede olduklarıyla yaz.
- Şekil, oranlar (ör. yükseklik/genişlik ≈ 2.5), kapak/kapama, şeffaflık ve doluluk, malzeme ve doku, desenler, logo (ne gösterdiği, rengi, yeri) ayrıntılı ve ölçülebilir olsun.
- Yalnızca görüneni yaz; emin olmadığın şeyi yazma. Yalnızca JSON döndür.`;

const DESCRIBE_SCHEMA = {
  type: "object",
  properties: {
    view: {
      type: "string",
      description: "Fotoğraf ürünün hangi yüzünü gösteriyor (ön, arka, sol yan…).",
    },
    labelLines: {
      type: "array",
      items: { type: "string" },
      description: "Etiketteki bütün yazılar, harfi harfine, okuma sırasıyla, satır satır.",
    },
    brand: { type: "string" },
    logo: { type: "string" },
    colors: {
      type: "array",
      items: {
        type: "object",
        properties: {
          name: { type: "string" },
          hex: { type: "string" },
          where: { type: "string" },
        },
        required: ["name", "hex", "where"],
      },
    },
    patterns: { type: "string" },
    materials: { type: "string" },
    shape: { type: "string" },
    proportions: { type: "string" },
    closure: { type: "string" },
    transparency: { type: "string" },
    otherDetails: { type: "string" },
    packaging: {
      type: "string",
      enum: ["jerrycan", "bottle", "bag", "box", "pouch", "bucket", "can", "other", "unknown"],
      description:
        "Ambalaj türü: jerrycan (bidon), bottle (şişe), bag (çuval), box (kutu), pouch (poşet), bucket (kova), can (teneke), other, unknown.",
    },
    netQuantity: {
      type: "string",
      description: "Etikette yazan net miktar (ör. '20 L', '1 L', '25 kg'); yazmıyorsa boş.",
    },
    aiGenerated: {
      type: "boolean",
      description:
        "Fotoğraf gerçek bir çekim değil de yapay zekâ üretimi ya da 3B render gibi görünüyorsa true.",
    },
  },
  required: [
    "view",
    "labelLines",
    "brand",
    "logo",
    "colors",
    "patterns",
    "materials",
    "shape",
    "proportions",
    "closure",
    "transparency",
    "otherDetails",
  ],
};

const PACKAGING_IDS = new Set([
  "jerrycan",
  "bottle",
  "bag",
  "box",
  "pouch",
  "bucket",
  "can",
  "other",
]);

const str = (v: unknown, max = 1_000) => (typeof v === "string" ? v.trim().slice(0, max) : "");

function hexOf(v: unknown): string {
  const s = str(v, 16).toUpperCase();
  const m = /^#?([0-9A-F]{6})$/.exec(s) ?? /^#?([0-9A-F]{3})$/.exec(s);
  if (!m?.[1]) return "";
  const h = m[1].length === 3 ? [...m[1]].map((c) => c + c).join("") : m[1];
  return `#${h}`;
}

/** OCR lines in reading order (top to bottom by row buckets, then left to right). */
export function ocrReadingOrder(
  lines: readonly {
    text: string;
    confidence: number;
    box: { x: number; y: number; height: number };
  }[],
): string[] {
  const byY = [...lines]
    .filter((l) => l.confidence >= MIN_OCR_CONFIDENCE && l.text.trim())
    .sort((a, b) => a.box.y - b.box.y || a.box.x - b.box.x);
  const rows: { anchorY: number; anchorHeight: number; items: typeof byY }[] = [];
  for (const item of byY) {
    const last = rows.at(-1);
    const tolerance = last ? Math.min(last.anchorHeight, item.box.height) / 2 : 0;
    if (last && Math.abs(item.box.y - last.anchorY) <= tolerance) {
      last.items.push(item);
    } else {
      rows.push({ anchorY: item.box.y, anchorHeight: item.box.height, items: [item] });
    }
  }
  return rows.flatMap((r) =>
    r.items.sort((a, b) => a.box.x - b.box.x || a.box.y - b.box.y).map((l) => l.text.trim()),
  );
}

const inFlight = new Map<string, Promise<ReferenceDescription>>();

const compact = (text: string) => normalizeLabelText(text).replace(/ /g, "");
const digitTokens = (text: string) =>
  labelTokens(text)
    .filter((t) => /\p{N}/u.test(t))
    .join(" ");

/**
 * The model's reading of a line OCR also read, differently: is it the better one? OCR reads plain
 * print and digits letter for letter but breaks stylised, curved or logo lettering into fragments
 * ("FENİK TOPRAK DÜZENLEY İE" for "ORGANİK TOPRAK DÜZENLEYİCİ", "FULVA MIN" for "FULVAMIN";
 * FULVAMIN, 2026-12-06). The model, looking at the photo, wins when OCR's line has more fragments,
 * or when only the spacing differs and the model's spelling is the product's / brand's name.
 * Never when the numbers differ (OCR reads digits well).
 */
export function preferModelLine(ocr: string, model: string, names: readonly string[] = []) {
  if (normalizeLabelText(ocr) === normalizeLabelText(model)) return false;
  if (digitTokens(ocr) !== digitTokens(model)) return false;
  if (fragmentTokens(ocr).length > fragmentTokens(model).length) return true;
  if (compact(ocr) === compact(model)) {
    const nameTokens = names.flatMap(labelTokens).filter((t) => [...t].length >= 4);
    const named = (line: string) =>
      labelTokens(line).some((t) => nameTokens.some((n) => tokenSimilarity(t, n) >= 0.9));
    return named(model) && !named(ocr);
  }
  return false;
}

/** A broken OCR line is the same line as a model line this alike (spaces ignored). */
const SAME_BROKEN_LINE = 0.6;

/**
 * An OCR line broken into fragments is too far from the real words for `SAME_LINE` ("FENİK
 * TOPRAK DÜZENLEY İE" vs "ORGANİK TOPRAK DÜZENLEYİCİ"): compared without spaces, looser, and only
 * when both share a whole word of 4+ letters ("TOPRAK").
 */
function brokenSameLine(ocr: string, model: string): boolean {
  if (!looksGarbled(ocr)) return false;
  const words = new Set(labelTokens(ocr).filter((t) => [...t].length >= 4 && !/\p{N}/u.test(t)));
  if (!labelTokens(model).some((t) => words.has(t))) return false;
  return tokenSimilarity(compact(ocr), compact(model)) >= SAME_BROKEN_LINE;
}

/**
 * OCR lines are exact for plain print; the model's lines that OCR did not read are added after
 * them. A model line close to an OCR line is that line: in OCR's spelling, unless OCR broke it up
 * (`preferModelLine`). A product / brand name read split in two is joined (`joinSplitName`).
 */
export function mergeLabelLines(
  ocr: readonly string[],
  model: readonly string[],
  names: readonly string[] = [],
): { lines: string[]; source: ReferenceDescription["labelSource"] } {
  const lines = [...ocr];
  let added = 0;
  for (const m of model) {
    const norm = normalizeLabelText(m);
    if (!norm) continue;
    const same = lines.findIndex((l) => {
      const n = normalizeLabelText(l);
      return (
        n === norm ||
        tokenSimilarity(n, norm) >= SAME_LINE ||
        compact(l) === compact(m) ||
        brokenSameLine(l, m)
      );
    });
    if (same >= 0) {
      if (same < ocr.length && preferModelLine(lines[same] as string, m, names)) {
        lines[same] = m.trim();
        added++;
      }
      continue;
    }
    // Part of a longer OCR line (two lines read as one): already there.
    if (lines.some((l) => normalizeLabelText(l).includes(norm))) continue;
    lines.push(m.trim());
    added++;
  }
  const joined = lines.map((l) => joinSplitName(l, names));
  const source =
    ocr.length > 0 ? (added > 0 ? "ocr+model" : "ocr") : joined.length > 0 ? "model" : "none";
  return { lines: joined.slice(0, 80), source };
}

/** Read one reference photo (cached by asset id + content hash, deduplicated in flight by sha256). */
export async function describeReference(
  deps: DescribeDeps,
  input: { assetId: string; bytes: Uint8Array; productName?: string },
  options: { signal?: AbortSignal; force?: boolean } = {},
): Promise<ReferenceDescription> {
  const hash = photoHash(input.bytes);
  // `force` ("Etiketi yeniden oku"): read the photo again even when a reading is cached.
  const cached = options.force
    ? null
    : await readCachedDescription(deps.stateDir, input.assetId, hash);
  if (cached) return cached;

  const flightKey = `${path.resolve(deps.stateDir)}:${hash}`;
  let pending = inFlight.get(flightKey);
  if (!pending) {
    pending = runDescribeReference(deps, input, hash).finally(() => {
      if (inFlight.get(flightKey) === pending) inFlight.delete(flightKey);
    });
    pending.catch(() => undefined);
    inFlight.set(flightKey, pending);
  }

  const signal = options.signal;
  let result: ReferenceDescription;
  if (!signal) {
    result = await pending;
  } else {
    let onAbort: (() => void) | undefined;
    try {
      result = await Promise.race([
        pending,
        new Promise<never>((_, reject) => {
          onAbort = () => reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
          if (signal.aborted) {
            onAbort();
            return;
          }
          signal.addEventListener("abort", onAbort, { once: true });
        }),
      ]);
    } finally {
      if (onAbort) signal.removeEventListener("abort", onAbort);
    }
  }
  if (result.assetId !== input.assetId) {
    const aliased = { ...result, assetId: input.assetId };
    if (aliased.model) {
      await writeCachedDescription(deps.stateDir, aliased).catch(() => undefined);
    }
    return aliased;
  }
  return result;
}

async function runDescribeReference(
  deps: DescribeDeps,
  input: { assetId: string; bytes: Uint8Array; productName?: string },
  hash: string,
): Promise<ReferenceDescription> {
  const notes: string[] = [];

  let ocrLines: string[] = [];
  const ocrHeights = new Map<string, number>();
  let ocrRan = false;
  if (await deps.vision.available()) {
    const dir = await visionWorkDir(deps.stateDir);
    try {
      const file = await writeUpright(dir, "reference-describe.png", input.bytes);
      const ocr = await deps.vision.ocr(file, {});
      ocrLines = ocrReadingOrder(ocr.lines);
      for (const l of ocr.lines) {
        const t = l.text.trim();
        if (t && l.confidence >= MIN_OCR_CONFIDENCE) {
          ocrHeights.set(t, Math.max(ocrHeights.get(t) ?? 0, l.box.height));
        }
      }
      ocrRan = true;
    } catch (error) {
      notes.push(`Etiket OCR ile okunamadı (${(error as Error).message}).`);
    } finally {
      await removeDir(dir);
    }
  } else {
    notes.push("Apple Vision yok: etiket yazısı yalnızca yapay zekâyla okundu.");
  }

  let out: Record<string, unknown> = {};
  let model: string | null = null;
  if (deps.model) {
    try {
      const res = await deps.model({
        label: `describe ${input.assetId}`,
        system: DESCRIBE_SYSTEM,
        content: [
          {
            type: "text",
            text: `Ürün: ${input.productName ?? "bilinmiyor"}\nApple Vision'ın okuduğu satırlar (düz yazıda harf harf doğru; küçük ve stilize logo yazılarında yanılabilir — görselde gerçekte ne yazıyorsa onu yaz):\n${ocrLines.length > 0 ? ocrLines.map((l) => `| ${l}`).join("\n") : "(okunamadı)"}`,
          },
          await modelPicture(input.bytes),
        ],
        schema: DESCRIBE_SCHEMA,
        signal: new AbortController().signal,
      });
      out = (res.output ?? {}) as Record<string, unknown>;
      model = res.model;
    } catch (error) {
      notes.push(`Ürün fotoğrafı yapay zekâyla okunamadı (${(error as Error).message}).`);
    }
  } else {
    notes.push("Görsel okuyabilen bir yapay zekâ modeli yok: renk, şekil ve doku tarif edilemedi.");
  }

  const modelLines = Array.isArray(out.labelLines)
    ? out.labelLines.map((l) => str(l, 300)).filter(Boolean)
    : [];
  const names = [input.productName ?? "", str(out.brand, 200)];
  const label = mergeLabelLines(ocrLines, modelLines, names);
  const colors = Array.isArray(out.colors)
    ? out.colors
        .map((c) => c as Record<string, unknown>)
        .map((c) => ({ name: str(c.name, 60), hex: hexOf(c.hex), where: str(c.where, 200) }))
        .filter((c) => c.name || c.hex)
        .slice(0, 12)
    : [];
  const description: ReferenceDescription = {
    version: DESCRIPTION_VERSION,
    assetId: input.assetId,
    hash,
    view: str(out.view, 80),
    labelLines: label.lines,
    // A line OCR broke up and the model did not mend is never a required main line.
    mainLines: mainLabelLines(
      label.lines.filter((l) => !looksGarbled(l)),
      { heights: ocrHeights, names },
    ),
    labelSource: label.source,
    brand: str(out.brand, 200),
    logo: str(out.logo, 500),
    colors,
    patterns: str(out.patterns),
    materials: str(out.materials),
    shape: str(out.shape),
    proportions: str(out.proportions, 500),
    closure: str(out.closure, 500),
    transparency: str(out.transparency, 500),
    otherDetails: str(out.otherDetails),
    packaging: PACKAGING_IDS.has(str(out.packaging, 20)) ? str(out.packaging, 20) : "",
    netQuantity: str(out.netQuantity, 40),
    aiGenerated: out.aiGenerated === true,
    model,
    notes,
  };
  // Only a complete reading is kept: a failed model (or OCR) call is tried again next time.
  if (model && (ocrRan || !(await deps.vision.available()))) {
    await writeCachedDescription(deps.stateDir, description).catch((error: unknown) =>
      deps.logger.warn(`could not cache the product description: ${(error as Error).message}`),
    );
  }
  return description;
}

/** Every label line of the references, once each, in order. */
export function expectedLabelLines(descriptions: readonly ReferenceDescription[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const d of descriptions) {
    for (const l of d.labelLines) {
      const key = normalizeLabelText(l);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      out.push(l);
    }
  }
  return out;
}

/**
 * The MAIN label lines of the references (product name, brand, big lines), once each: what a
 * generated picture is checked against. Older readings without `mainLines` are split here by
 * the product's and brand's names.
 */
export function mainLabelLinesOf(
  descriptions: readonly ReferenceDescription[],
  names: readonly string[],
): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const d of descriptions) {
    const main = d.mainLines ?? mainLabelLines(d.labelLines, { names: [...names, d.brand] });
    for (const l of main) {
      if (looksGarbled(l)) continue;
      const key = normalizeLabelText(l);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      out.push(l);
    }
  }
  return out;
}

const line = (label: string, value: string) => (value ? `- ${label}: ${value}` : "");

/** The exact description of one product for the image prompt (English frame, text verbatim). */
export function formatProductDescription(
  product: Pick<BrandProduct, "name" | "category" | "description">,
  descriptions: readonly ReferenceDescription[],
  index = 1,
): string {
  const head = [
    `PRODUCT ${index}: "${product.name}"`,
    product.category ? `(category: ${product.category})` : "",
    product.description ? `— ${product.description}` : "",
  ]
    .filter(Boolean)
    .join(" ");
  const blocks = descriptions.map((d, i) => {
    // A line the reading broke up ("DÜZENLEY İE") is not quoted letter for letter: the model
    // would copy the broken letters onto the label. The reference photo shows it.
    const readable = d.labelLines.filter((l) => !looksGarbled(l));
    const broken = d.labelLines.length - readable.length;
    const label =
      readable.length > 0
        ? [
            "- Label text, verbatim, in this exact order (every letter, Turkish character, number, symbol and line break exactly as written; never translate, correct or rearrange):",
            ...readable.map((l) => `    | ${l}`),
            broken > 0
              ? `- ${broken === 1 ? "One more label line (stylised lettering) was" : `${broken} more label lines (stylised lettering) were`} not read reliably: copy ${broken === 1 ? "it" : "them"} exactly from the reference photo, never invent letters.`
              : "",
          ]
            .filter(Boolean)
            .join("\n")
        : broken > 0
          ? "- Label text: not read reliably (stylised lettering): copy it exactly from the reference photo, never invent letters."
          : "- Label text: none readable on this photo (do not invent any).";
    const colors =
      d.colors.length > 0
        ? d.colors
            .map((c) => `${c.name}${c.hex ? ` (${c.hex})` : ""}${c.where ? ` — ${c.where}` : ""}`)
            .join("; ")
        : "";
    return [
      `Reference photo ${i + 1}${d.view ? ` (view: ${d.view})` : ""}:`,
      label,
      line("Brand", d.brand),
      line("Logo", d.logo),
      line("Colours (approximate hex)", colors),
      line("Patterns", d.patterns),
      line("Materials and textures", d.materials),
      line("Container shape", d.shape),
      line("Proportions", d.proportions),
      line("Cap / closure", d.closure),
      line("Transparency / fill level", d.transparency),
      line("Other details", d.otherDetails),
    ]
      .filter(Boolean)
      .join("\n");
  });
  return [head, ...blocks].join("\n");
}
