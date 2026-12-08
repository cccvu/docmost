/**
 * CCC table convergence core (wiki-v2 #999, ADR 0036 amendment). Pure Yjs + prosemirror-tables, no server or editor
 * dependencies: the collab server's table sequencer (apps/server authz/collab-ingress/table-sequencer.ts) runs it on
 * the live document, and the client's multi-editor harness runs the same code as its server.
 *
 * Three steps, cheapest first:
 *   - `yTableShape`: one pass over a Yjs `table` element: each row's width (cells carried down by an earlier row's
 *     rowspan included, as prosemirror-tables' `findWidth` counts them), whether any cell spans, whether a rowspan
 *     reaches past the last row, and the cell count. A rectangular table with no spans stops here.
 *   - `planTablePad`: what to write. A ragged or spanning table of at most `maxBuildCells` cells is built as a
 *     ProseMirror table (structure and spans only, cell content left out) and prosemirror-tables' TableMap problems
 *     are the source of truth: `missing` cells, `collision` (a colspan over a cell carried down) and
 *     `overlong_rowspan`. Above the bound (the build costs ~16 ms at 10k cells, ~0.1 s at the 50k cap) only the
 *     `missing` cells the shape pass found are planned. `colwidth mismatch` (cosmetic) and `zero_sized` are ignored.
 *   - `applyTablePad`: INSERT-ONLY. Empty cells are appended at the end of each short row (a header only when the whole
 *     row is header cells); a collision or an overlong rowspan is fixed by setting the span (an integer) on the cell,
 *     last writer wins. It never deletes a node or any text.
 *
 * Each pad paragraph is seeded with an empty Y.XmlText: two editors typing into a fresh pad cell then write into the
 * same text instead of each creating one, which y-tiptap would resolve by dropping one of them.
 */
import * as Y from "yjs";
import type { Node as PMNode, NodeType, Schema } from "@tiptap/pm/model";
import { TableMap } from "@tiptap/pm/tables";

/** The full TableMap build's bound (#999 benchmark: ~8 ms on Apple Silicon at 5k cells). Above it: shape pass only. */
export const TABLE_PAD_FULL_BUILD_MAX_CELLS = 5000;

const TABLE = "table";
const ROW = "tableRow";
const CELL = "tableCell";
const HEADER = "tableHeader";
const PARAGRAPH = "paragraph";

/** A span as prosemirror-tables reads it once y-tiptap built the node: a positive integer, else the default 1. */
export const ySpanOf = (value: unknown): number => (typeof value === "number" && Number.isInteger(value) && value >= 1 ? value : 1);

const isElement = (x: unknown, name?: string): x is Y.XmlElement =>
  x instanceof Y.XmlElement && (name === undefined || x.nodeName === name);
const isCell = (x: unknown): x is Y.XmlElement => isElement(x) && (x.nodeName === CELL || x.nodeName === HEADER);

export interface YTableShape {
  /** Every child is a row element and every row child a cell element (else nothing is planned). */
  wellFormed: boolean;
  /** Per visible row: its width, cells carried down by an earlier row's rowspan included. */
  widths: number[];
  /** Cells in the table. */
  cells: number;
  /** Some cell's colspan or rowspan is above 1. */
  spans: boolean;
  /** Some rowspan reaches past the last row. */
  overlong: boolean;
  /** Rows of different widths, or an overlong rowspan. */
  ragged: boolean;
  /** The widest row (prosemirror-tables' table width when nothing collides). */
  width: number;
}

/** The cheap pass: O(cells), reads only the rows, cells and their span attributes. */
export function yTableShape(table: Y.XmlElement): YTableShape {
  const height = table.length;
  const widths: number[] = [];
  let wellFormed = isElement(table, TABLE);
  let cells = 0;
  let spans = false;
  let overlong = false;
  let carried = 0;
  const expires = new Map<number, number>();
  let r = 0;
  for (let rowItem = table._start; rowItem !== null; rowItem = rowItem.right) {
    if (rowItem.deleted || !rowItem.countable) continue;
    const row = rowItem.content instanceof Y.ContentType ? rowItem.content.type : null;
    if (expires.size) carried -= expires.get(r) ?? 0;
    let width = carried;
    if (!isElement(row, ROW)) {
      wellFormed = false;
      widths.push(width);
      r++;
      continue;
    }
    for (let cellItem = row._start; cellItem !== null; cellItem = cellItem.right) {
      if (cellItem.deleted || !cellItem.countable) continue;
      const cell = cellItem.content instanceof Y.ContentType ? cellItem.content.type : null;
      if (!isCell(cell)) {
        wellFormed = false;
        continue;
      }
      cells++;
      const colspan = ySpanOf(cell.getAttribute("colspan"));
      const rowspan = ySpanOf(cell.getAttribute("rowspan"));
      if (colspan > 1 || rowspan > 1) spans = true;
      width += colspan;
      if (rowspan > 1) {
        if (r + rowspan > height) overlong = true;
        carried += colspan;
        expires.set(r + rowspan, (expires.get(r + rowspan) ?? 0) + colspan);
      }
    }
    widths.push(width);
    r++;
  }
  let width = 0;
  for (const w of widths) if (w > width) width = w;
  const ragged = overlong || widths.some((w) => w !== width);
  return { wellFormed, widths, cells, spans, overlong, ragged, width };
}

export interface TablePadAdd {
  /** Row index (visible rows). */
  row: number;
  /** Cells to append at the row's end. */
  n: number;
  /** Header cells: the whole row is header cells. */
  header: boolean;
}
export interface TablePadFix {
  row: number;
  /** Cell index in the row (visible cells). */
  cell: number;
  /** Attributes to set (last writer wins): integer spans, and the colwidth a narrowed colspan keeps. */
  attrs: Record<string, unknown>;
}
export interface TablePadPlan {
  adds: TablePadAdd[];
  fixes: TablePadFix[];
  /** Planned from a full TableMap build (else from the shape pass alone). */
  built: boolean;
}

export interface PlanOptions {
  /** The schema the TableMap build uses (its table, row, cell and header types). None: shape pass only. */
  schema?: Schema | null;
  /** Above this many cells, no build. Default TABLE_PAD_FULL_BUILD_MAX_CELLS. */
  maxBuildCells?: number;
  /** Called with each ProseMirror table built (the size rule's spec spies on it). */
  onBuild?: (cells: number) => void;
}

const headerRow = (row: Y.XmlElement): boolean => row.length > 0 && row.toArray().every((c) => isElement(c, HEADER));

/**
 * The pad a table needs, or null when it needs none (or is not a well-formed table). Reads only; O(cells), plus the
 * TableMap build for a ragged or spanning table within `maxBuildCells`.
 */
export function planTablePad(table: Y.XmlElement, opts: PlanOptions = {}, shape: YTableShape = yTableShape(table)): TablePadPlan | null {
  if (!shape.wellFormed) return null;
  if (!shape.ragged && !shape.spans) return null;
  const rows = table.toArray() as Y.XmlElement[];
  const max = opts.maxBuildCells ?? TABLE_PAD_FULL_BUILD_MAX_CELLS;
  const schema = opts.schema ?? null;
  if (schema && shape.cells <= max && hasTableTypes(schema)) {
    opts.onBuild?.(shape.cells);
    return planFromMap(rows, buildPMTable(rows, schema));
  }
  if (!shape.ragged) return null;
  const adds: TablePadAdd[] = [];
  shape.widths.forEach((w, row) => {
    if (w < shape.width) adds.push({ row, n: shape.width - w, header: headerRow(rows[row]) });
  });
  return adds.length ? { adds, fixes: [], built: false } : null;
}

const hasTableTypes = (schema: Schema): boolean => [TABLE, ROW, CELL, HEADER, PARAGRAPH].every((n) => !!schema.nodes[n]);

/** Structure and spans only: each cell holds one empty paragraph (TableMap reads neither its content nor its size). */
function buildPMTable(rows: Y.XmlElement[], schema: Schema): PMNode {
  const n = schema.nodes;
  const empty = n[PARAGRAPH].create();
  return n[TABLE].create(
    null,
    rows.map((row) =>
      n[ROW].create(
        null,
        (row.toArray() as Y.XmlElement[]).map((cell) => {
          const colwidth = cell.getAttribute("colwidth") as unknown;
          return (cell.nodeName === HEADER ? n[HEADER] : n[CELL]).create(
            {
              colspan: ySpanOf(cell.getAttribute("colspan")),
              rowspan: ySpanOf(cell.getAttribute("rowspan")),
              colwidth: Array.isArray(colwidth) ? colwidth : null,
            },
            empty,
          );
        }),
      ),
    ),
  );
}

/** prosemirror-tables' `fixTable` arithmetic, recorded as a plan (cell positions resolved to row/cell indices). */
function planFromMap(rows: Y.XmlElement[], table: PMNode): TablePadPlan | null {
  const map = TableMap.get(table);
  if (!map.problems) return null;
  const at = new Map<number, [number, number]>();
  let offset = 0;
  table.forEach((row, _o, r) => {
    let pos = offset + 1;
    row.forEach((cell, _p, c) => {
      at.set(pos, [r, c]);
      pos += cell.nodeSize;
    });
    offset += row.nodeSize;
  });
  const mustAdd = new Array<number>(map.height).fill(0);
  const fixes: TablePadFix[] = [];
  for (const p of map.problems) {
    if (p.type === "missing") {
      mustAdd[p.row] += p.n;
      continue;
    }
    if (p.type !== "collision" && p.type !== "overlong_rowspan") continue; // colwidth mismatch, zero_sized: left alone
    const where = at.get(p.pos);
    const cell = table.nodeAt(p.pos);
    if (!where || !cell) continue;
    if (p.type === "collision") {
      for (let j = 0; j < cell.attrs.rowspan; j++) if (p.row + j < mustAdd.length) mustAdd[p.row + j] += p.n;
      fixes.push({ row: where[0], cell: where[1], attrs: narrowedColspan(cell.attrs, p.n) });
    } else {
      fixes.push({ row: where[0], cell: where[1], attrs: { rowspan: cell.attrs.rowspan - p.n } });
    }
  }
  const adds: TablePadAdd[] = [];
  mustAdd.forEach((n, row) => {
    if (n > 0 && row < rows.length) adds.push({ row, n, header: headerRow(rows[row]) });
  });
  return adds.length || fixes.length ? { adds, fixes, built: true } : null;
}

/** prosemirror-tables' `removeColSpan(attrs, colspan - n, n)`: drop the last `n` columns of a cell's span. */
function narrowedColspan(attrs: Record<string, any>, n: number): Record<string, unknown> {
  const out: Record<string, unknown> = { colspan: attrs.colspan - n };
  if (Array.isArray(attrs.colwidth)) {
    const widths = attrs.colwidth.slice(0, attrs.colspan - n);
    out.colwidth = widths.some((w: unknown) => typeof w === "number" && w > 0) ? widths : null;
  }
  return out;
}

export interface ApplyOptions {
  /** Attributes a new cell carries (y-tiptap writes every non-null attribute of a new node). Default: spans of 1. */
  cellAttrs?: (header: boolean) => Record<string, unknown>;
  /** Attributes a new cell's paragraph carries. Default: none. */
  paragraphAttrs?: Record<string, unknown>;
  /** Seed each pad paragraph with an empty Y.XmlText (default true; see the header). */
  seedText?: boolean;
}
export interface ApplyResult {
  /** Cells appended, per row element (the duplicate detector remembers the rows). */
  rows: Y.XmlElement[];
  cells: number;
  /** Attributes set. */
  attrs: number;
  /** Structs integrated (cells, paragraphs, texts, attribute items): what a cap check counts. */
  structs: number;
}

/**
 * The non-null default attributes of `name` in `schema`, as y-tiptap writes them on a new node (`createTypeFromElementNode`).
 * Spans are always 1.
 */
export function defaultAttrsOf(schema: Schema | null | undefined, name: string): Record<string, unknown> {
  const type: NodeType | undefined = schema?.nodes[name];
  const out: Record<string, unknown> = {};
  if (type) {
    try {
      const attrs = type.create().attrs;
      for (const key of Object.keys(attrs)) if (attrs[key] !== null && attrs[key] !== undefined && key !== "ychange") out[key] = attrs[key];
    } catch {
      // a required attribute with no default: only the spans below
    }
  }
  if (name === CELL || name === HEADER) {
    out.colspan = 1;
    out.rowspan = 1;
  }
  return out;
}

/** The apply options matching `schema`'s defaults (the server passes its own schema). */
export function applyOptionsFor(schema: Schema | null | undefined, seedText = true): ApplyOptions {
  const cell = defaultAttrsOf(schema, CELL);
  const header = defaultAttrsOf(schema, HEADER);
  return { cellAttrs: (h) => (h ? header : cell), paragraphAttrs: defaultAttrsOf(schema, PARAGRAPH), seedText };
}

const cellStructs = (opts: ApplyOptions, header: boolean): number =>
  2 + Object.keys(opts.cellAttrs?.(header) ?? { colspan: 1, rowspan: 1 }).length + Object.keys(opts.paragraphAttrs ?? {}).length + (opts.seedText === false ? 0 : 1);

/** The structs `plan` would integrate under `opts` (before applying it; the cap check reads it). */
export function padStructCost(plan: TablePadPlan, opts: ApplyOptions = {}): number {
  let n = 0;
  for (const add of plan.adds) n += add.n * cellStructs(opts, add.header);
  for (const fix of plan.fixes) n += Object.keys(fix.attrs).length;
  return n;
}

function newCell(header: boolean, opts: ApplyOptions): Y.XmlElement {
  const cell = new Y.XmlElement(header ? HEADER : CELL);
  for (const [k, v] of Object.entries(opts.cellAttrs?.(header) ?? { colspan: 1, rowspan: 1 })) cell.setAttribute(k, v as any);
  const paragraph = new Y.XmlElement(PARAGRAPH);
  for (const [k, v] of Object.entries(opts.paragraphAttrs ?? {})) paragraph.setAttribute(k, v as any);
  if (opts.seedText !== false) paragraph.insert(0, [new Y.XmlText()]);
  cell.insert(0, [paragraph]);
  return cell;
}

const sameValue = (a: unknown, b: unknown): boolean => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

/**
 * Write `plan` into `table`. Call inside the caller's transaction. Inserts and attribute sets only: never a delete
 * of a node or text (an attribute set replaces the attribute's previous value, last writer wins).
 */
export function applyTablePad(table: Y.XmlElement, plan: TablePadPlan, opts: ApplyOptions = {}): ApplyResult {
  const rows = table.toArray() as Y.XmlElement[];
  const out: ApplyResult = { rows: [], cells: 0, attrs: 0, structs: 0 };
  for (const fix of plan.fixes) {
    const cell = rows[fix.row]?.get(fix.cell);
    if (!isCell(cell)) continue;
    for (const [key, value] of Object.entries(fix.attrs)) {
      if (sameValue(cell.getAttribute(key), value)) continue;
      cell.setAttribute(key, value as any);
      out.attrs++;
      out.structs++;
    }
  }
  for (const add of plan.adds) {
    const row = rows[add.row];
    if (!isElement(row, ROW) || add.n <= 0) continue;
    const cells: Y.XmlElement[] = [];
    for (let i = 0; i < add.n; i++) cells.push(newCell(add.header, opts));
    row.insert(row.length, cells);
    out.rows.push(row);
    out.cells += add.n;
    out.structs += add.n * cellStructs(opts, add.header);
  }
  return out;
}

/**
 * Plan and apply until the table needs nothing (at most `rounds`: a collision fix can leave the next problem only a
 * build sees). Call inside the caller's transaction. Returns what was written; `plans` counts the plans applied.
 */
export function padYTable(table: Y.XmlElement, plan: PlanOptions = {}, apply: ApplyOptions = {}, rounds = 4): ApplyResult & { plans: number; built: boolean } {
  const total = { rows: [] as Y.XmlElement[], cells: 0, attrs: 0, structs: 0, plans: 0, built: false };
  for (let i = 0; i < rounds; i++) {
    const next = planTablePad(table, plan);
    if (!next) break;
    const r = applyTablePad(table, next, apply);
    total.plans++;
    total.built = total.built || next.built;
    total.rows.push(...r.rows);
    total.cells += r.cells;
    total.attrs += r.attrs;
    total.structs += r.structs;
    if (r.cells === 0 && r.attrs === 0) break; // nothing applicable: never spin
    if (!next.built) break; // the shape-only plan is complete in one round
    if (next.fixes.length === 0) break; // so is a missing-only one: only a span fix can leave a problem the next build sees
  }
  return total;
}

/** A cell that holds exactly one paragraph with no text (the pad's own shape, seeded or not). */
export function isEmptyCell(cell: unknown): boolean {
  if (!isCell(cell) || cell.length !== 1) return false;
  const paragraph = cell.get(0);
  if (!isElement(paragraph, PARAGRAPH)) return false;
  return paragraph.toArray().every((child) => child instanceof Y.XmlText && child.length === 0);
}
