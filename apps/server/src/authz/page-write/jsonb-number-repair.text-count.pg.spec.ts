import * as postgres from 'postgres';
import { mkReadModelPg, requirePg } from '../../service-bridge/read-model-pg.testkit';
import { jsonbExponentTextSql } from './jsonb-number-budget';
import { NUMBER_SWEEP } from './jsonb-number-budget.testkit';
import { jsonbTextExponentLength } from './jsonb-number-repair';

/**
 * `jsonbTextExponentLength` on jsonb's own text equals `jsonbExponentTextSql` (the jsonpath sum the scan and the
 * read-only check use) on real Postgres, value for value: the thresholds, numbers no double holds, trailing zeros,
 * escapes and number-like strings and keys. Self-skips without AUTHZ_TEST_PG_URL.
 */
const d = requirePg('jsonb text exponent count parity');

jest.setTimeout(120_000);

const EDGES: string[] = [
  '1e21',
  '-1e21',
  '1.0e21',
  '10e20',
  '0.1e22',
  '999999999999999999999',
  '-999999999999999999999.99999',
  '1000000000000000000000.5000',
  '1e-6',
  '-1e-6',
  '0.000001',
  '0.0000010000',
  '9.99e-7',
  '9.99999999999999999999e-7',
  '1e-7',
  '-1.50e-7',
  '0.00000000',
  '0e-10',
  '-0.0',
  '0',
  '1e400',
  '-1e400',
  '1' + '0'.repeat(400),
  '0.' + '0'.repeat(399) + '1',
  '1e-1000',
  '1.2345678901234567890123456789e-30',
  '123456789012345678901234567890.123456789',
  '1.00000000000000000000000000001e300',
  '0.1000000000000000000000000001',
  '12.5',
  '"1e+400"',
  '"1000000000000000000000"',
  '"a\\"1e400"',
  '"\\\\"',
  '{"1e400": 1e400}',
  '{"1000000000000000000000": "0.0000001", "k\\"": [1e21, "\\\\", 1e-7]}',
  '[true, false, null, "x", 1e21, {"a": [1e-9, {"b": -1e30}]}]',
  '{"type": "doc", "attrs": {"ratio": 6.02e23, "tiny": 1e-7, "w": 640}, "content": [{"text": "1e+308 is text"}]}',
];

/** A seeded generator of JSON texts in the shapes Docmost stores, with numbers on both sides of each threshold. */
const generated = (count: number): string[] => {
  let seed = 1697;
  const r = () => (seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31;
  const num = (): string => {
    const pick = r();
    if (pick < 0.2) return String(Math.round(r() * 1e6) / 100);
    if (pick < 0.3) return `${r() < 0.5 ? '-' : ''}${Math.floor(1 + r() * 9)}.${'0'.repeat(Math.floor(r() * 5) + 1)}e${Math.floor(r() * 50) - 25}`;
    if (pick < 0.4) return `${Math.floor(r() * 9) + 1}${'0'.repeat(Math.floor(r() * 30))}`;
    return JSON.stringify((1 + r() * 9) * 10 ** (Math.floor(r() * 640) - 323) || 0);
  };
  const str = () => JSON.stringify(['1e+21', 'x"1e400', '\\', ',1000000000000000000000', 'plain'][Math.floor(r() * 5)]);
  const value = (depth: number): string => {
    const pick = r();
    if (depth > 4 || pick < 0.4) return [num, str, () => 'null', () => 'true', num][Math.floor(r() * 5)]();
    const n = Math.floor(r() * 6);
    if (pick < 0.7) return `[${Array.from({ length: n }, () => value(depth + 1)).join(',')}]`;
    return `{${Array.from({ length: n }, (_, i) => `${i % 2 ? str() : `"k${i}"`}:${value(depth + 1)}`).join(',')}}`;
  };
  return Array.from({ length: count }, () => value(0));
};

d('jsonb text exponent count parity on real Postgres', () => {
  let pg: postgres.Sql;

  beforeAll(() => {
    pg = mkReadModelPg(null, 1, { types: {} });
  });
  afterAll(async () => {
    await pg?.end({ timeout: 5 });
  });

  /** For each JSON text: jsonb's text of it, and the SQL sum over it. */
  const viaPostgres = async (texts: string[]): Promise<Array<{ t: string; n: number }>> => {
    const rows = await pg.unsafe(
      `select c::text as t, ${jsonbExponentTextSql('c')}::bigint::text as n
         from unnest($1::text[]) with ordinality as x(src, ord), lateral (select x.src::jsonb as c) j
        order by x.ord`,
      [texts as never],
    );
    return rows.map((row) => ({ t: row.t as string, n: Number(row.n) }));
  };
  const mismatches = (rows: Array<{ t: string; n: number }>) =>
    rows.filter((row) => jsonbTextExponentLength(row.t) !== row.n).map((row) => ({ ...row, js: jsonbTextExponentLength(row.t) }));

  it('the edge values, each as a root scalar or value, and all of them in one array', async () => {
    const rows = await viaPostgres([...EDGES, `[${EDGES.join(', ')}]`, `{"all": [${EDGES.join(', ')}]}`]);
    expect(mismatches(rows)).toEqual([]);
    expect(rows.filter((r) => r.n > 0).length).toBeGreaterThan(15); // not vacuous
  });

  it('every finite double of the sweep, as JavaScript writes it', async () => {
    const texts = NUMBER_SWEEP.filter(Number.isFinite).map((n) => JSON.stringify(n));
    const rows = await viaPostgres(texts);
    expect(mismatches(rows)).toEqual([]);
    expect(rows.filter((r) => r.n > 0).length).toBeGreaterThan(2000);
  });

  it('2,000 generated values', async () => {
    const rows = await viaPostgres(generated(2000));
    expect(mismatches(rows)).toEqual([]);
    expect(rows.filter((r) => r.n > 0).length).toBeGreaterThan(300);
  });
});
