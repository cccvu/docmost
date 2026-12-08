import { CheerioAPI, Cheerio } from 'cheerio';

const DEFAULT_IMPORT_COL_WIDTH_PX = 150;

/**
 * HTML's own colspan limit. A table wider than this keeps the schema's
 * default column widths.
 */
const MAX_IMPORT_TABLE_COLUMNS = 1000;

/**
 * Column widths written per pass over a document. Once the next table's
 * widths would pass it, the remaining tables keep the schema default. A
 * table is charged from its markup, never from `colwidth`, so a second pass
 * over unchanged markup charges the same and writes nothing new.
 */
const MAX_IMPORT_COLWIDTH_ENTRIES = 20_000;

/**
 * A cell's colspan as editor-ext's `parseCellSpan` reads it: 1 when missing,
 * not a finite number or below 1, and capped at HTML's limit.
 */
function spanOf(cell: Cheerio<any>): number {
  const n = parseInt(cell.attr('colspan') || '1', 10);
  if (!Number.isFinite(n) || n < 1) return 1;
  return Math.min(n, MAX_IMPORT_TABLE_COLUMNS);
}

/**
 * The first row's column count, summed only until it passes
 * MAX_IMPORT_TABLE_COLUMNS.
 */
function firstRowColumnCount($: CheerioAPI, firstRow: Cheerio<any>): number {
  let count = 0;
  firstRow.children('td, th').each(function () {
    count += spanOf($(this));
    return count <= MAX_IMPORT_TABLE_COLUMNS;
  });
  return count;
}

// CCC #1055: the first row `find('> tbody > tr, > thead > tr, > tr').first()`
// would match, read from the table's children only (like the `<colgroup>`
// lookups), never a subtree scan.
function firstRowOf(table: Cheerio<any>): Cheerio<any> {
  const parts = table.children('tr, thead, tbody');
  for (let i = 0; i < parts.length; i++) {
    const part = parts.eq(i);
    const row = part.is('tr') ? part : part.children('tr').first();
    if (row.length) return row;
  }
  return parts.slice(0, 0);
}

/**
 * Extracts a pixel-integer width from either the `width` attribute or
 * `style="width: Npx"` on a <col>/<td>/<th>. Returns null when absent,
 * non-numeric, or a non-px unit (em, %).
 */
function parsePixelWidth(el: Cheerio<any>): number | null {
  const attr = el.attr('width');
  if (attr) {
    const n = parseInt(attr, 10);
    if (Number.isFinite(n) && n > 0) return n;
  }
  const style = el.attr('style') || '';
  const m = style.match(/(?:^|;)\s*width\s*:\s*([\d.]+)\s*px/i);
  if (m) {
    const n = parseInt(m[1], 10);
    if (Number.isFinite(n) && n > 0) return n;
  }
  return null;
}

/**
 * Derives per-column widths for a table, in visual column order.
 * Priority: <colgroup><col> → first-row cells' own width style.
 * Returns an array of length = number of columns, with null entries
 * for columns whose width couldn't be determined. A table wider than
 * MAX_IMPORT_TABLE_COLUMNS returns null without building an array, so the
 * bound holds whatever the caller checked first.
 */
export function deriveColumnWidths(
  $: CheerioAPI,
  table: Cheerio<any>,
): (number | null)[] | null {
  const cols = table.children('colgroup').children('col');
  if (cols.length > MAX_IMPORT_TABLE_COLUMNS) return null;
  if (cols.length > 0) {
    const widths: (number | null)[] = [];
    cols.each(function () {
      widths.push(parsePixelWidth($(this)));
    });
    if (widths.some((w) => w !== null)) return widths;
  }

  // Fallback: first row's cells.
  const firstRow = firstRowOf(table);
  if (!firstRow.length) return null;

  const widths: (number | null)[] = [];
  let tooWide = false;
  firstRow.children('td, th').each(function () {
    const cell = $(this);
    const colspan = spanOf(cell);
    if (widths.length + colspan > MAX_IMPORT_TABLE_COLUMNS) {
      tooWide = true;
      return false;
    }
    const w = parsePixelWidth(cell);
    for (let i = 0; i < colspan; i++) {
      widths.push(w !== null ? Math.round(w / colspan) : null);
    }
  });
  if (tooWide || widths.every((w) => w === null)) return null;
  return widths;
}

/**
 * Apply colwidth attributes to the first row of each table based on
 * derived column widths. Accounts for colspan. Idempotent — re-running
 * on already-normalized markup is a no-op.
 *
 * This lives upstream of tiptap's generateJSON: tiptap reads
 * `colwidth="N[,N...]"` on <td>/<th> to build the runtime <colgroup>.
 */
export function normalizeTableColumnWidths(
  $: CheerioAPI,
  $root: Cheerio<any>,
): void {
  let budget = MAX_IMPORT_COLWIDTH_ENTRIES;
  $root.find('table').each(function () {
    const table = $(this);
    const firstRow = firstRowOf(table);
    if (!firstRow.length) return;

    // Checked before any width array is built: a table wider than HTML
    // allows gets no widths.
    if (
      table.children('colgroup').children('col').length >
      MAX_IMPORT_TABLE_COLUMNS
    )
      return;
    const count = firstRowColumnCount($, firstRow);
    if (count > MAX_IMPORT_TABLE_COLUMNS) return;

    let colWidths = deriveColumnWidths($, table);
    if (!colWidths) {
      // No widths anywhere (e.g. markdown-sourced tables). Apply a default
      // per-column width so the table's intrinsic width can exceed the
      // editor container, letting .tableWrapper's overflow-x: auto scroll
      // instead of cramming columns into the available width.
      if (count === 0) return;
      colWidths = new Array(count).fill(DEFAULT_IMPORT_COL_WIDTH_PX);
    }

    // Charged before anything is written; a table that would pass the
    // budget ends normalization.
    if (colWidths.length > budget) return false;
    budget -= colWidths.length;

    let col = 0;
    firstRow.children('td, th').each(function () {
      const cell = $(this);
      if (cell.attr('colwidth')) {
        col += spanOf(cell);
        return;
      }
      const colspan = spanOf(cell);
      const slice = colWidths.slice(col, col + colspan);
      col += colspan;
      if (slice.length === 0 || slice.every((w) => w === null)) return;
      const values = slice.map((w) => (w == null ? 100 : w));
      cell.attr('colwidth', values.join(','));
    });
  });
}
