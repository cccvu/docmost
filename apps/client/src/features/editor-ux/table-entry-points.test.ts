// wiki-v2 #999 entry-point fitness: every way the editor changes a table's structure, run on a RAGGED table (one the
// collab server has not padded yet) and on a rectangular one. TableMap fills a ragged table's missing slots with its
// first cell, so stock commands there act on the wrong cells (clearing or deleting text the user never selected).
// Ragged: no change, no throw, no text lost, and the refusal reported. Rectangular: the normal behaviour, unchanged.
//
// A new structural entry point (a command, a handler, a handle action) belongs here, on both fixtures.
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Editor } from "@tiptap/core";
import { renderHook } from "@testing-library/react";
import { EditorState } from "@tiptap/pm/state";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import * as pmTables from "@tiptap/pm/tables";
import { CellSelection, columnResizingPluginKey, TableMap } from "@tiptap/pm/tables";
import {
  GUARDED_TABLE_COMMANDS,
  getTableHandlePluginSpec,
  guardTableCommands,
  moveColumn,
  moveRow,
  TableDndKey,
} from "@docmost/editor-ext";
import { useTableMoveRowColumn } from "@/features/editor/components/table/handle/hooks/use-table-move-row-column";
import { useTableSort } from "@/features/editor/components/table/handle/hooks/use-table-sort";
import { useTableClear } from "@/features/editor/components/table/handle/hooks/use-table-clear";
import {
  RAGGED,
  RECT,
  cellPos,
  cellTextPos,
  destroyEditors,
  doc,
  firstTable,
  makeEditor,
  p,
  paste,
  pastePlain,
  pressKey,
  shape,
  table,
  td,
  texts,
  tr,
} from "./table-sequencing.testkit";

afterEach(destroyEditors);

const RAGGED_TEXTS = ["before", "A", "B", "C", "D", "E", "F", "G", "H", "after"];
/** Ragged with a merged cell, so splitCell/mergeOrSplit have something to split. */
const RAGGED_MERGED = doc(
  p("before"),
  table(tr(td("A", { colspan: 2 }), td("C")), tr(td("D"), td("E")), tr(td("F"), td("G"), td("H"))),
  p("after"),
);

function setup(content = RAGGED, row = 1, cell = 1) {
  const onRefused = vi.fn();
  const editor = makeEditor({ content, onRefused });
  editor.commands.setTextSelection(cellTextPos(editor.state.doc, row, cell));
  return { editor, onRefused, before: editor.state.doc };
}

const tick = () => new Promise((r) => setTimeout(r, 0));

/** The stock prosemirror-tables command behind each guarded tiptap command (to show the refusal is not vacuous). */
const STOCK: Record<(typeof GUARDED_TABLE_COMMANDS)[number], (s: EditorState) => boolean> = {
  addColumnBefore: (s) => pmTables.addColumnBefore(s, () => {}),
  addColumnAfter: (s) => pmTables.addColumnAfter(s, () => {}),
  deleteColumn: (s) => pmTables.deleteColumn(s, () => {}),
  addRowBefore: (s) => pmTables.addRowBefore(s, () => {}),
  addRowAfter: (s) => pmTables.addRowAfter(s, () => {}),
  deleteRow: (s) => pmTables.deleteRow(s, () => {}),
  mergeCells: (s) => pmTables.mergeCells(s, () => {}),
  splitCell: (s) => pmTables.splitCell(s, () => {}),
  mergeOrSplit: (s) => pmTables.mergeCells(s, () => {}) || pmTables.splitCell(s, () => {}),
  toggleHeaderColumn: (s) => pmTables.toggleHeader("column")(s, () => {}),
  toggleHeaderRow: (s) => pmTables.toggleHeader("row")(s, () => {}),
  toggleHeaderCell: (s) => pmTables.toggleHeaderCell(s, () => {}),
  fixTables: (s) => pmTables.fixTables(s) !== undefined,
};

/** The ragged state with the selection a stock command needs to act (a cell selection for merging). */
function stockState(editor: Editor, name: string): EditorState {
  const d = editor.state.doc;
  if (name === "mergeCells") {
    return EditorState.create({ doc: d, selection: CellSelection.create(d, cellPos(d, 1, 0), cellPos(d, 1, 1)) });
  }
  return editor.state;
}

describe("ragged table: every structural command is refused (no change, no throw, no text lost)", () => {
  for (const name of GUARDED_TABLE_COMMANDS) {
    it(name, () => {
      const merged = name === "splitCell" || name === "mergeOrSplit";
      const { editor, onRefused, before } = setup(merged ? RAGGED_MERGED : RAGGED, merged ? 0 : 1, merged ? 0 : 1);
      expect(STOCK[name](stockState(editor, name))).toBe(true); // anti-vacuity: stock would change this table
      expect((editor.can() as any)[name]()).toBe(false);
      expect(onRefused).not.toHaveBeenCalled();
      expect((editor.chain().focus() as any)[name]().run()).toBe(false);
      expect((editor.commands as any)[name]()).toBe(false);
      expect(editor.state.doc.eq(before)).toBe(true);
      expect(onRefused).toHaveBeenCalled();
    });
  }

  it("refuses from a full row of the ragged table too (the check is per table)", () => {
    const { editor, onRefused, before } = setup(RAGGED, 0, 0);
    expect(editor.chain().focus().addColumnAfter().run()).toBe(false);
    expect(editor.state.doc.eq(before)).toBe(true);
    expect(onRefused).toHaveBeenCalledTimes(1);
  });

  it("guards in the command body even when a cell selection reaches it (the guard unit)", () => {
    const { editor } = setup();
    const d = editor.state.doc;
    const state = EditorState.create({ doc: d, selection: CellSelection.create(d, cellPos(d, 0, 2), cellPos(d, 1, 1)) });
    const stock = vi.fn((..._args: unknown[]) => (_props: unknown) => true);
    const guarded: Record<string, typeof stock> = guardTableCommands(
      Object.fromEntries(GUARDED_TABLE_COMMANDS.map((n) => [n, stock])),
    );
    expect(guarded.mergeCells()({ state, dispatch: () => {}, editor } as any)).toBe(false);
    expect(stock).not.toHaveBeenCalled();
  });

  it("deleteTable stays allowed", () => {
    const { editor, onRefused } = setup();
    expect(editor.chain().focus().deleteTable().run()).toBe(true);
    expect(editor.state.doc.textContent).toBe("beforeafter");
    expect(onRefused).not.toHaveBeenCalled();
  });
});

describe("rectangular table: the commands behave as before", () => {
  it("add/delete row and column", () => {
    const cases: [string, (e: Editor) => boolean, number[]][] = [
      ["addColumnBefore", (e) => e.chain().focus().addColumnBefore().run(), [4, 4, 4]],
      ["addColumnAfter", (e) => e.chain().focus().addColumnAfter().run(), [4, 4, 4]],
      ["deleteColumn", (e) => e.chain().focus().deleteColumn().run(), [2, 2, 2]],
      ["addRowBefore", (e) => e.chain().focus().addRowBefore().run(), [3, 3, 3, 3]],
      ["addRowAfter", (e) => e.chain().focus().addRowAfter().run(), [3, 3, 3, 3]],
      ["deleteRow", (e) => e.chain().focus().deleteRow().run(), [3, 3]],
    ];
    for (const [name, run, widths] of cases) {
      const { editor, onRefused } = setup(RECT);
      expect(run(editor), name).toBe(true);
      expect(shape(editor.state.doc).map((r) => r.length), name).toEqual(widths);
      expect(onRefused).not.toHaveBeenCalled();
    }
  });

  it("merge, split and mergeOrSplit", () => {
    const { editor } = setup(RECT);
    const d = editor.state.doc;
    editor.commands.setCellSelection({ anchorCell: cellPos(d, 1, 0), headCell: cellPos(d, 1, 1) });
    expect(editor.chain().focus().mergeCells().run()).toBe(true);
    expect(shape(editor.state.doc)[1]).toEqual(["a1a2+cs2", "a3"]);
    editor.commands.setTextSelection(cellTextPos(editor.state.doc, 1, 0));
    expect(editor.chain().focus().splitCell().run()).toBe(true);
    expect(shape(editor.state.doc)[1]).toEqual(["a1a2", "", "a3"]);
    editor.commands.setCellSelection({
      anchorCell: cellPos(editor.state.doc, 2, 1),
      headCell: cellPos(editor.state.doc, 2, 2),
    });
    expect(editor.chain().focus().mergeOrSplit().run()).toBe(true);
    expect(shape(editor.state.doc)[2]).toEqual(["b1", "b2b3+cs2"]);
  });

  it("header toggles", () => {
    const { editor } = setup(RECT);
    expect(editor.chain().focus().toggleHeaderRow().run()).toBe(true);
    expect(shape(editor.state.doc)[0]).toEqual(["H1", "H2", "H3"]);
    expect(editor.chain().focus().toggleHeaderColumn().run()).toBe(true);
    expect(shape(editor.state.doc).map((r) => r[0])).toEqual(["th:H1", "th:a1", "th:b1"]);
    editor.commands.setTextSelection(cellTextPos(editor.state.doc, 2, 2));
    expect(editor.chain().focus().toggleHeaderCell().run()).toBe(true);
    expect(shape(editor.state.doc)[2][2]).toBe("th:b3");
    expect(editor.commands.fixTables()).toBe(true);
  });
});

describe("Tab at the last cell", () => {
  it("ragged: refused, no new row", () => {
    const { editor, onRefused, before } = setup(RAGGED, 2, 2);
    expect(pressKey(editor, "Tab")).toBe(true);
    expect(editor.state.doc.eq(before)).toBe(true);
    expect(onRefused).toHaveBeenCalledTimes(1);
  });

  it("ragged: Tab still moves between cells", () => {
    const { editor, onRefused } = setup(RAGGED, 0, 0);
    expect(pressKey(editor, "Tab")).toBe(true);
    expect(editor.state.selection.$from.parent.textContent).toBe("B");
    expect(onRefused).not.toHaveBeenCalled();
  });

  it("rectangular: adds a row and moves into it", () => {
    const { editor } = setup(RECT, 2, 2);
    expect(pressKey(editor, "Tab")).toBe(true);
    expect(shape(editor.state.doc)).toHaveLength(4);
  });
});

describe("paste (prosemirror-tables handlePaste)", () => {
  const CELLS = "<table><tbody><tr><td><p>P1</p></td><td><p>P2</p></td></tr></tbody></table>";

  it("ragged: pasting cells is refused", () => {
    const { editor, onRefused, before } = setup();
    expect(paste(editor, CELLS)).toBe(true);
    expect(editor.state.doc.eq(before)).toBe(true);
    expect(onRefused).toHaveBeenCalledTimes(1);
  });

  it("ragged: pasting text into a cell still works and loses nothing", () => {
    const { editor, onRefused } = setup();
    expect(pastePlain(editor, "pasted")).toBe(true);
    expect(texts(editor.state.doc).join("|")).toBe("before|A|B|C|D|pastedE|F|G|H|after");
    expect(onRefused).not.toHaveBeenCalled();
  });

  it("rectangular: pasting cells fills the cells from the cursor", () => {
    const { editor } = setup(RECT);
    expect(paste(editor, CELLS)).toBe(true);
    expect(shape(editor.state.doc)[1]).toEqual(["a1", "P1", "P2"]);
  });
});

describe("keys (prosemirror-tables handleKeyDown) cannot clear cells of a ragged table", () => {
  it("anti-vacuity: a stock cell selection over a missing slot includes the first cell, and Backspace clears it", () => {
    const { editor } = setup();
    const d = editor.state.doc;
    const state = EditorState.create({ doc: d, selection: CellSelection.create(d, cellPos(d, 0, 2), cellPos(d, 1, 1)) });
    let after: ProseMirrorNode | null = null;
    pmTables.deleteCellSelection(state, (t) => (after = t.doc));
    expect(texts(after!)).not.toContain("A"); // A was never in the visible selection
  });

  it("ragged: the tableEditing key handler stands aside even with a cell selection in the view", () => {
    const { editor, before } = setup();
    const view = editor.view;
    const selection = CellSelection.create(before, cellPos(before, 0, 2), cellPos(before, 1, 1));
    view.updateState(EditorState.create({ doc: before, selection, plugins: editor.state.plugins }));
    const plugin = editor.state.plugins.find((pl) => pl.spec.key === pmTables.tableEditingKey)!;
    const event = new KeyboardEvent("keydown", { key: "Backspace" });
    expect(plugin.props.handleKeyDown!.call(plugin, view, event)).toBe(false);
    expect(editor.state.doc.eq(before)).toBe(true);
  });

  it("ragged: a cell selection is not kept, so Backspace/arrows change nothing and lose nothing", () => {
    const { editor, before } = setup();
    editor.commands.setCellSelection({ anchorCell: cellPos(before, 0, 2), headCell: cellPos(before, 1, 1) });
    expect(editor.state.selection).not.toBeInstanceOf(CellSelection);
    for (const [key, init] of [
      ["Backspace", {}],
      ["ArrowRight", {}],
      ["ArrowDown", { shiftKey: true }],
      ["ArrowLeft", { shiftKey: true }],
      ["Backspace", {}],
    ] as const) {
      pressKey(editor, key, init);
      expect(editor.state.selection, key).not.toBeInstanceOf(CellSelection);
    }
    expect(editor.state.doc.eq(before)).toBe(true);
    expect(texts(editor.state.doc)).toEqual(RAGGED_TEXTS);
  });
});

describe("column resizing", () => {
  function drag(editor: Editor, row: number, cell: number) {
    const view = editor.view;
    const plugin = editor.state.plugins.find((pl) => pl.spec.key === columnResizingPluginKey)!;
    view.dispatch(view.state.tr.setMeta(columnResizingPluginKey, { setHandle: cellPos(view.state.doc, row, cell) }));
    (plugin.props.handleDOMEvents as any).mousedown(view, new MouseEvent("mousedown", { clientX: 100, button: 0 }));
    const dragging = !!columnResizingPluginKey.getState(view.state)!.dragging;
    window.dispatchEvent(new MouseEvent("mouseup", { clientX: 220, button: 0 }));
    return dragging;
  }

  it("ragged: a resize never starts", () => {
    const { editor, onRefused, before } = setup();
    expect(drag(editor, 0, 0)).toBe(false);
    expect(editor.state.doc.eq(before)).toBe(true);
    expect(onRefused).toHaveBeenCalledTimes(1);
  });

  it("rectangular: a resize sets the column width", () => {
    const { editor, onRefused } = setup(RECT);
    expect(drag(editor, 1, 0)).toBe(true);
    const t = firstTable(editor.state.doc).node;
    expect(t.child(1).child(0).attrs.colwidth).toEqual([120]);
    expect(onRefused).not.toHaveBeenCalled();
  });
});

describe("Docmost row/column moves (drag-and-drop and the move utils)", () => {
  function hover(editor: Editor, row: number, cell: number) {
    const d = editor.state.doc;
    const t = firstTable(d);
    const at = cellPos(d, row, cell);
    const rect = TableMap.get(t.node).findCell(at - t.pos - 1);
    editor.view.dispatch(
      editor.state.tr.setMeta(TableDndKey, {
        hoveringCell: { rowIndex: rect.top, colIndex: rect.left, cellPos: at, rowFirstCellPos: at, colFirstCellPos: at },
        tableNode: t.node,
        tablePos: t.pos,
      }),
    );
  }

  function drop(editor: Editor, direction: "row" | "col", from: number, to: number) {
    const spec = getTableHandlePluginSpec(editor) as any;
    Object.assign(spec, { _dragging: true, _draggingDirection: direction, _draggingIndex: from, _droppingIndex: to });
    spec.commitDrop();
  }

  it("ragged: a drop is refused, and a drag does not start", () => {
    const { editor, onRefused, before } = setup();
    drop(editor, "row", 0, 2);
    drop(editor, "col", 0, 2);
    expect(editor.state.doc.eq(before)).toBe(true);
    expect(onRefused).toHaveBeenCalledTimes(2);
    hover(editor, 1, 1);
    expect(getTableHandlePluginSpec(editor)!.startDragFromHandle("row", 0, 0)).toBe(false);
    expect(onRefused).toHaveBeenCalledTimes(3);
  });

  it("ragged: moveRow/moveColumn refuse", () => {
    const { editor } = setup();
    const pos = firstTable(editor.state.doc).pos + 1;
    expect(moveRow({ tr: editor.state.tr, originIndex: 0, targetIndex: 2, select: false, pos })).toBe(false);
    expect(moveColumn({ tr: editor.state.tr, originIndex: 0, targetIndex: 2, select: false, pos })).toBe(false);
  });

  it("rectangular: a drop moves the row and the column", () => {
    const { editor } = setup(RECT);
    drop(editor, "row", 1, 2);
    expect(shape(editor.state.doc).map((r) => r[0])).toEqual(["th:H1", "b1", "a1"]);
    drop(editor, "col", 0, 2);
    expect(shape(editor.state.doc)[0]).toEqual(["th:H2", "th:H3", "th:H1"]);
  });
});

describe("Docmost handle actions (move, sort, clear)", () => {
  function snapshot(editor: Editor) {
    const t = firstTable(editor.state.doc);
    return { tableNode: t.node, tablePos: t.pos };
  }

  function actions(editor: Editor, s = snapshot(editor)) {
    return renderHook(() => ({
      move: useTableMoveRowColumn(editor as any, "row", 1, "down", s.tableNode, s.tablePos),
      sort: useTableSort({ editor: editor as any, orientation: "col", index: 0, tableNode: s.tableNode, tablePos: s.tablePos, direction: "asc" }),
      clear: useTableClear(editor as any, s.tableNode, s.tablePos, { kind: "col", index: 2 }),
    })).result.current;
  }

  it("ragged: each is refused", async () => {
    const { editor, onRefused, before } = setup();
    await tick();
    const a = actions(editor);
    a.move.handleMove();
    a.sort.handleSort();
    a.clear();
    expect(editor.state.doc.eq(before)).toBe(true);
    expect(texts(editor.state.doc)).toEqual(RAGGED_TEXTS);
    expect(onRefused).toHaveBeenCalledTimes(3);
  });

  it("rectangular: each works", async () => {
    const { editor, onRefused } = setup(RECT);
    await tick();
    actions(editor).move.handleMove();
    expect(shape(editor.state.doc).map((r) => r[0])).toEqual(["th:H1", "b1", "a1"]);
    actions(editor).sort.handleSort(); // ascending on column 0; the header row keeps its place
    expect(shape(editor.state.doc).map((r) => r[0])).toEqual(["th:H1", "a1", "b1"]);
    actions(editor).clear();
    expect(shape(editor.state.doc).map((r) => r[2])).toEqual(["th:", "", ""]);
    expect(onRefused).not.toHaveBeenCalled();
  });

  it("a stale snapshot (the table changed since the menu rendered) is refused", async () => {
    const { editor, onRefused } = setup(RECT);
    await tick();
    const stale = snapshot(editor);
    editor.commands.insertContentAt(cellTextPos(editor.state.doc, 1, 2), "new");
    const live = editor.state.doc;
    const a = actions(editor, stale);
    a.sort.handleSort();
    a.clear();
    expect(editor.state.doc.eq(live)).toBe(true);
    expect(onRefused).toHaveBeenCalledTimes(2);
  });
});
