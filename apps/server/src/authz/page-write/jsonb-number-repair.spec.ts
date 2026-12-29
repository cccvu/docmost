import type { KyselyDB } from '@docmost/db/types/kysely.types';
import { COMPACTION_ARM_DELAY_MS } from '../collab-ingress/doc-bounds';
import {
  JSONB_REPAIR_NAME,
  JSONB_REPAIR_RESTORE,
  JSONB_REPAIR_TABLES,
  JsonbNumberRepair,
  holdsExponentNumber,
  passClean,
  passRemaining,
  type JsonbRepairPass,
} from './jsonb-number-repair';

/**
 * #1493: the repair job's completion rule, arming and shutdown, without a database. Its SQL (selection, completion
 * gating, concurrency, recovery) runs on real Postgres in jsonb-number-repair.pg.spec.ts.
 */
const pass = (over: Partial<JsonbRepairPass> = {}): JsonbRepairPass => ({
  pass: 1, scanned: 10, found: 0, repaired: 0, healSkipped: 0, unwalkable: 0, busy: 0, errors: 0, aborted: false, ...over,
});

describe('jsonb number repair (#1493)', () => {
  it('names and constants the docs and the read-only prod check rely on', () => {
    expect(JSONB_REPAIR_NAME).toBe('jsonb-number-budget');
    expect(JSONB_REPAIR_TABLES).toEqual(['comments', 'pages', 'page_history', 'page_transclusions', 'templates']);
    expect(JSONB_REPAIR_RESTORE).toEqual([]); // a restore is a reviewed release, never the default
  });

  it('a pass is clean only with nothing found, nothing remaining, no error and no abort', () => {
    expect(passClean(pass())).toBe(true);
    expect(passClean(pass({ found: 1, repaired: 1 }))).toBe(false); // a repairing pass needs a verifying one
    expect(passClean(pass({ healSkipped: 1 }))).toBe(false);
    expect(passClean(pass({ unwalkable: 1 }))).toBe(false);
    expect(passClean(pass({ busy: 1 }))).toBe(false);
    expect(passClean(pass({ errors: 1 }))).toBe(false);
    expect(passClean(pass({ aborted: true }))).toBe(false);
    expect(passRemaining(pass({ healSkipped: 1, unwalkable: 2, busy: 3, errors: 4 }))).toBe(6);
  });

  it('holdsExponentNumber finds an exponent-form number at any depth JSON.parse reads, never one in a string', () => {
    const nest = (depth: number, inner: string) => JSON.parse('['.repeat(depth) + inner + ']'.repeat(depth)) as unknown;
    expect(holdsExponentNumber(nest(20000, '1e308'))).toBe(true);
    expect(holdsExponentNumber(nest(20000, '{"a":[1,-5e-324]}'))).toBe(true);
    expect(holdsExponentNumber(nest(20000, '"1e308"'))).toBe(false);
    expect(holdsExponentNumber(nest(20000, '[1e20, 0.000001, 0, -0, null, true, {"k": 12.5}]'))).toBe(false);
    expect(holdsExponentNumber({ x: [1, { y: 1e21 }] })).toBe(true);
  });

  it('a failed scan batch and a failed per-id read each log their SQLSTATE; a busy id is busy, not an error', async () => {
    const logger = { log: jest.fn(), warn: jest.fn(), error: jest.fn() };
    const repair = new JsonbNumberRepair({} as KyselyDB, { logger });
    const fail = (code: string) => Promise.reject(Object.assign(new Error(code), { code }));
    const reads: Array<() => Promise<unknown[]>> = [
      () => Promise.resolve([{ id: 'a' }, { id: 'b' }, { id: 'c' }]), // the id batch
      () => fail('XX000'), // its predicate
      () => fail('22003'), // id a
      () => fail('55P03'), // id b
      () => Promise.resolve([]), // id c: under budget
    ];
    const internals = repair as unknown as {
      readOnly: () => Promise<unknown[]>;
      scanTable: (table: string, p: JsonbRepairPass) => Promise<void>;
    };
    internals.readOnly = () => (reads.shift() as () => Promise<unknown[]>)();
    const p = pass({ scanned: 0 });
    await internals.scanTable('comments', p);
    expect(reads).toHaveLength(0);
    expect(logger.warn.mock.calls.map((c) => c[0])).toEqual([
      'JSONB_NUMBER_REPAIR_SCAN_FAILED table=comments sqlstate=XX000',
      'JSONB_NUMBER_REPAIR_ROW_FAILED table=comments id=a sqlstate=22003',
    ]);
    expect([p.scanned, p.found, p.errors, p.busy]).toEqual([3, 0, 1, 1]);
  });

  describe('arming and shutdown', () => {
    beforeEach(() => jest.useFakeTimers());
    afterEach(() => jest.useRealTimers());

    const job = (armDelayMs?: number) => {
      const install = { transaction: () => ({ execute: () => Promise.resolve() }) };
      const connection = jest.fn(() => ({ execute: () => Promise.resolve('busy') }));
      const db = { ...install, connection } as unknown as KyselyDB;
      const logger = { log: jest.fn(), warn: jest.fn(), error: jest.fn() };
      return { repair: new JsonbNumberRepair(db, armDelayMs === undefined ? { logger } : { armDelayMs, logger }), connection };
    };

    it('defaults to the compaction arm delay, measured from process start', async () => {
      const uptime = jest.spyOn(process, 'uptime').mockReturnValue(60);
      const { repair, connection } = job();
      await repair.onApplicationBootstrap();
      expect(repair.armed).toBe(true);
      jest.advanceTimersByTime(COMPACTION_ARM_DELAY_MS - 60_000 - 1);
      expect(connection).not.toHaveBeenCalled();
      jest.advanceTimersByTime(1);
      expect(connection).toHaveBeenCalledTimes(1);
      repair.onModuleDestroy();
      uptime.mockRestore();
    });

    it('shutdown clears the timer and a stopped job never runs', async () => {
      const { repair, connection } = job(1000);
      await repair.onApplicationBootstrap();
      repair.beforeApplicationShutdown();
      expect(repair.armed).toBe(false);
      jest.advanceTimersByTime(10_000);
      expect(connection).not.toHaveBeenCalled();
      await expect(repair.runOnce()).resolves.toBe('busy');
      expect(connection).not.toHaveBeenCalled();
    });
  });
});
