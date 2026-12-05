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
 * half of it from this process's event loop); a lock that lapses (a renewal that could not reach Redis in time) makes
 * BullMQ treat the job as stalled and, with `maxStalledCount: 0`, fail it with `BULLMQ_STALLED_REASON` when a worker
 * next fetches it, while the original run may still be going. So this process keeps the set of imports it is running
 * (`beginImportRun` / `endImportRun`, around `processZIpImport`), and a stall failure for one of them is ignored
 * (`importFailureAction` → `ignore-stall`): the task is not marked failed and its archive is not deleted under the
 * run; the run's own outcome stands.
 *
 * Residual. The live set is per process. Another engine process that fetches the stalled job (for example after a
 * Redis interruption longer than the lock, during a rolling deploy) cannot see it, so it still marks the task failed
 * and deletes the archive while the run continues here. The compare-and-set keeps a success the run has already
 * committed; a run that commits after that failure still stores its success. With the worker's concurrency of 1, this
 * process itself fetches the stalled job only after its run has ended, when the compare-and-set alone decides.
 */
import type { KyselyDB } from '@docmost/db/types/kysely.types';
import { FileTaskStatus } from '../../integrations/import/utils/file.utils';

/** BullMQ's failure reason for a job that stalled more often than `maxStalledCount` allows (moveStalledJobsToWait). */
export const BULLMQ_STALLED_REASON = 'job stalled more than allowable limit';

/** What a stalled import job stores. */
export const IMPORT_INTERRUPTED_MESSAGE = 'Import failed: the import was interrupted; try again';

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

/** The file-task ids this process is importing right now (`processZIpImport` in flight). */
const liveImportRuns = new Set<string>();

/** Record that this process has started importing `fileTaskId`. Pair with `endImportRun` in a `finally`. */
export function beginImportRun(fileTaskId: string): void {
  liveImportRuns.add(fileTaskId);
}

/** Record that this process's import of `fileTaskId` has ended (committed, failed or thrown). */
export function endImportRun(fileTaskId: string): void {
  liveImportRuns.delete(fileTaskId);
}

/** Whether this process is importing `fileTaskId` right now. */
export function isImportRunLive(fileTaskId: string): boolean {
  return liveImportRuns.has(fileTaskId);
}

/**
 * What to do with a failed import job: `ignore-stall` when BullMQ failed it as stalled while this process is still
 * running it (leave the task and its archive to the run), else `mark-failed` (the compare-and-set, then the archive
 * is deleted, as before).
 */
export function importFailureAction(
  failedReason: string | undefined | null,
  fileTaskId: string,
  isLive: (id: string) => boolean = isImportRunLive,
): 'ignore-stall' | 'mark-failed' {
  const stalled = (failedReason ?? '').trim().toLowerCase() === BULLMQ_STALLED_REASON;
  return stalled && isLive(fileTaskId) ? 'ignore-stall' : 'mark-failed';
}
