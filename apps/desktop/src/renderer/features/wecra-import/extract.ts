// "Wecra dosyasından aktar" (W2): one post's document out of a whole Wecra file — only that
// post's frames, in slide order, side by side on one page (120 px apart, as `canvas.create` lays a
// post out: Wecra's `pageFrames` reads them back in that order), with everything they use and
// nothing else. Pure, on the file's merged kiwi Message (Wecra's own patch model, NodeTable), so
// it is lossless: every field the frames' layers have — Wecra-only ones too — is carried as it is.
//
// What a frame uses is found by its references (every GUID a kept node's fields hold, at any
// depth): a component's master (an instance's `symbolID`, a swapped instance, a component set),
// a style, a variable and its collection, an animation track — each pulled in whole, with what it
// uses in turn. A master that lived on another page (or among the other frames of this one) moves
// to a page of its own, "Bileşenler", so it is never a slide; the internal canvas keeps what is
// used of it (styles, variables, tracks). A reference to a layer of a frame that is left out (a
// prototype link to another post) points at nothing afterwards, as a deleted layer does in Wecra.
//
// Images are referenced by hash (SHA-1): the pictures the kept layers use are listed (`images`).
import type { GUID, Message, NodeChange } from "@shared/schema/document.generated";
import { DenseBlobs, messageImageHashes, NodeTable, rebaseBlobIndices } from "@shared/schema/patch";

/** Space between slides (as `canvas.create` and an imported post have them). */
export const SLIDE_GAP = 120;

export const COMPONENTS_PAGE_NAME = "Bileşenler";

const DOCUMENT = "0:0";

const key = (g: GUID | undefined | null) => (g ? `${g.sessionID}:${g.localID}` : "");

/** A whole Wecra document, indexed once for every post taken out of it. */
export interface WecraSource {
  table: NodeTable;
  /** Children by parent key. */
  children: Map<string, string[]>;
  /** Every key in snapshot order (DOCUMENT first, pre-order by position). */
  order: string[];
  /** The internal canvas (styles, variables, animation tracks), if any. */
  internal: string | null;
}

export function indexWecraDocument(message: Message): WecraSource {
  const table = NodeTable.fromMessage(message);
  const children = new Map<string, string[]>();
  let internal: string | null = null;
  for (const [k, n] of table.nodes) {
    const p = key(n.parentIndex?.guid);
    if (p && p !== k) {
      const list = children.get(p);
      if (list) list.push(k);
      else children.set(p, [k]);
    }
    if (n.type === "CANVAS" && (n as { internalOnly?: boolean }).internalOnly) internal = k;
  }
  return { table, children, order: table.orderedKeys(), internal };
}

const isGuid = (v: unknown): v is GUID =>
  !!v &&
  typeof v === "object" &&
  typeof (v as GUID).sessionID === "number" &&
  typeof (v as GUID).localID === "number" &&
  Object.keys(v).length === 2;

/** Every GUID a node's fields hold (not its own, not its parent's). */
export function nodeReferences(node: NodeChange): string[] {
  const out: string[] = [];
  const walk = (v: unknown) => {
    if (!v || typeof v !== "object" || ArrayBuffer.isView(v)) return;
    if (isGuid(v)) {
      out.push(key(v));
      return;
    }
    if (Array.isArray(v)) for (const x of v) walk(x);
    else for (const x of Object.values(v)) walk(x);
  };
  for (const [field, value] of Object.entries(node))
    if (field !== "guid" && field !== "parentIndex") walk(value);
  return out;
}

export interface ExtractOptions {
  /** The page the frames are on. */
  pageId: string;
  /** The post's frames, in slide order. */
  frameIds: readonly string[];
  gap?: number;
}

export interface ExtractedPost {
  /** The post's document (kiwi, as Wecra's store writes it). */
  message: Message;
  /** The pictures it uses (SHA-1). */
  images: string[];
  /** Masters, styles, variables, tracks pulled in for the frames. */
  pulled: number;
  /** References that point at layers left out (prototype links to other posts …). */
  dangling: number;
}

/** The post's document (see the top). */
export function extractPost(src: WecraSource, o: ExtractOptions): ExtractedPost {
  const { table, children } = src;
  const node = (k: string) => table.get(k);
  const parentOf = (k: string) => key(node(k)?.parentIndex?.guid);
  const page = node(o.pageId);
  if (page?.type !== "CANVAS") throw new Error(`Wecra sayfası yok: ${o.pageId}`);
  for (const id of o.frameIds)
    if (parentOf(id) !== o.pageId) throw new Error(`Kare bu sayfada değil: ${id}`);

  const keep = new Set<string>([DOCUMENT, o.pageId]);
  if (src.internal) keep.add(src.internal);
  const queue: string[] = [];
  const addSubtree = (root: string) => {
    const stack = [root];
    while (stack.length) {
      const k = stack.pop() as string;
      if (keep.has(k) || !node(k)) continue;
      keep.add(k);
      queue.push(k);
      for (const c of children.get(k) ?? []) stack.push(c);
    }
  };
  for (const id of o.frameIds) addSubtree(id);

  /** Masters (and component sets) moved to the components page. */
  const moved = new Set<string>();
  let pulled = 0;
  let dangling = 0;
  const ancestors = (k: string): string[] => {
    const out: string[] = [];
    const seen = new Set<string>();
    for (let p = parentOf(k); p && !seen.has(p); p = parentOf(p)) {
      seen.add(p);
      out.push(p);
    }
    return out;
  };
  const isMaster = (k: string) => {
    const n = node(k) as (NodeChange & { isStateGroup?: boolean }) | undefined;
    return n?.type === "SYMBOL" || (n?.type === "FRAME" && n.isStateGroup === true);
  };
  const pull = (ref: string) => {
    if (keep.has(ref) || !node(ref)) return;
    const up = [ref, ...ancestors(ref)];
    if (src.internal && up.includes(src.internal)) {
      // Under the internal canvas: its top-level node (a style, a variable set, a track) whole.
      const i = up.indexOf(src.internal);
      const anchor = up[i - 1] ?? ref;
      // Its owners in between (none, usually) stay as they are.
      for (const a of up.slice(i, up.length)) keep.add(a);
      addSubtree(anchor);
      pulled++;
      return;
    }
    // On a page: the outermost master (or component set) holding it, moved to "Bileşenler".
    let anchor: string | null = null;
    for (const a of up) if (isMaster(a)) anchor = a;
    if (!anchor) {
      dangling++;
      return;
    }
    addSubtree(anchor);
    moved.add(anchor);
    pulled++;
  };
  while (queue.length) {
    const k = queue.shift() as string;
    const n = node(k);
    if (n) for (const ref of nodeReferences(n)) pull(ref);
  }
  // A master inside another kept master moves with it, not on its own.
  for (const m of [...moved]) if (ancestors(m).some((a) => moved.has(a))) moved.delete(m);

  // The new components page, after the post's page (a key no node has).
  let componentsPage: NodeChange | null = null;
  if (moved.size) {
    let local = 10_000;
    while (table.get(`0:${local}`)) local++;
    const {
      pluginData: _p,
      editInfo: _e,
      ...rest
    } = page as NodeChange & {
      pluginData?: unknown;
      editInfo?: unknown;
    };
    componentsPage = {
      ...rest,
      guid: { sessionID: 0, localID: local },
      name: COMPONENTS_PAGE_NAME,
      parentIndex: { guid: { sessionID: 0, localID: 0 }, position: "#" },
    } as NodeChange;
  }

  // The slides side by side in their order.
  const at = new Map<string, number>();
  let x = 0;
  for (const id of o.frameIds) {
    at.set(id, x);
    x += Math.round((node(id)?.size?.x ?? 0) as number) + (o.gap ?? SLIDE_GAP);
  }

  const dense = new DenseBlobs(table.blobs);
  const nodeChanges: NodeChange[] = [];
  const write = (n: NodeChange) =>
    nodeChanges.push({
      ...(rebaseBlobIndices(table.model, n, (i) => dense.index(i)) as NodeChange),
      phase: "CREATED",
    });
  for (const k of src.order) {
    if (!keep.has(k)) continue;
    let n = node(k) as NodeChange;
    if (k === DOCUMENT) {
      const info = (n as { thumbnailInfo?: { nodeID?: GUID } }).thumbnailInfo;
      if (info && !keep.has(key(info.nodeID))) {
        const { thumbnailInfo: _t, ...rest } = n as NodeChange & { thumbnailInfo?: unknown };
        n = rest as NodeChange;
      }
    } else if (k === o.pageId) {
      // First of the pages: the one the editor opens (the post's slides).
      n = { ...n, parentIndex: { guid: { sessionID: 0, localID: 0 }, position: "!" } };
    } else if (at.has(k)) {
      const t = n.transform ?? { m00: 1, m01: 0, m02: 0, m10: 0, m11: 1, m12: 0 };
      n = { ...n, transform: { ...t, m02: at.get(k) as number, m12: 0 } };
    } else if (moved.has(k) && componentsPage) {
      n = {
        ...n,
        parentIndex: {
          guid: componentsPage.guid as GUID,
          position: n.parentIndex?.position ?? "!",
        },
      };
    }
    write(n);
    if (k === o.pageId && componentsPage) write(componentsPage);
  }
  const draft: Message = {
    type: "NODE_CHANGES",
    sessionID: 0,
    ackID: 0,
    nodeChanges,
    blobs: dense.blobs,
  } as Message;
  if (table.derivedDataVersion) draft.derivedDataVersion = table.derivedDataVersion;
  // In snapshot order again (a moved master after its new page: parents before children).
  const message = NodeTable.fromMessage(draft).toMessage({ keepDerived: true });
  return { message, images: [...messageImageHashes(message)].sort(), pulled, dangling };
}
