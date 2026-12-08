import { Injectable, Logger } from '@nestjs/common';
import { InjectKysely } from 'nestjs-kysely';
import { KyselyDB } from '@docmost/db/types/kysely.types';
import { StorageService } from '../../storage/storage.service';
import { createReadStream } from 'node:fs';
import { promises as fs } from 'fs';
import { getMimeType } from '../../../common/helpers';
import { FileTask } from '@docmost/db/types/entity.types';
import { getAttachmentFolderPath } from '../../../core/attachment/attachment.utils';
import { AttachmentType } from '../../../core/attachment/attachment.constants';
import pLimit from 'p-limit';
import { InjectQueue } from '@nestjs/bullmq';
import { Queue } from 'bullmq';
import { QueueJob, QueueName } from '../../queue/constants';
// CCC #1032: the page's DOM passes run in the converter child (editor-compat/import/attachment-engine.ts); this
// service performs the checked uploads they plan (UPSTREAM_MODIFICATIONS §330)
import {
  type CheckedImportUpload,
  type ConversionQueue,
  drawioSvgStream,
  type ImportAttachmentsRunner,
  importAttachmentsRunner,
  type ImportRefsRunner,
  importRefsRunner,
  logImportAttachmentWarnings,
  planImportAttachments,
} from '../../../editor-compat/import/attachment-engine';
// CCC #1035 (§330): the import's upload budget, and what a failed upload does (fail the import; no object without a row)
import { ImportBudget } from '../../../editor-compat/import/import-budget';
import { importUploadsFailure, settleFailedImportUpload } from '../../../editor-compat/import/import-upload-outcome';
// CCC #1035: a retry's backoff ends at the import's deadline (editor-compat/import/import-deadline.ts)
import { pauseUntilDeadline } from '../../../editor-compat/import/import-deadline';

interface AttachmentInfo {
  href: string;
  fileName: string;
  mimeType: string;
}

@Injectable()
export class ImportAttachmentService {
  private readonly logger = new Logger(ImportAttachmentService.name);
  private readonly CONCURRENT_UPLOADS = 3;
  private readonly MAX_RETRIES = 2;
  private readonly RETRY_DELAY = 2000;
  // CCC #1032: where the two passes run (attachment-engine.ts)
  runImportRefs: ImportRefsRunner = importRefsRunner;
  runImportAttachments: ImportAttachmentsRunner = importAttachmentsRunner;

  constructor(
    private readonly storageService: StorageService,
    @InjectKysely() private readonly db: KyselyDB,
    @InjectQueue(QueueName.ATTACHMENT_QUEUE) private attachmentQueue: Queue,
  ) {}

  async processAttachments(opts: {
    html: string;
    pageRelativePath: string;
    extractDir: string;
    pageId: string;
    fileTask: FileTask;
    attachmentCandidates: Map<string, string>;
    pageAttachments?: AttachmentInfo[];
    isConfluenceImport?: boolean;
    conversions?: ConversionQueue; // CCC #1032: the import's conversion turn
  }): Promise<string> {
    return (await this.rewriteAttachments(opts)).html;
  }

  /**
   * CCC #1032: `processAttachments`, also returning the paths the rewritten page links to among `linkTargetMap`'s
   * keys (`linkTargets`), so the caller can pick the page's link-map subset without parsing the HTML.
   */
  async rewriteAttachments(opts: {
    html: string;
    pageRelativePath: string;
    extractDir: string;
    pageId: string;
    fileTask: FileTask;
    attachmentCandidates: Map<string, string>;
    pageAttachments?: AttachmentInfo[];
    isConfluenceImport?: boolean;
    conversions?: ConversionQueue;
    linkTargetMap?: ReadonlyMap<string, unknown>;
    budget?: ImportBudget; // CCC #1035: the import's (one per import); a caller without one is held to a fresh one
    signal?: AbortSignal; // CCC #1035: the import's deadline (editor-compat/import/import-deadline.ts), passed to each upload
  }): Promise<{ html: string; linkTargets: string[] }> {
    const {
      html,
      pageRelativePath,
      extractDir,
      pageId,
      fileTask,
      attachmentCandidates,
      pageAttachments = [],
      isConfluenceImport,
      conversions,
    } = opts;

    const plan = await planImportAttachments(
      {
        html,
        pageRelativePath,
        extractDir,
        pageId,
        attachmentCandidates,
        attachmentFolder: getAttachmentFolderPath(
          AttachmentType.File,
          fileTask.workspaceId,
        ),
        pageAttachments,
        isConfluenceImport,
        linkTargetMap: opts.linkTargetMap,
        conversions,
      },
      this,
    );
    logImportAttachmentWarnings(this.logger, plan.warnings);
    // CCC #1035: charged before the first upload, outside the catch below (a refusal fails the import)
    await (opts.budget ?? new ImportBudget()).chargeUploads(pageRelativePath, extractDir, plan.uploads);

    const attachmentTasks: (() => Promise<void>)[] = [];
    const limit = pLimit(this.CONCURRENT_UPLOADS);
    const uploadStats = {
      total: 0,
      completed: 0,
      failed: 0,
      failedFiles: [] as string[],
    };

    for (const upload of plan.uploads) {
      if (upload.kind === 'drawio-svg') {
        attachmentTasks.push(() =>
          this.uploadDrawioSvg(upload, pageId, fileTask, uploadStats, opts.signal),
        );
      } else {
        attachmentTasks.push(() =>
          this.uploadWithRetry({
            abs: upload.abs,
            storageFilePath: upload.storageFilePath,
            attachmentId: upload.attachmentId,
            fileNameWithExt: upload.fileNameWithExt,
            ext: upload.ext,
            pageId,
            fileTask,
            uploadStats,
            signal: opts.signal, // CCC #1035
          }),
        );
      }
    }

    // wait for all uploads & DB inserts
    uploadStats.total = attachmentTasks.length;

    if (uploadStats.total > 0) {
      try {
        await Promise.all(attachmentTasks.map((task) => limit(task)));
      } catch (err) {
        this.logger.error('Import attachment upload error', err);
      }
      opts.signal?.throwIfAborted(); // CCC #1035: past the deadline the import fails with its own failure

      this.logger.debug(
        `Upload completed: ${uploadStats.completed}/${uploadStats.total} successful, ${uploadStats.failed} failed`,
      );

      if (uploadStats.failed > 0) {
        this.logger.warn(
          `Failed to upload ${uploadStats.failed} files:`,
          uploadStats.failedFiles,
        );
        // CCC #1035: never a page that links to a file that was not stored
        throw importUploadsFailure(pageRelativePath, uploadStats.failedFiles);
      }
    }

    return { html: plan.html, linkTargets: plan.linkTargets };
  }

  // CCC #1032: upstream's Draw.io upload closure, with the SVG streamed (editor-compat drawio-svg.ts)
  private async uploadDrawioSvg(
    upload: Extract<CheckedImportUpload, { kind: 'drawio-svg' }>,
    pageId: string,
    fileTask: FileTask,
    uploadStats: { completed: number; failed: number; failedFiles: string[] },
    signal?: AbortSignal, // CCC #1035
  ): Promise<void> {
    const { storageFilePath, attachmentId, fileName } = upload;
    if (signal?.aborted) return; // CCC #1035: never started past the deadline (the import fails)
    try {
      const svg = drawioSvgStream(upload.drawioAbs, upload.pngAbs);

      // Upload to storage
      try {
        await this.storageService.uploadStream(storageFilePath, svg.stream, {
          recreateClient: true,
          signal, // CCC #1035
        });
      } finally {
        svg.stream.destroy(); // CCC #1080: an upload that ends early (aborted or failed) never keeps its files open
      }
      if (svg.previewMissing()) {
        this.logger.warn('Could not read PNG file for Draw.io diagram');
      }

      // Insert into database
      await this.db
        .insertInto('attachments')
        .values({
          id: attachmentId,
          filePath: storageFilePath,
          fileName: fileName,
          fileSize: svg.bytes(),
          mimeType: 'image/svg+xml',
          type: 'file',
          fileExt: '.svg',
          creatorId: fileTask.creatorId,
          workspaceId: fileTask.workspaceId,
          pageId,
          spaceId: fileTask.spaceId,
        })
        .execute();

      uploadStats.completed++;
    } catch (error) {
      this.logger.error(`Failed to upload Draw.io SVG ${fileName}:`, error);
      // CCC #1035: a row that exists was stored; else its object is deleted
      if ((await settleFailedImportUpload(this.db, this.storageService, upload, this.logger)) === 'stored') {
        uploadStats.completed++;
        return;
      }
      uploadStats.failed++;
      uploadStats.failedFiles.push(fileName);
    }
  }

  private async uploadWithRetry(opts: {
    abs: string;
    storageFilePath: string;
    attachmentId: string;
    fileNameWithExt: string;
    ext: string;
    pageId: string;
    fileTask: FileTask;
    uploadStats: {
      total: number;
      completed: number;
      failed: number;
      failedFiles: string[];
    };
    signal?: AbortSignal; // CCC #1035
  }): Promise<void> {
    const {
      abs,
      storageFilePath,
      attachmentId,
      fileNameWithExt,
      ext,
      pageId,
      fileTask,
      uploadStats,
    } = opts;

    let lastError: Error;
    if (opts.signal?.aborted) return; // CCC #1035: never started past the deadline (the import fails)

    for (let attempt = 1; attempt <= this.MAX_RETRIES; attempt++) {
      try {
        const fileStream = createReadStream(abs);
        try {
          await this.storageService.uploadStream(storageFilePath, fileStream, {
            recreateClient: true,
            signal: opts.signal, // CCC #1035
          });
        } finally {
          fileStream.destroy(); // CCC #1080: an upload that ends early (aborted or failed) never keeps its file open
        }

        const stat = await fs.stat(abs);

        await this.db
          .insertInto('attachments')
          .values({
            id: attachmentId,
            filePath: storageFilePath,
            fileName: fileNameWithExt,
            fileSize: stat.size,
            mimeType: getMimeType(fileNameWithExt),
            type: 'file',
            fileExt: ext,
            creatorId: fileTask.creatorId,
            workspaceId: fileTask.workspaceId,
            pageId,
            spaceId: fileTask.spaceId,
          })
          .execute();

        // Queue PDF and DOCX files for indexing
        const supportedExtensions = ['.pdf', '.docx'];
        if (supportedExtensions.includes(ext.toLowerCase())) {
          try {
            await this.attachmentQueue.add(
              QueueJob.ATTACHMENT_INDEX_CONTENT,
              { attachmentId },
              {
                attempts: 1,
                backoff: {
                  type: 'exponential',
                  delay: 3 * 60 * 1000,
                },
                deduplication: {
                  id: attachmentId,
                },
                removeOnComplete: true,
                removeOnFail: false,
              },
            );
            this.logger.debug(
              `Queued ${fileNameWithExt} for indexing (attachment ID: ${attachmentId})`,
            );
          } catch (err) {
            this.logger.error(
              `Failed to queue indexing for imported attachment ${attachmentId}: ${err}`,
            );
          }
        }

        uploadStats.completed++;

        if (uploadStats.completed % 10 === 0) {
          this.logger.debug(
            `Upload progress: ${uploadStats.completed}/${uploadStats.total}`,
          );
        }

        return;
      } catch (error) {
        lastError = error as Error;
        if (opts.signal?.aborted) break; // CCC #1035: aborted at the deadline: never retried (settled below)
        this.logger.warn(
          `Upload attempt ${attempt}/${this.MAX_RETRIES} failed for ${fileNameWithExt}: ${error instanceof Error ? error.message : String(error)}`,
        );

        if (attempt < this.MAX_RETRIES) {
          // CCC #1035: the backoff ends at the deadline, and the upload is then not retried (settled below)
          await pauseUntilDeadline(this.RETRY_DELAY * attempt, opts.signal);
          if (opts.signal?.aborted) break;
        }
      }
    }

    this.logger.error(
      `Failed to upload ${fileNameWithExt} after ${this.MAX_RETRIES} attempts:`,
      lastError,
    );
    // CCC #1035: a row that exists was stored (its INSERT committed, the answer was lost); else its object is deleted
    if ((await settleFailedImportUpload(this.db, this.storageService, opts, this.logger)) === 'stored') {
      uploadStats.completed++;
      return;
    }
    uploadStats.failed++;
    uploadStats.failedFiles.push(fileNameWithExt);
  }
}
