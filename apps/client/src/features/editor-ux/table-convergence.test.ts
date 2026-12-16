// wiki-v2 #999 (ADR 0057): the multi-editor convergence harness. Real tiptap editors with the fork's
// CustomTable (configured as production: `isRemoteTransaction: isChangeOrigin`) and the Docmost row/cell/header nodes,
// each bound by Collaboration to its own Y.Doc; a server Y.Doc that applies each client's updates over per-client FIFO
// links with latency (a discrete clock: no real sleeps) and, after each client frame, runs the REAL shared pad core
// (`@docmost/editor-ext` y-table-pad.ts) on the tables that frame touched, as the collab server's table sequencer does
// (apps/server authz/collab-ingress/table-sequencer.ts). The server side here is a MODEL of the sequencer's rules:
//   - affected tables only (every table a client frame changed, or inserted whole), never a sweep, never at load;
//   - the rollout gate: no pad while a writable connection without `cccTables=1` (an "old" tab) is connected;
//   - the old-writer cap: a second old writable connection on the document is refused (try later) and retries.
// Not modelled (the server's own specs cover them): the lease (one node here: always held), the duplicate detector (not
// exported), the skip conditions other than the gate, and the known-rectangular cache (it only skips a table with
// nothing to pad, so padding every touched table here writes the same pads).
// "Old" tabs are the pre-#999 bundle: the stock @tiptap/extension-table `Table` (prosemirror-tables pads every remote
// change in the view, and the next view update writes it to Yjs).
import { afterEach, describe, expect, it } from "vitest";
import { Editor, getSchema, type JSONContent } from "@tiptap/core";
import { StarterKit } from "@tiptap/starter-kit";
import { Collaboration, isChangeOrigin } from "@tiptap/extension-collaboration";
import { Table } from "@tiptap/extension-table";
import type { Node as PMNode } from "@tiptap/pm/model";
import { CellSelection, TableMap } from "@tiptap/pm/tables";
import { prosemirrorJSONToYXmlFragment, yXmlFragmentToProsemirrorJSON } from "@tiptap/y-tiptap";
// #1017: the server-side builders (TiptapTransformer → y-prosemirror) store an empty cell paragraph with no Y.XmlText.
import { prosemirrorJSONToYXmlFragment as legacyJSONToYXmlFragment } from "y-prosemirror";
import * as Y from "yjs";
import { applyOptionsFor, CustomTable, padYTable, TableView } from "@docmost/editor-ext";
import { cellExtensions } from "./table-sequencing.testkit";

// ---------------------------------------------------------------------------------------------------------------
// Editors and schema
// ---------------------------------------------------------------------------------------------------------------

type Kind = "fixed" | "old";
const TABLE_OPTIONS = { resizable: true, lastColumnResizable: true, allowTableNodeSelection: true, cellMinWidth: 49, View: TableView };
const starter = () => StarterKit.configure({ undoRedo: false, trailingNode: false });
const schema = getSchema([starter(), CustomTable.configure(TABLE_OPTIONS), ...cellExtensions()]);
/** The server's pad options (y-tiptap writes every non-null default attribute of a new node). */
const APPLY = applyOptionsFor(schema, true);

/** Origin of the server's updates on a client doc, and of the server's own pad transactions. */
const NET = "net";
const PAD_ORIGIN = { source: "server-pad" };

// ---------------------------------------------------------------------------------------------------------------
// Discrete clock and FIFO links
// ---------------------------------------------------------------------------------------------------------------

function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

type Ev = { t: number; s: number; fn: () => void | Promise<void> };
class Sim {
  t = 0;
  private q: Ev[] = [];
  private seq = 0;
  stopped: string | null = null;
  at(t: number, fn: Ev["fn"]): void {
    const ev = { t: Math.max(t, this.t), s: this.seq++, fn };
    let i = this.q.length;
    while (i > 0 && (this.q[i - 1].t > ev.t || (this.q[i - 1].t === ev.t && this.q[i - 1].s > ev.s))) i--;
    this.q.splice(i, 0, ev);
  }
  /** Run events up to `until` (virtual ms). */
  async run(until = Number.POSITIVE_INFINITY, maxEvents = 400_000): Promise<void> {
    let n = 0;
    while (this.q.length && !this.stopped && this.q[0].t <= until) {
      const ev = this.q.shift()!;
      this.t = ev.t;
      const r = ev.fn();
      if (r) await r;
      if (++n > maxEvents) throw new Error("harness: event budget exceeded");
    }
    if (until !== Number.POSITIVE_INFINITY && !this.stopped) this.t = Math.max(this.t, until);
  }
}

/** One direction of one websocket: FIFO (a later send never overtakes), lost when the socket drops. */
class Link {
  private last = 0;
  private epoch = 0;
  constructor(
    private readonly sim: Sim,
    private readonly latency: () => number,
    private readonly deliver: (u: Uint8Array) => void,
  ) {}
  send(u: Uint8Array): void {
    const t = Math.max(this.sim.t + this.latency(), this.last);
    this.last = t;
    const epoch = this.epoch;
    this.sim.at(t, () => {
      if (epoch === this.epoch) this.deliver(u);
    });
  }
  /** The socket dropped: everything in flight is lost. */
  cut(): void {
    this.epoch++;
    this.last = 0;
  }
}

// ---------------------------------------------------------------------------------------------------------------
// The world: one server document, its sequencer model, clients
// ---------------------------------------------------------------------------------------------------------------

type Cell = string | { t?: string; h?: boolean; cs?: number; rs?: number };
const tokenText = (t: string) => `#${t};`;
const cellJSON = (c: Cell): JSONContent => {
  const o = typeof c === "string" ? { t: c } : c;
  return {
    type: o.h ? "tableHeader" : "tableCell",
    attrs: { colspan: o.cs ?? 1, rowspan: o.rs ?? 1 },
    content: [o.t ? { type: "paragraph", content: [{ type: "text", text: tokenText(o.t) }] } : { type: "paragraph" }],
  };
};
const docJSON = (rows: Cell[][]): JSONContent => ({
  type: "doc",
  content: [
    { type: "table", content: rows.map((r) => ({ type: "tableRow", content: r.map(cellJSON) })) },
    { type: "paragraph", content: [{ type: "text", text: "after" }] },
  ],
});
const grid = (rows: number, cols: number, prefix = "s"): Cell[][] =>
  Array.from({ length: rows }, (_, r) => Array.from({ length: cols }, (_, c) => `${prefix}${r}${c}`));
const R33 = grid(3, 3);

interface WorldOptions {
  rows?: Cell[][];
  /** The server pads (false: no normalization anywhere a fixed client is concerned). */
  pad?: boolean;
  /** The rollout gate: no pad while an old writer is connected. */
  gate?: boolean;
  /** The old-writer cap: at most one old writer per document. */
  cap?: boolean;
  seed?: number;
  /** Per-message latency, ms (FIFO per link). */
  latency?: (r: () => number, c: Client) => number;
  /** A remote cursor moves 1 ms after each delivery (the dispatch that used to flush a view-only pad). */
  awareness?: boolean;
  /** Stop the clock once the server's table is wider than this (a runaway). */
  widthCap?: number;
  /** An old tab's try-later backoff. */
  retryMs?: number;
  /** #1017: the stored page as the server-side builders wrote it (an empty cell's paragraph has no Y.XmlText). */
  legacy?: boolean;
}

interface DelTag {
  client: number;
  clock: number;
  len: number;
  tag: string;
}

class Client {
  online = false;
  wantOnline = true;
  refused = 0;
  action = "idle";
  inRemote = false;
  /** Y writes made outside a user action (a view update after a remote change or a cursor move). */
  idleWrites = 0;
  up!: Link;
  down!: Link;
  ed!: Editor;
  constructor(
    readonly w: World,
    readonly id: number,
    readonly kind: Kind,
    readonly doc: Y.Doc,
  ) {}
}

class World {
  readonly sim = new Sim();
  readonly r: () => number;
  sdoc: Y.Doc;
  readonly clients: Client[] = [];
  readonly opts: Required<Omit<WorldOptions, "rows" | "latency" | "legacy">> & Pick<WorldOptions, "latency">;
  readonly tokens = new Map<string, { by: number | "seed"; id: { client: number; clock: number } | null }>();
  readonly delTags: DelTag[] = [];
  /** #1017: each local transaction's own new items (clock range) with its tag, to tell what made a duplicate. */
  readonly insTags: DelTag[] = [];
  readonly stats = { frames: 0, pads: 0, padCells: 0, padAttrs: 0, gateSkips: 0, serverDeletes: 0, serverAttrReplaced: 0, capRefusals: 0, builds: 0 };
  tokenSeq = 0;
  /** Scenario time 0 (after the first syncs): `at`/`runTo` take times relative to it. */
  t0 = 0;
  private touched = new Set<Y.XmlElement>();
  private lifetime = 0;

  constructor(o: WorldOptions = {}) {
    this.opts = {
      pad: o.pad ?? true,
      gate: o.gate ?? true,
      cap: o.cap ?? true,
      seed: o.seed ?? 1,
      awareness: o.awareness ?? true,
      widthCap: o.widthCap ?? 40,
      retryMs: o.retryMs ?? 5000,
      latency: o.latency,
    };
    this.r = rng(this.opts.seed);
    const rows = o.rows ?? R33;
    const seedDoc = new Y.Doc();
    seedDoc.clientID = 1;
    (o.legacy ? legacyJSONToYXmlFragment : prosemirrorJSONToYXmlFragment)(schema, docJSON(rows), seedDoc.getXmlFragment("default"));
    for (const t of rows.flat()) {
      const text = typeof t === "string" ? t : t.t;
      if (text) this.tokens.set(text, { by: "seed", id: findToken(seedDoc, 1, 0, text) });
    }
    this.sdoc = this.newServerDoc(Y.encodeStateAsUpdate(seedDoc)); // the stored page
  }

  /** A server lifetime: the stored state loaded into a fresh document (nothing the previous lifetime knew). */
  private newServerDoc(stored: Uint8Array): Y.Doc {
    const sdoc = new Y.Doc({ gc: false });
    sdoc.clientID = 1000 + this.lifetime++;
    Y.applyUpdate(sdoc, stored, "load");
    sdoc.on("afterTransaction", (tr: Y.Transaction) => {
      if (tr.origin === PAD_ORIGIN) {
        // Nodes and text the pad removed (an attribute's previous value, replaced last-writer-wins, is not one).
        Y.iterateDeletedStructs(tr, tr.deleteSet, (st) => {
          if (st instanceof Y.Item && st.parentSub === null) this.stats.serverDeletes++;
          else if (st instanceof Y.Item) this.stats.serverAttrReplaced++;
        });
        return;
      }
      if (!isClientOrigin(tr.origin)) return;
      collectTables(tr, this.touched);
    });
    sdoc.on("update", (u: Uint8Array, origin: unknown) => {
      for (const c of this.clients) if (c.online && !(isClientOrigin(origin) && origin.client === c.id)) c.down.send(u);
    });
    return sdoc;
  }

  private latencyFor(c: Client): () => number {
    const f = this.opts.latency;
    return () => Math.max(1, Math.round(f ? f(this.r, c) : 50));
  }

  private oldWritersOnline(except?: Client): number {
    return this.clients.filter((c) => c !== except && c.online && c.kind === "old").length;
  }

  /** The server applied a client frame: the sequencer pads the tables it touched (the model of table-sequencer.ts). */
  private receive(c: Client, u: Uint8Array): void {
    this.stats.frames++;
    Y.applyUpdate(this.sdoc, u, { client: c.id });
    const tables = [...this.touched];
    this.touched.clear();
    if (tables.length && this.opts.pad) {
      if (this.opts.gate && this.oldWritersOnline() > 0) this.stats.gateSkips++;
      else this.padTables(tables);
    }
    if (maxWidth(this.sdoc) > this.opts.widthCap) {
      this.sim.stopped = `runaway: width > ${this.opts.widthCap}`;
    }
  }

  private padTables(tables: Y.XmlElement[]): void {
    let cells = 0;
    let attrs = 0;
    this.sdoc.transact(() => {
      for (const t of tables) {
        if (!isVisible(t)) continue;
        const r = padYTable(t, { schema, onBuild: () => this.stats.builds++ }, APPLY);
        cells += r.cells;
        attrs += r.attrs;
      }
    }, PAD_ORIGIN);
    if (cells || attrs) {
      this.stats.pads++;
      this.stats.padCells += cells;
      this.stats.padAttrs += attrs;
    }
  }

  async add(kind: Kind): Promise<Client> {
    const doc = new Y.Doc({ gc: false });
    const c = new Client(this, this.clients.length, kind, doc);
    doc.clientID = 10 + c.id;
    Y.applyUpdate(doc, Y.encodeStateAsUpdate(this.sdoc), NET); // the first sync, before the editor binds
    c.up = new Link(this.sim, this.latencyFor(c), (u) => this.receive(c, u));
    c.down = new Link(this.sim, this.latencyFor(c), (u) => this.deliver(c, u));
    doc.on("update", (u: Uint8Array, origin: unknown) => {
      if (origin !== NET && c.online) c.up.send(u);
    });
    doc.on("afterTransaction", (tr: Y.Transaction) => {
      if (tr.origin === NET) return;
      const wrote = tr.deleteSet.clients.size > 0 || !equalSV(tr.beforeState, tr.afterState);
      if (wrote && (c.action === "idle" || c.action === "aw") && !c.inRemote) c.idleWrites++;
      const tag = c.inRemote ? "ytiptap-remote" : c.action === "aw" ? "idle" : c.action;
      tr.deleteSet.clients.forEach((ds, client) => ds.forEach((d) => this.delTags.push({ client, clock: d.clock, len: d.len, tag })));
      const [from, to] = [tr.beforeState.get(doc.clientID) ?? 0, tr.afterState.get(doc.clientID) ?? 0];
      if (to > from) this.insTags.push({ client: doc.clientID, clock: from, len: to - from, tag });
    });
    this.clients.push(c);
    const element = document.createElement("div");
    document.body.appendChild(element);
    c.ed = new Editor({
      element,
      extensions: [
        starter(),
        Collaboration.configure({ document: doc, field: "default" }),
        kind === "fixed"
          ? CustomTable.configure({ ...TABLE_OPTIONS, isRemoteTransaction: isChangeOrigin, onRefused: () => c.refused++ })
          : Table.configure(TABLE_OPTIONS),
        ...cellExtensions(),
      ],
    });
    await new Promise((r) => setTimeout(r, 0));
    this.connect(c);
    return c;
  }

  private deliver(c: Client, u: Uint8Array): void {
    c.inRemote = true;
    try {
      Y.applyUpdate(c.doc, u, NET);
    } finally {
      c.inRemote = false;
    }
    if (this.opts.awareness) this.sim.at(this.sim.t + 1, () => c.online && aw(c));
  }

  /** Open the socket (an old tab may be refused: it keeps its edits and tries again later). */
  connect(c: Client): boolean {
    c.wantOnline = true;
    if (c.online) return true;
    if (this.opts.cap && c.kind === "old" && this.oldWritersOnline(c) > 0) {
      this.stats.capRefusals++;
      this.sim.at(this.sim.t + this.opts.retryMs, () => {
        if (c.wantOnline && !c.online) this.connect(c);
      });
      return false;
    }
    c.online = true;
    // Sync step 1/2 both ways, then every later update in FIFO order behind them.
    c.up.send(Y.encodeStateAsUpdate(c.doc, Y.encodeStateVector(this.sdoc)));
    c.down.send(Y.encodeStateAsUpdate(this.sdoc, Y.encodeStateVector(c.doc)));
    return true;
  }

  disconnect(c: Client, o: { leave?: boolean } = {}): void {
    if (o.leave) c.wantOnline = false;
    c.online = false;
    c.up.cut();
    c.down.cut();
  }

  /** The server process dies: everything since `stored` is gone from it, every socket drops. */
  crash(stored: Uint8Array): void {
    for (const c of this.clients) if (c.online) this.disconnect(c);
    this.sdoc.destroy();
    this.touched = new Set();
    this.sdoc = this.newServerDoc(stored);
  }

  /** Deliver everything, let every cursor move, repeat until nothing changes. */
  async quiesce(horizon = 60_000): Promise<void> {
    const until = this.sim.t + horizon;
    for (let k = 0; k < 6; k++) {
      await this.sim.run(until);
      if (this.sim.stopped) return;
      for (const c of this.clients) if (c.online) aw(c);
      await this.sim.run(until);
    }
  }

  at(dt: number, fn: () => void | Promise<void>): void {
    this.sim.at(this.t0 + dt, fn);
  }

  runTo(dt: number): Promise<void> {
    return this.sim.run(this.t0 + dt);
  }

  /** The tab is closed: it stops editing now and its socket closes once its last frame is out (`after` ms). */
  leave(c: Client, after = 2000): void {
    c.wantOnline = false;
    this.sim.at(this.sim.t + after, () => this.disconnect(c, { leave: true }));
  }

  destroy(): void {
    for (const c of this.clients) c.ed.destroy();
  }
}

const isClientOrigin = (o: unknown): o is { client: number } => typeof o === "object" && o !== null && "client" in o;
const equalSV = (a: Map<number, number>, b: Map<number, number>): boolean => {
  if (a.size !== b.size) return false;
  for (const [k, v] of a) if (b.get(k) !== v) return false;
  return true;
};

/** The sequencer's "affected tables": the nearest table above each changed type, and tables inserted whole. */
function collectTables(tr: Y.Transaction, out: Set<Y.XmlElement>): void {
  for (const type of tr.changed.keys()) {
    const t = tableAbove(type);
    if (t) out.add(t);
  }
  const store = tr.doc.store;
  for (const [client, after] of tr.afterState) {
    const before = tr.beforeState.get(client) ?? 0;
    if (after <= before) continue;
    const structs = store.clients.get(client);
    if (!structs) continue;
    for (let i = Y.findIndexSS(structs, before); i < structs.length; i++) {
      const s = structs[i];
      if (s.id.clock >= after) break;
      if (s instanceof Y.Item && !s.deleted && s.content instanceof Y.ContentType) {
        const type = s.content.type;
        if (type instanceof Y.XmlElement && type.nodeName === "table") out.add(type);
      }
    }
  }
}

function tableAbove(type: Y.AbstractType<any>): Y.XmlElement | null {
  for (let t: Y.AbstractType<any> | null = type; t; t = t._item ? (t._item.parent as Y.AbstractType<any>) : null) {
    if (t instanceof Y.XmlElement && t.nodeName === "table") return t;
  }
  return null;
}

function isVisible(type: Y.AbstractType<any>): boolean {
  if (type.doc === null) return false;
  for (let t = type; t._item !== null; t = t._item.parent as Y.AbstractType<any>) if (t._item.deleted) return false;
  return true;
}

// ---------------------------------------------------------------------------------------------------------------
// Reading documents
// ---------------------------------------------------------------------------------------------------------------

const yJSON = (d: Y.Doc) => yXmlFragmentToProsemirrorJSON(d.getXmlFragment("default"));
const yNode = (d: Y.Doc): PMNode => schema.nodeFromJSON(yJSON(d));
function tablesOf(docNode: PMNode): PMNode[] {
  const out: PMNode[] = [];
  docNode.descendants((n) => {
    if (n.type.name === "table") out.push(n);
    return n.type.name !== "table";
  });
  return out;
}
const firstTable = (docNode: PMNode): PMNode | null => tablesOf(docNode)[0] ?? null;
const rowWidths = (t: PMNode): number[] => {
  const map = TableMap.get(t);
  const widths = new Array<number>(map.height).fill(0);
  // Width per row as TableMap's `findWidth` counts it (carried rowspans included): the row's distinct cells × colspan.
  for (let r = 0; r < map.height; r++) {
    const seen = new Set<number>();
    for (let c = 0; c < map.width; c++) {
      const p = map.map[r * map.width + c];
      if (p !== undefined && !seen.has(p)) {
        seen.add(p);
        widths[r] += t.nodeAt(p)!.attrs.colspan as number;
      }
    }
  }
  return widths;
};
const childWidths = (t: PMNode): number[] => {
  const out: number[] = [];
  t.forEach((row) => {
    let w = 0;
    row.forEach((cell) => (w += cell.attrs.colspan as number));
    out.push(w);
  });
  return out;
};
const isRect = (t: PMNode): boolean => {
  const p = TableMap.get(t).problems;
  return !p || p.every((x) => x.type === "colwidth mismatch");
};
const widthOf = (t: PMNode): number => TableMap.get(t).width;
function maxWidth(d: Y.Doc): number {
  const t = firstTable(yNode(d));
  return t ? Math.max(0, ...childWidths(t)) : 0;
}
/** Columns where every cell is empty. */
function emptyColumns(t: PMNode): number {
  const m = TableMap.get(t);
  let n = 0;
  for (let c = 0; c < m.width; c++) {
    let empty = true;
    for (let r = 0; r < m.height && empty; r++) {
      const p = m.map[r * m.width + c];
      if (p === undefined || t.nodeAt(p)!.textContent) empty = false;
    }
    if (empty) n++;
  }
  return n;
}

interface Report {
  /** Every live document's full Yjs encoding is the same bytes. */
  bytesEqual: boolean;
  /** Their ProseMirror JSON is the same. */
  converged: boolean;
  sameStateVectors: boolean;
  viewEqualsY: boolean;
  rectangular: boolean;
  width: number;
  height: number;
  rows: number[];
  empty: number;
  lost: string[];
  /** #1017: tokens that appear more than once (a text copied between containers twice). */
  dup: string[];
  /** Lost tokens per cause (see `attribute`). */
  causes: Record<string, number>;
  causeOf: Record<string, string>;
}

function report(w: World): Report {
  const live = w.clients.filter((c) => c.online);
  const docs = [w.sdoc, ...live.map((c) => c.doc)];
  const json = docs.map((d) => JSON.stringify(yJSON(d)));
  const bytes = docs.map((d) => Buffer.from(Y.encodeStateAsUpdate(d)).toString("base64"));
  const svs = docs.map((d) => Buffer.from(Y.encodeStateVector(d)).toString("base64"));
  const view = w.clients.every((c) => c.ed.state.doc.eq(c.ed.schema.nodeFromJSON(yJSON(c.doc))));
  const node = yNode(w.sdoc);
  const tables = tablesOf(node);
  const t = tables[0];
  const text = node.textContent;
  const lost = [...w.tokens.keys()].filter((k) => !text.includes(tokenText(k)));
  const dup = [...w.tokens.keys()].filter((k) => text.split(tokenText(k)).length > 2 && !copiedByOp(w, k));
  const causes: Record<string, number> = {};
  const causeOf: Record<string, string> = {};
  for (const k of lost) {
    const cause = (causeOf[k] = attribute(w, k));
    causes[cause] = (causes[cause] ?? 0) + 1;
  }
  return {
    bytesEqual: bytes.every((x) => x === bytes[0]),
    converged: json.every((x) => x === json[0]),
    sameStateVectors: svs.every((x) => x === svs[0]),
    viewEqualsY: view,
    rectangular: tables.every(isRect),
    width: t ? widthOf(t) : 0,
    height: t ? t.childCount : 0,
    rows: t ? rowWidths(t) : [],
    empty: t ? emptyColumns(t) : 0,
    lost,
    dup,
    causes,
    causeOf,
  };
}

/** Why a typed token is gone: the tag of the transaction that deleted it (or the nearest deleted ancestor). */
function attribute(w: World, tok: string): string {
  const info = w.tokens.get(tok);
  if (!info || !info.id) return info?.by === "seed" ? "seed" : "never-in-Y";
  const tagOf = (id: Y.ID) => {
    const tags = new Set<string>();
    for (const d of w.delTags) if (d.client === id.client && id.clock >= d.clock && id.clock < d.clock + d.len) tags.add(d.tag);
    return [...tags].sort().join("|");
  };
  // Every character of the token, then its ancestors: the first deletion some transaction recorded is the cause (an
  // item integrated into a parent another editor deleted concurrently is deleted by the apply, with no cause of its own).
  const store = w.sdoc.store;
  const chain: Y.Item[] = [];
  try {
    for (let k = 0; k < tokenText(tok).length; k++) chain.push(Y.getItem(store, Y.createID(info.id.client, info.id.clock + k)) as Y.Item);
  } catch {
    return "missing-at-server";
  }
  for (let it: Y.Item | null = (chain[0].parent as Y.AbstractType<any>)._item; it; it = (it.parent as Y.AbstractType<any>)._item) chain.push(it);
  // ":pad" marks a token that sat in a cell the server's pad created (a server lifetime's client id is 1000+).
  const pad = chain.some((it) => it.id.client >= 1000 && it.content instanceof Y.ContentType) ? ":pad" : "";
  const deleted = chain.filter((it) => it.deleted);
  if (deleted.length === 0) return "not-deleted" + pad;
  const tags = new Set(deleted.flatMap((it) => tagOf(it.id).split("|").filter(Boolean)));
  const user = [...tags].filter((t) => USER_OPS.includes(t)).sort();
  if (user.length) return user.join("|") + pad;
  // The outermost deletion is the token's whole Y.XmlText while its paragraph stays: y-tiptap dropped a sibling text.
  const root = deleted[deleted.length - 1];
  const paragraph = (root.parent as Y.AbstractType<any>)._item;
  if (root.content instanceof Y.ContentType && root.content.type instanceof Y.XmlText && paragraph && !paragraph.deleted)
    return YTIPTAP_FIRST_TEXT + pad;
  return ([...tags].sort().join("|") || "untagged") + pad;
}

/**
 * #1017: a duplicated token is explained when one of its live copies was written by an op that copies content on
 * purpose (a merge moves a cell's content into another cell; undo/redo re-insert it): two such ops on the same cell
 * copy it twice. A copy written by typing or by a render is y-tiptap's first-text duplication.
 */
const COPY_OPS = ["mergeCells", "splitCell", "undo", "redo"];
function copiedByOp(w: World, tok: string): boolean {
  const tags = new Set<string>();
  w.sdoc.store.clients.forEach((structs) => {
    for (const st of structs) {
      if (!(st instanceof Y.Item) || st.deleted || !(st.content instanceof Y.ContentString) || !st.content.str.includes(tokenText(tok))) continue;
      for (const t of w.insTags) if (t.client === st.id.client && st.id.clock >= t.clock && st.id.clock < t.clock + t.len) tags.add(t.tag);
    }
  });
  return [...tags].some((t) => COPY_OPS.includes(t));
}

/** Ops that remove content on purpose: a token lost under one of these is the op's effect, not a convergence loss. */
const USER_OPS = ["deleteRow", "deleteColumn", "mergeCells", "undo", "redo"];
/**
 * y-tiptap's concurrent-first-text loss (#160 class; #1017, fixed by the fork's y-tiptap patch): two editors each
 * create the first Y.XmlText of the same empty paragraph, and stock y-tiptap 3.3.1 later deletes one of the two whole
 * texts (when it applies the other's, or on its next write). Its signature: a token's whole Y.XmlText deleted while its
 * paragraph stays, by no op that removes content. Kept as the detector: the fuzz below asserts it never happens.
 */
const YTIPTAP_FIRST_TEXT = "ytiptap-first-text";

// ---------------------------------------------------------------------------------------------------------------
// Editor operations
// ---------------------------------------------------------------------------------------------------------------

function aw(c: Client): void {
  if (c.ed.isDestroyed) return;
  c.action = "aw";
  c.ed.view.dispatch(c.ed.state.tr.setMeta("awareness", true));
  c.action = "idle";
}

function cellAt(c: Client, r: number, ci: number): { pos: number; node: PMNode } | null {
  let tablePos = -1;
  let table: PMNode | null = null;
  c.ed.state.doc.descendants((n, p) => {
    if (table) return false;
    if (n.type.name === "table") {
      table = n;
      tablePos = p;
      return false;
    }
    return true;
  });
  const t = table as PMNode | null;
  if (!t || r < 0 || r >= t.childCount) return null;
  let pos = tablePos + 1;
  for (let i = 0; i < r; i++) pos += t.child(i).nodeSize;
  const row = t.child(r);
  const idx = ci < 0 ? row.childCount + ci : ci;
  if (idx < 0 || idx >= row.childCount) return null;
  pos += 1;
  for (let j = 0; j < idx; j++) pos += row.child(j).nodeSize;
  return { pos, node: row.child(idx) };
}

function select(c: Client, r: number, ci: number): boolean {
  const x = cellAt(c, r, ci);
  if (x) c.ed.commands.setTextSelection(x.pos + 2);
  return !!x;
}

function act(c: Client, name: string, run: () => boolean): boolean {
  c.action = name;
  try {
    return run();
  } finally {
    c.action = "idle";
  }
}

/** Type a token at the end of the cell (r, ci) (by child index; -1 = the row's last cell). Names are per world. */
function typeIn(c: Client, r: number, ci: number, tok = `k${++c.w.tokenSeq}`): boolean {
  const x = cellAt(c, r, ci);
  if (!x) return false;
  const before = Y.getState(c.doc.store, c.doc.clientID);
  act(c, "type", () => c.ed.commands.insertContentAt(x.pos + x.node.nodeSize - 2, tokenText(tok)));
  c.w.tokens.set(tok, { by: c.id, id: findToken(c.doc, c.doc.clientID, before, tok) });
  return true;
}

/** The Yjs id of the first character of a token `client` wrote at or after clock `from`. */
function findToken(doc: Y.Doc, client: number, from: number, tok: string): { client: number; clock: number } | null {
  const structs = doc.store.clients.get(client) ?? [];
  if (from >= Y.getState(doc.store, client)) return null;
  for (let i = from > 0 ? Y.findIndexSS(structs, from) : 0; i < structs.length; i++) {
    const s = structs[i];
    const str = s instanceof Y.Item && s.content instanceof Y.ContentString ? s.content.str : null;
    if (str && str.includes(tokenText(tok))) return { client: s.id.client, clock: s.id.clock + str.indexOf(tokenText(tok)) };
  }
  return null;
}

const tableOp =
  (name: "addColumnAfter" | "addColumnBefore" | "addRowAfter" | "addRowBefore" | "deleteColumn" | "deleteRow" | "splitCell") =>
  (c: Client, r = 1, ci = 0): boolean => {
    if (!select(c, r, ci)) return false;
    return act(c, name, () => c.ed.commands[name]());
  };
const addCol = tableOp("addColumnAfter");
const addRow = tableOp("addRowAfter");
const delCol = tableOp("deleteColumn");
const delRow = tableOp("deleteRow");
const split = tableOp("splitCell");
function merge(c: Client, r: number, ci: number, down = false): boolean {
  const a = cellAt(c, r, ci);
  const b = down ? cellAt(c, r + 1, ci) : cellAt(c, r, ci + 1);
  if (!a || !b) return false;
  return act(c, "mergeCells", () => {
    c.ed.view.dispatch(c.ed.state.tr.setSelection(CellSelection.create(c.ed.state.doc, a.pos, b.pos)));
    return c.ed.commands.mergeCells();
  });
}
const undo = (c: Client) => act(c, "undo", () => c.ed.commands.undo());
const redo = (c: Client) => act(c, "redo", () => c.ed.commands.redo());

/**
 * The shared assertions: every live document byte-equal (and the same JSON and state vector), each editor's view equal
 * to its Yjs document, every table rectangular, no node or text deleted by a server pad, and no write to Yjs by a fixed
 * editor outside a user action (it never normalizes a remote change, so a cursor move writes nothing).
 */
function expectConverged(w: World, rep: Report = report(w)): Report {
  expect(w.sim.stopped).toBeNull();
  expect(rep.bytesEqual).toBe(true);
  expect(rep.converged).toBe(true);
  expect(rep.sameStateVectors).toBe(true);
  expect(rep.viewEqualsY).toBe(true);
  expect(rep.rectangular).toBe(true);
  expect(rep.dup).toEqual([]);
  expect(w.stats.serverDeletes).toBe(0);
  for (const c of w.clients) if (c.kind === "fixed") expect(c.idleWrites).toBe(0);
  return rep;
}

const worlds: World[] = [];
async function world(o: WorldOptions, kinds: Kind[]): Promise<{ w: World; C: Client[] }> {
  const w = new World(o);
  worlds.push(w);
  const C: Client[] = [];
  for (const k of kinds) C.push(await w.add(k));
  await w.sim.run(w.sim.t + 2000); // the first syncs (bounded: a waiting old tab retries forever)
  w.t0 = w.sim.t;
  return { w, C };
}
afterEach(() => {
  while (worlds.length) worlds.pop()!.destroy();
  document.body.innerHTML = "";
});

// ---------------------------------------------------------------------------------------------------------------
// Scenarios
// ---------------------------------------------------------------------------------------------------------------

/** S1, the #999 report: one adds a column while another adds a row; everyone keeps editing (cursors move). */
async function s1(kinds: Kind[], o: WorldOptions = {}) {
  const { w, C } = await world({ latency: () => 50, ...o }, kinds);
  addCol(C[0], 0, 2);
  addRow(C[1], 2, 0);
  for (let round = 0; round < 8; round++) {
    C.forEach((c, i) => w.sim.at(w.sim.t + 37 * i, () => void typeIn(c, (round + i) % 3, 0)));
    await w.sim.run(w.sim.t + 400);
  }
  await w.quiesce();
  return { w, C, rep: report(w) };
}

/** Each row's cell texts (tokens without their #…; markers), by child index. */
function cellTexts(d: Y.Doc): string[][] {
  const t = firstTable(yNode(d));
  const out: string[][] = [];
  t?.forEach((row) => {
    const cells: string[] = [];
    row.forEach((cell) => cells.push(cell.textContent.replace(/#([^;]*);/g, "$1")));
    out.push(cells);
  });
  return out;
}

/** Every lost token's cause is an op that removes content on purpose (#1017: y-tiptap's first-text loss is not one). */
function expectLossesExplained(rep: Report): void {
  const isUser = (cause: string) => cause.replace(/:pad$/, "").split("|").every((t) => USER_OPS.includes(t));
  const unexplained = Object.entries(rep.causeOf).filter(([, cause]) => !isUser(cause));
  expect(unexplained).toEqual([]);
}

// Real editors are CPU-bound (a case runs ~0.5-2 s alone, 2-3x that on a loaded CI runner): 30 s per case, not the
// 5 s default. A livelock still fails fast on `Sim.run`'s event budget, never on this timeout.
describe("#999 multi-editor convergence (real editors, the real pad core, a modelled sequencer)", { timeout: 30_000 }, () => {
  describe("S1: add-column vs add-row, then everyone edits", () => {
    for (const n of [2, 3]) {
      it(`${n} fixed editors end at the intended 4×4 with nothing lost; ${n} stock editors grow (anti-vacuity)`, async () => {
        const fixed = await s1(Array<Kind>(n).fill("fixed"));
        const rep = expectConverged(fixed.w, fixed.rep);
        expect([rep.width, rep.height]).toEqual([4, 4]);
        expect(rep.empty).toBe(1); // the column C0 added on purpose, nothing else
        expect(rep.lost).toEqual([]);
        expect(fixed.w.stats.padCells).toBe(1); // the server, not an editor, made it rectangular: one cell, once

        // Today's bundle, and nobody padding centrally: every editor pads every remote change and Yjs keeps every pad.
        const stock = await s1(Array<Kind>(n).fill("old"), { pad: false, cap: false, widthCap: 12 });
        expect(stock.w.sim.stopped).toMatch(/runaway/);
      });
    }
  });

  describe("ragged imports (stored ragged before #999) are padded at the row end on the first edit inside them", () => {
    const SHAPES: Record<string, Cell[][]> = {
      "3,2,3": [["a0", "a1", "a2"], ["b0", "b1"], ["c0", "c1", "c2"]],
      "2,3,3": [["a0", "a1"], ["b0", "b1", "b2"], ["c0", "c1", "c2"]],
      "3,3,2": [["a0", "a1", "a2"], ["b0", "b1", "b2"], ["c0", "c1"]],
    };
    for (const [name, rows] of Object.entries(SHAPES)) {
      it(`[${name}]`, async () => {
        const { w, C } = await world({ rows, latency: () => 40 }, ["fixed", "fixed", "fixed"]);
        await w.quiesce();
        // Opening it pads nothing: no editor writes, the server never sweeps at load.
        expect(childWidths(firstTable(yNode(w.sdoc))!).join(",")).toBe(name);
        expect(w.stats.padCells).toBe(0);
        for (const c of C) expect(childWidths(firstTable(c.ed.state.doc)!).join(",")).toBe(name);
        // The first edit inside it: the server pads the short row at its END.
        typeIn(C[0], 0, 0, "x");
        await w.quiesce();
        const short = rows.findIndex((r) => r.length === 2);
        const expected = rows.map((r) => r.map((c) => c as string));
        expected[short].push("");
        expected[0][0] += "x";
        expect(cellTexts(w.sdoc)).toEqual(expected);
        // Two editors type into the fresh pad cell at once, then keep typing there: all kept (the pad seeds its
        // paragraph's Y.XmlText, so they never each create the first text of the same paragraph).
        typeIn(C[1], short, 2, "p1");
        typeIn(C[2], short, 2, "p2");
        await w.quiesce();
        typeIn(C[1], short, 2, "p3");
        typeIn(C[0], short, 2, "p4");
        await w.quiesce();
        const rep = expectConverged(w);
        expect([rep.width, rep.height]).toEqual([3, 3]);
        expect(rep.lost).toEqual([]);
        expect(cellTexts(w.sdoc)[short][2].split("").sort().join("")).toBe("1234pppp");
        expect(w.stats.padCells).toBe(1);
      });
    }
  });

  it("a header row stored short gets header pads; a mixed row gets plain cells", async () => {
    const rows: Cell[][] = [
      [{ t: "h0", h: true }, { t: "h1", h: true }],
      [{ t: "m0", h: true }, "m1"],
      ["a0", "a1", "a2"],
    ];
    const { w, C } = await world({ rows, latency: () => 40 }, ["fixed", "fixed"]);
    typeIn(C[1], 2, 2, "x");
    await w.quiesce();
    const rep = expectConverged(w);
    expect([rep.width, rep.height]).toEqual([3, 3]);
    const kinds: string[][] = [];
    firstTable(yNode(w.sdoc))!.forEach((row) => {
      const k: string[] = [];
      row.forEach((cell) => k.push(cell.type.name === "tableHeader" ? "th" : "td"));
      kinds.push(k);
    });
    expect(kinds).toEqual([["th", "th", "th"], ["th", "td", "td"], ["td", "td", "td"]]);
    expect(rep.lost).toEqual([]);
  });

  describe("concurrent structural op pairs (both issued before either editor sees the other's)", () => {
    type Op = (c: Client) => boolean;
    const col2 = ["s02", "s12", "s22"];
    const PAIRS: Array<{ name: string; a: Op; b: Op; size: [number, number]; lost?: string[]; cause?: string; empty: number; attrs?: number; texts?: string[][] }> = [
      { name: "addColumn vs addRow → 4×4", a: (c) => addCol(c, 0, 2), b: (c) => addRow(c, 2, 0), size: [4, 4], empty: 1 },
      // add-wins: the new row keeps its third cell, so the deleted column comes back empty at the row end (residual 2)
      {
        name: "deleteColumn vs addRow → add-wins, 3×4",
        a: (c) => delCol(c, 0, 2),
        b: (c) => addRow(c, 2, 0),
        size: [3, 4],
        lost: col2,
        cause: "deleteColumn",
        empty: 1,
        texts: [["s00", "s01", ""], ["s10", "s11", ""], ["s20", "s21", ""], ["", "", ""]],
      },
      { name: "deleteRow vs addColumn → 4×2", a: (c) => delRow(c, 1, 0), b: (c) => addCol(c, 0, 2), size: [4, 2], lost: ["s10", "s11", "s12"], cause: "deleteRow", empty: 1 },
      { name: "both addColumn on the same column → both kept, 5×3", a: (c) => addCol(c, 0, 1), b: (c) => addCol(c, 0, 1), size: [5, 3], empty: 2 },
      { name: "both deleteColumn on the same column → 2×3", a: (c) => delCol(c, 0, 1), b: (c) => delCol(c, 0, 1), size: [2, 3], lost: ["s01", "s11", "s21"], cause: "deleteColumn", empty: 0 },
      {
        name: "merge (row 0, columns 0–1) vs addRow → 3×4",
        a: (c) => merge(c, 0, 0),
        b: (c) => addRow(c, 2, 0),
        size: [3, 4],
        empty: 0,
        texts: [["s00s01", "s02"], ["s10", "s11", "s12"], ["s20", "s21", "s22"], ["", "", ""]],
      },
      // The new row lands inside the rowspan: its cells collide with the merged cell, and the repair (as stock
      // fixTables would) widens the table by one empty column. Nothing is lost.
      { name: "merge (column 0, rows 0–1) vs addRow inside it → 4×4", a: (c) => merge(c, 0, 0, true), b: (c) => addRow(c, 0, 1), size: [4, 4], empty: 1 },
      // A span collision: the new colspan in row 1 runs into the rowspan carried down column 1. The server narrows the
      // colspan (an attribute, last writer wins) and pads, with prosemirror-tables' own arithmetic. Nothing is lost.
      {
        name: "merge down (column 1) vs merge across (row 1) → a span collision, fixed by attribute → 5×3",
        a: (c) => merge(c, 0, 1, true),
        b: (c) => merge(c, 1, 0),
        size: [5, 3],
        empty: 2,
        attrs: 1,
        texts: [["s00", "s01s11", "s02", "", ""], ["s10s11", "s12", "", ""], ["s20", "s21", "s22", "", ""]],
      },
    ];
    for (const pair of PAIRS) {
      it(pair.name, async () => {
        const { w, C } = await world({ latency: () => 60 }, ["fixed", "fixed"]);
        expect(pair.a(C[0])).toBe(true);
        expect(pair.b(C[1])).toBe(true);
        await w.quiesce();
        const rep = expectConverged(w);
        expect([rep.width, rep.height]).toEqual(pair.size);
        expect(rep.empty).toBe(pair.empty);
        expect(rep.lost.sort()).toEqual((pair.lost ?? []).slice().sort());
        if (pair.cause) for (const k of rep.lost) expect(rep.causeOf[k]).toBe(pair.cause);
        if (pair.texts) expect(cellTexts(w.sdoc)).toEqual(pair.texts);
        expect(w.stats.padAttrs).toBe(pair.attrs ?? 0);
        expect(C.map((c) => c.refused)).toEqual([0, 0]);
      });
    }
  });

  it("3 editors × 6 rounds: A adds columns while B and C add rows, all at once → the intended 9×15", async () => {
    const { w, C } = await world({ latency: (r) => 30 + r() * 90 }, ["fixed", "fixed", "fixed"]);
    const ok: boolean[] = [];
    for (let round = 0; round < 6; round++) {
      const t = w.sim.t;
      w.sim.at(t, () => void ok.push(addCol(C[0], 0, -1)));
      w.sim.at(t, () => void ok.push(addRow(C[1], 0, 0)));
      w.sim.at(t, () => void ok.push(addRow(C[2], 1, 1)));
      await w.sim.run(t + 400);
    }
    await w.quiesce();
    const rep = expectConverged(w);
    expect(ok).toEqual(Array(18).fill(true));
    expect([rep.width, rep.height]).toEqual([9, 15]);
    expect(rep.empty).toBe(6);
    expect(rep.lost).toEqual([]);
    expect(w.stats.padCells).toBeGreaterThan(0);
  });

  it("1–5 s latency: a human types into fresh cells and adds rows and columns, a bot types every 10 ms", async () => {
    const { w, C } = await world({ seed: 5, latency: (r) => 1000 + r() * 4000 }, ["fixed", "fixed", "fixed"]);
    const [human, bot, builder] = C;
    const r = rng(77);
    const done = { addColumn: 0, addRow: 0, refused: 0, typed: 0 };
    const struct = (c: Client, op: "col" | "row") => {
      if (op === "col" ? addCol(c, 0, -1) : addRow(c, 0, 0)) done[op === "col" ? "addColumn" : "addRow"]++;
      else done.refused++;
    };
    /** The last empty cell in the editor's view (a pad cell or one an add made). */
    const freshCell = (c: Client): [number, number] | null => {
      const t = firstTable(c.ed.state.doc)!;
      for (let ri = t.childCount - 1; ri >= 0; ri--) {
        const row = t.child(ri);
        for (let ci = row.childCount - 1; ci >= 0; ci--) if (!row.child(ci).textContent) return [ri, ci];
      }
      return null;
    };
    for (let t = 0; t < 8000; t += 10) {
      w.at(t, () => {
        const tb = firstTable(bot.ed.state.doc)!;
        if (typeIn(bot, Math.floor(r() * tb.childCount), -1)) done.typed++;
      });
    }
    for (let t = 300, k = 0; t < 8000; t += 700, k++) {
      w.at(t, () => {
        const f = freshCell(human);
        if (f && typeIn(human, f[0], f[1])) done.typed++;
        if (k % 3 === 2) struct(human, k % 2 ? "col" : "row");
      });
    }
    for (let t = 1000, k = 0; t < 8000; t += 1500, k++) w.at(t, () => struct(builder, k % 2 ? "row" : "col"));
    await w.runTo(8000);
    await w.quiesce(120_000);
    const rep = expectConverged(w);
    expect(done.typed).toBeGreaterThan(800);
    expect(done.addColumn + done.addRow).toBeGreaterThanOrEqual(8);
    expect([rep.width, rep.height]).toEqual([3 + done.addColumn, 3 + done.addRow]);
    expect(rep.lost).toEqual([]);
    expect(w.stats.padCells).toBeGreaterThan(0);
  });

  it("three editors type into each fresh pad cell at once, again and again: nothing is lost", async () => {
    const LATS = [30, 90, 160];
    const { w, C } = await world({ latency: (_r, c) => LATS[c.id] }, ["fixed", "fixed", "fixed"]);
    for (let round = 0; round < 6; round++) {
      expect(addCol(C[0], 0, -1)).toBe(true);
      expect(addRow(C[1], 0, 0)).toBe(true); // the new row 1 is one cell short: the server pads its last cell
      await w.quiesce();
      for (let burst = 0; burst < 3; burst++) {
        for (const c of C) typeIn(c, 1, -1);
        await w.sim.run(w.sim.t + 60);
      }
      await w.quiesce();
    }
    const rep = expectConverged(w);
    expect([rep.width, rep.height]).toEqual([9, 9]);
    expect(w.stats.padCells).toBe(6);
    expect(rep.lost).toEqual([]);
  });

  it("an offline editor's structural changes and text merge when it reconnects", async () => {
    const { w, C } = await world({ latency: () => 80 }, ["fixed", "fixed", "fixed"]);
    w.disconnect(C[2]);
    expect(addRow(C[2], 2, 0)).toBe(true);
    typeIn(C[2], 3, 0, "off1");
    typeIn(C[2], 0, 0, "off2");
    expect(addCol(C[0], 0, 2)).toBe(true);
    typeIn(C[1], 1, 1, "on1");
    await w.sim.run(w.sim.t + 3000);
    expect(addCol(C[1], 0, 0)).toBe(true);
    await w.sim.run(w.sim.t + 3000);
    w.connect(C[2]);
    await w.quiesce();
    const rep = expectConverged(w);
    expect([rep.width, rep.height]).toEqual([5, 4]);
    expect(rep.lost).toEqual([]);
    expect(cellTexts(w.sdoc)).toEqual([
      ["s00off2", "", "s01", "s02", ""],
      ["s10", "", "s11on1", "s12", ""],
      ["s20", "", "s21", "s22", ""],
      ["off1", "", "", "", ""],
    ]);
  });

  describe("rollout: old tabs (the pre-#999 bundle) on the same page", () => {
    const LAT = (_r: () => number, c: Client) => (c.kind === "old" ? 300 : 50);
    /**
     * ONEPAIR: one concurrent add-row (by `rowBy`) vs add-column (by `colBy`), then every tab types every 700 ms for
     * 20 s (a tab the cap holds back keeps editing locally). `leaves`: [tab, time] it is closed.
     */
    async function onePair(kinds: Kind[], rowBy: number, colBy: number, o: WorldOptions = {}, leaves: Array<[number, number]> = []) {
      const { w, C } = await world({ latency: LAT, widthCap: 12, ...o }, kinds);
      expect(addRow(C[rowBy], 2, 0)).toBe(true);
      expect(addCol(C[colBy], 0, 2)).toBe(true);
      for (const [who, at] of leaves) w.at(at, () => w.leave(C[who]));
      for (let t = 200; t < 20_000; t += 700)
        C.forEach((c, i) => w.at(t + 37 * i, () => (c.wantOnline ? void typeIn(c, ((t / 700) | 0) % 3, 0) : undefined)));
      await w.runTo(20_000);
      if (!w.sim.stopped) await w.quiesce(80_000);
      return { w, C };
    }

    it("1 old + 2 fixed: the gate keeps the server out and the old tab pads alone: width 4; without the gate it grows", async () => {
      const { w } = await onePair(["old", "fixed", "fixed"], 0, 1);
      const rep = expectConverged(w);
      expect([rep.width, rep.height]).toEqual([4, 4]);
      expect(rep.lost).toEqual([]);
      expect(w.stats.padCells).toBe(0);
      expect(w.stats.gateSkips).toBeGreaterThan(0);

      const ungated = await onePair(["old", "fixed", "fixed"], 0, 1, { gate: false });
      expect(ungated.w.sim.stopped).toMatch(/runaway/); // the old tab and the server pad across each other
    });

    for (const [name, kinds, colBy, leaves] of [
      ["2 old + 1 fixed", ["old", "old", "fixed"], 2, [[0, 6000]]],
      ["3 old", ["old", "old", "old"], 1, [[0, 6000], [1, 14_000]]],
    ] as Array<[string, Kind[], number, Array<[number, number]>]>) {
      it(`${name}: a second old tab waits until the first leaves, and the result is the intended width; without the cap it grows`, async () => {
        const { w, C } = await onePair(kinds, 0, colBy, {}, leaves);
        const rep = expectConverged(w);
        expect([rep.width, rep.height]).toEqual([4, 4]);
        expect(rep.lost).toEqual([]); // the waiting tabs' edits included
        expect(w.stats.capRefusals).toBeGreaterThan(0);
        expect(C.filter((c) => c.online).map((c) => c.id)).toEqual(C.filter((_, i) => !leaves.some(([who]) => who === i)).map((c) => c.id));

        const uncapped = await onePair(kinds, 0, colBy, { cap: false });
        expect(uncapped.w.sim.stopped).toMatch(/runaway/);
      });
    }

    it("an old tab joins and leaves mid-session: the server stands aside while it is there and pads again after it leaves", async () => {
      const { w, C } = await world({ latency: LAT }, ["fixed", "fixed"]);
      const pair = () => {
        expect(addCol(C[0], 0, -1)).toBe(true);
        expect(addRow(C[1], 0, 0)).toBe(true);
      };
      const pads: number[] = [];
      w.at(500, pair);
      w.at(1500, () => void pads.push(w.stats.pads));
      w.at(2000, async () => void C.push(await w.add("old")));
      w.at(3000, pair);
      w.at(4000, () => void expect(addRow(C[2], 1, 0)).toBe(true));
      w.at(5500, () => void pads.push(w.stats.pads));
      w.at(6000, () => w.leave(C[2]));
      w.at(9000, pair);
      for (let t = 100; t < 11_000; t += 450) w.at(t, () => void typeIn(C[(t / 450) % 2 | 0], 1, 1));
      await w.runTo(11_000);
      await w.quiesce();
      const rep = expectConverged(w);
      expect(pads[0]).toBe(1); // before the old tab: the server pads
      expect(pads[1]).toBe(pads[0]); // while it is there: the server stands aside (the old tab pads)
      expect(w.stats.gateSkips).toBeGreaterThan(0);
      expect(w.stats.pads).toBe(pads[1] + 1); // after it left: the server pads again
      expect([rep.width, rep.height]).toEqual([6, 7]);
      expect(rep.lost).toEqual([]);
    });
  });

  it("a crash between broadcast and store, at every point × every reconnect order: at most 1 extra empty column, nothing lost", async () => {
    const LATS = [30, 90, 160];
    const perms = [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]];
    const outcomes: Record<string, number> = {};
    for (let crashAt = 0; crashAt <= 420; crashAt += 30) {
      for (const perm of perms) {
        const { w, C } = await world({ latency: (_r, c) => LATS[c.id] }, ["fixed", "fixed", "fixed"]);
        typeIn(C[2], 1, 1);
        await w.quiesce();
        const stored = Y.encodeStateAsUpdate(w.sdoc); // the last store before the crash
        expect(addCol(C[0], 0, 2)).toBe(true);
        expect(addRow(C[1], 2, 0)).toBe(true);
        typeIn(C[2], 0, 0);
        await w.sim.run(w.sim.t + crashAt);
        w.crash(stored);
        perm.forEach((idx, i) => w.sim.at(w.sim.t + 50 + 200 * i, () => void w.connect(C[idx])));
        await w.quiesce();
        const rep = expectConverged(w);
        expect(rep.height).toBe(4);
        expect(rep.width - 4).toBeLessThanOrEqual(1); // intended 4×4; at most one extra (residual 1)
        expect(rep.empty).toBe(rep.width - 3); // the extra column, if any, is empty
        expect(rep.lost).toEqual([]);
        outcomes[`${rep.width}x${rep.height}`] = (outcomes[`${rep.width}x${rep.height}`] ?? 0) + 1;
        while (worlds.length) worlds.pop()!.destroy();
      }
    }
    // Anti-vacuity: some orderings really do echo an earlier lifetime's pad (the bound is reached, never exceeded).
    expect(outcomes["5x4"]).toBeGreaterThan(0);
    expect(outcomes["4x4"]).toBeGreaterThan(0);
  });

  describe("seeded fuzz: 12 seeds × 25 rounds, 3–4 editors, 20–620 ms latency, offline spells", () => {
    const SEEDS = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12];
    const ROUNDS = 25;
    async function fuzz(seed: number, pad: boolean, o: Pick<WorldOptions, "rows" | "legacy"> = {}) {
      const r = rng(seed * 977 + 13);
      const n = 3 + (seed % 2);
      const { w, C } = await world({ seed, pad, latency: (rr) => 20 + rr() * 600, widthCap: 60, ...o }, Array<Kind>(n).fill("fixed"));
      const ops: Record<string, number> = {};
      const did = (name: string, ok: boolean) => void (ok && (ops[name] = (ops[name] ?? 0) + 1));
      // Always four draws, so a refused op leaves the same-seed control's op stream aligned.
      const step = (c: Client) => {
        const [x, rf, cf, e] = [r(), r(), r(), r()];
        const t = firstTable(c.ed.state.doc)!;
        const ri = Math.floor(rf * t.childCount);
        const ci = Math.floor(cf * t.child(ri).childCount);
        if (x < 0.45) return void typeIn(c, ri, ci);
        if (x < 0.5) return void select(c, ri, ci);
        if (x < 0.57) return did("addRow", addRow(c, ri, ci));
        if (x < 0.64) return did("addColumn", addCol(c, ri, ci));
        if (x < 0.68) return t.childCount > 2 ? did("deleteRow", delRow(c, ri, ci)) : undefined;
        if (x < 0.72) return TableMap.get(t).width > 2 ? did("deleteColumn", delCol(c, ri, ci)) : undefined;
        if (x < 0.76) return did("mergeCells", merge(c, ri, ci, e < 0.5));
        if (x < 0.79) return did("splitCell", split(c, ri, ci));
        if (x < 0.85) return did("undo", undo(c));
        if (x < 0.88) return did("redo", redo(c));
        aw(c);
      };
      for (let round = 0; round < ROUNDS && !w.sim.stopped; round++) {
        const base = w.sim.t;
        for (const c of C) {
          const [o, kf] = [r(), r()];
          if (!c.online && o < 0.4) w.connect(c);
          else if (c.online && o < 0.04) w.disconnect(c);
          const k = 1 + Math.floor(kf * 3);
          for (let j = 0; j < k; j++) w.sim.at(base + Math.floor(r() * 300), () => step(c));
        }
        await w.sim.run(base + 300);
      }
      for (const c of C) if (!c.online) w.connect(c);
      await w.quiesce(120_000);
      return { w, rep: report(w), ops };
    }

    const firstText = { fixed: 0, control: 0 };
    for (const seed of SEEDS) {
      it(`seed ${seed}`, async () => {
        const { w, rep, ops } = await fuzz(seed, true);
        // The same seed with no normalization anywhere (counted before any assertion, so the totals below are whole).
        const control = await fuzz(seed, false);
        firstText.fixed += rep.causes[YTIPTAP_FIRST_TEXT] ?? 0;
        firstText.control += control.rep.causes[YTIPTAP_FIRST_TEXT] ?? 0;
        expectConverged(w, rep); // byte-equal, view == Y, rectangular, no server delete, no editor write on remote/idle
        expectLossesExplained(rep); // #1017: no y-tiptap first-text loss any more, in or outside a pad cell
        // In a pad cell, nothing is lost but by an op that removes it (the pad seeds its text: no first-text loss there).
        expect(Object.values(rep.causeOf).filter((c) => c === `${YTIPTAP_FIRST_TEXT}:pad`)).toEqual([]);
        // No growth: every column beyond the 3 is one an op made (an add, or a delete/undo/redo racing an add).
        const widening = (ops.addColumn ?? 0) + (ops.deleteColumn ?? 0) + (ops.undo ?? 0) + (ops.redo ?? 0);
        expect(rep.width).toBeLessThanOrEqual(3 + widening);
        expect(ops.addColumn! + ops.addRow!).toBeGreaterThan(0);
        expect(control.w.stats.padCells).toBe(0);
        expectLossesExplained(control.rep);
        expect(control.rep.dup).toEqual([]);
      });
    }
    it("no y-tiptap first-text loss, padded or in the no-normalization control (#1017; was 5 and 20)", () => {
      console.log(`[#1017 harness] first-text losses ${JSON.stringify(firstText)}`);
      expect(firstText).toEqual({ fixed: 0, control: 0 });
    });

    // #1017: a stored page whose empty cells have no Y.XmlText (as the server-side builders write them): every editor
    // that types the first text of such a cell creates its own container, concurrently with the others.
    const LEGACY_ROWS: Cell[][] = [
      ["s00", "", "s02"],
      ["", "", "s12"],
      ["s20", "s21", ""],
    ];
    const legacyLosses = { fixed: 0, control: 0 };
    for (const seed of SEEDS) {
      it(`legacy unseeded cells, seed ${seed}`, async () => {
        const runs = [];
        for (const pad of [true, false]) {
          const run = await fuzz(seed, pad, { rows: LEGACY_ROWS, legacy: true });
          legacyLosses[pad ? "fixed" : "control"] += run.rep.causes[YTIPTAP_FIRST_TEXT] ?? 0;
          runs.push({ pad, ...run });
        }
        for (const { pad, w, rep } of runs) {
          if (pad) expectConverged(w, rep);
          else expect([rep.bytesEqual, rep.viewEqualsY, rep.dup]).toEqual([true, true, []]); // no pad: may stay ragged
          expectLossesExplained(rep);
        }
      });
    }
    it("legacy unseeded cells: no y-tiptap first-text loss (#1017)", () => {
      console.log(`[#1017 harness] legacy-cell first-text losses ${JSON.stringify(legacyLosses)}`);
      expect(legacyLosses).toEqual({ fixed: 0, control: 0 });
    });
  });
});
