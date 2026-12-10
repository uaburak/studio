// The chat's telling of a production (2026-12-10): one post asked for is one post made in the
// step summary, and a post's jobs are one frame that is ready only when all of them ended.
import type { Job, MessagePart, ToolStepPart } from "@studio/contract";
import { describe, expect, it } from "vitest";
import { stepSummary } from "../../src/renderer/lib/transcript.ts";
import { buildTurns, type PostCell, turnsOf } from "../../src/renderer/lib/turns.ts";
import { message, text } from "./fixtures.ts";

const T = "2026-12-10T07:09:00.000Z";
const job = (over: Partial<Job> & { id: string; type: Job["type"] }): Job =>
  ({
    status: "succeeded",
    brandId: "b1",
    createdAt: T,
    updatedAt: new Date().toISOString(),
    startedAt: T,
    payload: {},
    ...over,
  }) as Job;
const step = (id: string, name: string): ToolStepPart =>
  ({ type: "tool_step", id, name, label: "x", state: "done", summary: null }) as ToolStepPart;

function postOf(jobs: Job[]): PostCell | undefined {
  const ref: MessagePart = { type: "content_ref", contentId: "p1", version: null, note: null };
  const [turn] = turnsOf(
    buildTurns({
      hasState: true,
      conversationId: "c1",
      messages: [
        message("u1", "user", [text("bir post")], { createdAt: T }),
        message("a1", "assistant", [ref], { createdAt: T }),
      ],
      jobs,
    }),
  );
  const cell = turn?.products.cells[0];
  return cell?.kind === "post" ? cell : undefined;
}

describe("the chat's production", () => {
  it("does not count a step's own sub-step as a second post", () => {
    expect(stepSummary([step("4-3", "generate_post"), step("4-3-image", "generate_post")])).toBe(
      "1 post oluşturdu",
    );
    expect(stepSummary([step("4-3", "generate_post"), step("5-4", "generate_post")])).toBe(
      "2 post oluşturdu",
    );
  });

  it("keeps a post being made until its picture is placed and its checks ended", () => {
    const design = job({ id: "g1", type: "content.generate", contentId: "p1" });
    const session = job({ id: "s1", type: "canvas.session", contentId: "p1" });
    const checks = job({ id: "k1", type: "content.check", contentId: "p1", status: "queued" });
    const picture = job({
      id: "i1",
      type: "image.generate",
      status: "running",
      payload: { approval: { contentId: "p1" } },
    });
    expect(postOf([design, session, checks, picture])).toMatchObject({
      state: "making",
      job: { id: "i1" },
    });
    const placed = { ...picture, status: "succeeded" } as Job;
    expect(postOf([design, session, checks, placed])?.state).toBe("making");
    const checked = { ...checks, status: "succeeded" } as Job;
    expect(postOf([design, session, checked, placed])?.state).toBe("done");
    // Only waiting (the Mac is closed): in line, the grey frame.
    expect(postOf([{ ...design, status: "queued" } as Job])?.state).toBe("queued");
  });
});
