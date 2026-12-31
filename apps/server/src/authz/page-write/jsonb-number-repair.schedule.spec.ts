// The repair job's schedule without a database: after each run it re-arms `sweepMs` once complete and `retryMs`
// otherwise, and a run that throws is logged and reported incomplete, never thrown.
import type { KyselyDB } from '@docmost/db/types/kysely.types';
import { JSONB_REPAIR_RETRY_MS, JSONB_REPAIR_SWEEP_MS, JsonbNumberRepair, type JsonbRepairOutcome } from './jsonb-number-repair';

const logger = () => ({ log: jest.fn(), warn: jest.fn(), error: jest.fn() });
/** A database whose boot install succeeds; `connection` is what `runOnce` takes. */
const fakeDb = (connection: () => { execute: () => Promise<unknown> }) =>
  ({ transaction: () => ({ execute: () => Promise.resolve() }), connection }) as unknown as KyselyDB;

describe('jsonb number repair schedule', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it('re-arms sweepMs after complete, and retryMs after incomplete and after busy', async () => {
    const outcomes: JsonbRepairOutcome[] = ['complete', 'incomplete', 'busy', 'complete'];
    const retryMs = 5_000;
    const sweepMs = 50_000;
    const repair = new JsonbNumberRepair(fakeDb(jest.fn()), { armDelayMs: 0, retryMs, sweepMs, logger: logger() });
    const runOnce = jest.spyOn(repair, 'runOnce').mockImplementation(() => Promise.resolve(outcomes[runOnce.mock.calls.length - 1]));
    const uptime = jest.spyOn(process, 'uptime').mockReturnValue(10);
    try {
      await repair.onApplicationBootstrap();
      await jest.advanceTimersByTimeAsync(0);
      expect(runOnce).toHaveBeenCalledTimes(1); // complete: next run a sweep interval later
      for (const [wait, calls] of [
        [sweepMs, 2], // incomplete: next run a retry interval later
        [retryMs, 3], // busy: also a retry interval
        [retryMs, 4],
      ] as const) {
        await jest.advanceTimersByTimeAsync(wait - 1);
        expect(runOnce).toHaveBeenCalledTimes(calls - 1);
        await jest.advanceTimersByTimeAsync(1);
        expect(runOnce).toHaveBeenCalledTimes(calls);
      }
      expect(repair.armed).toBe(true);
      repair.onModuleDestroy();
      expect(repair.armed).toBe(false);
    } finally {
      uptime.mockRestore();
    }
  });

  it('defaults: a 24 h sweep and a 6 h retry', () => {
    expect([JSONB_REPAIR_SWEEP_MS, JSONB_REPAIR_RETRY_MS]).toEqual([24 * 60 * 60 * 1000, 6 * 60 * 60 * 1000]);
  });

  it('runOnce: a run that throws logs JSONB_NUMBER_REPAIR_FAILED, returns incomplete, and the next run is not held off', async () => {
    const log = logger();
    const connection = jest.fn(() => ({ execute: () => Promise.reject(new Error('connection reset')) }));
    const repair = new JsonbNumberRepair(fakeDb(connection), { logger: log });
    await expect(repair.runOnce()).resolves.toBe('incomplete');
    expect(log.warn.mock.calls.map((c) => c[0])).toEqual(['JSONB_NUMBER_REPAIR_FAILED (will retry): connection reset']);
    await expect(repair.runOnce()).resolves.toBe('incomplete'); // `running` was released: not 'busy'
    expect(connection).toHaveBeenCalledTimes(2);
  });

  it('runOnce while a run is in flight is busy and starts nothing', async () => {
    let release: (v: unknown) => void = () => undefined;
    const connection = jest.fn(() => ({ execute: () => new Promise((r) => (release = r)) }));
    const repair = new JsonbNumberRepair(fakeDb(connection), { logger: logger() });
    const first = repair.runOnce();
    await expect(repair.runOnce()).resolves.toBe('busy');
    expect(connection).toHaveBeenCalledTimes(1);
    release('complete');
    await expect(first).resolves.toBe('complete');
  });
});
