import * as postgres from 'postgres';
import { Kysely } from 'kysely';
import { PageRepo } from '@docmost/db/repos/page/page.repo';
import {
  bigintTypes,
  bootstrapSchema,
  mkReadModelDb,
  mkReadModelPg,
  requirePg,
  uuid,
} from '../../service-bridge/read-model-pg.testkit';
import {
  JSONB_EXPONENT_TEXT_MAX,
  exponentNumberText,
  isExponentForm,
  jsonbExponentTextSql,
  jsonbOverBudgetSql,
  pgNumberText,
} from './jsonb-number-budget';
import { NUMBER_SWEEP } from './jsonb-number-budget.testkit';

/**
 * #1493 on real Postgres 18 through the production driver stack (postgres.js + Kysely's PostgresJSDialect +
 * CamelCasePlugin, with the testkit's production `types`): (a) the expansion itself, under postgres.js's default jsonb
 * serializer; (c) a page row written by the real `PageRepo` keeps legitimate numbers exactly and stores an over-budget
 * value's exponent-form numbers as null, on every way a jsonb parameter is sent; (d) `pgNumberText` is exactly the
 * length Postgres writes, and the SQL twin agrees with the JS count. Self-skips without AUTHZ_TEST_PG_URL.
 */
const d = requirePg('jsonb number budget (#1493)');

const SCHEMA = 'jsonb_number_budget_pg_spec';
const SPACE = uuid(14931);
const WORKSPACE = uuid(14932);

/** 213 × 1e308: 65,817 characters of expanded number text, just past the 65,536 budget. */
const OVER = (): number[] => new Array(213).fill(1e308);
/** A page whose table cell carries `colwidth` (the shape a crafted page uses), plus a text holding "1e+21". */
const page = (colwidth: unknown[], extra: Record<string, unknown> = {}) => ({
  type: 'doc',
  attrs: extra,
  content: [
    { type: 'paragraph', content: [{ type: 'text', text: '1e+21 and 5e-324 as text' }] },
    { type: 'table', content: [{ type: 'tableRow', content: [{ type: 'tableCell', attrs: { colwidth } }] }] },
  ],
});
const nulled = (v: unknown): unknown =>
  JSON.parse(JSON.stringify(v, (_k, x: unknown) => (typeof x === 'number' && isExponentForm(x) ? null : x)));

d('jsonb number budget on real Postgres (#1493)', () => {
  let pg: postgres.Sql;
  let raw: postgres.Sql; // postgres.js's own jsonb serializer (the pre-#1493 driver config)
  let appPg: postgres.Sql;
  let db: Kysely<any>;
  let repo: PageRepo;

  beforeAll(async () => {
    await bootstrapSchema(SCHEMA);
    pg = mkReadModelPg(SCHEMA, 1);
    raw = mkReadModelPg(SCHEMA, 1, { types: bigintTypes });
    appPg = mkReadModelPg(SCHEMA, 1); // one connection: the second identical insert reuses its prepared statement
    db = mkReadModelDb(appPg);
    await pg`
      create table pages (
        id uuid primary key default gen_random_uuid(), slug_id varchar, title varchar, icon varchar, cover_photo varchar,
        position varchar, content jsonb, ydoc bytea, text_content text, parent_page_id uuid, creator_id uuid,
        last_updated_by_id uuid, space_id uuid not null, workspace_id uuid not null, is_locked boolean default false,
        is_base boolean default false, contributor_ids uuid[] default '{}',
        created_at timestamptz not null default now(), updated_at timestamptz not null default now(),
        deleted_at timestamptz
      )`;
    await pg`create table probe (id serial primary key, doc jsonb)`;
    repo = new PageRepo(db as never, {} as never, { emit: jest.fn() } as never);
  });
  afterAll(async () => {
    await db?.destroy();
    await raw?.end({ timeout: 5 });
    await pg?.end({ timeout: 5 });
  });

  /** The stored content as Postgres writes it back (read as text: under jest jsonb can arrive unparsed). */
  const pageText = async (id: string) => (await pg<{ t: string }[]>`select content::text as t from pages where id = ${id}`)[0].t;
  const insertPage = async (content: unknown) =>
    (await repo.insertPage({ content, spaceId: SPACE, workspaceId: WORKSPACE, title: 't' } as never)).id as string;

  describe('(a) the vulnerability, under postgres.js’s default jsonb serializer', () => {
    it('an exponent-form number is stored compactly and read back in full decimal: ~50× per number', async () => {
      const value = [1e308, 5e-324, -1.5e-7, 1e21];
      const sent = JSON.stringify(value);
      await raw`insert into probe (doc) values (${raw.json(value as never)})`;
      const [r] = await raw<{ t: string }[]>`select doc::text as t from probe order by id desc limit 1`;
      expect(r.t).toBe(`[${'1' + '0'.repeat(308)}, 0.${'0'.repeat(323)}5, -0.00000015, ${'1' + '0'.repeat(21)}]`);
      expect(sent.length).toBe(29);
      expect(r.t.length).toBe(309 + 326 + 11 + 22 + 3 * ', '.length + 2);
    });

    it('an over-budget value goes in whole: a 1.7 KB parameter reads back as 66 KB, the SQL twin flags it', async () => {
      const value = page(OVER());
      await raw`insert into probe (doc) values (${raw.json(value as never)})`;
      const [r] = await raw<{ len: number; over: boolean; chars: string }[]>`
        select length(doc::text) as len, ${raw.unsafe(jsonbOverBudgetSql('doc'))} as over,
               ${raw.unsafe(jsonbExponentTextSql('doc'))}::text as chars
        from probe order by id desc limit 1`;
      expect(JSON.stringify(value).length).toBeLessThan(2000);
      expect(r.len).toBeGreaterThan(65_817);
      expect(r.over).toBe(true);
      expect(Number(r.chars)).toBe(213 * 309);
    });

    it('a plain-notation number reads back byte-identical', async () => {
      const value = [0, -1.5, 120, 1e20, 0.000001, 123456789.125];
      await raw`insert into probe (doc) values (${raw.json(value as never)})`;
      const [r] = await raw<{ t: string }[]>`select doc::text as t from probe order by id desc limit 1`;
      expect(r.t).toBe(`[${value.map((n) => JSON.stringify(n)).join(', ')}]`);
    });
  });

  describe('(c) PageRepo writes through the production serializer', () => {
    beforeEach(async () => {
      await pg`delete from pages`;
    });

    it('legitimate scientific numbers, and a value exactly at the budget, are stored exactly', async () => {
      for (const value of [page([6.02e23, 1e-7, 120]), page([...new Array(212).fill(1e308), 1e27])]) {
        const id = await insertPage(value);
        expect(JSON.parse(await pageText(id))).toEqual(value);
      }
    });

    it('over the budget: every exponent-form number is null, plain numbers and strings ("1e+21") kept', async () => {
      const value = page([...OVER(), 120, 1e21, 6.02e23], { s: '1e+21', plain: 1.5 });
      const id = await insertPage(value);
      const stored = JSON.parse(await pageText(id));
      expect(stored).toEqual(nulled(value));
      expect(stored.attrs).toEqual({ s: '1e+21', plain: 1.5 });
      expect(stored.content[1].content[0].content[0].attrs.colwidth.slice(-3)).toEqual([120, null, null]);
      expect(stored.content[0].content[0].text).toBe('1e+21 and 5e-324 as text');
    });

    it('a string "1e+21" beside a real 1e21 under the budget: both kept as written', async () => {
      const value = page(['1e+21', 1e21]);
      const id = await insertPage(value);
      expect(JSON.parse(await pageText(id))).toEqual(value);
    });

    it('the same insert twice on one connection (the prepared statement is reused): both rows bounded', async () => {
      const a = await insertPage(page(OVER()));
      const b = await insertPage(page(OVER()));
      for (const id of [a, b]) expect((await pageText(id)).length).toBeLessThan(2000);
      const [r] = await pg<{ n: string }[]>`select count(*)::text as n from pages where ${pg.unsafe(jsonbOverBudgetSql('content'))}`;
      expect(r.n).toBe('0');
    });

    it('a raw postgres.js write, by sql.json and by an inferred object parameter, is bounded too', async () => {
      await appPg`insert into probe (doc) values (${appPg.json(page(OVER()) as never)})`;
      await appPg`insert into probe (doc) values (${page(OVER()) as never})`;
      await db.insertInto('probe').values({ doc: page(OVER()) }).execute();
      const rows = await pg<{ over: boolean }[]>`select ${pg.unsafe(jsonbOverBudgetSql('doc'))} as over from probe order by id desc limit 3`;
      expect(rows.map((r) => r.over)).toEqual([false, false, false]);
    });

    it('a page update through PageRepo is bounded the same way', async () => {
      const id = await insertPage(page([1]));
      await repo.updatePage({ content: page(OVER()) } as never, id);
      expect(JSON.parse(await pageText(id))).toEqual(nulled(page(OVER())));
    });
  });

  describe('(d) the length rule against Postgres', () => {
    it('pgNumberText is length(v::text) for every exponent-form double in the sweep; plain ones read back as written', async () => {
      const values = NUMBER_SWEEP.filter((n) => Number.isFinite(n));
      expect(values.length).toBeGreaterThan(6000);
      // Sent as text and cast (`::text::jsonb`), so the check does not depend on the serializer under test.
      const rows = await pg<{ i: number; t: string }[]>`
        select (e.i - 1)::int as i, e.v::text as t
        from jsonb_array_elements(${JSON.stringify(values)}::text::jsonb) with ordinality as e(v, i)`;
      expect(rows).toHaveLength(values.length);
      const wrong = rows.filter(({ i, t }) => {
        const n = values[i];
        return isExponentForm(n) ? t.length !== pgNumberText(n) : t !== JSON.stringify(n);
      });
      expect(wrong.map(({ i, t }) => `${values[i]} -> ${t.length}`)).toEqual([]);
    });

    it('the SQL twin (strict jsonpath sum) equals exponentNumberText, and its prefilter matches the budget', async () => {
      const values = NUMBER_SWEEP.filter((n) => Number.isFinite(n));
      const nested = { a: values.slice(0, 2000), b: [{ c: values.slice(2000) }], s: '1e+21' };
      const [r] = await pg<{ chars: string; over: boolean }[]>`
        select ${pg.unsafe(jsonbExponentTextSql('j'))}::text as chars, ${pg.unsafe(jsonbOverBudgetSql('j'))} as over
        from (select ${JSON.stringify(nested)}::text::jsonb as j) x`;
      expect(Number(r.chars)).toBe(exponentNumberText(nested));
      expect(r.over).toBe(exponentNumberText(nested) > JSONB_EXPONENT_TEXT_MAX);
      const [at] = await pg<{ over: boolean }[]>`
        select ${pg.unsafe(jsonbOverBudgetSql('j'))} as over
        from (select ${JSON.stringify([...new Array(212).fill(1e308), 1e27])}::text::jsonb as j) x`;
      expect(at.over).toBe(false);
    });
  });
});
