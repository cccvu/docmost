import { CamelCasePlugin, DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler } from 'kysely';
import { DB } from '@docmost/db/types/db';
import {
  COMMENT_LIST_COLUMNS,
  COMMENT_LIST_CONTENT_MAX_BYTES,
  CommentColumnList,
  selectBoundedCommentColumns,
} from './comment-list-columns';

/**
 * The comment-list column helper: its column list is complete at compile time (the typecheck gate runs this file),
 * and the statement it builds measures each row's content once and returns it only within the bound.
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
// @ts-expect-error `content` is selected only through the bound
const WITH_CONTENT = { ...COMMENT_LIST_COLUMNS, content: true } satisfies CommentColumnList;

const db = new Kysely<DB>({
  dialect: {
    createAdapter: () => new PostgresAdapter(),
    createDriver: () => new DummyDriver(),
    createIntrospector: (k) => new PostgresIntrospector(k),
    createQueryCompiler: () => new PostgresQueryCompiler(),
  },
  plugins: [new CamelCasePlugin()],
});

describe('selectBoundedCommentColumns', () => {
  it('the proofs above exist (compile-time only)', () => {
    expect([MISSING_COLUMN, EXTRA_COLUMN, WITH_CONTENT].length).toBe(3);
  });

  it('is 512 KiB', () => {
    expect(COMMENT_LIST_CONTENT_MAX_BYTES).toBe(524_288);
  });

  it('selects every column but content, content through the bound, and the flag; the size once, in a lateral subquery', () => {
    const { sql } = db.selectFrom('comments').$call(selectBoundedCommentColumns).where('pageId', '=', 'p').compile();
    for (const c of Object.keys(COMMENT_LIST_COLUMNS)) {
      const snake = c.replace(/[A-Z]/g, (m) => `_${m.toLowerCase()}`);
      expect(sql).toContain(`"comments"."${snake}"`);
    }
    expect(sql).not.toMatch(/"comments"\.\*/);
    expect(sql.match(/octet_length/g)).toHaveLength(1);
    expect(sql).toMatch(/inner join lateral \(select coalesce\(octet_length\("comments"\."content"::text\), 0\) as n\) as "comment_size" on true/);
    expect(sql).toContain('case when "comment_size"."n" <= 524288 then "comments"."content" end as "content"');
    expect(sql).toContain('"comment_size"."n" > 524288 as "content_omitted"');
  });
});
