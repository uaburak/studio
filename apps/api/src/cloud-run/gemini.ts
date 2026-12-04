import {
  type ApiClient,
  GEMINI_PRICES,
  GEMINI_PRICING_CHECKED_AT,
  type GeminiUsageSample,
  geminiCostUsd,
} from "@studio/contract";

/*
 * The Gemini REST API for the API's own runner (src/cloud-run): one `generateContent` call at a
 * time, the owner's key from the vault (`GET /api/worker/ai/credentials`, the same as a worker
 * reads), every call's tokens and price recorded like a worker's (`POST /api/worker/ai/usage`)
 * and the monthly AI budget honoured before every paid call (`GET /api/worker/ai/settings`).
 */

const GEMINI_BASE = "https://generativelanguage.googleapis.com/v1beta";
const CALL_TIMEOUT_MS = 120_000;
const MAX_TRIES = 3;

export interface GeminiPart {
  text?: string;
  thought?: boolean;
  thoughtSignature?: string;
  inlineData?: { mimeType: string; data: string };
  functionCall?: { id?: string; name: string; args?: Record<string, unknown> };
  functionResponse?: { id?: string; name: string; response: Record<string, unknown> };
  [key: string]: unknown;
}

export interface GeminiContent {
  role: "user" | "model";
  parts: GeminiPart[];
}

export interface GeminiResponse {
  candidates?: { content?: { parts?: GeminiPart[] }; finishReason?: string }[];
  usageMetadata?: {
    promptTokenCount?: number;
    candidatesTokenCount?: number;
    cachedContentTokenCount?: number;
    thoughtsTokenCount?: number;
    candidatesTokensDetails?: { modality?: string; tokenCount?: number }[];
  };
  modelVersion?: string;
}

/** A failure the Hub may retry (rate limit, Google's 5xx, network). */
export class RetryableError extends Error {
  override name = "RetryableError";
}

/** A Turkish message the owner sees as it is (no key, budget reached, refused request). */
export class OwnerFacingError extends Error {
  override name = "OwnerFacingError";
}

export const NO_KEY_MESSAGE =
  "Bulutta çalışmak için Gemini API anahtarı gerekli (Ayarlar → Yapay zekâ). Mac'te Studio açılınca bu iş orada yapılabilir.";
export const BUDGET_MESSAGE =
  "Bu ayın yapay zekâ bütçesi doldu; bulut asistanı yeni ücretli çağrı yapmıyor (Ayarlar → Yapay zekâ).";

/** Plain text / tool models the runner prefers, newest first (only priced ones: spend is known). */
const TEXT_MODEL = /^gemini-(\d+)(?:\.(\d+))?-flash(?:-preview)?$/;
export const DEFAULT_TEXT_MODEL = "gemini-2.5-flash";
export const DEFAULT_IMAGE_MODEL = "gemini-2.5-flash-image";
const IMAGE_MODELS = ["gemini-3.1-flash-image", "gemini-2.5-flash-image"];

function bare(id: string): string {
  return id.replace(/^models\//, "").trim();
}

/** The newest priced Flash model the key lists (the key check stores them), else 2.5 Flash. */
export function pickTextModel(listed: readonly string[]): string {
  const have = new Set(listed.map(bare));
  const priced = Object.keys(GEMINI_PRICES)
    .filter((id) => TEXT_MODEL.test(id))
    .sort((a, b) => version(b) - version(a));
  return priced.find((id) => have.has(id)) ?? DEFAULT_TEXT_MODEL;
}

function version(id: string): number {
  const m = TEXT_MODEL.exec(id);
  return m ? Number(m[1]) * 100 + Number(m[2] ?? 0) : 0;
}

/** Nano Banana: the first image model the key lists, else 2.5 Flash Image. */
export function pickImageModel(listed: readonly string[]): string {
  const have = new Set(listed.map(bare));
  return IMAGE_MODELS.find((id) => have.has(id)) ?? DEFAULT_IMAGE_MODEL;
}

export interface GeminiKey {
  apiKey: string;
  models: string[];
}

/** The owner's Gemini key from the vault, or an owner-facing error. */
export async function geminiKey(client: ApiClient, signal?: AbortSignal): Promise<GeminiKey> {
  const creds = await client.workerAi.credentials(signal ? { signal } : undefined);
  if (!creds.gemini?.apiKey) throw new OwnerFacingError(NO_KEY_MESSAGE);
  return { apiKey: creds.gemini.apiKey, models: creds.gemini.models };
}

/** Refuse a paid call when the owner's monthly budget is spent and set to stop. */
export async function assertBudget(client: ApiClient, signal?: AbortSignal): Promise<void> {
  const settings = await client.workerAi.settings(undefined, signal ? { signal } : undefined);
  const { monthlyUsd, stopAtBudget, spentUsd } = settings.budget;
  if (stopAtBudget && monthlyUsd !== null && spentUsd >= monthlyUsd) {
    throw new OwnerFacingError(BUDGET_MESSAGE);
  }
}

export interface UsageTarget {
  client: ApiClient;
  kind: "chat" | "generate" | "image";
  jobId: string | null;
  runId: string | null;
}

function sampleOf(model: string, res: GeminiResponse): GeminiUsageSample {
  const meta = res.usageMetadata;
  const image = (meta?.candidatesTokensDetails ?? [])
    .filter((d) => d.modality?.toUpperCase() === "IMAGE")
    .reduce((sum, d) => sum + (d.tokenCount ?? 0), 0);
  return {
    model: res.modelVersion ? bare(res.modelVersion) : model,
    promptTokens: meta?.promptTokenCount ?? 0,
    cachedTokens: meta?.cachedContentTokenCount ?? 0,
    candidatesTokens: meta?.candidatesTokenCount ?? 0,
    thoughtsTokens: meta?.thoughtsTokenCount ?? 0,
    imageOutputTokens: image,
  };
}

/** Record one call's spend (never fails the job: a lost record is logged). */
export async function recordUsage(
  target: UsageTarget,
  model: string,
  res: GeminiResponse,
): Promise<number> {
  const sample = sampleOf(model, res);
  const cost = geminiCostUsd(sample);
  try {
    await target.client.workerAi.reportUsage({
      records: [
        {
          provider: "gemini",
          model: sample.model,
          kind: target.kind,
          jobId: target.jobId,
          runId: target.runId,
          inputTokens: sample.promptTokens,
          outputTokens: sample.candidatesTokens,
          thoughtsTokens: sample.thoughtsTokens,
          cachedTokens: sample.cachedTokens,
          costUsd: cost,
          pricingVersion: GEMINI_PRICING_CHECKED_AT,
          occurredAt: new Date().toISOString(),
        },
      ],
    });
  } catch (error) {
    console.warn("cloud-run: could not record AI usage", error);
  }
  return cost ?? 0;
}

export interface GeminiCall {
  key: GeminiKey;
  model: string;
  body: Record<string, unknown>;
  fetch: typeof fetch;
  signal?: AbortSignal;
  /** Between retries (tests: no wait). */
  sleep?: (ms: number) => Promise<void>;
}

/** One `generateContent` call with up to three tries on 429 / 5xx / network errors. */
export async function generateContent(call: GeminiCall): Promise<GeminiResponse> {
  const sleep = call.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const url = `${GEMINI_BASE}/models/${encodeURIComponent(call.model)}:generateContent`;
  let last: Error = new RetryableError("Gemini yanıt vermedi");
  for (let attempt = 1; attempt <= MAX_TRIES; attempt++) {
    let res: Response;
    try {
      const signals = [AbortSignal.timeout(CALL_TIMEOUT_MS)];
      if (call.signal) signals.push(call.signal);
      res = await call.fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json", "x-goog-api-key": call.key.apiKey },
        body: JSON.stringify(call.body),
        signal: AbortSignal.any(signals),
      });
    } catch (error) {
      if (call.signal?.aborted) throw error;
      last = new RetryableError(`Gemini'ye ulaşılamadı: ${(error as Error).message}`);
      if (attempt < MAX_TRIES) await sleep(2_000 * attempt);
      continue;
    }
    if (res.ok) return (await res.json()) as GeminiResponse;
    const text = (await res.text().catch(() => "")).slice(0, 500);
    if (res.status === 429 || res.status >= 500) {
      last = new RetryableError(`Gemini HTTP ${res.status}: ${text}`);
      if (attempt < MAX_TRIES) await sleep((res.status === 429 ? 8_000 : 2_000) * attempt);
      continue;
    }
    if (res.status === 400 || res.status === 401 || res.status === 403) {
      throw new OwnerFacingError(
        res.status === 400
          ? `Gemini isteği reddetti: ${text.slice(0, 200)}`
          : "Gemini API anahtarı reddedildi (Ayarlar → Yapay zekâ'dan anahtarı kontrol et).",
      );
    }
    throw new Error(`Gemini HTTP ${res.status}: ${text}`);
  }
  throw last;
}

/** The model's text parts (no thoughts), joined. */
export function responseText(res: GeminiResponse): string {
  const parts = res.candidates?.[0]?.content?.parts ?? [];
  return parts
    .filter((p) => typeof p.text === "string" && !p.thought)
    .map((p) => p.text)
    .join("");
}
