/**
 * The HTML design's "AI görsel" slot filled through the product-image line (docs/URETIM-RESIM.md,
 * Faz 1). A post made with an `ai_generate` image slot leaves that slot empty in its design;
 * when the owner consented to the paid picture (the chat's consent card → `slotImage` in the
 * `content.generate` payload), the worker queues one `image.generate` job per empty slot once the
 * design version is stored: the products' photos for the asked side (or a scene without a
 * product), the style (the brand's `imageStylePreset` unless asked otherwise) and an approval
 * target (`product_image`, the post, the slot, the chat). The picture then goes through the exact
 * description → generation → AI check → approval card in the chat, and fills the slot only when
 * the owner approves (`POST /api/approvals/{id}/approve` renders the slot). Never without
 * `slotImage.consented`; a retried generation job never queues (pays) a slot twice.
 *
 * Photo-first (an option: the job payload's `photoFirst: true`, or `STUDIO_DESIGN_PHOTO_FIRST=1` on
 * the worker): the same consented job is queued BEFORE the layout, for the slot id `ai-image`, and
 * the design waits (bounded) for the picture, sees it and is checked with it in the slot; the
 * stored version still keeps the slot empty, so the approval card and its fill work exactly as
 * before (the ledger makes the after-design queueing reuse that job). When the picture does not
 * arrive in time (no free worker slot, a failure) the design goes on without it.
 */
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  ApiError,
  type ApprovalTarget,
  type ContentGenerateJobInput,
  IMAGE_ASPECT_RATIOS,
  ImageGeneratePayload,
  type ImageGeneratePayloadInput,
  type ImageOccasion,
  type ImageZoneInput,
  imageBatchAllowed,
  type PostTheme,
  productPhotoAngle,
  type SlotImageRequest,
} from "@studio/contract";
import { parseSlide } from "@studio/design-kit/document";
import type { StudioApi } from "../api.ts";
import { abortableSleep } from "../claude/gate.ts";
import { buildApprovalCreate } from "../image/approval.ts";
import { type ProductPhotoRef, selectProductReferences } from "../image/references.ts";
import { knownDay } from "../image/special-day-prompt.ts";
import type { Logger } from "../log.ts";
import { extensionForMime, imageInfo } from "../media.ts";

/** Most slots of one post filled this way (the design asks for exactly one AI slot). */
export const MAX_SLOT_IMAGES = 3;
/** Most reference photos one picture takes (Gemini's limit is 10). */
const MAX_REFERENCES = 10;

export interface EmptyImageSlot {
  /** 0-based slide the slot is on. */
  slide: number;
  /** The slot's layer id (`data-layer`): the approval's `slotId`. */
  slotId: string;
  /** `data-slot-ratio` (w:h), null when missing. */
  ratio: { w: number; h: number } | null;
  label: string | null;
}

/** The empty image slots of a design, in slide order (at most MAX_SLOT_IMAGES). */
export function emptyImageSlots(slides: ReadonlyArray<{ html: string }>): EmptyImageSlot[] {
  const out: EmptyImageSlot[] = [];
  const seen = new Set<string>();
  for (const [slide, s] of slides.entries()) {
    let layers: ReturnType<typeof parseSlide>["model"]["layers"];
    try {
      layers = parseSlide(s.html).model.layers;
    } catch {
      continue;
    }
    for (const layer of layers) {
      if (layer.type !== "slot" || layer.image || layer.state === "filled") continue;
      // A slot id is per slide; the same id on two slides is one assignment (filled on both).
      if (seen.has(layer.id)) continue;
      seen.add(layer.id);
      out.push({ slide, slotId: layer.id, ratio: layer.ratio, label: layer.label ?? null });
      if (out.length >= MAX_SLOT_IMAGES) return out;
    }
  }
  return out;
}

/** The picture's aspect ratio for a slot: the closest one the image model makes. */
export function aspectRatioForSlot(
  ratio: { w: number; h: number } | null,
): ImageGeneratePayloadInput["aspectRatio"] {
  if (!ratio || ratio.w <= 0 || ratio.h <= 0) return "4:5";
  const r = ratio.w / ratio.h;
  // Every ratio the image model makes, so a wide band (1080×480) gets a wide picture instead of a
  // square one cropped by half. The first ones win a tie (the usual post shapes).
  const options = IMAGE_ASPECT_RATIOS.map((name): [typeof name, number] => {
    const [w, h] = name.split(":").map(Number) as [number, number];
    return [name, w / h];
  });
  let best = options[0] as (typeof options)[number];
  for (const o of options) {
    if (Math.abs(Math.log(r / o[1])) < Math.abs(Math.log(r / best[1]))) best = o;
  }
  return best[0];
}

/**
 * The picture's ratio for a slot of a post of `contentType`: a story's AI picture is the full
 * 9:16 frame (the agency's stories are one full-bleed photo with the text and the logo on it),
 * so a story never gets a square picture because its design drew a square area.
 */
export function slotAspectRatio(
  ratio: { w: number; h: number } | null,
  contentType: string | null | undefined,
): ImageGeneratePayloadInput["aspectRatio"] {
  if (contentType === "story") return "9:16";
  return aspectRatioForSlot(ratio);
}

/**
 * The special day a slot picture is for: the owner's (`slotImage.occasion`), else one the post's
 * title names (a story or a post titled "Regaip Kandili", "10 Kasım"…; plan items carry the day
 * as their title). Null: an ordinary picture.
 */
export function slotOccasion(input: {
  request: SlotImageRequest;
  title?: string | null | undefined;
  productCount: number;
}): ImageOccasion | null {
  if (input.request.occasion) return input.request.occasion;
  if (input.productCount > 0) return null;
  const title = input.title?.trim();
  if (!title) return null;
  const known = knownDay(title);
  return known ? { name: title, tone: known.tone } : null;
}

/** What the picture shows: the asked scene, else the post's image brief, else its topic. */
export function slotImagePrompt(input: {
  request: SlotImageRequest;
  imageBrief?: string | null | undefined;
  title?: string | null | undefined;
  brief?: string | null | undefined;
  productNames: readonly string[];
  /** The content plan's scene (a template post, wecra/post-template.ts): after the owner's own. */
  scene?: string | null | undefined;
  /** The post's theme: a light-toned or a dark-toned scene (never an empty or white band). */
  tone?: PostTheme | null | undefined;
}): string {
  const scene =
    input.request.prompt?.trim() ||
    input.scene?.trim() ||
    input.imageBrief?.trim() ||
    [input.title?.trim(), input.brief?.trim()].filter(Boolean).join(": ") ||
    "Markanın postu için bir sahne";
  const subject =
    input.productNames.length > 0
      ? `Ürün: ${input.productNames.join(", ")} (referans fotoğraflardaki gibi, birebir).`
      : "Ürün yok: briefin anlattığı sahne ya da illüstrasyon.";
  const usage =
    "Bu görsel bir sosyal medya postunun görsel alanına yerleşecek; postun yazıları tasarımda ayrı duruyor: " +
    (input.productNames.length > 0
      ? "görsele ürünün kendi etiketi dışında yazı, logo ya da metin ekleme."
      : "görsele yazı, logo ya da metin ekleme.");
  const tone =
    input.tone === "light"
      ? "Ton: açık tonlu, aydınlık bir sahne."
      : input.tone === "dark"
        ? "Ton: koyu tonlu, derin bir sahne."
        : null;
  return [scene.slice(0, 3_000), subject, usage, tone]
    .filter((l): l is string => Boolean(l))
    .join("\n")
    .slice(0, 4_000);
}

export interface SlotImageJob {
  slotId: string;
  jobId: string;
}

export interface SlotImageOutcome {
  /** One job per filled slot (an earlier attempt's jobs included). */
  jobs: SlotImageJob[];
  /** Why nothing (more) was queued; Turkish, for the chat agent. */
  note: string;
}

export interface SlotImageDeps {
  api: StudioApi;
  logger: Logger;
  stateDir: string;
}

/**
 * Queue the slot pictures of a stored design version (see the module comment). Never throws for
 * a picture that cannot be queued (the post itself is done): the outcome's note says why.
 */
export async function queueSlotImageJobs(
  deps: SlotImageDeps,
  input: {
    /** The `content.generate` job (the idempotency key). */
    jobId: string;
    payload: ContentGenerateJobInput;
    slides: ReadonlyArray<{ html: string }>;
    /**
     * The empty slots when the design says them itself (the Wecra engine: its picture areas,
     * named by their Wecra layer ids); default: read from the slides' HTML.
     */
    slots?: readonly EmptyImageSlot[];
    /** The image slot the design was made with (the payload's, else what the media decided). */
    imageSlot: string;
    /**
     * A template post's picture (wecra/post-template.ts): the zone measured on the canvas, the
     * picture's shape, the content plan's scene and the post's tone.
     */
    picture?: {
      zone?: ImageZoneInput | undefined;
      aspectRatio?: ImageGeneratePayloadInput["aspectRatio"] | undefined;
      scene?: string | undefined;
      tone?: PostTheme | undefined;
    };
    signal: AbortSignal;
  },
): Promise<SlotImageOutcome | null> {
  const { payload, signal } = input;
  const request = payload.slotImage;
  // Consent is the gate: no field (or no `consented: true`), no paid picture.
  if (request?.consented !== true) return null;
  if (input.imageSlot !== "ai_generate") {
    return { jobs: [], note: "Bu tasarımda AI görsel yuvası istenmedi; görsel üretilmedi." };
  }
  const conversationId = request.conversationId ?? payload.conversationId;
  const jobs: SlotImageJob[] = [];
  try {
    const slots = input.slots
      ? input.slots.slice(0, MAX_SLOT_IMAGES)
      : emptyImageSlots(input.slides);
    if (slots.length === 0) {
      return {
        jobs: [],
        note: "Tasarımda boş görsel yuvası bulunamadı; görsel üretilmedi (ücret yok).",
      };
    }

    // The products and the photos that show the asked side.
    const productIds = [...new Set(request.productIds ?? [])].slice(0, 4);
    const names: string[] = [];
    const referenceAssetIds: string[] = [];
    const firstPrompt = slotImagePrompt({
      request,
      imageBrief: payload.imageBrief,
      title: payload.title,
      brief: payload.brief,
      productNames: [],
    });
    for (const id of productIds) {
      let product: Awaited<ReturnType<StudioApi["client"]["brandProducts"]["get"]>>;
      try {
        product = await deps.api.client.brandProducts.get(payload.brandId, id, { signal });
      } catch (error) {
        signal.throwIfAborted();
        if (error instanceof ApiError && error.status === 404) {
          return { jobs: [], note: "Görseli istenen ürün bulunamadı; görsel üretilmedi." };
        }
        throw error;
      }
      const photos = await productPhotos(deps.api, product.imageAssetIds, signal);
      if (photos.length === 0) {
        return {
          jobs: [],
          note: `"${product.name}" ürününün fotoğrafı yok; görsel üretilmedi. Ürüne fotoğraf ekleyip generate_ai_image ile yuvayı doldurabilirsin.`,
        };
      }
      names.push(product.name);
      const choice = selectProductReferences(photos, {
        prompt: firstPrompt,
        view: request.view ?? null,
      });
      for (const assetId of choice.assetIds) {
        if (referenceAssetIds.length < MAX_REFERENCES && !referenceAssetIds.includes(assetId)) {
          referenceAssetIds.push(assetId);
        }
      }
    }

    const ledger = await readLedger(deps.stateDir, input.jobId);
    const variants = payload.variants ?? 1;
    // "Ucuz ama yavaş" (Faz 5): the pictures go to the Batch API together, through one
    // `image.batch_submit` job (the Mac's worker), unless the post is published within 48 hours.
    const date = payload.planItem?.date ?? null;
    const batch = request.batch === true && imageBatchAllowed(date);
    const batched: { slotId: string; payload: ImageGeneratePayloadInput }[] = [];
    for (const slot of slots) {
      const earlier = ledger[slot.slotId];
      if (earlier) {
        jobs.push({ slotId: slot.slotId, jobId: earlier });
        continue;
      }
      // A story's picture was started with the design (`queueEarlyStoryImage`): it goes into
      // the area the design made, no second picture is generated.
      const early = slot === slots[0] ? ledger[EARLY_SLOT] : undefined;
      if (early) {
        const placed = await placeEarlyPicture(deps, {
          earlyJobId: early,
          brandId: payload.brandId,
          contentId: payload.contentId,
          slotId: slot.slotId,
          conversationId,
          signal,
        });
        if (placed) {
          ledger[slot.slotId] = early;
          await writeLedger(deps.stateDir, input.jobId, ledger);
          jobs.push({ slotId: slot.slotId, jobId: early });
          continue;
        }
      }
      const approval: ApprovalTarget = {
        kind: "product_image",
        contentId: payload.contentId,
        slotId: slot.slotId,
        ...(conversationId ? { conversationId } : {}),
        ...(productIds[0] ? { productId: productIds[0] } : {}),
      };
      const picture = input.picture;
      const occasion = slotOccasion({
        request,
        title: payload.title,
        productCount: productIds.length,
      });
      const imagePayload: ImageGeneratePayloadInput = {
        // A special day: the owner's own wish (or the post's image brief) only; the worker wraps
        // it in the special-day base prompt (image/special-day-prompt.ts).
        prompt: occasion
          ? (request.prompt?.trim() || payload.imageBrief?.trim() || occasion.name).slice(0, 4_000)
          : slotImagePrompt({
              request,
              imageBrief: payload.imageBrief,
              title: payload.title,
              brief: payload.brief,
              productNames: names,
              scene: picture?.scene,
              tone: picture?.tone,
            }),
        aspectRatio: picture?.aspectRatio ?? slotAspectRatio(slot.ratio, payload.type),
        ...(occasion ? { occasion } : {}),
        ...(picture?.zone ? { zone: picture.zone } : {}),
        imageSize: "2K",
        referenceAssetIds,
        preserveProductLabel: false,
        ...(productIds.length > 0 ? { productIds } : {}),
        ...(request.style !== undefined ? { style: request.style } : {}),
        approval,
        // The post is one of N variants: its card says which ("Görsel geldi (2/3)").
        ...(variants > 1 && payload.variantIndex
          ? { variant: { index: payload.variantIndex, count: variants } }
          : {}),
      };
      if (batch) {
        batched.push({ slotId: slot.slotId, payload: imagePayload });
        continue;
      }
      const job = await deps.api.client.jobs.create(
        { type: "image.generate", brandId: payload.brandId, payload: imagePayload },
        { signal },
      );
      ledger[slot.slotId] = job.id;
      await writeLedger(deps.stateDir, input.jobId, ledger);
      jobs.push({ slotId: slot.slotId, jobId: job.id });
    }
    if (batched.length > 0) {
      const job = await deps.api.client.jobs.create(
        {
          type: "image.batch_submit",
          brandId: payload.brandId,
          contentId: payload.contentId,
          payload: { contentId: payload.contentId, items: batched, date },
        },
        { signal },
      );
      for (const item of batched) {
        ledger[item.slotId] = job.id;
        jobs.push({ slotId: item.slotId, jobId: job.id });
      }
      await writeLedger(deps.stateDir, input.jobId, ledger);
      return {
        jobs,
        note:
          "AI görseli ucuz ama yavaş yoldan (Gemini Batch, yarı fiyat) üretiliyor; saatler sürebilir. " +
          "Görsel gelince her zamanki gibi yapay zekâ kontrolünden geçer ve sohbete onay kartı düşer; " +
          "beklerken plan panosundan “Şimdi üret” ile hızlı yola alınabilir.",
      };
    }
    return {
      jobs,
      note:
        "AI görsel yuvası ürün görseli hattıyla üretiliyor (birebir tarif → üretim → yapay zekâ kontrolü). " +
        "Görsel hazır olunca kontrol raporuyla sohbete onay kartı düşer; yuva ancak onaylanınca dolar.",
    };
  } catch (error) {
    signal.throwIfAborted();
    deps.logger.warn(
      `[job ${input.jobId}] slot picture not queued: ${(error as Error).message ?? error}`,
    );
    return {
      jobs,
      note: "AI görsel işi kuyruğa alınamadı; yuva boş kaldı. generate_ai_image ile (targetContentId + targetSlotId) yeniden denenebilir.",
    };
  }
}

async function productPhotos(
  api: StudioApi,
  assetIds: readonly string[],
  signal: AbortSignal,
): Promise<ProductPhotoRef[]> {
  const out: ProductPhotoRef[] = [];
  for (const [position, assetId] of assetIds.entries()) {
    let asset: Awaited<ReturnType<StudioApi["client"]["assets"]["get"]>> | null;
    try {
      asset = await api.client.assets.get(assetId, { signal });
    } catch (error) {
      signal.throwIfAborted();
      if (!(error instanceof ApiError && error.status === 404)) throw error;
      asset = null;
    }
    if (!asset || asset.deletedAt) continue;
    out.push({
      assetId,
      position,
      angleHint: productPhotoAngle(asset.originalFilename ?? null),
    });
  }
  return out;
}

// --- idempotency: the slots a generation job already queued -------------------------------------

function ledgerPath(stateDir: string, jobId: string): string {
  return path.join(stateDir, "slot-images", `${jobId.replace(/[^A-Za-z0-9_-]/g, "_")}.json`);
}

async function readLedger(stateDir: string, jobId: string): Promise<Record<string, string>> {
  try {
    const parsed = JSON.parse(await readFile(ledgerPath(stateDir, jobId), "utf8")) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return Object.fromEntries(
        Object.entries(parsed as Record<string, unknown>).filter(
          (e): e is [string, string] => typeof e[1] === "string",
        ),
      );
    }
  } catch {
    // No ledger yet.
  }
  return {};
}

async function writeLedger(
  stateDir: string,
  jobId: string,
  ledger: Record<string, string>,
): Promise<void> {
  const file = ledgerPath(stateDir, jobId);
  await mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  await writeFile(tmp, JSON.stringify(ledger), "utf8");
  await rename(tmp, file);
}

// --- photo-first --------------------------------------------------------------------------------

/** The slot id a photo-first picture is queued for (the design must use it for its AI slot). */
export const PHOTO_FIRST_SLOT_ID = "ai-image";
/** How long a design waits for its photo-first picture (generation + AI check). */
export const PHOTO_FIRST_WAIT_MS = 4 * 60_000;

/** Whether the job asks for photo-first: its payload's `photoFirst`, else the worker's env. */
export function photoFirstRequested(
  rawPayload: Record<string, unknown>,
  env?: NodeJS.ProcessEnv,
): boolean {
  if (typeof rawPayload.photoFirst === "boolean") return rawPayload.photoFirst;
  return env?.STUDIO_DESIGN_PHOTO_FIRST?.trim() === "1";
}

export interface PhotoFirstPicture {
  slotId: string;
  jobId: string;
  assetId: string;
  bytes: Uint8Array;
  width: number;
  height: number;
  mimeType: string;
  /** `/media/<assetId>.<ext>` (served to the design from memory). */
  path: string;
  /** The slot ratio the picture was made for ("4:5"). */
  ratio: string;
}

/**
 * Photo-first: queue the consented slot picture before the layout and wait for it. Null (with
 * the reason logged) when the post has no consented AI slot, or the picture did not come in time.
 */
export async function preparePhotoFirst(
  deps: SlotImageDeps,
  input: {
    jobId: string;
    payload: ContentGenerateJobInput;
    contentType: string;
    signal: AbortSignal;
    waitMs?: number;
    pollMs?: number;
    progress?: (message: string) => void;
    sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  },
): Promise<PhotoFirstPicture | null> {
  const { payload, signal } = input;
  if (payload.slotImage?.consented !== true || payload.imageSlot !== "ai_generate") return null;
  const ratio = input.contentType === "story" ? { w: 9, h: 16 } : { w: 4, h: 5 };
  const queued = await queueSlotImageJobs(deps, {
    jobId: input.jobId,
    payload,
    slides: [],
    slots: [{ slide: 0, slotId: PHOTO_FIRST_SLOT_ID, ratio, label: "AI görsel" }],
    imageSlot: "ai_generate",
    signal,
  });
  const job = queued?.jobs[0];
  if (!job) {
    deps.logger.info(`[job ${input.jobId}] photo-first: no picture job (${queued?.note ?? "?"})`);
    return null;
  }
  input.progress?.("AI görsel önce üretiliyor; tasarım ona göre yapılacak");
  const sleep = input.sleep ?? abortableSleep;
  const deadline = Date.now() + (input.waitMs ?? PHOTO_FIRST_WAIT_MS);
  for (;;) {
    signal.throwIfAborted();
    let status: string;
    let output: Record<string, unknown> | undefined;
    try {
      const j = await deps.api.client.jobs.get(job.jobId, { signal });
      status = j.status;
      output = j.output;
    } catch (error) {
      signal.throwIfAborted();
      deps.logger.warn(`[job ${input.jobId}] photo-first: ${(error as Error).message}`);
      return null;
    }
    if (status === "succeeded") {
      const assetId = typeof output?.assetId === "string" ? output.assetId : null;
      if (!assetId) return null;
      try {
        const { bytes } = await deps.api.downloadAsset(assetId, { signal });
        const info = await imageInfo(bytes);
        const mimeType = `image/${info.format}`;
        const ext = extensionForMime(mimeType) || ".jpg";
        return {
          slotId: PHOTO_FIRST_SLOT_ID,
          jobId: job.jobId,
          assetId,
          bytes,
          width: info.width,
          height: info.height,
          mimeType,
          path: `/media/${encodeURIComponent(assetId)}${ext}`,
          ratio: `${ratio.w}:${ratio.h}`,
        };
      } catch (error) {
        signal.throwIfAborted();
        deps.logger.warn(
          `[job ${input.jobId}] photo-first picture unreadable: ${(error as Error).message}`,
        );
        return null;
      }
    }
    if (status === "failed" || status === "cancelled") {
      deps.logger.info(`[job ${input.jobId}] photo-first: the picture job ${status}`);
      return null;
    }
    if (Date.now() >= deadline) {
      deps.logger.info(
        `[job ${input.jobId}] photo-first: the picture did not arrive in time; designing without it`,
      );
      return null;
    }
    await sleep(input.pollMs ?? 3_000, signal);
  }
}

/**
 * The design's AI slot under the id its picture job was queued for: when no slide has an empty
 * slot `slotId` but exactly one empty slot exists in the whole design, that slot is renamed (so
 * the approval fills it and the after-design queueing finds the job in its ledger).
 */
export function renameAiSlot(htmls: readonly string[], slotId: string): string[] {
  const slots = emptyImageSlots(htmls.map((html) => ({ html })));
  if (slots.some((s) => s.slotId === slotId) || slots.length !== 1) return [...htmls];
  const only = slots[0] as EmptyImageSlot;
  const escaped = only.slotId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return htmls.map((html, i) =>
    i === only.slide && !html.includes(`data-layer="${slotId}"`)
      ? html.replace(new RegExp(`data-layer="${escaped}"`), `data-layer="${slotId}"`)
      : html,
  );
}

// --- a story's picture, started together with its design ----------------------------------------

/** The ledger key of the picture started before the design had its area. */
const EARLY_SLOT = "early";
/** How long the design's end waits for the early picture (it started minutes before). */
const EARLY_WAIT_MS = 5 * 60_000;

/**
 * A story's AI photo fills the whole 9:16 frame, so its shape is known before the design exists:
 * the picture is queued when the design starts and both run side by side (2026-12-10, Burak:
 * the picture waited ~3 minutes for the design, then took 30 s). The design's end places it
 * (`placeEarlyPicture`). Returns the job's id, or null when this post's picture waits for the
 * design as before (not a story, a product picture, a revision, no consent).
 */
export async function queueEarlyStoryImage(
  deps: SlotImageDeps,
  input: {
    jobId: string;
    payload: ContentGenerateJobInput;
    imageSlot: string;
    signal: AbortSignal;
  },
): Promise<string | null> {
  const { payload, signal } = input;
  const request = payload.slotImage;
  if (request?.consented !== true || input.imageSlot !== "ai_generate") return null;
  if (payload.type !== "story" || payload.baseVersion !== undefined) return null;
  if ((request.productIds?.length ?? 0) > 0 || (payload.productIds?.length ?? 0) > 0) return null;
  try {
    const ledger = await readLedger(deps.stateDir, input.jobId);
    if (ledger[EARLY_SLOT]) return ledger[EARLY_SLOT];
    const occasion = slotOccasion({ request, title: payload.title, productCount: 0 });
    const variants = payload.variants ?? 1;
    const imagePayload: ImageGeneratePayloadInput = {
      prompt: occasion
        ? (request.prompt?.trim() || payload.imageBrief?.trim() || occasion.name).slice(0, 4_000)
        : slotImagePrompt({
            request,
            imageBrief: payload.imageBrief,
            title: payload.title,
            brief: payload.brief,
            productNames: [],
          }),
      aspectRatio: "9:16",
      ...(occasion ? { occasion } : {}),
      imageSize: "2K",
      referenceAssetIds: [],
      preserveProductLabel: false,
      ...(request.style !== undefined ? { style: request.style } : {}),
      ...(variants > 1 && payload.variantIndex
        ? { variant: { index: payload.variantIndex, count: variants } }
        : {}),
    };
    const job = await deps.api.client.jobs.create(
      {
        type: "image.generate",
        brandId: payload.brandId,
        contentId: payload.contentId,
        payload: imagePayload,
      },
      { signal },
    );
    ledger[EARLY_SLOT] = job.id;
    await writeLedger(deps.stateDir, input.jobId, ledger);
    return job.id;
  } catch (error) {
    signal.throwIfAborted();
    deps.logger.warn(
      `[job ${input.jobId}] early story picture not queued: ${(error as Error).message ?? error}`,
    );
    return null;
  }
}

/**
 * Put the early picture into the design's area: wait for its job, make its approval request (the
 * chat card, "Yeniden üret") and approve it, as the image job itself does for a slot it knows.
 * False: the picture is not there (failed, too late): the caller queues one the usual way.
 */
async function placeEarlyPicture(
  deps: SlotImageDeps,
  input: {
    earlyJobId: string;
    brandId: string;
    contentId: string;
    slotId: string;
    conversationId: string | undefined;
    signal: AbortSignal;
  },
): Promise<boolean> {
  const { signal } = input;
  try {
    const deadline = Date.now() + EARLY_WAIT_MS;
    let job = await deps.api.client.jobs.get(input.earlyJobId, { signal });
    while (job.status === "queued" || job.status === "running") {
      if (Date.now() > deadline) return false;
      await abortableSleep(2_000, signal);
      job = await deps.api.client.jobs.get(input.earlyJobId, { signal });
    }
    const assetId = (job.output as { assetId?: unknown } | null | undefined)?.assetId;
    if (job.status !== "succeeded" || typeof assetId !== "string") return false;
    const payload = ImageGeneratePayload.parse({
      ...(job.payload as Record<string, unknown>),
      approval: {
        kind: "product_image",
        contentId: input.contentId,
        slotId: input.slotId,
        ...(input.conversationId ? { conversationId: input.conversationId } : {}),
      },
    });
    const approval = await deps.api.client.workerApprovals.create(
      buildApprovalCreate({
        brandId: input.brandId,
        jobId: input.earlyJobId,
        payload,
        assetId,
        checkReport: null,
      }),
      { signal },
    );
    await deps.api.client.approvals.approve(approval.id, { assetId }, { signal });
    return true;
  } catch (error) {
    signal.throwIfAborted();
    deps.logger.warn(
      `[job ${input.earlyJobId}] early story picture not placed: ${(error as Error).message ?? error}`,
    );
    return false;
  }
}
