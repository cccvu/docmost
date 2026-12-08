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
 * and requeues the job, and a worker fails it when it next fetches it. With the worker's concurrency of 1, this
 * process fetches it only after its run has ended, when the compare-and-set alone decides.
 *
 * wiki-v2 issue 1055: a run that throws after losing its lock cannot move its own job to failed (the lock is gone), so
 * no `failed` event carries its reason. So the run records its own failure (`recordImportRunFailure`, the same
 * compare-and-set and message) before it rethrows; the later stall failure then changes nothing and only deletes the
 * archive.
 *
 * Residual. Another engine process may fetch the stalled job while this run continues (for example after a Redis
 * interruption longer than the lock, during a rolling deploy): it marks the task failed with
 * `IMPORT_INTERRUPTED_MESSAGE` and deletes the archive. The compare-and-set keeps a success the run has already
 * committed; a run that commits after that failure still stores its success (the success write is not compared).
 */
import type { KyselyDB } from '@docmost/db/types/kysely.types';
import { FileTaskStatus } from '../../integrations/import/utils/file.utils';

/** BullMQ's failure reason for a job that stalled more often than `maxStalledCount` allows (moveStalledJobsToWait). */
export const BULLMQ_STALLED_REASON = 'job stalled more than allowable limit';

/** What a stalled import job stores. */
export const IMPORT_INTERRUPTED_MESSAGE =
  'Import failed: the import was interrupted; check the space for imported pages before trying again';

/** The message a failed import job stores, from BullMQ's `failedReason`. */
export function importJobFailureMessage(failedReason: string | undefined | null): string {
  if (!failedReason) return 'Unknown error';
  if (failedReason.trim().toLowerCase() === BULLMQ_STALLED_REASON) return IMPORT_INTERRUPTED_MESSAGE;
  return failedReason;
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
