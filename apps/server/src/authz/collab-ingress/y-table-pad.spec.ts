import * as Y from 'yjs';
import { TableMap } from '@tiptap/pm/tables';
import { yXmlFragmentToProsemirrorJSON } from '@tiptap/y-tiptap';
import {
  applyOptionsFor,
  applyTablePad,
  isEmptyCell,
  padStructCost,
  padYTable,
  planTablePad,
  TABLE_PAD_FULL_BUILD_MAX_CELLS,
  yTableShape,
} from '@docmost/editor-ext';
import { serverSchema } from '../page-write/prelim-content';
import { checkElement } from './content-rules';
import { repairLegacyValues } from './legacy-repair';
import { contentDeletes, liveDoc, pageUpdate, rowLengths, tablesOf, textsOf, type TableSpec } from './table-sequencer.testkit';

/**
 * #999: the shared pure core (packages/editor-ext lib/ccc/table/y-table-pad.ts). The cheap pass, the planner against
 * prosemirror-tables' own TableMap, and the insert-only applier, on tables as y-tiptap stores them.
 */
const schema = serverSchema();
const opts = applyOptionsFor(schema, true);
const tableOf = (rows: TableSpec) => tablesOf(liveDoc(pageUpdate(rows)))[0];
/** prosemirror-tables' verdict on the table as every editor will build it. */
const problemsOf = (table: Y.XmlElement) => {
  const json = yXmlFragmentToProsemirrorJSON(table.doc!.getXmlFragment('default'));
  const node = schema.nodeFromJSON(json);
  let found: ReturnType<typeof TableMap.get>['problems'] = null;
  let i = 0;
  const index = tablesOf(table.doc!).indexOf(table);
  node.descendants((n) => {
    if (n.type.name !== 'table') return true;
    if (i++ === index) found = TableMap.get(n).problems;
    return false;
  });
  return found;
};
/** Pad inside one transaction; returns what it wrote and the content deletes the transaction made. */
function pad(table: Y.XmlElement, planOpts = { schema }) {
  let deletes = -1;
  let result!: ReturnType<typeof padYTable>;
  const doc = table.doc!;
  const listen = (tr: Y.Transaction) => (deletes = contentDeletes(tr));
  doc.on('afterTransaction', listen);
  doc.transact(() => (result = padYTable(table, planOpts, opts)));
  doc.off('afterTransaction', listen);
  return { ...result, deletes };
}

describe('#999 y-table-pad: the cheap shape pass', () => {
  it('reads row widths with rowspans carried, spans, overlong rowspans and the cell count', () => {
    const shape = yTableShape(tableOf([[{ t: 'a', rs: 2 }, 'b'], ['c'], ['d', 'e']]));
    expect(shape).toMatchObject({ wellFormed: true, widths: [2, 2, 2], cells: 5, spans: true, overlong: false, ragged: false, width: 2 });
    expect(yTableShape(tableOf([['a', 'b'], ['c']]))).toMatchObject({ widths: [2, 1], ragged: true, spans: false, width: 2 });
    expect(yTableShape(tableOf([[{ t: 'a', rs: 3 }, 'b'], ['c']]))).toMatchObject({ overlong: true, ragged: true });
  });

  it('a rectangular table with no spans plans nothing (and builds nothing)', () => {
    const onBuild = jest.fn();
    expect(planTablePad(tableOf([['a', 'b'], ['c', 'd']]), { schema, onBuild })).toBeNull();
    expect(onBuild).not.toHaveBeenCalled();
  });
});

describe('#999 y-table-pad: planner and applier', () => {
  it('missing: appends empty cells at the end of each short row, and the table becomes rectangular for TableMap', () => {
    const table = tableOf([['a', 'b', 'c'], ['d'], ['e', 'f']]);
    expect(problemsOf(table)).not.toBeNull();
    const r = pad(table);
    expect(rowLengths(table)).toEqual([3, 3, 3]);
    expect(r.cells).toBe(3);
    expect(r.deletes).toBe(0);
    expect(problemsOf(table)).toBeNull();
    expect(textsOf(table)).toEqual(['a', 'b', 'c', 'd', 'e', 'f']);
    // appended at the row END: the existing cells keep their columns
    const row1 = table.get(1) as Y.XmlElement;
    expect(textsOf(row1.get(0) as never)).toEqual(['d']);
    expect([1, 2].every((i) => isEmptyCell(row1.get(i)))).toBe(true);
  });

  it('a pad cell is a header only when its whole row is header cells', () => {
    const table = tableOf([[{ t: 'h1', h: true }, { t: 'h2', h: true }, { t: 'h3', h: true }], [{ t: 'h', h: true }], [{ t: 'x', h: true }, 'y']]);
    pad(table);
    const names = (r: number) => (table.get(r) as Y.XmlElement).toArray().map((c) => (c as Y.XmlElement).nodeName);
    expect(names(1)).toEqual(['tableHeader', 'tableHeader', 'tableHeader']);
    expect(names(2)).toEqual(['tableHeader', 'tableCell', 'tableCell']);
  });

  it('colspan and rowspan shapes: pads by columns, not by cell count', () => {
    const table = tableOf([[{ t: 'a', cs: 2 }, 'b'], ['c', 'd'], [{ t: 'e', rs: 2 }, 'f', 'g'], ['h']]);
    const r = pad(table);
    expect(problemsOf(table)).toBeNull();
    expect(r.deletes).toBe(0);
    expect(yTableShape(table).widths).toEqual([3, 3, 3, 3]);
    expect(rowLengths(table)).toEqual([2, 3, 3, 2]); // row 3 has the rowspan carried in: one pad cell
  });

  it('collision: narrows the colliding colspan (an integer, last writer wins) and pads what it gave up; no delete', () => {
    // row 1's colspan-2 cell runs into the cell row 0 carries down at column 1
    const table = tableOf([['x', { t: 'y', rs: 2 }], [{ t: 'z', cs: 2 }]]);
    expect(problemsOf(table)!.some((p) => p.type === 'collision')).toBe(true);
    const r = pad(table);
    expect(problemsOf(table)).toBeNull();
    expect(r.attrs).toBeGreaterThan(0);
    expect(r.deletes).toBe(0);
    const z = (table.get(1) as Y.XmlElement).get(0) as Y.XmlElement;
    expect(z.getAttribute('colspan')).toBe(1);
    expect(Number.isInteger(z.getAttribute('colspan') as unknown as number)).toBe(true);
    expect(textsOf(table)).toEqual(['x', 'y', 'z']);
  });

  it('overlong_rowspan: shortens the rowspan to the table (an integer); no delete', () => {
    const table = tableOf([[{ t: 'a', rs: 4 }, 'b'], ['c']]);
    const r = pad(table);
    expect(problemsOf(table)).toBeNull();
    expect(r.deletes).toBe(0);
    expect(((table.get(0) as Y.XmlElement).get(0) as Y.XmlElement).getAttribute('rowspan')).toBe(2);
  });

  it('a pad is a no-op on a rectangular table and idempotent once applied', () => {
    const table = tableOf([['a', 'b'], ['c']]);
    pad(table);
    const before = Y.encodeStateVector(table.doc!);
    const again = pad(table);
    expect(again.cells + again.attrs).toBe(0);
    expect(Buffer.from(Y.encodeStateVector(table.doc!)).equals(Buffer.from(before))).toBe(true);
  });

  it('the cost estimate matches the structs the applier integrates', () => {
    const table = tableOf([['a', 'b', 'c', 'd'], ['e'], ['f', 'g']]);
    const plan = planTablePad(table, { schema })!;
    const doc = table.doc!;
    const before = [...doc.store.clients.values()].reduce((n, s) => n + s.length, 0);
    let applied!: ReturnType<typeof applyTablePad>;
    doc.transact(() => (applied = applyTablePad(table, plan, opts)));
    const after = [...doc.store.clients.values()].reduce((n, s) => n + s.length, 0);
    expect(applied.structs).toBe(padStructCost(plan, opts));
    expect(after - before).toBe(applied.structs);
  });
});

describe('#999 y-table-pad: the size rule', () => {
  it(`no ProseMirror build above ${TABLE_PAD_FULL_BUILD_MAX_CELLS} cells: missing cells from the shape pass alone`, () => {
    const rows: TableSpec = Array.from({ length: 101 }, () => Array.from({ length: 50 }, () => ''));
    rows[7] = rows[7].slice(0, 20);
    const table = tableOf(rows);
    expect(yTableShape(table).cells).toBeGreaterThan(TABLE_PAD_FULL_BUILD_MAX_CELLS);
    const onBuild = jest.fn();
    const plan = planTablePad(table, { schema, onBuild });
    expect(onBuild).not.toHaveBeenCalled();
    expect(plan).toEqual({ adds: [{ row: 7, n: 30, header: false }], fixes: [], built: false });
  });

  it('#1020: a missing-only pad of a spanning table is one plan and one build (a second build would find nothing)', () => {
    const table = tableOf([[{ t: 'a', cs: 2 }, 'b'], ['c', 'd', 'e'], ['f', 'g']]);
    const onBuild = jest.fn();
    const planOpts = { schema, onBuild };
    const r = pad(table, planOpts);
    expect(problemsOf(table)).toBeNull();
    expect(r.plans).toBe(1);
    expect(onBuild).toHaveBeenCalledTimes(1);
  });

  it('#1020: a collision fix is followed by another build (the next problem only a build sees)', () => {
    const table = tableOf([['x', { t: 'y', rs: 2 }], [{ t: 'z', cs: 2 }]]);
    const onBuild = jest.fn();
    const planOpts = { schema, onBuild };
    pad(table, planOpts);
    expect(problemsOf(table)).toBeNull();
    expect(onBuild.mock.calls.length).toBeGreaterThanOrEqual(2);
  });

  it('at or under the bound a ragged table is built once (TableMap is the source of truth)', () => {
    const onBuild = jest.fn();
    planTablePad(tableOf([['a', 'b'], ['c']]), { schema, onBuild });
    expect(onBuild).toHaveBeenCalledTimes(1);
  });
});

// wiki-v2 #1092: padYTable stops after a built plan with no span fix, on the claim that applying only `missing` cells
// leaves nothing the next build would find. One table per layer pins it above; this sweeps random ragged and spanning
// tables (seeded, so a failure reproduces) for the claim and for the whole loop's outcome.
describe('#1092 y-table-pad: a seeded sweep of ragged and spanning tables', () => {
  const SEED = 0x1092;
  const TABLES = 400;
  /** mulberry32: a small deterministic PRNG. */
  const prng = (seed: number) => () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const randomTable = (rand: () => number, id: number): TableSpec => {
    const int = (lo: number, hi: number) => lo + Math.floor(rand() * (hi - lo + 1));
    return Array.from({ length: int(1, 5) }, (_, r) => {
      const header = rand() < 0.15;
      return Array.from({ length: int(1, 4) }, (_, c) => ({
        t: `t${id}.${r}.${c}`,
        cs: rand() < 0.2 ? int(2, 3) : 1,
        rs: rand() < 0.2 ? int(2, 3) : 1,
        h: header || rand() < 0.1,
      }));
    });
  };
  const specs = (() => {
    const rand = prng(SEED);
    return Array.from({ length: TABLES }, (_, i) => randomTable(rand, i));
  })();

  it('after a missing-only built plan, the next build finds nothing (the early stop loses no problem)', () => {
    let missingOnly = 0;
    let spanningMissingOnly = 0;
    for (const [i, spec] of specs.entries()) {
      const table = tableOf(spec);
      const doc = table.doc!;
      for (let round = 0; round < 8; round++) {
        const plan = planTablePad(table, { schema });
        if (!plan) break;
        doc.transact(() => applyTablePad(table, plan, opts));
        if (!plan.built || plan.fixes.length) continue;
        missingOnly++;
        if (yTableShape(table).spans) spanningMissingOnly++;
        expect({ table: i, next: planTablePad(table, { schema }) }).toEqual({ table: i, next: null });
        break;
      }
    }
    // not vacuous: the sweep holds missing-only plans, spanning tables among them
    expect(missingOnly).toBeGreaterThan(TABLES / 4);
    expect(spanningMissingOnly).toBeGreaterThan(TABLES / 10);
  });

  it('padYTable leaves every table without a TableMap problem, deletes nothing and keeps every text', () => {
    let multiPlan = 0;
    for (const [i, spec] of specs.entries()) {
      const table = tableOf(spec);
      const texts = textsOf(table);
      const onBuild = jest.fn();
      const planOpts = { schema, onBuild };
      const r = pad(table, planOpts);
      expect({ table: i, problems: problemsOf(table), deletes: r.deletes }).toEqual({ table: i, problems: null, deletes: 0 });
      expect(textsOf(table)).toEqual(texts);
      if (r.plans >= 2) multiPlan++;
      // one build per plan, plus the final build that finds nothing unless the loop stopped early on purpose
      expect(onBuild.mock.calls.length).toBeLessThanOrEqual(r.plans + 1);
    }
    // not vacuous: some tables need a second plan (a span fix the next build follows up)
    expect(multiPlan).toBeGreaterThan(0);
  });
});

describe('#999 y-table-pad: the seeded empty text passes the ADR 0036 rules', () => {
  it('a pad cell passes the guard element check and the load repair removes nothing', () => {
    const live = liveDoc(pageUpdate([['a', 'b'], ['c']]));
    const table = tablesOf(live)[0];
    live.transact(() => padYTable(table, { schema }, opts));
    const cell = (table.get(1) as Y.XmlElement).get(1) as Y.XmlElement;
    const paragraph = cell.get(0) as Y.XmlElement;
    expect(paragraph.get(0)).toBeInstanceOf(Y.XmlText);
    for (const el of [table, table.get(1) as Y.XmlElement, cell, paragraph]) expect(checkElement(el)).toEqual({ ok: true });
    const before = Y.encodeStateAsUpdate(live);
    const repaired = repairLegacyValues(live);
    expect(repaired).toMatchObject({ attrs: 0, marks: 0 });
    expect(Buffer.from(Y.encodeStateAsUpdate(live)).equals(Buffer.from(before))).toBe(true);
  });
});
