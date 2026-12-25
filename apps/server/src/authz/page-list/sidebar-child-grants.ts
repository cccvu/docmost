import { Logger } from '@nestjs/common';
import { sql } from 'kysely';
import { KyselyDB } from '@docmost/db/types/kysely.types';
import { authzUnavailable } from '../authz-unavailable';
import { pagesGrantedToUser, readLineageState } from '../../service-bridge/page-lineage';

/**
 * CCC authorization integration — NOT upstream Docmost code.
 *
 * The sidebar's child listing (`PageService.getSidebarPages`, seam #121) in a space with no restriction rows: under a
 * parent whose own lineage is not open a child is listed only when the user may view it AND holds a grant on its own
 * restriction. Grant rows are read from the fork's own tables, independent of projection, so the intersection holds
 * while the PDP's copy of a restriction catches up. A listed page's expand arrow shows only when its own listing would
 * be non-empty. Every read the decision needs that fails is a retryable 503, never an empty or partial list (#716).
 */

const logger = new Logger('SidebarChildGrants');

/**
 * Null when the listing is not grant-filtered: the root listing (no parent) or a parent whose lineage is open
 * (upstream lists every child). Otherwise the ids of `childIds` the user holds a grant on, which the caller intersects
 * with the PDP's view answer; a restricted or incomplete parent lineage takes that path, an unreadable one is a 503.
 */
export async function sidebarChildGrants(
  db: KyselyDB,
  parentPageId: string | undefined,
  userId: string,
  childIds: string[],
): Promise<Set<string> | null> {
  if (!parentPageId) return null;
  const state = await readLineageState(db, parentPageId);
  if (state === 'open') return null;
  if (state === 'unreadable') throw authzUnavailable();
  return new Set(await orUnavailable(`page=${parentPageId}`, () => pagesGrantedToUser(db, userId, childIds)));
}

/** Children per PDP call while deciding expand arrows (one bulk round covers up to this many parents). */
const ARROW_VIEW_BATCH = 128;

/**
 * Of `parentIds` (pages the listing returned), those whose own sidebar listing would be non-empty for `userId`, so a
 * child's expand arrow never reveals children the user would not be shown. Per child, the listing's own filters:
 * a live child in `spaceId`; on the grant-filtered path (`grantFiltered`: a parent whose lineage is not open, so its
 * children's lineages are not open either) a grant on the child's own restriction; then the listing's PDP view
 * (`viewable`, `filterAccessiblePageIdsWithPermissions`). The PDP is asked in rounds across the parents still
 * undecided, so a parent stops costing checks once a listable child is found. Any failed read is a retryable 503,
 * never a guessed arrow.
 */
export async function sidebarParentsWithListableChildren(
  db: KyselyDB,
  spaceId: string,
  userId: string,
  parentIds: string[],
  grantFiltered: boolean,
  viewable: (pageIds: string[]) => Promise<Array<{ id: string }>>,
): Promise<Set<string>> {
  const listable = new Set<string>();
  if (parentIds.length === 0) return listable;
  const what = `parents=${parentIds.length}`;
  let children = await orUnavailable(what, () => liveChildren(db, spaceId, parentIds));
  if (grantFiltered && children.length > 0) {
    const ids = children.map((c) => c.id);
    const granted = new Set(await orUnavailable(what, () => pagesGrantedToUser(db, userId, ids)));
    children = children.filter((c) => granted.has(c.id));
  }

  const pending = new Map<string, string[]>(); // parent -> its children the PDP has not been asked about
  for (const c of children) {
    const queue = pending.get(c.parentPageId);
    if (queue) queue.push(c.id);
    else pending.set(c.parentPageId, [c.id]);
  }
  const parentOf = new Map(children.map((c) => [c.id, c.parentPageId]));
  while (pending.size > 0) {
    // one child of each undecided parent per pass, until the batch is full or every queue is empty
    const batch: string[] = [];
    while (batch.length < ARROW_VIEW_BATCH && pending.size > 0) {
      for (const [parent, queue] of pending) {
        if (batch.length >= ARROW_VIEW_BATCH) break;
        batch.push(queue.shift()!);
        if (queue.length === 0) pending.delete(parent);
      }
    }
    for (const { id } of await orUnavailable(what, () => viewable(batch))) {
      const parent = parentOf.get(id);
      if (parent === undefined) continue;
      listable.add(parent);
      pending.delete(parent);
    }
  }
  return listable;
}

/** The listing's children of `parentIds`: live, in `spaceId`, in listing order. Throws on a failed read. */
async function liveChildren(
  db: KyselyDB,
  spaceId: string,
  parentIds: string[],
): Promise<Array<{ id: string; parentPageId: string }>> {
  const res = await sql<{ id: string; parentPageId: string }>`
    select c.id, c.parent_page_id
    from pages c
    where c.parent_page_id = any(${parentIds}::uuid[]) and c.space_id = ${spaceId} and c.deleted_at is null
    order by c.parent_page_id, c.position collate "C", c.id
  `.execute(db);
  return res.rows;
}

async function orUnavailable<T>(what: string, read: () => Promise<T>): Promise<T> {
  try {
    return await read();
  } catch (err) {
    logger.error(`sidebar grants for ${what} could not be read: ${(err as Error).message}`);
    throw authzUnavailable();
  }
}
