// A producing turn's task list (2026-12-10, Burak: "Claude Code'daki görev listesi kartı gibi"):
// one card per turn that makes something, its title in plain words with the right type name, one
// step at work at a time, and the production step rows and the decided permission inside it.
import type { ConsentPart, Job, Message, MessagePart, ToolStepPart } from "@studio/contract";
import { describe, expect, it } from "vitest";
import { taskTitle } from "../../src/renderer/lib/turn-tasks.ts";
import { buildTurns, type Turn, type TurnsInput, turnsOf } from "../../src/renderer/lib/turns.ts";
import { jobTitle } from "../../src/shared/notices.ts";
import { alias, message, run, text } from "./fixtures.ts";

const at = (minute: number, second = 0) =>
  `2026-12-10T10:${String(minute).padStart(2, "0")}:${String(second).padStart(2, "0")}.000Z`;

const step = (id: string, name: string, label: string, summary: string | null = null) =>
  ({ type: "tool_step", id, name, label, state: "done", summary }) as ToolStepPart;

const consent = (tool: string, state: ConsentPart["state"]): ConsentPart => ({
  type: "consent",
  consentId: `k-${tool}`,
  tool,
  title: "AI görsel üret (ücretli)",
  detail: null,
  state,
  decidedAt: state === "pending" ? null : at(0, 20),
});

const user = (id: string, minute: number, words = "hadi") =>
  message(id, "user", [text(words)], { createdAt: at(minute) });

const reply = (id: string, minute: number, parts: MessagePart[], over: Partial<Message> = {}) =>
  message(id, "assistant", parts, { createdAt: at(minute, 5), ...over });

function job(over: Partial<Job> & { id: string }): Job {
  return {
    type: "image.generate",
    status: "running",
    payload: { conversationId: "c1" },
    brandId: "b1",
    createdAt: at(0, 30),
    updatedAt: at(0, 30),
    ...over,
  } as Job;
}

/** A picture asked on its own (generate_ai_image), variant `index` of `count`. */
const picture = (id: string, index: number, count: number, over: Partial<Job> = {}) =>
  job({
    id,
    payload: {
      aspectRatio: "9:16",
      approval: { kind: "variant", conversationId: "c1" },
      variant: { index, count },
    },
    ...over,
  });

/** A post's design (generate_post / revise_post) and its later jobs. */
const design = (id: string, contentId: string, over: Partial<Job> = {}) =>
  job({
    id,
    type: "content.generate",
    contentId,
    payload: { conversationId: "c1", type: "story" },
    ...over,
  });

function turns(input: Omit<TurnsInput, "hasState">): Turn[] {
  return turnsOf(buildTurns({ hasState: true, conversationId: "c1", ...input }));
}

const steps = (turn: Turn | undefined) => turn?.tasks?.steps.map((s) => `${s.state} ${s.label}`);
const kinds = (turn: Turn | undefined) =>
  turn?.replies.flatMap((r) =>
    r.kind === "assistant"
      ? r.blocks.map((b) => (b.kind === "steps" ? `steps: ${b.group.summary}` : b.kind))
      : [],
  );

/** "2 görsel üret": the permission, the tool's row, then the pictures as they come. */
function twoPictures(jobs: Job[], decided: ConsentPart["state"] = "allowed") {
  const messages = [
    user("u1", 0, "2 tane story görseli üret"),
    reply("a1", 0, [
      step("s0", "list_products", "Ürünler listelendi", "17 ürün"),
      step("s1", "generate_ai_image", "AI görsel üretimi kuyruğa alındı", "2 AI görsel işi"),
      consent("generate_ai_image", decided),
      text("İki görsel üretiyorum."),
    ]),
  ];
  return turns({ messages, jobs });
}

describe("a producing turn's task card", () => {
  it("tells lone pictures being made: the permission given, one step at work with its count", () => {
    const [turn] = twoPictures([
      picture("p1", 1, 2, { status: "succeeded", output: { assetId: "x1" } }),
      picture("p2", 2, 2),
    ]);
    expect(turn?.tasks?.title).toBe("2 görsel üretiliyor");
    expect(turn?.tasks?.finished).toBe(false);
    expect(steps(turn)).toEqual(["done İzin verildi", "running 2 görsel üretiliyor · 1/2"]);
    expect(turn?.tasks?.steps[1]?.job?.id).toBe("p2");
    // The production row and the permission's line are the card's; other steps stay.
    expect(kinds(turn)).toEqual(["steps: Ürünler listelendi", "text"]);
  });

  it("says the pictures wait in line when nothing of them started", () => {
    const [turn] = twoPictures([
      picture("p1", 1, 2, { status: "queued" }),
      picture("p2", 2, 2, { status: "queued" }),
    ]);
    expect(steps(turn)).toEqual(["done İzin verildi", "running 2 görsel sırada · 0/2"]);
    // A frame's place tells the name it will get: hover shows it while it is still made.
    expect(
      turn?.products.cells.map((c) => (c.kind === "picture" ? c.expectedAlias : null)),
    ).toEqual(["gorsel-1", "gorsel-2"]);
    expect(turn?.tasks?.steps[1]?.waiting).toBe(true);
  });

  it("ends in the past tense with every step done", () => {
    const [turn] = twoPictures([
      picture("p1", 1, 2, { status: "succeeded", output: { assetId: "x1" } }),
      picture("p2", 2, 2, { status: "succeeded", output: { assetId: "x2" } }),
    ]);
    expect(turn?.tasks).toMatchObject({ title: "2 görsel üretildi", finished: true });
    expect(steps(turn)).toEqual(["done İzin verildi", "done 2 görsel üretildi"]);
  });

  it("shows a failed picture with its job (Yeniden dene); nothing made: the title says so", () => {
    const [turn] = twoPictures([
      picture("p1", 1, 2, { status: "failed", error: "Gemini yanıt vermedi" }),
      picture("p2", 2, 2, { status: "failed", error: "Gemini yanıt vermedi" }),
    ]);
    expect(turn?.tasks).toMatchObject({ title: "2 görsel üretilemedi", failed: true });
    expect(steps(turn)).toEqual(["done İzin verildi", "failed 2 görsel üretilemedi"]);
    expect(turn?.tasks?.steps[1]?.job?.id).toBe("p1");
  });

  it("is the same card, finished, when the chat is opened again (only its messages)", () => {
    const messages = [
      user("u1", 0, "2 görsel"),
      reply("a1", 0, [
        step("s1", "generate_ai_image", "AI görsel üretimi kuyruğa alındı", "2 AI görsel işi"),
        consent("generate_ai_image", "allowed"),
      ]),
      ...["pm1", "pm2"].map((id, i) =>
        message(
          id,
          "assistant",
          [text("Görsel geldi."), { type: "approval_request", approvalId: `ap${i}` }],
          {
            runId: null,
            createdAt: at(1, i),
          },
        ),
      ),
    ];
    const aliases = ["pm1", "pm2"].map((id, i) => alias(`gorsel-${i + 1}`, { messageId: id }));
    const [turn] = turns({ messages, aliases });
    expect(turn?.tasks?.title).toBe("2 görsel üretildi");
    expect(steps(turn)).toEqual(["done İzin verildi", "done 2 görsel üretildi"]);
    // Nothing of the reply is left on its own: it is the card's.
    expect(turn?.replies).toEqual([]);
  });

  it("tells a story's stages: one at work, the ones to come as next", () => {
    const messages = (parts: MessagePart[] = []) => [
      user("u1", 0, "regaip kandili için story"),
      reply("a1", 0, [
        step("s1", "generate_post", "Post üretimi kuyruğa alındı", "Regaip Kandili · 1 iş"),
        consent("generate_post", "allowed"),
        { type: "content_ref", contentId: "c9", version: null, note: null },
        ...parts,
      ]),
    ];
    const [designing] = turns({ messages: messages(), jobs: [design("d", "c9")] });
    expect(designing?.tasks?.title).toBe("Story hazırlanıyor");
    expect(steps(designing)).toEqual([
      "done İzin verildi",
      "running Tasarım",
      "pending Görsel",
      "pending Yerleştirme",
    ]);
    const designed = design("d", "c9", { status: "succeeded" });
    const picturing = picture("i", 1, 1, {
      payload: { approval: { kind: "product_image", contentId: "c9" } },
    });
    const [second] = turns({ messages: messages(), jobs: [designed, picturing] });
    expect(steps(second)).toEqual([
      "done İzin verildi",
      "done Tasarım",
      "running Görsel",
      "pending Yerleştirme",
    ]);
    const done = (j: Job) => ({ ...j, status: "succeeded" }) as Job;
    const placing = job({ id: "pl", type: "canvas.apply", contentId: "c9", status: "succeeded" });
    const checks = job({ id: "k", type: "content.check", contentId: "c9", status: "succeeded" });
    // The design's own checks ran before the picture: they wait under it, not done above it.
    const [early] = turns({ messages: messages(), jobs: [designed, checks, picturing] });
    expect(steps(early)).toEqual([
      "done İzin verildi",
      "done Tasarım",
      "running Görsel",
      "pending Yerleştirme",
      "pending Kontroller",
    ]);
    const [ready] = turns({
      messages: messages(),
      jobs: [designed, done(picturing), placing, checks],
    });
    expect(ready?.tasks).toMatchObject({ title: "Story hazırlandı", finished: true });
    expect(steps(ready)).toEqual([
      "done İzin verildi",
      "done Tasarım",
      "done Görsel",
      "done Yerleştirme",
      "done Kontroller",
    ]);
  });

  it("names a post's picture split into layers 'Katmanlar'", () => {
    const messages = [
      user("u1", 0, "kurban bayramı postu"),
      reply("a1", 0, [
        step("s1", "generate_post", "Post üretimi kuyruğa alındı"),
        { type: "content_ref", contentId: "c7", version: null, note: null },
      ]),
    ];
    const post = { conversationId: "c1", type: "post" };
    const designed = design("d", "c7", { status: "succeeded", payload: post });
    const layers = job({
      id: "ly",
      type: "image.layers",
      contentId: "c7",
      payload: { sourceAssetId: "a1", contentId: "c7" },
      createdAt: at(2),
      updatedAt: at(2),
    });
    const [splitting] = turns({ messages, jobs: [designed, layers] });
    expect(steps(splitting)).toEqual(["done Tasarım", "running Katmanlar"]);
    const [split] = turns({ messages, jobs: [designed, { ...layers, status: "succeeded" }] });
    expect(steps(split)).toEqual(["done Tasarım", "done Katmanlar"]);
  });

  it("names an area of a post's picture redrawn 'Düzeltme'", () => {
    const messages = [
      user("u1", 0, "kurban bayramı postu"),
      reply("a1", 0, [
        step("s1", "generate_post", "Post üretimi kuyruğa alındı"),
        { type: "content_ref", contentId: "c7", version: null, note: null },
      ]),
    ];
    const post = { conversationId: "c1", type: "post" };
    const designed = design("d", "c7", { status: "succeeded", payload: post });
    const edit = job({
      id: "ed",
      type: "image.edit",
      contentId: "c7",
      payload: { baseAssetId: "a1", maskAssetId: "m1", prompt: "x", contentId: "c7" },
      createdAt: at(2),
      updatedAt: at(2),
    });
    const [editing] = turns({ messages, jobs: [designed, edit] });
    expect(steps(editing)).toEqual(["done Tasarım", "running Düzeltme"]);
    const [edited] = turns({ messages, jobs: [designed, { ...edit, status: "succeeded" }] });
    expect(steps(edited)).toEqual(["done Tasarım", "done Düzeltme"]);
    // The post editor's other tools are named by their mode; several at once "Görsel araçları".
    const bg = { ...edit, payload: { mode: "remove-background", baseAssetId: "a1" } };
    const [removing] = turns({ messages, jobs: [designed, bg] });
    expect(steps(removing)).toEqual(["done Tasarım", "running Arka plan"]);
    const up = { ...edit, id: "up", payload: { mode: "upscale", baseAssetId: "a1" } };
    const [both] = turns({
      messages,
      jobs: [designed, { ...bg, status: "succeeded" }, { ...up, status: "succeeded" }],
    });
    expect(steps(both)).toEqual(["done Tasarım", "done Görsel araçları"]);
    expect(jobTitle(bg)).toBe("Arka plan kaldırma");
    expect(jobTitle(up)).toBe("Görsel büyütme");
    expect(jobTitle(edit)).toBe("Alan düzeltme");
  });

  it("counts variants per stage ('Tasarım · 2/3') and never spins twice", () => {
    const refs = ["v1", "v2", "v3"].map(
      (id): MessagePart => ({ type: "content_ref", contentId: id, version: null, note: null }),
    );
    const messages = [
      user("u1", 0, "3 varyant post"),
      reply("a1", 0, [step("s1", "generate_post", "Post üretimi kuyruğa alındı"), ...refs]),
    ];
    const post = { conversationId: "c1", type: "post" };
    const jobs = [
      design("d1", "v1", { status: "succeeded", payload: post }),
      design("d2", "v2", { status: "succeeded", payload: post }),
      design("d3", "v3", { payload: post }),
      job({ id: "k1", type: "content.check", contentId: "v1" }),
    ];
    const [turn] = turns({ messages, jobs });
    expect(turn?.tasks?.title).toBe("3 post hazırlanıyor");
    expect(steps(turn)).toEqual(["running Tasarım · 2/3", "pending Kontroller"]);
    expect(turn?.tasks?.steps.filter((s) => s.state === "running")).toHaveLength(1);
  });

  it("tells a revision as one: 'Post düzeltiliyor', then 'düzeltildi'", () => {
    const messages = [
      user("u1", 0, "başlığı büyüt"),
      reply("a1", 0, [
        step("s1", "revise_post", "Düzeltme kuyruğa alındı"),
        { type: "content_ref", contentId: "c9", version: null, note: null },
      ]),
    ];
    const revision = design("r", "c9", { payload: { conversationId: "c1", type: "post" } });
    const [turn] = turns({ messages, jobs: [revision] });
    expect(turn?.tasks?.title).toBe("Post düzeltiliyor");
    expect(steps(turn)).toEqual(["running Düzeltme"]);
    const [done] = turns({ messages, jobs: [{ ...revision, status: "succeeded" } as Job] });
    expect(done?.tasks?.title).toBe("Post düzeltildi");
  });

  it("drops the picture's steps when the paid permission was not given", () => {
    const messages = [
      user("u1", 0, "bir story"),
      reply("a1", 0, [
        step("s1", "generate_post", "Post üretimi kuyruğa alındı"),
        consent("generate_post", "denied"),
        { type: "content_ref", contentId: "c9", version: null, note: null },
      ]),
    ];
    const [turn] = turns({ messages, jobs: [design("d", "c9")] });
    expect(steps(turn)).toEqual(["skipped İzin verilmedi", "running Tasarım"]);
  });

  it("is not there for a turn that makes nothing, a post only shown again, or a plan's board", () => {
    const [chat] = turns({
      messages: [user("u1", 0, "selam"), reply("a1", 0, [text("Merhaba!")])],
    });
    expect(chat?.tasks).toBeNull();
    const [shown] = turns({
      messages: [
        user("u1", 0, "şu postu göster"),
        reply("a1", 0, [
          step("s1", "view_post", "Posta bakıldı"),
          { type: "content_ref", contentId: "c9", version: 2, note: null },
        ]),
      ],
    });
    expect(shown?.tasks).toBeNull();
  });

  it("leaves a permission that waits for its answer where it is", () => {
    const [turn] = turns({
      messages: [
        user("u1", 0, "görsel üret"),
        reply(
          "a1",
          0,
          [
            step("s1", "generate_ai_image", "AI görsel izni soruluyor"),
            consent("generate_ai_image", "pending"),
          ],
          {
            status: "streaming",
          },
        ),
      ],
      activeRun: run(),
    });
    // Nothing is queued before the answer: no card, the permission card itself.
    expect(turn?.tasks).toBeNull();
    expect(kinds(turn)).toContain("consent");
  });

  it("keeps the working line, without a '›' to rows the card tells", () => {
    const running = {
      ...step("s1", "generate_post", "Post üretimi başlatılıyor…"),
      state: "running",
    } as ToolStepPart;
    const [turn] = turns({
      messages: [
        user("u1", 0, "bir story"),
        reply(
          "a1",
          0,
          [running, { type: "content_ref", contentId: "c9", version: null, note: null }],
          {
            status: "streaming",
          },
        ),
      ],
      jobs: [design("d", "c9", { status: "queued" })],
      activeRun: run(),
    });
    expect(turn?.tasks?.steps.map((s) => s.state)).toEqual(["running"]);
    expect(turn?.working).toMatchObject({
      phase: { kind: "step", tool: "generate_post" },
      groupKey: null,
    });
  });

  it("words a title by what is made", () => {
    const subject = (posts: (string | null)[], pictures = 0, revision = false) => ({
      posts: posts.map((type, i) => ({ contentId: `c${i}`, type: type as never, failed: false })),
      pictures,
      picturesFailed: 0,
      revision,
    });
    expect(taskTitle(subject([], 1), false)).toBe("Görsel üretiliyor");
    expect(taskTitle(subject(["story", "story", "story"]), false)).toBe("3 story hazırlanıyor");
    expect(taskTitle(subject(["reel"]), true)).toBe("Reels hazırlandı");
    expect(taskTitle(subject(["post", "story"]), true)).toBe("2 içerik hazırlandı");
    expect(taskTitle(subject([null], 2), false)).toBe("Post ve 2 görsel hazırlanıyor");
    expect(taskTitle(subject(["story"], 0, true), true)).toBe("Story düzeltildi");
  });
});
