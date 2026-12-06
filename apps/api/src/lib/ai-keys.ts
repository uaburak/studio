import {
  type AiBudget,
  type AiKeyProvider,
  type AiKeyState,
  type AiPreferences,
  type AiSpendTotals,
  ClaudeAuthMode,
  ClaudeLimitChoice,
  type ClaudeLimitDecision,
  ClaudeLimitMode,
  DEFAULT_CLAUDE_AUTH_MODE,
  DEFAULT_CLAUDE_LIMIT_MODE,
} from "@studio/contract";
import { eq } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import type { Db } from "../db/client.ts";
import { aiKeys, aiSettings } from "../db/schema.ts";
import { decryptSetting, encryptSetting, type VaultEnv } from "./token-vault.ts";

/*
 * AI provider keys in the token vault (roadmap 7) and the spend arithmetic (roadmap 11).
 * Keys are sealed per provider (`ai_key:<provider>` as the vault's additional data) and never
 * leave the API except to the worker. Error texts from the providers are cleaned of the key.
 */

export type AiKeyRow = typeof aiKeys.$inferSelect;

const SETTINGS_ID = "main";
const MAX_MODELS = 300;

function settingName(provider: AiKeyProvider): string {
  return `ai_key:${provider}`;
}

/** "…a1B2": the last 4 characters (never more). */
export function keyHint(key: string): string {
  return `…${key.slice(-4)}`;
}

function clean(text: string, key: string): string {
  const out = key.length >= 4 ? text.split(key).join("[anahtar]") : text;
  return out.replace(/\s+/g, " ").trim().slice(0, 300);
}

export interface KeyCheck {
  /** false: the provider refused the key; null: could not tell (network, rate limit). */
  valid: boolean | null;
  detail: string;
  models: string[];
}

async function readError(res: Response, key: string): Promise<string> {
  const raw = await res.text().catch(() => "");
  try {
    const parsed = JSON.parse(raw) as { error?: { message?: string } | string };
    const message = typeof parsed.error === "string" ? parsed.error : parsed.error?.message;
    if (message) return clean(message, key);
  } catch {
    // not JSON
  }
  return clean(raw || `HTTP ${res.status}`, key);
}

/** `GET v1beta/models` (free): is the key accepted, and which models does it list? */
export async function checkGeminiKey(
  key: string,
  doFetch: typeof fetch = globalThis.fetch,
): Promise<KeyCheck> {
  let res: Response;
  try {
    res = await doFetch("https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000", {
      headers: { "x-goog-api-key": key, accept: "application/json" },
    });
  } catch {
    return { valid: null, detail: "Google'a ulaşılamadı; anahtar denetlenemedi.", models: [] };
  }
  if (res.ok) {
    const body = (await res.json().catch(() => ({}))) as {
      models?: { name?: string; supportedGenerationMethods?: string[] }[];
    };
    const models = (body.models ?? [])
      .filter((m) => !m.supportedGenerationMethods || m.supportedGenerationMethods.length > 0)
      .map((m) => (m.name ?? "").replace(/^models\//, ""))
      .filter((id) => id.length > 0 && id.length <= 128)
      .slice(0, MAX_MODELS);
    return { valid: true, detail: `Anahtar geçerli · ${models.length} model`, models };
  }
  const message = await readError(res, key);
  if (res.status === 429) {
    return { valid: null, detail: `Google hız sınırı: ${message}`, models: [] };
  }
  if (res.status >= 500) {
    return { valid: null, detail: `Google yanıt veremedi (HTTP ${res.status}).`, models: [] };
  }
  return { valid: false, detail: `Anahtar geçersiz: ${message}`, models: [] };
}

/** `GET v1/models` (free): is the key accepted, and which models does it list? */
export async function checkOpenAiKey(
  key: string,
  doFetch: typeof fetch = globalThis.fetch,
): Promise<KeyCheck> {
  let res: Response;
  try {
    res = await doFetch("https://api.openai.com/v1/models", {
      headers: { authorization: `Bearer ${key}`, accept: "application/json" },
    });
  } catch {
    return { valid: null, detail: "OpenAI'ye ulaşılamadı; anahtar denetlenemedi.", models: [] };
  }
  if (res.ok) {
    const body = (await res.json().catch(() => ({}))) as { data?: { id?: string }[] };
    const models = (body.data ?? [])
      .map((m) => m.id ?? "")
      .filter((id) => id.length > 0 && id.length <= 128)
      .sort()
      .slice(0, MAX_MODELS);
    return { valid: true, detail: `Anahtar geçerli · ${models.length} model`, models };
  }
  const message = await readError(res, key);
  if (res.status === 429) {
    return { valid: null, detail: `OpenAI hız sınırı: ${message}`, models: [] };
  }
  if (res.status >= 500) {
    return { valid: null, detail: `OpenAI yanıt veremedi (HTTP ${res.status}).`, models: [] };
  }
  return { valid: false, detail: `Anahtar geçersiz: ${message}`, models: [] };
}

/** Anthropic's API version header for the models listing. */
const ANTHROPIC_VERSION = "2023-06-01";

/**
 * `GET v1/models` (free, no tokens): is the Anthropic key accepted, and which Claude models does
 * it list? Pages through the list (at most 5 pages).
 */
export async function checkAnthropicKey(
  key: string,
  doFetch: typeof fetch = globalThis.fetch,
): Promise<KeyCheck> {
  const models: string[] = [];
  let afterId: string | null = null;
  for (let page = 0; page < 5; page++) {
    const url = new URL("https://api.anthropic.com/v1/models");
    url.searchParams.set("limit", "1000");
    if (afterId) url.searchParams.set("after_id", afterId);
    let res: Response;
    try {
      res = await doFetch(url.toString(), {
        headers: {
          "x-api-key": key,
          "anthropic-version": ANTHROPIC_VERSION,
          accept: "application/json",
        },
      });
    } catch {
      return {
        valid: null,
        detail: "Anthropic'e ulaşılamadı; anahtar denetlenemedi.",
        models: [],
      };
    }
    if (!res.ok) {
      const message = await readError(res, key);
      if (res.status === 429) {
        return { valid: null, detail: `Anthropic hız sınırı: ${message}`, models: [] };
      }
      if (res.status >= 500) {
        return {
          valid: null,
          detail: `Anthropic yanıt veremedi (HTTP ${res.status}).`,
          models: [],
        };
      }
      return { valid: false, detail: `Anahtar geçersiz: ${message}`, models: [] };
    }
    const body = (await res.json().catch(() => ({}))) as {
      data?: { id?: string }[];
      has_more?: boolean;
      last_id?: string | null;
    };
    for (const m of body.data ?? []) {
      const id = m.id ?? "";
      if (id.length > 0 && id.length <= 128) models.push(id);
    }
    if (!body.has_more || !body.last_id || models.length >= MAX_MODELS) break;
    afterId = body.last_id;
  }
  const list = [...new Set(models)].sort().slice(0, MAX_MODELS);
  return { valid: true, detail: `Anahtar geçerli · ${list.length} model`, models: list };
}

export function checkKey(
  provider: AiKeyProvider,
  key: string,
  doFetch: typeof fetch = globalThis.fetch,
): Promise<KeyCheck> {
  switch (provider) {
    case "gemini":
      return checkGeminiKey(key, doFetch);
    case "openai":
      return checkOpenAiKey(key, doFetch);
    case "anthropic":
      return checkAnthropicKey(key, doFetch);
  }
}

function parseModels(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed.filter((m): m is string => typeof m === "string") : [];
  } catch {
    return [];
  }
}

export function toKeyState(provider: AiKeyProvider, row: AiKeyRow | null | undefined): AiKeyState {
  if (!row) {
    return {
      provider,
      configured: false,
      hint: null,
      valid: null,
      checkedAt: null,
      detail: null,
      models: [],
      updatedAt: null,
    };
  }
  return {
    provider,
    configured: true,
    hint: row.hint,
    valid: row.valid ?? null,
    checkedAt: row.checkedAt ? row.checkedAt.toISOString() : null,
    detail: row.detail,
    models: parseModels(row.models),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export async function loadKeyRow(db: Db, provider: AiKeyProvider): Promise<AiKeyRow | null> {
  return (await db.query.aiKeys.findFirst({ where: eq(aiKeys.provider, provider) })) ?? null;
}

export async function saveKey(
  db: Db,
  env: VaultEnv,
  provider: AiKeyProvider,
  key: string,
  check: KeyCheck,
  /** Written in the same batch (the audit entry). */
  extra: BatchItem<"sqlite">[] = [],
): Promise<AiKeyRow> {
  const sealed = await encryptSetting(env, settingName(provider), key);
  const now = new Date();
  const values = {
    ciphertext: sealed.ciphertext,
    iv: sealed.iv,
    keyVersion: sealed.keyVersion,
    hint: keyHint(key),
    valid: check.valid,
    checkedAt: now,
    detail: check.detail,
    models: JSON.stringify(check.models),
    updatedAt: now,
  };
  await db.batch([
    db
      .insert(aiKeys)
      .values({ provider, ...values, createdAt: now })
      .onConflictDoUpdate({ target: aiKeys.provider, set: values }),
    ...extra,
  ]);
  return (await loadKeyRow(db, provider)) as AiKeyRow;
}

export async function recordCheck(
  db: Db,
  provider: AiKeyProvider,
  check: KeyCheck,
): Promise<AiKeyRow | null> {
  const now = new Date();
  await db
    .update(aiKeys)
    .set({
      valid: check.valid,
      checkedAt: now,
      detail: check.detail,
      // An unreachable service keeps the model list of the last good check.
      ...(check.valid === null ? {} : { models: JSON.stringify(check.models) }),
      updatedAt: now,
    })
    .where(eq(aiKeys.provider, provider));
  return loadKeyRow(db, provider);
}

/** The plaintext key, or null when there is none or the vault cannot open it. */
export async function openKey(
  env: VaultEnv,
  provider: AiKeyProvider,
  row: AiKeyRow | null,
): Promise<string | null> {
  if (!row) return null;
  try {
    return await decryptSetting(env, settingName(provider), {
      ciphertext: row.ciphertext,
      iv: row.iv,
      keyVersion: row.keyVersion,
    });
  } catch {
    return null;
  }
}

// --- spend --------------------------------------------------------------------------------------

/** Start of the caller's local day and month as UTC ms (`tzOffset` = `getTimezoneOffset()`). */
export function periodStarts(nowMs: number, tzOffset: number): { day: number; month: number } {
  const shift = tzOffset * 60_000;
  const local = new Date(nowMs - shift);
  const y = local.getUTCFullYear();
  const m = local.getUTCMonth();
  const d = local.getUTCDate();
  return { day: Date.UTC(y, m, d) + shift, month: Date.UTC(y, m, 1) + shift };
}

export function emptyTotals(): AiSpendTotals {
  return {
    costUsd: 0,
    calls: 0,
    unpricedCalls: 0,
    inputTokens: 0,
    outputTokens: 0,
    thoughtsTokens: 0,
  };
}

/** Sum per-model rows (SQLite sums come back as numbers or null). */
export function sumTotals(rows: readonly AiSpendTotals[]): AiSpendTotals {
  const out = emptyTotals();
  for (const r of rows) {
    out.costUsd += r.costUsd;
    out.calls += r.calls;
    out.unpricedCalls += r.unpricedCalls;
    out.inputTokens += r.inputTokens;
    out.outputTokens += r.outputTokens;
    out.thoughtsTokens += r.thoughtsTokens;
  }
  out.costUsd = roundUsd(out.costUsd);
  return out;
}

export function roundUsd(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}

export function toTotals(row: {
  costUsd: number | null;
  calls: number | null;
  unpricedCalls: number | null;
  inputTokens: number | null;
  outputTokens: number | null;
  thoughtsTokens: number | null;
}): AiSpendTotals {
  return {
    costUsd: roundUsd(Number(row.costUsd ?? 0)),
    calls: Number(row.calls ?? 0),
    unpricedCalls: Number(row.unpricedCalls ?? 0),
    inputTokens: Number(row.inputTokens ?? 0),
    outputTokens: Number(row.outputTokens ?? 0),
    thoughtsTokens: Number(row.thoughtsTokens ?? 0),
  };
}

/** True when paid calls must stop: `stopAtBudget` is on and the month's spend reached the budget. */
export function budgetExhausted(
  monthlyUsd: number | null,
  spentUsd: number,
  stopAtBudget: boolean,
): boolean {
  return stopAtBudget && monthlyUsd !== null && spentUsd >= monthlyUsd;
}

/** Budget state; warns from 80 % of the budget on. */
export function budgetState(
  monthlyUsd: number | null,
  spentUsd: number,
  stopAtBudget = false,
): AiBudget {
  if (monthlyUsd === null) {
    return {
      monthlyUsd: null,
      remainingUsd: null,
      usedPercent: null,
      warning: false,
      stopAtBudget,
      exhausted: false,
    };
  }
  const usedPercent =
    monthlyUsd > 0 ? Math.round((spentUsd / monthlyUsd) * 1000) / 10 : spentUsd > 0 ? 100 : 0;
  return {
    monthlyUsd,
    remainingUsd: roundUsd(monthlyUsd - spentUsd),
    usedPercent,
    warning: usedPercent >= 80,
    stopAtBudget,
    exhausted: budgetExhausted(monthlyUsd, spentUsd, stopAtBudget),
  };
}

export function sortModels<T extends AiSpendTotals>(rows: T[]): T[] {
  return [...rows].sort((a, b) => b.costUsd - a.costUsd || b.calls - a.calls);
}

// --- settings and preferences (S7) ---------------------------------------------------------------

export type AiSettingsRow = typeof aiSettings.$inferSelect;

/** How long an answer to the Claude limit holds when the reset time is unknown. */
export const DEFAULT_LIMIT_DECISION_MS = 5 * 60 * 60_000;

export async function loadSettings(db: Db): Promise<AiSettingsRow | null> {
  return (await db.query.aiSettings.findFirst({ where: eq(aiSettings.id, SETTINGS_ID) })) ?? null;
}

export async function loadBudget(db: Db): Promise<number | null> {
  return (await loadSettings(db))?.geminiMonthlyBudgetUsd ?? null;
}

/** The stored mode; anything unknown (or never set) is the default `ask`. */
export function limitMode(row: AiSettingsRow | null): ClaudeLimitMode {
  const parsed = ClaudeLimitMode.safeParse(row?.claudeLimitMode);
  return parsed.success ? parsed.data : DEFAULT_CLAUDE_LIMIT_MODE;
}

/** The owner's answer to the Claude limit while it holds (`until` still ahead), else null. */
export function activeDecision(
  row: AiSettingsRow | null,
  nowMs = Date.now(),
): ClaudeLimitDecision | null {
  const choice = ClaudeLimitChoice.safeParse(row?.limitChoice);
  if (!row || !choice.success || !row.limitUntil) return null;
  if (row.limitUntil.getTime() <= nowMs) return null;
  return {
    choice: choice.data,
    until: row.limitUntil.toISOString(),
    decidedAt: (row.limitDecidedAt ?? row.updatedAt).toISOString(),
  };
}

/** How Claude Code signs in; anything unknown (or never set) is the subscription. */
export function claudeAuthMode(row: AiSettingsRow | null): ClaudeAuthMode {
  const parsed = ClaudeAuthMode.safeParse(row?.claudeAuthMode);
  return parsed.success ? parsed.data : DEFAULT_CLAUDE_AUTH_MODE;
}

export function toPreferences(row: AiSettingsRow | null, nowMs = Date.now()): AiPreferences {
  return {
    claudeLimit: limitMode(row),
    monthlyBudgetUsd: row?.geminiMonthlyBudgetUsd ?? null,
    stopAtBudget: row?.stopAtBudget ?? false,
    limitDecision: activeDecision(row, nowMs),
    mediaCaptions: row?.mediaCaptions ?? false,
    musicGeneration: row?.musicGeneration ?? false,
    claudeAuth: claudeAuthMode(row),
    updatedAt: row ? row.updatedAt.toISOString() : null,
  };
}

type SettingsPatch = Partial<Omit<AiSettingsRow, "id" | "updatedAt">>;

/** Upsert the single settings row with only the given columns. */
async function patchSettings(
  db: Db,
  patch: SettingsPatch,
  extra: BatchItem<"sqlite">[] = [],
): Promise<void> {
  const now = new Date();
  await db.batch([
    db
      .insert(aiSettings)
      .values({ id: SETTINGS_ID, ...patch, updatedAt: now })
      .onConflictDoUpdate({ target: aiSettings.id, set: { ...patch, updatedAt: now } }),
    ...extra,
  ]);
}

/**
 * U8: the first budget ever set turns "Bütçe dolunca dur" on — unless the owner chose the switch
 * explicitly before (`stopAtBudgetSetAt`) or chooses it in the same request, or it is on already.
 * Only the move from no budget to a budget counts; stored values are never changed otherwise.
 */
export function stopsByDefault(
  before: AiSettingsRow | null,
  input: { monthlyBudgetUsd?: number | null | undefined; stopAtBudget?: boolean | undefined },
): boolean {
  if (input.stopAtBudget !== undefined) return false;
  if (input.monthlyBudgetUsd === undefined || input.monthlyBudgetUsd === null) return false;
  if ((before?.geminiMonthlyBudgetUsd ?? null) !== null) return false;
  if (before?.stopAtBudgetSetAt) return false;
  return !(before?.stopAtBudget ?? false);
}

/**
 * `extra`: written in the same batch (the audit entry). `stopByDefault` (see `stopsByDefault`)
 * turns "Bütçe dolunca dur" on without recording it as the owner's own choice.
 */
export async function saveBudget(
  db: Db,
  monthlyUsd: number | null,
  extra: BatchItem<"sqlite">[] = [],
  opts: { stopByDefault?: boolean } = {},
): Promise<void> {
  await patchSettings(
    db,
    { geminiMonthlyBudgetUsd: monthlyUsd, ...(opts.stopByDefault ? { stopAtBudget: true } : {}) },
    extra,
  );
}

/**
 * Only the fields sent change. A new Claude-limit mode drops the answer given under the old one
 * (it was an answer to `ask`). A `stopAtBudget` sent is the owner's explicit choice (recorded in
 * `stopAtBudgetSetAt`); `stopByDefault` turns it on without that (U8, `stopsByDefault`).
 */
export async function savePreferences(
  db: Db,
  input: {
    claudeLimit?: ClaudeLimitMode;
    monthlyBudgetUsd?: number | null;
    stopAtBudget?: boolean;
    mediaCaptions?: boolean;
    musicGeneration?: boolean;
    claudeAuth?: ClaudeAuthMode;
  },
  /** Written in the same batch when anything changes (the audit entry). */
  extra: BatchItem<"sqlite">[] = [],
  opts: { stopByDefault?: boolean } = {},
): Promise<void> {
  const patch: SettingsPatch = {};
  if (input.claudeLimit !== undefined) {
    const current = limitMode(await loadSettings(db));
    patch.claudeLimitMode = input.claudeLimit;
    if (input.claudeLimit !== current) {
      patch.limitChoice = null;
      patch.limitUntil = null;
      patch.limitDecidedAt = null;
    }
  }
  if (input.monthlyBudgetUsd !== undefined) patch.geminiMonthlyBudgetUsd = input.monthlyBudgetUsd;
  if (input.stopAtBudget !== undefined) {
    patch.stopAtBudget = input.stopAtBudget;
    patch.stopAtBudgetSetAt = new Date();
  } else if (opts.stopByDefault) {
    patch.stopAtBudget = true;
  }
  if (input.mediaCaptions !== undefined) patch.mediaCaptions = input.mediaCaptions;
  if (input.musicGeneration !== undefined) patch.musicGeneration = input.musicGeneration;
  if (input.claudeAuth !== undefined) patch.claudeAuthMode = input.claudeAuth;
  if (Object.keys(patch).length === 0) return;
  await patchSettings(db, patch, extra);
}

export async function saveLimitDecision(
  db: Db,
  choice: ClaudeLimitChoice,
  untilMs: number,
  nowMs = Date.now(),
): Promise<void> {
  await patchSettings(db, {
    limitChoice: choice,
    limitUntil: new Date(untilMs),
    limitDecidedAt: new Date(nowMs),
  });
}

/**
 * Until when an answer holds: the reset presence reports (when still ahead), else five hours.
 */
export function decisionUntil(resetsAt: string | null | undefined, nowMs = Date.now()): number {
  const reset = resetsAt ? Date.parse(resetsAt) : Number.NaN;
  return Number.isFinite(reset) && reset > nowMs ? reset : nowMs + DEFAULT_LIMIT_DECISION_MS;
}
