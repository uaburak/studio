/*
 * Post renders in the cloud with Cloudflare Browser Run (formerly Browser Rendering), inside the
 * Workers Paid plan's free monthly browser hours (2026-12: 10 hours a month; beyond that
 * $0.09 per hour, which the owner does not want).
 *
 * - One Quick Action (`env.BROWSER.quickAction("screenshot", { html })`) per slide: no browser
 *   session to keep, no concurrency charge (Quick Actions bill duration only), one slide at a time
 *   because the runner does one job at a time.
 * - The slide is sent as ONE self-contained document: brand.css inlined, every `/brand/…`,
 *   `/media/…` and `/api/assets/…` file as a `data:` URI (the browser cannot reach this API).
 * - QUOTA GUARD (`BrowserQuota`): the browser time of the month is counted in the runner's
 *   Durable Object storage (the larger of the time the call took and what Browser Run reports in
 *   `X-Browser-Ms-Used`). A render starts only while the month's count plus a pessimistic
 *   estimate for the whole post stays under `BROWSER_MONTHLY_BUDGET_MS` (8 of the 10 free hours;
 *   the rest is headroom for estimation errors). Otherwise `render` answers null and the post's
 *   render waits for the Mac (`content.render` job). A failed call is still charged.
 */

/** 8 of the plan's 10 free browser hours a month (2 h of headroom). */
export const BROWSER_MONTHLY_BUDGET_MS = 8 * 3600_000;
/** What one slide is assumed to cost before it runs (a typical render takes 2–6 s). */
export const BROWSER_ESTIMATE_PER_SLIDE_MS = 30_000;
/** A call that does not say how long it took is charged at least this. */
export const BROWSER_MIN_CHARGE_MS = 5_000;

export interface RenderSlide {
  html: string;
  width: number;
  height: number;
}

/** A file a slide references (`/brand/…`, `/media/…`, `/api/assets/…`), or null when unknown. */
export type AssetLoader = (path: string) => Promise<{ bytes: Uint8Array; type: string } | null>;

export interface SlideRenderer {
  /**
   * JPEGs of the slides, in order; null when the month's free browser time cannot cover them
   * (nothing was rendered). Throws when Browser Run fails.
   */
  render(
    slides: readonly RenderSlide[],
    brandCss: string,
    load: AssetLoader,
  ): Promise<Uint8Array[] | null>;
}

interface QuotaStorage {
  get<T>(key: string): Promise<T | undefined>;
  put<T>(key: string, value: T): Promise<void>;
}

/** The month's browser time, in the runner's Durable Object storage. */
export class BrowserQuota {
  constructor(
    private readonly storage: QuotaStorage,
    private readonly budgetMs = BROWSER_MONTHLY_BUDGET_MS,
    private readonly now: () => Date = () => new Date(),
  ) {}

  /** `browser:2026-12` (UTC month: Cloudflare's billing month starts on the 1st). */
  key(): string {
    return `browser:${this.now().toISOString().slice(0, 7)}`;
  }

  async used(): Promise<number> {
    return (await this.storage.get<number>(this.key())) ?? 0;
  }

  /** Whether `estimateMs` more still fits in the month's budget. */
  async allows(estimateMs: number): Promise<boolean> {
    return (await this.used()) + estimateMs <= this.budgetMs;
  }

  async charge(ms: number): Promise<number> {
    const total = (await this.used()) + Math.max(0, Math.ceil(ms));
    await this.storage.put(this.key(), total);
    return total;
  }
}

/** The part of the browser binding the renderer uses (`BrowserRun`). */
export interface QuickActionBinding {
  quickAction(action: "screenshot", options: Record<string, unknown>): Promise<Response>;
}

/** Read the binding loosely: it exists only in the cloud configuration (wrangler.cloud.jsonc). */
export function browserBinding(env: object): QuickActionBinding | undefined {
  const binding = (env as { BROWSER?: unknown }).BROWSER;
  return binding && typeof (binding as QuickActionBinding).quickAction === "function"
    ? (binding as QuickActionBinding)
    : undefined;
}

function base64(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    out += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(out);
}

const FILE_REF = /(?:\/brand\/|\/media\/|\/api\/assets\/)[^"')\s>]+/g;
const BRAND_CSS_LINK = /<link\b[^>]*href=["']\/brand\/brand\.css["'][^>]*>/gi;

/** brand.css's relative URLs (`fonts/x.woff2`) as the absolute `/brand/…` paths they mean. */
export function absoluteBrandUrls(css: string): string {
  return css.replace(/url\(\s*(['"]?)(?!data:|\/|https?:)([^'")]+)\1\s*\)/g, "url($1/brand/$2$1)");
}

/** The slide as one self-contained document for the browser (see the module comment). */
export async function inlineForRender(
  html: string,
  brandCss: string,
  load: AssetLoader,
): Promise<string> {
  let doc = html.replace(BRAND_CSS_LINK, () => `<style>${absoluteBrandUrls(brandCss)}</style>`);
  const paths = [...new Set(doc.match(FILE_REF) ?? [])];
  for (const path of paths) {
    const file = await load(path).catch(() => null);
    if (!file) continue;
    doc = doc.split(path).join(`data:${file.type};base64,${base64(file.bytes)}`);
  }
  return doc;
}

export class BrowserRunRenderer implements SlideRenderer {
  constructor(
    private readonly browser: QuickActionBinding,
    private readonly quota: BrowserQuota,
    private readonly clock: () => number = () => Date.now(),
  ) {}

  async render(
    slides: readonly RenderSlide[],
    brandCss: string,
    load: AssetLoader,
  ): Promise<Uint8Array[] | null> {
    if (!(await this.quota.allows(slides.length * BROWSER_ESTIMATE_PER_SLIDE_MS))) return null;
    const out: Uint8Array[] = [];
    for (const slide of slides) {
      const html = await inlineForRender(slide.html, brandCss, load);
      const started = this.clock();
      let reported = 0;
      try {
        const res = await this.browser.quickAction("screenshot", {
          html,
          viewport: { width: slide.width, height: slide.height, deviceScaleFactor: 1 },
          screenshotOptions: {
            type: "jpeg",
            quality: 90,
            clip: { x: 0, y: 0, width: slide.width, height: slide.height },
          },
          gotoOptions: { waitUntil: "networkidle0", timeout: 30_000 },
        });
        reported = Number(res.headers.get("x-browser-ms-used") ?? 0) || 0;
        if (!res.ok) {
          const text = (await res.text().catch(() => "")).slice(0, 300);
          throw new Error(`Browser Run HTTP ${res.status}: ${text}`);
        }
        out.push(new Uint8Array(await res.arrayBuffer()));
      } finally {
        const took = this.clock() - started;
        await this.quota.charge(Math.max(took, reported, BROWSER_MIN_CHARGE_MS));
      }
    }
    return out;
  }
}
