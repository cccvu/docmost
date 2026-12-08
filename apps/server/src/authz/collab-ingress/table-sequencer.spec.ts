import * as Y from 'yjs';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { TableMap } from '@tiptap/pm/tables';
import { yXmlFragmentToProsemirrorJSON } from '@tiptap/y-tiptap';
import { isTransactionOrigin } from '@hocuspocus/server';
import { yTableShape } from '@docmost/editor-ext';
import { serverSchema } from '../page-write/prelim-content';
import { COLLAB_LIMITS } from './content-rules';
import { markCompacting, markPageFull } from '../page-write/compaction-registry';
import { markRowCovered } from '../page-write/reconcile-store';
import { attachReplicaLog } from './exact-replica-registry';
import { bindCollabDrain } from './collab-drain-state';
import { syncFrame } from './collab-ingress.testkit';
import { strictOrderDiff } from './order-parity';
import { SocketLimitLog } from './socket-limit-log';
import { CollabUpdateGuard, USER_COLLAB_CPU_BURST_MS, type GuardDocument } from './update-guard';
import {
  PAD_DUPLICATE_WINDOW_MS,
  PAD_PAUSE_MS,
  TableSequencer,
  withDirectWriteTablePad,
  type TableSequencerLease,
} from './table-sequencer';
import {
  applyFrame,
  clientEdit,
  contentDeletes,
  fakeConnection,
  liveDoc,
  pageUpdate,
  rowLengths,
  square,
  tablesOf,
  textsOf,
  yCell,
  yRow,
  type FakeConnection,
  type LiveDoc,
  type TableSpec,
} from './table-sequencer.testkit';

/**
 * #999: the server table sequencer on a live document, frames applied as Hocuspocus 4.7.1 applies them (one
 * transaction, the connection as origin). The real-Hocuspocus paths (store atomicity, the old-writer cap, API writes)
 * are in table-sequencer.hocuspocus.spec.ts.
 */
const schema = serverSchema();
const problemsOf = (live: Y.Doc, index = 0) => {
  const node = schema.nodeFromJSON(yXmlFragmentToProsemirrorJSON(live.getXmlFragment('default')));
  const tables: ReturnType<typeof TableMap.get>[] = [];
  node.descendants((n) => {
    if (n.type.name === 'table') tables.push(TableMap.get(n));
    return n.type.name !== 'table';
  });
  return tables[index].problems;
};
const rectangular = (live: Y.Doc, index = 0) => problemsOf(live, index) === null;

type Setup = {
  live: LiveDoc;
  seq: TableSequencer;
  logs: string[];
  clock: { t: number };
  a: FakeConnection;
  b: FakeConnection;
  guard?: CollabUpdateGuard;
};
function setup(tables: TableSpec[], opts: { lease?: TableSequencerLease; guard?: CollabUpdateGuard; maxBuildCells?: number } = {}): Setup {
  const live = liveDoc(pageUpdate(...tables));
  const logs: string[] = [];
  const clock = { t: 1_000 };
  const seq = new TableSequencer({
    guard: opts.guard ?? null,
    lease: opts.lease,
    logger: { log: (m) => logs.push(m), warn: (m) => logs.push(m) },
    now: () => clock.t,
    maxBuildCells: opts.maxBuildCells,
  });
  seq.install(live);
  const a = fakeConnection('alice');
  const b = fakeConnection('bob');
  live.connections.push(a, b);
  return { live, seq, logs, clock, a, b, guard: opts.guard };
}
/** A frame adding a row of `cells` cells to table `t` (a client that saw fewer columns). */
const addRow = (live: Y.Doc, t: number, cells: number, prefix = 'r') => clientEdit(live, (ts) => ts[t].insert(ts[t].length, [yRow(cells, prefix)]));
const addColumn = (live: Y.Doc, t: number, prefix = 'k') =>
  clientEdit(live, (ts) => ts[t].toArray().forEach((r, i) => (r as Y.XmlElement).insert((r as Y.XmlElement).length, [yCell(`${prefix}${i}`)])));
const deleteLastColumn = (live: Y.Doc, t: number) =>
  clientEdit(live, (ts) => ts[t].toArray().forEach((r) => (r as Y.XmlElement).delete((r as Y.XmlElement).length - 1, 1)));
const typeInto = (live: Y.Doc, t: number, text = '!') =>
  clientEdit(live, (ts) => {
    const cell = (ts[t].get(0) as Y.XmlElement).get(0) as Y.XmlElement;
    const p = cell.get(0) as Y.XmlElement;
    (p.get(0) as Y.XmlText).insert(0, text);
  });
const tokens = (logs: string[], token: string) => logs.filter((l) => l.startsWith(`${token} `)).map((l) => JSON.parse(l.slice(l.indexOf('{'))));

describe('#999 table sequencer: pads after a connection frame, insert-only', () => {
  it('a frame that leaves a table ragged is followed by one pad transaction: rectangular, no node or text deleted', () => {
    const s = setup([square(3)]);
    const origins: unknown[] = [];
    let padDeletes = -1;
    s.live.on('afterTransaction', (tr: Y.Transaction) => {
      origins.push(tr.origin);
      if (isTransactionOrigin(tr.origin) && tr.origin.source === 'local') padDeletes = contentDeletes(tr);
    });
    applyFrame(s.live, addRow(s.live, 0, 2), s.a);
    // the frame, then the pad: origin local, the frame's connection context (store attribution), store hooks on
    expect(origins).toHaveLength(2);
    expect(origins[1]).toEqual({ source: 'local', context: s.a.context });
    expect(rectangular(s.live)).toBe(true);
    expect(rowLengths(tablesOf(s.live)[0])).toEqual([3, 3, 3, 3]);
    expect(s.seq.stats).toMatchObject({ pads: 1, cells: 1 });
    expect(padDeletes).toBe(0);
    expect(textsOf(tablesOf(s.live)[0])).toEqual([...square(3).flat(), 'r0', 'r1']);
    expect(tokens(s.logs, 'COLLAB_TABLE_PAD')).toEqual([expect.objectContaining({ trigger: 'connection', tables: 1, cells: 1 })]);
  });

  it('only connection frames trigger: a local, redis or unmarked write is not padded', () => {
    const s = setup([square(3)]);
    for (const origin of [null, { source: 'local', context: {} }, { source: 'redis' }]) Y.applyUpdate(s.live, addRow(s.live, 0, 2), origin);
    expect(s.seq.stats.pads).toBe(0);
    expect(rectangular(s.live)).toBe(false);
  });

  it('never at load: a document loaded ragged is left alone until a frame touches the table', () => {
    const s = setup([[['a', 'b', 'c'], ['d']]]);
    expect(s.seq.stats.shapes).toBe(0);
    expect(rectangular(s.live)).toBe(false);
    applyFrame(s.live, typeInto(s.live, 0), s.a); // the first edit inside it
    expect(rectangular(s.live)).toBe(true);
  });
});

describe('#999 table sequencer: affected tables only', () => {
  it('a structural frame on 1 of 50 tables runs one shape pass and builds exactly that table', () => {
    const s = setup(Array.from({ length: 50 }, (_, i) => square(3, `t${i}.`)));
    applyFrame(s.live, addRow(s.live, 17, 2), s.a);
    expect(s.seq.stats).toMatchObject({ shapes: 1, builds: 1, pads: 1 });
    expect(rectangular(s.live, 17)).toBe(true);
  });

  it('typing in a known-rectangular table runs no shape pass and builds nothing', () => {
    const s = setup(Array.from({ length: 50 }, (_, i) => square(3, `t${i}.`)));
    applyFrame(s.live, typeInto(s.live, 3), s.a); // first edit inside: one cheap pass, found rectangular
    expect(s.seq.stats).toMatchObject({ shapes: 1, builds: 0 });
    for (let i = 0; i < 20; i++) applyFrame(s.live, typeInto(s.live, 3, `${i}`), s.a);
    expect(s.seq.stats).toMatchObject({ shapes: 1, builds: 0, pads: 0 });
    // a structural change forgets it: the next typing there asks again
    applyFrame(s.live, addColumn(s.live, 3), s.b);
    expect(s.seq.stats.shapes).toBe(2);
    applyFrame(s.live, typeInto(s.live, 3), s.a);
    expect(s.seq.stats.shapes).toBe(2); // the structural frame's own pass already found it rectangular
  });

  it('a structural change by another writer (an API reconcile) also forgets what was known', () => {
    const s = setup([square(3)]);
    applyFrame(s.live, typeInto(s.live, 0), s.a);
    expect(s.seq.stats.shapes).toBe(1);
    Y.applyUpdate(s.live, addRow(s.live, 0, 1), { source: 'local', context: {} }); // ragged, not padded (not a trigger)
    applyFrame(s.live, typeInto(s.live, 0), s.a);
    expect(s.seq.stats.shapes).toBe(2);
    expect(rectangular(s.live)).toBe(true);
  });

  it('a table pasted whole is a structural change of that table', () => {
    const s = setup([square(2)]);
    const paste = clientEdit(s.live, (_ts, doc) => {
      const t = new Y.XmlElement('table');
      t.insert(0, [yRow(3, 'p'), yRow(1, 'q')]);
      doc.getXmlFragment('default').insert(1, [t]);
    });
    applyFrame(s.live, paste, s.a);
    expect(s.seq.stats).toMatchObject({ shapes: 1, pads: 1, cells: 2 });
    expect(rectangular(s.live, 1)).toBe(true);
  });
});

describe('#999 table sequencer: the size rule', () => {
  it('a table over the build bound is padded from the shape pass alone: no ProseMirror build', () => {
    const big: TableSpec = Array.from({ length: 60 }, () => Array.from({ length: 10 }, () => ''));
    const s = setup([big], { maxBuildCells: 500 });
    applyFrame(s.live, addRow(s.live, 0, 4), s.a);
    expect(s.seq.stats).toMatchObject({ shapes: 1, builds: 0, pads: 1, cells: 6 });
    expect(rectangular(s.live)).toBe(true);
  });
});

describe('#999 table sequencer: every skip', () => {
  const ragged = (s: Setup) => {
    applyFrame(s.live, addRow(s.live, 0, 1), s.a);
    return s.seq.stats.pads === 0 && !rectangular(s.live);
  };

  it('control: the same frame is padded when nothing holds it back', () => {
    const s = setup([square(3)]);
    expect(ragged(s)).toBe(false);
  });

  it('wedged live', () => {
    const s = setup([square(3)]);
    // a listener ahead of the sequencer's leaves what a wedged cleanup leaves behind (Yjs itself never emits
    // afterAllTransactions then: this proves the sequencer's own check)
    const fresh = liveDoc(pageUpdate(square(3)));
    const cleanups = (fresh as unknown as { _transactionCleanups: unknown[] })._transactionCleanups;
    let wedged = false;
    fresh.on('afterAllTransactions', () => {
      if (wedged) (fresh as unknown as { _transactionCleanups: unknown[] })._transactionCleanups = [{}];
    });
    s.seq.install(fresh);
    fresh.connections.push(s.a);
    wedged = true;
    applyFrame(fresh, addRow(fresh, 0, 1), s.a);
    expect(s.seq.lastSkip).toBe('wedged');
    expect(s.seq.stats.pads).toBe(0);
    void cleanups;
  });

  it('the process drains (collabDraining)', () => {
    const s = setup([square(3)]);
    const instance = {};
    bindCollabDrain(instance, { draining: true });
    s.seq.setInstance(instance);
    expect(ragged(s)).toBe(true);
    expect(s.seq.lastSkip).toBe('draining');
  });

  it('closed for compaction', () => {
    const s = setup([square(3)]);
    markCompacting(s.live);
    expect(ragged(s)).toBe(true);
    expect(s.seq.lastSkip).toBe('compacting');
  });

  it('page-full', () => {
    const s = setup([square(3)]);
    markPageFull(s.live, true, null);
    expect(ragged(s)).toBe(true);
    expect(s.seq.lastSkip).toBe('page_full');
  });

  it('this node does not hold the lease (checked in the pad task)', () => {
    let held = true;
    const s = setup([square(3)], { lease: { holdsLease: () => held } });
    held = false;
    expect(ragged(s)).toBe(true);
    expect(s.seq.lastSkip).toBe('no_lease');
    held = true;
    applyFrame(s.live, typeInto(s.live, 0), s.a); // nothing became known while skipped: the next edit pads
    expect(rectangular(s.live)).toBe(true);
  });

  it('a writable connection without cccTables=1 is connected; a read-only one is not a writer', () => {
    const s = setup([square(3)]);
    s.live.connections.push(fakeConnection('old-reader', { capable: false, readOnly: true }));
    expect(ragged(s)).toBe(false); // a reader never pads
    const s2 = setup([square(3)]);
    s2.live.connections.push(fakeConnection('old-tab', { capable: false }));
    expect(ragged(s2)).toBe(true);
    expect(s2.seq.lastSkip).toBe('old_writer');
    s2.live.connections.pop(); // it left: the gate opens
    applyFrame(s2.live, typeInto(s2.live, 0), s2.a);
    expect(rectangular(s2.live)).toBe(true);
  });

  it('the pad would cross a structure cap (the guard’s cap rule)', () => {
    const guard = new CollabUpdateGuard({ logger: { warn: () => undefined }, limitLog: new SocketLimitLog({ warn: () => undefined }) });
    const s = setup([square(3)], { guard });
    jest.spyOn(guard, 'padAdmits').mockReturnValue(false);
    expect(ragged(s)).toBe(true);
    expect(s.seq.lastSkip).toBe('cap');
  });

  it('the table would exceed COLLAB_LIMITS', () => {
    // one row already past the width bound (only a pre-#781 row could be): a pad would widen the others to it
    const wide: TableSpec = [Array.from({ length: COLLAB_LIMITS.tableWidth + 1 }, () => ''), ['x']];
    const s = setup([wide], { maxBuildCells: 10 });
    applyFrame(s.live, addRow(s.live, 0, 1), s.a);
    expect(s.seq.lastSkip).toBe('limits');
    expect(s.seq.stats.pads).toBe(0);
  });
});

describe('#999 table sequencer: the cap rule itself', () => {
  it('padAdmits refuses a pad past the structs cap and admits one under it', () => {
    const live = liveDoc(pageUpdate(square(3))) as unknown as GuardDocument;
    markRowCovered(live, Y.encodeStateAsUpdate(live));
    const guard = new CollabUpdateGuard({ logger: { warn: () => undefined }, limitLog: new SocketLimitLog({ warn: () => undefined }), caps: { structs: 400 } });
    const c = { readOnly: false, webSocket: { close: jest.fn() }, context: { user: { id: 'u' } } };
    const update = clientEdit(live, (ts) => (((ts[0].get(0) as Y.XmlElement).get(0) as Y.XmlElement).get(0) as Y.XmlElement).insert(0, [new Y.XmlText()]));
    guard.check({ connection: c, document: live, update: syncFrame(update), context: c.context }); // builds the shadow
    const structs = guard.pageCounts(live)!.structs;
    expect(guard.padAdmits(live, 400 - structs, 3)).toBe(true);
    expect(guard.padAdmits(live, 401 - structs, 3)).toBe(false);
  });
});

describe('#999 table sequencer: the duplicate detector', () => {
  it('50 rounds of honest concurrent repairs never trip it (add-column/add-row, delete-column/add-row, merge/add-row)', () => {
    const s = setup([square(3)]);
    let padDeletes = 0;
    s.live.on('afterTransaction', (tr: Y.Transaction) => {
      if (isTransactionOrigin(tr.origin) && tr.origin.source === 'local') padDeletes += contentDeletes(tr);
    });
    for (let round = 0; round < 50; round++) {
      const t = tablesOf(s.live)[0];
      const width = yTableShape(t).width; // an editor's add-row writes one cell per column of the table
      const kind = round % 3;
      const tag = `R${round}.`;
      const row = addRow(s.live, 0, width, tag);
      let other: Uint8Array;
      if (kind === 0) other = addColumn(s.live, 0, `${tag}k`);
      else if (kind === 1 && width > 2) other = deleteLastColumn(s.live, 0);
      else {
        // a merge: the first two cells of row 0 become one colspan-2 cell (the second's content moved in)
        other = clientEdit(s.live, (ts) => {
          const r0 = ts[0].get(0) as Y.XmlElement;
          const first = r0.get(0) as Y.XmlElement;
          const second = r0.get(1) as Y.XmlElement;
          const cs = (first.getAttribute('colspan') as unknown as number) + (second.getAttribute('colspan') as unknown as number);
          first.setAttribute('colspan', cs as never);
          const moved = textsOf(second).join('');
          r0.delete(1, 1);
          first.insert(first.length, [((): Y.XmlElement => {
            const p = new Y.XmlElement('paragraph');
            const x = new Y.XmlText();
            x.insert(0, moved);
            p.insert(0, [x]);
            return p;
          })()]);
        });
      }
      const [first, second] = round % 2 ? [row, other] : [other, row];
      applyFrame(s.live, first, round % 2 ? s.a : s.b);
      applyFrame(s.live, second, round % 2 ? s.b : s.a);
      expect([round, rectangular(s.live)]).toEqual([round, true]);
      s.clock.t += 1_000;
    }
    expect(s.seq.stats.pads).toBeGreaterThan(10); // anti-vacuity: the races did need repairs
    expect(s.seq.stats.duplicates).toBe(0);
    expect(tokens(s.logs, 'COLLAB_TABLE_PAD_DUPLICATE')).toEqual([]);
    expect(padDeletes).toBe(0);
  });

  /** One episode of a second padder: a short row, the server pads it, and another writer had padded it too. */
  function secondPadderEpisode(s: Setup, round: number): void {
    const width = (tablesOf(s.live)[0].get(0) as Y.XmlElement).length;
    const shortRow = addRow(s.live, 0, width - 1, `D${round}.`);
    const base = new Y.Doc();
    Y.applyUpdate(base, Y.encodeStateAsUpdate(s.live));
    Y.applyUpdate(base, shortRow);
    applyFrame(s.live, shortRow, s.a); // the server pads it
    // the other padder pads the same row in its own copy (the way prosemirror-tables' fixTables does: an empty cell)
    const other = new Y.Doc();
    Y.applyUpdate(other, Y.encodeStateAsUpdate(base));
    other.transact(() => {
      const t = tablesOf(other)[0];
      const r = t.get(t.length - 1) as Y.XmlElement;
      const cell = new Y.XmlElement('tableCell');
      cell.setAttribute('colspan', 1 as never);
      cell.setAttribute('rowspan', 1 as never);
      cell.insert(0, [new Y.XmlElement('paragraph')]);
      r.insert(r.length, [cell]);
    });
    applyFrame(s.live, Y.encodeStateAsUpdate(other, Y.encodeStateVector(base)), s.b);
  }

  it('a second padder is logged DUPLICATE each time, still padded once (one empty column), and paused only at the 3rd within 10 min', () => {
    const s = setup([square(3)]);
    const table = tablesOf(s.live)[0];
    secondPadderEpisode(s, 1);
    expect(tokens(s.logs, 'COLLAB_TABLE_PAD_DUPLICATE')).toHaveLength(1);
    expect(rectangular(s.live)).toBe(true);
    expect(yWidth(table)).toBe(4); // one empty column, nothing stuck
    expect(s.seq.isPaused(table)).toBe(false);
    s.clock.t += 4 * 60_000;
    secondPadderEpisode(s, 2);
    expect(s.seq.isPaused(table)).toBe(false);
    s.clock.t += 4 * 60_000;
    secondPadderEpisode(s, 3);
    expect(tokens(s.logs, 'COLLAB_TABLE_PAD_DUPLICATE')).toHaveLength(3);
    expect(tokens(s.logs, 'COLLAB_TABLE_PAD_LOOP')).toEqual([expect.objectContaining({ pausedMs: PAD_PAUSE_MS })]);
    expect(s.seq.isPaused(table)).toBe(true);
    // paused: a ragged frame waits (skipped, logged)
    const padsBefore = s.seq.stats.pads;
    applyFrame(s.live, addRow(s.live, 0, 1, 'P'), s.a);
    expect(s.seq.stats.pads).toBe(padsBefore);
    expect(s.seq.lastSkip).toBe('paused');
    // ten quiet minutes later it lifts by itself, and the next edit inside pads
    s.clock.t += PAD_PAUSE_MS;
    expect(s.seq.isPaused(table)).toBe(false);
    applyFrame(s.live, typeInto(s.live, 0), s.a);
    expect(rectangular(s.live)).toBe(true);
  });

  /** An editor's add-column at the table end: one EMPTY cell per row it sees (prosemirror-tables' addColumn). */
  const addEmptyColumn = (live: Y.Doc, t: number) =>
    clientEdit(live, (ts) => ts[t].toArray().forEach((r) => (r as Y.XmlElement).insert((r as Y.XmlElement).length, [yCell('')])));

  it('honest add-column (empty cells) racing add-row, also after an undo left every old row padded, never trips it', () => {
    const s = setup([square(3)]);
    const table = tablesOf(s.live)[0];
    // A adds a column while B adds a row; the server pads B's row. A then undoes its column (residual 3): the server
    // pads every old row once.
    const row0 = addRow(s.live, 0, 3, 'B.');
    applyFrame(s.live, addEmptyColumn(s.live, 0), s.a);
    applyFrame(s.live, row0, s.b);
    applyFrame(
      s.live,
      clientEdit(s.live, (ts) => ts[0].toArray().slice(0, 3).forEach((r) => (r as Y.XmlElement).delete((r as Y.XmlElement).length - 1, 1))),
      s.a,
    );
    expect(rectangular(s.live)).toBe(true);
    for (let round = 0; round < 12; round++) {
      s.clock.t += 30_000;
      const width = yWidth(table);
      const row = addRow(s.live, 0, width, `R${round}.`);
      const col = addEmptyColumn(s.live, 0);
      const [first, second] = round % 2 ? [row, col] : [col, row];
      applyFrame(s.live, first, round % 2 ? s.b : s.a);
      applyFrame(s.live, second, round % 2 ? s.a : s.b);
      expect([round, rectangular(s.live), yWidth(table)]).toEqual([round, true, width + 1]);
    }
    expect(s.seq.stats.pads).toBeGreaterThan(6); // anti-vacuity: the races did need repairs
    expect(s.seq.stats.duplicates).toBe(0);
    expect(s.seq.isPaused(table)).toBe(false);
  });

  /** An editor's add-row: a row of EMPTY cells (prosemirror-tables' addRow). */
  const addEmptyRow = (live: Y.Doc, t: number, cells: number) =>
    clientEdit(live, (ts) => {
      const row = new Y.XmlElement('tableRow');
      row.insert(0, Array.from({ length: cells }, () => yCell('')));
      ts[t].insert(ts[t].length, [row]);
    });

  it.each([
    ['text', (live: Y.Doc, width: number, round: number) => addRow(live, 0, width, `R${round}.`)],
    ['empty', (live: Y.Doc, width: number) => addEmptyRow(live, 0, width)],
  ] as const)('a column delete racing the server\'s pad of a row (%s cells; the row is wider only by the server\'s own cell) is no duplicate', (_kind, makeRow) => {
    const s = setup([square(3)]);
    const table = tablesOf(s.live)[0];
    for (let round = 0; round < 4; round++) {
      s.clock.t += 30_000;
      const width = yWidth(table);
      const row = makeRow(s.live, width, round); // B saw `width` columns
      const col = addEmptyColumn(s.live, 0); // A adds one: B's row is now short
      applyFrame(s.live, col, s.a);
      // C has A's column but neither B's row nor the server's pad: it deletes the last column of the rows it sees
      const del = clientEdit(s.live, (ts) => ts[0].toArray().forEach((r) => (r as Y.XmlElement).delete((r as Y.XmlElement).length - 1, 1)));
      applyFrame(s.live, row, s.b); // the server pads B's row
      applyFrame(s.live, del, s.a); // B's row is now wider by the server's own empty cell
      expect([round, rectangular(s.live)]).toEqual([round, true]);
    }
    expect(s.seq.stats.pads).toBeGreaterThan(4); // anti-vacuity: both repairs ran every round
    expect(s.seq.stats.duplicates).toBe(0);
    expect(s.seq.isPaused(table)).toBe(false);
  });

  it('a sustained second padder (every short row, every round) is caught and paused by its 3rd duplicate', () => {
    const s = setup([square(3)]);
    const table = tablesOf(s.live)[0];
    /** The other writer pads every short row of `base` (live before the server's pad), as stock fixTables would. */
    const otherPads = (base: Y.Doc) => {
      const other = new Y.Doc();
      Y.applyUpdate(other, Y.encodeStateAsUpdate(base));
      other.transact(() => {
        const rows = tablesOf(other)[0].toArray() as Y.XmlElement[];
        const w = Math.max(...rows.map((r) => r.length));
        for (const r of rows) for (let i = r.length; i < w; i++) r.insert(r.length, [yCell('')]);
      });
      return Y.encodeStateAsUpdate(other, Y.encodeStateVector(base));
    };
    let frame = addRow(s.live, 0, 2, 'D');
    const widths: number[] = [];
    for (let round = 0; round < 8; round++) {
      const base = new Y.Doc();
      Y.applyUpdate(base, Y.encodeStateAsUpdate(s.live));
      Y.applyUpdate(base, frame);
      applyFrame(s.live, frame, round % 2 ? s.b : s.a);
      frame = otherPads(base);
      widths.push(yWidth(table));
      s.clock.t += 1_000;
    }
    expect(s.seq.stats.duplicates).toBe(3);
    expect(tokens(s.logs, 'COLLAB_TABLE_PAD_LOOP')).toHaveLength(1);
    expect(s.seq.isPaused(table)).toBe(true);
    expect(Math.max(...widths)).toBeLessThanOrEqual(6); // bounded: it stops growing once paused
  });

  it('retained detector state is O(padded-row cells), never O(client ids); expired records do not survive a later pad', () => {
    const s = setup(Array.from({ length: 40 }, () => square(2)));
    const tables = tablesOf(s.live);
    // 600 client ids on the page: each types one character into table 0 (not a connection frame: no pad, no record)
    for (let i = 0; i < 600; i++) Y.applyUpdate(s.live, typeInto(s.live, 0, 'x'));
    expect(s.live.store.clients.size).toBeGreaterThan(600);
    for (let round = 0; round < 6; round++) {
      for (let t = 0; t < tables.length; t++) applyFrame(s.live, addRow(s.live, t, yWidth(tables[t]) - 1, `T${t}.${round}.`), s.a);
      s.clock.t += 1_000;
    }
    expect(s.seq.stats.pads).toBeGreaterThanOrEqual(6 * tables.length); // anti-vacuity: every round padded every table
    for (const table of tables) {
      const rows = table.toArray() as Y.XmlElement[];
      const cells = rows.reduce((n, r) => n + r.length, 0);
      const { records, entries } = s.seq.recordFootprint(table);
      expect(records).toBeLessThanOrEqual(4);
      expect(entries).toBeLessThanOrEqual(4 * (rows.length + cells)); // the table's own size, whatever the client count
    }
    s.clock.t += PAD_DUPLICATE_WINDOW_MS;
    applyFrame(s.live, addRow(s.live, 0, yWidth(tables[0]) - 1, 'late.'), s.a);
    expect(s.seq.recordFootprint(tables[0]).records).toBe(1);
  });

  it('walks rows with toArray, never get(i) (a Y.XmlElement has no search marker: get(i) is O(i), a loop is quadratic)', () => {
    const src = readFileSync(join(__dirname, 'table-sequencer.ts'), 'utf8');
    expect(src).not.toMatch(/\.get\(\s*i\s*\)/);
    expect(src).toMatch(/row\.toArray\(\)/); // anti-vacuity: the row walks exist
  });

  it('duplicates spread wider than the window never pause', () => {
    const s = setup([square(3)]);
    const table = tablesOf(s.live)[0];
    for (let i = 0; i < 6; i++) {
      secondPadderEpisode(s, i);
      s.clock.t += PAD_DUPLICATE_WINDOW_MS / 2 + 1;
    }
    expect(tokens(s.logs, 'COLLAB_TABLE_PAD_DUPLICATE')).toHaveLength(6);
    expect(s.seq.isPaused(table)).toBe(false);
  });

  /** A copy of `live` as it is now (a client that has seen exactly this much). */
  const snapshot = (live: Y.Doc) => {
    const doc = new Y.Doc();
    Y.applyUpdate(doc, Y.encodeStateAsUpdate(live));
    return doc;
  };
  /** What `doc` changed since `base`, as the frame its client would send. */
  const since = (doc: Y.Doc, base: Y.Doc) => Y.encodeStateAsUpdate(doc, Y.encodeStateVector(base));

  it('#1020: an older remembered pad is still checked (a second padder of a row the server padded two pads ago)', () => {
    const s = setup([square(3)]);
    const table = tablesOf(s.live)[0];
    const rowX = addRow(s.live, 0, 2, 'X');
    const base = snapshot(s.live);
    Y.applyUpdate(base, rowX);
    applyFrame(s.live, rowX, s.a); // the server pads row X (record 1)
    applyFrame(s.live, addRow(s.live, 0, 2, 'Y'), s.a); // then row Y (record 2)
    expect(s.seq.recordFootprint(table).records).toBe(2);
    // another writer pads row X in its own copy, from before the server's pad
    base.transact(() => {
      const x = tablesOf(base)[0].get(3) as Y.XmlElement;
      x.insert(x.length, [yCell('')]);
    });
    applyFrame(s.live, since(base, snapshot(s.live)), s.b);
    expect(s.seq.stats.duplicates).toBe(1);
    expect(tokens(s.logs, 'COLLAB_TABLE_PAD_DUPLICATE')).toEqual([expect.objectContaining({ rows: 1, surplus: 1 })]);
    expect(rectangular(s.live)).toBe(true);
  });

  it('#1020: a pad drops the remembered pads that expired, even when no structural change checked them', () => {
    const s = setup([square(3)]);
    const table = tablesOf(s.live)[0];
    applyFrame(s.live, addRow(s.live, 0, 2), s.a); // a pad: one record
    expect(s.seq.recordFootprint(table).records).toBe(1);
    s.clock.t += PAD_DUPLICATE_WINDOW_MS;
    // ragged again by a writer that is no trigger (an API reconcile): the detector never looks at it
    Y.applyUpdate(s.live, addRow(s.live, 0, 1), { source: 'local', context: {} });
    applyFrame(s.live, typeInto(s.live, 0), s.a); // typing inside pads it (no duplicate check: not structural)
    expect(s.seq.stats.pads).toBe(2);
    expect(rectangular(s.live)).toBe(true);
    expect(s.seq.recordFootprint(table).records).toBe(1); // only the new pad's
  });

  it('#1020: the server\'s own later pad cell in a row is never another writer\'s (a column delete after two pads of one row)', () => {
    const s = setup([square(3)]);
    const table = tablesOf(s.live)[0];
    const initial = snapshot(s.live);
    applyFrame(s.live, addRow(s.live, 0, 2, 'X'), s.a); // the server pads row X (record 1 holds its cells)
    // B, from before row X, adds an empty column to the rows it sees: row X is short again
    const b = snapshot(initial);
    b.transact(() => tablesOf(b)[0].toArray().forEach((r) => (r as Y.XmlElement).insert((r as Y.XmlElement).length, [yCell('')])));
    applyFrame(s.live, since(b, initial), s.b); // the server pads row X again (record 2): a cell record 1 never saw
    expect(s.seq.recordFootprint(table).records).toBe(2);
    // C, with B's column but not row X, deletes the last column: row X is now wider only by the server's own cell
    const c = snapshot(b);
    c.transact(() => tablesOf(c)[0].toArray().forEach((r) => (r as Y.XmlElement).delete((r as Y.XmlElement).length - 1, 1)));
    applyFrame(s.live, since(c, b), s.a);
    expect(s.seq.stats.duplicates).toBe(0);
    expect(tokens(s.logs, 'COLLAB_TABLE_PAD_DUPLICATE')).toEqual([]);
    expect(rectangular(s.live)).toBe(true);
  });

  it('#1020: a matched pad is consumed: a later structural change never counts it again, even when the pad after it was skipped', () => {
    const guard = new CollabUpdateGuard({ logger: { warn: () => undefined }, limitLog: new SocketLimitLog({ warn: () => undefined }) });
    const s = setup([square(3)], { guard });
    const admits = jest.spyOn(guard, 'padAdmits').mockReturnValueOnce(true).mockReturnValue(false);
    secondPadderEpisode(s, 1); // the server pads the short row; the other padder's pad is a duplicate; no pad after it
    expect(s.seq.stats).toMatchObject({ pads: 1, duplicates: 1 });
    expect(s.seq.lastSkip).toBe('cap');
    applyFrame(s.live, addRow(s.live, 0, yWidth(tablesOf(s.live)[0]), 'L'), s.a); // a later structural frame
    expect(s.seq.stats.duplicates).toBe(1);
    expect(admits).toHaveBeenCalledTimes(3); // anti-vacuity: the later frame reached the plan
  });
});

const yWidth = (t: Y.XmlElement) => Math.max(...rowLengths(t));

describe('#1020 table sequencer: one build per spanning table, a failed pad, a deleted table', () => {
  it('a missing-only pad of a spanning table builds the table once: a second build would find nothing', () => {
    const s = setup([[[{ t: 'a', cs: 2 }, 'b'], ['c', 'd', 'e']]]);
    applyFrame(s.live, addRow(s.live, 0, 2), s.a);
    expect(s.seq.stats).toMatchObject({ shapes: 1, builds: 1, pads: 1, cells: 1 });
    expect(rectangular(s.live)).toBe(true);
  });

  it('a collision fix still re-plans (the next problem only a build sees)', () => {
    // row 1's colspan-2 cell runs into the cell row 0 carries down at column 1
    const s = setup([[['x', { t: 'y', rs: 2 }], ['w', 'v']]]);
    applyFrame(s.live, clientEdit(s.live, (ts) => {
      const r1 = ts[0].get(1) as Y.XmlElement;
      r1.delete(1, 1);
      (r1.get(0) as Y.XmlElement).setAttribute('colspan', 2 as never);
    }), s.a);
    expect(s.seq.stats.builds).toBeGreaterThanOrEqual(2);
    expect(rectangular(s.live)).toBe(true);
  });

  it('a pad that throws stays inside the Yjs listener, and the next ragged frame is padded (the padding flag is reset)', () => {
    const guard = new CollabUpdateGuard({ logger: { warn: () => undefined }, limitLog: new SocketLimitLog({ warn: () => undefined }) });
    const s = setup([square(3)], { guard });
    jest.spyOn(guard, 'blameServerWrite').mockImplementationOnce(() => {
      throw new Error('pad failed');
    });
    expect(() => applyFrame(s.live, addRow(s.live, 0, 2, 'F'), s.a)).not.toThrow();
    expect(textsOf(tablesOf(s.live)[0])).toEqual(expect.arrayContaining(['F0', 'F1'])); // the frame applied
    expect(s.seq.stats.pads).toBe(0);
    applyFrame(s.live, addRow(s.live, 0, 2, 'G'), s.a);
    expect(s.seq.stats.pads).toBe(1);
    expect(rectangular(s.live)).toBe(true);
  });

  it('a table a later transaction of the same batch deleted is skipped: no shape pass, no pad', () => {
    const s = setup([[['a', 'b', 'c'], ['d']]]); // stored ragged
    // a frame adds a row to the table; a write it set off before the batch ends (a nested transaction) deletes the table
    let once = true;
    s.live.on('afterTransaction', (tr: Y.Transaction) => {
      if (!once || !isTransactionOrigin(tr.origin) || tr.origin.source !== 'connection') return;
      once = false;
      s.live.transact(() => s.live.getXmlFragment('default').delete(0, 1), { source: 'local', context: {} });
    });
    let batched = 0;
    s.live.on('afterAllTransactions', (_d: Y.Doc, trs: Y.Transaction[]) => (batched = trs.length));
    applyFrame(s.live, addRow(s.live, 0, 1, 'z'), s.a);
    expect(batched).toBe(2); // anti-vacuity: one batch, the frame's transaction then the delete
    expect(tablesOf(s.live)).toHaveLength(0);
    expect(s.seq.stats).toMatchObject({ shapes: 0, pads: 0 });
    expect(tokens(s.logs, 'COLLAB_TABLE_PAD')).toEqual([]);
  });
});

describe('#999 table sequencer: API writes', () => {
  it('a direct write is padded in the same task; the same local transaction outside it is not', () => {
    const s = setup([square(2)]);
    const write = addRow(s.live, 0, 1);
    const origin = { source: 'local', context: { user: { id: 'api' } } };
    withDirectWriteTablePad(s.live, () => Y.applyUpdate(s.live, write, origin));
    expect(rectangular(s.live)).toBe(true);
    expect(tokens(s.logs, 'COLLAB_TABLE_PAD')).toEqual([expect.objectContaining({ trigger: 'api' })]);
    const s2 = setup([square(2)]);
    Y.applyUpdate(s2.live, addRow(s2.live, 0, 1), origin);
    expect(rectangular(s2.live)).toBe(false);
  });
});

describe('#999 table sequencer and the update guard', () => {
  function guarded(cpuNow?: () => number) {
    const live = liveDoc(pageUpdate(square(3))) as LiveDoc & GuardDocument;
    const bytes = Y.encodeStateAsUpdate(live);
    attachReplicaLog(live, bytes);
    markRowCovered(live, bytes);
    const guard = new CollabUpdateGuard({
      mode: 'enforce',
      logger: { warn: () => undefined },
      limitLog: new SocketLimitLog({ warn: () => undefined }),
      cpuNow,
      schedule: () => ({ cancel: () => undefined }),
    });
    const seq = new TableSequencer({ guard, logger: { log: () => undefined, warn: () => undefined } });
    seq.install(live);
    const conn = (id: string) => ({ ...fakeConnection(id), webSocket: { close: jest.fn() } });
    const check = (c: ReturnType<typeof conn>, update: Uint8Array) =>
      guard.check({ connection: c, document: live, update: syncFrame(update), context: c.context });
    return { live, guard, seq, conn, check };
  }

  it('the exact shadow strict-equals live after a frame and its pad', () => {
    const g = guarded();
    const a = g.conn('alice');
    g.live.connections.push(a);
    const update = addRow(g.live, 0, 1);
    g.check(a, update);
    applyFrame(g.live, update, a);
    expect(g.seq.stats.pads).toBe(1);
    expect(strictOrderDiff(g.guard.shadowOf(g.live)!, g.live)).toBeNull();
  });

  it('a pad landing between another frame’s accept and its apply dirties the shadow, charged to the triggering user; the rebuild is exact', () => {
    const g = guarded();
    const [a, b, c] = [g.conn('alice'), g.conn('bob'), g.conn('carol')];
    g.live.connections.push(a, b, c);
    const fa = addRow(g.live, 0, 1, 'a');
    const fb = clientEdit(g.live, (ts) => ((((ts[0].get(0) as Y.XmlElement).get(1) as Y.XmlElement).get(0) as Y.XmlElement).get(0) as Y.XmlText).insert(0, 'b'));
    g.check(a, fa);
    g.check(b, fb); // accepted, not applied yet (another connection's frame in the microtask gap)
    applyFrame(g.live, fa, a); // alice's frame applies: its pad lands while bob's frame is still in flight
    expect(g.seq.stats.pads).toBe(1);
    expect(g.guard.shadowDirtiedBy(g.live)).toBe('alice');
    applyFrame(g.live, fb, b);
    const fc = typeInto(g.live, 0, 'c');
    g.check(c, fc); // rebuilds (charged to alice), then checks carol's frame
    applyFrame(g.live, fc, c);
    expect(strictOrderDiff(g.guard.shadowOf(g.live)!, g.live)).toBeNull();
    expect(rectangular(g.live)).toBe(true);
  });

  it('the pad’s CPU is charged to the user whose frame triggered it', () => {
    let t = 0;
    const g = guarded(() => (t += 7));
    const a = g.conn('alice');
    g.live.connections.push(a);
    applyFrame(g.live, addRow(g.live, 0, 1), a);
    expect(g.seq.stats.pads).toBe(1);
    expect(g.guard.cpuBalance('alice')).toBeLessThan(USER_COLLAB_CPU_BURST_MS);
    expect(g.guard.cpuBalance('bob')).toBe(USER_COLLAB_CPU_BURST_MS);
  });
});
