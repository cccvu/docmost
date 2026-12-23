import { sql } from 'kysely';
import { KyselyTransaction } from '@docmost/db/types/kysely.types';

/**
 * CCC authorization integration — NOT upstream Docmost code.
 *
 * The per-page ACL lock: `(PAGE_ACL_LOCK_CLASS, hashtext(pageId))`, transaction-scoped, in a key class of its own.
 * EXCLUSIVE (`lockPageAcl`): every ACL write on a page takes it FIRST, before any lock the database guards take.
 * SHARED (`lockPageAclShared`): a create under a parent takes it on the parent, so sibling creates run concurrently
 * while each still excludes an ACL write on that parent (a waiting exclusive request also queues later shared ones).
 * A transaction takes at most one of these and never upgrades it, so a `hashtext` collision only serializes.
 * Side effect: concurrent sibling creates may read the same last sibling, so their relative order is arbitrary.
 */
export const PAGE_ACL_LOCK_CLASS = 616616;

/** Take `pageId`'s ACL lock (exclusive, held to the end of `trx`). */
export async function lockPageAcl(trx: KyselyTransaction, pageId: string): Promise<void> {
  await sql`select pg_advisory_xact_lock(${sql.lit(PAGE_ACL_LOCK_CLASS)}, hashtext(${pageId}::text))`.execute(trx);
}

/** Take `pageId`'s ACL lock SHARED (held to the end of `trx`): excludes `lockPageAcl`, not another shared holder. */
export async function lockPageAclShared(trx: KyselyTransaction, pageId: string): Promise<void> {
  await sql`select pg_advisory_xact_lock_shared(${sql.lit(PAGE_ACL_LOCK_CLASS)}, hashtext(${pageId}::text))`.execute(
    trx,
  );
}
