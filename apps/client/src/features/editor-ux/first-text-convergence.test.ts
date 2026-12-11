// wiki-v2 #1017 (ADR 0057 residual 9): concurrent first text in one textblock, under @tiptap/y-tiptap 3.3.1.
//
// An empty textblock is a Y.XmlElement with no Y.XmlText, so two editors typing its first text concurrently each create
// a Y.XmlText and Yjs keeps both siblings. Stock y-tiptap 3.3.1 then MOVES text between them: at render
// (`mergeNextYText`: the right text's creator copies it into the left one and deletes the right item) and on write
// (`updateYFragment`: Y [T1, T2] against one ProseMirror text run → `updateYText(T1, whole run)` + `delete(T2)`). A peer's
// insert into a container the mover had not seen dies with it (loss); two movers copy the same text (duplication, tiptap
// #8816). The fork's patch (patches/@tiptap__y-tiptap@3.3.1.patch, pinned by the server's
// ytiptap-first-text-patch.spec.ts) reconciles a textblock in place: it never deletes a text container and never copies
// text between containers.
//
// Real tiptap editors (the convergence harness's extension set), each bound by Collaboration to its own Y.Doc with an
// EXPLICIT client id, linked through a relay document by per-client FIFO queues that hold every frame until the test
// delivers it, so each interleaving is exact and repeatable. Every expectation is the CORRECT outcome: no character
// lost, none duplicated, text in the order Yjs gives concurrent siblings and inserts (lower client id first at the same
// origin; text is only ever inserted into the container that holds its position, the left one at a boundary), marks as
// typed or formatted. Nothing here snapshots what y-tiptap does today.
//
// A row that fails is listed in BASELINE_KNOWN_FAILING (run as `it.fails`, with the reason). On stock y-tiptap 3.3.1, 56
// rows fail (every trace, S3a, S4–S9, K1–K3, K5, R2, H2, H3, H5 and all of tiptap PR #8823's tests); with the patch,
// none. U, I, K4, K6, R1, R3, R4, H1, H4 and S13 also pass on stock: they pin what the patch must not break (surrogate
// pairs, inline attributes, container reuse, text between two inline elements, undo) or a hunk no other row needs (K6:
// P6's front pairing; R4: an empty container's reuse). The fuzzes assert 0 in-scope findings per seed (the BMP one also
// its recorded info totals, FUZZ_TOTALS); the out-of-scope shapes assert their measured values (SHAPE_PATCHED) and that
// none is worse than stock (SHAPE_UNPATCHED).
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { Editor, getSchema, Node as TiptapNode, type JSONContent } from "@tiptap/core";
import { StarterKit } from "@tiptap/starter-kit";
import { Collaboration, isChangeOrigin } from "@tiptap/extension-collaboration";
import type { Node as PMNode, Schema } from "@tiptap/pm/model";
import { TextSelection } from "@tiptap/pm/state";
import { yXmlFragmentToProsemirrorJSON, ySyncPluginKey, yUndoPluginKey } from "@tiptap/y-tiptap";
// The stored page as the server-side builders write it (TiptapTransformer → y-prosemirror): an empty textblock has no
// Y.XmlText. (The client's y-tiptap seeds one (#1017), so it cannot build the legacy shapes.)
import { prosemirrorJSONToYXmlFragment } from "y-prosemirror";
import * as Y from "yjs";
import { CustomTable, TableView } from "@docmost/editor-ext";
import { cellExtensions } from "./table-sequencing.testkit";

// ---------------------------------------------------------------------------------------------------------------
// Known failures (empty with the #1017 patch; a row added here runs as it.fails with its reason)
// ---------------------------------------------------------------------------------------------------------------

/** Row id → why it fails (loss / dup / order / mark / growth). */
const BASELINE_KNOWN_FAILING = new Map<string, string>([]);

const itRow = (id: string) => (BASELINE_KNOWN_FAILING.has(id) ? it.fails : it);

// ---------------------------------------------------------------------------------------------------------------
// Schema, editors, the relay
// ---------------------------------------------------------------------------------------------------------------

const TABLE_OPTIONS = { resizable: true, lastColumnResizable: true, allowTableNodeSelection: true, cellMinWidth: 49, View: TableView };
const starter = () => StarterKit.configure({ undoRedo: false, trailingNode: false });
/** An inline atom with an attribute (a stand-in for mention, inline math, status): its attribute edits go in place. */
const Chip = TiptapNode.create({
  name: "chip",
  group: "inline",
  inline: true,
  atom: true,
  addAttributes: () => ({ label: { default: null } }),
  parseHTML: () => [{ tag: "span[data-chip]" }],
  renderHTML: ({ HTMLAttributes }) => ["span", { "data-chip": "", ...HTMLAttributes }],
});
const schema = getSchema([starter(), Chip, CustomTable.configure(TABLE_OPTIONS), ...cellExtensions()]);
const extensionsFor = (doc: Y.Doc) => [
  starter(),
  Chip,
  Collaboration.configure({ document: doc, field: "default" }),
  CustomTable.configure({ ...TABLE_OPTIONS, isRemoteTransaction: isChangeOrigin }),
  ...cellExtensions(),
];

/** Origin of relayed frames on a client document. */
const NET = "net";
/** Client id of the stored page's author (and 101 for a second historical author). */
const SEED_CLIENT = 100;

const tick = () => new Promise<void>((r) => setTimeout(r, 0));

interface DelTag {
  client: number;
  clock: number;
  len: number;
  tag: string;
}

class Peer {
  ed!: Editor;
  readonly up: Uint8Array[] = [];
  readonly down: Uint8Array[] = [];
  action = "idle";
  inRemote = false;
  constructor(
    readonly net: Net,
    readonly name: string,
    readonly doc: Y.Doc,
  ) {}
}

/**
 * A relay document (the collab server) and its clients. Nothing moves until the test calls `send` (a client's queued
 * frames reach the relay, which queues them for every other client) or `recv` (a client applies its queued frames, one
 * transaction each, or all merged into one as a reconnect sync does).
 */
class Net {
  readonly sdoc = new Y.Doc({ gc: false });
  readonly peers: Peer[] = [];
  /** Every local transaction's deletions, tagged with the op that ran (or "render" while applying a relayed frame). */
  readonly delTags: DelTag[] = [];
  rec: Rec | null = null;

  constructor(stored: Uint8Array) {
    this.sdoc.clientID = 999;
    Y.applyUpdate(this.sdoc, stored, "load");
    this.sdoc.on("update", (u: Uint8Array, origin: unknown) => {
      for (const p of this.peers) if (origin !== p) p.down.push(u);
    });
  }

  async add(name: string, clientID: number): Promise<Peer> {
    const doc = new Y.Doc({ gc: false });
    doc.clientID = clientID;
    Y.applyUpdate(doc, Y.encodeStateAsUpdate(this.sdoc), NET); // the first sync, before the editor binds
    const p = new Peer(this, name, doc);
    doc.on("update", (u: Uint8Array, origin: unknown) => {
      if (origin !== NET) p.up.push(u);
    });
    doc.on("afterTransaction", (tr: Y.Transaction) => {
      if (tr.origin === NET) return;
      const tag = p.inRemote ? "render" : p.action;
      tr.deleteSet.clients.forEach((ds, client) => ds.forEach((d) => this.delTags.push({ client, clock: d.clock, len: d.len, tag })));
    });
    this.peers.push(p);
    const element = document.createElement("div");
    document.body.appendChild(element);
    p.action = "load";
    p.ed = new Editor({ element, extensions: extensionsFor(doc) });
    await tick();
    p.action = "idle";
    // Yjs silently replaces a client id it finds in the loaded state; every expectation depends on these ids.
    if (doc.clientID !== clientID) throw new Error(`client id ${clientID} was replaced by Yjs`);
    return p;
  }

  send(p: Peer): void {
    while (p.up.length) Y.applyUpdate(this.sdoc, p.up.shift()!, p);
  }

  recv(p: Peer, o: { batch?: boolean; max?: number } = {}): void {
    if (!p.down.length) return;
    const frames = o.batch ? [Y.mergeUpdates(p.down.splice(0))] : p.down.splice(0, o.max ?? p.down.length);
    for (const u of frames) {
      p.inRemote = true;
      try {
        Y.applyUpdate(p.doc, u, NET);
      } finally {
        p.inRemote = false;
      }
      this.rec?.observe(p);
    }
  }

  /** Deliver everything (and whatever the deliveries make editors write) until nothing is queued. */
  sync(): void {
    for (let k = 0; k < 100; k++) {
      let moved = false;
      for (const p of this.peers) if (p.up.length) (this.send(p), (moved = true));
      for (const p of this.peers) if (p.down.length) (this.recv(p), (moved = true));
      if (!moved) return;
    }
    throw new Error("relay: no quiescence after 100 rounds");
  }

  destroy(): void {
    for (const p of this.peers) p.ed.destroy();
  }
}

const nets: Net[] = [];
async function world(stored: Uint8Array, ids: number[] = [1, 2]): Promise<{ net: Net; P: Peer[] }> {
  const net = new Net(stored);
  nets.push(net);
  const P: Peer[] = [];
  for (const [i, id] of ids.entries()) P.push(await net.add("ABC"[i], id));
  return { net, P };
}
afterEach(() => {
  while (nets.length) nets.pop()!.destroy();
  document.body.innerHTML = "";
});

/** The stored page: `json` written by SEED_CLIENT, then each edit made directly on Yjs by its own client id. */
function seed(json: JSONContent, ...edits: { client: number; edit: (f: Y.XmlFragment) => void }[]): Uint8Array {
  const d = new Y.Doc({ gc: false });
  d.clientID = SEED_CLIENT;
  prosemirrorJSONToYXmlFragment(schema, json, d.getXmlFragment("default"));
  for (const e of edits) {
    const x = new Y.Doc({ gc: false });
    x.clientID = e.client;
    Y.applyUpdate(x, Y.encodeStateAsUpdate(d));
    x.transact(() => e.edit(x.getXmlFragment("default")));
    Y.applyUpdate(d, Y.encodeStateAsUpdate(x));
  }
  return Y.encodeStateAsUpdate(d);
}
const yEl = (f: Y.XmlFragment, i: number) => f.get(i) as Y.XmlElement;

// ---------------------------------------------------------------------------------------------------------------
// Expected documents
// ---------------------------------------------------------------------------------------------------------------

type MarkName = "bold" | "italic" | "link";
const MARKS: MarkName[] = ["bold", "italic", "link"];
const HREF = "https://example.test/1017";
const mk = (s: Schema, m: MarkName) => (m === "link" ? s.marks.link.create({ href: HREF }) : s.marks[m].create());
const BR = "\n";
type Run = string | readonly [string, ...MarkName[]];
function para(...runs: Run[]): JSONContent {
  const content = runs.map((r): JSONContent =>
    r === BR
      ? { type: "hardBreak" }
      : typeof r === "string"
        ? { type: "text", text: r }
        : { type: "text", text: r[0], marks: (r.slice(1) as MarkName[]).map((m) => mk(schema, m).toJSON()) },
  );
  return content.length ? { type: "paragraph", content } : { type: "paragraph" };
}
const doc = (...content: JSONContent[]): JSONContent => ({ type: "doc", content });
const BASE = para("Base");
/** Canonical JSON (default attributes filled, adjacent equal-mark text joined). */
const norm = (j: JSONContent): JSONContent => schema.nodeFromJSON(j).toJSON();
const yJSON = (d: Y.Doc) => yXmlFragmentToProsemirrorJSON(d.getXmlFragment("default"));
const b64 = (u: Uint8Array) => Buffer.from(u).toString("base64");

/** Textblocks as text, a hard break as ⏎, marked runs as [text|bil]. */
function summary(j: JSONContent): string {
  const out: string[] = [];
  const root = schema.nodeFromJSON(j);
  const visit = (n: PMNode): boolean => {
    if (!n.isTextblock) return true;
    let s = "";
    n.forEach((c) => {
      if (!c.isText) s += "⏎";
      else if (c.marks.length) s += `[${c.text}|${c.marks.map((m) => m.type.name[0]).join("")}]`;
      else s += c.text;
    });
    out.push(JSON.stringify(s));
    return false;
  };
  if (root.isTextblock) visit(root);
  else root.descendants(visit);
  return out.join(" / ");
}
const plain = (j: JSONContent): string => {
  let s = "";
  schema.nodeFromJSON(j).descendants((n) => {
    if (n.isText) s += n.text;
    else if (n.isInline) s += "⏎";
    else if (n.isTextblock && s) s += "/";
    return true;
  });
  return s;
};

/** Why an observed document differs from the expected one: missing characters, extra ones, order, or marks only. */
function classify(want: JSONContent, got: JSONContent): string {
  const count = (s: string) => [...s].reduce((m, c) => m.set(c, (m.get(c) ?? 0) + 1), new Map<string, number>());
  const [w, g] = [plain(want), plain(got)];
  const [wc, gc] = [count(w), count(g)];
  const missing = [...wc].filter(([c, n]) => (gc.get(c) ?? 0) < n).map(([c]) => c);
  const extra = [...gc].filter(([c, n]) => (wc.get(c) ?? 0) < n).map(([c]) => c);
  const out: string[] = [];
  if (missing.length) out.push(`loss(${missing.join("")})`);
  if (extra.length) out.push(`dup(${extra.join("")})`);
  if (!missing.length && !extra.length && w !== g) out.push("order");
  if (w === g) out.push("mark/structure");
  return out.join("+");
}

// ---------------------------------------------------------------------------------------------------------------
// Locating the paragraph under test, editor operations
// ---------------------------------------------------------------------------------------------------------------

/** Position of a textblock (before its opening token) in a document. */
type Locate = (d: PMNode) => number;
const top =
  (i: number): Locate =>
  (d) => {
    let pos = 0;
    for (let k = 0; k < i; k++) pos += d.child(k).nodeSize;
    return pos;
  };
const P1 = top(1);
const cellPara =
  (r: number, c: number): Locate =>
  (d) => {
    let tablePos = -1;
    d.forEach((n, off) => {
      if (tablePos < 0 && n.type.name === "table") tablePos = off;
    });
    const t = d.nodeAt(tablePos)!;
    let pos = tablePos + 1;
    for (let i = 0; i < r; i++) pos += t.child(i).nodeSize;
    pos += 1;
    for (let j = 0; j < c; j++) pos += t.child(r).child(j).nodeSize;
    return pos + 1; // the cell's first paragraph
  };
const paraOf = (p: Peer, loc: Locate) => p.ed.state.doc.nodeAt(loc(p.ed.state.doc))!;

function act(p: Peer, name: string, run: () => void): void {
  p.action = name;
  try {
    run();
  } finally {
    p.action = "idle";
  }
  p.net.rec?.observe(p);
}

/** Type `text` with exactly `marks` at content offset `off` of the paragraph. */
function typeAt(p: Peer, loc: Locate, off: number, text: string, marks: MarkName[] = []): void {
  act(p, "type", () => {
    const s = p.ed.state;
    const pos = loc(s.doc) + 1 + off;
    p.ed.view.dispatch(s.tr.replaceWith(pos, pos, s.schema.text(text, marks.map((m) => mk(s.schema, m)))));
  });
}
function breakAt(p: Peer, loc: Locate, off: number, name = "hardBreak"): void {
  act(p, name, () => {
    const s = p.ed.state;
    p.ed.view.dispatch(s.tr.insert(loc(s.doc) + 1 + off, s.schema.nodes.hardBreak.create()));
  });
}
function del(p: Peer, loc: Locate, from: number, to: number, name = "delete"): void {
  act(p, name, () => {
    const s = p.ed.state;
    const base = loc(s.doc) + 1;
    p.ed.view.dispatch(s.tr.delete(base + from, base + to));
  });
}
/** Select the paragraph's whole content and delete it. */
function empty(p: Peer, loc: Locate): void {
  del(p, loc, 0, paraOf(p, loc).content.size, "empty");
}
function format(p: Peer, loc: Locate, from: number, to: number, m: MarkName, on = true): void {
  act(p, "format", () => {
    const s = p.ed.state;
    const base = loc(s.doc) + 1;
    p.ed.view.dispatch(on ? s.tr.addMark(base + from, base + to, mk(s.schema, m)) : s.tr.removeMark(base + from, base + to, s.schema.marks[m]));
  });
}
/** Enter at the end of the paragraph. */
function enter(p: Peer, loc: Locate): void {
  act(p, "enter", () => {
    const d = p.ed.state.doc;
    p.ed.commands.setTextSelection(loc(d) + 1 + d.nodeAt(loc(d))!.content.size);
    p.ed.commands.splitBlock();
  });
}

/** Enter (splitBlock) at content offset `off` of the paragraph. */
function enterAt(p: Peer, loc: Locate, off: number): void {
  act(p, "enter", () => {
    p.ed.commands.setTextSelection(loc(p.ed.state.doc) + 1 + off);
    p.ed.commands.splitBlock();
  });
}

/** Undo and redo through Collaboration's yUndoPlugin (the editor's Y.UndoManager); `mark` closes the open stack item. */
const mark = (p: Peer) => yUndoPluginKey.getState(p.ed.state)!.undoManager.stopCapturing();
function undo(p: Peer): void {
  act(p, "undo", () => expect(p.ed.commands.undo()).toBe(true));
}
function redo(p: Peer): void {
  act(p, "redo", () => expect(p.ed.commands.redo()).toBe(true));
}

/** Live Y.XmlText children of the element at `path` (child indexes from the root) on the relay. */
const textContainers = (net: Net, ...path: number[]) => {
  let el: Y.XmlElement | Y.XmlFragment = net.sdoc.getXmlFragment("default");
  for (const i of path) el = el.get(i) as Y.XmlElement;
  return el.toArray().filter((c) => c instanceof Y.XmlText).length;
};

// ---------------------------------------------------------------------------------------------------------------
// The exact-state check of the matrix
// ---------------------------------------------------------------------------------------------------------------

const REPORT: string[] = [];
let ROW = "";

/**
 * Every client and the relay hold the expected document: each editor's JSON is exactly `expected`, equals the JSON of
 * its own Y document (view == Y), and every document's full Yjs encoding is the same bytes.
 */
function expectDoc(net: Net, expected: JSONContent, step: string): void {
  const want = norm(expected);
  const views = net.peers.map((p) => p.ed.state.doc.toJSON() as JSONContent);
  const ys = [net.sdoc, ...net.peers.map((p) => p.doc)].map((d) => norm(yJSON(d)));
  const bad = [...views, ...ys].find((g) => JSON.stringify(g) !== JSON.stringify(want));
  if (bad) {
    REPORT.push(`${ROW} @${step}: ${classify(want, bad)} — want ${summary(want)}; got ${net.peers.map((p, i) => `${p.name}:${summary(views[i])}`).join(" ")}`);
  }
  for (const [i, p] of net.peers.entries()) {
    expect({ step, editor: p.name, doc: views[i] }).toEqual({ step, editor: p.name, doc: want });
    expect({ step, editor: p.name, viewEqualsY: views[i] }).toEqual({ step, editor: p.name, viewEqualsY: ys[i + 1] });
  }
  expect({ step, relay: ys[0] }).toEqual({ step, relay: want });
  const bytes = [net.sdoc, ...net.peers.map((p) => p.doc)].map((d) => b64(Y.encodeStateAsUpdate(d)));
  expect(bytes.every((x) => x === bytes[0])).toBe(true);
}

/** One matrix row: `it`, or `it.fails` while it is a recorded baseline failure. */
function row(id: string, title: string, fn: () => Promise<void>): void {
  itRow(id)(`${id}: ${title}`, async () => {
    ROW = id;
    await fn();
  });
}

afterAll(() => {
  if (REPORT.length) console.log(`[#1017 first-text] observed mismatches (first per step):\n  ${REPORT.join("\n  ")}`);
});

// ---------------------------------------------------------------------------------------------------------------
// S1–S10: the deterministic shape matrix
// ---------------------------------------------------------------------------------------------------------------

describe("#1017 first text: exact outcomes per shape (A = client 1, B = client 2)", () => {
  const LEGACY_EMPTY = () => seed(doc(BASE, para())); // an empty paragraph as every server-side builder stores it
  const TABLE = () =>
    seed(
      doc(
        { type: "table", content: [{ type: "tableRow", content: ["s0", "s1"].map((t) => ({ type: "tableCell", content: [para(t)] })) }] },
        para("after"),
      ),
    );

  /**
   * Two editors and an empty paragraph with no Y.XmlText, made three ways: A presses Enter at the end of "Base" (a new
   * paragraph), A adds a table row (its cells' paragraphs), or the stored page already has one (a server-side builder).
   * `at(c0, c1)` is the whole expected document with that paragraph (and, for the row, its sibling cell) set.
   */
  async function stage(kind: "enter" | "cell" | "legacy") {
    if (kind === "legacy") {
      const w = await world(LEGACY_EMPTY());
      return { ...w, loc: P1, loc2: P1, path: [1], at: (c0: JSONContent) => doc(BASE, c0) };
    }
    if (kind === "enter") {
      const w = await world(seed(doc(BASE)));
      enter(w.P[0], top(0));
      w.net.sync();
      expectDoc(w.net, doc(BASE, para()), "after Enter");
      return { ...w, loc: P1, loc2: P1, path: [1], at: (c0: JSONContent) => doc(BASE, c0) };
    }
    const w = await world(TABLE());
    const A = w.P[0];
    act(A, "addRowAfter", () => {
      A.ed.commands.setTextSelection(cellPara(0, 0)(A.ed.state.doc) + 2);
      A.ed.commands.addRowAfter();
    });
    w.net.sync();
    // The shape after the add (cell attributes as the add wrote them); only the new row's paragraphs change below.
    const shape = A.ed.state.doc.toJSON() as JSONContent;
    const at = (c0: JSONContent, c1: JSONContent = para()): JSONContent => {
      const j = structuredClone(shape);
      const row1 = j.content![0].content![1];
      row1.content![0].content = [c0];
      row1.content![1].content = [c1];
      return j;
    };
    expectDoc(w.net, at(para()), "after addRowAfter");
    return { ...w, loc: cellPara(1, 0), loc2: cellPara(1, 1), path: [0, 1, 0, 0], at };
  }

  /** Both type the first text, then at its two ends, then both at the boundary between their containers. */
  async function firstText(kind: "enter" | "cell" | "legacy") {
    const { net, P: [A, B], loc, loc2, path, at } = await stage(kind);
    typeAt(A, loc, 0, "a");
    typeAt(B, loc, 0, "b");
    if (kind === "cell") {
      typeAt(B, loc2, 0, "e");
      typeAt(A, loc2, 0, "f");
    }
    net.sync();
    const c1 = kind === "cell" ? [para("fe")] : [];
    // A new textblock is created holding one empty container (P5), so both type into it; a stored one has none, so
    // each creates its own and Yjs keeps both, A's (lower client id) first. The text is the same either way.
    expectDoc(net, at(para("ab"), ...c1), "first text");
    expect(textContainers(net, ...path)).toBe(kind === "legacy" ? 2 : 1);
    typeAt(A, loc, 2, "c");
    typeAt(B, loc, 0, "d");
    net.sync();
    expectDoc(net, at(para("dabc"), ...c1), "ends");
    // Offset 2 is the boundary between A's "da" and B's "bc": both insert after "a", A first.
    typeAt(A, loc, 2, "x");
    typeAt(B, loc, 2, "y");
    net.sync();
    expectDoc(net, at(para("daxybc"), ...c1), "boundary");
  }

  /**
   * The #1017 trace: A types "a" (its container TA), B types "b" (TB); A receives TB; B, not having seen TA, types "c"
   * into TB; A types "x" at the end (A's write path copies TB's text into TA and deletes TB, "c" inside it).
   * Correct: nothing moves, so "x" and "c" both go after "b" in TB, A's first → "abxc".
   */
  async function trace(kind: "enter" | "cell" | "legacy", batchToB: boolean) {
    const { net, P: [A, B], loc, at } = await stage(kind);
    typeAt(A, loc, 0, "a");
    typeAt(B, loc, 0, "b");
    net.send(B);
    net.recv(A);
    expect(paraOf(A, loc).textContent).toBe("ab");
    typeAt(B, loc, 1, "c");
    typeAt(A, loc, 2, "x");
    expect(paraOf(A, loc).textContent).toBe("abx");
    expect(paraOf(B, loc).textContent).toBe("bc");
    if (batchToB) {
      net.send(A);
      net.recv(B, { batch: true });
    }
    net.sync();
    expectDoc(net, at(para("abxc")), batchToB ? "trace, batched to B" : "trace, per frame");
  }

  for (const [id, kind, what] of [
    ["S1", "enter", "a new paragraph (Enter)"],
    ["S2", "cell", "a new table cell (addRowAfter)"],
    ["S3", "legacy", "a stored empty paragraph with no Y.XmlText"],
  ] as const) {
    row(`${id}a`, `${what}: both type its first text, then at its ends and at the container boundary`, () => firstText(kind));
    row(`${id}b`, `${what}: the #1017 trace, every frame delivered on its own`, () => trace(kind, false));
    row(`${id}c`, `${what}: the #1017 trace, B receives A's two frames as one (a reconnect sync)`, () => trace(kind, true));
  }

  /** "foo" + "bar" in two sibling containers, the right one by `rightClient`. */
  const SIBLINGS = (rightClient: number) =>
    seed(doc(BASE, para("foo")), { client: rightClient, edit: (f) => yEl(f, 1).insert(1, [new Y.XmlText("bar")]) });

  row("S4a", "stored sibling containers with text: edits at and around the boundary from both sides", async () => {
    const { net, P: [A, B] } = await world(SIBLINGS(101));
    typeAt(A, P1, 3, "X");
    typeAt(B, P1, 3, "Y");
    net.sync();
    expectDoc(net, doc(BASE, para("fooXYbar")), "both at the boundary");
    typeAt(A, P1, 4, "1");
    typeAt(B, P1, 6, "2");
    net.sync();
    expectDoc(net, doc(BASE, para("fooX1Yb2ar")), "either side");
    del(A, P1, 4, 6); // "1Y", the left container's tail
    typeAt(B, P1, 6, "3"); // at the boundary, after "Y"
    net.sync();
    expectDoc(net, doc(BASE, para("fooX3b2ar")), "delete left tail vs type at the boundary");
    typeAt(A, P1, 5, "4"); // at the boundary, after "3"
    del(B, P1, 5, 6); // "b", the right container's head
    net.sync();
    expectDoc(net, doc(BASE, para("fooX342ar")), "type at the boundary vs delete right head");
    expect(textContainers(net, 1)).toBe(2);
  });

  row("S4b", "stored sibling containers with text: both type inside the right container", async () => {
    const { net, P: [A, B] } = await world(SIBLINGS(101));
    typeAt(A, P1, 4, "X"); // "foob|ar"
    typeAt(B, P1, 5, "Y"); // "fooba|r"
    net.sync();
    expectDoc(net, doc(BASE, para("foobXaYr")), "after sync");
    expect(textContainers(net, 1)).toBe(2);
  });

  const TEXT_BREAK_TEXT = () => seed(doc(BASE, para("ab", BR, "cd")));

  row("S5a", "emptying [text, hardBreak, text] while the peer types in the first text", async () => {
    const { net, P: [A, B] } = await world(TEXT_BREAK_TEXT());
    empty(A, P1);
    typeAt(B, P1, 1, "X");
    net.sync();
    expectDoc(net, doc(BASE, para("X")), "after sync");
  });

  row("S5b", "emptying [text, hardBreak, text] while the peer types in the second text", async () => {
    const { net, P: [A, B] } = await world(TEXT_BREAK_TEXT());
    empty(A, P1);
    typeAt(B, P1, 4, "Y");
    net.sync();
    expectDoc(net, doc(BASE, para("Y")), "after sync");
  });

  /** An empty paragraph whose element already holds one empty Y.XmlText (what the #999 pad and P5 write). */
  const SEEDED_EMPTY = () => seed(doc(BASE, para()), { client: 101, edit: (f) => yEl(f, 1).insert(0, [new Y.XmlText()]) });

  row("S6", "a hardBreak inserted into a seeded empty paragraph while the peer types its first text", async () => {
    const { net, P: [A, B] } = await world(SEEDED_EMPTY());
    breakAt(A, P1, 0);
    typeAt(B, P1, 0, "b");
    net.sync();
    // The break is a new sibling before the (pre-existing) container that receives "b".
    expectDoc(net, doc(BASE, para(BR, "b")), "after sync");
  });

  row("S7a", "a hardBreak prepended to a non-empty paragraph while the peer types inside it", async () => {
    const { net, P: [A, B] } = await world(seed(doc(BASE, para("abc"))));
    breakAt(A, P1, 0);
    typeAt(B, P1, 2, "X");
    net.sync();
    expectDoc(net, doc(BASE, para(BR, "abXc")), "after sync");
  });

  row("S7b", "a hardBreak prepended while the peer types at the very start", async () => {
    const { net, P: [A, B] } = await world(seed(doc(BASE, para("abc"))));
    breakAt(A, P1, 0);
    typeAt(B, P1, 0, "Y");
    net.sync();
    expectDoc(net, doc(BASE, para(BR, "Yabc")), "after sync");
  });

  row("S8", "both empty the same paragraph concurrently, then both type (the trace shape)", async () => {
    const { net, P: [A, B] } = await world(TEXT_BREAK_TEXT());
    empty(A, P1);
    empty(B, P1);
    net.sync();
    expectDoc(net, doc(BASE, para()), "both emptied");
    typeAt(A, P1, 0, "e");
    typeAt(B, P1, 0, "f");
    net.send(B);
    net.recv(A);
    typeAt(B, P1, 1, "h");
    typeAt(A, P1, 2, "g");
    net.sync();
    expectDoc(net, doc(BASE, para("efgh")), "then both type");
  });

  row("S11", "one transaction edits text on both sides of two hardBreaks while the peer types in the text between them", async () => {
    const { net, P: [A, B] } = await world(seed(doc(BASE, para("ab", BR, "cd", BR, "ef"))));
    act(A, "type", () => {
      const s = A.ed.state;
      const base = P1(s.doc) + 1;
      A.ed.view.dispatch(s.tr.insertText("Y", base + 8).insertText("X", base + 1)); // "a|b" and "ef|"
    });
    typeAt(B, P1, 4, "Z"); // "c|d", between the two breaks
    net.sync();
    // The unchanged text between the edits stays where it is (not deleted and re-inserted), so "Z" keeps its place.
    expectDoc(net, doc(BASE, para("aXb", BR, "cZd", BR, "efY")), "after sync");
  });

  row("S13", "one transaction edits both ends and types between two adjacent hardBreaks while the peer types at the start", async () => {
    const { net, P: [A, B] } = await world(seed(doc(BASE, para("ab", BR, BR, "cd"))));
    act(A, "type", () => {
      const s = A.ed.state;
      const base = P1(s.doc) + 1;
      A.ed.view.dispatch(s.tr.insertText("Z", base + 6).insertText("x", base + 3).insertText("Y", base + 1)); // "a|b", "⏎|⏎", "cd|"
    });
    typeAt(B, P1, 0, "Q");
    net.sync();
    // The text between the breaks has no container yet: it gets one there, between the two breaks.
    expectDoc(net, doc(BASE, para("QaYb", BR, "x", BR, "cdZ")), "after sync");
  });

  row("S12", "a stored paragraph holding only a hardBreak: removing it leaves one empty container, then both type", async () => {
    const { net, P: [A, B] } = await world(seed(doc(BASE, para(BR))));
    del(A, P1, 0, 1, "removeBreak");
    net.sync();
    expectDoc(net, doc(BASE, para()), "break removed");
    typeAt(A, P1, 0, "a");
    typeAt(B, P1, 0, "b");
    net.sync();
    expectDoc(net, doc(BASE, para("ab")), "first text");
    expect(textContainers(net, 1)).toBe(1); // the container the removal left is where both typed
  });

  /** "hello " + "world" in two sibling containers (two historical authors). */
  const HELLO_WORLD = () => seed(doc(BASE, para("hello ")), { client: 101, edit: (f) => yEl(f, 1).insert(1, [new Y.XmlText("world")]) });

  row("S9", "bold/italic/link spanning a sibling boundary; edits and toggles before, at and after it", async () => {
    const { net, P: [A, B] } = await world(HELLO_WORLD());
    format(A, P1, 3, 8, "bold"); // "lo wo", across the boundary at 6
    typeAt(B, P1, 10, "Z"); // inside the right container: "worl|d"
    net.sync();
    expectDoc(net, doc(BASE, para("hel", ["lo wo", "bold"], "rlZd")), "bold across vs typing in the right container");
    format(A, P1, 4, 8, "italic"); // "o wo"
    typeAt(B, P1, 1, "X"); // before: "h|ello"
    net.sync();
    expectDoc(net, doc(BASE, para("hXel", ["l", "bold"], ["o wo", "bold", "italic"], "rlZd")), "italic across vs typing either side");
    format(A, P1, 5, 9, "link"); // "o wo" again (offsets shifted by X)
    typeAt(B, P1, 11, "W"); // inside the right container: "worl|Zd"
    net.sync();
    expectDoc(net, doc(BASE, para("hXel", ["l", "bold"], ["o wo", "bold", "italic", "link"], "rlWZd")), "link across vs typing in the right container");
    typeAt(A, P1, 7, "Q"); // plain, exactly at the boundary (after "hXello ")
    format(B, P1, 0, 3, "bold"); // "hXe"
    net.sync();
    expectDoc(
      net,
      doc(BASE, para(["hXe", "bold"], "l", ["l", "bold"], ["o ", "bold", "italic", "link"], "Q", ["wo", "bold", "italic", "link"], "rlWZd")),
      "typing at the boundary vs bold before it",
    );
  });

  row("S10", "20 cycles (type, add a hardBreak and type after it, remove it, toggle bold, empty while the peer types): exact JSON, no container growth", async () => {
    const { net, P: [A, B] } = await world(seed(doc(BASE)));
    enter(A, top(0));
    net.sync();
    const counts: number[] = [];
    for (let i = 0; i < 20; i++) {
      const [a, b, c, d, e] = ["a", "b", "c", "d", "e"].map((x) => `${x}${i}`);
      typeAt(A, P1, 0, a);
      typeAt(B, P1, 0, b);
      net.sync();
      expectDoc(net, doc(BASE, para(a + b)), `round ${i}: first text`);
      breakAt(A, P1, (a + b).length);
      typeAt(B, P1, 0, c);
      net.sync();
      expectDoc(net, doc(BASE, para(c + a + b, BR)), `round ${i}: break at the end vs typing at the start`);
      typeAt(A, P1, (c + a + b).length + 1, e); // after the break: a container of its own
      net.sync();
      expectDoc(net, doc(BASE, para(c + a + b, BR, e)), `round ${i}: typing after the break`);
      del(B, P1, (c + a + b).length, (c + a + b).length + 1, "removeBreak");
      format(A, P1, c.length, c.length + a.length, "bold");
      net.sync();
      expectDoc(net, doc(BASE, para(c, [a, "bold"], b + e)), `round ${i}: remove the break vs bold`);
      empty(A, P1);
      typeAt(B, P1, (c + a + b + e).length, d);
      net.sync();
      expectDoc(net, doc(BASE, para(d)), `round ${i}: empty vs typing at the end`);
      empty(B, P1);
      net.sync();
      expectDoc(net, doc(BASE, para()), `round ${i}: emptied`);
      counts.push(textContainers(net, 1));
    }
    REPORT.push(`S10: live Y.XmlText containers after each round ${counts.join(",")}`);
    expect(Math.max(...counts)).toBeLessThanOrEqual(3);
    expect(counts[19]).toBeLessThanOrEqual(counts[1]);
  });

  // U: characters outside the Basic Multilingual Plane are two UTF-16 code units (a surrogate pair). The reconciler's
  // diff compares code units, so its common prefix and suffix must never end between a pair's halves: Yjs would store
  // U+FFFD for each half it cuts, and that corruption syncs to every peer and into the stored page. Most emoji share
  // their high surrogate (😀 U+1F600 and 😁 U+1F601 are D83D DE00 and D83D DE01), so ordinary edits hit it.
  const UNICODE_ROWS: [string, string, Run[], (A: Peer) => void, Run[]][] = [
    ["U1", "Backspace the first of two emoji", ["😀😁"], (A) => del(A, P1, 0, 2), ["😁"]],
    ["U2", "delete the middle emoji", ["x😀😁y"], (A) => del(A, P1, 1, 3), ["x😁y"]],
    ["U3", "replace an emoji with another (one transaction)", ["a😀"], (A) => act(A, "type", () => {
      const s = A.ed.state;
      const base = P1(s.doc) + 1;
      A.ed.view.dispatch(s.tr.replaceWith(base + 1, base + 3, s.schema.text("😁")));
    }), ["a😁"]],
    ["U4", "type an emoji before an emoji", ["😁"], (A) => typeAt(A, P1, 0, "😀"), ["😀😁"]],
    ["U5", "delete the last of two emoji", ["😀😁"], (A) => del(A, P1, 2, 4), ["😀"]],
    ["U6", "CJK Extension B: delete the first of two", ["𠀀𠀁"], (A) => del(A, P1, 0, 2), ["𠀁"]],
    ["U7", "after a hardBreak (the per-segment diff): delete the first of two emoji", ["x", BR, "😀😁"], (A) => del(A, P1, 2, 4), ["x", BR, "😁"]],
    ["U8", "a hardBreak between two emoji (the delete-and-insert path)", ["😀😁"], (A) => breakAt(A, P1, 2), ["😀", BR, "😁"]],
    ["U9", "replace emoji across a hardBreak in one transaction", ["😀", BR, "😁"], (A) => act(A, "type", () => {
      const s = A.ed.state;
      const base = P1(s.doc) + 1;
      A.ed.view.dispatch(s.tr.replaceWith(base, base + 5, s.schema.text("😁😀")));
    }), ["😁😀"]],
    // Characters 0x400 apart share their LOW surrogate (U+20000 D840 DC00, U+20400 D841 DC00): the suffix guard.
    ["U11", "replace a character with one sharing its low surrogate", ["𠀀"], (A) => replaceAll(A, "𠐀"), ["𠐀"]],
    ["U12", "replace an emoji after text with one sharing its low surrogate", ["x😀"], (A) => replaceAll(A, "x🨀"), ["x🨀"]],
    ["U13", "replace a character before text with one sharing its low surrogate", ["𠀀y"], (A) => replaceAll(A, "𠐀y"), ["𠐀y"]],
  ];
  /** Replace the paragraph's whole text in one transaction. */
  function replaceAll(p: Peer, text: string): void {
    act(p, "type", () => {
      const s = p.ed.state;
      const base = P1(s.doc) + 1;
      p.ed.view.dispatch(s.tr.replaceWith(base, base + paraOf(p, P1).content.size, s.schema.text(text)));
    });
  }
  for (const [id, what, stored, op, want] of UNICODE_ROWS) {
    row(id, `astral characters: ${what}`, async () => {
      const { net, P: [A] } = await world(seed(doc(BASE, para(...stored))));
      op(A);
      net.sync();
      expectDoc(net, doc(BASE, para(...want)), "after sync");
    });
  }
  row("U10", "astral characters: one editor deletes the first emoji while the other types an emoji at the end", async () => {
    const { net, P: [A, B] } = await world(seed(doc(BASE, para("😀😁"))));
    del(A, P1, 0, 2);
    typeAt(B, P1, 4, "😂");
    net.sync();
    expectDoc(net, doc(BASE, para("😁😂")), "after sync");
  });

  // K: Enter in a paragraph whose text sits in several containers (the patch never merges them). The parent's matching
  // must pair the paragraph with its node by content (P6); otherwise y-tiptap updates the paragraph into the new empty
  // one and writes its text into a new paragraph: a copy that a peer's concurrent delete cannot reach, while the peer's
  // concurrent insert stays behind in the emptied original.
  const FOO_BAR = (...after: JSONContent[]) =>
    seed(doc(BASE, para("foo"), ...after), { client: 101, edit: (f) => yEl(f, 1).insert(1, [new Y.XmlText("bar")]) });

  row("K1", "Enter at the start of [foo|bar] while the peer types at its end", async () => {
    const { net, P: [A, B] } = await world(FOO_BAR());
    enterAt(A, P1, 0);
    typeAt(B, P1, 6, "X");
    net.sync();
    expectDoc(net, doc(BASE, para(), para("foobarX")), "after sync");
    expect(textContainers(net, 2)).toBe(2); // the original paragraph, its containers untouched
  });
  row("K2", "Enter at the start of [foo|bar] (a paragraph follows) while the peer types at the boundary and deletes", async () => {
    const { net, P: [A, B] } = await world(FOO_BAR(para("zz")));
    enterAt(A, P1, 0);
    typeAt(B, P1, 3, "X");
    del(B, P1, 0, 1);
    net.sync();
    expectDoc(net, doc(BASE, para(), para("ooXbar"), para("zz")), "after sync");
  });
  row("K3", "Enter at the end of [foo|bar] (a paragraph follows) while the peer types at its start", async () => {
    const { net, P: [A, B] } = await world(FOO_BAR(para("zz")));
    enterAt(A, P1, 6);
    typeAt(B, P1, 0, "X");
    net.sync();
    expectDoc(net, doc(BASE, para("Xfoobar"), para(), para("zz")), "after sync");
  });
  row("K4", "Enter at the start of [foo|bar], then both type the new paragraph's first text and in the old one", async () => {
    const { net, P: [A, B] } = await world(FOO_BAR(para("zz")));
    enterAt(A, P1, 0);
    net.sync();
    expectDoc(net, doc(BASE, para(), para("foobar"), para("zz")), "Enter");
    typeAt(A, P1, 0, "a");
    typeAt(B, P1, 0, "b");
    typeAt(B, top(2), 6, "Y");
    net.sync();
    expectDoc(net, doc(BASE, para("ab"), para("foobarY"), para("zz")), "after sync");
  });
  row("K5", "Enter at the start of a paragraph editors split into containers (a removed hardBreak), marks across", async () => {
    const { net, P: [A, B] } = await world(seed(doc(BASE, para())));
    typeAt(A, P1, 0, "ab");
    breakAt(A, P1, 2);
    typeAt(A, P1, 3, "cd");
    net.sync();
    del(B, P1, 2, 3, "removeBreak");
    format(B, P1, 1, 3, "bold");
    net.sync();
    expectDoc(net, doc(BASE, para("a", ["bc", "bold"], "d")), "split by the removed break");
    expect(textContainers(net, 1)).toBe(2);
    enterAt(A, P1, 0);
    typeAt(B, P1, 4, "X");
    net.sync();
    expectDoc(net, doc(BASE, para(), para("a", ["bc", "bold"], "dX")), "after sync");
  });

  // R: text pasted together with an inline element joins the container it touches (P4), never a new one beside it.
  function paste(p: Peer, off: number, ...items: string[]): void {
    act(p, "paste", () => {
      const s = p.ed.state;
      const nodes = items.map((x) => (x === BR ? s.schema.nodes.hardBreak.create() : s.schema.text(x)));
      p.ed.view.dispatch(s.tr.insert(P1(s.doc) + 1 + off, nodes));
    });
  }
  row("R1", "[text, hardBreak] pasted at a container's end while the peer types there: the text joins that container", async () => {
    const { net, P: [A, B] } = await world(seed(doc(BASE, para("ab"))));
    paste(A, 2, "x", BR);
    typeAt(B, P1, 2, "Y");
    net.sync();
    expectDoc(net, doc(BASE, para("abxY", BR)), "after sync");
    expect(textContainers(net, 1)).toBe(1);
  });
  row("R2", "[hardBreak, text] pasted at a container's start while the peer types inside it: the text joins that container", async () => {
    const { net, P: [A, B] } = await world(seed(doc(BASE, para("cd"))));
    paste(A, 0, BR, "x");
    typeAt(B, P1, 1, "Y");
    net.sync();
    expectDoc(net, doc(BASE, para(BR, "xcYd")), "after sync");
    expect(textContainers(net, 1)).toBe(1);
  });
  row("R3", "[text, hardBreak, text] pasted between two containers: each end joins the container it touches", async () => {
    const { net, P: [A] } = await world(FOO_BAR());
    paste(A, 3, "x", BR, "y");
    net.sync();
    expectDoc(net, doc(BASE, para("foox", BR, "ybar")), "after sync");
    expect(textContainers(net, 1)).toBe(2);
  });

  // I: an inline element whose attribute changes while its neighbours stay: the reconciler updates it in place.
  const chipPara = (label: string, before: string, after: string): JSONContent => ({
    type: "paragraph",
    content: [{ type: "text", text: before }, { type: "chip", attrs: { label } }, { type: "text", text: after }],
  });
  function setChip(p: Peer, off: number, label: string): void {
    act(p, "chip", () => {
      const s = p.ed.state;
      p.ed.view.dispatch(s.tr.setNodeMarkup(P1(s.doc) + 1 + off, undefined, { label }));
    });
  }
  row("I1", "an inline element's attribute changes while the peer types after it", async () => {
    const { net, P: [A, B] } = await world(seed(doc(BASE, chipPara("1", "ab", "cd"))));
    setChip(A, 2, "2");
    typeAt(B, P1, 5, "X");
    net.sync();
    expectDoc(net, doc(BASE, chipPara("2", "ab", "cdX")), "after sync");
  });
  row("I2", "an inline element's attribute changes while the peer types before it", async () => {
    const { net, P: [A, B] } = await world(seed(doc(BASE, chipPara("1", "ab", "cd"))));
    setChip(A, 2, "2");
    typeAt(B, P1, 1, "X");
    net.sync();
    expectDoc(net, doc(BASE, chipPara("2", "aXb", "cd")), "after sync");
  });

  // H: undo and redo (Collaboration's yUndoPlugin). The patch changes what one textblock edit writes (characters inside
  // their containers, never a container), so what the undo manager records and reverts changes with it. Undo reverts
  // only the undoing editor's own edit; the peer's concurrent text stays where it was typed.
  row("H1", "first text in a new paragraph: A undoes its text and redoes it while the peer's stays", async () => {
    const { net, P: [A, B] } = await world(seed(doc(BASE)));
    enter(A, top(0));
    net.sync();
    mark(A);
    typeAt(A, P1, 0, "a");
    typeAt(B, P1, 0, "b");
    net.sync();
    expectDoc(net, doc(BASE, para("ab")), "first text");
    mark(A);
    undo(A);
    net.sync();
    expectDoc(net, doc(BASE, para("b")), "undo");
    redo(A);
    net.sync();
    expectDoc(net, doc(BASE, para("ab")), "redo");
    expect(textContainers(net, 1)).toBe(1);
  });
  row("H2", "[foo|bar]: A's text at the boundary, undone while the peer types in the right container, then redone", async () => {
    const { net, P: [A, B] } = await world(FOO_BAR());
    typeAt(A, P1, 3, "X");
    typeAt(B, P1, 5, "Y"); // "fooba|r"
    net.sync();
    expectDoc(net, doc(BASE, para("fooXbaYr")), "both typed");
    mark(A);
    undo(A);
    typeAt(B, P1, 1, "Z"); // B has not seen the undo: "f|ooXbaYr"
    net.sync();
    expectDoc(net, doc(BASE, para("fZoobaYr")), "undo vs typing");
    redo(A);
    net.sync();
    expectDoc(net, doc(BASE, para("fZooXbaYr")), "redo");
    expect(textContainers(net, 1)).toBe(2);
  });
  row("H3", "emptying [text, hardBreak, text], undone after the peer typed in the first text", async () => {
    const { net, P: [A, B] } = await world(TEXT_BREAK_TEXT());
    empty(A, P1);
    typeAt(B, P1, 1, "X");
    net.sync();
    expectDoc(net, doc(BASE, para("X")), "emptied vs typing");
    mark(A);
    undo(A);
    net.sync();
    expectDoc(net, doc(BASE, para("aXb", BR, "cd")), "undo");
    redo(A);
    net.sync();
    expectDoc(net, doc(BASE, para("X")), "redo");
  });
  row("H4", "[text, hardBreak] pasted at a container's end, undone and redone while the peer types there", async () => {
    const { net, P: [A, B] } = await world(seed(doc(BASE, para("ab"))));
    paste(A, 2, "x", BR);
    typeAt(B, P1, 2, "Y");
    net.sync();
    expectDoc(net, doc(BASE, para("abxY", BR)), "paste vs typing");
    mark(A);
    undo(A);
    net.sync();
    expectDoc(net, doc(BASE, para("abY")), "undo");
    redo(A);
    net.sync();
    expectDoc(net, doc(BASE, para("abxY", BR)), "redo");
    expect(textContainers(net, 1)).toBe(1);
  });
  row("H5", "bold across a sibling boundary, undone and redone while the peer types in each container", async () => {
    const { net, P: [A, B] } = await world(HELLO_WORLD());
    format(A, P1, 3, 8, "bold"); // "lo wo", across the boundary at 6
    net.sync();
    mark(A);
    undo(A);
    typeAt(B, P1, 11, "Z"); // the right container's end, outside the bold run
    typeAt(B, P1, 0, "Q"); // the left container's start
    net.sync();
    expectDoc(net, doc(BASE, para("Qhello worldZ")), "undo vs typing");
    redo(A);
    net.sync();
    expectDoc(net, doc(BASE, para("Qhel", ["lo wo", "bold"], "rldZ")), "redo");
    expect(textContainers(net, 1)).toBe(2);
  });

  // K6: P6's front loop in reconcileUnanchoredChildren. Enter in an empty paragraph leaves two new empty paragraphs,
  // both equal by content to the old one. Pairing from the front keeps the old paragraph first (the new one goes after,
  // as for an Enter at a paragraph's end, K3); pairing from the back alone would give the old one to the second, and the
  // peer's first text would follow the cursor into the paragraph after.
  row("K6", "Enter in an empty paragraph (a paragraph follows) while the peer types its first text", async () => {
    const { net, P: [A, B] } = await world(seed(doc(BASE, para(), para("zz"))));
    enterAt(A, P1, 0);
    typeAt(B, P1, 0, "b");
    net.sync();
    expectDoc(net, doc(BASE, para("b"), para(), para("zz")), "after sync");
  });

  // R4: cccInsertSlots reuses an empty container at the insertion point for the text before an inline element (the
  // seeded empty textblock, P5) instead of creating one beside it; the only trace it leaves is one container fewer.
  row("R4", "[text, hardBreak] pasted into a seeded empty paragraph: the text goes into its empty container", async () => {
    const { net, P: [A] } = await world(SEEDED_EMPTY());
    paste(A, 0, "x", BR);
    net.sync();
    expectDoc(net, doc(BASE, para("x", BR)), "after sync");
    expect(textContainers(net, 1)).toBe(1);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// tiptap PR #8823 (ueberdosis/tiptap, head 7ad1fb38) tests, ported: packages/y-tiptap/tests/integration/duplicateText.test.ts
// Same wire (each update delivered `latency` keystrokes later, peer to peer), same texts, same seeded rounds; our editor
// (tiptap + Collaboration) instead of a bare EditorView, explicit client ids instead of random ones, so the join order is
// exact: the lower client id's text first. The binding is synchronous, so their `tick` (setTimeout 0) is a microtask.
// ---------------------------------------------------------------------------------------------------------------

describe("tiptap PR #8823's duplicate-text tests, ported (two editors, one shared new empty paragraph)", () => {
  interface Client {
    doc: Y.Doc;
    ed: Editor;
  }
  const clients: Client[] = [];
  afterEach(() => {
    for (const c of clients.splice(0)) {
      c.ed.destroy();
      c.doc.destroy();
    }
  });
  const micro = () => Promise.resolve();

  async function createClient(id: number): Promise<Client> {
    const doc = new Y.Doc();
    doc.clientID = id;
    const element = document.createElement("div");
    document.body.appendChild(element);
    const ed = new Editor({ element, extensions: extensionsFor(doc) });
    await tick();
    const c = { doc, ed };
    clients.push(c);
    return c;
  }
  const toEnd = (c: Client) => c.ed.view.dispatch(c.ed.state.tr.setSelection(TextSelection.atEnd(c.ed.state.doc)));
  const syncDocuments = (a: Client, b: Client) => {
    Y.applyUpdate(b.doc, Y.encodeStateAsUpdate(a.doc));
    Y.applyUpdate(a.doc, Y.encodeStateAsUpdate(b.doc));
  };

  /** One line of text and one new EMPTY paragraph, both cursors at its end. */
  async function createTwoClientsInEmptyParagraph(ids: [number, number]) {
    const clientA = await createClient(ids[0]);
    const clientB = await createClient(ids[1]);
    toEnd(clientA);
    clientA.ed.view.dispatch(clientA.ed.state.tr.insertText("Base line."));
    const split = clientA.ed.state.tr;
    split.split(split.selection.from);
    clientA.ed.view.dispatch(split);
    syncDocuments(clientA, clientB);
    toEnd(clientA);
    toEnd(clientB);
    return { clientA, clientB };
  }

  async function run(a: string, b: string, latency: number, ids: [number, number] = [1, 2]) {
    const { clientA, clientB } = await createTwoClientsInEmptyParagraph(ids);
    const wire: { to: Y.Doc; update: Uint8Array; at: number }[] = [];
    let step = 0;
    const capture = (to: Y.Doc) => (update: Uint8Array, origin: unknown) => {
      if (origin !== "net") wire.push({ to, update, at: step });
    };
    clientA.doc.on("update", capture(clientB.doc));
    clientB.doc.on("update", capture(clientA.doc));
    const deliver = async (all: boolean) => {
      for (let i = 0; i < wire.length; ) {
        if (all || step - wire[i].at >= latency) {
          const [message] = wire.splice(i, 1);
          Y.applyUpdate(message.to, message.update, "net");
          await micro();
        } else {
          i += 1;
        }
      }
    };
    for (; step < Math.max(a.length, b.length); step += 1) {
      if (step < a.length) clientA.ed.view.dispatch(clientA.ed.state.tr.insertText(a[step]));
      if (step < b.length) clientB.ed.view.dispatch(clientB.ed.state.tr.insertText(b[step]));
      await micro();
      await deliver(false);
    }
    for (let i = 0; i < 8; i += 1) {
      await deliver(true);
      await micro();
    }
    return { a: clientA.ed.state.doc.lastChild?.textContent ?? "", b: clientB.ed.state.doc.lastChild?.textContent ?? "" };
  }

  const CASES = [
    { a: "first person writes here", b: "second", latency: 0 },
    { a: "first person writes here", b: "second", latency: 1 },
    { a: "first person writes here", b: "second", latency: 2 },
    { a: "first person writes here", b: "second", latency: 3 },
    { a: "first person writes here", b: "second", latency: 5 },
    { a: "the quick brown fox", b: "lazy dog", latency: 0 },
    { a: "the quick brown fox", b: "lazy dog", latency: 1 },
    { a: "the quick brown fox", b: "lazy dog", latency: 2 },
    { a: "the quick brown fox", b: "lazy dog", latency: 3 },
    { a: "the quick brown fox", b: "lazy dog", latency: 5 },
    { a: "one", b: "two three four five", latency: 0 },
    { a: "one", b: "two three four five", latency: 1 },
    { a: "one", b: "two three four five", latency: 2 },
    { a: "one", b: "two three four five", latency: 3 },
    { a: "one", b: "two three four five", latency: 5 },
  ];

  // #8823 accepts a+b or b+a; with explicit ids the order is exact: the lower client id's text first.
  for (const [i, { a, b, latency }] of CASES.entries()) {
    for (const ids of [
      [1, 2],
      [2, 1],
    ] as [number, number][]) {
      const id = `X${String(i + 1).padStart(2, "0")}${ids[0] < ids[1] ? "ab" : "ba"}`;
      itRow(id)(`${id}: keeps "${a}" + "${b}" exact with ${latency} keystroke delay (A id ${ids[0]}, B id ${ids[1]})`, async () => {
        const result = await run(a, b, latency, ids);
        const want = ids[0] < ids[1] ? a + b : b + a;
        const orig = result.a === result.b && [a + b, b + a].includes(result.a);
        if (result.a !== want || result.b !== want)
          REPORT.push(`${id}: ${classify(para(want), para(result.a || " "))} — want ${JSON.stringify(want)}; got A:${JSON.stringify(result.a)} B:${JSON.stringify(result.b)}; #8823's own oracle ${orig ? "passes" : "fails"}`);
        expect(result).toEqual({ a: want, b: want });
      });
    }
  }

  itRow("X-random")("X-random: gains or loses no character in 196 seeded rounds (#8823's LCG, seed 8816)", async () => {
    let seed = 8816;
    const next = () => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed / 2147483648;
    };
    const word = (length: number) => Array.from({ length }, () => String.fromCharCode(97 + Math.floor(next() * 26))).join("");
    const bad: string[] = [];
    let interleaved = 0;
    for (let round = 0; round < 196; round += 1) {
      const a = word(1 + Math.floor(next() * 12));
      const b = word(1 + Math.floor(next() * 12));
      const latency = Math.floor(next() * 6);
      const result = await run(a, b, latency);
      const sorted = (s: string) => [...s].sort().join("");
      if (result.a !== result.b || sorted(result.a) !== sorted(a + b)) bad.push(`r${round}(${a}+${b},${latency})→${result.a}|${result.b}`);
      else if (result.a !== a + b) interleaved++;
      for (const c of clients.splice(0)) (c.ed.destroy(), c.doc.destroy());
    }
    REPORT.push(`X-random: ${bad.length}/196 rounds gain or lose characters; ${interleaved} converge to an interleaving (allowed by #8823's oracle)${bad.length ? `; first: ${bad.slice(0, 3).join(" ; ")}` : ""}`);
    expect(bad).toEqual([]);
  }, 60_000);

  itRow("X-bold")("X-bold: keeps marks in place when they span sibling text types (and a new reader loads them)", async () => {
    const { clientA, clientB } = await createTwoClientsInEmptyParagraph([1, 2]);
    const wire: { to: Y.Doc; update: Uint8Array }[] = [];
    const capture = (to: Y.Doc) => (update: Uint8Array, origin: unknown) => {
      if (origin !== "net") wire.push({ to, update });
    };
    clientA.doc.on("update", capture(clientB.doc));
    clientB.doc.on("update", capture(clientA.doc));
    const deliver = async () => {
      for (const message of wire.splice(0)) {
        Y.applyUpdate(message.to, message.update, "net");
        await micro();
      }
    };
    clientA.ed.view.dispatch(clientA.ed.state.tr.insertText("hello "));
    clientB.ed.view.dispatch(clientB.ed.state.tr.insertText("world"));
    await micro();
    await deliver();
    const va = clientA.ed.view;
    const joined = va.state.doc.lastChild?.textContent ?? "";
    expect(joined).toBe("hello world"); // exact with ids 1 < 2 (#8823 checks the length only)
    expect(clientB.ed.state.doc.lastChild?.textContent).toBe(joined);
    // Bold four characters across the sibling boundary.
    const paraStart = va.state.doc.content.size - (va.state.doc.lastChild?.nodeSize ?? 0);
    va.dispatch(va.state.tr.addMark(paraStart + 1 + 3, paraStart + 1 + 7, va.state.schema.marks.bold.create()));
    await micro();
    await deliver();
    const expected = va.state.doc.lastChild?.toJSON();
    const reader = await createClient(3);
    Y.applyUpdate(reader.doc, Y.encodeStateAsUpdate(clientA.doc));
    await micro();
    // #8823's own assertions: B and a new reader show what A shows.
    const faithful = JSON.stringify(clientB.ed.state.doc.lastChild?.toJSON()) === JSON.stringify(expected) && JSON.stringify(reader.ed.state.doc.lastChild?.toJSON()) === JSON.stringify(expected);
    const want = norm(para("hel", ["lo w", "bold"], "orld"));
    if (JSON.stringify(expected) !== JSON.stringify(want)) REPORT.push(`X-bold: ${classify(want, expected!)} — want ${summary(want)}; got ${summary(expected!)}; #8823's own assertions ${faithful ? "pass" : "fail"}`);
    expect(clientB.ed.state.doc.lastChild?.toJSON()).toEqual(expected);
    expect(reader.ed.state.doc.lastChild?.toJSON()).toEqual(expected);
    expect(expected).toEqual(want); // exact (ids 1 < 2): what #8823 does not check
  });
});

// ---------------------------------------------------------------------------------------------------------------
// The token oracle (fuzz, out-of-scope shapes, anti-vacuity)
// ---------------------------------------------------------------------------------------------------------------
//
// A token is a unique string whose first and last characters appear in no other token, so y-tiptap's character diff
// can never share a prefix or suffix with a neighbour (it would otherwise insert part of a new token inside an old one).
// Typed tokens are inserted only at token boundaries and deleted only whole, so each is one Yjs item that must stay
// intact. Per run:
//   loss         a token gone from the converged paragraph that no delete op (a range or emptying, in the deleting
//                editor's own view) covered; split out by cause: `lossFirstText` = its Y.XmlText was deleted while its
//                paragraph stays (the #1017 signature), `lossOther` = anything else;
//   dup          a token that appears more than once;
//   order        a pair of tokens whose final order contradicts an order some editor showed at some moment (Yjs never
//                reorders items, so this is text moved by copy+delete), plus `split` (intact items, text not contiguous);
//   mark         a token whose marks are not uniform, or differ from what its typing op set — unless format ops covered
//                it, then from the value of the latest of those (any, if they were concurrent); `markRace` counts the
//                differences on a token whose own items are intact that a concurrent write of THAT mark explains, each
//                clause one traced Yjs format-marker mechanism: (1) a format op of that mark the token's typing or its
//                latest format op had not seen, on the token writing the value found, or on a neighbour (live next to
//                it, next to it in some editor's view, or reached in the token's container's Yjs list, where the op put
//                its markers, through deleted items, markers and tokens the op had not seen, up to the neighbour's
//                original items), which writes both values (the "Yjs alone" anti-vacuity test reproduces it without
//                y-tiptap); (2) a token typed concurrently with the token, with the value found, next to it or next to the
//                same token; (3) a neighbour typed concurrently with its latest format op, carrying the value found or
//                restoring at its edge the value its editor still showed on the token; (4) a neighbour whose span
//                carried the value found, that it was typed into, deleted by an op that had not seen it (Yjs drops the
//                span's markers); (5) the mirror: a neighbour whose span carried the token's own value, deleted
//                concurrently while another writer merged the two spans; (6) its latest format op against a concurrent
//                delete of a neighbour whose deleter merged the spans across it. A token whose items were moved never
//                gets this exemption. Whether the patch's own mark writes are right is not judged here but by `viewY`:
//                a re-assert that wrote a mark its editor did not show breaks view = Y on that write;
//   moved        a token whose original items are deleted but whose text survives as a copy (info: text moved);
//   resurrected  a token a delete op covered that is still there (info: a copy survived the delete);
//   movedInScope a moved token that no mid-text inline insertion moved (reconciliation copied it);
//   oos          dup / order / mark findings that involve a token whose items a mid-text inline insertion moved (or a
//                mark finding on a token typed next to one) (the
//                fuzz tags a break that lands strictly inside a text container "hardBreak:split": a container cannot
//                hold an element, so its tail is re-inserted after it — tracked out of #1017 scope, not in the three);
//   diverged     the run did not converge (every editor = relay = view, byte-equal) — must be 0.
//   viewY        observations (after every local write and every relayed frame) where an editor's view was not its own
//                Yjs document — must be 0: every write the reconciler makes is exactly what its editor shows.

interface Verdict {
  loss: number;
  lossFirstText: number;
  lossOther: number;
  dup: number;
  order: number;
  split: number;
  mark: number;
  markRace: number;
  moved: number;
  resurrected: number;
  /** moved tokens that no mid-text inline insertion moved: text moved by reconciliation itself (must be 0). */
  movedInScope: number;
  /** dup / order / mark findings that involve a token moved by a mid-text inline insertion (out of #1017 scope). */
  oos: number;
  diverged: number;
  /** Observations (after each local write and each remote frame) where an editor's view was not its own Y document. */
  viewY: number;
}
const ZERO: Verdict = { loss: 0, lossFirstText: 0, lossOther: 0, dup: 0, order: 0, split: 0, mark: 0, markRace: 0, moved: 0, resurrected: 0, movedInScope: 0, oos: 0, diverged: 0, viewY: 0 };
const addV = (a: Verdict, b: Verdict): Verdict => Object.fromEntries(Object.keys(a).map((k) => [k, a[k as keyof Verdict] + b[k as keyof Verdict]])) as unknown as Verdict;

const tokText = (n: number, name: string) => String.fromCharCode(0x4e00 + n) + name + String.fromCharCode(0x8000 + n);
/**
 * The same tokens with astral first and last characters: the first shares its HIGH surrogate with every other token's
 * (U+1F300 + n), the last its LOW surrogate (U+20000 + 0x400·n, all DC00), so a diff that ends between a pair's halves on
 * either side corrupts both, which the oracle sees as loss.
 */
const tokTextAstral = (n: number, name: string) => String.fromCodePoint(0x1f300 + n) + name + String.fromCodePoint(0x20000 + 0x400 * n);
type TokText = (n: number, name: string) => string;
/** A lone surrogate (half of a pair) anywhere in the text. */
const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;
interface Tok {
  name: string;
  text: string;
  id: { client: number; clock: number } | null;
  marks: MarkName[];
  /** Format ops the typing editor had seen when it typed this token. */
  seenFormats: Set<number>;
  /** Tokens the typing editor showed when it typed this one (null: in the stored page, seen by everyone). */
  visible: Set<string> | null;
  /** The tokens directly next to it in the typing editor's view (their format spans may carry its marks). */
  neighbors?: string[];
}
interface FormatOp {
  i: number;
  client: number;
  /** Format ops its editor had seen (by the op ledger) when it formatted. */
  seen: Set<number>;
  tok: string;
  mark: MarkName;
  on: boolean;
  /** Tokens the formatting editor showed when it formatted. */
  visible: Set<string>;
}
interface Occ {
  name: string;
  from: number;
  to: number;
}

const flat = (p: PMNode): string => {
  let s = "";
  p.forEach((c) => (s += c.isText ? c.text! : "\n"));
  return s;
};
function marksAt(p: PMNode, off: number): string[] {
  let out: string[] = [];
  p.forEach((c, pos) => {
    if (c.isText && pos <= off && off < pos + c.text!.length) out = c.marks.map((m) => m.type.name).sort();
  });
  return out;
}

/**
 * The op ledger: each format op also sets its id here, in the same Yjs transaction, so "editor E had seen op f" is
 * exactly "f's id is in E's ledger" (the clock cannot tell: a format change may only delete markers, and two editors
 * may delete the same markers).
 */
const ledger = (d: Y.Doc) => d.getMap<boolean>("ccc-1017-format-ops");
const seenOps = (d: Y.Doc) => new Set([...ledger(d).keys()].map(Number));

/** The Yjs id of the first character of `text` written by `client` at or after clock `from`. */
function findToken(doc: Y.Doc, client: number, from: number, text: string): { client: number; clock: number } | null {
  const structs = doc.store.clients.get(client) ?? [];
  if (from >= Y.getState(doc.store, client)) return null;
  for (let i = from > 0 ? Y.findIndexSS(structs, from) : 0; i < structs.length; i++) {
    const s = structs[i];
    const str = s instanceof Y.Item && s.content instanceof Y.ContentString ? s.content.str : null;
    if (str && str.includes(text)) return { client: s.id.client, clock: s.id.clock + str.indexOf(text) };
  }
  return null;
}

class Rec {
  readonly toks = new Map<string, Tok>();
  readonly obs: string[][] = [];
  /** Pairs of tokens some editor showed directly next to each other (same textblock, nothing between), as "a|b". */
  readonly adjacent = new Set<string>();
  /** Observations where an editor's view differed from its own Y document. */
  viewY = 0;
  readonly intents = new Set<string>();
  readonly formats: FormatOp[] = [];
  /** Delete ops: the tokens each removed, the tokens its editor showed and the format ops it had seen. */
  readonly deletes: { intent: Set<string>; visible: Set<string>; seen: Set<number> }[] = [];
  /** Every op and delivery, for diagnosing a seed. */
  readonly log: string[] = [];
  private n = 0;
  constructor(
    readonly net: Net,
    readonly loc: Locate,
    readonly tok: TokText = tokText,
  ) {
    net.rec = this;
  }

  /** A token already in the stored page (written by `client`). */
  seedTok(name: string, n: number, client = SEED_CLIENT): void {
    const text = this.tok(n, name);
    this.toks.set(name, { name, text, id: findToken(this.net.sdoc, client, 0, text), marks: [], seenFormats: new Set(), visible: null });
  }

  /** The paragraph as this editor shows it: token names, ⏎, marks as {b,i,l}, Y containers as |. */
  show(p: Peer): string {
    const el = yEl(p.doc.getXmlFragment("default"), 1);
    const names = new Map([...this.toks.values()].map((t) => [t.text, t.name]));
    const yshape = el
      .toArray()
      .map((c) => (c instanceof Y.XmlText ? `T${c._item!.id.client}(${c.toDelta().map((d: { insert: string; attributes?: object }) => { let x = d.insert; for (const [t, n] of names) x = x.split(t).join(n); return x + (d.attributes ? `{${Object.keys(d.attributes).map((k) => k[0]).join("")}}` : ""); }).join(" ")})` : "⏎"))
      .join("|");
    return yshape;
  }

  view(p: Peer) {
    const para = paraOf(p, this.loc);
    const s = flat(para);
    return { para, s, occ: this.occurrences(s) };
  }
  occurrences(s: string): Occ[] {
    const out: Occ[] = [];
    for (const t of this.toks.values()) for (let i = s.indexOf(t.text); i >= 0; i = s.indexOf(t.text, i + 1)) out.push({ name: t.name, from: i, to: i + t.text.length });
    return out.sort((a, b) => a.from - b.from);
  }
  /** Offsets not strictly inside a token. */
  boundaries(s: string, occ: Occ[]): number[] {
    const inside = new Set<number>();
    for (const o of occ) for (let k = o.from + 1; k < o.to; k++) inside.add(k);
    return Array.from({ length: s.length + 1 }, (_, k) => k).filter((k) => !inside.has(k));
  }
  observe(p: Peer): void {
    // The binding's own invariant, after every local write and every remote render: the editor shows its Y document.
    if (JSON.stringify(p.ed.state.doc.toJSON()) !== JSON.stringify(norm(yJSON(p.doc)))) this.viewY++;
    const { occ } = this.view(p);
    for (let i = 1; i < occ.length; i++) if (occ[i - 1].to === occ[i].from) this.adjacent.add(`${occ[i - 1].name}|${occ[i].name}`).add(`${occ[i].name}|${occ[i - 1].name}`);
    const once = occ.filter((o) => occ.filter((q) => q.name === o.name).length === 1);
    this.obs.push(once.map((o) => o.name));
  }

  type(p: Peer, off: number, marks: MarkName[] = []): string {
    const name = `${p.name}${++this.n}`;
    const text = this.tok(this.n, name);
    const seenFormats = seenOps(p.doc);
    const occ = this.view(p).occ;
    const neighbors = occ.filter((o) => o.to === off || o.from === off).map((o) => o.name);
    const tok: Tok = { name, text, id: null, marks, seenFormats, visible: new Set(occ.map((o) => o.name)), neighbors };
    this.toks.set(name, tok);
    const before = Y.getState(p.doc.store, p.doc.clientID);
    this.log.push(`${p.name} type ${name}@${off} [${marks}] in ${this.show(p)}`);
    typeAt(p, this.loc, off, text, marks);
    tok.id = findToken(p.doc, p.doc.clientID, before, text);
    return name;
  }
  typeEnd(p: Peer, marks: MarkName[] = []): string {
    return this.type(p, this.view(p).s.length, marks);
  }
  deleteRange(p: Peer, from: number, to: number): void {
    this.log.push(`${p.name} delete ${from}-${to} in ${this.show(p)}`);
    const occ = this.view(p).occ;
    const intent = new Set(occ.filter((o) => o.from >= from && o.to <= to).map((o) => o.name));
    for (const n of intent) this.intents.add(n);
    this.deletes.push({ intent, visible: new Set(occ.map((o) => o.name)), seen: seenOps(p.doc) });
    del(p, this.loc, from, to);
  }
  empty(p: Peer): void {
    this.log.push(`${p.name} empty in ${this.show(p)}`);
    const occ = this.view(p).occ;
    for (const o of occ) this.intents.add(o.name);
    this.deletes.push({ intent: new Set(occ.map((o) => o.name)), visible: new Set(occ.map((o) => o.name)), seen: seenOps(p.doc) });
    empty(p, this.loc);
  }
  /**
   * Select a whole token and type a new one over it (one transaction, so the diff's prefix and suffix meet both). As
   * typing over a selection does, the new text takes the marks the selection carries.
   */
  replace(p: Peer, name: string): string {
    const { occ } = this.view(p);
    const o = occ.find((x) => x.name === name)!;
    const visible = new Set(occ.map((x) => x.name));
    this.intents.add(name);
    this.deletes.push({ intent: new Set([name]), visible, seen: seenOps(p.doc) });
    const fresh = `${p.name}${++this.n}`;
    const text = this.tok(this.n, fresh);
    const neighbors = occ.filter((x) => x !== o && (x.to === o.from || x.from === o.to)).map((x) => x.name);
    const tok: Tok = { name: fresh, text, id: null, marks: [], seenFormats: seenOps(p.doc), visible, neighbors };
    this.toks.set(fresh, tok);
    const before = Y.getState(p.doc.store, p.doc.clientID);
    this.log.push(`${p.name} replace ${name} with ${fresh} in ${this.show(p)}`);
    act(p, "replace", () => {
      const s = p.ed.state;
      const base = this.loc(s.doc) + 1;
      p.ed.view.dispatch(s.tr.insertText(text, base + o.from, base + o.to));
    });
    tok.marks = marksAt(this.view(p).para, o.from) as MarkName[];
    tok.id = findToken(p.doc, p.doc.clientID, before, text);
    return fresh;
  }
  toggle(p: Peer, name: string, m: MarkName): void {
    const { para, occ } = this.view(p);
    const o = occ.find((x) => x.name === name)!;
    const on = !marksAt(para, o.from).includes(m);
    this.log.push(`${p.name} format ${name}.${m}=${on} in ${this.show(p)}`);
    const i = this.formats.length;
    const seen = seenOps(p.doc);
    p.action = "format";
    try {
      p.doc.transact(() => {
        ledger(p.doc).set(String(i), true);
        const s = p.ed.state;
        const base = this.loc(s.doc) + 1;
        p.ed.view.dispatch(on ? s.tr.addMark(base + o.from, base + o.to, mk(s.schema, m)) : s.tr.removeMark(base + o.from, base + o.to, s.schema.marks[m]));
      });
    } finally {
      p.action = "idle";
    }
    this.observe(p);
    this.formats.push({
      i,
      client: p.doc.clientID,
      seen,
      tok: name,
      mark: m,
      on,
      visible: new Set(occ.map((x) => x.name)),
    });
  }

  private tagsOf(id: Y.ID): string {
    const tags = new Set<string>();
    for (const d of this.net.delTags) if (d.client === id.client && id.clock >= d.clock && id.clock < d.clock + d.len) tags.add(d.tag);
    return [...tags].sort().join("|") || "untagged";
  }
  /** Why a lost token is gone: its Y.XmlText deleted under a live paragraph (first-text class), or something else. */
  cause(t: Tok): string {
    if (!t.id) return "other:never-in-Y";
    const first = Y.getItem(this.net.sdoc.store, Y.createID(t.id.client, t.id.clock)) as Y.Item;
    const container = (first.parent as Y.AbstractType<any>)._item;
    const paragraph = container ? (container.parent as Y.AbstractType<any>)._item : null;
    if (container?.deleted && container.content instanceof Y.ContentType && container.content.type instanceof Y.XmlText && paragraph && !paragraph.deleted)
      return `firstText:${this.tagsOf(container.id)}`;
    return `other:${first.deleted ? this.tagsOf(first.id) : "chars-live"}`;
  }
  private aliveChars(t: Tok): number {
    if (!t.id) return 0;
    let n = 0;
    for (let k = 0; k < t.text.length; k++) if (!(Y.getItem(this.net.sdoc.store, Y.createID(t.id.client, t.id.clock + k)) as Y.Item).deleted) n++;
    return n;
  }
  private converged(): boolean {
    const docs = [this.net.sdoc, ...this.net.peers.map((p) => p.doc)];
    const ys = docs.map((d) => JSON.stringify(norm(yJSON(d))));
    const views = this.net.peers.map((p) => JSON.stringify(p.ed.state.doc.toJSON()));
    const bytes = docs.map((d) => b64(Y.encodeStateAsUpdate(d)));
    return [...ys, ...views].every((x) => x === ys[0]) && bytes.every((x) => x === bytes[0]);
  }

  /** Its original items were deleted by a mid-text inline insertion (the tail moved after the element). */
  private splitMoved(t: Tok): boolean {
    if (!t.id) return false;
    // Tag the token's own first character: Yjs merges adjacent deleted items, so its struct may start in an earlier token.
    const id = Y.createID(t.id.client, t.id.clock);
    return (Y.getItem(this.net.sdoc.store, id) as Y.Item).deleted && this.tagsOf(id).split("|").includes("hardBreak:split");
  }

  /**
   * The tokens `t` was really next to, including ones deleted since: shown directly beside it by some editor at some
   * moment, or with an item in the gap between `t` and its live neighbours in the relay's final Yjs list (deleted text and
   * format markers only; format spans are per container, so the walk stays inside `t`'s container).
   */
  private gapNeighbors(t: Tok): Set<string> {
    const out = new Set<string>([...this.toks.keys()].filter((u) => this.adjacent.has(`${t.name}|${u}`)));
    if (!t.id) return out;
    const store = this.net.sdoc.store;
    const at = (clock: number) => Y.getItem(store, Y.createID(t.id!.client, clock)) as Y.Item;
    const owners = (item: Y.Item) => {
      for (const u of this.toks.values())
        if (u !== t && u.id && u.id.client === item.id.client && u.id.clock < item.id.clock + item.length && item.id.clock < u.id.clock + u.text.length) out.add(u.name);
    };
    const first = at(t.id.clock);
    const last = at(t.id.clock + t.text.length - 1);
    // Text before or after t in its own item is live (t is intact), so that side's gap is empty.
    if (first.id.clock === t.id.clock) for (let it = first.left; it && (it.deleted || !it.countable); it = it.left) owners(it);
    if (last.id.clock + last.length === t.id.clock + t.text.length) for (let it = last.right; it && (it.deleted || !it.countable); it = it.right) owners(it);
    return out;
  }

  /**
   * From `t`'s items, in its own container's Yjs list (deleted items included), the first item of `g`'s token is reached
   * in one direction passing only deleted items, format markers and live text of tokens `g`'s editor had not shown.
   */
  reachesInY(t: Tok, g: FormatOp): boolean {
    const u = this.toks.get(g.tok);
    if (!t.id || !u?.id) return false;
    const store = this.net.sdoc.store;
    const target = Y.getItem(store, Y.createID(u.id.client, u.id.clock)) as Y.Item;
    const owners = (it: Y.Item) =>
      [...this.toks.values()].filter((w) => w.id && w.id.client === it.id.client && w.id.clock < it.id.clock + it.length && it.id.clock < w.id.clock + w.text.length);
    const walk = (from: Y.Item | null, step: (it: Y.Item) => Y.Item | null) => {
      for (let it = from; it; it = step(it)) {
        if (it === target) return true;
        if (it.deleted || !it.countable) continue;
        const own = owners(it);
        if (own.length === 0 || own.some((w) => w === t || g.visible.has(w.name))) return false;
      }
      return false;
    };
    const first = Y.getItem(store, Y.createID(t.id.client, t.id.clock)) as Y.Item;
    const last = Y.getItem(store, Y.createID(t.id.client, t.id.clock + t.text.length - 1)) as Y.Item;
    return walk(first.left, (it) => it.left) || walk(last.right, (it) => it.right);
  }

  /** Judge the converged run. `details` collects one line per finding. */
  judge(details: string[] = []): Verdict {
    const v = { ...ZERO, diverged: this.converged() ? 0 : 1, viewY: this.viewY };
    if (this.viewY) details.push(`viewY ${this.viewY}`);
    const { para, occ } = this.view(this.net.peers[0]);
    const count = (name: string) => occ.filter((o) => o.name === name).length;
    const oos = new Set([...this.toks.values()].filter((t) => this.splitMoved(t)).map((t) => t.name));
    for (const t of this.toks.values()) {
      const c = count(t.name);
      const alive = this.aliveChars(t);
      if (c >= 2 && oos.has(t.name)) (v.oos++, details.push(`oos dup ${t.name}×${c}`));
      else if (c >= 2) (v.dup++, details.push(`dup ${t.name}×${c}`));
      if (c === 1 && this.intents.has(t.name)) (v.resurrected++, details.push(`resurrected ${t.name}`));
      if (c === 1 && alive < t.text.length) {
        v.moved++;
        if (!oos.has(t.name)) (v.movedInScope++, details.push(`moved ${t.name}`));
      }
      if (c === 0 && alive === t.text.length) (v.split++, v.order++, details.push(`split ${t.name}`));
      else if (c === 0 && !this.intents.has(t.name)) {
        const cause = this.cause(t);
        v.loss++;
        if (cause.startsWith("firstText")) v.lossFirstText++;
        else v.lossOther++;
        details.push(`loss ${t.name} (${cause})`);
      }
    }
    // Order: every pair any editor ever showed keeps its order.
    const pos = new Map(occ.filter((o) => count(o.name) === 1).map((o, i) => [o.name, i]));
    const bad = new Set<string>();
    for (const seq of this.obs)
      for (let i = 0; i < seq.length; i++)
        for (let j = i + 1; j < seq.length; j++) {
          const [a, b] = [pos.get(seq[i]), pos.get(seq[j])];
          if (a !== undefined && b !== undefined && a > b) bad.add(`${seq[i]}<${seq[j]}`);
        }
    const oosPairs = [...bad].filter((pair) => pair.split("<").some((n) => oos.has(n)));
    v.order += bad.size - oosPairs.length;
    v.oos += oosPairs.length;
    if (bad.size > oosPairs.length) details.push(`order ${[...bad].filter((x) => !oosPairs.includes(x)).slice(0, 4).join(",")}`);
    if (oosPairs.length) details.push(`oos order ${oosPairs.slice(0, 4).join(",")}`);
    // Marks.
    for (const o of occ) {
      const t = this.toks.get(o.name)!;
      if (count(o.name) !== 1) continue;
      const sets = Array.from({ length: o.to - o.from }, (_, k) => marksAt(para, o.from + k).join(","));
      if (sets.some((x) => x !== sets[0])) {
        if (oos.has(t.name)) v.oos++;
        else v.mark++;
        details.push(`${oos.has(t.name) ? "oos " : ""}mark ${t.name} non-uniform`);
        continue;
      }
      const intact = this.aliveChars(t) === t.text.length;
      const final = new Set(sets[0].split(",").filter(Boolean));
      for (const m of MARKS) {
        const fv = final.has(m);
        const F = this.formats.filter((f) => f.tok === t.name && f.mark === m);
        const latest = F.filter((f) => !F.some((g) => g !== f && g.seen.has(f.i)));
        const ok = F.length ? latest.map((f) => f.on) : [t.marks.includes(m)];
        if (ok.includes(fv)) continue;
        // A Yjs format-marker race (see the header): a concurrent write to the formatting of this token or a neighbour.
        const k = occ.indexOf(o);
        const near = [occ[k - 1], occ[k + 1]].filter((q) => q && (q.to === o.from || q.from === o.to)).map((q) => q.name);
        const concurrentTok = (u: Tok) => u.visible !== null && t.visible !== null && !u.visible.has(t.name) && !t.visible.has(u.name);
        const unseen = (g: FormatOp, f: FormatOp) => !g.seen.has(f.i) && !f.seen.has(g.i);
        // Only tokens the format op had not seen lie between the token and the op's token in the token's own container,
        // measured on the relay's Yjs list where Yjs placed the op's markers: next to the op's token's ORIGINAL items
        // (a mid-text break may since have moved its text elsewhere).
        const reaches = (g: FormatOp) => this.reachesInY(t, g);
        // Each clause is about THIS mark and gives the value it found: a race can only leave a value someone wrote.
        const gap = this.gapNeighbors(t);
        const carriedValue = (u: string, val: boolean) => this.toks.get(u)!.marks.includes(m) === val || this.formats.some((f) => f.tok === u && f.mark === m && f.on === val);
        const carried = (u: string) => carriedValue(u, fv);
        const race =
          intact &&
          (this.formats.some(
            (g) =>
              g.mark === m &&
              // On the token itself it wrote the value found; on a neighbour it writes both (one inside, the other at
              // its edge, next to the token).
              ((g.tok === t.name && g.on === fv) || (g.tok !== t.name && (near.includes(g.tok) || gap.has(g.tok) || reaches(g)))) &&
              ((!t.seenFormats.has(g.i) && !g.visible.has(t.name)) || latest.some((f) => f !== g && unseen(g, f))),
          ) ||
            // A token typed concurrently with that value next to it (live next to it now, next to it in some view, or
            // typed next to the same token: concurrent inserts at one spot share the format span they land in).
            [...this.toks.values()].some(
              (u) =>
                (near.includes(u.name) || gap.has(u.name) || (u.neighbors ?? []).some((x) => (t.neighbors ?? []).includes(x))) &&
                concurrentTok(u) &&
                u.marks.includes(m) === fv,
            ) ||
            // ... or concurrently with its latest format op of this mark (the op had not seen it, it had not seen the op):
            // its insert carries its own value, and restores at its edge the value its editor still showed on the token.
            latest.some(
              (f) =>
                f.on !== fv &&
                [...this.toks.values()].some(
                  (u) => (near.includes(u.name) || gap.has(u.name)) && !f.visible.has(u.name) && !u.seenFormats.has(f.i) && (u.marks.includes(m) === fv || (u.visible?.has(t.name) ?? false)),
                ),
            ) ||
            // A neighbour whose format span (carrying that value) it was typed into, deleted concurrently: Yjs drops the
            // span's markers.
            (t.neighbors ?? []).some((nm) => carried(nm) && this.deletes.some((d) => d.intent.has(nm) && !d.visible.has(t.name))) ||
            // The mirror: a neighbour in the gap beside it whose span carried the token's own value, deleted by an op
            // that had not seen it. A writer that saw both merges the two equal spans (Yjs deletes the markers between
            // them as redundant) while the deleter drops the neighbour's markers, so the merged span loses an end.
            [...gap].some((nm) => count(nm) === 0 && carriedValue(nm, !fv) && this.deletes.some((d) => d.intent.has(nm) && !d.visible.has(t.name))) ||
            // Its latest format op of this mark against a concurrent delete of a neighbour: the deleter, not having seen
            // the op, still showed the value found on both sides of the neighbour and merged the spans across it (Yjs
            // deletes the markers between as redundant) while the format op deleted the marker that restarted it.
            latest.some((f) => f.on !== fv && this.deletes.some((d) => !d.seen.has(f.i) && d.visible.has(t.name) && [...d.intent].some((nm) => gap.has(nm)))));
        if (race) v.markRace++;
        else if (oos.has(t.name) || (t.neighbors ?? []).some((nm) => oos.has(nm))) (v.oos++, details.push(`oos mark ${t.name}.${m}=${fv}`));
        else (v.mark++, details.push(`mark ${t.name}.${m}=${fv}`));
      }
    }
    return v;
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Paragraph fuzz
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

type Kind = "new" | "legacy" | "seeded";
// FUZZ_N=<n> runs n seeds (exploration: FUZZ_TOTALS holds for the default 100); FUZZ_DEBUG=<seed> prints that seed's log.
const FUZZ_SEEDS = Array.from({ length: Number(process.env.FUZZ_N ?? 100) }, (_, i) => i + 1);
const FUZZ_OPS = 60;
/** What must be 0 in every seed: no loss, duplicate, order or mark finding, no text moved by reconciliation. */
const IN_SCOPE = ["loss", "dup", "order", "mark", "movedInScope", "diverged", "viewY"] as const;
/**
 * The 100-seed totals with the #1017 patch (the in-scope fields are 0 by the per-seed check; the rest are info:
 * format-marker races, copies made by mid-text inline insertions, and their effects). Re-record on a deliberate change.
 * Unpatched y-tiptap 3.3.1, same seeds and oracle: see the PR (#1017).
 */
const FUZZ_TOTALS: Verdict = { loss: 0, lossFirstText: 0, lossOther: 0, dup: 0, order: 0, split: 0, mark: 0, markRace: 38, moved: 107, resurrected: 30, movedInScope: 0, oos: 52, diverged: 0, viewY: 0 };

interface FuzzRun {
  v: Verdict;
  kind: Kind;
  n: number;
  details: string[];
  containers: number;
  lone: boolean;
}
/**
 * `replace`: also select whole tokens and type over them, so one diff meets both surrogate guards. `marks: false` types
 * plain tokens and never formats: the mark oracle's race clauses are calibrated on the default op mix.
 */
async function fuzz(seed: number, tok: TokText = tokText, { replace = false, marks = true } = {}): Promise<FuzzRun> {
  const r = rng(seed * 7919 + 17);
  const kind = (["new", "legacy", "seeded"] as const)[seed % 3];
  const n = 2 + (seed % 2);
  const stored =
    kind === "new"
      ? seed1017(doc(BASE))
      : kind === "legacy"
        ? seed1017(doc(BASE, para()))
        : seed1017(doc(BASE, para()), { client: 101, edit: (f) => yEl(f, 1).insert(0, [new Y.XmlText()]) });
  const { net, P } = await world(stored, Array.from({ length: n }, (_, i) => i + 1));
  if (kind === "new") {
    enter(P[0], top(0));
    net.sync();
  }
  const rec = new Rec(net, P1, tok);
  const pick = <T,>(xs: T[]): T => xs[Math.floor(r() * xs.length)];
  for (let k = 0; k < FUZZ_OPS; k++) {
    const p = pick(P);
    const { s, occ } = rec.view(p);
    const bounds = rec.boundaries(s, occ);
    const x = r();
    if (x < 0.4) {
      const at = pick(bounds);
      const typed = MARKS.filter(() => r() < 0.3);
      rec.type(p, at, marks ? typed : []);
    }
    else if (x < 0.5) {
      const at = pick(bounds);
      // Strictly inside a text container (in this editor's Yjs document): its tail must move (out of #1017 scope).
      let pos = 0;
      let inside = false;
      for (const c of yEl(p.doc.getXmlFragment("default"), 1).toArray()) {
        const len = c instanceof Y.XmlText ? c.length : 1;
        if (c instanceof Y.XmlText && pos < at && at < pos + len) inside = true;
        pos += len;
      }
      rec.log.push(`${p.name} break@${at}${inside ? " (split)" : ""} in ${rec.show(p)}`);
      breakAt(p, P1, at, inside ? "hardBreak:split" : "hardBreak");
    }
    else if (x < 0.58) {
      // UTF-16 offsets (as ProseMirror counts), never code-point indexes.
      const breaks = Array.from({ length: s.length }, (_, i) => i).filter((i) => s[i] === "\n");
      if (breaks.length) {
        const b = pick(breaks);
        rec.log.push(`${p.name} removeBreak@${b} in ${rec.show(p)}`);
        del(p, P1, b, b + 1, "removeBreak");
      }
    } else if (x < 0.68) {
      const [a, b] = [pick(bounds), pick(bounds)];
      if (a !== b) rec.deleteRange(p, Math.min(a, b), Math.max(a, b));
    } else if (x < 0.73) rec.empty(p);
    else if (x < 0.88) {
      const once = occ.filter((o) => occ.filter((q) => q.name === o.name).length === 1);
      if (marks && once.length) rec.toggle(p, pick(once).name, pick(MARKS));
    } else if (replace) {
      // The default op mix leaves this slot idle, so FUZZ_TOTALS' sequence is unchanged.
      const once = occ.filter((o) => occ.filter((q) => q.name === o.name).length === 1);
      if (once.length) rec.replace(p, pick(once).name);
    }
    for (const q of P) {
      const [u, w, b] = [r(), r(), r()];
      if (u < 0.5 && q.up.length) (net.send(q), rec.log.push(`  send ${q.name}`));
      if (w < 0.5 && q.down.length) {
        net.recv(q, b < 0.25 ? { batch: true } : b < 0.6 ? { max: 1 } : {});
        rec.log.push(`  recv ${q.name} → ${rec.show(q)}`);
      }
    }
  }
  net.sync();
  const details: string[] = [];
  const v = rec.judge(details);
  if (process.env.FUZZ_DEBUG === String(seed)) console.log([...rec.log, `final ${rec.show(P[0])}`, ...details].join("\n"));
  const lone = [net.sdoc, ...net.peers.map((p) => p.doc)].some((d) => /\ufffd/.test(plain(yJSON(d))) || LONE_SURROGATE.test(plain(yJSON(d))));
  return { v, kind, n, details, containers: textContainers(net, 1), lone };
}
const seed1017 = seed;

/**
 * Each run once per file, shared by its per-seed test and the aggregate test, so an aggregate filtered alone (`-t totals`)
 * computes its own inputs. A run's editors are destroyed when it ends: the aggregate may run every seed in one test.
 */
function memo<K, T>(make: (key: K) => Promise<T>): (key: K) => Promise<T> {
  const runs = new Map<K, Promise<T>>();
  return (key) => {
    let run = runs.get(key);
    if (!run) {
      run = make(key).finally(() => {
        while (nets.length) nets.pop()!.destroy();
      });
      runs.set(key, run);
    }
    return run;
  };
}
const fuzzRun = memo((s: number) => fuzz(s));

describe("#1017 paragraph fuzz (seeded; 2–3 editors; held/batched delivery; new, legacy and seeded paragraphs)", () => {
  for (const s of FUZZ_SEEDS) {
    it(`seed ${s}`, async () => {
      const { v } = await fuzzRun(s);
      expect(Object.fromEntries(IN_SCOPE.map((k) => [k, v[k]]))).toEqual(Object.fromEntries(IN_SCOPE.map((k) => [k, 0])));
    }, 30_000);
  }
  it("totals match FUZZ_TOTALS", async () => {
    const lines: string[] = [];
    const containers: number[] = [];
    let total = ZERO;
    for (const s of FUZZ_SEEDS) {
      const { v, kind, n, details, containers: c } = await fuzzRun(s);
      total = addV(total, v);
      containers.push(c);
      lines.push(`seed ${s} (${kind}, ${n} editors): ${JSON.stringify(v)}${details.length ? ` — ${details.slice(0, 6).join("; ")}` : ""}`);
    }
    const causes: Record<string, number> = {};
    for (const l of lines) for (const m of l.matchAll(/loss \S+ \(([^)]*)\)/g)) causes[m[1]] = (causes[m[1]] ?? 0) + 1;
    console.log(
      `[#1017 fuzz] seeds ${FUZZ_SEEDS[0]}–${FUZZ_SEEDS[FUZZ_SEEDS.length - 1]} × ${FUZZ_OPS} ops: ${JSON.stringify(total)}; losses by cause ${JSON.stringify(causes)}; live text containers at the end: max ${Math.max(...containers)}, mean ${(containers.reduce((a, b) => a + b, 0) / containers.length).toFixed(1)}\n  ${lines.join("\n  ")}`,
    );
    expect(total).toEqual(FUZZ_TOTALS);
  }, 600_000);
});

// The same fuzz with astral tokens (FUZZ_ASTRAL_N seeds, default 40): every diff boundary falls next to a surrogate pair
// that shares its high half with its neighbours. In-scope findings 0 per seed, and no lone surrogate anywhere.
const FUZZ_ASTRAL_SEEDS = Array.from({ length: Number(process.env.FUZZ_ASTRAL_N ?? 40) }, (_, i) => i + 1);
describe("#1017 paragraph fuzz, astral tokens (surrogate pairs at every token edge)", () => {
  it("the alphabet is astral", () => {
    const t = tokTextAstral(1, "A1");
    const u = tokTextAstral(2, "A2");
    expect([t.length, t.codePointAt(0)! > 0xffff, t.codePointAt(t.length - 2)! > 0xffff, u.charCodeAt(0), u.charCodeAt(u.length - 1)]).toEqual([
      6,
      true,
      true,
      t.charCodeAt(0),
      t.charCodeAt(t.length - 1),
    ]);
    expect(tokTextAstral(900, "A900").codePointAt(6)).toBe(0x20000 + 0x400 * 900);
  });
  for (const s of FUZZ_ASTRAL_SEEDS) {
    it(`seed ${s}`, async () => {
      const { v, details, lone } = await fuzz(s, tokTextAstral);
      expect({ lone, details: lone ? details : [] }).toEqual({ lone: false, details: [] });
      expect(Object.fromEntries(IN_SCOPE.map((k) => [k, v[k]]))).toEqual(Object.fromEntries(IN_SCOPE.map((k) => [k, 0])));
    }, 30_000);
  }
});

// The astral fuzz with whole-token replaces (one transaction): the replaced and the new token share their first
// character's high surrogate and their last character's low one, so the diff's prefix and suffix both stop inside a pair
// and need their guards (U3, U11–U13 pin single cases). Plain tokens only (`marks: false`, see `fuzz`).
describe("#1017 paragraph fuzz, astral tokens with whole-token replaces", () => {
  for (const s of FUZZ_ASTRAL_SEEDS) {
    it(`seed ${s}`, async () => {
      const { v, details, lone } = await fuzz(s, tokTextAstral, { replace: true, marks: false });
      expect({ lone, details: lone ? details : [] }).toEqual({ lone: false, details: [] });
      expect(Object.fromEntries(IN_SCOPE.map((k) => [k, v[k]]))).toEqual(Object.fromEntries(IN_SCOPE.map((k) => [k, 0])));
    }, 30_000);
  }
});

// ---------------------------------------------------------------------------------------------------------------
// Anti-vacuity: the oracle's detectors fire; the trace and the tracked out-of-scope shapes, measured
// ---------------------------------------------------------------------------------------------------------------

/**
 * The trace and the tracked out-of-scope shapes (mid-text inline insertion while a peer types in the tail or at the
 * split; the mapped-anchor path with ≥2 shifted inline nodes), measured on unpatched y-tiptap 3.3.1 and with the
 * #1017 patch. The patch must clean the trace and leave every out-of-scope metric ≤ the unpatched one.
 */
const SHAPE_UNPATCHED: Record<string, Verdict> = {
  "trace-per-frame": { loss: 0, lossFirstText: 0, lossOther: 0, dup: 1, order: 0, split: 0, mark: 0, markRace: 0, moved: 1, resurrected: 0, movedInScope: 1, oos: 0, diverged: 0, viewY: 0 },
  "trace-batched": { loss: 1, lossFirstText: 1, lossOther: 0, dup: 0, order: 0, split: 0, mark: 0, markRace: 0, moved: 1, resurrected: 0, movedInScope: 1, oos: 0, diverged: 0, viewY: 0 },
  "oos-midtext-tail": { loss: 0, lossFirstText: 0, lossOther: 0, dup: 0, order: 1, split: 0, mark: 0, markRace: 0, moved: 1, resurrected: 0, movedInScope: 1, oos: 0, diverged: 0, viewY: 0 },
  "oos-midtext-at-split": { loss: 0, lossFirstText: 0, lossOther: 0, dup: 0, order: 0, split: 0, mark: 0, markRace: 0, moved: 1, resurrected: 0, movedInScope: 1, oos: 0, diverged: 0, viewY: 0 },
  "oos-anchor-mid": { loss: 0, lossFirstText: 0, lossOther: 0, dup: 0, order: 1, split: 0, mark: 0, markRace: 0, moved: 1, resurrected: 0, movedInScope: 1, oos: 0, diverged: 0, viewY: 0 },
  "oos-anchor-prepend": { loss: 0, lossFirstText: 0, lossOther: 0, dup: 0, order: 0, split: 0, mark: 0, markRace: 0, moved: 2, resurrected: 0, movedInScope: 2, oos: 0, diverged: 0, viewY: 0 },
};
const SHAPE_PATCHED: Record<string, Verdict> = {
  "trace-per-frame": { loss: 0, lossFirstText: 0, lossOther: 0, dup: 0, order: 0, split: 0, mark: 0, markRace: 0, moved: 0, resurrected: 0, movedInScope: 0, oos: 0, diverged: 0, viewY: 0 },
  "trace-batched": { loss: 0, lossFirstText: 0, lossOther: 0, dup: 0, order: 0, split: 0, mark: 0, markRace: 0, moved: 0, resurrected: 0, movedInScope: 0, oos: 0, diverged: 0, viewY: 0 },
  "oos-midtext-tail": { loss: 0, lossFirstText: 0, lossOther: 0, dup: 0, order: 1, split: 0, mark: 0, markRace: 0, moved: 1, resurrected: 0, movedInScope: 1, oos: 0, diverged: 0, viewY: 0 },
  "oos-midtext-at-split": { loss: 0, lossFirstText: 0, lossOther: 0, dup: 0, order: 0, split: 0, mark: 0, markRace: 0, moved: 1, resurrected: 0, movedInScope: 1, oos: 0, diverged: 0, viewY: 0 },
  "oos-anchor-mid": { loss: 0, lossFirstText: 0, lossOther: 0, dup: 0, order: 1, split: 0, mark: 0, markRace: 0, moved: 1, resurrected: 0, movedInScope: 1, oos: 0, diverged: 0, viewY: 0 },
  "oos-anchor-prepend": { loss: 0, lossFirstText: 0, lossOther: 0, dup: 0, order: 0, split: 0, mark: 0, markRace: 0, moved: 0, resurrected: 0, movedInScope: 0, oos: 0, diverged: 0, viewY: 0 },
};

describe("#1017 anti-vacuity", () => {
  /** "s1" | "s2" in two sibling containers, the second by client 101. */
  async function siblingsWorld() {
    const stored = seed(doc(BASE, para(tokText(901, "s1"))), {
      client: 101,
      edit: (f) => yEl(f, 1).insert(1, [new Y.XmlText(tokText(902, "s2"))]),
    });
    const { net, P } = await world(stored);
    const rec = new Rec(net, P1);
    rec.seedTok("s1", 901);
    rec.seedTok("s2", 902, 101);
    rec.observe(P[0]);
    return { net, P, rec };
  }
  const yText = (p: Peer, i: number) => yEl(p.doc.getXmlFragment("default"), 1).get(i) as Y.XmlText;
  /** A raw Yjs write on a peer (a stand-in for a reconciler bug), tagged like an op. */
  const raw = (p: Peer, fn: () => void) => act(p, "synthetic", () => p.doc.transact(fn));

  it("the detectors fire on synthetic defects (independent of y-tiptap)", async () => {
    // Loss: B types into the right container; A, not having seen it, deletes that container.
    {
      const { net, P: [A, B], rec } = await siblingsWorld();
      const t = tokText(1, "b1");
      raw(B, () => yText(B, 1).insert(yText(B, 1).length, t));
      rec.toks.set("b1", { name: "b1", text: t, id: findToken(B.doc, 2, 0, t), marks: [], seenFormats: new Set(), visible: new Set(["s2"]) });
      raw(A, () => yEl(A.doc.getXmlFragment("default"), 1).delete(1, 1));
      net.sync();
      const v = rec.judge();
      expect([v.loss, v.lossFirstText, v.dup, v.order, v.mark, v.diverged]).toEqual([2, 2, 0, 0, 0, 0]); // s2 and b1
    }
    // Duplication: A copies s1's text.
    {
      const { net, P: [A], rec } = await siblingsWorld();
      raw(A, () => yText(A, 1).insert(0, tokText(901, "s1")));
      net.sync();
      const v = rec.judge();
      expect([v.loss, v.dup, v.mark]).toEqual([0, 1, 0]);
    }
    // Order: A moves s1 after s2 (delete + copy).
    {
      const { net, P: [A], rec } = await siblingsWorld();
      raw(A, () => {
        yText(A, 0).delete(0, yText(A, 0).length);
        yText(A, 1).insert(yText(A, 1).length, tokText(901, "s1"));
      });
      net.sync();
      const v = rec.judge();
      expect([v.loss, v.dup, v.order, v.moved]).toEqual([0, 0, 1, 1]);
    }
    // View ≠ Y: A's editor changes inside the binding's own mutex, so the binding writes nothing to Yjs.
    {
      const { P: [A], rec } = await siblingsWorld();
      act(A, "synthetic", () => {
        const s = A.ed.state;
        ySyncPluginKey.getState(s).binding.mux(() => A.ed.view.dispatch(s.tr.insertText("Z", P1(s.doc) + 1)));
      });
      expect(rec.judge().viewY).toBe(1);
    }
    // Mark: A bolds s2 with no format op.
    {
      const { net, P: [A], rec } = await siblingsWorld();
      raw(A, () => yText(A, 1).format(0, yText(A, 1).length, { bold: {} }));
      net.sync();
      const v = rec.judge();
      expect([v.loss, v.dup, v.order, v.mark]).toEqual([0, 0, 0, 1]);
    }
  });

  // Evidence for the oracle's race clause (1) on a neighbour, with Yjs alone (no y-tiptap, no editor): A formats a word
  // while B, concurrently, types plain text at its left edge. With A's lower client id A's start marker integrates first,
  // so B's text takes the format (fuzz seed 142 of 400 is this shape).
  it("Yjs alone: a concurrent insert at a formatted word's edge takes the format from the lower client id's marker", () => {
    const run = (aId: number, bId: number) => {
      const base = new Y.Doc();
      base.clientID = 100;
      base.getText("t").insert(0, "pre" + "word");
      const [a, b] = [aId, bId].map((id) => {
        const d = new Y.Doc();
        d.clientID = id;
        Y.applyUpdate(d, Y.encodeStateAsUpdate(base));
        return d;
      });
      a.getText("t").format(3, 4, { bold: true });
      b.getText("t").insert(3, "new");
      Y.applyUpdate(a, Y.encodeStateAsUpdate(b));
      Y.applyUpdate(b, Y.encodeStateAsUpdate(a));
      expect(b.getText("t").toDelta()).toEqual(a.getText("t").toDelta());
      return a.getText("t").toDelta();
    };
    expect(run(1, 2)).toEqual([{ insert: "pre" }, { insert: "newword", attributes: { bold: true } }]);
    expect(run(2, 1)).toEqual([{ insert: "prenew" }, { insert: "word", attributes: { bold: true } }]);
  });

  /** The #1017 trace with tokens (A: a1, x; B: b1, c), every frame on its own or A's batched to B. */
  async function traceShape(batch: boolean) {
    const { net, P: [A, B] } = await world(seed(doc(BASE, para())));
    const rec = new Rec(net, P1);
    rec.type(A, 0);
    rec.type(B, 0);
    net.send(B);
    net.recv(A);
    rec.typeEnd(B);
    rec.typeEnd(A);
    if (batch) {
      net.send(A);
      net.recv(B, { batch: true });
    }
    net.sync();
    return rec;
  }

  /** Mid-text inline insertion: A breaks "s1|s2" while B types after s2 (the tail) or exactly at the split point. */
  async function midSplit(at: "tail" | "split") {
    const { net, P: [A, B] } = await world(seed(doc(BASE, para(tokText(901, "s1") + tokText(902, "s2")))));
    const rec = new Rec(net, P1);
    rec.seedTok("s1", 901);
    rec.seedTok("s2", 902);
    rec.observe(A);
    const cut = tokText(901, "s1").length;
    breakAt(A, P1, cut);
    if (at === "tail") rec.typeEnd(B);
    else rec.type(B, cut);
    net.sync();
    return rec;
  }

  /** The mapped-anchor path: [s1 s2, ⏎, s3, ⏎, s4]; A inserts a break (mid-text, or prepended) while B types. */
  async function anchors(how: "mid" | "prepend") {
    const T = (n: number) => tokText(900 + n, `s${n}`);
    const { net, P: [A, B] } = await world(seed(doc(BASE, para(T(1) + T(2), BR, T(3), BR, T(4)))));
    const rec = new Rec(net, P1);
    for (const n of [1, 2, 3, 4]) rec.seedTok(`s${n}`, 900 + n);
    rec.observe(A);
    breakAt(A, P1, how === "mid" ? T(1).length : 0);
    rec.type(B, how === "mid" ? (T(1) + T(2)).length : (T(1) + T(2)).length + 1 + T(3).length); // after s2 / after s3
    net.sync();
    return rec;
  }

  const SHAPES: Record<string, () => Promise<Rec>> = {
    "trace-per-frame": () => traceShape(false),
    "trace-batched": () => traceShape(true),
    "oos-midtext-tail": () => midSplit("tail"),
    "oos-midtext-at-split": () => midSplit("split"),
    "oos-anchor-mid": () => anchors("mid"),
    "oos-anchor-prepend": () => anchors("prepend"),
  };
  const measure = memo(async (name: string) => {
    const details: string[] = [];
    const v = (await SHAPES[name]()).judge(details);
    REPORT.push(`${name}: ${JSON.stringify(v)}${details.length ? ` — ${details.join("; ")}` : ""}`);
    return v;
  });
  for (const name of Object.keys(SHAPES)) {
    it(`${name}: measured`, async () => {
      expect((await measure(name)).diverged).toBe(0);
    });
  }
  it("the measured shapes match SHAPE_PATCHED, and no out-of-scope metric is worse than unpatched", async () => {
    const measured: Record<string, Verdict> = {};
    for (const name of Object.keys(SHAPES)) measured[name] = await measure(name);
    expect(measured).toEqual(SHAPE_PATCHED);
    for (const [name, v] of Object.entries(measured))
      for (const k of Object.keys(v) as (keyof Verdict)[]) expect({ name, k, v: v[k] <= SHAPE_UNPATCHED[name][k] }).toEqual({ name, k, v: true });
  });
  // Flips with the known-failing set: while it lists rows (unpatched), the oracle must see the trace's defects; once the
  // patch empties it, the same trace must be clean.
  it("the oracle sees the #1017 trace: a duplicate per frame, a first-text loss batched (none once patched)", async () => {
    const unpatched = BASELINE_KNOWN_FAILING.size > 0;
    const [perFrame, batched] = [await measure("trace-per-frame"), await measure("trace-batched")];
    if (unpatched) {
      expect(perFrame.dup).toBeGreaterThanOrEqual(1);
      expect(batched.lossFirstText).toBeGreaterThanOrEqual(1);
    } else {
      expect([perFrame.loss, perFrame.dup, batched.loss, batched.dup]).toEqual([0, 0, 0, 0]);
    }
  });
});
