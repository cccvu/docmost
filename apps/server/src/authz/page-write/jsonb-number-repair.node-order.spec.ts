// `repairInNode`'s order under the row lock, on a scripted connection: the verdict, then the heal check, then the size
// read in Postgres, and the text only after all three. A heal-NULL page is heal at any size; a size over the cap, or a
// size read that fails, leaves the row unwalkable with no text read, and a failed size read's SQLSTATE reaches the
// pass's skip log. jsonb-number-repair.branches.pg.spec.ts runs the same branches on real Postgres.
import {
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
  type DatabaseConnection,
  type Driver,
  type QueryResult,
} from 'kysely';
import type { KyselyDB } from '@docmost/db/types/kysely.types';
import { JSONB_REPAIR_NODE_TEXT_MAX_BYTES, JSONB_REPAIR_TABLES, JsonbNumberRepair, type JsonbRepairTable } from './jsonb-number-repair';

type Step = 'ids' | 'check' | 'lock' | 'verdict' | 'size' | 'heal' | 'body' | 'write';
type Answer = Record<string, unknown>[] | Error;
const STEPS: Array<[Step, RegExp]> = [
  ['ids', /^select id::text as id from \w+ where true order by id limit/],
  ['check', /^select id::text as id from \w+ where id = (any\(|\$1::uuid and)/],
  ['lock', /^select id from \w+ where id = \$1::uuid for no key update$/],
  ['verdict', /@\? .* as over from/],
  ['size', /octet_length\(content::text\)/],
  ['heal', /ccc_page_heal_image/],
  ['body', /^select content::text as body from/],
  ['write', /insert into ccc_jsonb_repair_backup/],
];
const pgError = (code: string) => Object.assign(new Error(code), { code });

/** A Kysely whose one connection answers each repair statement from `answers` and records the order it was asked. */
function scripted(answers: Partial<Record<Step, Answer>>) {
  const seen: Step[] = [];
  const connection: DatabaseConnection = {
    executeQuery: async <R>(q: CompiledQuery): Promise<QueryResult<R>> => {
      const text = q.sql.replace(/\s+/g, ' ').trim();
      if (/^(select set_config|set transaction read only|savepoint|rollback to savepoint)/.test(text)) return { rows: [] };
      const step = STEPS.find(([, re]) => re.test(text))?.[0];
      if (!step) throw new Error(`unexpected statement: ${text}`);
      seen.push(step);
      const a = answers[step] ?? [];
      if (a instanceof Error) throw a;
      return { rows: a as R[] };
    },
    streamQuery: () => {
      throw new Error('not used');
    },
  };
  const driver: Driver = {
    init: async () => undefined,
    acquireConnection: async () => connection,
    beginTransaction: async () => undefined,
    commitTransaction: async () => undefined,
    rollbackTransaction: async () => undefined,
    releaseConnection: async () => undefined,
    destroy: async () => undefined,
  };
  const db = new Kysely<unknown>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => driver,
      createIntrospector: (k) => new PostgresIntrospector(k),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  });
  return { db: db as unknown as KyselyDB, seen };
}

const run = async (table: JsonbRepairTable, answers: Partial<Record<Step, Answer>>, nodeTextMaxBytes?: number) => {
  const { db, seen } = scripted(answers);
  const logger = { log: jest.fn(), warn: jest.fn(), error: jest.fn() };
  const outcome = await new JsonbNumberRepair(db, { logger, nodeTextMaxBytes }).repairInNode(table, 'r1');
  return { outcome, seen, warns: logger.warn.mock.calls.map((c) => c[0] as string) };
};
const LOCKED = [{ id: 'r1' }];
const BODY = [{ body: JSON.stringify({ n: Array(300).fill(1e308) }) }];

describe('repairInNode order and size cap', () => {
  it('the cap is 16 MiB', () => {
    expect(JSONB_REPAIR_NODE_TEXT_MAX_BYTES).toBe(16 * 1024 * 1024);
  });

  it('over budget, under the cap: lock, verdict, heal, size, body, then the write', async () => {
    const r = await run('pages', { lock: LOCKED, verdict: [{ over: true }], size: [{ bytes: 100 }], heal: [], body: BODY });
    expect(r).toEqual({ outcome: 'repaired', seen: ['lock', 'verdict', 'heal', 'size', 'body', 'write'], warns: [] });
  });

  it('a row gone, or under budget, is clean before its size is read', async () => {
    expect((await run('comments', { lock: [] })).seen).toEqual(['lock']);
    expect(await run('comments', { lock: LOCKED, verdict: [{ over: false }] })).toMatchObject({ outcome: 'clean', seen: ['lock', 'verdict'] });
  });

  it('a size over the cap is unwalkable, and no text is read; exactly at the cap is read', async () => {
    const over = await run('comments', { lock: LOCKED, verdict: [{ over: true }], size: [{ bytes: '1001' }] }, 1000);
    expect(over).toMatchObject({ outcome: 'unwalkable', seen: ['lock', 'verdict', 'size'] });
    const at = await run('comments', { lock: LOCKED, verdict: [{ over: true }], size: [{ bytes: 1000 }], body: BODY }, 1000);
    expect(at).toMatchObject({ outcome: 'repaired', seen: ['lock', 'verdict', 'size', 'body', 'write'] });
    const nullVerdict = await run('comments', { lock: LOCKED, verdict: pgError('54001'), size: [{ bytes: 1001 }] }, 1000);
    expect(nullVerdict).toMatchObject({ outcome: 'unwalkable', seen: ['lock', 'verdict', 'size'] });
  });

  it.each(['54000', 'XX000', '22003'])('a size read that fails (%s) is unwalkable, and no text is read', async (code) => {
    const r = await run('comments', { lock: LOCKED, verdict: [{ over: true }], size: pgError(code) });
    expect(r).toEqual({ outcome: 'unwalkable', seen: ['lock', 'verdict', 'size'], warns: [] });
  });

  it.each(['55P03', '57014'])('a size read that times out (%s) is busy, not unwalkable', async (code) => {
    expect(await run('comments', { lock: LOCKED, verdict: [{ over: true }], size: pgError(code) })).toMatchObject({ outcome: 'busy' });
  });

  it('a heal-NULL page is left for its heal before its size or any text is read, so at any size', async () => {
    const r = await run('pages', { lock: LOCKED, verdict: [{ over: true }], size: [{ bytes: 100 }], heal: [{ one: 1 }] });
    expect(r).toMatchObject({ outcome: 'heal', seen: ['lock', 'verdict', 'heal'] });
    const big = await run('pages', { lock: LOCKED, verdict: [{ over: true }], size: [{ bytes: 1001 }], heal: [{ one: 1 }] }, 1000);
    expect(big).toMatchObject({ outcome: 'heal', seen: ['lock', 'verdict', 'heal'] });
  });

  it('too deep for the predicate (54001): decided from the text, never written, with no heal check', async () => {
    const deep = (inner: string) => [{ body: '['.repeat(20_000) + inner + ']'.repeat(20_000) }];
    const base = { lock: LOCKED, verdict: pgError('54001'), size: [{ bytes: 100 }], heal: [{ one: 1 }] };
    const under = await run('pages', { ...base, body: deep('1' + '0'.repeat(308)) });
    expect(under).toMatchObject({ outcome: 'clean', seen: ['lock', 'verdict', 'size', 'body'] });
    const over = await run('pages', { ...base, body: deep(Array(213).fill('1' + '0'.repeat(308)).join(', ')) });
    expect(over).toMatchObject({ outcome: 'unwalkable', seen: ['lock', 'verdict', 'size', 'body'] });
  });
});

describe('a pass logs the SQLSTATE of a failed size read on the row it skips', () => {
  // Every table's one row fails the batch and the single-id check with 54001, so it goes to the Node path.
  const pass = async (size: Answer) => {
    const { db } = scripted({ ids: [{ id: 'r1' }], check: pgError('54001'), lock: LOCKED, verdict: pgError('54001'), size });
    const logger = { log: jest.fn(), warn: jest.fn(), error: jest.fn() };
    const p = await new JsonbNumberRepair(db, { logger, nodeTextMaxBytes: 1000 }).runPass(1);
    const skipped = logger.warn.mock.calls.map((c) => c[0] as string).filter((l) => l.startsWith('JSONB_NUMBER_REPAIR_ROW_SKIPPED'));
    return { unwalkable: p.unwalkable, skipped };
  };

  it.each(['54000', 'XX000', '22003'])('a failed size read (%s): reason=unwalkable sqlstate=<code>', async (code) => {
    const r = await pass(pgError(code));
    expect(r.unwalkable).toBe(JSONB_REPAIR_TABLES.length);
    expect(r.skipped).toEqual(JSONB_REPAIR_TABLES.map((t) => `JSONB_NUMBER_REPAIR_ROW_SKIPPED table=${t} id=r1 reason=unwalkable sqlstate=${code}`));
  });

  it('a size over the cap carries no sqlstate', async () => {
    const r = await pass([{ bytes: 1001 }]);
    expect(r.skipped).toEqual(JSONB_REPAIR_TABLES.map((t) => `JSONB_NUMBER_REPAIR_ROW_SKIPPED table=${t} id=r1 reason=unwalkable`));
  });
});
