import { sql } from 'kysely';
import { KyselyTransaction } from '@docmost/db/types/kysely.types';

/**
 * CCC authorization integration — NOT upstream Docmost code.
 *
 * The per-page ACL lock: `pg_advisory_xact_lock(PAGE_ACL_LOCK_CLASS, hashtext(pageId))`. Every ACL write on a page
 * takes it FIRST, before any lock the database guards take (they never take it), and a create under a parent takes it
 * on the parent. Same two-int4 key form as the guards' per-workspace `(CYCLE_LOCK_CLASS, hashtext(ws))`, in a class
 * of its own (the single-bigint install locks live in a separate key space). Two pages whose ids collide in `hashtext`
 * only serialize; a transaction never takes two of these, so a collision cannot deadlock. A leaf module, so a caller
 * that only needs the lock imports neither `PageRestrictionService` nor its graph.
 */
export const PAGE_ACL_LOCK_CLASS = 616616;

/** Take `pageId`'s ACL lock (exclusive, held to the end of `trx`). */
export async function lockPageAcl(trx: KyselyTransaction, pageId: string): Promise<void> {
  await sql`select pg_advisory_xact_lock(${sql.lit(PAGE_ACL_LOCK_CLASS)}, hashtext(${pageId}::text))`.execute(trx);
}
