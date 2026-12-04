/**
 * wiki-v2 issue 1032 — how a failed zip import job is recorded on its file task. Fork-owned; used by
 * file-task.processor.ts (UPSTREAM_MODIFICATIONS §326).
 *
 * Two rules:
 *   - compare-and-set: a failed job sets the task `failed` ONLY while it is still `processing`. BullMQ can fail a job
 *     whose import already committed and stored `success` (a stalled job's lock expired while it ran; a second
 *     `failed` event); upstream's unconditional update then overwrote the success with a failure the user would act
 *     on, re-importing pages that already exist.
 *   - the stored message is one we wrote: BullMQ's own stall reason ("job stalled more than allowable limit") is
 *     stored as a sentence for the user. Every other reason is the import's own `ImportTaskFailure` message (the
 *     service words every failure it throws: import-limits.ts `importTaskError`), passed through as is.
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
