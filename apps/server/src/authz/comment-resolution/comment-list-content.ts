import { SelectQueryBuilder, sql } from 'kysely';
import { Comments, DB, Json } from '@docmost/db/types/db';
import { KyselyDB } from '@docmost/db/types/kysely.types';
import { CursorPaginationResult, defaultEncodeCursor } from '@docmost/db/pagination/cursor-pagination';
import { contentBudgetCut } from '../page-list/list-content-budget';

/**
 * CCC integration — NOT upstream Docmost code.
 *
 * The comment list (`CommentRepo.findPageComments`) in two reads. The paginated query selects every `comments` column
 * but `content` (`selectCommentListColumns`); `attachBoundedCommentContent` then reads the content of the returned
 * rows only, in one statement, in list order, computing each row's stored JSON text size once. Two bounds apply:
 *   - per row: a row over `COMMENT_LIST_CONTENT_MAX_BYTES` comes back with `content: null` and `contentOmitted: true`,
 *     and counts 0 toward the response. New writes are held well under it (`COMMENT_CONTENT_MAX_BYTES`, plus the
 *     stored form's spacing and expanded numbers), so only rows stored before that cap are ever left out;
 *   - per response: a running total of the other rows' sizes, in list order, against
 *     `COMMENT_LIST_CONTENT_BUDGET_BYTES`. A forward page ends at the first row past it (`contentBudgetCut`):
 *     `hasNextPage` is set and `nextCursor` points after the last row kept, in the repo's cursor (`id` ascending). Its
 *     first row is always kept, flagged if alone past the budget. A backward page (`beforeCursor` only) is not cut:
 *     its rows past the budget are flagged.
 *
 * A listed comment that is gone when the content is read (deleted in between) is dropped from the page, and adds
 * nothing to the total.
 */

/** The most stored JSON text, in bytes, of a comment whose content a comment list returns. */
export const COMMENT_LIST_CONTENT_MAX_BYTES = 512 * 1024;

/**
 * The most comment content, in bytes of stored JSON text, one comment-list response carries; a first row alone over
 * it is returned without its content. It bounds the response, not the database's work: every listed row is sized.
 */
export const COMMENT_LIST_CONTENT_BUDGET_BYTES = 4 * 1024 * 1024;

/** Every `comments` column but `content`: a column missing here (or one that no longer exists) fails to compile. */
export type CommentColumnList = Record<Exclude<keyof Comments, 'content'>, true>;

export const COMMENT_LIST_COLUMNS = {
  createdAt: true,
  creatorId: true,
  deletedAt: true,
  editedAt: true,
  id: true,
  lastEditedById: true,
  pageId: true,
  parentCommentId: true,
  resolvedAt: true,
  resolvedById: true,
  selection: true,
  spaceId: true,
  type: true,
  updatedAt: true,
  workspaceId: true,
} as const satisfies CommentColumnList;

const COLUMN_REFS = (Object.keys(COMMENT_LIST_COLUMNS) as Array<keyof typeof COMMENT_LIST_COLUMNS>).map(
  (c) => `comments.${c}` as const,
);

/** Selects every `comments` column but `content`, for `.$call(...)` in place of `.selectAll('comments')`. */
export function selectCommentListColumns<O>(qb: SelectQueryBuilder<DB, 'comments', O>) {
  return qb.select(COLUMN_REFS);
}

export interface CommentListContent {
  content: Json | null;
  /** True when the comment's content was left out (over the per-row bound or the response budget); `content` is null. */
  contentOmitted: boolean;
}

/** One row of the content read, keyed by the list position it was asked for. */
export interface CommentContentRow {
  id: string;
  /** False when the comment is no longer on this page. */
  found: boolean;
  /** True when this comment's stored JSON text is over `COMMENT_LIST_CONTENT_MAX_BYTES`; it counts 0 toward `total`. */
  omitted: boolean;
  /** Bytes of stored JSON text of this row and every row before it, omitted rows counting 0 (int8: may be a string). */
  total: number | string;
  /** The comment's content, or null when omitted or once `total` is past the budget. */
  content: Json | null;
}

/** Reads `ids`' content on `pageId` in list order: one statement, each row sized once (see the module comment). */
export async function readCommentContent(
  db: KyselyDB,
  pageId: string,
  ids: string[],
  budget: number = COMMENT_LIST_CONTENT_BUDGET_BYTES,
): Promise<CommentContentRow[]> {
  if (ids.length === 0) return [];
  const max = COMMENT_LIST_CONTENT_MAX_BYTES;
  // `offset 0` keeps the sizing subquery from being inlined, which would serialize the content once per reference.
  const { rows } = await sql<CommentContentRow>`
    select t.id, t.found, t.omitted, t.total,
      case when not t.omitted and t.total <= ${budget}::bigint then t.content end as content
    from (
      select s.id, s.ord, s.found, s.content, s.size > ${max}::bigint as omitted,
        (sum(case when s.size > ${max}::bigint then 0 else s.size end) over (order by s.ord))::bigint as total
      from (
        select l.id, l.ord, c.id is not null as found, c.content,
          coalesce(octet_length(c.content::text), 0)::bigint as size
        from unnest(${ids}::uuid[]) with ordinality as l(id, ord)
        left join comments c on c.id = l.id and c.page_id = ${pageId}::uuid
        offset 0
      ) s
    ) t
    order by t.ord`.execute(db);
  return rows;
}

/**
 * Applies `rows` (from `readCommentContent` over `result.items`' ids, in order) to `result`: see the module comment.
 * Pure, so the cut is unit-tested without a database.
 */
export function applyCommentContent<T extends { id: string }>(
  result: CursorPaginationResult<T>,
  rows: CommentContentRow[],
  opts: { budget?: number; backward: boolean },
): CursorPaginationResult<T & CommentListContent> {
  const budget = opts.budget ?? COMMENT_LIST_CONTENT_BUDGET_BYTES;
  const items = result.items;
  if (rows.length !== items.length || rows.some((r, i) => r.id !== items[i].id)) {
    throw new Error('comment content rows do not match the listed comments');
  }
  const { over, keep } = contentBudgetCut(rows.map((r) => r.total), budget, opts.backward);
  const out: Array<T & CommentListContent> = [];
  for (let i = 0; i < keep; i++) {
    if (!rows[i].found) continue;
    const omitted = rows[i].omitted || over[i];
    out.push({ ...items[i], content: omitted ? null : rows[i].content, contentOmitted: omitted });
  }
  if (keep === items.length) return { items: out, meta: result.meta };
  // The repo's cursor: `fields: [{ expression: 'id', direction: 'asc' }]`.
  const nextCursor = defaultEncodeCursor([['id', items[keep - 1].id]] as never);
  return { items: out, meta: { ...result.meta, hasNextPage: true, nextCursor } };
}

/** The comment list's content, bounded per row and per response: `readCommentContent` then `applyCommentContent`. */
export async function attachBoundedCommentContent<T extends { id: string }>(
  db: KyselyDB,
  pageId: string,
  result: CursorPaginationResult<T>,
  pagination: { cursor?: string; beforeCursor?: string },
): Promise<CursorPaginationResult<T & CommentListContent>> {
  const rows = await readCommentContent(db, pageId, result.items.map((c) => c.id));
  return applyCommentContent(result, rows, { backward: !!pagination.beforeCursor && !pagination.cursor });
}
