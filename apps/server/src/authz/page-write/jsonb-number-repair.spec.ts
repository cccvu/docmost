import type { KyselyDB } from '@docmost/db/types/kysely.types';
import { ValueNode, type RawBuilder } from 'kysely';
import { COMPACTION_ARM_DELAY_MS } from '../collab-ingress/doc-bounds';
import {
  JSONB_REPAIR_NAME,
  JSONB_REPAIR_RESTORE,
  JSONB_REPAIR_TABLES,
  JsonbNumberRepair,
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

  /**
   * A fake `readOnly` that answers by the query's shape, never by call order: the id read (`order by id limit`), the
   * batch check (`= any(`) and the per-id check (keyed by its id parameter).
   */
  const scanWith = (answers: {
    ids: () => Promise<unknown[]>;
    batch: () => Promise<unknown[]>;
    perId: Record<string, () => Promise<unknown[]>>;
  }) => {
    const logger = { log: jest.fn(), warn: jest.fn(), error: jest.fn() };
    const repair = new JsonbNumberRepair({} as KyselyDB, { logger });
    const seen: string[] = [];
    const internals = repair as unknown as {
      readOnly: (q: RawBuilder<unknown>) => Promise<unknown[]>;
      scanTable: (table: string, p: JsonbRepairPass) => Promise<void>;
    };
    let idReads = 0;
    internals.readOnly = (q) => {
      const node = q.toOperationNode();
      const text = node.sqlFragments.join('?');
      const values = node.parameters.flatMap((x) => (ValueNode.is(x) ? [x.value] : []));
      if (/order by id limit/.test(text)) {
        seen.push('ids');
        return idReads++ === 0 ? answers.ids() : Promise.resolve([]);
      }
      if (/= any\(/.test(text)) {
        seen.push('batch');
        return answers.batch();
      }
      const id = values.find((v): v is string => typeof v === 'string' && v in answers.perId);
      if (/where id = \?::uuid and/.test(text) && id !== undefined) {
        seen.push(`id:${id}`);
        return answers.perId[id]();
      }
      throw new Error(`unexpected query: ${text}`);
    };
    return { internals, logger, seen };
  };
  const fail = (code: string) => () => Promise.reject(Object.assign(new Error(code), { code }));

  it('a failed batch check (stage=check) and a failed per-id read each log their SQLSTATE; a busy id is busy, not an error', async () => {
    const { internals, logger, seen } = scanWith({
      ids: () => Promise.resolve([{ id: 'a' }, { id: 'b' }, { id: 'c' }]),
      batch: fail('XX000'),
      perId: { a: fail('22003'), b: fail('55P03'), c: () => Promise.resolve([]) }, // c: under budget
    });
    const p = pass({ scanned: 0 });
    await internals.scanTable('comments', p);
    expect(seen.slice().sort()).toEqual(['batch', 'id:a', 'id:b', 'id:c', 'ids']);
    expect(logger.warn.mock.calls.map((c) => c[0])).toEqual([
      'JSONB_NUMBER_REPAIR_SCAN_FAILED stage=check table=comments sqlstate=XX000',
      'JSONB_NUMBER_REPAIR_ROW_FAILED table=comments id=a sqlstate=22003',
    ]);
    expect([p.scanned, p.found, p.errors, p.busy]).toEqual([3, 0, 1, 1]);
  });

  it('a failed id read (stage=ids) skips the rest of the table and counts one error', async () => {
    const { internals, logger, seen } = scanWith({ ids: fail('57014'), batch: fail('XX000'), perId: {} });
    const p = pass({ scanned: 0 });
    await internals.scanTable('pages', p);
    expect(seen).toEqual(['ids']);
    expect(logger.warn.mock.calls.map((c) => c[0])).toEqual(['JSONB_NUMBER_REPAIR_SCAN_FAILED stage=ids table=pages sqlstate=57014']);
    expect([p.scanned, p.found, p.errors, p.busy]).toEqual([0, 0, 1, 0]);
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
