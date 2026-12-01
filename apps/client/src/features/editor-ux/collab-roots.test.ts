// wiki-v2 #968: the editor's Yjs binding writes only the `default` root. The server's collab ingress guard
// (ADR 0036) refuses every client write to any other root, always, and that refusal (4422) detaches the editor for
// good. @tiptap/y-tiptap 3.0.10-3.0.12 wrote a `__tiptap_position_migrations:*` root on ordinary edits; before
// this spec only the browser e2e lane would have caught a bump like that.
//
// Real @tiptap/extension-collaboration (ySyncPlugin + yUndoPlugin) on two Y.Docs, synced both ways the way the
// collab server relays updates. A minimal editor, not the mainExtensions barrel: the binding is under test, not the
// schema (collab-schema-parity.test.ts owns that).
import { afterEach, describe, expect, it } from "vitest";
import { Editor } from "@tiptap/core";
import { StarterKit } from "@tiptap/starter-kit";
import { Collaboration } from "@tiptap/extension-collaboration";
import * as Y from "yjs";

const REMOTE = "remote";

const editors: Editor[] = [];
afterEach(() => {
  while (editors.length) editors.pop()!.destroy();
});

function makeEditor(ydoc: Y.Doc): Editor {
  const editor = new Editor({
    element: document.createElement("div"),
    // Collaboration brings its own undo/redo (yUndoPlugin); StarterKit's history would fight it.
    extensions: [
      StarterKit.configure({ undoRedo: false }),
      Collaboration.configure({ document: ydoc }),
    ],
  });
  editors.push(editor);
  return editor;
}

/** Two peers whose updates reach each other synchronously, as the collab server relays them. */
function makePair() {
  const a = new Y.Doc();
  const b = new Y.Doc();
  a.on(
    "update",
    (u: Uint8Array, origin: unknown) =>
      origin !== REMOTE && Y.applyUpdate(b, u, REMOTE),
  );
  b.on(
    "update",
    (u: Uint8Array, origin: unknown) =>
      origin !== REMOTE && Y.applyUpdate(a, u, REMOTE),
  );
  return { a, b, ea: makeEditor(a), eb: makeEditor(b) };
}

/** A position inside the first text node that contains `text`. */
function textPos(editor: Editor, text: string): number {
  let found = -1;
  editor.state.doc.descendants((node, pos) => {
    if (found < 0 && node.isText && node.text!.includes(text)) found = pos + 1;
    return found < 0;
  });
  if (found < 0) throw new Error(`no text node contains ${text}`);
  return found;
}

const roots = (doc: Y.Doc) => Array.from(doc.share.keys()).sort();

/** Moves the top-level block at `from` to sit before the top-level block at `to` in one transaction (a drag-move). */
function moveBlock(editor: Editor, from: number, to: number) {
  const { doc } = editor.state;
  const offset = (i: number) => {
    let pos = 0;
    for (let k = 0; k < i; k++) pos += doc.child(k).nodeSize;
    return pos;
  };
  const node = doc.child(from);
  const start = offset(from);
  const tr = editor.state.tr.delete(start, start + node.nodeSize);
  tr.insert(tr.mapping.map(offset(to)), node);
  editor.view.dispatch(tr);
}

describe("the editor's Yjs binding writes only the `default` root (#968, ADR 0036)", () => {
  it("structural edits, a split, a block reorder and undo/redo on two synced peers", () => {
    const { a, b, ea, eb } = makePair();

    ea.commands.setContent(
      "<h2>Title</h2><p>first paragraph</p><ul><li><p>one</p></li><li><p>two</p></li></ul><blockquote><p>quote</p></blockquote>",
    );
    // A split: the caret in the middle of "first paragraph", then Enter.
    expect(
      ea
        .chain()
        .setTextSelection(14)
        .splitBlock()
        .insertContent("split ")
        .run(),
    ).toBe(true);
    // Structural edits on the other peer: indent a list item, turn a paragraph into a heading, add a code block.
    // Each command must apply, or the step would be silently skipped.
    expect(
      eb
        .chain()
        .setTextSelection(textPos(eb, "two"))
        .sinkListItem("listItem")
        .run(),
    ).toBe(true);
    expect(
      eb
        .chain()
        .setTextSelection(textPos(eb, "first"))
        .setNode("heading", { level: 3 })
        .run(),
    ).toBe(true);
    expect(
      eb
        .chain()
        .focus("end")
        .insertContent("<pre><code>x = 1</code></pre>")
        .run(),
    ).toBe(true);
    // A block reorder on each peer.
    moveBlock(ea, 0, 3);
    moveBlock(eb, eb.state.doc.childCount - 1, 0);
    // Undo and redo through Collaboration's yUndoPlugin, on both peers.
    const beforeUndo = ea.getJSON();
    expect(ea.commands.undo()).toBe(true);
    expect(eb.commands.undo()).toBe(true);
    expect(ea.getJSON()).not.toEqual(beforeUndo);
    expect(ea.commands.redo()).toBe(true);
    expect(eb.commands.redo()).toBe(true);

    // Not vacuous: the edits reached the shared document and both peers converged on it.
    expect(ea.getJSON()).toEqual(eb.getJSON());
    expect(ea.getText()).toContain("split");
    expect(ea.state.doc.toJSON().content).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: "heading",
          attrs: expect.objectContaining({ level: 3 }),
        }),
        expect.objectContaining({ type: "codeBlock" }),
      ]),
    );
    expect(JSON.stringify(ea.getJSON())).toMatch(/"bulletList".*"bulletList"/); // the nested list from the indent
    expect(ea.state.doc.childCount).toBeGreaterThan(3);

    expect(roots(a)).toEqual(["default"]);
    expect(roots(b)).toEqual(["default"]);
  });
});
