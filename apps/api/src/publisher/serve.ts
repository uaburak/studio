import { eq } from "drizzle-orm";
import type { Context } from "hono";
import { createDb } from "../db/client.ts";
import { schedules } from "../db/schema.ts";
import { isCloud } from "../lib/mode.ts";
import type { AppEnv } from "../lib/router.ts";
import { readPreparedMedia } from "./media.ts";
import { verifyMediaSignature } from "./media-url.ts";

const plain = { "content-type": "text/plain", "cache-control": "no-store" };

/**
 * `GET|HEAD /media/{scheduleId}/{exp}/{sig}/{mediaId}` (cloud mode): a file of an API publish, for
 * Meta to download. Public on purpose (Meta has no session; outside `/api`, so no session check,
 * no request meter): only a valid, unexpired signature (media-url.ts) for a file the schedule's
 * publish prepared opens it. Streams from R2 with Range support; nothing is read into memory.
 */
export async function servePublishMedia(c: Context<AppEnv>): Promise<Response> {
  if (!isCloud(c.env)) return new Response("not found", { status: 404, headers: plain });
  const { scheduleId, exp, sig, mediaId } = c.req.param() as Record<string, string>;
  const check = await verifyMediaSignature(
    c.env,
    scheduleId ?? "",
    mediaId ?? "",
    exp ?? "",
    sig ?? "",
    Date.now(),
  );
  if (check === "invalid") return new Response("forbidden", { status: 403, headers: plain });
  if (check === "expired") return new Response("expired", { status: 410, headers: plain });

  const row = await createDb(c.env.DB).query.schedules.findFirst({
    columns: { publisher: true, status: true, publishMedia: true },
    where: eq(schedules.id, scheduleId ?? ""),
  });
  const entry =
    row?.publisher === "api" && row.status !== "pending" && row.status !== "cancelled"
      ? readPreparedMedia(row.publishMedia).find((m) => m.id === mediaId)
      : undefined;
  if (!entry) return new Response("not found", { status: 404, headers: plain });

  const object = await c.env.MEDIA.get(entry.key, { range: c.req.raw.headers });
  if (!object) return new Response("not found", { status: 404, headers: plain });
  const headers = new Headers({
    "content-type": entry.mimeType,
    etag: object.httpEtag,
    "accept-ranges": "bytes",
    "cache-control": "private, no-store",
    "x-content-type-options": "nosniff",
  });
  let status = 200;
  let length = object.size;
  const range = object.range as { offset?: number; length?: number; suffix?: number } | undefined;
  if (range && c.req.header("range")) {
    const offset = range.suffix !== undefined ? object.size - range.suffix : (range.offset ?? 0);
    length = range.suffix ?? range.length ?? object.size - offset;
    headers.set("content-range", `bytes ${offset}-${offset + length - 1}/${object.size}`);
    status = 206;
  }
  headers.set("content-length", String(length));
  return new Response(c.req.method === "HEAD" ? null : object.body, { status, headers });
}
