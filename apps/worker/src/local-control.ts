/**
 * The Mac app's own channel to this worker (contract local-control.ts): the AI CLIs' sign-in and
 * sign-out asked from the app's window through its main process, over the Node IPC channel the
 * app opened when it started this worker. The hub never carries these steps and the cloud API has
 * no such routes; a browser page or someone on the network cannot reach this channel.
 *
 * The steps reuse the worker's own sign-in code (the same as the hub's `claude.login` /
 * `codex.login` commands); Antigravity's runs in a Terminal window (providers/terminal.ts). The
 * answer says what the rows show next; the worker keeps reporting presence through the hub.
 */
import {
  type AiProviderStatus,
  type ClaudeAccount,
  LOCAL_AUTH_REPLY,
  LOCAL_AUTH_REQUEST,
  type LocalAuthReply,
  LocalAuthRequest,
} from "@studio/contract";
import type { Logger } from "./log.ts";
import type { ProviderStepResult, ProvidersController } from "./providers/status.ts";

/** What the steps need of the agent runtime (agent-runtime.ts `AgentRuntime`). */
export interface LocalAuthTarget {
  startClaudeLogin(): ClaudeAccount;
  claudeLogout(): Promise<{ ok: boolean; message: string; account: ClaudeAccount }>;
  claudeAccount(): ClaudeAccount;
  codexLogout(): Promise<ProviderStepResult>;
  readonly providers: Pick<
    ProvidersController,
    "startCodexLogin" | "startAntigravityLoginInTerminal" | "startAntigravityLogoutInTerminal"
  >;
}

type ReplyBody = Omit<LocalAuthReply, "type" | "id">;

const NO_AGENT =
  "Bu Mac'in worker'ında yapay zekâ kapalı (STUDIO_CLAUDE_ENABLED=0); giriş yapılamaz.";

function providerRow(list: AiProviderStatus[], provider: "codex" | "antigravity") {
  return list.find((p) => p.provider === provider);
}

/** Runs one step; never throws (a failure is `ok: false` with a Turkish message). */
export async function handleLocalAuth(
  agent: LocalAuthTarget | undefined,
  request: Pick<LocalAuthRequest, "provider" | "action">,
  logger: Logger,
): Promise<ReplyBody> {
  if (!agent) return { ok: false, message: NO_AGENT };
  logger.info(`local control: ${request.provider} ${request.action}`);
  try {
    switch (`${request.provider}.${request.action}`) {
      case "claude.login": {
        const started = agent.startClaudeLogin();
        const claude = agent.claudeAccount();
        if (started.status === "not_installed") {
          return {
            ok: false,
            message: "Claude Code bu Mac'te kurulu değil; önce Ayarlar → Yapay zekâ'dan kur.",
            claude,
          };
        }
        if (started.status === "error") {
          return { ok: false, message: started.detail ?? "Claude girişi başlatılamadı.", claude };
        }
        return { ok: true, message: "Tarayıcıda Claude girişi açılıyor…", claude };
      }
      case "claude.logout": {
        const result = await agent.claudeLogout();
        return { ok: result.ok, message: result.message, claude: result.account };
      }
      case "codex.login": {
        const providers = agent.providers.startCodexLogin();
        const row = providerRow(providers, "codex");
        if (row?.state !== "signing_in") {
          return {
            ok: false,
            message: row?.detail ?? "Codex girişi başlatılamadı.",
            providers,
          };
        }
        return { ok: true, message: "Tarayıcıda ChatGPT girişi açılıyor…", providers };
      }
      case "codex.logout":
        return await agent.codexLogout();
      case "antigravity.login":
        return await agent.providers.startAntigravityLoginInTerminal();
      case "antigravity.logout":
        return await agent.providers.startAntigravityLogoutInTerminal();
      default:
        return { ok: false, message: "Bilinmeyen istek." };
    }
  } catch (error) {
    logger.warn(
      `local control: ${request.provider} ${request.action} failed: ${(error as Error).message}`,
    );
    return {
      ok: false,
      message: `İşlem tamamlanamadı: ${(error as Error).message}`.slice(0, 300),
    };
  }
}

/** The worker's end of the app's IPC channel (`process` when started with one). */
export interface LocalChannel {
  send?(message: unknown, callback?: (error: Error | null) => void): boolean;
  on(event: "message", listener: (message: unknown) => void): unknown;
  off(event: "message", listener: (message: unknown) => void): unknown;
  /** The channel itself: unref'd so it never keeps the worker running on its own. */
  channel?: { unref?(): void } | null;
}

/**
 * Answers the app's requests on `port` one at a time. Does nothing without a channel (the worker
 * was not started by the Mac app, or it is the cloud worker). Returns the unsubscribe.
 */
export function listenLocalControl(options: {
  port: LocalChannel;
  agent: LocalAuthTarget | undefined;
  logger: Logger;
}): () => void {
  const { port, logger } = options;
  if (typeof port.send !== "function") return () => undefined;
  let chain: Promise<void> = Promise.resolve();
  const reply = (id: number, body: ReplyBody) => {
    const message: LocalAuthReply = { type: LOCAL_AUTH_REPLY, id, ...body };
    try {
      // With a callback a failed send is reported there, never as a process-level error.
      port.send?.(message, (error) => {
        if (error) logger.debug(`local control: reply not sent (${error.message})`);
      });
    } catch (error) {
      logger.debug(`local control: reply not sent (${(error as Error).message})`);
    }
  };
  const onMessage = (raw: unknown) => {
    if (!raw || typeof raw !== "object") return;
    if ((raw as { type?: unknown }).type !== LOCAL_AUTH_REQUEST) return;
    const parsed = LocalAuthRequest.safeParse(raw);
    if (!parsed.success) {
      const id = (raw as { id?: unknown }).id;
      if (typeof id === "number" && Number.isSafeInteger(id)) {
        reply(id, { ok: false, message: "Geçersiz istek." });
      }
      return;
    }
    const request = parsed.data;
    chain = chain
      .then(() => handleLocalAuth(options.agent, request, logger))
      .then((body) => reply(request.id, body));
  };
  port.on("message", onMessage);
  port.channel?.unref?.();
  return () => {
    port.off("message", onMessage);
  };
}
