// The demo's clock: one script step every `stepMs / speed` (1× = 2 s). Agent steps go to the
// engine (streamed text in chunks inside the step); user steps are played on screen by the
// autopilot, or by the engine when their control is not there. Durdur stops the clock; Baştan
// oynat starts a fresh engine (and so a fresh conversation).
import { type Pilot, playOnScreen } from "./autopilot.ts";
import { DemoEngine } from "./engine.ts";
import { DEMO_SCRIPT, type DemoScript, type DemoStep, USER_STEPS } from "./script.ts";

export type DemoSpeed = 0.5 | 1 | 2;

export interface PlayerSnapshot {
  engine: DemoEngine;
  /** Steps played so far (0 … steps.length). */
  index: number;
  total: number;
  playing: boolean;
  finished: boolean;
  speed: DemoSpeed;
  /** Bumped by Baştan oynat (a new engine: views remount). */
  generation: number;
  /** User steps that could not be played on screen and went through the engine. */
  fallbacks: number;
}

export interface PlayerOptions {
  script?: DemoScript;
  /** The demo's chat element (the autopilot's root). */
  root?: () => HTMLElement | null;
  now?: () => number;
}

export class DemoPlayer {
  private engineValue: DemoEngine;
  private index = 0;
  private playing = false;
  private speed: DemoSpeed = 1;
  private generation = 0;
  private fallbacks = 0;
  private timers = new Set<ReturnType<typeof setTimeout>>();
  private listeners = new Set<() => void>();
  private snapshotValue: PlayerSnapshot;
  readonly script: DemoScript;

  constructor(private readonly options: PlayerOptions = {}) {
    this.script = options.script ?? DEMO_SCRIPT;
    this.engineValue = new DemoEngine(this.script, options.now);
    this.snapshotValue = this.makeSnapshot();
  }

  get engine(): DemoEngine {
    return this.engineValue;
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  getSnapshot = (): PlayerSnapshot => this.snapshotValue;

  private makeSnapshot(): PlayerSnapshot {
    return {
      engine: this.engineValue,
      index: this.index,
      total: this.script.steps.length,
      playing: this.playing,
      finished: this.index >= this.script.steps.length,
      speed: this.speed,
      generation: this.generation,
      fallbacks: this.fallbacks,
    };
  }

  private emit(): void {
    this.snapshotValue = this.makeSnapshot();
    for (const l of this.listeners) l();
  }

  private get stepMs(): number {
    return this.script.stepMs / this.speed;
  }

  private later(ms: number, fn: () => void): void {
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      fn();
    }, ms);
    this.timers.add(timer);
  }

  private clearTimers(): void {
    for (const t of this.timers) clearTimeout(t);
    this.timers.clear();
  }

  play(): void {
    if (this.playing || this.index >= this.script.steps.length) return;
    this.playing = true;
    this.emit();
    this.later(this.stepMs, () => this.tick());
  }

  stop(): void {
    if (!this.playing) return;
    this.playing = false;
    this.clearTimers();
    this.emit();
  }

  /** One step by hand (the chat lab), the clock stopped. */
  step(): void {
    if (this.playing) this.stop();
    const step = this.script.steps[this.index];
    if (!step) return;
    this.index += 1;
    this.playStep(step);
    this.emit();
  }

  /** A fresh conversation from the first step; `autoplay` false leaves it at step 0. */
  restart(autoplay = true): void {
    this.clearTimers();
    this.playing = false;
    this.index = 0;
    this.fallbacks = 0;
    this.generation += 1;
    this.engineValue = new DemoEngine(this.script, this.options.now);
    this.emit();
    if (autoplay) this.play();
  }

  setSpeed(speed: DemoSpeed): void {
    this.speed = speed;
    this.emit();
  }

  dispose(): void {
    this.clearTimers();
    this.playing = false;
    this.listeners.clear();
  }

  private tick(): void {
    if (!this.playing) return;
    const step = this.script.steps[this.index];
    if (!step) {
      this.playing = false;
      this.emit();
      return;
    }
    this.index += 1;
    this.playStep(step);
    if (this.index >= this.script.steps.length) this.playing = false;
    this.emit();
    if (this.playing) this.later(this.stepMs, () => this.tick());
  }

  private playStep(step: DemoStep): void {
    const engine = this.engineValue;
    if (step.do === "stream") {
      const chunks = Math.max(1, step.chunks ?? 4);
      const size = Math.ceil(step.text.length / chunks);
      const span = this.stepMs * 0.8;
      for (let i = 0; i < chunks; i++) {
        const piece = step.text.slice(i * size, (i + 1) * size);
        if (i === 0) engine.streamText(step.key, piece);
        else this.later((span * i) / chunks, () => engine.streamText(step.key, piece));
      }
      return;
    }
    if (!USER_STEPS.has(step.do)) {
      engine.playAgentStep(step);
      return;
    }
    const pilot: Pilot = {
      root: () => this.options.root?.() ?? null,
      later: (ms, fn) => this.later(ms, fn),
      fallback: () => {
        this.fallbacks += 1;
        engine.playUserStep(step);
        this.emit();
      },
      optionLabels: (ids) => optionLabels(engine, ids),
      cardMessage: (approvalId) => {
        try {
          return engine.approval(approvalId).messageId;
        } catch {
          return null;
        }
      },
      cardTitle: (approvalId) => {
        try {
          const contentId = engine.approval(approvalId).contentId;
          return contentId ? engine.content(contentId).title : null;
        } catch {
          return null;
        }
      },
      jobPost: (jobId) => engine.jobList().find((j) => j.id === jobId)?.contentId ?? null,
      script: this.script,
    };
    if (!playOnScreen(step, pilot, this.stepMs)) pilot.fallback();
  }
}

/** The labels of option ids in the conversation's open question card. */
function optionLabels(engine: DemoEngine, ids: readonly string[]): string[] {
  for (const message of [...engine.current.messages].reverse()) {
    for (const part of message.parts) {
      if (part.type !== "question" || part.answer !== null) continue;
      const labels = ids.flatMap((id) => {
        const option = part.options.find((o) => o.id === id);
        return option ? [option.label] : [];
      });
      if (labels.length > 0) return labels;
    }
  }
  return [];
}
