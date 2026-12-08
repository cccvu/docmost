// wiki-v2 #999: the editor never normalizes a table it did not change itself (packages/editor-ext
// `ccc/table/table-sequencing.ts`). Stock prosemirror-tables pads every ragged table on every batch, including
// y-tiptap's remote ones, and every open editor then wrote its own padding into Yjs: tables grew empty columns
// geometrically. The collab server is now the only writer of padding for remote raggedness.
import { afterEach, describe, expect, it } from "vitest";
import { Editor, Extension } from "@tiptap/core";
import { StarterKit } from "@tiptap/starter-kit";
import { Collaboration, isChangeOrigin } from "@tiptap/extension-collaboration";
import { getSchema } from "@tiptap/core";
import { NodeSelection, Plugin, type Transaction } from "@tiptap/pm/state";
import { CellSelection, fixTables, tableEditing, tableEditingKey, TableMap } from "@tiptap/pm/tables";
import { prosemirrorJSONToYXmlFragment } from "@tiptap/y-tiptap";
import * as Y from "yjs";
import { CustomTable, getTableHandlePluginSpec, TableDndKey, withTableSequencing } from "@docmost/editor-ext";
import {
  REMOTE_META,
  RAGGED,
  RECT,
  cellExtensions,
  cellPos,
  cellTextPos,
  destroyEditors,
  doc,
  firstTable,
  isRectangular,
  makeEditor,
  p,
  shape,
  paste,
  texts,
} from "./table-sequencing.testkit";

afterEach(destroyEditors);

/** A remote-flagged transaction deleting the last cell of row `row` (a concurrent structural merge, in effect). */
function remoteDropLastCell(editor: Editor, row = 1): Transaction {
  const t = firstTable(editor.state.doc);
  const r = t.node.child(row);
  const at = cellPos(editor.state.doc, row, r.childCount - 1);
  const cell = editor.state.doc.nodeAt(at)!;
  return editor.state.tr.delete(at, at + cell.nodeSize).setMeta(REMOTE_META, true);
}

describe("withTableSequencing: which plugin it replaces", () => {
  it("replaces the tableEditing plugin exactly once, keeping its key, state and props", () => {
    const editor = makeEditor();
    const plugins = editor.state.plugins.filter((pl) => pl.spec.key === tableEditingKey);
    expect(plugins).toHaveLength(1);
    const stock = tableEditing();
    expect(plugins[0].spec.appendTransaction).not.toBe(stock.spec.appendTransaction);
    expect(plugins[0].spec.state).toBeDefined();
    expect(Object.keys(plugins[0].spec.props!).sort()).toEqual(Object.keys(stock.spec.props!).sort());
  });

  it("throws unless the stock tableEditing plugin is there exactly once", () => {
    const yes = () => true;
    expect(() => withTableSequencing([], yes)).toThrow(/found 0/);
    expect(() => withTableSequencing([tableEditing(), tableEditing()], yes)).toThrow(/found 2/);
    expect(withTableSequencing([tableEditing()], yes)).toHaveLength(1);
  });

  it("returns the plugins unchanged without an isRemote option", () => {
    const plugins = [tableEditing()];
    expect(withTableSequencing(plugins)).toBe(plugins);
    const editor = makeEditor({ isRemote: null });
    const pl = editor.state.plugins.find((x) => x.spec.key === tableEditingKey)!;
    expect(String(pl.spec.appendTransaction)).toBe(String(tableEditing().spec.appendTransaction));
  });

  // The change-origin path calls the stock appendTransaction as stock(trs, state, state): that is normalizeSelection
  // alone only because fixTables(s, s) does nothing. Pin it, so an upgrade that changes it goes red here.
  it("pins fixTables(state, state) === undefined, even for a ragged table", () => {
    const editor = makeEditor({ content: RAGGED, isRemote: null });
    expect(TableMap.get(firstTable(editor.state.doc).node).problems).not.toBeNull();
    expect(fixTables(editor.state, editor.state)).toBeUndefined();
    expect(fixTables(editor.state)).toBeDefined(); // anti-vacuity: without an old state it would pad
  });
});

describe("remote batches are never padded", () => {
  it("leaves a table a remote change made ragged as it is", () => {
    const editor = makeEditor();
    editor.view.dispatch(remoteDropLastCell(editor));
    expect(shape(editor.state.doc)).toEqual([["th:H1", "th:H2", "th:H3"], ["a1", "a2"], ["b1", "b2", "b3"]]);
    expect(isRectangular(editor.state.doc)).toBe(false);
  });

  it("anti-vacuity: the stock plugin pads the same remote change", () => {
    const editor = makeEditor({ isRemote: null });
    editor.view.dispatch(remoteDropLastCell(editor));
    expect(isRectangular(editor.state.doc)).toBe(true);
  });

  it("treats a transaction appended to a remote root as remote (the appendedTransaction meta)", () => {
    // A plugin after the table's reacts to a remote transaction by changing the table: its transaction is appended
    // with the remote root as `appendedTransaction`, and the table plugin sees it alone in a later round.
    const breaker = Extension.create({
      name: "testBreaker",
      priority: 1, // after the table plugins
      addProseMirrorPlugins() {
        return [
          new Plugin({
            appendTransaction(trs, _old, state) {
              if (!trs.some((t) => t.getMeta("break-table"))) return null;
              const at = cellPos(state.doc, 1, 2);
              return state.tr.delete(at, at + state.doc.nodeAt(at)!.nodeSize);
            },
          }),
        ];
      },
    });
    const editor = makeEditor({ extra: [breaker] });
    editor.view.dispatch(
      editor.state.tr.insertText("x", cellTextPos(editor.state.doc, 0, 0)).setMeta(REMOTE_META, true).setMeta("break-table", true),
    );
    expect(shape(editor.state.doc)[1]).toEqual(["a1", "a2"]);
    expect(isRectangular(editor.state.doc)).toBe(false);
  });

  it("still normalizes the selection on a remote batch (stock normalizeSelection)", () => {
    const editor = makeEditor();
    const at = cellPos(editor.state.doc, 1, 0);
    // A node selection of a cell is normalized into a cell selection by the stock code.
    editor.view.dispatch(editor.state.tr.setSelection(NodeSelection.create(editor.state.doc, at)).setMeta(REMOTE_META, true));
    expect(editor.state.selection).toBeInstanceOf(CellSelection);
  });
});

describe("local batches pad only what they broke, at row ends, and never delete", () => {
  it("pads a pasted ragged table at the end of the short row, in the same transaction", () => {
    const editor = makeEditor({ content: doc(p("x")) });
    editor.commands.setTextSelection(2);
    // Every state the editor ever shows (and y-tiptap would write) after the paste already holds the padding.
    const seen: boolean[] = [];
    editor.on("transaction", ({ transaction }) => {
      if (transaction.docChanged) seen.push(isRectangular(editor.state.doc));
    });
    paste(
      editor,
      "<table><tbody><tr><td><p>A</p></td><td><p>B</p></td></tr><tr><td><p>C</p></td><td><p>D</p></td><td><p>E</p></td></tr></tbody></table>",
    );
    expect(seen).toEqual([true]);
    // Row 0 is short: stock prosemirror-tables pads a short FIRST row at its start; the sequencer always at the end.
    expect(shape(editor.state.doc)).toEqual([["A", "B", ""], ["C", "D", "E"]]);
    expect(isRectangular(editor.state.doc)).toBe(true);
  });

  it("anti-vacuity: stock pads that short first row at its START", () => {
    const editor = makeEditor({ content: doc(p("x")), isRemote: null });
    editor.commands.setTextSelection(2);
    paste(
      editor,
      "<table><tbody><tr><td><p>A</p></td><td><p>B</p></td></tr><tr><td><p>C</p></td><td><p>D</p></td><td><p>E</p></td></tr></tbody></table>",
    );
    expect(shape(editor.state.doc)).toEqual([["", "A", "B"], ["C", "D", "E"]]);
  });

  it("pads a header row with header cells and a mixed row with plain cells", () => {
    const editor = makeEditor({ content: doc(p("x")) });
    editor.commands.setTextSelection(2);
    paste(
      editor,
      "<table><tbody><tr><th><p>H1</p></th><th><p>H2</p></th></tr><tr><th><p>R</p></th><td><p>a</p></td><td><p>b</p></td></tr><tr><th><p>S</p></th><td><p>x</p></td></tr><tr><th><p>T</p></th></tr></tbody></table>",
    );
    expect(shape(editor.state.doc)).toEqual([
      ["th:H1", "th:H2", "th:"],
      ["th:R", "a", "b"],
      ["th:S", "x", ""],
      ["th:T", "th:", "th:"],
    ]);
  });

  it("leaves a table that was already ragged before the batch (typing in it) as it is", () => {
    const editor = makeEditor({ content: RAGGED });
    editor.commands.insertContentAt(cellTextPos(editor.state.doc, 1, 0), "typed");
    expect(shape(editor.state.doc)).toEqual([["A", "B", "C"], ["typedD", "E"], ["F", "G", "H"]]);
  });

  it("anti-vacuity: stock pads that pre-existing raggedness on the same keystroke", () => {
    const editor = makeEditor({ content: RAGGED, isRemote: null });
    editor.commands.insertContentAt(cellTextPos(editor.state.doc, 1, 0), "typed");
    expect(isRectangular(editor.state.doc)).toBe(true);
  });

  it("pads a settled table a local transaction broke (at the row end, nothing deleted)", () => {
    const editor = makeEditor();
    const at = cellPos(editor.state.doc, 1, 0);
    editor.view.dispatch(editor.state.tr.delete(at, at + editor.state.doc.nodeAt(at)!.nodeSize));
    expect(shape(editor.state.doc)).toEqual([["th:H1", "th:H2", "th:H3"], ["a2", "a3", ""], ["b1", "b2", "b3"]]);
  });

  it("never deletes: a zero-sized table pasted in stays (stock deletes it)", () => {
    const schemaDoc = (editor: Editor) => {
      const s = editor.schema;
      return s.nodes.table.create(null, [s.nodes.tableRow.create(null, [])]);
    };
    const ours = makeEditor({ content: doc(p("x")) });
    ours.view.dispatch(ours.state.tr.insert(0, schemaDoc(ours)));
    expect(ours.state.doc.child(0).type.name).toBe("table");
    const stock = makeEditor({ content: doc(p("x")), isRemote: null });
    stock.view.dispatch(stock.state.tr.insert(0, schemaDoc(stock)));
    expect(stock.state.doc.child(0).type.name).not.toBe("table"); // anti-vacuity
  });
});

describe("no cell selection survives in a ragged table", () => {
  it("turns a cell selection in a ragged table into a caret in its head cell", () => {
    const editor = makeEditor({ content: RAGGED });
    editor.commands.setCellSelection({ anchorCell: cellPos(editor.state.doc, 0, 2), headCell: cellPos(editor.state.doc, 1, 1) });
    expect(editor.state.selection).not.toBeInstanceOf(CellSelection);
    expect(editor.state.selection.$from.parent.textContent).toBe("E");
  });

  it("keeps a cell selection in a rectangular table", () => {
    const editor = makeEditor();
    editor.commands.setCellSelection({ anchorCell: cellPos(editor.state.doc, 1, 0), headCell: cellPos(editor.state.doc, 2, 1) });
    expect(editor.state.selection).toBeInstanceOf(CellSelection);
  });

  it("drops a cell selection a remote change leaves in a now-ragged table", () => {
    const editor = makeEditor();
    editor.commands.setCellSelection({ anchorCell: cellPos(editor.state.doc, 0, 0), headCell: cellPos(editor.state.doc, 1, 0) });
    expect(editor.state.selection).toBeInstanceOf(CellSelection);
    editor.view.dispatch(remoteDropLastCell(editor, 2));
    expect(editor.state.selection).not.toBeInstanceOf(CellSelection);
    expect(texts(editor.state.doc)).toContain("a1");
  });
});

describe("the DnD handle snapshot follows document changes", () => {
  function hover(editor: Editor, row: number, cell: number) {
    const t = firstTable(editor.state.doc);
    const $cell = editor.state.doc.resolve(cellPos(editor.state.doc, row, cell));
    const map = TableMap.get(t.node);
    const rect = map.findCell($cell.pos - (t.pos + 1));
    editor.view.dispatch(
      editor.state.tr.setMeta(TableDndKey, {
        hoveringCell: {
          rowIndex: rect.top,
          colIndex: rect.left,
          cellPos: $cell.pos,
          rowFirstCellPos: $cell.pos,
          colFirstCellPos: $cell.pos,
        },
        tableNode: t.node,
        tablePos: t.pos,
      }),
    );
  }

  it("maps the table position and re-reads the node after a remote insert before the table", () => {
    const editor = makeEditor();
    hover(editor, 1, 1);
    editor.view.dispatch(editor.state.tr.insert(0, editor.schema.nodes.paragraph.create(null, editor.schema.text("new"))).setMeta(REMOTE_META, true));
    const st = TableDndKey.getState(editor.state)!;
    const live = firstTable(editor.state.doc);
    expect(st.tablePos).toBe(live.pos);
    expect(st.tableNode).toBe(live.node);
    expect(st.hoveringCell!.cellPos).toBe(cellPos(editor.state.doc, 1, 1));
    expect(editor.state.doc.nodeAt(st.hoveringCell!.cellPos)!.textContent).toBe("a2");
  });

  it("re-reads a table a remote change replaced whole (as y-tiptap does) at the same start", () => {
    const editor = makeEditor();
    hover(editor, 1, 1);
    const t = firstTable(editor.state.doc);
    const json = t.node.toJSON();
    json.content[2].content[0].content[0].content[0].text = "b1-remote";
    const replacement = editor.schema.nodeFromJSON(json);
    editor.view.dispatch(editor.state.tr.replaceWith(t.pos, t.pos + t.node.nodeSize, replacement).setMeta(REMOTE_META, true));
    const st = TableDndKey.getState(editor.state)!;
    expect(st.tableNode).toBe(firstTable(editor.state.doc).node);
    expect(st.tableNode!.textContent).toContain("b1-remote");
    expect(st.hoveringCell!.rowIndex).toBe(1);
    expect(st.hoveringCell!.colIndex).toBe(1);
  });

  it("finds the hovered cell again by row and column when a remote edit in an earlier cell moved its offset", () => {
    const editor = makeEditor();
    hover(editor, 1, 1);
    const t = firstTable(editor.state.doc);
    const json = t.node.toJSON();
    json.content[0].content[0].content[0].content[0].text = "a much longer remote heading";
    const replacement = editor.schema.nodeFromJSON(json);
    editor.view.dispatch(editor.state.tr.replaceWith(t.pos, t.pos + t.node.nodeSize, replacement).setMeta(REMOTE_META, true));
    const st = TableDndKey.getState(editor.state)!;
    expect(st.tableNode).toBe(firstTable(editor.state.doc).node);
    expect(st.hoveringCell).not.toBeNull();
    expect(st.hoveringCell!.rowIndex).toBe(1);
    expect(st.hoveringCell!.colIndex).toBe(1);
    expect(st.hoveringCell!.cellPos).toBe(cellPos(editor.state.doc, 1, 1));
    expect(editor.state.doc.nodeAt(st.hoveringCell!.cellPos)!.textContent).toBe("a2");
  });

  it("unfreezes the handles when it clears the snapshot (the open menu unmounts without its onClose)", () => {
    const editor = makeEditor();
    hover(editor, 1, 1);
    editor.view.dispatch(editor.state.tr.setMeta(TableDndKey, { frozen: true }));
    expect(TableDndKey.getState(editor.state)!.frozen).toBe(true);
    const t = firstTable(editor.state.doc);
    editor.view.dispatch(editor.state.tr.delete(t.pos, t.pos + t.node.nodeSize).setMeta(REMOTE_META, true));
    const st = TableDndKey.getState(editor.state)!;
    expect(st.hoveringCell).toBeNull();
    expect(st.frozen).toBe(false);
  });

  it("follows a real y-tiptap remote update into the hovered table", () => {
    const schema = getSchema([StarterKit.configure({ undoRedo: false }), CustomTable, ...cellExtensions()]);
    const ydocA = new Y.Doc();
    const ydocB = new Y.Doc();
    prosemirrorJSONToYXmlFragment(schema, RECT, ydocB.getXmlFragment("default"));
    Y.applyUpdate(ydocA, Y.encodeStateAsUpdate(ydocB));
    const a = makeEditor({ content: null, isRemote: isChangeOrigin, extra: [Collaboration.configure({ document: ydocA })] });
    expect(texts(a.state.doc)).toContain("a2");
    hover(a, 1, 1);
    // B types into the hovered table (cell b1), and the update reaches A.
    const fragB = ydocB.getXmlFragment("default");
    const tableB = fragB.get(1) as Y.XmlElement;
    const cellB = (tableB.get(2) as Y.XmlElement).get(0) as Y.XmlElement;
    const textB = (cellB.get(0) as Y.XmlElement).get(0) as Y.XmlText;
    const before = Y.encodeStateVector(ydocA);
    textB.insert(0, "remote-");
    Y.applyUpdate(ydocA, Y.encodeStateAsUpdate(ydocB, before));
    const live = firstTable(a.state.doc);
    expect(live.node.textContent).toContain("remote-b1");
    const st = TableDndKey.getState(a.state)!;
    expect(st.tableNode).toBe(live.node);
    expect(st.tablePos).toBe(live.pos);
  });

  it("#1020: clears the snapshot when a remote change drops the hovered column (the cell is out of the new table)", () => {
    const editor = makeEditor();
    hover(editor, 1, 2); // a3, the last column
    const t = firstTable(editor.state.doc);
    const json = t.node.toJSON();
    for (const row of json.content) row.content.pop();
    const replacement = editor.schema.nodeFromJSON(json);
    editor.view.dispatch(editor.state.tr.replaceWith(t.pos, t.pos + t.node.nodeSize, replacement).setMeta(REMOTE_META, true));
    expect(shape(editor.state.doc)).toEqual([["th:H1", "th:H2"], ["a1", "a2"], ["b1", "b2"]]); // anti-vacuity
    const st = TableDndKey.getState(editor.state)!;
    expect(st.hoveringCell).toBeNull();
    expect(st.tableNode).toBeNull();
    expect(st.tablePos).toBeNull();
  });

  it("#1020: a drag never starts from a cell the snapshot no longer holds (no fall back to an earlier hover)", () => {
    const editor = makeEditor();
    editor.commands.setTextSelection(cellTextPos(editor.state.doc, 1, 1)); // the selection's cell becomes the hovered one
    expect(TableDndKey.getState(editor.state)!.hoveringCell).not.toBeNull();
    editor.commands.setTextSelection(1); // out of the table: the handles keep that cell
    const t = firstTable(editor.state.doc);
    const json = t.node.toJSON();
    json.content.pop(); // a remote change drops the last row: the snapshot clears
    const replacement = editor.schema.nodeFromJSON(json);
    editor.view.dispatch(editor.state.tr.replaceWith(t.pos, t.pos + t.node.nodeSize, replacement).setMeta(REMOTE_META, true));
    expect(TableDndKey.getState(editor.state)!.hoveringCell).toBeNull();
    expect(getTableHandlePluginSpec(editor)!.startDragFromHandle("row", 0, 0)).toBe(false);
  });

  it("clears the snapshot when the hovered table is deleted", () => {
    const editor = makeEditor();
    hover(editor, 1, 1);
    const t = firstTable(editor.state.doc);
    editor.view.dispatch(editor.state.tr.delete(t.pos, t.pos + t.node.nodeSize).setMeta(REMOTE_META, true));
    const st = TableDndKey.getState(editor.state)!;
    expect(st.tableNode).toBeNull();
    expect(st.tablePos).toBeNull();
    expect(st.hoveringCell).toBeNull();
  });
});

describe("a real Yjs remote update is not padded and not written back", () => {
  it("keeps a ragged remote table ragged in the view and writes nothing to Yjs on the next view update", () => {
    const schema = getSchema([StarterKit.configure({ undoRedo: false }), CustomTable, ...cellExtensions()]);
    const ydoc = new Y.Doc();
    const a = makeEditor({ content: null, isRemote: isChangeOrigin, extra: [Collaboration.configure({ document: ydoc })] });
    const remote = new Y.Doc();
    prosemirrorJSONToYXmlFragment(schema, RAGGED, remote.getXmlFragment("default"));
    Y.applyUpdate(ydoc, Y.encodeStateAsUpdate(remote));
    expect(shape(a.state.doc)).toEqual([["A", "B", "C"], ["D", "E"], ["F", "G", "H"]]);
    let writes = 0;
    ydoc.on("update", () => writes++);
    // A selection-only local dispatch (what the cursor plugin does on a remote cursor move) runs the view update.
    a.commands.setTextSelection(cellTextPos(a.state.doc, 0, 0));
    a.view.dispatch(a.state.tr);
    expect(writes).toBe(0);
    expect(isRectangular(a.state.doc)).toBe(false);
  });

  it("anti-vacuity: the stock plugin pads it and writes the padding to Yjs", () => {
    const schema = getSchema([StarterKit.configure({ undoRedo: false }), CustomTable, ...cellExtensions()]);
    const ydoc = new Y.Doc();
    const a = makeEditor({ content: null, isRemote: null, extra: [Collaboration.configure({ document: ydoc })] });
    const remote = new Y.Doc();
    prosemirrorJSONToYXmlFragment(schema, RAGGED, remote.getXmlFragment("default"));
    Y.applyUpdate(ydoc, Y.encodeStateAsUpdate(remote));
    let writes = 0;
    ydoc.on("update", () => writes++);
    a.commands.setTextSelection(cellTextPos(a.state.doc, 0, 0));
    a.view.dispatch(a.state.tr);
    expect(writes).toBeGreaterThan(0);
  });
});
