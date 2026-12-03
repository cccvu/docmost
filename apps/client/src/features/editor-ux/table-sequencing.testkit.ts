// wiki-v2 #999: a minimal editor with the fork's real table extensions (CustomTable with its sequencing, the Docmost
// row/cell/header nodes, the DnD handle extension and the production table options). jsdom cannot import the
// mainExtensions barrel's node views, and the cell content expression names nodes this schema lacks, so cells hold
// `paragraph+` (the table behaviour under test is unchanged).
import { Editor, type Extensions, type JSONContent } from "@tiptap/core";
import { StarterKit } from "@tiptap/starter-kit";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import type { Transaction } from "@tiptap/pm/state";
import { TableMap } from "@tiptap/pm/tables";
import {
  CustomTable,
  TableCell,
  TableDndExtension,
  TableHandleCommandsExtension,
  TableHeader,
  TableRow,
  TableView,
} from "@docmost/editor-ext";

/** Test transactions marked as remote (y-tiptap's change-origin meta stands in for this in the Yjs tests). */
export const REMOTE_META = "test-remote";
export const isTestRemote = (tr: Transaction): boolean => tr.getMeta(REMOTE_META) === true;

export const p = (text?: string): JSONContent =>
  text ? { type: "paragraph", content: [{ type: "text", text }] } : { type: "paragraph" };
export const td = (text?: string, attrs?: Record<string, unknown>): JSONContent => ({
  type: "tableCell",
  ...(attrs ? { attrs } : {}),
  content: [p(text)],
});
export const th = (text?: string): JSONContent => ({ type: "tableHeader", content: [p(text)] });
export const tr = (...cells: JSONContent[]): JSONContent => ({ type: "tableRow", content: cells });
export const table = (...rows: JSONContent[]): JSONContent => ({ type: "table", content: rows });
export const doc = (...blocks: JSONContent[]): JSONContent => ({ type: "doc", content: blocks });

/** 3×3 with a header row: the "normal behaviour" fixture. */
export const RECT = doc(
  p("before"),
  table(tr(th("H1"), th("H2"), th("H3")), tr(td("a1"), td("a2"), td("a3")), tr(td("b1"), td("b2"), td("b3"))),
  p("after"),
);

/** Row 1 is one cell short (as a concurrent add-column vs add-row merge leaves it): the "unsettled" fixture. */
export const RAGGED = doc(
  p("before"),
  table(tr(td("A"), td("B"), td("C")), tr(td("D"), td("E")), tr(td("F"), td("G"), td("H"))),
  p("after"),
);

export function cellExtensions(): Extensions {
  return [
    TableRow,
    TableCell.extend({ content: "paragraph+" }),
    TableHeader.extend({ content: "paragraph+" }),
  ];
}

export interface MakeEditorOptions {
  /** `null` = no initial content (a Collaboration editor takes its content from Yjs). Default: RECT. */
  content?: JSONContent | null;
  /** The sequencing predicate; `null` = the option unset (stock tableEditing). Default: `isTestRemote`. */
  isRemote?: ((tr: Transaction) => boolean) | null;
  onRefused?: () => void;
  extra?: Extensions;
  starterKit?: Extensions[number];
}

const live: Editor[] = [];
export function destroyEditors(): void {
  while (live.length) live.pop()!.destroy();
}

export function makeEditor(opts: MakeEditorOptions = {}): Editor {
  const element = document.createElement("div");
  document.body.appendChild(element);
  const editor = new Editor({
    element,
    extensions: [
      opts.starterKit ?? StarterKit.configure({ undoRedo: false }),
      CustomTable.configure({
        resizable: true,
        lastColumnResizable: true,
        allowTableNodeSelection: true,
        cellMinWidth: 49,
        View: TableView,
        ...(opts.isRemote === null ? {} : { isRemoteTransaction: opts.isRemote ?? isTestRemote }),
        onRefused: opts.onRefused,
      }),
      ...cellExtensions(),
      TableDndExtension,
      TableHandleCommandsExtension,
      ...(opts.extra ?? []),
    ],
    content: opts.content === null ? undefined : (opts.content ?? RECT),
  });
  live.push(editor);
  return editor;
}

/** The first table in the doc and its position. */
export function firstTable(docNode: ProseMirrorNode): { node: ProseMirrorNode; pos: number } {
  let found: { node: ProseMirrorNode; pos: number } | null = null;
  docNode.descendants((node, pos) => {
    if (found) return false;
    if (node.type.name === "table") {
      found = { node, pos };
      return false;
    }
    return true;
  });
  if (!found) throw new Error("no table");
  return found;
}

/** Each row's cells as `text` (`th:` prefix for header cells, `+cs/rs` for spans). */
export function shape(docNode: ProseMirrorNode): string[][] {
  const rows: string[][] = [];
  firstTable(docNode).node.forEach((row) => {
    const cells: string[] = [];
    row.forEach((cell) => {
      const span =
        (cell.attrs.colspan > 1 ? `+cs${cell.attrs.colspan}` : "") + (cell.attrs.rowspan > 1 ? `+rs${cell.attrs.rowspan}` : "");
      cells.push((cell.type.name === "tableHeader" ? "th:" : "") + cell.textContent + span);
    });
    rows.push(cells);
  });
  return rows;
}

export function isRectangular(docNode: ProseMirrorNode): boolean {
  const problems = TableMap.get(firstTable(docNode).node).problems;
  return !problems || problems.every((pr) => pr.type === "colwidth mismatch");
}

/** Every text node's text, in document order. */
export function texts(docNode: ProseMirrorNode): string[] {
  const out: string[] = [];
  docNode.descendants((node) => {
    if (node.isText) out.push(node.text!);
  });
  return out;
}

/** Position just inside the paragraph of the table cell at (row, cellIndex) (by child index, not TableMap). */
export function cellTextPos(docNode: ProseMirrorNode, row: number, cellIndex: number): number {
  return cellPos(docNode, row, cellIndex) + 2;
}

/** Position before the table cell at (row, cellIndex). */
export function cellPos(docNode: ProseMirrorNode, row: number, cellIndex: number): number {
  const t = firstTable(docNode);
  let pos = t.pos + 1;
  for (let r = 0; r < row; r++) pos += t.node.child(r).nodeSize;
  pos += 1;
  const rowNode = t.node.child(row);
  for (let c = 0; c < cellIndex; c++) pos += rowNode.child(c).nodeSize;
  return pos;
}

/** Run the editor's real paste pipeline (handlePaste props, then the default insert). jsdom has no ClipboardEvent. */
export function paste(editor: Editor, html: string): boolean {
  return editor.view.pasteHTML(html, new Event("paste") as ClipboardEvent);
}

export function pastePlain(editor: Editor, text: string): boolean {
  return editor.view.pasteText(text, new Event("paste") as ClipboardEvent);
}

/** Fire a keydown through the editor's handleKeyDown chain (keymaps + tableEditing), as the browser would. */
export function pressKey(editor: Editor, key: string, init: KeyboardEventInit = {}): boolean {
  const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init });
  return !!editor.view.someProp("handleKeyDown", (f) => f(editor.view, event));
}
