/**
 * Post, media and music management from the owner's chat (content-media-tools.ts): every tool
 * through the executor against the fake API, the consent cards of the guarded ones, the owner-only
 * gate, and the local file import's path safety (home folder, symlink escapes, hidden folders,
 * wrong types). No network, no paid call.
 */
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { Asset, Content, ContentVersion } from "@studio/contract";
import sharp from "sharp";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  CONTENT_MEDIA_TOOLS,
  LocalFileError,
  musicConsentDetail,
  resolveLocalFile,
  runContentMediaTool,
  sniffMedia,
} from "../src/chat/content-media-tools.ts";
import { StudioToolExecutor } from "../src/chat/tools.ts";
import { TurnWriter } from "../src/chat/writer.ts";
import { createFakeApi, type FakeApiState, fakeBrand, NOW } from "./fake-api.ts";

const signal = new AbortController().signal;

function post(overrides: Partial<Content> = {}): Content {
  return {
    id: "cnt_1",
    brandId: "brand_1",
    type: "post",
    title: "Bahar kampanyası",
    brief: "",
    status: "approved",
    targetPlatforms: ["instagram"],
    caption: "",
    currentVersion: { id: "ver_2", version: 2, contentHash: "b".repeat(64) },
    approval: null,
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  } as Content;
}

function version(n: number): ContentVersion {
  return {
    id: `ver_${n}`,
    contentId: "cnt_1",
    version: n,
    origin: "generated",
    contentHash: String(n).repeat(64).slice(0, 64),
    slideCount: 1,
    note: null,
    jobId: null,
    createdAt: NOW,
    updatedAt: NOW,
    slides: [],
  } as unknown as ContentVersion;
}

function asset(id: string, overrides: Partial<Asset> = {}): Asset {
  return {
    id,
    brandId: "brand_1",
    kind: "image",
    source: "upload",
    objectKey: `brands/brand_1/${id}`,
    mimeType: "image/png",
    bytes: 2048,
    sha256: "0".repeat(64),
    width: 10,
    height: 10,
    durationMs: null,
    originalFilename: `${id}.png`,
    createdAt: NOW,
    ...overrides,
  } as Asset;
}

/** An executor over the fake API; `decide` answers every consent card (null: leave it). */
function setup(
  options: {
    decide?: boolean | null;
    audience?: "owner" | "client";
    homeDir?: string;
    brandId?: string | null;
  } = {},
) {
  const { api, state } = createFakeApi({
    brands: [
      fakeBrand({ id: "brand_1" }),
      fakeBrand({ id: "brand_2", name: "Gituar", slug: "gituar" }),
    ],
    contents: new Map([["cnt_1", post()]]),
    versions: [version(1), version(2)],
  });
  const writer = new TurnWriter({ api, runId: "run_1", attempt: 1, signal, flushIntervalMs: 5 });
  const ex = new StudioToolExecutor({
    api,
    writer,
    runId: "run_1",
    conversationId: "conv_1",
    initialBrandId: options.brandId === undefined ? "brand_1" : options.brandId,
    initialOpenPlan: null,
    aliases: [],
    signal,
    consentPollIntervalMs: 5,
    consentTimeoutMs: 300,
    ...(options.audience ? { audience: options.audience } : {}),
    ...(options.homeDir ? { homeDir: options.homeDir } : {}),
  });
  const decide = options.decide ?? null;
  const timer =
    decide === null
      ? null
      : setInterval(() => {
          for (const p of state.parts) {
            if (p.type === "consent" && p.state === "pending")
              state.decideConsent(p.consentId, decide);
          }
        }, 3);
  const cm = state.contentMedia as NonNullable<FakeApiState["contentMedia"]>;
  return {
    api,
    state,
    cm,
    ex,
    writer,
    stop: () => {
      if (timer) clearInterval(timer);
    },
  };
}

async function run(
  t: ReturnType<typeof setup>,
  name: string,
  args: Record<string, unknown>,
): Promise<{ data: Record<string, unknown>; isError: boolean }> {
  try {
    const res = await t.ex.execute(name, args);
    await t.writer.flush();
    return { data: res.data as Record<string, unknown>, isError: res.isError };
  } finally {
    t.stop();
  }
}

const cards = (state: FakeApiState) => state.parts.filter((p) => p.type === "consent");

describe("content-media tools: registration", () => {
  it("are offered in the owner's chat and never in a customer chat", () => {
    const owner = setup();
    const client = setup({ audience: "client" });
    owner.stop();
    client.stop();
    for (const t of CONTENT_MEDIA_TOOLS) {
      expect(owner.ex.toolNames()).toContain(t.name);
      expect(client.ex.toolNames()).not.toContain(t.name);
    }
  });

  it("are refused when called in a customer chat", async () => {
    const t = setup({ audience: "client" });
    const res = await run(t, "delete_post", { contentId: "cnt_1" });
    expect(res.isError).toBe(true);
    expect(t.cm.contentDeletes).toEqual([]);
  });

  it("refuse a guarded action without a consent card", async () => {
    const { api } = createFakeApi({ contents: new Map([["cnt_1", post()]]) });
    await expect(
      runContentMediaTool(
        { api, signal, brandFor: async () => ({ id: "brand_1", name: "MTM" }) },
        "delete_post",
        { contentId: "cnt_1" },
      ),
    ).rejects.toThrow(/izni olmadan/);
  });
});

describe("posts", () => {
  it("delete_post asks first, then moves the post to the trash; restore_post brings it back", async () => {
    const t = setup({ decide: true });
    const res = await run(t, "delete_post", { contentId: "cnt_1" });
    expect(res.data).toMatchObject({ ok: true, deleted: true });
    expect(cards(t.state)).toHaveLength(1);
    expect(cards(t.state)[0]).toMatchObject({ tool: "delete_post", state: "allowed" });
    expect(t.cm.contentDeletes).toEqual(["cnt_1"]);

    const trash = await t.ex.execute("list_trash", {});
    expect((trash.data.items as unknown[]).length).toBe(1);
    const back = await t.ex.execute("restore_post", { contentId: "cnt_1" });
    expect(back.data).toMatchObject({ ok: true, contentId: "cnt_1" });
    expect(t.state.contents.get("cnt_1")?.deletedAt).toBeNull();
  });

  it("delete_post does nothing when the owner says no", async () => {
    const t = setup({ decide: false });
    const res = await run(t, "delete_post", { contentId: "cnt_1" });
    expect(res.data).toMatchObject({ ok: false, allowed: false, reason: "denied_by_owner" });
    expect(t.cm.contentDeletes).toEqual([]);
    const step = t.state.parts.find((p) => p.type === "tool_step");
    expect(step).toMatchObject({ state: "done", summary: "Kullanıcı izin vermedi" });
  });

  it("delete_post explains the API's refusal (a scheduled post)", async () => {
    const t = setup({ decide: true });
    t.cm.contentDeleteRefusal = "content has a pending schedule and cannot be deleted";
    const res = await run(t, "delete_post", { contentId: "cnt_1" });
    expect(res.isError).toBe(false);
    expect(res.data).toMatchObject({ ok: false });
    expect(String(res.data.error)).toMatch(/schedule/);
  });

  it("duplicate_post makes a draft copy", async () => {
    const t = setup();
    const res = await run(t, "duplicate_post", { contentId: "cnt_1", title: "Bahar 2" });
    expect(res.data).toMatchObject({ ok: true, title: "Bahar 2", status: "draft" });
    expect(t.cm.duplicates).toEqual([{ id: "cnt_1", title: "Bahar 2" }]);
    expect(cards(t.state)).toHaveLength(0);
  });

  it("lists the versions and goes back to an old one", async () => {
    const t = setup();
    const list = await t.ex.execute("list_post_versions", { contentId: "cnt_1" });
    const versions = list.data.versions as { version: number; current: boolean }[];
    expect(versions.map((v) => v.version)).toEqual([2, 1]);
    expect(versions[0]?.current).toBe(true);
    const res = await run(t, "restore_post_version", { contentId: "cnt_1", version: 1 });
    expect(res.data).toMatchObject({ ok: true, restoredFrom: 1, newVersion: 3 });
    expect(t.cm.versionRestores).toEqual([{ contentId: "cnt_1", version: 1, note: undefined }]);
  });

  it("runs the checks as a content.check job and reads the latest run", async () => {
    const t = setup();
    const res = await t.ex.execute("run_content_checks", { contentId: "cnt_1", fix: true });
    expect(res.data).toMatchObject({ ok: true, version: 2, fix: true });
    const job = t.state.jobs.at(-1);
    expect(job).toMatchObject({
      type: "content.check",
      brandId: "brand_1",
      contentId: "cnt_1",
      payload: { version: 2, fix: true, model: false },
    });

    const none = await t.ex.execute("get_content_checks", { contentId: "cnt_1" });
    expect(none.data).toMatchObject({ found: false });
    await t.api.client.contents.checks.create("cnt_1", {
      version: 2,
      trigger: "manual",
      strictness: "standard",
      note: "",
      results: [
        {
          checkId: "layout.overflow",
          category: "layout",
          status: "fail",
          message: "Başlık taşıyor.",
          refs: [{ slide: 0, layer: "headline" }],
          evidence: null,
          source: "deterministic",
          fixable: true,
        },
        {
          checkId: "brand.colors",
          category: "brand",
          status: "pass",
          message: "Renkler uygun.",
          refs: [],
          evidence: null,
          source: "deterministic",
          fixable: false,
        },
      ],
    } as never);
    const got = await run(t, "get_content_checks", { contentId: "cnt_1" });
    expect(got.data).toMatchObject({ found: true, version: 2 });
    const problems = got.data.problems as { checkId: string; slides: number[] }[];
    expect(problems).toEqual([
      expect.objectContaining({ checkId: "layout.overflow", slides: [0], fixable: true }),
    ]);
  });

  it("shares with the customer only after consent, reads and withdraws it", async () => {
    const t = setup({ decide: true });
    const before = await t.ex.execute("client_share_status", { contentId: "cnt_1" });
    expect(before.data).toMatchObject({ shared: false });
    const res = await t.ex.execute("share_with_client", {
      contentId: "cnt_1",
      message: "Onayınıza",
    });
    expect(res.data).toMatchObject({ ok: true, shared: true, state: "pending", version: 2 });
    expect(t.cm.shareSends).toEqual([
      { contentId: "cnt_1", input: { mode: "approval", message: "Onayınıza" } },
    ]);
    const card = cards(t.state)[0];
    expect(card?.type === "consent" ? card.detail : "").toContain("Onayınıza");
    const status = await t.ex.execute("client_share_status", { contentId: "cnt_1" });
    expect(status.data).toMatchObject({ shared: true });
    const off = await run(t, "withdraw_client_share", { contentId: "cnt_1" });
    expect(off.data).toMatchObject({ ok: true, withdrawn: true });
    expect(t.cm.withdrawals).toEqual(["cnt_1"]);
  });

  it("does not send when the owner says no", async () => {
    const t = setup({ decide: false });
    const res = await run(t, "share_with_client", { contentId: "cnt_1" });
    expect(res.data).toMatchObject({ allowed: false });
    expect(t.cm.shareSends).toEqual([]);
  });

  it("records a verbal approval after consent", async () => {
    const t = setup({ decide: true });
    const res = await run(t, "record_verbal_approval", {
      contentId: "cnt_1",
      note: "telefonda onayladı",
    });
    expect(res.data).toMatchObject({ ok: true, state: "approved", decisionSource: "agency" });
    expect(t.cm.verbalApprovals).toEqual([
      { contentId: "cnt_1", input: { note: "telefonda onayladı" } },
    ]);
    expect(cards(t.state)).toHaveLength(1);
  });

  it("saves a post as a template, edits it and deletes it with consent", async () => {
    const t = setup({ decide: true });
    const saved = await t.ex.execute("save_as_template", { contentId: "cnt_1", name: "Bahar" });
    expect(saved.data).toMatchObject({ ok: true, templateId: "tpl_1", name: "Bahar" });
    const edited = await t.ex.execute("update_template", {
      templateId: "tpl_1",
      name: "Bahar şablonu",
      fields: [{ key: "headline", locked: true }],
    });
    expect(edited.data).toMatchObject({ ok: true, name: "Bahar şablonu" });
    expect(t.cm.templateUpdates[0]?.input).toMatchObject({
      fields: [{ key: "headline", locked: true }],
    });
    const gone = await run(t, "delete_template", { templateId: "tpl_1" });
    expect(gone.data).toMatchObject({ ok: true, deleted: true });
    expect(t.cm.templateDeletes).toEqual(["tpl_1"]);
    expect(cards(t.state)).toHaveLength(1);
  });

  it("explains why a draft cannot become a template", async () => {
    const t = setup();
    t.state.contents.set("cnt_1", post({ status: "draft" }));
    const res = await run(t, "save_as_template", { contentId: "cnt_1" });
    expect(res.isError).toBe(false);
    expect(res.data).toMatchObject({ ok: false });
    expect(String(res.data.error)).toMatch(/onaylı/);
  });
});

describe("media and music", () => {
  it("delete_media asks, moves to the trash; restore_media brings it back", async () => {
    const t = setup({ decide: true });
    t.state.assetRecords.push(asset("asset_a"));
    const res = await t.ex.execute("delete_media", { assetId: "asset_a" });
    expect(res.data).toMatchObject({ ok: true, deleted: true });
    expect(t.state.assetDeletes).toEqual(["asset_a"]);
    const trash = await t.ex.execute("list_trash", { what: "media" });
    expect(trash.data.items).toEqual([expect.objectContaining({ assetId: "asset_a" })]);
    const back = await run(t, "restore_media", { assetId: "asset_a" });
    expect(back.data).toMatchObject({ ok: true, assetId: "asset_a" });
    expect(t.state.assetRecords.some((a) => a.id === "asset_a")).toBe(true);
  });

  it("delete_media refuses a file in use without asking", async () => {
    const t = setup({ decide: true });
    t.state.assetRecords.push(asset("asset_b"));
    t.cm.assetUsages.set("asset_b", [{ blocking: true, label: "“Bahar” v2, 1. kare" }]);
    const res = await run(t, "delete_media", { assetId: "asset_b" });
    expect(res.data).toMatchObject({
      ok: false,
      deletable: false,
      usedBy: ["“Bahar” v2, 1. kare"],
    });
    expect(cards(t.state)).toHaveLength(0);
    expect(t.state.assetDeletes).toEqual([]);
  });

  it("lists, renames and deletes music tracks", async () => {
    const t = setup({ decide: true });
    t.cm.music.push(
      {
        id: "trk_1",
        brandId: "brand_1",
        title: "Eski",
        moods: [],
        tempo: null,
        bpm: 96,
        durationMs: 30_000,
        origin: "upload",
      },
      {
        id: "trk_2",
        brandId: null,
        title: "Genel",
        moods: ["sakin"],
        tempo: "slow",
        bpm: null,
        durationMs: null,
        origin: "generated",
      },
      {
        id: "trk_3",
        brandId: "brand_2",
        title: "Başka",
        moods: [],
        tempo: null,
        bpm: null,
        durationMs: null,
        origin: "upload",
      },
    );
    const list = await t.ex.execute("list_music", {});
    const tracks = list.data.tracks as { trackId: string; library: string }[];
    expect(tracks.map((x) => x.trackId)).toEqual(["trk_1", "trk_2"]);
    expect(tracks[1]?.library).toBe("global");
    const renamed = await t.ex.execute("update_music_track", { trackId: "trk_1", title: "Yeni" });
    expect(renamed.data).toMatchObject({ ok: true, title: "Yeni" });
    const gone = await run(t, "delete_music_track", { trackId: "trk_1" });
    expect(gone.data).toMatchObject({ ok: true, deleted: true });
    expect(t.cm.musicDeletes).toEqual(["trk_1"]);
    expect(cards(t.state)).toHaveLength(1);
  });

  it("generate_music says so when generation is off (no card, no job)", async () => {
    const t = setup({ decide: true });
    const res = await run(t, "generate_music", { mood: "sıcak akustik" });
    expect(res.data).toMatchObject({ ok: false, reason: "generation_disabled" });
    expect(cards(t.state)).toHaveLength(0);
    expect(t.cm.musicGenerates).toEqual([]);
  });

  it("generate_music shows the paid card with the cost, then queues the job", async () => {
    const t = setup({ decide: true });
    t.cm.musicGenerationEnabled = true;
    const res = await run(t, "generate_music", {
      mood: "sıcak akustik",
      tempo: "fast",
      durationSec: 60,
      brandId: "gituar",
    });
    expect(res.data).toMatchObject({ ok: true, jobId: "job_music_1", brandId: "brand_2" });
    expect(t.cm.musicGenerates).toEqual([
      { brandId: "brand_2", scope: "brand", mood: "sıcak akustik", tempo: "fast", durationSec: 60 },
    ]);
    const card = cards(t.state)[0];
    expect(card?.type === "consent" ? card.detail : "").toMatch(/ücretli · tahmini ≈ 0,150 \$/);
  });

  it("generate_music does not queue anything when the owner says no", async () => {
    const t = setup({ decide: false });
    t.cm.musicGenerationEnabled = true;
    const res = await run(t, "generate_music", { mood: "neşeli" });
    expect(res.data).toMatchObject({ allowed: false });
    expect(t.cm.musicGenerates).toEqual([]);
  });

  it("musicConsentDetail names the length, library and price", () => {
    const text = musicConsentDetail({
      mood: "umutlu",
      tempo: "slow",
      durationSec: 30,
      brandName: "MTM Agro",
      scope: "brand",
    });
    expect(text).toContain("30 sn");
    expect(text).toContain("MTM Agro");
    expect(text).toContain("0,075 $");
  });
});

// --- import_media_from_file -------------------------------------------------------------------

describe("import_media_from_file: path safety", () => {
  let root: string;
  let home: string;
  let outside: string;
  let png: Uint8Array;

  beforeAll(async () => {
    root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "studio-cm-")));
    home = path.join(root, "home");
    outside = path.join(root, "outside");
    await fs.mkdir(path.join(home, "Desktop"), { recursive: true });
    await fs.mkdir(path.join(home, ".ssh"), { recursive: true });
    await fs.mkdir(path.join(home, "Library", "Keychains"), { recursive: true });
    await fs.mkdir(path.join(home, "Library", "Mobile Documents"), { recursive: true });
    await fs.mkdir(outside, { recursive: true });
    png = new Uint8Array(
      await sharp({ create: { width: 30, height: 20, channels: 3, background: "#1f6e43" } })
        .png()
        .toBuffer(),
    );
    await fs.writeFile(path.join(home, "Desktop", "logo.png"), png);
    await fs.writeFile(path.join(home, "Library", "Mobile Documents", "foto.png"), png);
    await fs.writeFile(
      path.join(home, ".ssh", "id_ed25519"),
      "-----BEGIN OPENSSH PRIVATE KEY-----",
    );
    await fs.writeFile(path.join(home, ".ssh", "pic.png"), png);
    await fs.writeFile(path.join(home, "Library", "Keychains", "k.png"), png);
    await fs.writeFile(path.join(home, "Desktop", ".gizli.png"), png);
    await fs.writeFile(path.join(home, "Desktop", "notlar.txt"), "merhaba dünya");
    await fs.writeFile(path.join(home, "Desktop", "sahte.png"), "aslında metin");
    await fs.writeFile(path.join(outside, "secret.png"), png);
    // Links out of the home folder and into a hidden folder.
    await fs.symlink(path.join(outside, "secret.png"), path.join(home, "Desktop", "kacis.png"));
    await fs.symlink(outside, path.join(home, "Desktop", "disari"));
    await fs.symlink(
      path.join(home, ".ssh", "pic.png"),
      path.join(home, "Desktop", "ssh-link.png"),
    );
    await fs.symlink("/etc", path.join(home, "Desktop", "etc"));
  });

  afterAll(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  it("accepts a file in the home folder (and iCloud Drive)", async () => {
    await expect(
      resolveLocalFile(path.join(home, "Desktop", "logo.png"), home),
    ).resolves.toMatchObject({
      real: path.join(home, "Desktop", "logo.png"),
    });
    await expect(resolveLocalFile("~/Desktop/logo.png", home)).resolves.toBeTruthy();
    await expect(
      resolveLocalFile(path.join(home, "Library", "Mobile Documents", "foto.png"), home),
    ).resolves.toBeTruthy();
  });

  it("refuses relative paths, files outside home and missing files", async () => {
    await expect(resolveLocalFile("Desktop/logo.png", home)).rejects.toThrow(/mutlak/);
    await expect(resolveLocalFile(path.join(outside, "secret.png"), home)).rejects.toThrow(
      /ana klasör/,
    );
    await expect(resolveLocalFile(`${home}/../outside/secret.png`, home)).rejects.toThrow(
      /ana klasör/,
    );
    await expect(resolveLocalFile("/etc/passwd", home)).rejects.toThrow(/ana klasör/);
    await expect(resolveLocalFile(path.join(home, "Desktop", "yok.png"), home)).rejects.toThrow(
      /bulunamadı/,
    );
    await expect(resolveLocalFile(path.join(home, "Desktop"), home)).rejects.toThrow(/dosya değil/);
  });

  it("refuses symlink escapes", async () => {
    await expect(resolveLocalFile(path.join(home, "Desktop", "kacis.png"), home)).rejects.toThrow(
      /ana klasör/,
    );
    await expect(
      resolveLocalFile(path.join(home, "Desktop", "disari", "secret.png"), home),
    ).rejects.toThrow(/ana klasör/);
    await expect(
      resolveLocalFile(path.join(home, "Desktop", "etc", "hosts"), home),
    ).rejects.toThrow(/ana klasör|bulunamadı/);
    await expect(
      resolveLocalFile(path.join(home, "Desktop", "ssh-link.png"), home),
    ).rejects.toThrow(/gizli/);
  });

  it("refuses hidden folders, hidden files and ~/Library", async () => {
    await expect(resolveLocalFile(path.join(home, ".ssh", "id_ed25519"), home)).rejects.toThrow(
      /gizli/,
    );
    await expect(resolveLocalFile("~/.ssh/pic.png", home)).rejects.toThrow(/gizli/);
    await expect(resolveLocalFile(path.join(home, "Desktop", ".gizli.png"), home)).rejects.toThrow(
      /gizli/,
    );
    await expect(
      resolveLocalFile(path.join(home, "Library", "Keychains", "k.png"), home),
    ).rejects.toThrow(/sistem/);
    await expect(
      resolveLocalFile(path.join(home, "Desktop", "..", ".ssh", "pic.png"), home),
    ).rejects.toThrow(/gizli/);
  });

  it("imports a picture once (one file, no copies) through the executor", async () => {
    const t = setup({ homeDir: home });
    t.stop();
    const first = await t.ex.execute("import_media_from_file", {
      path: path.join(home, "Desktop", "logo.png"),
      kind: "logo",
    });
    expect(first.isError).toBe(false);
    expect(first.data).toMatchObject({
      ok: true,
      kind: "logo",
      mimeType: "image/png",
      existed: false,
    });
    expect(t.state.uploads).toEqual([
      {
        brandId: "brand_1",
        kind: "logo",
        source: "upload",
        width: 30,
        height: 20,
        bytes: png.byteLength,
      },
    ]);
    const again = await t.ex.execute("import_media_from_file", {
      path: path.join(home, "Desktop", "logo.png"),
    });
    expect(again.data).toMatchObject({ ok: true, existed: true });
    expect(t.state.uploads).toHaveLength(1);
  });

  it("refuses wrong types (by the bytes, not the name) and blocked paths in the executor", async () => {
    const t = setup({ homeDir: home });
    t.stop();
    const text = await t.ex.execute("import_media_from_file", {
      path: path.join(home, "Desktop", "notlar.txt"),
    });
    expect(text.isError).toBe(true);
    expect(String(text.data.error)).toMatch(/desteklenen/);
    const fake = await t.ex.execute("import_media_from_file", {
      path: path.join(home, "Desktop", "sahte.png"),
    });
    expect(fake.isError).toBe(true);
    const wrongKind = await t.ex.execute("import_media_from_file", {
      path: path.join(home, "Desktop", "logo.png"),
      kind: "audio",
    });
    expect(wrongKind.isError).toBe(true);
    expect(String(wrongKind.data.error)).toMatch(/ses değil/);
    const secret = await t.ex.execute("import_media_from_file", {
      path: path.join(home, ".ssh", "id_ed25519"),
    });
    expect(secret.isError).toBe(true);
    expect(t.state.uploads).toEqual([]);
  });

  it("is refused in a customer conversation", async () => {
    const t = setup({ homeDir: home, audience: "client" });
    t.stop();
    const res = await t.ex.execute("import_media_from_file", {
      path: path.join(home, "Desktop", "logo.png"),
    });
    expect(res.isError).toBe(true);
    expect(t.state.uploads).toEqual([]);
  });

  it("LocalFileError is the refusal type", async () => {
    await expect(resolveLocalFile("relative", home)).rejects.toBeInstanceOf(LocalFileError);
  });
});

describe("sniffMedia", () => {
  const bytes = (...parts: (string | number[])[]) => {
    const out: number[] = [];
    for (const p of parts) {
      if (typeof p === "string") for (const ch of p) out.push(ch.charCodeAt(0));
      else out.push(...p);
    }
    return new Uint8Array([...out, ...new Array(16).fill(0)]);
  };
  it("tells pictures, video and audio apart from their bytes", () => {
    expect(sniffMedia(bytes([0x89], "PNG", [0x0d, 0x0a, 0x1a, 0x0a]))).toBe("image/png");
    expect(sniffMedia(bytes([0, 0, 0, 0x18], "ftypisom"))).toBe("video/mp4");
    expect(sniffMedia(bytes([0, 0, 0, 0x14], "ftypqt  "))).toBe("video/quicktime");
    expect(sniffMedia(bytes([0, 0, 0, 0x20], "ftypM4A "))).toBe("audio/mp4");
    expect(sniffMedia(bytes([0, 0, 0, 0x18], "ftypheic"))).toBeNull();
    expect(sniffMedia(bytes("RIFF", [0, 0, 0, 0], "WAVE"))).toBe("audio/wav");
    expect(sniffMedia(bytes("ID3", [3, 0]))).toBe("audio/mpeg");
    expect(sniffMedia(bytes([0xff, 0xfb, 0x90]))).toBe("audio/mpeg");
    expect(sniffMedia(bytes([0xff, 0xf1, 0x50]))).toBe("audio/aac");
    expect(sniffMedia(bytes("%PDF-1.7"))).toBeNull();
    expect(sniffMedia(bytes("merhaba"))).toBeNull();
  });
});
