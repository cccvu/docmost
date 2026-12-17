import { KyselyDB, KyselyTransaction } from '@docmost/db/types/kysely.types';
import { Page } from '@docmost/db/types/entity.types';
import { lineageRestricted, readPageLineage } from '../../service-bridge/page-lineage';

/**
 * CCC authorization integration — NOT upstream Docmost code (#1172).
 *
 * The two tree facts that decide whether an ACL write would leave a page visible to nobody. A page's own restriction
 * REPLACES its ancestors' (grants are page-local), so a page without one under a restricted lineage is locked with no
 * grant that can open it. Every caller shares these predicates — restrict's `hides_subpages`, unrestrict's
 * `exposes_subpages` (A3) and `hides_page`, and the Access tab's read — so the hint a client shows and the refusal the
 * server answers cannot drift. Each takes the caller's executor: an ACL write passes its transaction, so the answer
 * describes the state its locks protect.
 */

/**
 * The first DIRECT child of `pageId` with no `page_access` row of its own, trashed children included (a restore would
 * bring one back). Direct children suffice: a deeper page is reachable only through an unrestricted chain, whose top
 * is a direct child.
 */
export async function firstUnrestrictedChild(
  db: KyselyDB | KyselyTransaction,
  pageId: string,
): Promise<{ id: string } | undefined> {
  return db
    .selectFrom('pages as c')
    .select('c.id')
    .where('c.parentPageId', '=', pageId)
    .where((eb) =>
      eb.not(eb.exists(eb.selectFrom('pageAccess as pa').select('pa.id').whereRef('pa.pageId', '=', 'c.id'))),
    )
    .limit(1)
    .executeTakeFirst();
}

/**
 * Whether an ANCESTOR of `page` (never the page itself) is restricted, or the walk up could not finish (a cycle, the
 * depth bound, an unreadable parent): incomplete fails closed, as every lineage reader does (`page-lineage.ts`).
 */
export async function ancestorLineageRestricted(
  db: KyselyDB | KyselyTransaction,
  page: Pick<Page, 'id' | 'workspaceId'>,
): Promise<boolean> {
  const lineage = await readPageLineage(db as KyselyDB, page.id, {
    includeSelf: false,
    workspaceId: page.workspaceId,
  });
  return lineageRestricted(lineage);
}
