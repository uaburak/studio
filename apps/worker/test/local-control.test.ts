// The Mac app's own channel to its worker (contract local-control.ts): the AI CLIs' sign-in and
// sign-out in cloud mode. Every CLI here is a fake: no real sign-in or sign-out ever runs.
import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import {
  type AiProviderStatus,
  type ClaudeAccount,
  LOCAL_AUTH_REPLY,
  LOCAL_AUTH_REQUEST,
  LocalAuthReply,
} from "@studio/contract";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadAgentSettings } from "../src/agent.ts";
import { ClaudeAuthController, type RawClaudeAuthInfo } from "../src/claude/auth.ts";
import {
  handleLocalAuth,
  type LocalAuthTarget,
  type LocalChannel,
  listenLocalControl,
} from "../src/local-control.ts";
import { silentLogger } from "../src/log.ts";
import type { AntigravityProbe } from "../src/providers/antigravity.ts";
import { CliLoginController, type CmdResult, type CmdRunner } from "../src/providers/cli.ts";
import type { CodexProbe } from "../src/providers/codex.ts";
import { ProvidersController } from "../src/providers/status.ts";
import {
  resolveBin,
  shellQuote,
  terminalOpener,
  terminalScript,
} from "../src/providers/terminal.ts";
import { NOW } from "./fake-api.ts";

afterEach(() => {
  vi.useRealTimers();
});

const tempDir = (prefix: string) => mkdtempSync(path.join(tmpdir(), prefix));

function account(status: ClaudeAccount["status"], extra: Partial<ClaudeAccount> = {}) {
  return {
    status,
    email: status === "signed_in" ? "sahip@example.com" : null,
    plan: null,
    cliVersion: "2.1.292",
    loginUrl: null,
    detail: null,
    checkedAt: NOW,
    ...extra,
  } satisfies ClaudeAccount;
}

function row(
  provider: AiProviderStatus["provider"],
  state: AiProviderStatus["state"],
): AiProviderStatus {
  return {
    provider,
    state,
    account: null,
    cliVersion: null,
    defaultModel: null,
    models: [],
    loginUrl: null,
    tools: provider !== "antigravity",
    detail: `${provider} ${state}`,
    checkedAt: NOW,
  };
}

function fakeTarget(overrides: Partial<LocalAuthTarget> = {}) {
  const calls: string[] = [];
  const target: LocalAuthTarget = {
    startClaudeLogin: () => {
      calls.push("claude.login");
      return account("signing_in");
    },
    claudeLogout: async () => {
      calls.push("claude.logout");
      return {
        ok: true,
        message: "Claude Code oturumu kapatıldı.",
        account: account("signed_out"),
      };
    },
    claudeAccount: () => account("signing_in"),
    codexLogout: async () => {
      calls.push("codex.logout");
      return {
        ok: true,
        message: "Codex oturumu kapatıldı.",
        providers: [row("codex", "signed_out")],
      };
    },
    providers: {
      startCodexLogin: () => {
        calls.push("codex.login");
        return [row("codex", "signing_in")];
      },
      startAntigravityLoginInTerminal: async () => {
        calls.push("antigravity.login");
        return {
          ok: true,
          message: "Terminal açıldı.",
          providers: [row("antigravity", "signing_in")],
        };
      },
      startAntigravityLogoutInTerminal: async () => {
        calls.push("antigravity.logout");
        return { ok: true, message: "Terminal açıldı.", providers: [row("antigravity", "ready")] };
      },
    },
    ...overrides,
  };
  return { target, calls };
}

describe("handleLocalAuth: the worker's own sign-in code, one step each", () => {
  it("maps every provider and action to the worker's step", async () => {
    const { target, calls } = fakeTarget();
    for (const provider of ["claude", "codex", "antigravity"] as const) {
      for (const action of ["login", "logout"] as const) {
        const reply = await handleLocalAuth(target, { provider, action }, silentLogger);
        expect(reply.ok, `${provider} ${action}`).toBe(true);
        if (provider === "claude") expect(reply.claude).toBeDefined();
        else expect(reply.providers?.[0]?.provider).toBe(provider);
      }
    }
    expect(calls).toEqual([
      "claude.login",
      "claude.logout",
      "codex.login",
      "codex.logout",
      "antigravity.login",
      "antigravity.logout",
    ]);
  });

  it("says why in Turkish when nothing started", async () => {
    expect(
      await handleLocalAuth(undefined, { provider: "claude", action: "login" }, silentLogger),
    ).toMatchObject({ ok: false, message: expect.stringContaining("yapay zekâ kapalı") });
    const missing = fakeTarget({ startClaudeLogin: () => account("not_installed") });
    expect(
      await handleLocalAuth(missing.target, { provider: "claude", action: "login" }, silentLogger),
    ).toMatchObject({ ok: false, message: expect.stringContaining("kurulu değil") });
    const codexFailed = fakeTarget();
    codexFailed.target.providers.startCodexLogin = () => [
      { ...row("codex", "signed_out"), detail: "Giriş başlatılamadı: spawn EACCES" },
    ];
    expect(
      await handleLocalAuth(
        codexFailed.target,
        { provider: "codex", action: "login" },
        silentLogger,
      ),
    ).toMatchObject({ ok: false, message: "Giriş başlatılamadı: spawn EACCES" });
    const throws = fakeTarget({
      claudeLogout: async () => {
        throw new Error("boom");
      },
    });
    expect(
      await handleLocalAuth(throws.target, { provider: "claude", action: "logout" }, silentLogger),
    ).toMatchObject({ ok: false, message: "İşlem tamamlanamadı: boom" });
  });
});

/** The worker's end of a fake IPC channel. */
function fakePort() {
  const emitter = new EventEmitter();
  const sent: unknown[] = [];
  let unrefs = 0;
  const port: LocalChannel & { emit(message: unknown): void } = {
    send: (message, callback) => {
      sent.push(JSON.parse(JSON.stringify(message)));
      callback?.(null);
      return true;
    },
    on: (event, listener) => emitter.on(event, listener),
    off: (event, listener) => emitter.off(event, listener),
    channel: {
      unref: () => {
        unrefs += 1;
      },
    },
    emit: (message) => emitter.emit("message", message),
  };
  return { port, sent, unrefs: () => unrefs, listeners: () => emitter.listenerCount("message") };
}

describe("listenLocalControl: the app's IPC channel", () => {
  it("answers each request with its id, one at a time; ignores other messages", async () => {
    const { port, sent, unrefs, listeners } = fakePort();
    let release!: () => void;
    const order: string[] = [];
    const { target } = fakeTarget({
      claudeLogout: async () => {
        order.push("logout start");
        await new Promise<void>((resolve) => {
          release = resolve;
        });
        order.push("logout end");
        return { ok: true, message: "Kapatıldı.", account: account("signed_out") };
      },
      startClaudeLogin: () => {
        order.push("login");
        return account("signing_in");
      },
    });
    const off = listenLocalControl({ port, agent: target, logger: silentLogger });
    expect(unrefs()).toBe(1);
    port.emit({ type: "something.else", id: 9 });
    port.emit("text");
    port.emit({ type: LOCAL_AUTH_REQUEST, id: 1, provider: "claude", action: "logout" });
    port.emit({ type: LOCAL_AUTH_REQUEST, id: 2, provider: "claude", action: "login" });
    await vi.waitFor(() => expect(order).toEqual(["logout start"]));
    release();
    await vi.waitFor(() => expect(sent).toHaveLength(2));
    expect(order).toEqual(["logout start", "logout end", "login"]);
    const replies = sent.map((m) => LocalAuthReply.parse(m));
    expect(replies.map((r) => [r.type, r.id, r.ok])).toEqual([
      [LOCAL_AUTH_REPLY, 1, true],
      [LOCAL_AUTH_REPLY, 2, true],
    ]);
    expect(replies[0]?.claude?.status).toBe("signed_out");
    off();
    expect(listeners()).toBe(0);
  });

  it("refuses a malformed request (unknown provider, extra fields) without running anything", async () => {
    const { port, sent } = fakePort();
    const { target, calls } = fakeTarget();
    listenLocalControl({ port, agent: target, logger: silentLogger });
    port.emit({ type: LOCAL_AUTH_REQUEST, id: 5, provider: "gemini", action: "login" });
    port.emit({
      type: LOCAL_AUTH_REQUEST,
      id: 6,
      provider: "claude",
      action: "login",
      args: ["--evil"],
    });
    port.emit({ type: LOCAL_AUTH_REQUEST, id: "x", provider: "claude", action: "login" });
    await vi.waitFor(() => expect(sent).toHaveLength(2));
    expect(sent).toEqual([
      { type: LOCAL_AUTH_REPLY, id: 5, ok: false, message: "Geçersiz istek." },
      { type: LOCAL_AUTH_REPLY, id: 6, ok: false, message: "Geçersiz istek." },
    ]);
    expect(calls).toEqual([]);
  });

  it("does nothing without a channel (a worker the Mac app did not start)", () => {
    const emitter = new EventEmitter();
    const off = listenLocalControl({
      port: { on: (e, l) => emitter.on(e, l), off: (e, l) => emitter.off(e, l) },
      agent: fakeTarget().target,
      logger: silentLogger,
    });
    expect(emitter.listenerCount("message")).toBe(0);
    off();
  });
});

// --- sign-out of each CLI ---------------------------------------------------------------------------

function cmd(partial: Partial<CmdResult> = {}): CmdResult {
  return { stdout: "", stderr: "", code: 0, notFound: false, timedOut: false, ...partial };
}

function fakeChild() {
  const child = new EventEmitter() as ChildProcess & { killedWith: NodeJS.Signals[] };
  Object.assign(child, {
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    stdin: new PassThrough(),
    exitCode: null,
    signalCode: null,
    killedWith: [] as NodeJS.Signals[],
  });
  child.kill = ((signal: NodeJS.Signals = "SIGTERM") => {
    child.killedWith.push(signal);
    Object.assign(child, { signalCode: signal });
    child.emit("close", null);
    return true;
  }) as ChildProcess["kill"];
  return child;
}

describe("Claude Code sign-out (claude auth logout)", () => {
  it("runs `claude auth logout`, reads the status again and reports it", async () => {
    let loggedIn = true;
    const runs: string[][] = [];
    const controller = new ClaudeAuthController({
      bin: "/opt/fake/claude",
      probe: async (): Promise<RawClaudeAuthInfo> => ({ cliVersion: "2.1.292", loggedIn }),
      exec: async (bin, args) => {
        runs.push([bin, ...args]);
        loggedIn = false;
        return { stdout: "Successfully logged out", stderr: "", code: 0, notFound: false };
      },
    });
    const seen: ClaudeAccount["status"][] = [];
    controller.onUpdate((a) => seen.push(a.status));
    await controller.refresh();
    const result = await controller.logout();
    expect(runs).toEqual([["/opt/fake/claude", "auth", "logout"]]);
    expect(result).toMatchObject({ ok: true, message: "Claude Code oturumu kapatıldı." });
    expect(result.account.status).toBe("signed_out");
    expect(seen).toEqual(["signed_in", "signed_out"]);
  });

  it("ends a sign-in still waiting for the browser first", async () => {
    let loggedIn = false;
    const child = fakeChild();
    const controller = new ClaudeAuthController({
      probe: async () => ({ cliVersion: "2.1.292", loggedIn }),
      spawn: (() => child) as never,
      exec: async () => ({ stdout: "", stderr: "", code: 0, notFound: false }),
      loginPollMs: 60_000,
    });
    expect(controller.startLogin().status).toBe("signing_in");
    const result = await controller.logout();
    expect(child.killedWith).toEqual(["SIGTERM"]);
    expect(result.account.status).toBe("signed_out");
    loggedIn = true;
    expect((await controller.refresh()).status).toBe("signed_in");
  });

  it("says so when the CLI still reports a sign-in, or is not installed", async () => {
    const stuck = new ClaudeAuthController({
      probe: async () => ({ cliVersion: "2.1.292", loggedIn: true }),
      exec: async () => ({
        stdout: "",
        stderr: "\x1b[31mkeychain locked\x1b[0m",
        code: 1,
        notFound: false,
      }),
    });
    expect(await stuck.logout()).toMatchObject({
      ok: false,
      message: "Claude Code oturumu kapatılamadı: keychain locked",
    });
    const missing = new ClaudeAuthController({
      probe: async () => ({ cliVersion: null, notInstalled: true, loggedIn: false }),
      exec: async () => ({ stdout: "", stderr: "", code: 1, notFound: true }),
    });
    expect(await missing.logout()).toMatchObject({
      ok: false,
      message: "Bu Mac'te Claude Code kurulu değil.",
    });
  });
});

function codexProbe(loggedIn: boolean): CodexProbe {
  return {
    installed: true,
    version: "0.130.0",
    loggedIn,
    method: loggedIn ? "chatgpt" : null,
    error: null,
  };
}

function agyProbe(loggedIn: boolean, extra: Partial<AntigravityProbe> = {}): AntigravityProbe {
  return {
    installed: true,
    version: "1.5.10",
    loggedIn,
    models: loggedIn ? ["gemini-3.8-flash-high"] : [],
    error: null,
    ...extra,
  };
}

describe("Codex sign-out (codex logout)", () => {
  it("runs `codex logout` with the clean CLI environment and checks again", async () => {
    let loggedIn = true;
    const runs: { bin: string; args: string[]; env: Record<string, string> }[] = [];
    const exec: CmdRunner = async (bin, args, options) => {
      runs.push({ bin, args, env: options.env });
      loggedIn = false;
      return cmd({ stdout: "Successfully logged out" });
    };
    const settings = loadAgentSettings({
      STUDIO_CODEX_BIN: "/opt/fake/codex",
      OPENAI_API_KEY: "sk-must-not-leak-0123",
      HOME: "/Users/x",
    });
    const controller = new ProvidersController({
      settings,
      logger: silentLogger,
      probeCodex: async () => codexProbe(loggedIn),
      probeAntigravity: async () => agyProbe(false, { installed: false }),
      exec,
      now: () => new Date(NOW),
    });
    await controller.refresh();
    const result = await controller.codexLogout();
    expect(result).toMatchObject({ ok: true, message: "Codex oturumu kapatıldı." });
    expect(result.providers.find((p) => p.provider === "codex")?.state).toBe("signed_out");
    expect(runs).toHaveLength(1);
    expect(runs[0]?.bin).toBe("/opt/fake/codex");
    expect(runs[0]?.args).toEqual(["logout"]);
    expect(runs[0]?.env.OPENAI_API_KEY).toBeUndefined();
    expect(runs[0]?.env.HOME).toBe("/Users/x");
  });

  it("reports a sign-out that did not take", async () => {
    const controller = new ProvidersController({
      settings: loadAgentSettings({}),
      logger: silentLogger,
      probeCodex: async () => codexProbe(true),
      probeAntigravity: async () => agyProbe(false),
      exec: async () => cmd({ code: 1, stderr: "permission denied" }),
    });
    expect(await controller.codexLogout()).toMatchObject({
      ok: false,
      message: "Codex oturumu kapatılamadı: permission denied",
    });
  });
});

// --- Antigravity in Terminal ------------------------------------------------------------------------

function fakeAgy(): string {
  const dir = tempDir("agy-bin-");
  const bin = path.join(dir, "agy");
  writeFileSync(bin, "#!/bin/sh\nexit 0\n");
  chmodSync(bin, 0o755);
  return bin;
}

describe("Antigravity sign-in and sign-out in a Terminal window", () => {
  function setup(initiallyLoggedIn: boolean) {
    let loggedIn = initiallyLoggedIn;
    const opened: { file: string; args: string[] }[] = [];
    const terminalDir = tempDir("agy-term-");
    const settings = loadAgentSettings({ STUDIO_ANTIGRAVITY_BIN: fakeAgy() });
    const controller = new ProvidersController({
      settings,
      logger: silentLogger,
      terminalDir,
      terminalRun: async (file, args) => {
        opened.push({ file, args });
      },
      probeCodex: async () => codexProbe(false),
      probeAntigravity: async () => agyProbe(loggedIn),
      loginTimeoutMs: 60_000,
      now: () => new Date(NOW),
    });
    return {
      controller,
      opened,
      settings,
      terminalDir,
      setLoggedIn: (v: boolean) => {
        loggedIn = v;
      },
    };
  }
  const agyRow = (list: AiProviderStatus[]) => list.find((p) => p.provider === "antigravity");

  it("sign-in: opens `agy acp --login` in Terminal, says so, and follows the sign-in", async () => {
    vi.useFakeTimers();
    const t = setup(false);
    await t.controller.refresh();
    const result = await t.controller.startAntigravityLoginInTerminal();
    expect(result.ok).toBe(true);
    expect(agyRow(result.providers)).toMatchObject({
      state: "signing_in",
      detail: expect.stringContaining("Terminal penceresinde Google girişini"),
    });
    expect(t.opened).toHaveLength(1);
    const file = path.join(t.terminalDir, "antigravity-login.command");
    expect(t.opened[0]).toEqual({ file: "/usr/bin/open", args: ["-a", "Terminal", file] });
    const script = readFileSync(file, "utf8");
    expect(script.startsWith("#!/bin/sh\n")).toBe(true);
    expect(script).toContain(`exec ${shellQuote(t.settings.antigravityBin)} 'acp' '--login'`);
    // A second press while it runs opens nothing new.
    expect((await t.controller.startAntigravityLoginInTerminal()).ok).toBe(true);
    expect(t.opened).toHaveLength(1);
    t.setLoggedIn(true);
    await vi.advanceTimersByTimeAsync(3_100);
    await vi.waitFor(() => expect(agyRow(t.controller.list())?.state).toBe("ready"));
  });

  it("sign-out: opens `agy -i /logout` in Terminal and is done once signed out", async () => {
    vi.useFakeTimers();
    const t = setup(true);
    await t.controller.refresh();
    const result = await t.controller.startAntigravityLogoutInTerminal();
    expect(result).toMatchObject({ ok: true, message: expect.stringContaining("Enter") });
    expect(agyRow(result.providers)).toMatchObject({
      state: "ready",
      detail: expect.stringContaining("çıkışı bekleniyor"),
    });
    const script = readFileSync(path.join(t.terminalDir, "antigravity-logout.command"), "utf8");
    expect(script).toContain(`exec ${shellQuote(t.settings.antigravityBin)} '-i' '/logout'`);
    t.setLoggedIn(false);
    await vi.advanceTimersByTimeAsync(5_100);
    await vi.waitFor(() => expect(agyRow(t.controller.list())?.state).toBe("signed_out"));
  });

  it("gives up after the time limit and says so", async () => {
    vi.useFakeTimers();
    const t = setup(true);
    await t.controller.refresh();
    await t.controller.startAntigravityLogoutInTerminal();
    await vi.advanceTimersByTimeAsync(60_100);
    await vi.waitFor(() =>
      expect(agyRow(t.controller.list())?.detail).toBe(
        "Antigravity çıkışı tamamlanmadı: Süre doldu; tekrar deneyebilirsiniz.",
      ),
    );
    expect(agyRow(t.controller.list())?.state).toBe("ready");
  });

  it("a missing CLI: nothing opens, the answer says why", async () => {
    const terminalRun = vi.fn(async () => undefined);
    const controller = new ProvidersController({
      settings: loadAgentSettings({ STUDIO_ANTIGRAVITY_BIN: "/nowhere/agy" }),
      logger: silentLogger,
      terminalDir: tempDir("agy-term-"),
      terminalRun,
      probeCodex: async () => codexProbe(false),
      probeAntigravity: async () => agyProbe(false, { installed: false }),
    });
    const result = await controller.startAntigravityLoginInTerminal();
    expect(result).toMatchObject({
      ok: false,
      message: "Terminal açılamadı: `/nowhere/agy` bulunamadı",
    });
    expect(terminalRun).not.toHaveBeenCalled();
  });
});

describe("Terminal scripts", () => {
  it("single-quotes every word: no shell expansion of the path or the title", () => {
    expect(shellQuote("it's $HOME `x`")).toBe(`'it'\\''s $HOME \`x\`'`);
    const script = terminalScript({
      bin: "/Users/a b/it's/agy",
      args: ["-i", "/logout"],
      title: "Studio · $(rm -rf ~)",
    });
    expect(script).toBe(
      [
        "#!/bin/sh",
        "# Studio wrote this file: it runs one step of an AI CLI in Terminal.",
        `printf '%s\\n\\n' 'Studio · $(rm -rf ~)'`,
        `exec '/Users/a b/it'\\''s/agy' '-i' '/logout'`,
        "",
      ].join("\n"),
    );
  });

  it("finds the CLI on PATH (absolute folders only) and refuses odd file names", () => {
    const bin = fakeAgy();
    const dir = path.dirname(bin);
    expect(resolveBin("agy", `relative:${dir}`)).toBe(bin);
    expect(resolveBin(bin, "")).toBe(bin);
    expect(resolveBin("agy", "relative")).toBeNull();
    expect(resolveBin("../agy", dir)).toBeNull();
    expect(() => terminalOpener({ dir, name: "../x", title: "t", env: {} })).toThrow(
      /bad file name/,
    );
  });
});

describe("CliLoginController.cancel", () => {
  it("ends a running Terminal step and says so; a later one can start", async () => {
    const states: boolean[] = [];
    const controller = new CliLoginController({
      label: "t",
      bin: "agy",
      args: [],
      env: () => ({}),
      probe: async () => false,
      onChange: (s) => states.push(s.running),
      onDone: () => undefined,
      pollMs: 60_000,
    });
    const open = vi.fn(async () => undefined);
    expect((await controller.startInTerminal(open)).running).toBe(true);
    controller.cancel("İptal edildi.");
    expect(controller.latest()).toEqual({ running: false, url: null, outcome: "İptal edildi." });
    expect((await controller.startInTerminal(open)).running).toBe(true);
    expect(open).toHaveBeenCalledTimes(2);
    controller.stop();
    expect(states).toEqual([true, false, true]);
  });
});
