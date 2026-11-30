import { ApiError } from "@studio/contract";
import { describe, expect, it } from "vitest";
import type { StudioApi } from "../src/api.ts";
import { isRunRequeued, RunClosedError, TurnWriter } from "../src/chat/writer.ts";

/*
 * 2026-11-30: a chat turn waiting on its jobs (wait_jobs) lost its lease while the Mac was busy;
 * the hub requeued the turn's job and gave it back to the same worker (a resumed dispatch, the
 * turn goes on), but the API had put the run back to "queued", so the next write answered
 * "run … has not been started; call start first" and the live turn failed ("Tur tamamlanamadı").
 * The writer now starts the run again under the same attempt and writes once more.
 */

const notStarted = () =>
  new ApiError(
    "/api/worker/runs/run_1/ops: run run_1 has not been started; call start first",
    409,
    "conflict",
  );

function fakeApi(opsErrors: Error[]) {
  const calls: string[] = [];
  const api = {
    client: {
      workerTurns: {
        ops: async (_runId: string, body: { attempt: number }) => {
          calls.push(`ops:${body.attempt}`);
          const error = opsErrors.shift();
          if (error) throw error;
          return { message: { id: "m1", parts: [] } };
        },
        start: async (runId: string, attempt: number) => {
          calls.push(`start:${runId}:${attempt}`);
          return {};
        },
      },
    },
  } as unknown as StudioApi;
  return { api, calls };
}

describe("tur: işi yeniden kuyruğa alınan çalışma", () => {
  it("yazma 'has not been started' alırsa çalışmayı aynı denemeyle yeniden başlatıp yazar", async () => {
    const { api, calls } = fakeApi([notStarted()]);
    const writer = new TurnWriter({ api, runId: "run_1", attempt: 1, retryDelayMs: 1 });
    await writer.setPart({ type: "text", text: "Merhaba" });
    expect(calls).toEqual(["ops:1", "start:run_1:1", "ops:1"]);
  });

  it("yeniden başlattıktan sonra yine reddedilirse bir kez dener, döngüye girmez", async () => {
    const { api, calls } = fakeApi([notStarted(), notStarted()]);
    const writer = new TurnWriter({ api, runId: "run_1", attempt: 1, retryDelayMs: 1 });
    await expect(writer.setPart({ type: "text", text: "x" })).rejects.toThrow(/not been started/);
    expect(calls).toEqual(["ops:1", "start:run_1:1", "ops:1"]);
  });

  it("kapanmış çalışma (invalid_transition) eskisi gibi RunClosedError; başka 409 yeniden başlatmaz", async () => {
    const closed = fakeApi([new ApiError("run run_1 is failed", 409, "invalid_transition")]);
    const w1 = new TurnWriter({ api: closed.api, runId: "run_1", attempt: 1, retryDelayMs: 1 });
    await expect(w1.setPart({ type: "text", text: "x" })).rejects.toBeInstanceOf(RunClosedError);
    expect(closed.calls).toEqual(["ops:1"]);
    expect(isRunRequeued(new ApiError("stale attempt 1", 409, "conflict"))).toBe(false);
    expect(isRunRequeued(notStarted())).toBe(true);
  });
});
