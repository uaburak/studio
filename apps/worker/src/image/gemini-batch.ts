/**
 * Gemini Batch API client (`batchGenerateContent`, Faz 5): the same `generateContent` requests,
 * answered within hours at half price. Shapes from the official pages (docs/NB3-API-NOTLARI.md
 * §12); none of them was tried against the real API yet, so the reader accepts every variant the
 * pages show (state in `metadata.state` or `state`, `JOB_STATE_…` or `BATCH_STATE_…`, answers in
 * `response.inlinedResponses.inlinedResponses` or `response.inlinedResponses`, or a JSONL file).
 */
import type { GeminiImagePart } from "./gemini-image.ts";

const BASE = "https://generativelanguage.googleapis.com";
/** Inline requests must stay under 20 MB (batch-api page); a margin for the envelope. */
export const BATCH_INLINE_MAX_BYTES = 19 * 1024 * 1024;

export type BatchState = "pending" | "running" | "succeeded" | "failed" | "cancelled" | "expired";

/** One request of a batch: the `generateContent` body and the key that finds its answer. */
export interface BatchRequest {
  key: string;
  parts: readonly GeminiImagePart[];
  generationConfig: Record<string, unknown>;
}

/** One answer: the `GenerateContentResponse`, or the request's error. */
export interface BatchAnswer {
  key: string | null;
  response: unknown;
  error: { code?: number; message?: string } | null;
}

export interface BatchStatus {
  state: BatchState;
  /** In request order (keys when the service returns them). Empty until the batch ended. */
  answers: BatchAnswer[];
  /** A JSONL file of answers (`responsesFile`), when the service wrote one instead. */
  responsesFile: string | null;
}

export interface GeminiBatchClientOptions {
  apiKey: string;
  fetch?: typeof globalThis.fetch;
  signal?: AbortSignal;
}

/** A failed Batch API request: `retryable` for 429 / 5xx / network (try again later). */
export class GeminiBatchError extends Error {
  override name = "GeminiBatchError";
  constructor(
    message: string,
    readonly status: number | null,
    readonly retryable: boolean,
  ) {
    super(message);
  }
}

/** The `batchGenerateContent` body (inline requests, `metadata.key` per request). */
export function batchRequestBody(displayName: string, requests: readonly BatchRequest[]): unknown {
  return {
    batch: {
      display_name: displayName.slice(0, 120),
      input_config: {
        requests: {
          requests: requests.map((r) => ({
            request: {
              contents: [{ role: "user", parts: r.parts }],
              generationConfig: r.generationConfig,
            },
            metadata: { key: r.key },
          })),
        },
      },
    },
  };
}

/** `JOB_STATE_SUCCEEDED`, `BATCH_STATE_RUNNING`… → our state; unknown: pending. */
export function normalizeBatchState(raw: unknown): BatchState {
  const name = String(raw ?? "")
    .toUpperCase()
    .replace(/^(JOB|BATCH)_STATE_/, "");
  switch (name) {
    case "RUNNING":
      return "running";
    case "SUCCEEDED":
      return "succeeded";
    case "FAILED":
      return "failed";
    case "CANCELLED":
    case "CANCELED":
      return "cancelled";
    case "EXPIRED":
      return "expired";
    default:
      return "pending";
  }
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

/** `{inlinedResponses: [...]}` or `[...]` → the list. */
function inlinedList(value: unknown): unknown[] | null {
  if (Array.isArray(value)) return value;
  const inner = record(value).inlinedResponses;
  return Array.isArray(inner) ? inner : null;
}

function answerOf(raw: unknown): BatchAnswer {
  const item = record(raw);
  const meta = record(item.metadata);
  const key =
    typeof meta.key === "string" ? meta.key : typeof item.key === "string" ? item.key : null;
  const error =
    item.error && typeof item.error === "object" ? (item.error as BatchAnswer["error"]) : null;
  return { key, response: item.response ?? null, error };
}

/** Reads a batch (the operation `GET batches/…` returns) into its state and answers. */
export function parseBatch(body: unknown): BatchStatus {
  const op = record(body);
  const metadata = record(op.metadata);
  const response = record(op.response);
  const state = normalizeBatchState(metadata.state ?? op.state ?? (op.done ? "SUCCEEDED" : ""));
  const output = record(metadata.output ?? op.output);
  const list =
    inlinedList(response.inlinedResponses) ?? inlinedList(output.inlinedResponses) ?? null;
  const file =
    (typeof response.responsesFile === "string" && response.responsesFile) ||
    (typeof output.responsesFile === "string" && output.responsesFile) ||
    (typeof record(op.dest).fileName === "string" && (record(op.dest).fileName as string)) ||
    null;
  return { state, answers: (list ?? []).map(answerOf), responsesFile: file };
}

/** A JSONL answers file: one `{key?, response}` / GenerateContentResponse / `{error}` per line. */
export function parseAnswersFile(text: string): BatchAnswer[] {
  const out: BatchAnswer[] = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      out.push({ key: null, response: null, error: { message: "okunamayan satır" } });
      continue;
    }
    const item = record(parsed);
    if ("response" in item || "error" in item || "key" in item) out.push(answerOf(item));
    else out.push({ key: null, response: parsed, error: null });
  }
  return out;
}

/** The answer of each key: by `metadata.key` when the service returns keys, else by order. */
export function answersByKey(
  keys: readonly string[],
  answers: readonly BatchAnswer[],
): Map<string, BatchAnswer> {
  const out = new Map<string, BatchAnswer>();
  const keyed = answers.some((a) => a.key !== null);
  if (keyed) {
    for (const answer of answers)
      if (answer.key && keys.includes(answer.key)) out.set(answer.key, answer);
  } else {
    keys.forEach((key, i) => {
      const answer = answers[i];
      if (answer) out.set(key, answer);
    });
  }
  return out;
}

function sanitize(text: string, secret: string): string {
  return secret && secret.length >= 4 ? text.split(secret).join("[REDACTED]") : text;
}

export function createGeminiBatchClient(options: GeminiBatchClientOptions) {
  const { apiKey, signal } = options;
  const doFetch = options.fetch ?? globalThis.fetch.bind(globalThis);

  const request = async (
    url: string,
    init: { method: string; body?: string },
    what: string,
  ): Promise<{ text: string; json: unknown }> => {
    let res: Response;
    try {
      res = await doFetch(url, {
        method: init.method,
        headers: { "x-goog-api-key": apiKey, "content-type": "application/json" },
        ...(init.body !== undefined ? { body: init.body } : {}),
        signal: signal
          ? AbortSignal.any([signal, AbortSignal.timeout(120_000)])
          : AbortSignal.timeout(120_000),
      });
    } catch (error) {
      signal?.throwIfAborted();
      throw new GeminiBatchError(
        `Gemini Batch ${what}: bağlantı kurulamadı (${sanitize((error as Error).message, apiKey)}).`,
        null,
        true,
      );
    }
    const text = await res.text().catch(() => "");
    let json: unknown = {};
    try {
      json = text ? JSON.parse(text) : {};
    } catch {
      json = {};
    }
    if (!res.ok) {
      const message = sanitize(
        String(record(record(json).error).message ?? `HTTP ${res.status}`),
        apiKey,
      ).slice(0, 300);
      throw new GeminiBatchError(
        `Gemini Batch ${what} başarısız (HTTP ${res.status}): ${message}`,
        res.status,
        res.status === 429 || res.status >= 500,
      );
    }
    return { text, json };
  };

  return {
    /** Sends the batch; returns its name (`batches/…`). */
    async submit(model: string, body: string): Promise<string> {
      const { json } = await request(
        `${BASE}/v1beta/models/${encodeURIComponent(model)}:batchGenerateContent`,
        { method: "POST", body },
        "gönderimi",
      );
      const op = record(json);
      const name =
        (typeof op.name === "string" && op.name) ||
        (typeof record(op.metadata).name === "string" && (record(op.metadata).name as string)) ||
        "";
      if (!/^batches\/[A-Za-z0-9_-]+$/.test(name)) {
        throw new GeminiBatchError("Gemini Batch gönderimi: yanıtta batch adı yok.", null, false);
      }
      return name;
    },

    /** The batch's state and (once ended) its answers; a JSONL answers file is downloaded. */
    async get(name: string): Promise<BatchStatus> {
      const { json } = await request(`${BASE}/v1beta/${name}`, { method: "GET" }, "durumu");
      const status = parseBatch(json);
      if (status.state === "succeeded" && status.answers.length === 0 && status.responsesFile) {
        const { text } = await request(
          `${BASE}/download/v1beta/${status.responsesFile}:download?alt=media`,
          { method: "GET" },
          "sonuç dosyası",
        );
        return { ...status, answers: parseAnswersFile(text) };
      }
      return status;
    },

    async cancel(name: string): Promise<void> {
      await request(`${BASE}/v1beta/${name}:cancel`, { method: "POST", body: "{}" }, "iptali");
    },
  };
}

export type GeminiBatchClient = ReturnType<typeof createGeminiBatchClient>;
