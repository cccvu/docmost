import { Logger } from '@nestjs/common';
import { KyselyDB } from '@docmost/db/types/kysely.types';
import { authzUnavailable } from '../authz-unavailable';
import {
  pagesGrantedToUser,
  parentsWithGrantedChildren,
  readLineageState,
} from '../../service-bridge/page-lineage';

/**
 * CCC authorization integration — NOT upstream Docmost code.
 *
 * The sidebar's child listing (`PageService.getSidebarPages`, seam #121) in a space with no restriction rows: under a
 * parent whose own lineage is not open a child is listed only when the user may view it AND holds a grant on its own
 * restriction. Grant rows are read from the fork's own tables, independent of projection, so the intersection holds
 * while the PDP's copy of a restriction catches up. Every read the decision
 * needs that fails is a retryable 503, never an empty or partial list (#716).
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

/**
 * The parents whose expand arrow shows, of the ids the PDP says have a viewable child. On the grant-filtered path
 * (`grantedChildren` non-null) a listed child's own children are grant-filtered too when expanded, so only a parent
 * with a granted live child keeps its arrow. The two sets are checked separately, so a parent whose viewable child and
 * granted child differ keeps an arrow over an empty expansion; it never hides a real child.
 */
export async function sidebarParentsWithChildren(
  db: KyselyDB,
  grantedChildren: Set<string> | null,
  userId: string,
  pdpParentIds: string[],
): Promise<Set<string>> {
  if (!grantedChildren || pdpParentIds.length === 0) return new Set(pdpParentIds);
  return new Set(
    await orUnavailable(`parents=${pdpParentIds.length}`, () => parentsWithGrantedChildren(db, userId, pdpParentIds)),
  );
}

async function orUnavailable<T>(what: string, read: () => Promise<T>): Promise<T> {
  try {
    return await read();
  } catch (err) {
    logger.error(`sidebar grants for ${what} could not be read: ${(err as Error).message}`);
    throw authzUnavailable();
  }
}
