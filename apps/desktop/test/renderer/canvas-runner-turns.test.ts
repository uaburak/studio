import { describe, expect, it } from "vitest";
import { TurnQueue } from "../../src/renderer/features/canvas-runner/turns.ts";

const tick = () => new Promise((r) => setTimeout(r, 0));

describe("the canvas runner page's turns", () => {
  it("runs jobs one at a time, in the order they came", async () => {
    const turns = new TurnQueue();
    const log: string[] = [];
    const job = async (name: string, steps: number) => {
      const release = await turns.acquire();
      log.push(`${name} start`);
      for (let i = 0; i < steps; i++) await tick();
      log.push(`${name} end`);
      release();
    };
    await Promise.all([job("a", 3), job("b", 1), job("c", 2)]);
    expect(log).toEqual(["a start", "a end", "b start", "b end", "c start", "c end"]);
  });

  it("a long job hands its turn to the calls that came meanwhile, then goes on", async () => {
    const turns = new TurnQueue();
    const log: string[] = [];
    let release = await turns.acquire();
    log.push("import post 1");
    // A design session's call arrives while the import holds the page.
    const call = (async () => {
      const r = await turns.acquire();
      log.push("session call");
      r();
    })();
    await tick();
    expect(log).toEqual(["import post 1"]);
    // Between posts: give the turn away and queue again behind the call.
    release();
    release = await turns.acquire();
    log.push("import post 2");
    release();
    await call;
    expect(log).toEqual(["import post 1", "session call", "import post 2"]);
  });

  it("a release twice is harmless", async () => {
    const turns = new TurnQueue();
    const first = await turns.acquire();
    first();
    first();
    const second = await turns.acquire();
    const third = turns.acquire();
    let got = false;
    void third.then(() => {
      got = true;
    });
    await tick();
    expect(got).toBe(false);
    second();
    await third;
    expect(got).toBe(true);
  });
});
