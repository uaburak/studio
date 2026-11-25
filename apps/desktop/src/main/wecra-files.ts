/// <reference types="vite/client" />
// "Wecra dosyasından aktar" (W1), the main process's half: the Wecra files on this Mac and one
// file's document, read the way Wecra's own store reads it (its store code is vendored with the
// editor: src/store/local/{snapshot,journal}.ts, src/shared/schema/patch.ts) — but never where
// Wecra keeps it:
//
//   Wecra's workspace   ~/Library/Application Support/DesignerV2/Workspace
//                         files/<fileKey>/{meta.json, store.json, snapshot-<seq>.kiwi, journal-<seq>.log}
//                         blobs/<sha1[0..2]>/<sha1>   pictures, content-addressed
//                         schemas/<sha1>.kiwi         every schema stored data was written with
//
// `open` copies the file's directory (and the schemas) into Studio's folder, then merges the copy
// read-only: the head snapshot (else the previous one with its segments, as Wecra recovers), every
// journal segment after it — listed in store.json or written after it was saved (an open file) —
// frame by frame, each in its own schema, with Wecra's patch model (NodeTable), stopping at the
// first torn or damaged frame (the last edits an open Wecra app had not written yet; said in
// `notes`). The merged document and the pictures it uses are kept in the copy for `read`. Wecra's
// files are only ever read; an open Wecra app is never touched.
import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { access, copyFile, mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type {
  WecraFileInfo,
  WecraFilePart,
  WecraOpenedFile,
  WecraOutlineFrame,
  WecraOutlinePage,
} from "../shared/wecra-files.ts";

/** Wecra's workspace on this Mac (`STUDIO_WECRA_WORKSPACE` elsewhere: tests). */
export function defaultWecraWorkspace(): string {
  return (
    process.env.STUDIO_WECRA_WORKSPACE ||
    join(homedir(), "Library/Application Support/DesignerV2/Workspace")
  );
}

const FILE_KEY = /^[A-Za-z0-9_-]{1,64}$/;
const COPY_ID = /^[A-Za-z0-9_-]{1,64}-[0-9a-z]{6,20}$/;
const SHA1 = /^[0-9a-f]{40}$/;
const SNAPSHOT = /^snapshot-(\d{12})\.kiwi$/;
const SEGMENT = /^journal-(\d{12})\.log$/;
/** Copies older than this are removed when the next file opens. */
const COPY_TTL_MS = 6 * 60 * 60 * 1000;

// --- the vendored store code (types of what is used; the copy itself is @ts-nocheck) ----------

interface Guid {
  sessionID: number;
  localID: number;
}
interface KiwiNode {
  guid?: Guid;
  type?: string;
  name?: string;
  parentIndex?: { guid: Guid; position: string };
  size?: { x: number; y: number };
  transform?: { m02?: number; m12?: number };
  visible?: boolean;
  internalOnly?: boolean;
  resizeToFit?: boolean;
}
interface KiwiMessage {
  nodeChanges?: KiwiNode[];
}
interface NodeTableLike {
  readonly nodes: Map<string, KiwiNode>;
  apply(message: KiwiMessage): unknown;
  toMessage(opts?: { keepDerived?: boolean }): KiwiMessage;
  imageHashes(): Set<string>;
}
interface Frame {
  seq: number;
  message: Uint8Array;
}
interface Vendored {
  decodeSnapshotBytes(bytes: Uint8Array): {
    schema: Uint8Array;
    message: Uint8Array;
    current: boolean;
  };
  currentMessage(s: { schema: Uint8Array; message: Uint8Array; current: boolean }): KiwiMessage;
  scanSegment(
    bytes: Uint8Array,
    inflateRaw: (d: Uint8Array) => Uint8Array,
    expectSeq?: number,
  ): { header: { schemaSha1: string }; frames: Frame[]; badBytes: number; droppedFrames: number };
  decodeWithSchema(schema: Uint8Array, message: Uint8Array): { message: KiwiMessage };
  inflateRaw(d: Uint8Array): Uint8Array;
  fromMessage(message: KiwiMessage): NodeTableLike;
  decodeMessage(bytes: Uint8Array): KiwiMessage;
  encodeMessage(message: KiwiMessage): Uint8Array;
  schemaSha1: string;
}

const V = "../renderer/vendor/wecra-editor/src";
const modules = import.meta.glob([
  "../renderer/vendor/wecra-editor/src/store/local/snapshot.ts",
  "../renderer/vendor/wecra-editor/src/store/local/journal.ts",
  "../renderer/vendor/wecra-editor/src/store/kiwi/schemas.ts",
  "../renderer/vendor/wecra-editor/src/store/kiwi/codecs.ts",
  "../renderer/vendor/wecra-editor/src/shared/schema/patch.ts",
  "../renderer/vendor/wecra-editor/src/shared/schema/document.generated.ts",
]);

let vendored: Promise<Vendored | null> | null = null;

/** Wecra's store code, or null when this copy of Studio has no vendored Wecra. */
export function loadVendoredStore(): Promise<Vendored | null> {
  vendored ??= (async () => {
    const load = (path: string) => modules[`${V}/${path}`];
    const parts = [
      "store/local/snapshot.ts",
      "store/local/journal.ts",
      "store/kiwi/schemas.ts",
      "store/kiwi/codecs.ts",
      "shared/schema/patch.ts",
      "shared/schema/document.generated.ts",
    ].map(load);
    if (parts.some((p) => !p)) return null;
    const loaded = await Promise.all(parts.map((p) => (p as () => Promise<unknown>)()));
    // biome-ignore lint/suspicious/noExplicitAny: the vendored copy is untyped here (@ts-nocheck); `Vendored` types what is used
    const [snapshot, journal, schemas, codecs, patch, generated] = loaded as any[];
    return {
      decodeSnapshotBytes: snapshot.decodeSnapshotBytes,
      currentMessage: snapshot.currentMessage,
      scanSegment: journal.scanSegment,
      decodeWithSchema: schemas.decodeWithSchema,
      inflateRaw: codecs.nodeCodecs.inflateRaw,
      fromMessage: (m: KiwiMessage) => patch.NodeTable.fromMessage(m),
      decodeMessage: (b: Uint8Array) => generated.codec.decodeMessage(b),
      encodeMessage: (m: KiwiMessage) => generated.codec.encodeMessage(m),
      schemaSha1: generated.SCHEMA_SHA1,
    } satisfies Vendored;
  })();
  return vendored;
}

// --- the merge --------------------------------------------------------------------------------

interface Generation {
  snapshot: string;
  snapshotSeq: number;
  segments: string[];
}

interface StoreState {
  head?: Generation & { previous?: Generation | null };
}

const guidKey = (g: Guid | undefined) => (g ? `${g.sessionID}:${g.localID}` : "");
const own = (b: Uint8Array) => new Uint8Array(b);

async function exists(path: string): Promise<boolean> {
  try {
    await access(path, constants.R_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * The document of a Wecra file directory (a copy), merged: the snapshot, then every journal frame
 * after it in order, each decoded with the schema it was written with.
 */
export async function mergeWecraFile(
  dir: string,
  schemasDir: string,
  v: Vendored,
): Promise<{ table: NodeTableLike; notes: string[] }> {
  const notes: string[] = [];
  const names = await readdir(dir);
  let state: StoreState = {};
  try {
    state = JSON.parse(await readFile(join(dir, "store.json"), "utf8")) as StoreState;
  } catch {
    // Rebuilt from the directory (as Wecra does): the newest snapshot, the segments after it.
  }
  const generations: Generation[] = [];
  if (state.head?.snapshot) {
    generations.push({ ...state.head, segments: [...(state.head.segments ?? [])] });
    const p = state.head.previous;
    if (p?.snapshot)
      generations.push({
        ...p,
        segments: [...(p.segments ?? []), ...(state.head.segments ?? [])],
      });
  }
  const newest = names
    .map((n) => SNAPSHOT.exec(n))
    .filter((m): m is RegExpExecArray => m !== null)
    .sort((a, b) => Number(b[1]) - Number(a[1]))[0];
  if (!generations.length && newest)
    generations.push({ snapshot: newest[0], snapshotSeq: Number(newest[1]), segments: [] });
  if (!generations.length) throw new Error("Wecra dosyasında okunacak bir anlık görüntü yok.");

  let table: NodeTableLike | null = null;
  let gen: Generation | null = null;
  for (const g of generations) {
    try {
      const snap = v.decodeSnapshotBytes(own(await readFile(join(dir, g.snapshot))));
      table = v.fromMessage(v.currentMessage(snap));
      gen = g;
      break;
    } catch {
      notes.push(`${g.snapshot} okunamadı; bir önceki kayıt kullanıldı.`);
    }
  }
  if (!table || !gen) throw new Error("Wecra dosyası okunamadı (anlık görüntü bozuk).");

  // The segments written after store.json was saved (an open file) are part of it too.
  const listed = new Set(gen.segments);
  for (const n of names.filter((n) => SEGMENT.test(n)).sort())
    if (!listed.has(n) && Number(SEGMENT.exec(n)?.[1]) > gen.snapshotSeq) {
      gen.segments.push(n);
      listed.add(n);
    }
  gen.segments.sort();

  const schemas = new Map<string, Uint8Array>();
  let expect = gen.snapshotSeq + 1;
  for (const name of gen.segments) {
    if (!names.includes(name)) {
      notes.push(`${name} eksik; sonrasındaki değişiklikler okunmadı.`);
      break;
    }
    let scan: ReturnType<Vendored["scanSegment"]>;
    try {
      scan = v.scanSegment(own(await readFile(join(dir, name))), v.inflateRaw, expect);
    } catch {
      notes.push(`${name} okunamadı; sonrasındaki değişiklikler okunmadı.`);
      break;
    }
    let schema: Uint8Array | null = null;
    if (scan.header.schemaSha1 !== v.schemaSha1) {
      const sha = scan.header.schemaSha1;
      if (!SHA1.test(sha)) break;
      schema = schemas.get(sha) ?? null;
      if (!schema) {
        try {
          schema = own(await readFile(join(schemasDir, `${sha}.kiwi`)));
          schemas.set(sha, schema);
        } catch {
          notes.push(`${name}: şeması bulunamadı; sonrasındaki değişiklikler okunmadı.`);
          break;
        }
      }
    }
    for (const f of scan.frames) {
      table.apply(
        schema ? v.decodeWithSchema(schema, f.message).message : v.decodeMessage(f.message),
      );
      expect = f.seq + 1;
    }
    if (scan.badBytes) {
      notes.push(
        `${name}: son kısmı okunamadı (Wecra henüz yazmamış olabilir)${scan.droppedFrames ? `; ${scan.droppedFrames} değişiklik atlandı` : ""}.`,
      );
      break;
    }
  }
  return { table, notes };
}

const FRAME_TYPES = new Set(["FRAME", "SYMBOL", "INSTANCE"]);

/** The pages (Wecra's order) and their top-level frames. */
export function outlineOf(table: NodeTableLike): WecraOutlinePage[] {
  const children = new Map<string, KiwiNode[]>();
  for (const n of table.nodes.values()) {
    const p = guidKey(n.parentIndex?.guid);
    if (!p) continue;
    const list = children.get(p);
    if (list) list.push(n);
    else children.set(p, [n]);
  }
  const byPosition = (a: KiwiNode, b: KiwiNode) => {
    const pa = a.parentIndex?.position ?? "";
    const pb = b.parentIndex?.position ?? "";
    return pa < pb ? -1 : pa > pb ? 1 : 0;
  };
  return (children.get("0:0") ?? [])
    .filter((n) => n.type === "CANVAS" && !n.internalOnly)
    .sort(byPosition)
    .map((page) => ({
      id: guidKey(page.guid),
      name: page.name ?? "",
      frames: (children.get(guidKey(page.guid)) ?? [])
        .filter((n) => FRAME_TYPES.has(n.type ?? "") && !n.resizeToFit)
        .sort(byPosition)
        .map(
          (n): WecraOutlineFrame => ({
            id: guidKey(n.guid),
            name: n.name ?? "",
            width: Math.round(n.size?.x ?? 0),
            height: Math.round(n.size?.y ?? 0),
            x: n.transform?.m02 ?? 0,
            y: n.transform?.m12 ?? 0,
            visible: n.visible !== false,
          }),
        ),
    }));
}

// --- the service ------------------------------------------------------------------------------

export interface WecraFilesOptions {
  /** Wecra's workspace (read only). */
  workspace: string;
  /** Studio's folder for the copies. */
  copies: string;
  /** Wecra's store code (tests pass it; the app loads the vendored copy). */
  vendored?: () => Promise<Vendored | null>;
  now?: () => number;
}

export const WECRA_NOT_VENDORED =
  "Wecra düzenleyicisi bu Studio kopyasında yok; Wecra dosyaları okunamıyor.";

export class WecraFiles {
  constructor(private readonly o: WecraFilesOptions) {}

  private get files() {
    return join(this.o.workspace, "files");
  }

  /** The design files in Wecra's workspace (newest first; trashed ones left out). */
  async list(): Promise<WecraFileInfo[]> {
    let keys: string[];
    try {
      keys = await readdir(this.files);
    } catch {
      return [];
    }
    const out: WecraFileInfo[] = [];
    for (const key of keys.filter((k) => FILE_KEY.test(k))) {
      try {
        const meta = JSON.parse(await readFile(join(this.files, key, "meta.json"), "utf8")) as {
          name?: unknown;
          editorType?: unknown;
          updatedAt?: unknown;
          trashedAt?: unknown;
        };
        if (meta.trashedAt) continue;
        if (meta.editorType !== undefined && meta.editorType !== "design") continue;
        out.push({
          fileKey: key,
          name: typeof meta.name === "string" && meta.name ? meta.name : key,
          updatedAt: typeof meta.updatedAt === "number" ? meta.updatedAt : null,
        });
      } catch {
        // not a file (or still being created)
      }
    }
    return out.sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
  }

  private copyDir(copyId: string): string {
    if (!COPY_ID.test(copyId)) throw new Error("Geçersiz kopya.");
    return join(this.o.copies, copyId);
  }

  /** Copies the file out of Wecra's workspace, merges the copy and outlines its pages. */
  async open(fileKey: string): Promise<WecraOpenedFile> {
    if (!FILE_KEY.test(fileKey)) throw new Error("Geçersiz Wecra dosya anahtarı.");
    const v = await (this.o.vendored ?? loadVendoredStore)();
    if (!v) throw new Error(WECRA_NOT_VENDORED);
    const source = join(this.files, fileKey);
    if (!(await exists(join(source, "meta.json"))))
      throw new Error(`Wecra'da ${fileKey} anahtarlı dosya yok.`);
    await this.sweep();
    const now = this.o.now?.() ?? Date.now();
    const copyId = `${fileKey}-${now.toString(36)}${randomBytes(2).toString("hex")}`;
    const dir = this.copyDir(copyId);
    const fileCopy = join(dir, "file");
    const schemasCopy = join(dir, "schemas");
    const images = join(dir, "images");
    await mkdir(fileCopy, { recursive: true });
    await mkdir(schemasCopy, { recursive: true });
    await mkdir(images, { recursive: true });
    try {
      for (const name of await readdir(source)) {
        if (
          name === "meta.json" ||
          name === "store.json" ||
          SNAPSHOT.test(name) ||
          SEGMENT.test(name)
        )
          await copyFile(join(source, name), join(fileCopy, name));
      }
      const schemas = join(this.o.workspace, "schemas");
      for (const name of await readdir(schemas).catch(() => [] as string[]))
        if (/^[0-9a-f]{40}\.kiwi$/.test(name))
          await copyFile(join(schemas, name), join(schemasCopy, name));

      const meta = JSON.parse(await readFile(join(fileCopy, "meta.json"), "utf8")) as {
        name?: unknown;
      };
      const { table, notes } = await mergeWecraFile(fileCopy, schemasCopy, v);
      await writeFile(
        join(dir, "document.kiwi"),
        v.encodeMessage(table.toMessage({ keepDerived: true })),
      );
      const used = [...table.imageHashes()].filter((h) => SHA1.test(h)).sort();
      const present: string[] = [];
      const missing: string[] = [];
      for (const sha1 of used) {
        const blob = join(this.o.workspace, "blobs", sha1.slice(0, 2), sha1);
        try {
          await copyFile(blob, join(images, sha1));
          present.push(sha1);
        } catch {
          missing.push(sha1);
        }
      }
      if (missing.length)
        notes.push(`${missing.length} görsel Wecra'nın klasöründe yok (boş görünür).`);
      return {
        copyId,
        fileKey,
        name: typeof meta.name === "string" && meta.name ? meta.name : fileKey,
        pages: outlineOf(table),
        images: present,
        missingImages: missing,
        notes,
      };
    } catch (e) {
      await rm(dir, { recursive: true, force: true }).catch(() => {});
      throw e;
    }
  }

  /** The merged document or one of its pictures, from the copy. */
  async read(copyId: string, part: WecraFilePart): Promise<Uint8Array> {
    const dir = this.copyDir(copyId);
    if (part === "document") return own(await readFile(join(dir, "document.kiwi")));
    const sha1 = part.startsWith("image:") ? part.slice("image:".length) : "";
    if (!SHA1.test(sha1)) throw new Error("Geçersiz görsel.");
    return own(await readFile(join(dir, "images", sha1)));
  }

  async close(copyId: string): Promise<void> {
    await rm(this.copyDir(copyId), { recursive: true, force: true });
  }

  /** Copies left behind (a job that never closed its copy). */
  private async sweep(): Promise<void> {
    const now = this.o.now?.() ?? Date.now();
    for (const name of await readdir(this.o.copies).catch(() => [] as string[])) {
      if (!COPY_ID.test(name)) continue;
      const path = join(this.o.copies, name);
      const s = await stat(path).catch(() => null);
      if (s && now - s.mtimeMs > COPY_TTL_MS)
        await rm(path, { recursive: true, force: true }).catch(() => {});
    }
  }
}
