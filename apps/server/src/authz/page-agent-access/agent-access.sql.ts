import { sql } from 'kysely';
import { KyselyTransaction } from '@docmost/db/types/kysely.types';

/**
 * CCC authorization integration — NOT upstream Docmost code (#1180).
 *
 * The statements the agent access writes share with `PageRestrictionService`. Each runs inside the caller's ACL
 * transaction, after `lockPageAcl`. Remote mode only: the tables exist only there (`agent-access.installer.ts`).
 */

/** Drop `userIds`' opt-ins on one restriction (a removed direct grant takes its agent with it). Returns the count. */
export async function deleteAgentOptIns(trx: KyselyTransaction, accessId: string, userIds: readonly string[]): Promise<number> {
  if (userIds.length === 0) return 0;
  const res = await sql`
    delete from ccc_page_agent_optin where page_access_id = ${accessId} and user_id = any(${[...userIds]}::uuid[])
  `.execute(trx);
  return Number(res.numAffectedRows ?? 0);
}

/**
 * The change signal (#1180): an UPDATE of the page's `page_access` row, which the outbox maps to
 * `PageRestrictionChanged{restricted: true}`, a "refresh this page" signal. Exactly one outbox row. The g0 guard
 * (`ccc_page_access_guard`) takes the per-workspace lock here, after the ACL lock, in the documented order.
 */
export async function touchPageAccess(trx: KyselyTransaction, accessId: string): Promise<void> {
  await sql`update page_access set updated_at = now() where id = ${accessId}`.execute(trx);
}
