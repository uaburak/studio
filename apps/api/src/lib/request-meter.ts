import type { MiddlewareHandler } from "hono";
import type { AppEnv } from "./router.ts";

/*
 * Request budget meter: how many requests this API instance served, by route pattern, in memory
 * only (never D1, never storage). Once the API runs on Cloudflare every request is billed, so the
 * owner can watch the budget after a deploy: `GET /api/health` shows the last hour's total and the
 * ten most called routes to the owner, and every hour one summary line goes to the log.
 *
 * Per instance: a cloud deployment runs several isolates, each counting what it served (and
 * starting from zero when it is recycled). Good enough to see which route dominates.
 */

const HOUR_MS = 60 * 60_000;
const TOP = 10;
/** Distinct patterns kept per hour (ids are folded, so this is only a guard). */
const MAX_ROUTES = 500;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const LONG_HEX = /^[0-9a-f]{16,}$/i;
const NUMBER = /^\d+$/;

/**
 * `GET /api/schedules/0193…-…/cancel` → `GET /api/schedules/:id/cancel`: ids (UUIDs, long hex,
 * numbers, opaque tokens with digits) are folded so a route counts as one pattern.
 */
export function routePattern(method: string, path: string): string {
  const segments = path
    .split("?")[0]
    ?.split("/")
    .map((segment) => {
      if (!segment) return segment;
      if (UUID.test(segment) || LONG_HEX.test(segment) || NUMBER.test(segment)) return ":id";
      // Opaque tokens (pairing codes, prefixed ids): long, with digits.
      if (segment.length >= 20 && /\d/.test(segment)) return ":id";
      return segment;
    });
  return `${method.toUpperCase()} ${(segments ?? []).join("/") || "/"}`.slice(0, 200);
}

export interface RequestBudget {
  since: string;
  total: number;
  top: { route: string; count: number }[];
}

interface Hour {
  start: number;
  total: number;
  routes: Map<string, number>;
}

export class RequestMeter {
  private current: Hour;
  private previous: Hour | null = null;

  constructor(
    private readonly now: () => number = Date.now,
    private readonly log: (line: string) => void = (line) => console.log(line),
  ) {
    this.current = { start: this.hourStart(now()), total: 0, routes: new Map() };
  }

  record(method: string, path: string): void {
    this.roll();
    const route = routePattern(method, path);
    const hour = this.current;
    hour.total++;
    const count = hour.routes.get(route);
    if (count !== undefined) hour.routes.set(route, count + 1);
    else if (hour.routes.size < MAX_ROUTES) hour.routes.set(route, 1);
    else hour.routes.set("(other)", (hour.routes.get("(other)") ?? 0) + 1);
  }

  /** The previous full hour plus the current one: total and the most called routes. */
  snapshot(): RequestBudget {
    this.roll();
    const merged = new Map<string, number>();
    let total = 0;
    for (const hour of [this.previous, this.current]) {
      if (!hour) continue;
      total += hour.total;
      for (const [route, count] of hour.routes) merged.set(route, (merged.get(route) ?? 0) + count);
    }
    return {
      since: new Date((this.previous ?? this.current).start).toISOString(),
      total,
      top: topRoutes(merged),
    };
  }

  private hourStart(at: number): number {
    return at - (at % HOUR_MS);
  }

  /** A new hour: log the one that ended (when it served anything) and start counting again. */
  private roll(): void {
    const start = this.hourStart(this.now());
    if (start === this.current.start) return;
    const ended = this.current;
    if (ended.total > 0) {
      const top = topRoutes(ended.routes)
        .map((r) => `${r.route} ${r.count}`)
        .join(", ");
      this.log(
        `api: ${ended.total} request(s) in the hour from ${new Date(ended.start).toISOString()}; most: ${top}`,
      );
    }
    // Only the hour right before counts as "previous"; after a quiet gap it is empty.
    this.previous = start - ended.start === HOUR_MS ? ended : null;
    this.current = { start, total: 0, routes: new Map() };
  }
}

function topRoutes(routes: Map<string, number>): { route: string; count: number }[] {
  return [...routes]
    .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
    .slice(0, TOP)
    .map(([route, count]) => ({ route, count }));
}

/** The isolate's meter. */
export const requestMeter = new RequestMeter();

/** Counts every /api request (before authentication: refused ones cost the same). */
export const meterRequests: MiddlewareHandler<AppEnv> = async (c, next) => {
  requestMeter.record(c.req.method, c.req.path);
  await next();
};
