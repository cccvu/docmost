import { CELL_SPAN_LIMITS, parseCellSpan } from "@docmost/editor-ext";

/**
 * CCC (wiki-v2 #1037, #1093): the bounds of the Markdown paste pre-pass (markdown-clipboard.ts, seam §347), as the server
 * import pre-pass bounds its copy (§314). A span reads as editor-ext's `parseCellSpan` reads it (1 when missing, not a
 * number or below 1, at most CELL_SPAN_LIMITS.colspan); a table whose `<colgroup>` or first row is wider than that keeps
 * the schema default; one paste writes at most PASTE_COLWIDTH_BUDGET widths.
 */
export const PASTE_COLWIDTH_BUDGET = 20_000;

export const spanOf = (cell: Element): number =>
  parseCellSpan(cell.getAttribute("colspan"), CELL_SPAN_LIMITS.colspan) ?? 1;

export interface PasteTableShape {
  /** The `<colgroup>`'s `<col>` elements. */
  cols: Element[];
  /** The first row's cells and each one's span. */
  cells: Element[];
  spans: number[];
  /** The first row's width in columns. */
  columns: number;
}

/**
 * One read of a table's `<colgroup>` and of its first row, for both the width derivation and the writer. Null when
 * either is wider than CELL_SPAN_LIMITS.colspan; the row walk stops at the cell that passes it.
 */
export function pasteTableShape(
  table: Element,
  firstRow: Element,
): PasteTableShape | null {
  const max = CELL_SPAN_LIMITS.colspan;
  const cols = table.querySelectorAll(":scope > colgroup > col");
  if (cols.length > max) return null;
  const cells: Element[] = [];
  const spans: number[] = [];
  let columns = 0;
  const children = firstRow.children;
  for (let i = 0; i < children.length; i++) {
    const cell = children[i];
    if (cell.tagName !== "TD" && cell.tagName !== "TH") continue;
    const span = spanOf(cell);
    columns += span;
    if (columns > max) return null;
    cells.push(cell);
    spans.push(span);
  }
  return { cols: Array.from(cols), cells, spans, columns };
}
