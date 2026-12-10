import type { ApprovalRequest, Job, Message, MessagePart, Plan } from "@studio/contract";
import { describe, expect, it } from "vitest";
import {
  aliasNumber,
  buildTurns,
  type Cell,
  type ChatItem,
  frameRatio,
  inProgress,
  type PictureCell,
  type PostCell,
  type Turn,
  type TurnsInput,
  turnsOf,
  typeRatio,
} from "../../src/renderer/lib/turns.ts";
import { alias, message, run, text } from "./fixtures.ts";
import { plan as planFixture } from "./post-fixtures.ts";

const at = (minute: number, second = 0) =>
  `2026-12-10T10:${String(minute).padStart(2, "0")}:${String(second).padStart(2, "0")}.000Z`;

const user = (id: string, minute: number, words = "hadi") =>
  message(id, "user", [text(words)], { createdAt: at(minute) });

const reply = (id: string, minute: number, parts: MessagePart[], over: Partial<Message> = {}) =>
  message(id, "assistant", parts, { createdAt: at(minute, 5), ...over });

/** The server's own message for a picture that arrived ("Görsel geldi… Adı: @gorsel-N."). */
const pictureMessage = (id: string, approvalId: string, minute: number, second: number) =>
  message(
    id,
    "assistant",
    [text("Görsel geldi; kontrol temiz."), { type: "approval_request", approvalId } as MessagePart],
    { runId: null, createdAt: at(minute, second) },
  );

const contentRef = (contentId: string, version: number | null = null): MessagePart => ({
  type: "content_ref",
  contentId,
  version,
  note: null,
});

function job(over: Partial<Job> & { id: string }): Job {
  return {
    type: "image.generate",
    status: "running",
    payload: {},
    brandId: "b1",
    createdAt: at(0, 10),
    updatedAt: at(0, 10),
    ...over,
  } as Job;
}

/** A picture asked on its own in conversation c1 (generate_ai_image, `variant` k of n). */
const pictureJob = (id: string, index: number, over: Partial<Job> = {}) =>
  job({
    id,
    payload: {
      prompt: "kandil",
      aspectRatio: "9:16",
      approval: { kind: "variant", conversationId: "c1" },
      variant: { index, count: 5 },
    },
    ...over,
  });

function approval(id: string, over: Partial<ApprovalRequest> = {}): ApprovalRequest {
  return {
    id,
    brandId: "b1",
    contentId: null,
    productId: null,
    conversationId: "c1",
    messageId: null,
    kind: "variant",
    assetIds: [`asset-${id}`],
    checkReport: null,
    status: "approved",
    slotId: null,
    replacesAssetId: null,
    approvedAssetId: null,
    sourceJobId: null,
    regenerateJobId: null,
    canRegenerate: true,
    decisionNote: null,
    createdAt: at(1),
    updatedAt: at(1),
    decidedAt: null,
    ...over,
  };
}

function turns(input: Omit<TurnsInput, "hasState">): Turn[] {
  return turnsOf(buildTurns({ hasState: true, conversationId: "c1", ...input }));
}

const pictures = (turn: Turn | undefined) =>
  (turn?.products.cells ?? []).filter((c): c is PictureCell => c.kind === "picture");
const posts = (turn: Turn | undefined) =>
  (turn?.products.cells ?? []).filter((c): c is PostCell => c.kind === "post");
const names = (cells: readonly Cell[]) =>
  cells.map((c) => (c.kind === "picture" ? (c.alias?.alias ?? c.state) : c.contentId));

/** "5 tane kandil story görseli": the run's reply, then the five pictures in the order they came. */
function fivePictures() {
  // Variants finished 1, 4, 2, 3, 5: they were named in that order (@gorsel-1 … @gorsel-5).
  const arrival = [1, 4, 2, 3, 5];
  const messages = [
    user("u1", 0, "5 tane regaip kandili için story için görsel üretir misin ?"),
    reply("a1", 0, [text("Beş görsel üretiyorum.")]),
    ...arrival.map((variant, i) => pictureMessage(`pm${variant}`, `ap${variant}`, 1, i * 5)),
  ];
  const aliases = arrival.map((variant, i) =>
    alias(`gorsel-${i + 1}`, {
      id: `al${variant}`,
      assetId: `asset-${variant}`,
      messageId: `pm${variant}`,
      width: 1536,
      height: 2752,
    }),
  );
  const jobs = arrival.map((variant) =>
    pictureJob(`j${variant}`, variant, {
      status: "succeeded",
      output: { assetId: `asset-${variant}`, approvalId: `ap${variant}` },
    }),
  );
  return { messages, aliases, jobs };
}

describe("the turn model: one place per product", () => {
  it("draws a turn's pictures in the order they arrived (@gorsel-1, 2, 3 …), not by variant", () => {
    const { messages, aliases, jobs } = fivePictures();
    const [turn] = turns({ messages, aliases, jobs });
    expect(names(pictures(turn))).toEqual([
      "gorsel-1",
      "gorsel-2",
      "gorsel-3",
      "gorsel-4",
      "gorsel-5",
    ]);
    // A 1536×2752 picture keeps the 9:16 frame it was made in: nothing jumps.
    expect(pictures(turn).map((c) => c.ratio)).toEqual(Array(5).fill("9 / 16"));
    // The pictures' own messages are no replies of their own ("Görsel geldi" five times).
    expect(turn?.replies.map((r) => r.key)).toEqual(["m-a1"]);
    // … but go to message still finds them: each picture carries its message.
    expect(pictures(turn).map((c) => c.messageId)).toEqual(["pm1", "pm4", "pm2", "pm3", "pm5"]);
  });

  it("shows the same pictures in the same order when the chat is opened again (no jobs)", () => {
    const { messages, aliases } = fivePictures();
    const [turn] = turns({ messages, aliases, jobs: [] });
    expect(names(pictures(turn))).toEqual([
      "gorsel-1",
      "gorsel-2",
      "gorsel-3",
      "gorsel-4",
      "gorsel-5",
    ]);
    expect(pictures(turn).every((c) => c.state === "done")).toBe(true);
  });

  it("puts a frame in its shape as soon as a picture is queued, and the picture in its place", () => {
    const messages = [
      user("u1", 0),
      reply("a1", 0, [text("Üretiyorum.")], { status: "streaming" }),
    ];
    const queued = [0, 1, 2].map((i) =>
      pictureJob(`j${i}`, i + 1, { status: i === 0 ? "running" : "queued" }),
    );
    const [first] = turns({ messages, jobs: queued, activeRun: run() });
    expect(pictures(first).map((c) => [c.key, c.state, c.ratio])).toEqual([
      ["picture-0", "making", "9 / 16"],
      ["picture-1", "queued", "9 / 16"],
      ["picture-2", "queued", "9 / 16"],
    ]);
    // The first one arrives: the first frame turns into it (same key, same place).
    const done = [
      pictureJob("j0", 1, { status: "succeeded", output: { approvalId: "ap0" } }),
      ...queued.slice(1),
    ];
    const [second] = turns({
      messages: [...messages, pictureMessage("pm0", "ap0", 1, 0)],
      aliases: [alias("gorsel-1", { messageId: "pm0" })],
      jobs: done,
    });
    expect(pictures(second).map((c) => [c.key, c.state])).toEqual([
      ["picture-0", "done"],
      ["picture-1", "queued"],
      ["picture-2", "queued"],
    ]);
  });

  it("keeps a turn's pictures in that turn, also when they arrive after the next message", () => {
    const { messages, aliases, jobs } = fivePictures();
    // The owner wrote again before the last two came: they still belong to the first turn.
    const later = [
      ...messages.slice(0, 5),
      user("u2", 2, "teşekkürler"),
      reply("a2", 2, [text("Rica ederim.")]),
      ...messages.slice(5).map((m) => ({ ...m, createdAt: at(3) })),
    ];
    const [first, second] = turns({ messages: later, aliases, jobs });
    expect(names(pictures(first))).toHaveLength(5);
    expect(pictures(second)).toEqual([]);
    expect(first?.messageIds).toEqual(expect.arrayContaining(["pm3", "pm5"]));
    // Their messages are anchored once, where the pictures are ("Onaya git" lands on them).
    expect(second?.messageIds).toEqual(["u2", "a2"]);
  });

  it("anchors a message once even when several of its cards moved to the same turn", () => {
    // The server's picture message for a post arrives after the owner wrote again.
    const forPost = (id: string) => approval(id, { contentId: "p1", kind: "product_image" });
    const [first, second] = turns({
      messages: [
        user("u1", 0, "bir post"),
        reply("a1", 0, [contentRef("p1")]),
        user("u2", 2, "teşekkürler"),
        reply("a2", 2, [
          { type: "approval_request", approvalId: "x1" },
          { type: "approval_request", approvalId: "x2" },
        ]),
      ],
      approvals: new Map([
        ["x1", forPost("x1")],
        ["x2", forPost("x2")],
      ]),
    });
    expect(first?.messageIds).toEqual(["u1", "a1", "a2"]);
    expect(first?.products.approvals.map((a) => a.approvalId)).toEqual(["x1", "x2"]);
    expect(second?.messageIds).toEqual(["u2"]);
  });

  it("hides a picture replaced by 'Yeniden üret' and makes the new one in its place", () => {
    const messages = [
      user("u1", 0),
      reply("a1", 0, [text("Tamam.")]),
      pictureMessage("pm1", "ap1", 1, 0),
      user("u2", 5, "başka bir şey"),
      reply("a2", 5, [text("Peki.")]),
    ];
    const regenerated = pictureJob("j9", 1, {
      createdAt: at(6),
      payload: {
        aspectRatio: "9:16",
        approval: { kind: "variant", conversationId: "c1", supersedesId: "ap1" },
      },
    });
    const approvals = new Map([
      ["ap1", approval("ap1", { status: "superseded", regenerateJobId: "j9" })],
    ]);
    const [first, second] = turns({
      messages,
      aliases: [alias("gorsel-1", { messageId: "pm1" })],
      jobs: [regenerated],
      approvals,
    });
    expect(pictures(first).map((c) => c.state)).toEqual(["making"]);
    expect(pictures(second)).toEqual([]);
    // Its replaced card's message is still found by go to message.
    expect(first?.quietMessageIds).toEqual(["pm1"]);
  });

  it("marks a rejected picture with the owner's decision", () => {
    const { messages, aliases, jobs } = fivePictures();
    const approvals = new Map([["ap4", approval("ap4", { status: "rejected" })]]);
    const [turn] = turns({ messages, aliases, jobs, approvals });
    expect(pictures(turn).map((c) => c.decision)).toEqual([null, "rejected", null, null, null]);
  });

  it("follows a post's jobs at its last place only; an earlier place shows it as it is", () => {
    const messages = [
      user("u1", 0, "bir post üret"),
      reply("a1", 0, [contentRef("p1", 1)]),
      user("u2", 5, "başlığı değiştir"),
      reply("a2", 5, [contentRef("p1")]),
    ];
    const design = job({
      id: "g2",
      type: "content.generate",
      contentId: "p1",
      createdAt: at(5, 10),
      payload: { conversationId: "c1", type: "story" },
    });
    const [first, second] = turns({ messages, jobs: [design] });
    expect(posts(first)).toMatchObject([{ live: false, state: "done", version: 1 }]);
    expect(posts(second)).toMatchObject([
      { live: true, state: "making", type: "story", version: null, job: { id: "g2" } },
    ]);
  });

  it("a post's picture job is part of the post's frame, not a picture of its own", () => {
    const messages = [user("u1", 0), reply("a1", 0, [contentRef("p1")])];
    const slot = job({
      id: "img",
      payload: { approval: { kind: "product_image", contentId: "p1", conversationId: "c1" } },
    });
    const [turn] = turns({ messages, jobs: [slot] });
    expect(names(turn?.products.cells ?? [])).toEqual(["p1"]);
    expect(posts(turn)[0]).toMatchObject({ state: "making", job: { id: "img" } });
    expect(turn?.products.jobs).toEqual([]);
  });

  it("names a failed design with its job (Yeniden dene); a finished one is ready", () => {
    const messages = [user("u1", 0), reply("a1", 0, [contentRef("p1"), contentRef("p2")])];
    const jobs = [
      job({ id: "f", type: "content.generate", contentId: "p1", status: "failed" }),
      job({ id: "s", type: "content.generate", contentId: "p2", status: "succeeded" }),
    ];
    const [turn] = turns({ messages, jobs });
    expect(posts(turn).map((c) => [c.contentId, c.state, c.job?.id])).toEqual([
      ["p1", "failed", "f"],
      ["p2", "done", "s"],
    ]);
  });

  it("shows a revised post in the turn that asked for it (its design job names the chat)", () => {
    const messages = [
      user("u1", 0),
      reply("a1", 0, [text("Hazır.")]),
      user("u2", 5, "@post-1 başlığını kısalt"),
      reply("a2", 5, [text("Düzeltiyorum.")]),
    ];
    const revision = job({
      id: "rev",
      type: "content.generate",
      contentId: "p9",
      createdAt: at(5, 20),
      payload: { conversationId: "c1" },
    });
    const [first, second] = turns({ messages, jobs: [revision] });
    expect(posts(first)).toEqual([]);
    expect(posts(second)).toMatchObject([{ contentId: "p9", state: "making", live: true }]);
  });

  it("shows a post revised in a later turn there; where it was made it stays as it is", () => {
    const messages = [
      user("u1", 0, "bir post"),
      reply("a1", 0, [contentRef("p1")]),
      user("u2", 5, "başlığı büyüt"),
      reply("a2", 5, [text("Düzeltiyorum.")]),
    ];
    const design = job({
      id: "d",
      type: "content.generate",
      contentId: "p1",
      status: "succeeded",
      createdAt: at(0, 10),
      payload: { conversationId: "c1" },
    });
    const revision = job({
      id: "rev",
      type: "content.generate",
      contentId: "p1",
      createdAt: at(5, 20),
      payload: { conversationId: "c1", instructions: "başlığı büyüt" },
    });
    // Its first pictures' card stays with the post where they were made.
    const card = approval("x1", { contentId: "p1", kind: "product_image" });
    const withCard = [
      ...messages.slice(0, 2),
      pictureMessage("pm", "x1", 1, 0),
      ...messages.slice(2),
    ];
    const [first, second] = turns({
      messages: withCard,
      jobs: [design, revision],
      approvals: new Map([["x1", card]]),
    });
    expect(posts(first)).toMatchObject([{ contentId: "p1", state: "done", live: false }]);
    expect(first?.products.approvals.map((a) => a.approvalId)).toEqual(["x1"]);
    expect(posts(second)).toMatchObject([
      { contentId: "p1", state: "making", live: true, job: { id: "rev" } },
    ]);
  });

  it("keeps a post where it is when its failed design is tried again later", () => {
    const messages = [
      user("u1", 0, "bir post"),
      reply("a1", 0, [contentRef("p1")]),
      user("u2", 5, "teşekkürler"),
    ];
    const payload = { conversationId: "c1", brief: "kahvaltı" };
    const failed = job({
      id: "f",
      type: "content.generate",
      contentId: "p1",
      status: "failed",
      createdAt: at(0, 10),
      payload,
    });
    const again = job({
      id: "g",
      type: "content.generate",
      contentId: "p1",
      status: "queued",
      createdAt: at(6),
      payload: { ...payload },
    });
    const [first, second] = turns({ messages, jobs: [failed, again] });
    expect(posts(first)).toMatchObject([{ contentId: "p1", state: "queued", job: { id: "g" } }]);
    expect(posts(second)).toEqual([]);
  });

  it("puts a picture tried again ('Yeniden dene') in its failed frame's place", () => {
    const messages = [
      user("u1", 0, "bir görsel"),
      reply("a1", 0, [text("Üretiyorum.")]),
      user("u2", 5, "bu arada"),
    ];
    const failed = pictureJob("f", 1, { status: "failed", error: "Gemini yanıt vermedi" });
    const again = pictureJob("g", 1, { status: "running", createdAt: at(6) });
    const [first, second] = turns({ messages, jobs: [failed, again] });
    expect(pictures(first).map((c) => [c.state, c.job?.id])).toEqual([["making", "g"]]);
    expect(pictures(second)).toEqual([]);
    // A job of no product tried again is one row, where it was asked for.
    const read = job({
      id: "r1",
      type: "product.label_read",
      status: "failed",
      payload: { conversationId: "c1" },
    });
    const reread = { ...read, id: "r2", status: "queued", createdAt: at(6) } as Job;
    const [one, two] = turns({ messages, jobs: [read, reread] });
    expect(one?.products.jobs.map((j) => j.id)).toEqual(["r2"]);
    expect(two?.products.jobs).toEqual([]);
  });

  it("lists the turn's other jobs; jobs of other chats are not here", () => {
    const messages = [user("u1", 0), reply("a1", 0, [text("Etiketi okuyorum.")])];
    const label = job({
      id: "lbl",
      type: "product.label_read",
      payload: { conversationId: "c1" },
    });
    const elsewhere = job({
      id: "x",
      type: "product.label_read",
      payload: { conversationId: "c2" },
    });
    const [turn] = turns({ messages, jobs: [label, elsewhere] });
    expect(turn?.products.jobs.map((j) => j.id)).toEqual(["lbl"]);
  });

  it("puts a post's picture cards in one list with the post", () => {
    const messages = [
      user("u1", 0),
      reply("a1", 0, [contentRef("p1")]),
      pictureMessage("pm", "apx", 2, 0),
    ];
    const approvals = new Map([
      ["apx", approval("apx", { kind: "product_image", contentId: "p1", status: "pending" })],
    ]);
    const [turn] = turns({ messages, approvals });
    expect(names(turn?.products.cells ?? [])).toEqual(["p1"]);
    expect(turn?.products.approvals).toEqual([{ approvalId: "apx", messageId: "pm" }]);
  });
});

describe("the turn model: an accepted plan is one board", () => {
  function accepted(): Plan {
    const p = planFixture([
      { contentId: "p1", date: "2026-11-02" },
      { contentId: "p2", date: "2026-11-05" },
      { contentId: "p3", date: "2026-11-09" },
    ]);
    p.items[0] = {
      ...p.items[0],
      generation: { jobId: "g1", status: "succeeded", error: null },
    } as never;
    p.items[1] = {
      ...p.items[1],
      generation: { jobId: "g2", status: "running", error: null },
    } as never;
    return p;
  }

  it("shows the plan's posts as tiles from the start and counts only what is ready", () => {
    const plan = accepted();
    const messages = [
      user("u1", 0, "aralık planı"),
      reply("a1", 0, [{ type: "plan_proposal", planId: plan.id } as MessagePart]),
      user("u2", 3, "onayla ve üret"),
      reply("a2", 3, [
        { type: "plan_proposal", planId: plan.id } as MessagePart,
        contentRef("p1"),
        text("Üretim başladı."),
      ]),
    ];
    const picture = job({
      id: "pic1",
      payload: { approval: { kind: "product_image", contentId: "p1", conversationId: "c1" } },
    });
    const [first, second] = turns({ messages, plans: [plan], jobs: [picture] });
    // The plan shows once: at its last card, as the board; no card in the replies, no cells.
    expect(first?.products.plans).toEqual([]);
    expect(first?.replies).toEqual([]);
    expect(second?.products.plans.map((p) => p.plan.id)).toEqual(["pl1"]);
    expect(second?.products.cells).toEqual([]);
    expect(
      second?.replies.map((r) => r.kind === "assistant" && r.blocks.map((b) => b.kind)),
    ).toEqual([["text"]]);
    // p1's design is done but its picture is being made: not ready yet.
    expect(second?.products.plans[0]?.tiles.map((t) => t.state)).toEqual([
      "making",
      "making",
      "queued",
    ]);
    // The first reply's only part became the board: go to message still finds it.
    expect(first?.quietMessageIds).toEqual(["a1"]);
  });

  it("keeps a plan that still waits for the owner as its card", () => {
    const plan = { ...accepted(), status: "proposed" } as Plan;
    const messages = [
      user("u1", 0),
      reply("a1", 0, [{ type: "plan_proposal", planId: plan.id } as MessagePart]),
    ];
    const [turn] = turns({ messages, plans: [plan] });
    expect(turn?.products.plans).toEqual([]);
    const blocks = turn?.replies[0]?.kind === "assistant" ? turn.replies[0].blocks : [];
    expect(blocks.map((b) => b.kind)).toEqual(["plan"]);
  });
});

describe("the turn model: the working line", () => {
  const waiting = (jobs: Job[]): ChatItem[] =>
    buildTurns({
      hasState: true,
      conversationId: "c1",
      messages: [
        user("u1", 0),
        reply(
          "a1",
          0,
          [
            {
              type: "tool_step",
              id: "w",
              name: "wait_jobs",
              label: "Üretim bekleniyor…",
              state: "running",
              summary: null,
            },
          ],
          { status: "streaming" },
        ),
      ],
      activeRun: run(),
      jobs,
    });

  it("says nothing while it waits for a production its frames show", () => {
    const turn = turnsOf(waiting([pictureJob("j1", 1)]))[0];
    expect(turn?.working).toBeNull();
    expect(turn && inProgress(turn.products)).toBe(true);
  });

  it("says it waits when nothing of the turn shows the production", () => {
    const turn = turnsOf(waiting([]))[0];
    expect(turn?.working).toMatchObject({ phase: { kind: "step", tool: "wait_jobs" } });
  });
});

describe("frames", () => {
  it("knows a product's shape before it exists", () => {
    expect(frameRatio("9:16")).toBe("9 / 16");
    expect(frameRatio(null, { width: 1536, height: 2752 })).toBe("9 / 16");
    expect(frameRatio(null, { width: 1080, height: 1350 })).toBe("4 / 5");
    expect(frameRatio(null)).toBe("4 / 5");
    expect(typeRatio("story")).toBe("9 / 16");
    expect(typeRatio("reel")).toBe("9 / 16");
    expect(typeRatio("carousel")).toBe("4 / 5");
  });

  it("orders pictures by their first name's number", () => {
    expect(aliasNumber(alias("gorsel-12"))).toBe(12);
    expect(aliasNumber(alias("kapak", { previousAliases: ["gorsel-3"] }))).toBe(3);
    expect(aliasNumber(alias("kapak"))).toBe(Number.POSITIVE_INFINITY);
  });
});
