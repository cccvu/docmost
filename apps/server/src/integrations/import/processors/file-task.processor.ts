import { BeforeApplicationShutdown, Logger, OnModuleDestroy } from '@nestjs/common';
import { InjectQueue, OnWorkerEvent, Processor, WorkerHost } from '@nestjs/bullmq';
import { Job, Queue } from 'bullmq';
import { QueueJob, QueueName } from 'src/integrations/queue/constants';
import { FileImportTaskService } from '../services/file-import-task.service';
import { FileTaskStatus } from '../utils/file.utils';
import { StorageService } from '../../storage/storage.service';
import { ModuleRef } from '@nestjs/core';
import { InjectKysely } from 'nestjs-kysely';
import { KyselyDB } from '@docmost/db/types/kysely.types';
// CCC #1032: a failed import only ever replaces `processing`, with a message we wrote (UPSTREAM_MODIFICATIONS §331)
import {
  beginImportRun,
  deferStallOfRunningImport,
  deleteImportArchive,
  endImportRun,
  IMPORT_JOB_LOCK_MS,
  IMPORT_STALL_RECONCILE_JOB,
  IMPORT_WORKER_CONCURRENCY,
  importJobFailureMessage,
  markImportTaskFailed,
  reconcileDeferredImportStall,
  recordImportRunFailure,
} from '../../../editor-compat/import/import-task-failure';

// CCC #1032: a stalled job is failed, never re-run (a second run would import the archive again), and its lock
// outlasts a short interruption of its renewal; CCC #1094: two imports at once
@Processor(QueueName.FILE_TASK_QUEUE, {
  maxStalledCount: 0,
  lockDuration: IMPORT_JOB_LOCK_MS,
  concurrency: IMPORT_WORKER_CONCURRENCY,
})
export class FileTaskProcessor extends WorkerHost implements OnModuleDestroy, BeforeApplicationShutdown {
  private readonly logger = new Logger(FileTaskProcessor.name);

  constructor(
    private readonly fileTaskService: FileImportTaskService,
    private readonly storageService: StorageService,
    private readonly moduleRef: ModuleRef,
    @InjectKysely() private readonly db: KyselyDB,
    @InjectQueue(QueueName.FILE_TASK_QUEUE) private readonly fileTaskQueue?: Queue, // CCC #1094: the stall reconcile
  ) {
    super();
  }

  async process(job: Job<any, void>): Promise<void> {
    // CCC #1094: a stall reported while this process still runs the import is deferred to the run's end
    const importRun = job.name === QueueJob.IMPORT_TASK ? job.data?.fileTaskId : undefined;
    if (importRun) beginImportRun(importRun);
    try {
      switch (job.name) {
        case QueueJob.IMPORT_TASK:
          await this.fileTaskService.processZIpImport(job.data.fileTaskId);
          break;
        case QueueJob.PDF_EXPORT_TASK:
          await this.processExportTask(job.data.fileTaskId);
          break;
        case QueueJob.PDF_EXPORT_CLEANUP:
          await this.processExportCleanup();
          break;
        case IMPORT_STALL_RECONCILE_JOB: // CCC #1094: a deferred stall whose run's process may have died
          await reconcileDeferredImportStall(
            this.db,
            this.fileTaskService,
            this.storageService,
            job.data?.fileTaskId,
            this.logger,
          );
          break;
      }
    } catch (err) {
      this.logger.error('File task failed', err);
      // CCC #1055: the run records its own failure (a run that lost its job lock cannot move its job to failed)
      if (job.name === QueueJob.IMPORT_TASK)
        await recordImportRunFailure(this.db, job.data?.fileTaskId, err, this.logger);
      throw err;
    } finally {
      // CCC #1094: after the run's own failure record; a deferred stall's archive is deleted now
      if (importRun && endImportRun(importRun))
        await deleteImportArchive(this.fileTaskService, this.storageService, importRun, this.logger);
    }
  }

  private getPdfExportService() {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const PdfExportModule = require('./../../../ee/pdf-export/pdf-export.service');
    return this.moduleRef.get(PdfExportModule.PdfExportService, {
      strict: false,
    });
  }

  private async processExportTask(fileTaskId: string): Promise<void> {
    const pdfExportService = this.getPdfExportService();
    await pdfExportService.generateAndStorePdf(fileTaskId);
  }

  private async processExportCleanup(): Promise<void> {
    const pdfExportService = this.getPdfExportService();
    await pdfExportService.cleanupExpiredExports();
  }

  @OnWorkerEvent('active')
  onActive(job: Job) {
    this.logger.debug(`Processing ${job.name} job`);
  }

  @OnWorkerEvent('failed')
  async onFailed(job: Job) {
    const fileTaskId = job.data?.fileTaskId;
    this.logger.error(
      fileTaskId
        ? `Error processing ${job.name} job. File Task ID: ${fileTaskId}. Reason: ${job.failedReason}`
        : `Error processing ${job.name} job. Reason: ${job.failedReason}`,
    );

    if (job.name === QueueJob.IMPORT_TASK) {
      await this.handleFailedImportJob(job);
    } else if (job.name === QueueJob.PDF_EXPORT_TASK) {
      await this.handleFailedExportJob(job);
    }
  }

  @OnWorkerEvent('completed')
  async onCompleted(job: Job) {
    const fileTaskId = job.data?.fileTaskId;
    this.logger.log(
      fileTaskId
        ? `Completed ${job.name} job for File task ID ${fileTaskId}`
        : `Completed ${job.name} job`,
    );

    if (job.name === QueueJob.IMPORT_TASK) {
      try {
        const fileTask = await this.fileTaskService.getFileTask(
          job.data.fileTaskId,
        );
        if (fileTask) {
          await this.storageService.delete(fileTask.filePath);
          this.logger.debug(`Deleted imported zip file: ${fileTask.filePath}`);
        }
      } catch (err) {
        this.logger.error(`Failed to delete imported zip file:`, err);
      }
    }
    // Export tasks: do NOT delete the file on completion (kept for 24h cache)
  }

  private async handleFailedImportJob(job: Job) {
    try {
      const fileTaskId = job.data.fileTaskId;
      if (await deferStallOfRunningImport(fileTaskId, job.failedReason, this.fileTaskQueue, this.logger)) return; // CCC #1094
      const reason = importJobFailureMessage(job.failedReason); // CCC #1032

      await markImportTaskFailed(this.db, fileTaskId, reason); // CCC #1032: compare-and-set

      const fileTask = await this.fileTaskService.getFileTask(fileTaskId);
      if (fileTask) {
        await this.storageService.delete(fileTask.filePath);
      }
    } catch (err) {
      this.logger.error(err);
    }
  }

  private async handleFailedExportJob(job: Job) {
    try {
      const fileTaskId = job.data.fileTaskId;
      const reason = job.failedReason || 'Unknown error';

      await this.db
        .updateTable('fileTasks')
        .set({
          status: FileTaskStatus.Failed,
          errorMessage: reason,
          updatedAt: new Date(),
        })
        .where('id', '=', fileTaskId)
        .execute();
    } catch (err) {
      this.logger.error(err);
    }
  }

  async onModuleDestroy(): Promise<void> {
    if (this.worker) {
      // CCC #1094: start the close, never wait for it here: it waits for running imports (up to 30 min), and this hook
      // runs before CollaborationModule's collab drain. The worker stops fetching; running imports keep their locks.
      this.worker.close().catch((err) => this.logger.error('FILE_TASK_WORKER_CLOSE_FAILED', err));
    }
  }

  // CCC #1094: wait for the running imports here, after every onModuleDestroy (the collab drain) and before any
  // onApplicationShutdown (Kysely's pool), so a running import keeps its database and its lock until it ends or the
  // SIGKILL. The same close as above (BullMQ returns its `closing`); a failure is logged there, never thrown here.
  async beforeApplicationShutdown(): Promise<void> {
    if (this.worker) await this.worker.close().catch(() => undefined);
  }
}
