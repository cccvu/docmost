// cccvu/wiki-v2#1087: which blocks a selection marks, and that the cached decoration set never goes stale. React node
// views are stubs under jsdom, so the DOM checks use a loaded image (a plain-DOM resizable node view); the per-type
// styling is covered in a real browser.
import { afterEach, describe, expect, it, vi } from "vitest";
import { Editor, getSchema } from "@tiptap/core";
import { StarterKit } from "@tiptap/starter-kit";
import {
  Table,
  TableCell,
  TableHeader,
  TableRow,
} from "@tiptap/extension-table";
import { Node as PMNode, type Schema } from "@tiptap/pm/model";
import {
  AllSelection,
  EditorState,
  NodeSelection,
  TextSelection,
  type Selection,
  type Transaction,
} from "@tiptap/pm/state";
import { CellSelection } from "@tiptap/pm/tables";
import { history, undo } from "@tiptap/pm/history";
import {
  Attachment,
  Drawio,
  Embed,
  Excalidraw,
  MathBlock,
  TiptapImage,
  TiptapAudio,
  TiptapPdf,
  TiptapVideo,
} from "@docmost/editor-ext";
import {
  CccRangeSelectedBlocks,
  RANGE_SELECTABLE_TYPES,
  RANGE_SELECTED_CLASS,
  coveredBlocks,
  rangeSelectedBlocksKey,
  rangeSelectedBlocksPlugin,
} from "./range-selected-blocks";

const MEDIA = [
  TiptapImage,
  TiptapVideo,
  Embed,
  TiptapPdf,
  Attachment,
  Excalidraw,
  Drawio,
  TiptapAudio,
];
const schema: Schema = getSchema([
  StarterKit,
  Table,
  TableRow,
  TableCell,
  TableHeader,
  MathBlock,
  ...MEDIA,
]);

const p = (text = "") =>
  schema.nodes.paragraph.create(null, text ? schema.text(text) : null);
const block = (type: string, attrs: Record<string, unknown> = {}) =>
  schema.nodes[type].create(attrs);
const docOf = (...nodes: PMNode[]) => schema.nodes.doc.create(null, nodes);

/** Positions of every node of `type` in `doc`. */
function positions(doc: PMNode, type: string): number[] {
  const found: number[] = [];
  doc.descendants((node, pos) => {
    if (node.type.name === type) found.push(pos);
  });
  return found;
}

function stateOf(doc: PMNode, withHistory = false) {
  return EditorState.create({
    doc,
    plugins: [rangeSelectedBlocksPlugin(), ...(withHistory ? [history()] : [])],
  });
}

const pluginState = (state: EditorState) =>
  rangeSelectedBlocksKey.getState(state)!;

/** The decorations as `pos:type:size`, checked against the node actually at each position. */
function marked(state: EditorState): string[] {
  return pluginState(state)
    .set.find()
    .map((d) => {
      const node = state.doc.nodeAt(d.from)!;
      expect(d.to - d.from).toBe(node.nodeSize);
      expect(
        (d as unknown as { type: { attrs: { class: string } } }).type.attrs
          .class,
      ).toBe(RANGE_SELECTED_CLASS);
      return `${d.from}:${node.type.name}:${node.nodeSize}`;
    })
    .sort();
}

/** What a fresh build from scratch would mark. */
const expected = (state: EditorState) =>
  coveredBlocks(state.selection, state.doc)
    .map(({ pos, node }) => `${pos}:${node.type.name}:${node.nodeSize}`)
    .sort();

const apply = (state: EditorState, build: (tr: Transaction) => Transaction) =>
  state.apply(build(state.tr));

describe("RANGE_SELECTABLE_TYPES", () => {
  it("names exactly the eight media and embed nodes, as the extensions register them", () => {
    expect([...RANGE_SELECTABLE_TYPES].sort()).toEqual(
      MEDIA.map((e) => e.name).sort(),
    );
    expect([...RANGE_SELECTABLE_TYPES].sort()).toEqual([
      "attachment",
      "audio",
      "drawio",
      "embed",
      "excalidraw",
      "image",
      "pdf",
      "video",
    ]);
    for (const type of RANGE_SELECTABLE_TYPES)
      expect(schema.nodes[type].isAtom).toBe(true);
  });

  it("the extension is named for the seam pin", () => {
    expect(CccRangeSelectedBlocks.name).toBe("cccRangeSelectedBlocks");
  });
});

describe("coveredBlocks", () => {
  // p("before") is 8 wide, so the block sits at 8 and the doc is 8 + 1 + 7 = 16.
  const around = (type: string) => docOf(p("before"), block(type), p("after"));

  describe.each(RANGE_SELECTABLE_TYPES)("%s", (type) => {
    it("is covered by a text range across it", () => {
      const doc = around(type);
      const blocks = coveredBlocks(TextSelection.create(doc, 3, 11), doc);
      expect(blocks.map((b) => [b.pos, b.node.type.name])).toEqual([[8, type]]);
    });

    it("is covered by select-all", () => {
      const doc = around(type);
      const blocks = coveredBlocks(new AllSelection(doc), doc);
      expect(blocks.map((b) => [b.pos, b.node.type.name])).toEqual([[8, type]]);
    });

    it("is not covered by a range that stops at its edge", () => {
      const doc = around(type);
      expect(coveredBlocks(TextSelection.create(doc, 3, 7), doc)).toEqual([]);
      expect(coveredBlocks(TextSelection.create(doc, 10, 14), doc)).toEqual([]);
    });

    // wiki-v2 #1120: the `pos >= from` and `pos + nodeSize <= to` edges, where select-all meets the block exactly
    it("select-all covers it at the doc's start, at its end, and as the only block", () => {
      for (const doc of [
        docOf(block(type), p("after")),
        docOf(p("before"), block(type)),
        docOf(block(type)),
      ]) {
        const [pos] = positions(doc, type);
        expect(pos === 0 || pos + 1 === doc.content.size).toBe(true);
        const blocks = coveredBlocks(new AllSelection(doc), doc);
        expect(blocks.map((b) => [b.pos, b.node.type.name])).toEqual([[pos, type]]);
      }
    });

    it("is not covered by a collapsed selection or a node selection", () => {
      const doc = around(type);
      expect(coveredBlocks(TextSelection.create(doc, 3), doc)).toEqual([]);
      expect(coveredBlocks(NodeSelection.create(doc, 8), doc)).toEqual([]);
    });
  });

  it("a range covering only one of two blocks marks only that one", () => {
    const doc = docOf(p("a"), block("image"), p("b"), block("video"), p("c"));
    const [img] = positions(doc, "image");
    const [vid] = positions(doc, "video");
    const blocks = coveredBlocks(TextSelection.create(doc, 1, vid - 1), doc);
    expect(blocks.map((b) => b.pos)).toEqual([img]);
  });

  it("marks covered blocks nested in containers (list, quote, table cell)", () => {
    const cell = schema.nodes.tableCell.create(null, [block("pdf")]);
    const doc = docOf(
      p("a"),
      schema.nodes.blockquote.create(null, [block("embed")]),
      schema.nodes.table.create(null, [
        schema.nodes.tableRow.create(null, [cell]),
      ]),
      p("b"),
    );
    const blocks = coveredBlocks(new AllSelection(doc), doc);
    expect(blocks.map((b) => b.node.type.name)).toEqual(["embed", "pdf"]);
  });

  it("a cell selection marks nothing, even over a block it spans", () => {
    const cell = schema.nodes.tableCell.create(null, [block("image")]);
    const doc = docOf(
      schema.nodes.table.create(null, [
        schema.nodes.tableRow.create(null, [cell]),
      ]),
      p("b"),
    );
    const selection = CellSelection.create(doc, 2);
    expect(selection.empty).toBe(false);
    expect(coveredBlocks(selection, doc)).toEqual([]);
  });

  it("other block atoms are never marked", () => {
    const doc = docOf(
      p("a"),
      schema.nodes.horizontalRule.create(),
      schema.nodes.mathBlock.create(),
      p("b"),
    );
    expect(coveredBlocks(new AllSelection(doc), doc)).toEqual([]);
  });

  it("an empty selection never walks the document", () => {
    const doc = docOf(p("a"), block("image"), p("b"));
    const walk = vi.spyOn(doc, "nodesBetween");
    expect(coveredBlocks(TextSelection.create(doc, 1), doc)).toEqual([]);
    expect(walk).not.toHaveBeenCalled();
    coveredBlocks(new AllSelection(doc), doc);
    expect(walk).toHaveBeenCalled(); // anti-vacuity
  });

  it("does not descend into textblocks", () => {
    const doc = docOf(p("some text"), block("image"), p("more text"));
    const visited: string[] = [];
    const real = doc.nodesBetween.bind(doc);
    vi.spyOn(doc, "nodesBetween").mockImplementation((from, to, f) =>
      real(from, to, (node, pos, parent, index) => {
        visited.push(node.type.name);
        return f(node, pos, parent, index);
      }),
    );
    coveredBlocks(new AllSelection(doc), doc);
    expect(visited).toEqual(["paragraph", "image", "paragraph"]);
  });
});

describe("decoration cache", () => {
  const sample = () =>
    docOf(
      p("a"),
      block("image", { src: "/a.png" }),
      p("b"),
      block("attachment"),
      p("c"),
    );

  it("a meta-only transaction keeps the previous state object", () => {
    let state = stateOf(sample());
    state = apply(state, (tr) => tr.setSelection(new AllSelection(tr.doc)));
    const before = pluginState(state);
    state = apply(state, (tr) => tr.setMeta("anything", true));
    expect(pluginState(state)).toBe(before);
  });

  it("a selection change that covers the same blocks reuses the set; a different cover rebuilds it", () => {
    let state = stateOf(sample());
    const [img] = positions(state.doc, "image");
    const [att] = positions(state.doc, "attachment");
    state = apply(state, (tr) =>
      tr.setSelection(TextSelection.create(tr.doc, 1, img + 2)),
    );
    const first = pluginState(state);
    expect(marked(state)).toEqual([`${img}:image:1`]);

    state = apply(state, (tr) =>
      tr.setSelection(TextSelection.create(tr.doc, 2, img + 3)),
    );
    expect(pluginState(state)).toBe(first);

    state = apply(state, (tr) =>
      tr.setSelection(TextSelection.create(tr.doc, 1, att + 2)),
    );
    expect(pluginState(state)).not.toBe(first);
    expect(marked(state)).toEqual(
      [`${att}:attachment:1`, `${img}:image:1`].sort(),
    );

    state = apply(state, (tr) =>
      tr.setSelection(TextSelection.create(tr.doc, 1)),
    );
    expect(marked(state)).toEqual([]);
  });

  it("a block retyped in place is rebuilt with its new type", () => {
    let state = stateOf(sample());
    const [img] = positions(state.doc, "image");
    state = apply(state, (tr) => tr.setSelection(new AllSelection(tr.doc)));
    const before = pluginState(state);
    state = apply(state, (tr) =>
      tr.setNodeMarkup(img, schema.nodes.video, { src: "/v.mp4" }),
    );
    expect(pluginState(state)).not.toBe(before);
    expect(marked(state)).toContain(`${img}:video:1`);
    expect(marked(state)).not.toContain(`${img}:image:1`);
    expect(marked(state)).toEqual(expected(state));
  });

  it("a block replaced in place by an unlisted one is no longer marked", () => {
    let state = stateOf(sample());
    const [img] = positions(state.doc, "image");
    state = apply(state, (tr) => tr.setSelection(new AllSelection(tr.doc)));
    state = apply(state, (tr) => tr.replaceWith(img, img + 1, p("x")));
    expect(state.selection).toBeInstanceOf(AllSelection);
    expect(marked(state).some((m) => m.endsWith(":image:1"))).toBe(false);
    expect(marked(state)).toEqual(expected(state));
  });

  it("a block whose attributes change in place is rebuilt, never reused", () => {
    let state = stateOf(sample());
    const [img] = positions(state.doc, "image");
    state = apply(state, (tr) => tr.setSelection(new AllSelection(tr.doc)));
    const before = pluginState(state);
    state = apply(state, (tr) =>
      tr.setNodeMarkup(img, undefined, {
        src: "/b.png",
        width: 120,
        height: 80,
      }),
    );
    expect(pluginState(state)).not.toBe(before);
    expect(marked(state)).toEqual(expected(state));
    expect(marked(state)).toContain(`${img}:image:1`);
  });

  it("a doc change that moves the range off a block unmarks it, and a block added inside a held range is marked", () => {
    let state = stateOf(sample());
    const [img] = positions(state.doc, "image");
    state = apply(state, (tr) =>
      tr.setSelection(TextSelection.create(tr.doc, 1, img + 2)),
    );
    expect(marked(state)).toEqual([`${img}:image:1`]);
    // One transaction: a video inserted before the image, and the range narrowed to the first paragraph.
    state = apply(state, (tr) =>
      tr
        .insert(img, block("video", { src: "/v.mp4" }))
        .setSelection(TextSelection.create(tr.doc, 1, 2)),
    );
    expect(marked(state)).toEqual([]);
    // A range held across a doc change that drops a new block inside it marks the new block too.
    state = apply(state, (tr) =>
      tr.setSelection(TextSelection.create(tr.doc, 1, img + 3)),
    );
    expect(marked(state)).toEqual(
      [`${img}:video:1`, `${img + 1}:image:1`].sort(),
    );
    state = apply(state, (tr) => tr.insert(img + 1, block("pdf")));
    expect(marked(state)).toEqual(
      [`${img}:video:1`, `${img + 1}:pdf:1`, `${img + 2}:image:1`].sort(),
    );
    expect(marked(state)).toEqual(expected(state));
  });

  it("delete then undo leaves no stale decoration either way", () => {
    let state = stateOf(sample(), true);
    state = apply(state, (tr) => tr.setSelection(new AllSelection(tr.doc)));
    const all = marked(state);
    expect(all).toHaveLength(2);

    state = apply(state, (tr) => tr.deleteSelection());
    expect(marked(state)).toEqual([]);
    expect(positions(state.doc, "image")).toEqual([]);

    undo(state, (tr) => {
      state = state.apply(tr);
    });
    expect(positions(state.doc, "image")).toHaveLength(1);
    expect(marked(state)).toEqual(expected(state));
    expect(marked(state)).toEqual(all);
  });

  it("deleting one covered block of two keeps only the other marked, at its new position", () => {
    let state = stateOf(sample());
    state = apply(state, (tr) => tr.setSelection(new AllSelection(tr.doc)));
    const [img] = positions(state.doc, "image");
    state = apply(state, (tr) => tr.delete(img, img + 1));
    const [att] = positions(state.doc, "attachment");
    expect(marked(state)).toEqual([`${att}:attachment:1`]);
  });

  it("a remote-style insert while a range is held shifts the marks with the blocks", () => {
    let state = stateOf(sample());
    const [img] = positions(state.doc, "image");
    const [att] = positions(state.doc, "attachment");
    state = apply(state, (tr) =>
      tr.setSelection(TextSelection.create(tr.doc, 1, att + 2)),
    );
    state = apply(state, (tr) =>
      tr
        .insert(0, [p("remote"), block("drawio", { src: "/d.svg" })])
        .setMeta("addToHistory", false),
    );
    const shift = 8 + 1;
    expect(positions(state.doc, "image")).toEqual([img + shift]);
    // The drawio landed before the range's start, so it is outside it.
    expect(marked(state)).toEqual(
      [`${img + shift}:image:1`, `${att + shift}:attachment:1`].sort(),
    );
    expect(marked(state)).toEqual(expected(state));
  });

  it("typing with a collapsed selection never walks the document", () => {
    let state = stateOf(sample());
    state = apply(state, (tr) =>
      tr.setSelection(TextSelection.create(tr.doc, 2)),
    );
    const walk = vi.spyOn(PMNode.prototype, "nodesBetween");
    try {
      const tr = state.tr.insertText("x");
      walk.mockClear();
      state = state.apply(tr);
      expect(walk).not.toHaveBeenCalled();
      expect(pluginState(state).set.find()).toEqual([]);

      state = apply(state, (t) => t.setSelection(new AllSelection(t.doc)));
      expect(walk).toHaveBeenCalled(); // anti-vacuity
    } finally {
      walk.mockRestore();
    }
  });

  it("measures a select-all build on a 5,000-block page with 700 media blocks (reported, not asserted)", () => {
    const nodes: PMNode[] = [];
    for (let i = 0; i < 5000; i++) {
      if (i % 50 < 7) nodes.push(block(RANGE_SELECTABLE_TYPES[i % 50]));
      else nodes.push(p(`paragraph ${i} with some ordinary text in it`));
    }
    const state0 = stateOf(docOf(...nodes));
    const runs: number[] = [];
    let state = state0;
    for (let run = 0; run < 7; run++) {
      const tr = state0.tr.setSelection(new AllSelection(state0.doc));
      const t0 = performance.now();
      state = state0.apply(tr);
      runs.push(performance.now() - t0);
    }
    expect(pluginState(state).set.find()).toHaveLength(700);
    const sorted = [...runs].sort((a, b) => a - b);
    console.log(
      `[#1087] select-all build, 5000 blocks / 700 media: median ${sorted[3].toFixed(2)} ms ` +
        `(min ${sorted[0].toFixed(2)}, max ${sorted[6].toFixed(2)}, first ${runs[0].toFixed(2)})`,
    );
  });
});

describe("loaded image node view (plain DOM) under range selections", () => {
  let editor: Editor | undefined;
  afterEach(() => {
    editor?.destroy();
    editor = undefined;
    document.body.innerHTML = "";
  });

  it("keeps the same DOM node while the range mark comes and goes", () => {
    editor = new Editor({
      element: document.body.appendChild(document.createElement("div")),
      extensions: [
        StarterKit,
        TiptapImage.configure({
          view: () => null,
          resize: {
            enabled: true,
            directions: ["left", "right"],
            className: { container: "node-image" },
          },
        }),
        CccRangeSelectedBlocks,
      ],
      content: '<p>before</p><img src="/files/a.png"><p>after</p>',
    });
    const { view } = editor;
    const [pos] = positions(editor.state.doc, "image");
    const dom = view.nodeDOM(pos) as HTMLElement;
    expect(dom.hasAttribute("data-resize-container")).toBe(true);
    const isMarked = () => dom.classList.contains(RANGE_SELECTED_CLASS);
    const select = (sel: (doc: PMNode) => Selection) =>
      view.dispatch(view.state.tr.setSelection(sel(view.state.doc)));

    expect(isMarked()).toBe(false);

    select((doc) => TextSelection.create(doc, 3, pos + 3));
    expect(view.nodeDOM(pos)).toBe(dom);
    expect(isMarked()).toBe(true);

    select((doc) => new AllSelection(doc));
    expect(view.nodeDOM(pos)).toBe(dom);
    expect(isMarked()).toBe(true);

    select((doc) => NodeSelection.create(doc, pos));
    expect(view.nodeDOM(pos)).toBe(dom);
    expect(isMarked()).toBe(false);
    expect(dom.classList.contains("ProseMirror-selectednode")).toBe(true);

    select((doc) => TextSelection.create(doc, 3));
    expect(view.nodeDOM(pos)).toBe(dom);
    expect(isMarked()).toBe(false);

    select((doc) => TextSelection.create(doc, 2, pos + 4));
    expect(view.nodeDOM(pos)).toBe(dom);
    expect(isMarked()).toBe(true);
    // The node view's own class survives the decoration.
    expect(dom.classList.contains("node-image")).toBe(true);
  });
});
