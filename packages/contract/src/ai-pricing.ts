/*
 * Prices of the paid AI services Studio calls, in USD — the one place they live. The worker
 * records each call's cost with them (spend, budget); the API can estimate a job's cost before it
 * runs with the same numbers (`aiCallCostUsd`).
 *
 * Every table carries the date it was checked. Check the source pages again when a provider
 * announces new prices, then update the table and its date. A model that is not in a table has no
 * price: its calls are recorded with `costUsd: null` ("fiyatı bilinmeyen çağrı").
 */

// --- Gemini -------------------------------------------------------------------------------------

/**
 * Gemini API prices (paid tier, "Standard"), USD per 1M tokens.
 *
 * Source: https://ai.google.dev/gemini-api/docs/pricing (now served at
 * https://aistudio.google.com/docs/pricing), checked on GEMINI_PRICING_CHECKED_AT. Output prices
 * include thinking tokens. Scheduled price changes listed on that page are encoded with `from`
 * (the call's date picks the price). Long-context models charge more when one request's prompt
 * is above `longContext.above` tokens.
 */
export const GEMINI_PRICING_CHECKED_AT = "2026-11-18";
export const GEMINI_PRICING_SOURCE = "https://ai.google.dev/gemini-api/docs/pricing";

export interface GeminiRates {
  /** Text / image / video input. */
  input: number;
  /** Audio input (defaults to `input`). */
  inputAudio?: number;
  /** Text output, thinking included. */
  output: number;
  /** Image output tokens (image models). */
  outputImage?: number;
  /** Cached input (context caching; storage per hour is not counted). */
  cached?: number;
}

export interface GeminiPrice extends GeminiRates {
  /** A price that applies from this date (YYYY-MM-DD, UTC) on. */
  from?: string;
  /** Prompt above this many tokens: these rates instead. */
  longContext?: { above: number } & GeminiRates;
}

/** Model id prefix -> prices, newest `from` last. The longest matching prefix wins. */
export const GEMINI_PRICES: Record<string, GeminiPrice[]> = {
  "gemini-4-carbon": [
    { input: 2, output: 10, cached: 0.1 },
    { from: "2026-12-01", input: 4, output: 20, cached: 0.2 },
  ],
  "gemini-4-argon": [
    { input: 2, output: 10, cached: 0.1 },
    { from: "2026-12-01", input: 4, output: 20, cached: 0.2 },
  ],
  "gemini-4-hydrogen": [{ input: 1.5, output: 7.5, cached: 0.075 }],
  "gemini-3.8-flash": [
    { input: 0.75, output: 3.75, cached: 0.075 },
    { from: "2027-01-01", input: 1.5, output: 7.5, cached: 0.15 },
  ],
  "gemini-3.8-flash-tts": [
    { input: 0.5, output: 9 },
    { from: "2027-01-01", input: 1, output: 18 },
  ],
  "gemini-3.8-flash-lite-tts": [
    { input: 0.5, output: 6 },
    { from: "2027-01-01", input: 1, output: 12 },
  ],
  "gemini-3.6-flash": [
    { input: 0.75, output: 3.75, cached: 0.075 },
    { from: "2027-01-01", input: 1.5, output: 7.5, cached: 0.15 },
  ],
  "gemini-3.5-flash-lite": [{ input: 0.3, inputAudio: 0.3, output: 2.5, cached: 0.03 }],
  "gemini-3.1-flash-lite": [{ input: 0.25, inputAudio: 0.5, output: 1.5, cached: 0.025 }],
  "gemini-3-flash-preview": [{ input: 0.5, inputAudio: 1, output: 3, cached: 0.05 }],
  "gemini-3.1-pro-preview": [
    {
      input: 2,
      output: 12,
      cached: 0.2,
      longContext: { above: 200_000, input: 4, output: 18, cached: 0.4 },
    },
  ],
  "gemini-2.5-pro": [
    {
      input: 1.25,
      output: 10,
      cached: 0.125,
      longContext: { above: 200_000, input: 2.5, output: 15, cached: 0.25 },
    },
  ],
  "gemini-2.5-flash": [{ input: 0.3, inputAudio: 1, output: 2.5, cached: 0.03 }],
  "gemini-2.5-flash-lite": [{ input: 0.1, inputAudio: 0.3, output: 0.4, cached: 0.01 }],
  // Image generation: image output tokens have their own price.
  "gemini-nano-banana-3": [{ input: 1.5, output: 7.5, outputImage: 30 }],
  "gemini-nano-banana-2.1": [{ input: 1.5, output: 7.5, outputImage: 30 }],
  "gemini-3.1-flash-image": [{ input: 0.5, output: 3, outputImage: 60 }],
  "gemini-3.1-flash-lite-image": [{ input: 0.25, output: 1.5, outputImage: 30 }],
  "gemini-3-pro-image": [{ input: 2, output: 12, outputImage: 120 }],
  "gemini-2.5-flash-image": [{ input: 0.3, output: 2.5, outputImage: 30 }],
};

/**
 * Gemini Batch API (`batchGenerateContent`): the same model at this share of the standard price
 * ("Batch usage is priced at 50% of the standard interactive API cost", batch-api page, checked
 * 2026-12-10). Studio sends only the first tries of a plan's pictures there (Faz 5).
 */
export const GEMINI_BATCH_PRICE_FACTOR = 0.5;

/** What one Gemini call used (`usageMetadata`). */
export interface GeminiUsageSample {
  /** Answered through the Batch API: `GEMINI_BATCH_PRICE_FACTOR` of the price. */
  batch?: boolean;
  /** Model id the service reported (`modelVersion`) or the one requested. */
  model: string;
  /** `promptTokenCount` (cached tokens included). */
  promptTokens: number;
  /** `cachedContentTokenCount`. */
  cachedTokens: number;
  /** `candidatesTokenCount` (thinking excluded). */
  candidatesTokens: number;
  /** `thoughtsTokenCount`. */
  thoughtsTokens: number;
  /** Audio part of the prompt (`promptTokensDetails` modality AUDIO). */
  audioPromptTokens?: number;
  /** Image part of the output (`candidatesTokensDetails` modality IMAGE). */
  imageOutputTokens?: number;
}

function normalizeModel(model: string): string {
  return model
    .trim()
    .toLowerCase()
    .replace(/^models\//, "");
}

/**
 * A suffix that names another model, not a version of the same one: `gemini-3.8-flash-lite` is
 * not `gemini-3.8-flash`, `gpt-5-mini` is not `gpt-5`.
 */
const OTHER_MODEL_SUFFIX =
  /^(?:lite|image|tts|live|audio|native|embedding|mini|nano|pro|realtime|transcribe|search|codex|chat)(?:-|$)/;

/** Longest table key that `model` is or starts with (`<key>-…`), else null. */
function longestPrefix(table: Record<string, unknown>, model: string): string | null {
  const id = normalizeModel(model);
  let best: string | null = null;
  for (const prefix of Object.keys(table)) {
    const matches =
      id === prefix ||
      (id.startsWith(`${prefix}-`) && !OTHER_MODEL_SUFFIX.test(id.slice(prefix.length + 1)));
    if (matches && (!best || prefix.length > best.length)) best = prefix;
  }
  return best;
}

/** The entry of a dated list that applies at `at` (the last one whose `from` passed). */
function datedEntry<T extends { from?: string }>(entries: readonly T[], at: Date): T | null {
  const day = at.toISOString().slice(0, 10);
  let chosen: T | null = null;
  for (const entry of entries) {
    if (!entry.from || entry.from <= day) chosen = entry;
  }
  return chosen;
}

/** The price entry for a model at a date, or null when the model is not in the table. */
export function geminiPriceFor(model: string, at: Date = new Date()): GeminiPrice | null {
  const key = longestPrefix(GEMINI_PRICES, model);
  return key ? datedEntry(GEMINI_PRICES[key] ?? [], at) : null;
}

/** USD for one call, or null when the model has no price. */
export function geminiCostUsd(sample: GeminiUsageSample, at: Date = new Date()): number | null {
  const price = geminiPriceFor(sample.model, at);
  if (!price) return null;
  const rates: GeminiRates =
    price.longContext && sample.promptTokens > price.longContext.above ? price.longContext : price;
  const cached = Math.min(sample.cachedTokens, sample.promptTokens);
  const audio = Math.min(sample.audioPromptTokens ?? 0, sample.promptTokens - cached);
  const textIn = Math.max(0, sample.promptTokens - cached - audio);
  const imageOut = rates.outputImage
    ? Math.min(sample.imageOutputTokens ?? 0, sample.candidatesTokens)
    : 0;
  const textOut = sample.candidatesTokens - imageOut + sample.thoughtsTokens;
  const usd =
    (textIn * rates.input +
      audio * (rates.inputAudio ?? rates.input) +
      cached * (rates.cached ?? rates.input) +
      textOut * rates.output +
      imageOut * (rates.outputImage ?? rates.output)) /
    1_000_000;
  return roundCost(sample.batch ? usd * GEMINI_BATCH_PRICE_FACTOR : usd);
}

/**
 * Image output tokens of one generated picture, per model and output size (`imageConfig.imageSize`:
 * "1K", "2K", "4K", "8K"). Model id prefix -> tokens; the longest matching prefix wins. Source:
 * the pricing page above, checked on 2026-12-10 for `gemini-nano-banana-3`.
 */
export const GEMINI_IMAGE_OUTPUT_TOKENS: Record<string, Record<string, number>> = {
  "gemini-nano-banana-3": { "1K": 1_120, "2K": 1_680, "4K": 3_780, "8K": 11_340 },
};

/** Tokens of one picture for a model or size the table above does not list (a flat estimate). */
export const DEFAULT_IMAGE_OUTPUT_TOKENS = 1_290;

/** Image output tokens of one `size` picture from `model`, for cost estimates before the call. */
export function imageOutputTokens(model: string, size: string): number {
  const key = longestPrefix(GEMINI_IMAGE_OUTPUT_TOKENS, model);
  return (key ? GEMINI_IMAGE_OUTPUT_TOKENS[key]?.[size] : undefined) ?? DEFAULT_IMAGE_OUTPUT_TOKENS;
}

/** Input tokens of one picture sent to a Gemini image model (pricing page, NB3). */
export const GEMINI_IMAGE_INPUT_TOKENS = 1_120;
/**
 * Pictures a layer split (`image.layers`, "Katmanlara ayır") is estimated at: the model chooses
 * how many (3–6 asked; the real tries returned 3, docs/NB3-API-NOTLARI.md §4).
 */
export const IMAGE_LAYERS_ESTIMATE_OUTPUTS = 4;
/** Text tokens a picture prompt is estimated at (the worker's budget reservation uses the same). */
export const IMAGE_PROMPT_ESTIMATE_TOKENS = 500;
/** One picture of a model without a price row. */
export const UNPRICED_IMAGE_USD = 0.04;

/**
 * The estimated USD of one layer split before it runs (the confirmation's "≈ X $"): one input
 * picture and its prompt, `IMAGE_LAYERS_ESTIMATE_OUTPUTS` pictures of `imageSize` out. The worker
 * reserves the same amount from the budget before the call; the recorded cost is the real one
 * (it also counts the model's thinking, ≈ 0,01–0,02 $).
 */
export function estimateImageLayersUsd(
  model: string,
  imageSize = "1K",
  at: Date = new Date(),
): number {
  const pictures = IMAGE_LAYERS_ESTIMATE_OUTPUTS * imageOutputTokens(model, imageSize);
  return (
    aiCallCostUsd(
      {
        provider: "gemini",
        model,
        inputTokens: IMAGE_PROMPT_ESTIMATE_TOKENS + GEMINI_IMAGE_INPUT_TOKENS,
        imageOutputTokens: pictures,
      },
      at,
    ) ?? UNPRICED_IMAGE_USD * IMAGE_LAYERS_ESTIMATE_OUTPUTS
  );
}

/**
 * Thinking tokens a masked edit (`image.edit`) is estimated at: the real NB3 try spent ≈ 970
 * (0,0443 $ in all at 1K, docs/NB3-API-NOTLARI.md §3, §9).
 */
export const IMAGE_EDIT_THINKING_TOKENS = 1_000;

/**
 * The estimated USD of one masked edit ("Alanı düzelt") before it runs (the editor's "≈ X $"): two
 * input pictures (the picture and its mask) plus `references`, the prompt, the model's thinking and
 * one picture of `imageSize` out — NB3 1K ≈ 0,045 $ (measured 0,044 $), 2K ≈ 0,062 $. The worker
 * reserves its own estimate before the call (without the thinking); the recorded cost is the real
 * one. `mode` (`image.edit`'s): `erase` / `expand` as `area`; `remove-background` / `edit` one
 * picture in (≈ 0,044 $ at 1K); `generate` none but the references; `upscale` one picture in, no
 * text, no thinking, the output at `imageSize` (2K ≈ 0,052 $, 4K ≈ 0,115 $).
 */
export function estimateImageEditUsd(
  model: string,
  imageSize = "1K",
  at: Date = new Date(),
  references = 0,
  mode: ImageEditEstimateMode = "area",
): number {
  const picture = imageOutputTokens(model, imageSize);
  // Pictures in: the picture (none to generate) and its mask (area, erase, expand) + references.
  const own =
    mode === "generate"
      ? 0
      : mode === "area" || mode === "erase" || mode === "expand" || mode === "harmonize"
        ? 2
        : 1;
  const refs =
    mode === "upscale" || mode === "remove-background" ? 0 : Math.max(0, Math.floor(references));
  // An upscale sends no text and the model doesn't think (docs/NB3-API-NOTLARI.md §6).
  const upscale = mode === "upscale";
  return (
    aiCallCostUsd(
      {
        provider: "gemini",
        model,
        inputTokens:
          (upscale ? 0 : IMAGE_PROMPT_ESTIMATE_TOKENS) + (own + refs) * GEMINI_IMAGE_INPUT_TOKENS,
        thoughtsTokens: upscale ? 0 : IMAGE_EDIT_THINKING_TOKENS,
        imageOutputTokens: picture,
      },
      at,
    ) ?? UNPRICED_IMAGE_USD
  );
}

/**
 * `image.edit`'s modes as the estimate counts them (the contract's `ImageEditMode`, kept here as
 * plain strings: pricing does not import the job schemas).
 */
export type ImageEditEstimateMode =
  | "area"
  | "erase"
  | "remove-background"
  | "upscale"
  | "expand"
  | "edit"
  | "generate"
  | "harmonize";

// --- OpenAI -------------------------------------------------------------------------------------

/**
 * OpenAI API prices (Standard tier, Responses API), USD per 1M tokens. Reasoning tokens are billed
 * as output. Source: https://openai.com/api/pricing/, checked on OPENAI_PRICING_CHECKED_AT for
 * the models listed. Newer models (the gpt-6 family, gpt-5.5, gpt-5.6) are not listed yet: their
 * calls are recorded unpriced until their prices are added here.
 */
export const OPENAI_PRICING_CHECKED_AT = "2026-11-18";
export const OPENAI_PRICING_SOURCE = "https://openai.com/api/pricing/";

export interface OpenAiPrice {
  from?: string;
  input: number;
  /** Cached input. */
  cached?: number;
  output: number;
}

export const OPENAI_PRICES: Record<string, OpenAiPrice[]> = {
  "gpt-5.2": [{ input: 1.75, cached: 0.175, output: 14 }],
  "gpt-5.1": [{ input: 1.25, cached: 0.125, output: 10 }],
  "gpt-5": [{ input: 1.25, cached: 0.125, output: 10 }],
  "gpt-5-mini": [{ input: 0.25, cached: 0.025, output: 2 }],
  "gpt-5-nano": [{ input: 0.05, cached: 0.005, output: 0.4 }],
  "gpt-4.1": [{ input: 2, cached: 0.5, output: 8 }],
  "gpt-4.1-mini": [{ input: 0.4, cached: 0.1, output: 1.6 }],
  "gpt-4.1-nano": [{ input: 0.1, cached: 0.025, output: 0.4 }],
  "gpt-4o": [{ input: 2.5, cached: 1.25, output: 10 }],
  "gpt-4o-mini": [{ input: 0.15, cached: 0.075, output: 0.6 }],
  o3: [{ input: 2, cached: 0.5, output: 8 }],
  "o4-mini": [{ input: 1.1, cached: 0.275, output: 4.4 }],
};

export interface OpenAiUsageSample {
  model: string;
  /** `input_tokens` (cached included). */
  inputTokens: number;
  /** `input_tokens_details.cached_tokens`. */
  cachedTokens: number;
  /** `output_tokens` (reasoning included). */
  outputTokens: number;
  /** `output_tokens_details.reasoning_tokens` (already in `outputTokens`; informational). */
  reasoningTokens?: number;
}

export function openAiPriceFor(model: string, at: Date = new Date()): OpenAiPrice | null {
  const key = longestPrefix(OPENAI_PRICES, model);
  return key ? datedEntry(OPENAI_PRICES[key] ?? [], at) : null;
}

/** USD for one Responses API request, or null when the model has no price. */
export function openAiCostUsd(sample: OpenAiUsageSample, at: Date = new Date()): number | null {
  const price = openAiPriceFor(sample.model, at);
  if (!price) return null;
  const cached = Math.min(sample.cachedTokens, sample.inputTokens);
  const usd =
    ((sample.inputTokens - cached) * price.input +
      cached * (price.cached ?? price.input) +
      sample.outputTokens * price.output) /
    1_000_000;
  return roundCost(usd);
}

// --- Anthropic (Claude API) ----------------------------------------------------------------------

/**
 * Claude API prices (Anthropic first-party, standard speed), USD per 1M tokens. Used for Claude
 * Code calls made on the owner's Anthropic API key (`claudeAuth: api_key`); calls on the
 * subscription are not billed per call and are not recorded.
 *
 * Source: Anthropic's model and pricing tables (https://platform.claude.com/docs/en/about-claude/pricing),
 * checked on ANTHROPIC_PRICING_CHECKED_AT. `cacheRead` is the cache hit price; a model without it
 * reads at 0.1x input. Cache writes cost 1.25x input with the 5-minute TTL and 2x with the 1-hour
 * TTL (the one Claude Code mostly writes).
 * Claude Haiku 5.5 charges more when one request's prompt is above `longContext.above` tokens.
 */
export const ANTHROPIC_PRICING_CHECKED_AT = "2026-12-07";
export const ANTHROPIC_PRICING_SOURCE = "https://platform.claude.com/docs/en/about-claude/pricing";

export interface AnthropicRates {
  input: number;
  output: number;
  /** Cache read (hit); default 0.1x `input`. */
  cacheRead?: number;
}

export interface AnthropicPrice extends AnthropicRates {
  from?: string;
  /** Prompt above this many tokens: these rates instead. */
  longContext?: { above: number } & AnthropicRates;
}

/** Cache writes with the 5-minute TTL, as a multiple of the input price. */
export const ANTHROPIC_CACHE_WRITE_FACTOR = 1.25;
/** Cache writes with the 1-hour TTL, as a multiple of the input price. */
export const ANTHROPIC_CACHE_WRITE_1H_FACTOR = 2;

/** Model id prefix -> prices. The longest matching prefix wins (dated ids match their family). */
export const ANTHROPIC_PRICES: Record<string, AnthropicPrice[]> = {
  "claude-fable-5-2": [{ input: 8, output: 40, cacheRead: 0.2 }],
  "claude-mythos-5-2": [{ input: 8, output: 40, cacheRead: 0.2 }],
  "claude-fable-5-1": [{ input: 10, output: 50, cacheRead: 0.25 }],
  "claude-mythos-5-1": [{ input: 10, output: 50, cacheRead: 0.25 }],
  "claude-fable-5": [{ input: 10, output: 50, cacheRead: 1 }],
  "claude-opus-5-5": [{ input: 4, output: 20, cacheRead: 0.2 }],
  "claude-opus-5": [{ input: 5, output: 25 }],
  "claude-opus-4-8": [{ input: 5, output: 25 }],
  "claude-opus-4-7": [{ input: 5, output: 25 }],
  "claude-opus-4-6": [{ input: 5, output: 25 }],
  "claude-sonnet-5-5": [{ input: 2, output: 10, cacheRead: 0.1 }],
  "claude-sonnet-5": [{ input: 2, output: 10 }],
  "claude-sonnet-4-6": [{ input: 3, output: 15 }],
  "claude-haiku-5-5": [
    {
      input: 0.1,
      output: 0.5,
      longContext: { above: 100_000, input: 0.5, output: 2.5 },
    },
  ],
  "claude-haiku-4-5": [{ input: 1, output: 5 }],
};

/** What one Claude call used (the Messages API `usage`, or Claude Code's per-model usage). */
export interface AnthropicUsageSample {
  model: string;
  /** `input_tokens`: the uncached part of the prompt only. */
  inputTokens: number;
  outputTokens: number;
  /** `cache_read_input_tokens`. */
  cacheReadTokens: number;
  /** `cache_creation_input_tokens` (both TTLs). */
  cacheWriteTokens: number;
  /** The part of `cacheWriteTokens` written with the 1-hour TTL (`ephemeral_1h_input_tokens`). */
  cacheWrite1hTokens?: number;
}

export function anthropicPriceFor(model: string, at: Date = new Date()): AnthropicPrice | null {
  const key = longestPrefix(ANTHROPIC_PRICES, model);
  return key ? datedEntry(ANTHROPIC_PRICES[key] ?? [], at) : null;
}

/** USD for one Claude call, or null when the model has no price. */
export function anthropicCostUsd(
  sample: AnthropicUsageSample,
  at: Date = new Date(),
): number | null {
  const price = anthropicPriceFor(sample.model, at);
  if (!price) return null;
  const input = Math.max(0, sample.inputTokens);
  const read = Math.max(0, sample.cacheReadTokens);
  const write = Math.max(0, sample.cacheWriteTokens);
  const write1h = Math.min(write, Math.max(0, sample.cacheWrite1hTokens ?? 0));
  const prompt = input + read + write;
  const rates: AnthropicRates =
    price.longContext && prompt > price.longContext.above ? price.longContext : price;
  const usd =
    (input * rates.input +
      (write - write1h) * rates.input * ANTHROPIC_CACHE_WRITE_FACTOR +
      write1h * rates.input * ANTHROPIC_CACHE_WRITE_1H_FACTOR +
      read * (rates.cacheRead ?? rates.input * 0.1) +
      Math.max(0, sample.outputTokens) * rates.output) /
    1_000_000;
  return roundCost(usd);
}

// --- ElevenLabs ---------------------------------------------------------------------------------

/**
 * ElevenLabs text-to-speech, USD per 1,000 characters. The API price page lists one dollar price
 * per model ("Price per 1K characters"; "Dollar prices are the same on every plan", self-serve
 * plans deduct credits at a plan-specific rate): v3 and v2 Multilingual $0.08, Flash / Turbo
 * $0.04 — the dated entries, from the day (UTC) they were read on the page. The earlier entries
 * were the Creator plan's extra-credit price; older usage records keep the price they had.
 * Source: https://elevenlabs.io/pricing/api, checked on ELEVENLABS_PRICING_CHECKED_AT (Istanbul).
 */
export const ELEVENLABS_PRICING_CHECKED_AT = "2026-12-04";
export const ELEVENLABS_PRICING_SOURCE = "https://elevenlabs.io/pricing/api";

export interface CharacterPrice {
  from?: string;
  /** USD per 1,000 characters. */
  per1kChars: number;
}

export const ELEVENLABS_PRICES: Record<string, CharacterPrice[]> = {
  eleven_multilingual_v2: [{ per1kChars: 0.3 }, { from: "2026-12-03", per1kChars: 0.08 }],
  eleven_v3: [{ per1kChars: 0.3 }, { from: "2026-12-03", per1kChars: 0.08 }],
  eleven_flash_v2_5: [{ per1kChars: 0.15 }, { from: "2026-12-03", per1kChars: 0.04 }],
  eleven_turbo_v2_5: [{ per1kChars: 0.15 }, { from: "2026-12-03", per1kChars: 0.04 }],
};

export function elevenLabsCostUsd(
  model: string,
  characters: number,
  at: Date = new Date(),
): number | null {
  const key = longestPrefix(ELEVENLABS_PRICES, model);
  const price = key ? datedEntry(ELEVENLABS_PRICES[key] ?? [], at) : null;
  if (!price) return null;
  return roundCost((Math.max(0, characters) * price.per1kChars) / 1_000);
}

/**
 * ElevenLabs Music (`POST /v1/music`), USD per minute of generated music. The API price page
 * says "Eleven Music is $0.15 per minute" on every plan (self-serve plans deduct credits at
 * that rate). Source: https://elevenlabs.io/pricing/api, checked on
 * ELEVENLABS_MUSIC_PRICING_CHECKED_AT. Usage records carry the generated seconds as
 * `inputTokens` (provider `elevenlabs`, model `music_…`).
 */
export const ELEVENLABS_MUSIC_PRICING_CHECKED_AT = "2026-12-04";
export const ELEVENLABS_MUSIC_PRICING_SOURCE = "https://elevenlabs.io/pricing/api";

export interface MinutePrice {
  from?: string;
  /** USD per minute of output. */
  perMinute: number;
}

export const ELEVENLABS_MUSIC_PRICES: Record<string, MinutePrice[]> = {
  music_v2_5: [{ perMinute: 0.15 }],
  music_v2: [{ perMinute: 0.15 }],
  music_v1: [{ perMinute: 0.15 }],
};

/** Whether an ElevenLabs model id is a music model (`music_v2_5`, …). */
export function isElevenLabsMusicModel(model: string): boolean {
  return model.startsWith("music_");
}

/** USD of `seconds` of generated music, or null when the model has no price. */
export function elevenLabsMusicCostUsd(
  model: string,
  seconds: number,
  at: Date = new Date(),
): number | null {
  const key = longestPrefix(ELEVENLABS_MUSIC_PRICES, model);
  const price = key ? datedEntry(ELEVENLABS_MUSIC_PRICES[key] ?? [], at) : null;
  if (!price) return null;
  return roundCost((Math.max(0, seconds) / 60) * price.perMinute);
}

// --- one helper for estimates --------------------------------------------------------------------

/** One planned or finished call, for `aiCallCostUsd`. */
export interface AiCallEstimate {
  provider: "gemini" | "openai" | "elevenlabs" | "claude" | "codex" | "antigravity" | "anthropic";
  model: string;
  /** Prompt tokens (cached included); characters for ElevenLabs. */
  inputTokens: number;
  outputTokens?: number;
  cachedTokens?: number;
  /** Gemini thinking tokens (billed as output). */
  thoughtsTokens?: number;
  /** Gemini image models: image output tokens (per picture: `imageOutputTokens(model, size)`). */
  imageOutputTokens?: number;
  /** Gemini through the Batch API (`GEMINI_BATCH_PRICE_FACTOR` of the price). */
  batch?: boolean;
}

/**
 * USD of one call from the tables above; null when the model has no price. Claude (the Mac's
 * subscription), Codex (a ChatGPT sign-in) and Antigravity (a Google sign-in) are not billed per
 * call: 0. `anthropic` (Claude on an API key): `cachedTokens` are read as cache hits.
 */
export function aiCallCostUsd(call: AiCallEstimate, at: Date = new Date()): number | null {
  switch (call.provider) {
    case "gemini":
      return geminiCostUsd(
        {
          model: call.model,
          promptTokens: call.inputTokens,
          cachedTokens: call.cachedTokens ?? 0,
          candidatesTokens: (call.outputTokens ?? 0) + (call.imageOutputTokens ?? 0),
          thoughtsTokens: call.thoughtsTokens ?? 0,
          imageOutputTokens: call.imageOutputTokens ?? 0,
          ...(call.batch ? { batch: true } : {}),
        },
        at,
      );
    case "openai":
      return openAiCostUsd(
        {
          model: call.model,
          inputTokens: call.inputTokens,
          cachedTokens: call.cachedTokens ?? 0,
          outputTokens: call.outputTokens ?? 0,
        },
        at,
      );
    case "anthropic": {
      const cached = Math.min(call.cachedTokens ?? 0, call.inputTokens);
      return anthropicCostUsd(
        {
          model: call.model,
          inputTokens: call.inputTokens - cached,
          cacheReadTokens: cached,
          cacheWriteTokens: 0,
          outputTokens: call.outputTokens ?? 0,
        },
        at,
      );
    }
    case "elevenlabs":
      // Music records carry seconds, voice-overs characters.
      return isElevenLabsMusicModel(call.model)
        ? elevenLabsMusicCostUsd(call.model, call.inputTokens, at)
        : elevenLabsCostUsd(call.model, call.inputTokens, at);
    default:
      return 0;
  }
}

function roundCost(usd: number): number {
  return Math.round(usd * 1_000_000_000) / 1_000_000_000;
}
