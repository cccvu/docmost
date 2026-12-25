import { Logger } from '@nestjs/common';
import { sql } from 'kysely';
import { KyselyDB } from '@docmost/db/types/kysely.types';
import { authzUnavailable } from '../authz-unavailable';
import { pagesGrantedToUser, readLineageState } from '../../service-bridge/page-lineage';

/**
 * CCC authorization integration — NOT upstream Docmost code.
 *
 * The sidebar's child listing (`PageService.getSidebarPages`, seam #121). In a space with no restriction rows, a parent
 * whose own lineage is not open lists a child only when the user may view it AND holds a grant on its own restriction;
 * grant rows are read from the fork's own tables, independent of projection, so the intersection holds while the PDP's
 * copy of a restriction catches up. In every listing for a user, a listed page's expand arrow shows only when its own
 * listing would be non-empty. Every read the decision needs that fails is a retryable 503, never an empty or partial
 * list (#716).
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
  return new Set(await orUnavailable('grants', `page=${parentPageId}`, () => pagesGrantedToUser(db, userId, childIds)));
}

/**
 * Children per PDP request while deciding expand arrows: the most one `filter-resources` request carries
 * (`FILTER_CHUNK` in `authz/http-authz.client.ts`, pinned equal by the spec), so each round is one PDP request.
 */
export const ARROW_VIEW_BATCH = 1000;

/** The arrow probe: the subset of `pageIds` the user may view (the listing's view filter, without its edit answer). */
export type ViewableProbe = (pageIds: string[]) => Promise<string[]>;

/**
 * Of `parentIds` (pages the listing returned), those whose own sidebar listing would be non-empty for `userId`, so a
 * child's expand arrow never reveals children the user would not be shown. Per child, the listing's own filters:
 * a live child in `spaceId`; on the grant-filtered path (`grantFiltered`: the parents' own listings are grant-filtered,
 * as under a parent whose lineage is not open) a grant on the child's own restriction; then PDP view (`viewable`).
 * The PDP is asked in rounds across the parents still undecided, so a parent stops costing checks once a listable
 * child is found. Cost: one indexed read of the parents' live children (plus one grant read of them when
 * grant-filtered), then at most ceil(N / ARROW_VIEW_BATCH) PDP requests for the N children left, since every round
 * but the last is full. Any failed read is a retryable 503, never a guessed arrow.
 */
export async function sidebarParentsWithListableChildren(
  db: KyselyDB,
  spaceId: string,
  userId: string,
  parentIds: string[],
  grantFiltered: boolean,
  viewable: ViewableProbe,
): Promise<Set<string>> {
  const listable = new Set<string>();
  if (parentIds.length === 0) return listable;
  const what = `parents=${parentIds.length}`;
  let children = await orUnavailable('children', what, () => liveChildren(db, spaceId, parentIds));
  if (grantFiltered && children.length > 0) {
    const ids = children.map((c) => c.id);
    const granted = new Set(await orUnavailable('grants', what, () => pagesGrantedToUser(db, userId, ids)));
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
    for (const id of await orUnavailable('pdp-view', what, () => viewable(batch))) {
      const parent = parentOf.get(id);
      if (parent === undefined) continue;
      listable.add(parent);
      pending.delete(parent);
    }
  }
  return listable;
}

/**
 * Expand arrows on a listing that is not PDP-filtered (the root, or a parent whose lineage is open, in a space with no
 * restriction rows): of `listed`, the pages whose arrow must not show. A listed page with a restriction of its own
 * lists grant-filtered, so its arrow follows that listing; any other listed page sits under an open lineage and lists
 * every live child, so it keeps upstream's arrow. This agrees with the listing's own test (`readLineageState` not
 * open): at the root or under an open parent, a page's lineage is non-open only through its own row; the accepted gap
 * is a walk the depth bound (`LIFECYCLE_MAX_DEPTH`) cuts short, which the cycle guard allows only at its deepest page.
 * Costs one indexed read when a listed page has children, and the PDP only for pages with a restriction of their own.
 */
export async function sidebarOpenListingHiddenArrows(
  db: KyselyDB,
  spaceId: string,
  userId: string,
  listed: Array<{ id: string; hasChildren?: unknown }>,
  viewable: ViewableProbe,
): Promise<Set<string>> {
  const withChildren = listed.filter((p) => p.hasChildren).map((p) => p.id);
  if (withChildren.length === 0) return new Set();
  const what = `parents=${withChildren.length}`;
  const own = await orUnavailable('restrictions', what, () => pagesWithOwnRestriction(db, withChildren));
  const listable = await sidebarParentsWithListableChildren(db, spaceId, userId, own, true, viewable);
  return new Set(own.filter((id) => !listable.has(id)));
}

/**
 * The listing's children of `parentIds`: live, in `spaceId`, in listing order. Throws on a failed read. Every child of
 * every parent, not a per-parent window: the read is bounded by the listed parents' children over the
 * `(space_id, parent_page_id, position)` index, and only the PDP rounds, which stop at a parent's first listable
 * child, cost per child.
 */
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

/** Of `pageIds`, those carrying a restriction of their own (a `page_access` row). Throws on a failed read. */
async function pagesWithOwnRestriction(db: KyselyDB, pageIds: string[]): Promise<string[]> {
  const res = await sql<{ pageId: string }>`
    select pa.page_id from page_access pa where pa.page_id = any(${pageIds}::uuid[])
  `.execute(db);
  return res.rows.map((r) => r.pageId);
}

/** Runs one read the decision needs; a failure is logged with its `read` label and becomes a retryable 503. */
async function orUnavailable<T>(read: string, what: string, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (err) {
    logger.error(`sidebar ${read} read for ${what} failed: ${(err as Error).message}`);
    throw authzUnavailable();
  }
}
