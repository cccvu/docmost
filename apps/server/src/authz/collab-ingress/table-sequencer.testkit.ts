/**
 * CCC collab integration — NOT upstream Docmost code (#999). Fixtures for the table sequencer specs: tables as
 * y-tiptap writes them (the server schema's defaults included), connection origins as Hocuspocus 4.7.1 applies frames,
 * and shape readers.
 */
import * as Y from 'yjs';
import { prosemirrorJSONToYDoc } from '@tiptap/y-tiptap';
import { serverSchema } from '../page-write/prelim-content';

/** A cell: its text (empty: an empty paragraph), spans and kind. */
export type CellSpec = string | { t?: string; cs?: number; rs?: number; h?: boolean };
export type TableSpec = CellSpec[][];

const cellJson = (c: CellSpec) => {
  const spec = typeof c === 'string' ? { t: c } : c;
  return {
    type: spec.h ? 'tableHeader' : 'tableCell',
    attrs: { colspan: spec.cs ?? 1, rowspan: spec.rs ?? 1 },
    content: [spec.t ? { type: 'paragraph', content: [{ type: 'text', text: spec.t }] } : { type: 'paragraph' }],
  };
};
export const tableJson = (rows: TableSpec) => ({ type: 'table', content: rows.map((r) => ({ type: 'tableRow', content: r.map(cellJson) })) });

/** A page of `tables` (each followed by a paragraph), as the stored Yjs update y-tiptap would write. */
export function pageUpdate(...tables: TableSpec[]): Uint8Array {
  const content: unknown[] = [];
  tables.forEach((t, i) => content.push(tableJson(t), { type: 'paragraph', content: [{ type: 'text', text: `after ${i}` }] }));
  if (!content.length) content.push({ type: 'paragraph' });
  const doc = prosemirrorJSONToYDoc(serverSchema(), { type: 'doc', content }, 'default');
  const update = Y.encodeStateAsUpdate(doc);
  doc.destroy();
  return update;
}

/** A square n×n table of filled cells. */
export const square = (n: number, prefix = 'c'): TableSpec =>
  Array.from({ length: n }, (_, r) => Array.from({ length: n }, (_, c) => `${prefix}${r}.${c}`));

/** The table elements of a document's `default` fragment, in order (top level only). */
export const tablesOf = (doc: Y.Doc): Y.XmlElement[] =>
  doc
    .getXmlFragment('default')
    .toArray()
    .filter((x): x is Y.XmlElement => x instanceof Y.XmlElement && x.nodeName === 'table');

/** Each row's cell count (spans ignored). */
export const rowLengths = (table: Y.XmlElement): number[] => table.toArray().map((r) => (r as Y.XmlElement).length);

/** Every text in the table, in order (what must never be lost). */
export const textsOf = (table: Y.XmlElement): string[] => {
  const out: string[] = [];
  const walk = (t: Y.XmlElement | Y.XmlText) => {
    if (t instanceof Y.XmlText) {
      const s = t.toString();
      if (s) out.push(s);
      return;
    }
    for (const c of t.toArray()) walk(c as Y.XmlElement | Y.XmlText);
  };
  walk(table);
  return out;
};

/** A Hocuspocus-4.7.1-shaped connection: what the sequencer's gate and the old-writer cap read. */
export interface FakeConnection {
  readOnly: boolean;
  context: { user: { id: string } };
  request: { url: string };
}
export const fakeConnection = (user: string, opts: { capable?: boolean; readOnly?: boolean } = {}): FakeConnection => ({
  readOnly: opts.readOnly ?? false,
  context: { user: { id: user } },
  request: { url: `http://localhost/collab?cccEpoch=0${opts.capable === false ? '' : '&cccTables=1'}` },
});

/** A live document as the sequencer reads it: a name and the connections Hocuspocus holds. */
export type LiveDoc = Y.Doc & { name: string; getConnections(): FakeConnection[]; connections: FakeConnection[] };
export function liveDoc(update: Uint8Array, name = 'page.00000000-0000-4000-8000-000000000999'): LiveDoc {
  const doc = new Y.Doc() as LiveDoc;
  doc.name = name;
  doc.connections = [];
  doc.getConnections = () => doc.connections;
  Y.applyUpdate(doc, update);
  return doc;
}

/** Apply `update` to `live` as Hocuspocus applies a client frame: one transaction, origin the connection. */
export const applyFrame = (live: Y.Doc, update: Uint8Array, connection: FakeConnection): void =>
  Y.applyUpdate(live, update, { source: 'connection', connection });

/** A client replica's edit, as the frame it would send (everything `live` lacks). */
export function clientEdit(live: Y.Doc, change: (tables: Y.XmlElement[], doc: Y.Doc) => void, clientID?: number): Uint8Array {
  const doc = new Y.Doc();
  Y.applyUpdate(doc, Y.encodeStateAsUpdate(live));
  if (clientID !== undefined) doc.clientID = clientID;
  doc.transact(() => change(tablesOf(doc), doc));
  const update = Y.encodeStateAsUpdate(doc, Y.encodeStateVector(live));
  doc.destroy();
  return update;
}

/** A filled cell as an editor inserts one. */
export function yCell(text = '', header = false): Y.XmlElement {
  const cell = new Y.XmlElement(header ? 'tableHeader' : 'tableCell');
  cell.setAttribute('colspan', 1 as never);
  cell.setAttribute('rowspan', 1 as never);
  const p = new Y.XmlElement('paragraph');
  if (text) {
    const t = new Y.XmlText();
    t.insert(0, text);
    p.insert(0, [t]);
  }
  cell.insert(0, [p]);
  return cell;
}
export function yRow(cells: number, prefix = 'n'): Y.XmlElement {
  const row = new Y.XmlElement('tableRow');
  row.insert(0, Array.from({ length: cells }, (_, i) => yCell(`${prefix}${i}`)));
  return row;
}

/** Node and text structs a transaction deleted (attribute overwrites excluded): what "never deletes" counts. */
export function contentDeletes(tr: Y.Transaction): number {
  let n = 0;
  Y.iterateDeletedStructs(tr, tr.deleteSet, (s) => {
    if (s instanceof Y.Item && s.parentSub === null && (s.content instanceof Y.ContentType || s.content instanceof Y.ContentString)) n++;
  });
  return n;
}
