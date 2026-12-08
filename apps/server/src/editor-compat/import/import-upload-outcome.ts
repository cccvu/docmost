/**
 * wiki-v2 issue 1035 — what a zip import does with an attachment upload that failed (import-attachment.service.ts,
 * UPSTREAM_MODIFICATIONS §330). Upstream logged it and imported the page with a link to a file that was never stored;
 * now the import fails, naming the files, and its rollback deletes what its pages uploaded.
 *
 * Fork-owned; engine side only. The deletion job the rollback queues is row-driven (it finds a page's attachments by
 * their rows), so an object without a row would never be deleted. After an upload's last attempt failed:
 *   - its row exists: the INSERT committed but its answer was lost (a retry then fails on the same id), so the upload
 *     was stored, and its object is kept;
 *   - no row: the object, if any part of it was written, is deleted here, best effort;
 *   - the check itself failed: the row may exist, so the object is kept (a deletion could break a stored attachment).
 */
import type { LoggerService } from '@nestjs/common';
import type { KyselyDB } from '@docmost/db/types/kysely.types';
import { ImportTaskFailure, shown } from '../content-parse/import-limits';

interface ObjectStore {
  delete(filePath: string): Promise<void>;
}

/** After an upload's last failed attempt: `'stored'` when its attachment row exists, else `'failed'` (see above). */
export async function settleFailedImportUpload(
  db: KyselyDB,
  storage: ObjectStore,
  upload: { attachmentId: string; storageFilePath: string },
  logger: Pick<LoggerService, 'warn'>,
): Promise<'stored' | 'failed'> {
  let row: unknown;
  try {
    row = await db.selectFrom('attachments').select('id').where('id', '=', upload.attachmentId).executeTakeFirst();
  } catch (err) {
    logger.warn(`Import upload ${upload.attachmentId} failed, and whether its row exists could not be checked; its object is kept`, err);
    return 'failed';
  }
  if (row) return 'stored';
  try {
    await storage.delete(upload.storageFilePath);
  } catch (err) {
    logger.warn(`Import upload ${upload.attachmentId} failed, and its object could not be deleted`, err);
  }
  return 'failed';
}

/** The import's failure for a page whose uploads failed after their retries, naming up to 3 files (sorted: uploads
 * run concurrently, so the order they failed in says nothing). */
export function importUploadsFailure(page: string, files: readonly string[]): ImportTaskFailure {
  const named = [...files].sort().slice(0, 3).map((f) => `'${shown(f)}'`);
  const more = files.length > 3 ? `, and ${files.length - 3} more` : '';
  const count = `${files.length} attachment${files.length === 1 ? '' : 's'}`;
  return new ImportTaskFailure(
    `Import failed: '${shown(page)}': ${count} could not be uploaded (${named.join(', ')}${more}), ` +
      'so nothing was imported; try again later',
  );
}
