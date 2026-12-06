// Runs the Studio back end on this Mac: the API
// (wrangler dev / workerd, state under ~/Library/Application Support/Studio), the LAN gateway
// and the worker, as supervised child processes. Snapshots the database and applies D1
// migrations first, restarts crashed children with backoff, keeps logs, advertises the gateway
// with Bonjour, publishes where phones can reach the Mac, and stops everything on quit.
//
// If the API port already answers /api/health with this host's instance id, the app that
// started it is still alive and it accepts this app's owner secret, it attaches instead of
// starting a second copy. Children left behind by a crashed app (including its `dns-sd` and
// `cloudflared`) are stopped and started fresh.
//
// Secrets reach children only through their environment, never their command line; anything
// shown in the app (status, log tails, notes) goes through the redactor first (G2).
//
// Cloud mode (`HostConfiguration.cloud`, shared/cloud-ipc.ts): the API lives in the cloud, so no
// local API, migrations, LAN gateway, Bonjour or tunnel are started; only the worker runs here,
// pointed at the cloud (`STUDIO_API_URL`, profile `mac`, this Mac's own `swt_` key), and the
// watchdog watches only the worker (a remote API is never "restarted").
import { appendFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathWithTools, studioToolsDir } from "@studio/contract";
import type { HostSnapshot, HostStatus, ServiceName, ServicePhase } from "../../shared/ipc.ts";
import { removeObservabilityTraces, snapshotDatabase } from "./backup.ts";
import type { Advertiser } from "./bonjour.ts";
import * as env from "./environment.ts";
import * as guards from "./guards.ts";
import { type ChildLayout, devLayout, type NodeRuntime, shellNodeRuntime } from "./layout.ts";
import { type HostLock, lockHeldMessage } from "./lock.ts";
import {
  type ProcessLauncher,
  type ProcessSpec,
  type RunningProcess,
  waitOneShot,
} from "./process.ts";
import { Redactor } from "./redact.ts";
import * as secrets from "./secrets.ts";
import { ServiceSupervisor, type SupervisorDeps } from "./supervisor.ts";
import {
  HealthWatchdog,
  type ProbeResult,
  type WatchdogPolicy,
  type WatchedService,
} from "./watchdog.ts";

export interface HostConfiguration {
  /** Run the children; false: only attach to a host that already runs. */
  hostEnabled: boolean;
  repoPath: string;
  lanEnabled: boolean;
  remoteControlEnabled: boolean;
  remoteHostname: string;
  preferredAPIPort: number;
  preferredLANPort: number;
  /**
   * Cloud mode: only the worker runs here, against this API (null / absent: local mode).
   * `worker: false`: an Admin's or a customer's Mac (no worker key): nothing runs here at all.
   */
  cloud?: { apiUrl: string; worker?: boolean } | null;
}

export interface HealthInfo {
  instance?: string;
  /** The worker as the API sees it (the health's `worker` component; only for the owner). */
  worker?: "ok" | "warn" | "fail";
}

/** Everything the host touches outside itself (real implementations in `defaultHostDeps`). */
export interface HostDeps {
  stateDir: string;
  launcher: ProcessLauncher;
  advertiser: Advertiser;
  ownPid: number;
  /** safeStorage (null: none; the worker token and vault key then stay plain files). */
  cipher: secrets.Cipher | null;
  /** This app's owner secret (the API's `local` principal). */
  ownerSecret(): string;
  health(port: number): Promise<HealthInfo | null>;
  /**
   * The watchdog's check: like `health`, but as this app's owner so the answer includes the
   * worker (default: `health`).
   */
  probeHealth?(port: number): Promise<HealthInfo | null>;
  /** Whether the API on `port` accepts this app's owner secret (before attaching to it). */
  ownerCheck(port: number): Promise<boolean>;
  isAlive(pid: number): boolean;
  stopLeftovers(layout: ChildLayout, stateDir: string): Promise<void>;
  /** G5: copy the database before migrations. */
  snapshotDatabase(stateDir: string): void;
  /** May be slow (the login shell): read in the background. */
  loginShellPath(): string | Promise<string>;
  which(tool: string, path: string): string | null;
  fileExists(path: string): boolean;
  isPortFree(port: number, address: string): Promise<boolean>;
  freePort(address: string): Promise<number | null>;
  lanAddresses(): string[];
  computerName(): string | Promise<string>;
  checkRepoAccess(
    probe: string,
    onWaiting: () => void,
    signal: AbortSignal,
  ): Promise<guards.RepoAccessOutcome>;
  readTunnelToken(): Promise<string | null>;
  publishRoutes(port: number, routes: MacRoutesInput): Promise<boolean>;
  tail(file: string, lines?: number): string;
  rotate(file: string): void;
  /** Size check of a log a running child writes (copy, then empty it in place). */
  rotateRunning?(file: string): void;
  sleep(ms: number, signal?: AbortSignal): Promise<void>;
  now(): number;
  supervisor?: SupervisorDeps;
  /**
   * Where the children come from (layout.ts). Default: the repo at `repoPath` (dev). Null: no
   * usable layout (the start fails with a clear message).
   */
  layout?(config: HostConfiguration): ChildLayout | null;
  /** Packaged: Electron's own binary as Node. Null / absent: `node` from the login PATH. */
  nodeRuntime?(layout: ChildLayout, path: string): NodeRuntime | null;
  /**
   * Extra worker environment: provider keys from the app's secure settings (worker-env.ts), the
   * Chromium folder, self-test switches. The host's own variables always win over these.
   */
  workerEnv?(
    layout: ChildLayout,
    path: string,
  ): Record<string, string> | Promise<Record<string, string>>;
  /** One host per state folder (P9): taken before anything touches the database. */
  lock?: HostLock;
  /** How long a one-shot `d1 migrations apply` may take. */
  migrationTimeoutMs?: number;
  /** How long the API may take to answer after it was started. */
  apiReadyTimeoutMs?: number;
  /** Health polling interval while attached; three misses take over. */
  attachPollMs?: number;
  /** Interval of the LAN address and Bonjour check (Wi-Fi changes, sleep, dns-sd exits). */
  networkPollMs?: number;
  /** Interval of the log size check while the children run. */
  logPollMs?: number;
  /** The health watchdog (watchdog.ts): its thresholds; `pollMs` 0 turns it off. */
  watchdog?: Partial<WatchdogPolicy>;
  /** Cloud mode: this Mac's worker key (`swt_…`, sealed by the app; null: not readable). */
  cloudWorkerToken?(): Promise<string | null>;
  /** Cloud mode: the watchdog's look at the cloud (whether it answers, this Mac's worker). */
  cloudProbe?(): Promise<ProbeResult>;
}

export interface MacRoutesInput {
  macName: string;
  macId: string | null;
  lanAddresses: string[];
  lanPort: number | null;
  bonjourName: string | null;
  tunnelUrl: string | null;
  /** The tunnel as this app sees it (`/api/health`, P9). */
  tunnel?: { state: "off" | "ok" | "warn" | "fail"; detail: string };
}

const SERVICE_LABELS: Record<ServiceName, string> = {
  api: "API",
  gateway: "Yerel ağ geçidi",
  worker: "Worker",
  tunnel: "Uzaktan erişim tüneli",
};

/** Shown when the running API does not know this app's owner secret. */
export const FOREIGN_HOST_MESSAGE =
  "Studio sunucusu başka bir uygulama tarafından (ör. eski Studio uygulaması) açılmış ve bu uygulamayı tanımıyor. O uygulamayı kapatıp burada “Yeniden başlat”a tıkla.";

/** Builds the environment and arguments of every child (pure, tested on its own). */
export function buildSpecs(input: {
  node: string;
  repo: string;
  stateDir: string;
  base: Record<string, string>;
  token: string;
  vaultKey: string;
  /** STUDIO_OWNER_SECRET for the API (G1). */
  ownerSecret: string;
  instance: string;
  apiPort: number;
  claude?: string | null;
  gemini?: string | null;
  /** Codex CLI / Antigravity CLI (`agy`) when explicitly overridden. */
  codex?: string | null;
  antigravity?: string | null;
  /** Where the children come from (default: `devLayout(repo)`). */
  layout?: ChildLayout;
  /** How Node children start (default: `node` from the login PATH). */
  runtime?: NodeRuntime;
  /** Worker variables from the app (keys, Chromium folder); the host's own win over these. */
  workerExtra?: Record<string, string>;
  /**
   * Cloud mode: the worker connects to this API (`STUDIO_API_URL`, the hub address derived from
   * it) as the Mac profile, instead of this Mac's own hub.
   */
  cloudApiUrl?: string;
}) {
  const layout = input.layout ?? devLayout(input.repo);
  const runtime = input.runtime ?? shellNodeRuntime(input.node);
  const logs = join(input.stateDir, "logs");
  const persist = ["--persist-to", join(input.stateDir, "api", "state")];
  // Secrets go through the environment: wrangler passes declared secrets
  // (wrangler.jsonc `secrets.required`) from process.env to the Worker.
  const wranglerEnv: Record<string, string> = {
    ...input.base,
    ...runtime.env,
    WORKER_TOKEN: input.token,
    TOKEN_ENCRYPTION_KEY: input.vaultKey,
    STUDIO_OWNER_SECRET: input.ownerSecret,
    STUDIO_INSTANCE_ID: input.instance,
    WRANGLER_SEND_METRICS: "false",
    // No request traces (C-01): wrangler dev's local observability (on unless this says false;
    // wrangler.jsonc `observability` does not switch it) writes every request under the persist
    // folder (state/v3/observability) and never prunes it: 1.2 GB in a week.
    X_LOCAL_OBSERVABILITY: "false",
    // No banner: it also asks npm for a newer wrangler on every start (A11).
    WRANGLER_HIDE_BANNER: "true",
    NO_COLOR: "1",
  };
  const migrate: ProcessSpec = {
    name: "migrate",
    executable: runtime.executable,
    args: [
      ...runtime.args,
      layout.wrangler,
      "d1",
      "migrations",
      "apply",
      "DB",
      "--local",
      ...persist,
      ...layout.wranglerArgs,
    ],
    env: { ...wranglerEnv, CI: "1" },
    cwd: layout.apiCwd,
    logFile: join(logs, "migrate.log"),
  };
  const api: ProcessSpec = {
    name: "api",
    executable: runtime.executable,
    args: [
      ...runtime.args,
      layout.wrangler,
      "dev",
      "--ip",
      "127.0.0.1",
      "--port",
      String(input.apiPort),
      "--inspector-port",
      "0",
      "--env-file",
      join(input.stateDir, "api", "no-dev-vars.env"),
      "--show-interactive-dev-session=false",
      ...persist,
      ...layout.wranglerArgs,
    ],
    env: wranglerEnv,
    cwd: layout.apiCwd,
    logFile: join(logs, "api.log"),
  };
  const gateway = (host: string, port: number): ProcessSpec => ({
    name: "gateway",
    executable: runtime.executable,
    args: [...runtime.args, layout.gatewayScript],
    env: {
      ...input.base,
      ...runtime.env,
      STUDIO_GATEWAY_HOST: host,
      STUDIO_GATEWAY_PORT: String(port),
      STUDIO_API_PORT: String(input.apiPort),
    },
    cwd: layout.apiCwd,
    logFile: join(logs, "gateway.log"),
  });
  const workerEnv: Record<string, string> = {
    ...input.base,
    ...(input.workerExtra ?? {}),
    ...runtime.env,
    // Cloud: the hub address is set too (derived the worker's way), so a `STUDIO_HUB_URL` in a
    // dev repo's `.env` can never point the worker back at a local hub.
    ...(input.cloudApiUrl
      ? {
          STUDIO_API_URL: input.cloudApiUrl,
          STUDIO_HUB_URL: `${input.cloudApiUrl.replace(/^http/i, "ws")}/api/hub`,
          STUDIO_WORKER_PROFILE: "mac",
        }
      : { STUDIO_HUB_URL: `ws://127.0.0.1:${input.apiPort}/api/hub` }),
    STUDIO_WORKER_TOKEN: input.token,
    STUDIO_STATE_DIR: join(input.stateDir, "worker"),
    // Studio's own tools (Ayarlar → Gelişmiş → Araçlar), installed by the worker's `tool.install`.
    STUDIO_TOOLS_DIR: studioToolsDir(input.stateDir),
    STUDIO_NODE_EXECUTABLE: runtime.executable,
    ...(layout.mode === "packaged"
      ? { STUDIO_NODE_SHIM: join(layout.root, "bin", "node-shim.cjs") }
      : {}),
    STUDIO_SHUTDOWN_TIMEOUT_S: "5",
  };
  if (layout.skillsDir) workerEnv.STUDIO_SKILLS_DIR = layout.skillsDir;
  if (input.claude) workerEnv.STUDIO_CLAUDE_BIN = input.claude;
  if (input.gemini) workerEnv.STUDIO_GEMINI_BIN = input.gemini;
  if (input.codex) workerEnv.STUDIO_CODEX_BIN = input.codex;
  if (input.antigravity) workerEnv.STUDIO_ANTIGRAVITY_BIN = input.antigravity;
  const worker: ProcessSpec = {
    name: "worker",
    executable: runtime.executable,
    // dev: Node loads the repo `.env` itself; packaged: no `.env`, keys come from the app.
    args: [...runtime.args, ...layout.workerArgs],
    env: workerEnv,
    cwd: layout.workerCwd,
    logFile: join(logs, "worker.log"),
    // Cloud mode: the app's own channel to the worker (the AI CLIs' sign-ins, worker-auth.ts);
    // the cloud API has no Mac-only routes. Local mode starts the worker as before.
    ...(input.cloudApiUrl ? { ipc: true } : {}),
  };
  return {
    migrate,
    api,
    gateway,
    worker,
    required: layout.required,
    probe: layout.probe,
  };
}

type Listener = (snapshot: HostSnapshot) => void;

/** Where the tunnel points, kept from the last start so the tunnel can restart on its own. */
interface TunnelTarget {
  port: number | null;
  path: string;
}

/**
 * How the gateway runs (the two switches of the right panel, "Aynı Wi-Fi" and "Uzaktan erişim"):
 * `lan` on 0.0.0.0 with Bonjour (the tunnel, when on, points at it too); `loopback` on 127.0.0.1
 * for the tunnel alone (traffic sent straight to workerd could pass for the Mac itself); `off`
 * with both switches off: no gateway, no Bonjour, no tunnel, so nothing outside this Mac reaches
 * the API (not even `POST /api/pairing/claim`).
 */
export type GatewayMode = "off" | "lan" | "loopback";

export function gatewayModeFor(
  config: Pick<HostConfiguration, "lanEnabled" | "remoteControlEnabled">,
): GatewayMode {
  if (config.lanEnabled) return "lan";
  return config.remoteControlEnabled ? "loopback" : "off";
}

export class LocalHost {
  private statusValue: HostStatus = { kind: "stopped" };
  apiPort: number | null = null;
  lanPort: number | null = null;
  instance: string | null = null;
  tunnelUrl: string | null = null;
  tunnelNote: string | null = null;
  private phases: Partial<Record<ServiceName, ServicePhase>> = {};
  private supervisors: Partial<Record<ServiceName, ServiceSupervisor>> = {};
  /** Bumped each time the state folder's lock is taken (a late release never drops a newer one). */
  private lockGeneration = 0;
  private startPromise: Promise<void> | undefined;
  private startAbort: AbortController | undefined;
  private attachAbort: AbortController | undefined;
  private networkTimer: ReturnType<typeof setInterval> | undefined;
  private logTimer: ReturnType<typeof setInterval> | undefined;
  private watchdogTimer: ReturnType<typeof setInterval> | undefined;
  /** Restarts a child that runs but no longer answers (only while `running`). */
  readonly watchdog: HealthWatchdog;
  /** The service whose "failed" put the host in error (cleared when it runs again). */
  private failedService: ServiceName | null = null;
  /** The tunnel's note and address while it worked, restored when a retry brings it back. */
  private tunnelBeforeFailure: { note: string | null; url: string | null } | null = null;
  private publishedRoutes: string | null = null;
  private advertisedAddresses: string | null = null;
  private tunnelTarget: TunnelTarget | null = null;
  /** Tunnel restarts and switch changes, one at a time. */
  private networkChain: Promise<void> = Promise.resolve();
  /** How the gateway runs now (see `GatewayMode`). */
  private gatewayMode: GatewayMode = "off";
  /** The gateway's process spec from the last start (the switches start it again later). */
  private gatewaySpec: ((host: string, port: number) => ProcessSpec) | null = null;
  /** The address the running tunnel serves (a new one in the settings restarts it). */
  private tunnelHost: string | null = null;
  private macName = "";
  private listeners = new Set<Listener>();
  private readonly redactor = new Redactor();
  /** Bumped each time the routes were published. */
  routesRevision = 0;

  constructor(
    private readonly deps: HostDeps,
    private readonly configuration: () => HostConfiguration,
  ) {
    this.watchdog = new HealthWatchdog(
      {
        active: () =>
          this.statusValue.kind === "running" &&
          (this.apiPort !== null || Boolean(this.configuration().cloud)),
        phase: (service) => this.phases[service],
        probe: async () => {
          if (this.configuration().cloud && this.deps.cloudProbe) return this.deps.cloudProbe();
          const port = this.apiPort;
          const info =
            port === null
              ? null
              : await (this.deps.probeHealth ?? this.deps.health)(port).catch(() => null);
          const apiOk = info !== null && info.instance === this.instance;
          const worker =
            info?.worker === undefined ? "unknown" : info.worker === "fail" ? "down" : "ok";
          return { apiOk, worker };
        },
        restart: (service, reason) => this.restartUnresponsive(service, reason),
        log: (message) => console.warn(`[host] ${message}`),
      },
      () => this.deps.now(),
      deps.watchdog,
    );
  }

  // --- state ---------------------------------------------------------------------------------

  get status(): HostStatus {
    return this.statusValue;
  }

  private set status(value: HostStatus) {
    this.statusValue = value;
    this.emit();
  }

  get isUp(): boolean {
    return this.statusValue.kind === "running" || this.statusValue.kind === "attached";
  }

  /** Children are running under this app (so quitting must stop them). */
  get ownsChildren(): boolean {
    return (
      this.startPromise !== undefined ||
      Object.values(this.supervisors).some((s) => s?.isActive === true)
    );
  }

  get logsDir(): string {
    return join(this.deps.stateDir, "logs");
  }

  logFile(name: string): string {
    return join(this.logsDir, `${name}.log`);
  }

  get lanUrls(): string[] {
    if (this.lanPort === null || this.phases.gateway?.kind !== "running") return [];
    return this.deps.lanAddresses().map((ip) => `http://${ip}:${this.lanPort}`);
  }

  /** What the renderer sees: every text masked (G2). */
  snapshot(): HostSnapshot {
    const r = (text: string) => this.redactor.redact(text);
    const status: HostStatus =
      this.statusValue.kind === "error"
        ? { kind: "error", message: r(this.statusValue.message), log: r(this.statusValue.log) }
        : this.statusValue.kind === "starting"
          ? { kind: "starting", message: r(this.statusValue.message) }
          : this.statusValue;
    const services: Partial<Record<ServiceName, ServicePhase>> = {};
    for (const [name, phase] of Object.entries(this.phases) as [ServiceName, ServicePhase][]) {
      services[name] =
        phase.kind === "failed" ? { kind: "failed", message: r(phase.message) } : phase;
    }
    return {
      status,
      apiPort: this.apiPort,
      lanPort: this.lanPort,
      instance: this.instance,
      lanUrls: this.lanUrls,
      tunnelUrl: this.tunnelUrl,
      tunnelNote: this.tunnelNote === null ? null : r(this.tunnelNote),
      services,
      ownsChildren: this.ownsChildren,
    };
  }

  onChange(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(): void {
    const snapshot = this.snapshot();
    for (const listener of this.listeners) listener(snapshot);
  }

  // --- lifecycle -----------------------------------------------------------------------------

  /** Start (or attach). Resolves when the API answers, or with an error status. */
  start(): Promise<void> {
    if (this.startPromise) return this.startPromise;
    if (this.isUp) return Promise.resolve();
    const abort = new AbortController();
    this.startAbort = abort;
    const promise = this.performStart(abort.signal)
      .catch((error: unknown) => {
        // Never stay "starting" forever: an unexpected failure is an error the owner can retry.
        if (!abort.signal.aborted) {
          this.fail(
            `Sunucu başlatılırken beklenmeyen bir hata oldu: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      })
      .finally(() => {
        if (this.startPromise === promise) {
          this.startPromise = undefined;
          this.startAbort = undefined;
        }
        this.emit();
      });
    this.startPromise = promise;
    return promise;
  }

  async restart(): Promise<void> {
    await this.stop();
    await this.start();
  }

  /**
   * Stop the children in two stages so running jobs are never marooned on the hub: `tunnel` and
   * `worker` exit first (allowing `worker` to send `job.release` to the still-running API), and
   * only then `gateway` and `api` stop. Cancels a pending start first.
   */
  async stop(options: { graceMs?: number; message?: string } = {}): Promise<void> {
    this.lockGeneration += 1;
    const pending = this.startPromise;
    if (pending) {
      this.startAbort?.abort();
      this.startPromise = undefined;
      await pending.catch(() => undefined);
    }
    this.attachAbort?.abort();
    this.attachAbort = undefined;
    if (this.networkTimer) clearInterval(this.networkTimer);
    this.networkTimer = undefined;
    if (this.logTimer) clearInterval(this.logTimer);
    this.logTimer = undefined;
    this.stopWatchdog();
    this.failedService = null;
    this.tunnelBeforeFailure = null;
    this.publishedRoutes = null;
    this.advertisedAddresses = null;
    this.tunnelTarget = null;
    this.gatewayMode = "off";
    this.gatewaySpec = null;
    this.tunnelHost = null;
    this.deps.advertiser.stop();
    const first = [this.supervisors.tunnel, this.supervisors.worker].filter(
      (s): s is ServiceSupervisor => s !== undefined,
    );
    const second = [this.supervisors.gateway, this.supervisors.api].filter(
      (s): s is ServiceSupervisor => s !== undefined,
    );
    if (options.message && first.length + second.length > 0) {
      this.status = { kind: "starting", message: options.message };
    }
    await Promise.all(first.map((s) => s.stop(options.graceMs)));
    await Promise.all(second.map((s) => s.stop(options.graceMs)));
    this.supervisors = {};
    this.phases = {};
    this.tunnelNote = null;
    this.tunnelUrl = null;
    this.releaseHostFile();
    this.deps.lock?.release();
    if (this.statusValue.kind !== "stopped") this.status = { kind: "stopped" };
  }

  /**
   * Last resort while the app dies (a repeated Ctrl-C, a quit whose graceful stop ran out of
   * time): `signal` to every child's process group now, synchronously, without the two stages
   * of `stop()`. No relaunch follows.
   */
  killChildrenNow(signal: NodeJS.Signals = "SIGKILL"): void {
    // A start in progress (a D1 migration child) is cancelled: SIGTERM to it right away.
    this.startAbort?.abort();
    this.deps.advertiser.stop();
    for (const supervisor of Object.values(this.supervisors)) supervisor?.killNow(signal);
  }

  /**
   * The worker this app runs now (null: none, or between a crash and its relaunch). Cloud mode
   * opens an IPC channel to it (`ProcessSpec.ipc`).
   */
  workerProcess(): RunningProcess | null {
    return this.supervisors.worker?.process ?? null;
  }

  /** Removes host.json when it names this app (its children are gone or never started). */
  releaseHostFile(): void {
    try {
      secrets.removeHostFile(this.deps.stateDir, this.deps.ownPid);
    } catch {
      // best effort
    }
  }

  /**
   * Runs `task` while this app's children are stopped (backup, restore), then starts the host
   * again. Refuses while attached: the other app's children keep the files open.
   */
  async withStopped<T>(message: string, task: () => Promise<T>): Promise<T> {
    if (this.statusValue.kind === "attached") {
      throw new Error(
        "Sunucu başka bir Studio uygulamasında çalışıyor. Önce o uygulamayı kapatıp tekrar dene.",
      );
    }
    await this.stop();
    this.status = { kind: "starting", message };
    try {
      return await task();
    } finally {
      this.statusValue = { kind: "stopped" };
      void this.start();
    }
  }

  private async performStart(signal: AbortSignal): Promise<void> {
    const { deps } = this;
    const config = this.configuration();
    this.status = { kind: "starting", message: "Hazırlanıyor" };
    const stateDir = deps.stateDir;
    try {
      for (const dir of [this.logsDir, join(stateDir, "api", "state"), join(stateDir, "worker")]) {
        mkdirSync(dir, { recursive: true });
      }
      const emptyEnv = join(stateDir, "api", "no-dev-vars.env");
      if (!deps.fileExists(emptyEnv)) {
        writeFileSync(
          emptyEnv,
          "# Empty on purpose: the host passes secrets through the environment.\n",
        );
      }
    } catch (error) {
      return this.fail(`Durum klasörü oluşturulamadı: ${(error as Error).message}`);
    }
    if (config.cloud) return this.performCloudStart(config, config.cloud.apiUrl, signal);
    const instance = secrets.loadOrCreateInstanceId(stateDir);
    this.instance = instance;
    this.macName = await deps.computerName();
    const layout = deps.layout ? deps.layout(config) : devLayout(env.expandTilde(config.repoPath));
    const repo = layout?.root ?? "";
    const ownerSecret = deps.ownerSecret();
    this.redactor.add(ownerSecret);

    // 1. Attach to our own running copy, but only if the app that started it is still alive.
    //    Children left behind by a force-quit run old code against an old database
    //    (migrations never ran), so they are stopped and started fresh (below, once this app
    //    holds the state folder's lock).
    const previous = secrets.readHostFile(stateDir);
    const ownerAlive = previous
      ? previous.pid !== deps.ownPid && deps.isAlive(previous.pid)
      : false;
    const candidates = new Set<number>();
    if (ownerAlive && previous) candidates.add(previous.apiPort);
    if (ownerAlive || !config.hostEnabled) candidates.add(config.preferredAPIPort);
    for (const port of candidates) {
      const health = await deps.health(port);
      if (signal.aborted) return;
      if (health?.instance === instance) {
        // The other app's API must accept our owner secret, or nothing would work through it.
        const accepted = await deps.ownerCheck(port);
        if (signal.aborted) return;
        if (!accepted) return this.fail(FOREIGN_HOST_MESSAGE);
        this.apiPort = port;
        this.lanPort = ownerAlive && previous?.lanPort ? previous.lanPort : null;
        this.status = { kind: "attached" };
        this.monitorAttached(port, instance);
        return;
      }
    }
    if (!config.hostEnabled) {
      return this.fail("Studio sunucusu çalışmıyor. Ayarlar → Mac sunucusu'ndan sunucuyu aç.");
    }
    if (!layout) {
      return this.fail(
        "Studio'nun sunucu dosyaları bulunamadı: bu kopya ne paketlenmiş uygulama ne de bir depo klasöründen çalışıyor. Ayarlar → Gelişmiş → Depo klasörü'nü seç.",
      );
    }

    // One host per state folder (P9): another app that runs the host here is attached to
    // above; one that is still starting (or does not answer) is never started over.
    if (deps.lock) {
      const outcome = deps.lock.acquire();
      if (outcome.kind === "held") return this.fail(lockHeldMessage(outcome.holder));
    }
    this.lockGeneration += 1;
    if (previous && previous.pid !== deps.ownPid && !ownerAlive) {
      await deps.stopLeftovers(layout, stateDir);
      if (signal.aborted) return;
    }

    // 2. Tools and sources.
    // Studio's own tools first (P1): Claude Code, ffmpeg, cloudflared installed from Settings or
    // the chat are found before (and without) Homebrew.
    const path = pathWithTools(
      await deps.loginShellPath(),
      studioToolsDir(stateDir),
      process.platform,
    );
    if (signal.aborted) return;
    let runtime = deps.nodeRuntime?.(layout, path) ?? null;
    if (!runtime) {
      const node = deps.which("node", path);
      if (!node) return this.fail(`node bulunamadı. PATH: ${path}`);
      runtime = shellNodeRuntime(node);
    }
    let workerExtra: Record<string, string> = {};
    try {
      workerExtra = (await deps.workerEnv?.(layout, path)) ?? {};
    } catch (error) {
      return this.fail(`Worker ayarları okunamadı: ${(error as Error).message}`);
    }
    if (signal.aborted) return;

    // 3. Secrets (sealed with safeStorage, G10).
    let hostSecrets: secrets.HostSecrets;
    try {
      hostSecrets = await secrets.loadOrCreateHostSecrets(stateDir, deps.cipher);
    } catch (error) {
      return this.fail(
        error instanceof secrets.HostSecretsError
          ? error.message
          : `Anahtar dosyaları oluşturulamadı: ${(error as Error).message}`,
      );
    }
    this.redactor.add(hostSecrets.workerToken, hostSecrets.vaultKey);

    // 4. Ports: the preferred ones when free (a hand-started `wrangler dev` may hold them).
    const apiFree =
      (await deps.isPortFree(config.preferredAPIPort, "127.0.0.1")) &&
      (await deps.isPortFree(config.preferredAPIPort, "0.0.0.0"));
    const apiPort = apiFree ? config.preferredAPIPort : await deps.freePort("127.0.0.1");
    if (apiPort === null) return this.fail("Boş port bulunamadı.");
    // Remote Control must always go through the gateway: traffic sent straight to workerd on
    // 127.0.0.1 could pass for the Mac itself. With LAN access off, run the gateway on loopback.
    // Both switches off: no gateway at all.
    const mode = gatewayModeFor(config);
    const gatewayPort = await this.gatewayPortFor(mode, apiPort);
    const lan = mode === "lan" ? gatewayPort : null;
    if (signal.aborted) return;

    for (const [name, value] of Object.entries(workerExtra)) {
      if (value && /(KEY|TOKEN|SECRET|PASSWORD)/.test(name)) this.redactor.add(value);
    }
    const specs = buildSpecs({
      node: runtime.executable,
      repo,
      stateDir,
      base: env.baseEnvironment(path),
      token: hostSecrets.workerToken,
      vaultKey: hostSecrets.vaultKey,
      ownerSecret,
      instance,
      apiPort,
      layout,
      runtime,
      workerExtra,
    });
    for (const required of specs.required) {
      if (!deps.fileExists(required)) return this.fail(layout.missingMessage(required));
    }
    try {
      layout.prepare(stateDir);
    } catch (error) {
      return this.fail(`Sunucu ayarları yazılamadı: ${(error as Error).message}`);
    }

    // Privacy protection: read one repo file first and say what to do while macOS asks.
    const access = await deps.checkRepoAccess(
      specs.probe,
      () => {
        if (!signal.aborted)
          this.status = { kind: "starting", message: guards.waitingMessage(repo) };
      },
      signal,
    );
    if (access.kind === "cancelled" || signal.aborted) return;
    if (access.kind !== "readable") {
      return this.fail(guards.accessFailureMessage(access, repo, specs.probe));
    }

    this.apiPort = apiPort;
    this.lanPort = lan;
    secrets.writeHostFile(stateDir, { apiPort, lanPort: lan, pid: deps.ownPid });

    // 5. Old request traces out (C-01; never blocks the start), a copy of the database, then the
    //    migrations (one shot).
    removeObservabilityTraces(stateDir);
    this.status = { kind: "starting", message: "Veritabanı yedekleniyor" };
    try {
      deps.snapshotDatabase(stateDir);
    } catch (error) {
      return this.fail(
        `Veritabanının yedeği alınamadı, güncelleme yapılmadı: ${(error as Error).message}. Diskte yer açıp yeniden başlat.`,
      );
    }
    this.status = { kind: "starting", message: "Veritabanı güncelleniyor" };
    for (const name of ["migrate", "api", "gateway", "worker"]) deps.rotate(this.logFile(name));
    let migration: RunningProcess;
    try {
      migration = deps.launcher.launch(specs.migrate);
    } catch (error) {
      return this.fail((error as Error).message, "migrate");
    }
    const timeoutMs = deps.migrationTimeoutMs ?? 120_000;
    const outcome = await waitOneShot(migration, timeoutMs, { signal });
    if (outcome.kind === "cancelled" || signal.aborted) return;
    if (outcome.kind === "timedOut") {
      return this.fail(
        guards.migrationTimeoutMessage(Math.round(timeoutMs / 1000), repo),
        "migrate",
      );
    }
    if (outcome.code !== 0) {
      return this.fail(
        `Veritabanı güncellemesi başarısız (çıkış kodu ${outcome.code}).`,
        "migrate",
      );
    }

    // 6. API, then wait for it to answer.
    this.status = { kind: "starting", message: "API başlatılıyor" };
    this.supervise("api", specs.api);
    const readyTimeout = deps.apiReadyTimeoutMs ?? 120_000;
    const deadline = deps.now() + readyTimeout;
    let ready = false;
    while (deps.now() < deadline) {
      const phase = this.phases.api;
      if (phase?.kind === "failed") return this.fail(phase.message, "api");
      if ((await deps.health(apiPort))?.instance === instance) {
        ready = true;
        break;
      }
      await deps.sleep(500, signal);
      if (signal.aborted || this.statusValue.kind === "stopped") return;
    }
    if (!ready)
      return this.fail(`API ${Math.round(readyTimeout / 1000)} sn içinde yanıt vermedi.`, "api");

    // 7. LAN gateway + Bonjour ("Aynı Wi-Fi"), or the tunnel's loopback gateway, or nothing.
    this.gatewaySpec = specs.gateway;
    this.startGateway(mode, gatewayPort);

    // 8. Worker.
    this.supervise("worker", specs.worker);

    // 9. Remote Control Cloudflare Tunnel. Its trouble never stops the rest (it only sets a note).
    this.tunnelTarget = { port: gatewayPort, path };
    this.tunnelNote = null;
    if (config.remoteControlEnabled) await this.startTunnel(config);

    this.status = { kind: "running" };
    this.startNetworkMonitor();
    this.startLogMonitor();
    this.startWatchdog();
  }

  /**
   * Cloud mode: only the worker, against the cloud API with this Mac's own worker key. No local
   * API, database, gateway, Bonjour, tunnel or host file; the state folder's lock is still taken
   * (one app per state folder runs a worker).
   */
  private async performCloudStart(
    config: HostConfiguration,
    apiUrl: string,
    signal: AbortSignal,
  ): Promise<void> {
    const { deps } = this;
    const stateDir = deps.stateDir;
    this.instance = null;
    this.apiPort = null;
    this.lanPort = null;
    this.macName = await deps.computerName();
    // An Admin's or a customer's account: the app only shows the cloud; no worker, no lock.
    if (config.cloud?.worker === false) {
      this.status = { kind: "running" };
      return;
    }
    const layout = deps.layout ? deps.layout(config) : devLayout(env.expandTilde(config.repoPath));
    if (!layout) {
      return this.fail(
        "Studio'nun worker dosyaları bulunamadı: bu kopya ne paketlenmiş uygulama ne de bir depo klasöründen çalışıyor. Ayarlar → Gelişmiş → Depo klasörü'nü seç.",
      );
    }
    const repo = layout.root;
    if (deps.lock) {
      const outcome = deps.lock.acquire();
      if (outcome.kind === "held") return this.fail(lockHeldMessage(outcome.holder));
    }
    this.lockGeneration += 1;
    const previous = secrets.readHostFile(stateDir);
    if (previous && previous.pid !== deps.ownPid && !deps.isAlive(previous.pid)) {
      // Children a crashed local-mode app left behind.
      await deps.stopLeftovers(layout, stateDir);
      if (signal.aborted) return;
    }
    const path = pathWithTools(
      await deps.loginShellPath(),
      studioToolsDir(stateDir),
      process.platform,
    );
    if (signal.aborted) return;
    let runtime = deps.nodeRuntime?.(layout, path) ?? null;
    if (!runtime) {
      const node = deps.which("node", path);
      if (!node) return this.fail(`node bulunamadı. PATH: ${path}`);
      runtime = shellNodeRuntime(node);
    }
    let workerExtra: Record<string, string> = {};
    try {
      workerExtra = (await deps.workerEnv?.(layout, path)) ?? {};
    } catch (error) {
      return this.fail(`Worker ayarları okunamadı: ${(error as Error).message}`);
    }
    if (signal.aborted) return;
    let token: string | null = null;
    try {
      token = (await deps.cloudWorkerToken?.()) ?? null;
    } catch {
      token = null;
    }
    if (signal.aborted) return;
    if (!token) {
      return this.fail(
        "Bu Mac'in bulut worker anahtarı okunamadı. Ayarlar → Gelişmiş → Bulut'tan çıkış yapıp yeniden giriş yap.",
      );
    }
    this.redactor.add(token);
    for (const [name, value] of Object.entries(workerExtra)) {
      if (value && /(KEY|TOKEN|SECRET|PASSWORD)/.test(name)) this.redactor.add(value);
    }
    const specs = buildSpecs({
      node: runtime.executable,
      repo,
      stateDir,
      base: env.baseEnvironment(path),
      token,
      vaultKey: "",
      ownerSecret: "",
      instance: "",
      apiPort: 0,
      layout,
      runtime,
      workerExtra,
      cloudApiUrl: apiUrl,
    });
    for (const required of specs.required) {
      if (!deps.fileExists(required)) return this.fail(layout.missingMessage(required));
    }
    const access = await deps.checkRepoAccess(
      specs.probe,
      () => {
        if (!signal.aborted)
          this.status = { kind: "starting", message: guards.waitingMessage(repo) };
      },
      signal,
    );
    if (access.kind === "cancelled" || signal.aborted) return;
    if (access.kind !== "readable") {
      return this.fail(guards.accessFailureMessage(access, repo, specs.probe));
    }
    deps.rotate(this.logFile("worker"));
    this.status = { kind: "starting", message: "Worker başlatılıyor" };
    this.supervise("worker", specs.worker);
    this.status = { kind: "running" };
    this.startLogMonitor();
    this.startWatchdog();
  }

  /** The health watchdog's timer (stopped with the host, so backup / restore pause it too). */
  private startWatchdog(): void {
    this.stopWatchdog();
    const pollMs = this.watchdog.policy.pollMs;
    if (pollMs <= 0) return;
    this.watchdogTimer = setInterval(() => void this.watchdog.check(), pollMs);
    this.watchdogTimer.unref?.();
  }

  private stopWatchdog(): void {
    if (this.watchdogTimer) clearInterval(this.watchdogTimer);
    this.watchdogTimer = undefined;
    this.watchdog.reset();
  }

  /** The watchdog's restart: noted in the child's own log, then a fresh process. */
  private async restartUnresponsive(service: WatchedService, reason: string): Promise<void> {
    try {
      appendFileSync(
        this.logFile(service),
        `=== ${new Date(this.deps.now()).toISOString()} bekçi: ${reason}; yeniden başlatılıyor\n`,
      );
    } catch {
      // log folder gone: the console line is enough
    }
    await this.supervisors[service]?.restart();
  }

  /** Long runs: the children's logs are kept under their size limit while they write them. */
  private startLogMonitor(): void {
    const rotate = this.deps.rotateRunning;
    if (!rotate) return;
    if (this.logTimer) clearInterval(this.logTimer);
    this.logTimer = setInterval(() => {
      for (const name of ["api", "gateway", "worker", "tunnel"]) rotate(this.logFile(name));
    }, this.deps.logPollMs ?? 60_000);
    this.logTimer.unref?.();
  }

  private async startTunnel(config: HostConfiguration): Promise<void> {
    const gen = this.lockGeneration;
    const target = this.tunnelTarget;
    if (!target) return;
    if (target.port === null) {
      this.tunnelNote =
        "Tünel için geçit yok: uzaktan erişimi açtıktan sonra sunucuyu yeniden başlat.";
      return;
    }
    this.deps.rotate(this.logFile("tunnel"));
    const localTargetURL = `http://127.0.0.1:${target.port}`;
    const cloudflared = this.deps.which("cloudflared", target.path);
    if (!cloudflared) {
      this.tunnelNote =
        "cloudflared gerekli · Ayarlar → Gelişmiş → Araçlar'dan Kur, sonra sunucuyu yeniden başlat.";
      return;
    }
    const host = guards.normalizedHostname(config.remoteHostname);
    if (!host) {
      this.tunnelNote =
        "Tünel adresi girilmedi: Ayarlar → Gelişmiş'te tünelin adresini (ör. studio.ornek.com) yazıp Kaydet'e tıkla.";
      return;
    }
    let token: string | null;
    try {
      token = await this.deps.readTunnelToken();
    } catch {
      token = null;
    }
    if (gen !== this.lockGeneration || !this.tunnelTarget) return;
    if (this.supervisors.tunnel) {
      const existing = this.supervisors.tunnel;
      delete this.supervisors.tunnel;
      delete this.phases.tunnel;
      await existing.stop();
      if (gen !== this.lockGeneration || !this.tunnelTarget) return;
    }
    this.redactor.add(token);
    const base = env.baseEnvironment(target.path);
    const spec = (args: string[], extra: Record<string, string> = {}): ProcessSpec => ({
      name: "tunnel",
      executable: cloudflared,
      args,
      env: { ...base, ...extra },
      cwd: this.deps.stateDir,
      logFile: this.logFile("tunnel"),
    });
    this.tunnelHost = host;
    if (token) {
      this.supervise(
        "tunnel",
        spec(guards.tunnelArguments(token, host, localTargetURL), guards.tunnelEnvironment(token)),
      );
      this.tunnelNote = `Aktif hedef: https://${host} → ${localTargetURL}`;
      this.tunnelUrl = `https://${host}`;
    } else if (this.deps.fileExists(join(process.env.HOME ?? "", ".cloudflared", "cert.pem"))) {
      this.supervise("tunnel", spec(guards.tunnelArguments(null, host, localTargetURL)));
      this.tunnelNote = `Adlandırılmış tünel çalışıyor: https://${host} → ${localTargetURL}`;
      this.tunnelUrl = `https://${host}`;
    } else {
      this.tunnelNote =
        "CLOUDFLARE_TUNNEL_TOKEN girilmedi. Cloudflare Zero Trust panelinden tünel anahtarını yapıştırıp Kaydet'e tıkla.";
    }
  }

  /**
   * Restarts only the tunnel (a new token or address); the API, gateway and worker keep
   * running. Does nothing unless this app runs the host.
   */
  restartTunnel(): Promise<void> {
    // One at a time: saving the address and the token together asks twice.
    return this.enqueueNetwork(() => this.replaceTunnel());
  }

  /**
   * The right panel's switches ("Aynı Wi-Fi", "Uzaktan erişim") or the tunnel address changed:
   * starts or stops only the gateway, Bonjour and the tunnel to match the settings. The API and
   * the worker keep running (running jobs are not touched). Does nothing unless this app runs
   * the host (a start reads the settings itself).
   */
  applyNetwork(): Promise<void> {
    return this.enqueueNetwork(() => this.reconcileNetwork());
  }

  private enqueueNetwork(task: () => Promise<void>): Promise<void> {
    const next = this.networkChain.then(task);
    this.networkChain = next.catch(() => undefined);
    return next;
  }

  /** A port for the gateway in `mode` (the preferred LAN port when free), null for `off`. */
  private async gatewayPortFor(mode: GatewayMode, apiPort: number): Promise<number | null> {
    const config = this.configuration();
    if (mode === "lan") {
      return config.preferredLANPort !== apiPort &&
        (await this.deps.isPortFree(config.preferredLANPort, "0.0.0.0"))
        ? config.preferredLANPort
        : await this.deps.freePort("0.0.0.0");
    }
    if (mode === "loopback") return this.deps.freePort("127.0.0.1");
    return null;
  }

  /** Runs the gateway for `mode` on `port` (and Bonjour for `lan`); records the mode. */
  private startGateway(mode: GatewayMode, port: number | null): void {
    this.lanPort = null;
    this.gatewayMode = "off";
    if (mode === "off" || port === null || !this.gatewaySpec) return;
    if (mode === "lan") {
      this.lanPort = port;
      this.supervise("gateway", this.gatewaySpec("0.0.0.0", port));
      this.advertise();
    } else {
      this.supervise("gateway", this.gatewaySpec("127.0.0.1", port));
    }
    this.gatewayMode = mode;
  }

  /** Stops one child and forgets it (its late phase reports are dropped). */
  private async stopService(service: ServiceName): Promise<void> {
    const supervisor = this.supervisors[service];
    delete this.supervisors[service];
    delete this.phases[service];
    await supervisor?.stop();
    if (!this.supervisors[service]) delete this.phases[service];
  }

  private forgetTunnel(): void {
    this.tunnelHost = null;
    this.tunnelUrl = null;
    this.tunnelNote = null;
    this.tunnelBeforeFailure = null;
  }

  private async reconcileNetwork(): Promise<void> {
    if (this.statusValue.kind !== "running" || !this.tunnelTarget || this.apiPort === null) return;
    const apiPort = this.apiPort;
    const gen = this.lockGeneration;
    const stale = () =>
      gen !== this.lockGeneration || this.statusValue.kind !== "running" || !this.tunnelTarget;
    const config = this.configuration();
    const mode = gatewayModeFor(config);
    const gatewayChanged = mode !== this.gatewayMode;
    if (gatewayChanged) {
      // The tunnel points at the gateway: it goes first, then Bonjour and the gateway.
      await this.stopService("tunnel");
      if (stale()) return;
      this.forgetTunnel();
      this.deps.advertiser.stop();
      this.advertisedAddresses = null;
      await this.stopService("gateway");
      if (stale()) return;
      this.lanPort = null;
      this.gatewayMode = "off";
      const port = await this.gatewayPortFor(mode, apiPort);
      if (stale() || !this.tunnelTarget) return;
      this.startGateway(mode, port);
      this.tunnelTarget.port = this.gatewayMode === "off" ? null : port;
      try {
        secrets.writeHostFile(this.deps.stateDir, {
          apiPort,
          lanPort: this.lanPort,
          pid: this.deps.ownPid,
        });
      } catch {
        // host.json only helps another app attach; the switches work without it
      }
    }
    if (config.remoteControlEnabled) {
      const host = guards.normalizedHostname(config.remoteHostname);
      if (gatewayChanged || !this.supervisors.tunnel || host !== this.tunnelHost) {
        this.forgetTunnel();
        await this.startTunnel(config);
        if (stale()) return;
      }
    } else if (this.supervisors.tunnel || this.tunnelNote !== null || this.tunnelUrl !== null) {
      await this.stopService("tunnel");
      if (stale()) return;
      this.forgetTunnel();
    }
    this.emit();
    await this.publishRoutes();
  }

  private async replaceTunnel(): Promise<void> {
    if (this.statusValue.kind !== "running" || !this.tunnelTarget) return;
    const gen = this.lockGeneration;
    const supervisor = this.supervisors.tunnel;
    delete this.supervisors.tunnel;
    delete this.phases.tunnel;
    await supervisor?.stop();
    if (gen !== this.lockGeneration || this.statusValue.kind !== "running" || !this.tunnelTarget) {
      return;
    }
    const concurrent = this.supervisors.tunnel as ServiceSupervisor | undefined;
    if (concurrent) {
      delete this.supervisors.tunnel;
      delete this.phases.tunnel;
      await concurrent.stop();
      if (
        gen !== this.lockGeneration ||
        this.statusValue.kind !== "running" ||
        !this.tunnelTarget
      ) {
        return;
      }
    }
    this.tunnelUrl = null;
    this.tunnelNote = null;
    const config = this.configuration();
    if (config.remoteControlEnabled) await this.startTunnel(config);
    if (gen !== this.lockGeneration || this.statusValue.kind !== "running") return;
    this.emit();
    await this.publishRoutes();
  }

  // --- routes for phones -----------------------------------------------------------------------

  /** Where phones can reach this Mac right now (null unless this app runs the server). */
  routes(): MacRoutesInput | null {
    if (this.statusValue.kind !== "running") return null;
    const lan = this.lanPort === null ? [] : this.deps.lanAddresses().slice(0, 8);
    const name = this.macName || "Mac";
    return {
      macName: name.slice(0, 120),
      macId: this.instance,
      lanAddresses: lan,
      lanPort: this.lanPort,
      bonjourName: this.deps.advertiser.isAdvertising ? name.slice(0, 63) : null,
      tunnelUrl: this.tunnelUrl,
      tunnel: this.tunnelState(),
    };
  }

  /** Remote Control's state for `/api/health` (masked like everything else shown). */
  tunnelState(): { state: "off" | "ok" | "warn" | "fail"; detail: string } {
    const note = this.tunnelNote ? this.redactor.redact(this.tunnelNote).slice(0, 500) : "";
    if (!this.configuration().remoteControlEnabled) return { state: "off", detail: "Kapalı." };
    const phase = this.phases.tunnel;
    if (phase?.kind === "failed") return { state: "fail", detail: note || phase.message };
    if (this.tunnelUrl && phase?.kind === "running") {
      return { state: "ok", detail: `Açık: ${this.tunnelUrl}` };
    }
    return { state: "warn", detail: note || "Tünel başlatılıyor." };
  }

  /** Tell the API where phones can reach this Mac (`PUT /api/pairing/routes`). */
  async publishRoutes(): Promise<void> {
    const routes = this.routes();
    if (!routes || this.apiPort === null) return;
    if (await this.deps.publishRoutes(this.apiPort, routes)) {
      this.publishedRoutes = JSON.stringify(routes);
      this.routesRevision += 1;
    }
  }

  private advertise(): void {
    if (this.lanPort === null) return;
    const addresses = this.deps.lanAddresses();
    this.advertisedAddresses = JSON.stringify(addresses);
    this.deps.advertiser.start({
      name: this.macName,
      port: this.lanPort,
      macId: this.instance,
      addresses,
    });
  }

  /** Wi-Fi changes, sleep and a dead `dns-sd`: advertise again and publish the routes. */
  private startNetworkMonitor(): void {
    if (this.networkTimer) clearInterval(this.networkTimer);
    this.networkTimer = setInterval(
      () => void this.networkChanged(),
      this.deps.networkPollMs ?? 10_000,
    );
    this.networkTimer.unref?.();
    void this.publishRoutes();
  }

  async networkChanged(): Promise<void> {
    if (this.statusValue.kind !== "running") return;
    // `dns-sd` exits when mDNSResponder restarts (sleep, network changes): register again.
    if (
      this.lanPort !== null &&
      (JSON.stringify(this.deps.lanAddresses()) !== this.advertisedAddresses ||
        !this.deps.advertiser.isAdvertising)
    ) {
      this.advertise();
    }
    const routes = this.routes();
    if (routes && JSON.stringify(routes) !== this.publishedRoutes) await this.publishRoutes();
  }

  // --- helpers ---------------------------------------------------------------------------------

  private supervise(service: ServiceName, spec: ProcessSpec): void {
    const supervisor = new ServiceSupervisor(
      SERVICE_LABELS[service],
      () => spec,
      this.deps.launcher,
      this.deps.supervisor,
    );
    supervisor.onChange = (phase) => {
      // A supervisor that was replaced (tunnel restart) must not report into the new one's place.
      const current = this.supervisors[service];
      if (current && current !== supervisor) return;
      this.update(service, phase);
    };
    this.supervisors[service] = supervisor;
    supervisor.start();
    this.phases[service] = supervisor.phase;
    this.emit();
  }

  private update(service: ServiceName, phase: ServicePhase): void {
    this.phases[service] = phase;
    if (phase.kind === "failed" && service === "tunnel") {
      // Remote access is optional: the rest of the host keeps running.
      this.tunnelBeforeFailure ??= { note: this.tunnelNote, url: this.tunnelUrl };
      this.tunnelUrl = null;
      this.tunnelNote = `Uzaktan erişim tüneli durdu: ${phase.message} Ayrıntı: tunnel.log. Birkaç dakika sonra kendiliğinden yeniden denenir; anahtarı yeniden kaydedince hemen denenir.`;
      this.emit();
      void this.publishRoutes();
      return;
    }
    if (phase.kind === "running" && service === "tunnel" && this.tunnelBeforeFailure) {
      // An automatic retry brought it back.
      this.tunnelNote = this.tunnelBeforeFailure.note;
      this.tunnelUrl = this.tunnelBeforeFailure.url;
      this.tunnelBeforeFailure = null;
      this.emit();
      void this.publishRoutes();
      return;
    }
    if (
      phase.kind === "running" &&
      this.failedService === service &&
      this.statusValue.kind === "error"
    ) {
      // The supervisor's automatic retry out of "failed" worked: the host runs again.
      this.failedService = null;
      this.status = { kind: "running" };
      return;
    }
    if (phase.kind === "failed" && this.statusValue.kind === "running") {
      this.failedService = service;
      this.status = {
        kind: "error",
        message: phase.message,
        log: this.deps.tail(this.logFile(service)),
      };
      return;
    }
    this.emit();
  }

  private fail(message: string, log?: string): void {
    this.status = { kind: "error", message, log: log ? this.deps.tail(this.logFile(log)) : "" };
    const owned = Object.values(this.supervisors);
    this.supervisors = {};
    const generation = this.lockGeneration;
    void Promise.all(owned.map((s) => s?.stop())).then(() => {
      // Released once the children are gone, unless a new start took the lock meanwhile.
      if (generation === this.lockGeneration) this.deps.lock?.release();
    });
  }

  /** While attached, take over if the other instance goes away (three missed checks). */
  private monitorAttached(port: number, instance: string): void {
    this.attachAbort?.abort();
    const abort = new AbortController();
    this.attachAbort = abort;
    const poll = this.deps.attachPollMs ?? 10_000;
    void (async () => {
      let misses = 0;
      while (!abort.signal.aborted) {
        await this.deps.sleep(poll, abort.signal);
        if (abort.signal.aborted) return;
        if ((await this.deps.health(port))?.instance === instance) {
          misses = 0;
          continue;
        }
        misses += 1;
        if (misses >= 3) {
          this.attachAbort = undefined;
          this.apiPort = null;
          this.status = { kind: "stopped" };
          await this.start();
          return;
        }
      }
    })();
  }

  /** Log tail for one service (shown on errors), masked. */
  lastLines(service: string, lines = 12): string {
    return this.redactor.redact(this.deps.tail(this.logFile(service), lines));
  }
}

// --- real dependencies ------------------------------------------------------------------------

/** The header that makes the API treat a request as this app's own (G1). */
export const OWNER_HEADER = "X-Studio-Owner";

export async function fetchHealth(
  port: number,
  options: { ownerSecret?: string; timeoutMs?: number } = {},
): Promise<HealthInfo | null> {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/health`, {
      signal: AbortSignal.timeout(options.timeoutMs ?? 2_000),
      headers: {
        accept: "application/json",
        ...(options.ownerSecret ? { [OWNER_HEADER]: options.ownerSecret } : {}),
      },
    });
    if (!res.ok) return null;
    return parseHealth(await res.json());
  } catch {
    return null;
  }
}

/** The parts of a `/api/health` body the host uses. */
export function parseHealth(raw: unknown): HealthInfo {
  const body = (raw ?? {}) as { instance?: unknown; components?: unknown };
  const info: HealthInfo = {};
  if (typeof body.instance === "string") info.instance = body.instance;
  if (Array.isArray(body.components)) {
    const worker = (body.components as { id?: unknown; state?: unknown }[]).find(
      (c) => c?.id === "worker",
    );
    if (worker?.state === "ok" || worker?.state === "warn" || worker?.state === "fail") {
      info.worker = worker.state;
    }
  }
  return info;
}

/** True when the API on `port` treats `ownerSecret` as this Mac (a Mac-only route answers). */
export async function checkOwner(port: number, ownerSecret: string): Promise<boolean> {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/devices`, {
      signal: AbortSignal.timeout(3_000),
      headers: { accept: "application/json", [OWNER_HEADER]: ownerSecret },
    });
    await res.body?.cancel();
    return res.ok;
  } catch {
    return false;
  }
}

export async function putRoutes(
  port: number,
  routes: MacRoutesInput,
  ownerSecret: string,
): Promise<boolean> {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/pairing/routes`, {
      method: "PUT",
      headers: {
        "content-type": "application/json",
        accept: "application/json",
        [OWNER_HEADER]: ownerSecret,
      },
      body: JSON.stringify(routes),
      signal: AbortSignal.timeout(5_000),
    });
    return res.ok;
  } catch {
    return false;
  }
}

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
  });
}

export function defaultHostDeps(input: {
  stateDir: string;
  launcher: ProcessLauncher;
  advertiser: Advertiser;
  cipher: secrets.Cipher | null;
  ownerSecret: () => string;
}): HostDeps {
  return {
    ...input,
    ownPid: process.pid,
    health: (port) => fetchHealth(port),
    // A busy API gets more time here; the owner header adds the worker's state.
    probeHealth: (port) =>
      fetchHealth(port, { ownerSecret: input.ownerSecret(), timeoutMs: 5_000 }),
    ownerCheck: (port) => checkOwner(port, input.ownerSecret()),
    isAlive: guards.isAlive,
    stopLeftovers: guards.stopLeftovers,
    snapshotDatabase: (stateDir) => void snapshotDatabase(stateDir),
    loginShellPath: env.loginShellPath,
    which: env.which,
    fileExists: existsSync,
    isPortFree: env.isPortFree,
    freePort: env.freePort,
    lanAddresses: () => env.lanAddresses(),
    computerName: env.computerName,
    checkRepoAccess: (probe, onWaiting, signal) =>
      guards.checkRepoAccess(() => guards.openForReading(probe), {
        noticeAfterMs: 2_000,
        limitMs: 30 * 60_000,
        onWaiting,
        signal,
      }),
    // The app passes its own secret store (app.ts); nothing else holds a token.
    readTunnelToken: async () => null,
    publishRoutes: (port, routes) => putRoutes(port, routes, input.ownerSecret()),
    tail: env.tail,
    rotate: (file) => env.rotate(file),
    rotateRunning: (file) => void env.rotateInPlace(file),
    sleep,
    now: Date.now,
  };
}
