import { Injectable, NotFoundException } from '@nestjs/common';
import { InjectKysely } from 'nestjs-kysely';
import { sql } from 'kysely';
import { KyselyDB } from '@docmost/db/types/kysely.types';
import { generateJitteredKeyBetween } from 'fractional-indexing-jittered';
import { WorkspaceResolver } from './workspace-resolver';
import { PageLifecycleStateDto, TrashListDto } from './dto/page-lifecycle.dto';
import { LIFECYCLE_MAX_DEPTH, Lineage, readPageLineage } from './page-lineage';
import { timestamptz } from './iso-instant';

export interface DescendantFacts {
  restricted: boolean;
  trashed: boolean;
  crossSpace: boolean;
  /** False when the walk stopped early (depth bound or a cycle) — every flag must then be read as TRUE. */
  complete: boolean;
}

export interface LifecycleTarget {
  /** The requested parent (`null` = the space root). */
  parentPageId: string | null;
  exists: boolean;
  spaceId: string | null;
  deletedAt: string | null;
  /** Restricted ids on the target's self-and-ancestors walk — what a page placed under it would inherit. */
  restrictedLineageIds: string[];
  lineageComplete: boolean;
  /** The target is the page itself or one of its descendants (moving there would form a cycle). */
  isSelfOrDescendant: boolean;
  /** A position after the target's last live child (mirrors `PageService.nextPagePosition`). */
  nextPosition: string | null;
}

export interface PageLifecycleState {
  pageId: string;
  spaceId: string;
  parentPageId: string | null;
  /** The page's sibling position (1.9.0, #616) — lets the platform tell a move to where the page already is (a no-op). */
  position: string | null;
  deletedAt: string | null;
  /** The current parent's facts, or null for a root page (or a parent that cannot be read). */
  parent: { spaceId: string; deletedAt: string | null } | null;
  /** Restricted STRICT ancestors (the page itself excluded) — what the page inherits today. */
  restrictedAncestorIds: string[];
  ancestorsComplete: boolean;
  selfRestricted: boolean;
  /** Absent when the request set `includeDescendants: false` (the subtree is not walked). */
  descendants?: DescendantFacts;
  target?: LifecycleTarget;
}

export interface TrashedPageRow {
  id: string;
  title: string | null;
  icon: string | null;
  parentPageId: string | null;
  deletedAt: string;
  /** Display name of who trashed it — never an internal user id. */
  deletedBy: string | null;
}

interface PageRow {
  id: string;
  spaceId: string;
  parentPageId: string | null;
  position: string | null;
  deletedAt: Date | null;
}

const iso = (v: unknown): string | null => (v == null ? null : new Date(v as string).toISOString());

/**
 * CCC service-bridge — NOT upstream Docmost code (#485).
 *
 * FACTS about a page's place in the tree that the platform's `/v1` lifecycle routes (move, restore, trash list)
 * need and cannot read from the PDP: restriction lineage through TRASHED ancestors (a trashed page KEEPS its
 * SpiceDB edges and only a purge reaps them, ADR 0027; the walk reads the fork's rows because the PDP does not mark
 * a page trashed), descendants that are restricted / trashed / in another space, cycle membership, and the next
 * sibling position. POLICY stays in the platform — this serves facts only, workspace-scoped, and every walk is
 * cycle-safe and bounded, reporting incompleteness rather than guessing.
 */
@Injectable()
export class ServicePageLifecycleService {
  constructor(
    @InjectKysely() private readonly db: KyselyDB,
    private readonly workspaces: WorkspaceResolver,
  ) {}

  async lifecycleState(dto: PageLifecycleStateDto): Promise<PageLifecycleState> {
    const ws = await this.workspaces.resolveDefaultWorkspaceId();
    const page = await this.pageRow(ws, dto.pageId);
    if (!page) throw new NotFoundException('page not found');

    // At most two pool connections per request: the subtree walk runs beside one sequential chain of the other
    // reads, so a bulk preview's concurrent calls leave room in the pool.
    const [descendants, [parent, lineage, target]] = await Promise.all([
      dto.includeDescendants === false ? undefined : this.descendantFacts(ws, page.id, page.spaceId),
      (async () => {
        const parentRow = page.parentPageId ? await this.pageRow(ws, page.parentPageId) : null;
        const own = await this.lineage(ws, page.id, true);
        const tgt =
          dto.targetParentPageId === undefined ? undefined : await this.targetFacts(ws, page, dto.targetParentPageId);
        return [parentRow, own, tgt] as const;
      })(),
    ]);

    // The walk includes the page itself (depth 0) and is cycle-safe, so the page's id is on it at most once: its
    // own restriction is that entry, and every other restricted id is a strict ancestor.
    const state: PageLifecycleState = {
      pageId: page.id,
      spaceId: page.spaceId,
      parentPageId: page.parentPageId,
      position: page.position,
      deletedAt: iso(page.deletedAt),
      parent: parent ? { spaceId: parent.spaceId, deletedAt: iso(parent.deletedAt) } : null,
      restrictedAncestorIds: lineage.restrictedIds.filter((id) => id !== page.id),
      ancestorsComplete: lineage.complete,
      selfRestricted: lineage.restrictedIds.includes(page.id),
    };
    if (descendants) state.descendants = descendants;
    if (target) state.target = target;
    return state;
  }

  /**
   * The ROOTS of trashed subtrees in a space, newest first, keyset-paged on `(deletedAt ms, id)`. A trashed page
   * is a root when it has no parent, or its parent is live or in another space. A root whose lineage carries a
   * restriction — or whose lineage walk is incomplete, as it is for a page whose parent row is missing — is excluded
   * IN SQL, before the LIMIT, so a page is never filtered after the fact (and a page of results is never short
   * because of it). `excluded` is a UNION of a join and an anti-join (never an `OR` over a correlated sublink, which
   * the planner costs per row and which crosses the JIT thresholds at a few dozen roots).
   */
  async trash(dto: TrashListDto): Promise<{ items: TrashedPageRow[] }> {
    const ws = await this.workspaces.resolveDefaultWorkspaceId();
    const before = dto.before
      ? sql`and (date_trunc('milliseconds', c.deleted_at), c.id::text) < (${timestamptz('before.deletedAt', dto.before.deletedAt)}, ${dto.before.id})`
      : sql``;
    const res = await sql<{
      id: string;
      title: string | null;
      icon: string | null;
      parentPageId: string | null;
      deletedAt: Date;
      deletedBy: string | null;
    }>`
      with recursive cand as (
        select p.id, p.title, p.icon, p.parent_page_id, p.deleted_at, p.deleted_by_id
        from pages p
        left join pages par on par.id = p.parent_page_id and par.workspace_id = ${ws}
        where p.workspace_id = ${ws}
          and p.space_id = ${dto.spaceId}
          and p.deleted_at is not null
          and (p.parent_page_id is null or par.id is null or par.deleted_at is null or par.space_id <> p.space_id)
      ),
      anc(root_id, id, parent_page_id, depth, path) as (
        select c.id, c.id, c.parent_page_id, 0, array[c.id] from cand c
        union all
        select a.root_id, q.id, q.parent_page_id, a.depth + 1, a.path || q.id
        from anc a
        join pages q on q.id = a.parent_page_id and q.workspace_id = ${ws}
        where a.depth < ${LIFECYCLE_MAX_DEPTH} and not (q.id = any(a.path))
      ),
      excluded as (
        select a.root_id from anc a join page_access pa on pa.page_id = a.id
        union
        select a.root_id from anc a
        where a.parent_page_id is not null
          and not exists (select 1 from anc a2 where a2.root_id = a.root_id and a2.depth = a.depth + 1)
      )
      select c.id, c.title, c.icon, c.parent_page_id,
             date_trunc('milliseconds', c.deleted_at) as deleted_at,
             u.name as deleted_by
      from cand c
      left join users u on u.id = c.deleted_by_id
      where not exists (select 1 from excluded e where e.root_id = c.id)
      ${before}
      order by date_trunc('milliseconds', c.deleted_at) desc, c.id::text desc
      limit ${dto.limit + 1}
    `.execute(this.db);
    return {
      items: res.rows.map((r) => ({
        id: r.id,
        title: r.title,
        icon: r.icon,
        parentPageId: r.parentPageId,
        deletedAt: iso(r.deletedAt)!,
        deletedBy: r.deletedBy,
      })),
    };
  }

  private async pageRow(ws: string, id: string): Promise<PageRow | null> {
    const res = await sql<PageRow>`
      select id, space_id, parent_page_id, position, deleted_at from pages where id = ${id} and workspace_id = ${ws}
    `.execute(this.db);
    return res.rows[0] ?? null;
  }

  /** The shared restriction-lineage walk (`page-lineage.ts`), pinned to the workspace these facts are served for. */
  async lineage(ws: string, startId: string, includeSelf: boolean): Promise<Lineage> {
    return readPageLineage(this.db, startId, { includeSelf, workspaceId: ws });
  }

  /** Walk DOWN from `rootId` over every child (trashed included), cycle-safe and bounded. */
  async descendantFacts(ws: string, rootId: string, spaceId: string): Promise<DescendantFacts> {
    const res = await sql<{ restricted: boolean; trashed: boolean; crossSpace: boolean; incomplete: boolean }>`
      with recursive d(id, space_id, deleted_at, depth, path) as (
        select c.id, c.space_id, c.deleted_at, 1, array[${rootId}::uuid, c.id]
        from pages c
        where c.parent_page_id = ${rootId} and c.workspace_id = ${ws} and c.id <> ${rootId}
        union all
        select c.id, c.space_id, c.deleted_at, d.depth + 1, d.path || c.id
        from d
        join pages c on c.parent_page_id = d.id and c.workspace_id = ${ws}
        where d.depth < ${LIFECYCLE_MAX_DEPTH} and not (c.id = any(d.path))
      )
      select
        coalesce(bool_or(exists (select 1 from page_access pa where pa.page_id = d.id)), false) as restricted,
        coalesce(bool_or(d.deleted_at is not null), false) as trashed,
        coalesce(bool_or(d.space_id <> ${spaceId}), false) as cross_space,
        exists (
          select 1 from d d2
          join pages c on c.parent_page_id = d2.id and c.workspace_id = ${ws}
          where d2.depth >= ${LIFECYCLE_MAX_DEPTH} or c.id = any(d2.path)
        ) as incomplete
      from d
    `.execute(this.db);
    const r = res.rows[0];
    const complete = !r?.incomplete;
    return {
      // An incomplete walk may have missed any of these, so each reads as TRUE (fail closed).
      restricted: !complete || !!r?.restricted,
      trashed: !complete || !!r?.trashed,
      crossSpace: !complete || !!r?.crossSpace,
      complete,
    };
  }

  private async targetFacts(
    ws: string,
    page: { id: string; spaceId: string },
    targetParentPageId: string | null,
  ): Promise<LifecycleTarget> {
    if (targetParentPageId === null) {
      return {
        parentPageId: null,
        exists: true,
        spaceId: page.spaceId,
        deletedAt: null,
        restrictedLineageIds: [],
        lineageComplete: true,
        isSelfOrDescendant: false,
        nextPosition: await this.nextPosition(page.spaceId, null),
      };
    }
    const target = await this.pageRow(ws, targetParentPageId);
    if (!target) {
      return {
        parentPageId: targetParentPageId,
        exists: false,
        spaceId: null,
        deletedAt: null,
        restrictedLineageIds: [],
        lineageComplete: false,
        isSelfOrDescendant: false,
        nextPosition: null,
      };
    }
    const lineage = await this.lineage(ws, target.id, true);
    const nextPosition = await this.nextPosition(target.spaceId, target.id);
    return {
      parentPageId: target.id,
      exists: true,
      spaceId: target.spaceId,
      deletedAt: iso(target.deletedAt),
      restrictedLineageIds: lineage.restrictedIds,
      lineageComplete: lineage.complete,
      // The target's walk up passes through the page ⇒ the target is the page or sits beneath it.
      isSelfOrDescendant: lineage.chain.includes(page.id),
      nextPosition,
    };
  }

  /**
   * Mirrors `PageService.nextPagePosition` (page.service.ts) — same live-only filter, same `COLLATE "C"` order —
   * without importing PageModule (it drags CollaborationModule/lib0 into the service bridge's DI graph). A pg
   * spec pins that the result sorts after every live sibling.
   */
  async nextPosition(spaceId: string, parentPageId: string | null): Promise<string> {
    const res = await sql<{ position: string | null }>`
      select position from pages
      where space_id = ${spaceId}
        and deleted_at is null
        and ${parentPageId === null ? sql`parent_page_id is null` : sql`parent_page_id = ${parentPageId}`}
      order by position collate "C" desc
      limit 1
    `.execute(this.db);
    const last = res.rows[0]?.position ?? null;
    return generateJitteredKeyBetween(last, null);
  }
}
