/**
 * wiki-v2 issue 1035 — the zip import's wall-time limit (`IMPORT_DEADLINE_MS`, 30 minutes), enforced. Fork-owned;
 * engine side only (the converter child never loads it). Used by file-import-task.service.ts (UPSTREAM_MODIFICATIONS
 * §176), import-attachment.service.ts (§330) and file.utils.ts (§336, through the plain `AbortSignal`).
 *
 * One `ImportDeadline` per run, created where the run starts (`processZIpImport`). Its `signal` aborts at the deadline
 * with the worded `ImportTaskFailure` as its reason, and every wait that can block is interrupted by it:
 *   - the archive download (`pipeline(…, { signal })`) and its extraction (`extractZip`: each entry, the open streams);
 *   - the tree build, at its next slice pause (`ImportSlicer`);
 *   - a conversion's wait for its turn (the queue's `signal`, content-parse.service.ts); one already running ends
 *     within the converter's own deadline and its result is discarded;
 *   - attachment uploads (the storage driver's `signal`: S3 aborts the multipart upload, local storage its pipeline);
 *     an aborted upload is never retried, and a retry's backoff ends at the deadline (`pauseUntilDeadline`);
 *   - the insert transaction: it may start only with `IMPORT_INSERT_MIN_MS` left. Its first statement
 *     (`boundImportInsert`) bounds each statement (`statement_timeout`) and each lock wait (`lock_timeout`) in it, and
 *     at the deadline the statement it is running is cancelled from another connection (`pg_cancel_backend`, aimed
 *     only at THIS transaction: its backend pid and its start time). Its one non-database wait, the importer re-check's
 *     PDP call, is raced against the signal (`untilDeadline`): the callback then throws and the transaction rolls back.
 *     The deadline is also checked before each page's insert and right before COMMIT, and the cancel is disarmed
 *     (`release`) in the same synchronous step, so COMMIT itself is never cancelled.
 * Nothing races the run as a whole: a run that lost such a race could still commit. Every phase stops ITSELF, so a run
 * that passed the deadline fails before COMMIT, nothing is imported, and the run's rollback queues the deletion of the
 * attachments it uploaded (import-rollback.ts). Work after COMMIT (events, audit) is not interrupted.
 *
 * Why no `transaction_timeout` (or `idle_in_transaction_session_timeout`), which the plan named: Postgres enforces both
 * by ENDING THE SESSION, and postgres.js (3.4.8, under kysely-postgres-js's reserved transaction connection) then writes
 * the next statement (the ROLLBACK) to the closed socket from a `setImmediate`: an uncaught `TypeError: Cannot read
 * properties of null (reading 'write')`, which ends the engine process (reproduced on Postgres 18). A cancel, a
 * `statement_timeout` and a `lock_timeout` end the statement and keep the session, so the ROLLBACK runs.
 *
 * Waits use the monotonic clock (`performance.now()` and a timer), never the wall clock (monotonic-clock.fitness.spec.ts).
 */
import { performance } from 'node:perf_hooks';
import { sql } from 'kysely';
import type { KyselyDB, KyselyTransaction } from '@docmost/db/types/kysely.types';
import { ImportFileError, ImportTaskFailure } from '../content-parse/import-limits';
import { IMPORT_DEADLINE_MS } from './import-bounds';

/** The least time left for the insert transaction to start (a 10,000-page insert takes seconds). */
export const IMPORT_INSERT_MIN_MS = 60_000;
/** The insert transaction's `statement_timeout` and `lock_timeout`. */
export const IMPORT_INSERT_STATEMENT_TIMEOUT_MS = 60_000;
export const IMPORT_INSERT_LOCK_TIMEOUT_MS = 10_000;

const MINUTES = IMPORT_DEADLINE_MS / 60_000;

/** What a run that passed the deadline stores on its task (shown to the user). */
export const IMPORT_DEADLINE_MESSAGE =
  `Import failed: the import took longer than ${MINUTES} minutes and was stopped, so nothing was imported. ` +
  `An import is limited to ${MINUTES} minutes: split the export into smaller exports and import them one at a time.`;

/** What a run whose insert transaction hit its statement or lock timeout stores. */
export const IMPORT_INSERT_TIMEOUT_MESSAGE =
  'Import failed: saving the imported pages took too long, so nothing was imported. Each database step of an import ' +
  `is limited to ${IMPORT_INSERT_STATEMENT_TIMEOUT_MS / 1000} seconds, and a wait for a lock to ` +
  `${IMPORT_INSERT_LOCK_TIMEOUT_MS / 1000} seconds; try again later.`;

/** SQLSTATEs: query_canceled (statement_timeout) and lock_not_available (lock_timeout). */
const INSERT_TIMEOUTS: ReadonlySet<string> = new Set(['57014', '55P03']);

export interface ImportDeadlineOptions {
  /** The run's wall time (default `IMPORT_DEADLINE_MS`; specs pass less). */
  ms?: number;
  /** The least time left for the insert transaction to start (default `IMPORT_INSERT_MIN_MS`). */
  insertMinMs?: number;
  /** The monotonic clock, in ms (specs move their own). */
  now?: () => number;
}

export class ImportDeadline {
  private readonly controller = new AbortController();
  private readonly endsAt: number;
  private readonly now: () => number;
  private readonly insertMinMs: number;
  private readonly timer: ReturnType<typeof setTimeout>;

  constructor(opts: ImportDeadlineOptions = {}) {
    const ms = opts.ms ?? IMPORT_DEADLINE_MS;
    this.now = opts.now ?? (() => performance.now());
    this.insertMinMs = opts.insertMinMs ?? IMPORT_INSERT_MIN_MS;
    this.endsAt = this.now() + ms;
    this.timer = setTimeout(() => this.expire(), ms);
    this.timer.unref();
  }

  /** Aborts at the deadline; its reason is the run's worded failure. */
  get signal(): AbortSignal {
    return this.controller.signal;
  }

  /** The time left, in ms (0 once spent). */
  remainingMs(): number {
    return Math.max(0, this.endsAt - this.now());
  }

  /** Ends the run now: the signal aborts with the worded failure. Idempotent. */
  expire(): void {
    if (!this.controller.signal.aborted) this.controller.abort(new ImportTaskFailure(IMPORT_DEADLINE_MESSAGE));
    clearTimeout(this.timer);
  }

  /** Throws the worded failure once the time is spent. */
  check(): void {
    if (this.remainingMs() <= 0) this.expire();
    this.controller.signal.throwIfAborted();
  }

  /** Before the insert transaction: refused with less than `insertMinMs` left (it would be cut short). */
  assertInsertMayStart(): void {
    if (this.remainingMs() < this.insertMinMs) this.expire();
    this.check();
  }

  /** Stops the timer (the run has ended). */
  dispose(): void {
    clearTimeout(this.timer);
  }

  /**
   * The failure a run reports for `err`, which ended it before COMMIT: the deadline's once it has passed (whatever the
   * error: an aborted stream or wait, a statement cancelled near it); the insert transaction's own timeouts worded;
   * anything else as it was.
   */
  failure(err: unknown): unknown {
    if (this.remainingMs() <= 0) this.expire();
    if (this.controller.signal.aborted) return this.controller.signal.reason;
    const code = sqlState(err);
    if (code && INSERT_TIMEOUTS.has(code)) return new ImportTaskFailure(IMPORT_INSERT_TIMEOUT_MESSAGE);
    return err;
  }
}

function sqlState(err: unknown): string | undefined {
  const cause = err instanceof ImportFileError ? err.cause : err;
  const code = (cause as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? code : undefined;
}

/**
 * The insert transaction's first statement: Postgres cancels any statement in it that runs longer than
 * `IMPORT_INSERT_STATEMENT_TIMEOUT_MS` or waits for a lock longer than `IMPORT_INSERT_LOCK_TIMEOUT_MS` (the session is
 * kept). `set_config(…, true)` is `SET LOCAL`. Refused, sending nothing, once the deadline has passed.
 *
 * It also reads the transaction's backend pid and start time, and arms the deadline: when the signal aborts, `pool`
 * cancels the statement this transaction is running (`pg_cancel_backend`, sqlstate 57014: the callback throws, the
 * transaction rolls back, the session is kept). The cancel names the pid AND the start time, so one that arrives after
 * the transaction ended (its connection back in the pool, running someone else's transaction) cancels nothing, except
 * in a narrow race between reading the row and sending the signal (wiki-v2 issue 1080). It cancels only the statement
 * running at that moment: the checks before each insert, each backlink batch and COMMIT still hold.
 * Returns `release`, which disarms it: call it right before the callback returns (COMMIT is never cancelled).
 */
export async function boundImportInsert(
  trx: KyselyTransaction,
  deadline: ImportDeadline,
  pool: KyselyDB,
): Promise<() => void> {
  deadline.check();
  const { rows } = await sql<{ pid: number; started: string }>`select pg_backend_pid() as pid, extract(epoch from now())::text as started, set_config('statement_timeout', ${String(
    IMPORT_INSERT_STATEMENT_TIMEOUT_MS,
  )}, true), set_config('lock_timeout', ${String(IMPORT_INSERT_LOCK_TIMEOUT_MS)}, true)`.execute(trx);
  const { pid, started } = rows[0];
  const { signal } = deadline;
  const cancel = () =>
    void sql`select pg_cancel_backend(pid) from pg_stat_activity where pid = ${pid} and extract(epoch from xact_start) = ${started}::numeric`
      .execute(pool)
      .catch(() => undefined); // best effort: the checks before each insert, each backlink batch and COMMIT still hold
  if (signal.aborted) cancel();
  else signal.addEventListener('abort', cancel, { once: true });
  return () => signal.removeEventListener('abort', cancel);
}

/**
 * A pause of `ms` (an upload's retry backoff) that ends at once when `signal` aborts. It always resolves: the caller
 * checks the signal after it (an aborted upload is never retried).
 */
export function pauseUntilDeadline(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener('abort', done, { once: true });
  });
}

/**
 * `work`, or the deadline's failure as soon as `signal` aborts, whichever is first. For a wait that is not a database
 * statement inside the insert transaction (the importer re-check's PDP call): the callback throws at the deadline and
 * the transaction rolls back. `work` is not stopped; its late answer (or error) is discarded.
 */
export function untilDeadline<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    work.catch(() => undefined);
    return Promise.reject(signal.reason);
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => (work.catch(() => undefined), reject(signal.reason));
    signal.addEventListener('abort', onAbort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
}
