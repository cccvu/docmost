import { NotFoundException } from '@nestjs/common';
import { KyselyDB, KyselyTransaction } from '@docmost/db/types/kysely.types';
import { asEngineBusy, boundWaits } from '../../service-bridge/resource-version';

/**
 * CCC integration — NOT upstream Docmost code. Called from `PageService.create` (seam #121).
 *
 * A page created under a parent is inserted in ONE transaction that first reads the parent row `FOR SHARE` and checks
 * it again (same workspace, same space, not in the trash). The insert's own foreign-key check takes only `FOR KEY
 * SHARE` on the parent, which does not conflict with the `FOR NO KEY UPDATE` that a move to another space, a trash, a
 * restore or a purge holds on every row it plans. Without this read, a child inserted while its parent was being moved
 * would stay live in the old space under a parent that had left it. With it, either the create waits for the move and
 * then sees the parent's new space (404), or the move waits for the create and its re-walk under its locks sees the
 * child. `FOR SHARE` does not conflict with `FOR KEY SHARE`, so the database guards that take that lock are unaffected.
 *
 * The sibling position is read and the row inserted inside the same transaction.
 *
 * With a caller transaction (the keyed create), the caller has already bounded its waits and maps a busy error itself,
 * so neither is touched here. Without one, the transaction opened here bounds its lock and statement waits, and a busy
 * SQLSTATE (lock_not_available, deadlock_detected, query_canceled) becomes the retryable `503 engine_busy`: it rolled
 * back, so nothing was created.
 *
 * `PageService.duplicatePage` in the same space places the copy under the original's parent, so it takes the same
 * parent lock (`lockParentForInsert`) first in its own copy transaction, and maps busy the same way.
 */
export interface CreateParent {
  parentPageId: string;
  spaceId: string;
  workspaceId: string;
}

/**
 * The parent-row half on its own, for a caller that runs its own transaction (the same-space duplicate): bounds the
 * transaction's waits, reads the parent `FOR SHARE` and applies the 404 check. Call it before any other lock the
 * transaction takes (the lock order of a move: page rows first, then the workspace lock its guards take).
 */
export async function lockParentForInsert(trx: KyselyTransaction, parent: CreateParent): Promise<void> {
  await boundWaits(trx);
  await readParentForShare(trx, parent);
}

async function readParentForShare(trx: KyselyTransaction, parent: CreateParent): Promise<void> {
  const row = await trx
    .selectFrom('pages')
    .select(['id', 'spaceId', 'deletedAt'])
    .where('id', '=', parent.parentPageId)
    .where('workspaceId', '=', parent.workspaceId)
    .forShare()
    .executeTakeFirst();
  if (!row || row.deletedAt || row.spaceId !== parent.spaceId) {
    throw new NotFoundException('Parent page not found');
  }
}

/** A busy SQLSTATE from a transaction that rolled back → the retryable 503 `engine_busy`; anything else unchanged. */
export function busyAsEngineBusy(err: unknown): unknown {
  return asEngineBusy(err) ?? err;
}

export async function insertUnderLockedParent<T>(
  db: KyselyDB,
  callerTrx: KyselyTransaction | undefined,
  parent: CreateParent,
  insert: (trx: KyselyTransaction) => Promise<T>,
): Promise<T> {
  const run = async (trx: KyselyTransaction, ownTransaction: boolean): Promise<T> => {
    if (ownTransaction) await boundWaits(trx);
    await readParentForShare(trx, parent);
    return insert(trx);
  };

  if (callerTrx) return run(callerTrx, false);
  try {
    return await db.transaction().execute((trx) => run(trx, true));
  } catch (err) {
    throw busyAsEngineBusy(err);
  }
}
