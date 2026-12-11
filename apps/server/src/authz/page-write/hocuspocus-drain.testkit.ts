/**
 * CCC collab integration — NOT upstream Docmost code. Test-only (`.testkit.ts`: not built, not a jest suite).
 *
 * Ends a pg spec's in-process Hocuspocus instances before the spec destroys its database. A fixed wait after the last
 * disconnect is not enough: an unload's store, compaction or binding-seal commit can still be running when
 * `db.destroy()` starts on a slow runner. postgres.js then refuses that transaction's next statement, the transaction
 * never releases its connection, the pool never ends and jest never exits. And a document kept resident after a failed
 * store (keep-failed-store.ts) retries its store every 10 s for the rest of the run, into whatever pool it was given.
 */
import type { Hocuspocus } from '@hocuspocus/server';
import { storeFailedForGood } from './keep-failed-store';
import { sealCommitsSettledForTests } from './binding-seal';

/**
 * Closes every socket connection (the caller disconnects its direct connections first), waits until each document has
 * unloaded or is kept resident after a failed store, waits for the binding-seal commits those unloads noted, then
 * destroys the kept documents (their store retries check `isDestroyed` and stop). Throws when a document does neither
 * within `deadlineMs`: a teardown that cannot drain fails loudly instead of hanging the run.
 */
export async function drainHocuspocus(instances: Hocuspocus[], deadlineMs = 15_000): Promise<void> {
  const deadline = performance.now() + deadlineMs;
  for (const hp of instances) {
    hp.closeConnections();
  }
  const unloading = () => instances.some((hp) => [...hp.documents.values()].some((d) => !storeFailedForGood(d)));
  while (unloading()) {
    if (performance.now() > deadline) {
      const names = instances.flatMap((hp) => [...hp.documents.keys()]);
      throw new Error(`collab documents neither unloaded nor were kept resident: ${names.join(', ')}`);
    }
    await new Promise((r) => setTimeout(r, 10));
  }
  // An unload commits its binding seal in `afterUnloadDocument`, after the document left `documents`: let that hook
  // start, then wait for every commit (each ends within its own lock and statement timeouts).
  await new Promise((r) => setTimeout(r, 0));
  await sealCommitsSettledForTests();
  for (const hp of instances) for (const document of hp.documents.values()) document.destroy();
}
