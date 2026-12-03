/**
 * The Wecra engine's design loop in the worker (no paid call: the "model" here is a script that
 * speaks MCP to the run's server the way Claude Code would). The canvas runner is faked: a
 * `canvas.session` job opens the session and names a loopback endpoint (a little HTTP server
 * here that checks the session token), or none — then every action goes through the hub.
 *
 * What is checked: Wecra's tool definitions and instructions reach the model only from the
 * runner at run time; each tool call goes to the session as it is, a screenshot comes back as a
 * picture; `finish_design` is not taken on the model's word — the review's blocking problems
 * (and the craft seam's judge) send it back to fix, then it is accepted; the budget refuses calls
 * past it; the canvas is stored once (the session's commit) as the generated version, with the
 * caption and hashtags on the post and the "AI görsel" area queued by its Wecra layer id.
 */
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Content, Job, JobCreate } from "@studio/contract";
import { type CanvasFacts, type CanvasNode, canvasSlideHtml } from "@studio/design-kit/canvas";
import { DEVICE_FRAMES } from "@studio/design-kit/device-frames";
import { deviceFrameLibrary } from "@studio/design-kit/render";
import sharp from "sharp";
import { afterEach, describe, expect, it } from "vitest";
import { canvasFacts, textOf } from "../../../packages/design-kit/test/canvas-fixture.ts";
import { loadAgentSettings } from "../src/agent.ts";
import { ClaudeGate } from "../src/claude/gate.ts";
import type { ClaudeCallOptions, ClaudeCallResult, ClaudeRunner } from "../src/claude/runner.ts";
import { JUDGE_CRITERIA } from "../src/generate/craft/judge.ts";
import { registerWecraCraft } from "../src/generate/craft/wecra.ts";
import { type ContentGenerateDeps, createContentGenerateHandler } from "../src/generate/handler.ts";
import type { SlideRenderer } from "../src/generate/pipeline.ts";
import { pictureAreaProblems, wecraLoopLimits } from "../src/generate/wecra/agent.ts";
import { setWecraCraft } from "../src/generate/wecra/craft-seam.ts";
import { silentLogger } from "../src/log.ts";
import { type JobContext, RetryableError } from "../src/registry.ts";
import { createFakeApi, fakeBrand, NOW } from "./fake-api.ts";

const usage = {
  inputTokens: 5,
  outputTokens: 50,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  costUsd: 0,
  durationMs: 1,
  durationApiMs: 1,
  wallMs: 1,
};

const RUNNER_INSTRUCTIONS = "RUNNER-PROVIDED WECRA INSTRUCTIONS (test stand-in)";

const TOOLS = [
  {
    name: "create_nodes",
    title: "Create layers",
    description: "stand-in",
    inputSchema: {
      type: "object",
      properties: { parentId: { type: "string" }, nodes: { type: "array" } },
    },
  },
  { name: "get_screenshot", description: "stand-in", inputSchema: { type: "object" } },
  { name: "get_metadata", description: "stand-in", inputSchema: { type: "object" } },
  { name: "check_design", description: "stand-in", inputSchema: { type: "object" } },
];

/** Studio's device frame tool as the runner lists it (the canvas half is in the desktop app). */
const DEVICE_TOOL = {
  name: "place_device_frame",
  description: "stand-in",
  inputSchema: { type: "object" },
};

function draft(overrides: Partial<Content> = {}): Content {
  return {
    id: "content_1",
    brandId: "brand_1",
    type: "post",
    title: "Kış bakımı",
    brief: "Kış öncesi toprak bakımı",
    status: "draft",
    targetPlatforms: ["instagram"],
    caption: "",
    currentVersion: null,
    approval: null,
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

/** The committed slide: a headline and an empty "AI görsel" area. */
function committedFacts(): CanvasFacts {
  return canvasFacts((nodes) => [
    ...nodes.filter((x) => x.id !== "7:4"),
    {
      ...(nodes.find((x) => x.id === "7:4") as CanvasNode),
      id: "9:1",
      name: "AI görsel",
      mark: null,
      fills: [{ type: "solid", color: "#E0D9C8", opacity: 1 }],
      bounds: { x: 80, y: 420, w: 920, h: 690 },
    },
    {
      ...(nodes.find((x) => x.id === "7:2") as CanvasNode),
      id: "9:2",
      name: "Başlık",
      mark: null,
      text: textOf({ characters: "Hasat zamanı" }),
    },
  ]);
}

async function png(): Promise<Uint8Array> {
  return new Uint8Array(
    await sharp({ create: { width: 108, height: 135, channels: 3, background: "#ffffff" } })
      .png()
      .toBuffer(),
  );
}

const servers: Server[] = [];
afterEach(async () => {
  setWecraCraft(null);
  for (const s of servers.splice(0)) await new Promise((r) => s.close(() => r(null)));
});

const LOST =
  "Tuval oturumu bulunamadı (bitti ya da Mac uygulaması yeniden başladı); tasarım yeniden başlatılmalı.";

async function setup(
  options: {
    direct?: boolean;
    content?: Content;
    /** The page loses its sessions after this many tool calls (each time; `always`: every one). */
    loseAfterCalls?: number;
    loseAlways?: boolean;
    /** The first opens find the canvas full. */
    busyOpens?: number;
    /** The runner offers Studio's place_device_frame (device frames, plan Faz C). */
    devices?: boolean;
  } = {},
) {
  const { api, state } = createFakeApi({ brands: [fakeBrand()] });
  const content = options.content ?? draft();
  state.contents.set(content.id, content);
  state.assets.set("asset_render", { bytes: await png(), contentType: "image/png" });
  const shot = Buffer.from(await png()).toString("base64");
  const client = api.client as unknown as Record<string, unknown>;
  client.workers = {
    presence: async () => ({
      online: true,
      lastSeenAt: NOW,
      workers: [
        {
          workerId: "canvas",
          capabilities: ["canvas.read", "canvas.apply", "canvas.create", "canvas.session"],
          concurrency: 1,
          connectedAt: NOW,
          lastSeenAt: NOW,
          draining: false,
        },
      ],
      currentJobs: [],
      queueLength: 0,
    }),
  };
  const hubActions: string[] = [];
  const directActions: string[] = [];
  const toolCalls: { tool: string; args: Record<string, unknown> }[] = [];
  let checks = 0;
  const checkRenders: boolean[] = [];
  let tokenHash = "";
  let opened: Record<string, unknown> | null = null;
  const lostSessions = new Set<string>();
  let busy = options.busyOpens ?? 0;

  // The runner's session (what the Mac app's page would answer).
  const session = async (p: Record<string, unknown>): Promise<Record<string, unknown>> => {
    if (lostSessions.has(p.sessionId as string)) throw new Error(LOST);
    if (
      p.action === "call" &&
      (options.loseAlways ||
        (options.loseAfterCalls !== undefined && toolCalls.length === options.loseAfterCalls))
    ) {
      // The Mac app's canvas page restarted: this session (and its design) is gone.
      toolCalls.push({ tool: `lost:${p.tool as string}`, args: {} });
      lostSessions.add(p.sessionId as string);
      throw new Error(LOST);
    }
    switch (p.action) {
      case "tools":
        return {
          tools: options.devices ? [...TOOLS, DEVICE_TOOL] : TOOLS,
          instructions: RUNNER_INSTRUCTIONS,
          skills: [{ name: "canvas-design", description: "posters" }],
        };
      case "call": {
        toolCalls.push({ tool: p.tool as string, args: p.args as Record<string, unknown> });
        if (p.tool === "get_screenshot")
          return {
            ok: true,
            content: [
              { type: "image", data: shot, mimeType: "image/png" },
              { type: "text", text: "108 × 135 px of 7:1" },
            ],
            touched: [],
          };
        if (p.tool === "create_nodes" && !(p.args as { parentId?: unknown }).parentId)
          return {
            ok: false,
            content: [{ type: "text", text: "create_nodes: give parentId" }],
            touched: [],
          };
        return {
          ok: true,
          content: [{ type: "text", text: `${p.tool}: everything applied.` }],
          touched: ["9:2"],
        };
      }
      case "check": {
        checks++;
        checkRenders.push(Boolean(p.renders));
        // The device the last place_device_frame built, as the review lists its frame layer.
        const placed = toolCalls.filter((c) => c.tool === "place_device_frame").at(-1);
        const device = DEVICE_FRAMES.find((f) => f.id === placed?.args.frameId);
        return {
          slides: [
            {
              slide: 1,
              frameId: "7:1",
              layers: [
                ...(device
                  ? [{ id: "9:7", name: `Cihaz · ${device.model} · ${device.colour}` }]
                  : []),
                { id: "9:1", name: "AI görsel", box: [80, 420, 920, 690] },
                {
                  id: "9:2",
                  name: "Başlık",
                  box: [80, 160, 920, 120],
                  effects: [{ type: "DROP_SHADOW" }],
                },
              ],
            },
          ],
          problems:
            checks === 1
              ? [
                  {
                    slide: 1,
                    nodeId: "9:2",
                    name: "Başlık",
                    kind: "text_overflow",
                    blocking: true,
                    detail: "The text does not fit its box.",
                  },
                ]
              : [],
          ...(p.renders ? { renders: [{ slide: 1, data: shot, mimeType: "image/png" }] } : {}),
        };
      }
      case "commit": {
        const made = await api.client.contents.versions.create(content.id, {
          origin: "generated",
          note: p.note as string,
          slides: [
            {
              html: canvasSlideHtml({
                facts: committedFacts(),
                src: "/media/asset_render.png",
                sha256: "c".repeat(64),
              }),
              width: 1080,
              height: 1350,
            },
          ],
          renderedAssetIds: ["asset_render"],
          editorDocument: { kind: "wecra", assetId: "asset_doc", format: 2 },
          jobId: (opened?.generateJobId as string) ?? undefined,
        });
        return {
          contentId: content.id,
          version: made.version,
          frameIds: ["7:1"],
          slides: 1,
          checkJobId: null,
        };
      }
      case "close":
        return { closed: true };
      default:
        throw new Error(`unexpected ${String(p.action)}`);
    }
  };

  let endpoint: string | undefined;
  if (options.direct !== false) {
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", async () => {
        const bearer = /^Bearer (.+)$/.exec(req.headers.authorization ?? "")?.[1] ?? "";
        if (createHash("sha256").update(bearer).digest("hex") !== tokenHash) {
          res.writeHead(401).end();
          return;
        }
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
        directActions.push(body.action as string);
        try {
          const output = await session(body);
          res
            .writeHead(200, { "Content-Type": "application/json" })
            .end(JSON.stringify({ ok: true, output }));
        } catch (e) {
          res
            .writeHead(200, { "Content-Type": "application/json" })
            .end(JSON.stringify({ ok: false, error: (e as Error).message }));
        }
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    servers.push(server);
    endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}/canvas-session`;
  }

  const jobs = client.jobs as { create(input: JobCreate): Promise<Job> };
  const create = jobs.create.bind(jobs);
  jobs.create = async (input: JobCreate) => {
    const job = await create(input);
    if (input.type !== "canvas.session") return job;
    const p = input.payload as Record<string, unknown>;
    hubActions.push(p.action as string);
    let output: Record<string, unknown>;
    if (p.action === "open" && busy > 0) {
      busy--;
      const failed = {
        ...job,
        status: "failed" as const,
        error: "Mac'teki tuvalde şu an 3 tasarım sürüyor; biri bitince yeniden denenecek.",
      };
      state.jobs[state.jobs.indexOf(job)] = failed;
      return failed;
    }
    if (p.action === "open") {
      opened = p;
      tokenHash = p.tokenHash as string;
      output = {
        sessionId: p.sessionId,
        contentId: content.id,
        frameIds: ["7:1"],
        ...(endpoint ? { endpoint } : {}),
      };
    } else output = await session(p);
    const finished = { ...job, status: "succeeded" as const, output };
    state.jobs[state.jobs.indexOf(job)] = finished;
    return finished;
  };
  return {
    api,
    state,
    hubActions,
    directActions,
    toolCalls,
    checkRenders,
    opened: () => opened,
  };
}

function deps(
  api: ContentGenerateDeps["api"],
  runner: ClaudeRunner,
  env: Record<string, string> = {},
): ContentGenerateDeps {
  return {
    api,
    gate: new ClaudeGate({ runner }),
    settings: loadAgentSettings(env),
    logger: silentLogger,
    health: () => ({ state: "ok", message: "ok", checkedAt: NOW }),
    stateDir: mkdtempSync(path.join(tmpdir(), "worker-wecra-loop-")),
    renderer: () => {
      throw new Error("the Wecra engine renders nothing in Chromium");
    },
    checkModelCaller: null,
    checkVisionRoute: null,
    canvasPollMs: 1,
    canvasTimeoutMs: 2_000,
  } as ContentGenerateDeps & { renderer: () => SlideRenderer };
}

function job(payload: Record<string, unknown>): { job: Job; ctx: JobContext; progress: string[] } {
  const j: Job = {
    id: "job_wecra",
    type: "content.generate",
    status: "running",
    payload: { brief: "Kış öncesi toprak bakımı", ...payload },
    brandId: "brand_1",
    contentId: "content_1",
    createdAt: NOW,
    updatedAt: NOW,
  };
  const progress: string[] = [];
  return {
    job: j,
    progress,
    ctx: {
      jobId: j.id,
      job: j,
      attempt: 1,
      workerId: "mac",
      signal: new AbortController().signal,
      progress: (_v, m) => progress.push(m ?? ""),
      log: () => {},
    },
  };
}

/** An MCP client on the run's server, as Claude Code connects (its mcp.json). */
function mcpClient(configFile: string) {
  const config = JSON.parse(readFileSync(configFile, "utf8")) as {
    mcpServers: Record<string, { url: string; headers: Record<string, string> }>;
  };
  const server = Object.values(config.mcpServers)[0] as {
    url: string;
    headers: Record<string, string>;
  };
  let session: string | null = null;
  let id = 0;
  const rpc = async (method: string, params: Record<string, unknown> = {}) => {
    const res = await fetch(server.url, {
      method: "POST",
      headers: {
        ...server.headers,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        ...(session ? { "Mcp-Session-Id": session } : {}),
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }),
    });
    session ??= res.headers.get("mcp-session-id");
    const raw = await res.text();
    const json = raw.startsWith("{") ? raw : (/^data: (.*)$/m.exec(raw)?.[1] ?? "{}");
    return (JSON.parse(json) as { result: Record<string, unknown> }).result;
  };
  return {
    init: () => rpc("initialize", { protocolVersion: "2025-06-18" }),
    list: async () => (await rpc("tools/list")).tools as { name: string }[],
    call: async (name: string, args: Record<string, unknown>) =>
      (await rpc("tools/call", { name, arguments: args })) as {
        content: { type: string; text?: string; mimeType?: string }[];
        isError?: boolean;
      },
  };
}

const done = (text: string): ClaudeCallResult => ({
  output: null,
  text,
  model: "claude-opus-5-5",
  cliVersion: "2.1.292",
  usage,
  rateLimit: undefined,
});

const DESIGN = {
  parentId: "frame:1",
  nodes: [
    { type: "TEXT", name: "Başlık", characters: "Hasat zamanı", fontSize: 96 },
    { type: "RECTANGLE", name: "AI görsel", x: 80, y: 420, width: 920, height: 690 },
  ],
};

describe("the Wecra engine's design loop", () => {
  it("designs with the runner's Wecra tools, reads back, is sent back by the checks, then stored", async () => {
    const { api, state, hubActions, directActions, toolCalls, opened } = await setup();
    const seen: Record<string, unknown> = {};
    const calls: ClaudeCallOptions[] = [];
    const runner: ClaudeRunner = async (o) => {
      calls.push(o);
      expect(o.agent?.ephemeral).toBe(true);
      const mcp = mcpClient(o.agent?.mcpConfigFile as string);
      await mcp.init();
      seen.tools = (await mcp.list()).map((t) => t.name);
      seen.made = await mcp.call("create_nodes", DESIGN);
      seen.shot = await mcp.call("get_screenshot", { nodeId: "frame:1" });
      seen.check = await mcp.call("check_design", {});
      seen.first = await mcp.call("finish_design", {
        caption: "Toprağınız kışa hazır mı?",
        hashtags: ["hasat", "#Toprak", "hasat"],
        rationale: "Tek büyük başlık.",
      });
      await mcp.call("create_nodes", {
        parentId: "frame:1",
        nodes: [{ type: "TEXT", name: "Alt", characters: "x" }],
      });
      seen.second = await mcp.call("finish_design", {
        caption: "Toprağınız kışa hazır mı?",
        hashtags: ["hasat", "#Toprak", "hasat"],
        rationale: "Tek büyük başlık.",
      });
      return done("Tasarım hazır.");
    };
    const handler = createContentGenerateHandler(deps(api, runner));
    const { job: j, ctx } = job({ engine: "wecra", imageSlot: "ai_generate" });
    const out = (await handler.run(j.payload as never, ctx)) as Record<string, unknown>;

    // One model run (the loop), Wecra's instructions from the runner, Studio's rules after them.
    expect(calls).toHaveLength(1);
    expect(calls[0]?.system).toContain(RUNNER_INSTRUCTIONS);
    expect(calls[0]?.system).toContain("finish_design");
    expect(calls[0]?.system).toContain("canvas-design");
    const opening = calls[0]?.content.find((b) => b.type === "text");
    expect(opening && "text" in opening ? opening.text : "").toContain('frame 7:1 ("frame:1")');
    expect(seen.tools).toEqual([...TOOLS.map((t) => t.name), "finish_design"]);

    // Each call went to the session as it was; the screenshot came back as a picture.
    expect(toolCalls.map((c) => c.tool)).toEqual([
      "create_nodes",
      "get_screenshot",
      "check_design",
      "create_nodes",
    ]);
    expect(toolCalls[0]?.args).toEqual(DESIGN);
    const shot = seen.shot as { content: { type: string; mimeType?: string }[] };
    expect(shot.content[0]).toMatchObject({ type: "image", mimeType: "image/jpeg" });
    // Not done on the model's word: the overflow sent it back; then accepted.
    const first = seen.first as { isError?: boolean; content: { text?: string }[] };
    expect(first.isError).toBe(true);
    expect(first.content[0]?.text).toContain("text_overflow");
    expect((seen.second as { isError?: boolean }).isError).toBeUndefined();

    // Opened through the hub, everything else straight to the Mac app; stored once. The session
    // waits between calls as long as the loop may run (20 min) and its last answer.
    expect(hubActions).toEqual(["open"]);
    expect(opened()?.idleMs).toBe(25 * 60_000);
    expect(directActions).toEqual([
      "tools",
      "call",
      "call",
      "call",
      "check",
      "call",
      "check",
      "commit",
    ]);
    expect(out).toMatchObject({
      engine: "wecra",
      version: 1,
      generatedVersion: 1,
      caption: "Toprağınız kışa hazır mı?\n\n#hasat #Toprak",
      critique: [expect.stringContaining("text_overflow")],
      loop: {
        mode: "agent",
        finished: true,
        toolCalls: 4,
        screenshots: 1,
        finishRefusals: 1,
        transport: "direct",
      },
    });
    expect(state.contents.get("content_1")?.caption).toBe(
      "Toprağınız kışa hazır mı?\n\n#hasat #Toprak",
    );
    const versions = state.versions.filter((v) => v.contentId === "content_1");
    expect(versions.map((v) => v.origin)).toEqual(["generated"]);
    expect(versions[0]?.jobId).toBe("job_wecra");
  });

  it("goes through the hub when the Mac app names no endpoint", async () => {
    const { api, hubActions, directActions } = await setup({ direct: false });
    const runner: ClaudeRunner = async (o) => {
      const mcp = mcpClient(o.agent?.mcpConfigFile as string);
      await mcp.init();
      await mcp.call("create_nodes", DESIGN);
      await mcp.call("finish_design", { caption: "A", hashtags: [], rationale: "" });
      await mcp.call("finish_design", { caption: "A", hashtags: [], rationale: "" });
      return done("ok");
    };
    const handler = createContentGenerateHandler(deps(api, runner));
    const { job: j, ctx } = job({ engine: "wecra" });
    const out = (await handler.run(j.payload as never, ctx)) as Record<string, unknown>;
    expect(directActions).toEqual([]);
    expect(hubActions).toEqual(["open", "tools", "call", "check", "check", "commit"]);
    expect(out.loop).toMatchObject({ transport: "hub", finished: true });
  });

  it("refuses calls past the budget and stores the canvas the agent left", async () => {
    const { api, toolCalls } = await setup();
    const answers: { isError?: boolean; content: { text?: string }[] }[] = [];
    const runner: ClaudeRunner = async (o) => {
      const mcp = mcpClient(o.agent?.mcpConfigFile as string);
      await mcp.init();
      for (let i = 0; i < 7; i++)
        answers.push(
          await mcp.call("create_nodes", { ...DESIGN, nodes: [{ type: "TEXT", name: `T${i}` }] }),
        );
      return done("bitti");
    };
    const handler = createContentGenerateHandler(
      deps(api, runner, { STUDIO_WECRA_MAX_TOOL_CALLS: "5", STUDIO_WECRA_MAX_SCREENSHOTS: "0" }),
    );
    const { job: j, ctx } = job({ engine: "wecra" });
    const out = (await handler.run(j.payload as never, ctx)) as Record<string, unknown>;
    expect(toolCalls).toHaveLength(5);
    expect(answers[5]?.isError).toBe(true);
    expect(answers[5]?.content[0]?.text).toContain("finish_design");
    expect(out).toMatchObject({
      version: 1,
      loop: { mode: "agent", finished: false, toolCalls: 5 },
      notApplied: [expect.stringContaining("finish_design")],
    });
  });

  it("fails without storing anything when the agent draws nothing, and closes the session", async () => {
    const { api, hubActions, directActions } = await setup();
    const runner: ClaudeRunner = async () => done("yapamadım");
    const handler = createContentGenerateHandler(deps(api, runner));
    const { job: j, ctx } = job({ engine: "wecra" });
    await expect(handler.run(j.payload as never, ctx)).rejects.toThrow(
      /Wecra tuvalinde tasarımı bitirmedi/,
    );
    const actions = [...hubActions, ...directActions];
    expect(actions).toContain("open");
    expect(actions).toContain("close");
    expect(actions).not.toContain("commit");
  });

  it("hands the craft guide to the agent and the judge's issues back to it", async () => {
    setWecraCraft({
      guidance: async () => "CRAFT-GUIDE: one loud thing",
      judge: async (input) => {
        expect(input.renders[0]?.bytes.length).toBeGreaterThan(10);
        return { verdict: "fix", issues: ["Başlık daha büyük olmalı"], score: 5 };
      },
    });
    const { api } = await setup();
    const answers: { isError?: boolean; content: { text?: string }[] }[] = [];
    let system = "";
    const runner: ClaudeRunner = async (o) => {
      system = o.system;
      const mcp = mcpClient(o.agent?.mcpConfigFile as string);
      await mcp.init();
      await mcp.call("create_nodes", DESIGN);
      for (let i = 0; i < 3; i++)
        answers.push(
          await mcp.call("finish_design", { caption: "A", hashtags: [], rationale: "" }),
        );
      return done("ok");
    };
    const handler = createContentGenerateHandler(deps(api, runner));
    const { job: j, ctx } = job({ engine: "wecra" });
    const out = (await handler.run(j.payload as never, ctx)) as Record<string, unknown>;
    expect(system).toContain("CRAFT-GUIDE: one loud thing");
    expect(answers[0]?.content[0]?.text).toContain("reviewer: Başlık daha büyük olmalı");
    // Sent back twice at most (the limit), then taken as it is.
    expect(answers.map((a) => Boolean(a.isError))).toEqual([true, true, false]);
    expect(out.loop).toMatchObject({ finishRefusals: 2, judge: { verdict: "fix", score: 5 } });
  });

  it("gives the agent the craft plan (direction, series rules, references) and stores the direction", async () => {
    const prepared: Record<string, unknown>[] = [];
    setWecraCraft({
      prepare: async (input) => {
        prepared.push({
          jobId: input.jobId,
          contentId: input.contentId,
          switches: input.switches,
          requestedModel: input.requestedModel,
        });
        return {
          guidance: "PLAN-GUIDE",
          briefBlock:
            '<design_direction>Direction "Kalın manşet"</design_direction>\n\n<series_rules>\n- Logo / sign-off: bottom-right\n</series_rules>',
          references: [{ type: "text", text: "reference-1: The brand's approved post" }],
          judge: null,
          design: {
            direction: "Kalın manşet",
            archetype: "typographic-poster",
            keyMove: "dev başlık",
          },
          calls: () => 1,
          trace: () => ({
            direction: {
              name: "Kalın manşet",
              archetype: "typographic-poster",
              keyMove: "dev başlık",
            },
          }),
        };
      },
      // Never used when there is a plan.
      guidance: async () => "SEAM-GUIDE",
      judge: async () => {
        throw new Error("the seam's judge must not run when the plan has none");
      },
    });
    const { api, state, checkRenders } = await setup();
    let system = "";
    let brief = "";
    const runner: ClaudeRunner = async (o) => {
      system = o.system;
      brief = o.content
        .map((b) => (b.type === "text" ? b.text : ""))
        .filter(Boolean)
        .join("\n");
      const mcp = mcpClient(o.agent?.mcpConfigFile as string);
      await mcp.init();
      await mcp.call("create_nodes", DESIGN);
      await mcp.call("finish_design", { caption: "A", hashtags: [], rationale: "" });
      await mcp.call("finish_design", { caption: "A", hashtags: [], rationale: "" });
      return done("ok");
    };
    const d = deps(api, runner);
    d.designCraft = { directions: true, judge: false, references: true };
    const handler = createContentGenerateHandler(d);
    const { job: j, ctx } = job({ engine: "wecra" });
    const out = (await handler.run(j.payload as never, ctx)) as Record<string, unknown>;
    expect(prepared[0]).toMatchObject({
      jobId: "job_wecra",
      contentId: "content_1",
      switches: { directions: true, judge: false, references: true },
    });
    expect(system).toContain("PLAN-GUIDE");
    expect(system).not.toContain("SEAM-GUIDE");
    expect(brief).toContain("<series_rules>");
    expect(brief).toContain('Direction "Kalın manşet"');
    expect(brief).toContain("reference-1: The brand's approved post");
    expect(brief).toContain("this post continues that series");
    // No judge: the checks ask for no renders.
    expect(checkRenders.length).toBeGreaterThan(0);
    expect(checkRenders.every((r) => r === false)).toBe(true);
    expect(out.design).toMatchObject({ direction: { archetype: "typographic-poster" } });
    // The direction is stored on the version (later posts rotate away from it).
    const update = state.versionUpdates.find((u) => u.input.design);
    expect(update).toMatchObject({
      contentId: "content_1",
      version: 1,
      input: { design: { direction: "Kalın manşet", archetype: "typographic-poster" } },
    });
  });

  it("refuses finish_design while the cover breaks the series family (P0), then stores the category", async () => {
    let fixed = false;
    const reviewed: number[] = [];
    setWecraCraft({
      prepare: async () => ({
        guidance: null,
        briefBlock: '<series_slot>\n- Family: "Grafik · Bu haftanın şarkısı"\n</series_slot>',
        references: [],
        judge: null,
        design: null,
        // The family check (series-slot.ts): P0 until the agent rebuilds the headline.
        seriesCheck: (review) => {
          reviewed.push(review.slides.length);
          return fixed
            ? []
            : [
                'P0 series family: the cover reads as the family "Grafik · çok satırlı başlık" (the headline wraps onto several lines), but this post\'s place requires "Grafik · Bu haftanın şarkısı"',
              ];
        },
        calls: () => 0,
        trace: () => ({
          series: { slot: { category: "Bu haftanın şarkısı", categorySource: "song" } },
        }),
      }),
    });
    const { api, state } = await setup();
    const answers: { isError?: boolean; content: { text?: string }[] }[] = [];
    const runner: ClaudeRunner = async (o) => {
      const mcp = mcpClient(o.agent?.mcpConfigFile as string);
      await mcp.init();
      await mcp.call("create_nodes", DESIGN);
      answers.push(await mcp.call("finish_design", { caption: "A", hashtags: [], rationale: "" }));
      answers.push(await mcp.call("finish_design", { caption: "A", hashtags: [], rationale: "" }));
      // The headline set on one line.
      fixed = true;
      await mcp.call("get_metadata", {});
      answers.push(await mcp.call("finish_design", { caption: "A", hashtags: [], rationale: "" }));
      return done("ok");
    };
    const d = deps(api, runner);
    d.designCraft = { directions: false, judge: false, references: true };
    const handler = createContentGenerateHandler(d);
    const { job: j, ctx } = job({ engine: "wecra" });
    const out = (await handler.run(j.payload as never, ctx)) as Record<string, unknown>;
    expect(answers.map((a) => Boolean(a.isError))).toEqual([true, true, false]);
    expect(answers[1]?.content[0]?.text).toContain("P0 series family");
    expect(answers[1]?.content[0]?.text).toMatch(/Not done yet \(2\/4\)/);
    // Checked at each finish and once more before the commit.
    expect(reviewed.length).toBe(4);
    expect(out.problems ?? []).not.toContainEqual(expect.stringContaining("tarz ailesine"));
    // The category known before the design is stored on the version.
    const update = state.versionUpdates.find((u) => u.input.design);
    expect(update?.input.design).toMatchObject({
      direction: null,
      category: "Bu haftanın şarkısı",
      categorySource: "song",
    });
  });

  it("notes a series family break that survives the fix passes (stored, never silent)", async () => {
    setWecraCraft({
      prepare: async () => ({
        guidance: null,
        briefBlock: "",
        references: [],
        judge: null,
        design: null,
        seriesCheck: () => ["P0 series family: the cover reads as another family"],
        calls: () => 0,
        trace: () => ({}),
      }),
    });
    const { api } = await setup();
    const runner: ClaudeRunner = async (o) => {
      const mcp = mcpClient(o.agent?.mcpConfigFile as string);
      await mcp.init();
      await mcp.call("create_nodes", DESIGN);
      for (let i = 0; i < 6; i++)
        await mcp.call("finish_design", { caption: "A", hashtags: [], rationale: "" });
      return done("ok");
    };
    const d = deps(api, runner);
    d.designCraft = { directions: false, judge: false, references: true };
    const out = (await createContentGenerateHandler(d).run(
      job({ engine: "wecra" }).job.payload as never,
      job({ engine: "wecra" }).ctx,
    )) as Record<string, unknown>;
    expect(out.version).toBe(1);
    expect(JSON.stringify(out)).toContain("tarz ailesine uymuyor");
  });

  it("hands the photo-slot note to the judge when the picture area is filled later", async () => {
    const seen: (string[] | undefined)[] = [];
    setWecraCraft({
      judge: async (input) => {
        seen.push(input.notes);
        return { verdict: "ok", issues: [] };
      },
    });
    const { api } = await setup();
    const runner: ClaudeRunner = async (o) => {
      const mcp = mcpClient(o.agent?.mcpConfigFile as string);
      await mcp.init();
      await mcp.call("create_nodes", DESIGN);
      await mcp.call("finish_design", { caption: "A", hashtags: [], rationale: "" });
      await mcp.call("finish_design", { caption: "A", hashtags: [], rationale: "" });
      return done("ok");
    };
    const handler = createContentGenerateHandler(deps(api, runner));
    const { job: j, ctx } = job({ engine: "wecra", imageSlot: "ai_generate" });
    await handler.run(j.payload as never, ctx);
    expect(seen.length).toBeGreaterThan(0);
    expect(seen[0]?.[0]).toContain("is a photo filled later");
  });

  it("runs the real judge on the loop's own Claude slot: no deadlock with one slot", async () => {
    const { api } = await setup();
    const judgement = {
      criteria: Object.fromEntries(JUDGE_CRITERIA.map((c) => [c, { pass: true, note: "" }])),
      notes: [
        {
          priority: "P0",
          slide: "slide-1",
          where: "Başlık",
          problem: "Başlık çok küçük",
          change: "Büyüt",
        },
      ],
      bannedSeen: [],
      keep: "",
    };
    const labels: string[] = [];
    const answers: { isError?: boolean; content: { text?: string }[] }[] = [];
    const runner: ClaudeRunner = async (o) => {
      labels.push(o.label);
      if (!o.agent) return { ...done(""), output: judgement };
      const mcp = mcpClient(o.agent.mcpConfigFile as string);
      await mcp.init();
      await mcp.call("create_nodes", DESIGN);
      for (let i = 0; i < 2; i++)
        answers.push(
          await mcp.call("finish_design", { caption: "A", hashtags: [], rationale: "" }),
        );
      return done("ok");
    };
    // One Claude slot (the default), held by the loop while the judge runs.
    const d = deps(api, runner, { STUDIO_WECRA_FINISH_REFUSALS: "1" });
    expect(d.gate.status()).toMatchObject({ running: 0 });
    registerWecraCraft({
      gate: d.gate,
      settings: d.settings,
      health: d.health,
      logger: silentLogger,
    });
    const handler = createContentGenerateHandler(d);
    const { job: j, ctx } = job({ engine: "wecra" });
    const out = (await Promise.race([
      handler.run(j.payload as never, ctx),
      new Promise((_r, reject) =>
        setTimeout(() => reject(new Error("deadlock: the judge waited for a second slot")), 4_000),
      ),
    ])) as Record<string, unknown>;
    expect(labels.filter((l) => l === "wecra-judge")).toHaveLength(2);
    expect(answers[0]?.isError).toBe(true);
    expect(answers[0]?.content[0]?.text).toContain("reviewer: slide-1 · Başlık: Başlık çok küçük");
    expect(out.loop).toMatchObject({ finished: true, judge: { verdict: "fix" } });
    expect(d.gate.status()).toMatchObject({ running: 0, queued: 0 });
  });

  it("ignores a judge's late answer: a finish_design nobody waits for changes nothing", async () => {
    let secondStarted: () => void = () => {};
    const second = new Promise<void>((r) => {
      secondStarted = r;
    });
    const signals: AbortSignal[] = [];
    let judged = 0;
    setWecraCraft({
      judge: async (_input, signal) => {
        signals.push(signal);
        if (++judged === 1) {
          // The CLI gave up on this call; the model called finish_design again meanwhile.
          await second;
          return { verdict: "fix", issues: ["LATE: should be ignored"], score: 1 };
        }
        secondStarted();
        return { verdict: "ok", issues: [], score: 9 };
      },
    });
    const { api } = await setup();
    const answers: { isError?: boolean; content: { text?: string }[] }[] = [];
    const runner: ClaudeRunner = async (o) => {
      const mcp = mcpClient(o.agent?.mcpConfigFile as string);
      await mcp.init();
      await mcp.call("create_nodes", DESIGN);
      const first = mcp.call("finish_design", { caption: "A", hashtags: [], rationale: "" });
      await new Promise((r) => setTimeout(r, 50));
      answers.push(await mcp.call("finish_design", { caption: "B", hashtags: [], rationale: "" }));
      answers.push(await first);
      return done("ok");
    };
    const handler = createContentGenerateHandler(deps(api, runner));
    const { job: j, ctx } = job({ engine: "wecra" });
    const out = (await handler.run(j.payload as never, ctx)) as Record<string, unknown>;
    expect(answers[0]?.isError).toBeUndefined();
    expect(answers[1]?.isError).toBe(true);
    expect(answers[1]?.content[0]?.text).toContain("superseded");
    expect(out.loop).toMatchObject({ finished: true, judge: { verdict: "ok", score: 9 } });
    expect(JSON.stringify(out)).not.toContain("LATE");
    // The judge got the MCP call's own signal, not the job's.
    expect(signals[0]).not.toBe(ctx.signal);
  });

  it("opens a lost canvas session again and has the model build the design again", async () => {
    const { api, state, hubActions, toolCalls } = await setup({ loseAfterCalls: 1 });
    const answers: { isError?: boolean; content: { text?: string }[] }[] = [];
    const runner: ClaudeRunner = async (o) => {
      const mcp = mcpClient(o.agent?.mcpConfigFile as string);
      await mcp.init();
      answers.push(await mcp.call("create_nodes", DESIGN));
      // The page restarts here: the call answers that the canvas is blank again.
      answers.push(await mcp.call("create_nodes", DESIGN));
      answers.push(await mcp.call("create_nodes", DESIGN));
      for (let i = 0; i < 2; i++)
        answers.push(
          await mcp.call("finish_design", { caption: "A", hashtags: [], rationale: "" }),
        );
      return done("ok");
    };
    const handler = createContentGenerateHandler(deps(api, runner));
    const { job: j, ctx } = job({ engine: "wecra" });
    const out = (await handler.run(j.payload as never, ctx)) as Record<string, unknown>;
    expect(answers[1]?.isError).toBe(true);
    expect(answers[1]?.content[0]?.text).toContain("The canvas was lost");
    expect(answers[1]?.content[0]?.text).toContain('7:1 ("frame:1")');
    expect(answers[2]?.isError).toBeUndefined();
    expect(answers[4]?.isError).toBeUndefined();
    expect(hubActions.filter((a) => a === "open")).toHaveLength(2);
    expect(toolCalls.map((c) => c.tool)).toEqual([
      "create_nodes",
      "lost:create_nodes",
      "create_nodes",
    ]);
    expect(out).toMatchObject({ version: 1, loop: { finished: true, reopened: 1 } });
    expect(state.versions.filter((v) => v.contentId === "content_1")).toHaveLength(1);
  });

  it("stops and has the job retried when the canvas is lost again and again", async () => {
    const { api, state, hubActions } = await setup({ loseAlways: true });
    const answers: { isError?: boolean; content: { text?: string }[] }[] = [];
    const runner: ClaudeRunner = async (o) => {
      const mcp = mcpClient(o.agent?.mcpConfigFile as string);
      await mcp.init();
      for (let i = 0; i < 3; i++) answers.push(await mcp.call("create_nodes", DESIGN));
      return done("ok");
    };
    const handler = createContentGenerateHandler(deps(api, runner));
    const { job: j, ctx } = job({ engine: "wecra" });
    const error = await handler.run(j.payload as never, ctx).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(RetryableError);
    expect((error as Error).message).toMatch(/tuval oturumu kayboldu.*yeniden denenecek/);
    expect(answers[2]?.content[0]?.text).toContain("stop now");
    // The first session and two more: nothing stored.
    expect(hubActions.filter((a) => a === "open")).toHaveLength(3);
    expect(state.versions.filter((v) => v.contentId === "content_1")).toHaveLength(0);
  });

  it("waits for a place when the Mac app's canvas is full, without spending the attempt", async () => {
    const { api, hubActions } = await setup({ busyOpens: 2 });
    const runner: ClaudeRunner = async (o) => {
      const mcp = mcpClient(o.agent?.mcpConfigFile as string);
      await mcp.init();
      await mcp.call("create_nodes", DESIGN);
      for (let i = 0; i < 2; i++)
        await mcp.call("finish_design", { caption: "A", hashtags: [], rationale: "" });
      return done("ok");
    };
    const handler = createContentGenerateHandler(deps(api, runner));
    const { job: j, ctx, progress } = job({ engine: "wecra" });
    const out = (await handler.run(j.payload as never, ctx)) as Record<string, unknown>;
    expect(hubActions.filter((a) => a === "open")).toHaveLength(3);
    expect(progress).toContain("Mac'teki tuvalde başka tasarımlar sürüyor; sıra bekleniyor");
    expect(out).toMatchObject({ version: 1, loop: { finished: true } });
  });

  it("reads the loop's limits from the environment, with sane defaults", () => {
    expect(wecraLoopLimits({})).toEqual({
      maxToolCalls: 40,
      maxScreenshots: 6,
      maxMinutes: 20,
      finishRefusals: 2,
    });
    expect(
      wecraLoopLimits({ STUDIO_WECRA_MAX_TOOL_CALLS: "12", STUDIO_WECRA_MAX_MINUTES: "x" }),
    ).toMatchObject({
      maxToolCalls: 12,
      maxMinutes: 20,
    });
  });

  it("asks for the picture area the brief needs", () => {
    const brief = { imageSlot: "ai_generate", pictures: [] } as never;
    const review = (names: string[]) =>
      ({ slides: [{ slide: 1, layers: names.map((name) => ({ name })) }], problems: [] }) as never;
    expect(pictureAreaProblems(brief, review(["Başlık"]))[0]?.kind).toBe("picture_area");
    expect(pictureAreaProblems(brief, review(["AI görsel"]))).toEqual([]);
    expect(pictureAreaProblems(brief, review(["AI görsel", "AI görsel"]))).toHaveLength(1);
  });
});

describe("the Wecra loop honours a device frame (deviceFrame)", () => {
  /** A bezel folder with synthetic files for every manifest frame. */
  function bezels() {
    const dir = mkdtempSync(path.join(tmpdir(), "wecra-bezels-"));
    const bytes = new Uint8Array(64).fill(7);
    for (const f of DEVICE_FRAMES) writeFileSync(path.join(dir, f.file), bytes);
    return deviceFrameLibrary(
      dir,
      DEVICE_FRAMES.map((f) => ({ ...f, bytes: bytes.byteLength })),
    );
  }

  const finish = {
    caption: "Akorlar cebinde.",
    hashtags: ["gituar"],
    rationale: "Telefon odakta.",
  };

  it("finish_design is refused (P0) until place_device_frame frames the owner's screen in the named bezel", async () => {
    const { api, state, toolCalls } = await setup({ devices: true });
    state.assets.set("asset_shot", { bytes: await png(), contentType: "image/png" });
    const seen: Record<string, unknown> = {};
    const calls: ClaudeCallOptions[] = [];
    const runner: ClaudeRunner = async (o) => {
      calls.push(o);
      const mcp = mcpClient(o.agent?.mcpConfigFile as string);
      await mcp.init();
      await mcp.call("create_nodes", DESIGN);
      seen.first = await mcp.call("finish_design", finish);
      // The agent names another colour and picture: the owner's win.
      seen.placed = await mcp.call("place_device_frame", {
        parentId: "frame:1",
        x: 300,
        y: 420,
        width: 480,
        colour: "Black",
        screenshotAssetId: "asset_other",
      });
      seen.second = await mcp.call("finish_design", finish);
      return done("Tasarım hazır.");
    };
    const handler = createContentGenerateHandler({
      ...deps(api, runner),
      deviceFrameLibrary: bezels(),
    });
    const { job: j, ctx } = job({
      engine: "wecra",
      deviceFrame: { required: true, colour: "Silver", screenshotAssetIds: ["asset_shot"] },
    });
    const out = (await handler.run(j.payload as never, ctx)) as Record<string, unknown>;

    const opening = calls[0]?.content.find((b) => b.type === "text");
    const brief = opening && "text" in opening ? opening.text : "";
    expect(brief).toContain("<device_frame>");
    expect(brief).toContain('screenshotAssetId: "asset_shot"');
    expect(brief).toContain("app screenshot 1 (place_device_frame only)");
    const first = seen.first as { isError?: boolean; content: { text?: string }[] };
    expect(first.isError).toBe(true);
    expect(first.content[0]?.text).toContain("P0 device frame missing");
    expect((seen.placed as { isError?: boolean }).isError).toBeUndefined();
    const placed = toolCalls.find((c) => c.tool === "place_device_frame");
    expect(placed?.args).toMatchObject({
      colour: "Silver",
      frameId: "iphone-18-pro-silver-portrait",
      screenshotAssetId: "asset_shot",
      bezelAssetId: expect.any(String),
    });
    expect((seen.second as { isError?: boolean }).isError).toBeUndefined();
    expect(out).toMatchObject({
      engine: "wecra",
      version: 1,
      deviceFrame: { mode: "required", frameId: "iphone-18-pro-silver-portrait" },
    });
  });

  it("refuses place_device_frame when the owner asked for no frame", async () => {
    const { api, toolCalls } = await setup({ devices: true });
    let placed: { isError?: boolean; content: { text?: string }[] } | null = null;
    const runner: ClaudeRunner = async (o) => {
      const mcp = mcpClient(o.agent?.mcpConfigFile as string);
      await mcp.init();
      await mcp.call("create_nodes", DESIGN);
      placed = await mcp.call("place_device_frame", { parentId: "frame:1", x: 0, y: 0 });
      await mcp.call("finish_design", finish);
      await mcp.call("finish_design", finish);
      return done("ok");
    };
    const handler = createContentGenerateHandler({
      ...deps(api, runner),
      deviceFrameLibrary: bezels(),
    });
    const { job: j, ctx } = job({ engine: "wecra", deviceFrame: { required: false } });
    const out = (await handler.run(j.payload as never, ctx)) as Record<string, unknown>;
    const refused = placed as unknown as { isError?: boolean; content: { text?: string }[] };
    expect(refused.isError).toBe(true);
    expect(refused.content[0]?.text).toContain("NO device frame");
    expect(toolCalls.some((c) => c.tool === "place_device_frame")).toBe(false);
    expect(out).toMatchObject({ version: 1, deviceFrame: { mode: "forbidden" } });
  });

  it("never stores a canvas without the required frame", async () => {
    const { api, state } = await setup({ devices: true });
    state.assets.set("asset_shot", { bytes: await png(), contentType: "image/png" });
    const answers: { isError?: boolean }[] = [];
    const runner: ClaudeRunner = async (o) => {
      const mcp = mcpClient(o.agent?.mcpConfigFile as string);
      await mcp.init();
      await mcp.call("create_nodes", DESIGN);
      for (let i = 0; i < 6; i++) answers.push(await mcp.call("finish_design", finish));
      return done("ok");
    };
    const handler = createContentGenerateHandler({
      ...deps(api, runner),
      deviceFrameLibrary: bezels(),
    });
    const { job: j, ctx } = job({
      engine: "wecra",
      deviceFrame: { required: true, screenshotAssetIds: ["asset_shot"] },
    });
    await expect(handler.run(j.payload as never, ctx)).rejects.toThrow(
      /İstenen cihaz çerçevesi \(iPhone 18 Pro, Black\) tasarıma konamadı/,
    );
    // Sent back more often than other problems (2 + 2), then taken; the commit never happens.
    expect(answers.slice(0, 4).every((a) => a.isError)).toBe(true);
    expect(answers[4]?.isError).toBeUndefined();
    expect(state.versions.filter((v) => v.contentId === "content_1")).toEqual([]);
  });
});
