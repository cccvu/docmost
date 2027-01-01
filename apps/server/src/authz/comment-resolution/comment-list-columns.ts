import { SelectQueryBuilder, sql } from 'kysely';
import { Comments, DB, Json } from '@docmost/db/types/db';
import { KyselyDB } from '@docmost/db/types/kysely.types';
import { CursorPaginationResult } from '@docmost/db/pagination/cursor-pagination';

/**
 * CCC integration — NOT upstream Docmost code.
 *
 * The comment list (`CommentRepo.findPageComments`) in two reads. The paginated query selects every `comments` column
 * but `content` (`selectCommentListColumns`); `attachBoundedCommentContent` then reads the content of the returned
 * rows only, in one statement, computing each row's stored JSON text size once. A row returns its `content` while
 * that size is at most `COMMENT_LIST_CONTENT_MAX_BYTES`, which bounds response memory per row; a row over it comes
 * back with `content: null` and `contentOmitted: true`. New writes are held well under it (`COMMENT_CONTENT_MAX_BYTES`,
 * plus the stored form's spacing and expanded numbers), so only rows stored before that cap are ever left out.
 *
 * A listed comment that is gone when the content is read (deleted in between) is dropped from the page; the
 * pagination meta is the first read's.
 */

/** The most stored JSON text, in bytes, of a comment whose content a comment list returns. */
export const COMMENT_LIST_CONTENT_MAX_BYTES = 512 * 1024;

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
  /** True when the comment's content is over `COMMENT_LIST_CONTENT_MAX_BYTES`; `content` is then null. */
  contentOmitted: boolean;
}

export interface CommentContentRow extends CommentListContent {
  id: string;
}

/** Reads `ids`' content on `pageId` in one statement, each row's size computed once (see the module comment). */
export async function readBoundedCommentContent(db: KyselyDB, pageId: string, ids: string[]): Promise<CommentContentRow[]> {
  if (ids.length === 0) return [];
  const max = sql.lit(COMMENT_LIST_CONTENT_MAX_BYTES);
  const size = sql.ref('comment_size.n');
  // `offset 0` keeps the subquery from being inlined, which would serialize the content once per reference.
  return (await db
    .selectFrom('comments')
    .innerJoinLateral(
      sql<{ n: number }>`(select coalesce(octet_length(${sql.ref('comments.content')}::text), 0) as n offset 0)`.as(
        'comment_size',
      ),
      (join) => join.onTrue(),
    )
    .select('comments.id')
    .select(sql<Json | null>`case when ${size} <= ${max} then ${sql.ref('comments.content')} end`.as('content'))
    .select(sql<boolean>`${size} > ${max}`.as('contentOmitted'))
    .where(sql<boolean>`${sql.ref('comments.id')} = any(${ids}::uuid[])`)
    .where('comments.pageId', '=', pageId)
    .execute()) as CommentContentRow[];
}

/** Applies `rows` to `result`, in its order; an item with no row is dropped. Pure. */
export function applyBoundedCommentContent<T extends { id: string }>(
  result: CursorPaginationResult<T>,
  rows: CommentContentRow[],
): CursorPaginationResult<T & CommentListContent> {
  const byId = new Map(rows.map((r) => [r.id, r]));
  const items: Array<T & CommentListContent> = [];
  for (const item of result.items) {
    const row = byId.get(item.id);
    if (row) items.push({ ...item, content: row.content, contentOmitted: row.contentOmitted });
  }
  return { items, meta: result.meta };
}

/** The comment list's content, bounded per row: `readBoundedCommentContent` then `applyBoundedCommentContent`. */
export async function attachBoundedCommentContent<T extends { id: string }>(
  db: KyselyDB,
  pageId: string,
  result: CursorPaginationResult<T>,
): Promise<CursorPaginationResult<T & CommentListContent>> {
  const rows = await readBoundedCommentContent(db, pageId, result.items.map((c) => c.id));
  return applyBoundedCommentContent(result, rows);
}
