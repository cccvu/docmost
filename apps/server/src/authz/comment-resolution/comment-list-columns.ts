import { SelectQueryBuilder, sql } from 'kysely';
import { Comments, DB } from '@docmost/db/types/db';
import { Comment } from '@docmost/db/types/entity.types';

/**
 * CCC integration — NOT upstream Docmost code.
 *
 * The columns of a comment-list row (`CommentRepo.findPageComments`): every `comments` column, with `content` returned
 * only while its stored JSON text is at most `COMMENT_LIST_CONTENT_MAX_BYTES`, which bounds response memory per row.
 * A row over it comes back with `content: null` and `contentOmitted: true`. New writes are held well under it
 * (`COMMENT_CONTENT_MAX_BYTES`, plus the stored form's spacing and expanded numbers), so only rows stored before that
 * cap are ever left out. The size is computed once per row, in a lateral subquery.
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

export type BoundedComment = Comment & { contentOmitted: boolean };

/**
 * Selects a comment-list row's columns, for `.$call(...)` in place of `.selectAll('comments')`. The query keeps
 * `comments` as its only table reference for the caller (the size subquery's one column is `comment_size.n`).
 */
export function selectBoundedCommentColumns<O>(
  qb: SelectQueryBuilder<DB, 'comments', O>,
): SelectQueryBuilder<DB, 'comments', O & BoundedComment> {
  const max = sql.lit(COMMENT_LIST_CONTENT_MAX_BYTES);
  const size = sql.ref('comment_size.n');
  const columns = (Object.keys(COMMENT_LIST_COLUMNS) as Array<keyof typeof COMMENT_LIST_COLUMNS>).map(
    (c) => `comments.${c}` as const,
  );
  return (qb as unknown as SelectQueryBuilder<any, any, O>)
    .innerJoinLateral(
      sql<{ n: number }>`(select coalesce(octet_length(${sql.ref('comments.content')}::text), 0) as n)`.as('comment_size'),
      (join) => join.onTrue(),
    )
    .select(columns)
    .select(sql`case when ${size} <= ${max} then ${sql.ref('comments.content')} end`.as('content'))
    .select(sql<boolean>`${size} > ${max}`.as('contentOmitted')) as unknown as SelectQueryBuilder<
    DB,
    'comments',
    O & BoundedComment
  >;
}
