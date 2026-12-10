import { BadRequestException } from '@nestjs/common';
import { sql } from 'kysely';
import { isIsoInstant, subCollectionKeyset, timestamptz } from './service-content-keyset';
import { spyKysely } from './kysely-spy.testkit';

const compile = async (page: Parameters<typeof subCollectionKeyset>[0], alias?: 'pp' | 'gu') => {
  const spy = spyKysely(() => []);
  const k = subCollectionKeyset(page, alias);
  await sql`select 1 from t where ${k.cond ?? sql`true`} ${k.order} ${k.limit}`.execute(spy.db);
  return spy.calls[0];
};

describe('subCollectionKeyset (#215: the one opt-in sub-collection keyset)', () => {
  it('unpaged: every row, ordered created_at then id, no bound and no limit', async () => {
    const c = await compile(undefined);
    expect(c.sql).toContain('order by created_at asc, id::text asc');
    expect(c.sql).not.toContain('date_trunc');
    expect(c.sql).not.toContain('limit');
    expect((await compile({})).sql).toBe(c.sql); // no limit = unpaged, whatever else is set
  });

  it('paged: the ms-truncated, id-tiebroken ascending bound and limit + 1', async () => {
    const c = await compile({ limit: 10, before: { createdAt: '2026-01-01T00:00:00.000Z', id: 'r-1' } });
    expect(c.sql).toContain("(date_trunc('milliseconds', created_at), id::text) > ($1::timestamptz, $2::text)");
    expect(c.sql).toContain("order by date_trunc('milliseconds', created_at) asc, id::text asc");
    expect(c.parameters).toEqual(['2026-01-01T00:00:00.000Z', 'r-1', 11]);
  });

  it('a first page (limit, no cursor) has no bound', async () => {
    const c = await compile({ limit: 3 });
    expect(c.sql).not.toContain(') > (');
    expect(c.parameters).toEqual([4]);
  });

  it('qualifies every column with the alias', async () => {
    const c = await compile({ limit: 1, before: { createdAt: '2026-01-01', id: 'x' } }, 'pp');
    expect(c.sql).toContain("(date_trunc('milliseconds', pp.created_at), pp.id::text) >");
    expect(c.sql).toContain('pp.id::text asc');
    expect((await compile(undefined, 'gu')).sql).toContain('order by gu.created_at asc, gu.id::text asc');
  });

  it('refuses a Postgres-invalid cursor timestamp (400), never builds the cast', () => {
    expect(() => subCollectionKeyset({ limit: 1, before: { createdAt: '2026', id: 'x' } })).toThrow(BadRequestException);
  });
});

describe('timestamptz / isIsoInstant', () => {
  it('casts a valid instant and refuses a lenient-but-Postgres-invalid one, naming the field', () => {
    expect(() => timestamptz('since', '2026-01-01T00:00:00Z')).not.toThrow();
    expect(() => timestamptz('since', '2026')).toThrow(new BadRequestException('since must be an ISO-8601 timestamp'));
    expect(() => timestamptz('since', 42 as unknown as string)).toThrow(BadRequestException);
    expect(isIsoInstant('2026-13-40')).toBe(false);
  });
});
