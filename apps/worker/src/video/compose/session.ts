/**
 * A locked Chromium page for one composition (A5). The model's timeline code runs here, so:
 *
 * - its own headless Chromium process (Playwright's, same binary and flags as design-kit's
 *   renderer) with a V8 heap cap, killed outright on any timeout — a runaway script never
 *   touches the shared design renderer;
 * - plain Chromium: no Node integration, no Electron, no file access;
 * - every request is intercepted: only the virtual origin answers (the page, `/brand/…`,
 *   `/media/…` from the asset resolver); anything else is aborted and reported;
 * - the page's CSP: nonce scripts only, no eval, no connections, no frames or workers;
 * - dialogs dismissed, popups closed, downloads off, service workers blocked;
 * - time limits per step and for the whole session.
 */
import { type AssetResolver, CHROMIUM_ARGS, VIRTUAL_ORIGIN } from "@studio/design-kit/render";
import { type Browser, type BrowserContext, chromium, type Page } from "playwright-core";
import { REEL_FPS, REEL_H, REEL_W } from "../craft/numbers.ts";
import { buildToolEnv } from "../ffmpeg.ts";

export interface BuildResult {
  ok: boolean;
  error: string | null;
  timelineSec: number;
  elements: number;
  stray: number;
  warnings: string[];
  fitIssues: { bind: string; text: string; size: number }[];
  captionOverflow: { start: number; text: string; size: number }[];
  captionSizes: number[];
}

export interface ProbeText {
  id: number;
  bind: string;
  text: string;
  words: number;
  x: number;
  y: number;
  w: number;
  h: number;
  op: number;
  readFrac: number;
  fontPx: number;
}

export interface ProbeSample {
  t: number;
  texts: ProbeText[];
  captions: {
    text: string;
    x: number;
    y: number;
    w: number;
    h: number;
    size: number;
    overflow: boolean;
  }[];
  images: { x: number; y: number; w: number; h: number; op: number }[];
  sig: string;
}

export interface TweenStats {
  tweens: number;
  eases: Record<string, number>;
  fadeSlideUp: number;
  entrances: number;
  maxDur: number;
}

export interface CompositionSession {
  build(): Promise<BuildResult>;
  probe(times: readonly number[]): Promise<ProbeSample[]>;
  stats(): Promise<TweenStats>;
  /** One frame at `t` seconds (JPEG). */
  shot(t: number): Promise<Uint8Array>;
  /** Every frame in order (JPEG), for the encoder. */
  frames(input: {
    durationSec: number;
    fps?: number;
    signal: AbortSignal;
    onProgress?: (frame: number, total: number) => void;
  }): AsyncIterable<Uint8Array>;
  /** Requests the page tried outside the virtual origin, page errors. */
  report(): { blocked: string[]; missing: string[]; errors: string[] };
  close(): Promise<void>;
}

export interface CompositionSessionRequest {
  html: string;
  csp: string;
  resolver: AssetResolver;
  signal: AbortSignal;
  limits?: Partial<SessionLimits>;
}

export type CompositionSessionFactory = (
  req: CompositionSessionRequest,
) => Promise<CompositionSession>;

export interface SessionLimits {
  loadMs: number;
  buildMs: number;
  stepMs: number;
  /** The whole session (frames included). */
  totalMs: number;
  heapMb: number;
  maxElements: number;
}

export const DEFAULT_SESSION_LIMITS: SessionLimits = {
  loadMs: 30_000,
  buildMs: 15_000,
  stepMs: 10_000,
  totalMs: 12 * 60_000,
  heapMb: 512,
  maxElements: 4_000,
};

const DOC_PATH = "/__studio/reel-composition.html";

export class CompositionTimeoutError extends Error {
  constructor(what: string, ms: number) {
    super(`Kompozisyon ${what} ${Math.round(ms / 1000)} sn içinde bitmedi.`);
    this.name = "CompositionTimeoutError";
  }
}

/** The default factory: a dedicated, locked headless Chromium per composition. */
export function createChromiumCompositionSession(
  options: { executablePath?: string } = {},
): CompositionSessionFactory {
  return async (req) => {
    const limits = { ...DEFAULT_SESSION_LIMITS, ...(req.limits ?? {}) };
    req.signal.throwIfAborted();
    const browser = await chromium.launch({
      headless: true,
      ...(options.executablePath ? { executablePath: options.executablePath } : {}),
      args: [
        ...CHROMIUM_ARGS,
        `--js-flags=--max-old-space-size=${limits.heapMb}`,
        "--disable-extensions",
        "--disable-sync",
        "--disable-default-apps",
        "--no-first-run",
        "--deny-permission-prompts",
      ],
      env: buildToolEnv(),
    });
    let closed = false;
    const kill = async () => {
      if (closed) return;
      closed = true;
      await browser.close().catch(() => undefined);
    };
    const total = setTimeout(() => void kill(), limits.totalMs);
    total.unref?.();
    const onAbort = () => void kill();
    req.signal.addEventListener("abort", onAbort, { once: true });
    try {
      return await openPage(browser, req, limits, kill, () => {
        clearTimeout(total);
        req.signal.removeEventListener("abort", onAbort);
      });
    } catch (error) {
      clearTimeout(total);
      req.signal.removeEventListener("abort", onAbort);
      await kill();
      throw error;
    }
  };
}

async function openPage(
  browser: Browser,
  req: CompositionSessionRequest,
  limits: SessionLimits,
  kill: () => Promise<void>,
  done: () => void,
): Promise<CompositionSession> {
  const context: BrowserContext = await browser.newContext({
    viewport: { width: REEL_W, height: REEL_H },
    deviceScaleFactor: 1,
    javaScriptEnabled: true,
    colorScheme: "light",
    locale: "tr-TR",
    timezoneId: "Europe/Istanbul",
    serviceWorkers: "block",
    acceptDownloads: false,
    permissions: [],
  });
  const blocked: string[] = [];
  const missing: string[] = [];
  const errors: string[] = [];
  await context.route("**/*", async (route) => {
    const raw = route.request().url();
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      blocked.push(raw.slice(0, 200));
      return route.abort("blockedbyclient");
    }
    if (url.origin !== VIRTUAL_ORIGIN) {
      blocked.push(raw.slice(0, 200));
      return route.abort("blockedbyclient");
    }
    if (url.pathname === DOC_PATH) {
      return route.fulfill({
        status: 200,
        body: req.html,
        headers: {
          "content-type": "text/html; charset=utf-8",
          "content-security-policy": req.csp,
          "cache-control": "no-store",
        },
      });
    }
    const res = url.search ? null : await req.resolver.resolve(url.pathname).catch(() => null);
    if (!res) {
      missing.push(url.pathname.slice(0, 200));
      return route.fulfill({ status: 404, body: "not found" });
    }
    return route.fulfill({
      status: 200,
      body: Buffer.from(res.body.buffer, res.body.byteOffset, res.body.byteLength),
      headers: { "content-type": res.contentType, "cache-control": "no-store" },
    });
  });
  const page: Page = await context.newPage();
  page.on("dialog", (d) => void d.dismiss().catch(() => undefined));
  page.on("popup", (p) => void p.close().catch(() => undefined));
  page.on("pageerror", (e) => {
    if (errors.length < 20) errors.push(e.message.slice(0, 300));
  });
  page.on("console", (m) => {
    if (m.type() === "error" && errors.length < 20) errors.push(m.text().slice(0, 300));
  });
  page.on("requestfailed", (r) => {
    if (/csp/i.test(r.failure()?.errorText ?? "")) blocked.push(r.url().slice(0, 200));
  });

  /** A page step with a hard limit: on timeout the whole browser goes (a stuck script). */
  const step = async <T>(what: string, ms: number, fn: () => Promise<T>): Promise<T> => {
    req.signal.throwIfAborted();
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        fn(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            void kill();
            reject(new CompositionTimeoutError(what, ms));
          }, ms);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  };

  await step("yüklemesi", limits.loadMs, async () => {
    await page.goto(VIRTUAL_ORIGIN + DOC_PATH, { waitUntil: "load", timeout: limits.loadMs });
    await page.evaluate(
      "(async () => { await document.fonts.ready; await Promise.all(Array.from(document.images).map((img) => (img.complete ? null : img.decode().catch(() => null)))); await document.fonts.ready; })()",
    );
  });
  let builtResult: BuildResult | null = null;
  const clip = { x: 0, y: 0, width: REEL_W, height: REEL_H };
  const shotAt = async (t: number) => {
    await page.evaluate((s) => {
      (window as unknown as { __seek?: (n: number) => void }).__seek?.(s);
    }, t);
    const buf = await page.screenshot({ type: "jpeg", quality: 90, clip, caret: "hide" });
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  };

  return {
    async build() {
      if (builtResult) return builtResult;
      const res = await step("kurulumu", limits.buildMs, () =>
        page.evaluate(
          "(() => { if (typeof window.__build !== 'function') return { ok: false, error: 'runtime missing', timelineSec: 0, elements: 0, stray: 0, warnings: [], fitIssues: [], captionOverflow: [], captionSizes: [] }; return window.__build(); })()",
        ),
      );
      builtResult = res as BuildResult;
      if (builtResult.elements > limits.maxElements) {
        builtResult = {
          ...builtResult,
          ok: false,
          error: `the composition has ${builtResult.elements} elements (limit ${limits.maxElements})`,
        };
      }
      return builtResult;
    },
    async probe(times) {
      const out: ProbeSample[] = [];
      for (const t of times) {
        out.push(
          (await step("ölçümü", limits.stepMs, () =>
            page.evaluate((s) => {
              return (window as unknown as { __probe: (n: number) => unknown }).__probe(s);
            }, t),
          )) as ProbeSample,
        );
      }
      return out;
    },
    async stats() {
      return (await step("istatistiği", limits.stepMs, () =>
        page.evaluate("window.__stats ? window.__stats() : null"),
      )) as TweenStats;
    },
    shot: (t) => step("karesi", limits.stepMs, () => shotAt(t)),
    async *frames(input) {
      const fps = input.fps ?? REEL_FPS;
      const totalFrames = Math.max(1, Math.round(input.durationSec * fps));
      for (let f = 0; f < totalFrames; f++) {
        input.signal.throwIfAborted();
        yield await step("karesi", limits.stepMs, () => shotAt(f / fps));
        if (f % 15 === 0 || f === totalFrames - 1) input.onProgress?.(f + 1, totalFrames);
      }
    },
    report: () => ({ blocked: [...blocked], missing: [...missing], errors: [...errors] }),
    async close() {
      done();
      await context.close().catch(() => undefined);
      await kill();
    },
  };
}
