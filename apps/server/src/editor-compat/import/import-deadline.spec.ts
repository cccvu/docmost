/**
 * wiki-v2 issue 1035: the zip import's 30-minute deadline (import-deadline.ts), its signal, the slices of the tree build
 * that stop at it, the insert transaction it bounds, and the failure a run that passed it reports.
 *
 * Run in CI via the `docmost-authz` job's jest glob (`… src/editor-compat …`).
 */
import { ImportFileError, ImportTaskFailure, importTaskError } from '../content-parse/import-limits';
import { IMPORT_DEADLINE_MS } from './import-bounds';
import {
  boundImportInsert,
  IMPORT_DEADLINE_MESSAGE,
  IMPORT_INSERT_MIN_MS,
  IMPORT_INSERT_TIMEOUT_MESSAGE,
  ImportDeadline,
  untilDeadline,
} from './import-deadline';
import { ImportSlicer } from './import-slices';
import {
  type CompiledQuery,
  type DatabaseConnection,
  type Driver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
} from 'kysely';

/** A Kysely on Postgres's compiler whose driver records what it would send. */
const recordingDb = (queries: CompiledQuery[]): Kysely<any> => {
  const connection: DatabaseConnection = {
    // the first statement of boundImportInsert answers with its backend pid and transaction start
    executeQuery: async (compiled) => (queries.push(compiled), { rows: [{ pid: 4242, started: '1796672375.123456' }] as never[] }),
    streamQuery: () => {
      throw new Error('unused');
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
  return new Kysely<any>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => driver,
      createIntrospector: (db) => new PostgresIntrospector(db),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  });
};

/** A deadline on a clock the spec moves (its timer is far away, so only the clock and `expire` decide). */
const onClock = (opts: { ms?: number; insertMinMs?: number } = {}) => {
  const clock = { t: 1_000 };
  const deadline = new ImportDeadline({ ms: 10_000_000, ...opts, now: () => clock.t });
  return { clock, deadline };
};
const deadlines: ImportDeadline[] = [];
const track = (d: ImportDeadline) => (deadlines.push(d), d);
afterEach(() => deadlines.splice(0).forEach((d) => d.dispose()));

describe('wiki-v2 #1035 ImportDeadline', () => {
  it('is 30 minutes by default, and its failure names that limit', () => {
    expect(IMPORT_DEADLINE_MS).toBe(30 * 60 * 1000);
    expect(IMPORT_INSERT_MIN_MS).toBe(60_000);
    expect(IMPORT_DEADLINE_MESSAGE).toBe(
      'Import failed: the import took longer than 30 minutes and was stopped, so nothing was imported. ' +
        'An import is limited to 30 minutes: split the export into smaller exports and import them one at a time.',
    );
    const d = track(new ImportDeadline());
    expect(d.remainingMs()).toBeGreaterThan(IMPORT_DEADLINE_MS - 1_000);
    expect(d.remainingMs()).toBeLessThanOrEqual(IMPORT_DEADLINE_MS);
  });

  it('counts down on its clock; check() passes until the time is spent, then aborts its signal with the worded failure', () => {
    const { clock, deadline } = onClock({ ms: 5_000 });
    expect(deadline.remainingMs()).toBe(5_000);
    clock.t += 4_999;
    expect(() => deadline.check()).not.toThrow();
    expect(deadline.signal.aborted).toBe(false);
    clock.t += 1;
    expect(deadline.remainingMs()).toBe(0);
    const err = (() => {
      try {
        deadline.check();
      } catch (e) {
        return e;
      }
    })();
    expect(err).toBeInstanceOf(ImportTaskFailure);
    expect((err as Error).message).toBe(IMPORT_DEADLINE_MESSAGE);
    expect(deadline.signal.aborted).toBe(true);
    expect(deadline.signal.reason).toBe(err);
    // shown to the user as is (never reworded as a generic failure)
    expect(importTaskError(err, { file: 'docs/a.md', logger: { error: jest.fn() } })).toBe(err);
  });

  it('its timer aborts the signal at the deadline; dispose() stops the timer', async () => {
    const fires = track(new ImportDeadline({ ms: 30 }));
    const disposed = new ImportDeadline({ ms: 30 });
    disposed.dispose();
    await new Promise((r) => setTimeout(r, 80));
    expect(fires.signal.aborted).toBe(true);
    expect((fires.signal.reason as Error).message).toBe(IMPORT_DEADLINE_MESSAGE);
    expect(disposed.signal.aborted).toBe(false);
  });

  it('the insert transaction may start only with at least a minute left', () => {
    const { clock, deadline } = onClock({ ms: 10 * 60_000 });
    clock.t += 10 * 60_000 - IMPORT_INSERT_MIN_MS;
    expect(() => deadline.assertInsertMayStart()).not.toThrow();
    clock.t += 1;
    expect(() => deadline.assertInsertMayStart()).toThrow(IMPORT_DEADLINE_MESSAGE);
    expect(deadline.signal.aborted).toBe(true);
  });

  it('the failure a run reports: the deadline once passed, the database timeouts worded, anything else as it was', () => {
    const pg = (code: string) => Object.assign(new Error(`pg ${code}`), { code });
    const other = new Error('something else');

    const { clock, deadline } = onClock({ ms: 1_000 });
    expect(deadline.failure(other)).toBe(other);
    expect(deadline.failure(pg('57014'))).toMatchObject({ message: IMPORT_INSERT_TIMEOUT_MESSAGE }); // statement_timeout
    expect(deadline.failure(pg('55P03'))).toMatchObject({ message: IMPORT_INSERT_TIMEOUT_MESSAGE }); // lock_timeout
    expect(deadline.failure(new ImportFileError('docs/a.md', pg('55P03')))).toMatchObject({ message: IMPORT_INSERT_TIMEOUT_MESSAGE });
    expect(deadline.failure(pg('57014'))).toBeInstanceOf(ImportTaskFailure);
    expect(deadline.signal.aborted).toBe(false);

    // once the time is spent, whatever ended the run (an aborted stream, a statement cancelled near it) is the deadline
    clock.t += 1_000;
    expect(deadline.failure(pg('57014'))).toBe(deadline.signal.reason);
    expect(deadline.failure(other)).toBe(deadline.signal.reason);
    expect((deadline.signal.reason as Error).message).toBe(IMPORT_DEADLINE_MESSAGE);
  });

  it('boundImportInsert sets the statement and lock timeouts (SET LOCAL) in ONE first statement, and reads the tx identity', async () => {
    const { deadline } = onClock({ ms: 10 * 60_000 });
    const queries: CompiledQuery[] = [];
    const db = recordingDb(queries);
    const pool = recordingDb([]);
    await boundImportInsert(db as never, deadline, pool as never);
    expect(queries).toHaveLength(1);
    expect(queries[0].sql).toBe(
      "select pg_backend_pid() as pid, extract(epoch from now())::text as started, set_config('statement_timeout', $1, true), set_config('lock_timeout', $2, true)",
    );
    expect(queries[0].parameters).toEqual(['60000', '10000']);
    await db.destroy();
  });

  it('boundImportInsert sends nothing once the time is spent: the deadline failure', async () => {
    const { clock, deadline } = onClock({ ms: 1_000 });
    clock.t += 1_000;
    const trx = { getExecutor: jest.fn() };
    const pool = { getExecutor: jest.fn() };
    await expect(boundImportInsert(trx as never, deadline, pool as never)).rejects.toThrow(IMPORT_DEADLINE_MESSAGE);
    expect(trx.getExecutor).not.toHaveBeenCalled();
    expect(pool.getExecutor).not.toHaveBeenCalled();
  });

  it('at the deadline the pool cancels the statement of THIS transaction only (its pid and start); release() disarms', async () => {
    const tick = () => new Promise((r) => setImmediate(r));
    const sent: CompiledQuery[] = [];
    const pool = recordingDb(sent);
    const armed = onClock({ ms: 10 * 60_000 }).deadline;
    await boundImportInsert(recordingDb([]) as never, armed, pool as never);
    expect(sent).toHaveLength(0); // nothing until the deadline
    armed.expire();
    await tick();
    expect(sent).toHaveLength(1);
    expect(sent[0].sql).toBe(
      'select pg_cancel_backend(pid) from pg_stat_activity where pid = $1 and extract(epoch from xact_start) = $2::numeric',
    );
    expect(sent[0].parameters).toEqual([4242, '1796672375.123456']);

    const released = onClock({ ms: 10 * 60_000 }).deadline;
    const release = await boundImportInsert(recordingDb([]) as never, released, pool as never);
    release();
    released.expire();
    await tick();
    expect(sent).toHaveLength(1); // disarmed: the COMMIT that follows is never cancelled
    await pool.destroy();
  });

  it('a failed cancel is swallowed (best effort: the checks before each insert and COMMIT still refuse)', async () => {
    const { deadline } = onClock({ ms: 10 * 60_000 });
    const pool = { getExecutor: () => ({ transformQuery: (q: unknown) => q, compileQuery: () => { throw new Error('pool closed'); } }) };
    await boundImportInsert(recordingDb([]) as never, deadline, pool as never);
    expect(() => deadline.expire()).not.toThrow();
    await new Promise((r) => setImmediate(r));
  });

  it('untilDeadline: the work answers while time is left; the deadline failure at once when the signal aborts', async () => {
    const controller = new AbortController();
    await expect(untilDeadline(Promise.resolve(7), controller.signal)).resolves.toBe(7);
    await expect(untilDeadline(Promise.reject(new Error('refused')), controller.signal)).rejects.toThrow('refused');

    let answer!: (v: number) => void;
    const hung = new Promise<number>((r) => (answer = r));
    const waiting = untilDeadline(hung, controller.signal);
    const reason = new ImportTaskFailure(IMPORT_DEADLINE_MESSAGE);
    controller.abort(reason);
    await expect(waiting).rejects.toBe(reason);
    answer(1); // a late answer is discarded

    // already aborted: refused at once; the work's later rejection is never unhandled
    let fail!: (e: Error) => void;
    const late = new Promise<number>((_r, j) => (fail = j));
    await expect(untilDeadline(late, controller.signal)).rejects.toBe(reason);
    fail(new Error('late'));
    await new Promise((r) => setImmediate(r));
  });
});

describe('wiki-v2 #1035 the tree build stops at the deadline, at its next slice pause', () => {
  it('a pause after the signal aborted throws its reason; before it, pauses run as before', async () => {
    const { deadline } = onClock();
    const slicer = new ImportSlicer(2, undefined, deadline.signal);
    let units = 0;
    const walk = async () => {
      for (let i = 0; i < 100; i++) {
        units++;
        if (i === 10) deadline.expire(); // the timer, mid-walk
        if (slicer.due()) await slicer.pause();
      }
    };
    await expect(walk()).rejects.toThrow(IMPORT_DEADLINE_MESSAGE);
    expect(units).toBe(12); // the slice that was running finished; nothing after its pause ran
    // with no signal, a slicer never throws
    const plain = new ImportSlicer(2);
    for (let i = 0; i < 10; i++) if (plain.due()) await plain.pause();
    expect(plain.pauses).toBe(5);
  });
});
