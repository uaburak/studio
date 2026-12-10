import { z } from "zod";

/*
 * Worker features and job requirements (bulut worker'ı, 2026-11-26).
 *
 * A job TYPE says which handler runs a job; inside one type the payload decides whether the
 * job needs the owner's Mac: a `content.generate` with the Wecra engine needs the Mac's canvas,
 * a chat turn pinned to Claude needs the Mac's Claude Code subscription, a label-preserving
 * product picture needs Apple Vision. So besides its job types a worker announces FEATURES in
 * `hello.features`, and every job may carry REQUIREMENTS (`jobs.requirements`), computed by the
 * API from the payload when the job is created (`jobRequirementsFor`). The Hub dispatches a job
 * only to a worker whose features meet them.
 *
 * Requirements are a list of clauses; all must hold. A clause is one feature (`engine:wecra`) or
 * ordered alternatives separated by `|` (`engine:wecra|engine:html`): the first alternative some
 * connected worker (that runs the job's type) meets is the one that counts, so the job waits for
 * the preferred feature while a worker with it is connected, and falls back to the next only
 * when none is (`effectiveRequirements`). That is the "motor seçimi" rule: a post nobody chose
 * an engine for is Wecra while the Mac is on and HTML from the cloud worker while it is off; a
 * post the owner (or the brand) chose Wecra for waits in the queue until the Mac comes back.
 *
 * Backward compatibility: a worker that announces no `features` (older workers, the Mac app's
 * canvas runner) meets every requirement — it is the Mac's own worker from before this change,
 * which can do everything. So today's single-Mac setup never changes, whatever the requirements.
 * A job without requirements (every row from before the column, most job types) goes to any
 * worker that runs its type, as before.
 */

/** Every feature a worker may announce. Unknown strings are allowed on the wire (newer workers). */
export const WORKER_FEATURES = [
  /** The owner's Mac (presence counts only these workers as "the Mac"). */
  "host:mac",
  /** Design engines (generation.ts `GenerationEngine`). */
  "engine:wecra",
  "engine:html",
  "engine:svg",
  "engine:code",
  /** The Mac app's Wecra canvas runner is reachable (canvas templates, the Wecra engine). */
  "canvas",
  /** AI providers: subscription CLIs (Mac only) and API keys (anywhere). */
  "ai:claude",
  "ai:codex",
  "ai:antigravity",
  "ai:gemini",
  "ai:openai",
  /** Apple Vision (`studio-vision`): OCR, foreground masks, saliency. */
  "vision:apple",
  /** Free voice-over (macOS `say`) / paid voice-over (an ElevenLabs key). */
  "tts:free",
  "tts:paid",
] as const;
export type WorkerFeature = (typeof WORKER_FEATURES)[number];

/** `hello.features` entries: short tokens, at most 64 of them. */
export const WorkerFeatureList = z.array(z.string().min(1).max(64)).max(64);

/** What the Mac's worker (`STUDIO_WORKER_PROFILE=mac`, the default) announces. */
export const MAC_WORKER_FEATURES: readonly WorkerFeature[] = [
  "host:mac",
  "engine:wecra",
  "engine:html",
  "engine:svg",
  "engine:code",
  "canvas",
  "ai:claude",
  "ai:codex",
  "ai:antigravity",
  "ai:gemini",
  "ai:openai",
  "vision:apple",
  "tts:free",
];

/**
 * What the cloud worker (`STUDIO_WORKER_PROFILE=cloud`, a Linux container) announces: AI only
 * through API keys, the HTML and SVG engines (Chromium); `tts:paid` only with an ElevenLabs key.
 * The container is retired (2026-12-04, cost; apps/cloud-worker/README.md): nothing connects
 * with this profile any more. Kept for `isMacOnlyFeature` and a possible return.
 */
export const CLOUD_WORKER_FEATURES: readonly WorkerFeature[] = [
  "engine:html",
  "engine:svg",
  "ai:gemini",
  "ai:openai",
];

/**
 * The API's own runner (apps/api src/cloud-run, 2026-12-04): what the cloud API does itself, with
 * no container, while no connected worker can take a job: chat turns with the owner's Gemini API
 * key, nothing else. It makes no posts (no design engine): every `content.generate`, Reels
 * (`host:mac`), Wecra, the code engine, Claude and Apple Vision wait for the Mac.
 */
export const CLOUD_API_FEATURES: readonly WorkerFeature[] = ["ai:gemini"];

/** The worker id the API's own runner holds jobs under (`jobs.worker_id`). */
export const CLOUD_API_WORKER_ID = "cloud-api";

/** The features only the Mac has (never in `CLOUD_WORKER_FEATURES`). */
export function isMacOnlyFeature(feature: string): boolean {
  return (
    (MAC_WORKER_FEATURES as readonly string[]).includes(feature) &&
    !(CLOUD_WORKER_FEATURES as readonly string[]).includes(feature) &&
    feature !== "tts:paid"
  );
}

/** Stored on the job row (`jobs.requirements`); null / [] = no requirement. */
export const JobRequirements = z.array(z.string().min(1).max(200)).max(16);
export type JobRequirements = z.infer<typeof JobRequirements>;

/** The alternatives of one clause, in order. `*` = any worker. */
export function requirementAlternatives(clause: string): string[] {
  return clause
    .split("|")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

/**
 * Does a worker with these features have `feature`? `undefined` features (a worker that
 * announced none: older workers, the canvas runner) have every feature; `*` is met by anyone.
 */
export function workerHasFeature(
  features: readonly string[] | undefined,
  feature: string,
): boolean {
  if (feature === "*") return true;
  if (features === undefined) return true;
  return features.includes(feature);
}

/**
 * The requirements as they hold now, given the features of the workers that could run the job
 * (connected, not draining, its type announced): each clause narrowed to its first alternative
 * some worker of the pool meets. `null` when a clause has no alternative any of them meets (the
 * job waits). Empty / null requirements stay `[]`.
 */
export function effectiveRequirements(
  requirements: readonly string[] | null | undefined,
  pool: ReadonlyArray<readonly string[] | undefined>,
): string[] | null {
  if (!requirements?.length) return [];
  const out: string[] = [];
  for (const clause of requirements) {
    const alternatives = requirementAlternatives(clause);
    if (alternatives.length === 0) continue;
    const met = alternatives.find((alt) => pool.some((f) => workerHasFeature(f, alt)));
    if (met === undefined) return null;
    out.push(met);
  }
  return out;
}

/** Whether a worker meets requirements already narrowed by `effectiveRequirements`. */
export function workerMeets(
  features: readonly string[] | undefined,
  effective: readonly string[],
): boolean {
  return effective.every((feature) => workerHasFeature(features, feature));
}

/** How the engine of a `content.generate` was chosen (plan.ts `ContentGeneratePayload`). */
export const EngineSource = z.enum(["requested", "brand", "default"]).meta({ id: "EngineSource" });
export type EngineSource = z.infer<typeof EngineSource>;

const CLAUDE_MODELS = ["opus", "sonnet", "haiku"];

/** The feature a model the owner pinned needs (`AgentModel`), or null when an API key will do. */
export function modelRequirement(model: unknown): string | null {
  if (typeof model !== "string") return null;
  if (CLAUDE_MODELS.includes(model)) return "ai:claude";
  if (model === "codex") return "ai:codex";
  if (model === "antigravity") return "ai:antigravity";
  return null;
}

/** What the API knows besides the payload when it creates a job. */
export interface JobRequirementContext {
  /** A chat turn's model (`agent_runs.model`; not in the turn's payload). */
  model?: string | null | undefined;
  /** The engine of the version a revision starts from (`chatOnlyEngineOf` of its slides). */
  baseVersionEngine?: "svg" | "code" | null | undefined;
  /** The kind of the brand template a fill uses (`content_templates.kind`). */
  templateKind?: "html" | "canvas" | null | undefined;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : {};
}

/**
 * A job's requirements from its type and payload (pure; the API calls it once, when the job is
 * created, and stores the result). [] = no requirement: every worker that runs the type may.
 *
 * - `content.generate`: engine `wecra` → `engine:wecra` (+ `canvas`) when the request or the
 *   brand named it; when nobody did (`engineSource: "default"`) → `engine:wecra|engine:html`
 *   (Wecra while the Mac is on, else HTML); `code` → `engine:code` (macOS `sandbox-exec`), also
 *   for a revision of a code post; a canvas template → `canvas`; a pinned model → its provider.
 * - `chat.turn`, `brand.analyze`, `brand.skill_draft`, `comments.suggest`, `content.details`:
 *   a pinned Claude / Codex / Antigravity model → `ai:claude` / `ai:codex` / `ai:antigravity`.
 * - `image.generate` with `preserveProductLabel` → `vision:apple` (the label pipeline reads and
 *   cuts the product with Apple Vision; without it the label is not protected well enough).
 *   With `batchRaw` (its first picture came from the Batch API, kept on the Mac) → `host:mac`.
 * - `image.batch_submit` → `host:mac` (the batch's record and pictures live on the Mac).
 * - `content.render` of a code post's params (`codeParams`) → `engine:code` (re-runs the program).
 * - `tool.install` / `tool.uninstall` → `host:mac` (they install on the Mac).
 */
export function jobRequirementsFor(
  type: string,
  payload: Record<string, unknown> | null | undefined,
  context: JobRequirementContext = {},
): string[] {
  const p = asRecord(payload);
  const out = new Set<string>();
  const add = (feature: string | null) => {
    if (feature) out.add(feature);
  };
  switch (type) {
    case "content.generate": {
      const engine = typeof p.engine === "string" ? p.engine : null;
      if (engine === "wecra") {
        if (p.engineSource === "default") out.add("engine:wecra|engine:html");
        else {
          out.add("engine:wecra");
          out.add("canvas");
        }
      } else if (engine === "code") {
        out.add("engine:code");
      } else if (!engine && p.baseVersion !== undefined && context.baseVersionEngine === "code") {
        out.add("engine:code");
      }
      if (p.template && context.templateKind === "canvas") out.add("canvas");
      // Reels need ffmpeg and the Mac's video line (2026-12-04: the owner wants them made only
      // on the Mac, never in the cloud). Every Mac worker announces `host:mac`.
      if (isReelGeneration(p)) out.add("host:mac");
      add(modelRequirement(p.model));
      break;
    }
    case "chat.turn":
      add(modelRequirement(context.model ?? p.model));
      break;
    case "brand.analyze":
    case "brand.skill_draft":
    case "comments.suggest":
    case "content.details":
      add(modelRequirement(p.model));
      break;
    case "image.generate":
      if (p.preserveProductLabel === true) out.add("vision:apple");
      // Its first picture came from the Batch API and is kept on the Mac's disk (Faz 5).
      if (p.batchRaw && typeof p.batchRaw === "object") out.add("host:mac");
      break;
    case "image.batch_submit":
      // The batch's record and its pictures live on the Mac's disk (Faz 5).
      out.add("host:mac");
      break;
    case "content.render":
      if (p.codeParams && typeof p.codeParams === "object") out.add("engine:code");
      break;
    case "tool.install":
    case "tool.uninstall":
      out.add("host:mac");
      break;
    default:
      break;
  }
  return [...out];
}

/** A `content.generate` payload that makes a Reels (type, reel options or a repurpose to reel). */
export function isReelGeneration(payload: Record<string, unknown> | null | undefined): boolean {
  const p = asRecord(payload);
  if (p.type === "reel") return true;
  if (p.reel && typeof p.reel === "object") return true;
  return asRecord(p.repurpose).target === "reel";
}

/** What the chat says when a Reels waits for the Mac (the owner's words, 2026-12-04). */
export const REELS_NEED_MAC_NOTICE =
  "Reels yalnızca Mac'te üretilebiliyor. Lütfen Mac'te Studio'yu aç; açılınca bu iş otomatik başlayacak.";

/** What the chat says when a Wecra design waits for the Mac (Wecra's code never leaves the Mac). */
export const WECRA_NEEDS_MAC_NOTICE =
  "Bu tasarım Wecra ile yapılıyor; Wecra yalnızca Mac'te çalışıyor. Lütfen Mac'te Studio'yu aç; açılınca bu iş otomatik başlayacak.";

/** Requirements whose first choice is the Wecra engine or canvas (an HTML fallback does not count). */
function needsWecra(requirements: readonly string[]): boolean {
  return requirements.some((clause) => {
    const first = requirementAlternatives(clause)[0];
    return first === "engine:wecra" || first === "canvas";
  });
}

const MAC_WAIT_LABELS: Record<string, string> = {
  "engine:wecra": "Wecra motoru",
  canvas: "Wecra tuvali",
  "engine:code": "Kod motoru",
  "ai:claude": "Claude",
  "ai:codex": "Codex",
  "ai:antigravity": "Antigravity",
  "vision:apple": "etiket koruma (Apple Vision)",
  "tts:free": "ücretsiz seslendirme",
  "host:mac": "Mac",
};

/** Every waiting message starts with this (the Hub clears only its own messages). */
export const WAITING_MESSAGE_PREFIX = "Bekliyor:";

/**
 * Why a queued job waits when no connected worker meets its requirements, for the job's
 * progress message: "Bekliyor: Mac'teki Studio açılınca üretilecek (Wecra motoru)".
 */
export function waitingMessage(type: string, requirements: readonly string[]): string {
  if (type === "content.generate" && requirements.includes("host:mac")) {
    return `${WAITING_MESSAGE_PREFIX} ${REELS_NEED_MAC_NOTICE}`;
  }
  if (type === "content.generate" && needsWecra(requirements)) {
    return `${WAITING_MESSAGE_PREFIX} ${WECRA_NEEDS_MAC_NOTICE}`;
  }
  const verb =
    type === "content.generate" || type === "image.generate"
      ? "üretilecek"
      : type === "chat.turn"
        ? "yanıtlanacak"
        : "yapılacak";
  const firsts = requirements
    .map((c) => requirementAlternatives(c)[0])
    .filter((f): f is string => !!f);
  if (firsts.length === 0) return `${WAITING_MESSAGE_PREFIX} Mac'teki Studio açılınca ${verb}`;
  const mac = firsts.filter(isMacOnlyFeature);
  if (mac.length > 0) {
    const labels = [...new Set(mac.map((f) => MAC_WAIT_LABELS[f] ?? f))].join(", ");
    return `${WAITING_MESSAGE_PREFIX} Mac'teki Studio açılınca ${verb} (${labels})`;
  }
  return `${WAITING_MESSAGE_PREFIX} bu işi yapabilecek bir worker bağlanınca ${verb} (${firsts.join(", ")})`;
}

/**
 * The chat notice for a job that waits for the Mac (the cloud API's Hub posts it once into the
 * job's conversation): the waiting reason as a sentence the owner can act on.
 */
export function macNeededNotice(type: string, requirements: readonly string[]): string {
  if (type === "content.generate" && requirements.includes("host:mac")) {
    return REELS_NEED_MAC_NOTICE;
  }
  if (needsWecra(requirements)) return WECRA_NEEDS_MAC_NOTICE;
  const firsts = requirements
    .map((c) => requirementAlternatives(c)[0])
    .filter((f): f is string => !!f);
  const labels = [
    ...new Set(firsts.filter(isMacOnlyFeature).map((f) => MAC_WAIT_LABELS[f] ?? f)),
  ].join(", ");
  const what = labels
    ? `Bu iş yalnızca Mac'te yapılabiliyor (${labels}).`
    : "Bu iş şu an yalnızca Mac'te yapılabiliyor.";
  return `${what} Lütfen Mac'te Studio'yu aç; açılınca bu iş otomatik başlayacak.`;
}

/** The waiting reason and chat notice when the cloud could do the job but has no Gemini key. */
export const CLOUD_NO_GEMINI_KEY_NOTICE =
  "Mac kapalı ve bulutta çalışmak için Gemini API anahtarı yok. Lütfen Mac'te Studio'yu aç ya da Ayarlar → Yapay zekâ'dan Gemini anahtarı ekle; açılınca bu iş otomatik başlayacak.";
