/**
 * wiki-v2 issue 1032 — how a failed zip import job is recorded on its file task. Fork-owned; used by
 * file-task.processor.ts (UPSTREAM_MODIFICATIONS §331).
 *
 * Two rules:
 *   - compare-and-set: a failed job sets the task `failed` ONLY while it is still `processing`. BullMQ can fail a job
 *     whose import already committed and stored `success` (a stalled job's lock expired while it ran; a second
 *     `failed` event); upstream's unconditional update then overwrote the success with a failure the user would act
 *     on, re-importing pages that already exist.
 *   - the stored message is one we wrote: BullMQ's own stall reason ("job stalled more than allowable limit") is
 *     stored as a sentence for the user. Every other reason is the import's own `ImportTaskFailure` message (the
 *     service words every failure it throws: import-limits.ts `importTaskError`), passed through as is.
 *
 * A stall is not proof the import stopped. The worker holds a lock on the job (`IMPORT_JOB_LOCK_MS`, renewed every
 * half of it from this process's event loop); a lock that lapses (a renewal that could not reach Redis in time) does
 * not fail the job at once: BullMQ records a deferred failure (`BULLMQ_STALLED_REASON`, with `maxStalledCount: 0`)
 * and requeues the job, and a worker fails it when it next fetches it.
 *
 * wiki-v2 issue 1094: the worker runs `IMPORT_WORKER_CONCURRENCY` (2) imports at once, so THIS process may fetch the
 * stalled job, and emit its `failed` event, while its own run of it is still going (a free slot fetches it). Rule:
 * this process never fails a job it is still running, and never deletes its archive mid-run. The processor brackets
 * each import run (`beginImportRun`/`endImportRun`); a stall failure for a task inside that bracket is deferred
 * (`deferStallOfRunningImport`, logged `IMPORT_STALL_DEFERRED`): no compare-and-set, no archive delete. The run's own
 * outcome is the only status written (its success, or its failure through `recordImportRunFailure`), and the run's end
 * deletes the archive (`deleteImportArchive`, best-effort). A stall reported after the run ended goes through the
 * compare-and-set and the delete as before. (The #1032 bracket was removed by #1055 because at concurrency 1 a stall
 * could only be fetched after the run ended; concurrency 2 makes it reachable again.)
 *
 * wiki-v2 issue 1055: a run that throws after losing its lock cannot move its own job to failed (the lock is gone), so
 * no `failed` event carries its reason. So the run records its own failure (`recordImportRunFailure`, the same
 * compare-and-set and message) before it rethrows; the later stall failure then changes nothing and only deletes the
 * archive.
 *
 * A deferral is made durable: the deferred `failed` event was the job's last trace (the file-task queue removes a failed
 * job, `removeOnFail`), so a process that dies before the run ends (a deploy's SIGKILL, an out-of-memory kill) would
 * otherwise leave the task `processing` for good (its user locked out of imports until the admission backstop) and its
 * archive stored. So the deferral also queues a delayed reconcile job on the same queue (`IMPORT_STALL_RECONCILE_JOB`,
 * after `IMPORT_STALL_RECONCILE_DELAY_MS`), which any engine process runs (`reconcileDeferredImportStall`): the same
 * compare-and-set with `IMPORT_INTERRUPTED_MESSAGE`, and the archive delete only when it changed the row (logged
 * `IMPORT_STALL_RECONCILED`). The delay is past the end of any run of the task: the run started before the deferral
 * (it is in the bracket) and stops itself at `IMPORT_DEADLINE_MS` from its start (import-deadline.ts). A run that
 * ended on its own has stored its success or failure, so the reconcile then changes nothing. A reconcile that could
 * not be queued is logged (`IMPORT_STALL_RECONCILE_UNQUEUED`) and the deferral stands.
 *
 * Shutdown (wiki-v2 issue 1094): the processor starts its worker's close in `onModuleDestroy` (no new job is fetched,
 * and CollaborationModule's collab drain, a later destroy hook, is not held behind a running import) and awaits that
 * same close in `beforeApplicationShutdown`, which Nest runs after every destroy hook and before any
 * `onApplicationShutdown` (where Kysely destroys its pool). A running import so keeps its database and its job lock
 * until it ends or the SIGKILL; after a SIGKILL its lock lapses and another process's stall check fails it as before.
 *
 * Residual. Another engine process may fetch the stalled job while this run continues (for example after a Redis
 * interruption longer than the lock, during a rolling deploy): it marks the task failed with
 * `IMPORT_INTERRUPTED_MESSAGE` and deletes the archive. The compare-and-set keeps a success the run has already
 * committed; a run that commits after that failure still stores its success (the success write is not compared). A
 * deferral whose reconcile could not be queued, followed by the death of this process before the run ends, still
 * leaves the task `processing` (the admission backstop then frees the user's slot).
 */
import type { KyselyDB } from '@docmost/db/types/kysely.types';
import { FileTaskStatus } from '../../integrations/import/utils/file.utils';
import { IMPORT_DEADLINE_MS } from './import-bounds';

/** BullMQ's failure reason for a job that stalled more often than `maxStalledCount` allows (moveStalledJobsToWait). */
export const BULLMQ_STALLED_REASON = 'job stalled more than allowable limit';

/** What a stalled import job stores. */
export const IMPORT_INTERRUPTED_MESSAGE =
  'Import failed: the import was interrupted; check the space for imported pages before trying again';

/** The message a failed import job stores, from BullMQ's `failedReason`. */
export function importJobFailureMessage(failedReason: string | undefined | null): string {
  if (!failedReason) return 'Unknown error';
  if (isStallReason(failedReason)) return IMPORT_INTERRUPTED_MESSAGE;
  return failedReason;
}

function isStallReason(failedReason: string | undefined | null): boolean {
  return !!failedReason && failedReason.trim().toLowerCase() === BULLMQ_STALLED_REASON;
}

/**
 * Set the import task `failed` with `message`, only if it is still `processing`. Returns whether a row changed
 * (false: it had already succeeded or failed, and is left as it was).
 */
export async function markImportTaskFailed(db: KyselyDB, fileTaskId: string, message: string): Promise<boolean> {
  const result = await db
    .updateTable('fileTasks')
    .set({ status: FileTaskStatus.Failed, errorMessage: message, updatedAt: new Date() })
    .where('id', '=', fileTaskId)
    .where('status', '=', FileTaskStatus.Processing)
    .executeTakeFirst();
  return Number(result?.numUpdatedRows ?? 0) > 0;
}

/**
 * The file-task worker's job lock, in ms (BullMQ's default is 30 s). The run renews it every half of this from the
 * engine's event loop, so only a renewal that cannot complete for this long (Redis unreachable, a stalled loop) makes
 * the job look stalled.
 */
export const IMPORT_JOB_LOCK_MS = 120_000;

/**
 * wiki-v2 issue 1094: how many zip imports the file-task worker runs at once. With FIFO order and the admission caps
 * (one queued-or-running import per user, ten per workspace: import-admission.ts), one slow or hostile archive (up to
 * the 30 min `IMPORT_DEADLINE_MS`) no longer holds up every other user's import. Two, not more: each import's native
 * memory and heap must fit the task's unassigned memory budget (ADR 0031).
 */
export const IMPORT_WORKER_CONCURRENCY = 2;

/**
 * Record a failed import run's own reason on its task (the compare-and-set), from the run itself: a run that lost its
 * job lock cannot move its job to failed, so no `failed` event would carry the reason. `err?.message` is what BullMQ
 * stores as `failedReason`. A write that fails is logged and never replaces the run's own error.
 */
export async function recordImportRunFailure(
  db: KyselyDB,
  fileTaskId: string,
  err: unknown,
  logger: { error(message: unknown, ...rest: unknown[]): void },
): Promise<void> {
  try {
    await markImportTaskFailed(db, fileTaskId, importJobFailureMessage((err as { message?: string } | null)?.message));
  } catch (e) {
    logger.error(`IMPORT_FAILURE_RECORD_FAILED fileTaskId=${fileTaskId}: the import's failure could not be stored`, e);
  }
}

/** wiki-v2 issue 1094: the import runs this process is in (by file task id), and whether a stall was deferred. */
const runningImports = new Map<string, { stallDeferred: boolean }>();

/** wiki-v2 issue 1094: an import run starts in this process (the processor, before the run). */
export function beginImportRun(fileTaskId: string): void {
  runningImports.set(fileTaskId, { stallDeferred: false });
}

/**
 * wiki-v2 issue 1094: an import run ended in this process (the processor's `finally`, after the run's own failure
 * record). Returns whether a stall failure was deferred during the run: the caller then deletes the archive.
 */
export function endImportRun(fileTaskId: string): boolean {
  const run = runningImports.get(fileTaskId);
  runningImports.delete(fileTaskId);
  return run?.stallDeferred === true;
}

/**
 * wiki-v2 issue 1094: whether the failed job's handling is deferred: true only for BullMQ's stall reason on a task
 * this process is still running. Its failure handler then neither marks the task failed nor deletes the archive; the
 * run's end does that (`endImportRun`). Any other reason, or a run that has ended, is handled as before. A deferral
 * also queues the delayed reconcile (`IMPORT_STALL_RECONCILE_JOB`) on `queue`; a reconcile that cannot be queued is
 * logged and never undoes the deferral.
 */
export async function deferStallOfRunningImport(
  fileTaskId: string,
  failedReason: string | undefined | null,
  queue: ImportStallReconcileQueue | undefined,
  logger: { warn(message: unknown, ...rest: unknown[]): void; error(message: unknown, ...rest: unknown[]): void },
): Promise<boolean> {
  if (!isStallReason(failedReason)) return false;
  const run = runningImports.get(fileTaskId);
  if (!run) return false;
  run.stallDeferred = true;
  logger.warn(
    `IMPORT_STALL_DEFERRED fileTaskId=${fileTaskId}: the job's lock lapsed while this process still runs it; its outcome is the run's own`,
  );
  // the deferral is durable: if this process dies before the run ends, the reconcile job settles the task
  try {
    if (!queue) throw new Error('no file-task queue');
    await queue.add(
      IMPORT_STALL_RECONCILE_JOB,
      { fileTaskId },
      { delay: IMPORT_STALL_RECONCILE_DELAY_MS, attempts: 3, backoff: { type: 'exponential', delay: 60_000 } },
    );
  } catch (e) {
    logger.error(
      `IMPORT_STALL_RECONCILE_UNQUEUED fileTaskId=${fileTaskId}: the deferred stall's reconcile could not be queued`,
      e,
    );
  }
  return true;
}

/**
 * wiki-v2 issue 1094: the delayed job that settles a deferred stall if the run's process died (the file-task queue's
 * own job name, fork-owned: an engine without this case completes it as a no-op).
 */
export const IMPORT_STALL_RECONCILE_JOB = 'ccc-import-stall-reconcile';

/**
 * wiki-v2 issue 1094: how long after a deferral the reconcile runs (42 min). The run was already going at the deferral
 * and stops itself `IMPORT_DEADLINE_MS` after it started; one job lock (`IMPORT_JOB_LOCK_MS`) and ten minutes more
 * cover the run's last steps after the deadline (its rollback, its own failure record, its end's archive delete).
 */
export const IMPORT_STALL_RECONCILE_DELAY_MS = IMPORT_DEADLINE_MS + IMPORT_JOB_LOCK_MS + 10 * 60 * 1000;

/** The file-task queue, as the deferral uses it (BullMQ `Queue.add`). */
export interface ImportStallReconcileQueue {
  add(name: string, data: { fileTaskId: string }, opts: Record<string, unknown>): Promise<unknown>;
}

/**
 * wiki-v2 issue 1094: the reconcile job (`IMPORT_STALL_RECONCILE_JOB`), run by any engine process. A task this process
 * still runs is left to the run (its end deletes the archive). Otherwise the compare-and-set: a task the run already
 * settled (success or failure) is left as it is and nothing is deleted; a task still `processing` (its run's process
 * died) is marked interrupted and its archive deleted.
 */
export async function reconcileDeferredImportStall(
  db: KyselyDB,
  fileTasks: { getFileTask(id: string): Promise<{ filePath: string } | undefined> },
  storage: { delete(filePath: string): Promise<void> },
  fileTaskId: string | undefined,
  logger: { warn(message: unknown, ...rest: unknown[]): void; error(message: unknown, ...rest: unknown[]): void },
): Promise<void> {
  if (!fileTaskId) return;
  if (runningImports.has(fileTaskId)) {
    logger.warn(
      `IMPORT_STALL_RECONCILE_STILL_RUNNING fileTaskId=${fileTaskId}: this process still runs the import past its deadline; its end settles it`,
    );
    return;
  }
  if (!(await markImportTaskFailed(db, fileTaskId, IMPORT_INTERRUPTED_MESSAGE))) return;
  logger.warn(
    `IMPORT_STALL_RECONCILED fileTaskId=${fileTaskId}: a deferred stall's run never ended (its process stopped); the task is marked interrupted`,
  );
  await deleteImportArchive(fileTasks, storage, fileTaskId, logger);
}

/**
 * wiki-v2 issue 1094: delete an import's stored archive after a run whose stall failure was deferred (no failed or
 * completed event will come for it). Best-effort: a failure is logged, never thrown (the run's own outcome stands).
 */
export async function deleteImportArchive(
  fileTasks: { getFileTask(id: string): Promise<{ filePath: string } | undefined> },
  storage: { delete(filePath: string): Promise<void> },
  fileTaskId: string,
  logger: { error(message: unknown, ...rest: unknown[]): void },
): Promise<void> {
  try {
    const fileTask = await fileTasks.getFileTask(fileTaskId);
    if (fileTask) await storage.delete(fileTask.filePath);
  } catch (e) {
    logger.error(`IMPORT_ARCHIVE_DELETE_FAILED fileTaskId=${fileTaskId}: the import's archive could not be deleted`, e);
  }
}
