// The chat's telling of a production (2026-12-10): one post asked for is one post made in the
// step summary, and a post's jobs read as one row that is "hazır" only when all of them ended.
import type { Job } from "@studio/contract";
import { describe, expect, it } from "vitest";
import { postProductions, postWorking } from "../../src/renderer/lib/job-follow.ts";
import { stepSummary, type ToolStepPart } from "../../src/renderer/lib/transcript.ts";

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

describe("the chat's production", () => {
  it("does not count a step's own sub-step as a second post", () => {
    expect(stepSummary([step("4-3", "generate_post"), step("4-3-image", "generate_post")])).toBe(
      "1 post oluşturdu",
    );
    expect(stepSummary([step("4-3", "generate_post"), step("5-4", "generate_post")])).toBe(
      "2 post oluşturdu",
    );
  });

  it("tells a post's jobs as one production, at work until its picture is placed", () => {
    const design = job({ id: "g1", type: "content.generate", contentId: "p1" });
    const session = job({
      id: "s1",
      type: "canvas.session",
      contentId: "p1",
      createdAt: "2026-12-10T07:09:05.000Z",
    });
    const checks = job({
      id: "k1",
      type: "content.check",
      contentId: "p1",
      createdAt: "2026-12-10T07:09:10.000Z",
    });
    const picture = job({
      id: "i1",
      type: "image.generate",
      status: "running",
      createdAt: "2026-12-10T07:09:20.000Z",
      progressMessage: "2. deneme üretiliyor",
      payload: { approval: { contentId: "p1" } },
    });
    const during = postProductions([picture, checks, session, design], null, Date.now());
    expect(during.others).toEqual([]);
    expect(during.posts).toHaveLength(1);
    const post = during.posts[0];
    expect(post?.first.id).toBe("g1");
    // The canvas session is plumbing: not a stage.
    expect(post?.stages.map((s) => s.label)).toEqual(["Tasarım", "Kontroller", "Görsel"]);
    expect(post?.kind).toBe("running");
    expect(post?.line).toBe("Görsel üretiliyor");
    expect(postWorking([picture, checks, session, design], "p1")).toBe(true);

    const done = { ...picture, status: "succeeded", output: { attempts: [1, 2, 3] } } as Job;
    const after = postProductions([done, checks, session, design], null, Date.now());
    expect(after.posts[0]?.kind).toBe("done");
    expect(after.posts[0]?.line).toBe("hazır");
    expect(after.posts[0]?.stages.find((s) => s.key === "picture")?.detail).toBe("3 denemede");
    expect(postWorking([done, checks, session, design], "p1")).toBe(false);
  });
});
