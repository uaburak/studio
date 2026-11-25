import { describe, expect, it } from "vitest";
import { decodeMessage, JOB_TYPE_LANES, JobType, jobLane, laneHasRoom } from "../src/index.ts";

describe("job lanes (fast lane)", () => {
  it("classifies every job type; long / paid work is heavy, what the owner waits for is light", () => {
    expect(Object.keys(JOB_TYPE_LANES).sort()).toEqual([...JobType.options].sort());
    for (const type of ["content.generate", "image.generate", "brand.analyze"])
      expect(jobLane(type)).toBe("heavy");
    for (const type of [
      "chat.turn",
      "schedule.publish",
      "content.check",
      "media.analyze",
      "insights.sync",
      "comments.sync",
      "comments.suggest",
      "content.details",
      "tool.install",
      "demo.echo",
    ])
      expect(jobLane(type)).toBe("light");
    // Unknown types never take a reserved light slot.
    expect(jobLane("video.future")).toBe("heavy");
  });

  it("counts slots the same way for the hub and the worker", () => {
    const lanes = { concurrency: 3, light: 2 };
    expect(laneHasRoom(lanes, { heavy: 3, total: 3 }, "light")).toBe(true);
    expect(laneHasRoom(lanes, { heavy: 3, total: 4 }, "heavy")).toBe(false);
    expect(laneHasRoom(lanes, { heavy: 3, total: 5 }, "light")).toBe(false);
    expect(laneHasRoom(lanes, { heavy: 0, total: 5 }, "light")).toBe(false);
    expect(laneHasRoom(lanes, { heavy: 2, total: 4 }, "heavy")).toBe(true);
    // No light slots: one shared pool, as before.
    for (const light of [undefined, 0]) {
      expect(laneHasRoom({ concurrency: 3, light }, { heavy: 0, total: 2 }, "heavy")).toBe(true);
      expect(laneHasRoom({ concurrency: 3, light }, { heavy: 0, total: 3 }, "light")).toBe(false);
    }
  });

  it("accepts hello with and without lightConcurrency", () => {
    const hello = { type: "hello", protocolVersion: 1, workerId: "mac", capabilities: [] };
    expect(decodeMessage(JSON.stringify(hello)).ok).toBe(true);
    const lanes = decodeMessage(JSON.stringify({ ...hello, concurrency: 3, lightConcurrency: 2 }));
    expect(lanes).toMatchObject({ ok: true, message: { lightConcurrency: 2 } });
    expect(decodeMessage(JSON.stringify({ ...hello, lightConcurrency: -1 })).ok).toBe(false);
  });
});
