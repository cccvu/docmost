import {
  CamelCasePlugin,
  DatabaseConnection,
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
} from 'kysely';
import { DB } from '@docmost/db/types/db';
import { CursorPaginationResult } from '@docmost/db/pagination/cursor-pagination';
import {
  COMMENT_LIST_COLUMNS,
  COMMENT_LIST_CONTENT_MAX_BYTES,
  CommentColumnList,
  CommentContentRow,
  applyBoundedCommentContent,
  attachBoundedCommentContent,
  selectCommentListColumns,
} from './comment-list-columns';

/**
 * The comment-list helpers: the column list is complete at compile time (the typecheck gate runs this file), the
 * paginated query selects no content, and the content read sizes each returned row once and returns its content
 * only within the bound.
 */

// A list missing a `comments` column does not compile.
// @ts-expect-error `workspaceId` (and the rest) missing
const MISSING_COLUMN = { id: true } satisfies CommentColumnList;
// A list naming a column that does not exist does not compile either.
const EXTRA_COLUMN = {
  ...COMMENT_LIST_COLUMNS,
  // @ts-expect-error not a `comments` column
  notAColumn: true,
} satisfies CommentColumnList;
// `content` is never in the plain column list.
// @ts-expect-error `content` is read only through the bound
const WITH_CONTENT = { ...COMMENT_LIST_COLUMNS, content: true } satisfies CommentColumnList;

const dialect = (createDriver: () => any) => ({
  createAdapter: () => new PostgresAdapter(),
  createDriver,
  createIntrospector: (k: Kysely<any>) => new PostgresIntrospector(k),
  createQueryCompiler: () => new PostgresQueryCompiler(),
});

const db = new Kysely<DB>({ dialect: dialect(() => new DummyDriver()), plugins: [new CamelCasePlugin()] });

/** A Kysely whose driver answers every statement from `respond` and records it. */
function fakeDb(seen: Array<{ sql: string; parameters: readonly unknown[] }>, respond: (ids: string[]) => CommentContentRow[]) {
  const connection = {
    executeQuery: async (q: { sql: string; parameters: readonly unknown[] }) => {
      seen.push(q);
      const ids = q.parameters.find((p) => Array.isArray(p)) as string[];
      return { rows: respond(ids).map(({ contentOmitted, ...r }) => ({ ...r, content_omitted: contentOmitted })) };
    },
    streamQuery: () => {
      throw new Error('unused');
    },
  } as unknown as DatabaseConnection;
  return new Kysely<DB>({
    dialect: dialect(() => ({
      init: async () => {},
      acquireConnection: async () => connection,
      beginTransaction: async () => {},
      commitTransaction: async () => {},
      rollbackTransaction: async () => {},
      releaseConnection: async () => {},
      destroy: async () => {},
    })),
    plugins: [new CamelCasePlugin()],
  });
}

type Row = { id: string; selection: string };
const page = (ids: string[], meta: Partial<CursorPaginationResult<Row>['meta']> = {}): CursorPaginationResult<Row> => ({
  items: ids.map((id) => ({ id, selection: `s-${id}` })),
  meta: { limit: 20, hasNextPage: false, hasPrevPage: false, nextCursor: null, prevCursor: null, ...meta },
});
const contentRow = (id: string, omitted = false): CommentContentRow => ({
  id,
  content: omitted ? null : { type: 'doc', id },
  contentOmitted: omitted,
});

describe('selectCommentListColumns', () => {
  it('the proofs above exist (compile-time only)', () => {
    expect([MISSING_COLUMN, EXTRA_COLUMN, WITH_CONTENT].length).toBe(3);
  });

  it('is 512 KiB', () => {
    expect(COMMENT_LIST_CONTENT_MAX_BYTES).toBe(524_288);
  });

  it('selects every column but content, and sizes nothing', () => {
    const { sql } = db.selectFrom('comments').$call(selectCommentListColumns).where('pageId', '=', 'p').compile();
    for (const c of Object.keys(COMMENT_LIST_COLUMNS)) {
      const snake = c.replace(/[A-Z]/g, (m) => `_${m.toLowerCase()}`);
      expect(sql).toContain(`"comments"."${snake}"`);
    }
    expect(sql).not.toMatch(/"comments"\.\*/);
    expect(sql).not.toMatch(/content/);
    expect(sql).not.toMatch(/octet_length/);
  });
});

describe('attachBoundedCommentContent', () => {
  it('one statement for the returned ids on the page: the size once, in a lateral subquery that is not inlined', async () => {
    const seen: Array<{ sql: string; parameters: readonly unknown[] }> = [];
    const fake = fakeDb(seen, (ids) => ids.map((id) => contentRow(id)));
    await attachBoundedCommentContent(fake as never, 'page-1', page(['a', 'b']));
    expect(seen).toHaveLength(1);
    const { sql, parameters } = seen[0];
    expect(sql.match(/octet_length/g)).toHaveLength(1);
    expect(sql).toMatch(
      /inner join lateral \(select coalesce\(octet_length\("comments"\."content"::text\), 0\) as n offset 0\) as "comment_size" on true/,
    );
    expect(sql).toContain('case when "comment_size"."n" <= 524288 then "comments"."content" end as "content"');
    expect(sql).toContain('"comment_size"."n" > 524288 as "content_omitted"');
    expect(sql).toMatch(/"comments"\."id" = any\(\$1::uuid\[\]\)/);
    expect(sql).toMatch(/"comments"\."page_id" = \$2/);
    expect(parameters).toEqual([['a', 'b'], 'page-1']);
  });

  it('an empty page reads nothing', async () => {
    const seen: Array<{ sql: string; parameters: readonly unknown[] }> = [];
    const out = await attachBoundedCommentContent(fakeDb(seen, () => []) as never, 'page-1', page([], { hasPrevPage: true }));
    expect(seen).toHaveLength(0);
    expect(out).toEqual(page([], { hasPrevPage: true }));
  });

  it('applies content and the flag in list order, whatever order the rows come back in; the meta is unchanged', async () => {
    const seen: Array<{ sql: string; parameters: readonly unknown[] }> = [];
    const fake = fakeDb(seen, (ids) => [...ids].reverse().map((id) => contentRow(id, id === 'b')));
    const meta = { hasNextPage: true, nextCursor: 'NEXT', hasPrevPage: true, prevCursor: 'PREV' };
    const out = await attachBoundedCommentContent(fake as never, 'page-1', page(['a', 'b', 'c'], meta));
    expect(out.items).toEqual([
      { id: 'a', selection: 's-a', content: { type: 'doc', id: 'a' }, contentOmitted: false },
      { id: 'b', selection: 's-b', content: null, contentOmitted: true },
      { id: 'c', selection: 's-c', content: { type: 'doc', id: 'c' }, contentOmitted: false },
    ]);
    expect(out.meta).toEqual(page([], meta).meta);
  });
});

describe('applyBoundedCommentContent', () => {
  it('a comment gone by the content read (deleted in between) is dropped; the meta is unchanged', () => {
    const meta = { hasNextPage: true, nextCursor: 'NEXT' };
    const out = applyBoundedCommentContent(page(['a', 'b', 'c'], meta), [contentRow('c'), contentRow('a')]);
    expect(out.items.map((r) => r.id)).toEqual(['a', 'c']);
    expect(out.meta).toEqual(page([], meta).meta);
  });

  it('a row for an id that was not listed adds nothing', () => {
    const out = applyBoundedCommentContent(page(['a']), [contentRow('a'), contentRow('x')]);
    expect(out.items.map((r) => r.id)).toEqual(['a']);
  });
});
