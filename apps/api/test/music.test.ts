import { env, exports } from "cloudflare:workers";
import {
  Asset,
  AssetUsageList,
  type Job,
  JobList,
  MusicTrack,
  MusicTrackList,
  type SessionIssued,
  type UserWithInvite,
  WorkerMusicLibrary,
} from "@studio/contract";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { api, BASE, createBrand, createContent, expectError, LOCAL, uniq } from "./helpers.ts";
import { uploadFile } from "./lifecycle-helpers.ts";

/*
 * The music library (Reels music beds, routes/music.ts): tracks as media in the cloud, general and
 * per brand, tags, the measured BPM / length from the worker, generation behind the owner's
 * switch, and who may do what (owner everything; admin its brands only, the general library read
 * only; customers and the worker token nothing of the owner's side). No real audio: a WAV of
 * clicks is made here.
 */

const PASSWORD = "dogru-parola-123";
let ip = 0;
const lan = () => ({
  "CF-Connecting-IP": `10.71.${Math.floor(ip / 250)}.${(ip++ % 250) + 1}`,
  "X-Studio-Gateway": "1",
});
const WORKER = () => ({ ...lan(), Authorization: `Bearer ${env.WORKER_TOKEN}` });

interface Res<T> {
  status: number;
  body: T;
}

async function call<T = unknown>(
  method: string,
  path: string,
  headers: Record<string, string>,
  body?: unknown,
): Promise<Res<T>> {
  const res = await exports.default.fetch(`${BASE}${path}`, {
    method,
    headers: { ...headers, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const type = res.headers.get("content-type") ?? "";
  if (type.startsWith("audio/")) {
    return { status: res.status, body: (await res.arrayBuffer()).byteLength as T };
  }
  const text = await res.text();
  const parsed = type.includes("json") ? JSON.parse(text) : text;
  return { status: res.status, body: parsed as T };
}

function code(res: Res<unknown>): string | undefined {
  return (res.body as { error?: { code?: string } }).error?.code;
}

async function account(role: "member" | "client", brandIds: string[]) {
  const created = await call<UserWithInvite>("POST", "/api/users", LOCAL, {
    name: role === "member" ? "Marka admini" : "Müşteri",
    email: `${uniq(role)}@example.com`,
    role,
    brandIds,
  });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  const accepted = await call<SessionIssued>("POST", "/api/auth/invites/accept", lan(), {
    token: created.body.invite.token,
    password: PASSWORD,
    deviceName: "Test Mac",
    platform: "macos",
  });
  expect(accepted.status, JSON.stringify(accepted.body)).toBe(200);
  const token = accepted.body.token;
  return () => ({ ...lan(), Authorization: `Bearer ${token}` });
}

/** A mono 16-bit WAV of `seconds` with a click every beat at `bpm` (made here, no music). */
function clickWav(seconds = 2, bpm = 120, rate = 8_000): Uint8Array<ArrayBuffer> {
  const n = Math.round(seconds * rate);
  const data = new Int16Array(n);
  const every = Math.round((60 / bpm) * rate);
  for (let i = 0; i < n; i++) {
    const inBeat = i % every;
    data[i] =
      inBeat < 80 ? Math.round(Math.sin((inBeat / rate) * 2 * Math.PI * 1_000) * 20_000) : 0;
  }
  const bytes = new Uint8Array(44 + n * 2);
  const view = new DataView(bytes.buffer);
  const ascii = (at: number, s: string) => {
    for (let i = 0; i < s.length; i++) bytes[at + i] = s.charCodeAt(i);
  };
  ascii(0, "RIFF");
  view.setUint32(4, 36 + n * 2, true);
  ascii(8, "WAVE");
  ascii(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, rate, true);
  view.setUint32(28, rate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  ascii(36, "data");
  view.setUint32(40, n * 2, true);
  bytes.set(new Uint8Array(data.buffer), 44);
  return bytes;
}

async function upload(
  headers: Record<string, string>,
  fields: Record<string, string>,
  file: { bytes: Uint8Array<ArrayBuffer>; type: string; name: string } = {
    bytes: clickWav(),
    type: "audio/wav",
    name: "sabah-muzigi.wav",
  },
): Promise<Res<unknown>> {
  const form = new FormData();
  for (const [k, v] of Object.entries(fields)) form.set(k, v);
  form.set("file", new File([file.bytes], file.name, { type: file.type }));
  const res = await exports.default.fetch(`${BASE}/api/music/tracks`, {
    method: "POST",
    headers,
    body: form,
  });
  const text = await res.text();
  return {
    status: res.status,
    body: res.headers.get("content-type")?.includes("json") ? JSON.parse(text) : text,
  };
}

beforeEach(async () => {
  await env.DB.prepare("delete from rate_limits").run();
});

afterEach(async () => {
  await env.DB.prepare("update ai_settings set music_generation = 0").run();
});

describe("music library: tracks as media", () => {
  it("uploads a brand track, measures it later, hides its file from the media list and deletes it", async () => {
    const brand = await createBrand({ name: "Müzikli marka" });
    const res = await upload(LOCAL, {
      brandId: brand.id,
      title: "Sabah",
      moods: "Sıcak, akustik, sıcak",
      tempo: "slow",
      license: "Kendi kaydımız",
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const track = MusicTrack.parse(res.body);
    expect(track).toMatchObject({
      brandId: brand.id,
      assetBrandId: brand.id,
      title: "Sabah",
      moods: ["sıcak", "akustik"],
      tempo: "slow",
      license: "Kendi kaydımız",
      origin: "upload",
      mimeType: "audio/wav",
      canManage: true,
      analysis: { status: "pending", note: null, analyzedAt: null },
    });

    // A music.analyze job measures it on a worker.
    const jobs = JobList.parse(
      (await api("GET", `/api/jobs?type=music.analyze&brandId=${brand.id}`)).body,
    );
    expect(jobs.items.some((j) => j.payload.trackId === track.id)).toBe(true);

    // The worker stores what it measured; a track with a tempo keeps it.
    const measured = await call<MusicTrack>(
      "PUT",
      `/api/worker/music/tracks/${track.id}/analysis`,
      WORKER(),
      { status: "done", bpm: 120, durationMs: 2_000, note: null },
    );
    expect(measured.status, JSON.stringify(measured.body)).toBe(200);
    expect(measured.body).toMatchObject({
      bpm: 120,
      durationMs: 2_000,
      tempo: "slow",
      analysis: { status: "done" },
    });

    // Listening streams the file.
    const content = await exports.default.fetch(`${BASE}/api/music/tracks/${track.id}/content`, {
      headers: LOCAL,
    });
    expect(content.status).toBe(200);
    expect(content.headers.get("content-type")).toBe("audio/wav");
    expect((await content.arrayBuffer()).byteLength).toBe(clickWav().byteLength);

    // The brand's media list (library) leaves it out; the media delete refuses it.
    const library = (
      await api<{ items: Asset[] }>("GET", `/api/assets?brandId=${brand.id}&library=true`)
    ).body;
    expect(library.items.map((a) => a.id)).not.toContain(track.assetId);
    const usage = AssetUsageList.parse(
      (await api("GET", `/api/assets/${track.assetId}/usage`)).body,
    );
    expect(usage.deletable).toBe(false);
    expect(usage.usages[0]).toMatchObject({ kind: "music", blocking: true });
    expectError(await api("DELETE", `/api/assets/${track.assetId}`), 409, "conflict");

    // Tags change; then the track leaves the library and its file goes to the trash.
    const patched = await api<MusicTrack>("PATCH", `/api/music/tracks/${track.id}`, {
      title: "Sabah kahvesi",
      moods: ["Enerjik"],
      tempo: null,
      license: "",
    });
    expect(patched.status, JSON.stringify(patched.body)).toBe(200);
    expect(patched.body).toMatchObject({ title: "Sabah kahvesi", moods: ["enerjik"], tempo: null });
    expect((await api("DELETE", `/api/music/tracks/${track.id}`)).status).toBe(204);
    expectError(await api("GET", `/api/music/tracks/${track.id}`), 404, "not_found");
    const asset = Asset.parse((await api("GET", `/api/assets/${track.assetId}`)).body);
    expect(asset.deletedAt).not.toBeNull();
  });

  it("refuses files that are not audio and lists general tracks with every brand's own", async () => {
    const a = await createBrand();
    const b = await createBrand();
    const png = await upload(
      LOCAL,
      { brandId: a.id },
      {
        bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]),
        type: "image/png",
        name: "x.png",
      },
    );
    expect(png.status, JSON.stringify(png.body)).toBe(415);

    const general = MusicTrack.parse(
      (await upload(LOCAL, { brandId: a.id, scope: "global", moods: "neşeli" })).body,
    );
    expect(general.brandId).toBeNull();
    expect(general.assetBrandId).toBe(a.id);
    const ownA = MusicTrack.parse((await upload(LOCAL, { brandId: a.id })).body);
    const ownB = MusicTrack.parse((await upload(LOCAL, { brandId: b.id })).body);
    expect(ownA.title).toBe("sabah-muzigi");

    const forB = MusicTrackList.parse((await api("GET", `/api/music/tracks?brandId=${b.id}`)).body);
    const ids = forB.items.map((t) => t.id);
    expect(ids).toContain(general.id);
    expect(ids).toContain(ownB.id);
    expect(ids).not.toContain(ownA.id);
    expect(forB.canManageGlobal).toBe(true);
    expect(forB.generationEnabled).toBe(false);
    const onlyGeneral = MusicTrackList.parse(
      (await api("GET", `/api/music/tracks?brandId=${b.id}&scope=global`)).body,
    );
    expect(onlyGeneral.items.every((t) => t.brandId === null)).toBe(true);
  });
});

describe("music library: who may do what", () => {
  it("an admin manages its brand's tracks, hears the general ones, and nothing else", async () => {
    const own = await createBrand({ name: "Adminin markası" });
    const other = await createBrand({ name: "Başka marka" });
    const admin = await account("member", [own.id]);
    const general = MusicTrack.parse(
      (await upload(LOCAL, { brandId: other.id, scope: "global" })).body,
    );
    const foreign = MusicTrack.parse((await upload(LOCAL, { brandId: other.id })).body);

    // Its own brand: upload, tag, delete.
    const mine = await upload(admin(), { brandId: own.id, title: "Kendi parçam" });
    expect(mine.status, JSON.stringify(mine.body)).toBe(201);
    const mineTrack = MusicTrack.parse(mine.body);
    expect(
      (await call("PATCH", `/api/music/tracks/${mineTrack.id}`, admin(), { moods: ["sakin"] }))
        .status,
    ).toBe(200);

    // The general library: read and listen, never change.
    const list = MusicTrackList.parse((await call("GET", "/api/music/tracks", admin())).body);
    const ids = list.items.map((t) => t.id);
    expect(ids).toContain(general.id);
    expect(ids).toContain(mineTrack.id);
    expect(ids).not.toContain(foreign.id);
    expect(list.canManageGlobal).toBe(false);
    expect(list.items.find((t) => t.id === general.id)?.canManage).toBe(false);
    expect(list.items.find((t) => t.id === mineTrack.id)?.canManage).toBe(true);
    expect((await call("GET", `/api/music/tracks/${general.id}`, admin())).status).toBe(200);
    expect((await call("GET", `/api/music/tracks/${general.id}/content`, admin())).status).toBe(
      200,
    );
    const patchGeneral = await call("PATCH", `/api/music/tracks/${general.id}`, admin(), {
      title: "x",
    });
    expect([patchGeneral.status, code(patchGeneral)]).toEqual([403, "forbidden"]);
    const deleteGeneral = await call("DELETE", `/api/music/tracks/${general.id}`, admin());
    expect([deleteGeneral.status, code(deleteGeneral)]).toEqual([403, "forbidden"]);
    const uploadGeneral = await upload(admin(), { brandId: own.id, scope: "global" });
    expect(uploadGeneral.status).toBe(403);

    // Another brand: 404 everywhere (never confirmed to exist).
    for (const [method, path] of [
      ["GET", `/api/music/tracks/${foreign.id}`],
      ["GET", `/api/music/tracks/${foreign.id}/content`],
      ["PATCH", `/api/music/tracks/${foreign.id}`],
      ["DELETE", `/api/music/tracks/${foreign.id}`],
      ["GET", `/api/music/tracks?brandId=${other.id}`],
    ] as const) {
      const res = await call(
        method,
        path,
        admin(),
        method === "PATCH" ? { title: "x" } : undefined,
      );
      expect([res.status, code(res)], `${method} ${path}`).toEqual([404, "not_found"]);
    }
    expect((await upload(admin(), { brandId: other.id })).status).toBe(404);
    const genOther = await call("POST", "/api/music/generate", admin(), {
      brandId: other.id,
      mood: "sıcak",
    });
    expect(genOther.status).toBe(404);

    // Its own track goes; the general one stays.
    expect((await call("DELETE", `/api/music/tracks/${mineTrack.id}`, admin())).status).toBe(204);
    expect((await api("GET", `/api/music/tracks/${general.id}`)).status).toBe(200);
  });

  it("customers and the worker token cannot manage the library", async () => {
    const brand = await createBrand();
    const customer = await account("client", [brand.id]);
    const track = MusicTrack.parse((await upload(LOCAL, { brandId: brand.id })).body);
    for (const [method, path] of [
      ["GET", "/api/music/tracks"],
      ["GET", `/api/music/tracks/${track.id}`],
      ["GET", `/api/music/tracks/${track.id}/content`],
      ["DELETE", `/api/music/tracks/${track.id}`],
    ] as const) {
      const res = await call(method, path, customer());
      expect(res.status, `${method} ${path}`).toBe(403);
    }
    expect((await upload(customer(), { brandId: brand.id })).status).toBe(403);
    // The worker reads (its own routes too) but never manages.
    expect((await call("GET", "/api/music/tracks", WORKER())).status).toBe(200);
    expect((await upload(WORKER(), { brandId: brand.id })).status).toBe(403);
    expect((await call("DELETE", `/api/music/tracks/${track.id}`, WORKER())).status).toBe(403);
    expect((await call("GET", "/api/worker/music/tracks", lan())).status).toBe(401);
    // The owner's worker routes are the worker's alone.
    expect((await call("GET", "/api/worker/music/tracks", customer())).status).toBe(403);
  });
});

describe("music library: the worker and the reels", () => {
  it("gives a brand's reels the general tracks and its own, shows the empty note once", async () => {
    const brand = await createBrand();
    const other = await createBrand();
    const empty = WorkerMusicLibrary.parse(
      (await call("GET", `/api/worker/music/tracks?brandId=${brand.id}`, WORKER())).body,
    );
    expect(empty.items.filter((t) => t.brandId === brand.id)).toEqual([]);
    expect(empty.emptyNoticeShown).toBe(false);
    const first = await call<{ first: boolean }>(
      "POST",
      "/api/worker/music/empty-notice",
      WORKER(),
      {
        brandId: brand.id,
      },
    );
    expect(first.body).toEqual({ first: true });
    const again = await call<{ first: boolean }>(
      "POST",
      "/api/worker/music/empty-notice",
      WORKER(),
      {
        brandId: brand.id,
      },
    );
    expect(again.body).toEqual({ first: false });
    expect(
      WorkerMusicLibrary.parse(
        (await call("GET", `/api/worker/music/tracks?brandId=${brand.id}`, WORKER())).body,
      ).emptyNoticeShown,
    ).toBe(true);

    // A generated file joins the library (already measured: no analysis job).
    const asset = await uploadFile(brand.id, clickWav(), "audio/wav", "uretilen.wav", "generated");
    const created = await call<MusicTrack>("POST", "/api/worker/music/tracks", WORKER(), {
      assetId: asset.id,
      brandId: brand.id,
      title: "Üretilen parça",
      moods: ["sıcak"],
      bpm: 128,
      durationMs: 2_000,
      license: "ElevenLabs Music ile üretildi",
      analyzed: true,
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect(created.body).toMatchObject({
      origin: "generated",
      tempo: "fast",
      analysis: { status: "done" },
    });
    // A brand track's file must be that brand's media.
    const wrong = await call("POST", "/api/worker/music/tracks", WORKER(), {
      assetId: asset.id,
      brandId: other.id,
      title: "x",
    });
    expect(wrong.status).toBe(400);

    // "Müziği değiştir": a general track or the brand's own; another brand's is 404.
    const content = await createContent(brand.id, { type: "reel", title: "Reels" });
    const foreign = MusicTrack.parse((await upload(LOCAL, { brandId: other.id })).body);
    const general = MusicTrack.parse(
      (await upload(LOCAL, { brandId: other.id, scope: "global" })).body,
    );
    const render = (trackId: string | null) =>
      api<Job>("POST", "/api/jobs", {
        type: "content.render",
        contentId: content.id,
        payload: { format: "mp4", reel: { music: { trackId } } },
      });
    expectError(await render(foreign.id), 404, "not_found");
    expect((await render(general.id)).status).toBe(201);
    expect((await render(created.body.id)).status).toBe(201);
    expect((await render(null)).status).toBe(201);
    // Music jobs are the API's own.
    expectError(
      await api("POST", "/api/jobs", { type: "music.analyze", payload: { trackId: general.id } }),
      400,
      "validation_error",
    );
  });

  it("generates only while the owner switched it on, within the brand cap", async () => {
    const brand = await createBrand();
    const admin = await account("member", [brand.id]);
    const off = await api("POST", "/api/music/generate", {
      brandId: brand.id,
      mood: "sıcak akustik",
      tempo: "slow",
      durationSec: 20,
    });
    expectError(off, 409, "conflict");
    expect((await api("PUT", "/api/ai/preferences", { musicGeneration: true })).body).toMatchObject(
      { musicGeneration: true },
    );
    const on = await api<Job>("POST", "/api/music/generate", {
      brandId: brand.id,
      mood: "sıcak akustik",
      tempo: "slow",
      durationSec: 20,
    });
    expect(on.status, JSON.stringify(on.body)).toBe(202);
    expect(on.body).toMatchObject({
      type: "music.generate",
      brandId: brand.id,
      payload: { trackBrandId: brand.id, assetBrandId: brand.id, durationSec: 20 },
    });
    const general = await api<Job>("POST", "/api/music/generate", {
      brandId: brand.id,
      scope: "global",
      mood: "neşeli",
    });
    expect(general.status).toBe(202);
    expect(general.body.brandId).toBeUndefined();
    expect(general.body.payload).toMatchObject({ trackBrandId: null, durationSec: 30 });
    // An admin: its brand yes, the general library no.
    expect(
      (await call("POST", "/api/music/generate", admin(), { brandId: brand.id, mood: "sakin" }))
        .status,
    ).toBe(202);
    const adminGeneral = await call("POST", "/api/music/generate", admin(), {
      brandId: brand.id,
      scope: "global",
      mood: "sakin",
    });
    expect([adminGeneral.status, code(adminGeneral)]).toEqual([403, "forbidden"]);
    // The brand's cap reached: no new paid work.
    expect((await api("PUT", `/api/brands/${brand.id}/ai-cap`, { monthlyUsd: 0 })).status).toBe(
      200,
    );
    expectError(
      await api("POST", "/api/music/generate", { brandId: brand.id, mood: "sıcak" }),
      409,
      "brand_budget_exhausted",
    );
  });
});
