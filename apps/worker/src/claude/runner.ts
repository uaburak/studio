/**
 * One headless Claude call on the owner's subscription (the A3 recipe):
 * spawn `claude -p` with an allow-listed environment and locked-down flags,
 * send one stream-json user message (text + base64 images), stream deltas,
 * and read the final `result` line (structured output, session_id, usage, cost estimate).
 */
import { type ChildProcess, spawn as nodeSpawn } from "node:child_process";
import { createWriteStream, type WriteStream } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawnCommand } from "../tools/platform.ts";
import { buildAgentArgs, buildClaudeArgs, buildClaudeEnv, type ClaudeEnvOptions } from "./args.ts";
import { ClaudeError, ClaudeUsageLimitError } from "./errors.ts";
import { type AgentStreamEvent, newStreamParseState, parseStreamLine } from "./events.ts";
import { classifyFailure, isRejectedStatus, type RateLimitInfo } from "./limits.ts";
import { JsonStringFieldStream, LineSplitter } from "./stream.ts";
import { startTurnTimer, type TurnWaits } from "./turn-waits.ts";

export type ClaudeImageMediaType = "image/jpeg" | "image/png" | "image/webp" | "image/gif";

export type ClaudeContentBlock =
  | { type: "text"; text: string }
  | { type: "image"; mediaType: ClaudeImageMediaType; data: Uint8Array };

export interface ClaudeUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  /** The CLI's client-side list-price estimate; the subscription is not billed per call. */
  costUsd: number;
  durationMs: number;
  durationApiMs: number;
  /** Process start to exit, measured here. */
  wallMs: number;
}

/** One model's share of a call (Claude Code's `modelUsage`; a call may use several models). */
export interface ClaudeModelUsage {
  model: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  /** The part of `cacheWriteTokens` written with the 1-hour TTL (shared out from the call's total). */
  cacheWrite1hTokens: number;
}

export interface ClaudeCallOptions {
  /** Short name for logs and the stream log file. */
  label: string;
  system: string;
  content: ClaudeContentBlock[];
  /** JSON schema for `--json-schema`; the result then carries `structured_output`. */
  schema?: object;
  model?: string;
  effort?: string;
  timeoutMs?: number;
  /**
   * A chat turn's waits (consent, ask_user, wait_jobs): the timeout counts only the time outside
   * them, and the gate gives the call's slot back during them.
   */
  waits?: TurnWaits;
  signal?: AbortSignal;
  /** Stream this top-level string field of the structured output (needs `schema`). */
  streamField?: string;
  /** Newly decoded text of `streamField`. Concatenated, the calls equal the final value. */
  onFieldDelta?: (text: string) => void;
  /** Text deltas of a plain (schema-less) or tool-using answer. */
  onTextDelta?: (text: string) => void;
  /** Keep the session on disk so a later turn can `--resume` it. */
  persistSession?: boolean;
  /** Continue an earlier Claude Code session (`--resume`). */
  resumeSessionId?: string;
  /** Path to MCP config JSON file (`--mcp-config`). */
  mcpConfigFile?: string;
  /** Allowed MCP tools (`--allowedTools`). */
  allowedTools?: readonly string[];
  /**
   * Let the model search the web and fetch pages (Claude Code's read-only `WebSearch` /
   * `WebFetch`; nothing that writes on the Mac). Used by post generation and the chat agent to
   * look at current design trends and references.
   */
  webAccess?: boolean;
  /**
   * The chat agent (A5): Studio's MCP server, `system` appended to Claude Code's own
   * prompt, a session kept in the conversation's own folder. Replaces the flags above.
   */
  agent?: ClaudeAgentCall;
}

export interface ClaudeAgentCall {
  /** The conversation's work folder (stable across turns: sessions are stored per folder). */
  cwd: string;
  /** The run's MCP config (`--mcp-config`, mode 0600). */
  mcpConfigFile: string;
  /** Start a new session with this id (`--session-id`)… */
  sessionId?: string;
  /** …or continue this one (`--resume`). */
  resumeSessionId?: string;
  /** Extra environment for the child (e.g. MCP_TOOL_TIMEOUT). */
  extraEnv?: Record<string, string>;
  /** A one-off run (a design loop): no session kept on disk. */
  ephemeral?: boolean;
  /** Parsed stream events (session, tool steps, limits, result); text goes to `onTextDelta`. */
  onEvent?: (event: AgentStreamEvent) => void;
}

export interface ClaudeCallResult {
  /** `structured_output` (schema calls) or null. */
  output: unknown;
  /** `result` text of the final line. */
  text: string;
  model: string | undefined;
  cliVersion: string | undefined;
  /** Claude Code session id (when reported by `init` or `result`). */
  sessionId?: string | undefined;
  usage: ClaudeUsage;
  /** Per-model usage when the CLI reported it (`modelUsage`); empty otherwise. */
  modelUsage?: ClaudeModelUsage[];
  rateLimit: RateLimitInfo | undefined;
}

export interface ClaudeRunnerOptions {
  /** `claude` executable (default: `claude` from PATH). */
  bin?: string;
  env?: ClaudeEnvOptions;
  /** Parent environment the allow-list is applied to (default: process.env). */
  parentEnv?: NodeJS.ProcessEnv;
  /** Working directory root for the per-call temp dirs (system prompt file). */
  workRoot?: string;
  /** When set, every call's raw stdout is written to `<logDir>/<time>-<label>.stream.jsonl`. */
  logDir?: string;
  defaultModel?: string;
  defaultTimeoutMs?: number;
  /** Assumed reset delay when a usage limit names no reset time. */
  fallbackResetMs?: number;
  now?: () => Date;
  spawn?: typeof nodeSpawn;
}

export type ClaudeRunner = (options: ClaudeCallOptions) => Promise<ClaudeCallResult>;

/** Grace period between SIGINT and SIGKILL (Wecra's stopTurn). */
export const KILL_GRACE_MS = 3000;

/** Stop a CLI run: SIGINT (lets it end the session cleanly), SIGKILL after `graceMs`. */
export function stopChild(child: ChildProcess, graceMs = KILL_GRACE_MS): void {
  if (child.exitCode !== null || child.signalCode !== null) return;
  child.kill("SIGINT");
  const timer = setTimeout(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  }, graceMs);
  timer.unref?.();
  child.once("close", () => clearTimeout(timer));
}

export function createClaudeRunner(runnerOptions: ClaudeRunnerOptions = {}): ClaudeRunner {
  return (options) => runClaude(options, runnerOptions);
}

export async function runClaude(
  options: ClaudeCallOptions,
  runnerOptions: ClaudeRunnerOptions = {},
): Promise<ClaudeCallResult> {
  const signal = options.signal;
  signal?.throwIfAborted();
  const now = runnerOptions.now ?? (() => new Date());
  if (options.agent) return runAgent(options, options.agent, runnerOptions, now);
  const workRoot = runnerOptions.workRoot ?? tmpdir();
  await mkdir(workRoot, { recursive: true });
  const workDir = await mkdtemp(path.join(workRoot, "claude-"));
  const systemPromptFile = path.join(workDir, "system-prompt.md");
  await writeFile(systemPromptFile, options.system, "utf8");
  const wantsStream = Boolean((options.streamField && options.onFieldDelta) || options.onTextDelta);
  const args = buildClaudeArgs({
    systemPromptFile,
    schema: options.schema,
    model: options.model ?? runnerOptions.defaultModel,
    effort: options.effort,
    partialMessages: wantsStream,
    ...(options.persistSession !== undefined ? { persistSession: options.persistSession } : {}),
    ...(options.resumeSessionId ? { resumeSessionId: options.resumeSessionId } : {}),
    ...(options.mcpConfigFile ? { mcpConfigFile: options.mcpConfigFile } : {}),
    ...(options.allowedTools ? { allowedTools: options.allowedTools } : {}),
    ...(options.webAccess ? { webAccess: true } : {}),
  });
  const env = buildClaudeEnv(runnerOptions.parentEnv ?? process.env, runnerOptions.env);
  const log = await openLog(runnerOptions, options.label, now);
  try {
    return await execute({
      options,
      runnerOptions,
      args,
      env,
      cwd: workDir,
      log,
      now,
    });
  } finally {
    log?.end();
    await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

/** A chat agent turn: stable cwd, MCP config, append system prompt, `--session-id` / `--resume`. */
async function runAgent(
  options: ClaudeCallOptions,
  agent: ClaudeAgentCall,
  runnerOptions: ClaudeRunnerOptions,
  now: () => Date,
): Promise<ClaudeCallResult> {
  await mkdir(agent.cwd, { recursive: true });
  const args = buildAgentArgs({
    mcpConfigFile: agent.mcpConfigFile,
    appendSystemPrompt: options.system,
    model: options.model ?? runnerOptions.defaultModel,
    effort: options.effort,
    resumeSessionId: agent.resumeSessionId,
    sessionId: agent.sessionId,
    ...(options.webAccess ? { webAccess: true } : {}),
    ...(agent.ephemeral ? { ephemeral: true } : {}),
  });
  const env = buildClaudeEnv(runnerOptions.parentEnv ?? process.env, {
    ...runnerOptions.env,
    ...(agent.extraEnv ? { extra: agent.extraEnv } : {}),
  });
  const log = await openLog(runnerOptions, options.label, now);
  try {
    return await execute({ options, runnerOptions, args, env, cwd: agent.cwd, log, now });
  } finally {
    log?.end();
  }
}

async function openLog(
  runnerOptions: ClaudeRunnerOptions,
  label: string,
  now: () => Date,
): Promise<WriteStream | undefined> {
  if (!runnerOptions.logDir) return undefined;
  await mkdir(runnerOptions.logDir, { recursive: true });
  const stamp = now().toISOString().replace(/[:.]/g, "-");
  const safe = label.replace(/[^a-zA-Z0-9_.-]+/g, "_").slice(0, 80);
  const stream = createWriteStream(
    path.join(runnerOptions.logDir, `${stamp}-${safe}.stream.jsonl`),
  );
  // A debug log must never crash the worker (disk full, folder removed, a late write).
  stream.on("error", () => undefined);
  return stream;
}

interface ExecuteInput {
  options: ClaudeCallOptions;
  runnerOptions: ClaudeRunnerOptions;
  args: string[];
  env: Record<string, string>;
  cwd: string;
  log: WriteStream | undefined;
  now: () => Date;
}

function execute(input: ExecuteInput): Promise<ClaudeCallResult> {
  const { options, runnerOptions, args, env, cwd, log, now } = input;
  const spawn = runnerOptions.spawn ?? nodeSpawn;
  const bin = runnerOptions.bin ?? "claude";
  const timeoutMs = options.timeoutMs ?? runnerOptions.defaultTimeoutMs ?? 15 * 60_000;
  const started = Date.now();

  return new Promise<ClaudeCallResult>((resolve, reject) => {
    let child: ChildProcess;
    try {
      child = spawnCommand(spawn, bin, args, { cwd, env, stdio: ["pipe", "pipe", "pipe"] });
    } catch (error) {
      reject(new ClaudeError("spawn", `could not start ${bin}: ${(error as Error).message}`));
      return;
    }

    const splitter = new LineSplitter();
    const field =
      options.streamField && options.onFieldDelta
        ? new JsonStringFieldStream(options.streamField)
        : undefined;
    let jsonBlockIndex: number | null = null;
    let emittedField = "";
    let sawStreamTextDelta = false;
    let lastTurnEmittedText = "";
    let initModel: string | undefined;
    let cliVersion: string | undefined;
    let initSessionId: string | undefined;
    let rateLimit: RateLimitInfo | undefined;
    let rejectedLimit: RateLimitInfo | undefined;
    let result: Record<string, unknown> | undefined;
    const assistantErrors: string[] = [];
    const assistantErrorTexts: string[] = [];
    let stderr = "";
    let settled = false;
    // Agent turns: the Wecra-style parser drives text and tool events.
    const agent = options.agent;
    const parseState = newStreamParseState();
    /** Text or a tool call went out: retrying the call would repeat them. */
    let partial = false;

    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      timer.cancel();
      options.signal?.removeEventListener("abort", onAbort);
      fn();
    };
    const kill = () => stopChild(child);
    // A chat turn's waits for the owner / other jobs do not count (U1).
    const timer = startTurnTimer({
      timeoutMs,
      waits: options.waits,
      onTimeout: () => {
        kill();
        finish(() =>
          reject(
            new ClaudeError(
              "timeout",
              `${options.label}: no result after ${timeoutMs} ms of work`,
              partial ? { stderr: stderr.slice(0, 4000), partial: true } : undefined,
            ),
          ),
        );
      },
    });
    const onAbort = () => {
      kill();
      finish(() => reject(options.signal?.reason ?? new Error("aborted")));
    };
    options.signal?.addEventListener("abort", onAbort, { once: true });
    if (options.signal?.aborted) {
      onAbort();
      return;
    }

    const emitField = (text: string) => {
      if (!text) return;
      emittedField += text;
      options.onFieldDelta?.(text);
    };

    const handleLine = (line: string) => {
      // A stopped child can still print after the call ended and its log was closed.
      if (log && !log.writableEnded && !log.destroyed) log.write(`${line}\n`);
      let event: Record<string, unknown>;
      try {
        event = JSON.parse(line) as Record<string, unknown>;
      } catch {
        return; // not JSON (should not happen with stream-json); ignored
      }
      if (typeof event.session_id === "string" && event.session_id) {
        initSessionId ??= event.session_id;
      }
      if (agent) {
        for (const ev of parseStreamLine(event, parseState)) {
          if (ev.type === "text") {
            partial = true;
            options.onTextDelta?.(ev.delta);
          } else {
            if (ev.type === "tool") partial = true;
            try {
              agent.onEvent?.(ev);
            } catch {
              // a listener's problem never breaks the run
            }
          }
        }
      }
      switch (event.type) {
        case "system":
          if (event.subtype === "init") {
            initModel = typeof event.model === "string" ? event.model : undefined;
            cliVersion =
              typeof event.claude_code_version === "string" ? event.claude_code_version : undefined;
          }
          return;
        case "stream_event":
          if (!agent) handleStreamEvent(event.event as Record<string, unknown> | undefined);
          return;
        case "assistant": {
          const error = (event as { error?: unknown }).error;
          if (typeof error === "string") {
            assistantErrors.push(error);
            const message = event.message as { content?: unknown } | undefined;
            const texts = Array.isArray(message?.content)
              ? (message.content as { type?: string; text?: string }[])
                  .filter((b) => b.type === "text" && typeof b.text === "string")
                  .map((b) => b.text as string)
              : [];
            assistantErrorTexts.push(texts.join("\n"));
          }
          return;
        }
        case "rate_limit_event": {
          const info = event.rate_limit_info as RateLimitInfo | undefined;
          if (info && typeof info === "object") {
            rateLimit = info;
            if (isRejectedStatus(info.status)) rejectedLimit = info;
          }
          return;
        }
        case "result":
          result = event;
          return;
        default:
          return;
      }
    };

    const handleStreamEvent = (ev: Record<string, unknown> | undefined) => {
      if (!ev) return;
      if (ev.type === "message_start") {
        lastTurnEmittedText = "";
        return;
      }
      if (ev.type === "content_block_start") {
        const block = ev.content_block as { type?: string; name?: string } | undefined;
        if (block?.type === "tool_use" && block.name === "StructuredOutput") {
          jsonBlockIndex = typeof ev.index === "number" ? ev.index : 0;
        }
        return;
      }
      if (ev.type !== "content_block_delta") return;
      const delta = ev.delta as { type?: string; partial_json?: string; text?: string } | undefined;
      if (delta?.type === "input_json_delta" && field && typeof delta.partial_json === "string") {
        if (jsonBlockIndex === null || ev.index === undefined || ev.index === jsonBlockIndex) {
          emitField(field.push(delta.partial_json));
        }
      } else if (delta?.type === "text_delta" && typeof delta.text === "string") {
        sawStreamTextDelta = true;
        lastTurnEmittedText += delta.text;
        options.onTextDelta?.(delta.text);
      }
    };

    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      for (const line of splitter.push(chunk)) handleLine(line);
    });
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => {
      if (stderr.length < 20_000) stderr += chunk;
    });
    child.on("error", (error) => {
      finish(() =>
        reject(new ClaudeError("spawn", `could not start ${bin}: ${error.message}`, { stderr })),
      );
    });
    child.on("close", (code) => {
      for (const line of splitter.end()) handleLine(line);
      if (settled) return;
      const wallMs = Date.now() - started;
      const details = {
        stderr: stderr.slice(0, 4000),
        exitCode: code,
        resultText: typeof result?.result === "string" ? result.result.slice(0, 4000) : "",
        ...(partial ? { partial: true } : {}),
      };
      if (!result || result.is_error === true) {
        const fallbackResetMs = runnerOptions.fallbackResetMs ?? 30 * 60_000;
        const cls = classifyFailure({
          resultText: details.resultText,
          stderr,
          assistantErrors,
          assistantErrorTexts,
          rateLimit: rejectedLimit ?? rateLimit,
          now: now(),
          fallbackResetMs,
        });
        let error: ClaudeError;
        if (cls.code === "usage_limit") {
          error = new ClaudeUsageLimitError(
            `${options.label}: ${cls.message}`,
            cls.resetsAt ?? new Date(now().getTime() + fallbackResetMs),
            cls.resetSource ?? "fallback",
            details,
            rejectedLimit ?? rateLimit,
          );
        } else if (!result && cls.code === "process") {
          const hint = stderr ? `: ${stderr.trim().slice(0, 300)}` : "";
          error = new ClaudeError(
            "process",
            `${options.label}: claude exited ${code} without a result${hint}`,
            details,
          );
        } else {
          error = new ClaudeError(cls.code, `${options.label}: ${cls.message}`, details);
        }
        finish(() => reject(error));
        return;
      }
      const final = result;
      const output = final.structured_output ?? null;
      if (options.schema && (output === null || typeof output !== "object")) {
        finish(() =>
          reject(
            new ClaudeError(
              "output",
              `${options.label}: no structured output (stop: ${String(final.stop_reason ?? final.subtype ?? "?")})`,
              details,
            ),
          ),
        );
        return;
      }
      // Without partial messages (or if they were incomplete) emit the rest of the field now.
      if (field && options.streamField && output && typeof output === "object") {
        const value = (output as Record<string, unknown>)[options.streamField];
        if (typeof value === "string") {
          if (value.startsWith(emittedField)) emitField(value.slice(emittedField.length));
          else if (emittedField === "") emitField(value);
        }
      }
      const text = typeof final.result === "string" ? final.result : "";
      // Agent turns streamed their text already (deltas, or whole messages without partials).
      if (options.onTextDelta && !options.schema && !agent && text) {
        if (!sawStreamTextDelta) {
          options.onTextDelta(text);
        } else if (text.startsWith(lastTurnEmittedText)) {
          const rest = text.slice(lastTurnEmittedText.length);
          if (rest) options.onTextDelta(rest);
        }
      }
      const sessionId =
        typeof final.session_id === "string" && final.session_id ? final.session_id : initSessionId;
      finish(() =>
        resolve({
          output,
          text,
          model: firstModel(final.modelUsage) ?? initModel,
          cliVersion,
          ...(sessionId ? { sessionId } : {}),
          usage: readUsage(final, wallMs),
          modelUsage: readModelUsage(final.modelUsage, final.usage),
          rateLimit,
        }),
      );
    });

    const message = {
      type: "user",
      message: { role: "user", content: options.content.map(toWireBlock) },
    };
    child.stdin?.on("error", () => undefined); // EPIPE when the child dies early; handled on close
    child.stdin?.end(`${JSON.stringify(message)}\n`);
  });
}

function toWireBlock(block: ClaudeContentBlock): Record<string, unknown> {
  if (block.type === "text") return { type: "text", text: block.text };
  return {
    type: "image",
    source: {
      type: "base64",
      media_type: block.mediaType,
      data: Buffer.from(block.data.buffer, block.data.byteOffset, block.data.byteLength).toString(
        "base64",
      ),
    },
  };
}

function num(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function firstModel(modelUsage: unknown): string | undefined {
  if (!modelUsage || typeof modelUsage !== "object") return undefined;
  return Object.keys(modelUsage)[0];
}

/**
 * Claude Code's `modelUsage`: `{ "<model id>": { inputTokens, outputTokens, cache… } }`. The
 * 1-hour share of the cache writes is only reported for the whole call (`usage.cache_creation`):
 * each model gets the same share.
 */
export function readModelUsage(modelUsage: unknown, usage?: unknown): ClaudeModelUsage[] {
  if (!modelUsage || typeof modelUsage !== "object") return [];
  const total = (usage ?? {}) as Record<string, unknown>;
  const creation = (total.cache_creation ?? {}) as Record<string, unknown>;
  const written = num(total.cache_creation_input_tokens);
  const share = written > 0 ? Math.min(1, num(creation.ephemeral_1h_input_tokens) / written) : 0;
  return Object.entries(modelUsage as Record<string, unknown>).flatMap(([model, raw]) => {
    if (!model || !raw || typeof raw !== "object") return [];
    const u = raw as Record<string, unknown>;
    const cacheWriteTokens = num(u.cacheCreationInputTokens);
    return [
      {
        model,
        inputTokens: num(u.inputTokens),
        outputTokens: num(u.outputTokens),
        cacheReadTokens: num(u.cacheReadInputTokens),
        cacheWriteTokens,
        cacheWrite1hTokens: Math.round(cacheWriteTokens * share),
      },
    ];
  });
}

function readUsage(result: Record<string, unknown>, wallMs: number): ClaudeUsage {
  const usage = (result.usage ?? {}) as Record<string, unknown>;
  return {
    inputTokens: num(usage.input_tokens),
    outputTokens: num(usage.output_tokens),
    cacheReadTokens: num(usage.cache_read_input_tokens),
    cacheWriteTokens: num(usage.cache_creation_input_tokens),
    costUsd: num(result.total_cost_usd),
    durationMs: num(result.duration_ms),
    durationApiMs: num(result.duration_api_ms),
    wallMs,
  };
}

/** Sum of several calls' usage. */
export function addUsage(a: ClaudeUsage | undefined, b: ClaudeUsage): ClaudeUsage {
  if (!a) return { ...b };
  return {
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    cacheReadTokens: a.cacheReadTokens + b.cacheReadTokens,
    cacheWriteTokens: a.cacheWriteTokens + b.cacheWriteTokens,
    costUsd: Math.round((a.costUsd + b.costUsd) * 1e6) / 1e6,
    durationMs: a.durationMs + b.durationMs,
    durationApiMs: a.durationApiMs + b.durationApiMs,
    wallMs: a.wallMs + b.wallMs,
  };
}
