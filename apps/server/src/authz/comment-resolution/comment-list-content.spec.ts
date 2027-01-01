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
import { CursorPaginationResult, defaultDecodeCursor } from '@docmost/db/pagination/cursor-pagination';
import {
  COMMENT_LIST_COLUMNS,
  COMMENT_LIST_CONTENT_BUDGET_BYTES,
  COMMENT_LIST_CONTENT_MAX_BYTES,
  CommentColumnList,
  CommentContentRow,
  applyCommentContent,
  attachBoundedCommentContent,
  selectCommentListColumns,
} from './comment-list-content';

/**
 * The comment-list helpers: the column list is complete at compile time (the typecheck gate runs this file), the
 * paginated query selects no content, and the content read sizes each returned row once, in list order, and returns
 * its content only within the per-row bound and the response budget (cutting a forward page at the budget).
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
      return { rows: respond(ids) };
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
const rowsOf = (n: number): string[] => Array.from({ length: n }, (_, i) => `c${i}`);
const page = (ids: string[], meta: Partial<CursorPaginationResult<Row>['meta']> = {}): CursorPaginationResult<Row> => ({
  items: ids.map((id) => ({ id, selection: `s-${id}` })),
  meta: { limit: 20, hasNextPage: false, hasPrevPage: false, nextCursor: null, prevCursor: null, ...meta },
});

/**
 * What the content read returns for `ids` with per-row sizes `sizes` (the SQL's rule): a row over `max` is omitted
 * and counts 0; a missing row counts 0; content only while the running total is within `budget`.
 */
function read(
  ids: string[],
  sizes: number[],
  budget: number,
  opts: { max?: number; asString?: boolean; missing?: string[] } = {},
): CommentContentRow[] {
  const max = opts.max ?? COMMENT_LIST_CONTENT_MAX_BYTES;
  let total = 0;
  return ids.map((id, i) => {
    const found = !opts.missing?.includes(id);
    const omitted = found && sizes[i] > max;
    total += found && !omitted ? sizes[i] : 0;
    return {
      id,
      found,
      omitted,
      total: opts.asString ? String(total) : total,
      content: found && !omitted && total <= budget ? { type: 'doc', id } : null,
    };
  });
}

const decode = (c: string) => defaultDecodeCursor(c, ['id'] as never) as Record<string, string>;
const shape = (out: CursorPaginationResult<Row & { content: unknown; contentOmitted: boolean }>) =>
  out.items.map((r) => [r.id, r.contentOmitted, r.content === null]);

describe('selectCommentListColumns', () => {
  it('the proofs above exist (compile-time only)', () => {
    expect([MISSING_COLUMN, EXTRA_COLUMN, WITH_CONTENT].length).toBe(3);
  });

  it('the per-row bound is 512 KiB, the response budget 4 MiB', () => {
    expect(COMMENT_LIST_CONTENT_MAX_BYTES).toBe(524_288);
    expect(COMMENT_LIST_CONTENT_BUDGET_BYTES).toBe(4 * 1024 * 1024);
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
  it('one statement for the returned ids on the page, in list order: each row sized once, in a subquery not inlined', async () => {
    const seen: Array<{ sql: string; parameters: readonly unknown[] }> = [];
    const fake = fakeDb(seen, (ids) => read(ids, ids.map(() => 1), COMMENT_LIST_CONTENT_BUDGET_BYTES));
    await attachBoundedCommentContent(fake as never, 'page-1', page(['a', 'b']), {});
    expect(seen).toHaveLength(1);
    const { sql, parameters } = seen[0];
    expect(sql.match(/octet_length/g)).toHaveLength(1);
    expect(sql).toMatch(/coalesce\(octet_length\(c\.content::text\), 0\)::bigint as size[\s\S]*offset 0\s*\) s/);
    expect(sql).toMatch(/from unnest\(\$\d+::uuid\[\]\) with ordinality as l\(id, ord\)/);
    expect(sql).toMatch(/left join comments c on c\.id = l\.id and c\.page_id = \$\d+::uuid/);
    expect(sql).toMatch(/sum\(case when s\.size > \$\d+::bigint then 0 else s\.size end\) over \(order by s\.ord\)/);
    expect(sql).toMatch(/order by t\.ord\s*$/);
    expect(parameters).toEqual([COMMENT_LIST_CONTENT_BUDGET_BYTES, COMMENT_LIST_CONTENT_MAX_BYTES, COMMENT_LIST_CONTENT_MAX_BYTES, ['a', 'b'], 'page-1']);
  });

  it('an empty page reads nothing', async () => {
    const seen: Array<{ sql: string; parameters: readonly unknown[] }> = [];
    const out = await attachBoundedCommentContent(fakeDb(seen, () => []) as never, 'page-1', page([], { hasPrevPage: true }), {});
    expect(seen).toHaveLength(0);
    expect(out).toEqual(page([], { hasPrevPage: true }));
  });

  it('beforeCursor alone pages backward (flagged, not cut); with a cursor too it is a forward page (cut)', async () => {
    // Nine rows at the per-row bound: eight fill the 4 MiB budget exactly, the ninth is past it.
    const many = rowsOf(9);
    const full = many.map(() => COMMENT_LIST_CONTENT_MAX_BYTES);
    const respond = (ids: string[]) => read(ids, full, COMMENT_LIST_CONTENT_BUDGET_BYTES);
    const backward = await attachBoundedCommentContent(fakeDb([], respond) as never, 'p', page(many), { beforeCursor: 'B' });
    expect(backward.items.map((r) => r.contentOmitted)).toEqual([false, false, false, false, false, false, false, false, true]);
    expect(backward.meta.hasNextPage).toBe(false);
    const both = await attachBoundedCommentContent(fakeDb([], respond) as never, 'p', page(many), { cursor: 'C', beforeCursor: 'B' });
    expect(both.items.map((r) => r.id)).toEqual(many.slice(0, 8));
    expect(both.meta.hasNextPage).toBe(true);
    expect(decode(both.meta.nextCursor!)).toEqual({ id: 'c7' });
    const forward = await attachBoundedCommentContent(fakeDb([], respond) as never, 'p', page(many), {});
    expect(forward.items.map((r) => r.id)).toEqual(many.slice(0, 8));
  });
});

describe('applyCommentContent: the comment list content bounds', () => {
  const fwd = { budget: 60, backward: false };

  it('everything fits: every row keeps its content, the meta is unchanged', () => {
    const ids = rowsOf(3);
    const meta = { hasNextPage: true, nextCursor: 'NEXT', hasPrevPage: true, prevCursor: 'PREV' };
    const out = applyCommentContent(page(ids, meta), read(ids, [10, 20, 30], 60), fwd);
    expect(out.items).toEqual(ids.map((id) => ({ id, selection: `s-${id}`, content: { type: 'doc', id }, contentOmitted: false })));
    expect(out.meta).toEqual(page([], meta).meta);
  });

  it('a cut: rows up to the first one past the budget; hasNextPage and nextCursor (id) after the last row kept', () => {
    const ids = rowsOf(4);
    const out = applyCommentContent(page(ids, { hasPrevPage: true, prevCursor: 'PREV' }), read(ids, [10, 20, 31, 1], 60), fwd);
    expect(shape(out)).toEqual([
      ['c0', false, false],
      ['c1', false, false],
    ]);
    expect(out.meta.hasNextPage).toBe(true);
    expect(out.meta.hasPrevPage).toBe(true);
    expect(out.meta.prevCursor).toBe('PREV');
    expect(decode(out.meta.nextCursor!)).toEqual({ id: 'c1' });
  });

  it('a lone row 0 past the budget is kept with no content, then the page ends', () => {
    const ids = rowsOf(3);
    const out = applyCommentContent(page(ids), read(ids, [61, 1, 1], 60), fwd);
    expect(out.items).toEqual([{ id: 'c0', selection: 's-c0', content: null, contentOmitted: true }]);
    expect(out.meta.hasNextPage).toBe(true);
    expect(decode(out.meta.nextCursor!)).toEqual({ id: 'c0' });
  });

  it('a lone row 0 past the budget and nothing after it: no next page is invented', () => {
    const ids = rowsOf(1);
    const out = applyCommentContent(page(ids), read(ids, [61], 60), fwd);
    expect(shape(out)).toEqual([['c0', true, true]]);
    expect(out.meta.hasNextPage).toBe(false);
    expect(out.meta.nextCursor).toBeNull();
  });

  it('rows over the per-row bound stay flagged and count 0 toward the budget', () => {
    const ids = rowsOf(5);
    // max 40: c1 and c3 are omitted; the total is 10, 10, 40, 40, 60: nothing is past the budget.
    const out = applyCommentContent(page(ids), read(ids, [10, 500, 30, 500, 20], 60, { max: 40 }), fwd);
    expect(shape(out)).toEqual([
      ['c0', false, false],
      ['c1', true, true],
      ['c2', false, false],
      ['c3', true, true],
      ['c4', false, false],
    ]);
    expect(out.meta.hasNextPage).toBe(false);
  });

  it('an omitted row 0 alone does not end the page', () => {
    const ids = rowsOf(3);
    const out = applyCommentContent(page(ids), read(ids, [500, 10, 10], 60, { max: 40 }), fwd);
    expect(shape(out)).toEqual([
      ['c0', true, true],
      ['c1', false, false],
      ['c2', false, false],
    ]);
    expect(out.meta.hasNextPage).toBe(false);
  });

  it('string totals (int8 read without the driver parser) are compared as numbers, not text', () => {
    const ids = rowsOf(3);
    // As text, "9" > "60" and "100" < "60": both would be wrong.
    const out = applyCommentContent(page(ids), read(ids, [9, 40, 51], 60, { asString: true }), fwd);
    expect(shape(out)).toEqual([
      ['c0', false, false],
      ['c1', false, false],
    ]);
    expect(out.meta.hasNextPage).toBe(true);
  });

  it('a backward page (beforeCursor only) is not cut: rows past the budget are flagged, the meta is unchanged', () => {
    const ids = rowsOf(4);
    const meta = { hasNextPage: true, nextCursor: 'N' };
    const out = applyCommentContent(page(ids, meta), read(ids, [10, 60, 1, 1], 60), { budget: 60, backward: true });
    expect(shape(out)).toEqual([
      ['c0', false, false],
      ['c1', true, true],
      ['c2', true, true],
      ['c3', true, true],
    ]);
    expect(out.meta).toEqual(page([], meta).meta);
  });

  it('a comment gone by the content read (deleted in between) is dropped and adds nothing; the meta is unchanged', () => {
    const ids = rowsOf(3);
    const meta = { hasNextPage: true, nextCursor: 'NEXT' };
    const out = applyCommentContent(page(ids, meta), read(ids, [10, 500, 50], 60, { missing: ['c1'] }), fwd);
    expect(out.items.map((r) => r.id)).toEqual(['c0', 'c2']);
    expect(out.meta).toEqual(page([], meta).meta);
  });

  it('a cut right after a vanished row still points after it', () => {
    const ids = rowsOf(3);
    const out = applyCommentContent(page(ids), read(ids, [10, 0, 51], 60, { missing: ['c1'] }), fwd);
    expect(out.items.map((r) => r.id)).toEqual(['c0']);
    expect(decode(out.meta.nextCursor!)).toEqual({ id: 'c1' });
  });

  it('refuses rows that do not line up with the listed comments', () => {
    const ids = rowsOf(2);
    expect(() => applyCommentContent(page(ids), read(ids, [1], 60).slice(0, 1), fwd)).toThrow(/do not match/);
    expect(() => applyCommentContent(page(ids), read(ids, [1, 1], 60).reverse(), fwd)).toThrow(/do not match/);
  });
});
