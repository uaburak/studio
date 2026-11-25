// A small Wecra file for "Wecra dosyasından aktar" (W6), written programmatically with Wecra's own
// store code (vendored): a snapshot and a journal segment in a workspace laid out as Wecra's —
//
//   page "Sosyal medya":   "01 · Özellik · Akor"  (an instance of a component + a picture)
//                          "02 · İpucu · Kapo"    and "02 · 2/2 · Tablo" (a carousel)
//                          "X kapak · 1500×500"   (no number)
//                          "Bileşen"              (a component master on the page itself)
//   page "Kaynak":         "Arka plan"            (a frame with a picture no post uses)
//   internal canvas:       a paint style the instance's master uses
//
// The journal renames "02 · İpucu · Kapo" to "02 · İpucu · Kapo nasıl" and ends in a torn frame (an
// open Wecra app writing).
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
// Relative paths (not `@shared/…`): the main process's tests and typecheck have no Wecra aliases.
import type {
  GUID,
  Message,
  NodeChange,
} from "../src/renderer/vendor/wecra-editor/src/shared/schema/document.generated.ts";
import {
  codec,
  SCHEMA_SHA1,
} from "../src/renderer/vendor/wecra-editor/src/shared/schema/document.generated.ts";
import { nodeCodecs } from "../src/renderer/vendor/wecra-editor/src/store/kiwi/codecs.ts";
import {
  encodeFrame,
  encodeHeader,
  segmentName,
  snapshotName,
} from "../src/renderer/vendor/wecra-editor/src/store/local/journal.ts";
import { encodeSnapshot } from "../src/renderer/vendor/wecra-editor/src/store/local/snapshot.ts";

export { codec };

export const FILE_KEY = "FixtureWecraFile01";
export const PAGE_ID = "5:1";

const g = (localID: number, sessionID = 5): GUID => ({ sessionID, localID });
const at = (x: number, y: number) => ({ m00: 1, m01: 0, m02: x, m10: 0, m11: 1, m12: y });
const solid = (r: number, gg: number, b: number) => [
  { type: "SOLID" as const, color: { r, g: gg, b, a: 1 }, opacity: 1, visible: true },
];

/** A picture's bytes (a PNG signature and a little more) and its SHA-1 (as Wecra keys it). */
export const PHOTO = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 7, 7, 7, 1]);
export const UNUSED_PHOTO = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 9, 9]);

export function sha1Bytes(hex: string): Uint8Array {
  return Uint8Array.from(hex.match(/../g) as string[], (h) => Number.parseInt(h, 16));
}

const node = (n: Partial<NodeChange> & { guid: GUID }): NodeChange =>
  ({ phase: "CREATED", ...n }) as NodeChange;

/** The file's snapshot as a kiwi Message (the store's shape). */
export function fixtureMessage(photoSha1: string, unusedSha1: string): Message {
  const page = (id: GUID, name: string, position: string) =>
    node({ guid: id, type: "CANVAS", name, parentIndex: { guid: g(0, 0), position } });
  const frame = (id: number, name: string, x: number, y: number, w = 1080, h = 1350, pos = "a") =>
    node({
      guid: g(id),
      type: "FRAME",
      name,
      parentIndex: { guid: g(1), position: pos },
      size: { x: w, y: h },
      transform: at(x, y),
      fillPaints: solid(0.95, 0.94, 0.9),
    });
  return {
    type: "NODE_CHANGES",
    sessionID: 0,
    ackID: 0,
    nodeChanges: [
      node({ guid: g(0, 0), type: "DOCUMENT", name: "Document" }),
      page(g(1), "Sosyal medya", "a"),
      page(g(2), "Kaynak", "b"),
      node({
        guid: g(2, 0),
        type: "CANVAS",
        name: "Internal Only Canvas",
        parentIndex: { guid: g(0, 0), position: "~" },
        internalOnly: true,
      } as Partial<NodeChange> & { guid: GUID }),
      // A paint style (on the internal canvas) the master's fill uses.
      node({
        guid: g(90),
        type: "RECTANGLE",
        name: "Marka/Turuncu",
        parentIndex: { guid: g(2, 0), position: "a" },
        styleType: "FILL",
        fillPaints: solid(1, 0.4, 0),
      } as Partial<NodeChange> & { guid: GUID }),
      // An unused style: left out.
      node({
        guid: g(91),
        type: "RECTANGLE",
        name: "Marka/Kullanılmayan",
        parentIndex: { guid: g(2, 0), position: "b" },
        styleType: "FILL",
        fillPaints: solid(0, 0, 1),
      } as Partial<NodeChange> & { guid: GUID }),
      frame(10, "01 · Özellik · Akor", 0, 0, 1080, 1350, "a"),
      node({
        guid: g(11),
        type: "INSTANCE",
        name: "Rozet",
        parentIndex: { guid: g(10), position: "a" },
        size: { x: 200, y: 80 },
        transform: at(80, 80),
        symbolData: { symbolID: g(50) },
      } as Partial<NodeChange> & { guid: GUID }),
      node({
        guid: g(12),
        type: "RECTANGLE",
        name: "Fotoğraf",
        parentIndex: { guid: g(10), position: "b" },
        size: { x: 600, y: 600 },
        transform: at(240, 400),
        fillPaints: [
          {
            type: "IMAGE",
            image: { hash: sha1Bytes(photoSha1) },
            imageScaleMode: "FILL",
            opacity: 1,
            visible: true,
          },
        ],
      } as Partial<NodeChange> & { guid: GUID }),
      node({
        guid: g(13),
        type: "TEXT",
        name: "Başlık",
        parentIndex: { guid: g(10), position: "c" },
        size: { x: 800, y: 60 },
        transform: at(80, 1100),
        textData: { characters: "Akorlar" },
        fontSize: 48,
        // A prototype link to another post's frame: points at nothing once 01 is alone.
        prototypeInteractions: [{ actions: [{ transitionNodeID: g(20) }] }],
      } as Partial<NodeChange> & { guid: GUID }),
      frame(20, "02 · İpucu · Kapo", 1180, 0, 1080, 1350, "b"),
      frame(21, "02 · 2/2 · Tablo", 4000, 1450, 1080, 1350, "c"),
      frame(30, "X kapak · 1500×500", 2360, 0, 1500, 500, "d"),
      // The master, a top-level component on the same page (never a slide of the import).
      node({
        guid: g(50),
        type: "SYMBOL",
        name: "Bileşen",
        parentIndex: { guid: g(1), position: "e" },
        size: { x: 200, y: 80 },
        transform: at(0, 3000),
        fillPaints: solid(1, 0.4, 0),
        styleIdForFill: { guid: g(90) },
      } as Partial<NodeChange> & { guid: GUID }),
      node({
        guid: g(51),
        type: "TEXT",
        name: "Rozet metni",
        parentIndex: { guid: g(50), position: "a" },
        size: { x: 180, y: 40 },
        transform: at(10, 20),
        textData: { characters: "Yeni" },
        fontSize: 24,
      } as Partial<NodeChange> & { guid: GUID }),
      node({
        guid: g(60),
        type: "FRAME",
        name: "Arka plan",
        parentIndex: { guid: g(2), position: "a" },
        size: { x: 500, y: 500 },
        transform: at(0, 0),
        fillPaints: [
          {
            type: "IMAGE",
            image: { hash: sha1Bytes(unusedSha1) },
            imageScaleMode: "FILL",
            opacity: 1,
            visible: true,
          },
        ],
      } as Partial<NodeChange> & { guid: GUID }),
    ],
  } as Message;
}

const SNAPSHOT_SEQ = 4;

/**
 * The fixture's workspace at `root` (files/<key>, blobs/, schemas/ as Wecra lays them out):
 * snapshot at seq 4, then one journal frame (seq 5) renaming 02, then a torn frame.
 */
export function writeFixtureWorkspace(root: string, sha1: (b: Uint8Array) => string): void {
  const photo = sha1(PHOTO);
  const unused = sha1(UNUSED_PHOTO);
  const dir = join(root, "files", FILE_KEY);
  mkdirSync(dir, { recursive: true });
  mkdirSync(join(root, "schemas"), { recursive: true });
  for (const [hash, bytes] of [
    [photo, PHOTO],
    [unused, UNUSED_PHOTO],
  ] as const) {
    mkdirSync(join(root, "blobs", hash.slice(0, 2)), { recursive: true });
    writeFileSync(join(root, "blobs", hash.slice(0, 2), hash), bytes);
  }
  writeFileSync(
    join(dir, "meta.json"),
    JSON.stringify({ fileKey: FILE_KEY, name: "Fikstür", editorType: "design", updatedAt: 1 }),
  );
  writeFileSync(
    join(dir, snapshotName(SNAPSHOT_SEQ)),
    encodeSnapshot(codec.encodeMessage(fixtureMessage(photo, unused))),
  );
  const rename: Message = {
    type: "NODE_CHANGES",
    sessionID: 5,
    ackID: 0,
    nodeChanges: [{ guid: g(20), name: "02 · İpucu · Kapo nasıl" } as NodeChange],
  } as Message;
  const header = encodeHeader({
    formatVersion: 1,
    documentFormatVersion: 1,
    schemaSha1: SCHEMA_SHA1,
    baseSeq: SNAPSHOT_SEQ + 1,
    createdAt: 0,
  });
  const meta = (seq: number) => ({
    seq,
    sessionID: 5,
    batchSeq: seq,
    wallClock: 0,
    hlc: "0000000000000000",
    kind: "edit" as const,
    label: "Yeniden adlandır",
  });
  const good = encodeFrame(
    meta(SNAPSHOT_SEQ + 1),
    codec.encodeMessage(rename),
    nodeCodecs.deflateRaw,
  );
  const torn = encodeFrame(
    meta(SNAPSHOT_SEQ + 2),
    codec.encodeMessage(rename),
    nodeCodecs.deflateRaw,
  );
  const segment = new Uint8Array(header.length + good.length + 20);
  segment.set(header, 0);
  segment.set(good, header.length);
  segment.set(torn.subarray(0, 20), header.length + good.length);
  writeFileSync(join(dir, segmentName(SNAPSHOT_SEQ + 1)), segment);
  // store.json lists the snapshot only: the segment was written after it (an open file).
  writeFileSync(
    join(dir, "store.json"),
    JSON.stringify({
      formatVersion: 1,
      documentFormatVersion: 1,
      head: {
        snapshot: snapshotName(SNAPSHOT_SEQ),
        snapshotSeq: SNAPSHOT_SEQ,
        segments: [],
        previous: null,
      },
    }),
  );
}
