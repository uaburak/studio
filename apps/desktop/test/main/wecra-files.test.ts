// "Wecra dosyasından aktar" (W1, W6): the Wecra files of this Mac listed and one opened — copied out
// of Wecra's workspace first (nothing there is ever written), merged from its snapshot and the
// journal written after store.json (an open file), up to a torn tail — as an outline of its pages
// and the merged document with the pictures it uses.
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { WecraFiles } from "../../src/main/wecra-files.ts";

// The main process's tests also run where Wecra is not vendored (scripts/wecra-guard.mjs): the
// fixture is written with Wecra's own store code, so these need the copy.
const vendored = existsSync(
  resolve(import.meta.dirname, "../../src/renderer/vendor/wecra-editor/VERSION.json"),
);
const fixture = vendored ? await import("../wecra-fixture.ts") : null;
const { codec, FILE_KEY, PAGE_ID, PHOTO, writeFixtureWorkspace } =
  fixture ?? ({} as typeof import("../wecra-fixture.ts"));

const sha1 = (b: Uint8Array) => createHash("sha1").update(b).digest("hex");

/** Every file under `dir` with its size and mtime (what "untouched" means). */
function tree(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (d: string) => {
    for (const name of readdirSync(d)) {
      const p = join(d, name);
      const s = statSync(p);
      if (s.isDirectory()) walk(p);
      else out[p.slice(dir.length)] = `${s.size}:${s.mtimeMs}`;
    }
  };
  walk(dir);
  return out;
}

let root: string;
let workspace: string;
let copies: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "studio-wecra-"));
  workspace = join(root, "Workspace");
  copies = join(root, "copies");
  if (vendored) writeFixtureWorkspace(workspace, sha1);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe.skipIf(!vendored)("Wecra files", () => {
  it("lists the workspace's design files", async () => {
    const files = new WecraFiles({ workspace, copies });
    expect(await files.list()).toEqual([{ fileKey: FILE_KEY, name: "Fikstür", updatedAt: 1 }]);
    expect(await new WecraFiles({ workspace: join(root, "none"), copies }).list()).toEqual([]);
  });

  it("opens a copy: snapshot + journal merged, a torn tail noted, Wecra's files untouched", async () => {
    const before = tree(workspace);
    const files = new WecraFiles({ workspace, copies });
    const opened = await files.open(FILE_KEY);
    expect(tree(workspace)).toEqual(before);

    expect(opened.name).toBe("Fikstür");
    expect(opened.pages.map((p) => p.name)).toEqual(["Sosyal medya", "Kaynak"]);
    const page = opened.pages[0];
    expect(page?.id).toBe(PAGE_ID);
    // The journal's rename (seq 5) is in; the torn frame after it is not.
    expect(page?.frames.map((f) => f.name)).toEqual([
      "01 · Özellik · Akor",
      "02 · İpucu · Kapo nasıl",
      "02 · 2/2 · Tablo",
      "X kapak · 1500×500",
      "Bileşen",
    ]);
    expect(page?.frames[0]).toMatchObject({ width: 1080, height: 1350, x: 0, y: 0, visible: true });
    expect(opened.notes.join(" ")).toMatch(/son kısmı okunamadı/);
    expect(opened.images).toHaveLength(2);
    expect(opened.missingImages).toEqual([]);

    const doc = codec.decodeMessage(await files.read(opened.copyId, "document"));
    expect(doc.nodeChanges?.find((n) => n.name?.startsWith("02 · İpucu"))?.name).toBe(
      "02 · İpucu · Kapo nasıl",
    );
    expect(await files.read(opened.copyId, `image:${sha1(PHOTO)}`)).toEqual(PHOTO);
    await expect(files.read(opened.copyId, "image:../../x" as never)).rejects.toThrow();
    await expect(files.read("../etc-abcdefgh", "document")).rejects.toThrow();

    await files.close(opened.copyId);
    expect(readdirSync(copies)).toEqual([]);
    expect(readFileSync(join(workspace, "files", FILE_KEY, "meta.json"), "utf8")).toContain(
      "Fikstür",
    );
  });

  it("refuses an unknown or malformed file key", async () => {
    const files = new WecraFiles({ workspace, copies });
    await expect(files.open("../../etc")).rejects.toThrow(/Geçersiz/);
    await expect(files.open("Yok")).rejects.toThrow(/dosya yok/);
  });
});
