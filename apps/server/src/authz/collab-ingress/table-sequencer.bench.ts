/**
 * CCC collab integration — NOT upstream Docmost code (#999). Not a test, and never imported: the benchmark behind the
 * table sequencer's size rule (TABLE_PAD_FULL_BUILD_MAX_CELLS) and its cost claims, on the real code. Refresh the PR's
 * numbers with it.
 *
 * Usage (from apps/server, Node 22, editor-ext built): npx tsx src/authz/collab-ingress/table-sequencer.bench.ts
 *
 * Per table size: the cheap Yjs shape pass, the full ProseMirror build + TableMap (the planner on a ragged table with
 * no size bound), and one pad transaction (one missing cell). Then the trigger filter's cost on typing: a page of 50
 * tables, one keystroke frame into a known-rectangular table, with the sequencer installed vs not.
 */
import * as Y from 'yjs';
import { applyOptionsFor, applyTablePad, planTablePad, yTableShape } from '@docmost/editor-ext';
import { serverSchema } from '../page-write/prelim-content';
import { TableSequencer } from './table-sequencer';

const schema = serverSchema();
const opts = applyOptionsFor(schema, true);

/** A rows × cols table of one-character cells; the last row one cell short when `ragged`. */
function tableDoc(rows: number, cols: number, ragged: boolean, tables = 1): Y.Doc {
  const doc = new Y.Doc();
  doc.transact(() => {
    const els: Y.XmlElement[] = [];
    for (let t = 0; t < tables; t++) {
      const table = new Y.XmlElement('table');
      const rowEls: Y.XmlElement[] = [];
      for (let r = 0; r < rows; r++) {
        const row = new Y.XmlElement('tableRow');
        const n = ragged && r === rows - 1 ? cols - 1 : cols;
        const cells: Y.XmlElement[] = [];
        for (let c = 0; c < n; c++) {
          const cell = new Y.XmlElement('tableCell');
          cell.setAttribute('colspan', 1 as never);
          cell.setAttribute('rowspan', 1 as never);
          const p = new Y.XmlElement('paragraph');
          const text = new Y.XmlText();
          text.insert(0, 'x');
          p.insert(0, [text]);
          cell.insert(0, [p]);
          cells.push(cell);
        }
        row.insert(0, cells);
        rowEls.push(row);
      }
      table.insert(0, rowEls);
      els.push(table);
    }
    doc.getXmlFragment('default').insert(0, els);
  });
  return doc;
}
const firstTable = (doc: Y.Doc) => doc.getXmlFragment('default').get(0) as Y.XmlElement;

/** Median ms of `runs` runs of `fn` (after `warm` warm-up runs). */
function median(fn: () => void, runs: number, warm = 2): number {
  for (let i = 0; i < warm; i++) fn();
  const times: number[] = [];
  for (let i = 0; i < runs; i++) {
    const t0 = performance.now();
    fn();
    times.push(performance.now() - t0);
  }
  times.sort((a, b) => a - b);
  return times[Math.floor(times.length / 2)];
}
const fmt = (ms: number) => (ms < 0.01 ? `${(ms * 1000).toFixed(2)} µs` : `${ms.toFixed(ms < 1 ? 3 : 1)} ms`);

const SIZES: Array<[string, number, number]> = [
  ['3×3 (9)', 3, 3],
  ['10×100 (1k)', 100, 10],
  ['20×500 (10k)', 500, 20],
  ['50k cap, 1000 rows × 50', 1000, 50],
  ['50k cap, 50 rows × 1000', 50, 1000],
  ['50k cap, 224 rows × 223', 224, 223],
];

function main(): void {
  console.log(`node ${process.version} ${process.arch}`);
  console.log('| Table | Cheap Yjs pass | Full PM build + TableMap | Pad transaction (1 cell) |');
  console.log('|---|---|---|---|');
  for (const [label, rows, cols] of SIZES) {
    const runs = rows * cols >= 10_000 ? 9 : 101;
    const doc = tableDoc(rows, cols, true);
    const table = firstTable(doc);
    const cheap = median(() => yTableShape(table), runs);
    const full = median(() => planTablePad(table, { schema, maxBuildCells: Infinity }), runs);
    const plan = planTablePad(table, { schema, maxBuildCells: 0 })!; // the shape-only plan: one missing cell
    const padMs: number[] = [];
    for (let i = 0; i < runs; i++) {
      const copy = new Y.Doc();
      Y.applyUpdate(copy, Y.encodeStateAsUpdate(doc));
      const t = firstTable(copy);
      const t0 = performance.now();
      copy.transact(() => applyTablePad(t, plan, opts), { source: 'local' });
      padMs.push(performance.now() - t0);
      copy.destroy();
    }
    padMs.sort((a, b) => a - b);
    console.log(`| ${label} | ${fmt(cheap)} | ${fmt(full)} | ${fmt(padMs[Math.floor(padMs.length / 2)])} |`);
  }

  // The trigger filter on typing: 50 tables, a keystroke into a known-rectangular one.
  const keystrokes = 2_000;
  const typing = (install: boolean) => {
    const live = tableDoc(3, 3, false, 50) as Y.Doc & { name: string; getConnections(): unknown[] };
    live.name = 'page.bench';
    live.getConnections = () => [];
    if (install) new TableSequencer({ logger: { log: () => undefined, warn: () => undefined } }).install(live);
    const client = new Y.Doc();
    Y.applyUpdate(client, Y.encodeStateAsUpdate(live));
    const text = ((((client.getXmlFragment('default').get(7) as Y.XmlElement).get(1) as Y.XmlElement).get(1) as Y.XmlElement).get(0) as Y.XmlElement).get(0) as Y.XmlText;
    const frames: Uint8Array[] = [];
    client.on('update', (u: Uint8Array) => frames.push(u));
    for (let i = 0; i < keystrokes; i++) text.insert(0, 'k');
    const origin = { source: 'connection', connection: { context: { user: { id: 'bench' } } } };
    Y.applyUpdate(live, frames[0], origin); // the first edit inside: one shape pass, then known
    const t0 = performance.now();
    for (let i = 1; i < frames.length; i++) Y.applyUpdate(live, frames[i], origin);
    return (performance.now() - t0) / (frames.length - 1);
  };
  typing(true);
  typing(false); // warm both
  const withSeq = Math.min(typing(true), typing(true), typing(true));
  const without = Math.min(typing(false), typing(false), typing(false));
  console.log(`\nTyping frame, 50-table page, known-rectangular table: ${fmt(withSeq)} with the sequencer, ${fmt(without)} without`);
}

if (require.main === module) main();
