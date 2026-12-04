import path from "node:path";
import { loadAgentSettings } from "./agent.ts";
import { AgentRuntime } from "./agent-runtime.ts";
import { runStdioMcpBridgeFromEnv } from "./chat/mcp-bridge.ts";
import { loadConfig } from "./config.ts";
import { installCrashGuard } from "./crash-guard.ts";
import { IdleExit } from "./idle-exit.ts";
import { listenLocalControl } from "./local-control.ts";
import { createLogger } from "./log.ts";
import { runSelfTest, selfTestLines } from "./self-test.ts";
import { usePathWithTools } from "./tools/paths.ts";
import { ToolService } from "./tools/service.ts";
import { startWorker, WORKER_VERSION } from "./worker.ts";

if (process.argv.includes("--studio-mcp-bridge")) {
  await runStdioMcpBridgeFromEnv();
  process.exit(0);
}

const config = loadConfig();
const cloud = config.profile === "cloud";
// Studio's own tools (Ayarlar → Gelişmiş → Araçlar) first on PATH for every child: an installed
// Claude Code / ffmpeg works at once, without restarting the worker. The cloud worker has no
// tool installer: its container brings ffmpeg and Chromium.
if (!cloud) usePathWithTools();
const logger = createLogger(config.logLevel);
const fontsDir = process.env.STUDIO_FONTS_DIR?.trim() || path.join(config.stateDir, "fonts");

// `node dist/main.js --self-test [--full] [--out <dir>] [--expect-font <family>]`: the image's
// smoke test (no token needed); prints the report and exits 0 / 1.
if (process.argv.includes("--self-test")) {
  const arg = (name: string) => {
    const i = process.argv.indexOf(name);
    return i >= 0 ? process.argv[i + 1] : undefined;
  };
  const expectFamily = arg("--expect-font");
  const outDir = arg("--out");
  const report = await runSelfTest({
    stateDir: config.stateDir,
    fontsDir,
    full: process.argv.includes("--full"),
    ...(expectFamily ? { expectFamily } : {}),
    ...(outDir ? { outDir } : {}),
  });
  for (const { level, line } of selfTestLines(report)) logger[level](line);
  console.log(JSON.stringify(report, null, 2));
  process.exit(report.ok ? 0 : 1);
}

let worker: ReturnType<typeof startWorker> | undefined;
// Before anything async: an error nothing caught ends the worker through the orderly shutdown
// below (jobs handed back) with a non-zero code, so the Mac app restarts it.
installCrashGuard({
  logger,
  secrets: () => [config.token],
  shutdown: (reason, code) => shutdown(reason, code),
  hardExitMs: config.shutdownTimeoutMs + 5000,
});

if (!config.token) {
  logger.error(
    "STUDIO_WORKER_TOKEN is not set. Copy apps/worker/.env.example to apps/worker/.env and use the " +
      "same value as WORKER_TOKEN in apps/api/.dev.vars (or the deployed secret).",
  );
  process.exit(1);
}

logger.info(
  `studio worker ${WORKER_VERSION} (id: ${config.workerId}, profile: ${config.profile ?? "mac"}, preference: ${config.preference ?? 0}, concurrency: ${config.concurrency}${config.lightConcurrency > 0 ? ` + ${config.lightConcurrency} light` : ""}) → ${config.hubUrl}`,
);
// The cloud container checks itself before it connects: a broken image (no Chromium, no ffmpeg,
// no Turkish fonts) must not take a job it cannot finish (self-test.ts). STUDIO_SELF_TEST=0 skips.
if (cloud && process.env.STUDIO_SELF_TEST !== "0") {
  const report = await runSelfTest({ stateDir: config.stateDir, fontsDir, timeoutMs: 45_000 });
  for (const { level, line } of selfTestLines(report)) logger[level](line);
  if (!report.ok) process.exit(1);
}
const settings = loadAgentSettings();
let agent: AgentRuntime | undefined;
if (settings.enabled) {
  agent = new AgentRuntime({ config, settings, logger });
  // Self-test before connecting, so the first `hello` announces only what can run.
  const health = await agent.start();
  if (cloud) {
    logger.info(
      agent.aiAvailable() || agent.otherChatAvailable()
        ? "cloud worker: AI through API keys (Gemini API / OpenAI API); no Claude Code, Wecra, Apple Vision or sandbox-exec here"
        : "cloud worker: no Gemini / OpenAI API key yet (Ayarlar → Yapay zekâ); AI job types are not announced until one is stored",
    );
  } else if (health.state === "unauthenticated" || health.state === "error") {
    if (agent.geminiAvailable()) {
      logger.warn(
        `Claude unavailable (${health.state}), Gemini ready (${agent.geminiAccount().mode}): ` +
          "all AI job types (chat.turn, content.generate, brand.analyze, image.generate) are active via Gemini.",
      );
    } else {
      logger.error(
        "AI job types (chat.turn, content.generate, brand.analyze, image.generate) are NOT announced " +
          "until Claude is signed in or GEMINI_API_KEY is set; content.render and schedule.publish stay active.",
      );
    }
  }
} else {
  logger.warn("STUDIO_CLAUDE_ENABLED=0: running without the AI-backed job types");
}
// The in-app tool installs (`tool.install` / `tool.uninstall`), always announced on the Mac: a
// fresh Mac installs Claude Code with them before any AI runs. Never on the cloud worker.
const tools = cloud
  ? null
  : new ToolService({
      stateDir: config.stateDir,
      log: (line) => logger.info(`tools: ${line}`),
      afterChange: async (id) => {
        // A new / removed CLI: re-read its sign-in, so the announced job types follow.
        if (id === "claude") await agent?.refreshClaudeStatus();
        if (id === "gemini") await agent?.refreshGeminiStatus();
      },
    });
// The Mac's mirror loop to the cloud API (Aşama 5): idle until a cloud address and mirror token are
// saved on the Mac (PUT /api/publishing/mirror). Never on the cloud worker.
worker = startWorker({ config, logger, tools, mirror: !cloud, ...(agent ? { agent } : {}) });
// The Mac app's own channel (its main process opened it when it started this worker): the AI
// CLIs' sign-in and sign-out in cloud mode (local-control.ts). Nothing else can reach it; the
// cloud worker has none.
if (!cloud) listenLocalControl({ port: process, agent, logger });
// The woken-on-demand cloud container (apps/cloud-worker) sets STUDIO_IDLE_EXIT_S: with nothing to
// do for that long the worker exits in order, which stops (and stops billing) the container.
if (config.idleExitMs) {
  const running = worker;
  const idle = new IdleExit({
    idleMs: config.idleExitMs,
    busy: () => running.busy,
    onIdle: (ms) => void shutdown(`idle for ${Math.round(ms / 1000)} s`, 0),
  });
  idle.start();
  logger.info(`idle exit after ${Math.round(config.idleExitMs / 1000)} s without work`);
}

let stopping = false;
async function shutdown(reason: string, exitCode = 0) {
  if (stopping) {
    logger.warn(`${reason} again: exiting now`);
    process.exit(1);
  }
  stopping = true;
  logger.info(`${reason}: handing back running jobs, then exiting`);
  // Hard cap in case something hangs; a second signal exits immediately.
  setTimeout(() => process.exit(1), config.shutdownTimeoutMs + 5000).unref();
  try {
    await worker?.shutdown();
  } catch (error) {
    logger.error("shutdown failed", error);
  }
  // Give the close frame a moment to leave.
  setTimeout(() => process.exit(exitCode), 200).unref();
}

process.on("SIGINT", () => void shutdown("SIGINT received"));
process.on("SIGTERM", () => void shutdown("SIGTERM received"));
