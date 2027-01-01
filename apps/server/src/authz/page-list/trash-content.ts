import { sql } from 'kysely';
import { KyselyDB } from '@docmost/db/types/kysely.types';
import { Json } from '@docmost/db/types/db';
import { CursorPaginationResult, defaultEncodeCursor } from '@docmost/db/pagination/cursor-pagination';

/**
 * CCC integration — NOT upstream Docmost code.
 *
 * The trash list (`PageService.getDeletedSpacePages`) returns each trashed page's content for its preview. The repo
 * lists the page rows without content; this reads the content of the listed pages in one statement, in list order,
 * and returns it only while the running total of their stored JSON text stays within `TRASH_CONTENT_BUDGET_BYTES`,
 * which bounds response memory however large the trashed pages are.
 *
 * A forward page (no `beforeCursor`, or a `cursor`) ends at the first row past the budget: `hasNextPage` is set and
 * `nextCursor` points after the last row kept, so the next request continues from the cut. Its first row is always
 * kept; alone past the budget it comes back with `content: null` and `contentOmitted: true`. A backward page
 * (`beforeCursor` only) is not cut, since its cursors walk the other way: each row past the budget is flagged instead.
 *
 * The rows are read BEFORE the caller's access filter, so every row the caller returns was read before its access
 * decision. A listed page that is no longer in this space's trash when the content is read (purged or restored in
 * between) is dropped from the page: it no longer belongs in the trash list, and nothing is returned for it.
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
  const over = rows.map((r) => Number(r.total) > budget);
  const firstOver = over.indexOf(true);
  const cut = !opts.backward && firstOver !== -1 ? Math.max(firstOver, 1) : items.length;
  const out: Array<T & TrashContent> = [];
  for (let i = 0; i < cut; i++) {
    if (!rows[i].found) continue;
    out.push({ ...items[i], content: over[i] ? null : rows[i].content, contentOmitted: over[i] });
  }
  if (cut === items.length) return { items: out, meta: result.meta };
  const last = items[cut - 1];
  const deletedAt = last.deletedAt instanceof Date ? last.deletedAt : new Date(last.deletedAt as string);
  return {
    items: out,
    meta: { ...result.meta, hasNextPage: true, nextCursor: defaultEncodeCursor([['deletedAt', deletedAt], ['id', last.id]] as never) },
  };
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
