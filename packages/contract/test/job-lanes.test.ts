import { describe, expect, it } from "vitest";
import {
  decodeMessage,
  JOB_TYPE_LANES,
  JobType,
  jobHoldsSlotWhileWaiting,
  jobLane,
  laneHasRoom,
} from "../src/index.ts";

describe("job lanes (fast lane)", () => {
  it("classifies every job type; long / paid work is heavy, what the owner waits for is light", () => {
    expect(Object.keys(JOB_TYPE_LANES).sort()).toEqual([...JobType.options].sort());
    for (const type of ["content.generate", "brand.analyze"]) expect(jobLane(type)).toBe("heavy");
    // A picture waits on the image model: its own lane, beside the designs.
    expect(jobLane("image.generate")).toBe("image");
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

  it("never gives the last free slot to a job that holds its slot while waiting (C-08)", () => {
    expect(jobHoldsSlotWhileWaiting("chat.turn")).toBe(true);
    for (const type of ["schedule.publish", "content.check", "comments.sync", "content.render"])
      expect(jobHoldsSlotWhileWaiting(type)).toBe(false);
    const lanes = { concurrency: 3, light: 2 };
    // Heavy slots full, one chat running: a second chat would take the last slot.
    expect(laneHasRoom(lanes, { heavy: 3, total: 4 }, "light", true)).toBe(false);
    expect(laneHasRoom(lanes, { heavy: 3, total: 4 }, "light")).toBe(true);
    expect(laneHasRoom(lanes, { heavy: 3, total: 3 }, "light", true)).toBe(true);
    // Idle heavy slots: chats may fill all but one slot.
    expect(laneHasRoom(lanes, { heavy: 0, total: 3 }, "light", true)).toBe(true);
    expect(laneHasRoom(lanes, { heavy: 0, total: 4 }, "light", true)).toBe(false);
    // One light slot, or no lanes: the rule is off (as before).
    expect(laneHasRoom({ concurrency: 3, light: 1 }, { heavy: 3, total: 3 }, "light", true)).toBe(
      true,
    );
    expect(laneHasRoom({ concurrency: 3 }, { heavy: 0, total: 2 }, "light", true)).toBe(true);
  });

  it("accepts job.ack with and without resumed (C-10)", () => {
    const ack = { type: "job.ack", jobId: "job_1", attempt: 2 };
    expect(decodeMessage(JSON.stringify(ack)).ok).toBe(true);
    expect(decodeMessage(JSON.stringify({ ...ack, resumed: true }))).toMatchObject({
      ok: true,
      message: { resumed: true },
    });
    expect(decodeMessage(JSON.stringify({ ...ack, resumed: "yes" })).ok).toBe(false);
  });

  it("accepts hello with and without lightConcurrency", () => {
    const hello = { type: "hello", protocolVersion: 1, workerId: "mac", capabilities: [] };
    expect(decodeMessage(JSON.stringify(hello)).ok).toBe(true);
    const lanes = decodeMessage(JSON.stringify({ ...hello, concurrency: 3, lightConcurrency: 2 }));
    expect(lanes).toMatchObject({ ok: true, message: { lightConcurrency: 2 } });
    expect(decodeMessage(JSON.stringify({ ...hello, lightConcurrency: -1 })).ok).toBe(false);
  });

  it("starts pictures beside full heavy slots, up to the image lane's own limit", () => {
    const lanes = { concurrency: 3, light: 2 };
    // Three designs fill the heavy slots: a picture still starts, a fourth design does not.
    expect(laneHasRoom(lanes, { heavy: 3, total: 3, image: 0 }, "image")).toBe(true);
    expect(laneHasRoom(lanes, { heavy: 3, total: 3, image: 0 }, "heavy")).toBe(false);
    // Running pictures take no heavy or light slot.
    expect(laneHasRoom(lanes, { heavy: 2, total: 5, image: 3 }, "heavy")).toBe(true);
    expect(laneHasRoom(lanes, { heavy: 3, total: 7, image: 4 }, "image")).toBe(false);
    // A worker without lanes keeps one shared pool.
    expect(laneHasRoom({ concurrency: 1 }, { heavy: 1, total: 1, image: 0 }, "image")).toBe(false);
  });
});
