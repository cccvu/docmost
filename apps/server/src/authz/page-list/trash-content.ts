import { Logger } from '@nestjs/common';
import { sql } from 'kysely';
import { KyselyDB } from '@docmost/db/types/kysely.types';
import { Json } from '@docmost/db/types/db';
import { CursorPaginationResult, defaultEncodeCursor } from '@docmost/db/pagination/cursor-pagination';
import { PaginationOptions } from '@docmost/db/pagination/pagination-options';
import { PageRepo } from '@docmost/db/repos/page/page.repo';
import { PagePermissionRepo } from '@docmost/db/repos/page/page-permission.repo';
import { CURSOR_KEY, LABEL_SCAN, authorizedKeysetPage, clampLimit, scanBudget } from '../pdp-label.repo';
import { contentBudgetCut } from './list-content-budget';

/**
 * CCC integration — NOT upstream Docmost code.
 *
 * The trash list (`PageService.getDeletedSpacePages` → `listTrashPage`). The repo's trashed-page rows are filtered by
 * the access gate first (`authorizedTrashPage`, the filter-then-retrieve walk `authorizedKeysetPage`); only viewable
 * rows are paged, reach a cursor, or count toward the content budget. The walk keeps the repo's keyset and cursor
 * format ([deletedAt desc, id desc]).
 *
 * Content is then read for the returned rows in one statement, in list order, and returned only while the running
 * total of their stored JSON text stays within `TRASH_CONTENT_BUDGET_BYTES`. A forward page (no `beforeCursor`, or a
 * `cursor`) ends at the first row past the budget: `hasNextPage` is set and `nextCursor` points after the last row
 * kept. Its first row is always kept; alone past the budget it comes back with `content: null` and
 * `contentOmitted: true`. A backward page (`beforeCursor` only) is not cut, since its cursors walk the other way:
 * each row past the budget is flagged instead. A row no longer in this space's trash when its content is read
 * (purged or restored in between) is dropped from the page.
 */

/**
 * The most content, in bytes of stored JSON text, one trash-list response carries; a first row alone over it is
 * returned without its content. It bounds the response, not the database's work: every listed row is sized.
 */
export const TRASH_CONTENT_BUDGET_BYTES = 4 * 1024 * 1024;

export interface TrashContent {
  content: Json | null;
  /** True when the page's content was left out to keep the response within its budget; `content` is then null. */
  contentOmitted: boolean;
}

/** One row of the content read, keyed by the list position it was asked for. */
export interface TrashContentRow {
  id: string;
  /** False when the page is no longer in this space's trash. */
  found: boolean;
  /** Bytes of stored JSON text of this row and every row before it (int8: a string without the driver's parser). */
  total: number | string;
  /** The page's content, or null once `total` is past the budget. */
  content: Json | null;
}

/** Reads `ids`' content in list order: one statement, content only while the running total is within `budget`. */
export async function readTrashContent(
  db: KyselyDB,
  spaceId: string,
  ids: string[],
  budget: number = TRASH_CONTENT_BUDGET_BYTES,
): Promise<TrashContentRow[]> {
  if (ids.length === 0) return [];
  const { rows } = await sql<TrashContentRow>`
    select t.id, t.found, t.total, case when t.total <= ${budget}::bigint then t.content end as content
    from (
      select l.id, l.ord, p.id is not null as found, p.content,
        (sum(coalesce(octet_length(p.content::text), 0)) over (order by l.ord))::bigint as total
      from unnest(${ids}::uuid[]) with ordinality as l(id, ord)
      left join pages p on p.id = l.id and p.space_id = ${spaceId}::uuid and p.deleted_at is not null
    ) t
    order by t.ord`.execute(db);
  return rows;
}

type TrashRow = { id: string; deletedAt: Date | string | null };

/**
 * The repo's own cursor for `row` (same fields and encoding as `getDeletedPagesInSpace`'s paginator). `deleted_at` is
 * millisecond-precise: its only writer, `PageRepo.removePage`, stamps a JS Date.
 */
export function trashCursor(row: TrashRow): string {
  const deletedAt = row.deletedAt instanceof Date ? row.deletedAt : new Date(row.deletedAt as string);
  return defaultEncodeCursor([['deletedAt', deletedAt], ['id', row.id]] as never);
}

/**
 * Applies `rows` (from `readTrashContent` over `result.items`' ids, in order) to `result`: see the module comment.
 * Pure, so the cut is unit-tested without a database.
 */
export function applyTrashContent<T extends TrashRow>(
  result: CursorPaginationResult<T>,
  rows: TrashContentRow[],
  opts: { budget?: number; backward: boolean },
): CursorPaginationResult<T & TrashContent> {
  const budget = opts.budget ?? TRASH_CONTENT_BUDGET_BYTES;
  const items = result.items;
  if (rows.length !== items.length || rows.some((r, i) => r.id !== items[i].id)) {
    throw new Error('trash content rows do not match the listed pages');
  }
  const { over, keep: cut } = contentBudgetCut(rows.map((r) => r.total), budget, opts.backward);
  const out: Array<T & TrashContent> = [];
  for (let i = 0; i < cut; i++) {
    if (!rows[i].found) continue;
    out.push({ ...items[i], content: over[i] ? null : rows[i].content, contentOmitted: over[i] });
  }
  if (cut === items.length) return { items: out, meta: result.meta };
  return { items: out, meta: { ...result.meta, hasNextPage: true, nextCursor: trashCursor(items[cut - 1]) } };
}

/** The trash list's content, within its byte budget: `readTrashContent` then `applyTrashContent`. */
export async function attachTrashContent<T extends TrashRow>(
  db: KyselyDB,
  result: CursorPaginationResult<T>,
  spaceId: string,
  pagination: { cursor?: string; beforeCursor?: string },
): Promise<CursorPaginationResult<T & TrashContent>> {
  const rows = await readTrashContent(db, spaceId, result.items.map((p) => p.id));
  return applyTrashContent(result, rows, { backward: !!pagination.beforeCursor && !pagination.cursor });
}

export interface TrashListDeps {
  db: KyselyDB;
  pageRepo: Pick<PageRepo, 'getDeletedPagesInSpace'>;
  pagePermissionRepo: Pick<PagePermissionRepo, 'filterAccessiblePageIds'>;
}

type TrashListRow = Awaited<ReturnType<PageRepo['getDeletedPagesInSpace']>>['items'][number];

const logger = new Logger('TrashList');

/**
 * One page of the trash list over the rows the caller may view: the repo's rows, in the repo's windows, through the
 * access gate (the only access decision; a gate that cannot answer throws), then paged.
 */
export async function authorizedTrashPage(
  deps: Pick<TrashListDeps, 'pageRepo' | 'pagePermissionRepo'>,
  spaceId: string,
  userId: string,
  pagination: PaginationOptions,
): Promise<CursorPaginationResult<TrashListRow>> {
  const perPage = clampLimit(pagination.limit);
  const result = await authorizedKeysetPage<TrashListRow>({
    perPage,
    metaLimit: pagination.limit,
    cursor: pagination.cursor,
    beforeCursor: pagination.beforeCursor,
    window: LABEL_SCAN.PAGE_WINDOW,
    budget: scanBudget(perPage + 1),
    fetchWindow: async (b) => {
      const win = await deps.pageRepo.getDeletedPagesInSpace(spaceId, {
        ...pagination,
        limit: b.perPage,
        cursor: b.cursor,
        beforeCursor: b.beforeCursor,
      });
      return { items: win.items.map((row) => ({ ...row, [CURSOR_KEY]: trashCursor(row) })), meta: win.meta };
    },
    gate: async (rows) => {
      const ids = await deps.pagePermissionRepo.filterAccessiblePageIds({ pageIds: rows.map((r) => r.id), userId, spaceId });
      return { allowed: new Set(ids), cost: rows.length, undecided: new Set<string>() };
    },
    onTruncated: (info) =>
      logger.warn(
        `trash list hit the candidate scan budget (${info.budget}, spent ${info.spent}) before collecting ` +
          `${info.need} viewable rows (collected ${info.collected}, userId=${userId}, spaceId=${spaceId}); ` +
          `the page may be incomplete`,
      ),
  });
  // The walk's empty page is canonical (`hasPrevPage: false`); after a `cursor` the repo's paginator answers
  // `hasPrevPage: true`, which the trash view's pager relies on.
  if (result.items.length === 0 && pagination.cursor) {
    return { items: [], meta: { ...result.meta, hasPrevPage: true, prevCursor: null, nextCursor: null } };
  }
  return result;
}

/** The trash list: `authorizedTrashPage`, then the returned rows' content within the byte budget. */
export async function listTrashPage(
  deps: TrashListDeps,
  spaceId: string,
  userId: string,
  pagination: PaginationOptions,
): Promise<CursorPaginationResult<TrashListRow & TrashContent>> {
  const page = await authorizedTrashPage(deps, spaceId, userId, pagination);
  return attachTrashContent(deps.db, page, spaceId, pagination);
}
