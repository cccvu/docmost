import { Logger } from '@nestjs/common';
import { sql } from 'kysely';
import { KyselyDB } from '@docmost/db/types/kysely.types';
import { authzUnavailable } from '../authz/authz-unavailable';

/**
 * CCC service-bridge — NOT upstream Docmost code (#485, #524).
 *
 * The ONE restriction-lineage walk over the fork's own rows, shared by the `/v1` lifecycle facts
 * (`ServicePageLifecycleService`), the PEP (`PdpPagePermissionRepo`, #524), the live-connection revalidator
 * (`LiveAccessRevalidator`, #501), the duplicate's copy guard (`authz/page-copy`, #573), the realtime page events
 * (`authz/ws-connection/realtime-page-events.ts`) and the sidebar's child listing (`PageService.getSidebarPages`), so
 * none of them can disagree about which pages sit in a restricted section. It reads `pages`/`page_access` directly because the PDP
 * cannot answer this for a page it has not placed: a new or re-parented page has no `#space`/`#parent` edge until
 * the relay projects it. (A trashed page keeps its edges, ADR 0027 Release B; only a purge reaps them.)
 */

/**
 * Bound on every tree walk. Real page trees are a handful of levels deep; a walk that reaches this bound — or
 * meets a cycle, or a parent it cannot read — is reported as INCOMPLETE, and every caller treats an incomplete
 * lineage as restricted (fail closed). Nothing here ever reports "unrestricted" for a lineage it did not finish.
 * The same number as the cycle guard's bound (`CYCLE_GUARD_MAX_DEPTH`, pinned equal by a spec). The guard walks from
 * the new PARENT and this walk from the page itself, so they sit one level apart: the deepest page the guard lets a
 * move build (a 1026-page chain) is read as incomplete — and so as locked — by the PDP's `lineage_restricted` marker
 * (#545). That is the safe side; every shallower tree reads complete.
 */
export const LIFECYCLE_MAX_DEPTH = 1024;

/** A page's restriction lineage: the restricted ids on the walk, and whether the walk reached a root. */
export interface Lineage {
  /** Every page id on the walk, nearest first (the start page first when it was included). */
  chain: string[];
  /** The ids on the walk that carry a restriction (a `page_access` row). */
  restrictedIds: string[];
  /** False when the walk stopped early: depth bound, a cycle, or an unreadable parent. */
  complete: boolean;
}

/**
 * Walk UP from `startId` (trashed pages included — a trashed ancestor's restriction still governs), cycle-safe and
 * bounded. `includeSelf` decides whether the start page counts toward `restrictedIds`. The walk never leaves the
 * start page's workspace: `workspaceId` pins the start row to it, and without one the start row's own workspace is
 * carried down the walk. It is complete only when it ends at a page with no parent; a cycle, the depth bound or a
 * parent it cannot read (missing, or in another workspace) end it early — and a start page it cannot read yields
 * an empty, incomplete walk.
 */
export async function readPageLineage(
  db: KyselyDB,
  startId: string,
  opts: { includeSelf: boolean; workspaceId?: string },
): Promise<Lineage> {
  const inWorkspace =
    opts.workspaceId === undefined
      ? sql``
      : sql`and p.workspace_id = ${opts.workspaceId}`;
  const res = await sql<{
    id: string;
    parentPageId: string | null;
    depth: number;
    restricted: boolean;
  }>`
    with recursive anc(id, parent_page_id, workspace_id, depth, path) as (
      select p.id, p.parent_page_id, p.workspace_id, 0, array[p.id]
      from pages p where p.id = ${startId} ${inWorkspace}
      union all
      select q.id, q.parent_page_id, q.workspace_id, a.depth + 1, a.path || q.id
      from anc a
      join pages q on q.id = a.parent_page_id and q.workspace_id = a.workspace_id
      where a.depth < ${LIFECYCLE_MAX_DEPTH} and not (q.id = any(a.path))
    )
    select a.id, a.parent_page_id, a.depth,
           exists (select 1 from page_access pa where pa.page_id = a.id) as restricted
    from anc a
    order by a.depth
  `.execute(db);
  const rows = res.rows;
  const last = rows[rows.length - 1];
  return {
    chain: rows.map((r) => r.id),
    restrictedIds: rows
      .filter((r) => r.restricted && (opts.includeSelf || Number(r.depth) > 0))
      .map((r) => r.id),
    complete: !!last && last.parentPageId === null,
  };
}

/**
 * #524: may a page the PDP has not placed NOT fall back to the space role? True unless the walk reached a root with
 * no restriction on it — so a restricted lineage, a walk that stopped early and a page with no row all deny. The ONE
 * rule, shared by the connect-time PEP and the live-connection revalidator so the two can never disagree.
 */
export function lineageRestricted(l: Lineage): boolean {
  return !l.complete || l.restrictedIds.length > 0;
}

const logger = new Logger('PageLineage');

/**
 * A page's lineage as a decision reads it (the page itself included): `open` only for a walk that reached a root with
 * no restriction on it; `incomplete` for a walk that stopped early or a page with no row; `unreadable` for a failed
 * read. Never throws. Logs `PAGE_LINEAGE_INCOMPLETE` / `PAGE_LINEAGE_READ_FAILED` (#524).
 */
export type LineageState = 'open' | 'restricted' | 'incomplete' | 'unreadable';

export async function readLineageState(db: KyselyDB, pageId: string): Promise<LineageState> {
  try {
    const lineage = await readPageLineage(db, pageId, { includeSelf: true });
    if (!lineage.complete) {
      if (lineage.chain.length > 0) {
        logger.warn(
          `PAGE_LINEAGE_INCOMPLETE page=${pageId}: its ancestor walk stopped early (a cycle, the depth bound or an unreadable parent); denied (#524)`,
        );
      }
      return 'incomplete';
    }
    return lineage.restrictedIds.length > 0 ? 'restricted' : 'open';
  } catch (err) {
    logger.error(
      `PAGE_LINEAGE_READ_FAILED page=${pageId}: could not read its restriction lineage; denied (#524): ${(err as Error).message}`,
    );
    return 'unreadable';
  }
}

/**
 * #524: may a page NOT be treated as unrestricted? True for a restricted lineage, one the walk could not finish
 * (a cycle, the depth bound, a parent it cannot read) or begin (no row), and a failed read (`lineageRestricted`'s rule).
 */
export async function lineageDenies(db: KyselyDB, pageId: string): Promise<boolean> {
  return (await readLineageState(db, pageId)) !== 'open';
}

/**
 * Of `userIds`, those holding a grant on the page's OWN restriction (a `page_permissions` row on its `page_access`),
 * directly or through a group, all within the page's workspace. Read from the fork's rows only, so the answer never
 * depends on the PDP having projected the restriction. Throws on a failed read (callers fail closed).
 */
export async function grantHoldersForPage(db: KyselyDB, pageId: string, userIds: string[]): Promise<string[]> {
  if (userIds.length === 0) return [];
  const res = await sql<{ userId: string }>`
    select distinct cu.user_id
    from unnest(${userIds}::uuid[]) as cu(user_id)
    join page_access pa on pa.page_id = ${pageId}
    join pages p on p.id = pa.page_id and p.workspace_id = pa.workspace_id
    join users u on u.id = cu.user_id and u.workspace_id = pa.workspace_id
    where exists (
      select 1 from page_permissions pp
      where pp.page_access_id = pa.id
        and (
          pp.user_id = cu.user_id
          or exists (
            select 1 from group_users gu
            join groups g on g.id = gu.group_id and g.workspace_id = pa.workspace_id and g.deleted_at is null
            where gu.user_id = cu.user_id and gu.group_id = pp.group_id
          )
        )
    )
  `.execute(db);
  return res.rows.map((r) => r.userId);
}

/**
 * Of `pageIds`, those whose OWN restriction grants `userId` (directly or through a group), within the page's
 * workspace; a page with no restriction of its own is never in the answer. Throws on a failed read.
 */
export async function pagesGrantedToUser(db: KyselyDB, userId: string, pageIds: string[]): Promise<string[]> {
  if (pageIds.length === 0) return [];
  const res = await sql<{ pageId: string }>`
    select distinct pa.page_id
    from page_access pa
    join pages p on p.id = pa.page_id and p.workspace_id = pa.workspace_id
    join users u on u.id = ${userId} and u.workspace_id = pa.workspace_id
    where pa.page_id = any(${pageIds}::uuid[])
      and exists (
        select 1 from page_permissions pp
        where pp.page_access_id = pa.id
          and (
            pp.user_id = u.id
            or exists (
              select 1 from group_users gu
              join groups g on g.id = gu.group_id and g.workspace_id = pa.workspace_id and g.deleted_at is null
              where gu.user_id = u.id and gu.group_id = pp.group_id
            )
          )
      )
  `.execute(db);
  return res.rows.map((r) => r.pageId);
}

/**
 * The sidebar's child listing under `parentPageId` (`PageService.getSidebarPages`, in a space with no restriction
 * rows): null when the parent's lineage is open (upstream lists every child); otherwise the children `userId` holds a
 * grant on, which the caller intersects with the PDP's view answer. A restricted, incomplete or unreadable parent
 * lineage all take the filtered path. A failed grant read is a 503, never an empty or partial list (#716).
 */
export async function sidebarChildGrants(
  db: KyselyDB,
  parentPageId: string | undefined,
  userId: string,
  childIds: string[],
): Promise<Set<string> | null> {
  if (!parentPageId) return null;
  if ((await readLineageState(db, parentPageId)) === 'open') return null;
  try {
    return new Set(await pagesGrantedToUser(db, userId, childIds));
  } catch (err) {
    logger.error(`sidebar child grants for page=${parentPageId} could not be read: ${(err as Error).message}`);
    throw authzUnavailable();
  }
}
