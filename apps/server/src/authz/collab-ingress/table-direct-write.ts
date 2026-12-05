/**
 * CCC collab integration — NOT upstream Docmost code (#999, ADR 0036 amendment).
 *
 * The API write path's seam into the table sequencer (table-sequencer.ts), on purpose without imports: the direct
 * write (collaboration.handler.ts `withYdocConnection`, seam #2) wraps its transaction in `withDirectWriteTablePad`,
 * and the handler's specs stub the tiptap/yjs graph the sequencer pulls in. The sequencer registers itself per live
 * document when the guard extension installs it at load.
 */
export interface DirectWritePadder {
  directWrite<T>(doc: object, run: () => T): T;
}

const padders = new WeakMap<object, DirectWritePadder>();

/** The sequencer installed on `doc` (null: none). */
export function registerDirectWritePadder(doc: object, padder: DirectWritePadder | null): void {
  if (padder) padders.set(doc, padder);
  else padders.delete(doc);
}

/**
 * An API write (a direct connection's transaction): `run` it, and pad the tables it wrote in the same task, before the
 * caller's store. `run` must open its Yjs transaction synchronously (Hocuspocus 4.7.1 `DirectConnection.transact`
 * does). A document with no sequencer installed just runs.
 */
export function withDirectWriteTablePad<T>(doc: object, run: () => T): T {
  const padder = padders.get(doc);
  return padder ? padder.directWrite(doc, run) : run();
}
