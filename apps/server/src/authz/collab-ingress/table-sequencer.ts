/**
 * CCC collab integration — NOT upstream Docmost code (#999, ADR 0036 amendment).
 *
 * The collab server is the only writer of table padding. Were prosemirror-tables' `fixTables` to run in every open
 * editor on every remote change, each editor would write its own pad within milliseconds of the others and Yjs would
 * keep them all: tables grow empty columns, geometrically with three editors. Current editors (`?cccTables=1`) never
 * normalize a remote table and refuse structural commands on a ragged one; this module makes the table rectangular
 * instead, right after the frame that left it ragged, with the insert-only pad of `@docmost/editor-ext`'s
 * y-table-pad.ts.
 *
 * Hook: live's `afterAllTransactions`, installed synchronously by the guard extension's `afterLoadDocument` (so never
 * at load). Yjs has cleared `_transactionCleanups` there, so the pad is its own transaction, not a nested one; it runs
 * after the guard's mirror, the replay log, Hocuspocus's store scheduling and broadcast of the frame, in the same task
 * as the frame's apply, so every store that holds the frame holds the pad. A wedged frame never reaches it (Yjs emits
 * `afterAllTransactions` only after a cleanup that completed).
 *
 * Affected tables only, never a sweep: tables a connection frame (or an API write, `withDirectWriteTablePad`) touched,
 * found through `tr.changed` (where Yjs also records the parent of every struct it deleted) and the table elements it
 * inserted whole (a paste). A STRUCTURAL change (a row or cell inserted or deleted, `colspan`/`rowspan` set) always
 * runs the cheap shape pass on its table; any other change inside a table (typing) runs it once, and a table found
 * rectangular is known until its next structural change (so a table stored ragged, before #999 or by an import, is
 * padded the first time anyone edits inside it, and typing in a known-rectangular one costs a lookup). The full
 * TableMap build only runs for a ragged or spanning table of at most TABLE_PAD_FULL_BUILD_MAX_CELLS cells.
 *
 * The pad is skipped, logged COLLAB_TABLE_PAD_SKIPPED, when: live is wedged; the process drains (`collabDraining`);
 * the page is closed for compaction (compacting, draining or superseded); it is page-full; the pad would cross a
 * structure cap (`CollabUpdateGuard.padAdmits`) or take the table past COLLAB_LIMITS; this node does not hold the
 * page's lease (`TableSequencerLease`, RedisSync); the duplicate detector paused the table; or a WRITABLE connection
 * without `cccTables=1` (an old bundle, which still pads every remote change itself) is connected: two padders loop.
 *
 * Duplicate detector (defence in depth): each pad records, per table, the rows it padded, the rows it left alone and
 * the cells of the padded rows right after it (a WeakSet: O(padded-row cells), never O(client ids); the last
 * PAD_RECORDS pads, expired ones dropped). A row a recorded pad padded that is now wider than every row that pad left
 * alone, its surplus whole empty single-span cells, AND that holds an empty cell another client inserted after the pad
 * (a cell the record does not hold), is another writer's pad of the same row: logged COLLAB_TABLE_PAD_DUPLICATE, the
 * record is consumed, and the other rows are still padded once (one empty column). Honest edits never match: a column
 * add or delete lands in every row an editor sees (so the padded row is never wider), and a column delete racing a
 * padded row leaves the row wider only by the server's own cell. One residual: a client offline since before a pad can
 * still cause one false duplicate on its reconnect (accepted; no text is at risk). Three on one table within
 * PAD_DUPLICATE_WINDOW_MS pause that table (COLLAB_TABLE_PAD_LOOP) until PAD_PAUSE_MS pass with no pad there. Monotonic
 * clock (`performance.now()`).
 *
 * Cost: charged to the user whose frame triggered it (the guard's collab CPU budget), and a shadow rebuild the pad
 * causes (it landed between another frame's accept and its apply) is charged to that user too.
 */
import { Logger } from '@nestjs/common';
import { isTransactionOrigin } from '@hocuspocus/server';
import * as Y from 'yjs';
import type { Schema } from '@tiptap/pm/model';
import {
  applyOptionsFor,
  applyTablePad,
  isEmptyCell,
  padStructCost,
  planTablePad,
  TABLE_PAD_FULL_BUILD_MAX_CELLS,
  yTableShape,
  ySpanOf,
  type ApplyOptions,
  type TablePadPlan,
  type YTableShape,
} from '@docmost/editor-ext';
import { serverSchema } from '../page-write/prelim-content';
import { isClosedForCompaction, isPageFull, liveWedged } from '../page-write/compaction-registry';
import { collabDraining } from './collab-drain-state';
import { COLLAB_LIMITS } from './content-rules';
import { RateLimitedWarn, type SocketLimitLogger } from './socket-limit-log';
import { registerDirectWritePadder } from './table-direct-write';
import { enclosingTable, type CollabUpdateGuard } from './update-guard';

/** Contract with RedisSync (#999): does this node hold `documentName`'s lease now? Checked in the pad's own task. */
export interface TableSequencerLease {
  holdsLease(documentName: string): boolean;
}
/** No RedisSync: this node is the only one. */
export const ALWAYS_LEASED: TableSequencerLease = Object.freeze({ holdsLease: () => true });

/** The collab URL parameter a fixed editor sends (apps/client features/editor-ux/collab-epoch.ts). */
export const TABLE_CAPABILITY_PARAM = 'cccTables';

export const PAD_DUPLICATE_WINDOW_MS = 10 * 60_000;
export const PAD_DUPLICATES_TO_PAUSE = 3;
export const PAD_PAUSE_MS = 10 * 60_000;
/** Pads per table the duplicate detector remembers (a second writer's pad can land after the server's next one). */
const PAD_RECORDS = 4;
/** Lines per token per minute. */
const LOGS_PER_MINUTE = 30;
/** Rounds of plan + apply per table in one pad (a collision fix can leave a problem only the next build sees). */
const PAD_ROUNDS = 4;

export type PadSkipReason = 'wedged' | 'draining' | 'compacting' | 'page_full' | 'no_lease' | 'old_writer' | 'paused' | 'limits' | 'cap';
type Token = 'COLLAB_TABLE_PAD' | 'COLLAB_TABLE_PAD_SKIPPED' | 'COLLAB_TABLE_PAD_DUPLICATE' | 'COLLAB_TABLE_PAD_LOOP';

/** A Hocuspocus connection as the gate reads it. */
export interface SequencedConnection {
  readOnly?: boolean;
  request?: { url?: string };
}
type SequencedDoc = Y.Doc & { name?: string; getConnections?(): SequencedConnection[] };

export interface TableSequencerOptions {
  guard?: CollabUpdateGuard | null;
  lease?: TableSequencerLease;
  schema?: () => Schema;
  logger?: { log(message: string): void; warn(message: string): void };
  /** Monotonic ms (performance.now): the detector's window and pause, the log windows. */
  now?: () => number;
  maxBuildCells?: number;
  /** Called with each full TableMap build's cell count (the size-rule spec). */
  onBuild?: (cells: number) => void;
}

/** One pad of one table, as the duplicate detector reads it. */
type PadRecord = { padded: Set<Y.XmlElement>; others: Y.XmlElement[]; cells: WeakSet<object>; cellCount: number; at: number };
type TableState = { known: boolean; dupes: number[]; pausedUntil: number; records: PadRecord[] };
type DocState = { direct: number; padding: boolean };
type Trigger = { user: string | null; context: unknown; kind: 'connection' | 'api' };

/** Whether a connection's collab URL carries `cccTables=1` (a #999 editor). */
const capability = new WeakMap<object, boolean>();
export function isTableCapable(connection: SequencedConnection, params?: { get(name: string): string | null } | null): boolean {
  const known = capability.get(connection);
  if (known !== undefined) return known;
  let value: string | null = null;
  try {
    if (params) value = params.get(TABLE_CAPABILITY_PARAM);
    else {
      const url = connection.request?.url ?? '';
      const query = url.includes('?') ? url.slice(url.indexOf('?') + 1) : '';
      value = new URLSearchParams(query).get(TABLE_CAPABILITY_PARAM);
    }
  } catch {
    value = null;
  }
  const capable = value === '1';
  capability.set(connection, capable);
  return capable;
}

export { withDirectWriteTablePad } from './table-direct-write';

export class TableSequencer {
  private readonly docs = new WeakMap<Y.Doc, DocState>();
  private readonly tables = new WeakMap<Y.XmlElement, TableState>();
  private readonly padOrigins = new WeakSet<object>();
  private guard: CollabUpdateGuard | null;
  private lease: TableSequencerLease;
  private instance: unknown = null;
  private readonly schemaOf: () => Schema;
  private applyOpts: ApplyOptions | null = null;
  private readonly logger: { log(message: string): void; warn(message: string): void };
  private readonly now: () => number;
  private readonly maxBuildCells: number;
  private readonly onBuild: (cells: number) => void;
  private readonly info: RateLimitedWarn<Token>;
  private readonly warnings: RateLimitedWarn<Token>;
  /** Work done (specs and diagnostics): cheap shape passes, full TableMap builds, pad transactions, cells and skips. */
  readonly stats = { shapes: 0, builds: 0, pads: 0, cells: 0, attrs: 0, skips: 0, duplicates: 0 };
  /** The last skip's reason (specs and diagnostics). */
  lastSkip: PadSkipReason | null = null;

  constructor(opts: TableSequencerOptions = {}) {
    this.guard = opts.guard ?? null;
    this.lease = opts.lease ?? ALWAYS_LEASED;
    this.schemaOf = opts.schema ?? serverSchema;
    this.logger = opts.logger ?? new Logger('CollabTableSequencer');
    this.now = opts.now ?? (() => performance.now());
    this.maxBuildCells = opts.maxBuildCells ?? TABLE_PAD_FULL_BUILD_MAX_CELLS;
    const onBuild = opts.onBuild;
    this.onBuild = (cells) => {
      this.stats.builds++;
      onBuild?.(cells);
    };
    const summary = (of: Token, count: number) => `COLLAB_GUARD_LOG_SUPPRESSED ${JSON.stringify({ of, count })}`;
    const infoLogger: SocketLimitLogger = { warn: (m) => this.logger.log(m) };
    const warnLogger: SocketLimitLogger = { warn: (m) => this.logger.warn(m) };
    this.info = new RateLimitedWarn({ logger: infoLogger, perKey: LOGS_PER_MINUTE, summary, now: this.now });
    this.warnings = new RateLimitedWarn({ logger: warnLogger, perKey: LOGS_PER_MINUTE, summary, now: this.now });
  }

  setGuard(guard: CollabUpdateGuard | null): void {
    this.guard = guard;
  }
  /** RedisSync's lease oracle; null restores the single-node default. */
  setLease(lease: TableSequencerLease | null): void {
    this.lease = lease ?? ALWAYS_LEASED;
  }
  /** The Hocuspocus instance whose drain flag gates the pad (`collabDraining`). */
  setInstance(instance: unknown): void {
    this.instance = instance;
  }

  /** Attach to `live` (idempotent). Synchronous; never throws. */
  install(live: Y.Doc): void {
    try {
      if (this.docs.has(live)) return;
      const state: DocState = { direct: 0, padding: false };
      this.docs.set(live, state);
      registerDirectWritePadder(live, this);
      const listener = (_doc: Y.Doc, transactions: Y.Transaction[]) => {
        try {
          this.afterAll(live as SequencedDoc, state, transactions);
        } catch {
          // never out of a Yjs listener (a throw there stops later listeners)
        }
      };
      live.on('afterAllTransactions', listener);
      live.once('destroy', () => {
        live.off('afterAllTransactions', listener);
        registerDirectWritePadder(live, null);
        this.docs.delete(live);
      });
    } catch {
      // never out of the load
    }
  }

  /** See `withDirectWriteTablePad`. */
  directWrite<T>(doc: object, run: () => T): T {
    const state = this.docs.get(doc as Y.Doc);
    if (!state) return run();
    state.direct++;
    try {
      return run();
    } finally {
      state.direct--;
    }
  }

  /** Whether `table` is paused by the duplicate detector now (specs and diagnostics). */
  isPaused(table: Y.XmlElement): boolean {
    return this.now() < (this.tables.get(table)?.pausedUntil ?? Number.NEGATIVE_INFINITY);
  }

  private tableState(table: Y.XmlElement): TableState {
    let s = this.tables.get(table);
    if (!s) this.tables.set(table, (s = { known: false, dupes: [], pausedUntil: Number.NEGATIVE_INFINITY, records: [] }));
    return s;
  }

  private triggerOf(tr: Y.Transaction, state: DocState): Trigger | null {
    const origin = tr.origin;
    if (isTransactionOrigin(origin) && origin.source === 'connection') {
      const context = (origin.connection as { context?: unknown } | undefined)?.context;
      const id = (context as { user?: { id?: unknown } } | undefined)?.user?.id;
      return { user: id === undefined || id === null ? null : String(id), context, kind: 'connection' };
    }
    if (state.direct > 0) {
      const context = isTransactionOrigin(origin) && origin.source === 'local' ? origin.context : undefined;
      return { user: null, context, kind: 'api' };
    }
    return null;
  }

  private afterAll(live: SequencedDoc, state: DocState, transactions: Y.Transaction[]): void {
    if (state.padding) return;
    const structural = new Set<Y.XmlElement>();
    const typed = new Set<Y.XmlElement>();
    let trigger: Trigger | null = null;
    for (const tr of transactions) {
      if (typeof tr.origin === 'object' && tr.origin !== null && this.padOrigins.has(tr.origin)) continue;
      const t = this.triggerOf(tr, state);
      if (!t) {
        // Any other writer (a reconcile, a repair, a relay): a structural change only forgets what was known.
        collectTables(tr, (table) => (this.tableState(table).known = false), null);
        continue;
      }
      trigger ??= t;
      collectTables(tr, (table) => structural.add(table), (table) => typed.add(table));
    }
    for (const table of structural) this.tableState(table).known = false;
    if (!trigger) return;
    const targets: Y.XmlElement[] = [...structural];
    for (const table of typed) if (!structural.has(table) && !this.tableState(table).known) targets.push(table);
    if (targets.length === 0) return;
    this.sequence(live, state, targets, structural, trigger);
  }

  private docSkip(live: SequencedDoc): PadSkipReason | null {
    if (liveWedged(live)) return 'wedged';
    if (collabDraining(this.instance)) return 'draining';
    if (isClosedForCompaction(live)) return 'compacting';
    if (isPageFull(live)) return 'page_full';
    if (!this.lease.holdsLease(live.name ?? '')) return 'no_lease';
    for (const c of live.getConnections?.() ?? []) if (!c.readOnly && !isTableCapable(c)) return 'old_writer';
    return null;
  }

  private sequence(live: SequencedDoc, state: DocState, targets: Y.XmlElement[], structural: Set<Y.XmlElement>, trigger: Trigger): void {
    const cpuStarted = this.guard?.cpuClock() ?? 0;
    const wallStarted = this.guard?.wallClock() ?? 0;
    try {
      this.run(live, state, targets, structural, trigger);
    } finally {
      if (this.guard && trigger.user !== null) this.guard.chargeServerWrite(trigger.user, this.guard.cpuClock() - cpuStarted, wallStarted);
    }
  }

  private run(live: SequencedDoc, state: DocState, targets: Y.XmlElement[], structural: Set<Y.XmlElement>, trigger: Trigger): void {
    const pageId = pageIdOf(live);
    const skip = this.docSkip(live);
    if (skip) {
      if (structural.size > 0) this.skipped(pageId, skip, structural.size);
      return; // nothing becomes known: the next frame inside the table asks again
    }
    const schema = this.schemaOf();
    const applyOpts = (this.applyOpts ??= applyOptionsFor(schema, true));
    const now = this.now();
    const work: Array<{ table: Y.XmlElement; plan: TablePadPlan; s: TableState }> = [];
    let structs = 0;
    let children = 0;
    for (const table of targets) {
      if (!isVisible(table)) continue;
      const s = this.tableState(table);
      if (now < s.pausedUntil) {
        if (structural.has(table)) this.skipped(pageId, 'paused', 1); // typing inside it is not worth a line
        continue;
      }
      const shape = yTableShape(table);
      this.stats.shapes++;
      if (structural.has(table) && this.duplicate(table, shape, s, pageId, trigger, now) && now < s.pausedUntil) continue;
      const plan = planTablePad(table, { schema, maxBuildCells: this.maxBuildCells, onBuild: this.onBuild }, shape);
      if (!plan) {
        s.known = true;
        continue;
      }
      const extent = extentAfter(table, shape, plan);
      if (extent.width > COLLAB_LIMITS.tableWidth || extent.rows > COLLAB_LIMITS.tableRows || extent.width * extent.rows > COLLAB_LIMITS.tableCells) {
        s.known = true; // stable until the next structural change
        this.skipped(pageId, 'limits', 1);
        continue;
      }
      structs += padStructCost(plan, applyOpts);
      children = Math.max(children, extent.longestRow);
      work.push({ table, plan, s });
    }
    if (work.length === 0) return;
    if (this.guard && !this.guard.padAdmits(live, structs, children)) {
      for (const w of work) w.s.known = true;
      this.skipped(pageId, 'cap', work.length);
      return;
    }
    const origin = { source: 'local' as const, context: trigger.context };
    this.padOrigins.add(origin);
    let cells = 0;
    let attrs = 0;
    let built = false;
    const paddedRows = new Map<Y.XmlElement, Set<Y.XmlElement>>();
    state.padding = true;
    const write = () =>
      live.transact(() => {
        for (const w of work) {
          let plan: TablePadPlan | null = w.plan;
          const rows = new Set<Y.XmlElement>();
          paddedRows.set(w.table, rows);
          for (let round = 0; plan && round < PAD_ROUNDS; round++) {
            const r = applyTablePad(w.table, plan, applyOpts);
            for (const row of r.rows) rows.add(row);
            cells += r.cells;
            attrs += r.attrs;
            built ||= plan.built;
            // a missing-only plan is complete in one round (each pad cell fills the slot after its row's last cell):
            // only a collision or overlong-rowspan fix can leave a problem the next build sees (#1020)
            if ((r.cells === 0 && r.attrs === 0) || !plan.built || plan.fixes.length === 0) break;
            plan = planTablePad(w.table, { schema, maxBuildCells: this.maxBuildCells, onBuild: this.onBuild });
          }
          w.s.known = true;
        }
      }, origin);
    try {
      if (this.guard) this.guard.blameServerWrite(live, trigger.user, write);
      else write();
    } finally {
      state.padding = false;
    }
    this.record(paddedRows, now);
    this.stats.pads++;
    this.stats.cells += cells;
    this.stats.attrs += attrs;
    this.info.warn('COLLAB_TABLE_PAD', () =>
      `COLLAB_TABLE_PAD ${JSON.stringify({ pageId, trigger: trigger.kind, tables: work.length, cells, attrs, built })}`,
    );
  }

  /**
   * Remember each table's pad for the duplicate detector: its rows, the rows it left alone, and the padded rows' cells
   * right after it. O(rows + padded-row cells) per pad, never O(client ids); at most PAD_RECORDS per table.
   */
  private record(paddedRows: Map<Y.XmlElement, Set<Y.XmlElement>>, now: number): void {
    for (const [table, padded] of paddedRows) {
      if (padded.size === 0) continue;
      const cells = new WeakSet<object>();
      let cellCount = 0;
      for (const row of padded) {
        // toArray, never get(i): a Y.XmlElement has no search marker, so get(i) walks from the start (quadratic)
        for (const cell of row.toArray()) {
          if (cell && typeof cell === 'object') {
            cells.add(cell);
            cellCount++;
          }
        }
      }
      const others = (table.toArray() as Y.XmlElement[]).filter((row) => !padded.has(row));
      const s = this.tableState(table);
      s.records = s.records.filter((rec) => now - rec.at < PAD_DUPLICATE_WINDOW_MS);
      s.records.push({ padded, others, cells, cellCount, at: now });
      if (s.records.length > PAD_RECORDS) s.records.shift();
    }
  }

  /** What the duplicate detector holds for `table` (specs and diagnostics): records and the entries they keep. */
  recordFootprint(table: Y.XmlElement): { records: number; entries: number } {
    const records = this.tables.get(table)?.records ?? [];
    let entries = 0;
    for (const rec of records) entries += rec.padded.size + rec.others.length + rec.cellCount;
    return { records: records.length, entries };
  }

  /**
   * The duplicate signature on a structural change, checked against each remembered pad (newest first): a row the pad
   * padded is now wider than every row it left alone that is still in the table, its surplus whole empty single-span
   * cells at its end, and it holds an empty cell another client inserted after the pad (one the record does not hold).
   * Consumes the matching record; true when one matched.
   */
  private duplicate(table: Y.XmlElement, shape: YTableShape, s: TableState, pageId: string | undefined, trigger: Trigger, now: number): boolean {
    s.records = s.records.filter((rec) => now - rec.at < PAD_DUPLICATE_WINDOW_MS);
    if (s.records.length === 0) return false;
    const rows = table.toArray() as Y.XmlElement[];
    const index = new Map<Y.XmlElement, number>();
    rows.forEach((row, r) => index.set(row, r));
    const own = table.doc?.clientID ?? -1;
    let dupRows = 0;
    let surplus = 0;
    for (let k = s.records.length - 1; k >= 0 && dupRows === 0; k--) {
      const rec = s.records[k];
      let others = -1;
      for (const row of rec.others) {
        const r = index.get(row);
        if (r !== undefined) others = Math.max(others, shape.widths[r]);
      }
      if (others < 0) continue;
      for (const row of rec.padded) {
        const r = index.get(row);
        if (r === undefined) continue;
        const extra = shape.widths[r] - others;
        if (extra <= 0 || !emptyTail(row, extra) || !foreignEmptyCellSince(row, rec.cells, own)) continue;
        dupRows++;
        surplus = Math.max(surplus, extra);
      }
      if (dupRows > 0) s.records.splice(k, 1);
    }
    if (dupRows === 0) return false;
    this.stats.duplicates++;
    s.dupes = s.dupes.filter((t) => now - t < PAD_DUPLICATE_WINDOW_MS);
    s.dupes.push(now);
    const table_ = tableId(table);
    this.warnings.warn('COLLAB_TABLE_PAD_DUPLICATE', () =>
      `COLLAB_TABLE_PAD_DUPLICATE ${JSON.stringify({ pageId, table: table_, rows: dupRows, surplus, trigger: trigger.kind, count: s.dupes.length })}`,
    );
    if (s.dupes.length >= PAD_DUPLICATES_TO_PAUSE) {
      s.pausedUntil = now + PAD_PAUSE_MS;
      s.dupes = [];
      this.warnings.warn('COLLAB_TABLE_PAD_LOOP', () =>
        `COLLAB_TABLE_PAD_LOOP ${JSON.stringify({ pageId, table: table_, pausedMs: PAD_PAUSE_MS })}`,
      );
    }
    return true;
  }

  private skipped(pageId: string | undefined, reason: PadSkipReason, tables: number): void {
    this.stats.skips++;
    this.lastSkip = reason;
    this.warnings.warn('COLLAB_TABLE_PAD_SKIPPED', () => `COLLAB_TABLE_PAD_SKIPPED ${JSON.stringify({ pageId, reason, tables })}`);
  }
}

/**
 * The tables `tr` touched: `structural` gets each table whose rows or cells were inserted or deleted (Yjs records the
 * parent of every deleted struct in `tr.changed` too), whose cell spans were set, and each table inserted whole;
 * `typed` (when given) each table any other change happened inside. O(changed types), plus O(new structs) when an
 * element's children changed.
 */
function collectTables(tr: Y.Transaction, structural: (table: Y.XmlElement) => void, typed: ((table: Y.XmlElement) => void) | null): void {
  let childrenChanged = false;
  for (const [type, keys] of tr.changed) {
    // A child list changed (a text's own changes aside). The root may still be a plain AbstractType on a live document
    // nothing has called `getXmlFragment` on yet.
    if (keys.has(null) && !(type instanceof Y.Text)) childrenChanged = true;
    if (type instanceof Y.XmlElement) {
      const name = type.nodeName;
      if ((name === 'table' || name === 'tableRow') && keys.has(null)) {
        const table = enclosingTable(type);
        if (table) structural(table);
        continue;
      }
      if ((name === 'tableCell' || name === 'tableHeader') && (keys.has('colspan') || keys.has('rowspan'))) {
        const table = enclosingTable(type);
        if (table) structural(table);
        continue;
      }
    }
    if (typed) {
      const table = tableAbove(type);
      if (table) typed(table);
    }
  }
  if (!childrenChanged || !typed) return; // a new table is unknown to every other writer anyway
  // Tables inserted whole (a paste, an API append): new types are never in `tr.changed`.
  const store = tr.doc.store;
  for (const [client, after] of tr.afterState) {
    const before = tr.beforeState.get(client) ?? 0;
    if (after <= before) continue;
    const structs = store.clients.get(client);
    if (!structs) continue;
    for (let i = Y.findIndexSS(structs, before); i < structs.length; i++) {
      const s = structs[i];
      if (s.id.clock >= after) break;
      if (s instanceof Y.Item && !s.deleted && s.content instanceof Y.ContentType) {
        const type = s.content.type;
        if (type instanceof Y.XmlElement && type.nodeName === 'table') structural(type);
      }
    }
  }
}

/** The nearest table `type` sits in (any depth: a paragraph in a cell, a text in it), or null. */
function tableAbove(type: Y.AbstractType<any>): Y.XmlElement | null {
  let t: Y.AbstractType<any> | null = type;
  for (let depth = 0; t && depth <= COLLAB_LIMITS.elementDepth; depth++) {
    if (t instanceof Y.XmlElement && t.nodeName === 'table') return t;
    t = t._item ? (t._item.parent as Y.AbstractType<any>) : null;
  }
  return null;
}

function isVisible(type: Y.AbstractType<any>): boolean {
  if (type.doc === null) return false;
  for (let t = type; t._item !== null; t = t._item.parent as Y.AbstractType<any>) if (t._item.deleted) return false;
  return true;
}

/** The table's extent once `plan` is written (an upper bound: every add widens its row). */
function extentAfter(table: Y.XmlElement, shape: YTableShape, plan: TablePadPlan): { width: number; rows: number; longestRow: number } {
  const added = new Map<number, number>();
  for (const a of plan.adds) added.set(a.row, (added.get(a.row) ?? 0) + a.n);
  let width = 0;
  let longestRow = 0;
  const rows = table.toArray();
  shape.widths.forEach((w, r) => {
    const n = added.get(r) ?? 0;
    width = Math.max(width, w + n);
    longestRow = Math.max(longestRow, ((rows[r] as Y.XmlElement | undefined)?.length ?? 0) + n);
  });
  return { width, rows: shape.widths.length, longestRow };
}

/** The last cells of `row` covering exactly `columns` columns are empty single-span cells. */
function emptyTail(row: Y.XmlElement, columns: number): boolean {
  let covered = 0;
  const cells = row.toArray(); // never get(i): it walks from the start
  for (let i = cells.length - 1; i >= 0 && covered < columns; i--) {
    const cell = cells[i];
    if (!isEmptyCell(cell)) return false;
    const el = cell as Y.XmlElement;
    if (ySpanOf(el.getAttribute('colspan')) !== 1 || ySpanOf(el.getAttribute('rowspan')) !== 1) return false;
    covered++;
  }
  return covered === columns;
}

/** `row` holds an empty cell a client other than `own` inserted after the pad that recorded `before` (another writer's pad cell). */
function foreignEmptyCellSince(row: Y.XmlElement, before: WeakSet<object>, own: number): boolean {
  for (const cell of row.toArray() as Y.XmlElement[]) { // never get(i): it walks from the start
    if (!cell || before.has(cell)) continue;
    const id = (cell as { _item?: Y.Item | null })._item?.id;
    if (!id || id.client === own) continue;
    if (isEmptyCell(cell)) return true;
  }
  return false;
}

const tableId = (table: Y.XmlElement): string => (table._item ? `${table._item.id.client}:${table._item.id.clock}` : 'root');
const pageIdOf = (live: { name?: string }): string | undefined => live.name?.replace(/^page\./, '');
