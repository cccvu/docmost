import { sql } from 'kysely';
import { KyselyTransaction } from '@docmost/db/types/kysely.types';

/**
 * CCC authorization integration — NOT upstream Docmost code.
 *
 * The per-page ACL lock: `(PAGE_ACL_LOCK_CLASS, hashtext(pageId))`, transaction-scoped. Every ACL write on a page
 * takes it EXCLUSIVE (`lockPageAcl`) FIRST, before any lock the database guards take (they never take it). A create
 * under a parent takes it SHARED on the parent (`lockPageAclShared`): sibling creates do not serialize on each other,
 * yet each still conflicts with an ACL write on the parent, which either waits for the create to commit and then sees
 * the child, or commits first and is seen by the create's lineage walk. Postgres queues a shared request behind a
 * waiting exclusive one, so a stream of creates cannot starve an ACL write. Side effect: concurrent sibling creates
 * read the same last sibling, so their relative order is arbitrary (the jittered position keys keep them apart), as
 * upstream's creates without a parent already behave.
 * Same two-int4 key form as the guards' per-workspace `(CYCLE_LOCK_CLASS, hashtext(ws))`, in a class of its own (the
 * single-bigint install locks live in a separate key space). Two pages whose ids collide in `hashtext` only
 * serialize; a transaction never takes two of these (in either mode), so a collision cannot deadlock and no lock is
 * ever upgraded. A leaf module, so a caller that only needs the lock imports neither `PageRestrictionService` nor its
 * graph.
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
