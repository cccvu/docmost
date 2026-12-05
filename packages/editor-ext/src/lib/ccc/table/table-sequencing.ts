/**
 * CCC (wiki-v2 #999): the editor never normalizes a table it did not change itself.
 *
 * prosemirror-tables runs `fixTables` from `tableEditing.appendTransaction` on every batch, including y-tiptap's
 * change-origin batches (remote updates, the first load, Yjs undo/redo). Each open editor then wrote its own padding
 * for the same raggedness, Yjs kept every concurrent insert, and tables grew empty columns geometrically. The collab
 * server is now the only writer of padding for remote raggedness (ADR 0036 #999 amendment). Here, in the editor:
 *   1. `withTableSequencing` replaces ONLY the stock tableEditing plugin's `appendTransaction` (its key, state,
 *      decorations and handlers are kept): a change-origin batch gets the stock selection normalization alone; a local
 *      batch pads only the tables it made ragged itself (a paste), at row ends, and never deletes anything.
 *   2. While the table at the selection has TableMap problems (ragged, colliding or overlong spans; a colwidth mismatch
 *      is cosmetic), every structural change is refused: the tiptap table commands, prosemirror-tables' paste and key
 *      handling, column resizing and Docmost's row/column moves. TableMap fills a missing slot with the table's first
 *      cell, so on a ragged table those would act on the wrong cells (deleting their text). `deleteTable` stays.
 *   3. A cell selection never survives in a ragged table (same reason: its rectangle can include the first cell).
 */
import type { Editor } from "@tiptap/core";
import type { Node as ProseMirrorNode, ResolvedPos, Schema } from "@tiptap/pm/model";
import {
  type EditorState,
  Plugin,
  TextSelection,
  type Transaction,
} from "@tiptap/pm/state";
import { Mapping } from "@tiptap/pm/transform";
import type { EditorView } from "@tiptap/pm/view";
import {
  __pastedCells,
  CellSelection,
  columnResizingPluginKey,
  removeColSpan,
  TableMap,
  tableEditingKey,
  tableNodeTypes,
} from "@tiptap/pm/tables";

export type IsRemoteTransaction = (tr: Transaction) => boolean;

/** The tiptap table commands that change a table's structure (every one but `deleteTable` and navigation). */
export const GUARDED_TABLE_COMMANDS = [
  "addColumnBefore",
  "addColumnAfter",
  "deleteColumn",
  "addRowBefore",
  "addRowAfter",
  "deleteRow",
  "mergeCells",
  "splitCell",
  "mergeOrSplit",
  "toggleHeaderColumn",
  "toggleHeaderRow",
  "toggleHeaderCell",
  "fixTables",
] as const;

/** Whether this table has TableMap problems that matter (a colwidth mismatch is cosmetic). */
export function isTableUnsettled(table: ProseMirrorNode | null | undefined): boolean {
  if (!table || table.type.spec.tableRole !== "table") return false;
  const problems = TableMap.get(table).problems;
  return !!problems && problems.some((p) => p.type !== "colwidth mismatch");
}

/** The innermost table around `$pos`, or null. */
export function tableAround($pos: ResolvedPos): { node: ProseMirrorNode; pos: number } | null {
  for (let d = $pos.depth; d > 0; d--) {
    const node = $pos.node(d);
    if (node.type.spec.tableRole === "table") return { node, pos: $pos.before(d) };
  }
  return null;
}

/** Whether a table the selection's ends are in is unsettled (commands act on the table around the head). */
export function isSelectionTableUnsettled(state: EditorState): boolean {
  const sel = state.selection;
  const ends =
    sel instanceof CellSelection ? [sel.$anchorCell, sel.$headCell] : [sel.$anchor, sel.$head];
  return ends.some(($p) => isTableUnsettled(tableAround($p)?.node));
}

/** Whether the table at (or around) `pos` is unsettled. A position that does not resolve counts as unsettled. */
export function isTableUnsettledAt(state: EditorState, pos: number): boolean {
  let $pos: ResolvedPos;
  try {
    $pos = state.doc.resolve(pos);
  } catch {
    return true;
  }
  const after = $pos.nodeAfter;
  if (after?.type.spec.tableRole === "table") return isTableUnsettled(after);
  return isTableUnsettled(tableAround($pos)?.node);
}

/** Tell the user a table change was refused (the table extension's `onRefused` option; nothing when unset). */
export function reportTableRefusal(editor: Editor | null | undefined): void {
  const table = editor?.extensionManager?.extensions.find((e) => e.name === "table");
  const onRefused = (table?.options as { onRefused?: () => void } | undefined)?.onRefused;
  onRefused?.();
}

/**
 * Refuse (and report) when the table at `pos` is unsettled, or (given `expected`) is no longer that exact node: for
 * handle actions that act on a table snapshot (sort and clear rebuild or address it from the snapshot).
 */
export function refuseIfTableUnsettledAt(editor: Editor, pos: number, expected?: ProseMirrorNode): boolean {
  const stale = expected !== undefined && editor.state.doc.nodeAt(pos) !== expected;
  if (!stale && !isTableUnsettledAt(editor.state, pos)) return false;
  reportTableRefusal(editor);
  return true;
}

/** Refuse (and report) when the table at the selection is unsettled. */
export function refuseIfSelectionTableUnsettled(editor: Editor): boolean {
  if (!isSelectionTableUnsettled(editor.state)) return false;
  reportTableRefusal(editor);
  return true;
}

/**
 * The table commands with every structural one refused, in the command body (menus call `.run()` without `can()`),
 * while the selection's table is unsettled: no change, `false`, and the refusal reported when it would have dispatched.
 */
export function guardTableCommands<T extends Record<string, any>>(commands: T): T {
  const out: Record<string, any> = { ...commands };
  for (const name of GUARDED_TABLE_COMMANDS) {
    const stock = commands[name];
    if (typeof stock !== "function") throw new Error(`table-sequencing: no stock ${name} command`);
    out[name] =
      (...args: unknown[]) =>
      (props: { state: EditorState; dispatch?: unknown; editor: Editor }) => {
        if (isSelectionTableUnsettled(props.state)) {
          if (props.dispatch) reportTableRefusal(props.editor);
          return false;
        }
        return stock(...args)(props);
      };
  }
  return out as T;
}

const fromRemote = (isRemote: IsRemoteTransaction, tr: Transaction): boolean => {
  if (isRemote(tr)) return true;
  const root = tr.getMeta("appendedTransaction") as Transaction | undefined;
  return !!root && isRemote(root);
};

/** prosemirror-tables' changedDescendants (not exported): every node of `cur` not shared with `old`. */
function changedDescendants(
  old: ProseMirrorNode,
  cur: ProseMirrorNode,
  offset: number,
  f: (node: ProseMirrorNode, pos: number) => void,
): void {
  const oldSize = old.childCount;
  const curSize = cur.childCount;
  outer: for (let i = 0, j = 0; i < curSize; i++) {
    const child = cur.child(i);
    for (let scan = j, e = Math.min(oldSize, i + 3); scan < e; scan++) {
      if (old.child(scan) === child) {
        j = scan + 1;
        offset += child.nodeSize;
        continue outer;
      }
    }
    f(child, offset);
    if (j < oldSize && old.child(j).sameMarkup(child)) changedDescendants(old.child(j), child, offset + 1, f);
    else child.nodesBetween(0, child.content.size, f, offset + 1);
    offset += child.nodeSize;
  }
}

/**
 * Pad one table on `tr` (whose doc is `table`'s doc, mapped through `tr.mapping`): empty cells at row ENDS for
 * `missing` (a header cell only when the whole row is header cells), the stock last-writer-wins attribute fixes for
 * `collision`, `overlong_rowspan` and `colwidth mismatch`. Never deletes (a `zero_sized` table is left alone).
 */
export function padTable(tr: Transaction, table: ProseMirrorNode, tablePos: number, schema: Schema): void {
  const map = TableMap.get(table);
  if (!map.problems) return;
  const mustAdd: number[] = new Array(map.height).fill(0);
  for (const prob of map.problems) {
    if (prob.type === "missing") {
      mustAdd[prob.row] += prob.n;
      continue;
    }
    if (prob.type === "zero_sized") continue;
    const cell = table.nodeAt(prob.pos);
    if (!cell) continue;
    const at = tr.mapping.map(tablePos + 1 + prob.pos);
    if (prob.type === "collision") {
      for (let j = 0; j < cell.attrs.rowspan; j++) {
        if (prob.row + j < map.height) mustAdd[prob.row + j] += prob.n;
      }
      tr.setNodeMarkup(at, null, removeColSpan(cell.attrs as any, cell.attrs.colspan - prob.n, prob.n));
    } else if (prob.type === "overlong_rowspan") {
      tr.setNodeMarkup(at, null, { ...cell.attrs, rowspan: cell.attrs.rowspan - prob.n });
    } else if (prob.type === "colwidth mismatch") {
      tr.setNodeMarkup(at, null, { ...cell.attrs, colwidth: prob.colwidth });
    }
  }
  const types = tableNodeTypes(schema);
  for (let i = 0, pos = tablePos + 1; i < map.height; i++) {
    const row = table.child(i);
    const end = pos + row.nodeSize;
    if (mustAdd[i] > 0) {
      let header = row.childCount > 0;
      row.forEach((c) => {
        if (c.type.spec.tableRole !== "header_cell") header = false;
      });
      const type = header ? types.header_cell : types.cell;
      const nodes: ProseMirrorNode[] = [];
      for (let j = 0; j < mustAdd[i]; j++) {
        const node = type.createAndFill();
        if (node) nodes.push(node);
      }
      tr.insert(tr.mapping.map(end - 1), nodes);
    }
    pos = end;
  }
}

/**
 * The tables a LOCAL batch made unsettled: changed tables with problems whose pre-batch table (found by inverse
 * mapping) was settled, or that the batch inserted. A table that was already unsettled keeps its problems (they came
 * from a remote change; the server pads those).
 */
function tablesThisBatchBroke(
  trs: readonly Transaction[],
  oldState: EditorState,
  state: EditorState,
): { node: ProseMirrorNode; pos: number }[] {
  if (oldState.doc === state.doc) return [];
  const found: { node: ProseMirrorNode; pos: number }[] = [];
  let inverse: Mapping | null = null;
  changedDescendants(oldState.doc, state.doc, 0, (node, pos) => {
    if (node.type.spec.tableRole !== "table" || !isTableUnsettled(node)) return;
    if (!inverse) {
      const forward = new Mapping();
      for (const t of trs) forward.appendMapping(t.mapping);
      inverse = forward.invert();
    }
    const back = inverse.mapResult(pos, 1);
    const old = back.deletedAfter ? null : oldState.doc.nodeAt(back.pos);
    const existed = !!old && old.type === node.type;
    if (existed && isTableUnsettled(old)) return; // pre-existing problems: untouched
    found.push({ node, pos });
  });
  return found;
}

/** A cell selection in an unsettled table becomes a caret in its head cell (selection only, never a doc change). */
function dropUnsettledCellSelection(state: EditorState, tr: Transaction | undefined): Transaction | undefined {
  const sel = (tr ?? state).selection;
  if (!(sel instanceof CellSelection) || !isTableUnsettled(sel.$anchorCell.node(-1))) return tr;
  const out = tr ?? state.tr;
  return out.setSelection(TextSelection.near(out.doc.resolve(sel.$headCell.pos + 1)));
}

type AppendTransaction = (
  trs: readonly Transaction[],
  oldState: EditorState,
  newState: EditorState,
) => Transaction | null | undefined;

/**
 * The table extension's plugins with the stock tableEditing plugin's `appendTransaction`, `handlePaste` and
 * `handleKeyDown` (and columnResizing's `mousedown`) replaced as described above. Throws unless the tableEditing
 * plugin is there exactly once. Without `isRemote` the plugins are returned unchanged.
 */
export function withTableSequencing(
  plugins: Plugin[],
  isRemote?: IsRemoteTransaction,
  onRefused?: () => void,
): Plugin[] {
  if (!isRemote) return plugins;
  const editing = plugins.filter((p) => p.spec.key === tableEditingKey);
  if (editing.length !== 1) {
    throw new Error(`table-sequencing: expected the tableEditing plugin once, found ${editing.length}`);
  }
  const resizing = plugins.filter((p) => p.spec.key === columnResizingPluginKey);
  if (resizing.length > 1) throw new Error("table-sequencing: columnResizing registered more than once");
  const refused = () => onRefused?.();

  return plugins.map((plugin) => {
    if (plugin === editing[0]) {
      const spec = plugin.spec;
      const stockAppend = spec.appendTransaction as AppendTransaction;
      const stockPaste = spec.props?.handlePaste;
      const stockKeyDown = spec.props?.handleKeyDown;
      if (!stockAppend || !stockPaste || !stockKeyDown) {
        throw new Error("table-sequencing: the tableEditing plugin changed shape");
      }
      return new Plugin({
        ...spec,
        props: {
          ...spec.props,
          handlePaste(view: EditorView, event: ClipboardEvent, slice) {
            if (
              isSelectionTableUnsettled(view.state) &&
              (view.state.selection instanceof CellSelection || __pastedCells(slice))
            ) {
              refused();
              return true;
            }
            return stockPaste.call(this, view, event, slice);
          },
          handleKeyDown(view: EditorView, event: KeyboardEvent) {
            // Arrow/cell-selection keys work on TableMap; on an unsettled table the editor's defaults apply instead.
            if (isSelectionTableUnsettled(view.state)) return false;
            return stockKeyDown.call(this, view, event);
          },
        },
        appendTransaction(trs, oldState, state) {
          // `stock(trs, state, state)`: fixTables(state, state) is undefined, so this is normalizeSelection alone.
          let tr = stockAppend.call(this, trs, state, state) ?? undefined;
          if (!trs.some((t) => fromRemote(isRemote, t))) {
            const broken = tablesThisBatchBroke(trs, oldState, state);
            if (broken.length) {
              tr = tr ?? state.tr;
              for (const t of broken) padTable(tr, t.node, t.pos, state.schema);
            }
          }
          return dropUnsettledCellSelection(state, tr);
        },
      });
    }
    if (plugin === resizing[0]) {
      const spec = plugin.spec;
      const events = spec.props?.handleDOMEvents ?? {};
      const stockDown = events.mousedown;
      if (!stockDown) throw new Error("table-sequencing: columnResizing has no mousedown handler");
      return new Plugin({
        ...spec,
        props: {
          ...spec.props,
          handleDOMEvents: {
            ...events,
            mousedown(view: EditorView, event: MouseEvent) {
              const handle = columnResizingPluginKey.getState(view.state);
              if (handle && handle.activeHandle > -1 && !handle.dragging) {
                if (isTableUnsettledAt(view.state, handle.activeHandle)) {
                  refused();
                  return false;
                }
              }
              return stockDown.call(this, view, event);
            },
          },
        },
      });
    }
    return plugin;
  });
}
