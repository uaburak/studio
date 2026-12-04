// Açılış ölçümünün sahte bulutu: fikstürün JSON yanıtları (routes.json) ve varlıkları, bulut
// API'si gibi (`/api/assets/{id}/content`: ETag, Range, If-None-Match, `private, max-age=…,
// immutable`), ayarlanabilir bir ağın arkasında — her yanıt bir gidiş-dönüş (RTT) ve sunucu süresi
// kadar bekler, gövdeler bağlantılar arasında paylaşılan bir bant genişliğiyle akar (50 Mbit/s'lik
// bir hat, beş görsel aynı anda inince her birine ~10 Mbit/s düşer).
//
// Ölçüm sürücüsü (run.mjs) `/__istatistik` ile ne kadar istek ve bayt gittiğini okur,
// `/__istatistik/sifirla` ile sayaçları sıfırlar (bu yollar uygulamanın hiçbir isteğine
// benzemez). WebSocket istekleri kapatılır (canlı akış yok; uygulama yoklamayla devam eder).
import { readFileSync, statSync } from "node:fs";
import http from "node:http";
import { join } from "node:path";

/** A link of `mbit` Mbit/s shared by every response body (round robin, 16 KB slices). */
class Link {
  constructor(mbit) {
    this.bytesPerMs = (mbit * 1_000_000) / 8 / 1000;
    this.streams = [];
    this.timer = null;
    this.last = 0;
  }

  /** Writes `buffer` to `res` at the link's pace; resolves when it is all written. */
  send(res, buffer) {
    if (!Number.isFinite(this.bytesPerMs) || this.bytesPerMs <= 0) {
      res.end(buffer);
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      const stream = { res, buffer, offset: 0, resolve };
      res.on("close", () => {
        if (stream.offset < buffer.length) {
          stream.offset = buffer.length;
          resolve();
        }
      });
      this.streams.push(stream);
      this.start();
    });
  }

  start() {
    if (this.timer) return;
    this.last = performance.now();
    this.timer = setInterval(() => this.tick(), 4);
  }

  tick() {
    const now = performance.now();
    let budget = (now - this.last) * this.bytesPerMs;
    this.last = now;
    while (budget > 0 && this.streams.length > 0) {
      const stream = this.streams.shift();
      if (stream.offset >= stream.buffer.length) continue;
      const size = Math.min(16 * 1024, stream.buffer.length - stream.offset, Math.ceil(budget));
      const slice = stream.buffer.subarray(stream.offset, stream.offset + size);
      stream.offset += size;
      budget -= size;
      if (stream.offset >= stream.buffer.length) {
        stream.res.end(slice);
        stream.resolve();
      } else {
        stream.res.write(slice);
        this.streams.push(stream);
      }
    }
    if (this.streams.length === 0) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}

const json = (res, status, body) => {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": String(Buffer.byteLength(text)),
    "cache-control": "no-store",
  });
  res.end(text);
};

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** `bytes=a-b` → { start, end } (inclusive), "invalid" or null. */
function parseRange(header, size) {
  if (!header) return null;
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!m) return null;
  let start;
  let end;
  if (m[1] === "") {
    const suffix = Number(m[2]);
    if (!suffix) return "invalid";
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number(m[1]);
    end = m[2] === "" ? size - 1 : Math.min(Number(m[2]), size - 1);
  }
  if (start > end || start >= size) return "invalid";
  return { start, end };
}

/**
 * The fake cloud on 127.0.0.1:`port` over `fixture` (fikstur.arac.ts). `rttMs`: one round trip
 * before each answer; `serverMs`: the API's own time (Worker + database / storage); `mbit`: the
 * shared bandwidth.
 */
export async function startFakeCloud({ fixture, port = 0, rttMs = 60, serverMs = 30, mbit = 50 }) {
  const routes = JSON.parse(readFileSync(join(fixture, "routes.json"), "utf8"));
  const assets = JSON.parse(readFileSync(join(fixture, "assets.json"), "utf8"));
  const link = new Link(mbit);
  const stats = { requests: 0, bytes: 0, byPath: {}, unknown: {} };
  const note = (path, bytes) => {
    stats.requests++;
    stats.bytes += bytes;
    const s = stats.byPath[path] ?? { requests: 0, bytes: 0 };
    s.requests++;
    s.bytes += bytes;
    stats.byPath[path] = s;
  };
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://x");
    const path = url.pathname;
    if (path === "/__istatistik") return json(res, 200, stats);
    if (path === "/__istatistik/sifirla") {
      stats.requests = 0;
      stats.bytes = 0;
      stats.byPath = {};
      stats.unknown = {};
      return json(res, 200, { ok: true });
    }
    await delay(rttMs + serverMs);
    const media = /^\/api\/assets\/([^/]+)\/(content|thumbnail)$/.exec(path);
    if (req.method === "GET" && media) {
      const id = decodeURIComponent(media[1]);
      const meta = assets[id];
      if (!meta) {
        note(path, 0);
        return json(res, 404, { error: { code: "not_found", message: "asset" } });
      }
      const file = join(fixture, "assets", id);
      const size = statSync(file).size;
      const etag = `"${id}"`;
      const headers = {
        "content-type": meta.mimeType,
        etag,
        "accept-ranges": "bytes",
        "cache-control": "private, max-age=31536000, immutable",
        "x-content-type-options": "nosniff",
      };
      if (req.headers["if-none-match"] === etag) {
        note(path, 0);
        res.writeHead(304, headers);
        return res.end();
      }
      const range = media[2] === "content" ? parseRange(req.headers.range, size) : null;
      if (range === "invalid") {
        note(path, 0);
        res.writeHead(416, { "content-range": `bytes */${size}` });
        return res.end();
      }
      const all = readFileSync(file);
      const body = range ? all.subarray(range.start, range.end + 1) : all;
      note(path, body.length);
      res.writeHead(range ? 206 : 200, {
        ...headers,
        "content-length": String(body.length),
        ...(range ? { "content-range": `bytes ${range.start}-${range.end}/${size}` } : {}),
      });
      return link.send(res, body);
    }
    if (req.method === "GET" && Object.hasOwn(routes, path)) {
      const text = Buffer.from(JSON.stringify(routes[path]));
      note(path, text.length);
      res.writeHead(200, {
        "content-type": "application/json; charset=utf-8",
        "content-length": String(text.length),
        "cache-control": "no-store",
      });
      return link.send(res, text);
    }
    note(path, 0);
    stats.unknown[`${req.method} ${path}`] = (stats.unknown[`${req.method} ${path}`] ?? 0) + 1;
    return json(res, 404, { error: { code: "not_found", message: "Bulunamadı." } });
  });
  // No live stream here: the app falls back to reading.
  server.on("upgrade", (_req, socket) => socket.destroy());
  await new Promise((resolve) => server.listen(port, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    stats,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

// `node sahte-bulut.mjs <fikstür> [--port 47990] [--rtt 60] [--sunucu 30] [--mbit 50]`
if (import.meta.url === `file://${process.argv[1]}`) {
  const arg = (name, fallback) => {
    const i = process.argv.indexOf(name);
    return i >= 0 ? Number(process.argv[i + 1]) : fallback;
  };
  const cloud = await startFakeCloud({
    fixture: process.argv[2],
    port: arg("--port", 47990),
    rttMs: arg("--rtt", 60),
    serverMs: arg("--sunucu", 30),
    mbit: arg("--mbit", 50),
  });
  console.log(`sahte bulut: ${cloud.url}`);
}
