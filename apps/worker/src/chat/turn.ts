/**
 * `chat.turn`: one Wecra-style tool-using agent turn of a conversation.
 *
 * Supports:
 * - `/usage` & `/kullanım` slash command (instant Turkish status & usage report),
 * - Direct Gemini SSE API (`GEMINI_API_KEY`) and `gemini` CLI fallback,
 * - Headless Claude Code CLI with Studio's in-process MCP server (Streamable HTTP, a token per
 *   run) and session continuation: the first turn starts `--session-id <uuid>` in the
 *   conversation's own folder, later turns `--resume` it with only the new message while the
 *   session is current (`sessionToResume`); otherwise (or when resuming fails) a new session
 *   with the last ~12 messages,
 * - runtime skills (`agent/skills`; `/name` at the start of a message runs one),
 * - Multi-part interleaved streaming (`Düşünüyor…` -> `text` -> `tool_step` -> `consent` -> `text`).
 */
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  type AgentEffort,
  type AiProviderStatus,
  ApiError,
  type Brand,
  ChatTurnPayload,
  type ClaudeAccount,
  type GeminiAccount,
  type RunUsage,
  type TurnContext,
} from "@studio/contract";
import type { AgentDeps, AgentSettings } from "../agent.ts";
import { isBudgetExceeded } from "../ai/policy.ts";
import { geminiUsageSink } from "../ai/usage-recorder.ts";
import { WEB_TOOLS } from "../claude/args.ts";
import {
  ClaudeError,
  ClaudeUsageLimitError,
  describeClaudeError,
  formatClock,
  isClaudeError,
} from "../claude/errors.ts";
import type { AgentStreamEvent } from "../claude/events.ts";
import { abortableSleep, type LimitChoice, type ParkInfo } from "../claude/gate.ts";
import type { ClaudeHealth } from "../claude/health.ts";
import { limitParkMessage } from "../claude/limit-text.ts";
import {
  aliasOf,
  chooseModel,
  DEFAULT_EFFORT,
  type Effort,
  MODEL_ALIASES,
  type ModelAlias,
  type ModelChoice,
  readChoice,
} from "../claude/models.ts";
import type { ClaudeCallResult, ClaudeContentBlock } from "../claude/runner.ts";
import { TurnWaits } from "../claude/turn-waits.ts";
import { type UsageReport, usageFromRateLimit } from "../claude/usage.ts";
import { buildGeminiContents, runGeminiApiTurn } from "../gemini/api-runner.ts";
import { runGeminiCliTurn } from "../gemini/cli-runner.ts";
import { describeGeminiError, GeminiError, isGeminiError } from "../gemini/errors.ts";
import {
  GEMINI_KEY_MISSING,
  geminiAliasLabel,
  geminiKeySource,
  getGeminiApiKey,
  type StructuredFallback,
} from "../gemini/json-call.ts";
import {
  type GeminiModelAlias,
  isGeminiModelAlias,
  resolveGeminiModelId,
} from "../gemini/models.ts";
import { type McpGrant, StudioMcpServer, writeMcpConfig } from "../mcp/server.ts";
import { runAntigravityTurn } from "../providers/antigravity.ts";
import { describeProviderError, isProviderError } from "../providers/cli.ts";
import { runCodexTurn } from "../providers/codex.ts";
import { pickOpenAiModel, runOpenAiTurn } from "../providers/openai.ts";
import { defineHandler, type JobContext, RetryableError } from "../registry.ts";
import type { OwnerMessage } from "./device-frame.ts";
import { latestUserMessage, loadTurnImages, selectTurnImages } from "./images.ts";
import { startMcpBridge } from "./mcp-bridge.ts";
import {
  brandSkillsOutput,
  buildChatContext,
  buildIncrementalChatPrompt,
  CHAT_SYSTEM_PROMPT,
  CLIENT_CHAT_SYSTEM_PROMPT,
  isClientConversation,
  profileFacts,
} from "./prompt.ts";
import { invokedSkill, type Skill, skillsNote } from "./skills.ts";
import { StudioToolExecutor } from "./tools.ts";
import { conversationWorkDir } from "./workdir.ts";
import { RunClosedError, TurnWriter } from "./writer.ts";

export interface ChatTurnOutputSummary extends Record<string, unknown> {
  runId: string;
  action: "none" | "plan" | "question";
  planId?: string;
  planItems?: number;
  planNotes?: string[];
  toolCalls?: string[];
  images: string[];
  provider?: "claude" | "gemini" | "codex" | "openai" | "antigravity" | "system";
  model?: string;
  effort?: string;
  resumedSession?: boolean;
  sessionId?: string;
  usage?: RunUsage;
  /** The turn stopped after output (time cap, lost connection); "devam et" continues it (U1). */
  interrupted?: boolean;
  /** The API refused the start because the run was already closed; nothing ran (C-11b). */
  alreadyClosed?: boolean;
  /** Gemini answered instead of Claude (S7). */
  fallback?: "claude_limit" | "claude_unavailable";
}

/** Contract `RunUsage` from the CLI's numbers. */
export function toRunUsage(
  result: Pick<ClaudeCallResult, "usage" | "model">,
  choice?: ModelChoice,
  calls = 1,
): RunUsage {
  const u = result.usage;
  return {
    ...(result.model ? { model: result.model } : {}),
    ...(choice ? { requestedModel: choice.model, effort: choice.effort } : {}),
    inputTokens: u.inputTokens,
    outputTokens: u.outputTokens,
    cacheReadTokens: u.cacheReadTokens,
    cacheWriteTokens: u.cacheWriteTokens,
    costUsd: u.costUsd,
    durationMs: Math.round(u.wallMs),
    calls,
    apiMs: Math.round(u.durationApiMs),
  };
}

export function createChatTurnHandler(deps: AgentDeps) {
  return defineHandler({
    payload: ChatTurnPayload,
    run: (payload, ctx) => runChatTurn(payload, ctx, deps),
  });
}

type ResolvedRoute =
  | {
      provider: "claude";
      choice: ModelChoice;
      explicitClaude: boolean;
    }
  | {
      provider: "gemini";
      alias: GeminiModelAlias;
      modelId: string;
      effort: Effort;
      execution: "api" | "cli";
      /** Claude was meant (not a Gemini model the owner picked): why Gemini answers (S7). */
      fallback?: StructuredFallback;
    }
  | { provider: "codex"; model: string | undefined; effort: Effort }
  | { provider: "openai"; model: string; effort: Effort }
  | { provider: "antigravity"; model: string | undefined; effort: Effort };

/** Turkish: why a provider cannot answer, from its presence row. */
function providerNotReady(status: AiProviderStatus | undefined, name: string): Error {
  const why =
    status?.state === "not_installed"
      ? `${name} bu Mac'te kurulu değil.`
      : status?.state === "signed_out"
        ? `${name} oturumu kapalı.`
        : status?.state === "signing_in"
          ? `${name} girişi sürüyor.`
          : status?.state === "not_configured"
            ? `${name} yapılandırılmadı.`
            : `${name} hazır değil.`;
  return new Error(
    `${why} ${status?.detail ?? ""} Ayarlar → Yapay zekâ'dan düzeltebilir ya da başka bir model seçebilirsiniz.`
      .replace(/\s+/g, " ")
      .trim(),
  );
}

function defaultGeminiAccount(settings: AgentSettings): GeminiAccount {
  const apiKeyConfigured = Boolean(getGeminiApiKey(settings));
  return {
    status: apiKeyConfigured && settings.geminiMode !== "cli" ? "ready" : "not_configured",
    mode: apiKeyConfigured ? "api" : "none",
    apiKeyConfigured,
    keySource: geminiKeySource(settings),
    cliVersion: null,
    defaultModel: settings.geminiModels["gemini-flash-lite"],
    detail: apiKeyConfigured
      ? `Gemini API anahtarı hazır · doğrudan API (${settings.geminiModels["gemini-flash-lite"]})`
      : GEMINI_KEY_MISSING,
    checkedAt: new Date().toISOString(),
  };
}

function resolveGeminiExecution(
  alias: GeminiModelAlias,
  effort: Effort,
  settings: AgentSettings,
  gemini: GeminiAccount,
): ResolvedRoute {
  const modelId = resolveGeminiModelId(alias, settings.geminiModels);
  const hasKey = Boolean(getGeminiApiKey(settings));
  const hasCli = gemini.cliVersion !== null || gemini.mode === "cli" || gemini.mode === "both";

  if (settings.geminiMode === "api") {
    if (!hasKey) {
      throw new GeminiError("auth", `Gemini API seçildi. ${GEMINI_KEY_MISSING}`);
    }
    return { provider: "gemini", alias, modelId, effort, execution: "api" };
  }

  if (settings.geminiMode === "cli") {
    if (!hasCli) {
      throw new GeminiError(
        "spawn",
        `STUDIO_GEMINI_MODE=cli seçili ancak Mac'te \`${settings.geminiBin}\` CLI bulunamadı.`,
      );
    }
    return { provider: "gemini", alias, modelId, effort, execution: "cli" };
  }

  // `auto`: prefer direct API whenever GEMINI_API_KEY is configured, else CLI.
  if (hasKey) {
    return { provider: "gemini", alias, modelId, effort, execution: "api" };
  }
  if (hasCli) {
    return { provider: "gemini", alias, modelId, effort, execution: "cli" };
  }
  throw new GeminiError(
    "auth",
    "Gemini kullanıma hazır değil: Ayarlar → Yapay zekâ'dan Gemini API anahtarını girin (ya da Mac'e `gemini` CLI kurun).",
  );
}

export function resolveChatRoute(input: {
  runModel: string | null | undefined;
  runEffort: AgentEffort | null | undefined;
  settings: AgentSettings;
  claudeHealth: ClaudeHealth;
  geminiAccount: GeminiAccount;
  /** Codex / OpenAI / Antigravity readiness (presence `providers`). */
  providers?: readonly AiProviderStatus[];
  /**
   * The owner's choice at Claude's limit (S7). Undefined: Gemini at once (the behaviour before
   * S7; tests).
   */
  limitChoice?: LimitChoice | undefined;
}): ResolvedRoute {
  const { runModel, runEffort, settings, claudeHealth, geminiAccount } = input;
  const effort: Effort = runEffort ?? (settings.effortChat as Effort | undefined) ?? DEFAULT_EFFORT;
  const geminiReady = geminiAccount.status === "ready";
  const status = (id: AiProviderStatus["provider"]) =>
    input.providers?.find((p) => p.provider === id);

  if (settings.workerProfile === "cloud") return resolveCloudChatRoute(runModel, effort, settings);

  if (runModel === "codex") {
    const codex = status("codex");
    if (codex?.state !== "ready") throw providerNotReady(codex, "Codex");
    return { provider: "codex", model: settings.codexModel, effort };
  }
  if (runModel === "gpt") {
    const key = settings.vault?.openai;
    if (!key?.apiKey) throw providerNotReady(status("openai"), "OpenAI API");
    return {
      provider: "openai",
      model: pickOpenAiModel(settings.openaiModel, key.models),
      effort,
    };
  }
  if (runModel === "antigravity") {
    const agy = status("antigravity");
    if (agy?.state !== "ready") throw providerNotReady(agy, "Antigravity");
    return { provider: "antigravity", model: settings.antigravityModel, effort };
  }

  if (isGeminiModelAlias(runModel)) {
    return resolveGeminiExecution(runModel, effort, settings, geminiAccount);
  }

  const isExplicitClaude =
    typeof runModel === "string" && (MODEL_ALIASES as readonly string[]).includes(runModel);

  if (isExplicitClaude) {
    if (claudeHealth.state === "unauthenticated" || claudeHealth.state === "error") {
      const hint = geminiReady
        ? "Model seçiciden Gemini Flash-Lite veya Gemini Flash seçebilir ya da Ayarlar'dan Claude hesabınıza giriş yapabilirsiniz."
        : "Ayarlar'dan Claude hesabınıza giriş yapın ya da Mac'te `claude auth login` çalıştırın.";
      throw new Error(`${claudeHealth.message} ${hint}`);
    }
    const choice = chooseModel(readChoice({ model: runModel, effort: runEffort }), {
      model: settings.model,
      effort: settings.effortChat,
    });
    return { provider: "claude", choice, explicitClaude: true };
  }

  // `run.model` is null / unset -> worker default with automatic Gemini fallback!
  if (isGeminiModelAlias(settings.model)) {
    return resolveGeminiExecution(settings.model, effort, settings, geminiAccount);
  }

  const defaultClaude = (): ResolvedRoute => ({
    provider: "claude",
    choice: chooseModel(readChoice({ effort: runEffort }), {
      model: settings.model,
      effort: settings.effortChat,
    }),
    explicitClaude: false,
  });

  if (claudeHealth.state === "ok") return defaultClaude();

  if (claudeHealth.state === "limited") {
    // S7: at the limit the owner's choice decides. "Gemini'ye geç" switches with a visible note;
    // "Sor" / "Bekle" stay on Claude: the gate parks the turn (and asks, in "Sor").
    const choice = input.limitChoice ?? "gemini";
    if (geminiReady && choice === "gemini") {
      return {
        ...(resolveGeminiExecution("gemini-flash-lite", effort, settings, geminiAccount) as Extract<
          ResolvedRoute,
          { provider: "gemini" }
        >),
        fallback: {
          reason: "claude_limit",
          ...(claudeHealth.resetsAt ? { resetsAt: new Date(claudeHealth.resetsAt) } : {}),
        },
      };
    }
    return defaultClaude();
  }

  if (geminiReady) {
    return {
      ...(resolveGeminiExecution("gemini-flash-lite", effort, settings, geminiAccount) as Extract<
        ResolvedRoute,
        { provider: "gemini" }
      >),
      fallback: { reason: "claude_unavailable" },
    };
  }

  throw new Error(claudeHealth.message);
}

/** Turkish: the cloud worker has neither key. */
export const CLOUD_NO_AI_KEY =
  "Bulut worker'ında yapay zekâ için API anahtarı yok: Ayarlar → Yapay zekâ'dan bir Gemini API ya da OpenAI API anahtarı girin. (Claude Code ve diğer abonelikli araçlar yalnızca Mac'te çalışır.)";

/**
 * The cloud worker's route: never Claude or a CLI (none of them is there). A Gemini model the
 * owner picked runs on the Gemini API, `gpt` on the OpenAI API; anything else (no model, a Claude,
 * Codex or Antigravity model — the Hub sends turns pinned to those to the Mac, so this is only an
 * older job) goes to the Gemini API, else the OpenAI API, else a clear Turkish error.
 */
function resolveCloudChatRoute(
  runModel: string | null | undefined,
  effort: Effort,
  settings: AgentSettings,
): ResolvedRoute {
  const gemini = getGeminiApiKey(settings);
  const openai = settings.vault?.openai;
  const viaGemini = (alias: GeminiModelAlias): ResolvedRoute => ({
    provider: "gemini",
    alias,
    modelId: resolveGeminiModelId(alias, settings.geminiModels),
    effort,
    execution: "api",
  });
  const viaOpenAi = (key: NonNullable<typeof openai>): ResolvedRoute => ({
    provider: "openai",
    model: pickOpenAiModel(settings.openaiModel, key.models),
    effort,
  });
  if (isGeminiModelAlias(runModel)) {
    if (!gemini) throw new GeminiError("auth", `Gemini modeli seçildi. ${GEMINI_KEY_MISSING}`);
    return viaGemini(runModel);
  }
  if (runModel === "gpt") {
    if (!openai?.apiKey) {
      throw new Error(
        "OpenAI API anahtarı yok: Ayarlar → Yapay zekâ'dan girin ya da başka bir model seçin.",
      );
    }
    return viaOpenAi(openai);
  }
  if (gemini) {
    const route = viaGemini("gemini-flash-lite") as Extract<ResolvedRoute, { provider: "gemini" }>;
    return typeof runModel === "string" && (MODEL_ALIASES as readonly string[]).includes(runModel)
      ? { ...route, fallback: { reason: "claude_unavailable" } }
      : route;
  }
  if (openai?.apiKey) return viaOpenAi(openai);
  throw new Error(CLOUD_NO_AI_KEY);
}

/**
 * The owner's message that started the turn, as the generate tools read it (a device frame it
 * asks for, the screenshots it carries: chat/device-frame.ts); null for any other trigger.
 */
export function ownerMessageOf(
  trigger: TurnContext["messages"][number] | undefined,
): OwnerMessage | null {
  if (trigger?.role !== "user") return null;
  const text = trigger.parts
    .filter(
      (p): p is Extract<(typeof trigger.parts)[number], { type: "text" }> => p.type === "text",
    )
    .map((p) => p.text)
    .join("\n");
  const attachments = trigger.parts
    .filter(
      (p): p is Extract<(typeof trigger.parts)[number], { type: "attachment" }> =>
        p.type === "attachment",
    )
    .map((p) => ({
      assetId: p.assetId,
      alias: p.alias,
      mimeType: p.mimeType,
      filename: p.filename,
      width: p.width,
      height: p.height,
    }));
  return { text, attachments };
}

function isUsageSlashCommand(context: TurnContext): boolean {
  const trigger = context.messages.find((m) => m.id === context.run.triggerMessageId);
  if (trigger?.role !== "user") return false;
  const hasAttachments = trigger.parts.some((p) => p.type === "attachment");
  if (hasAttachments) return false;
  const text = trigger.parts
    .filter(
      (p): p is Extract<(typeof trigger.parts)[number], { type: "text" }> => p.type === "text",
    )
    .map((p) => p.text)
    .join(" ")
    .trim()
    .toLowerCase();
  return text === "/usage" || text === "/kullanım" || text === "/kullanim";
}

export function formatUsageSlashReport(input: {
  claudeHealth: ClaudeHealth;
  claudeAccount?: ClaudeAccount;
  usageReport?: UsageReport | null;
  geminiAccount: GeminiAccount;
  settings: AgentSettings;
  now: Date;
}): string {
  const { claudeHealth, claudeAccount, usageReport, geminiAccount, settings, now } = input;
  const lines: string[] = ["### AI Durumu ve Kullanım Özeti", ""];

  // Claude section
  const claudeStatusMap: Record<ClaudeHealth["state"], string> = {
    ok: "Hazır",
    limited: `Kullanım sınırında${claudeHealth.resetsAt ? ` (${formatClock(new Date(claudeHealth.resetsAt), now)} civarında sıfırlanır)` : ""}`,
    unauthenticated: "Oturum kapalı",
    error: "Kullanılamıyor",
  };
  const accountSummary = claudeAccount
    ? [
        claudeAccount.plan,
        claudeAccount.email,
        claudeAccount.cliVersion ? `CLI ${claudeAccount.cliVersion}` : null,
      ]
        .filter(Boolean)
        .join(" · ")
    : claudeHealth.cliVersion
      ? `CLI ${claudeHealth.cliVersion}`
      : "";

  lines.push(
    `**Claude Code**: ${claudeStatusMap[claudeHealth.state]}${accountSummary ? ` (${accountSummary})` : ""}`,
  );
  if (claudeHealth.state !== "ok" && claudeHealth.message) {
    lines.push(`- Durum notu: ${claudeHealth.message}`);
  }

  if (usageReport && usageReport.windows.length > 0) {
    for (const w of usageReport.windows) {
      const label =
        w.kind === "five_hour"
          ? "5 saatlik pencere"
          : w.kind === "weekly"
            ? "Haftalık pencere"
            : (w.name ?? "Diğer pencere");
      const pct = w.usedPercent !== undefined ? `%${w.usedPercent} kullanıldı` : "oran bilinmiyor";
      const reset = w.resetsAt ? `, sıfırlanma: ${formatClock(new Date(w.resetsAt), now)}` : "";
      const limitTag = w.limited ? " — **SINIR DOLU**" : "";
      lines.push(`- ${label}: ${pct}${reset}${limitTag}`);
    }
  } else {
    lines.push("- Kullanım penceresi: Henüz kayıtlı Claude pencere verisi yok.");
  }

  lines.push("");

  // Gemini section
  const geminiStatusLabel =
    geminiAccount.status === "ready"
      ? "Hazır"
      : geminiAccount.status === "not_configured"
        ? "Yapılandırılmadı"
        : "Hata";
  const geminiModeLabel =
    geminiAccount.mode === "both"
      ? `Doğrudan API + Gemini CLI (${geminiAccount.cliVersion ?? "?"})`
      : geminiAccount.mode === "api"
        ? `Doğrudan API (${geminiAccount.keySource === "vault" ? "Studio kasasındaki anahtar" : ".env GEMINI_API_KEY"})`
        : geminiAccount.mode === "cli"
          ? `Gemini CLI (${geminiAccount.cliVersion ?? "?"})`
          : "Yok";
  lines.push(`**Gemini**: ${geminiStatusLabel} · Mod: ${geminiModeLabel}`);
  lines.push(
    `- Modeller: Flash-Lite (\`${settings.geminiModels["gemini-flash-lite"]}\`), Flash (\`${settings.geminiModels["gemini-flash"]}\`), Pro (\`${settings.geminiModels["gemini-pro"]}\`)`,
  );
  if (geminiAccount.detail) {
    lines.push(`- Detay: ${geminiAccount.detail}`);
  }

  return lines.join("\n");
}

/**
 * The conversation's Claude Code session to continue (`--resume`), or undefined for a new one.
 * Current only while nothing else happened since its last turn (Wecra's `sessionOf` `upTo`
 * check): the conversation has exactly the messages it covered plus this turn's trigger (a new
 * user message; an answered question of that turn adds none). A retried attempt never resumes
 * (the lost attempt may have written into the session).
 */
export function sessionToResume(context: TurnContext): string | undefined {
  const session = context.conversation.agentSession;
  if (!session?.id || session.id.startsWith("gemini:")) return undefined;
  if (session.runId === context.run.id || context.run.attempt > 1) return undefined;
  if (context.assistantMessage) return undefined;
  const total =
    context.messageCount ?? (context.messagesTruncated ? undefined : context.messages.length);
  if (total === undefined) return undefined;
  const trigger = context.messages.find((m) => m.id === context.run.triggerMessageId);
  if (!trigger) return undefined;
  const added = trigger.role === "user" ? 1 : 0;
  return total === session.messageCount + added ? session.id : undefined;
}

/** Antigravity turns run without Studio's tools (see providers/antigravity.ts). */
const ANTIGRAVITY_NOTE =
  "ÖNEMLİ: Bu turda Studio araçların (plan, post üretimi, zamanlama, marka okuma) YOK; araç çağırmaya çalışma. " +
  "Yalnızca metinle yanıt ver (fikir, metin, açıklama taslağı). Kullanıcı post / plan / zamanlama isterse bunun için " +
  "model seçiciden Claude, Gemini, Codex ya da GPT seçmesini kısaca söyle.";

/** Claude's built-in web tools (`WEB_TOOLS`) as they appear in stream events. */
const WEB_READ_TOOLS: ReadonlySet<string> = new Set<string>(WEB_TOOLS);

/** MCP_TOOL_TIMEOUT for the CLI: longer than any tool holds a call (consent 5, ask_user 10 min). */
const MCP_TOOL_TIMEOUT_MS = 30 * 60_000;

/** The executor as an MCP grant: JSON text plus image content blocks. */
export function executorGrant(executor: StudioToolExecutor, label: string): McpGrant {
  return {
    label,
    tools: () =>
      executor.mcpTools().map((t) => ({
        name: t.name,
        description: t.description,
        inputSchema: t.inputSchema,
      })),
    call: async (name, args, { callId }) => {
      const out = await executor.execute(name, args, callId);
      return {
        content: [
          { type: "text", text: JSON.stringify(out.data) },
          ...(out.images ?? []).map((i) => ({
            type: "image" as const,
            data: i.data,
            mimeType: i.mediaType,
          })),
        ],
        ...(out.isError ? { isError: true } : {}),
      };
    },
  };
}

export { conversationWorkDir };

async function runChatTurn(
  payload: ChatTurnPayload,
  ctx: JobContext,
  deps: AgentDeps,
): Promise<ChatTurnOutputSummary> {
  const { gate, settings, logger } = deps;
  // Every call of a turn names its run (`X-Studio-Run`): the API then limits a run an Admin
  // started to that brand, and a customer conversation's run to its own turn API (apps/api
  // lib/admin-scope.ts, lib/client-chat.ts). The owner's runs are unaffected.
  const api = deps.api.forRun?.(payload.runId) ?? deps.api;
  const now = deps.now ?? (() => new Date());
  const attempt = ctx.attempt ?? 1;
  const signal = ctx.signal;

  ctx.progress(0.02, "Tur başlatılıyor");
  let context: Awaited<ReturnType<typeof api.client.workerTurns.start>>;
  try {
    context = await api.client.workerTurns.start(payload.runId, attempt, { signal });
  } catch (error) {
    if (signal.aborted) throw signal.reason ?? error;
    if (error instanceof ApiError && error.status === 409 && error.code === "invalid_transition") {
      // The run is already closed: e.g. the API ended a re-dispatched turn whose lost attempt
      // had written output ("yarıda kaldı" note, C-11b). Nothing to run; the job succeeded.
      logger.info(`[job ${ctx.jobId}] run ${payload.runId} already closed: ${error.message}`);
      ctx.progress(1, "Tur zaten kapanmış");
      return { runId: payload.runId, action: "none", images: [], alreadyClosed: true };
    }
    if (error instanceof ApiError && error.status === 409) {
      throw new Error(`run ${payload.runId} cannot be started: ${error.message}`);
    }
    throw new RetryableError(`could not start run ${payload.runId}: ${(error as Error).message}`);
  }

  const writer = new TurnWriter({
    api,
    runId: payload.runId,
    attempt,
    initialParts: context.assistantMessage?.parts.length ?? 0,
    signal,
    logger,
  });

  const claudeHealth = deps.health();
  const geminiAccount = deps.geminiAccount?.() ?? defaultGeminiAccount(settings);

  // Instant `/usage` (`/kullanım`) slash command — works even when providers are limited or signed out.
  // A customer conversation (client-chat.ts): the agent in customer mode (its own prompt, only the
  // customer tools, no skills, no web, no owner cards, no `/usage` report).
  const clientMode = isClientConversation(context);
  const systemPrompt = clientMode ? CLIENT_CHAT_SYSTEM_PROMPT : CHAT_SYSTEM_PROMPT;

  if (!clientMode && isUsageSlashCommand(context)) {
    try {
      const startedMs = Date.now();
      const reportText = formatUsageSlashReport({
        claudeHealth,
        ...(deps.claudeAccount ? { claudeAccount: deps.claudeAccount() } : {}),
        usageReport: deps.usage?.latest() ?? null,
        geminiAccount,
        settings,
        now: now(),
      });
      writer.appendText(reportText);
      await writer.complete("system/usage", {
        durationMs: Math.max(0, Date.now() - startedMs),
        calls: 0,
      });
      ctx.progress(1, "Tamamlandı");
      return {
        runId: payload.runId,
        action: "none",
        images: [],
        provider: "system",
        model: "system/usage",
      };
    } catch (error) {
      writer.dispose();
      throw error;
    }
  }

  // The turn's waits for the owner / other jobs: the time cap stops and the Claude slot is
  // free meanwhile (U1, U6).
  const waits = new TurnWaits();
  let route: ResolvedRoute;
  try {
    route = resolveChatRoute({
      runModel: context.run.model,
      runEffort: context.run.effort ?? null,
      settings,
      claudeHealth,
      geminiAccount,
      providers: deps.providers?.() ?? [],
      limitChoice: deps.aiPolicy?.limitChoice(),
    });
  } catch (error) {
    writer.dispose();
    const message = isGeminiError(error) ? describeGeminiError(error) : (error as Error).message;
    await writer.fail(message).catch(() => undefined);
    throw error instanceof Error ? error : new Error(message);
  }

  /** What the turn knows when it ends early (U1): the provider and the session to continue. */
  const state: { provider: string; model: string | undefined; sessionId: string | undefined } = {
    provider: route.provider,
    model: undefined,
    sessionId: undefined,
  };
  let executorRef: StudioToolExecutor | undefined;

  try {
    let brands: Brand[] = [];
    if (!context.brand) {
      brands = (await api.client.brands.list({ status: "active", limit: 100 }, { signal })).items;
    }

    ctx.progress(0.08, "Görseller hazırlanıyor");
    const selected = selectTurnImages(context, settings.chatMaxImages);
    const loaded = await loadTurnImages(api, selected, {
      maxEdge: settings.imageMaxEdge,
      maxBytes: settings.imageMaxBytes,
      signal,
      logger,
    });

    const claudeGenModel: ModelAlias | undefined =
      route.provider === "claude" &&
      (MODEL_ALIASES as readonly string[]).includes(route.choice.model)
        ? (route.choice.model as ModelAlias)
        : undefined;
    const rawEffort = route.provider === "claude" ? route.choice.effort : route.effort;
    const runSummary = (
      provider: NonNullable<ChatTurnOutputSummary["provider"]>,
      usedModel: string,
      usage: RunUsage,
    ): ChatTurnOutputSummary => ({
      runId: payload.runId,
      action: executor.outcome.action,
      ...(executor.outcome.planId ? { planId: executor.outcome.planId } : {}),
      ...(executor.outcome.planItems !== undefined
        ? { planItems: executor.outcome.planItems }
        : {}),
      ...(executor.outcome.planNotes ? { planNotes: executor.outcome.planNotes } : {}),
      ...(executor.outcome.toolCalls.length > 0 ? { toolCalls: executor.outcome.toolCalls } : {}),
      images: loaded.notes.filter((n) => n.attached).map((n) => n.alias),
      provider,
      model: usedModel,
      effort: rawEffort,
      usage,
    });
    const genEffort: AgentEffort | undefined = rawEffort !== "max" ? rawEffort : "xhigh";

    const skills: Skill[] = clientMode ? [] : ((await deps.skills?.().catch(() => [])) ?? []);
    const latestText =
      latestUserMessage(context)
        ?.parts.filter((p) => p.type === "text")
        .map((p) => p.text)
        .join("\n") ?? "";
    const trigger = context.messages.find((m) => m.id === context.run.triggerMessageId);
    const invoked = trigger?.role === "user" ? invokedSkill(latestText, skills) : null;
    const skillsBlock = skillsNote(skills, invoked?.skill);

    const executor = new StudioToolExecutor({
      // Customer mode names the run on every call: the API then keeps it to its own turn API.
      api,
      ...(clientMode ? { audience: "client" as const } : {}),
      writer,
      skills,
      imageMaxEdge: settings.imageMaxEdge,
      runId: payload.runId,
      conversationId: context.conversation.id,
      initialBrandId: context.conversation.brandId,
      initialOpenPlan: context.openPlan,
      aliases: context.aliases ?? [],
      signal,
      logger,
      waits,
      stateDir: deps.stateDir,
      imageModel: settings.parentEnv.STUDIO_GEMINI_IMAGE_MODEL?.trim() || settings.geminiImageModel,
      imageMaxAttempts: settings.imageMaxAttempts,
      ownerMessage: ownerMessageOf(trigger),
      // The brief gate (chat/brief-gaps.ts): what the conversation and the brand already say.
      briefContext: {
        messages: context.messages,
        facts: profileFacts(context.brandProfile?.tokens).facts,
        brandNotes: context.brandNotes,
        brandName: context.brand?.name,
      },
      // The same key the Reels render reads (`video/render-reel.ts`): narration then pays (U-13).
      paidNarration: Boolean(
        settings.parentEnv.ELEVENLABS_API_KEY?.trim() || settings.elevenLabsApiKey?.trim(),
      ),
      generationChoice: {
        ...(claudeGenModel ? { model: claudeGenModel } : {}),
        ...(genEffort ? { effort: genEffort } : {}),
      },
      ...(deps.consentPollIntervalMs !== undefined
        ? { consentPollIntervalMs: deps.consentPollIntervalMs }
        : {}),
      ...(deps.consentTimeoutMs !== undefined ? { consentTimeoutMs: deps.consentTimeoutMs } : {}),
      ...(deps.askTimeoutMs !== undefined ? { askTimeoutMs: deps.askTimeoutMs } : {}),
      ...(deps.jobPollIntervalMs !== undefined
        ? { jobPollIntervalMs: deps.jobPollIntervalMs }
        : {}),
      now,
    });
    // A post the owner names in the message is shown in the reply (2026-12-10, Burak: "@post bu
    // neydi" → "postu da getirsin"): naming it is asking about it. The agency's chat only.
    if (!clientMode) {
      for (const { content } of (context.mentionedContents ?? []).slice(0, 3)) {
        if (content.currentVersion)
          await executor.showPost(content.id, content.currentVersion.version);
      }
    }
    executorRef = executor;

    if (route.provider === "codex") {
      ctx.progress(0.15, "Codex yanıtlıyor");
      const bridge = await startMcpBridge(executor, {
        workRoot: path.join(deps.stateDir, "mcp-work"),
        signal,
      });
      try {
        const images: string[] = [];
        let n = 0;
        for (const block of loaded.blocks) {
          if (block.type !== "image") continue;
          const ext = block.mediaType.split("/")[1]?.replace(/[^a-z0-9]/gi, "") || "png";
          const file = path.join(bridge.workDir, `image-${++n}.${ext}`);
          await writeFile(file, block.data);
          images.push(file);
        }
        const prompt = [
          buildChatContext({ context, now: now(), brands, images: loaded.notes }),
          skillsBlock,
        ]
          .filter(Boolean)
          .join("\n\n");
        const res = await runCodexTurn({
          bin: settings.codexBin,
          parentEnv: settings.parentEnv,
          model: route.model,
          effort: route.effort,
          system: systemPrompt,
          prompt,
          cwd: bridge.workDir,
          bridge,
          images,
          onTextDelta: (text) => writer.appendText(text),
          timeoutMs: settings.claudeTimeoutMs,
          waits,
          signal,
          ...(deps.codexSpawn ? { spawn: deps.codexSpawn } : {}),
        });
        await writer.flush();
        ctx.progress(0.9, "Yanıt kaydediliyor");
        await writer.complete(res.model, res.usage);
        ctx.progress(1, "Tamamlandı");
        return runSummary("codex", res.model, res.usage);
      } finally {
        await bridge.close();
      }
    }

    if (route.provider === "openai") {
      ctx.progress(0.15, "OpenAI yanıtlıyor");
      state.model = route.model;
      const contents = buildGeminiContents({
        context,
        now: now(),
        brands,
        imageNotes: loaded.notes,
        imageBlocks: loaded.blocks,
      });
      const res = await runOpenAiTurn({
        apiKey: settings.vault?.openai?.apiKey ?? "",
        model: route.model,
        effort: route.effort,
        system: [systemPrompt, skillsBlock].filter(Boolean).join("\n\n"),
        contents,
        executor,
        onTextDelta: (text) => writer.appendText(text),
        signal,
        // A time cap (none before U8) that stops during the waits, spend and budget (U8, S7).
        timeoutMs: settings.claudeTimeoutMs,
        waits,
        logger,
        beforeRequest: () =>
          deps.aiUsage?.reserveBudget(0.005, { jobId: ctx.jobId, runId: payload.runId }),
        onUsage: (sample) =>
          deps.aiUsage?.openai(sample, { kind: "chat", jobId: ctx.jobId, runId: payload.runId }),
        ...(deps.openaiFetch ? { fetch: deps.openaiFetch } : {}),
      });
      await writer.flush();
      ctx.progress(0.9, "Yanıt kaydediliyor");
      await writer.complete(res.model, res.usage);
      ctx.progress(1, "Tamamlandı");
      return runSummary("openai", res.model, res.usage);
    }

    if (route.provider === "antigravity") {
      ctx.progress(0.15, "Antigravity yanıtlıyor");
      const workRoot = path.join(deps.stateDir, "antigravity-work");
      await mkdir(workRoot, { recursive: true });
      const cwd = await mkdtemp(path.join(workRoot, "turn-"));
      try {
        const prompt = [
          buildChatContext({ context, now: now(), brands, images: loaded.notes }),
          ANTIGRAVITY_NOTE,
        ].join("\n\n");
        const res = await runAntigravityTurn({
          bin: settings.antigravityBin,
          parentEnv: settings.parentEnv,
          model: route.model,
          effort: route.effort,
          system: systemPrompt,
          prompt,
          cwd,
          onTextDelta: (text) => writer.appendText(text),
          timeoutMs: settings.claudeTimeoutMs,
          signal,
          ...(deps.antigravitySpawn ? { spawn: deps.antigravitySpawn } : {}),
        });
        await writer.flush();
        ctx.progress(0.9, "Yanıt kaydediliyor");
        await writer.complete(res.model, res.usage);
        ctx.progress(1, "Tamamlandı");
        return runSummary("antigravity", res.model, res.usage);
      } finally {
        await rm(cwd, { recursive: true, force: true }).catch(() => undefined);
      }
    }

    /** A Gemini answer: the owner's pick, or Claude's stand-in (with a visible note, S7). */
    const runGemini = async (
      gem: Extract<ResolvedRoute, { provider: "gemini" }>,
    ): Promise<ChatTurnOutputSummary> => {
      state.provider = "gemini";
      state.model = gem.modelId;
      ctx.progress(0.15, "Gemini yanıtlıyor");
      if (gem.fallback) {
        await writer
          .setPart({
            type: "progress",
            stepId: "claude-fallback",
            label:
              gem.fallback.reason === "claude_limit"
                ? `Claude sınırı doldu, ${geminiAliasLabel(gem.alias)} ile yanıtlanıyor`
                : `Claude kullanılamıyor, ${geminiAliasLabel(gem.alias)} ile yanıtlanıyor`,
            state: "done",
            detail:
              gem.fallback.reason === "claude_limit"
                ? `${gem.fallback.resetsAt ? `Claude saat ${formatClock(gem.fallback.resetsAt, now())} civarında sıfırlanır. ` : ""}Gemini ücretli API'dir; Ayarlar → Yapay zekâ'dan "Claude sınırı dolunca" seçimini değiştirebilirsiniz.`
                : "Claude oturumu açık değil ya da hata veriyor; Ayarlar → Yapay zekâ'dan bakabilirsiniz.",
          })
          .catch((error: unknown) => {
            if (error instanceof RunClosedError) throw error;
          });
      }
      let usedModel: string;
      let usage: RunUsage;

      if (gem.execution === "api") {
        const apiKey = getGeminiApiKey(settings) ?? "";
        const contents = buildGeminiContents({
          context,
          now: now(),
          brands,
          imageNotes: loaded.notes,
          imageBlocks: loaded.blocks,
        });
        const gemRes = await runGeminiApiTurn({
          apiKey,
          modelId: gem.modelId,
          requestedModel: gem.alias,
          effort: gem.effort,
          system: systemPrompt,
          contents,
          executor,
          onTextDelta: (text) => writer.appendText(text),
          signal,
          timeoutMs: settings.claudeTimeoutMs,
          waits,
          logger,
          ...(deps.geminiFetch ? { fetch: deps.geminiFetch } : {}),
          onUsage: geminiUsageSink(deps.aiUsage, {
            kind: "chat",
            jobId: ctx.jobId,
            runId: payload.runId,
          }),
        });
        usedModel = gemRes.model;
        usage = gemRes.usage;
      } else {
        // With an API key the CLI's calls are billed like the API's: the budget applies (S7).
        const releaseCliBudget =
          getGeminiApiKey(settings) && deps.aiUsage
            ? await deps.aiUsage.reserveBudget(0.005, { jobId: ctx.jobId, runId: payload.runId })
            : undefined;
        const bridge = await startMcpBridge(executor, {
          workRoot: path.join(deps.stateDir, "mcp-work"),
          signal,
        });
        try {
          const promptText = buildChatContext({
            context,
            now: now(),
            brands,
            images: loaded.notes,
          });
          const cliRes = await runGeminiCliTurn({
            bin: settings.geminiBin,
            apiKey: getGeminiApiKey(settings),
            parentEnv: settings.parentEnv,
            modelId: gem.modelId,
            requestedModel: gem.alias,
            effort: gem.effort,
            system: systemPrompt,
            prompt: promptText,
            bridge,
            onTextDelta: (text) => writer.appendText(text),
            timeoutMs: settings.claudeTimeoutMs,
            waits,
            signal,
            ...(deps.geminiCliSpawn ? { spawn: deps.geminiCliSpawn } : {}),
          });
          usedModel = cliRes.model;
          usage = cliRes.usage;
          releaseCliBudget?.();
          // With an API key the CLI's calls are billed like the API's (a Google sign-in is not).
          if (getGeminiApiKey(settings)) {
            deps.aiUsage?.gemini(
              {
                model: cliRes.model,
                promptTokens: cliRes.usage.inputTokens ?? 0,
                cachedTokens: cliRes.usage.cacheReadTokens ?? 0,
                candidatesTokens: cliRes.usage.outputTokens ?? 0,
                thoughtsTokens: 0,
              },
              { kind: "chat", jobId: ctx.jobId, runId: payload.runId },
            );
          }
        } finally {
          releaseCliBudget?.();
          await bridge.close();
        }
      }

      await writer.flush();
      ctx.progress(0.9, "Yanıt kaydediliyor");
      await writer.complete(usedModel, usage);
      ctx.progress(1, "Tamamlandı");

      return {
        runId: payload.runId,
        action: executor.outcome.action,
        ...(executor.outcome.planId ? { planId: executor.outcome.planId } : {}),
        ...(executor.outcome.planItems !== undefined
          ? { planItems: executor.outcome.planItems }
          : {}),
        ...(executor.outcome.planNotes ? { planNotes: executor.outcome.planNotes } : {}),
        ...(executor.outcome.toolCalls.length > 0 ? { toolCalls: executor.outcome.toolCalls } : {}),
        images: loaded.notes.filter((n) => n.attached).map((n) => n.alias),
        ...brandSkillsOutput(context),
        provider: "gemini",
        model: usedModel,
        effort: gem.effort,
        usage,
        ...(gem.fallback ? { fallback: gem.fallback.reason } : {}),
      };
    };

    if (route.provider === "gemini") return await runGemini(route);

    // --- Claude Code with Studio's MCP server & its own session ----------------------------
    const choice = route.choice;
    state.model = choice.model;
    // Claude's stand-in at the limit when the owner chooses it (S7): Gemini Flash-Lite.
    let geminiStandIn: Extract<ResolvedRoute, { provider: "gemini" }> | null = null;
    if (!route.explicitClaude && geminiAccount.status === "ready") {
      try {
        geminiStandIn = resolveGeminiExecution(
          "gemini-flash-lite",
          choice.effort,
          settings,
          geminiAccount,
        ) as Extract<ResolvedRoute, { provider: "gemini" }>;
      } catch {
        geminiStandIn = null;
      }
    }
    const cwd = conversationWorkDir(deps.stateDir, context.conversation.id);
    const ownServer = deps.mcpServer ? undefined : new StudioMcpServer({ logger });
    const mcp = deps.mcpServer ?? (ownServer as StudioMcpServer);
    const url = await mcp.start();
    const token = mcp.grant(executorGrant(executor, payload.runId));
    const mcpConfigFile = path.join(cwd, "mcp.json");
    signal.addEventListener("abort", () => mcp.revoke(token), { once: true });

    // At Claude's limit (S7): a progress part says when it goes on; in "Sor" mode a consent card
    // asks whether this answer may go on with Gemini. The answer holds for this turn.
    let parkIndex: number | null = null;
    let limitAnswer: "gemini" | "wait" | null = null;
    let limitCard: { consentId: string; index: number; title: string; detail: string } | null =
      null;
    let callSettled = false;
    const pollLimitCard = async (card: NonNullable<typeof limitCard>) => {
      const pollMs = Math.max(deps.consentPollIntervalMs ?? 1_000, 100);
      while (!callSettled && !signal.aborted && limitAnswer === null) {
        try {
          await abortableSleep(pollMs, signal);
          const snapshot = await api.client.workerTurns.message(payload.runId, { signal });
          const part = snapshot.message?.parts.find(
            (p) => p.type === "consent" && p.consentId === card.consentId,
          );
          if (part?.type !== "consent" || part.state === "pending") continue;
          limitAnswer = part.state === "allowed" ? "gemini" : "wait";
          gate.wake();
        } catch (error) {
          if (signal.aborted) return;
          logger.debug(`limit card poll: ${(error as Error).message}`);
        }
      }
    };
    const onPark = async (info: ParkInfo) => {
      const label = "Claude kullanım sınırı doldu";
      const detail = limitParkMessage(info, now());
      ctx.progress(0.1, detail);
      try {
        parkIndex = await writer.setPart(
          { type: "progress", stepId: "usage-limit", label, state: "pending", detail },
          parkIndex ?? undefined,
        );
        if (
          info.choice === "ask" &&
          info.canFallback &&
          !limitCard &&
          geminiStandIn &&
          !clientMode
        ) {
          const title = "Claude sınırı doldu: bu yanıt Gemini ile sürsün mü?";
          const cardDetail = `Claude saat ${formatClock(info.until, now())} civarında sıfırlanır. İzin verirseniz bu yanıt ${geminiAliasLabel(geminiStandIn.alias)} ile şimdi sürer (ücretli API). Reddederseniz sınır sıfırlanınca Claude ile kendiliğinden devam eder.`;
          const consentId = `claude-limit-${payload.runId.replace(/[^A-Za-z0-9_-]/g, "").slice(-8) || "run"}`;
          const index = await writer.setPart({
            type: "consent",
            consentId,
            tool: "claude_limit",
            title,
            detail: cardDetail,
            state: "pending",
          });
          limitCard = { consentId, index, title, detail: cardDetail };
          void pollLimitCard(limitCard);
        }
      } catch (error) {
        logger.warn(`could not show the park state: ${(error as Error).message}`);
      }
    };
    const onResume = async () => {
      ctx.progress(0.12, "Claude'a yeniden bağlanılıyor");
      if (parkIndex === null) return;
      await writer
        .setPart(
          {
            type: "progress",
            stepId: "usage-limit",
            label: "Claude kullanım sınırı doldu",
            state: "done",
            detail: "Sınır sıfırlandı, devam edildi.",
          },
          parkIndex,
        )
        .catch(() => undefined);
    };
    /** The limit card is no longer needed (the call went on or ended). */
    const closeLimitCard = async () => {
      callSettled = true;
      if (!limitCard || limitAnswer !== null) return;
      await writer
        .setPart(
          {
            type: "consent",
            consentId: limitCard.consentId,
            tool: "claude_limit",
            title: limitCard.title,
            detail: limitCard.detail,
            state: "expired",
          },
          limitCard.index,
        )
        .catch(() => undefined);
    };

    // "Düşünüyor…" until the first text or tool call (then "Düşündü"; clients hide it).
    const thinkingStarted = Date.now();
    const thinkingIndex = await writer.setPart({
      type: "progress",
      stepId: "thinking",
      label: "Düşünüyor…",
      state: "running",
    });
    let thinking = true;
    const firstOutput = () => {
      if (!thinking) return;
      thinking = false;
      const seconds = Math.max(1, Math.round((Date.now() - thinkingStarted) / 1000));
      void writer
        .setPart(
          {
            type: "progress",
            stepId: "thinking",
            label: "Düşündü",
            state: "done",
            detail: `${seconds} sn`,
          },
          thinkingIndex,
        )
        .catch(() => undefined);
    };
    let initSessionId: string | undefined;
    const onEvent = (event: AgentStreamEvent) => {
      if (event.type === "session") {
        initSessionId = event.id;
        state.sessionId = event.id;
        if (event.mcpProblem) {
          logger.warn(`[job ${ctx.jobId}] studio MCP server not connected: ${event.mcpProblem}`);
        }
      } else if (event.type === "tool") {
        firstOutput();
        // Cards that change public post fields warn when web content was read (G-04).
        if (WEB_READ_TOOLS.has(event.name)) executor.noteWebContentRead();
      } else if (event.type === "limits") {
        deps.usage?.merge(usageFromRateLimit(event.info, new Date()));
      }
    };

    try {
      await mkdir(cwd, { recursive: true });
      await writeMcpConfig(mcpConfigFile, url, token);
      ctx.progress(0.15, "Claude yanıtlıyor");
      const resumeSessionId = sessionToResume(context);
      let resumedSession = Boolean(resumeSessionId);
      let result: ClaudeCallResult;

      const freshText = () =>
        [
          buildChatContext({
            context,
            now: now(),
            brands,
            images: loaded.notes,
            maxMessages: 12,
          }),
          skillsBlock,
        ]
          .filter(Boolean)
          .join("\n\n");
      const resumeText = () =>
        [buildIncrementalChatPrompt({ context, now: now(), images: loaded.notes }), skillsBlock]
          .filter(Boolean)
          .join("\n\n");

      const callClaude = (sessionIdToResume: string | undefined) => {
        const newSessionId = sessionIdToResume ? undefined : randomUUID();
        state.sessionId = sessionIdToResume ?? newSessionId;
        logger.info(
          `[job ${ctx.jobId}] claude: ${sessionIdToResume ? `--resume ${sessionIdToResume}` : `--session-id ${newSessionId} (new session, last 12 messages)`}`,
        );
        const content: ClaudeContentBlock[] = [
          { type: "text", text: sessionIdToResume ? resumeText() : freshText() },
          ...loaded.blocks,
        ];
        return gate.call(
          {
            label: `chat-${payload.runId}`,
            system: systemPrompt,
            content,
            model: choice.model,
            effort: choice.effort,
            // The cap counts the model's own work: the waits for the owner / other jobs do not
            // count, and the gate slot is free during them (U1, U6).
            timeoutMs: settings.claudeTimeoutMs,
            waits,
            signal,
            onTextDelta: (text) => {
              firstOutput();
              writer.appendText(text);
            },
            // Research on the web when useful (trends, references); read-only (WEB_TOOLS).
            webAccess: !clientMode,
            agent: {
              cwd,
              mcpConfigFile,
              ...(sessionIdToResume
                ? { resumeSessionId: sessionIdToResume }
                : { sessionId: newSessionId }),
              extraEnv: { MCP_TOOL_TIMEOUT: String(MCP_TOOL_TIMEOUT_MS) },
              onEvent,
            },
          },
          {
            // The owner is waiting on this turn live: first in line at the gate, and it may use
            // the slot design calls never take (C-07).
            priority: "interactive",
            onPark,
            onResume,
            // At the limit with nothing said yet, Gemini can take over (S7).
            fallback: geminiStandIn !== null,
            choice: () => limitAnswer,
          },
        );
      };

      try {
        try {
          result = await callClaude(resumeSessionId);
        } catch (error) {
          if (
            resumeSessionId &&
            !signal.aborted &&
            !writer.written &&
            executor.outcome.toolCalls.length === 0 &&
            error instanceof ClaudeError &&
            error.code === "process" &&
            !error.details?.partial
          ) {
            logger.warn(
              `[job ${ctx.jobId}] claude session ${resumeSessionId} could not be resumed (${error.message}); starting a new session with the history`,
            );
            resumedSession = false;
            result = await callClaude(undefined);
          } else {
            throw error;
          }
        }
      } catch (error) {
        await closeLimitCard();
        // The owner's choice at the limit is Gemini and nothing was said yet: Gemini answers.
        if (
          error instanceof ClaudeUsageLimitError &&
          !error.details?.partial &&
          geminiStandIn &&
          !signal.aborted &&
          !writer.written &&
          executor.outcome.toolCalls.length === 0
        ) {
          if (parkIndex !== null) {
            await writer
              .setPart(
                {
                  type: "progress",
                  stepId: "usage-limit",
                  label: "Claude kullanım sınırı doldu",
                  state: "done",
                  detail: `${geminiAliasLabel(geminiStandIn.alias)} ile devam edildi.`,
                },
                parkIndex,
              )
              .catch(() => undefined);
          }
          firstOutput();
          return await runGemini({
            ...geminiStandIn,
            fallback: { reason: "claude_limit", resetsAt: error.resetsAt },
          });
        }
        throw error;
      }
      await closeLimitCard();
      firstOutput();

      await writer.flush();
      ctx.progress(0.9, "Yanıt kaydediliyor");

      const usage = toRunUsage(result, choice);
      const usedModel = result.model ?? aliasOf(choice.model) ?? choice.model;
      const finalSessionId = result.sessionId ?? initSessionId ?? resumeSessionId;

      await writer.complete(usedModel, usage, finalSessionId ? { id: finalSessionId } : undefined);
      ctx.progress(1, "Tamamlandı");

      return {
        runId: payload.runId,
        action: executor.outcome.action,
        ...(executor.outcome.planId ? { planId: executor.outcome.planId } : {}),
        ...(executor.outcome.planItems !== undefined
          ? { planItems: executor.outcome.planItems }
          : {}),
        ...(executor.outcome.planNotes ? { planNotes: executor.outcome.planNotes } : {}),
        ...(executor.outcome.toolCalls.length > 0 ? { toolCalls: executor.outcome.toolCalls } : {}),
        images: loaded.notes.filter((n) => n.attached).map((n) => n.alias),
        ...brandSkillsOutput(context),
        provider: "claude",
        ...(result.model ? { model: result.model } : {}),
        effort: choice.effort,
        ...(resumedSession ? { resumedSession: true } : {}),
        ...(finalSessionId ? { sessionId: finalSessionId } : {}),
        usage,
      };
    } finally {
      callSettled = true;
      // The run is over: its token stops working and its config goes.
      mcp.revoke(token);
      await rm(mcpConfigFile, { force: true }).catch(() => undefined);
      await ownServer?.stop();
      // `/usage` after every turn (at most once a minute; no model call).
      deps.refreshUsage?.();
    }
  } catch (error) {
    writer.dispose();
    if (signal.aborted) throw signal.reason ?? error;
    if (error instanceof RunClosedError) {
      throw new Error(`run closed while writing: ${error.message}`);
    }
    // U1: a turn that already wrote or called tools is never run again from the start (the same
    // posts would be generated twice, the consent cards asked again). It ends here with a note;
    // the next message ("devam et") continues the same Claude session (`--resume`).
    const interrupted = interruptionOf(error, settings.claudeTimeoutMs, now());
    const producedOutput =
      writer.written.length > 0 ||
      (executorRef?.outcome.toolCalls.length ?? 0) > 0 ||
      (error as { details?: { partial?: boolean } }).details?.partial === true;
    if (interrupted && producedOutput) {
      logger.warn(
        `[job ${ctx.jobId}] chat turn interrupted after output (${(error as Error).message}); ending it, "devam et" continues`,
      );
      try {
        await writer.setPart({
          type: "error",
          message: interrupted,
          code: "turn_interrupted",
          retryable: false,
        });
        await writer.complete(
          state.model,
          undefined,
          state.provider === "claude" && state.sessionId ? { id: state.sessionId } : undefined,
        );
      } catch (writeError) {
        if (writeError instanceof RunClosedError) {
          throw new Error(`run closed while writing: ${writeError.message}`);
        }
        await writer.fail(interrupted).catch(() => undefined);
        throw error instanceof Error ? error : new Error(String(error));
      }
      ctx.progress(1, "Yarıda kaldı");
      return {
        runId: payload.runId,
        action: executorRef?.outcome.action ?? "none",
        ...(executorRef && executorRef.outcome.toolCalls.length > 0
          ? { toolCalls: executorRef.outcome.toolCalls }
          : {}),
        images: [],
        provider: state.provider as NonNullable<ChatTurnOutputSummary["provider"]>,
        ...(state.model ? { model: state.model } : {}),
        ...(state.sessionId && state.provider === "claude" ? { sessionId: state.sessionId } : {}),
        interrupted: true,
      };
    }
    // Nothing was said or done yet: the hub may run the turn again.
    if (isClaudeError(error) && (error.code === "transient" || error.code === "timeout")) {
      throw new RetryableError(describeClaudeError(error));
    }
    if (isGeminiError(error) && (error.code === "transient" || error.code === "timeout")) {
      throw new RetryableError(describeGeminiError(error));
    }
    if (
      isProviderError(error) &&
      (error.code === "transient" || error.code === "timeout") &&
      !writer.written
    ) {
      throw new RetryableError(describeProviderError(error));
    }
    const message = isBudgetExceeded(error)
      ? error.message
      : isClaudeError(error)
        ? describeClaudeError(error)
        : isGeminiError(error)
          ? describeGeminiError(error)
          : isProviderError(error)
            ? describeProviderError(error)
            : `Tur tamamlanamadı: ${(error as Error).message.slice(0, 500)}`;
    logger.warn(`[job ${ctx.jobId}] chat turn failed: ${(error as Error).message}`);
    await writer
      .fail(message)
      .catch((e: unknown) =>
        logger.warn(`could not mark run ${payload.runId} failed: ${(e as Error).message}`),
      );
    throw error instanceof Error ? error : new Error(String(error));
  }
}

/**
 * Turkish note for a turn that stopped after it had already written or called tools (U1), or
 * null when the error is not an interruption (time cap, lost connection, limit mid-turn).
 */
export function interruptionOf(error: unknown, timeoutMs: number, now: Date): string | null {
  const resume = `Şimdiye kadar yazılanlar ve yapılan işler duruyor; aynı işler yeniden başlatılmadı. Kaldığı yerden sürdürmek için "devam et" yazın.`;
  const minutes = Math.max(1, Math.round(timeoutMs / 60_000));
  if (error instanceof ClaudeUsageLimitError) {
    return `Tur yarıda kaldı: Claude kullanım sınırı doldu (saat ${formatClock(error.resetsAt, now)} civarında sıfırlanır). ${resume}`;
  }
  const code =
    isClaudeError(error) || isGeminiError(error) || isProviderError(error) ? error.code : null;
  if (code === "timeout") {
    return `Tur yarıda kaldı: yapay zekâ ${minutes} dakikalık çalışma süresinde bitiremedi (onay, soru ve üretim beklemeleri bu süreye sayılmaz). ${resume}`;
  }
  if (code === "transient") {
    return `Tur yarıda kaldı: yapay zekâ servisiyle bağlantı koptu. ${resume}`;
  }
  return null;
}
